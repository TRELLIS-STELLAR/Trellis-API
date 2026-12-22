import {
  DiscrepancyQuarantineService,
  DiscrepancyValidationError,
  QuarantineAuthorizationError,
  QuarantineStateError,
} from "./discrepancy-quarantine.service";

describe("DiscrepancyQuarantineService (#509)", () => {
  const operator = { id: "op-1", role: "RECONCILIATION_OPERATOR" as const };
  const user = { id: "user-1", role: "USER" as const };

  it("normal path: detects critical/missing discrepancies, auto-quarantines accounts, and releases on resolution", () => {
    const svc = new DiscrepancyQuarantineService();
    const report = svc.detectAndQuarantine(operator, [
      { accountId: "acct-ok", referenceId: "tx-1", expectedAmount: "10.0000000", observedAmount: "10.0000000" },
      { accountId: "acct-minor", referenceId: "tx-2", expectedAmount: "10.0000000", observedAmount: "9.5000000" },
      { accountId: "acct-bad", referenceId: "tx-3", expectedAmount: "100.0000000", observedAmount: "50.0000000" },
      { accountId: "acct-missing", referenceId: "tx-4", expectedAmount: "5.0000000", observedAmount: null },
    ], { quarantineThreshold: "1.0000000" });

    expect(report.checkedCount).toBe(4);
    expect(report.discrepancyCount).toBe(3);
    expect(report.quarantinedCount).toBe(2);
    expect(svc.isAccountQuarantined("acct-ok")).toBe(false);
    expect(svc.isAccountQuarantined("acct-minor")).toBe(false);
    expect(svc.isAccountQuarantined("acct-bad")).toBe(true);
    expect(svc.isAccountQuarantined("acct-missing")).toBe(true);

    const released = svc.releaseQuarantine(operator, report.quarantines[0].quarantineId, "manual ledger adjustment");
    expect(released.state).toBe("RELEASED");
    expect(svc.isAccountQuarantined("acct-bad")).toBe(false);
  });

  it("failure path: rejects invalid amounts and double-release", () => {
    const svc = new DiscrepancyQuarantineService();
    expect(() =>
      svc.detectAndQuarantine(operator, [
        { accountId: "acct-1", referenceId: "tx-1", expectedAmount: "-5", observedAmount: "0" },
      ]),
    ).toThrow(DiscrepancyValidationError);

    expect(() => svc.releaseQuarantine(operator, "missing-id", "n/a")).toThrow(QuarantineStateError);
  });

  it("retry path: idempotencyKey prevents duplicate quarantines and reconcileWithRetry retries transient fetches", async () => {
    const svc = new DiscrepancyQuarantineService();
    const entries = [{ accountId: "acct-1", referenceId: "tx-1", expectedAmount: "10", observedAmount: "0" }];

    const r1 = svc.detectAndQuarantine(operator, entries, { idempotencyKey: "run-1" });
    const r2 = svc.detectAndQuarantine(operator, entries, { idempotencyKey: "run-1" });
    expect(r1.quarantinedCount).toBe(1);
    expect(r2.alreadyProcessed).toBe(true);
    expect(r2.quarantines[0].quarantineId).toBe(r1.quarantines[0].quarantineId);

    let attempts = 0;
    const r3 = await svc.reconcileWithRetry(
      operator,
      async () => {
        attempts += 1;
        if (attempts < 2) throw new Error("horizon timeout");
        return entries;
      },
      { idempotencyKey: "run-2", maxAttempts: 3 },
    );
    expect(attempts).toBe(2);
    expect(r3.quarantinedCount).toBe(1);
  });

  it("authorization path: blocks unprivileged users from detection and quarantine release", () => {
    const svc = new DiscrepancyQuarantineService();
    expect(() => svc.detectAndQuarantine(user, [])).toThrow(QuarantineAuthorizationError);
    expect(() => svc.releaseQuarantine(user, "quar-1", "force")).toThrow(QuarantineAuthorizationError);
  });
});
