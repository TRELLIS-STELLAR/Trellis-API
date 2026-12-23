import { Injectable } from "@nestjs/common";
import { StrategyType } from "src/defi/entities/defi-yield-strategy.entity";
import type {
  AllocationResult,
  OptimizationResult,
  PositionAllocationInput,
  ProtocolYieldQuote,
  RebalanceResult,
  YieldConstraints,
  YieldEconomics,
  YieldOpportunity,
} from "./yield-optimization.types";
import {
  calculateAllocationDrift,
  calculateCompoundingPlan,
  calculateCurrentAllocation,
  calculatePortfolioYieldSummary,
  calculateProtocolRiskScore,
  calculateRiskAdjustedYield,
} from "./yield-math";

export interface EvaluateRebalanceInput {
  strategyId: string;
  positions: readonly PositionAllocationInput[];
  targetAllocation: Record<string, number>;
  driftThreshold?: number;
}

/**
 * Pure recommendation and allocation engine for DeFi yield strategies.
 * Contains no database or external adapter I/O.
 */
@Injectable()
export class YieldRecommendationService {
  /**
   * Scores raw protocol quotes with risk, IL, gas drag, and compounding plans,
   * and sorts opportunities per token by descending risk-adjusted yield (`jpy`).
   *
   * Complexity: O(T * A * (S + log A)) time and O(T * A) space where T is
   * tokens, A is adapters per token, and S is compounding search steps.
   */
  rankYieldOpportunities(
    quotesByToken: Map<string, ProtocolYieldQuote[]>,
    economics: YieldEconomics = {},
  ): Map<string, YieldOpportunity[]> {
    const opportunities = new Map<string, YieldOpportunity[]>();

    for (const [token, quotes] of quotesByToken) {
      const ranked: YieldOpportunity[] = quotes.map((quote) => {
        const riskScore = calculateProtocolRiskScore(quote.metrics);
        const plan = calculateCompoundingPlan({ ...economics, apy: quote.apy });

        return {
          protocol: quote.protocol,
          token,
          apy: quote.apy,
          tvl: quote.metrics.tvl,
          riskScore,
          jpy: calculateRiskAdjustedYield(quote.apy, riskScore),
          impermanentLossPercent: plan.impermanentLossPercent,
          impermanentLossApy: plan.impermanentLossApy,
          gasDragApy: plan.gasDragApy,
          netApy: plan.netApy,
          optimalCompoundingIntervalHours: plan.optimalIntervalHours,
        };
      });

      ranked.sort((a, b) => b.jpy - a.jpy);
      opportunities.set(token, ranked);
    }

    return opportunities;
  }

  /**
   * Builds a full allocation recommendation and weighted yield summary for the
   * requested strategy type and constraints.
   *
   * Complexity: O(T * A) time and O(T * A) space.
   */
  buildOptimizationResult(
    opportunities: Map<string, YieldOpportunity[]>,
    totalCapital: number,
    strategyType: StrategyType,
    constraints: YieldConstraints,
  ): OptimizationResult {
    const allocations = this.allocateCapital(
      opportunities,
      totalCapital,
      strategyType,
      constraints,
    );
    const summary = calculatePortfolioYieldSummary(allocations);
    const representative = allocations[0];

    return {
      strategyType,
      totalCapital,
      expectedApy: summary.expectedApy,
      expectedYield: totalCapital * (summary.expectedApy / 100),
      netApy: summary.netApy,
      expectedNetYield: totalCapital * (summary.netApy / 100),
      estimatedImpermanentLossPercent: summary.impermanentLossPercent,
      impermanentLossApy: summary.impermanentLossApy,
      gasDragApy: summary.gasDragApy,
      recommendedCompoundingIntervalHours:
        representative?.optimalCompoundingIntervalHours ?? null,
      allocations,
      constraints,
    };
  }

  allocateCapital(
    opportunities: Map<string, YieldOpportunity[]>,
    totalCapital: number,
    strategyType: StrategyType,
    constraints: YieldConstraints,
  ): AllocationResult[] {
    switch (strategyType) {
      case StrategyType.HIGHEST_YIELD:
        return this.allocateForHighestYield(
          opportunities,
          totalCapital,
          constraints,
        );
      case StrategyType.STABLE_YIELD:
        return this.allocateForStableYield(opportunities, totalCapital);
      case StrategyType.RISK_ADJUSTED:
        return this.allocateForRiskAdjusted(
          opportunities,
          totalCapital,
          constraints,
        );
      case StrategyType.DIVERSIFIED:
        return this.allocateForDiversification(opportunities, totalCapital);
      default:
        throw new Error(`Unknown strategy type: ${String(strategyType)}`);
    }
  }

  /**
   * Evaluates current allocation drift against target weights.
   * Complexity: O(P + |target|) time and O(P) space.
   */
  evaluateDrift(params: EvaluateRebalanceInput): {
    currentAllocation: Record<string, number>;
    drift: number;
    needsRebalance: boolean;
  } {
    const currentAllocation = calculateCurrentAllocation(params.positions);
    const drift = calculateAllocationDrift(
      currentAllocation,
      params.targetAllocation,
    );
    const threshold = params.driftThreshold ?? 0.05;

    return {
      currentAllocation,
      drift,
      needsRebalance: drift > threshold,
    };
  }

  buildRebalanceResult(params: {
    strategyId: string;
    currentAllocation: Record<string, number>;
    targetAllocation: Record<string, number>;
    drift: number;
    needsRebalance: boolean;
    opportunities?: Map<string, YieldOpportunity[]>;
    currentValue?: number;
    constraints?: YieldConstraints;
  }): RebalanceResult {
    if (
      params.needsRebalance &&
      params.opportunities &&
      params.currentValue !== undefined
    ) {
      return {
        strategyId: params.strategyId,
        currentAllocation: params.currentAllocation,
        targetAllocation: params.targetAllocation,
        drift: params.drift,
        needsRebalance: true,
        suggestedAllocations: this.allocateForHighestYield(
          params.opportunities,
          params.currentValue,
          params.constraints ?? {},
        ),
      };
    }

    return {
      strategyId: params.strategyId,
      currentAllocation: params.currentAllocation,
      targetAllocation: params.targetAllocation,
      drift: params.drift,
      needsRebalance: params.needsRebalance,
    };
  }

  private allocateForHighestYield(
    opportunities: Map<string, YieldOpportunity[]>,
    totalCapital: number,
    constraints: YieldConstraints,
  ): AllocationResult[] {
    const allocations: AllocationResult[] = [];

    for (const [, opps] of opportunities) {
      if (opps.length === 0) continue;

      const topOpp = opps[0];
      if (
        constraints.maxRiskScore &&
        topOpp.riskScore > constraints.maxRiskScore
      ) {
        const safer = opps.find(
          (opp) => opp.riskScore <= (constraints.maxRiskScore as number),
        );
        if (safer) {
          allocations.push(this.createAllocation(safer, totalCapital * 0.1));
        }
      } else {
        allocations.push(this.createAllocation(topOpp, totalCapital * 0.1));
      }
    }

    return allocations;
  }

  private allocateForStableYield(
    opportunities: Map<string, YieldOpportunity[]>,
    totalCapital: number,
  ): AllocationResult[] {
    const allocations: AllocationResult[] = [];

    for (const [, opps] of opportunities) {
      const stable = opps.find((opp) => opp.riskScore < 40);
      if (stable) {
        allocations.push(this.createAllocation(stable, totalCapital * 0.1));
      }
    }

    return allocations;
  }

  private allocateForRiskAdjusted(
    opportunities: Map<string, YieldOpportunity[]>,
    totalCapital: number,
    constraints: YieldConstraints,
  ): AllocationResult[] {
    let totalJpy = 0;
    const candidates: Array<{ opp: YieldOpportunity; jpy: number }> = [];

    for (const [, opps] of opportunities) {
      for (const opp of opps) {
        if (
          constraints.maxRiskScore &&
          opp.riskScore > constraints.maxRiskScore
        ) {
          continue;
        }
        candidates.push({ opp, jpy: opp.jpy });
        totalJpy += opp.jpy;
      }
    }

    return candidates.map((candidate) =>
      this.createAllocation(
        candidate.opp,
        totalJpy > 0 ? (candidate.jpy / totalJpy) * totalCapital : 0,
      ),
    );
  }

  private allocateForDiversification(
    opportunities: Map<string, YieldOpportunity[]>,
    totalCapital: number,
  ): AllocationResult[] {
    const allocations: AllocationResult[] = [];
    const tokenCount = opportunities.size;
    if (tokenCount === 0) return allocations;

    const perTokenCapital = totalCapital / tokenCount;
    for (const [, opps] of opportunities) {
      if (opps.length > 0) {
        allocations.push(this.createAllocation(opps[0], perTokenCapital));
      }
    }

    return allocations;
  }

  private createAllocation(
    opportunity: YieldOpportunity,
    amount: number,
  ): AllocationResult {
    return {
      impermanentLossPercent: opportunity.impermanentLossPercent ?? 0,
      impermanentLossApy: opportunity.impermanentLossApy ?? 0,
      gasDragApy: opportunity.gasDragApy ?? 0,
      netApy: opportunity.netApy ?? opportunity.apy,
      optimalCompoundingIntervalHours:
        opportunity.optimalCompoundingIntervalHours ?? null,
      protocol: opportunity.protocol,
      token: opportunity.token,
      allocation: amount,
      expectedApy: opportunity.apy,
    };
  }
}
