import { Injectable, Logger, NotFoundException, ForbiddenException } from '@nestjs/common';
import { RecoveryStateFilter, TransitionRecoveryStateDto } from './dto/recovery.dto';
import {
  RecoveryEntry,
  RecoveryState,
  OperationType,
  OperationStatus,
  RecoveryAction,
} from '../common/contract/types/trellis-contract.types';

export type { RecoveryEntry };

interface RecoveryEntryInternal extends RecoveryEntry {
  userId: string;
}

// ---------------------------------------------------------------------------
// Deployment rollback verification (#617)
// ---------------------------------------------------------------------------

/** Roles permitted to run a rollback verification. */
export const ROLLBACK_VERIFICATION_ROLES = ['ADMIN', 'MAINTAINER'] as const;
export type RollbackVerificationRole = (typeof ROLLBACK_VERIFICATION_ROLES)[number];

/** Result of a single verification probe. */
export interface RollbackProbeResult {
  name: string;
  passed: boolean;
  attempts: number;
  detail: string;
  durationMs: number;
}

/** Structured outcome of a deployment rollback verification. */
export interface RollbackVerificationResult {
  entryId: string;
  operationId: string;
  verified: boolean;
  /** True only when every required probe passed; traffic must stay drained otherwise. */
  canResumeTraffic: boolean;
  /** True when an authorization probe failed open (e.g. 5xx / timeout / unparseable response). */
  authorizationFailOpen: boolean;
  /** True when the version probe reported a mismatch and verification aborted early. */
  versionMismatch: boolean;
  probes: RollbackProbeResult[];
  startedAt: string;
  completedAt: string;
  summary: string;
}

/** Injectable probe hooks so tests (and callers) can supply deterministic behaviour. */
export interface RollbackVerificationProbes {
  /** Returns the currently deployed version string. */
  getVersion: () => Promise<string>;
  /** Returns true when the service reports healthy. */
  checkHealth: () => Promise<boolean>;
  /** Returns the HTTP status of an unauthenticated/unauthorized probe request. */
  probeAuthorization: () => Promise<number>;
}

export interface VerifyRollbackOptions {
  /** Version the rollback is expected to land on. */
  expectedVersion: string;
  /** Roles held by the operator requesting verification. */
  roles: string[];
  /** Optional probe overrides; defaults to the built-in probes. */
  probes?: Partial<RollbackVerificationProbes>;
  /** Max attempts per probe (default 3). */
  maxAttempts?: number;
  /** Base backoff in ms between attempts (default 100, exponential). */
  baseBackoffMs?: number;
  /** Injectable sleep for tests (default real timer). */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_BACKOFF_MS = 100;

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Authorization probe statuses that indicate a *fail-open* condition: the
 * endpoint did not explicitly reject the unauthenticated request. A 401/403 is
 * the only acceptable answer; anything else (2xx, 5xx, redirects, 0 for
 * network errors) means authorization is not being enforced.
 */
function isAuthorizationFailOpen(status: number): boolean {
  return status !== 401 && status !== 403;
}

/** Builds safe recovery actions for a given operation type. */
function buildRecoveryActions(type: OperationType, operationId: string): RecoveryAction[] {
  const base: RecoveryAction[] = [
    {
      actionId: 'retry',
      label: 'Retry',
      description: 'Attempt the operation again from the last checkpoint.',
      endpoint: `/api/v1/recovery/${operationId}/retry`,
      method: 'POST',
      requiresConfirmation: false,
    },
    {
      actionId: 'cancel',
      label: 'Cancel',
      description: 'Cancel this operation and release any held resources.',
      endpoint: `/api/v1/recovery/${operationId}/cancel`,
      method: 'DELETE',
      requiresConfirmation: true,
    },
  ];

  if ([OperationType.Payment, OperationType.Submission, OperationType.Staking].includes(type)) {
    base.push({
      actionId: 'view-on-chain',
      label: 'View on-chain',
      description: 'Inspect the Stellar transaction on the network explorer.',
      endpoint: `/api/v1/recovery/${operationId}/chain-link`,
      method: 'POST',
      requiresConfirmation: false,
    });
  }

  return base;
}

@Injectable()
export class RecoveryService {
  private readonly logger = new Logger(RecoveryService.name);
  private readonly entries = new Map<string, RecoveryEntryInternal>();

  // ---------------------------------------------------------------------------
  // Read
  // ---------------------------------------------------------------------------

  listForUser(
    userId: string,
    stateFilter: RecoveryStateFilter = RecoveryStateFilter.Unresolved,
    limit = 20,
    offset = 0,
  ): { items: RecoveryEntry[]; total: number } {
    const activeStates: RecoveryState[] = ['unresolved', 'in_progress'];

    const all = [...this.entries.values()]
      .filter(e => e.userId === userId)
      .filter(e => {
        if (stateFilter === RecoveryStateFilter.All) return true;
        if (stateFilter === RecoveryStateFilter.Unresolved) return activeStates.includes(e.state);
        return e.state === stateFilter;
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return { items: all.slice(offset, offset + limit), total: all.length };
  }

  getEntry(id: string, userId: string): RecoveryEntry {
    const entry = this.entries.get(id);
    if (!entry) throw new NotFoundException(`Recovery entry ${id} not found`);
    if (entry.userId !== userId) throw new ForbiddenException('Access denied');
    return entry;
  }

  // ---------------------------------------------------------------------------
  // Write
  // ---------------------------------------------------------------------------

  /** Register a new failed/pending operation so it appears in the recovery center. */
  registerOperation(params: {
    operationId: string;
    operationType: OperationType;
    userId: string;
    title: string;
    description: string;
    initialState?: RecoveryState;
  }): RecoveryEntry {
    const id = `rec-${params.operationId}`;
    const entry: RecoveryEntryInternal = {
      id,
      operationId: params.operationId,
      operationType: params.operationType,
      userId: params.userId,
      state: params.initialState ?? 'unresolved',
      title: params.title,
      description: params.description,
      availableActions: buildRecoveryActions(params.operationType, params.operationId),
      createdAt: new Date().toISOString(),
    };
    this.entries.set(id, entry);
    this.logger.log(`Recovery entry registered: ${id} for user ${params.userId}`);
    return entry;
  }

  /** Transition a recovery entry to a new state. Resolved/dismissed entries drop their actions. */
  transition(
    id: string,
    userId: string,
    dto: TransitionRecoveryStateDto,
  ): RecoveryEntry {
    const entry = this.entries.get(id);
    if (!entry) throw new NotFoundException(`Recovery entry ${id} not found`);
    if (entry.userId !== userId) throw new ForbiddenException('Access denied');

    const terminal: RecoveryState[] = ['resolved', 'dismissed'];
    if (terminal.includes(entry.state)) {
      throw new ForbiddenException(`Entry is already ${entry.state} and cannot be transitioned further`);
    }

    const prev = entry.state;
    entry.state = dto.state;

    if (terminal.includes(dto.state)) {
      entry.availableActions = [];
      entry.resolvedAt = new Date().toISOString();
    }

    this.logger.log(`Recovery entry ${id}: ${prev} → ${dto.state}${dto.note ? ` (${dto.note})` : ''}`);
    return entry;
  }

  /**
   * Execute a named recovery action (retry / cancel).
   *
   * For `OperationType.Deployment` entries, a `retry` action is treated as a
   * rollback and is gated by {@link verifyRollback}: the action is only
   * reported as executed when the rollback verification passes and traffic may
   * safely be resumed. When verification fails the entry stays `in_progress`
   * (never auto-resolved) so an operator can inspect the probes and retry.
   */
  async executeAction(
    entryId: string,
    actionId: string,
    userId: string,
    options?: { roles?: string[]; expectedVersion?: string; probes?: Partial<RollbackVerificationProbes> },
  ): Promise<{
    executed: boolean;
    actionId: string;
    message: string;
    verification?: RollbackVerificationResult;
  }> {
    const entry = this.entries.get(entryId);
    if (!entry) throw new NotFoundException(`Recovery entry ${entryId} not found`);
    if (entry.userId !== userId) throw new ForbiddenException('Access denied');

    const action = entry.availableActions.find(a => a.actionId === actionId);
    if (!action) throw new NotFoundException(`Action "${actionId}" not available for entry ${entryId}`);

    // Deployment rollback path: verify before declaring the retry successful.
    if (entry.operationType === OperationType.Deployment && actionId === 'retry') {
      const verification = await this.verifyRollback(entryId, userId, {
        expectedVersion: options?.expectedVersion ?? entry.description,
        roles: options?.roles ?? [],
        probes: options?.probes,
      });

      if (entry.state === 'unresolved') {
        entry.state = 'in_progress';
      }

      if (!verification.canResumeTraffic) {
        this.logger.warn(
          `Rollback verification failed for entry ${entryId}: ${verification.summary}`,
        );
        return {
          executed: false,
          actionId,
          message: `Rollback verification failed: ${verification.summary}`,
          verification,
        };
      }

      this.logger.log(`Recovery action "${actionId}" executed on entry ${entryId} by user ${userId}`);
      return {
        executed: true,
        actionId,
        message: `Action "${action.label}" dispatched successfully; rollback verified`,
        verification,
      };
    }

    this.logger.log(`Recovery action "${actionId}" executed on entry ${entryId} by user ${userId}`);

    // Transition to in_progress on retry
    if (actionId === 'retry' && entry.state === 'unresolved') {
      entry.state = 'in_progress';
    }

    return { executed: true, actionId, message: `Action "${action.label}" dispatched successfully` };
  }

  // ---------------------------------------------------------------------------
  // Deployment rollback verification (#617)
  // ---------------------------------------------------------------------------

  /**
   * Verify that a deployment rollback actually took effect.
   *
   * Runs three probes in order:
   *  1. **version** – the deployed version must equal `expectedVersion`. A
   *     mismatch fails fast (no retries) because retrying cannot fix a wrong
   *     artifact and continuing would risk resuming traffic on bad code.
   *  2. **health** – the service must report healthy. Retried with exponential
   *     backoff (default 3 attempts, 100ms base) to tolerate warm-up.
   *  3. **authorization** – an unauthenticated probe must be rejected with
   *     401/403. Any other status (2xx, 5xx, network error) is treated as
   *     *fail-open* and blocks traffic resumption.
   *
   * RBAC: only ADMIN or MAINTAINER operators may run verification; anyone else
   * receives a ForbiddenException before any probe is executed.
   *
   * Edge cases / recovery behaviour:
   *  - Unknown entry → NotFoundException; wrong owner → ForbiddenException.
   *  - Empty `roles` → ForbiddenException (deny by default).
   *  - A probe that throws is recorded as a failed probe and retried; after
   *    exhausting attempts the probe fails and `canResumeTraffic` is false.
   *  - `canResumeTraffic` is true only when all three probes pass.
   *  - The entry is never mutated here; callers decide how to transition it,
   *    so a failed verification can be safely re-run.
   */
  async verifyRollback(
    entryId: string,
    userId: string,
    options: VerifyRollbackOptions,
  ): Promise<RollbackVerificationResult> {
    const entry = this.entries.get(entryId);
    if (!entry) throw new NotFoundException(`Recovery entry ${entryId} not found`);
    if (entry.userId !== userId) throw new ForbiddenException('Access denied');

    const roles = options.roles ?? [];
    const authorized = roles.some(r =>
      (ROLLBACK_VERIFICATION_ROLES as readonly string[]).includes(r),
    );
    if (!authorized) {
      throw new ForbiddenException(
        `Rollback verification requires one of: ${ROLLBACK_VERIFICATION_ROLES.join(', ')}`,
      );
    }

    const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    const sleep = options.sleep ?? defaultSleep;

    const probes: RollbackVerificationProbes = {
      getVersion: options.probes?.getVersion ?? (async () => 'unknown'),
      checkHealth: options.probes?.checkHealth ?? (async () => false),
      probeAuthorization: options.probes?.probeAuthorization ?? (async () => 0),
    };

    const startedAt = new Date().toISOString();
    const results: RollbackProbeResult[] = [];

    const runProbe = async (
      name: string,
      fn: () => Promise<{ passed: boolean; detail: string }>,
      retryable: boolean,
    ): Promise<RollbackProbeResult> => {
      const probeStart = Date.now();
      let attempts = 0;
      let passed = false;
      let detail = '';

      while (attempts < maxAttempts) {
        attempts += 1;
        try {
          const outcome = await fn();
          passed = outcome.passed;
          detail = outcome.detail;
          if (passed) break;
        } catch (err) {
          passed = false;
          detail = `probe error: ${(err as Error)?.message ?? String(err)}`;
        }

        if (!retryable || attempts >= maxAttempts) break;
        await sleep(baseBackoffMs * 2 ** (attempts - 1));
      }

      return {
        name,
        passed,
        attempts,
        detail,
        durationMs: Date.now() - probeStart,
      };
    };

    // 1. Version probe — fail fast on mismatch (no retries).
    const versionProbe = await runProbe(
      'version',
      async () => {
        const actual = await probes.getVersion();
        const passed = actual === options.expectedVersion;
        return {
          passed,
          detail: passed
            ? `version ${actual} matches expected ${options.expectedVersion}`
            : `version mismatch: expected ${options.expectedVersion}, got ${actual}`,
        };
      },
      false,
    );
    results.push(versionProbe);

    const versionMismatch = !versionProbe.passed;

    // 2. Health probe — retried with backoff.
    const healthProbe = await runProbe(
      'health',
      async () => {
        const healthy = await probes.checkHealth();
        return {
          passed: healthy,
          detail: healthy ? 'service healthy' : 'service reported unhealthy',
        };
      },
      true,
    );
    results.push(healthProbe);

    // 3. Authorization probe — fail-open detection.
    let authorizationFailOpen = false;
    const authProbe = await runProbe(
      'authorization',
      async () => {
        const status = await probes.probeAuthorization();
        const failOpen = isAuthorizationFailOpen(status);
        authorizationFailOpen = failOpen;
        return {
          passed: !failOpen,
          detail: failOpen
            ? `authorization fail-open detected (status ${status}); expected 401/403`
            : `authorization enforced (status ${status})`,
        };
      },
      true,
    );
    results.push(authProbe);

    const verified = results.every(r => r.passed);
    const canResumeTraffic = verified && !versionMismatch && !authorizationFailOpen;

    const failed = results.filter(r => !r.passed).map(r => r.name);
    const summary = verified
      ? 'All rollback probes passed; traffic may resume'
      : `Rollback verification failed (${failed.join(', ')})${versionMismatch ? '; version mismatch' : ''}${authorizationFailOpen ? '; authorization fail-open' : ''}`;

    const completedAt = new Date().toISOString();
    this.logger.log(`Rollback verification for entry ${entryId}: ${summary}`);

    return {
      entryId,
      operationId: entry.operationId,
      verified,
      canResumeTraffic,
      authorizationFailOpen,
      versionMismatch,
      probes: results,
      startedAt,
      completedAt,
      summary,
    };
  }
}
