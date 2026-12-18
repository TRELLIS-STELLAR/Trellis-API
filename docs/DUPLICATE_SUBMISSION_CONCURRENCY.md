# Duplicate-Submission Concurrency Coverage (#623)

## Overview

High-risk mutating endpoints in Trellis-API must execute side effects at most once per `(principal, scope, idempotencyKey)` even under parallel double-clicks, proxy retries, and overlapping retry storms.

This coverage extends `IdempotencyService` and `IdempotencyInterceptor` with:

- `src/common/idempotency/duplicate-submission.guard.ts` (`DuplicateSubmissionGuard`) — a lightweight, principal-scoped in-flight lock and bounded LRU replay guard supporting both fail-fast (`reject`) and singleflight (`coalesce`) contention policies.
- `src/common/idempotency/duplicate-submission.concurrency.spec.ts` — deterministic concurrency tests exercising both `IdempotencyInterceptor` + `IdempotencyService` at the HTTP boundary and `DuplicateSubmissionGuard` across normal, failure, retry, and authorization paths.

---

## Concurrency Invariants Verified

1. **Single-Execution Under `Promise.all` Bursts**: When N identical requests arrive concurrently, the mutation handler runs exactly once. Overlapping callers either receive `409 ConflictException` (`reject` mode / `IdempotencyInterceptor`) or coalesce onto the leader promise (`coalesce` mode) without re-executing side effects.
2. **Conflicting Payload Rejection**: Reusing an `Idempotency-Key` with a different canonical payload hash throws `409 ConflictException` whether the original submission is still in flight or already completed.
3. **Retry After Failure vs Replay After Success**:
   - When a handler fails transiently, the lock/record is rolled back (`FAILED` in `IdempotencyService`; deleted from `inFlight` in `DuplicateSubmissionGuard` with optional `onRollback` cleanup hook) so a retry can reclaim the key once and succeed.
   - Once completed, retries with the matching payload replay the stored response (`replayed: true`, HTTP header `idempotency-replayed: true`) without invoking the handler again.
4. **Authorization & Principal Isolation**:
   - Keys are strictly scoped by authenticated principal (`principalId` / `req.user.id`). Two principals submitting the same `Idempotency-Key` concurrently execute independently with zero lock contention or response leakage.
   - When `requirePrincipal: true`, missing or blank principal identifiers are rejected with `401 UnauthorizedException`.

---

## Edge Cases, Recovery, and Rollback Behavior

- **Rollback Hook Safety**: If `onRollback` throws during cleanup after a handler failure, the cleanup error is contained so the root handler error is never masked, and the in-flight lock is still released in `finally`.
- **Bounded Replay Memory**: `DuplicateSubmissionGuard` bounds its completed-response map by `maxEntries` (LRU eviction) and per-entry `ttlMs`, preventing unbounded heap growth during high-volume bursts.
- **Canonical Key Ordering**: Payload hashing sorts object keys recursively, so semantically identical JSON payloads (`{ a: 1, b: 2 }` vs `{ b: 2, a: 1 }`) replay cleanly instead of causing false `409` conflicts.
- **Contract Preservation**: Existing `IdempotencyService`, `IdempotencyInterceptor`, `IdempotencyRecord`, and HTTP OpenAPI contracts remain unchanged.

---

## Running Verification

```bash
npm test -- --runInBand src/common/idempotency/duplicate-submission.concurrency.spec.ts src/common/idempotency/idempotency.concurrency.spec.ts
```
