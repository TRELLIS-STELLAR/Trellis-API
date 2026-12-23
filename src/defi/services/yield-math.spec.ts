import {
  calculateAllocationDrift,
  calculateCompoundingPlan,
  calculateCurrentAllocation,
  calculateExpectedAPY,
  calculateImpermanentLoss,
  calculatePortfolioYieldSummary,
  calculateProtocolRiskScore,
  calculateRiskAdjustedYield,
  calculateWeightedAverage,
  evaluateCompoundingTrigger,
  round,
} from "./yield-math";
import type { AllocationResult } from "./yield-optimization.types";

function makeAllocation(
  overrides: Partial<AllocationResult> = {},
): AllocationResult {
  return {
    protocol: "aave",
    token: "USDC",
    allocation: 10_000,
    expectedApy: 8,
    impermanentLossPercent: -0.2,
    impermanentLossApy: -2.4,
    gasDragApy: 0.6,
    netApy: 5,
    optimalCompoundingIntervalHours: 720,
    ...overrides,
  };
}

describe("yield-math", () => {
  describe("round", () => {
    it("rounds to 2 decimals by default and supports custom precision", () => {
      expect(round(1.236)).toBe(1.24);
      expect(round(1.234)).toBe(1.23);
      expect(round(-0.2239123, 4)).toBe(-0.2239);
      expect(round(42.5, 0)).toBe(43);
    });
  });

  describe("calculateImpermanentLoss", () => {
    it("returns 0 when the price ratio is unchanged (P = 1)", () => {
      expect(calculateImpermanentLoss(1)).toBe(0);
    });

    it("matches the constant-product formula 2*sqrt(P)/(1+P) - 1", () => {
      expect(calculateImpermanentLoss(4)).toBeCloseTo(-0.2, 12);
      expect(calculateImpermanentLoss(0.25)).toBeCloseTo(-0.2, 12);
      expect(calculateImpermanentLoss(2.25)).toBeCloseTo(-0.0769230769, 9);
      expect(calculateImpermanentLoss(10)).toBeCloseTo(-0.4250404254, 9);
      expect(calculateImpermanentLoss(100)).toBeCloseTo(-0.801980198, 9);
    });

    it("returns -1 at P = 0 and approaches -1 as P -> infinity", () => {
      expect(calculateImpermanentLoss(0)).toBe(-1);
      expect(calculateImpermanentLoss(1e12)).toBeCloseTo(-1, 5);
    });

    it("worsens monotonically as price diverges from 1", () => {
      const losses = [1.25, 1.5, 2, 4, 8, 16].map(calculateImpermanentLoss);
      for (let i = 1; i < losses.length; i++) {
        expect(losses[i]).toBeLessThan(losses[i - 1]);
      }
    });

    it("guards against NaN, Infinity, and negative price ratios", () => {
      expect(calculateImpermanentLoss(Number.NaN)).toBe(0);
      expect(calculateImpermanentLoss(Number.POSITIVE_INFINITY)).toBe(0);
      expect(calculateImpermanentLoss(-4)).toBe(0);
    });
  });

  describe("calculateCompoundingPlan", () => {
    it("computes the break-even interval where rewards cover gas", () => {
      const plan = calculateCompoundingPlan({
        positionValueUsd: 10_000,
        apy: 8,
        gasCostPerCompoundUsd: 5,
      });

      expect(plan.breakEvenIntervalHours).toBeCloseTo(54.75, 1);
      expect(plan.optimalIntervalHours).toBe(720);
      expect(plan.profitable).toBe(true);
      expect(plan.netApy).toBeCloseTo(
        plan.grossApy + plan.impermanentLossApy - plan.gasDragApy,
        2,
      );
    });

    it("shortens the interval when the per-compound IL cap binds", () => {
      const plan = calculateCompoundingPlan({
        positionValueUsd: 10_000,
        apy: 8,
        gasCostPerCompoundUsd: 5,
        maxImpermanentLossPerCompoundPercent: 0.05,
      });

      expect(plan.optimalIntervalHours).toBeLessThan(720);
      expect(plan.optimalIntervalHours).toBeGreaterThan(
        plan.breakEvenIntervalHours as number,
      );
    });

    it("returns null break-even and unprofitable when APY is 0", () => {
      const plan = calculateCompoundingPlan({
        positionValueUsd: 10_000,
        apy: 0,
      });

      expect(plan.breakEvenIntervalHours).toBeNull();
      expect(plan.netApy).toBeLessThan(0);
      expect(plan.profitable).toBe(false);
    });

    it("uses an observed price ratio instead of the volatility model", () => {
      const plan = calculateCompoundingPlan({
        positionValueUsd: 10_000,
        apy: 8,
        gasCostPerCompoundUsd: 5,
        priceRatio: 4,
      });

      expect(plan.impermanentLossPercent).toBeCloseTo(-20, 6);
      expect(plan.profitable).toBe(false);
    });

    it("flags positions too small for rewards to cover gas", () => {
      const plan = calculateCompoundingPlan({
        positionValueUsd: 200,
        apy: 8,
        gasCostPerCompoundUsd: 5,
      });

      expect(plan.breakEvenIntervalHours).toBeGreaterThan(720);
      expect(plan.netApy).toBeLessThan(0);
      expect(plan.profitable).toBe(false);
    });
  });

  describe("evaluateCompoundingTrigger", () => {
    const now = new Date("2026-01-10T00:00:00.000Z");

    it("returns ready when interval elapsed and rewards cover gas", () => {
      const result = evaluateCompoundingTrigger({
        lastCompoundedAt: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
        apy: 8,
        positionValueUsd: 10_000,
        pendingRewardsUsd: 120,
        gasCostPerCompoundUsd: 5,
        recommendedIntervalHours: 24,
        now,
      });

      expect(result.shouldCompound).toBe(true);
      expect(result.reason).toBe("ready");
      expect(result.elapsedHours).toBe(168);
    });

    it("skips when no position is held", () => {
      const result = evaluateCompoundingTrigger({
        lastCompoundedAt: null,
        apy: 8,
        positionValueUsd: 0,
        pendingRewardsUsd: 100,
        now,
      });

      expect(result.shouldCompound).toBe(false);
      expect(result.reason).toBe("no_position");
      expect(result.elapsedHours).toBeNull();
    });

    it("skips when interval has not elapsed and reports nextEligibleAt", () => {
      const result = evaluateCompoundingTrigger({
        lastCompoundedAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
        apy: 8,
        positionValueUsd: 10_000,
        pendingRewardsUsd: 120,
        recommendedIntervalHours: 24,
        now,
      });

      expect(result.shouldCompound).toBe(false);
      expect(result.reason).toBe("interval_not_elapsed");
      expect(result.nextEligibleAt).toEqual(
        new Date(now.getTime() + 22 * 60 * 60 * 1000),
      );
    });

    it("skips when pending rewards are below gas cost", () => {
      const result = evaluateCompoundingTrigger({
        lastCompoundedAt: new Date(now.getTime() - 48 * 60 * 60 * 1000),
        apy: 8,
        positionValueUsd: 10_000,
        pendingRewardsUsd: 1.5,
        gasCostPerCompoundUsd: 5,
        recommendedIntervalHours: 24,
        now,
      });

      expect(result.shouldCompound).toBe(false);
      expect(result.reason).toBe("rewards_below_gas");
    });

    it("is ready on a first compound when lastCompoundedAt is null", () => {
      const result = evaluateCompoundingTrigger({
        lastCompoundedAt: null,
        apy: 8,
        positionValueUsd: 10_000,
        pendingRewardsUsd: 25,
        gasCostPerCompoundUsd: 5,
        now,
      });

      expect(result.shouldCompound).toBe(true);
      expect(result.reason).toBe("ready");
      expect(result.nextEligibleAt).toBeNull();
    });
  });

  describe("calculateProtocolRiskScore and calculateRiskAdjustedYield", () => {
    const fixedNow = new Date("2026-06-01T00:00:00.000Z").getTime();

    it("scores mature, high-TVL, audited, insured protocols lowest", () => {
      const score = calculateProtocolRiskScore(
        {
          tvl: 5_000_000_000,
          launchDate: "2020-01-01T00:00:00.000Z",
          audits: ["Trail of Bits", "OpenZeppelin", "Sigma", "Certora"],
          insurance: true,
        },
        fixedNow,
      );

      expect(score).toBe(-10);
      expect(calculateRiskAdjustedYield(8, score)).toBeCloseTo(9, 6);
    });

    it("penalizes low TVL, young age, missing audits, and no insurance", () => {
      const score = calculateProtocolRiskScore(
        {
          tvl: 1_000_000,
          launchDate: "2026-04-01T00:00:00.000Z",
          audits: [],
          insurance: false,
        },
        fixedNow,
      );

      expect(score).toBe(95);
      expect(calculateRiskAdjustedYield(12, score)).toBeCloseTo(2.5, 6);
    });
  });

  describe("APY, weighted average, and portfolio yield summary", () => {
    it("computes allocation-weighted APY and weighted metric means", () => {
      const allocations = [
        makeAllocation({
          allocation: 30_000,
          expectedApy: 10,
          netApy: 7,
          gasDragApy: 0.5,
        }),
        makeAllocation({
          protocol: "compound",
          allocation: 10_000,
          expectedApy: 6,
          netApy: 3,
          gasDragApy: 1.5,
        }),
      ];

      expect(calculateExpectedAPY(allocations)).toBeCloseTo(9, 6);
      expect(calculateWeightedAverage(allocations, "netApy", 0)).toBeCloseTo(
        6,
        4,
      );
      expect(
        calculateWeightedAverage(allocations, "gasDragApy", 0),
      ).toBeCloseTo(0.75, 4);

      const summary = calculatePortfolioYieldSummary(allocations);
      expect(summary.expectedApy).toBeCloseTo(9, 6);
      expect(summary.netApy).toBeCloseTo(6, 4);
      expect(summary.gasDragApy).toBeCloseTo(0.75, 4);
    });

    it("handles empty or zero-capital allocations safely without NaN", () => {
      expect(calculateExpectedAPY([])).toBe(0);
      expect(calculateWeightedAverage([], "netApy", 4.2)).toBe(4.2);
      expect(calculatePortfolioYieldSummary([])).toEqual({
        expectedApy: 0,
        netApy: 0,
        impermanentLossPercent: 0,
        impermanentLossApy: 0,
        gasDragApy: 0,
      });
    });
  });

  describe("calculateCurrentAllocation and calculateAllocationDrift", () => {
    it("aggregates positions by protocol:token and computes L1 drift", () => {
      const current = calculateCurrentAllocation([
        { protocol: "aave", token_symbol: "USDC", current_amount: 400 },
        { protocol: "aave", token_symbol: "USDC", current_amount: 200 },
        { protocol: "compound", token_symbol: "DAI", current_amount: 400 },
      ]);

      expect(current).toEqual({
        "aave:USDC": 600,
        "compound:DAI": 400,
      });

      expect(
        calculateAllocationDrift(current, {
          "aave:USDC": 500,
          "compound:DAI": 500,
        }),
      ).toBeCloseTo(0.2, 6);
    });

    it("includes current-only keys and handles empty target safely", () => {
      expect(
        calculateAllocationDrift({ "aave:USDC": 100 }, { "compound:DAI": 100 }),
      ).toBeCloseTo(2, 6);
      expect(calculateAllocationDrift({ "aave:USDC": 50 }, {})).toBe(50);
    });
  });
});
