import {
  BadRequestException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import type { CacheService } from "./cache.service";

export interface CacheInvalidationPrincipal {
  actorId: string;
  roles: string[];
  tenantId?: string;
  allowedNamespaces?: string[];
}

export type InvalidationSelectorType = "key" | "prefix" | "tag";

export interface BoundedInvalidationSelector {
  type: InvalidationSelectorType;
  value: string;
}

export interface BoundedInvalidationRequest {
  principal: CacheInvalidationPrincipal;
  selectors: BoundedInvalidationSelector[];
  reason?: string;
  maxKeysOverride?: number;
  rollbackOnFailure?: boolean;
}

export interface StoredCacheSnapshotEntry {
  key: string;
  value: unknown;
  ttlSeconds?: number;
  tags?: string[];
}

export interface CacheInvalidationBackingStore {
  deleteBatch(keys: string[]): Promise<number>;
  readValues?(keys: string[]): Promise<StoredCacheSnapshotEntry[]>;
  restoreBatch?(entries: StoredCacheSnapshotEntry[]): Promise<number>;
  scanPrefix?(prefix: string, limit: number): Promise<string[]>;
}

export interface BoundedInvalidationCoordinatorConfig {
  maxTrackedKeys?: number;
  maxBatchSize?: number;
  maxKeysPerInvalidation?: number;
  maxRulesPerRequest?: number;
  maxPendingJobs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface InvalidationAuditReceipt {
  receiptId: string;
  actorId: string;
  tenantId?: string;
  reason?: string;
  timestamp: string;
  invalidatedCount: number;
  invalidatedKeys: string[];
  batchesExecuted: number;
  retriesPerformed: number;
  rolledBack: boolean;
  restoredCount: number;
  degradedRollbackError?: string;
  snapshot: StoredCacheSnapshotEntry[];
}

export interface BoundedInvalidationIndexStats {
  trackedKeys: number;
  maxTrackedKeys: number;
  evictions: number;
  pendingJobs: number;
  maxPendingJobs: number;
  tagCount: number;
}

export class BoundedInvalidationError extends ServiceUnavailableException {
  constructor(
    message: string,
    public readonly receipt: InvalidationAuditReceipt,
  ) {
    super({
      statusCode: 503,
      error: "Service Unavailable",
      message,
      receiptId: receipt.receiptId,
      rolledBack: receipt.rolledBack,
      restoredCount: receipt.restoredCount,
      degradedRollbackError: receipt.degradedRollbackError,
    });
  }
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "CLUSTERDOWN",
  "LOADING",
  "TRYAGAIN",
]);

export function isTransientCacheError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as {
    code?: unknown;
    message?: unknown;
    retryable?: unknown;
  };
  if (candidate.retryable === true) {
    return true;
  }
  if (
    typeof candidate.code === "string" &&
    TRANSIENT_ERROR_CODES.has(candidate.code.toUpperCase())
  ) {
    return true;
  }
  if (typeof candidate.message === "string") {
    const lower = candidate.message.toLowerCase();
    return (
      lower.includes("timeout") ||
      lower.includes("transient") ||
      lower.includes("connection") ||
      lower.includes("unavailable")
    );
  }
  return false;
}

const defaultSleep = (ms: number): Promise<void> => {
  return new Promise((resolve) => setTimeout(resolve, ms));
};

/**
 * Bounded cache invalidation coordinator (#622).
 *
 * Enforces capacity-bounded key/tag tracking (LRU), fan-out and batch limits,
 * bounded queue backpressure, tenant/namespace authorization, exponential
 * backoff retries on transient backing-store faults, and automatic rollback.
 */
export class BoundedCacheInvalidationCoordinator {
  private readonly logger = new Logger(
    BoundedCacheInvalidationCoordinator.name,
  );
  private readonly keyTags = new Map<string, Set<string>>();
  private readonly tagKeys = new Map<string, Set<string>>();
  private readonly pendingQueue: BoundedInvalidationRequest[] = [];

  private readonly maxTrackedKeys: number;
  private readonly maxBatchSize: number;
  private readonly maxKeysPerInvalidation: number;
  private readonly maxRulesPerRequest: number;
  private readonly maxPendingJobs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  private evictions = 0;

  constructor(
    private readonly store: CacheInvalidationBackingStore,
    config: BoundedInvalidationCoordinatorConfig = {},
  ) {
    this.maxTrackedKeys = Math.max(1, config.maxTrackedKeys ?? 10_000);
    this.maxBatchSize = Math.max(1, config.maxBatchSize ?? 100);
    this.maxKeysPerInvalidation = Math.max(
      1,
      config.maxKeysPerInvalidation ?? 1_000,
    );
    this.maxRulesPerRequest = Math.max(1, config.maxRulesPerRequest ?? 20);
    this.maxPendingJobs = Math.max(1, config.maxPendingJobs ?? 64);
    this.maxRetries = Math.max(0, config.maxRetries ?? 3);
    this.baseBackoffMs = Math.max(0, config.baseBackoffMs ?? 25);
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      config.maxBackoffMs ?? 500,
    );
    this.sleep = config.sleep ?? defaultSleep;
  }

  trackKey(key: string, tags: string[] = []): void {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new BadRequestException("Tracked cache key must not be empty");
    }

    if (this.keyTags.has(normalizedKey)) {
      this.untrackKey(normalizedKey);
    } else if (this.keyTags.size >= this.maxTrackedKeys) {
      const oldestKey = this.keyTags.keys().next().value;
      if (oldestKey !== undefined) {
        this.untrackKey(oldestKey);
        this.evictions += 1;
      }
    }

    const cleanTags = new Set(
      tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0),
    );
    this.keyTags.set(normalizedKey, cleanTags);
    for (const tag of cleanTags) {
      let keys = this.tagKeys.get(tag);
      if (!keys) {
        keys = new Set<string>();
        this.tagKeys.set(tag, keys);
      }
      keys.add(normalizedKey);
    }
  }

  untrackKey(key: string): boolean {
    const tags = this.keyTags.get(key);
    if (!tags) {
      return false;
    }
    for (const tag of tags) {
      const members = this.tagKeys.get(tag);
      if (members) {
        members.delete(key);
        if (members.size === 0) {
          this.tagKeys.delete(tag);
        }
      }
    }
    this.keyTags.delete(key);
    return true;
  }

  getIndexStats(): BoundedInvalidationIndexStats {
    return {
      trackedKeys: this.keyTags.size,
      maxTrackedKeys: this.maxTrackedKeys,
      evictions: this.evictions,
      pendingJobs: this.pendingQueue.length,
      maxPendingJobs: this.maxPendingJobs,
      tagCount: this.tagKeys.size,
    };
  }

  enqueueInvalidation(request: BoundedInvalidationRequest): number {
    this.assertAuthorized(request.principal, request.selectors);
    this.validateSelectors(request.selectors);

    if (this.pendingQueue.length >= this.maxPendingJobs) {
      throw new ServiceUnavailableException(
        `Invalidation queue capacity (${this.maxPendingJobs}) reached`,
      );
    }
    this.pendingQueue.push(request);
    return this.pendingQueue.length;
  }

  async drainQueue(
    maxJobs = this.pendingQueue.length,
  ): Promise<{ receipts: InvalidationAuditReceipt[]; failures: Error[] }> {
    const budget = Math.max(0, Math.min(maxJobs, this.pendingQueue.length));
    const receipts: InvalidationAuditReceipt[] = [];
    const failures: Error[] = [];

    for (let i = 0; i < budget; i += 1) {
      const nextJob = this.pendingQueue.shift();
      if (!nextJob) {
        break;
      }
      try {
        receipts.push(await this.invalidate(nextJob));
      } catch (error) {
        failures.push(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }

    return { receipts, failures };
  }

  async invalidate(
    request: BoundedInvalidationRequest,
  ): Promise<InvalidationAuditReceipt> {
    this.validateSelectors(request.selectors);
    this.assertAuthorized(request.principal, request.selectors);

    const maxKeys = this.resolveMaxKeysLimit(request.maxKeysOverride);
    let retriesPerformed = 0;

    const matchedKeys = await this.resolveTargetKeys(
      request.selectors,
      maxKeys,
      () => {
        retriesPerformed += 1;
      },
    );

    if (matchedKeys.length > maxKeys) {
      throw new BadRequestException(
        `Invalidation fan-out (${matchedKeys.length}) exceeds cap (${maxKeys})`,
      );
    }

    let snapshot: StoredCacheSnapshotEntry[] = [];
    if (matchedKeys.length > 0 && this.store.readValues) {
      const reader = this.store.readValues.bind(this.store);
      snapshot = await this.executeWithRetry(
        () => reader(matchedKeys),
        () => {
          retriesPerformed += 1;
        },
      );
    }

    const receiptId = randomUUID();
    const timestamp = new Date().toISOString();
    const deletedKeys: string[] = [];
    let batchesExecuted = 0;

    for (let i = 0; i < matchedKeys.length; i += this.maxBatchSize) {
      const chunk = matchedKeys.slice(i, i + this.maxBatchSize);
      try {
        await this.executeWithRetry(
          () => this.store.deleteBatch(chunk),
          () => {
            retriesPerformed += 1;
          },
        );
        deletedKeys.push(...chunk);
        batchesExecuted += 1;
      } catch (error) {
        const rollbackResult = await this.attemptRollback(
          request.rollbackOnFailure !== false,
          deletedKeys,
          snapshot,
        );
        const receipt: InvalidationAuditReceipt = {
          receiptId,
          actorId: request.principal.actorId,
          tenantId: request.principal.tenantId,
          reason: request.reason,
          timestamp,
          invalidatedCount: deletedKeys.length,
          invalidatedKeys: deletedKeys,
          batchesExecuted,
          retriesPerformed,
          rolledBack: rollbackResult.rolledBack,
          restoredCount: rollbackResult.restoredCount,
          degradedRollbackError: rollbackResult.error,
          snapshot,
        };
        const msg =
          error instanceof Error ? error.message : "Cache invalidation failed";
        const batchNum = batchesExecuted + 1;
        throw new BoundedInvalidationError(
          `Cache invalidation failed at batch ${batchNum}: ${msg}`,
          receipt,
        );
      }
    }

    for (const key of deletedKeys) {
      this.untrackKey(key);
    }

    return {
      receiptId,
      actorId: request.principal.actorId,
      tenantId: request.principal.tenantId,
      reason: request.reason,
      timestamp,
      invalidatedCount: deletedKeys.length,
      invalidatedKeys: deletedKeys,
      batchesExecuted,
      retriesPerformed,
      rolledBack: false,
      restoredCount: 0,
      snapshot,
    };
  }

  async rollbackReceipt(
    receipt: InvalidationAuditReceipt,
    principal: CacheInvalidationPrincipal,
  ): Promise<{ restoredCount: number; restoredKeys: string[] }> {
    this.assertRollbackAuthorized(principal, receipt);

    if (!this.store.restoreBatch) {
      throw new BadRequestException(
        "Backing store does not support snapshot restoration",
      );
    }

    const entries = receipt.snapshot ?? [];
    const restoredKeys: string[] = [];
    const restorer = this.store.restoreBatch.bind(this.store);

    for (let i = 0; i < entries.length; i += this.maxBatchSize) {
      const chunk = entries.slice(i, i + this.maxBatchSize);
      await this.executeWithRetry(() => restorer(chunk));
      for (const entry of chunk) {
        this.trackKey(entry.key, entry.tags ?? []);
        restoredKeys.push(entry.key);
      }
    }

    return { restoredCount: restoredKeys.length, restoredKeys };
  }

  private resolveMaxKeysLimit(override?: number): number {
    if (override === undefined) {
      return this.maxKeysPerInvalidation;
    }
    if (!Number.isInteger(override) || override < 1) {
      throw new BadRequestException(
        "maxKeysOverride must be a positive integer >= 1",
      );
    }
    return Math.min(override, this.maxKeysPerInvalidation);
  }

  private validateSelectors(selectors: BoundedInvalidationSelector[]): void {
    if (!Array.isArray(selectors) || selectors.length === 0) {
      throw new BadRequestException(
        "At least one invalidation selector is required",
      );
    }
    if (selectors.length > this.maxRulesPerRequest) {
      const cap = this.maxRulesPerRequest;
      throw new BadRequestException(
        `Selector count (${selectors.length}) exceeds cap (${cap})`,
      );
    }
    for (const selector of selectors) {
      const value =
        typeof selector?.value === "string" ? selector.value.trim() : "";
      if (!value) {
        throw new BadRequestException(
          "Invalidation selector value must not be empty",
        );
      }
      if (value === "*" || value === "**") {
        throw new BadRequestException(
          "Global wildcard cache invalidation is forbidden",
        );
      }
    }
  }

  private assertAuthorized(
    principal: CacheInvalidationPrincipal | undefined,
    selectors: BoundedInvalidationSelector[],
  ): void {
    if (!principal || !principal.actorId || !principal.actorId.trim()) {
      throw new ForbiddenException(
        "Authenticated principal is required for cache invalidation",
      );
    }

    const roles = (principal.roles ?? []).map((r) => r.toUpperCase());
    if (roles.includes("ADMIN") || roles.includes("MAINTAINER")) {
      return;
    }

    const isTenantScoped =
      roles.includes("TENANT_ADMIN") || roles.includes("SERVICE");
    if (!isTenantScoped) {
      throw new ForbiddenException(
        "Caller lacks cache invalidation privileges",
      );
    }

    const allowedPrefixes: string[] = [];
    if (principal.tenantId && principal.tenantId.trim()) {
      allowedPrefixes.push(`tenant:${principal.tenantId.trim()}:`);
    }
    for (const ns of principal.allowedNamespaces ?? []) {
      const trimmed = ns.trim();
      if (trimmed && trimmed !== "*") {
        allowedPrefixes.push(trimmed.endsWith(":") ? trimmed : `${trimmed}:`);
      }
    }

    if (allowedPrefixes.length === 0) {
      throw new ForbiddenException(
        "Tenant-scoped caller must specify tenantId or allowedNamespaces",
      );
    }

    for (const selector of selectors) {
      const value = selector.value.trim();
      const permitted = allowedPrefixes.some((prefix) =>
        value.startsWith(prefix),
      );
      if (!permitted) {
        throw new ForbiddenException(
          `Selector "${value}" is outside caller authorization scope`,
        );
      }
    }
  }

  private assertRollbackAuthorized(
    principal: CacheInvalidationPrincipal | undefined,
    receipt: InvalidationAuditReceipt,
  ): void {
    if (!principal || !principal.actorId || !principal.actorId.trim()) {
      throw new ForbiddenException(
        "Authenticated principal is required for cache rollback",
      );
    }
    const roles = (principal.roles ?? []).map((r) => r.toUpperCase());
    if (roles.includes("ADMIN") || roles.includes("MAINTAINER")) {
      return;
    }
    const isTenantScoped =
      roles.includes("TENANT_ADMIN") || roles.includes("SERVICE");
    if (
      isTenantScoped &&
      receipt.tenantId &&
      principal.tenantId === receipt.tenantId
    ) {
      return;
    }
    throw new ForbiddenException(
      "Caller is not authorized to roll back this invalidation receipt",
    );
  }

  private async resolveTargetKeys(
    selectors: BoundedInvalidationSelector[],
    maxKeys: number,
    onRetry: () => void,
  ): Promise<string[]> {
    const matched = new Set<string>();

    for (const selector of selectors) {
      const value = selector.value.trim();
      if (selector.type === "key") {
        matched.add(value);
      } else if (selector.type === "tag") {
        const tagged = this.tagKeys.get(value);
        if (tagged) {
          for (const key of tagged) {
            matched.add(key);
          }
        }
      } else if (selector.type === "prefix") {
        for (const key of this.keyTags.keys()) {
          if (key.startsWith(value)) {
            matched.add(key);
          }
        }
        if (this.store.scanPrefix) {
          const scanner = this.store.scanPrefix.bind(this.store);
          const remoteKeys = await this.executeWithRetry(
            () => scanner(value, maxKeys + 1),
            onRetry,
          );
          for (const key of remoteKeys) {
            matched.add(key);
          }
        }
      }
    }

    return Array.from(matched);
  }

  private async executeWithRetry<T>(
    operation: () => Promise<T>,
    onRetry?: () => void,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        const canRetry =
          attempt <= this.maxRetries && isTransientCacheError(error);
        if (!canRetry) {
          throw error;
        }
        onRetry?.();
        const rawDelay = this.baseBackoffMs * Math.pow(2, attempt - 1);
        const delayMs = Math.min(this.maxBackoffMs, rawDelay);
        if (delayMs > 0) {
          await this.sleep(delayMs);
        }
      }
    }
    throw lastError;
  }

  private async attemptRollback(
    enabled: boolean,
    deletedKeys: string[],
    snapshot: StoredCacheSnapshotEntry[],
  ): Promise<{ rolledBack: boolean; restoredCount: number; error?: string }> {
    if (!enabled || deletedKeys.length === 0 || !this.store.restoreBatch) {
      return { rolledBack: false, restoredCount: 0 };
    }

    const deletedSet = new Set(deletedKeys);
    const toRestore = snapshot.filter((entry) => deletedSet.has(entry.key));
    if (toRestore.length === 0) {
      return { rolledBack: false, restoredCount: 0 };
    }

    let restoredCount = 0;
    try {
      for (let i = 0; i < toRestore.length; i += this.maxBatchSize) {
        const chunk = toRestore.slice(i, i + this.maxBatchSize);
        await this.store.restoreBatch(chunk);
        restoredCount += chunk.length;
      }
      return { rolledBack: true, restoredCount };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Cache invalidation rollback degraded: ${msg}`);
      return {
        rolledBack: false,
        restoredCount,
        error: msg,
      };
    }
  }
}

export function createCacheServiceStoreAdapter(
  cache: CacheService,
): CacheInvalidationBackingStore {
  return {
    deleteBatch: async (keys: string[]): Promise<number> => {
      let deleted = 0;
      for (const key of keys) {
        deleted += await cache.delPattern(key);
      }
      return deleted;
    },
  };
}
