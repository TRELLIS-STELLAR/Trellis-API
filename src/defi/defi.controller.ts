import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  BadRequestException,
} from "@nestjs/common";
import { PositionTrackingService } from "./services/position-tracking.service";
import { YieldOptimizationService } from "./services/yield-optimization.service";
import {
  RiskAssessmentService,
  StressScenario,
} from "./services/risk-assessment.service";
import { TransactionOptimizationService } from "./services/transaction-optimization.service";
import { StakingService } from "./services/staking.service";
import { PositionStatus } from "./entities/defi-position.entity";
import { StrategyType } from "./entities/defi-yield-strategy.entity";
import {
  CreateDeFiPositionDto,
  UpdateDeFiPositionDto,
  CreateDeFiTransactionDto,
  ExecuteTransactionDto,
  ClaimRewardsDto,
  WithdrawDeFiPositionDto,
  EmergencyExitDto,
  DeFiPortfolioSummaryDto,
} from "./dto/defi.dto";
import {
  CreateYieldStrategyDto,
  UpdateYieldStrategyDto,
  RebalanceStrategyDto,
  CompoundRewardsDto,
  CompoundingPlanDto,
  TriggerAutoCompoundDto,
} from "./dto/yield-strategy.dto";
import { StakeDto, UnstakeDto, AutoCompoundConfigDto } from "./dto/staking.dto";
import { JwtAuthGuard } from "src/core/auth/jwt.guard";
import { User } from "src/core/user/entities/user.entity";
import { CurrentUser } from "src/core/auth/decorators";
import {
  ProtocolRegistry,
  ProtocolAdapterMetadata,
} from "./protocols/protocol-registry";
import { CacheService } from "../common/cache/cache.service";
import {
  DEFAULT_YIELD_CHAIN,
  DEFAULT_YIELD_TOKENS,
  MARKET_DATA_CACHE_TTL_SECONDS,
  YIELD_OPPORTUNITY_CACHE_NAMESPACE,
  yieldOpportunityCacheArgs,
} from "../common/cache/market-cache.constants";
import type { YieldOpportunity } from "./services/yield-optimization.service";

@Controller("defi")
@UseGuards(JwtAuthGuard)
export class DeFiController {
  constructor(
    private positionTrackingService: PositionTrackingService,
    private yieldOptimizationService: YieldOptimizationService,
    private riskAssessmentService: RiskAssessmentService,
    private transactionOptimizationService: TransactionOptimizationService,
    private protocolRegistry: ProtocolRegistry,
    private stakingService: StakingService,
    private cache: CacheService,
  ) {}

  // ==================== Protocols ====================

  @Get("protocols")
  getAvailableProtocols(): ProtocolAdapterMetadata[] {
    return this.protocolRegistry.getAllAdapters().map((adapter) => ({
      name: adapter.name,
      supportedChains: adapter.supportedChains,
      capabilities: [
        ...(typeof adapter.borrow === "function" ? ["borrow"] : []),
        ...(typeof adapter.stake === "function" ? ["stake"] : []),
        ...(typeof adapter.getSwapRoute === "function" ? ["swap"] : []),
      ],
    }));
  }

  // ==================== Portfolio Management ====================

  @Get("portfolio/summary")
  async getPortfolioSummary(
    @CurrentUser() user: User,
  ): Promise<DeFiPortfolioSummaryDto> {
    const analytics = await this.positionTrackingService.getPortfolioAnalytics(
      user.id,
    );

    return {
      total_positions: analytics.totalPositions,
      total_value: analytics.totalValue,
      total_collateral: analytics.totalCollateral,
      total_borrowed: analytics.totalBorrowed,
      net_value: analytics.netValue,
      average_apy: analytics.averageAPY,
      accumulated_yield: analytics.totalYield,
      total_unclaimed_rewards: analytics.unclaimedRewards,
      liquidation_risks: analytics.liquidationRisks,
      health_factor: analytics.healthFactor,
      positions_by_protocol: analytics.positionsByProtocol,
      positions_by_type: analytics.positionsByType,
      risk_score: 0, // Placeholder; would be calculated based on positions
    };
  }

  @Get("portfolio/analytics")
  async getPortfolioAnalytics(@CurrentUser() user: User) {
    return this.positionTrackingService.getPortfolioAnalytics(user.id);
  }

  @Get("portfolio/at-risk")
  async getPositionsAtRisk(@CurrentUser() user: User) {
    return this.positionTrackingService.getPositionsAtRisk(user.id);
  }

  @Get("portfolio/risk-monitoring")
  async monitorRisks(@CurrentUser() user: User) {
    return this.riskAssessmentService.monitorAllPositions(user.id);
  }

  // ==================== Positions ====================

  @Get("positions")
  async getPositions(
    @CurrentUser() user: User,
    @Query("protocol") protocol?: string,
    @Query("status") status?: PositionStatus,
  ) {
    return this.positionTrackingService.getUserPositions(user.id, {
      protocol,
      status,
    });
  }

  @Get("positions/:positionId")
  async getPosition(@Param("positionId") positionId: string) {
    return this.positionTrackingService.getPositionPerformance(positionId, 30);
  }

  @Post("positions")
  @HttpCode(HttpStatus.CREATED)
  async createPosition(
    @CurrentUser() user: User,
    @Body() dto: CreateDeFiPositionDto,
  ) {
    return this.positionTrackingService.trackPosition(user.id, dto);
  }

  @Put("positions/:positionId")
  async updatePosition(
    @Param("positionId") _positionId: string,
    @Body() _dto: UpdateDeFiPositionDto,
  ) {
    // Implementation would update position settings
    return { success: true, message: "Position updated" };
  }

  @Post("positions/:positionId/sync")
  async syncPositionWithChain(@Param("positionId") positionId: string) {
    return this.positionTrackingService.syncPositionWithChain(positionId);
  }

  @Delete("positions/:positionId/close")
  async closePosition(
    @Param("positionId") positionId: string,
    @Query("final_amount") finalAmount?: number,
  ) {
    return this.positionTrackingService.closePosition(positionId, finalAmount);
  }

  // ==================== Risk Assessment ====================

  @Get("risk/position/:positionId")
  async assessPositionRisk(@Param("positionId") positionId: string) {
    return this.riskAssessmentService.assessPositionRisk(positionId);
  }

  @Post("risk/stress-test/:positionId")
  async stressTestPosition(
    @Param("positionId") positionId: string,
    @Body("scenarios") scenarios: StressScenario[],
  ) {
    return this.riskAssessmentService.stressTestPosition(positionId, scenarios);
  }

  // ==================== Transactions ====================

  @Post("transactions")
  @HttpCode(HttpStatus.CREATED)
  async createTransaction(
    @CurrentUser() _user: User,
    @Body() dto: CreateDeFiTransactionDto,
  ) {
    return this.positionTrackingService.recordTransaction(dto.position_id, dto);
  }

  @Post("transactions/:transactionId/simulate")
  async simulateTransaction(@Param("transactionId") transactionId: string) {
    return this.transactionOptimizationService.simulateTransaction(
      transactionId,
    );
  }

  @Post("transactions/:transactionId/optimize-gas")
  async optimizeGas(
    @Param("transactionId") transactionId: string,
    @Query("priority")
    priority: "LOW" | "STANDARD" | "FAST" | "URGENT" = "STANDARD",
  ) {
    return this.transactionOptimizationService.estimateAndOptimizeGas(
      transactionId,
      priority,
    );
  }

  @Post("transactions/:transactionId/execute")
  async executeTransaction(
    @Param("transactionId") transactionId: string,
    @Body() dto: ExecuteTransactionDto,
  ) {
    return this.positionTrackingService.executeTransaction(
      transactionId,
      dto.transaction_id,
    );
  }

  @Post("transactions/bundle")
  async bundleTransactions(@Body("transaction_ids") transactionIds: string[]) {
    if (!transactionIds || transactionIds.length === 0) {
      throw new BadRequestException("No transaction IDs provided");
    }
    return this.transactionOptimizationService.bundleTransactions(
      transactionIds,
    );
  }

  @Get("transactions/batch/optimize")
  async optimizeBatchTransactions(@CurrentUser() user: User) {
    return this.transactionOptimizationService.optimizeBatchTransactions(
      user.id,
    );
  }

  // ==================== Rewards & Yield ====================

  @Post("rewards/claim")
  @HttpCode(HttpStatus.OK)
  async claimRewards(@CurrentUser() _user: User, @Body() dto: ClaimRewardsDto) {
    return this.positionTrackingService.claimYield(dto.position_id, []);
  }

  @Post("positions/:positionId/claim-rewards")
  async claimPositionRewards(@Param("positionId") _positionId: string) {
    // Would fetch unclaimed yields and claim them
    return { success: true, message: "Rewards claimed" };
  }

  // ==================== Yield Strategies ====================

  @Get("strategies")
  async getStrategies(@CurrentUser() _user: User) {
    // Implementation would fetch user's strategies
    return [];
  }

  @Post("strategies")
  @HttpCode(HttpStatus.CREATED)
  async createStrategy(
    @CurrentUser() user: User,
    @Body() dto: CreateYieldStrategyDto,
  ) {
    return this.yieldOptimizationService.optimizeYieldAllocation(
      user.id,
      dto.total_allocation,
      dto.strategy_type,
      {
        maxRiskScore: dto.max_risk_score,
        preferredTokens: dto.tokens,
      },
    );
  }

  @Get("strategies/:strategyId")
  async getStrategy(@Param("strategyId") _strategyId: string) {
    // Would fetch specific strategy
    return {};
  }

  @Put("strategies/:strategyId")
  async updateStrategy(
    @Param("strategyId") _strategyId: string,
    @Body() _dto: UpdateYieldStrategyDto,
  ) {
    return { success: true, message: "Strategy updated" };
  }

  @Post("strategies/:strategyId/rebalance")
  async rebalanceStrategy(
    @Param("strategyId") strategyId: string,
    @Body() _dto: RebalanceStrategyDto,
  ) {
    return this.yieldOptimizationService.rebalanceStrategy(strategyId);
  }

  @Post("strategies/:strategyId/compound")
  async compoundStrategy(
    @Param("strategyId") strategyId: string,
    @Body() _dto: CompoundRewardsDto,
  ) {
    return this.yieldOptimizationService.autoCompoundRewards(strategyId);
  }

  @Post("strategies/:strategyId/compounding-plan")
  async getCompoundingPlan(
    @Param("strategyId") strategyId: string,
    @Body() dto: CompoundingPlanDto,
  ) {
    return this.yieldOptimizationService.getCompoundingPlan(strategyId, {
      positionValueUsd: dto.position_value_usd,
      apy: dto.apy,
      gasCostPerCompoundUsd: dto.gas_cost_per_compound_usd,
      annualVolatility: dto.annual_volatility,
      priceRatio: dto.price_ratio,
      maxImpermanentLossPerCompoundPercent:
        dto.max_impermanent_loss_per_compound_percent,
      minIntervalHours: dto.min_interval_hours,
      maxIntervalHours: dto.max_interval_hours,
    });
  }

  /**
   * Automated compounding: runs the interval trigger and only compounds when
   * the interval has elapsed and the rewards cover the gas.
   */
  @Post("strategies/:strategyId/auto-compound")
  async autoCompoundStrategy(
    @Param("strategyId") strategyId: string,
    @Body() dto: TriggerAutoCompoundDto,
  ) {
    return this.yieldOptimizationService.runScheduledCompounding(strategyId, {
      force: dto.force,
    });
  }

  @Get("strategies/:strategyId/performance")
  async getStrategyPerformance(
    @Param("strategyId") _strategyId: string,
    @Query("days") _days: number = 30,
  ) {
    // Would fetch and calculate performance metrics
    return {};
  }

  @Delete("strategies/:strategyId")
  async deleteStrategy(@Param("strategyId") _strategyId: string) {
    return { success: true, message: "Strategy deleted" };
  }

  // ==================== Yield Opportunities ====================

  @Get("opportunities")
  async getYieldOpportunities(
    @Query("tokens") tokens: string,
    @Query("chain") chain: string = DEFAULT_YIELD_CHAIN,
  ) {
    const tokenList = tokens
      ? tokens
          .split(",")
          .map((token) => token.trim())
          .filter(Boolean)
      : [...DEFAULT_YIELD_TOKENS];
    const cacheArgs = yieldOpportunityCacheArgs(chain, tokenList);
    const cached = await this.cache.get<Record<string, YieldOpportunity[]>>(
      YIELD_OPPORTUNITY_CACHE_NAMESPACE,
      ...cacheArgs,
    );
    if (cached !== null) return cached;

    const opportunities =
      await this.yieldOptimizationService.findHighestYieldOpportunities(
        [...new Set(tokenList.map((token) => token.toUpperCase()))],
        cacheArgs[0],
      );
    const response = Object.fromEntries(opportunities);
    await this.cache.set(
      YIELD_OPPORTUNITY_CACHE_NAMESPACE,
      response,
      cacheArgs,
      MARKET_DATA_CACHE_TTL_SECONDS,
    );
    return response;
  }

  @Post("opportunities/optimize")
  async optimizeYieldAllocation(
    @CurrentUser() user: User,
    @Query("capital") capital: number,
    @Query("strategy") strategy: StrategyType,
    @Body("tokens") tokens: string[],
  ) {
    if (!capital || capital <= 0) {
      throw new BadRequestException("Valid capital amount required");
    }

    return this.yieldOptimizationService.optimizeYieldAllocation(
      user.id,
      capital,
      strategy,
      {
        preferredTokens: tokens,
      },
    );
  }

  // ==================== Withdrawals & Emergency ====================

  @Post("positions/:positionId/withdraw")
  async withdrawFromPosition(
    @Param("positionId") _positionId: string,
    @Body() _dto: WithdrawDeFiPositionDto,
  ) {
    return { success: true, message: "Withdrawal initiated" };
  }

  @Post("positions/:positionId/emergency-exit")
  async emergencyExit(
    @Param("positionId") _positionId: string,
    @Body() dto: EmergencyExitDto,
  ) {
    return this.transactionOptimizationService.optimizeEmergencyExit(
      dto.position_id,
    );
  }

  // ==================== Health & Monitoring ====================

  @Get("health/check")
  async healthCheck(@CurrentUser() user: User) {
    const analytics = await this.positionTrackingService.getPortfolioAnalytics(
      user.id,
    );
    const riskMonitoring = await this.riskAssessmentService.monitorAllPositions(
      user.id,
    );

    return {
      user_id: user.id,
      health_status: riskMonitoring.summary.healthRating,
      requires_action: riskMonitoring.requiresImmediateAction,
      portfolio_health: {
        positions: analytics.totalPositions,
        total_value: analytics.totalValue,
        risk_score: riskMonitoring.summary.averageRiskScore,
        liquidation_risks: riskMonitoring.liquidationRisks,
      },
      last_updated: new Date(),
    };
  }

  @Get("alerts")
  async getAlerts(@CurrentUser() user: User) {
    const riskMonitoring = await this.riskAssessmentService.monitorAllPositions(
      user.id,
    );

    const alerts: Array<{
      severity: "CRITICAL" | "HIGH";
      message: string;
      action_required: boolean;
    }> = [];

    if (riskMonitoring.criticalRisks > 0) {
      alerts.push({
        severity: "CRITICAL",
        message: `${riskMonitoring.criticalRisks} position(s) at critical risk level`,
        action_required: true,
      });
    }

    if (riskMonitoring.liquidationRisks > 0) {
      alerts.push({
        severity: "CRITICAL",
        message: `${riskMonitoring.liquidationRisks} position(s) at liquidation risk`,
        action_required: true,
      });
    }

    if (riskMonitoring.highRisks > 0) {
      alerts.push({
        severity: "HIGH",
        message: `${riskMonitoring.highRisks} position(s) at high risk level`,
        action_required: false,
      });
    }

    return alerts;
  }

  // ==================== Staking ====================

  @Get("staking")
  async getStakingPositions(@CurrentUser() user: User) {
    return this.stakingService.getStakingPositions(user.id);
  }

  @Post("staking")
  @HttpCode(HttpStatus.CREATED)
  async stake(@CurrentUser() user: User, @Body() dto: StakeDto) {
    return this.stakingService.stake(user.id, dto);
  }

  @Post("staking/:positionId/unstake")
  async unstake(
    @CurrentUser() user: User,
    @Param("positionId") positionId: string,
    @Body() dto: UnstakeDto,
  ) {
    return this.stakingService.unstake(user.id, { ...dto, positionId });
  }

  @Post("staking/:positionId/claim")
  async claimStakingRewards(
    @CurrentUser() user: User,
    @Param("positionId") positionId: string,
  ) {
    return this.stakingService.claimRewards(user.id, positionId);
  }

  @Post("staking/:positionId/compound")
  async compoundStakingRewards(
    @CurrentUser() user: User,
    @Param("positionId") positionId: string,
  ) {
    return this.stakingService.autoCompound(user.id, positionId);
  }

  @Put("staking/:positionId/auto-compound")
  async setAutoCompound(
    @CurrentUser() user: User,
    @Param("positionId") positionId: string,
    @Body() dto: AutoCompoundConfigDto,
  ) {
    return this.stakingService.setAutoCompound(
      user.id,
      positionId,
      dto.enabled,
    );
  }

  @Get("staking/opportunities")
  async getStakingOpportunities(@Query("tokens") tokens: string) {
    const tokenList = tokens ? tokens.split(",") : ["ETH", "stETH", "MATIC"];
    return this.stakingService.getStakingOpportunities(tokenList);
  }
}
