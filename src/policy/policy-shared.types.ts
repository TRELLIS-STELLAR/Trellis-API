export type TradeSide = "buy" | "sell";

export interface TradingPolicy {
  enabled: boolean;
  maxOrderAmount: number;
  allowedAssets?: string[];
  allowedSides: TradeSide[];
}

/**
 * Lifecycle states for an ownership transfer request.
 *
 * - `pending`: created and awaiting acceptance by the target owner.
 * - `accepted`: target owner accepted; ownership has been transferred.
 * - `expired`: the acceptance window elapsed before acceptance.
 * - `cancelled`: initiator (or an authorized actor) withdrew the request.
 * - `rejected`: target owner explicitly declined the transfer.
 */
export type OwnershipTransferStatus =
  | "pending"
  | "accepted"
  | "expired"
  | "cancelled"
  | "rejected";

/** Statuses that represent a terminal (non-actionable) transfer state. */
export const TERMINAL_OWNERSHIP_TRANSFER_STATUSES: readonly OwnershipTransferStatus[] = [
  "accepted",
  "expired",
  "cancelled",
  "rejected",
];

/** Statuses from which an acceptance attempt is still permitted. */
export const ACCEPTABLE_OWNERSHIP_TRANSFER_STATUSES: readonly OwnershipTransferStatus[] = [
  "pending",
];

/**
 * Default acceptance window for ownership transfers, in milliseconds.
 * 7 days.
 */
export const OWNERSHIP_TRANSFER_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimum allowed acceptance window, in milliseconds (5 minutes). */
export const OWNERSHIP_TRANSFER_MIN_TTL_MS = 5 * 60 * 1000;

/** Maximum allowed acceptance window, in milliseconds (30 days). */
export const OWNERSHIP_TRANSFER_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Machine-readable error codes for ownership transfer operations. */
export const OWNERSHIP_TRANSFER_ERROR_CODES = {
  NOT_FOUND: "OWNERSHIP_TRANSFER_NOT_FOUND",
  NOT_PENDING: "OWNERSHIP_TRANSFER_NOT_PENDING",
  EXPIRED: "OWNERSHIP_TRANSFER_EXPIRED",
  FORBIDDEN: "OWNERSHIP_TRANSFER_FORBIDDEN",
  SELF_TRANSFER: "OWNERSHIP_TRANSFER_SELF",
  INVALID_TTL: "OWNERSHIP_TRANSFER_INVALID_TTL",
  CONFLICT: "OWNERSHIP_TRANSFER_CONFLICT",
} as const;

export type OwnershipTransferErrorCode =
  (typeof OWNERSHIP_TRANSFER_ERROR_CODES)[keyof typeof OWNERSHIP_TRANSFER_ERROR_CODES];

/** Shared shape of an ownership transfer record. */
export interface OwnershipTransfer {
  id: string;
  policyId: string;
  fromOwnerId: string;
  toOwnerId: string;
  status: OwnershipTransferStatus;
  /** ISO-8601 timestamp when the transfer was created. */
  createdAt: string;
  /** ISO-8601 timestamp when the transfer expires if not accepted. */
  expiresAt: string;
  /** ISO-8601 timestamp when the transfer reached a terminal state, if any. */
  resolvedAt?: string;
  /** Actor that resolved the transfer (acceptor, rejector, canceller, or system). */
  resolvedBy?: string;
}

/**
 * Returns true when the given status is terminal and no further
 * state transitions are allowed.
 */
export function isTerminalOwnershipTransferStatus(
  status: OwnershipTransferStatus,
): boolean {
  return TERMINAL_OWNERSHIP_TRANSFER_STATUSES.includes(status);
}

/**
 * Returns true when the transfer is still pending and its expiry
 * timestamp has passed relative to `now`.
 */
export function isOwnershipTransferExpired(
  transfer: Pick<OwnershipTransfer, "status" | "expiresAt">,
  now: Date = new Date(),
): boolean {
  if (transfer.status !== "pending") {
    return transfer.status === "expired";
  }
  const expiresAtMs = Date.parse(transfer.expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return true;
  }
  return expiresAtMs <= now.getTime();
}

/**
 * Computes an expiry timestamp from a creation time and optional TTL.
 * Falls back to the default TTL and clamps to the allowed range.
 */
export function computeOwnershipTransferExpiry(
  createdAt: Date = new Date(),
  ttlMs: number = OWNERSHIP_TRANSFER_DEFAULT_TTL_MS,
): Date {
  const effectiveTtl = Number.isFinite(ttlMs)
    ? Math.min(
        Math.max(ttlMs, OWNERSHIP_TRANSFER_MIN_TTL_MS),
        OWNERSHIP_TRANSFER_MAX_TTL_MS,
      )
    : OWNERSHIP_TRANSFER_DEFAULT_TTL_MS;
  return new Date(createdAt.getTime() + effectiveTtl);
}