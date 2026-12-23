import type { StrategyType } from "src/defi/entities/defi-yield-strategy.entity";

/** One claim of rewards back into a position. */
export interface CompoundingTransaction {
  protocol: string;
  token: string;
  amount: number;
  value: number;
}

/** Subset of protocol metrics required for deterministic risk scoring. */
export interface ProtocolRiskMetricsInput {
  tvl: number;
  launchDate?: Date | string;
  audits?: readonly string[];
  insurance?: boolean;
}

/** Raw protocol quote fetched by the data layer before scoring and ranking. */
export interface ProtocolYieldQuote {
  protocol: string;
  token: string;
  apy: number;
  metrics: ProtocolRiskMetricsInput;
}

export interface YieldOpportunity {
  protocol: string;
  token: string;
  apy: number;
  tvl: number;
  riskScore: number;
  jpy: number; // JPY = risk-adjusted yield
  /**
   * Impermanent loss for a single compound, negative
   * (e.g. -0.22 for -0.22%).
   */
  impermanentLossPercent: number;
  /** The same loss annualised over a year of compounding, negative. */
  impermanentLossApy: number;
  /** Annualised cost of gas, positive (e.g. 0.61 for 0.61%). */
  gasDragApy: number;
  /** APY after impermanent loss and gas. */
  netApy: number;
  optimalCompoundingIntervalHours: number;
}

/**
 * Economics inputs for the net-yield calculations. Every field has a default,
 * so callers that know nothing about gas or volatility still get a figure.
 */
export interface YieldEconomics {
  /** Size of the position the APY is applied to; drives the gas drag. */
  positionValueUsd?: number;
  /** Cost of one compound (approve + claim + restake) in USD. */
  gasCostPerCompoundUsd?: number;
  /** Annualised volatility of the pooled pair, as a decimal (0.5 = 50%). */
  annualVolatility?: number;
  /** Observed price ratio P of the pair; overrides the volatility model. */
  priceRatio?: number;
  /** Risk limit on the divergence accepted per single compound. */
  maxImpermanentLossPerCompoundPercent?: number;
  minIntervalHours?: number;
  maxIntervalHours?: number;
}

export interface YieldConstraints extends YieldEconomics {
  maxRiskScore?: number;
  minLiquidity?: number;
  preferredTokens?: string[];
  excludeProtocols?: string[];
  maxDrift?: number;
  chain?: string;
}

export interface AllocationResult {
  protocol: string;
  token: string;
  allocation: number;
  expectedApy: number;
  /** Impermanent loss for a single compound, negative. */
  impermanentLossPercent: number;
  /** The same loss annualised at the chosen interval, negative. */
  impermanentLossApy: number;
  gasDragApy: number;
  netApy: number;
  optimalCompoundingIntervalHours: number | null;
}

export interface OptimizationResult {
  strategyType: StrategyType;
  totalCapital: number;
  expectedApy: number;
  expectedYield: number;
  /** Nominal APY after impermanent loss and gas. */
  netApy: number;
  expectedNetYield: number;
  /** Allocation-weighted impermanent loss for a single compound, negative. */
  estimatedImpermanentLossPercent: number;
  /** The same loss annualised at the recommended interval, negative. */
  impermanentLossApy: number;
  gasDragApy: number;
  recommendedCompoundingIntervalHours: number | null;
  allocations: AllocationResult[];
  constraints: YieldConstraints;
}

export interface RebalanceResult {
  strategyId: string;
  currentAllocation: Record<string, number>;
  targetAllocation: Record<string, number>;
  drift: number;
  needsRebalance: boolean;
  suggestedAllocations?: AllocationResult[];
}

/** One scored compounding interval. */
export interface CompoundingCandidate {
  intervalHours: number;
  compoundsPerYear: number;
  rewardAccruedUsd: number;
  annualGasUsd: number;
  gasDragApy: number;
  impermanentLossPercentPerCompound: number;
  impermanentLossApy: number;
  netApy: number;
}

export interface CompoundingInputs extends YieldEconomics {
  /** Nominal APY of the position, as a percentage. */
  apy: number;
  /** Number of candidate intervals to score. */
  steps?: number;
}

export interface CompoundingPlan {
  optimalIntervalHours: number;
  compoundsPerYear: number;
  /** Shortest interval whose rewards cover the gas of compounding. */
  breakEvenIntervalHours: number | null;
  grossApy: number;
  gasDragApy: number;
  /** Impermanent loss for a single compound at the chosen interval. */
  impermanentLossPercent: number;
  /** The same loss annualised over a year of compounding. */
  impermanentLossApy: number;
  netApy: number;
  profitable: boolean;
  candidates: CompoundingCandidate[];
}

export interface CompoundingTriggerInput {
  lastCompoundedAt: Date | null;
  apy: number;
  positionValueUsd: number;
  /** Claimable rewards accrued so far, in USD. */
  pendingRewardsUsd?: number;
  gasCostPerCompoundUsd?: number;
  recommendedIntervalHours?: number;
  now?: Date;
}

export type CompoundingSkipReason =
  | "no_position"
  | "interval_not_elapsed"
  | "rewards_below_gas"
  | "ready";

export interface CompoundingTriggerResult {
  shouldCompound: boolean;
  reason: CompoundingSkipReason;
  elapsedHours: number | null;
  intervalHours: number;
  pendingRewardsUsd: number;
  gasCostUsd: number;
  nextEligibleAt: Date | null;
}

export interface CompoundingResult {
  strategyId: string;
  totalCompounded: number;
  compoundingCount: number;
  transactions: CompoundingTransaction[];
  /** True when an automated run declined to compound. */
  skipped?: boolean;
  reason?: CompoundingSkipReason | "auto_compound_disabled";
  trigger?: CompoundingTriggerResult;
}

export type AllocationMetricKey =
  | "netApy"
  | "impermanentLossPercent"
  | "impermanentLossApy"
  | "gasDragApy";

export interface PositionAllocationInput {
  protocol: string;
  token_symbol: string;
  current_amount: number;
}

export interface PortfolioYieldSummary {
  expectedApy: number;
  netApy: number;
  impermanentLossPercent: number;
  impermanentLossApy: number;
  gasDragApy: number;
}
