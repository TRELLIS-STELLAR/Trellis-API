import type {
  ExplainedRiskScore,
  RiskFactor,
  RiskLevel,
  RiskThresholdViolation,
} from "./explainable-risk-scoring.service";

export const ACTION_RISK_SCORE_VERSION = 1;

export type ActionRiskActorRole = "USER" | "RISK_OFFICER" | "ADMIN" | "SYSTEM";

export interface ActionRiskActor {
  id: string;
  role: ActionRiskActorRole;
}

export interface ActionRiskSignals {
  subjectId: string;
  /** Ratio of action amount to subject's rolling daily baseline (>= 0). */
  amountToBaselineRatio: number;
  /** Number of high-impact actions submitted in the last 5 minutes (>= 0). */
  recentActionBurstCount: number;
  /** True when the counterparty/destination has never transacted with subject. */
  isNewDestination: boolean;
  /** Recent authentication or signature failures in current window (>= 0). */
  recentAuthFailures: number;
}

export interface RiskOverrideRecord {
  overrideId: string;
  subjectId: string;
  previousShouldBlock: boolean;
  overriddenBy: string;
  reason: string;
  active: boolean;
  createdAt: string;
  rolledBackAt: string | null;
}

export class ActionRiskValidationError extends Error {
  readonly code = "ACTION_RISK_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ActionRiskValidationError";
  }
}

export class ActionRiskAuthorizationError extends Error {
  readonly code = "ACTION_RISK_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "ActionRiskAuthorizationError";
  }
}

const W_AMOUNT = 0.35;
const W_BURST = 0.25;
const W_NEW_DEST = 0.15;
const W_AUTH_FAIL = 0.25;

function classifyLevel(score: number): RiskLevel {
  if (score >= 75) return "CRITICAL";
  if (score >= 50) return "HIGH";
  if (score >= 25) return "MODERATE";
  return "LOW";
}

export class ExplainableActionRiskService {
  private readonly cache = new Map<string, ExplainedRiskScore & { alreadyProcessed?: boolean }>();
  private readonly overrides = new Map<string, RiskOverrideRecord>();
  private seq = 0;

  scoreAction(
    actor: ActionRiskActor,
    signals: ActionRiskSignals,
    options: { idempotencyKey?: string; now?: Date } = {},
  ): ExplainedRiskScore & { alreadyProcessed: boolean } {
    if (!actor?.id?.trim()) {
      throw new ActionRiskAuthorizationError("Authenticated actor is required");
    }
    const subjectId = signals.subjectId?.trim();
    if (!subjectId) throw new ActionRiskValidationError("subjectId is required");

    if (actor.role === "USER" && actor.id !== subjectId) {
      throw new ActionRiskAuthorizationError("Users may only evaluate explainable risk for their own actions");
    }

    const numericFields: Array<[string, number]> = [
      ["amountToBaselineRatio", signals.amountToBaselineRatio],
      ["recentActionBurstCount", signals.recentActionBurstCount],
      ["recentAuthFailures", signals.recentAuthFailures],
    ];
    for (const [name, val] of numericFields) {
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
        throw new ActionRiskValidationError(`${name} must be a non-negative finite number`);
      }
    }

    const idemKey = options.idempotencyKey?.trim()
      ? `${subjectId}:${options.idempotencyKey.trim()}`
      : null;
    if (idemKey && this.cache.has(idemKey)) {
      const existing = this.cache.get(idemKey)!;
      return { ...existing, alreadyProcessed: true };
    }

    const normAmount = Math.min(1, signals.amountToBaselineRatio / 10);
    const normBurst = Math.min(1, signals.recentActionBurstCount / 8);
    const normDest = signals.isNewDestination ? 1 : 0;
    const normAuth = Math.min(1, signals.recentAuthFailures / 3);

    const factors: RiskFactor[] = [
      {
        name: "amount_to_baseline_ratio",
        rawValue: normAmount,
        weight: W_AMOUNT,
        contribution: Number((normAmount * W_AMOUNT * 100).toFixed(2)),
        rationale: `Requested amount is ${signals.amountToBaselineRatio.toFixed(1)}x daily baseline.`,
      },
      {
        name: "recent_action_burst",
        rawValue: normBurst,
        weight: W_BURST,
        contribution: Number((normBurst * W_BURST * 100).toFixed(2)),
        rationale: `${signals.recentActionBurstCount} high-impact action(s) observed in 5-minute window.`,
      },
      {
        name: "new_destination",
        rawValue: normDest,
        weight: W_NEW_DEST,
        contribution: Number((normDest * W_NEW_DEST * 100).toFixed(2)),
        rationale: signals.isNewDestination
          ? "Counterparty destination has no prior verified settlement history."
          : "Counterparty destination is previously verified.",
      },
      {
        name: "recent_auth_failures",
        rawValue: normAuth,
        weight: W_AUTH_FAIL,
        contribution: Number((normAuth * W_AUTH_FAIL * 100).toFixed(2)),
        rationale: `${signals.recentAuthFailures} recent authentication failure(s) recorded.`,
      },
    ].sort((a, b) => b.contribution - a.contribution || a.name.localeCompare(b.name));

    const score = Math.min(
      100,
      Number(factors.reduce((acc, f) => acc + f.contribution, 0).toFixed(2)),
    );
    const level = classifyLevel(score);

    const violations: RiskThresholdViolation[] = [];
    if (signals.recentAuthFailures >= 3) {
      violations.push({
        factor: "recent_auth_failures",
        threshold: 3,
        actual: signals.recentAuthFailures,
        severity: "block",
        rollbackDescription: "Hold execution and require step-up re-authentication; revert pending intent if unverified.",
      });
    }
    if (signals.amountToBaselineRatio >= 8) {
      violations.push({
        factor: "amount_to_baseline_ratio",
        threshold: 8,
        actual: signals.amountToBaselineRatio,
        severity: score >= 75 ? "block" : "warn",
        rollbackDescription: "Route transfer through delayed escrow window so compliance can cancel before settlement.",
      });
    }

    const activeOverride = [...this.overrides.values()].find(
      (o) => o.subjectId === subjectId && o.active,
    );
    const shouldBlock = activeOverride
      ? false
      : violations.some((v) => v.severity === "block") || level === "CRITICAL";

    const recommendedAction = shouldBlock
      ? "Block immediate execution and escalate to compliance review."
      : level === "HIGH" || level === "MODERATE"
        ? "Require step-up confirmation before execution."
        : "No action required.";

    const computedAt = (options.now ?? new Date()).toISOString();
    const result: ExplainedRiskScore = {
      score,
      level,
      scoreVersion: ACTION_RISK_SCORE_VERSION,
      factors,
      violations,
      shouldBlock,
      recommendedAction,
      computedAt,
    };

    if (idemKey) this.cache.set(idemKey, result);
    return { ...result, alreadyProcessed: false };
  }

  grantOverride(
    actor: ActionRiskActor,
    subjectId: string,
    reason: string,
    now: Date = new Date(),
  ): RiskOverrideRecord {
    if (!["RISK_OFFICER", "ADMIN"].includes(actor.role)) {
      throw new ActionRiskAuthorizationError("Only risk officers or admins may grant risk overrides");
    }
    if (!reason?.trim()) throw new ActionRiskValidationError("Override reason is required");
    this.seq += 1;
    const rec: RiskOverrideRecord = {
      overrideId: `risk-ovr-${this.seq}`,
      subjectId,
      previousShouldBlock: true,
      overriddenBy: actor.id,
      reason: reason.trim(),
      active: true,
      createdAt: now.toISOString(),
      rolledBackAt: null,
    };
    this.overrides.set(rec.overrideId, rec);
    return { ...rec };
  }

  rollbackOverride(actor: ActionRiskActor, overrideId: string, now: Date = new Date()): RiskOverrideRecord {
    if (!["RISK_OFFICER", "ADMIN"].includes(actor.role)) {
      throw new ActionRiskAuthorizationError("Only risk officers or admins may rollback risk overrides");
    }
    const rec = this.overrides.get(overrideId);
    if (!rec) throw new ActionRiskValidationError(`Unknown overrideId: ${overrideId}`);
    rec.active = false;
    rec.rolledBackAt = now.toISOString();
    return { ...rec };
  }

  async scoreWithRetry(
    actor: ActionRiskActor,
    fetchSignals: () => Promise<ActionRiskSignals>,
    maxAttempts = 3,
  ): Promise<ExplainedRiskScore & { alreadyProcessed: boolean }> {
    let lastErr: unknown;
    for (let i = 1; i <= maxAttempts; i++) {
      try {
        const signals = await fetchSignals();
        return this.scoreAction(actor, signals);
      } catch (err) {
        if (err instanceof ActionRiskValidationError || err instanceof ActionRiskAuthorizationError) {
          throw err;
        }
        lastErr = err;
      }
    }
    throw lastErr;
  }
}
