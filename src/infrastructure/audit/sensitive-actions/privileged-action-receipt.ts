import { createHash } from "crypto";
import { canonicalJson } from "../../../common/serialization/canonical-json";
import {
  AuditActorType,
  SensitiveActionEvent,
  SensitiveActionStatus,
} from "../entities/sensitive-action-event.entity";
import { SensitiveAction, SensitiveActionScope } from "./sensitive-action.enum";
import { BadRequestException } from "@nestjs/common";

export const PRIVILEGED_ACTION_RECEIPT_SCHEMA =
  "trellis/privileged-action-receipt/v1";
export const PRIVILEGED_ACTION_RECEIPT_ALGORITHM = "HMAC-SHA256";

const HEX_64_PATTERN = /^[a-fA-F0-9]{64}$/;
const SEQUENCE_PATTERN = /^[1-9][0-9]*$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Structural signer contract for audit receipts.
 */
export interface PrivilegedReceiptSigner {
  sign(payload: string): string;
  verify(payload: string, signature: string): boolean;
}

/**
 * Canonical payload committed to by a signed privileged action receipt.
 */
export interface PrivilegedActionReceipt {
  schema: string;
  receiptId: string;
  eventId: string;
  sequence: string;
  action: SensitiveAction;
  scope: SensitiveActionScope;
  actorId: string;
  actorType: AuditActorType;
  actorRole: string | null;
  resourceType: string | null;
  resourceId: string | null;
  reason: string | null;
  status: SensitiveActionStatus;
  eventHash: string;
  previousHash: string | null;
  occurredAt: string;
  issuedAt: string;
}

export interface PrivilegedReceiptIntegrity {
  receiptHash: string;
  signature: string;
  signingAlgorithm: string;
}

export interface PrivilegedReceiptVerification {
  valid: boolean;
  recomputedHash: string;
  errors: string[];
}

function deriveReceiptId(
  eventId: string,
  sequence: string,
  eventHash: string,
): string {
  return `rcpt_${createHash("sha256")
    .update(`${eventId}:${sequence}:${eventHash}`)
    .digest("hex")
    .slice(0, 32)}`;
}

function normalizeDate(
  value: Date | string,
  field: string,
  eventLabel: string,
): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new BadRequestException(
        `Sensitive action event ${eventLabel} has an invalid ${field}`,
      );
    }
    return value;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(
      `Sensitive action event ${eventLabel} has an invalid ${field}`,
    );
  }
  return parsed;
}

function requireNonEmptyString(
  value: unknown,
  field: string,
  eventLabel: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new BadRequestException(
      `Sensitive action event ${eventLabel} is missing required field '${field}'`,
    );
  }
  return value;
}

function assertHash(value: unknown, field: string, eventLabel: string): string {
  if (typeof value !== "string" || !HEX_64_PATTERN.test(value)) {
    throw new BadRequestException(
      `Sensitive action event ${eventLabel} has an invalid ${field}`,
    );
  }
  return value;
}

function isIsoTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

/**
 * Builds a deterministic receipt document from a recorded SensitiveActionEvent.
 * Only terminal events (SUCCEEDED or FAILED) can receive a signed audit receipt.
 *
 * `issuedAt` defaults to the event's `occurredAt` so retrying receipt issuance
 * yields the same document/hash/signature. Callers that need an explicit
 * issuance timestamp can pass one.
 */
export function buildPrivilegedReceipt(
  event: SensitiveActionEvent,
  issuedAt?: Date,
): PrivilegedActionReceipt {
  if (!event || typeof event !== "object") {
    throw new BadRequestException("Sensitive action event is missing");
  }

  const eventId = requireNonEmptyString(event.id, "id", "unknown");
  const sequence = requireNonEmptyString(
    String(event.sequence ?? ""),
    "sequence",
    eventId,
  );
  if (!SEQUENCE_PATTERN.test(sequence)) {
    throw new BadRequestException(
      `Sensitive action event ${eventId} has an invalid sequence '${sequence}'`,
    );
  }

  if (
    event.status !== SensitiveActionStatus.SUCCEEDED &&
    event.status !== SensitiveActionStatus.FAILED
  ) {
    throw new BadRequestException(
      `Cannot issue audit receipt for non-terminal sensitive action status: ${event.status}`,
    );
  }

  assertHash(event.eventHash, "eventHash", eventId);
  if (event.previousHash !== null && event.previousHash !== undefined) {
    assertHash(event.previousHash, "previousHash", eventId);
  }

  requireNonEmptyString(event.action, "action", eventId);
  requireNonEmptyString(event.scope, "scope", eventId);
  requireNonEmptyString(event.actorId, "actorId", eventId);
  requireNonEmptyString(event.actorType, "actorType", eventId);

  const occurredAt = normalizeDate(event.occurredAt, "occurredAt", eventId);
  const issuedAtDate = issuedAt
    ? normalizeDate(issuedAt, "issuedAt", eventId)
    : occurredAt;

  const receiptId = deriveReceiptId(eventId, sequence, event.eventHash);

  return {
    schema: PRIVILEGED_ACTION_RECEIPT_SCHEMA,
    receiptId,
    eventId,
    sequence,
    action: event.action,
    scope: event.scope,
    actorId: event.actorId,
    actorType: event.actorType,
    actorRole: event.actorRole ?? null,
    resourceType: event.resourceType ?? null,
    resourceId: event.resourceId ?? null,
    reason: event.reason ?? null,
    status: event.status,
    eventHash: event.eventHash,
    previousHash: event.previousHash ?? null,
    occurredAt: occurredAt.toISOString(),
    issuedAt: issuedAtDate.toISOString(),
  };
}

/**
 * Returns canonical JSON representation of the receipt document.
 */
export function receiptCanonicalBytes(
  receipt: PrivilegedActionReceipt,
): string {
  return canonicalJson(receipt);
}

/**
 * Computes SHA-256 digest of canonical receipt bytes.
 */
export function hashPrivilegedReceipt(
  receipt: PrivilegedActionReceipt,
): string {
  return createHash("sha256")
    .update(receiptCanonicalBytes(receipt))
    .digest("hex");
}

/**
 * Signs the receipt hash using the supplied cryptographic signer.
 */
export function signPrivilegedReceipt(
  receipt: PrivilegedActionReceipt,
  signer: PrivilegedReceiptSigner,
): PrivilegedReceiptIntegrity {
  const receiptHash = hashPrivilegedReceipt(receipt);
  return {
    receiptHash,
    signature: signer.sign(receiptHash),
    signingAlgorithm: PRIVILEGED_ACTION_RECEIPT_ALGORITHM,
  };
}

/**
 * Verifies the integrity and signature of a privileged action receipt.
 * Never throws: reports errors in the returned verification object.
 */
export function verifyPrivilegedReceipt(
  receipt: PrivilegedActionReceipt,
  integrity: PrivilegedReceiptIntegrity,
  signer: PrivilegedReceiptSigner,
): PrivilegedReceiptVerification {
  const errors: string[] = [];

  if (!receipt || typeof receipt !== "object") {
    return {
      valid: false,
      recomputedHash: "",
      errors: ["Receipt object is missing or malformed"],
    };
  }

  if (receipt.schema !== PRIVILEGED_ACTION_RECEIPT_SCHEMA) {
    errors.push(
      `Schema mismatch: expected '${PRIVILEGED_ACTION_RECEIPT_SCHEMA}', got '${receipt.schema}'`,
    );
  }

  if (
    receipt.status !== SensitiveActionStatus.SUCCEEDED &&
    receipt.status !== SensitiveActionStatus.FAILED
  ) {
    errors.push(
      `Receipt status must be a terminal sensitive action status, got '${String(receipt.status)}'`,
    );
  }

  if (
    typeof receipt.eventId !== "string" ||
    !receipt.eventId ||
    typeof receipt.sequence !== "string" ||
    !SEQUENCE_PATTERN.test(receipt.sequence) ||
    typeof receipt.eventHash !== "string" ||
    !HEX_64_PATTERN.test(receipt.eventHash)
  ) {
    errors.push("Receipt event identity or eventHash is malformed");
  } else if (
    receipt.receiptId !==
    deriveReceiptId(receipt.eventId, receipt.sequence, receipt.eventHash)
  ) {
    errors.push(
      "Receipt identifier does not match the committed event identity",
    );
  }

  if (
    receipt.previousHash !== null &&
    (typeof receipt.previousHash !== "string" ||
      !HEX_64_PATTERN.test(receipt.previousHash))
  ) {
    errors.push("Receipt previousHash is malformed");
  }

  if (!isIsoTimestamp(receipt.occurredAt)) {
    errors.push("Receipt occurredAt is not a canonical ISO timestamp");
  }
  if (!isIsoTimestamp(receipt.issuedAt)) {
    errors.push("Receipt issuedAt is not a canonical ISO timestamp");
  }

  let recomputedHash = "";
  try {
    recomputedHash = hashPrivilegedReceipt(receipt);
  } catch (err) {
    errors.push(`Canonical serialization error: ${(err as Error).message}`);
    return { valid: false, recomputedHash: "", errors };
  }

  if (!integrity || typeof integrity !== "object") {
    errors.push("Integrity block is missing or malformed");
    return { valid: false, recomputedHash, errors };
  }

  if (integrity.signingAlgorithm !== PRIVILEGED_ACTION_RECEIPT_ALGORITHM) {
    errors.push(
      `Unexpected signing algorithm: '${integrity.signingAlgorithm}', expected '${PRIVILEGED_ACTION_RECEIPT_ALGORITHM}'`,
    );
  }

  if (integrity.receiptHash !== recomputedHash) {
    errors.push(
      `Receipt hash mismatch: expected '${recomputedHash}', recorded '${integrity.receiptHash}'`,
    );
  }

  let signatureValid = false;
  if (
    typeof integrity.signature !== "string" ||
    !HEX_64_PATTERN.test(integrity.signature)
  ) {
    errors.push("Cryptographic signature is malformed");
  } else {
    try {
      signatureValid = signer.verify(recomputedHash, integrity.signature);
    } catch (err) {
      errors.push(`Signature verification error: ${(err as Error).message}`);
    }

    if (
      !signatureValid &&
      !errors.some((e) => e.includes("Signature verification error"))
    ) {
      errors.push("Cryptographic signature validation failed");
    }
  }

  return {
    valid: errors.length === 0,
    recomputedHash,
    errors,
  };
}

/**
 * Verifies both receipt integrity and that the receipt is bound to the stored
 * event (all action fields and hash-chain pointers match).
 */
export function verifyPrivilegedReceiptAgainstEvent(
  receipt: PrivilegedActionReceipt,
  event: SensitiveActionEvent,
  integrity: PrivilegedReceiptIntegrity,
  signer: PrivilegedReceiptSigner,
): PrivilegedReceiptVerification {
  const base = verifyPrivilegedReceipt(receipt, integrity, signer);
  const errors = [...base.errors];

  if (!event || typeof event !== "object") {
    errors.push("Stored sensitive action event is missing");
    return { ...base, valid: false, errors };
  }

  try {
    const expected = buildPrivilegedReceipt(
      event,
      isIsoTimestamp(receipt.issuedAt) ? new Date(receipt.issuedAt) : undefined,
    );
    if (receiptCanonicalBytes(expected) !== receiptCanonicalBytes(receipt)) {
      errors.push(
        "Receipt contents do not match the stored sensitive action event",
      );
    }
  } catch (err) {
    errors.push(
      `Stored event cannot reproduce the receipt: ${(err as Error).message}`,
    );
  }

  return {
    valid: errors.length === 0,
    recomputedHash: base.recomputedHash,
    errors,
  };
}
