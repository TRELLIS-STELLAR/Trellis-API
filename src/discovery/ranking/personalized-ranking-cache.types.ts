import {
  AgentMetrics,
  RankedAgent,
  ScoringWeights,
} from "src/discovery/algorithms/agent-scoring";

export interface DiscoveryAgentCandidate extends AgentMetrics {
  categories?: string[];
  tags?: string[];
  /** Risk tier 0 (low) .. 1 (high), defaults to metrics.risk */
  riskProfile?: number;
}

export interface UserPreferenceProfile {
  userId: string;
  tenantId: string;
  /** Number of historical interactions (clicks, subscriptions, executions). */
  interactionCount: number;
  /** Category affinity weights in [0, 1]. */
  categoryAffinities: Record<string, number>;
  /** Tag affinity weights in [0, 1]. */
  tagAffinities?: Record<string, number>;
  /** Preferred risk level in [0, 1] where 0 = conservative, 1 = aggressive. */
  preferredRisk?: number;
  /** Recently interacted agent IDs to diversify/boost slightly. */
  blockedAgentIds?: string[];
}

export interface DiscoveryActor {
  actorId: string;
  role: "user" | "discovery_admin" | "service_actor" | "anonymous";
  userId?: string;
  tenantId?: string;
}

export interface PersonalizedFeedRequest {
  tenantId: string;
  userId?: string | null;
  candidates: DiscoveryAgentCandidate[];
  limit?: number;
  segment?: string;
  bypassCache?: boolean;
}

export interface PersonalizedRankedAgent extends RankedAgent {
  baseScore: number;
  personalizationBoost: number;
  finalScore: number;
}

export type FeedRankingSource =
  | "cache_hit"
  | "personalized_computed"
  | "cold_start_fallback"
  | "stale_cache_fallback"
  | "degraded_cold_start_fallback";

export interface PersonalizedFeedResponse {
  tenantId: string;
  userId: string | null;
  source: FeedRankingSource;
  degraded: boolean;
  cacheKey: string;
  configVersion: number;
  computedAt: number;
  items: PersonalizedRankedAgent[];
  error?: string;
}

export interface RankingCacheEntry {
  key: string;
  items: PersonalizedRankedAgent[];
  source: FeedRankingSource;
  configVersion: number;
  createdAtMs: number;
  expiresAtMs: number;
  staleUntilMs: number;
}

export interface RankingCacheStore {
  get(key: string): Promise<RankingCacheEntry | undefined>;
  set(key: string, entry: RankingCacheEntry): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteByPrefix(prefix: string): Promise<number>;
  clear(): Promise<void>;
  size(): Promise<number>;
}

export interface UserPreferenceProvider {
  getProfile(
    tenantId: string,
    userId: string,
  ): Promise<UserPreferenceProfile | null>;
}

export interface PersonalizedRankingConfig {
  version: number;
  /** Cache fresh TTL in ms (default: 60_000). */
  ttlMs: number;
  /** Maximum stale-on-error window in ms after expiry (default: 300_000). */
  maxStaleAgeMs: number;
  /** Maximum entries in the built-in LRU cache (default: 500). */
  maxCacheEntries: number;
  /** Minimum user interactions before personalization activates (default: 3). */
  minInteractionsForPersonalization: number;
  /** Maximum personalization score boost in points (0..100 scale, default: 20). */
  maxPersonalizationBoost: number;
  /** Max retries for transient cache/profile provider errors (default: 2). */
  maxRetries: number;
  /** Base retry delay in ms (default: 10). */
  retryDelayMs: number;
  /** Optional base AgentScoring weight overrides. */
  scoringWeights?: Partial<ScoringWeights>;
}

export class DiscoveryAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscoveryAuthorizationError";
  }
}

export class TransientDiscoveryDependencyError extends Error {
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "TransientDiscoveryDependencyError";
  }
}
