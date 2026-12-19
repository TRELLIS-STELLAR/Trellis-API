// SPDX-License-Identifier: MIT

export type SideEffectStatus = 'inflight' | 'succeeded' | 'retrying' | 'dlq';

export interface SideEffectRecord {
  idempotencyKey: string;
  effectType: string;
  status: SideEffectStatus;
  attempts: number;
  receiptId?: string;
  lastError?: string;
  replayCount: number;
  replayedBy?: string;
  updatedAtMs: number;
}

export interface SideEffectStore {
  get(key: string): Promise<SideEffectRecord | null>;
  claimInflight(key: string, effectType: string, nowMs: number): Promise<boolean>;
  markSucceeded(key: string, receiptId: string, nowMs: number): Promise<void>;
  markRetrying(key: string, attempts: number, error: string, nowMs: number): Promise<void>;
  moveToDlq(key: string, attempts: number, error: string, nowMs: number): Promise<void>;
  prepareReplay(key: string, operatorId: string, nowMs: number): Promise<boolean>;
  listDlq(): Promise<SideEffectRecord[]>;
}

export interface SideEffectSink {
  execute(key: string, effectType: string): Promise<{ receiptId: string }>;
  isTransientError?(err: unknown): boolean;
}

export interface DispatcherTelemetry {
  onEvent(
    event:
      | 'side_effect_deduped'
      | 'side_effect_inflight_conflict'
      | 'side_effect_succeeded'
      | 'side_effect_retried'
      | 'side_effect_dlq'
      | 'side_effect_replayed',
    meta: Record<string, unknown>,
  ): void;
}

export interface DispatchOptions {
  maxAttempts?: number;
  baseBackoffMs?: number;
  nowMs?: () => number;
  telemetry?: DispatcherTelemetry;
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

export function createSideEffectDispatcher(
  store: SideEffectStore,
  sink: SideEffectSink,
  options: DispatchOptions = {},
) {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseBackoffMs = options.baseBackoffMs ?? 5;
  const nowMs = options.nowMs ?? (() => Date.now());
  const isTransient = sink.isTransientError ?? defaultIsTransient;
  const telemetry = options.telemetry;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function dispatch(idempotencyKey: string, effectType: string) {
    const existing = await store.get(idempotencyKey);
    if (existing?.status === 'succeeded') {
      telemetry?.onEvent('side_effect_deduped', {
        idempotencyKey,
        receiptId: existing.receiptId,
      });
      return {
        outcome: 'deduped' as const,
        receiptId: existing.receiptId,
        attempts: existing.attempts,
      };
    }

    const claimed = await store.claimInflight(idempotencyKey, effectType, nowMs());
    if (!claimed) {
      telemetry?.onEvent('side_effect_inflight_conflict', { idempotencyKey });
      return {
        outcome: 'inflight' as const,
        attempts: existing?.attempts ?? 0,
      };
    }

    let attempt = existing?.attempts ?? 0;

    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        const { receiptId } = await sink.execute(idempotencyKey, effectType);
        await store.markSucceeded(idempotencyKey, receiptId, nowMs());
        telemetry?.onEvent('side_effect_succeeded', { idempotencyKey, receiptId, attempt });
        return { outcome: 'succeeded' as const, receiptId, attempts: attempt };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'UNKNOWN_ERROR';
        const retryable = isTransient(err) && attempt < maxAttempts;

        if (retryable) {
          await store.markRetrying(idempotencyKey, attempt, message, nowMs());
          telemetry?.onEvent('side_effect_retried', { idempotencyKey, attempt, message });
          await sleep(baseBackoffMs * 2 ** (attempt - 1));
          continue;
        }

        await store.moveToDlq(idempotencyKey, attempt, message, nowMs());
        telemetry?.onEvent('side_effect_dlq', { idempotencyKey, attempt, message });
        return { outcome: 'dlq' as const, error: message, attempts: attempt };
      }
    }

    await store.moveToDlq(idempotencyKey, attempt, 'MAX_ATTEMPTS_EXCEEDED', nowMs());
    return { outcome: 'dlq' as const, error: 'MAX_ATTEMPTS_EXCEEDED', attempts: attempt };
  }

  async function replayDeadLetter(idempotencyKey: string, operatorId: string) {
    const prepared = await store.prepareReplay(idempotencyKey, operatorId, nowMs());
    if (!prepared) {
      return { outcome: 'not_eligible' as const };
    }

    const current = await store.get(idempotencyKey);
    const effectType = current?.effectType ?? 'unknown';
    telemetry?.onEvent('side_effect_replayed', { idempotencyKey, operatorId });
    return dispatch(idempotencyKey, effectType);
  }

  return { dispatch, replayDeadLetter };
}