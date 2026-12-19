import { OperationType } from "src/common/contract/types/trellis-contract.types";
import {
  DrillScenarioId,
  DrillSubsystem,
  ImpactedOperationRecord,
  IncidentSeverity,
  InjectedSqlState,
  MigrationRollbackCheckInput,
  ProbeStatusSnapshot,
  RecoveryOperationInput,
  RollbackVerificationResult,
} from "./incident-drill.types";

export interface RollbackVerificationInput {
  scopesToPause: string[];
  migrationCheck: MigrationRollbackCheckInput;
  snapshotPayload: Record<string, unknown>;
  tamperSnapshotAfterCapture?: boolean;
  postRollbackProbes?: ProbeStatusSnapshot;
}

export interface DataValidationInput {
  preRepairState: InjectedSqlState;
  postRepairState: InjectedSqlState;
  reconciliationMatchedCount?: number;
  reconciliationUnmatchedCount?: number;
  reconciliationCriticalCount?: number;
}

export interface UserImpactReportInput {
  incidentId: string;
  scenarioId: DrillScenarioId;
  severity: IncidentSeverity;
  impactedOperations: ImpactedOperationRecord[];
  rawDiagnosticContext?: Record<string, unknown>;
  now?: Date;
}

export interface IncidentDrillScenarioDefinition {
  readonly scenarioId: DrillScenarioId;
  readonly incidentId: string;
  readonly title: string;
  readonly severity: IncidentSeverity;
  readonly subsystems: readonly DrillSubsystem[];
  readonly rollback: RollbackVerificationInput;
  readonly dataValidation: DataValidationInput;
  readonly recoveryOperations: readonly RecoveryOperationInput[];
  readonly impactedOperations: readonly ImpactedOperationRecord[];
  readonly rawDiagnosticContext?: Record<string, unknown>;
  readonly rollbackExpectExecuted: boolean;
  readonly expectedStrategy?: RollbackVerificationResult["strategy"];
}

/** Deterministic execution order for the full incident drill suite. */
export const DRILL_SCENARIO_ORDER: readonly DrillScenarioId[] = [
  DrillScenarioId.SEV1_SETTLEMENT_AND_PORTFOLIO_DRIFT,
  DrillScenarioId.SEV1_AUTH_KEY_ROTATION_AND_SESSION_CONTAINMENT,
  DrillScenarioId.SEV2_DEFI_ORACLE_STALE_FEED_AND_ROLLBACK,
  DrillScenarioId.EDGE_CASE_UNSAFE_SCHEMA_ROLLBACK_BLOCKED,
  DrillScenarioId.EDGE_CASE_TAMPERED_SNAPSHOT_REJECTED,
];

/**
 * Declarative incident drill scenario definitions indexed by scenario ID for
 * O(1) dispatch without duplicating orchestration code.
 */
export const INCIDENT_DRILL_SCENARIOS: Readonly<
  Record<DrillScenarioId, IncidentDrillScenarioDefinition>
> = {
  [DrillScenarioId.SEV1_SETTLEMENT_AND_PORTFOLIO_DRIFT]: {
    scenarioId: DrillScenarioId.SEV1_SETTLEMENT_AND_PORTFOLIO_DRIFT,
    incidentId: "INC-2026-001",
    title: "SEV-1 Settlement Mismatch & Portfolio Valuation Drift Recovery",
    severity: IncidentSeverity.SEV_1,
    subsystems: [
      DrillSubsystem.SETTLEMENT,
      DrillSubsystem.PORTFOLIO,
      DrillSubsystem.NOTIFICATIONS,
      DrillSubsystem.OBSERVABILITY,
    ],
    rollback: {
      scopesToPause: ["payments", "settlements"],
      migrationCheck: {
        currentReleaseSha: "sha256:bad9012f",
        targetReleaseSha: "sha256:good8811a",
        currentMigrationVersion: "1729000002-AddPortfolioIndex",
        targetMigrationVersion: "1729000001-BaseSchema",
        hasDestructiveSchemaChanges: false,
        openApiContractCompatible: true,
      },
      snapshotPayload: {
        incidentId: "INC-2026-001",
        scope: "settlements",
        jwtSecret: "super-secret-jwt-token-do-not-leak",
        privateKey:
          "SB777777777777777777777777777777777777777777777777777777",
        invoicesChecked: 25,
      },
    },
    dataValidation: {
      preRepairState: {
        settledInvoiceMismatches: 2,
        orphanedPortfolioAssets: 1,
      },
      postRepairState: {
        settledInvoiceMismatches: 0,
        orphanedPortfolioAssets: 0,
      },
      reconciliationMatchedCount: 25,
      reconciliationUnmatchedCount: 0,
      reconciliationCriticalCount: 0,
    },
    recoveryOperations: [
      {
        operationId: "op-settle-101",
        operationType: OperationType.Payment,
        userId: "usr-101",
        title: "Stellar Invoice Settlement Retry",
        description: "Re-verify settled amount against Horizon ledger.",
        idempotencyKey: "idem-settle-101",
      },
      {
        operationId: "op-port-102",
        operationType: OperationType.Rebalancing,
        userId: "usr-102",
        title: "Portfolio Valuation Re-sync",
        description: "Recalculate portfolio totalValue from verified holdings.",
        idempotencyKey: "idem-port-102",
      },
    ],
    impactedOperations: [
      {
        userId: "usr-101",
        operationId: "op-settle-101",
        subsystem: DrillSubsystem.SETTLEMENT,
        amountAtRisk: "1250.5000000",
        assetCode: "USDC",
        route:
          "/api/v1/reconcile/tx/9cc3bcab9450390ce5e214045a41e70e6d4a920f2bbc3e5d873c90eadfb7e45c",
        metadata: {
          token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
        },
      },
      {
        userId: "usr-102",
        operationId: "op-port-102",
        subsystem: DrillSubsystem.PORTFOLIO,
        amountAtRisk: "749.5000000",
        assetCode: "XLM",
        route:
          "/api/v1/portfolios/a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d/assets",
      },
    ],
    rawDiagnosticContext: {
      password: "admin-password",
      authorization: "Bearer secret-jwt",
    },
    rollbackExpectExecuted: true,
  },

  [DrillScenarioId.SEV1_AUTH_KEY_ROTATION_AND_SESSION_CONTAINMENT]: {
    scenarioId:
      DrillScenarioId.SEV1_AUTH_KEY_ROTATION_AND_SESSION_CONTAINMENT,
    incidentId: "INC-2026-002",
    title: "SEV-1 Auth Key Exposure Containment, Rotation & Wallet Audit",
    severity: IncidentSeverity.SEV_1,
    subsystems: [
      DrillSubsystem.AUTH,
      DrillSubsystem.NOTIFICATIONS,
      DrillSubsystem.OBSERVABILITY,
    ],
    rollback: {
      scopesToPause: ["all"],
      migrationCheck: {
        currentReleaseSha: "sha256:auth5501",
        targetReleaseSha: "sha256:auth5499",
        currentMigrationVersion: "1729000005-ApiKeyRotation",
        targetMigrationVersion: "1729000005-ApiKeyRotation",
        hasDestructiveSchemaChanges: false,
        openApiContractCompatible: true,
      },
      snapshotPayload: {
        incidentId: "INC-2026-002",
        scope: "auth",
        apiKey: "tk_live_99999999999999999",
        secret: "signing-key-old",
      },
    },
    dataValidation: {
      preRepairState: {
        orphanedWallets: 2,
        invalidStellarKeys: 1,
      },
      postRepairState: {
        orphanedWallets: 0,
        invalidStellarKeys: 0,
      },
    },
    recoveryOperations: [
      {
        operationId: "op-auth-201",
        operationType: OperationType.Submission,
        userId: "usr-201",
        title: "Re-verify Wallet Signature Challenge",
        description: "Replay signed challenge after key rotation.",
        idempotencyKey: "idem-auth-201",
      },
    ],
    impactedOperations: [
      {
        userId: "usr-201",
        operationId: "op-auth-201",
        subsystem: DrillSubsystem.AUTH,
        amountAtRisk: "0.0000000",
        route:
          "/api/v1/wallets/GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN/balance",
        metadata: { apiKey: "tk_live_secret_value" },
      },
    ],
    rawDiagnosticContext: {
      privateKey:
        "SBCW2ACURUSJJXAX6JUSKNA7D7H7UJJJAXD777777777777777777777",
    },
    rollbackExpectExecuted: true,
  },

  [DrillScenarioId.SEV2_DEFI_ORACLE_STALE_FEED_AND_ROLLBACK]: {
    scenarioId: DrillScenarioId.SEV2_DEFI_ORACLE_STALE_FEED_AND_ROLLBACK,
    incidentId: "INC-2026-003",
    title: "SEV-2 DeFi Adapter & Oracle Stale Feed Rollback Drill",
    severity: IncidentSeverity.SEV_2,
    subsystems: [
      DrillSubsystem.DEFI,
      DrillSubsystem.API_CONTRACTS,
      DrillSubsystem.OBSERVABILITY,
    ],
    rollback: {
      scopesToPause: ["oracle_submissions", "webhooks"],
      migrationCheck: {
        currentReleaseSha: "sha256:defi3100",
        targetReleaseSha: "sha256:defi3090",
        currentMigrationVersion: "1729000010-OracleFeed",
        targetMigrationVersion: "1729000010-OracleFeed",
        hasDestructiveSchemaChanges: false,
        openApiContractCompatible: true,
      },
      snapshotPayload: {
        incidentId: "INC-2026-003",
        scope: "defi-oracle",
        webhookSecret: "whsec_test_secret",
      },
    },
    dataValidation: {
      preRepairState: {
        malformedSignedPayloads: 3,
        orphanedDeFiPositions: 1,
      },
      postRepairState: {
        malformedSignedPayloads: 0,
        orphanedDeFiPositions: 0,
      },
    },
    recoveryOperations: [
      {
        operationId: "op-defi-301",
        operationType: OperationType.Staking,
        userId: "usr-301",
        title: "DeFi Staking Position Sync",
        description:
          "Replay staking adapter position check after oracle recovery.",
        idempotencyKey: "idem-defi-301",
      },
      {
        operationId: "op-oracle-302",
        operationType: OperationType.Submission,
        userId: "usr-302",
        title: "Oracle Signed Payload Resubmission",
        description: "Re-submit verified payload with fresh signature.",
        idempotencyKey: "idem-oracle-302",
      },
    ],
    impactedOperations: [
      {
        userId: "usr-301",
        operationId: "op-defi-301",
        subsystem: DrillSubsystem.DEFI,
        amountAtRisk: "500.0000000",
        assetCode: "XLM",
        route:
          "/api/v1/defi/0x1234567890123456789012345678901234567890/positions",
      },
      {
        userId: "usr-302",
        operationId: "op-oracle-302",
        subsystem: DrillSubsystem.API_CONTRACTS,
        amountAtRisk: "0.0000000",
        route: "/api/v1/oracle/payloads",
      },
    ],
    rollbackExpectExecuted: true,
  },

  [DrillScenarioId.EDGE_CASE_UNSAFE_SCHEMA_ROLLBACK_BLOCKED]: {
    scenarioId: DrillScenarioId.EDGE_CASE_UNSAFE_SCHEMA_ROLLBACK_BLOCKED,
    incidentId: "INC-2026-004",
    title:
      "Edge Case: Unsafe Destructive Schema Rollback Blocked & Redirected to Forward-Fix",
    severity: IncidentSeverity.SEV_2,
    subsystems: [DrillSubsystem.SETTLEMENT, DrillSubsystem.API_CONTRACTS],
    rollback: {
      scopesToPause: ["payments", "settlements"],
      migrationCheck: {
        currentReleaseSha: "sha256:mig9999",
        targetReleaseSha: "sha256:mig9990",
        currentMigrationVersion: "1729000020-DropLegacyColumn",
        targetMigrationVersion: "1729000019-LegacyColumnPresent",
        hasDestructiveSchemaChanges: true,
        openApiContractCompatible: true,
      },
      snapshotPayload: {
        incidentId: "INC-2026-004",
        scope: "schema-migration",
      },
    },
    dataValidation: {
      preRepairState: { settledInvoiceMismatches: 1 },
      postRepairState: { settledInvoiceMismatches: 0 },
    },
    recoveryOperations: [
      {
        operationId: "op-mig-401",
        operationType: OperationType.Payment,
        userId: "usr-401",
        title: "Forward-Fix Post-Migration Payment Verification",
        description: "Verify payment after forward-fix migration applied.",
        idempotencyKey: "idem-mig-401",
      },
    ],
    impactedOperations: [
      {
        userId: "usr-401",
        operationId: "op-mig-401",
        subsystem: DrillSubsystem.SETTLEMENT,
        amountAtRisk: "100.0000000",
        route: "/api/v1/reconcile/stellar/invoice",
      },
    ],
    rollbackExpectExecuted: false,
    expectedStrategy: "forward_fix_required",
  },

  [DrillScenarioId.EDGE_CASE_TAMPERED_SNAPSHOT_REJECTED]: {
    scenarioId: DrillScenarioId.EDGE_CASE_TAMPERED_SNAPSHOT_REJECTED,
    incidentId: "INC-2026-005",
    title: "Edge Case: Tampered Pre-Rollback Snapshot Detected and Rejected",
    severity: IncidentSeverity.SEV_2,
    subsystems: [DrillSubsystem.OBSERVABILITY, DrillSubsystem.AUTH],
    rollback: {
      scopesToPause: ["exports", "settlements"],
      migrationCheck: {
        currentReleaseSha: "sha256:snap1002",
        targetReleaseSha: "sha256:snap1001",
        currentMigrationVersion: "1729000001-BaseSchema",
        targetMigrationVersion: "1729000001-BaseSchema",
        hasDestructiveSchemaChanges: false,
        openApiContractCompatible: true,
      },
      snapshotPayload: {
        incidentId: "INC-2026-005",
        scope: "full",
        secret: "do-not-expose",
      },
      tamperSnapshotAfterCapture: true,
    },
    dataValidation: {
      preRepairState: { orphanedWallets: 1 },
      postRepairState: { orphanedWallets: 0 },
    },
    recoveryOperations: [
      {
        operationId: "op-snap-501",
        operationType: OperationType.Submission,
        userId: "usr-501",
        title: "Re-capture Clean State Snapshot",
        description: "Capture fresh untampered snapshot before recovery.",
        idempotencyKey: "idem-snap-501",
      },
    ],
    impactedOperations: [
      {
        userId: "usr-501",
        operationId: "op-snap-501",
        subsystem: DrillSubsystem.OBSERVABILITY,
        amountAtRisk: "0.0000000",
        route: "/api/v1/snapshots/verify",
      },
    ],
    rollbackExpectExecuted: false,
    expectedStrategy: "blocked_tampered_snapshot",
  },
};
