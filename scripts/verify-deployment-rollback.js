#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

async function main() {
  const modPath = pathToFileURL(
    path.resolve(
      __dirname,
      "../src/monitoring/deployment-rollback/deployment-rollback.ts",
    ),
  ).href;

  const {
    runDeploymentRollbackVerification,
    UnauthorizedRollbackVerificationError,
  } = await import(modPath);

  // Edge cases & recovery/rollback behavior exercised below:
  // - Normal path: all checks pass, traffic may resume.
  // - Retry path: transient failures (e.g. 503 "starting") are retried with
  //   backoff until maxAttempts; success on a later attempt marks the check
  //   passed and records the attempt count.
  // - Failure path: deterministic mismatches (e.g. version mismatch) fail fast
  //   without retrying, block traffic resumption, and signal that the
  //   deployment must be rolled back to the previous known-good version.
  // - Operator RBAC: actors lacking the required role are rejected fail-closed
  //   with UnauthorizedRollbackVerificationError before any check runs.
  // - Endpoint authorization: an authorization probe that returns 2xx (fail-open)
  //   is treated as a verification failure so traffic is not resumed.

  const target = {
    deploymentId: "deploy-verify-001",
    fromVersion: "2.1.0",
    toVersion: "2.0.3",
    environment: "staging",
    checks: [
      { name: "api-version", kind: "version" },
      { name: "health-readiness", kind: "health" },
      { name: "admin-endpoint", kind: "authorization" },
    ],
  };

  // 1. Normal + authorization fail-closed path
  const normal = await runDeploymentRollbackVerification(
    target,
    async (check, ctx) => {
      if (ctx.authorizationProbe) {
        return { ok: false, status: 403 };
      }
      if (check.kind === "version") {
        return { ok: true, status: 200, observedVersion: "2.0.3" };
      }
      return { ok: true, status: 200 };
    },
    { actor: { id: "ci-bot", roles: ["ADMIN"] } },
  );
  assert.equal(normal.allPassed, true);
  assert.equal(normal.canResumeTraffic, true);
  assert.equal(normal.passed, 3);
  assert.equal(normal.failed, 0);

  // 2. Retry recovery path
  let healthCalls = 0;
  const retried = await runDeploymentRollbackVerification(
    { ...target, checks: [{ name: "health-readiness", kind: "health" }] },
    async () => {
      healthCalls += 1;
      if (healthCalls === 1) {
        return { ok: false, status: 503, error: "starting" };
      }
      return { ok: true, status: 200 };
    },
    { maxAttempts: 3, backoffMs: 0, sleep: async () => undefined },
  );
  assert.equal(retried.allPassed, true);
  assert.equal(retried.results[0].attempts, 2);

  // 3. Failure path (version mismatch -> fail fast, rollback required)
  const failed = await runDeploymentRollbackVerification(
    { ...target, checks: [{ name: "api-version", kind: "version" }] },
    async () => ({ ok: true, status: 200, observedVersion: "2.1.0" }),
    { maxAttempts: 3, backoffMs: 0, sleep: async () => undefined },
  );
  assert.equal(failed.allPassed, false);
  assert.equal(failed.canResumeTraffic, false);
  assert.equal(failed.results[0].attempts, 1);
  // Recovery: traffic stays blocked and the caller must roll back to fromVersion.
  assert.equal(failed.results[0].passed, false);

  // 4. Operator RBAC authorization failure
  await assert.rejects(
    () =>
      runDeploymentRollbackVerification(
        target,
        async () => ({ ok: true }),
        { actor: { id: "viewer-1", roles: ["VIEWER"] } },
      ),
    (err) => err instanceof UnauthorizedRollbackVerificationError,
  );

  // 5. Endpoint authorization fail-open detection
  // Edge case: an admin endpoint that returns 2xx to an unauthenticated probe
  // is fail-open. Verification must fail and block traffic resumption.
  const authFailOpen = await runDeploymentRollbackVerification(
    { ...target, checks: [{ name: "admin-endpoint", kind: "authorization" }] },
    async () => ({ ok: true, status: 200 }),
  );
  assert.equal(authFailOpen.allPassed, false);
  assert.equal(authFailOpen.canResumeTraffic, false);
  assert.equal(authFailOpen.results[0].authorizationVerified, false);

  console.log(
    "PASS: deployment rollback verification checks passed all scenarios " +
      "(normal, retry, failure/rollback, operator RBAC, endpoint fail-open).",
  );
}

main().catch((err) => {
  console.error("FAIL: deployment rollback verification failed:", err);
  process.exit(1);
});
