// SPDX-License-Identifier: MIT

export type LifecycleState =
  | 'pending'
  | 'processing'
  | 'retrying'
  | 'awaiting_recovery'
  | 'completed'
  | 'cancelled'
  | 'dead_lettered';

export type LifecycleEvent =
  | 'START'
  | 'SUCCEED'
  | 'FAIL_TRANSIENT'
  | 'FAIL_TERMINAL'
  | 'TIMEOUT'
  | 'CANCEL'
  | 'RETRY_TICK'
  | 'REQUEST_RECOVERY'
  | 'RESUME_RECOVERY'
  | 'DEAD_LETTER';

export const TERMINAL_STATES: ReadonlySet<LifecycleState> = new Set([
  'completed',
  'cancelled',
  'dead_lettered',
]);

export interface TransitionRule {
  from: LifecycleState;
  event: LifecycleEvent;
  to: LifecycleState;
  requiresRecoveryAuth?: boolean;
  maxRetries?: number;
}

export const LIFECYCLE_TRANSITIONS: readonly TransitionRule[] = [
  { from: 'pending', event: 'START', to: 'processing' },
  { from: 'pending', event: 'CANCEL', to: 'cancelled' },

  { from: 'processing', event: 'SUCCEED', to: 'completed' },
  { from: 'processing', event: 'FAIL_TRANSIENT', to: 'retrying', maxRetries: 3 },
  { from: 'processing', event: 'TIMEOUT', to: 'awaiting_recovery' },
  { from: 'processing', event: 'FAIL_TERMINAL', to: 'dead_lettered' },

  { from: 'retrying', event: 'RETRY_TICK', to: 'processing', maxRetries: 3 },
  { from: 'retrying', event: 'SUCCEED', to: 'completed' },
  { from: 'retrying', event: 'DEAD_LETTER', to: 'dead_lettered' },
  { from: 'retrying', event: 'CANCEL', to: 'cancelled' },

  { from: 'awaiting_recovery', event: 'RESUME_RECOVERY', to: 'processing', requiresRecoveryAuth: true },
  { from: 'awaiting_recovery', event: 'DEAD_LETTER', to: 'dead_lettered', requiresRecoveryAuth: true },
  { from: 'awaiting_recovery', event: 'CANCEL', to: 'cancelled', requiresRecoveryAuth: true },

  // Explicit recovery from a prior dead-letter only via privileged operator replay
  { from: 'dead_lettered', event: 'REQUEST_RECOVERY', to: 'awaiting_recovery', requiresRecoveryAuth: true },
];

export class InvalidLifecycleTransitionError extends Error {
  readonly code = 'INVALID_LIFECYCLE_TRANSITION';
  constructor(
    public readonly from: LifecycleState,
    public readonly event: LifecycleEvent,
    public readonly reason: string,
  ) {
    super(`Invalid lifecycle transition from "${from}" on "${event}": ${reason}`);
    this.name = 'InvalidLifecycleTransitionError';
  }
}

export interface TransitionContext {
  attempt: number;
  maxRetries?: number;
  hasRecoveryAuth?: boolean;
}

export function transitionLifecycle(
  current: LifecycleState,
  event: LifecycleEvent,
  ctx: TransitionContext = { attempt: 0 },
): LifecycleState {
  if (TERMINAL_STATES.has(current) && event !== 'REQUEST_RECOVERY') {
    throw new InvalidLifecycleTransitionError(
      current,
      event,
      'terminal state is immutable without explicit REQUEST_RECOVERY',
    );
  }

  const rule = LIFECYCLE_TRANSITIONS.find(
    (r) => r.from === current && r.event === event,
  );

  if (!rule) {
    throw new InvalidLifecycleTransitionError(
      current,
      event,
      'no matching rule in transition table',
    );
  }

  if (rule.requiresRecoveryAuth && !ctx.hasRecoveryAuth) {
    throw new InvalidLifecycleTransitionError(
      current,
      event,
      'missing recovery authorization',
    );
  }

  const retryCeiling = rule.maxRetries ?? ctx.maxRetries ?? 3;
  if (event === 'RETRY_TICK' && ctx.attempt >= retryCeiling) {
    throw new InvalidLifecycleTransitionError(
      current,
      event,
      `retry ceiling exceeded (${ctx.attempt} >= ${retryCeiling})`,
    );
  }

  return rule.to;
}