// SPDX-License-Identifier: MIT
import { performance } from 'node:perf_hooks';

interface BudgetConfig {
  maxConcurrency: number;
  maxRetries: number;
  baseBackoffMs: number;
  p95BudgetMs: number;
  maxHeapGrowthBytes: number;
}

interface RequestContext {
  path: string;
  authHeader?: string;
  payloadBytes: number;
}

interface ResponseEnvelope {
  status: number;
  attempts: number;
  body: Record<string, unknown>;
}

type UpstreamHandler = (req: RequestContext, attempt: number) => Promise<number>;

function createBudgetedClient(budget: BudgetConfig, upstream: UpstreamHandler) {
  let active = 0;
  let peakActive = 0;
  let upstreamCalls = 0;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function execute(req: RequestContext): Promise<ResponseEnvelope> {
    // Authorization short-circuit: reject before acquiring concurrency/pool slots.
    if (!req.authHeader || !req.authHeader.startsWith('Bearer ')) {
      return {
        status: 401,
        attempts: 0,
        body: { error: 'UNAUTHORIZED', upstreamCallsAtReject: upstreamCalls },
      };
    }

    // Fail-fast payload budget guard.
    if (req.payloadBytes > 256 * 1024) {
      return {
        status: 413,
        attempts: 0,
        body: { error: 'PAYLOAD_TOO_LARGE' },
      };
    }

    while (active >= budget.maxConcurrency) {
      await sleep(1);
    }

    active += 1;
    peakActive = Math.max(peakActive, active);

    try {
      let attempt = 0;
      while (true) {
        attempt += 1;
        upstreamCalls += 1;

        let status: number;
        try {
          status = await upstream(req, attempt);
        } catch {
          status = 503;
        }

        const retryable = status === 429 || status === 503;
        if (!retryable || attempt > budget.maxRetries) {
          return {
            status,
            attempts: attempt,
            body:
              status >= 200 && status < 300
                ? { ok: true, path: req.path }
                : { error: 'UPSTREAM_BUDGET_EXHAUSTED', status },
          };
        }

        const backoff = budget.baseBackoffMs * 2 ** (attempt - 1);
        await sleep(backoff);
      }
    } finally {
      active -= 1;
    }
  }

  return {
    execute,
    metrics: () => ({ peakActive, upstreamCalls }),
  };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

describe('Trellis-API worst-case load & resource budgets (#603)', () => {
  const budget: BudgetConfig = {
    maxConcurrency: 32,
    maxRetries: 2,
    baseBackoffMs: 5,
    p95BudgetMs: 120,
    maxHeapGrowthBytes: 32 * 1024 * 1024,
  };

  it('normal path: satisfies burst concurrency, P95 latency, and heap budget', async () => {
    const client = createBudgetedClient(budget, async () => {
      await new Promise((r) => setTimeout(r, 2));
      return 200;
    });

    const heapBefore = process.memoryUsage().heapUsed;
    const latencies: number[] = [];

    const tasks = Array.from({ length: 250 }, async (_, i) => {
      const t0 = performance.now();
      const res = await client.execute({
        path: `/v1/transfers/${i}`,
        authHeader: 'Bearer valid-token',
        payloadBytes: 512,
      });
      latencies.push(performance.now() - t0);
      expect(res.status).toBe(200);
      expect(res.attempts).toBe(1);
    });

    await Promise.all(tasks);

    const heapGrowth = Math.max(0, process.memoryUsage().heapUsed - heapBefore);
    const { peakActive } = client.metrics();

    expect(peakActive).toBeLessThanOrEqual(budget.maxConcurrency);
    expect(percentile(latencies, 95)).toBeLessThan(budget.p95BudgetMs);
    expect(heapGrowth).toBeLessThan(budget.maxHeapGrowthBytes);
  });

  it('failure path: bounds retries and returns 503 envelope on persistent outage', async () => {
    const client = createBudgetedClient(budget, async () => 503);

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        client.execute({
          path: `/v1/settlements/${i}`,
          authHeader: 'Bearer valid-token',
          payloadBytes: 256,
        }),
      ),
    );

    for (const res of results) {
      expect(res.status).toBe(503);
      expect(res.attempts).toBe(1 + budget.maxRetries);
      expect(res.body.error).toBe('UPSTREAM_BUDGET_EXHAUSTED');
    }
  });

  it('retry path: recovers on transient 429/503 without exceeding retry ceiling', async () => {
    const client = createBudgetedClient(budget, async (_req, attempt) => {
      if (attempt === 1) return 429;
      if (attempt === 2) return 503;
      return 200;
    });

    const res = await client.execute({
      path: '/v1/webhooks/dispatch',
      authHeader: 'Bearer valid-token',
      payloadBytes: 1024,
    });

    expect(res.status).toBe(200);
    expect(res.attempts).toBe(3);
  });

  it('authorization path: rejects unauthenticated floods before upstream calls', async () => {
    const client = createBudgetedClient(budget, async () => 200);

    const flood = await Promise.all(
      Array.from({ length: 500 }, (_, i) =>
        client.execute({
          path: `/v1/admin/keys/${i}`,
          payloadBytes: 128,
        }),
      ),
    );

    expect(flood.every((r) => r.status === 401 && r.attempts === 0)).toBe(true);
    expect(client.metrics().upstreamCalls).toBe(0);
    expect(client.metrics().peakActive).toBe(0);
  });
});