/**
 * Rare-failure fixture generator — Issue #615
 *
 * Extends the existing deterministic fixture infrastructure with fixtures that
 * model low-probability but high-impact failure modes: transient network
 * errors, partial writes, oracle submission nonce exhaustion, Stellar RPC
 * timeouts, and idempotency key collisions.
 *
 * Design decisions
 * ─────────────────
 * • Pure functions — no I/O, testable without mocks.
 * • Deterministic via SeededRandom (Mulberry32) so CI seeds are replayable.
 * • Each fixture carries a `recoveryStrategy` so callers know the rollback path.
 * • Time complexity: O(n) for n scenarios; Space complexity: O(n).
 *
 * Usage
 * ─────
 *   const { generateRareFailureFixtures } = require('./rare-failure-fixture-generator');
 *   const dataset = generateRareFailureFixtures({ seed: 42 });
 */

import { SeededRandom } from "./fixture-generator";

// ─── Failure taxonomy ────────────────────────────────────────────────────────

export type RareFailureScenario =
  | "TRANSIENT_NETWORK_TIMEOUT"
  | "PARTIAL_WRITE_LEDGER"
  | "NONCE_EXHAUSTION"
  | "STELLAR_RPC_RATE_LIMITED"
  | "IDEMPOTENCY_KEY_COLLISION"
  | "ORACLE_SIGNATURE_MISMATCH"
  | "RETRY_BUDGET_EXCEEDED"
  | "AUTHORIZATION_TOKEN_REVOKED_MID_FLIGHT"
  | "CROSS_TENANT_ACCESS_DENIED";

export type RecoveryStrategy =
  | "EXPONENTIAL_BACKOFF_RETRY"
  | "IDEMPOTENT_REPLAY"
  | "ROLLBACK_AND_ALERT"
  | "CIRCUIT_OPEN_FAST_FAIL"
  | "REACQUIRE_TOKEN_AND_RETRY"
  | "OPERATOR_INTERVENTION_REQUIRED";

// ─── Core types ──────────────────────────────────────────────────────────────

export interface RareFailureFixture {
  /** Deterministic scenario identifier */
  scenario: RareFailureScenario;
  /** Human-readable description */
  description: string;
  /**
   * Whether the system can self-recover without operator intervention.
   * false means the fixture models a hard-stop requiring manual action.
   */
  selfRecoverable: boolean;
  /**
   * Recommended recovery path callers should exercise in tests.
   */
  recoveryStrategy: RecoveryStrategy;
  /** Simulated HTTP / Stellar RPC status code */
  httpStatus: number;
  /** Whether the original operation should be retried */
  retryable: boolean;
  /** Backoff ceiling in milliseconds (0 = not retryable) */
  maxBackoffMs: number;
  /** Synthetic request context for route-level testing */
  request: RareFailureRequest;
  /** Pre-built error payload matching the application's error taxonomy */
  errorPayload: RareFailureErrorPayload;
}

export interface RareFailureRequest {
  method: "POST" | "PUT" | "GET" | "DELETE";
  path: string;
  authHeader: string;
  idempotencyKey: string;
  bodyHash: string;
}

export interface RareFailureErrorPayload {
  code: string;
  message: string;
  retryAfterMs?: number;
  correlationId: string;
  occurredAt: string;
}

export interface RareFailureDataset {
  seed: number;
  generatedAt: string;
  fixtures: Record<RareFailureScenario, RareFailureFixture>;
}

export interface RareFailureGeneratorOptions {
  seed?: number | string;
  scenarios?: RareFailureScenario[];
}

// ─── All known scenarios in canonical order ───────────────────────────────────

const ALL_SCENARIOS: RareFailureScenario[] = [
  "TRANSIENT_NETWORK_TIMEOUT",
  "PARTIAL_WRITE_LEDGER",
  "NONCE_EXHAUSTION",
  "STELLAR_RPC_RATE_LIMITED",
  "IDEMPOTENCY_KEY_COLLISION",
  "ORACLE_SIGNATURE_MISMATCH",
  "RETRY_BUDGET_EXCEEDED",
  "AUTHORIZATION_TOKEN_REVOKED_MID_FLIGHT",
  "CROSS_TENANT_ACCESS_DENIED",
];

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const SECRET_LEAK_RE = /(?:sk_live|whsec_|-----BEGIN|password=|secret=)/i;

/**
 * Normalizes a numeric or string seed into an unsigned 32-bit integer using a
 * rolling hash so anagrams (e.g. "ab" vs "ba") do not collide.
 */
export function normalizeSeed(seed?: number | string): number {
  if (seed === undefined) return 42;
  if (typeof seed === "number") {
    if (!Number.isFinite(seed)) {
      throw new RangeError(
        "Fixture generator seed must be a finite number or string",
      );
    }
    return seed >>> 0;
  }
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

// ─── Scenario-specific builders ───────────────────────────────────────────────

function buildTransientNetworkTimeout(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "TRANSIENT_NETWORK_TIMEOUT",
    description:
      "The upstream Stellar Horizon RPC connection timed out after the socket was established " +
      "but before a full response was received. The operation status is unknown.",
    selfRecoverable: true,
    recoveryStrategy: "EXPONENTIAL_BACKOFF_RETRY",
    httpStatus: 504,
    retryable: true,
    maxBackoffMs: 30_000,
    request: {
      method: "POST",
      path: "/blockchain/oracle/submit",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "UPSTREAM_TIMEOUT",
      message: "Stellar Horizon RPC did not respond within the deadline.",
      retryAfterMs: 2_000,
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildPartialWriteLedger(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "PARTIAL_WRITE_LEDGER",
    description:
      "The oracle payload was signed and submitted to the Stellar network but the " +
      "off-chain submission-history row was not persisted due to a DB connection drop. " +
      "The chain has the record; the API does not.",
    selfRecoverable: false,
    recoveryStrategy: "IDEMPOTENT_REPLAY",
    httpStatus: 500,
    retryable: true,
    maxBackoffMs: 60_000,
    request: {
      method: "POST",
      path: "/blockchain/oracle/submit",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "PARTIAL_WRITE",
      message:
        "On-chain submission succeeded but the submission-history record could not be persisted.",
      retryAfterMs: 5_000,
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildNonceExhaustion(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "NONCE_EXHAUSTION",
    description:
      "The submission-nonce counter for this oracle keypair has reached the maximum " +
      "allowed value and cannot be incremented. All subsequent submissions will be rejected " +
      "until the keypair is rotated.",
    selfRecoverable: false,
    recoveryStrategy: "OPERATOR_INTERVENTION_REQUIRED",
    httpStatus: 409,
    retryable: false,
    maxBackoffMs: 0,
    request: {
      method: "POST",
      path: "/blockchain/oracle/submit",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "NONCE_EXHAUSTED",
      message:
        "Oracle submission nonce is exhausted. Rotate the oracle keypair before retrying.",
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildStellarRpcRateLimited(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "STELLAR_RPC_RATE_LIMITED",
    description:
      "The Stellar Horizon RPC node returned HTTP 429 — the submitter has exceeded " +
      "the per-IP operation rate limit. The circuit breaker should open after repeated hits.",
    selfRecoverable: true,
    recoveryStrategy: "CIRCUIT_OPEN_FAST_FAIL",
    httpStatus: 429,
    retryable: true,
    maxBackoffMs: 60_000,
    request: {
      method: "POST",
      path: "/blockchain/oracle/submit",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "RATE_LIMITED",
      message:
        "Stellar Horizon rate limit exceeded. Retry after the indicated delay.",
      retryAfterMs: 10_000,
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildIdempotencyKeyCollision(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "IDEMPOTENCY_KEY_COLLISION",
    description:
      "Two concurrent requests arrived with the same idempotency key but different " +
      "body hashes, violating the idempotency contract. The second request is rejected.",
    selfRecoverable: true,
    recoveryStrategy: "ROLLBACK_AND_ALERT",
    httpStatus: 422,
    retryable: false,
    maxBackoffMs: 0,
    request: {
      method: "POST",
      path: "/payments/create",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "IDEMPOTENCY_CONFLICT",
      message:
        "The idempotency key was already used with a different request body. " +
        "Generate a fresh key for this operation.",
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildOracleSignatureMismatch(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "ORACLE_SIGNATURE_MISMATCH",
    description:
      "The EIP-712 canonical signature on the oracle payload does not match the " +
      "submitter keypair registered on-chain. This can occur after a keypair rotation " +
      "where the old private key was used to sign but the new public key is on-chain.",
    selfRecoverable: false,
    recoveryStrategy: "ROLLBACK_AND_ALERT",
    httpStatus: 400,
    retryable: false,
    maxBackoffMs: 0,
    request: {
      method: "POST",
      path: "/blockchain/oracle/verify",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "SIGNATURE_MISMATCH",
      message:
        "Oracle payload signature verification failed. " +
        "Ensure the signing key matches the on-chain oracle registration.",
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildRetryBudgetExceeded(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "RETRY_BUDGET_EXCEEDED",
    description:
      "The retry scheduler has exhausted its configured attempt budget for this " +
      "operation. The job has been moved to the dead-letter queue and will not be " +
      "retried automatically.",
    selfRecoverable: false,
    recoveryStrategy: "OPERATOR_INTERVENTION_REQUIRED",
    httpStatus: 503,
    retryable: false,
    maxBackoffMs: 0,
    request: {
      method: "POST",
      path: "/infrastructure/retry/enqueue",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "RETRY_BUDGET_EXCEEDED",
      message:
        "Maximum retry attempts reached. The operation has been moved to the dead-letter queue.",
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildAuthTokenRevokedMidFlight(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "AUTHORIZATION_TOKEN_REVOKED_MID_FLIGHT",
    description:
      "A session revocation event was processed after the request passed auth guards " +
      "but before the business-logic layer completed. The request must be rejected and " +
      "the caller must re-authenticate.",
    selfRecoverable: true,
    recoveryStrategy: "REACQUIRE_TOKEN_AND_RETRY",
    httpStatus: 401,
    retryable: true,
    maxBackoffMs: 5_000,
    request: {
      method: "POST",
      path: "/investment/portfolio/rebalance",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "TOKEN_REVOKED",
      message:
        "The authorization token was revoked while the request was in-flight. " +
        "Re-authenticate and resubmit with a new token.",
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

function buildCrossTenantAccessDenied(rng: SeededRandom): RareFailureFixture {
  return {
    scenario: "CROSS_TENANT_ACCESS_DENIED",
    description:
      "An authenticated caller attempted to mutate a resource belonging to another tenant. " +
      "The request must fail closed with HTTP 403 without leaking resource existence or internal state.",
    selfRecoverable: false,
    recoveryStrategy: "ROLLBACK_AND_ALERT",
    httpStatus: 403,
    retryable: false,
    maxBackoffMs: 0,
    request: {
      method: "DELETE",
      path: "/api/v1/webhooks/subscriptions/redacted",
      authHeader: `Bearer ${rng.hex(32)}`,
      idempotencyKey: rng.uuid(),
      bodyHash: rng.hex(64),
    },
    errorPayload: {
      code: "FORBIDDEN_TENANT_SCOPE",
      message: "You are not authorized to access this resource.",
      correlationId: rng.uuid(),
      occurredAt: new Date(
        1_700_000_000_000 + rng.nextInt(0, 86_400_000),
      ).toISOString(),
    },
  };
}

// ─── Scenario dispatch table (O(1) lookup, avoids switch-case sprawl) ─────────

type ScenarioBuilder = (rng: SeededRandom) => RareFailureFixture;

const SCENARIO_BUILDERS: Record<RareFailureScenario, ScenarioBuilder> = {
  TRANSIENT_NETWORK_TIMEOUT: buildTransientNetworkTimeout,
  PARTIAL_WRITE_LEDGER: buildPartialWriteLedger,
  NONCE_EXHAUSTION: buildNonceExhaustion,
  STELLAR_RPC_RATE_LIMITED: buildStellarRpcRateLimited,
  IDEMPOTENCY_KEY_COLLISION: buildIdempotencyKeyCollision,
  ORACLE_SIGNATURE_MISMATCH: buildOracleSignatureMismatch,
  RETRY_BUDGET_EXCEEDED: buildRetryBudgetExceeded,
  AUTHORIZATION_TOKEN_REVOKED_MID_FLIGHT: buildAuthTokenRevokedMidFlight,
  CROSS_TENANT_ACCESS_DENIED: buildCrossTenantAccessDenied,
};

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Generates a deterministic dataset of rare-failure fixtures.
 *
 * Time:  O(n)  — n = number of scenarios requested
 * Space: O(n)  — one fixture object per scenario
 */
export function generateRareFailureFixtures(
  options: RareFailureGeneratorOptions = {},
): RareFailureDataset {
  const seed = normalizeSeed(options.seed);

  if (options.scenarios !== undefined && !Array.isArray(options.scenarios)) {
    throw new TypeError(
      "options.scenarios must be an array of RareFailureScenario values",
    );
  }

  const targetScenarios = options.scenarios ?? ALL_SCENARIOS;
  for (const scenario of targetScenarios) {
    if (!Object.prototype.hasOwnProperty.call(SCENARIO_BUILDERS, scenario)) {
      throw new RangeError(
        `Unknown rare-failure scenario '${String(scenario)}'. Valid scenarios: ${ALL_SCENARIOS.join(", ")}`,
      );
    }
  }

  const rng = new SeededRandom(seed);
  const fixtures = {} as Record<RareFailureScenario, RareFailureFixture>;

  for (const scenario of targetScenarios) {
    fixtures[scenario] = SCENARIO_BUILDERS[scenario](rng);
  }

  return {
    seed,
    generatedAt: new Date(1_700_000_000_000).toISOString(),
    fixtures,
  };
}

/**
 * Computes a deterministic exponential backoff delay schedule for a fixture.
 * Non-retryable fixtures always return an empty schedule so callers never retry them.
 */
export function computeBackoffScheduleMs(
  fixture: RareFailureFixture,
  maxAttempts = 3,
  baseDelayMs = 500,
): number[] {
  if (!fixture.retryable || fixture.maxBackoffMs <= 0) {
    return [];
  }
  const attempts = Math.max(0, Math.floor(maxAttempts));
  const floorMs = Math.max(0, fixture.errorPayload.retryAfterMs ?? 0);
  const schedule: number[] = [];

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const exp = baseDelayMs * 2 ** (attempt - 1);
    schedule.push(Math.min(Math.max(exp, floorMs), fixture.maxBackoffMs));
  }
  return schedule;
}

/**
 * Validates all structural, retry, and redaction invariants on a generated dataset.
 * Returns a list of violation messages (empty array means valid).
 */
export function validateRareFailureDataset(
  dataset: RareFailureDataset,
): string[] {
  const errors: string[] = [];
  const seenCorrelations = new Set<string>();

  for (const [key, fixture] of Object.entries(dataset.fixtures) as [
    string,
    RareFailureFixture,
  ][]) {
    if (fixture.scenario !== key) {
      errors.push(
        `Fixture key '${key}' does not match scenario '${fixture.scenario}'`,
      );
    }
    if (
      !Number.isInteger(fixture.httpStatus) ||
      fixture.httpStatus < 400 ||
      fixture.httpStatus >= 600
    ) {
      errors.push(`${key}: invalid httpStatus ${fixture.httpStatus}`);
    }
    if (!fixture.retryable && fixture.maxBackoffMs !== 0) {
      errors.push(`${key}: non-retryable fixture must have maxBackoffMs === 0`);
    }
    if (fixture.retryable && fixture.maxBackoffMs <= 0) {
      errors.push(`${key}: retryable fixture must have maxBackoffMs > 0`);
    }
    if (!UUID_V4_RE.test(fixture.request.idempotencyKey)) {
      errors.push(`${key}: request.idempotencyKey is not a valid UUIDv4`);
    }
    if (!HEX_64_RE.test(fixture.request.bodyHash)) {
      errors.push(`${key}: request.bodyHash is not a 64-char hex digest`);
    }
    if (!UUID_V4_RE.test(fixture.errorPayload.correlationId)) {
      errors.push(`${key}: errorPayload.correlationId is not a valid UUIDv4`);
    } else if (seenCorrelations.has(fixture.errorPayload.correlationId)) {
      errors.push(
        `${key}: duplicate correlationId '${fixture.errorPayload.correlationId}'`,
      );
    } else {
      seenCorrelations.add(fixture.errorPayload.correlationId);
    }
    if (Number.isNaN(Date.parse(fixture.errorPayload.occurredAt))) {
      errors.push(
        `${key}: errorPayload.occurredAt is not a valid ISO timestamp`,
      );
    }
    if (SECRET_LEAK_RE.test(fixture.errorPayload.message)) {
      errors.push(
        `${key}: errorPayload.message appears to leak sensitive material`,
      );
    }
  }

  return errors;
}

/**
 * Returns the subset of fixtures that are retryable.
 * Callers use this to test retry and backoff logic paths.
 *
 * Time: O(n), Space: O(k) where k = number of retryable fixtures
 */
export function retryableFixtures(
  dataset: RareFailureDataset,
): RareFailureFixture[] {
  return (Object.values(dataset.fixtures) as RareFailureFixture[]).filter(
    (f) => f.retryable,
  );
}

/**
 * Returns fixtures requiring operator intervention.
 * Callers use this to verify that alerts/dead-letter paths fire correctly.
 *
 * Time: O(n), Space: O(k)
 */
export function operatorInterventionFixtures(
  dataset: RareFailureDataset,
): RareFailureFixture[] {
  return (Object.values(dataset.fixtures) as RareFailureFixture[]).filter(
    (f) => f.recoveryStrategy === "OPERATOR_INTERVENTION_REQUIRED",
  );
}

/**
 * Returns fixtures representing authorization failures.
 * Use to verify that auth-failure responses never leak internal state.
 *
 * Time: O(n), Space: O(k)
 */
export function authFailureFixtures(
  dataset: RareFailureDataset,
): RareFailureFixture[] {
  return (Object.values(dataset.fixtures) as RareFailureFixture[]).filter(
    (f) => f.httpStatus === 401 || f.httpStatus === 403,
  );
}
