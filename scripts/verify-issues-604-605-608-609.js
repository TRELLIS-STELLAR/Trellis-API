#!/usr/bin/env node
/**
 * Executable Verification Runner for Trellis-API issues:
 * - #605 Durable checkpoints around external side effects
 * - #604 Cancellation cleanup for long-running jobs
 * - #608 Signed audit receipts for administrative changes
 * - #609 Dependency-aware public health status
 *
 * Verifies the required implementation/documentation files are present and
 * executes the focused Jest suites that cover normal, failure, retry, and
 * authorization paths for each issue.
 *
 * Usage:
 *   node scripts/verify-issues-604-605-608-609.js
 */

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const FILES = [
  "src/infrastructure/checkpoints/checkpoint.store.ts",
  "src/infrastructure/checkpoints/checkpoint.service.ts",
  "src/infrastructure/checkpoints/checkpoint.service.spec.ts",
  "src/infrastructure/workers/cancellation.service.ts",
  "src/infrastructure/workers/cancellation.service.spec.ts",
  "src/infrastructure/workers/background-worker.controller.ts",
  "src/infrastructure/workers/workers.module.ts",
  "src/infrastructure/audit/sensitive-actions/privileged-action-receipt.ts",
  "src/infrastructure/audit/sensitive-actions/privileged-action-receipt.spec.ts",
  "src/infrastructure/audit/sensitive-actions/sensitive-action-audit.service.ts",
  "src/infrastructure/audit/admin-config/admin-config-audit.service.ts",
  "src/infrastructure/audit/admin-config/admin-config-audit.service.spec.ts",
  "src/health/dependency-aware-health.service.ts",
  "src/health/dependency-aware-health.service.spec.ts",
  "src/health/health.service.ts",
  "src/health/health.service.spec.ts",
  "src/health/health.module.ts",
  "src/dependency-health/dependency-health.service.ts",
  "src/dependency-health/dependency-health.service.spec.ts",
  "docs/DURABLE_CHECKPOINTS.md",
  "docs/CANCELLATION_AND_CLEANUP.md",
  "docs/SIGNED_AUDIT_RECEIPTS.md",
  "docs/DEPENDENCY_AWARE_HEALTH.md",
];

const SUITES = [
  "src/infrastructure/checkpoints/checkpoint.service.spec.ts",
  "src/infrastructure/workers/cancellation.service.spec.ts",
  "src/infrastructure/audit/sensitive-actions/privileged-action-receipt.spec.ts",
  "src/infrastructure/audit/admin-config/admin-config-audit.service.spec.ts",
  "src/health/dependency-aware-health.service.spec.ts",
  "src/health/health.service.spec.ts",
  "src/dependency-health/dependency-health.service.spec.ts",
];

function main() {
  console.log("Trellis-API verification: issues #605, #604, #608, #609");

  for (const relativePath of FILES) {
    const fullPath = path.join(ROOT, relativePath);
    assert.ok(
      fs.existsSync(fullPath),
      `Required file missing: ${relativePath}`,
    );
  }
  console.log(`PASS: ${FILES.length} implementation/test/doc files present.`);

  const jestBin = path.join(
    ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "jest.cmd" : "jest",
  );
  if (!fs.existsSync(jestBin)) {
    throw new Error(
      "Jest binary not found in node_modules/.bin. Run npm install before this verification script.",
    );
  }

  const result = spawnSync(jestBin, ["--runInBand", ...SUITES], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env },
  });

  if (result.error) {
    throw result.error;
  }
  assert.equal(
    result.status,
    0,
    `Focused Jest verification failed with exit code ${result.status}`,
  );

  console.log(
    "PASS: issues #605, #604, #608, #609 focused verification suites passed.",
  );
}

try {
  main();
} catch (error) {
  console.error(
    `FAIL: issue verification failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
