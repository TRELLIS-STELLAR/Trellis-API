import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { defer, EMPTY, firstValueFrom, from } from "rxjs";
import {
  duplicateSubmissions,
  expectSuccessCount,
  rejectionSummary,
  retryStorm,
  runConcurrently,
} from "src/testing/concurrency/concurrency-harness";
import { DuplicateSubmissionGuard } from "./duplicate-submission.guard";
import {
  IdempotencyRecord,
  IdempotencyRecordStatus,
} from "./entities/idempotency-record.entity";
import { IdempotencyInterceptor } from "./idempotency.interceptor";
import { IdempotencyService } from "./idempotency.service";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (condition()) {
      return;
    }
    await tick();
  }
  throw new Error("condition never became true");
}

class AsyncRacingRepository {
  rows: IdempotencyRecord[] = [];

  create(partial: Partial<IdempotencyRecord>): IdempotencyRecord {
    return { ...partial } as IdempotencyRecord;
  }

  async save(record: IdempotencyRecord): Promise<IdempotencyRecord> {
    await tick();
    const index = this.rows.findIndex(
      (row) =>
        row.scope === record.scope &&
        row.idempotencyKey === record.idempotencyKey,
    );
    if (index >= 0 && this.rows[index] !== record) {
      const err = new Error(
        'duplicate key value violates unique constraint "UQ_idem"',
      ) as Error & { code: string };
      err.code = "23505";
      throw err;
    }
    if (index >= 0) {
      this.rows[index] = record;
    } else {
      this.rows.push(record);
    }
    return record;
  }

  async findOne(options: {
    where: { scope: string; idempotencyKey: string };
  }): Promise<IdempotencyRecord | null> {
    await tick();
    const { scope, idempotencyKey } = options.where;
    return (
      this.rows.find(
        (row) => row.scope === scope && row.idempotencyKey === idempotencyKey,
      ) ?? null
    );
  }

  async remove(
    record: IdempotencyRecord | IdempotencyRecord[],
  ): Promise<IdempotencyRecord | IdempotencyRecord[]> {
    await tick();
    const targets = Array.isArray(record) ? record : [record];
    this.rows = this.rows.filter((row) => !targets.includes(row));
    return record;
  }
}

function buildInterceptorCall(params: {
  interceptor: IdempotencyInterceptor;
  key: string;
  userId: string;
  body: Record<string, unknown>;
  execute: () => Promise<unknown>;
}) {
  const response = {
    statusCode: 201,
    setHeader: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  };

  const request = {
    method: "POST",
    url: "/payments/submit",
    route: { path: "/payments/submit" },
    headers: { "idempotency-key": params.key },
    body: params.body,
    params: {},
    query: {},
    ip: "10.0.0.1",
    user: { id: params.userId },
  };

  const stubHandler = () => undefined;
  class PaymentControllerStub {}

  const context = {
    getType: () => "http",
    getHandler: () => stubHandler,
    getClass: () => PaymentControllerStub,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as never;

  const next = {
    handle: jest.fn(() => defer(() => from(params.execute()))),
  } as never;

  return {
    response,
    run: async () => {
      const obs = await params.interceptor.intercept(context, next);
      if (obs === EMPTY) {
        return { replayed: true, response };
      }
      const value = await firstValueFrom(obs);
      return { replayed: false, value, response };
    },
  };
}

describe("Duplicate-submission concurrency coverage (#623)", () => {
  describe("IdempotencyInterceptor concurrent HTTP boundary", () => {
    function createInterceptorStack() {
      const repo = new AsyncRacingRepository();
      const service = new IdempotencyService(repo as never);
      const reflector = {
        getAllAndOverride: jest.fn(() => ({ required: true })),
      } as unknown as Reflector;
      const interceptor = new IdempotencyInterceptor(service, reflector);
      return { repo, service, interceptor };
    }

    it("executes handler once under Promise.all requests", async () => {
      const { interceptor, repo } = createInterceptorStack();
      let executions = 0;
      let releaseGate: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      const calls = Array.from({ length: 6 }, () =>
        buildInterceptorCall({
          interceptor,
          key: "submit-order-0001",
          userId: "user-alice",
          body: { amount: "25.0000000", asset: "USDC" },
          execute: async () => {
            executions += 1;
            await gate;
            return { txId: "tx-001" };
          },
        }),
      );

      const pending = Promise.allSettled(calls.map((c) => c.run()));
      await waitFor(
        () => repo.rows[0]?.status === IdempotencyRecordStatus.IN_PROGRESS,
      );
      await tick();
      await tick();
      releaseGate();

      const settled = await pending;
      const fulfilled = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r) => r.status === "rejected");

      expect(executions).toBe(1);
      expect(repo.rows).toHaveLength(1);
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(5);

      for (const item of rejected) {
        if (item.status === "rejected") {
          expect(item.reason).toBeInstanceOf(ConflictException);
        }
      }

      const replayCall = buildInterceptorCall({
        interceptor,
        key: "submit-order-0001",
        userId: "user-alice",
        body: { asset: "USDC", amount: "25.0000000" },
        execute: async () => {
          executions += 1;
          return { txId: "should-not-run" };
        },
      });
      const replayed = await replayCall.run();
      const expectedBody = { txId: "tx-001" };
      expect(replayed.replayed).toBe(true);
      expect(executions).toBe(1);
      expect(replayCall.response.setHeader).toHaveBeenCalledWith(
        "idempotency-replayed",
        "true",
      );
      expect(replayCall.response.json).toHaveBeenCalledWith(expectedBody);
    });

    it("isolates concurrent identical keys across principals", async () => {
      const { interceptor, repo } = createInterceptorStack();
      let aliceRuns = 0;
      let bobRuns = 0;

      const report = await runConcurrently(
        ["user-alice", "user-bob"],
        async (actor) => {
          const call = buildInterceptorCall({
            interceptor,
            key: "shared-idem-key-99",
            userId: actor,
            body: { amount: actor === "user-alice" ? "10" : "99" },
            execute: async () => {
              if (actor === "user-alice") {
                aliceRuns += 1;
                return { owner: "alice" };
              }
              bobRuns += 1;
              return { owner: "bob" };
            },
          });
          return call.run();
        },
      );

      expectSuccessCount(report, 2);
      expect(aliceRuns).toBe(1);
      expect(bobRuns).toBe(1);
      expect(repo.rows).toHaveLength(2);
    });

    it("reclaims failed interceptor key once during retry storm", async () => {
      const { interceptor, repo } = createInterceptorStack();
      const firstFail = buildInterceptorCall({
        interceptor,
        key: "retry-submit-0007",
        userId: "user-alice",
        body: { amount: "5.0000000" },
        execute: async () => {
          throw new Error("Transient Horizon 504");
        },
      });
      await expect(firstFail.run()).rejects.toThrow("Transient Horizon 504");
      expect(repo.rows[0].status).toBe(IdempotencyRecordStatus.FAILED);

      let recoveryCalls = 0;
      const storm = await retryStorm(5, async () => {
        const call = buildInterceptorCall({
          interceptor,
          key: "retry-submit-0007",
          userId: "user-alice",
          body: { amount: "5.0000000" },
          execute: async () => {
            recoveryCalls += 1;
            await tick();
            return { txId: "tx-recovered" };
          },
        });
        return call.run();
      });

      expect(recoveryCalls).toBe(1);
      expect(storm.successes.length).toBeGreaterThanOrEqual(1);
      for (const kind of rejectionSummary(storm)) {
        expect(kind.status).toBe(409);
      }
    });
  });

  describe("DuplicateSubmissionGuard concurrency and lifecycle", () => {
    it("normal path: coalesces duplicates and replays", async () => {
      const guard = new DuplicateSubmissionGuard({
        onInFlightConflict: "coalesce",
        maxEntries: 10,
      });
      let executions = 0;

      const report = await duplicateSubmissions(8, () =>
        guard.execute({
          idempotencyKey: "coalesce-key-0001",
          scope: "POST:/transfers",
          principalId: "principal-1",
          payload: { to: "GABC", amount: "100" },
          handler: async () => {
            executions += 1;
            await tick();
            return { receipt: "rcpt-1" };
          },
        }),
      );

      expectSuccessCount(report, 8);
      expect(executions).toBe(1);
      const leaders = report.successes.filter((s) => !s.value?.replayed);
      const coalesced = report.successes.filter((s) => s.value?.coalesced);
      expect(leaders).toHaveLength(1);
      expect(coalesced).toHaveLength(7);

      const replay = await guard.execute({
        idempotencyKey: "coalesce-key-0001",
        scope: "POST:/transfers",
        principalId: "principal-1",
        payload: { amount: "100", to: "GABC" },
        handler: async () => {
          executions += 1;
          return { receipt: "never" };
        },
      });
      expect(replay.replayed).toBe(true);
      expect(replay.coalesced).toBe(false);
      expect(executions).toBe(1);
    });

    it("failure path: rejects conflicts and rolls back", async () => {
      const guard = new DuplicateSubmissionGuard({
        onInFlightConflict: "reject",
      });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const inFlight = guard.execute({
        idempotencyKey: "conflict-key-0001",
        scope: "POST:/orders",
        principalId: "principal-1",
        payload: { amount: "50" },
        handler: async () => {
          await gate;
          return { orderId: "ord-1" };
        },
      });

      await expect(
        guard.execute({
          idempotencyKey: "conflict-key-0001",
          scope: "POST:/orders",
          principalId: "principal-1",
          payload: { amount: "999" },
          handler: async () => ({ orderId: "ord-2" }),
        }),
      ).rejects.toThrow(ConflictException);

      release();
      await inFlight;

      await expect(
        guard.execute({
          idempotencyKey: "conflict-key-0001",
          scope: "POST:/orders",
          principalId: "principal-1",
          payload: { amount: "999" },
          handler: async () => ({ orderId: "ord-2" }),
        }),
      ).rejects.toThrow(ConflictException);

      let rolledBack = false;
      await expect(
        guard.execute({
          idempotencyKey: "rollback-key-0001",
          scope: "POST:/orders",
          principalId: "principal-1",
          payload: { amount: "10" },
          handler: async () => {
            throw new Error("DB deadlock");
          },
          onRollback: () => {
            rolledBack = true;
          },
        }),
      ).rejects.toThrow("DB deadlock");

      expect(rolledBack).toBe(true);
      expect(guard.getStats().inFlightCount).toBe(0);

      await expect(
        guard.execute({
          idempotencyKey: "bad",
          scope: "POST:/orders",
          principalId: "principal-1",
          payload: {},
          handler: async () => ({}),
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it("retry path: retries transient errors then replays", async () => {
      const guard = new DuplicateSubmissionGuard();
      let handlerAttempts = 0;
      let rollbackCount = 0;

      const { result, attempts } = await guard.executeWithRetry(
        {
          idempotencyKey: "retry-guard-0001",
          scope: "POST:/payouts",
          principalId: "principal-1",
          payload: { payoutId: "p-1" },
          handler: async () => {
            handlerAttempts += 1;
            if (handlerAttempts < 3) {
              throw new Error("Transient RPC timeout");
            }
            return { settled: true };
          },
          onRollback: () => {
            rollbackCount += 1;
          },
        },
        { maxRetries: 3 },
      );

      expect(attempts).toBe(3);
      expect(handlerAttempts).toBe(3);
      expect(rollbackCount).toBe(2);
      expect(result.replayed).toBe(false);
      expect(result.value).toEqual({ settled: true });

      const afterSuccess = await guard.executeWithRetry(
        {
          idempotencyKey: "retry-guard-0001",
          scope: "POST:/payouts",
          principalId: "principal-1",
          payload: { payoutId: "p-1" },
          handler: async () => {
            handlerAttempts += 1;
            return { settled: false };
          },
        },
        { maxRetries: 2 },
      );

      expect(afterSuccess.attempts).toBe(1);
      expect(afterSuccess.result.replayed).toBe(true);
      expect(handlerAttempts).toBe(3);
    });

    it("auth path: requires principal and isolates callers", async () => {
      const guard = new DuplicateSubmissionGuard({ requirePrincipal: true });

      await expect(
        guard.execute({
          idempotencyKey: "auth-iso-key-0001",
          scope: "POST:/wallets",
          principalId: "",
          payload: { label: "main" },
          handler: async () => ({ ok: true }),
        }),
      ).rejects.toThrow(UnauthorizedException);

      const report = await runConcurrently(
        ["tenant-a", "tenant-b"],
        async (principalId) =>
          guard.execute({
            idempotencyKey: "auth-iso-key-0001",
            scope: "POST:/wallets",
            principalId,
            payload: { owner: principalId },
            handler: async () => {
              await tick();
              return { owner: principalId };
            },
          }),
      );

      expectSuccessCount(report, 2);
      const a = report.successes.find((s) => s.actor === "tenant-a");
      const b = report.successes.find((s) => s.actor === "tenant-b");
      expect(a?.value?.value).toEqual({ owner: "tenant-a" });
      expect(b?.value?.value).toEqual({ owner: "tenant-b" });
    });
  });
});
