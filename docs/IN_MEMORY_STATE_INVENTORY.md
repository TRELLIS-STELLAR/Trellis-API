# In-Memory State Inventory

This document inventories the stateful in-memory `Map` (and equivalent) fields held by services in this codebase, and classifies each as either:

- **cache-only** — safe to keep per-instance. Divergence between replicas is either harmless or self-correcting (e.g. a cache miss simply recomputes, or the value is a pure optimisation).
- **must-be-shared** — state that must be consistent across replicas. These have been moved to Redis, with an in-memory fallback used only for local development and tests.

## Production fallback warning behaviour

Every Redis-backed component in this inventory exposes a single switch (typically `REDIS_URL` / `REDIS_ENABLED`) that selects the Redis store. When Redis is not configured:

- In **production** (`NODE_ENV=production`), the component logs a `WARN` at startup (and on first fallback use) identifying the component and the fact that it is running with per-instance in-memory state. This makes horizontal-scaling hazards visible in logs rather than silent.
- In **non-production** environments, the fallback is used silently (or at `debug` level) so local development and tests do not require Redis.

The warning is emitted once per component per process to avoid log spam.

---

## Must-be-shared (moved to Redis)

| Component | File | State | Why it must be shared | Redis key / strategy |
| --- | --- | --- | --- | --- |
| Nonce guard | `src/common/guard/nonce.guard.ts` | `memoryNonces` | Replay protection. A nonce accepted by one replica must be rejected by all others, otherwise a captured request can be replayed against a different instance. | `nonce:<scope>:<nonce>` with TTL equal to the nonce validity window (`SET NX EX`). |
| Quota guard | `src/common/guard/quota.guard.ts` | `windows` | Per-client rate limiting. Per-instance windows multiply the effective limit by the replica count. | Sliding/fixed window counters keyed by `quota:<client>:<window>` with TTL. |
| Quota budget service | `src/common/quota/quota-budget.service.ts` | `memStore` | Budget consumption must be globally accounted; per-instance budgets allow N× overspend. | Atomic `INCRBY`/`DECRBY` counters keyed by `budget:<tenant>:<period>`. |
| Oracle submission batch | `src/blockchain/oracle/services/submission-batch.service.ts` | `inFlightSubmissions` | Prevents duplicate on-chain submissions. Two replicas each believing a submission is not in flight will submit the same batch twice. | Distributed lock / in-flight set keyed by `oracle:submission:<batchId>` with TTL. |
| Oracle nonce management | `src/blockchain/oracle/services/nonce-management.service.ts` | `nonceCache` | On-chain account nonces must be allocated uniquely across replicas; duplicate nonce allocation causes transaction failures or replacement. | Atomic counter / reservation keyed by `oracle:nonce:<account>` with lease TTL. |

### Fallback behaviour for the above

Each of the five components above:

1. Attempts to connect to Redis at startup when Redis is configured.
2. If Redis is unavailable or unconfigured, falls back to the in-memory `Map` implementation.
3. Logs a warning in production:

   ```
   [WARN] <ComponentName>: Redis unavailable/not configured — falling back to in-memory state.
          This is NOT safe for horizontal scaling (NODE_ENV=production).
   ```

4. Continues to function for single-instance / development use.

---

## Cache-only (safe per-instance)

These maps hold derived or best-effort data. A cache miss or a stale entry on one replica does not cause correctness problems; at worst it causes an extra lookup or recomputation.

| Component | File | State | Notes |
| --- | --- | --- | --- |
| (populate as services are audited) | | | |

> **Guidance for adding entries:** a map is *cache-only* only if (a) losing its contents is harmless, and (b) two replicas holding different contents cannot produce divergent externally-visible behaviour (duplicate side effects, inconsistent limits, split accounting). If either fails, it belongs in the *must-be-shared* table and must be backed by Redis.

---

## Audit checklist

When adding a new `Map`/`Set`/in-memory cache field to a service, answer:

1. Does a stale or missing entry cause a correctness bug, or only extra work?
2. Can two replicas with divergent contents cause duplicate side effects (submissions, charges, notifications)?
3. Is the value a limit/accounting figure that must be globally accurate?
4. Is the value a lock/lease that must be exclusive across replicas?

If the answer to any of 2–4 is **yes**, the state is **must-be-shared** and must use Redis with a production fallback warning.