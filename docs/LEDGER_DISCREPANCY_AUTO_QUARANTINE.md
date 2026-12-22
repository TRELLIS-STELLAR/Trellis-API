# Ledger Reconciliation Discrepancy Detector with Auto-Quarantine (#509)

`src/reconciliation/discrepancy-quarantine.service.ts` implements `DiscrepancyQuarantineService` using integer 7-decimal Stellar stroop arithmetic (`BigInt`).

- **Normal**: `detectAndQuarantine` classifies `NONE`, `MINOR_VARIANCE`, `CRITICAL_DISCREPANCY`, `MISSING_LEDGER_ENTRY`, and `UNEXPECTED_LEDGER_ENTRY`, auto-quarantining affected accounts until `releaseQuarantine`.
- **Failure**: Malformed/negative amounts throw `DiscrepancyValidationError`; double-release throws `QuarantineStateError`.
- **Retry**: `idempotencyKey` deduplicates detection runs; `reconcileWithRetry` retries transient ledger fetch failures.
- **Authorization**: Requires `RECONCILIATION_OPERATOR`, `ADMIN`, or `SYSTEM` (`QuarantineAuthorizationError`).
