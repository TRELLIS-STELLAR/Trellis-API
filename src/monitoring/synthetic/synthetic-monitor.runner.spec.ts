import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { createCriticalJourneys } from "./critical-journeys";
import { SyntheticMonitorRunner } from "./synthetic-monitor.runner";
import {
  ProbeHttpRequest,
  ProbeHttpResponse,
  SyntheticAlertEvent,
  SyntheticOperatorActor,
  SyntheticProbeClient,
} from "./synthetic-monitor.types";

type RouteHandler = (
  req: ProbeHttpRequest,
  callIndex: number,
) => Promise<ProbeHttpResponse> | ProbeHttpResponse;

class MockProbeClient implements SyntheticProbeClient {
  readonly requests: ProbeHttpRequest[] = [];
  private readonly handlers = new Map<string, RouteHandler>();
  private readonly counts = new Map<string, number>();

  on(key: string, handler: RouteHandler): void {
    this.handlers.set(key, handler);
  }

  async request(req: ProbeHttpRequest): Promise<ProbeHttpResponse> {
    this.requests.push(req);
    const key = `${req.method} ${req.path}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);

    const handler = this.handlers.get(key);
    if (handler) {
      return handler(req, count);
    }
    return { status: 404, body: { error: "not found" }, latencyMs: 10 };
  }
}

function registerHealthyRoutes(client: MockProbeClient): void {
  client.on("GET /health", () => ({
    status: 200,
    body: { status: "ok" },
    latencyMs: 25,
  }));
  client.on("GET /health/ready", () => ({
    status: 200,
    body: { status: "ready" },
    latencyMs: 40,
  }));
  client.on("GET /api/v1/portfolios", (req) => {
    const auth = req.headers?.authorization;
    if (auth === "Bearer valid-synth-token") {
      return { status: 200, body: { items: [] }, latencyMs: 55 };
    }
    return { status: 401, body: { error: "Unauthorized" }, latencyMs: 20 };
  });
  client.on("GET /cache/stats", () => ({
    status: 403,
    body: { error: "Forbidden" },
    latencyMs: 18,
  }));
  client.on("GET /api/v1/portfolios?limit=10", () => ({
    status: 200,
    body: { items: [{ id: "p-1" }] },
    latencyMs: 65,
  }));
  client.on("GET /api/v1/assets?limit=10", () => ({
    status: 200,
    body: { items: [{ code: "XLM" }] },
    latencyMs: 70,
  }));
  client.on("POST /api/v1/payments", () => ({
    status: 400,
    body: { message: "Invalid Idempotency-Key" },
    latencyMs: 30,
  }));
}

const SRE_ACTOR: SyntheticOperatorActor = {
  actorId: "sre-oncall",
  roles: ["SRE"],
};

const USER_ACTOR: SyntheticOperatorActor = {
  actorId: "user-42",
  roles: ["USER"],
};

describe("SyntheticMonitorRunner and Critical Journeys (#621)", () => {
  let client: MockProbeClient;
  let nowMs: number;
  let sleeps: number[];
  let alerts: SyntheticAlertEvent[];
  let runner: SyntheticMonitorRunner;

  beforeEach(() => {
    client = new MockProbeClient();
    registerHealthyRoutes(client);
    nowMs = 1_700_000_000_000;
    sleeps = [];
    alerts = [];

    runner = new SyntheticMonitorRunner({
      client,
      userToken: "valid-synth-token",
      defaultRetryPolicy: {
        maxRetries: 2,
        baseBackoffMs: 25,
        maxBackoffMs: 60,
      },
      now: () => nowMs,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      onAlert: (alert) => {
        alerts.push(alert);
      },
    });

    for (const journey of createCriticalJourneys()) {
      runner.registerJourney(journey);
    }
  });

  describe("normal path: all critical journeys pass within SLO", () => {
    it("executes all 4 journeys with HEALTHY status", async () => {
      const suite = await runner.runAll();

      expect(suite.overallStatus).toBe("HEALTHY");
      expect(suite.totalJourneys).toBe(4);
      expect(suite.healthyCount).toBe(4);
      expect(suite.degradedCount).toBe(0);
      expect(suite.failedCount).toBe(0);
      expect(suite.skippedCount).toBe(0);
      expect(alerts).toHaveLength(0);
    });
  });

  describe("failure path: alerts, SLO breach, and circuit breaker", () => {
    it("fails journey, skips remaining steps, and emits alert", async () => {
      client.on("GET /health", () => ({
        status: 500,
        body: { error: "down" },
        latencyMs: 50,
      }));

      const report = await runner.runJourney("health-readiness");

      expect(report.status).toBe("FAILED");
      expect(report.steps[0].status).toBe("FAILED");
      expect(report.steps[0].attempts).toBe(3);
      expect(report.steps[1].status).toBe("SKIPPED");
      expect(alerts).toHaveLength(1);
      expect(alerts[0].severity).toBe("critical");
      expect(alerts[0].failedStepId).toBe("liveness-probe");
    });

    it("marks journey DEGRADED and emits warning on SLO breach", async () => {
      client.on("GET /health/ready", () => ({
        status: 200,
        body: { status: "ready" },
        latencyMs: 750,
      }));

      const report = await runner.runJourney("health-readiness");

      expect(report.status).toBe("DEGRADED");
      expect(report.sloBreached).toBe(true);
      expect(report.steps[1].status).toBe("DEGRADED");
      expect(alerts).toHaveLength(1);
      expect(alerts[0].severity).toBe("warning");
    });

    it("opens circuit breaker on failures and recovers", async () => {
      client.on("GET /health", () => ({
        status: 503,
        body: { error: "unavailable" },
        latencyMs: 20,
      }));

      await runner.runJourney("health-readiness");
      await runner.runJourney("health-readiness");
      const third = await runner.runJourney("health-readiness");
      expect(third.circuitState.status).toBe("open");

      const callsBeforeSkip = client.requests.length;
      const skipped = await runner.runJourney("health-readiness");
      expect(skipped.status).toBe("SKIPPED_CIRCUIT_OPEN");
      expect(client.requests.length).toBe(callsBeforeSkip);

      // Advance past 60s cooldown and restore healthy response
      nowMs += 61_000;
      client.on("GET /health", () => ({
        status: 200,
        body: { status: "ok" },
        latencyMs: 20,
      }));

      const recovered = await runner.runJourney("health-readiness");
      expect(recovered.status).toBe("HEALTHY");
      expect(recovered.circuitState.status).toBe("closed");
      expect(recovered.circuitState.consecutiveFailures).toBe(0);
    });

    it("contains alert sink failures without crashing runner", async () => {
      const resilientRunner = new SyntheticMonitorRunner({
        client,
        userToken: "valid-synth-token",
        now: () => nowMs,
        sleep: async () => undefined,
        onAlert: () => {
          throw new Error("PagerDuty webhook unreachable");
        },
      });
      for (const j of createCriticalJourneys()) {
        resilientRunner.registerJourney(j);
      }

      client.on("GET /health", () => ({
        status: 500,
        body: {},
        latencyMs: 10,
      }));

      const report = await resilientRunner.runJourney("health-readiness");
      expect(report.status).toBe("FAILED");
      expect(report.alerts).toHaveLength(1);
    });
  });

  describe("retry path: bounded backoff on transient faults", () => {
    it("recovers from transient 503 and network errors", async () => {
      client.on("GET /api/v1/assets?limit=10", (_req, attempt) => {
        if (attempt === 1) {
          return { status: 503, body: {}, latencyMs: 30 };
        }
        if (attempt === 2) {
          throw new Error("ETIMEDOUT network socket closed");
        }
        return { status: 200, body: { items: [] }, latencyMs: 45 };
      });

      const report = await runner.runJourney("core-portfolio-read");

      expect(report.status).toBe("HEALTHY");
      expect(report.steps[1].attempts).toBe(3);
      expect(sleeps).toEqual([25, 50]);
    });

    it("fails fast on non-retryable validation errors", async () => {
      client.on("POST /api/v1/payments", () => ({
        status: 201,
        body: { id: "unexpected-write" },
        latencyMs: 20,
      }));

      const report = await runner.runJourney("payment-preflight-guard");

      expect(report.status).toBe("FAILED");
      expect(report.steps[0].attempts).toBe(1);
      expect(report.steps[0].errorCode).toBe("VALIDATION_BYPASS_DETECTED");
      expect(sleeps).toHaveLength(0);
    });
  });

  describe("auth path: fail-closed checks and kill-switch", () => {
    it("detects unauthenticated bypass and privilege escalation", async () => {
      client.on("GET /api/v1/portfolios", () => ({
        status: 200,
        body: { leaked: true },
        latencyMs: 15,
      }));

      const bypass = await runner.runJourney("auth-access-control");
      expect(bypass.status).toBe("FAILED");
      expect(bypass.steps[0].errorCode).toBe("AUTH_BYPASS_DETECTED");
      expect(bypass.steps[0].attempts).toBe(1);

      registerHealthyRoutes(client);
      client.on("GET /cache/stats", () => ({
        status: 200,
        body: { stats: {} },
        latencyMs: 15,
      }));

      const escalation = await runner.runJourney("auth-access-control");
      expect(escalation.status).toBe("FAILED");
      expect(escalation.steps[3].errorCode).toBe(
        "PRIVILEGE_ESCALATION_DETECTED",
      );
    });

    it("enforces operator roles on kill-switch rollback", async () => {
      const badDisable = () =>
        runner.disableJourney("health-readiness", USER_ACTOR, "test");
      expect(badDisable).toThrow(ForbiddenException);

      const unknown = () =>
        runner.disableJourney("missing-journey", SRE_ACTOR, "test");
      expect(unknown).toThrow(NotFoundException);

      const disabled = runner.disableJourney(
        "health-readiness",
        SRE_ACTOR,
        "maintenance-window",
      );
      expect(disabled.disabled).toBe(true);

      const callsBefore = client.requests.length;
      const skipped = await runner.runJourney("health-readiness");
      expect(skipped.status).toBe("SKIPPED_DISABLED");
      expect(client.requests.length).toBe(callsBefore);

      runner.enableJourney("health-readiness", SRE_ACTOR);
      const resumed = await runner.runJourney("health-readiness");
      expect(resumed.status).toBe("HEALTHY");
    });
  });
});
