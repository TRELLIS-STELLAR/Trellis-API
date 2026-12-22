# Oracle Payload Batch Signature Verifier with Replay Nonce Window (#515)

## Overview
`OracleBatchSignatureVerifierService` (`src/blockchain/oracle/services/oracle-batch-signature-verifier.service.ts`) verifies batches of EIP-712 signed oracle payloads while enforcing a per-signer sliding replay nonce window.

## Security & Verification Ordering
Each batch item is checked in strict order before any replay window mutation occurs:
1. **Caller Authorization**: Actor must hold `oracle:batch:verify` (or configured scope).
2. **Structural & Nonce Parsing**: Rejects malformed fields, invalid addresses, negative/non-integer nonces, oversized batches (`> maxBatchSize`), and duplicate `(signer, nonce)` pairs inside the same batch.
3. **Signer Allowlist**: Signer must be present in `authorizedSigners` and not revoked.
4. **Expiry & Horizon Bounds**: Rejects expired payloads and payloads exceeding `maxExpiryHorizonSeconds`.
5. **Canonical Payload Hash & EIP-712 Signature**: Verifies `payloadHash` against `canonicalizePayload(data)` and recovers the signer via `verifyTypedData`. Forged or tampered payloads never advance or burn a signer's nonce window.
6. **Sliding Replay Nonce Window**: Accepts out-of-order nonces in `[floorNonce, floorNonce + nonceWindowSize - 1]`, rejects already-consumed nonces (`NONCE_REPLAYED`), stale nonces (`NONCE_BELOW_WINDOW`), and future-jump nonces (`NONCE_ABOVE_WINDOW`). Contiguous nonces starting at `floorNonce` compact automatically to bound memory.

## Edge Cases & Recovery / Rollback
- **Atomic vs. Partial Batches**: With `atomic: true`, any failing item aborts the batch and rolls back all nonce reservations. With `atomic: false`, valid items commit while invalid items are rejected individually.
- **Transient Store / Concurrency Contention**: `ReplayNonceWindowStore` optimistic CAS mismatches or `TransientNonceStoreError` failures restore partial signer snapshots and retry up to `maxRetries` with bounded backoff.
- **Downstream Failure Rollback**: Call `rollbackBatch(batchId, actor)` if downstream on-chain submission fails before broadcast; this restores each affected signer's pre-batch nonce window snapshot so the signed payloads can be retried cleanly.

## Contract Compatibility
Additive service exported from `OracleModule`. Existing `OracleService`, `PayloadSigningService`, `NonceManagementService`, and `SubmissionVerifierService` contracts are unchanged.
