import { createHash } from "node:crypto";

export type AdminAuditReceipt = {
  action: string;
  actorId: string;
  resource: string;
  requestId: string;
  payloadHash: string;
  recordedAt: string;
};

export type RejectionExplanation = {
  code: string;
  message: string;
  nextAction?: string;
};

/**
 * Stable problem-details error codes.
 *
 * These codes are part of the public API contract: once published they must
 * never be renamed or reused for a different meaning. New failure modes get a
 * new code instead. Legacy string codes returned by older endpoints are mapped
 * through `normalizeErrorCode` so clients can migrate incrementally.
 */
export const ERROR_CODES = [
  "INSUFFICIENT_BALANCE",
  "AUTHORIZATION_REQUIRED",
  "FORBIDDEN",
  "STALE_VERSION",
  "VALIDATION_FAILED",
  "RESOURCE_NOT_FOUND",
  "IDEMPOTENCY_CONFLICT",
  "RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ErrorDomain = "ledger" | "auth" | "protocol" | "validation" | "infrastructure";

export type ProblemDetails = {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: ErrorCode;
  domain: ErrorDomain;
  requestId?: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  nextAction?: string;
  extensions?: Record<string, unknown>;
};

type ErrorCodeDefinition = {
  domain: ErrorDomain;
  status: number;
  title: string;
  detail: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  nextAction?: string;
};

const PROBLEM_TYPE_BASE = "https://trellis-api.dev/problems/";

const ERROR_CODE_REGISTRY: Record<ErrorCode, ErrorCodeDefinition> = {
  INSUFFICIENT_BALANCE: {
    domain: "ledger",
    status: 409,
    title: "Insufficient balance",
    detail: "The available balance is below the requested amount.",
    retryable: false,
    nextAction: "Reduce the amount or fund the account, then retry.",
  },
  AUTHORIZATION_REQUIRED: {
    domain: "auth",
    status: 401,
    title: "Authorization required",
    detail: "This action requires an authorized operator.",
    retryable: false,
    nextAction: "Sign in with an account that has the required role.",
  },
  FORBIDDEN: {
    domain: "auth",
    status: 403,
    title: "Forbidden",
    detail: "The authenticated operator is not allowed to perform this action.",
    retryable: false,
    nextAction: "Request access from an administrator or use a different account.",
  },
  STALE_VERSION: {
    domain: "protocol",
    status: 409,
    title: "Stale version",
    detail: "The resource changed before this request was applied.",
    retryable: true,
    nextAction: "Refresh the resource and submit the action again.",
  },
  VALIDATION_FAILED: {
    domain: "validation",
    status: 422,
    title: "Validation failed",
    detail: "The request payload did not pass validation.",
    retryable: false,
    nextAction: "Correct the highlighted fields and resubmit the request.",
  },
  RESOURCE_NOT_FOUND: {
    domain: "protocol",
    status: 404,
    title: "Resource not found",
    detail: "The requested resource does not exist or is not visible to this operator.",
    retryable: false,
    nextAction: "Verify the resource identifier and try again.",
  },
  IDEMPOTENCY_CONFLICT: {
    domain: "protocol",
    status: 409,
    title: "Idempotency conflict",
    detail: "The idempotency key was reused with a different request payload.",
    retryable: false,
    nextAction: "Generate a new idempotency key for the new request.",
  },
  RATE_LIMITED: {
    domain: "infrastructure",
    status: 429,
    title: "Rate limited",
    detail: "Too many requests were received in a short period.",
    retryable: true,
    retryAfterSeconds: 1,
    nextAction: "Wait for the retry window to elapse before retrying.",
  },
  UPSTREAM_UNAVAILABLE: {
    domain: "infrastructure",
    status: 503,
    title: "Upstream unavailable",
    detail: "A dependency required to process this request is temporarily unavailable.",
    retryable: true,
    retryAfterSeconds: 5,
    nextAction: "Retry with backoff; the operation is safe to repeat.",
  },
  INTERNAL_ERROR: {
    domain: "infrastructure",
    status: 500,
    title: "Internal error",
    detail: "An unexpected error occurred while processing the request.",
    retryable: true,
    retryAfterSeconds: 5,
    nextAction: "Retry the request; if it keeps failing, contact support with the request id.",
  },
};

/**
 * Legacy aliases emitted by pre-registry endpoints. They are normalized to a
 * stable `ErrorCode` so clients can migrate without a breaking change.
 */
const LEGACY_ERROR_ALIASES: Record<string, ErrorCode> = {
  UNAUTHORIZED: "AUTHORIZATION_REQUIRED",
  AUTH_REQUIRED: "AUTHORIZATION_REQUIRED",
  NOT_AUTHORIZED: "FORBIDDEN",
  VERSION_CONFLICT: "STALE_VERSION",
  CONFLICT: "STALE_VERSION",
  INVALID_REQUEST: "VALIDATION_FAILED",
  BAD_REQUEST: "VALIDATION_FAILED",
  NOT_FOUND: "RESOURCE_NOT_FOUND",
  IDEMPOTENCY_KEY_REUSED: "IDEMPOTENCY_CONFLICT",
  TOO_MANY_REQUESTS: "RATE_LIMITED",
  SERVICE_UNAVAILABLE: "UPSTREAM_UNAVAILABLE",
  INTERNAL: "INTERNAL_ERROR",
};

export function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

/**
 * Resolve a raw (possibly legacy) error code to a stable `ErrorCode`.
 * Unknown codes fall back to `INTERNAL_ERROR` so clients always receive a
 * code they can branch on.
 */
export function normalizeErrorCode(code: string): ErrorCode {
  const upper = code.trim().toUpperCase();
  if (isErrorCode(upper)) return upper;
  return LEGACY_ERROR_ALIASES[upper] ?? "INTERNAL_ERROR";
}

export function getErrorDomain(code: ErrorCode): ErrorDomain {
  return ERROR_CODE_REGISTRY[code].domain;
}

export function isRetryableError(code: ErrorCode): boolean {
  return ERROR_CODE_REGISTRY[code].retryable;
}

export function getRetryAfterSeconds(code: ErrorCode): number | undefined {
  return ERROR_CODE_REGISTRY[code].retryAfterSeconds;
}

/** Deterministic RFC 9457 problem type URL for a stable error code. */
export function problemTypeUrl(code: ErrorCode): string {
  return `${PROBLEM_TYPE_BASE}${code.toLowerCase().replace(/_/g, "-")}`;
}

export type BuildProblemDetailsInput = {
  code: ErrorCode | string;
  requestId?: string;
  /** Overrides the registry detail; must remain user-safe (no secrets or stack traces). */
  detail?: string;
  /** Overrides the registry retry hint, e.g. from an upstream Retry-After header. */
  retryAfterSeconds?: number;
  extensions?: Record<string, unknown>;
};

/**
 * Build a stable problem-details payload for an error code.
 *
 * Edge cases:
 * - Unknown or legacy codes are normalized via `normalizeErrorCode`.
 * - `retryAfterSeconds` is only emitted for retryable codes; a non-retryable
 *   code ignores any supplied hint so clients never retry a permanent failure.
 * - `detail` overrides must be user-safe; internal diagnostics belong in
 *   `extensions` (e.g. `extensions.traceId`) and are never derived from raw
 *   exception messages.
 */
export function buildProblemDetails(input: BuildProblemDetailsInput): ProblemDetails {
  const code = normalizeErrorCode(input.code);
  const definition = ERROR_CODE_REGISTRY[code];
  const retryAfterSeconds = definition.retryable
    ? input.retryAfterSeconds ?? definition.retryAfterSeconds
    : undefined;
  const problem: ProblemDetails = {
    type: problemTypeUrl(code),
    title: definition.title,
    status: definition.status,
    detail: input.detail ?? definition.detail,
    code,
    domain: definition.domain,
    retryable: definition.retryable,
  };
  if (input.requestId !== undefined) problem.requestId = input.requestId;
  if (retryAfterSeconds !== undefined) problem.retryAfterSeconds = retryAfterSeconds;
  if (definition.nextAction !== undefined) problem.nextAction = definition.nextAction;
  if (input.extensions !== undefined) problem.extensions = input.extensions;
  return problem;
}

export type IdempotencyRecord<T> = { fingerprint: string; response: T; expiresAt: number };

/** Stable payload digest used by idempotency keys and audit receipts. */
export function canonicalPayloadHash(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(sortKeys(payload))).digest("hex");
}

export function createAdminAuditReceipt(input: Omit<AdminAuditReceipt, "payloadHash" | "recordedAt"> & { payload: unknown }): AdminAuditReceipt {
  return {
    action: input.action,
    actorId: input.actorId,
    resource: input.resource,
    requestId: input.requestId,
    payloadHash: canonicalPayloadHash(input.payload),
    recordedAt: new Date().toISOString(),
  };
}

export class IdempotencyStore<T> {
  private readonly records = new Map<string, IdempotencyRecord<T>>();

  get(key: string, now = Date.now()): T | undefined {
    const record = this.records.get(key);
    if (!record) return undefined;
    if (record.expiresAt <= now) {
      this.records.delete(key);
      return undefined;
    }
    return record.response;
  }

  put(key: string, fingerprint: string, response: T, ttlMs: number, now = Date.now()): void {
    const existing = this.records.get(key);
    if (existing && existing.expiresAt > now && existing.fingerprint !== fingerprint) {
      throw new Error("idempotency key reused with a different request");
    }
    this.records.set(key, { fingerprint, response, expiresAt: now + ttlMs });
  }
}

/**
 * Explain a rejected action.
 *
 * Migration note: this helper is preserved for existing callers. It now
 * resolves legacy aliases through `normalizeErrorCode` and reads its copy from
 * the centralized registry, so responses stay consistent with
 * `buildProblemDetails`. The returned `code` is the normalized stable code;
 * callers that previously echoed an unknown code will now receive
 * `INTERNAL_ERROR` for unrecognized values.
 */
export function explainRejectedAction(code: string): RejectionExplanation {
  const normalized = normalizeErrorCode(code);
  const definition = ERROR_CODE_REGISTRY[normalized];
  return {
    code: normalized,
    message: definition.detail,
    nextAction: definition.nextAction ?? "Review the request details and try again.",
  };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, nested]) => [key, sortKeys(nested)]));
  }
  return value;
}
