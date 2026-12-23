import { BadRequestException, ForbiddenException } from "../common/errors/app.exception";
import { Role } from "../common/guard/roles.enum";
import { YieldPositionHealthMonitor } from "./yield-health-monitor";

describe("YieldPositionHealthMonitor (#512)", () => {
  const monitor = new YieldPositionHealthMonitor();

  it("triggers CRITICAL alert when health factor drops <= 1.0 and retries transient dispatch failure", () => {
    let calls = 0;
    const sent: unknown[] = [];
    const res = monitor.evaluateAndDispatch(
      [Role.ADMIN],
      { positionId: "pos-1", collateralUsd: 1000, debtUsd: 900, liquidationThreshold: 0.8 },
      (alert) => {
        calls += 1;
        if (calls === 1) throw new Error("Webhook timeout");
        sent.push(alert);
      },
      { maxAttempts: 2 },
    );

    expect(res.alert?.severity).toBe("CRITICAL");
    expect(res.attempts).toBe(2);
    expect(sent).toHaveLength(1);
  });

  it("handles zero-debt healthy positions, invalid inputs, and unauthorized callers", () => {
    const healthy = monitor.evaluateAndDispatch(
      [Role.ADMIN],
      { positionId: "pos-2", collateralUsd: 500, debtUsd: 0, liquidationThreshold: 0.8 },
      () => {},
    );
    expect(healthy.alert).toBeNull();

    expect(() =>
      monitor.evaluateAndDispatch(
        [Role.ADMIN],
        { positionId: "pos-bad", collateralUsd: -1, debtUsd: 100, liquidationThreshold: 0.8 },
        () => {},
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      monitor.evaluateAndDispatch(
        [Role.USER],
        { positionId: "pos-1", collateralUsd: 1000, debtUsd: 900, liquidationThreshold: 0.8 },
        () => {},
      ),
    ).toThrow(ForbiddenException);
  });
});
