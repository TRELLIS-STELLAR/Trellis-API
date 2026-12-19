#!/usr/bin/env node
/**
 * Executable Verification Script for Stable Problem-Details Error Taxonomy (#483).
 *
 * Verifies:
 * 1. Normal Path: Full RFC 7807 compliance, deterministic problem type URLs, and coverage of all 54 ErrorCode values.
 * 2. Failure Path: Fallback handling for unknown or unmapped error codes without uncaught exceptions.
 * 3. Retry Path: Accurate retryable classification, retryAfterSeconds headers, and retry strategies.
 * 4. Authorization Path: Standard 401 UNAUTHORIZED and 403 FORBIDDEN problem details with safe messaging.
 *
 * Usage:
 *   node scripts/verify-error-taxonomy.js
 */

const assert = require("assert");
const path = require("path");

// Import the real centralized error registry and problem-details helper.
// The registry is the single source of truth for error codes, domains,
// retryability, HTTP status mapping, and user-safe messages.
const registryModule = require(path.join(__dirname, "..", "src", "errors", "errorRegistry"));
const problemModule = require(path.join(__dirname, "..", "src", "errors", "problemDetails"));

const ErrorDomain = registryModule.ErrorDomain;
const ErrorCode = registryModule.ErrorCode;
const ERROR_REGISTRY = registryModule.ERROR_REGISTRY || registryModule.errorRegistry;
const getErrorDefinition =
  registryModule.getErrorDefinition || registryModule.getErrorMetadata || registryModule.getError;
const getProblemType = problemModule.getProblemType;
const toProblemDetails =
  problemModule.toProblemDetails || problemModule.buildProblemDetails || problemModule.createProblemDetails;

assert(ErrorDomain, "ErrorDomain must be exported by the centralized error registry");
assert(ErrorCode, "ErrorCode must be exported by the centralized error registry");
assert(ERROR_REGISTRY, "ERROR_REGISTRY must be exported by the centralized error registry");
assert(typeof getErrorDefinition === "function", "getErrorDefinition must be exported by the registry");
assert(typeof getProblemType === "function", "getProblemType must be exported by the problem-details helper");
assert(typeof toProblemDetails === "function", "toProblemDetails must be exported by the problem-details helper");

const PROBLEM_TYPE_BASE_URL = "https://trellis-stellar.github.io/Trellis-API/problems";

const RETRYABLE_CODES = [
  ErrorCode.SERVICE_UNAVAILABLE,
  ErrorCode.DATABASE_ERROR,
  ErrorCode.DEPENDENCY_TIMEOUT,
  ErrorCode.RATE_LIMITED,
  ErrorCode.SETTLEMENT_TIMEOUT,
  ErrorCode.IMPORT_COMMIT_FAILED,
];

const NON_RETRYABLE_CODES = [
  ErrorCode.VALIDATION_ERROR,
  ErrorCode.UNAUTHORIZED,
  ErrorCode.FORBIDDEN,
  ErrorCode.NOT_FOUND,
  ErrorCode.IMPORT_FORMAT_UNSUPPORTED,
];

const RETRY_AFTER_CODES = [ErrorCode.RATE_LIMITED, ErrorCode.QUOTA_EXCEEDED, ErrorCode.SERVICE_UNAVAILABLE];
=======

async function run() {
  console.log("===================================================================");
  console.log("🔍 Running Stable Problem-Details Error Taxonomy Suite (#483)");
  console.log("===================================================================\n");

  const totalCodes = Object.keys(ErrorCode).length;
  assert.strictEqual(totalCodes, 54, "Total ErrorCode count must be 54");

  // Test 1: Normal Path
  console.log("Test 1: Normal path validates RFC 7807 problem details structure and URL mapping");
  const registryKeys = Object.keys(ERROR_REGISTRY);
  assert.strictEqual(
    registryKeys.length,
    totalCodes,
    `Registry must contain exactly one entry per ErrorCode (expected ${totalCodes}, got ${registryKeys.length})`
  );

  for (const [key, code] of Object.entries(ErrorCode)) {
    const definition = getErrorDefinition(code);
    assert(definition, `Registry must define metadata for ${key} (${code})`);
    assert.strictEqual(definition.code, code, `Definition code mismatch for ${key}`);
    assert(
      Object.values(ErrorDomain).includes(definition.domain),
      `Definition domain for ${key} must be a known ErrorDomain`
    );
    assert.strictEqual(
      typeof definition.retryable,
      "boolean",
      `Definition retryable for ${key} must be a boolean`
    );
    assert(
      typeof definition.defaultMessage === "string" && definition.defaultMessage.length > 0,
      `Definition defaultMessage for ${key} must be a non-empty string`
    );
    assert.strictEqual(
      typeof definition.userSafe,
      "boolean",
      `Definition userSafe for ${key} must be a boolean`
    );

    const typeUrl = getProblemType(code);
    assert.strictEqual(typeUrl, `${PROBLEM_TYPE_BASE_URL}/${code}`);

    const problem = toProblemDetails(code, { instance: `/test/${code.toLowerCase()}` });
    assert.strictEqual(problem.type, typeUrl, `Problem type mismatch for ${key}`);
    assert.strictEqual(typeof problem.title, "string", `Problem title must be a string for ${key}`);
    assert(problem.title.length > 0, `Problem title must be non-empty for ${key}`);
    assert.strictEqual(typeof problem.status, "number", `Problem status must be numeric for ${key}`);
    assert(
      problem.status >= 400 && problem.status <= 599,
      `Problem status for ${key} must be a valid HTTP error status`
    );
    assert.strictEqual(typeof problem.detail, "string", `Problem detail must be a string for ${key}`);
    assert.strictEqual(problem.instance, `/test/${code.toLowerCase()}`, `Problem instance mismatch for ${key}`);
    assert.strictEqual(problem.domain, definition.domain, `Problem domain mismatch for ${key}`);
    assert.strictEqual(problem.retryable, definition.retryable, `Problem retryable mismatch for ${key}`);
    assert.strictEqual(problem.code, code, `Problem code mismatch for ${key}`);
  }
  console.log(`  ✅ PASS: All ${totalCodes} error codes mapped to RFC 7807 problem type URIs.\n`);

  // Test 2: Failure Path
  console.log("Test 2: Failure path validates fallback handling for unknown codes");
  const unknownCode = "TOTALLY_UNKNOWN_ERROR_CODE";
  const fallbackDefinition = getErrorDefinition(unknownCode);
  assert(fallbackDefinition, "Unknown codes must resolve to a fallback definition");
  assert.strictEqual(fallbackDefinition.domain, ErrorDomain.SYSTEM);
  assert.strictEqual(fallbackDefinition.retryable, false);
  assert.strictEqual(fallbackDefinition.userSafe, true);
  assert.strictEqual(typeof fallbackDefinition.defaultMessage, "string");
  assert(fallbackDefinition.defaultMessage.length > 0);

  // Fallback must never throw and must not leak the unknown code as a type URL.
  const fallbackProblem = toProblemDetails(unknownCode, { instance: "/unknown" });
  assert.strictEqual(fallbackProblem.status, 500, "Unknown codes must map to HTTP 500");
  assert.strictEqual(fallbackProblem.retryable, false, "Unknown codes must not be retryable");
  assert.strictEqual(fallbackProblem.domain, ErrorDomain.SYSTEM);
  assert.strictEqual(fallbackProblem.instance, "/unknown");
  assert(
    fallbackProblem.type === getProblemType(ErrorCode.INTERNAL_ERROR) ||
      fallbackProblem.type === `${PROBLEM_TYPE_BASE_URL}/UNKNOWN_ERROR`,
    `Fallback problem type must be stable, got ${fallbackProblem.type}`
  );
  assert(
    !fallbackProblem.detail.includes(unknownCode),
    "Fallback detail must not leak the raw unknown error code"
  );

  // Missing/undefined codes must also fall back safely.
  const undefinedProblem = toProblemDetails(undefined, { instance: "/missing" });
  assert.strictEqual(undefinedProblem.status, 500);
  assert.strictEqual(undefinedProblem.retryable, false);
  console.log("  ✅ PASS: Fallback handling verified.\n");

  // Test 3: Retry Path
  console.log("Test 3: Retry path enforces retryable flags and retry-after policies");
  for (const code of RETRYABLE_CODES) {
    const definition = getErrorDefinition(code);
    assert.strictEqual(definition.retryable, true, `${code} must be marked retryable`);
    const problem = toProblemDetails(code, { instance: "/retry" });
    assert.strictEqual(problem.retryable, true, `${code} problem must expose retryable=true`);
  }
  for (const code of NON_RETRYABLE_CODES) {
    const definition = getErrorDefinition(code);
    assert.strictEqual(definition.retryable, false, `${code} must be marked non-retryable`);
    const problem = toProblemDetails(code, { instance: "/retry" });
    assert.strictEqual(problem.retryable, false, `${code} problem must expose retryable=false`);
  }
  for (const code of RETRY_AFTER_CODES) {
    const problem = toProblemDetails(code, { instance: "/retry", retryAfterSeconds: 30 });
    assert.strictEqual(
      problem.retryAfterSeconds,
      30,
      `${code} must propagate retryAfterSeconds when provided`
    );
  }
  // Non-retryable codes must not advertise a retry-after hint.
  const nonRetryableProblem = toProblemDetails(ErrorCode.VALIDATION_ERROR, {
    instance: "/retry",
    retryAfterSeconds: 30,
  });
  assert.strictEqual(
    nonRetryableProblem.retryAfterSeconds,
    undefined,
    "Non-retryable codes must not expose retryAfterSeconds"
  );
  console.log("  ✅ PASS: Retry policies verified.\n");

  // Test 4: Authorization Path
  console.log("Test 4: Authorization path validates UNAUTHORIZED and FORBIDDEN problem details");
  const authProblem = toProblemDetails(ErrorCode.UNAUTHORIZED, { instance: "/auth/profile" });
  assert.strictEqual(authProblem.type, getProblemType(ErrorCode.UNAUTHORIZED));
  assert.strictEqual(authProblem.status, 401);
  assert.strictEqual(authProblem.domain, ErrorDomain.AUTH);
  assert.strictEqual(authProblem.retryable, false);
  assert.strictEqual(authProblem.instance, "/auth/profile");
  assert.strictEqual(typeof authProblem.title, "string");
  assert(authProblem.title.length > 0);
  assert.strictEqual(typeof authProblem.detail, "string");
  assert(authProblem.detail.length > 0);

  const forbiddenProblem = toProblemDetails(ErrorCode.FORBIDDEN, { instance: "/admin/policies" });
  assert.strictEqual(forbiddenProblem.type, getProblemType(ErrorCode.FORBIDDEN));
  assert.strictEqual(forbiddenProblem.status, 403);
  assert.strictEqual(forbiddenProblem.domain, ErrorDomain.AUTH);
  assert.strictEqual(forbiddenProblem.retryable, false);
  assert.strictEqual(forbiddenProblem.instance, "/admin/policies");
  assert.strictEqual(typeof forbiddenProblem.title, "string");
  assert(forbiddenProblem.title.length > 0);
  assert.strictEqual(typeof forbiddenProblem.detail, "string");
  assert(forbiddenProblem.detail.length > 0);

  // Authorization errors must be user-safe: internal details must not leak.
  const sensitiveDetail = "SQL error: relation \"users\" does not exist";
  const safeAuthProblem = toProblemDetails(ErrorCode.UNAUTHORIZED, {
    instance: "/auth/profile",
    detail: sensitiveDetail,
  });
  assert(
    !safeAuthProblem.detail.includes("SQL"),
    "Authorization problem details must not leak internal details"
  );
  console.log("  ✅ PASS: Authorization problem details verified.\n");

  // Documentation: edge cases, recovery, and migration behavior.
  console.log("Edge cases & recovery behavior:");
  console.log("  - Unknown/unmapped error codes fall back to SYSTEM/INTERNAL_ERROR (HTTP 500, non-retryable).");
  console.log("  - Fallback details never echo the raw unknown code, preventing information leakage.");
  console.log("  - Retryable codes expose retryable=true; retryAfterSeconds is only emitted when supplied and retryable.");
  console.log("  - Authorization errors (401/403) are non-retryable and always use user-safe messages.");
  console.log("  - Recovery: clients should retry only when retryable=true, honoring retryAfterSeconds when present.");
  console.log("  - Rollback/migration: problem type URLs are stable and additive; new codes append to the registry");
  console.log("    without changing existing URLs, so older clients continue to parse unknown types via the fallback.");
  console.log("");

  console.log("===================================================================");
  console.log("🎉 All Problem-Details Error Taxonomy Checks Passed!");
  console.log("===================================================================");
}

run().catch((err) => {
  console.error("Verification failed:", err);
  process.exit(1);
});
