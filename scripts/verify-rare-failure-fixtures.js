#!/usr/bin/env node
/**
 * Executable verification script for rare-failure fixture generation (#615).
 * Imports the real TypeScript module directly via Node 24 type stripping.
 *
 * Usage:
 *   node scripts/verify-rare-failure-fixtures.js
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const moduleApi = require("node:module");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");

if (typeof moduleApi.registerHooks === "function") {
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(specifier) &&
        context.parentURL &&
        context.parentURL.startsWith("file:")
      ) {
        const candidate = path.resolve(
          path.dirname(fileURLToPath(context.parentURL)),
          `${specifier}.ts`,
        );
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

async function main() {
  const modPath = pathToFileURL(
    path.resolve(
      __dirname,
      "../src/testing/fixtures/rare-failure-fixture-generator.ts",
    ),
  ).href;

  const {
    generateRareFailureFixtures,
    retryableFixtures,
    operatorInterventionFixtures,
    authFailureFixtures,
    computeBackoffScheduleMs,
    validateRareFailureDataset,
    normalizeSeed,
  } = await import(modPath);

  // 1. Determinism & string seed collision resistance
  const a = generateRareFailureFixtures({ seed: 42 });
  const b = generateRareFailureFixtures({ seed: 42 });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.notEqual(normalizeSeed("ab"), normalizeSeed("ba"));
  assert.throws(() => normalizeSeed(Number.NaN), RangeError);

  // 2. Full invariant validation passes
  assert.deepEqual(validateRareFailureDataset(a), []);

  // 3. Normal / retry / operator / authorization slices
  assert.ok(retryableFixtures(a).length > 0);
  const manual = operatorInterventionFixtures(a).map((f) => f.scenario);
  assert.ok(manual.includes("NONCE_EXHAUSTION"));
  assert.ok(manual.includes("RETRY_BUDGET_EXCEEDED"));
  const auth = authFailureFixtures(a).map((f) => f.httpStatus);
  assert.ok(auth.includes(401));
  assert.ok(auth.includes(403));

  // 4. Backoff schedule respects retryAfterMs floor & non-retryable empty schedule
  assert.deepEqual(
    computeBackoffScheduleMs(a.fixtures.STELLAR_RPC_RATE_LIMITED, 3, 500),
    [10_000, 10_000, 10_000],
  );
  assert.deepEqual(
    computeBackoffScheduleMs(a.fixtures.TRANSIENT_NETWORK_TIMEOUT, 3, 2_000),
    [2_000, 4_000, 8_000],
  );
  assert.deepEqual(
    computeBackoffScheduleMs(a.fixtures.NONCE_EXHAUSTION, 3),
    [],
  );

  // 5. Input validation rejects unknown scenario names & tampered datasets
  assert.throws(
    () =>
      generateRareFailureFixtures({
        seed: 1,
        scenarios: ["UNKNOWN_FAILURE"],
      }),
    RangeError,
  );
  const tampered = generateRareFailureFixtures({ seed: 42 });
  tampered.fixtures.NONCE_EXHAUSTION.maxBackoffMs = 500;
  assert.ok(validateRareFailureDataset(tampered).length > 0);

  console.log("PASS: rare-failure fixture generator verification passed all scenarios.");
}

main().catch((err) => {
  console.error("FAIL: rare-failure fixture verification failed:", err);
  process.exit(1);
});
