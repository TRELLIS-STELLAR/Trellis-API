# Hardening Vertical Slices (#595, #596, #597, #598)

- **#598 (`src/common/correlation/worker-correlation-bridge.spec.ts`)**: Verifies correlation ID propagation across async worker contexts and retries with fallback generation.
- **#597 (`src/common/queue/dead-letter-inspector.ts`)**: Safe DLQ inspection and bounded, idempotent replay tooling gated by `SYSTEM_ADMIN`.
- **#596 (`src/common/invariants/balance-ownership-invariants.spec.ts`)**: Enforces ownership authorization, non-negative balances, and conservation invariants.
- **#595 (`src/common/resilience/dependency-fallback.ts`)**: Bounded primary retries with graceful degraded fallback on sustained dependency outages.
