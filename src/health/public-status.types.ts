// ---------------------------------------------------------------------------

export interface ActivePauseRecordInput {
  id?: string;
  scope: string;
  reason: string;
  active?: boolean;
  activatedBy?: string;
  activatedByRole?: string | null;
  activatedAt?: Date | string;
  expiresAt?: Date | string | null;
  environment?: string | null;
}

export interface MaintenanceWindowInput {
  active: boolean;
  reason: string;
  scheduledStartAt?: string;
  estimatedEndAt?: string | null;
  activatedBy?: string;
  activatedByRole?: string;
  activatedAt?: string;
  affectedScopes?: string[];
}

export interface ManualDegradationInput {
  componentId: PublicComponentId;
  reason: string;
  declaredBy: string;
  declaredAt: string;
  estimatedRecoveryAt?: string | null;
}

export interface ReadinessSnapshotInput {
  status: "ok" | "degraded" | "error";
  components?: Record<
    string,
    { status: "up" | "down"; responseTime?: number; message?: string }
  >;
}

export interface DependencyCheckSnapshotInput {
  id: string;
  label: string;
  kind?: string;
  criticality: "critical" | "optional";
  state: "healthy" | "degraded" | "unavailable" | "misconfigured" | "disabled";
  detail?: string;
  latencyMs?: number;
  target?: string;
  configKeys?: Array<{ key: string; configured: boolean }>;
  remediation?: string;
}

export interface DependencyReportSnapshotInput {
  status: "healthy" | "degraded" | "unavailable" | "misconfigured" | "disabled";
  advisory?: "healthy" | "degraded" | "unavailable" | "misconfigured" | "disabled";
  criticalFindings?: string[];
  advisoryFindings?: string[];
  checks?: DependencyCheckSnapshotInput[];
}

export interface StateTransitionEntry {
  id: string;
  fromState: PublicSystemState;
  toState: PublicSystemState;
  trigger:
    | "pause_activated"
    | "pause_resumed"
    | "pause_expired"
    | "maintenance_enabled"
    | "maintenance_cleared"
    | "degradation_declared"
    | "degradation_cleared"
    | "dependency_health_change"
    | "system_init";
  changedAt: string;
  actorId?: string;
  publicSummary: string;
  operatorNote?: string;
}

export interface PublicComponentStatusView {
  id: PublicComponentId;
  label: string;
  state: PublicSystemState;
  message: string;
  updatedAt: string;
}

export interface PublicPausedScopeView {
  scope: string;
  state: "paused" | "maintenance";
  publicReason: string;
  expiresAt?: string;
}

export interface PublicCapabilitiesView {
  readOnly: boolean;
  tradingEnabled: boolean;
  paymentsEnabled: boolean;
  withdrawalsEnabled: boolean;
  defiEnabled: boolean;
  oracleEnabled: boolean;
  reconciliationEnabled: boolean;
  backgroundJobsProcessing: boolean;
}

export interface PublicMaintenanceWindowView {
  active: boolean;
  publicMessage: string;
  scheduledStartAt?: string;
  estimatedEndAt?: string;
  affectedScopes: string[];
}

export interface PublicSystemStatusView {
  state: PublicSystemState;
  httpStatusCode: 200 | 503;
  summary: string;
  generatedAt: string;
  retryAfterSeconds?: number;
  maintenanceWindow: PublicMaintenanceWindowView | null;
  pausedScopes: PublicPausedScopeView[];
  components: Record<PublicComponentId, PublicComponentStatusView>;
  capabilities: PublicCapabilitiesView;
}

export interface OperatorPauseScopeView {
  scope: string;
  reason: string;
  activatedBy: string;
  activatedByRole: string | null;
  activatedAt: string;
  expiresAt: string | null;
  environment: string | null;
}

export interface OperatorDependencyDiagnosticView {
  id: string;
  label: string;
  criticality: "critical" | "optional";
  state: string;
  latencyMs?: number;
  sanitizedTarget?: string;
  configKeys: Array<{ key: string; configured: boolean }>;
  detail: string;
  remediation: string;
}

export interface OperatorRunbookGuidance {
  currentState: PublicSystemState;
  verificationSteps: string[];
  rollbackAndRecoverySteps: string[];
  edgeCaseWarnings: string[];
}

export interface OperatorSystemStatusView extends PublicSystemStatusView {
  rawStateSources: {
    maintenanceOverrideActive: boolean;
    activePauseScopes: string[];
    manualDegradedComponents: PublicComponentId[];
    readinessStatus: string;
    dependencyStatus: string;
    backgroundWorkerMode: "processing" | "throttled" | "deferred";
  };
  activePauses: OperatorPauseScopeView[];
  manualDegradations: ManualDegradationInput[];
  dependencyDiagnostics: OperatorDependencyDiagnosticView[];
  backgroundPath: {
    mode: "processing" | "throttled" | "deferred";
    deferredScopes: string[];
    activeBackoffMultiplier: number;
    reason: string;
  };
  stateHistory: StateTransitionEntry[];
  runbook: OperatorRunbookGuidance;
}

export interface UiStatusBannerContract {
  visible: boolean;
  state: PublicSystemState;
  severity: "none" | "warning" | "error" | "info";
  badgeText: string;
  title: string;
  message: string;
  retryAfterSeconds?: number;
  dismissible: boolean;
  capabilities: PublicCapabilitiesView;
  websocketEvent: {
    event: "system:status:update";
    payload: PublicSystemStatusView;
  };
}

export interface ApiRequestGateContext {
  method: string;
  path: string;
  scope?: string;
  actorRoles?: string[];
}

export interface ApiRequestGateDecision {
  allowed: boolean;
  bypassReason?: "read_only_method" | "status_or_health_route" | "admin_override";
  statusCode: 200 | 503;
  headers: Record<string, string>;
  errorPayload?: {
    type: string;
    title: string;
    status: 503;
    detail: string;
    errorCode: "SERVICE_UNAVAILABLE";
    state: PublicSystemState;
    scope?: string;
    retryable: true;
    retryAfterSeconds?: number;
    remediation: string;
  };
}

export interface BackgroundJobGateContext {
  jobType: string;
  scope?: string;
  priority?: "low" | "normal" | "high" | "critical";
  isEssentialRecovery?: boolean;
}

export interface BackgroundJobGateDecision {
  decision: "execute" | "execute_with_backoff" | "defer";
  jobType: string;
  resolvedScope: string;
  state: PublicSystemState;
  backoffMultiplier: number;
  delayMs: number;
  retryAfterSeconds?: number;
  reason: string;
}

export interface ComputeStatusInput {
  activePauses?: ActivePauseRecordInput[];
  maintenanceWindow?: MaintenanceWindowInput | null;
  manualDegradations?: ManualDegradationInput[];
  readiness?: ReadinessSnapshotInput | null;
  dependencyReport?: DependencyReportSnapshotInput | null;
  stateHistory?: StateTransitionEntry[];
  env?: Record<string, string | undefined>;
  now?: Date;
}

// ---------------------------------------------------------------------------
// Secret Redaction & Sanitization Functions
// ---------------------------------------------------------------------------

/**
 * Checks whether a string contains any raw secret, credential, connection URL,
 * private key, SQL statement, stack trace, or internal IP address.
 */

