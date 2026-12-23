/**
 * Durable checkpoint service for external side effects.
 *
 * Provides at-most-once and at-least-once guarantees for external operations:
 * - Records checkpoints before and after external calls
 * - Supports idempotent retry with deduplication
 * - Prevents concurrent duplicate execution with expiring leases
 * - Enables recovery from partial failures
 * - Tracks operation lifecycle and audit trail
 * - Optionally persists checkpoints through a durable store
 */

import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
  OnModuleInit,
} from "@nestjs/common";
import { v4 as uuidv4 } from "uuid";
import {
  CHECKPOINT_STORE,
  CheckpointStore,
  FileCheckpointStore,
} from "./checkpoint.store";
import {
  CheckpointGuard,
  CheckpointMetadata,
  CheckpointPersistenceError,
  CheckpointStats,
  CheckpointStatus,
  CreateCheckpointOptions,
  OperationType,
} from "./checkpoint.types";

export {
  CheckpointPersistenceError,
  CheckpointStatus,
  OperationType,
} from "./checkpoint.types";
export type {
  CheckpointGuard,
  CheckpointMetadata,
  CheckpointStats,
  CreateCheckpointOptions,
} from "./checkpoint.types";

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const TERMINAL_STATUSES = new Set<CheckpointStatus>([
  CheckpointStatus.COMPLETED,
  CheckpointStatus.FAILED,
  CheckpointStatus.ROLLED_BACK,
]);

function positiveIntFromEnv(
  value: string | undefined,
  fallback: number,
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

@Injectable()
export class CheckpointService implements OnModuleInit {
  private readonly logger = new Logger(CheckpointService.name);
  private readonly checkpoints = new Map<string, CheckpointMetadata>();
  private readonly idempotencyCache = new Map<string, string>(); // idempotencyKey -> operationId
  private readonly defaultTTL = 24 * 60 * 60 * 1000; // 24 hours
  private duplicatesPrevented = 0;
  private readonly store?: CheckpointStore;
  private readonly defaultLeaseMs: number;
  private loaded = false;
  private loading?: Promise<void>;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(
    @Optional()
    @Inject(CHECKPOINT_STORE)
    store?: CheckpointStore,
  ) {
    this.store =
      store ??
      (process.env.CHECKPOINT_STORAGE_PATH
        ? new FileCheckpointStore(process.env.CHECKPOINT_STORAGE_PATH)
        : undefined);
    this.defaultLeaseMs = positiveIntFromEnv(
      process.env.CHECKPOINT_LEASE_MS,
      DEFAULT_LEASE_MS,
    );
  }

  async onModuleInit(): Promise<void> {
    await this.ensureLoaded();
  }

  /**
   * Create a checkpoint before executing an external operation.
   * Returns a guard that indicates whether the operation should proceed.
   */
  async createCheckpoint(
    operationType: OperationType,
    idempotencyKey: string,
    context: Record<string, any> = {},
    options: CreateCheckpointOptions = {},
  ): Promise<CheckpointGuard> {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
      throw new Error("idempotencyKey must be a non-empty string");
    }

    return this.runExclusive(async () => {
      await this.ensureLoaded();

      const now = new Date();
      const leaseMs = options.leaseMs ?? this.defaultLeaseMs;
      const existingOperationId = this.idempotencyCache.get(idempotencyKey);

      if (existingOperationId) {
        const existing = this.checkpoints.get(existingOperationId);
        if (!existing) {
          this.idempotencyCache.delete(idempotencyKey);
        } else {
          const terminal = TERMINAL_STATUSES.has(existing.status);
          const expiredTerminal =
            terminal &&
            !!existing.expiresAt &&
            existing.expiresAt.getTime() <= now.getTime();

          if (!expiredTerminal) {
            if (existing.operationType !== operationType) {
              this.duplicatesPrevented++;
              return {
                operationId: existingOperationId,
                canProceed: false,
                reason: `Idempotency key already used for operation type ${existing.operationType}`,
              };
            }

            if (
              existing.actorId &&
              (!options.actorId || existing.actorId !== options.actorId)
            ) {
              this.duplicatesPrevented++;
              this.logger.warn(
                `Rejected checkpoint reuse for ${existingOperationId}: actor mismatch`,
              );
              return {
                operationId: existingOperationId,
                canProceed: false,
                reason: "Actor is not authorized for this checkpoint",
              };
            }

            if (existing.status === CheckpointStatus.COMPLETED) {
              this.duplicatesPrevented++;
              this.logger.debug(
                `Duplicate operation prevented: ${operationType} with key ${idempotencyKey}`,
              );
              return {
                operationId: existingOperationId,
                canProceed: false,
                previousResult: existing.response,
                reason: "Operation already completed",
              };
            }

            if (existing.status === CheckpointStatus.IN_PROGRESS) {
              const leaseActive =
                !!existing.leaseExpiresAt &&
                existing.leaseExpiresAt.getTime() > now.getTime();
              if (leaseActive) {
                this.duplicatesPrevented++;
                return {
                  operationId: existingOperationId,
                  canProceed: false,
                  reason: "Operation already in progress",
                };
              }

              if (existing.retryCount >= existing.maxRetries) {
                this.logger.warn(
                  `Max retries exceeded for operation ${existingOperationId}`,
                );
                return {
                  operationId: existingOperationId,
                  canProceed: false,
                  reason: "Max retries exceeded",
                };
              }

              const updated: CheckpointMetadata = {
                ...existing,
                retryCount: existing.retryCount + 1,
                updatedAt: now,
                error: undefined,
                leaseExpiresAt: new Date(now.getTime() + leaseMs),
              };
              await this.persist(updated);
              this.checkpoints.set(existingOperationId, updated);
              this.logger.log(
                `Retrying expired operation ${existingOperationId} (attempt ${updated.retryCount}/${updated.maxRetries})`,
              );
              return {
                operationId: existingOperationId,
                canProceed: true,
              };
            }

            if (existing.status === CheckpointStatus.ROLLED_BACK) {
              this.duplicatesPrevented++;
              return {
                operationId: existingOperationId,
                canProceed: false,
                reason: "Operation was rolled back; use a new idempotency key",
              };
            }

            // PENDING or FAILED: retry until maxRetries is reached.
            if (existing.retryCount >= existing.maxRetries) {
              return {
                operationId: existingOperationId,
                canProceed: false,
                reason:
                  existing.status === CheckpointStatus.FAILED
                    ? "Max retries exceeded after failure"
                    : "Max retries exceeded",
              };
            }

            const updated: CheckpointMetadata = {
              ...existing,
              retryCount: existing.retryCount + 1,
              status: CheckpointStatus.IN_PROGRESS,
              updatedAt: now,
              error: undefined,
              leaseExpiresAt: new Date(now.getTime() + leaseMs),
            };
            await this.persist(updated);
            this.checkpoints.set(existingOperationId, updated);
            this.logger.log(
              `Retrying ${existing.status} operation ${existingOperationId} (attempt ${updated.retryCount}/${updated.maxRetries})`,
            );
            return {
              operationId: existingOperationId,
              canProceed: true,
            };
          }
        }
      }

      // Create new checkpoint
      const operationId = uuidv4();
      const ttl = options.ttlMs ?? this.defaultTTL;
      const checkpoint: CheckpointMetadata = {
        operationId,
        operationType,
        idempotencyKey,
        parentOperationId: options.parentOperationId,
        correlationId: options.correlationId,
        actorId: options.actorId,
        retryCount: 0,
        maxRetries: options.maxRetries ?? 3,
        createdAt: now,
        updatedAt: now,
        status: CheckpointStatus.IN_PROGRESS,
        context,
        request: options.request,
        expiresAt: new Date(now.getTime() + ttl),
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
      };

      await this.persist(checkpoint);
      this.checkpoints.set(operationId, checkpoint);
      this.idempotencyCache.set(idempotencyKey, operationId);

      this.logger.log(
        `Checkpoint created: ${operationId} for ${operationType} (key: ${idempotencyKey})`,
      );

      return {
        operationId,
        canProceed: true,
      };
    });
  }

  /**
   * Mark a checkpoint as completed after successful execution.
   */
  async completeCheckpoint(
    operationId: string,
    response?: any,
    actorId?: string,
  ): Promise<void> {
    await this.runExclusive(async () => {
      await this.ensureLoaded();
      const checkpoint = this.checkpoints.get(operationId);

      if (!checkpoint) {
        this.logger.warn(
          `Cannot complete checkpoint: ${operationId} not found`,
        );
        return;
      }

      this.assertActor(checkpoint, actorId);

      if (checkpoint.status === CheckpointStatus.COMPLETED) {
        this.logger.debug(`Checkpoint already completed: ${operationId}`);
        return;
      }

      if (checkpoint.status === CheckpointStatus.ROLLED_BACK) {
        throw new ConflictException(
          `Cannot complete rolled back checkpoint ${operationId}`,
        );
      }

      const now = new Date();
      const updated: CheckpointMetadata = {
        ...checkpoint,
        status: CheckpointStatus.COMPLETED,
        response,
        completedAt: now,
        updatedAt: now,
        error: undefined,
        leaseExpiresAt: undefined,
      };
      await this.persist(updated);
      this.checkpoints.set(operationId, updated);

      this.logger.log(`Checkpoint completed: ${operationId}`);
    });
  }

  /**
   * Mark a checkpoint as failed after unsuccessful execution.
   */
  async failCheckpoint(
    operationId: string,
    error: Error | string,
    actorId?: string,
  ): Promise<void> {
    await this.runExclusive(async () => {
      await this.ensureLoaded();
      const checkpoint = this.checkpoints.get(operationId);

      if (!checkpoint) {
        this.logger.warn(`Cannot fail checkpoint: ${operationId} not found`);
        return;
      }

      this.assertActor(checkpoint, actorId);

      if (
        checkpoint.status === CheckpointStatus.COMPLETED ||
        checkpoint.status === CheckpointStatus.ROLLED_BACK
      ) {
        throw new ConflictException(
          `Cannot fail ${checkpoint.status} checkpoint ${operationId}`,
        );
      }

      const now = new Date();
      const updated: CheckpointMetadata = {
        ...checkpoint,
        status: CheckpointStatus.FAILED,
        error: error instanceof Error ? error.message : error,
        updatedAt: now,
        leaseExpiresAt: undefined,
      };
      await this.persist(updated);
      this.checkpoints.set(operationId, updated);

      this.logger.error(`Checkpoint failed: ${operationId} - ${updated.error}`);
    });
  }

  /**
   * Rollback a checkpoint and execute compensating action.
   * Repeated rollbacks are idempotent and do not re-run compensation.
   */
  async rollbackCheckpoint(
    operationId: string,
    compensatingFn?: () => Promise<void>,
    actorId?: string,
  ): Promise<void> {
    await this.runExclusive(async () => {
      await this.ensureLoaded();
      const checkpoint = this.checkpoints.get(operationId);

      if (!checkpoint) {
        this.logger.warn(
          `Cannot rollback checkpoint: ${operationId} not found`,
        );
        return;
      }

      this.assertActor(checkpoint, actorId);

      if (checkpoint.status === CheckpointStatus.ROLLED_BACK) {
        this.logger.debug(`Checkpoint already rolled back: ${operationId}`);
        return;
      }

      if (compensatingFn) {
        try {
          await compensatingFn();
          this.logger.log(`Compensating action executed for ${operationId}`);
        } catch (error) {
          this.logger.error(
            `Compensating action failed for ${operationId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          throw error;
        }
      }

      const now = new Date();
      const updated: CheckpointMetadata = {
        ...checkpoint,
        status: CheckpointStatus.ROLLED_BACK,
        rolledBackAt: now,
        rolledBackBy: actorId,
        updatedAt: now,
        leaseExpiresAt: undefined,
      };
      await this.persist(updated);
      this.checkpoints.set(operationId, updated);

      this.logger.log(`Checkpoint rolled back: ${operationId}`);
    });
  }

  /**
   * Extend the lease of an in-progress checkpoint to prevent concurrent
   * duplicate execution while the external side effect is still running.
   */
  async heartbeatCheckpoint(
    operationId: string,
    actorId?: string,
    leaseMs?: number,
  ): Promise<boolean> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const checkpoint = this.checkpoints.get(operationId);
      if (!checkpoint) return false;
      this.assertActor(checkpoint, actorId);
      if (checkpoint.status !== CheckpointStatus.IN_PROGRESS) return false;

      const now = new Date();
      const updated: CheckpointMetadata = {
        ...checkpoint,
        updatedAt: now,
        leaseExpiresAt: new Date(
          now.getTime() + (leaseMs ?? this.defaultLeaseMs),
        ),
      };
      await this.persist(updated);
      this.checkpoints.set(operationId, updated);
      return true;
    });
  }

  /**
   * Get checkpoint metadata by operation ID.
   */
  getCheckpoint(operationId: string): CheckpointMetadata | undefined {
    return this.checkpoints.get(operationId);
  }

  /**
   * Get checkpoint by idempotency key.
   */
  getCheckpointByKey(idempotencyKey: string): CheckpointMetadata | undefined {
    const operationId = this.idempotencyCache.get(idempotencyKey);
    return operationId ? this.checkpoints.get(operationId) : undefined;
  }

  /**
   * List checkpoints with optional filtering.
   */
  listCheckpoints(filters?: {
    status?: CheckpointStatus;
    operationType?: OperationType;
    correlationId?: string;
    limit?: number;
  }): CheckpointMetadata[] {
    let checkpoints = Array.from(this.checkpoints.values());

    if (filters?.status) {
      checkpoints = checkpoints.filter((c) => c.status === filters.status);
    }

    if (filters?.operationType) {
      checkpoints = checkpoints.filter(
        (c) => c.operationType === filters.operationType,
      );
    }

    if (filters?.correlationId) {
      checkpoints = checkpoints.filter(
        (c) => c.correlationId === filters.correlationId,
      );
    }

    // Sort by creation time (newest first)
    checkpoints.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    if (filters?.limit) {
      checkpoints = checkpoints.slice(0, filters.limit);
    }

    return checkpoints;
  }

  /**
   * Recover incomplete checkpoints after system restart.
   * Returns checkpoints that were in progress and may need retry or rollback.
   */
  async recoverCheckpoints(): Promise<CheckpointMetadata[]> {
    await this.ensureLoaded();
    const incomplete = this.listCheckpoints({
      status: CheckpointStatus.IN_PROGRESS,
    });

    this.logger.log(
      `Found ${incomplete.length} incomplete checkpoints to recover`,
    );

    return incomplete;
  }

  /**
   * Clean up expired checkpoints. Active (pending/in-progress) checkpoints are
   * retained even if their TTL elapsed, because deleting them would erase
   * evidence of an external side effect that may still need reconciliation.
   */
  async cleanupExpiredCheckpoints(): Promise<number> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const now = new Date();
      let cleaned = 0;

      for (const [operationId, checkpoint] of Array.from(
        this.checkpoints.entries(),
      )) {
        if (
          !checkpoint.expiresAt ||
          checkpoint.expiresAt.getTime() >= now.getTime()
        ) {
          continue;
        }
        if (
          checkpoint.status === CheckpointStatus.IN_PROGRESS ||
          checkpoint.status === CheckpointStatus.PENDING
        ) {
          continue;
        }

        if (this.store) {
          try {
            await this.store.delete(operationId);
          } catch (error) {
            throw new CheckpointPersistenceError(operationId, error);
          }
        }

        if (
          this.idempotencyCache.get(checkpoint.idempotencyKey) === operationId
        ) {
          this.idempotencyCache.delete(checkpoint.idempotencyKey);
        }
        this.checkpoints.delete(operationId);
        cleaned++;
      }

      if (cleaned > 0) {
        this.logger.log(`Cleaned up ${cleaned} expired checkpoints`);
      }

      return cleaned;
    });
  }

  /**
   * Get checkpoint statistics.
   */
  getStats(): CheckpointStats {
    const checkpoints = Array.from(this.checkpoints.values());
    const completedCheckpoints = checkpoints.filter(
      (c) => c.status === CheckpointStatus.COMPLETED,
    );

    const completionTimes = completedCheckpoints
      .filter((c) => c.completedAt)
      .map((c) => c.completedAt!.getTime() - c.createdAt.getTime());

    const avgCompletionTimeMs =
      completionTimes.length > 0
        ? completionTimes.reduce((a, b) => a + b, 0) / completionTimes.length
        : 0;

    return {
      totalCheckpoints: checkpoints.length,
      pendingCheckpoints: checkpoints.filter(
        (c) => c.status === CheckpointStatus.PENDING,
      ).length,
      completedCheckpoints: completedCheckpoints.length,
      failedCheckpoints: checkpoints.filter(
        (c) => c.status === CheckpointStatus.FAILED,
      ).length,
      rolledBackCheckpoints: checkpoints.filter(
        (c) => c.status === CheckpointStatus.ROLLED_BACK,
      ).length,
      duplicatesPrevented: this.duplicatesPrevented,
      avgCompletionTimeMs,
    };
  }

  /**
   * Execute an operation with automatic checkpointing.
   * Provides at-most-once guarantee through idempotency.
   */
  async executeWithCheckpoint<T>(
    operationType: OperationType,
    idempotencyKey: string,
    operation: () => Promise<T>,
    options: {
      context?: Record<string, any>;
      maxRetries?: number;
      rollbackFn?: () => Promise<void>;
      correlationId?: string;
      actorId?: string;
      leaseMs?: number;
      ttlMs?: number;
    } = {},
  ): Promise<T> {
    // Create checkpoint
    const guard = await this.createCheckpoint(
      operationType,
      idempotencyKey,
      options.context ?? {},
      {
        maxRetries: options.maxRetries,
        correlationId: options.correlationId,
        actorId: options.actorId,
        leaseMs: options.leaseMs,
        ttlMs: options.ttlMs,
      },
    );

    // Check if operation should proceed
    if (!guard.canProceed) {
      if (guard.previousResult !== undefined) {
        return guard.previousResult as T;
      }
      throw new Error(guard.reason ?? "Operation cannot proceed");
    }

    try {
      // Execute operation
      const result = await operation();

      // Mark as completed
      await this.completeCheckpoint(guard.operationId, result, options.actorId);

      return result;
    } catch (error) {
      // Mark as failed
      try {
        await this.failCheckpoint(
          guard.operationId,
          error instanceof Error ? error : String(error),
          options.actorId,
        );
      } catch (failError) {
        this.logger.error(
          `Failed to record failure for ${guard.operationId}: ${
            failError instanceof Error ? failError.message : String(failError)
          }`,
        );
      }

      // Attempt rollback if provided
      if (options.rollbackFn) {
        try {
          await this.rollbackCheckpoint(
            guard.operationId,
            options.rollbackFn,
            options.actorId,
          );
        } catch (rollbackError) {
          this.logger.error(
            `Rollback failed for ${guard.operationId}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          );
        }
      }

      throw error;
    }
  }

  private assertActor(checkpoint: CheckpointMetadata, actorId?: string): void {
    if (!checkpoint.actorId) return;
    if (!actorId || actorId !== checkpoint.actorId) {
      throw new ForbiddenException(
        `Actor is not authorized to mutate checkpoint ${checkpoint.operationId}`,
      );
    }
  }

  private async persist(checkpoint: CheckpointMetadata): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.save(checkpoint);
    } catch (error) {
      throw new CheckpointPersistenceError(checkpoint.operationId, error);
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded || !this.store) {
      this.loaded = true;
      return;
    }
    if (!this.loading) {
      this.loading = (async () => {
        const loaded = await this.store!.loadAll();
        for (const checkpoint of loaded) {
          this.checkpoints.set(checkpoint.operationId, checkpoint);
          const existingId = this.idempotencyCache.get(
            checkpoint.idempotencyKey,
          );
          const existing = existingId
            ? this.checkpoints.get(existingId)
            : undefined;
          if (!existing || checkpoint.updatedAt > existing.updatedAt) {
            this.idempotencyCache.set(
              checkpoint.idempotencyKey,
              checkpoint.operationId,
            );
          }
        }
        this.loaded = true;
      })().finally(() => {
        this.loading = undefined;
      });
    }
    await this.loading;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(fn, fn);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
