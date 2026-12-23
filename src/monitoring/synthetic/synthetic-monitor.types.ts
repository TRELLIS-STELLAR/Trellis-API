export type ProbeHttpMethod = "GET" | "POST" | "HEAD";

export interface ProbeHttpRequest {
  method: ProbeHttpMethod;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

export interface ProbeHttpResponse {
  status: number;
  body: unknown;
  latencyMs: number;
  headers?: Record<string, string>;
}

export interface SyntheticProbeClient {
  request(req: ProbeHttpRequest): Promise<ProbeHttpResponse>;
}

export interface SyntheticRetryPolicy {
  maxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  retryableStatuses?: number[];
}

export interface SyntheticSloBudget {
  maxJourneyLatencyMs: number;
  maxConsecutiveFailures: number;
  circuitCooldownMs: number;
}

export interface SyntheticStepContext {
  journeyId: string;
  client: SyntheticProbeClient;
  baseUrl: string;
  userToken: string;
  adminToken?: string;
  state: Record<string, unknown>;
}

export interface SyntheticStepExecution {
  httpStatus?: number;
  latencyMs?: number;
  details?: Record<string, unknown>;
}

export interface SyntheticStepSpec {
  id: string;
  name: string;
  sloLatencyMs: number;
  retryable: boolean;
  execute(ctx: SyntheticStepContext): Promise<SyntheticStepExecution>;
}

export interface CriticalJourneySpec {
  id: string;
  name: string;
  description: string;
  sloBudget: SyntheticSloBudget;
  retryPolicy?: Partial<SyntheticRetryPolicy>;
  steps: SyntheticStepSpec[];
}

export type SyntheticStepStatus = "PASSED" | "DEGRADED" | "FAILED" | "SKIPPED";

export type SyntheticJourneyStatus =
  | "HEALTHY"
  | "DEGRADED"
  | "FAILED"
  | "SKIPPED_CIRCUIT_OPEN"
  | "SKIPPED_DISABLED";

export interface SyntheticStepOutcome {
  stepId: string;
  name: string;
  status: SyntheticStepStatus;
  latencyMs: number;
  sloLatencyMs: number;
  sloBreached: boolean;
  attempts: number;
  httpStatus?: number;
  errorCode?: string;
  errorMessage?: string;
  remediation?: string;
  details?: Record<string, unknown>;
}

export type SyntheticAlertSeverity = "warning" | "critical";

export interface SyntheticAlertEvent {
  alertId: string;
  severity: SyntheticAlertSeverity;
  journeyId: string;
  journeyName: string;
  reason: string;
  failedStepId?: string;
  remediation: string;
  timestamp: string;
}

export interface JourneyCircuitState {
  status: "closed" | "open" | "half_open";
  consecutiveFailures: number;
  openedAtMs?: number;
  disabled: boolean;
  disabledReason?: string;
  disabledBy?: string;
}

export interface SyntheticJourneyReport {
  runId: string;
  journeyId: string;
  journeyName: string;
  executedAt: string;
  status: SyntheticJourneyStatus;
  totalDurationMs: number;
  sloLatencyMs: number;
  sloBreached: boolean;
  circuitState: JourneyCircuitState;
  steps: SyntheticStepOutcome[];
  alerts: SyntheticAlertEvent[];
}

export interface SyntheticSuiteReport {
  runId: string;
  executedAt: string;
  overallStatus: "HEALTHY" | "DEGRADED" | "FAILED";
  totalJourneys: number;
  healthyCount: number;
  degradedCount: number;
  failedCount: number;
  skippedCount: number;
  journeys: SyntheticJourneyReport[];
  alerts: SyntheticAlertEvent[];
}

export interface SyntheticOperatorActor {
  actorId: string;
  roles: string[];
}

export class SyntheticProbeError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly remediation: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "SyntheticProbeError";
  }
}
