import { createHmac, timingSafeEqual } from "crypto";
import {
  AuditActorType,
  SensitiveActionEvent,
  SensitiveActionStatus,
} from "../entities/sensitive-action-event.entity";
import { SensitiveAction, SensitiveActionScope } from "./sensitive-action.enum";
import {
  PrivilegedReceiptSigner,
  buildPrivilegedReceipt,
  signPrivilegedReceipt,
  verifyPrivilegedReceipt,
  verifyPrivilegedReceiptAgainstEvent,
} from "./privileged-action-receipt";

/** Signed audit receipts for admin configuration changes (#550). */

function hmacSigner(key: string): PrivilegedReceiptSigner {
  const digest = (payload: string) => createHmac("sha256", key).update(payload).digest();
  return {
    sign: (payload) => digest(payload).toString("hex"),
    verify: (payload, signature) => {
      try {
        return timingSafeEqual(digest(payload), Buffer.from(signature, "hex"));
      } catch {
        return false;
      }
    },
  };
}

function adminChange(
  sequence: string,
  eventHash: string,
  previousHash: string | null,
): SensitiveActionEvent {
  const event = new SensitiveActionEvent();
  event.id = `evt_admin_change_${sequence}`;
  event.sequence = sequence;
  event.action = SensitiveAction.EMERGENCY_PAUSE_TOGGLED;
  event.scope = SensitiveActionScope.PROTOCOL_CONFIG;
  event.actorId = "maintainer_7";
  event.actorType = AuditActorType.MAINTAINER;
  event.actorRole = "admin";
  event.resourceType = "pause-control";
  event.resourceId = "global";
  event.reason = "Pausing writes during incident review";
  event.status = SensitiveActionStatus.SUCCEEDED;
  event.eventHash = eventHash;
  event.previousHash = previousHash;
  event.occurredAt = new Date("2026-12-01T10:00:00.000Z");
  return event;
}

const HASH_1 = "a".repeat(64);
const HASH_2 = "b".repeat(64);

describe("signed receipts for admin configuration changes", () => {
  const signer = hmacSigner("synthetic-admin-receipt-key");

  it("issues a verifiable receipt for a protocol-config change", () => {
    const event = adminChange("1", HASH_1, null);
    const receipt = buildPrivilegedReceipt(event);
    const integrity = signPrivilegedReceipt(receipt, signer);

    expect(receipt.scope).toBe(SensitiveActionScope.PROTOCOL_CONFIG);
    expect(receipt.previousHash).toBeNull();
    expect(verifyPrivilegedReceipt(receipt, integrity, signer).valid).toBe(true);
    expect(verifyPrivilegedReceiptAgainstEvent(receipt, event, integrity, signer).valid).toBe(true);
  });

  it("links consecutive receipts through the audit hash chain", () => {
    const first = buildPrivilegedReceipt(adminChange("1", HASH_1, null));
    const second = buildPrivilegedReceipt(adminChange("2", HASH_2, HASH_1));

    expect(second.previousHash).toBe(first.eventHash);
    expect(second.receiptId).not.toBe(first.receiptId);
  });

  it("rejects a receipt verified with a different signing key", () => {
    const receipt = buildPrivilegedReceipt(adminChange("1", HASH_1, null));
    const integrity = signPrivilegedReceipt(receipt, signer);
    const result = verifyPrivilegedReceipt(receipt, integrity, hmacSigner("another-key"));

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Cryptographic signature validation failed");
  });

  it("rejects an edited reason even when the original signature is replayed", () => {
    const event = adminChange("1", HASH_1, null);
    const receipt = buildPrivilegedReceipt(event);
    const integrity = signPrivilegedReceipt(receipt, signer);
    const forged = { ...receipt, reason: "Routine maintenance" };

    const result = verifyPrivilegedReceipt(forged, integrity, signer);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.startsWith("Receipt hash mismatch"))).toBe(true);
  });

  it("will not issue a receipt for an admin change that is still pending", () => {
    const pending = adminChange("1", HASH_1, null);
    pending.status = "pending" as SensitiveActionStatus;
    expect(() => buildPrivilegedReceipt(pending)).toThrow(/non-terminal/);
  });
});
