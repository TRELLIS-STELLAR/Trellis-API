import {
  ForbiddenException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import {
  CriticalJourneySpec,
  JourneyCircuitState,
  SyntheticAlertEvent,
  SyntheticJourneyReport,
  SyntheticJourneyStatus,
  SyntheticOperatorActor,
  SyntheticProbeClient,
  SyntheticProbeError,
  SyntheticRetryPolicy,
  SyntheticStepContext,
  SyntheticStepOutcome,
  SyntheticStepSpec,
  SyntheticSuiteReport,
} from "./synthetic-monitor.types";

export interface SyntheticMonitorRunnerConfig {
  client: SyntheticProbeClient;
  baseUrl?: string;
  userToken?: string;
  adminToken?: string;
  defaultRetryPolicy?: Partial<SyntheticRetryPolicy>;
  onAlert?: (alert: SyntheticAlertEvent) => Promise<void> | void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY_POLICY: SyntheticRetryPolicy = {
  maxRetries: 2,
  baseBackoffMs: 50,
  maxBackoffMs: 500,
};

const AUTHORIZED_OPERATOR_ROLES = new Set(["ADMIN", "MAINTAINER", "SRE"]);

const defaultSleep = (ms: number): Promise<void> => {
  return new Promise((resolve) => setTimeout(resolve, ms));
};

function isErrorRetryable(error: unknown): boolean {
  if (error instanceof SyntheticProbeError) {
    return error.retryable;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { code?: unknown; message?: unknown };
  if (typeof candidate.code === "string") {
    const code = candidate.code.toUpperCase();
    if (
      code === "ECONNRESET" ||
      code === "ETIMEDOUT" ||
      code === "ECONNREFUSED"
    ) {
      return true;
    }
  }
  if (typeof candidate.message === "string") {
    const lower = candidate.message.toLowerCase();
    return (
      lower.includes("timeout") ||
      lower.includes("network") ||
      lower.includes("transient") ||
      lower.includes("econn")
    );
  }
  return false;
}

/**
 * Executes registered critical synthetic journeys with bounded retries,
 * SLO latency budget checks, structured alerting, per-journey circuit
 * breaker protection, and authorized operator kill-switch rollback (#621).
 */
export class SyntheticMonitorRunner {
  private readonly logger = new Logger(SyntheticMonitorRunner.name);
  private readonly journeys = new Map<string, CriticalJourneySpec>();
  private readonly circuits = new Map<string, JourneyCircuitState>();
  private readonly client: SyntheticProbeClient;
  private readonly baseUrl: string;
  private readonly userToken: string;
  private readonly adminToken?: string;
  private readonly defaultRetryPolicy: SyntheticRetryPolicy;
  private readonly onAlert?: (
    alert: SyntheticAlertEvent,
  ) => Promise<void> | void;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(config: SyntheticMonitorRunnerConfig) {
    this.client = config.client;
    this.baseUrl = config.baseUrl ?? "http://localhost:3000";
    this.userToken = config.userToken ?? "synthetic-user-token";
    this.adminToken = config.adminToken;
    this.defaultRetryPolicy = {
      ...DEFAULT_RETRY_POLICY,
      ...config.defaultRetryPolicy,
    };
    this.onAlert = config.onAlert;
    this.now = config.now ?? Date.now;
    this.sleep = config.sleep ?? defaultSleep;
  }

  registerJourney(spec: CriticalJourneySpec): void {
    this.journeys.set(spec.id, spec);
    if (!this.circuits.has(spec.id)) {
      this.circuits.set(spec.id, {
        status: "closed",
        consecutiveFailures: 0,
        disabled: false,
      });
    }
  }

  listJourneys(): string[] {
    return Array.from(this.journeys.keys());
  }

  getCircuitState(journeyId: string): JourneyCircuitState {
    const state = this.circuits.get(journeyId);
    if (!state) {
      throw new NotFoundException(`Unknown synthetic journey: ${journeyId}`);
    }
    return { ...state };
  }

  disableJourney(
    journeyId: string,
    actor: SyntheticOperatorActor,
    reason: string,
  ): JourneyCircuitState {
    this.assertOperatorAuthorized(actor);
    const state = this.requireCircuit(journeyId);
    state.disabled = true;
    state.disabledBy = actor.actorId;
    state.disabledReason = reason;
    return { ...state };
  }

  enableJourney(
    journeyId: string,
    actor: SyntheticOperatorActor,
  ): JourneyCircuitState {
    this.assertOperatorAuthorized(actor);
    const state = this.requireCircuit(journeyId);
    state.disabled = false;
    state.disabledBy = undefined;
    state.disabledReason = undefined;
    return { ...state };
  }

  resetCircuitBreaker(
    journeyId: string,
    actor: SyntheticOperatorActor,
  ): JourneyCircuitState {
    this.assertOperatorAuthorized(actor);
    const state = this.requireCircuit(journeyId);
    state.status = "closed";
    state.consecutiveFailures = 0;
    state.openedAtMs = undefined;
    return { ...state };
  }

  async runJourney(journeyId: string): Promise<SyntheticJourneyReport> {
    const spec = this.journeys.get(journeyId);
    if (!spec) {
      throw new NotFoundException(`Unknown synthetic journey: ${journeyId}`);
    }

    const circuit = this.requireCircuit(journeyId);
    const runId = randomUUID();
    const startedMs = this.now();
    const executedAt = new Date(startedMs).toISOString();

    if (circuit.disabled) {
      return this.buildSkippedReport(
        runId,
        spec,
        executedAt,
        "SKIPPED_DISABLED",
        circuit,
      );
    }

    if (circuit.status === "open") {
      const elapsed = startedMs - (circuit.openedAtMs ?? startedMs);
      if (elapsed < spec.sloBudget.circuitCooldownMs) {
        return this.buildSkippedReport(
          runId,
          spec,
          executedAt,
          "SKIPPED_CIRCUIT_OPEN",
          circuit,
        );
      }
      circuit.status = "half_open";
    }

    const retryPolicy: SyntheticRetryPolicy = {
      ...this.defaultRetryPolicy,
      ...spec.retryPolicy,
    };

    const ctx: SyntheticStepContext = {
      journeyId: spec.id,
      client: this.client,
      baseUrl: this.baseUrl,
      userToken: this.userToken,
      adminToken: this.adminToken,
      state: {},
    };

    const outcomes: SyntheticStepOutcome[] = [];
    let failed = false;
    let degraded = false;
    let totalDurationMs = 0;

    for (const step of spec.steps) {
      if (failed) {
        outcomes.push({
          stepId: step.id,
          name: step.name,
          status: "SKIPPED",
          latencyMs: 0,
          sloLatencyMs: step.sloLatencyMs,
          sloBreached: false,
          attempts: 0,
        });
        continue;
      }

      const outcome = await this.executeStep(step, ctx, retryPolicy);
      outcomes.push(outcome);
      totalDurationMs += outcome.latencyMs;

      if (outcome.status === "FAILED") {
        failed = true;
      } else if (outcome.status === "DEGRADED") {
        degraded = true;
      }
    }

    const journeySloBreached =
      totalDurationMs > spec.sloBudget.maxJourneyLatencyMs;
    if (journeySloBreached && !failed) {
      degraded = true;
    }

    let status: SyntheticJourneyStatus = "HEALTHY";
    const alerts: SyntheticAlertEvent[] = [];

    if (failed) {
      status = "FAILED";
      circuit.consecutiveFailures += 1;
      const shouldOpen =
        circuit.status === "half_open" ||
        circuit.consecutiveFailures >= spec.sloBudget.maxConsecutiveFailures;
      if (shouldOpen) {
        circuit.status = "open";
        circuit.openedAtMs = this.now();
      }
      const failedStep = outcomes.find((o) => o.status === "FAILED");
      alerts.push({
        alertId: randomUUID(),
        severity: "critical",
        journeyId: spec.id,
        journeyName: spec.name,
        reason: failedStep?.errorMessage ?? "Synthetic journey failed",
        failedStepId: failedStep?.stepId,
        remediation:
          failedStep?.remediation ??
          "Inspect service health and recent deployments.",
        timestamp: new Date(this.now()).toISOString(),
      });
    } else {
      circuit.status = "closed";
      circuit.consecutiveFailures = 0;
      circuit.openedAtMs = undefined;
      if (degraded) {
        status = "DEGRADED";
        alerts.push({
          alertId: randomUUID(),
          severity: "warning",
          journeyId: spec.id,
          journeyName: spec.name,
          reason: `Journey latency (${totalDurationMs}ms) breached SLO`,
          remediation: "Inspect slow downstream queries or cache hit rate.",
          timestamp: new Date(this.now()).toISOString(),
        });
      }
    }

    await this.emitAlerts(alerts);

    return {
      runId,
      journeyId: spec.id,
      journeyName: spec.name,
      executedAt,
      status,
      totalDurationMs,
      sloLatencyMs: spec.sloBudget.maxJourneyLatencyMs,
      sloBreached: journeySloBreached || failed || degraded,
      circuitState: { ...circuit },
      steps: outcomes,
      alerts,
    };
  }

  async runAll(): Promise<SyntheticSuiteReport> {
    const runId = randomUUID();
    const executedAt = new Date(this.now()).toISOString();
    const journeys: SyntheticJourneyReport[] = [];
    const alerts: SyntheticAlertEvent[] = [];

    for (const id of this.journeys.keys()) {
      const report = await this.runJourney(id);
      journeys.push(report);
      alerts.push(...report.alerts);
    }

    const healthyCount = journeys.filter((j) => j.status === "HEALTHY").length;
    const degradedCount = journeys.filter(
      (j) => j.status === "DEGRADED",
    ).length;
    const failedCount = journeys.filter((j) => j.status === "FAILED").length;
    const skippedCount = journeys.filter(
      (j) =>
        j.status === "SKIPPED_CIRCUIT_OPEN" || j.status === "SKIPPED_DISABLED",
    ).length;

    let overallStatus: "HEALTHY" | "DEGRADED" | "FAILED" = "HEALTHY";
    if (failedCount > 0) {
      overallStatus = "FAILED";
    } else if (degradedCount > 0 || skippedCount > 0) {
      overallStatus = "DEGRADED";
    }

    return {
      runId,
      executedAt,
      overallStatus,
      totalJourneys: journeys.length,
      healthyCount,
      degradedCount,
      failedCount,
      skippedCount,
      journeys,
      alerts,
    };
  }

  private async executeStep(
    step: SyntheticStepSpec,
    ctx: SyntheticStepContext,
    retryPolicy: SyntheticRetryPolicy,
  ): Promise<SyntheticStepOutcome> {
    const maxRetries = step.retryable ? Math.max(0, retryPolicy.maxRetries) : 0;
    let attempts = 0;
    let lastError: unknown;
    const stepStart = this.now();

    while (attempts <= maxRetries) {
      attempts += 1;
      try {
        const res = await step.execute(ctx);
        const latencyMs = res.latencyMs ?? Math.max(0, this.now() - stepStart);
        const sloBreached = latencyMs > step.sloLatencyMs;
        return {
          stepId: step.id,
          name: step.name,
          status: sloBreached ? "DEGRADED" : "PASSED",
          latencyMs,
          sloLatencyMs: step.sloLatencyMs,
          sloBreached,
          attempts,
          httpStatus: res.httpStatus,
          details: res.details,
        };
      } catch (error) {
        lastError = error;
        const canRetry =
          step.retryable && attempts <= maxRetries && isErrorRetryable(error);
        if (!canRetry) {
          break;
        }
        const factor = Math.pow(2, attempts - 1);
        const delayMs = Math.min(
          retryPolicy.maxBackoffMs,
          retryPolicy.baseBackoffMs * factor,
        );
        if (delayMs > 0) {
          await this.sleep(delayMs);
        }
      }
    }

    const latencyMs = Math.max(0, this.now() - stepStart);
    const probeError =
      lastError instanceof SyntheticProbeError ? lastError : null;
    const errorMessage =
      lastError instanceof Error ? lastError.message : String(lastError);

    return {
      stepId: step.id,
      name: step.name,
      status: "FAILED",
      latencyMs,
      sloLatencyMs: step.sloLatencyMs,
      sloBreached: true,
      attempts,
      httpStatus: probeError?.httpStatus,
      errorCode: probeError?.code ?? "SYNTHETIC_PROBE_ERROR",
      errorMessage,
      remediation:
        probeError?.remediation ??
        "Check upstream logs and network connectivity.",
    };
  }

  private buildSkippedReport(
    runId: string,
    spec: CriticalJourneySpec,
    executedAt: string,
    status: "SKIPPED_CIRCUIT_OPEN" | "SKIPPED_DISABLED",
    circuit: JourneyCircuitState,
  ): SyntheticJourneyReport {
    return {
      runId,
      journeyId: spec.id,
      journeyName: spec.name,
      executedAt,
      status,
      totalDurationMs: 0,
      sloLatencyMs: spec.sloBudget.maxJourneyLatencyMs,
      sloBreached: false,
      circuitState: { ...circuit },
      steps: spec.steps.map((step) => ({
        stepId: step.id,
        name: step.name,
        status: "SKIPPED",
        latencyMs: 0,
        sloLatencyMs: step.sloLatencyMs,
        sloBreached: false,
        attempts: 0,
      })),
      alerts: [],
    };
  }

  private async emitAlerts(alerts: SyntheticAlertEvent[]): Promise<void> {
    if (!this.onAlert || alerts.length === 0) {
      return;
    }
    for (const alert of alerts) {
      try {
        await this.onAlert(alert);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Synthetic alert delivery failed: ${msg}`);
      }
    }
  }

  private requireCircuit(journeyId: string): JourneyCircuitState {
    const state = this.circuits.get(journeyId);
    if (!state) {
      throw new NotFoundException(`Unknown synthetic journey: ${journeyId}`);
    }
    return state;
  }

  private assertOperatorAuthorized(actor: SyntheticOperatorActor): void {
    if (!actor || !actor.actorId || !actor.actorId.trim()) {
      throw new ForbiddenException(
        "Authenticated operator is required to manage synthetic monitors",
      );
    }
    const roles = (actor.roles ?? []).map((r) => r.toUpperCase());
    const allowed = roles.some((role) => AUTHORIZED_OPERATOR_ROLES.has(role));
    if (!allowed) {
      throw new ForbiddenException(
        "Operator role (ADMIN, MAINTAINER, or SRE) is required",
      );
    }
  }
}
