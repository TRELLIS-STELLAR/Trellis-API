# Hardening Vertical Slices (#512, #513, #514, #590)

- **#590 (`src/common/concurrency/deterministic-replay.spec.ts`)**: Deterministic sequence-ordered state mutation replay with snapshot rollback on invariant failure, bounded retry, and `SYSTEM_ADMIN` authorization.
- **#514 (`src/search/incremental-cursor-sync.ts`)**: Incremental cursor-based search index synchronization and stale document pruning with cursor rollback on failure, retry, and `SYSTEM_ADMIN` gating.
- **#513 (`src/security/api-key-cidr-policy.ts`)**: IPv4 CIDR allowlist enforcement per API key, anomaly counting, automatic key revocation at threshold, and admin-only key restoration.
- **#512 (`src/defi/yield-health-monitor.ts`)**: Collateralized yield position health factor computation and `WARNING`/`CRITICAL` liquidation alert dispatch with bounded retries and input/role validation.
