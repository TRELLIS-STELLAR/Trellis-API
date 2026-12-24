export type { TradeSide, TradingPolicy } from "./policy-shared.types";
import type { TradeSide, TradingPolicy } from "./policy-shared.types";

/** The input required to make a business-policy decision about a trade. */
export interface TradePolicyInput {
  asset: string;
  amount: number;
  side: TradeSide | string;
}

export type PolicyViolationCode =
  | "TRADING_DISABLED"
  | "INVALID_TRADE_AMOUNT"
  | "TRADE_AMOUNT_LIMIT_EXCEEDED"
  | "ASSET_NOT_ALLOWED"
  | "TRADE_SIDE_NOT_ALLOWED";

export interface PolicyViolation {
  code: PolicyViolationCode;
  message: string;
  field: "asset" | "amount" | "side";
  limit?: number;
  allowedValues?: string[];
}

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; violation: PolicyViolation };

export * from "./policy-simulation.types";

/**
 * Ownership transfer lifecycle status.
 *
 * State machine:
 *   PENDING -> ACCEPTED   (recipient accepts before expiresAt)
 *   PENDING -> EXPIRED    (expiry sweep runs at/after expiresAt)
 *   PENDING -> CANCELLED  (owner cancels before acceptance)
 *   ACCEPTED / EXPIRED / CANCELLED are terminal.
 */
export type OwnershipTransferStatus =
  | "PENDING"
  | "ACCEPTED"
  | "EXPIRED"
  | "CANCELLED";

/** Machine-readable reasons a transfer left the PENDING state without acceptance. */
export type OwnershipTransferCancellationReason =
  | "OWNER_CANCELLED"
  | "EXPIRED"
  | "POLICY_OWNER_CHANGED"
  | "RECIPIENT_REJECTED";

/** Audit event types emitted for ownership transfer transitions. */
export type OwnershipTransferAuditEventType =
  | "OWNERSHIP_TRANSFER_REQUESTED"
  | "OWNERSHIP_TRANSFER_ACCEPTED"
  | "OWNERSHIP_TRANSFER_EXPIRED"
  | "OWNERSHIP_TRANSFER_CANCELLED"
  | "OWNERSHIP_TRANSFER_ACCEPT_REJECTED";

/** Request payload to initiate an ownership transfer. */
export interface OwnershipTransferRequest {
  /** Identifier of the policy whose ownership is being transferred. */
  policyId: string;
  /** Current owner initiating the transfer. */
  fromOwnerId: string;
  /** Intended new owner. */
  toOwnerId: string;
  /** ISO-8601 timestamp after which the transfer can no longer be accepted. */
  expiresAt: string;
  /** Optional client-supplied key making request creation retry-safe. */
  idempotencyKey?: string;
  /** Optional free-form note recorded with the request. */
  note?: string;
}

/** Persisted ownership transfer record. */
export interface OwnershipTransfer {
  id: string;
  policyId: string;
  fromOwnerId: string;
  toOwnerId: string;
  status: OwnershipTransferStatus;
  /** ISO-8601 timestamp after which the transfer can no longer be accepted. */
  expiresAt: string;
  /** ISO-8601 timestamp when the recipient accepted the transfer. */
  acceptedAt?: string;
  /** ISO-8601 timestamp when the transfer reached a terminal non-accepted state. */
  cancelledAt?: string;
  /** Reason the transfer was cancelled/expired, when applicable. */
  cancellationReason?: OwnershipTransferCancellationReason;
  /** Client-supplied key making request creation retry-safe. */
  idempotencyKey?: string;
  note?: string;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /** ISO-8601 last-update timestamp. */
  updatedAt: string;
}

/** Input required to accept a pending ownership transfer. */
export interface OwnershipTransferAcceptInput {
  transferId: string;
  /** Actor attempting the acceptance; must match the transfer's toOwnerId. */
  actorId: string;
  /** Optional client-supplied key making acceptance retry-safe. */
  idempotencyKey?: string;
  /** Clock override (ISO-8601) used for deterministic expiry checks in tests. */
  now?: string;
}

/** Input required to cancel a pending ownership transfer. */
export interface OwnershipTransferCancelInput {
  transferId: string;
  /** Actor attempting the cancellation; must match the transfer's fromOwnerId. */
  actorId: string;
  reason?: OwnershipTransferCancellationReason;
  /** Optional client-supplied key making cancellation retry-safe. */
  idempotencyKey?: string;
}

/** Input required to expire stale pending transfers. */
export interface OwnershipTransferExpiryInput {
  /** Clock override (ISO-8601) used for deterministic expiry checks in tests. */
  now?: string;
  /** Optional cap on the number of transfers processed in one sweep. */
  limit?: number;
}

/** Audit event recorded for every ownership transfer transition. */
export interface OwnershipTransferAuditEvent {
  id: string;
  type: OwnershipTransferAuditEventType;
  transferId: string;
  policyId: string;
  fromOwnerId: string;
  toOwnerId: string;
  /** Actor that triggered the event (recipient, owner, or "system" for expiry). */
  actorId: string;
  /** ISO-8601 timestamp of the event. */
  occurredAt: string;
  /** Status of the transfer after the event. */
  status: OwnershipTransferStatus;
  cancellationReason?: OwnershipTransferCancellationReason;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

/** Failure codes returned by ownership transfer operations. */
export type OwnershipTransferErrorCode =
  | "TRANSFER_NOT_FOUND"
  | "TRANSFER_NOT_PENDING"
  | "TRANSFER_EXPIRED"
  | "TRANSFER_ALREADY_ACCEPTED"
  | "TRANSFER_ALREADY_CANCELLED"
  | "UNAUTHORIZED_ACTOR"
  | "SELF_TRANSFER_NOT_ALLOWED"
  | "POLICY_NOT_FOUND"
  | "OWNER_MISMATCH"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "INVALID_EXPIRY";

export interface OwnershipTransferError {
  code: OwnershipTransferErrorCode;
  message: string;
  transferId?: string;
  policyId?: string;
}

export type OwnershipTransferResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: OwnershipTransferError };

/** Result of an expiry sweep over pending transfers. */
export interface OwnershipTransferExpirySummary {
  expired: OwnershipTransfer[];
  scanned: number;
  /** ISO-8601 timestamp the sweep evaluated expiry against. */
  evaluatedAt: string;
}