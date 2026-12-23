import {
  ActionRiskAuthorizationError,
  ActionRiskValidationError,
  ExplainableActionRiskService,
} from "./explainable-action-risk.service";

describe("ExplainableActionRiskService (#628)", () => {
  const user = { id: "user-1", role: "USER" as const };
  const officer = { id: "risk-1", role: "RISK_OFFICER" as const };

  it("normal path: produces ordered factor explanations, threshold violations, and override rollback", () => {
    const svc = new ExplainableActionRiskService();

    const low = svc.scoreAction(user, {
      subjectId: "user-1",
      amountToBaselineRatio: 1,
      recentActionBurstCount: 0,
      isNewDestination: false,
      recentAuthFailures: 0,
    });
    expect(low.level).toBe("LOW");
    expect(low.shouldBlock).toBe(false);
    expect(low.factors).toHaveLength(4);

    const high = svc.scoreAction(officer, {
      subjectId: "user-1",
      amountToBaselineRatio: 10,
      recentActionBurstCount: 8,
      isNewDestination: true,
      recentAuthFailures: 3,
    });
    expect(high.level).toBe("CRITICAL");
    expect(high.shouldBlock).toBe(true);
    expect(high.violations.length).toBeGreaterThanOrEqual(2);

    const ovr = svc.grantOverride(officer, "user-1", "verified treasury rebalance");
    const unblocked = svc.scoreAction(officer, {
      subjectId: "user-1",
      amountToBaselineRatio: 10,
      recentActionBurstCount: 8,
      isNewDestination: true,
      recentAuthFailures: 3,
    });
    expect(unblocked.shouldBlock).toBe(false);

    svc.rollbackOverride(officer, ovr.overrideId);
    const reblocked = svc.scoreAction(officer, {
      subjectId: "user-1",
      amountToBaselineRatio: 10,
      recentActionBurstCount: 8,
      isNewDestination: true,
      recentAuthFailures: 3,
    });
    expect(reblocked.shouldBlock).toBe(true);
  });

  it("failure path: rejects negative or non-finite signals", () => {
    const svc = new ExplainableActionRiskService();
    expect(() =>
      svc.scoreAction(user, {
        subjectId: "user-1",
        amountToBaselineRatio: -2,
        recentActionBurstCount: 0,
        isNewDestination: false,
        recentAuthFailures: 0,
      }),
    ).toThrow(ActionRiskValidationError);
  });

  it("retry path: deduplicates by idempotencyKey and retries transient signal fetch errors", async () => {
    const svc = new ExplainableActionRiskService();
    const s1 = svc.scoreAction(
      user,
      {
        subjectId: "user-1",
        amountToBaselineRatio: 2,
        recentActionBurstCount: 1,
        isNewDestination: true,
        recentAuthFailures: 0,
      },
      { idempotencyKey: "score-1" },
    );
    const s2 = svc.scoreAction(
      user,
      {
        subjectId: "user-1",
        amountToBaselineRatio: 2,
        recentActionBurstCount: 1,
        isNewDestination: true,
        recentAuthFailures: 0,
      },
      { idempotencyKey: "score-1" },
    );
    expect(s1.alreadyProcessed).toBe(false);
    expect(s2.alreadyProcessed).toBe(true);
    expect(s2.score).toBe(s1.score);

    let tries = 0;
    const fetched = await svc.scoreWithRetry(user, async () => {
      tries += 1;
      if (tries < 2) throw new Error("telemetry_timeout");
      return {
        subjectId: "user-1",
        amountToBaselineRatio: 1,
        recentActionBurstCount: 0,
        isNewDestination: false,
        recentAuthFailures: 0,
      };
    });
    expect(tries).toBe(2);
    expect(fetched.level).toBe("LOW");
  });

  it("authorization path: blocks cross-user scoring and unprivileged overrides", () => {
    const svc = new ExplainableActionRiskService();
    expect(() =>
      svc.scoreAction(user, {
        subjectId: "user-2",
        amountToBaselineRatio: 1,
        recentActionBurstCount: 0,
        isNewDestination: false,
        recentAuthFailures: 0,
      }),
    ).toThrow(ActionRiskAuthorizationError);

    expect(() => svc.grantOverride(user, "user-1", "self-override")).toThrow(
      ActionRiskAuthorizationError,
    );
  });
});
