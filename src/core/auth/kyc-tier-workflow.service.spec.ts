import {
  KycAuthorizationError,
  KycTierWorkflowService,
  KycWorkflowStateError,
  KycWorkflowValidationError,
} from "./kyc-tier-workflow.service";

describe("KycTierWorkflowService (#508)", () => {
  const user = { id: "user-1", role: "USER" as const };
  const officer = { id: "officer-1", role: "COMPLIANCE_OFFICER" as const };

  it("normal path: upgrades tier, detects re-attestation window & expiry, and restores on re-attestation", () => {
    const svc = new KycTierWorkflowService();
    const t0 = new Date("2026-01-01T00:00:00.000Z");

    const req = svc.requestTierUpgrade(user, {
      subjectId: "user-1",
      targetTier: 2,
      evidenceHash: "sha256:abcdef1234",
    }, t0);
    expect(req.status).toBe("PENDING_VERIFICATION");

    const approved = svc.completeVerification(officer, req.verificationId, { approve: true }, t0);
    expect(approved.status).toBe("ACTIVE");
    expect(svc.getSubjectState("user-1").currentTier).toBe(2);

    // 170 days later (within 14-day grace window of 180-day Tier 2 TTL)
    const inWindow = new Date(t0.getTime() + 170 * 24 * 60 * 60 * 1000);
    expect(svc.evaluateExpiryAndReattestation("user-1", inWindow).status).toBe("REATTESTATION_REQUIRED");

    // 181 days later -> expired and downgraded to 0
    const expiredAt = new Date(t0.getTime() + 181 * 24 * 60 * 60 * 1000);
    const expState = svc.evaluateExpiryAndReattestation("user-1", expiredAt);
    expect(expState.status).toBe("EXPIRED");
    expect(expState.currentTier).toBe(0);

    // Re-attestation restores Tier 2
    const restored = svc.reattest(user, { subjectId: "user-1", evidenceHash: "sha256:fresh9999" }, expiredAt);
    expect(restored.status).toBe("ACTIVE");
    expect(restored.currentTier).toBe(2);
  });

  it("failure path: rejects invalid inputs, invalid state transitions, and supports rollback", () => {
    const svc = new KycTierWorkflowService();
    expect(() =>
      svc.requestTierUpgrade(user, { subjectId: "user-1", targetTier: 9 as any, evidenceHash: "sha256:123456" }),
    ).toThrow(KycWorkflowValidationError);

    const req = svc.requestTierUpgrade(user, {
      subjectId: "user-1",
      targetTier: 1,
      evidenceHash: "sha256:abcdef1234",
    });
    svc.completeVerification(officer, req.verificationId, { approve: false, reason: "blurry_id" });

    expect(() =>
      svc.completeVerification(officer, req.verificationId, { approve: true }),
    ).toThrow(KycWorkflowStateError);

    const req2 = svc.requestTierUpgrade(user, {
      subjectId: "user-1",
      targetTier: 1,
      evidenceHash: "sha256:abcdef5678",
    });
    svc.completeVerification(officer, req2.verificationId, { approve: true });
    svc.rollbackUpgrade(officer, req2.verificationId, "post-approval audit hold");
    expect(svc.getSubjectState("user-1").currentTier).toBe(0);
  });

  it("retry path: idempotencyKey prevents duplicate requests/approvals and verifyWithRetry retries transient failures", async () => {
    const svc = new KycTierWorkflowService();
    const r1 = svc.requestTierUpgrade(user, {
      subjectId: "user-1",
      targetTier: 1,
      evidenceHash: "sha256:abcdef1234",
      idempotencyKey: "k-1",
    });
    const r2 = svc.requestTierUpgrade(user, {
      subjectId: "user-1",
      targetTier: 1,
      evidenceHash: "sha256:abcdef1234",
      idempotencyKey: "k-1",
    });
    expect(r2.verificationId).toBe(r1.verificationId);
    expect(r2.alreadyProcessed).toBe(true);

    let attempts = 0;
    const ok = await svc.verifyWithRetry(async () => {
      attempts += 1;
      if (attempts < 2) throw new Error("transient");
      return true;
    }, 3);
    expect(ok).toBe(true);
    expect(attempts).toBe(2);
  });

  it("authorization path: blocks unprivileged approvals and cross-user requests", () => {
    const svc = new KycTierWorkflowService();
    expect(() =>
      svc.requestTierUpgrade(user, { subjectId: "user-2", targetTier: 1, evidenceHash: "sha256:abcdef1234" }),
    ).toThrow(KycAuthorizationError);

    const req = svc.requestTierUpgrade(user, {
      subjectId: "user-1",
      targetTier: 1,
      evidenceHash: "sha256:abcdef1234",
    });
    expect(() =>
      svc.completeVerification(user, req.verificationId, { approve: true }),
    ).toThrow(KycAuthorizationError);
  });
});
