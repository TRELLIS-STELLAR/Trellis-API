export type KycTier = 0 | 1 | 2 | 3;

export type KycVerificationStatus =
  | "PENDING_VERIFICATION"
  | "ACTIVE"
  | "REATTESTATION_REQUIRED"
  | "EXPIRED"
  | "REJECTED"
  | "ROLLED_BACK";

export type KycActorRole = "USER" | "COMPLIANCE_OFFICER" | "ADMIN" | "SYSTEM";

export interface KycActor {
  id: string;
  role: KycActorRole;
}

export interface KycSubjectState {
  subjectId: string;
  currentTier: KycTier;
  status: KycVerificationStatus;
  attestedAt: string | null;
  expiresAt: string | null;
  reattestationWindowStartAt: string | null;
  lastVerificationId: string | null;
}

export interface KycUpgradeRequestInput {
  subjectId: string;
  targetTier: KycTier;
  evidenceHash: string;
  idempotencyKey?: string;
}

export interface KycVerificationRecord {
  verificationId: string;
  subjectId: string;
  previousTier: KycTier;
  targetTier: KycTier;
  status: KycVerificationStatus;
  evidenceHash: string;
  requestedBy: string;
  reviewedBy: string | null;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  alreadyProcessed?: boolean;
}

export interface KycReattestationInput {
  subjectId: string;
  evidenceHash: string;
  idempotencyKey?: string;
}

export class KycWorkflowValidationError extends Error {
  readonly code = "KYC_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "KycWorkflowValidationError";
  }
}

export class KycWorkflowStateError extends Error {
  readonly code = "KYC_INVALID_STATE";
  constructor(message: string) {
    super(message);
    this.name = "KycWorkflowStateError";
  }
}

export class KycAuthorizationError extends Error {
  readonly code = "KYC_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "KycAuthorizationError";
  }
}

const DEFAULT_TIER_TTL_MS: Record<1 | 2 | 3, number> = {
  1: 365 * 24 * 60 * 60 * 1000,
  2: 180 * 24 * 60 * 60 * 1000,
  3: 90 * 24 * 60 * 60 * 1000,
};
const REATTESTATION_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

export class KycTierWorkflowService {
  private readonly subjects = new Map<string, KycSubjectState>();
  private readonly verifications = new Map<string, KycVerificationRecord>();
  private readonly idempotency = new Map<string, KycVerificationRecord>();
  private seq = 0;

  getSubjectState(subjectId: string): KycSubjectState {
    const clean = subjectId?.trim();
    if (!clean) throw new KycWorkflowValidationError("subjectId is required");
    return (
      this.subjects.get(clean) ?? {
        subjectId: clean,
        currentTier: 0,
        status: "EXPIRED",
        attestedAt: null,
        expiresAt: null,
        reattestationWindowStartAt: null,
        lastVerificationId: null,
      }
    );
  }

  requestTierUpgrade(
    actor: KycActor,
    input: KycUpgradeRequestInput,
    now: Date = new Date(),
  ): KycVerificationRecord {
    const subjectId = input.subjectId?.trim();
    if (!subjectId) throw new KycWorkflowValidationError("subjectId is required");
    if (![1, 2, 3].includes(input.targetTier)) {
      throw new KycWorkflowValidationError(`targetTier must be 1, 2, or 3 (got ${input.targetTier})`);
    }
    const evidenceHash = input.evidenceHash?.trim();
    if (!evidenceHash || evidenceHash.length < 8) {
      throw new KycWorkflowValidationError("evidenceHash must be at least 8 characters");
    }

    if (actor.role === "USER" && actor.id !== subjectId) {
      throw new KycAuthorizationError("Users may only request KYC upgrades for their own account");
    }

    const idemKey = input.idempotencyKey?.trim()
      ? `req:${subjectId}:${input.idempotencyKey.trim()}`
      : null;
    if (idemKey && this.idempotency.has(idemKey)) {
      return { ...this.idempotency.get(idemKey)!, alreadyProcessed: true };
    }

    const state = this.getSubjectState(subjectId);
    if (input.targetTier <= state.currentTier && state.status === "ACTIVE") {
      throw new KycWorkflowValidationError(
        `targetTier (${input.targetTier}) must exceed current active tier (${state.currentTier})`,
      );
    }

    this.seq += 1;
    const verificationId = `kyc-ver-${this.seq}`;
    const iso = now.toISOString();
    const record: KycVerificationRecord = {
      verificationId,
      subjectId,
      previousTier: state.currentTier,
      targetTier: input.targetTier,
      status: "PENDING_VERIFICATION",
      evidenceHash,
      requestedBy: actor.id,
      reviewedBy: null,
      reason: null,
      createdAt: iso,
      updatedAt: iso,
      expiresAt: null,
    };
    this.verifications.set(verificationId, record);
    if (idemKey) this.idempotency.set(idemKey, record);
    return { ...record, alreadyProcessed: false };
  }

  completeVerification(
    actor: KycActor,
    verificationId: string,
    decision: { approve: boolean; reason?: string; idempotencyKey?: string },
    now: Date = new Date(),
  ): KycVerificationRecord {
    if (!["COMPLIANCE_OFFICER", "ADMIN", "SYSTEM"].includes(actor.role)) {
      throw new KycAuthorizationError("Only compliance officers or admins may review KYC verifications");
    }

    const idemKey = decision.idempotencyKey?.trim()
      ? `rev:${verificationId}:${decision.idempotencyKey.trim()}`
      : null;
    if (idemKey && this.idempotency.has(idemKey)) {
      return { ...this.idempotency.get(idemKey)!, alreadyProcessed: true };
    }

    const record = this.verifications.get(verificationId);
    if (!record) {
      throw new KycWorkflowValidationError(`Unknown verificationId: ${verificationId}`);
    }
    if (record.status !== "PENDING_VERIFICATION") {
      throw new KycWorkflowStateError(
        `Verification ${verificationId} cannot be reviewed in status ${record.status}`,
      );
    }

    const iso = now.toISOString();
    if (decision.approve) {
      const ttl = DEFAULT_TIER_TTL_MS[record.targetTier as 1 | 2 | 3];
      const expiresAtMs = now.getTime() + ttl;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const windowStart = new Date(expiresAtMs - REATTESTATION_GRACE_MS).toISOString();
      record.status = "ACTIVE";
      record.reviewedBy = actor.id;
      record.reason = decision.reason ?? "approved";
      record.updatedAt = iso;
      record.expiresAt = expiresAt;

      this.subjects.set(record.subjectId, {
        subjectId: record.subjectId,
        currentTier: record.targetTier,
        status: "ACTIVE",
        attestedAt: iso,
        expiresAt,
        reattestationWindowStartAt: windowStart,
        lastVerificationId: record.verificationId,
      });
    } else {
      record.status = "REJECTED";
      record.reviewedBy = actor.id;
      record.reason = decision.reason ?? "rejected";
      record.updatedAt = iso;
    }

    if (idemKey) this.idempotency.set(idemKey, record);
    return { ...record, alreadyProcessed: false };
  }

  evaluateExpiryAndReattestation(subjectId: string, now: Date = new Date()): KycSubjectState {
    const state = this.getSubjectState(subjectId);
    if (!state.expiresAt || state.currentTier === 0) return state;

    const nowMs = now.getTime();
    const expMs = Date.parse(state.expiresAt);
    const windowMs = state.reattestationWindowStartAt
      ? Date.parse(state.reattestationWindowStartAt)
      : expMs - REATTESTATION_GRACE_MS;

    if (nowMs >= expMs) {
      const updated: KycSubjectState = {
        ...state,
        currentTier: 0,
        status: "EXPIRED",
      };
      this.subjects.set(subjectId, updated);
      return updated;
    }

    if (nowMs >= windowMs && state.status === "ACTIVE") {
      const updated: KycSubjectState = {
        ...state,
        status: "REATTESTATION_REQUIRED",
      };
      this.subjects.set(subjectId, updated);
      return updated;
    }

    return state;
  }

  reattest(
    actor: KycActor,
    input: KycReattestationInput,
    now: Date = new Date(),
  ): KycSubjectState {
    const subjectId = input.subjectId?.trim();
    if (!subjectId) throw new KycWorkflowValidationError("subjectId is required");
    if (actor.role === "USER" && actor.id !== subjectId) {
      throw new KycAuthorizationError("Users may only re-attest their own KYC tier");
    }
    const evidenceHash = input.evidenceHash?.trim();
    if (!evidenceHash || evidenceHash.length < 8) {
      throw new KycWorkflowValidationError("evidenceHash must be at least 8 characters");
    }

    const state = this.getSubjectState(subjectId);
    const lastVer = state.lastVerificationId ? this.verifications.get(state.lastVerificationId) : undefined;
    const tierToRestore = (state.currentTier > 0 ? state.currentTier : lastVer?.targetTier ?? 0) as KycTier;
    if (tierToRestore === 0) {
      throw new KycWorkflowStateError("Subject has no prior tier to re-attest");
    }

    const ttl = DEFAULT_TIER_TTL_MS[tierToRestore as 1 | 2 | 3];
    const expiresAtMs = now.getTime() + ttl;
    const updated: KycSubjectState = {
      subjectId,
      currentTier: tierToRestore,
      status: "ACTIVE",
      attestedAt: now.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      reattestationWindowStartAt: new Date(expiresAtMs - REATTESTATION_GRACE_MS).toISOString(),
      lastVerificationId: state.lastVerificationId,
    };
    this.subjects.set(subjectId, updated);
    return updated;
  }

  rollbackUpgrade(
    actor: KycActor,
    verificationId: string,
    reason: string,
    now: Date = new Date(),
  ): KycVerificationRecord {
    if (!["COMPLIANCE_OFFICER", "ADMIN"].includes(actor.role)) {
      throw new KycAuthorizationError("Only compliance officers or admins may rollback KYC upgrades");
    }
    const record = this.verifications.get(verificationId);
    if (!record) throw new KycWorkflowValidationError(`Unknown verificationId: ${verificationId}`);
    if (record.status !== "ACTIVE") {
      throw new KycWorkflowStateError(`Only ACTIVE verifications can be rolled back (got ${record.status})`);
    }
    record.status = "ROLLED_BACK";
    record.reason = reason;
    record.updatedAt = now.toISOString();

    const current = this.getSubjectState(record.subjectId);
    this.subjects.set(record.subjectId, {
      ...current,
      currentTier: record.previousTier,
      status: record.previousTier === 0 ? "EXPIRED" : "ACTIVE",
    });
    return { ...record };
  }

  async verifyWithRetry(
    provider: () => Promise<boolean>,
    maxAttempts = 3,
  ): Promise<boolean> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await provider();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }
}
