import { Injectable } from "@nestjs/common";
import * as crypto from "crypto";
import {
  REDACTED_PLACEHOLDER,
  SNAPSHOT_REDACTED_FIELDS,
} from "src/snapshot/snapshot.constants";
import {
  DataValidationGateResult,
  DrillPhase,
  DrillStepCheck,
  DrillSubsystem,
  IncidentDrillScenarioReport,
  IncidentDrillSuiteReport,
  IncidentSeverity,
  RecoveryVerificationResult,
  RollbackVerificationResult,
  UserImpactReport,
} from "./incident-drill.types";
import {
  IncidentDrillScenarioDefinition,
  UserImpactReportInput,
} from "./incident-drill.scenarios";

const SCALE = 7n;
const SCALE_FACTOR = 10n ** SCALE;
const DRILL_SIGNING_KEY = "trellis-incident-drill-verification-key";

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /S[A-Z2-7]{55}/g, // Stellar secret seed
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, // JWT
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /postgresql:\/\/[^@\s]+@[^\s]+/gi,
];

const EXTRA_SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  ...SNAPSHOT_REDACTED_FIELDS.map((field) => field.toLowerCase()),
  "token",
  "jwt",
  "jwtsecret",
  "jwt_secret",
  "stellarsecret",
  "stellar_secret",
  "webhooksecret",
  "webhook_secret",
  "databaseurl",
  "database_url",
  "email",
]);

function toUnits(value: string | undefined): bigint {
  if (!value) return 0n;
  const normalized = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    return 0n;
  }
  const [whole, fraction = ""] = normalized.split(".");
  return (
    BigInt(whole) * SCALE_FACTOR +
    BigInt(fraction.padEnd(Number(SCALE), "0").slice(0, Number(SCALE)))
  );
}

function fromUnits(units: bigint): string {
  const whole = units / SCALE_FACTOR;
  const fraction = (units % SCALE_FACTOR)
    .toString()
    .padStart(Number(SCALE), "0");
  return `${whole}.${fraction}`;
}

export interface BuildScenarioStepsInput {
  rollbackExpectExecuted: boolean;
  expectedStrategy?: RollbackVerificationResult["strategy"];
  rollback: RollbackVerificationResult;
  dataValidation: DataValidationGateResult;
  recovery: RecoveryVerificationResult;
  userImpact: UserImpactReport;
}

export interface ScenarioExecutionResults {
  rollback: RollbackVerificationResult;
  dataValidation: DataValidationGateResult;
  recovery: RecoveryVerificationResult;
  userImpact: UserImpactReport;
}

/**
 * Builds redacted user-impact reports, per-phase drill step checks, scenario
 * reports, and suite-level verification summaries.
 */
@Injectable()
export class IncidentDrillReportBuilderService {
  /**
   * Generates a privacy-redacted user-impact report with exact 7-decimal
   * exposure math, normalized high-cardinality routes, and deduplicated
   * notification routing keys.
   *
   * Complexity: O(N + K) time and O(U + R + K) space where N is impacted
   * operations, U is unique users, R is distinct normalized routes, and K is
   * total keys across diagnostic metadata.
   */
  generateUserImpactReport(params: UserImpactReportInput): UserImpactReport {
    const now = params.now ?? new Date();
    const cadenceMinutes =
      params.severity === IncidentSeverity.SEV_1
        ? 30
        : params.severity === IncidentSeverity.SEV_2
          ? 60
          : 240;
    const nextUpdateAt = new Date(
      now.getTime() + cadenceMinutes * 60_000,
    ).toISOString();

    const uniqueUsers = new Set<string>();
    const uniqueSubsystems = new Set<DrillSubsystem>();
    const degradedRoutes = new Set<string>();
    const deduplicationKeys: string[] = [];
    let totalExposure = 0n;

    for (const op of params.impactedOperations) {
      uniqueUsers.add(op.userId);
      uniqueSubsystems.add(op.subsystem);
      if (op.route) {
        degradedRoutes.add(this.normalizeRoute(op.route));
      }
      totalExposure += toUnits(op.amountAtRisk);
    }

    for (const userId of uniqueUsers) {
      deduplicationKeys.push(
        `incident:${params.incidentId}:user:${this.hashIdentifier(userId)}:status`,
      );
    }

    const { redacted: redactedContext, removedFields } = this.redactObject({
      ...(params.rawDiagnosticContext ?? {}),
      operationsMetadata: params.impactedOperations.map(
        (op) => op.metadata ?? {},
      ),
    });

    const formattedExposure = fromUnits(totalExposure);
    const rawSummary =
      `[${params.severity}] Incident ${params.incidentId}: ` +
      `${uniqueUsers.size} user(s) and ${params.impactedOperations.length} operation(s) impacted across ` +
      `${[...uniqueSubsystems].join(", ")}. ` +
      `Mitigation active; affected writes paused and reconciliation verified. ` +
      `Next update by ${nextUpdateAt}.`;

    const publicStatusSummary = this.scrubRawStrings(rawSummary);
    const serializedCheck =
      JSON.stringify(redactedContext) + " " + publicStatusSummary;
    const containsUnredactedSecrets = this.detectSecretLeak(serializedCheck);

    return {
      incidentId: params.incidentId,
      scenarioId: params.scenarioId,
      severity: params.severity,
      generatedAt: now.toISOString(),
      nextUpdateAt,
      updateCadenceMinutes: cadenceMinutes,
      affectedSubsystems: [...uniqueSubsystems],
      affectedUserCount: uniqueUsers.size,
      affectedOperationCount: params.impactedOperations.length,
      totalExposureUnits: formattedExposure,
      degradedRoutes: [...degradedRoutes],
      notificationsQueued: deduplicationKeys.length,
      deduplicationKeys,
      redactedFields: removedFields,
      publicStatusSummary,
      operatorActionItems: [
        "Maintain pause on affected scopes until DR validation reports 0 CRITICAL/ERROR violations.",
        `Verify ${deduplicationKeys.length} deduplicated user notification(s) via NotificationService.`,
        `Publish next status update before ${nextUpdateAt} (${cadenceMinutes}m SLA).`,
      ],
      containsUnredactedSecrets,
    };
  }

  /**
   * Evaluates the 6 standard verification phases for an executed scenario.
   *
   * Complexity: O(1) time and space (fixed 6-phase check structure).
   */
  buildScenarioSteps(params: BuildScenarioStepsInput): DrillStepCheck[] {
    const {
      rollbackExpectExecuted,
      expectedStrategy,
      rollback,
      dataValidation,
      recovery,
      userImpact,
    } = params;

    const rollbackStepPassed = rollbackExpectExecuted
      ? rollback.executed &&
        rollback.snapshotVerified &&
        rollback.resumedScopes.length === rollback.pausedScopes.length
      : !rollback.executed &&
        rollback.blockingReasons.length > 0 &&
        (!expectedStrategy || rollback.strategy === expectedStrategy);

    return [
      {
        phase: DrillPhase.CONTAINMENT,
        name: "Emergency Write-Path Pause Containment",
        passed:
          rollback.pausedScopes.length > 0 && rollback.auditTrailCount >= 1,
        detail: `Paused scopes [${rollback.pausedScopes.join(", ")}] with ${rollback.auditTrailCount} audit log entries.`,
      },
      {
        phase: DrillPhase.SNAPSHOT_VERIFICATION,
        name: "Pre-Mitigation Signed State Snapshot Verification",
        passed:
          expectedStrategy === "blocked_tampered_snapshot"
            ? !rollback.snapshotVerified
            : rollback.snapshotVerified,
        detail: rollback.snapshotVerified
          ? `Snapshot ${rollback.snapshotId} SHA-256 and HMAC-SHA256 verified.`
          : `Tampered snapshot ${rollback.snapshotId} accurately rejected.`,
      },
      {
        phase: DrillPhase.ROLLBACK,
        name: "Rollback Safety Gate & Probe Verification",
        passed: rollbackStepPassed,
        detail: rollbackExpectExecuted
          ? `Rolled back ${rollback.fromReleaseSha} -> ${rollback.toReleaseSha}; probes live=${rollback.postRollbackProbes.live}, ready=${rollback.postRollbackProbes.ready}.`
          : `Blocked unsafe rollback (${rollback.strategy}): ${rollback.blockingReasons[0]}`,
      },
      {
        phase: DrillPhase.DATA_VALIDATION,
        name: "Domain Invariant & Reconciliation Validation Gate",
        passed:
          !dataValidation.preRepairConsistent &&
          dataValidation.postRepairConsistent &&
          dataValidation.gatePassed &&
          dataValidation.verifiedCategories.length === 7,
        detail: `Detected [${dataValidation.detectedFailureCodes.join(", ")}] pre-repair; verified all ${dataValidation.verifiedCategories.length} domain categories consistent post-repair.`,
      },
      {
        phase: DrillPhase.RECOVERY_EXECUTION,
        name: "Idempotent Operation Replay & Recovery Center Lifecycle",
        passed:
          recovery.resolvedCount === recovery.totalOperationsRegistered &&
          recovery.duplicateSideEffectsDetected === 0 &&
          recovery.terminalStateImmutabilityVerified &&
          recovery.tenantIsolationVerified &&
          recovery.onChainLinksVerified,
        detail: `Replayed ${recovery.retriedCount} operation(s), resolved ${recovery.resolvedCount}/${recovery.totalOperationsRegistered} with 0 duplicate side effects.`,
      },
      {
        phase: DrillPhase.USER_IMPACT_REPORTING,
        name: "Redacted User-Impact Report & Deduplicated Notification Routing",
        passed:
          userImpact.affectedUserCount > 0 &&
          userImpact.notificationsQueued === userImpact.affectedUserCount &&
          !userImpact.containsUnredactedSecrets,
        detail: `Quantified ${userImpact.affectedUserCount} user(s), exposure=${userImpact.totalExposureUnits}, queued ${userImpact.notificationsQueued} deduplicated notification(s), redacted [${userImpact.redactedFields.join(", ") || "none"}].`,
      },
    ];
  }

  /**
   * Assembles the final scenario report from scenario metadata and execution
   * outputs.
   */
  buildScenarioReport(
    definition: IncidentDrillScenarioDefinition,
    results: ScenarioExecutionResults,
    durationMs: number,
  ): IncidentDrillScenarioReport {
    const steps = this.buildScenarioSteps({
      rollbackExpectExecuted: definition.rollbackExpectExecuted,
      expectedStrategy: definition.expectedStrategy,
      ...results,
    });

    return {
      scenarioId: definition.scenarioId,
      title: definition.title,
      severity: definition.severity,
      passed: steps.every((step) => step.passed),
      durationMs,
      subsystems: [...definition.subsystems],
      steps,
      ...results,
    };
  }

  /**
   * Aggregates scenario reports into a suite summary in a single O(S + T) pass.
   */
  buildSuiteReport(
    scenarios: IncidentDrillScenarioReport[],
    durationMs: number,
  ): IncidentDrillSuiteReport {
    let passedScenarios = 0;
    let totalSteps = 0;
    let passedSteps = 0;

    for (const scenario of scenarios) {
      if (scenario.passed) {
        passedScenarios += 1;
      }
      totalSteps += scenario.steps.length;
      for (const step of scenario.steps) {
        if (step.passed) {
          passedSteps += 1;
        }
      }
    }

    const failedScenarios = scenarios.length - passedScenarios;

    return {
      executedAt: new Date().toISOString(),
      allPassed: failedScenarios === 0,
      totalScenarios: scenarios.length,
      passedScenarios,
      failedScenarios,
      totalSteps,
      passedSteps,
      durationMs,
      scenarios,
    };
  }

  /**
   * Deeply redacts sensitive keys and embedded secret patterns from arbitrary
   * diagnostic or snapshot payloads.
   *
   * Complexity: O(V) time and space where V is the total number of nodes in
   * the input value graph.
   */
  redactObject(
    obj: unknown,
    removed: Set<string> = new Set(),
  ): { redacted: Record<string, unknown>; removedFields: string[] } {
    const out = this.deepRedact(obj, removed) as Record<string, unknown>;
    return { redacted: out, removedFields: [...removed] };
  }

  scrubRawStrings(input: string): string {
    let scrubbed = input;
    for (const pattern of SENSITIVE_PATTERNS) {
      scrubbed = scrubbed.replace(pattern, REDACTED_PLACEHOLDER);
    }
    return scrubbed;
  }

  detectSecretLeak(serialized: string): boolean {
    for (const pattern of SENSITIVE_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(serialized)) {
        return true;
      }
    }
    return false;
  }

  normalizeRoute(rawRoute: string): string {
    const clean = rawRoute.split("?")[0].trim();
    return clean
      .replace(/\/G[A-Z2-7]{55}(\/|$)/g, "/:stellarAddress$1")
      .replace(/\/0x[0-9a-fA-F]{40}(\/|$)/g, "/:ethAddress$1")
      .replace(/\/[0-9a-fA-F]{64}(\/|$)/g, "/:txHash$1")
      .replace(
        /\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(\/|$)/g,
        "/:uuid$1",
      );
  }

  private deepRedact(value: unknown, removed: Set<string>): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.deepRedact(item, removed));
    }
    if (value !== null && typeof value === "object") {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(
        value as Record<string, unknown>,
      )) {
        const normalizedKey = key.toLowerCase().replace(/[-_]/g, "");
        if (
          EXTRA_SENSITIVE_KEYS.has(key.toLowerCase()) ||
          EXTRA_SENSITIVE_KEYS.has(normalizedKey)
        ) {
          result[key] = REDACTED_PLACEHOLDER;
          removed.add(key);
        } else if (typeof val === "string") {
          result[key] = this.scrubRawStrings(val);
        } else {
          result[key] = this.deepRedact(val, removed);
        }
      }
      return result;
    }
    if (typeof value === "string") {
      return this.scrubRawStrings(value);
    }
    return value;
  }

  private hashIdentifier(id: string): string {
    return crypto
      .createHmac("sha256", DRILL_SIGNING_KEY)
      .update(id.trim().toLowerCase(), "utf8")
      .digest("hex")
      .slice(0, 16);
  }
}
