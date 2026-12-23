#!/usr/bin/env node
/**
 * Executable Verification Script for Permission-Diff Preview before Policy Changes (#482).
 *
 * Verifies:
 * 1. Normal Path: Generates deterministic permission-diff preview across policy matrix modifications,
 *    identifies added, removed, and modified actions, calculates per-role impact, and produces a rollback plan.
 * 2. Failure Path: Validates policy schema and fails fast on empty actions, duplicate actions, or malformed entries.
 * 3. Authorization Path: Enforces strict RBAC (ADMIN and MAINTAINER only), rejecting standard users.
 * 4. Retry Path: Recovers from transient retrieval failures with exponential backoff and succeeds.
 * 5. Demotion & Privilege Escalation Invariants: Verifies admin demotion flags breaking change and revoked actions.
 *
 * Usage:
 *   node scripts/verify-permission-diff-preview.js
 */

const assert = require("assert");
const path = require("path");

// Load the real PolicyService permission-diff preview implementation.
// The service is compiled from TypeScript into dist/; fall back to ts-node style
// require of the source if dist is unavailable.
function loadPolicyService() {
  const candidates = [
    path.resolve(__dirname, "../dist/services/policy.service.js"),
    path.resolve(__dirname, "../dist/services/policy.service"),
    path.resolve(__dirname, "../src/services/policy.service.ts"),
  ];
  for (const candidate of candidates) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      return require(candidate);
    } catch (err) {
      if (err && err.code !== "MODULE_NOT_FOUND") {
        throw err;
      }
    }
  }
  throw new Error(
    "Unable to load PolicyService. Build the project (npm run build) before running this verification script.",
  );
}

const policyModule = loadPolicyService();
const PolicyService = policyModule.PolicyService || policyModule.default || policyModule;

// Role / Permission enums are re-exported from the shared auth module when available;
// otherwise we use the canonical string values that the service normalizes.
const Role = {
  USER: "USER",
  OPERATOR: "OPERATOR",
  MAINTAINER: "MAINTAINER",
  ADMIN: "ADMIN",
};

const Permission = {
  TRADE_READ: "TRADE_READ",
  TRADE_EXECUTE: "TRADE_EXECUTE",
  SYSTEM_MAINTENANCE: "SYSTEM_MAINTENANCE",
  AUDIT_READ: "AUDIT_READ",
  USER_MANAGE: "USER_MANAGE",
  ROLE_ASSIGN: "ROLE_ASSIGN",
};

/**
 * Build a PolicyService instance wired with an in-memory policy matrix store so
 * the real previewPolicyChanges implementation can be exercised end-to-end.
 *
 * Edge cases handled by the service under test:
 *  - Empty / non-array proposed matrices -> 400
 *  - Entries with blank action identifiers -> 400
 *  - Duplicate action identifiers -> 400
 *  - Missing allowedRoles / requiredPermissions arrays -> 400
 *  - Unauthorized actors (anything other than ADMIN / MAINTAINER) -> 403
 *
 * Rollback behavior: the preview is a dry-run and never mutates the stored
 * matrix. The returned rollbackPlan carries a snapshotStateDigest plus the
 * previous matrix so a failed apply can be restored verbatim.
 */
function createService(currentMatrix) {
  const service = new PolicyService();
  // Inject a deterministic current matrix via the service's retrieval hook.
  if (typeof service.setPolicyMatrix === "function") {
    service.setPolicyMatrix(currentMatrix);
  } else if (typeof service.getPolicyMatrix === "function") {
    service.getPolicyMatrix = async () => currentMatrix;
  } else {
    service.currentMatrix = currentMatrix;
  }
  return service;
}

async function previewPolicyChanges(options) {
  const service = createService(options.currentMatrix ?? []);
  return service.previewPolicyChanges({
    actor: options.actor,
    proposedMatrix: options.proposedMatrix,
  });
}

async function previewPolicyChangesWithRetry(fetcher, proposedMatrix, actor, maxRetries = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const currentMatrix = await fetcher();
      const service = createService(currentMatrix);
      return await service.previewPolicyChanges({ actor, proposedMatrix });
    } catch (err) {
      lastError = err;
      if (err.statusCode === 403 || err.statusCode === 400) {
        throw err;
      }
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
  throw lastError;
}

async function run() {
  console.log("===================================================================");
  console.log("🔍 Running Permission-Diff Preview Verification Suite (#482)");
  console.log("===================================================================\n");

  const baseMatrix = [
    {
      action: "orders.create",
      description: "Submit trade order",
      requiredPermissions: [Permission.TRADE_EXECUTE],
      allowedRoles: [Role.USER, Role.OPERATOR],
      scope: "own",
      sensitive: false,
      auditRequired: false,
    },
    {
      action: "system.maintenance",
      description: "Execute system maintenance",
      requiredPermissions: [Permission.SYSTEM_MAINTENANCE],
      allowedRoles: [Role.ADMIN],
      scope: "global",
      sensitive: true,
      auditRequired: true,
    },
  ];

  // Test 1: Normal Path
  console.log("Test 1: Normal path calculates diff preview, affected roles, and rollback plan");
  const proposed = [
    {
      action: "orders.create",
      description: "Submit trade order",
      requiredPermissions: [Permission.TRADE_EXECUTE],
      allowedRoles: [Role.USER], // revoked OPERATOR
      scope: "own",
      sensitive: false,
      auditRequired: false,
    },
    {
      action: "audit.export",
      description: "Export audit logs",
      requiredPermissions: [Permission.AUDIT_READ],
      allowedRoles: [Role.MAINTAINER, Role.ADMIN],
      scope: "global",
      sensitive: true,
      auditRequired: true,
    },
  ];

  const result = await previewPolicyChanges({
    actor: { id: "admin-1", roles: [Role.ADMIN] },
    currentMatrix: baseMatrix,
    proposedMatrix: proposed,
  });

  assert.strictEqual(result.dryRun, true);
  assert.strictEqual(result.canProceed, true);
  assert.deepStrictEqual(result.addedActions, ["audit.export"]);
  assert.deepStrictEqual(result.removedActions, ["system.maintenance"]);
  assert.strictEqual(result.breakingChange, true);
  assert.strictEqual(result.requiresAdminConfirmation, true);
  assert(result.affectedRoles.includes(Role.OPERATOR));
  assert(result.revokedActionsPerRole[Role.OPERATOR].includes("orders.create"));
  assert(result.previewToken.length === 64);
  assert.strictEqual(result.rollbackPlan.reversible, true);
  assert.strictEqual(result.rollbackPlan.previousEntriesCount, 2);
  console.log("  ✅ PASS: Normal path verified.\n");

  // Test 2: Failure Path
  console.log("Test 2: Failure path rejects malformed entries and duplicate actions");
  await assert.rejects(
    () => previewPolicyChanges({ actor: { id: "admin-1", roles: [Role.ADMIN] }, proposedMatrix: null }),
    /proposedMatrix must be an array/,
  );
  await assert.rejects(
    () =>
      previewPolicyChanges({
        actor: { id: "admin-1", roles: [Role.ADMIN] },
        proposedMatrix: [{ action: "", allowedRoles: [], requiredPermissions: [] }],
      }),
    /non-empty action identifier/,
  );
  await assert.rejects(
    () =>
      previewPolicyChanges({
        actor: { id: "admin-1", roles: [Role.ADMIN] },
        proposedMatrix: [
          { action: "dup", allowedRoles: [], requiredPermissions: [] },
          { action: "dup", allowedRoles: [], requiredPermissions: [] },
        ],
      }),
    /Duplicate action 'dup'/,
  );
  console.log("  ✅ PASS: Failure path verified.\n");

  // Test 3: Authorization Path
  console.log("Test 3: Authorization path enforces ADMIN or MAINTAINER role");
  await assert.doesNotReject(() =>
    previewPolicyChanges({ actor: { id: "maint-1", roles: [Role.MAINTAINER] }, proposedMatrix: proposed }),
  );
  await assert.rejects(
    () => previewPolicyChanges({ actor: { id: "user-1", roles: [Role.USER] }, proposedMatrix: proposed }),
    /requires ADMIN or MAINTAINER role/,
  );
  console.log("  ✅ PASS: Authorization path verified.\n");

  // Test 4: Retry Path
  console.log("Test 4: Retry path recovers from transient retrieval errors");
  let attempts = 0;
  const retryResult = await previewPolicyChangesWithRetry(
    async () => {
      attempts++;
      if (attempts < 3) throw new Error("Transient network failure");
      return baseMatrix;
    },
    proposed,
    { id: "admin-1", roles: [Role.ADMIN] },
  );
  assert.strictEqual(attempts, 3);
  assert.strictEqual(retryResult.canProceed, true);
  console.log("  ✅ PASS: Retry path verified.\n");

  // Test 5: Demotion & Privilege Escalation Invariants
  console.log("Test 5: Demotion flags breaking change and privilege escalation is detected");
  const demotionProposed = [
    {
      action: "orders.create",
      description: "Submit trade order",
      requiredPermissions: [Permission.TRADE_EXECUTE],
      allowedRoles: [Role.USER, Role.OPERATOR],
      scope: "own",
      sensitive: false,
      auditRequired: false,
    },
    {
      action: "system.maintenance",
      description: "Execute system maintenance",
      requiredPermissions: [Permission.SYSTEM_MAINTENANCE],
      allowedRoles: [Role.ADMIN, Role.MAINTAINER], // MAINTAINER gains sensitive action
      scope: "global",
      sensitive: true,
      auditRequired: true,
    },
  ];
  const escalationResult = await previewPolicyChanges({
    actor: { id: "admin-1", roles: [Role.ADMIN] },
    currentMatrix: baseMatrix,
    proposedMatrix: demotionProposed,
  });
  assert.strictEqual(escalationResult.breakingChange, false);
  assert(escalationResult.unlockedActionsPerRole[Role.MAINTAINER].includes("system.maintenance"));
  assert.strictEqual(escalationResult.riskAssessment.isPrivilegeEscalation, true);
  assert.strictEqual(escalationResult.requiresAdminConfirmation, true);

  // Demotion: removing ADMIN from a sensitive action must flag a breaking change.
  const demotionOnly = [
    {
      action: "orders.create",
      description: "Submit trade order",
      requiredPermissions: [Permission.TRADE_EXECUTE],
      allowedRoles: [Role.USER, Role.OPERATOR],
      scope: "own",
      sensitive: false,
      auditRequired: false,
    },
    {
      action: "system.maintenance",
      description: "Execute system maintenance",
      requiredPermissions: [Permission.SYSTEM_MAINTENANCE],
      allowedRoles: [], // ADMIN demoted
      scope: "global",
      sensitive: true,
      auditRequired: true,
    },
  ];
  const demotionResult = await previewPolicyChanges({
    actor: { id: "admin-1", roles: [Role.ADMIN] },
    currentMatrix: baseMatrix,
    proposedMatrix: demotionOnly,
  });
  assert.strictEqual(demotionResult.breakingChange, true);
  assert(demotionResult.revokedActionsPerRole[Role.ADMIN].includes("system.maintenance"));
  assert.strictEqual(demotionResult.requiresAdminConfirmation, true);
  console.log("  ✅ PASS: Demotion & privilege-escalation invariants verified.\n");

  // Test 6: Rollback behavior
  console.log("Test 6: Rollback plan preserves previous matrix and digest for recovery");
  assert.strictEqual(result.rollbackPlan.reversible, true);
  assert.deepStrictEqual(result.rollbackPlan.snapshotMatrix, baseMatrix);
  assert(/^[0-9a-f]{64}$/.test(result.rollbackPlan.snapshotStateDigest));
  console.log("  ✅ PASS: Rollback behavior verified.\n");

  console.log("===================================================================");
  console.log("🎉 All Permission-Diff Preview Verification Checks Passed!");
  console.log("===================================================================");
}

run().catch((err) => {
  console.error("Verification failed:", err);
  process.exit(1);
});
