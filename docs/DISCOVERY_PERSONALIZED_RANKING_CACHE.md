# Discovery Feed Personalized Ranking Cache with Cold-Start Fallback (#518)

## Overview
`PersonalizedRankingCacheService` (`src/discovery/ranking/personalized-ranking-cache.service.ts`) layers a bounded LRU+TTL personalized ranking cache and cold-start fallback on top of `AgentScoring` (`src/discovery/algorithms/agent-scoring.ts`).

## Ranking & Caching Paths
- **Cache Hit**: Returns fresh entries matching `(configVersion, tenantId, userId, segment)` within `ttlMs` (`source: "cache_hit"`).
- **Warm Personalization**: For users with `interactionCount >= minInteractionsForPersonalization`, combines base `AgentScoring.score()` with bounded category affinity, tag affinity, and risk-tolerance alignment boosts, filtering `blockedAgentIds`.
- **Cold-Start Fallback**: Anonymous users or users with sparse interaction history (`< minInteractionsForPersonalization`) receive deterministic global `AgentScoring.rank()` results cached under a shared tenant/segment cold-start key (`source: "cold_start_fallback"`), preventing per-user cache explosion.

## Edge Cases, Retries & Recovery / Rollback
- **Transient Dependency Failures**: `UserPreferenceProvider` transient errors retry up to `maxRetries` with bounded backoff. Cache read/write errors are caught and logged without breaking feed serving.
- **Stale-on-Error & Degraded Fallback**: If profile lookup still fails after retries, an expired cached entry within `maxStaleAgeMs` is served (`source: "stale_cache_fallback"`, `degraded: true`); otherwise, the service falls back to global cold-start ranking (`source: "degraded_cold_start_fallback"`, `degraded: true`).
- **Authorization**: Cross-user feed reads or cache invalidations without `discovery_admin` or `service_actor` role throw `DiscoveryAuthorizationError`.
- **Config Rollback**: `updateConfig` increments `config.version`, stores a snapshot, and clears stale cache entries; `rollbackConfig(actor)` reverts immediately to the previous ranking configuration and clears cache.

## Contract Compatibility
Additive module (`DiscoveryRankingModule`) and service (`PersonalizedRankingCacheService`). Existing `AgentScoring` and `AgentReviewsModule` contracts remain unchanged.
