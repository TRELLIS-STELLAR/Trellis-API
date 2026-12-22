import {
  InMemoryLruRankingCache,
  PersonalizedRankingCacheService,
} from "./personalized-ranking-cache.service";
import {
  DiscoveryActor,
  DiscoveryAgentCandidate,
  DiscoveryAuthorizationError,
  TransientDiscoveryDependencyError,
  UserPreferenceProfile,
  UserPreferenceProvider,
} from "./personalized-ranking-cache.types";

const ADMIN_ACTOR: DiscoveryActor = {
  actorId: "admin-1",
  role: "discovery_admin",
};

const ALICE_ACTOR: DiscoveryActor = {
  actorId: "user-alice",
  role: "user",
  userId: "alice",
  tenantId: "tenant-1",
};

const BOB_ACTOR: DiscoveryActor = {
  actorId: "user-bob",
  role: "user",
  userId: "bob",
  tenantId: "tenant-1",
};

const ANON_ACTOR: DiscoveryActor = {
  actorId: "anon",
  role: "anonymous",
};

const CANDIDATES: DiscoveryAgentCandidate[] = [
  {
    agentId: "agent-defi-alpha",
    successRate: 0.9,
    roi: 0.25,
    risk: 0.2,
    userRating: 4.6,
    executions: 500,
    categories: ["defi", "yield"],
    tags: ["stellar", "low-risk"],
  },
  {
    agentId: "agent-nft-sniper",
    successRate: 0.78,
    roi: 0.15,
    risk: 0.5,
    userRating: 4.1,
    executions: 200,
    categories: ["nft"],
    tags: ["art", "momentum"],
  },
  {
    agentId: "agent-arbitrage-pro",
    successRate: 0.85,
    roi: 0.2,
    risk: 0.3,
    userRating: 4.4,
    executions: 350,
    categories: ["arbitrage"],
    tags: ["dex", "fast"],
  },
];

describe("PersonalizedRankingCacheService (#518)", () => {
  let now: number;
  let profiles: Map<string, UserPreferenceProfile>;
  let providerCalls: number;
  let provider: UserPreferenceProvider;
  let service: PersonalizedRankingCacheService;

  beforeEach(() => {
    now = 1_750_000_000_000;
    profiles = new Map();
    providerCalls = 0;
    provider = {
      getProfile: async (tenantId, userId) => {
        providerCalls++;
        return profiles.get(`${tenantId}:${userId}`) ?? null;
      },
    };

    service = new PersonalizedRankingCacheService({
      cacheStore: new InMemoryLruRankingCache(20),
      preferenceProvider: provider,
      nowMs: () => now,
      config: {
        ttlMs: 10_000,
        maxStaleAgeMs: 30_000,
        minInteractionsForPersonalization: 3,
        maxPersonalizationBoost: 25,
        maxRetries: 2,
        retryDelayMs: 0,
      },
    });
  });

  describe("normal path: personalization & LRU/TTL caching", () => {
    it("computes personalized ranking for warm users, boosts preferred categories, and serves subsequent hits from cache", async () => {
      profiles.set("tenant-1:alice", {
        userId: "alice",
        tenantId: "tenant-1",
        interactionCount: 12,
        categoryAffinities: { nft: 1.0 },
        tagAffinities: { art: 1.0 },
        preferredRisk: 0.5,
      });

      const first = await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "alice",
          candidates: CANDIDATES,
          limit: 3,
        },
        ALICE_ACTOR,
      );

      expect(first.source).toBe("personalized_computed");
      expect(first.degraded).toBe(false);
      // NFT sniper gets strong boost and overtakes global #1
      expect(first.items[0].agentId).toBe("agent-nft-sniper");
      expect(first.items[0].personalizationBoost).toBeGreaterThan(15);
      expect(providerCalls).toBe(1);

      // Second call within TTL hits cache without calling preference provider
      now += 2_000;
      const second = await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "alice",
          candidates: CANDIDATES,
          limit: 3,
        },
        ALICE_ACTOR,
      );
      expect(second.source).toBe("cache_hit");
      expect(second.items[0].agentId).toBe("agent-nft-sniper");
      expect(providerCalls).toBe(1);
    });

    it("falls back to shared cold-start global ranking for anonymous or sparse-history users", async () => {
      // Sparse user (< minInteractionsForPersonalization)
      profiles.set("tenant-1:bob", {
        userId: "bob",
        tenantId: "tenant-1",
        interactionCount: 1,
        categoryAffinities: { nft: 1.0 },
      });

      const sparseRes = await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "bob",
          candidates: CANDIDATES,
        },
        BOB_ACTOR,
      );
      expect(sparseRes.source).toBe("cold_start_fallback");
      expect(sparseRes.items[0].agentId).toBe("agent-defi-alpha");
      expect(sparseRes.items[0].personalizationBoost).toBe(0);

      // Anonymous user
      const anonRes = await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: null,
          candidates: CANDIDATES,
        },
        ANON_ACTOR,
      );
      expect(anonRes.source).toBe("cold_start_fallback");
      expect(anonRes.items[0].agentId).toBe("agent-defi-alpha");
    });
  });

  describe("failure & retry paths", () => {
    it("retries transient preference provider errors and succeeds on recovery", async () => {
      let attempts = 0;
      service.setPreferenceProvider({
        getProfile: async () => {
          attempts++;
          if (attempts <= 2) {
            throw new TransientDiscoveryDependencyError("Profile store 503");
          }
          return {
            userId: "alice",
            tenantId: "tenant-1",
            interactionCount: 10,
            categoryAffinities: { arbitrage: 1.0 },
          };
        },
      });

      const res = await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "alice",
          candidates: CANDIDATES,
        },
        ALICE_ACTOR,
      );

      expect(attempts).toBe(3);
      expect(res.source).toBe("personalized_computed");
      expect(res.items[0].agentId).toBe("agent-arbitrage-pro");
    });

    it("serves stale-on-error when cached entry is expired but within maxStaleAgeMs, and degrades to cold-start otherwise", async () => {
      profiles.set("tenant-1:alice", {
        userId: "alice",
        tenantId: "tenant-1",
        interactionCount: 10,
        categoryAffinities: { nft: 1.0 },
      });

      // Populate cache
      await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "alice",
          candidates: CANDIDATES,
        },
        ALICE_ACTOR,
      );

      // Advance past TTL (10s) but within stale window (+30s)
      now += 15_000;
      service.setPreferenceProvider({
        getProfile: async () => {
          throw new TransientDiscoveryDependencyError("Profile DB outage");
        },
      });

      const staleRes = await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "alice",
          candidates: CANDIDATES,
        },
        ALICE_ACTOR,
      );
      expect(staleRes.source).toBe("stale_cache_fallback");
      expect(staleRes.degraded).toBe(true);
      expect(staleRes.items[0].agentId).toBe("agent-nft-sniper");

      // Advance past stale window -> degrades to cold-start global ranking
      now += 40_000;
      const degradedRes = await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "alice",
          candidates: CANDIDATES,
        },
        ALICE_ACTOR,
      );
      expect(degradedRes.source).toBe("degraded_cold_start_fallback");
      expect(degradedRes.degraded).toBe(true);
      expect(degradedRes.items[0].agentId).toBe("agent-defi-alpha");
    });
  });

  describe("authorization, invalidation & config rollback", () => {
    it("blocks cross-user personalized feed reads and unauthorized cache invalidations", async () => {
      await expect(
        service.getPersonalizedFeed(
          {
            tenantId: "tenant-1",
            userId: "alice",
            candidates: CANDIDATES,
          },
          BOB_ACTOR,
        ),
      ).rejects.toThrow(DiscoveryAuthorizationError);

      await expect(
        service.invalidateUser("tenant-1", "alice", BOB_ACTOR),
      ).rejects.toThrow(DiscoveryAuthorizationError);

      await expect(service.invalidateAll(ALICE_ACTOR)).rejects.toThrow(
        DiscoveryAuthorizationError,
      );
    });

    it("supports self-invalidation, admin config updates, and config rollback", async () => {
      profiles.set("tenant-1:alice", {
        userId: "alice",
        tenantId: "tenant-1",
        interactionCount: 10,
        categoryAffinities: { nft: 1.0 },
      });

      await service.getPersonalizedFeed(
        {
          tenantId: "tenant-1",
          userId: "alice",
          candidates: CANDIDATES,
        },
        ALICE_ACTOR,
      );

      const deleted = await service.invalidateUser(
        "tenant-1",
        "alice",
        ALICE_ACTOR,
      );
      expect(deleted).toBe(1);

      const v2 = await service.updateConfig(
        { maxPersonalizationBoost: 5 },
        ADMIN_ACTOR,
      );
      expect(v2.version).toBe(2);
      expect(v2.maxPersonalizationBoost).toBe(5);

      const rolled = await service.rollbackConfig(ADMIN_ACTOR);
      expect(rolled?.version).toBe(1);
      expect(rolled?.maxPersonalizationBoost).toBe(25);
    });
  });
});
