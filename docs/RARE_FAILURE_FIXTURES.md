# Rare-Failure Fixture Generators (#615)

`src/testing/fixtures/rare-failure-fixture-generator.ts` generates deterministic, low-probability/high-impact failure fixtures for route, retry, and authorization tests. Fixtures are pure data (no I/O, no network, no database) and are seed-reproducible across CI runs.

## Covered paths

- **Normal / retry**:
  - `TRANSIENT_NETWORK_TIMEOUT` (504, retryable, exponential backoff), `STELLAR_RPC_RATE_LIMITED` (429, retryable with `retryAfterMs` floor and circuit-open strategy), `PARTIAL_WRITE_LEDGER` (500, idempotent replay), and `AUTHORIZATION_TOKEN_REVOKED_MID_FLIGHT` (401, reacquire token and retry).
  - `computeBackoffScheduleMs(fixture, maxAttempts, baseDelayMs)` returns a deterministic bounded exponential schedule (`min(max(exp, retryAfterMs), maxBackoffMs)`) and an empty schedule for non-retryable fixtures.
- **Failure / operator intervention**:
  - `NONCE_EXHAUSTION` (409, non-retryable, key rotation required), `ORACLE_SIGNATURE_MISMATCH` (400, rollback and alert), `IDEMPOTENCY_KEY_COLLISION` (422), and `RETRY_BUDGET_EXCEEDED` (503, dead-lettered, operator intervention).
- **Authorization**:
  - `AUTHORIZATION_TOKEN_REVOKED_MID_FLIGHT` (401) and `CROSS_TENANT_ACCESS_DENIED` (403, fail-closed, non-retryable, hides resource existence). `authFailureFixtures(dataset)` filters to 401/403 scenarios; `operatorInterventionFixtures(dataset)` and `retryableFixtures(dataset)` provide slices for targeted suites.

## Edge cases

- **Seed normalization**: finite numeric seeds are coerced with `>>> 0`; string seeds use FNV-1a so anagrams (e.g. `"ab"` vs `"ba"`) do not collide. `NaN`/`Infinity` seeds throw `RangeError`; omitted seeds default to `42`. Zero-state PRNG input is handled without degenerating output.
- **Scenario selection**: omitted `scenarios` generates all nine; an empty array generates an empty fixtures map; non-array input throws `TypeError`; unknown scenario names throw `RangeError` listing valid scenarios.
- **Retry invariants**: non-retryable fixtures always have `maxBackoffMs === 0`; retryable fixtures always have `maxBackoffMs > 0`; `retryAfterMs` is honored as a floor by the schedule helper.
- **Uniqueness and redaction**: every fixture carries a UUIDv4 idempotency key and correlation id; correlation ids are unique across a dataset; generated messages contain no `sk_live`, `whsec_`, private-key headers, or `password=`/`secret=` material.
- **Deterministic timestamps**: `generatedAt` and `occurredAt` derive from a fixed epoch and the seeded PRNG, so snapshots are stable in CI.

## Recovery and rollback behavior

Each fixture declares `selfRecoverable` and a `recoveryStrategy` (`EXPONENTIAL_BACKOFF_RETRY`, `IDEMPOTENT_REPLAY`, `ROLLBACK_AND_ALERT`, `CIRCUIT_OPEN_FAST_FAIL`, `REACQUIRE_TOKEN_AND_RETRY`, `OPERATOR_INTERVENTION_REQUIRED`). Callers can drive retry-loop assertions directly from `retryable`, `errorPayload.retryAfterMs`, and `computeBackoffScheduleMs`. Fixtures have no persisted state; discarding generated output or reverting the generator is a clean rollback.

## Dataset validation

`validateRareFailureDataset(dataset)` returns a list of invariant violations (empty means valid): scenario/key mismatch, out-of-range HTTP status, retry/backoff inconsistency, malformed UUIDv4/body hash/timestamp, duplicate correlation ids, and suspected secret leaks. The CLI runs this validation before writing output and exits non-zero on violations.

## CLI

```bash
npx ts-node scripts/generate-fixtures.ts --rare-failures --seed=42 --output=rare.json
npx ts-node scripts/generate-fixtures.ts --rare-failures --seed=42 \
  --scenarios=CROSS_TENANT_ACCESS_DENIED,STELLAR_RPC_RATE_LIMITED --compact
```

Without `--rare-failures` or `--scenarios=`, the CLI preserves the existing fixture corpus output unchanged.

## Automated tests and verification

```bash
npx jest src/testing/fixtures/rare-failure-fixture-generator.spec.ts --runInBand
node scripts/verify-rare-failure-fixtures.js
```
