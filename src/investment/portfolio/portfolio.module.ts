import { forwardRef, Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { BullModule } from "@nestjs/bullmq";

// Modules
import { AlertsModule } from "src/growth/alerts/alerts.module";
import { DeFiModule } from "src/defi/defi.module";
import { AuditModule } from "src/infrastructure/audit/audit.module";

// Entities
import { Portfolio } from "./entities/portfolio.entity";
import { PortfolioAsset } from "./entities/portfolio-asset.entity";
import { TargetAllocationVersion } from "./entities/target-allocation.entity";
import { Transaction } from "./entities/transaction.entity";
import { RiskProfile } from "./entities/risk-profile.entity";
import { OptimizationHistory } from "./entities/optimization-history.entity";
import { RebalancingEvent } from "./entities/rebalancing-event.entity";
import { PerformanceMetric } from "./entities/performance-metric.entity";
import { BacktestResult } from "./entities/backtest-result.entity";
import { TargetAllocationVersion } from "./entities/target-allocation.entity";

// Services
import { PortfolioService } from "./services/portfolio.service";
import { RebalancingService } from "./services/rebalancing.service";
import { PerformanceAnalyticsService } from "./services/performance-analytics.service";
import { BacktestingService } from "./services/backtesting.service";
import { MLPredictionService } from "./services/ml-prediction.service";
import { PortfolioConstraintService } from "./services/portfolio-constraint.service";
import { TradingTransactionService } from "./services/trading-transaction.service";

// Processors
import { RebalancingProcessor } from "./processors/rebalancing.processor";

// Controllers
import { PortfolioController } from "./portfolio.controller";
import { PortfolioManagementController } from "./portfolio-management.controller";
import { PortfolioOwnerGuard } from "./guards/portfolio-owner.guard";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Portfolio,
      PortfolioAsset,
      TargetAllocationVersion,
      Transaction,
      RiskProfile,
      OptimizationHistory,
      RebalancingEvent,
      PerformanceMetric,
      TargetAllocationVersion,
      BacktestResult,
    ]),
    BullModule.registerQueue(
      {
        name: "portfolio-optimization",
      },
      {
        name: "rebalancing",
      },
      {
        name: "performance-analytics",
      },
      {
        name: "backtesting",
      },
      {
        name: "ml-predictions",
      },
    ),
    forwardRef(() => AlertsModule),
    DeFiModule,
    AuditModule,
  ],
  providers: [
    PortfolioService,
    RebalancingService,
    PerformanceAnalyticsService,
    BacktestingService,
    MLPredictionService,
    PortfolioConstraintService,
    TradingTransactionService,
    PortfolioOwnerGuard,
    RebalancingProcessor,
  ],
  controllers: [PortfolioController, PortfolioManagementController],

  exports: [
    PortfolioService,
    RebalancingService,
    PerformanceAnalyticsService,
    BacktestingService,
    MLPredictionService,
    PortfolioConstraintService,
    TradingTransactionService,
    PortfolioOwnerGuard,
    TypeOrmModule,
  ],
})
export class PortfolioModule {}
