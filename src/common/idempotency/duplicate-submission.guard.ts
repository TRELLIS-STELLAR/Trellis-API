import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash } from "crypto";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_MIN_LENGTH,
  IDEMPOTENCY_KEY_PATTERN,
} from "./idempotency.constants";

export type InFlightConflictMode = "reject" | "coalesce";

export interface DuplicateSubmissionGuardOptions {
  maxEntries?: number;
  defaultTtlMs?: number;
  requirePrincipal?: boolean;
  onInFlightConflict?: InFlightConflictMode;
  now?: () => number;
}

export interface DuplicateSubmissionRequest<T> {
  idempotencyKey: string;
  scope: string;
  principalId?: string | null;
  payload: unknown;
  ttlMs?: number;
  onInFlightConflict?: InFlightConflictMode;
  handler: () => Promise<T>;
  onRollback?: (error: unknown) => Promise<void> | void;
}

export interface DuplicateSubmissionResult<T> {
  value: T;
  replayed: boolean;
  coalesced: boolean;
  idempotencyKey: string;
  requestHash: string;
}

export interface DuplicateRetryOptions {
  maxRetries: number;
  isRetryable?: (error: unknown) => boolean;
}

interface InFlightEntry<T> {
  requestHash: string;
  promise: Promise<T>;
}

interface CompletedEntry<T> {
  requestHash: string;
  value: T;
  expiresAt: number;
}

const DEFAULT_MAX_ENTRIES = 5_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Concurrency-safe duplicate-submission guard (#623).
 *
 * Enforces single-writer in-flight locks, canonical payload conflict checks,
 * principal-scoped isolation, bounded LRU replay storage, and automatic lock
 * rollback on handler failure.
 */
export class DuplicateSubmissionGuard {
  private readonly inFlight = new Map<string, InFlightEntry<unknown>>();
  private readonly completed = new Map<string, CompletedEntry<unknown>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly requirePrincipal: boolean;
  private readonly defaultConflictMode: InFlightConflictMode;
  private readonly now: () => number;

  constructor(options: DuplicateSubmissionGuardOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.defaultTtlMs = Math.max(1, options.defaultTtlMs ?? DEFAULT_TTL_MS);
    this.requirePrincipal = options.requirePrincipal ?? true;
    this.defaultConflictMode = options.onInFlightConflict ?? "reject";
    this.now = options.now ?? Date.now;
  }

  validateKey(rawKey: string): string {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key) {
      throw new BadRequestException("Idempotency-Key is required");
    }
    if (key.length < IDEMPOTENCY_KEY_MIN_LENGTH) {
      throw new BadRequestException(
        `Idempotency-Key must be at least ${IDEMPOTENCY_KEY_MIN_LENGTH} chars`,
      );
    }
    if (key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
      throw new BadRequestException(
        `Idempotency-Key must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} chars`,
      );
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new BadRequestException("Idempotency-Key contains invalid chars");
    }
    return key;
  }

  fingerprintPayload(payload: unknown): string {
    return createHash("sha256")
      .update(this.canonicalize(payload))
      .digest("hex");
  }

  getStats(): { inFlightCount: number; completedCount: number } {
    return {
      inFlightCount: this.inFlight.size,
      completedCount: this.completed.size,
    };
  }

  async execute<T>(
    params: DuplicateSubmissionRequest<T>,
  ): Promise<DuplicateSubmissionResult<T>> {
    const idempotencyKey = this.validateKey(params.idempotencyKey);
    const scope = typeof params.scope === "string" ? params.scope.trim() : "";
    if (!scope) {
      throw new BadRequestException("Submission scope is required");
    }

    const principal = this.resolvePrincipal(params.principalId);
    const compositeKey = `${principal}::${scope}::${idempotencyKey}`;
    const requestHash = this.fingerprintPayload(params.payload);
    const conflictMode = params.onInFlightConflict ?? this.defaultConflictMode;

    const existingCompleted = this.readCompleted<T>(compositeKey);
    if (existingCompleted) {
      if (existingCompleted.requestHash !== requestHash) {
        throw new ConflictException(
          "Idempotency-Key was already used for a different request payload",
        );
      }
      return {
        value: existingCompleted.value,
        replayed: true,
        coalesced: false,
        idempotencyKey,
        requestHash,
      };
    }

    const active = this.inFlight.get(compositeKey) as
      | InFlightEntry<T>
      | undefined;
    if (active) {
      if (active.requestHash !== requestHash) {
        throw new ConflictException(
          "Idempotency-Key was already used for a different request payload",
        );
      }
      if (conflictMode === "coalesce") {
        const value = await active.promise;
        return {
          value,
          replayed: true,
          coalesced: true,
          idempotencyKey,
          requestHash,
        };
      }
      throw new ConflictException(
        "Duplicate submission is already in progress",
      );
    }

    const execution = this.runLeader(
      compositeKey,
      requestHash,
      params.ttlMs ?? this.defaultTtlMs,
      params.handler,
      params.onRollback,
    );
    this.inFlight.set(compositeKey, { requestHash, promise: execution });

    const value = await execution;
    return {
      value,
      replayed: false,
      coalesced: false,
      idempotencyKey,
      requestHash,
    };
  }

  async executeWithRetry<T>(
    params: DuplicateSubmissionRequest<T>,
    retryOptions: DuplicateRetryOptions,
  ): Promise<{ result: DuplicateSubmissionResult<T>; attempts: number }> {
    const maxRetries = Math.max(0, retryOptions.maxRetries);
    const isRetryable =
      retryOptions.isRetryable ??
      ((err: unknown): boolean => {
        if (
          err instanceof BadRequestException ||
          err instanceof ConflictException ||
          err instanceof UnauthorizedException
        ) {
          return false;
        }
        return true;
      });

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      try {
        const result = await this.execute(params);
        return { result, attempts: attempt };
      } catch (error) {
        lastError = error;
        if (!isRetryable(error) || attempt > maxRetries) {
          throw error;
        }
      }
    }

    throw lastError;
  }

  private async runLeader<T>(
    compositeKey: string,
    requestHash: string,
    ttlMs: number,
    handler: () => Promise<T>,
    onRollback?: (error: unknown) => Promise<void> | void,
  ): Promise<T> {
    try {
      const value = await handler();
      this.storeCompleted(compositeKey, {
        requestHash,
        value,
        expiresAt: this.now() + Math.max(1, ttlMs),
      });
      return value;
    } catch (error) {
      if (onRollback) {
        try {
          await onRollback(error);
        } catch {
          // Rollback cleanup failure must not mask the root handler error.
        }
      }
      throw error;
    } finally {
      this.inFlight.delete(compositeKey);
    }
  }

  private resolvePrincipal(rawPrincipal?: string | null): string {
    const trimmed = typeof rawPrincipal === "string" ? rawPrincipal.trim() : "";
    if (!trimmed) {
      if (this.requirePrincipal) {
        throw new UnauthorizedException(
          "Authenticated principal is required for idempotent submission",
        );
      }
      return "anonymous";
    }
    return trimmed;
  }

  private readCompleted<T>(compositeKey: string): CompletedEntry<T> | null {
    const entry = this.completed.get(compositeKey) as
      | CompletedEntry<T>
      | undefined;
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= this.now()) {
      this.completed.delete(compositeKey);
      return null;
    }
    this.completed.delete(compositeKey);
    this.completed.set(compositeKey, entry);
    return entry;
  }

  private storeCompleted<T>(
    compositeKey: string,
    entry: CompletedEntry<T>,
  ): void {
    if (this.completed.has(compositeKey)) {
      this.completed.delete(compositeKey);
    } else if (this.completed.size >= this.maxEntries) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey !== undefined) {
        this.completed.delete(oldestKey);
      }
    }
    this.completed.set(compositeKey, entry);
  }

  private canonicalize(value: unknown): string {
    if (value === null || value === undefined) {
      return "null";
    }
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return JSON.stringify(value);
    }
    if (typeof value === "bigint") {
      return JSON.stringify(value.toString());
    }
    if (value instanceof Date) {
      return JSON.stringify(value.toISOString());
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => this.canonicalize(item)).join(",")}]`;
    }
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const pairs = Object.keys(obj)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${this.canonicalize(obj[k])}`);
      return `{${pairs.join(",")}}`;
    }
    return "null";
  }
}
