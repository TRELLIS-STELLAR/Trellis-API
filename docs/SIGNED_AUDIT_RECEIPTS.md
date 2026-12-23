# Signed Audit Receipts for Privileged Actions

This document specifies the signed audit receipt implementation for privileged operations in Trellis API (issue #608).

## Overview & Architecture

Privileged and sensitive actions (role assignments, user suspensions, withdrawal authorizations, emergency pause toggles, audit exports) are recorded in the append-only `sensitive_action_events` table with monotonic sequences and SHA-256 hash chains.

Signed audit receipts provide exportable, tamper-evident cryptographic proofs that an action was executed by an authorized actor and committed to the immutable audit ledger. Administrative configuration changes use `AdminConfigAuditService.applyWithReceipt()` so the change either takes effect with a valid receipt or is reverted fail-closed.

### Receipt Components

1. **Receipt Document (`PrivilegedActionReceipt`)**:
   - `schema`: `"trellis/privileged-action-receipt/v1"`
   - `receiptId`: Deterministic identifier `rcpt_<sha256(eventId:sequence:eventHash).slice(0,32)>`
   - `eventId`, `sequence`: Exact audit ledger identity
   - `action`, `scope`: Specific sensitive action category
   - `actorId`, `actorType`, `actorRole`: Complete caller attribution
   - `resourceType`, `resourceId`: Target entity identity
   - `reason`: Operational justification
   - `status`: Terminal execution outcome (`succeeded` or `failed`)
   - `eventHash`, `previousHash`: Immutable hash-chain linkage (64-char hex)
   - `occurredAt`, `issuedAt`: Canonical UTC ISO timestamps (`YYYY-MM-DDTHH:mm:ss.sssZ`)

2. **Integrity Block (`PrivilegedReceiptIntegrity`)**:
   - `receiptHash`: SHA-256 digest of `canonicalJson(receipt)` (sorted keys, no whitespace)
   - `signature`: HMAC-SHA256 signature over `receiptHash` using the configured signer
   - `signingAlgorithm`: `"HMAC-SHA256"`

### Signer Configuration

`SensitiveActionAuditService.resolveSigner()` uses, in order:

1. An explicitly passed `PrivilegedReceiptSigner` (must implement both `sign` and `verify`; malformed signers fail with `503 ServiceUnavailable`).
2. The injected optional `ExportSigningService` (`AUDIT_EXPORT_SIGNING_KEY`).
3. Environment fallback `AUDIT_EXPORT_SIGNING_KEY || AUDIT_SIGNING_KEY`.
4. Otherwise `503 ServiceUnavailable: Audit receipt signing is not configured`.

Signing keys are never embedded in receipts or logs.

## Determinism and Validation

- Default `issuedAt` is `event.occurredAt`, so issuing the same stored event twice yields byte-identical receipt + integrity blocks (safe to retry).
- `buildPrivilegedReceipt()` rejects null/malformed events, non-terminal statuses, sequence `"0"`/non-numeric sequences, invalid hashes, and invalid dates with `BadRequestException`.
- `verifyPrivilegedReceipt()` never throws; it returns `{ valid, recomputedHash, errors }` and checks:
  - schema and signing algorithm
  - required identity fields and lowercase/uppercase hex hash shape
  - `eventId`/`sequence`/`eventHash` -> `receiptId` derivation (prevents re-signed ID substitution)
  - canonical `occurredAt` and `issuedAt` timestamps
  - receipt canonical hash vs `integrity.receiptHash`
  - integrity block presence and hex signature shape
  - cryptographic signature verification through the signer (timing-safe for the built-in HMAC signer)
- `verifyPrivilegedReceiptAgainstEvent()` additionally rebuilds the expected receipt from the stored event, compares canonical bytes, and reports when the stored event cannot reproduce the receipt.
- `SensitiveActionAuditService.verifyReceiptAgainstStoredEvent()` always recomputes the stored event hash (`computeHash(event)`) and adds `Stored event hash does not match the event payload` when tampered, even if other receipt checks already failed. This binds receipts to the ledger row, not just to a self-consistent signed document.

## Operational Paths & Edge Cases

| Path / Condition                                            | Handling                                                                                                                                                                                                                                                        |
| :---------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Normal issuance**                                         | `GET /audit-trail/sensitive-actions/:id/receipt` calls `issueReceipt(id)` and returns `{ receipt, integrity }` for a terminal event.                                                                                                                            |
| **Verification**                                            | `POST /audit-trail/sensitive-actions/receipt/verify` validates hash + signature and returns `{ valid, recomputedHash, errors }`.                                                                                                                                |
| **Tampered receipt field**                                  | Canonical hash mismatch (`Receipt hash mismatch`); verification returns `valid: false` without throwing.                                                                                                                                                        |
| **Forged / malformed signature or missing integrity block** | Returns cryptographic/signature-shape/missing-integrity errors; never throws.                                                                                                                                                                                   |
| **Re-signed tampered receiptId**                            | Receipt identifier derivation mismatch is reported even when the signature is valid.                                                                                                                                                                            |
| **Non-canonical timestamps**                                | Rejected (`occurredAt`/`issuedAt is not a canonical UTC timestamp`).                                                                                                                                                                                            |
| **Non-terminal event**                                      | Receipt issuance rejects with `BadRequestException`; receipts exist only for `succeeded`/`failed`.                                                                                                                                                              |
| **Missing/malformed event hash or previousHash**            | Issuance rejects with `BadRequestException`; verification reports malformed identity/hash errors.                                                                                                                                                               |
| **Receipt replay onto another event**                       | `verifyReceiptAgainstStoredEvent` rebuilds from the stored row and reports event mismatch.                                                                                                                                                                      |
| **Tampered stored event row**                               | Stored event hash recomputation fails and verification is invalid; freshly issuing a receipt still fails stored verification.                                                                                                                                   |
| **Signing not configured (admin path)**                     | `applyWithReceipt` calls `assertReceiptSigningConfigured()` before snapshot/apply, fails with `503`, and makes no configuration mutation.                                                                                                                       |
| **Unauthorized admin actor**                                | Role check happens before preflight/snapshot/apply; a best-effort `failed` audit event with `outcome: "unauthorized"` is recorded when possible, then `403 ForbiddenException`.                                                                                 |
| **Evidence write failure**                                  | `applyWithReceipt` retries evidence with exponential backoff (`maxAttempts`, `baseDelayMs`). If still failing, it reverts the config and throws `503`; if revert also fails it throws `503` requiring manual reconciliation.                                    |
| **Receipt issuance failure**                                | Config is reverted fail-closed, a best-effort compensating `failed` audit event with `outcome: "receipt_failed_reverted"` and `after = before` is appended (so the trail does not imply persistence), then `503`. If revert fails, `503` manual reconciliation. |
| **Retries**                                                 | Repeated `issueReceipt` is deterministic; `applyWithEvidence` returns `TResult` unchanged for existing callers. Client retries on admin routes rely on `Idempotency-Key`.                                                                                       |
| **Key rotation**                                            | Future rotation uses schema versions/key identifiers without changing stored receipt documents.                                                                                                                                                                 |

## Contract Preservation

This implementation is backwards-compatible:

- Existing `SensitiveActionEvent` / chain-head tables and hash-chain computation are unchanged.
- `applyWithEvidence()` keeps its original return type; `applyWithReceipt()` is additive.
- Existing receipt endpoints and role guards (`JwtAuthGuard`, `ComplianceOfficerGuard`) keep their authorization boundaries.
- New repository/database migrations are not required.

## Verification

```bash
npx jest --runInBand \
  src/infrastructure/audit/sensitive-actions/privileged-action-receipt.spec.ts \
  src/infrastructure/audit/admin-config/admin-config-audit.service.spec.ts
node scripts/verify-issues-604-605-608-609.js
```

Focused coverage includes deterministic issuance, normal verification, field/schema/algorithm/signature/timestamp tampering, receipt replay, stored-event hash tampering, missing/malformed signer preflight, unauthorized admin changes, transient evidence retries, receipt issuance failure with revert + compensating event, revert failure manual-reconciliation path, and environment signer fallback.
