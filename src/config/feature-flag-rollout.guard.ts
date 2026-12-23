import {
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { FeatureFlag, FeatureFlagsService } from "./feature-flags.service";

const KNOWN_FEATURE_FLAGS: ReadonlySet<string> = new Set(
  Object.values(FeatureFlag).filter((value): value is string => typeof value === "string"),
);

export interface RolloutHealth {
  healthy: boolean;
  details?: string;
}

export interface GuardedRolloutOptions<T> {
  /** Human-readable, bounded identifier such as `reconciliation-v2-canary`. */
  scopeId: string;
  flag: FeatureFlag;
  /** Executes the change while the flag is enabled only in this async scope. */
  execute: () => Promise<T>;
  /** Checks observable behavior after the change; throw to report an unhealthy rollout. */
  verify: (value: T) => Promise<RolloutHealth>;
  /** Idempotently compensates any effects of execute, including partial effects. */
  rollback: (value: T | undefined, cause: unknown) => Promise<void>;
  /** Confirms the pre-rollout invariant after compensation has completed. */
  verifyRollback: () => Promise<boolean>;
  /** Maximum number of checks for the restored invariant, including the first. */
  rollbackVerificationAttempts?: number;
  /** Base delay between retry checks; each delay is multiplied by its attempt number. */
  rollbackVerificationBackoffMs?: number;
  /** Maximum number of attempts for transient verify failures, including the first. */
  verifyAttempts?: number;
  /** Base delay between verify retries; each delay is multiplied by its attempt number. */
  verifyBackoffMs?: number;
}

export interface GuardedRolloutResult<T> {
  status: "healthy";
  scopeId: string;
  value: T;
  health: RolloutHealth;
}

export class GuardedRolloutAbortedError extends Error {
  readonly rolledBack = true;

  constructor(
    public readonly scopeId: string,
    public readonly rolloutCause: unknown,
  ) {
    super(`Feature-flag rollout '${scopeId}' failed verification and was rolled back.`);
    this.name = "GuardedRolloutAbortedError";
  }
}

export class RolloutRecoveryError extends Error {
  readonly rolledBack = false;

  constructor(
    public readonly scopeId: string,
    public readonly rolloutCause: unknown,
    public readonly recoveryCause: unknown,
  ) {
    super(
      `Feature-flag rollout '${scopeId}' failed and rollback could not be verified; manual recovery is required.`,
    );
    this.name = "RolloutRecoveryError";
  }
}

/**
 * Runs a canary change in an async-local feature-flag scope, checks health,
 * and compensates and verifies the pre-rollout invariant on any failure.
 *
 * Edge cases and recovery behavior:
 * - Inputs are validated before any side effect: `scopeId` must be non-empty,
 *   `flag` must be a known {@link FeatureFlag} value, and `execute`, `verify`,
 *   `rollback`, and `verifyRollback` must be functions. Invalid input throws a
 *   `TypeError`/`RangeError` and never triggers rollback.
 * - Authorization failures (`UnauthorizedException` / `ForbiddenException`)
 *   thrown by `execute` or `verify` are treated like any other rollout failure:
 *   the change is compensated and the original error is preserved as
 *   `rolloutCause` on the thrown {@link GuardedRolloutAbortedError}.
 * - Transient `verify` failures (thrown errors or `healthy: false`) are retried
 *   up to `verifyAttempts` times with linear backoff (`verifyBackoffMs * attempt`).
 *   Non-transient authorization failures are never retried.
 * - If `execute` throws before producing a value, `rollback` is invoked with
 *   `undefined` so partial effects can still be compensated. `rollback` must be
 *   idempotent because it may be called after a partially completed `execute`.
 * - Rollback verification is retried up to `rollbackVerificationAttempts` times
 *   with linear backoff. If compensation or verification still fails, a
 *   {@link RolloutRecoveryError} is thrown carrying both the original rollout
 *   cause and the recovery cause, signalling that manual recovery is required.
 * - Overrides are scoped to the async-local context only and never mutate
 *   process-wide configuration; the flag is disabled again for the rollback
 *   scope and restored automatically when the scope exits.
 */
@Injectable()
export class FeatureFlagRolloutGuard {
  private readonly logger = new Logger(FeatureFlagRolloutGuard.name);

  async run<T>(options: GuardedRolloutOptions<T>): Promise<GuardedRolloutResult<T>> {
    if (!options || typeof options !== "object") {
      throw new TypeError("rollout options must be an object");
    }
    const scopeId = typeof options.scopeId === "string" ? options.scopeId.trim() : "";
    if (!scopeId) throw new TypeError("scopeId must be a non-empty rollout identifier");
    if (!KNOWN_FEATURE_FLAGS.has(options.flag as unknown as string)) {
      throw new TypeError(`flag must be a known FeatureFlag value; received '${String(options.flag)}'`);
    }
    if (typeof options.execute !== "function") {
      throw new TypeError("execute must be a function");
    }
    if (typeof options.verify !== "function") {
      throw new TypeError("verify must be a function");
    }
    if (typeof options.rollback !== "function") {
      throw new TypeError("rollback must be a function");
    }
    if (typeof options.verifyRollback !== "function") {
      throw new TypeError("verifyRollback must be a function");
    }

    const rollbackVerificationAttempts =
      options.rollbackVerificationAttempts ?? 3;
    const rollbackVerificationBackoffMs =
      options.rollbackVerificationBackoffMs ?? 100;
    const verifyAttempts = options.verifyAttempts ?? 3;
    const verifyBackoffMs = options.verifyBackoffMs ?? 100;
    if (
      !Number.isInteger(rollbackVerificationAttempts) ||
      rollbackVerificationAttempts < 1 ||
      rollbackVerificationAttempts > 5
    ) {
      throw new RangeError(
        "rollbackVerificationAttempts must be an integer between 1 and 5",
      );
    }
    if (
      !Number.isFinite(rollbackVerificationBackoffMs) ||
      rollbackVerificationBackoffMs < 0 ||
      rollbackVerificationBackoffMs > 10_000
    ) {
      throw new RangeError(
        "rollbackVerificationBackoffMs must be between 0 and 10000",
      );
    }
    if (!Number.isInteger(verifyAttempts) || verifyAttempts < 1 || verifyAttempts > 5) {
      throw new RangeError("verifyAttempts must be an integer between 1 and 5");
    }
    if (!Number.isFinite(verifyBackoffMs) || verifyBackoffMs < 0 || verifyBackoffMs > 10_000) {
      throw new RangeError("verifyBackoffMs must be between 0 and 10000");
    }

    let value: T | undefined;
    let cause: unknown;
    let health: RolloutHealth;

    try {
      const rollout = await FeatureFlagsService.withRolloutOverrides(
        new Map([[options.flag, true]]),
        async () => {
          const result = await options.execute();
          // Preserve the result before verification so a thrown health check
          // can still compensate effects produced by the completed operation.
          value = result;

          let lastVerifyError: unknown;
          for (let attempt = 1; attempt <= verifyAttempts; attempt += 1) {
            try {
              const attemptHealth = await options.verify(result);
              if (attemptHealth && attemptHealth.healthy === true) {
                return { value: result, health: attemptHealth };
              }
              lastVerifyError = new Error(
                attemptHealth?.details
                  ? `Rollout health check failed: ${attemptHealth.details}`
                  : "Rollout health check returned unhealthy.",
              );
            } catch (error) {
              // Authorization failures are terminal and must not be retried.
              if (
                error instanceof UnauthorizedException ||
                error instanceof ForbiddenException
              ) {
                throw error;
              }
              lastVerifyError = error;
            }

            if (attempt < verifyAttempts) {
              this.logger.warn(
                `Feature-flag rollout '${scopeId}' verify attempt ${attempt}/${verifyAttempts} failed; retrying.`,
              );
              await new Promise((resolve) =>
                setTimeout(resolve, verifyBackoffMs * attempt),
              );
            }
          }
          throw lastVerifyError;
        },
      );
      value = rollout.value;
      health = rollout.health;
      this.logger.log(`Feature-flag rollout '${scopeId}' passed verification.`);
      return { status: "healthy", scopeId, value: rollout.value, health };
    } catch (error) {
      cause = error;
    }

    this.logger.warn(`Feature-flag rollout '${scopeId}' failed; starting scoped rollback.`);
    try {
      await FeatureFlagsService.withRolloutOverrides(
        new Map([[options.flag, false]]),
        async () => {
          await options.rollback(value, cause);
          let lastVerificationError: unknown;
          for (
            let attempt = 1;
            attempt <= rollbackVerificationAttempts;
            attempt += 1
          ) {
            try {
              if (await options.verifyRollback()) return;
              lastVerificationError = new Error(
                `Rollback check ${attempt}/${rollbackVerificationAttempts} did not verify the pre-rollout invariant.`,
              );
            } catch (error) {
              lastVerificationError = error;
            }

            if (attempt < rollbackVerificationAttempts) {
              await new Promise((resolve) =>
                setTimeout(resolve, rollbackVerificationBackoffMs * attempt),
              );
            }
          }
          throw lastVerificationError;
        },
      );
      this.logger.warn(`Feature-flag rollout '${scopeId}' was rolled back and verified.`);
      throw new GuardedRolloutAbortedError(scopeId, cause);
    } catch (recoveryError) {
      if (recoveryError instanceof GuardedRolloutAbortedError) throw recoveryError;
      this.logger.error(
        `Feature-flag rollout '${scopeId}' rollback failed or could not be verified; manual recovery is required.`,
      );
      throw new RolloutRecoveryError(scopeId, cause, recoveryError);
    }
  }
}
