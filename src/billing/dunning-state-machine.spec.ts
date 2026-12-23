import {
  DunningAuthorizationError,
  DunningStateError,
  DunningStateMachineService,
  DunningValidationError,
} from "./dunning-state-machine";

describe("DunningStateMachineService & Proration (#506)", () => {
  const admin = { id: "admin-1", role: "BILLING_ADMIN" as const };
  const user = { id: "user-1", role: "USER" as const };

  const upgradeInput = {
    fromPlanId: "starter",
    toPlanId: "pro",
    fromPlanName: "Starter",
    toPlanName: "Pro",
    fromPriceCents: 1000,
    toPriceCents: 3000,
    cycleStart: new Date("2026-01-01T00:00:00.000Z"),
    cycleEnd: new Date("2026-01-31T00:00:00.000Z"),
    effectiveAt: new Date("2026-01-16T00:00:00.000Z"),
  };

  it("normal path: computes prorated upgrade invoice and transitions RETRY_SCHEDULED -> PAID on recovery", async () => {
    const svc = new DunningStateMachineService();
    const inv = svc.createProratedInvoice(admin, "acct-1", upgradeInput, { maxRetries: 3 });
    expect(inv.state).toBe("OPEN");
    expect(inv.amountCents).toBe(1000);

    const r1 = await svc.attemptCollection(admin, inv.invoiceId, async () => ({
      paid: false,
      retryable: true,
      errorMessage: "card_declined_transient",
    }));
    expect(r1.state).toBe("RETRY_SCHEDULED");
    expect(r1.attemptCount).toBe(1);
    expect(r1.nextRetryAt).not.toBeNull();

    const r2 = await svc.attemptCollection(admin, inv.invoiceId, async () => ({ paid: true }));
    expect(r2.state).toBe("PAID");
    expect(r2.paidAt).not.toBeNull();
  });

  it("failure path: non-retryable errors move to PAST_DUE, exhausted retries move to SUSPENDED, and invalid states throw", async () => {
    const svc = new DunningStateMachineService();
    const inv = svc.createProratedInvoice(admin, "acct-2", upgradeInput, { maxRetries: 2 });

    const r1 = await svc.attemptCollection(admin, inv.invoiceId, async () => ({ paid: false, retryable: true }));
    expect(r1.state).toBe("RETRY_SCHEDULED");
    const r2 = await svc.attemptCollection(admin, inv.invoiceId, async () => ({ paid: false, retryable: true }));
    expect(r2.state).toBe("SUSPENDED");

    await expect(
      svc.attemptCollection(admin, inv.invoiceId, async () => ({ paid: true })),
    ).rejects.toThrow(DunningStateError);

    const invNonRetry = svc.createProratedInvoice(admin, "acct-3", upgradeInput, { maxRetries: 3 });
    const rFail = await svc.attemptCollection(admin, invNonRetry.invoiceId, async () => ({
      paid: false,
      retryable: false,
      errorMessage: "fraud_block",
    }));
    expect(rFail.state).toBe("PAST_DUE");
    svc.voidInvoice(admin, invNonRetry.invoiceId, "customer cancelled");

    expect(() => svc.createProratedInvoice(admin, "", upgradeInput)).toThrow(DunningValidationError);
  });

  it("retry path: idempotencyKey prevents duplicate invoice creation and duplicate collection attempts", async () => {
    const svc = new DunningStateMachineService();
    const a = svc.createProratedInvoice(admin, "acct-1", upgradeInput, { idempotencyKey: "inv-1" });
    const b = svc.createProratedInvoice(admin, "acct-1", upgradeInput, { idempotencyKey: "inv-1" });
    expect(b.invoiceId).toBe(a.invoiceId);
    expect(b.alreadyProcessed).toBe(true);

    let calls = 0;
    const c1 = await svc.attemptCollection(
      admin,
      a.invoiceId,
      async () => {
        calls += 1;
        return { paid: true };
      },
      { idempotencyKey: "pay-1" },
    );
    const c2 = await svc.attemptCollection(
      admin,
      a.invoiceId,
      async () => {
        calls += 1;
        return { paid: true };
      },
      { idempotencyKey: "pay-1" },
    );
    expect(calls).toBe(1);
    expect(c1.state).toBe("PAID");
    expect(c2.alreadyProcessed).toBe(true);
  });

  it("authorization path: rejects unprivileged users", async () => {
    const svc = new DunningStateMachineService();
    expect(() => svc.createProratedInvoice(user, "acct-1", upgradeInput)).toThrow(DunningAuthorizationError);
    const inv = svc.createProratedInvoice(admin, "acct-1", upgradeInput);
    await expect(svc.attemptCollection(user, inv.invoiceId, async () => ({ paid: true }))).rejects.toThrow(
      DunningAuthorizationError,
    );
    expect(() => svc.voidInvoice(user, inv.invoiceId, "nope")).toThrow(DunningAuthorizationError);
  });
});
