import { Injectable, Logger, Optional } from "@nestjs/common";
import { AgentScoring } from "src/discovery/algorithms/agent-scoring";
import {
  DiscoveryActor,
  DiscoveryAgentCandidate,
  DiscoveryAuthorizationError,
  PersonalizedFeedRequest,
  PersonalizedFeedResponse,
  PersonalizedRankedAgent,
  PersonalizedRankingConfig,
  RankingCacheEntry,
  RankingCacheStore,
  TransientDiscoveryDependencyError,
  UserPreferenceProfile,
  UserPreferenceProvider,
} from "./personalized-ranking-cache.types";

/**
 * Bounded in-memory LRU cache store for personalized discovery rankings.
 */
export class InMemoryLruRankingCache implements RankingCacheStore {
  private readonly store = new Map<string, RankingCacheEntry>();

  constructor(private readonly maxEntries: number = 500) {}

  async get(key: string): Promise<RankingCacheEntry | undefined> {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    // Refresh LRU recency
    this.store.delete(key);
    this.store.set(key, entry);
    return { ...entry, items: entry.items.map((item) => ({ ...item })) };
  }

  async set(key: string, entry: RankingCacheEntry): Promise<void> {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, {
      ...entry,
      items: entry.items.map((item) => ({ ...item })),
    });
  }

  async delete(key: string): Promise<boolean> {
    return this.store.delete(key);
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    let deleted = 0;
    for (const key of Array.from(this.store.keys())) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        deleted++;
      }
    }
    return deleted;
  }

  async clear(): Promise<void> {
    this.store.clear();
  }

  async size(): Promise<number> {
    return this.store.size;
  }
}

export interface PersonalizedRankingServiceDeps {
  cacheStore?: RankingCacheStore;
  preferenceProvider?: UserPreferenceProvider;
  config?: Partial<PersonalizedRankingConfig>;
  nowMs?: () => number;
}

/**
 * Discovery feed personalized ranking cache with cold-start fallback,
 * stale-on-error resilience, bounded retries, tenant/user authorization,
 * and versioned configuration rollback.
 */
@Injectable()
export class PersonalizedRankingCacheService {
  private readonly logger = new Logger(PersonalizedRankingCacheService.name);
  private readonly cacheStore: RankingCacheStore;
  private preferenceProvider?: UserPreferenceProvider;
  private readonly nowMs: () => number;
  private config: PersonalizedRankingConfig;
  private readonly configHistory: PersonalizedRankingConfig[] = [];

  constructor(@Optional() deps: PersonalizedRankingServiceDeps = {}) {
    const maxCacheEntries = deps.config?.maxCacheEntries ?? 500;
    this.cacheStore =
      deps.cacheStore ?? new InMemoryLruRankingCache(maxCacheEntries);
    this.preferenceProvider = deps.preferenceProvider;
    this.nowMs = deps.nowMs ?? Date.now;
    this.config = {
      version: 1,
      ttlMs: deps.config?.ttlMs ?? 60_000,
      maxStaleAgeMs: deps.config?.maxStaleAgeMs ?? 300_000,
      maxCacheEntries,
      minInteractionsForPersonalization:
        deps.config?.minInteractionsForPersonalization ?? 3,
      maxPersonalizationBoost: deps.config?.maxPersonalizationBoost ?? 20,
      maxRetries: deps.config?.maxRetries ?? 2,
      retryDelayMs: deps.config?.retryDelayMs ?? 10,
      scoringWeights: deps.config?.scoringWeights,
    };
  }

  setPreferenceProvider(provider: UserPreferenceProvider): void {
    this.preferenceProvider = provider;
  }

  getConfig(): PersonalizedRankingConfig {
    return { ...this.config };
  }

  async updateConfig(
    patch: Partial<Omit<PersonalizedRankingConfig, "version">>,
    actor: DiscoveryActor,
  ): Promise<PersonalizedRankingConfig> {
    this.assertAdmin(actor);
    this.configHistory.push(this.getConfig());
    this.config = {
      ...this.config,
      ...patch,
      version: this.config.version + 1,
    };
    // Bust cached entries computed under previous weights/parameters
    await this.cacheStore.clear();
    return this.getConfig();
  }

  async rollbackConfig(
    actor: DiscoveryActor,
  ): Promise<PersonalizedRankingConfig | null> {
    this.assertAdmin(actor);
    const previous = this.configHistory.pop();
    if (!previous) return null;
    this.config = previous;
    await this.cacheStore.clear();
    return this.getConfig();
  }

  async getPersonalizedFeed(
    request: PersonalizedFeedRequest,
    actor: DiscoveryActor,
  ): Promise<PersonalizedFeedResponse> {
    this.assertFeedAccessAuthorized(request, actor);

    const limit = Math.max(
      1,
      Math.min(request.limit ?? 20, request.candidates.length || 1),
    );
    const segment = request.segment?.trim() || "default";
    const normalizedUserId = request.userId?.trim() || null;
    const now = this.nowMs();

    const userCacheKey = normalizedUserId
      ? this.buildUserCacheKey(request.tenantId, normalizedUserId, segment)
      : this.buildColdStartCacheKey(request.tenantId, segment);

    // Step 1: Try reading cache (tolerant of transient cache errors)
    let cached: RankingCacheEntry | undefined;
    if (!request.bypassCache) {
      cached = await this.safeCacheGet(userCacheKey);
      if (
        cached &&
        cached.configVersion === this.config.version &&
        now < cached.expiresAtMs
      ) {
        return {
          tenantId: request.tenantId,
          userId: normalizedUserId,
          source: normalizedUserId ? "cache_hit" : "cold_start_fallback",
          degraded: false,
          cacheKey: userCacheKey,
          configVersion: this.config.version,
          computedAt: cached.createdAtMs,
          items: cached.items.slice(0, limit),
        };
      }
    }

    // Step 2: Anonymous user -> shared cold-start fallback
    if (!normalizedUserId || !this.preferenceProvider) {
      const items = this.computeColdStartRanking(request.candidates);
      const coldKey = this.buildColdStartCacheKey(request.tenantId, segment);
      await this.safeCacheSet(coldKey, items, "cold_start_fallback", now);
      return {
        tenantId: request.tenantId,
        userId: normalizedUserId,
        source: "cold_start_fallback",
        degraded: false,
        cacheKey: coldKey,
        configVersion: this.config.version,
        computedAt: now,
        items: items.slice(0, limit),
      };
    }

    // Step 3: Fetch user preference profile with bounded retries
    let profile: UserPreferenceProfile | null = null;
    try {
      profile = await this.fetchProfileWithRetry(
        request.tenantId,
        normalizedUserId,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Preference provider failed for tenant=${request.tenantId} user=${normalizedUserId}: ${message}`,
      );

      // Stale-on-error fallback if within maxStaleAgeMs
      if (cached && now <= cached.staleUntilMs) {
        return {
          tenantId: request.tenantId,
          userId: normalizedUserId,
          source: "stale_cache_fallback",
          degraded: true,
          cacheKey: userCacheKey,
          configVersion: cached.configVersion,
          computedAt: cached.createdAtMs,
          items: cached.items.slice(0, limit),
          error: message,
        };
      }

      // Cold-start degraded fallback when no usable stale entry exists
      const fallbackItems = this.computeColdStartRanking(request.candidates);
      return {
        tenantId: request.tenantId,
        userId: normalizedUserId,
        source: "degraded_cold_start_fallback",
        degraded: true,
        cacheKey: this.buildColdStartCacheKey(request.tenantId, segment),
        configVersion: this.config.version,
        computedAt: now,
        items: fallbackItems.slice(0, limit),
        error: message,
      };
    }

    // Step 4: Cold-start fallback for new or sparse-history users
    if (
      !profile ||
      profile.interactionCount < this.config.minInteractionsForPersonalization
    ) {
      const coldKey = this.buildColdStartCacheKey(request.tenantId, segment);
      const cachedCold = request.bypassCache
        ? undefined
        : await this.safeCacheGet(coldKey);
      if (
        cachedCold &&
        cachedCold.configVersion === this.config.version &&
        now < cachedCold.expiresAtMs
      ) {
        return {
          tenantId: request.tenantId,
          userId: normalizedUserId,
          source: "cold_start_fallback",
          degraded: false,
          cacheKey: coldKey,
          configVersion: this.config.version,
          computedAt: cachedCold.createdAtMs,
          items: cachedCold.items.slice(0, limit),
        };
      }

      const coldItems = this.computeColdStartRanking(request.candidates);
      await this.safeCacheSet(coldKey, coldItems, "cold_start_fallback", now);
      return {
        tenantId: request.tenantId,
        userId: normalizedUserId,
        source: "cold_start_fallback",
        degraded: false,
        cacheKey: coldKey,
        configVersion: this.config.version,
        computedAt: now,
        items: coldItems.slice(0, limit),
      };
    }

    // Step 5: Compute personalized ranking and cache it
    const personalized = this.computePersonalizedRanking(
      request.candidates,
      profile,
    );
    await this.safeCacheSet(
      userCacheKey,
      personalized,
      "personalized_computed",
      now,
    );

    return {
      tenantId: request.tenantId,
      userId: normalizedUserId,
      source: "personalized_computed",
      degraded: false,
      cacheKey: userCacheKey,
      configVersion: this.config.version,
      computedAt: now,
      items: personalized.slice(0, limit),
    };
  }

  async invalidateUser(
    tenantId: string,
    userId: string,
    actor: DiscoveryActor,
  ): Promise<number> {
    this.assertInvalidationAuthorized(tenantId, userId, actor);
    const prefix = `feed:v${this.config.version}:${tenantId}:user:${userId}:`;
    return this.cacheStore.deleteByPrefix(prefix);
  }

  async invalidateAll(actor: DiscoveryActor): Promise<void> {
    this.assertAdmin(actor);
    await this.cacheStore.clear();
  }

  private computeColdStartRanking(
    candidates: DiscoveryAgentCandidate[],
  ): PersonalizedRankedAgent[] {
    const ranked = AgentScoring.rank(candidates, this.config.scoringWeights);
    return ranked.map((entry) => ({
      ...entry,
      baseScore: entry.score,
      personalizationBoost: 0,
      finalScore: entry.score,
    }));
  }

  private computePersonalizedRanking(
    candidates: DiscoveryAgentCandidate[],
    profile: UserPreferenceProfile,
  ): PersonalizedRankedAgent[] {
    const blocked = new Set(profile.blockedAgentIds ?? []);
    const filtered = candidates.filter((c) => !blocked.has(c.agentId));
    const maxBoost = this.config.maxPersonalizationBoost;

    const scored = filtered.map((candidate) => {
      const base = AgentScoring.score(candidate, this.config.scoringWeights);

      let categoryBoost = 0;
      if (candidate.categories?.length) {
        const matches = candidate.categories.map(
          (cat) => profile.categoryAffinities[cat] ?? 0,
        );
        categoryBoost = Math.max(0, ...matches);
      }

      let tagBoost = 0;
      if (candidate.tags?.length && profile.tagAffinities) {
        const matches = candidate.tags.map(
          (tag) => profile.tagAffinities?.[tag] ?? 0,
        );
        tagBoost = Math.max(0, ...matches);
      }

      let riskAlignment = 0.5;
      if (typeof profile.preferredRisk === "number") {
        const candidateRisk = candidate.riskProfile ?? candidate.risk ?? 0.5;
        riskAlignment = Math.max(
          0,
          1 - Math.abs(candidateRisk - profile.preferredRisk),
        );
      }

      const rawAffinity =
        categoryBoost * 0.6 + tagBoost * 0.25 + riskAlignment * 0.15;
      const personalizationBoost =
        Math.round(Math.min(1, Math.max(0, rawAffinity)) * maxBoost * 100) /
        100;
      const finalScore =
        Math.round(Math.min(100, base.score + personalizationBoost) * 100) /
        100;

      return {
        ...base,
        rank: 0,
        baseScore: base.score,
        personalizationBoost,
        finalScore,
        score: finalScore,
      };
    });

    scored.sort(
      (a, b) =>
        b.finalScore - a.finalScore ||
        b.executions - a.executions ||
        a.agentId.localeCompare(b.agentId),
    );

    return scored.map((item, idx) => ({ ...item, rank: idx + 1 }));
  }

  private async fetchProfileWithRetry(
    tenantId: string,
    userId: string,
  ): Promise<UserPreferenceProfile | null> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      try {
        return await this.preferenceProvider!.getProfile(tenantId, userId);
      } catch (error) {
        lastError = error;
        const retryable =
          error instanceof TransientDiscoveryDependencyError ||
          (error as { retryable?: boolean })?.retryable === true;
        if (retryable && attempt < this.config.maxRetries) {
          await this.sleep(this.config.retryDelayMs * (attempt + 1));
          continue;
        }
        throw error;
      }
    }
    /* istanbul ignore next */
    throw lastError;
  }

  private async safeCacheGet(
    key: string,
  ): Promise<RankingCacheEntry | undefined> {
    try {
      return await this.cacheStore.get(key);
    } catch (error) {
      this.logger.warn(
        `Ranking cache read failed for key=${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  private async safeCacheSet(
    key: string,
    items: PersonalizedRankedAgent[],
    source: PersonalizedFeedResponse["source"],
    now: number,
  ): Promise<void> {
    try {
      await this.cacheStore.set(key, {
        key,
        items,
        source,
        configVersion: this.config.version,
        createdAtMs: now,
        expiresAtMs: now + this.config.ttlMs,
        staleUntilMs: now + this.config.ttlMs + this.config.maxStaleAgeMs,
      });
    } catch (error) {
      this.logger.warn(
        `Ranking cache write failed for key=${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private buildUserCacheKey(
    tenantId: string,
    userId: string,
    segment: string,
  ): string {
    return `feed:v${this.config.version}:${tenantId}:user:${userId}:${segment}`;
  }

  private buildColdStartCacheKey(tenantId: string, segment: string): string {
    return `feed:v${this.config.version}:${tenantId}:cold:${segment}`;
  }

  private assertFeedAccessAuthorized(
    request: PersonalizedFeedRequest,
    actor: DiscoveryActor,
  ): void {
    if (!actor) {
      throw new DiscoveryAuthorizationError("Missing discovery actor context");
    }
    if (actor.role === "discovery_admin" || actor.role === "service_actor") {
      return;
    }
    if (!request.userId) {
      return;
    }
    if (
      actor.role === "user" &&
      actor.userId === request.userId &&
      (!actor.tenantId || actor.tenantId === request.tenantId)
    ) {
      return;
    }
    throw new DiscoveryAuthorizationError(
      `Actor '${actor.actorId}' is not authorized to read personalized feed for user '${request.userId}' in tenant '${request.tenantId}'`,
    );
  }

  private assertInvalidationAuthorized(
    tenantId: string,
    userId: string,
    actor: DiscoveryActor,
  ): void {
    if (!actor) {
      throw new DiscoveryAuthorizationError("Missing discovery actor context");
    }
    if (actor.role === "discovery_admin" || actor.role === "service_actor") {
      return;
    }
    if (
      actor.role === "user" &&
      actor.userId === userId &&
      (!actor.tenantId || actor.tenantId === tenantId)
    ) {
      return;
    }
    throw new DiscoveryAuthorizationError(
      `Actor '${actor.actorId}' is not authorized to invalidate cache for user '${userId}'`,
    );
  }

  private assertAdmin(actor: DiscoveryActor): void {
    if (!actor || actor.role !== "discovery_admin") {
      throw new DiscoveryAuthorizationError(
        `Actor '${actor?.actorId ?? "unknown"}' requires 'discovery_admin' role`,
      );
    }
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
