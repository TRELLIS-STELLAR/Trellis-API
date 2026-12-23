import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  BoundedCacheInvalidationCoordinator,
  BoundedInvalidationError,
  CacheInvalidationBackingStore,
  CacheInvalidationPrincipal,
  createCacheServiceStoreAdapter,
  StoredCacheSnapshotEntry,
} from "./bounded-cache-invalidation.coordinator";
import type { CacheService } from "./cache.service";

class InMemoryBackingStore implements CacheInvalidationBackingStore {
  readonly data = new Map<string, StoredCacheSnapshotEntry>();
  readonly deletedBatches: string[][] = [];
  failDeleteBatchAt: number | null = null;
  transientDeleteFailures = 0;
  failRestore = false;
  deleteCalls = 0;

  seed(key: string, value: unknown, tags: string[] = []): void {
    this.data.set(key, { key, value, tags });
  }

  async deleteBatch(keys: string[]): Promise<number> {
    this.deleteCalls += 1;
    if (this.transientDeleteFailures > 0) {
      this.transientDeleteFailures -= 1;
      const err = new Error("Redis connection timeout") as Error & {
        code?: string;
      };
      err.code = "ETIMEDOUT";
      throw err;
    }
    if (
      this.failDeleteBatchAt !== null &&
      this.deleteCalls >= this.failDeleteBatchAt
    ) {
      throw new Error("Fatal storage permission error");
    }
    this.deletedBatches.push([...keys]);
    let removed = 0;
    for (const key of keys) {
      if (this.data.delete(key)) {
        removed += 1;
      }
    }
    return removed;
  }

  async readValues(keys: string[]): Promise<StoredCacheSnapshotEntry[]> {
    const out: StoredCacheSnapshotEntry[] = [];
    for (const key of keys) {
      const entry = this.data.get(key);
      if (entry) {
        out.push({ ...entry, tags: entry.tags ? [...entry.tags] : [] });
      }
    }
    return out;
  }

  async restoreBatch(entries: StoredCacheSnapshotEntry[]): Promise<number> {
    if (this.failRestore) {
      throw new Error("Restore write rejected");
    }
    for (const entry of entries) {
      this.data.set(entry.key, entry);
    }
    return entries.length;
  }

  async scanPrefix(prefix: string, limit: number): Promise<string[]> {
    const found: string[] = [];
    for (const key of this.data.keys()) {
      if (key.startsWith(prefix)) {
        found.push(key);
        if (found.length >= limit) {
          break;
        }
      }
    }
    return found;
  }
}

const ADMIN: CacheInvalidationPrincipal = {
  actorId: "admin-1",
  roles: ["ADMIN"],
};

const TENANT_A: CacheInvalidationPrincipal = {
  actorId: "svc-tenant-a",
  roles: ["TENANT_ADMIN"],
  tenantId: "acme",
};

const REGULAR_USER: CacheInvalidationPrincipal = {
  actorId: "user-1",
  roles: ["USER"],
};

describe("BoundedCacheInvalidationCoordinator (#622)", () => {
  let store: InMemoryBackingStore;
  let sleeps: number[];
  let coordinator: BoundedCacheInvalidationCoordinator;

  beforeEach(() => {
    store = new InMemoryBackingStore();
    sleeps = [];
    coordinator = new BoundedCacheInvalidationCoordinator(store, {
      maxTrackedKeys: 5,
      maxBatchSize: 2,
      maxKeysPerInvalidation: 6,
      maxRulesPerRequest: 3,
      maxPendingJobs: 2,
      maxRetries: 3,
      baseBackoffMs: 20,
      maxBackoffMs: 50,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });
  });

  describe("normal path: batching, LRU index, queue, and adapter", () => {
    it("invalidates by tag in bounded batches and rolls back", async () => {
      for (let i = 1; i <= 4; i += 1) {
        const key = `tenant:acme:item:${i}`;
        store.seed(key, { id: i }, ["tenant:acme:catalog"]);
        coordinator.trackKey(key, ["tenant:acme:catalog"]);
      }
      store.seed("tenant:other:item:1", { id: 99 }, ["tenant:other:catalog"]);
      coordinator.trackKey("tenant:other:item:1", ["tenant:other:catalog"]);

      const receipt = await coordinator.invalidate({
        principal: TENANT_A,
        selectors: [{ type: "tag", value: "tenant:acme:catalog" }],
        reason: "catalog-refresh",
      });

      expect(receipt.invalidatedCount).toBe(4);
      expect(receipt.batchesExecuted).toBe(2);
      expect(store.deletedBatches).toHaveLength(2);
      expect(store.deletedBatches[0]).toHaveLength(2);
      expect(store.data.has("tenant:acme:item:1")).toBe(false);
      expect(store.data.has("tenant:other:item:1")).toBe(true);

      const restored = await coordinator.rollbackReceipt(receipt, TENANT_A);
      expect(restored.restoredCount).toBe(4);
      expect(store.data.has("tenant:acme:item:1")).toBe(true);
    });

    it("enforces LRU eviction on the local tracked key index", () => {
      for (let i = 1; i <= 7; i += 1) {
        coordinator.trackKey(`k:${i}`, [`tag:${i}`]);
      }
      const stats = coordinator.getIndexStats();
      expect(stats.trackedKeys).toBe(5);
      expect(stats.evictions).toBe(2);
      expect(stats.tagCount).toBe(5);
    });

    it("queues and drains bounded invalidation jobs in FIFO", async () => {
      store.seed("tenant:acme:a", 1);
      store.seed("tenant:acme:b", 2);
      coordinator.trackKey("tenant:acme:a");
      coordinator.trackKey("tenant:acme:b");

      const q1 = coordinator.enqueueInvalidation({
        principal: TENANT_A,
        selectors: [{ type: "key", value: "tenant:acme:a" }],
      });
      const q2 = coordinator.enqueueInvalidation({
        principal: TENANT_A,
        selectors: [{ type: "key", value: "tenant:acme:b" }],
      });
      expect(q1).toBe(1);
      expect(q2).toBe(2);

      const drained = await coordinator.drainQueue();
      expect(drained.failures).toHaveLength(0);
      expect(drained.receipts).toHaveLength(2);
      expect(store.data.size).toBe(0);
    });

    it("adapts CacheService via createCacheServiceStoreAdapter", async () => {
      const delPattern = jest.fn().mockResolvedValue(1);
      const fakeCache = { delPattern } as unknown as CacheService;
      const adapter = createCacheServiceStoreAdapter(fakeCache);

      const deleted = await adapter.deleteBatch(["ns:1", "ns:2"]);
      expect(deleted).toBe(2);
      expect(delPattern).toHaveBeenCalledTimes(2);
    });
  });

  describe("failure path: bounds, wildcards, queue cap, and rollback", () => {
    it("rejects empty selectors, wildcards, and fan-out caps", async () => {
      await expect(
        coordinator.invalidate({ principal: ADMIN, selectors: [] }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        coordinator.invalidate({
          principal: ADMIN,
          selectors: [{ type: "prefix", value: "*" }],
        }),
      ).rejects.toThrow(BadRequestException);

      for (let i = 0; i < 8; i += 1) {
        store.seed(`bulk:${i}`, i);
      }

      await expect(
        coordinator.invalidate({
          principal: ADMIN,
          selectors: [{ type: "prefix", value: "bulk:" }],
          maxKeysOverride: 50,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(store.data.size).toBe(8);
    });

    it("rejects enqueue when bounded pending queue is saturated", () => {
      const job = {
        principal: ADMIN,
        selectors: [{ type: "key" as const, value: "k:1" }],
      };
      coordinator.enqueueInvalidation(job);
      coordinator.enqueueInvalidation(job);

      const overflow = () => coordinator.enqueueInvalidation(job);
      expect(overflow).toThrow(ServiceUnavailableException);
    });

    it("rolls back deleted batches on mid-flight failure", async () => {
      for (let i = 1; i <= 4; i += 1) {
        store.seed(`batch:${i}`, { v: i });
      }
      store.failDeleteBatchAt = 2;

      let caught: unknown;
      try {
        await coordinator.invalidate({
          principal: ADMIN,
          selectors: [{ type: "prefix", value: "batch:" }],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(BoundedInvalidationError);
      const failure = caught as BoundedInvalidationError;
      expect(failure.receipt.rolledBack).toBe(true);
      expect(failure.receipt.restoredCount).toBe(2);
      expect(store.data.size).toBe(4);
    });

    it("surfaces degraded rollback errors if restore fails", async () => {
      for (let i = 1; i <= 4; i += 1) {
        store.seed(`deg:${i}`, { v: i });
      }
      store.failDeleteBatchAt = 2;
      store.failRestore = true;

      let caught: unknown;
      try {
        await coordinator.invalidate({
          principal: ADMIN,
          selectors: [{ type: "prefix", value: "deg:" }],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(BoundedInvalidationError);
      const failure = caught as BoundedInvalidationError;
      expect(failure.receipt.rolledBack).toBe(false);
      expect(failure.receipt.degradedRollbackError).toContain(
        "Restore write rejected",
      );
    });
  });

  describe("retry path: transient errors use bounded backoff", () => {
    it("recovers after transient backing-store timeouts", async () => {
      store.seed("tenant:acme:retry:1", "ok");
      store.transientDeleteFailures = 2;

      const receipt = await coordinator.invalidate({
        principal: TENANT_A,
        selectors: [{ type: "key", value: "tenant:acme:retry:1" }],
      });

      expect(receipt.invalidatedCount).toBe(1);
      expect(receipt.retriesPerformed).toBe(2);
      expect(sleeps).toEqual([20, 40]);
    });

    it("caps exponential backoff at maxBackoffMs before failing", async () => {
      store.seed("tenant:acme:retry:2", "ok");
      store.transientDeleteFailures = 5;

      const run = coordinator.invalidate({
        principal: TENANT_A,
        selectors: [{ type: "key", value: "tenant:acme:retry:2" }],
      });
      await expect(run).rejects.toThrow(BoundedInvalidationError);
      expect(sleeps).toEqual([20, 40, 50]);
    });
  });

  describe("authorization path: tenant and role isolation", () => {
    it("blocks cross-tenant invalidation and unauthorized roles", async () => {
      store.seed("tenant:other:secret", "val");

      await expect(
        coordinator.invalidate({
          principal: TENANT_A,
          selectors: [{ type: "prefix", value: "tenant:other:" }],
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        coordinator.invalidate({
          principal: REGULAR_USER,
          selectors: [{ type: "key", value: "tenant:other:secret" }],
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(store.data.has("tenant:other:secret")).toBe(true);
    });

    it("blocks cross-tenant rollback while permitting ADMIN", async () => {
      store.seed("tenant:acme:k1", "v1");
      const receipt = await coordinator.invalidate({
        principal: TENANT_A,
        selectors: [{ type: "key", value: "tenant:acme:k1" }],
      });

      const tenantB: CacheInvalidationPrincipal = {
        actorId: "svc-tenant-b",
        roles: ["TENANT_ADMIN"],
        tenantId: "beta",
      };

      await expect(
        coordinator.rollbackReceipt(receipt, tenantB),
      ).rejects.toThrow(ForbiddenException);

      const restored = await coordinator.rollbackReceipt(receipt, ADMIN);
      expect(restored.restoredCount).toBe(1);
    });
  });
});
