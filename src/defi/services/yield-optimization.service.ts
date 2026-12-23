import { Injectable, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import {
  DeFiYieldStrategy,
  StrategyType,
} from "src/defi/entities/defi-yield-strategy.entity";
import { DeFiPosition } from "src/defi/entities/defi-position.entity";
import { ProtocolRegistry } from "src/defi/protocols/protocol-registry";
import type {
  CompoundingInputs,
  CompoundingPlan,
  CompoundingResult,
  CompoundingTransaction,
  CompoundingTriggerInput,
  CompoundingTriggerResult,
  OptimizationResult,
  RebalanceResult,
  YieldConstraints,
  YieldEconomics,
  YieldOpportunity,
} from "./yield-optimization.types";
import {
  calculateCompoundingPlan,
  calculateImpermanentLoss,
  evaluateCompoundingTrigger,
} from "./yield-math";
import { YieldDataService } from "./yield-data.service";
import { YieldRecommendationService } from "./yield-recommendation.service";

export type {
  AllocationResult,
  CompoundingCandidate,
  CompoundingInputs,
  CompoundingPlan,
  CompoundingResult,
  CompoundingSkipReason,
  CompoundingTransaction,
  CompoundingTriggerInput,
  CompoundingTriggerResult,
  OptimizationResult,
  ProtocolRiskMetricsInput,
  ProtocolYieldQuote,
  RebalanceResult,
  YieldConstraints,
  YieldEconomics,
  YieldOpportunity,
} from "./yield-optimization.types";

/**
 * Coordinates DeFi yield optimization by composing pure math (`yield-math.ts`),
 * repository/adapter data access (`YieldDataService`), and allocation/ranking
 * logic (`YieldRecommendationService`).
 */
@Injectable()
export class YieldOptimizationService {
  private readonly dataService: YieldDataService;
  private readonly recommendationService: YieldRecommendationService;

  constructor(
    @InjectRepository(DeFiYieldStrategy)
    strategyRepository: Repository<DeFiYieldStrategy>,
    @InjectRepository(DeFiPosition)
    positionRepository: Repository<DeFiPosition>,
    protocolRegistry: ProtocolRegistry,
    @Optional() dataService?: YieldDataService,
    @Optional() recommendationService?: YieldRecommendationService,
  ) {
    this.dataService =
      dataService ??
      new YieldDataService(
        strategyRepository,
        positionRepository,
        protocolRegistry,
      );
    this.recommendationService =
      recommendationService ?? new YieldRecommendationService();
  }

  /**
   * Impermanent loss of a 50/50 constant-product pool (`2 * sqrt(P) / (1 + P) - 1`).
   */
  calculateImpermanentLoss(priceRatio: number): number {
    return calculateImpermanentLoss(priceRatio);
  }

  /**
   * Gas-versus-reward compounding plan across candidate intervals.
   */
  calculateCompoundingPlan(inputs: CompoundingInputs): CompoundingPlan {
    return calculateCompoundingPlan(inputs);
  }

  /**
   * Evaluates whether an automated run should compound this strategy now.
   */
  evaluateCompoundingTrigger(
    input: CompoundingTriggerInput,
  ): CompoundingTriggerResult {
    return evaluateCompoundingTrigger(input);
  }

  /**
   * Finds and ranks highest risk-adjusted yield opportunities across protocols.
   */
  async findHighestYieldOpportunities(
    tokens: string[],
    chain: string = "ethereum",
    economics: YieldEconomics = {},
  ): Promise<Map<string, YieldOpportunity[]>> {
    const quotesByToken = await this.dataService.fetchTokenYieldQuotes(
      tokens,
      chain,
    );
    return this.recommendationService.rankYieldOpportunities(
      quotesByToken,
      economics,
    );
  }

  /**
   * Optimizes yield for a given capital allocation and strategy type.
   */
  async optimizeYieldAllocation(
    _userId: string,
    totalCapital: number,
    strategyType: StrategyType,
    constraints: YieldConstraints,
  ): Promise<OptimizationResult> {
    const economics: YieldEconomics = {
      positionValueUsd: constraints.positionValueUsd,
      gasCostPerCompoundUsd: constraints.gasCostPerCompoundUsd,
      annualVolatility: constraints.annualVolatility,
      priceRatio: constraints.priceRatio,
      maxImpermanentLossPerCompoundPercent:
        constraints.maxImpermanentLossPerCompoundPercent,
      minIntervalHours: constraints.minIntervalHours,
      maxIntervalHours: constraints.maxIntervalHours,
    };

    const opportunities = await this.findHighestYieldOpportunities(
      constraints.preferredTokens || ["USDC", "DAI", "USDT"],
      constraints.chain ?? "ethereum",
      economics,
    );

    return this.recommendationService.buildOptimizationResult(
      opportunities,
      totalCapital,
      strategyType,
      constraints,
    );
  }

  /**
   * Evaluates allocation drift for a stored strategy and recommends a
   * rebalance when drift exceeds the 5% threshold.
   */
  async rebalanceStrategy(strategyId: string): Promise<RebalanceResult> {
    const strategy = await this.dataService.getStrategyOrThrow(strategyId);
    const positions = await this.dataService.findStrategyPositions();

    const { currentAllocation, drift, needsRebalance } =
      this.recommendationService.evaluateDrift({
        strategyId,
        positions,
        targetAllocation: strategy.allocation_weights,
      });

    if (!needsRebalance) {
      return this.recommendationService.buildRebalanceResult({
        strategyId,
        currentAllocation,
        targetAllocation: strategy.allocation_weights,
        drift,
        needsRebalance: false,
      });
    }

    const opportunities = await this.findHighestYieldOpportunities(
      strategy.tokens,
    );

    return this.recommendationService.buildRebalanceResult({
      strategyId,
      currentAllocation,
      targetAllocation: strategy.allocation_weights,
      drift,
      needsRebalance: true,
      opportunities,
      currentValue: strategy.current_value,
      constraints: {
        maxRiskScore: strategy.max_risk_score,
        excludeProtocols: strategy.constraints?.excludeProtocols,
        preferredTokens: strategy.tokens,
      },
    });
  }

  /**
   * Compounding plan for a stored strategy, built from its own value and APY.
   */
  async getCompoundingPlan(
    strategyId: string,
    overrides: Partial<CompoundingInputs> = {},
  ): Promise<CompoundingPlan> {
    const strategy = await this.dataService.getStrategyOrThrow(strategyId);

    return calculateCompoundingPlan({
      ...overrides,
      apy: overrides.apy ?? (Number(strategy.current_apy) || 0),
      positionValueUsd:
        overrides.positionValueUsd ?? (Number(strategy.current_value) || 0),
    });
  }

  /**
   * Explicit user-initiated reward compounding.
   */
  async autoCompoundRewards(strategyId: string): Promise<CompoundingResult> {
    const strategy = await this.dataService.getStrategyOrThrow(strategyId);
    const positions = await this.dataService.findStrategyPositions();
    const { transactions } =
      await this.dataService.collectClaimableRewards(positions);

    return this.applyCompounding(strategyId, strategy, transactions);
  }

  /**
   * Interval- and gas-aware scheduled auto-compounding.
   */
  async runScheduledCompounding(
    strategyId: string,
    options: { force?: boolean; now?: Date } = {},
  ): Promise<CompoundingResult> {
    const strategy = await this.dataService.getStrategyOrThrow(strategyId);

    if (!strategy.auto_compound_enabled && !options.force) {
      return {
        strategyId,
        totalCompounded: 0,
        compoundingCount: 0,
        transactions: [],
        skipped: true,
        reason: "auto_compound_disabled",
      };
    }

    const positions = await this.dataService.findStrategyPositions();
    const { transactions, totalCompounded } =
      await this.dataService.collectClaimableRewards(positions);

    const plan = calculateCompoundingPlan({
      positionValueUsd: Number(strategy.current_value) || 0,
      apy: Number(strategy.current_apy) || 0,
    });

    const trigger = evaluateCompoundingTrigger({
      lastCompoundedAt: strategy.last_compounded_at,
      apy: Number(strategy.current_apy) || 0,
      positionValueUsd: Number(strategy.current_value) || 0,
      recommendedIntervalHours: plan.optimalIntervalHours,
      pendingRewardsUsd: totalCompounded,
      now: options.now,
    });

    if (!trigger.shouldCompound) {
      return {
        strategyId,
        totalCompounded: 0,
        compoundingCount: 0,
        transactions: [],
        skipped: true,
        reason: trigger.reason,
        trigger,
      };
    }

    const compounded = await this.applyCompounding(
      strategyId,
      strategy,
      transactions,
      options.now,
    );

    return {
      ...compounded,
      trigger,
    };
  }

  private async applyCompounding(
    strategyId: string,
    strategy: DeFiYieldStrategy,
    transactions: CompoundingTransaction[],
    now: Date = new Date(),
  ): Promise<CompoundingResult> {
    const totalCompounded = transactions.reduce((sum, tx) => sum + tx.value, 0);

    strategy.accumulated_yield =
      (strategy.accumulated_yield || 0) + totalCompounded;
    strategy.last_compounded_at = now;
    await this.dataService.saveStrategy(strategy);

    return {
      strategyId,
      totalCompounded,
      compoundingCount: transactions.length,
      transactions,
      skipped: false,
    };
  }
}
