# Hardening Vertical Slices (#591, #592, #593, #594)

This guide documents the operational contracts, edge cases, recovery/rollback behavior, and migration plans for the four hardening slices.

## 1. Bounded Queue Backpressure (#591)
- **Implementation**: `src/common/backpressure/bounded-work-queue.ts`
- **Behavior**: Enforces `maxConcurrent`, `maxQueued`, and per-actor `maxQueuedPerActor` limits; rejects overflow immediately with `RateLimitException` (`retryAfterSeconds`), supports bounded retries for transient errors, and gates submission by `Permission`.
- **Recovery / Rollback**: Callers honor `retryAfterSeconds` with exponential backoff; draining via `onIdle()` completes in-flight tasks cleanly on shutdown.

## 2. Schema Migration Compatibility Fixtures (#592)
- **Implementation**: `src/common/migrations/schema-compatibility-fixtures.ts` & `src/common/migrations/migration-safety.ts`
- **Behavior**: Verifies v1-to-v2 fixtures preserve legacy fields and satisfy target schema types before applying DDL changes, with `SYSTEM_ADMIN` authorization and retryable verification probes.
- **Migration & Rollback**: Every fixture carries an explicit `rollbackSql` (expand/contract pattern: add nullable/defaulted columns first, backfill, then drop only after readers upgrade).

## 3. Cryptographic Provenance for Imported Evidence (#593)
- **Implementation**: `src/common/evidence/evidence-verifier.ts`
- **Behavior**: Validates canonical SHA-256 `payloadDigest` and Ed25519 envelope signatures against issuer-scoped `TrustedEvidenceKey` windows (`notBefore`, `notAfter`, `revokedAt`).
- **Recovery / Rollback**: Compromised keys are marked with `revokedAt`, immediately rejecting any evidence issued at or after revocation without invalidating historical verified records.

## 4. Resumable Repair Tooling with Checkpoints (#594)
- **Implementation**: `src/common/repair/repair-job.ts` & `src/common/repair/file-repair-checkpoint-store.ts`
- **Behavior**: Pages through broken records with opaque cursors, checkpoints progress after every batch, supports `dryRun` mode, and journals before-images for every repaired record.
- **Recovery / Rollback**: Interrupted jobs resume from the last committed cursor; `rollback()` replays journaled before-images in reverse order to restore pre-repair state.
