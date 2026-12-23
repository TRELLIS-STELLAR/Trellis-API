# Billing Proration & Dunning Retry State Machine (#506)

`src/billing/dunning-state-machine.ts` pairs `quotePlanChange` (`src/billing/billing-proration.ts`) with `DunningStateMachineService`.

- **Normal**: Prorated upgrades create `OPEN` invoices; transient payment failures transition `OPEN -> RETRY_SCHEDULED` with exponential backoff, recovering to `PAID` on success.
- **Failure**: Non-retryable failures transition to `PAST_DUE`; exhausted retries transition to `SUSPENDED`.
- **Retry**: `idempotencyKey` prevents duplicate invoice creation and duplicate collection attempts.
- **Authorization**: Requires `BILLING_ADMIN` or `SYSTEM` (`DunningAuthorizationError`).
- **Rollback**: `voidInvoice` voids uncollected `OPEN`, `RETRY_SCHEDULED`, or `PAST_DUE` invoices.
