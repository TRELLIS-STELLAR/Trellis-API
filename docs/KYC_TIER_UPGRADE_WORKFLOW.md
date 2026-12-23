# KYC Tier Upgrade Verification Workflow (#508)

`src/core/auth/kyc-tier-workflow.service.ts` implements `KycTierWorkflowService` for tier upgrades (`1..3`), expiry detection, and re-attestation.

- **Normal**: `requestTierUpgrade` -> `completeVerification` -> `ACTIVE` with tier TTL and 14-day re-attestation grace window (`REATTESTATION_REQUIRED` -> `EXPIRED` -> `reattest`).
- **Failure**: Invalid tier/evidence throws `KycWorkflowValidationError`; invalid state transitions throw `KycWorkflowStateError`.
- **Retry**: `idempotencyKey` deduplicates upgrade requests/reviews; `verifyWithRetry` retries transient provider failures.
- **Authorization**: Only `COMPLIANCE_OFFICER`, `ADMIN`, or `SYSTEM` may approve/reject/rollback upgrades (`KycAuthorizationError`).
- **Rollback**: `rollbackUpgrade` reverts an `ACTIVE` upgrade to `previousTier`.
