# Payment Settlement Finality Watcher with Reorg Rollback Handler (#516)

## Overview
`SettlementFinalityWatcherService` (`src/payments/settlement/settlement-finality-watcher.service.ts`) tracks submitted payment transactions through confirmation finality and automatically detects and rolls back chain reorganizations.

## State Machine
- `WATCHING` -> `CONFIRMING` -> `FINALIZED` once `confirmations >= requiredConfirmations` and the observed ledger sequence and hash match the recorded inclusion ledger.
- `WATCHING` / `CONFIRMING` -> `REORG_DETECTED` -> `ROLLED_BACK` when a previously observed transaction disappears (`NOT_FOUND`) or its inclusion ledger sequence/hash diverges.
- `WATCHING` / `CONFIRMING` -> `SETTLEMENT_FAILED` on permanent on-chain execution failure (`FAILED_ON_CHAIN`), distinct from reorg rollback.
- `WATCH_DEGRADED` when transient chain reader errors exhaust `maxPollRetries` (never falsely triggers a reorg rollback).

## Authorization
- Write/mutate operations (`registerSettlement`, `pollSettlement`, `pollAll`, `retryRollback`) require role `admin`, `settlement_watcher`, or `service_actor`.
- Read operations (`getSettlement`) permit admins/watchers/service actors or the owning `user` (`actor.ownerId === settlement.ownerId`).

## Edge Cases & Recovery / Rollback
- **Idempotent Rollback**: Each reorg is keyed by `reorg:<paymentId>:<expectedLedgerSeq>:<observedHash|missing>`. Re-running rollback returns the existing `ReorgRollbackReceipt` without double-compensating.
- **Rollback Handler Failure**: If a registered `ReorgRollbackHandler` fails after `maxRollbackRetries`, the settlement transitions to `ROLLBACK_FAILED` with `lastError` preserved. Operators or automated recovery jobs invoke `retryRollback(paymentId, actor)` once the downstream store recovers.

## Contract Compatibility
Additive service exported from `PaymentsModule`. Existing `PaymentsService`, `PaymentOperation`, and webhook contracts remain unchanged.
