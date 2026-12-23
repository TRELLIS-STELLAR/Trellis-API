import {
  evaluateReleaseGate,
  type ReleaseGateDecision,
  type ReleaseGateEvidence,
  type ReleaseGateOptions,
} from "./release-gate";
import { executeSmokeTestsWithRetry } from "./release-readiness.checker";
import type {
  SmokeProbe,
  SmokeTestOptions,
  SmokeTestReport,
} from "./release-readiness.types";

export type ReleaseActorRole = "USER" | "RELEASE_MANAGER" | "ADMIN" | "CI";

export interface ReleaseActor {
  id: string;
  role: ReleaseActorRole;
}

export class ReleaseReadinessAuthorizationError extends Error {
  readonly code = "RELEASE_GATE_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "ReleaseReadinessAuthorizationError";
  }
}

export class ReleaseReadinessValidationError extends Error {
  readonly code = "RELEASE_GATE_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ReleaseReadinessValidationError";
  }
}

export interface ReleaseReadinessRunReport {
  releaseId: string;
  overallStatus: "READY" | "BLOCKED" | "REVOKED";
  alreadyProcessed: boolean;
  gateDecision: ReleaseGateDecision;
  smokeReport: SmokeTestReport;
  blockingSummary: string[];
  evaluatedBy: string;
  evaluatedAt: string;
  revokedReason: string | null;
}

/**
 * Combines static release gate evidence with live retryable preflight smoke
 * probes, authorization checks, idempotency, and sign-off revocation (#629).
 */
export class ReleaseReadinessCoordinator {
  private readonly reports = new Map<string, ReleaseReadinessRunReport>();
  private readonly byIdempotencyKey = new Map<string, string>();

  async evaluate(
    actor: ReleaseActor,
    evidence: ReleaseGateEvidence,
    probes: SmokeProbe[] = [],
    options: {
      gateOptions?: ReleaseGateOptions;
      smokeOptions?: SmokeTestOptions;
      idempotencyKey?: string;
    } = {},
  ): Promise<ReleaseReadinessRunReport> {
    if (!actor?.id?.trim() || !["RELEASE_MANAGER", "ADMIN", "CI"].includes(actor.role)) {
      throw new ReleaseReadinessAuthorizationError(
        "Only release managers, admins, or CI runners may execute release readiness gates",
      );
    }
    const releaseId = evidence?.releaseId?.trim();
    if (!releaseId) {
      throw new ReleaseReadinessValidationError("releaseId is required");
    }

    const idemKey = options.idempotencyKey?.trim()
      ? `${releaseId}:${options.idempotencyKey.trim()}`
      : null;
    if (idemKey && this.byIdempotencyKey.has(idemKey)) {
      const existing = this.reports.get(this.byIdempotencyKey.get(idemKey)!)!;
      return { ...existing, alreadyProcessed: true };
    }

    const gateDecision = evaluateReleaseGate(evidence, options.gateOptions);
    const smokeReport = await executeSmokeTestsWithRetry(probes, {
      maxAttempts: options.smokeOptions?.maxAttempts ?? 3,
      backoffMs: options.smokeOptions?.backoffMs ?? 10,
      onRetry: options.smokeOptions?.onRetry,
    });

    const blockingSummary = [...gateDecision.blockingReasons];
    if (smokeReport.failedProbes > 0) {
      for (const p of smokeReport.results) {
        if (p.status === "FAILED") {
          blockingSummary.push(`[smoke:${p.name}] ${p.detail}`);
        }
      }
    }

    const now = options.gateOptions?.now ?? new Date();
    const report: ReleaseReadinessRunReport = {
      releaseId,
      overallStatus: blockingSummary.length === 0 ? "READY" : "BLOCKED",
      alreadyProcessed: false,
      gateDecision,
      smokeReport,
      blockingSummary,
      evaluatedBy: actor.id,
      evaluatedAt: now.toISOString(),
      revokedReason: null,
    };

    this.reports.set(releaseId, report);
    if (idemKey) this.byIdempotencyKey.set(idemKey, releaseId);
    return { ...report };
  }

  revokeSignOff(
    actor: ReleaseActor,
    releaseId: string,
    reason: string,
  ): ReleaseReadinessRunReport {
    if (!actor?.id?.trim() || !["RELEASE_MANAGER", "ADMIN"].includes(actor.role)) {
      throw new ReleaseReadinessAuthorizationError(
        "Only release managers or admins may revoke release readiness sign-off",
      );
    }
    if (!reason?.trim()) {
      throw new ReleaseReadinessValidationError("Revocation reason is required");
    }
    const existing = this.reports.get(releaseId);
    if (!existing) {
      throw new ReleaseReadinessValidationError(`No release readiness report found for ${releaseId}`);
    }
    existing.overallStatus = "REVOKED";
    existing.revokedReason = reason.trim();
    existing.blockingSummary = [...existing.blockingSummary, `[revoked] ${reason.trim()}`];
    return { ...existing };
  }
}
