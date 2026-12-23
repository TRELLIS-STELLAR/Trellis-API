// SPDX-License-Identifier: MIT

export type DlqPermission = 'dlq:read' | 'dlq:retry';

export interface DlqOperatorContext {
  subjectId?: string;
  tenantId?: string;
  permissions: DlqPermission[];
  isGlobalAdmin?: boolean;
}

export interface DlqEntry {
  idempotencyKey: string;
  tenantId: string;
  effectType: string;
  status: 'inflight' | 'succeeded' | 'retrying' | 'dlq';
  attempts: number;
  replayCount: number;
  lastError?: string;
  failedAtMs: number;
  replayedBy?: string;
  payloadSummary?: Record<string, string | number | boolean>;
}

export interface DlqStore {
  list(filter: { tenantId?: string; effectType?: string; limit: number }): Promise<DlqEntry[]>;
  get(idempotencyKey: string): Promise<DlqEntry | null>;
  acquireReplayLease(
    idempotencyKey: string,
    operatorId: string,
    nowMs: number,
  ): Promise<'acquired' | 'not_found' | 'not_dlq' | 'already_replaying'>;
  completeReplay(
    idempotencyKey: string,
    outcome: 'succeeded' | 'dlq',
    receiptIdOrError: string,
    nowMs: number,
  ): Promise<void>;
}

export interface RetrySink {
  execute(entry: DlqEntry): Promise<{ receiptId: string }>;
  isTransientError?(err: unknown): boolean;
}

export interface DlqToolingOptions {
  maxRetryAttempts?: number;
  baseBackoffMs?: number;
  nowMs?: () => number;
  onAudit?: (event: string, meta: Record<string, unknown>) => void;
}

function defaultIsTransient(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.includes('TRANSIENT') ||
    err.message.includes('TIMEOUT') ||
    err.message.includes('429') ||
    err.message.includes('503')
  );
}

function redactEntry(entry: DlqEntry): DlqEntry {
  return {
    ...entry,
    lastError: entry.lastError ? entry.lastError.slice(0, 240) : undefined,
    payloadSummary: entry.payloadSummary ? { ...entry.payloadSummary } : undefined,
  };
}

export function createDlqTooling(
  store: DlqStore,
  sink: RetrySink,
  options: DlqToolingOptions = {},
) {
  const maxRetryAttempts = options.maxRetryAttempts ?? 2;
  const baseBackoffMs = options.baseBackoffMs ?? 5;
  const nowMs = options.nowMs ?? (() => Date.now());
  const isTransient = sink.isTransientError ?? defaultIsTransient;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function authorize(ctx: DlqOperatorContext, required: DlqPermission, targetTenantId?: string) {
    if (!ctx.subjectId) {
      return { ok: false as const, status: 401 as const, error: 'UNAUTHORIZED' };
    }
    if (!ctx.permissions.includes(required) && !ctx.isGlobalAdmin) {
      return { ok: false as const, status: 403 as const, error: 'MISSING_DLQ_PERMISSION' };
    }
    if (targetTenantId && !ctx.isGlobalAdmin && ctx.tenantId !== targetTenantId) {
      return { ok: false as const, status: 403 as const, error: 'TENANT_SCOPE_MISMATCH' };
    }
    return { ok: true as const };
  }

  async function inspectDeadLetters(
    ctx: DlqOperatorContext,
    query: { tenantId?: string; effectType?: string; limit?: number } = {},
  ) {
    const scopeTenant = ctx.isGlobalAdmin ? query.tenantId : ctx.tenantId;
    const auth = authorize(ctx, 'dlq:read', query.tenantId);
    if (!auth.ok) {
      return { status: auth.status, body: { error: auth.error } };
    }

    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const items = await store.list({
      tenantId: scopeTenant,
      effectType: query.effectType,
      limit,
    });

    options.onAudit?.('dlq_inspected', {
      operatorId: ctx.subjectId,
      tenantId: scopeTenant ?? '*',
      count: items.length,
    });

    return {
      status: 200 as const,
      body: {
        count: items.length,
        items: items.map(redactEntry),
      },
    };
  }

  async function safeRetry(
    ctx: DlqOperatorContext,
    params: { idempotencyKey: string; reason: string; dryRun?: boolean },
  ) {
    const entry = await store.get(params.idempotencyKey);
    const auth = authorize(ctx, 'dlq:retry', entry?.tenantId);
    if (!auth.ok) {
      return { status: auth.status, body: { error: auth.error } };
    }

    if (!entry) {
      return { status: 404 as const, body: { error: 'DLQ_ENTRY_NOT_FOUND' } };
    }

    if (entry.status !== 'dlq') {
      return {
        status: 409 as const,
        body: { error: 'ENTRY_NOT_IN_DLQ', currentStatus: entry.status },
      };
    }

    if (!params.reason.trim()) {
      return { status: 400 as const, body: { error: 'RETRY_REASON_REQUIRED' } };
    }

    if (params.dryRun) {
      return {
        status: 200 as const,
        body: {
          dryRun: true,
          eligible: true,
          entry: redactEntry(entry),
        },
      };
    }

    const lease = await store.acquireReplayLease(params.idempotencyKey, ctx.subjectId!, nowMs());
    if (lease === 'already_replaying') {
      return { status: 409 as const, body: { error: 'RETRY_ALREADY_IN_PROGRESS' } };
    }
    if (lease !== 'acquired') {
      return { status: 409 as const, body: { error: 'RETRY_LEASE_REJECTED', lease } };
    }

    options.onAudit?.('dlq_retry_started', {
      operatorId: ctx.subjectId,
      idempotencyKey: params.idempotencyKey,
      reason: params.reason,
    });

    let attempt = 0;
    while (attempt < maxRetryAttempts) {
      attempt += 1;
      try {
        const { receiptId } = await sink.execute(entry);
        await store.completeReplay(params.idempotencyKey, 'succeeded', receiptId, nowMs());
        options.onAudit?.('dlq_retry_succeeded', {
          operatorId: ctx.subjectId,
          idempotencyKey: params.idempotencyKey,
          receiptId,
          attempt,
        });
        return {
          status: 200 as const,
          body: { ok: true, receiptId, attempts: attempt },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'UNKNOWN_ERROR';
        if (isTransient(err) && attempt < maxRetryAttempts) {
          await sleep(baseBackoffMs * 2 ** (attempt - 1));
          continue;
        }
        await store.completeReplay(params.idempotencyKey, 'dlq', message, nowMs());
        options.onAudit?.('dlq_retry_failed', {
          operatorId: ctx.subjectId,
          idempotencyKey: params.idempotencyKey,
          error: message,
          attempts: attempt,
        });
        return {
          status: 503 as const,
          body: { error: 'DLQ_RETRY_EXHAUSTED', attempts: attempt },
        };
      }
    }

    return { status: 503 as const, body: { error: 'DLQ_RETRY_EXHAUSTED', attempts: attempt } };
  }

  return { inspectDeadLetters, safeRetry };
}