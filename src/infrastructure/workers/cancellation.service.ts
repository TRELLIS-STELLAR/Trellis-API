/**
 * Cancellation and cleanup service for long-running operations.
 *
 * Provides comprehensive cancellation support with:
 * - Cooperative cancellation for active operations
 * - Timeout-based forced termination
 * - Resource cleanup and rollback
 * - Idempotent cancellation operations
 * - Audit trail for cancellation events
 */

import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import { JobStatus, WorkerJob } from "./worker.interface";
import { BackgroundWorkerService } from "./background-worker.service";

export const CANCELLATION_AUTHORIZER = "CANCELLATION_AUTHORIZER";

export interface CancellationAuthorizationRequest {
  jobId: string;
  jobType: string;
  reason: string;
  requestedBy?: string;
}

export type CancellationAuthorizer = (
  request: CancellationAuthorizationRequest,
) => boolean | Promise<boolean>;

export interface CancellationToken {
  isCancelled: boolean;
  reason?: string;
  requestedAt?: Date;
  acknowledgedAt?: Date;
}

export interface CleanupContext {
  job: WorkerJob;
  resources: Map<string, any>;
  rollbackActions: Array<() => Promise<void>>;
}

export interface CancellationAuditEntry {
  jobId: string;
  jobType: string;
  requestedBy?: string;
  requestedAt: Date;
  acknowledgedAt?: Date;
  cleanupCompletedAt?: Date;
  status: "requested" | "acknowledged" | "completed" | "failed" | "denied";
  error?: string;
}

@Injectable()
export class CancellationService {
  private readonly logger = new Logger(CancellationService.name);
  private readonly cancellationTokens = new Map<string, CancellationToken>();
  private readonly cleanupContexts = new Map<string, CleanupContext>();
  private readonly cleanupInFlight = new Map<string, Promise<void>>();
  private readonly cleanupTimers = new Map<string, NodeJS.Timeout>();
  private readonly auditLog: CancellationAuditEntry[] = [];
  private readonly cleanupTimeoutMs = 30000; // 30 seconds

  constructor(
    private readonly workerService: BackgroundWorkerService,
    @Optional()
    @Inject(CANCELLATION_AUTHORIZER)
    private readonly authorizer?: CancellationAuthorizer,
  ) {}

  /**
   * Request cancellation of a long-running operation.
   *
   * @param jobId - The job identifier
   * @param reason - Human-readable cancellation reason
   * @param requestedBy - User or system initiating cancellation
   * @returns true if cancellation was initiated, false if job is already terminal
   */
  async requestCancellation(
    jobId: string,
    reason = "User requested cancellation",
    requestedBy?: string,
  ): Promise<boolean> {
    const job = await this.workerService.getJob(jobId);

    if (!job) {
      this.logger.warn(`Cannot cancel job ${jobId}: job not found`);
      return false;
    }

    if (this.authorizer) {
      const allowed = await this.authorizer({
        jobId,
        jobType: job.type,
        reason,
        requestedBy,
      });
      if (!allowed) {
        this.auditLog.push({
          jobId,
          jobType: job.type,
          requestedBy,
          requestedAt: new Date(),
          status: "denied",
          error: "Cancellation request denied by authorizer",
        });
        throw new ForbiddenException(
          `Cancellation of job ${jobId} is not authorized`,
        );
      }
    }

    // Check if already cancelled or completed
    if (this.isTerminalStatus(job.status)) {
      this.logger.warn(
        `Cannot cancel job ${jobId}: already in terminal status ${job.status}`,
      );
      return false;
    }

    // Check if cancellation already requested
    if (this.cancellationTokens.has(jobId)) {
      this.logger.debug(`Cancellation already requested for job ${jobId}`);
      return true;
    }

    const now = new Date();

    // Create cancellation token
    const token: CancellationToken = {
      isCancelled: true,
      reason,
      requestedAt: now,
    };

    this.cancellationTokens.set(jobId, token);

    // Log audit entry
    const auditEntry: CancellationAuditEntry = {
      jobId,
      jobType: job.type,
      requestedBy,
      requestedAt: now,
      status: "requested",
    };
    this.auditLog.push(auditEntry);

    // Request cancellation through worker service. If the worker layer
    // rejects or throws, roll back the token so a later retry can succeed.
    let cancelled: boolean;
    try {
      cancelled = await this.workerService.cancelJob(jobId);
    } catch (error) {
      this.cancellationTokens.delete(jobId);
      auditEntry.status = "failed";
      auditEntry.error = `Worker cancelJob failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
      this.logger.error(
        `Failed to request cancellation for job ${jobId}: ${auditEntry.error}`,
      );
      throw error;
    }

    if (!cancelled) {
      this.cancellationTokens.delete(jobId);
      auditEntry.status = "failed";
      auditEntry.error = "Worker refused cancellation";
      this.logger.warn(`Cancellation refused for job ${jobId}`);
      return false;
    }

    this.logger.log(`Cancellation requested for job ${jobId}: ${reason}`);

    if (job.status === JobStatus.PENDING || job.status === JobStatus.DELAYED) {
      // Pending/delayed jobs were cancelled synchronously by the worker;
      // run resource cleanup now rather than waiting for a worker ack.
      await this.acknowledgeCancellation(jobId);
    } else {
      // Set timeout for forced cleanup if cooperative cancellation fails
      this.scheduleForceCleanup(jobId);
    }

    return true;
  }

  /**
   * Check if an operation should be cancelled.
   * Workers should call this periodically during long operations.
   *
   * @param jobId - The job identifier
   * @returns true if cancellation has been requested
   */
  shouldCancel(jobId: string): boolean {
    const token = this.cancellationTokens.get(jobId);
    return token?.isCancelled ?? false;
  }

  /**
   * Acknowledge cancellation and perform cleanup.
   * Workers call this after detecting cancellation and stopping their work.
   *
   * @param jobId - The job identifier
   */
  async acknowledgeCancellation(jobId: string): Promise<void> {
    const token = this.cancellationTokens.get(jobId);

    if (!token) {
      this.logger.warn(`No cancellation token found for job ${jobId}`);
      return;
    }

    const now = new Date();
    token.acknowledgedAt = now;
    this.clearCleanupTimer(jobId);

    // Update latest audit entry
    const auditEntry = this.findLatestAuditEntry(jobId);
    if (auditEntry && auditEntry.status !== "completed") {
      auditEntry.acknowledgedAt = now;
      auditEntry.status = "acknowledged";
    }

    // Acknowledge through worker service, but still clean up local resources
    // even if the worker layer reports an error.
    const preErrors: string[] = [];
    try {
      await this.workerService.acknowledgeCancel(jobId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      preErrors.push(`Worker acknowledgeCancel failed: ${message}`);
      this.logger.error(
        `Worker acknowledgeCancel failed for job ${jobId}: ${message}`,
      );
    }

    // Perform cleanup
    await this.performCleanup(jobId, preErrors);

    this.logger.log(`Cancellation acknowledged for job ${jobId}`);
  }

  /**
   * Register a resource for cleanup when a job is cancelled.
   *
   * @param jobId - The job identifier
   * @param resourceId - Unique identifier for the resource
   * @param resource - The resource object (file handle, connection, etc.)
   */
  async registerResource(
    jobId: string,
    resourceId: string,
    resource: any,
  ): Promise<void> {
    const context = await this.getOrCreateContext(jobId, "resource");
    context.resources.set(resourceId, resource);
    this.logger.debug(`Registered resource ${resourceId} for job ${jobId}`);
  }

  /**
   * Register a rollback action to be executed on cancellation.
   *
   * @param jobId - The job identifier
   * @param rollbackFn - Async function that performs rollback
   */
  async registerRollback(
    jobId: string,
    rollbackFn: () => Promise<void>,
  ): Promise<void> {
    const context = await this.getOrCreateContext(jobId, "rollback");
    context.rollbackActions.push(rollbackFn);
    this.logger.debug(`Registered rollback action for job ${jobId}`);
  }

  private async getOrCreateContext(
    jobId: string,
    kind: "resource" | "rollback",
  ): Promise<CleanupContext> {
    let context = this.cleanupContexts.get(jobId);
    if (context) return context;

    const job = await this.workerService.getJob(jobId);
    if (!job) {
      throw new Error(`Cannot register ${kind}: job ${jobId} not found`);
    }

    context = this.cleanupContexts.get(jobId);
    if (!context) {
      context = {
        job,
        resources: new Map(),
        rollbackActions: [],
      };
      this.cleanupContexts.set(jobId, context);
    }
    return context;
  }

  /**
   * Perform cleanup for a cancelled job.
   * Releases resources and executes rollback actions.
   */
  private async performCleanup(
    jobId: string,
    preErrors: string[] = [],
  ): Promise<void> {
    const inFlight = this.cleanupInFlight.get(jobId);
    if (inFlight) {
      return inFlight;
    }

    const run = this.runCleanup(jobId, [...preErrors]).finally(() => {
      this.cleanupInFlight.delete(jobId);
    });
    this.cleanupInFlight.set(jobId, run);
    return run;
  }

  private async runCleanup(jobId: string, errors: string[]): Promise<void> {
    const context = this.cleanupContexts.get(jobId);
    const auditEntry = this.findLatestAuditEntry(jobId);

    try {
      if (context) {
        // Execute rollback actions in reverse order
        for (let i = context.rollbackActions.length - 1; i >= 0; i--) {
          const rollbackFn = context.rollbackActions[i];
          try {
            await rollbackFn();
            this.logger.debug(
              `Executed rollback action ${i + 1}/${context.rollbackActions.length} for job ${jobId}`,
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            errors.push(`Rollback action ${i + 1} failed: ${message}`);
            this.logger.error(
              `Rollback action ${i + 1} failed for job ${jobId}: ${message}`,
            );
            // Continue with other rollback actions
          }
        }

        // Clean up resources
        for (const [resourceId, resource] of context.resources.entries()) {
          try {
            await this.cleanupResource(resourceId, resource);
            this.logger.debug(
              `Cleaned up resource ${resourceId} for job ${jobId}`,
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            errors.push(`Resource ${resourceId} cleanup failed: ${message}`);
            this.logger.error(
              `Failed to cleanup resource ${resourceId} for job ${jobId}: ${message}`,
            );
          }
        }
      } else {
        this.logger.debug(`No cleanup context for job ${jobId}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Unexpected cleanup error: ${message}`);
      this.logger.error(`Cleanup failed for job ${jobId}: ${message}`);
    } finally {
      // Always release state so a stuck cleanup cannot leak memory or prevent
      // future cleanup attempts.
      this.cleanupContexts.delete(jobId);
      this.cancellationTokens.delete(jobId);
      this.clearCleanupTimer(jobId);

      if (auditEntry) {
        auditEntry.cleanupCompletedAt = new Date();
        if (errors.length > 0) {
          auditEntry.status = "failed";
          auditEntry.error = errors.join("; ");
        } else if (auditEntry.status !== "denied") {
          auditEntry.status = "completed";
        }
      }
      if (errors.length > 0) {
        this.logger.error(
          `Cleanup completed with errors for job ${jobId}: ${errors.join("; ")}`,
        );
      } else {
        this.logger.log(`Cleanup completed for job ${jobId}`);
      }
    }
  }

  /**
   * Schedule forced cleanup if cooperative cancellation doesn't complete in time.
   */
  private scheduleForceCleanup(jobId: string): void {
    this.clearCleanupTimer(jobId);
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(jobId);
      void this.handleForcedCleanup(jobId);
    }, this.cleanupTimeoutMs);
    timer.unref?.();
    this.cleanupTimers.set(jobId, timer);
  }

  private async handleForcedCleanup(jobId: string): Promise<void> {
    const token = this.cancellationTokens.get(jobId);
    if (!token || token.acknowledgedAt) {
      return;
    }

    this.logger.warn(`Forced cleanup for job ${jobId} after timeout`);
    token.acknowledgedAt = new Date();
    const auditEntry = this.findLatestAuditEntry(jobId);
    if (auditEntry && auditEntry.status !== "completed") {
      auditEntry.acknowledgedAt = token.acknowledgedAt;
      auditEntry.status = "acknowledged";
    }

    const errors: string[] = [];
    try {
      await this.workerService.acknowledgeCancel(jobId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Forced worker acknowledge failed: ${message}`);
      this.logger.error(
        `Forced worker acknowledge failed for job ${jobId}: ${message}`,
      );
    }

    await this.performCleanup(jobId, errors);
  }

  private clearCleanupTimer(jobId: string): void {
    const timer = this.cleanupTimers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this.cleanupTimers.delete(jobId);
    }
  }

  /**
   * Clean up a specific resource based on its type.
   */
  private async cleanupResource(
    resourceId: string,
    resource: any,
  ): Promise<void> {
    // Handle common resource types
    if (resource && typeof resource.close === "function") {
      await resource.close();
    } else if (resource && typeof resource.destroy === "function") {
      await resource.destroy();
    } else if (resource && typeof resource.release === "function") {
      await resource.release();
    } else if (resource && typeof resource.end === "function") {
      await resource.end();
    }
  }

  /**
   * Check if a job status is terminal (cannot be cancelled).
   */
  private isTerminalStatus(status: JobStatus): boolean {
    return [
      JobStatus.COMPLETED,
      JobStatus.CANCELLED,
      JobStatus.DEAD_LETTER,
    ].includes(status);
  }

  private findLatestAuditEntry(
    jobId: string,
  ): CancellationAuditEntry | undefined {
    for (let i = this.auditLog.length - 1; i >= 0; i--) {
      if (this.auditLog[i].jobId === jobId) {
        return this.auditLog[i];
      }
    }
    return undefined;
  }

  /**
   * Get cancellation audit log for a job.
   */
  getCancellationAudit(jobId: string): CancellationAuditEntry[] {
    return this.auditLog.filter((entry) => entry.jobId === jobId);
  }

  /**
   * Get all cancellation audit entries.
   */
  getAllCancellationAudits(): CancellationAuditEntry[] {
    return [...this.auditLog];
  }

  /**
   * Get cancellation metrics.
   */
  getMetrics() {
    const total = this.auditLog.length;
    const completed = this.auditLog.filter(
      (e) => e.status === "completed",
    ).length;
    const failed = this.auditLog.filter((e) => e.status === "failed").length;
    const denied = this.auditLog.filter((e) => e.status === "denied").length;
    const pending = this.auditLog.filter(
      (e) => e.status === "requested" || e.status === "acknowledged",
    ).length;

    const avgAcknowledgeTime = this.calculateAverageTime(
      this.auditLog.filter((e) => e.acknowledgedAt),
      (e) => e.acknowledgedAt!.getTime() - e.requestedAt.getTime(),
    );

    const avgCleanupTime = this.calculateAverageTime(
      this.auditLog.filter((e) => e.cleanupCompletedAt && e.acknowledgedAt),
      (e) => e.cleanupCompletedAt!.getTime() - e.acknowledgedAt!.getTime(),
    );

    return {
      total,
      completed,
      failed,
      denied,
      pending,
      successRate: total > 0 ? (completed / total) * 100 : 0,
      avgAcknowledgeTimeMs: avgAcknowledgeTime,
      avgCleanupTimeMs: avgCleanupTime,
      activeCleanupContexts: this.cleanupContexts.size,
      activeCancellationTokens: this.cancellationTokens.size,
    };
  }

  private calculateAverageTime(
    entries: CancellationAuditEntry[],
    timeFn: (entry: CancellationAuditEntry) => number,
  ): number {
    if (entries.length === 0) return 0;
    const sum = entries.reduce((acc, entry) => acc + timeFn(entry), 0);
    return sum / entries.length;
  }
}
