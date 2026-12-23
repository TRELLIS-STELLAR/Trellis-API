import type {
  AllocationMetricKey,
  AllocationResult,
  CompoundingCandidate,
  CompoundingInputs,
  CompoundingPlan,
  CompoundingTriggerInput,
  CompoundingTriggerResult,
  PortfolioYieldSummary,
  PositionAllocationInput,
  ProtocolRiskMetricsInput,
} from "./yield-optimization.types";

/** Hours in a year, used to annualise rewards, gas and divergence. */
export const HOURS_PER_YEAR = 8760;

/** Position size assumed when the caller does not know its own. */
export const DEFAULT_POSITION_VALUE_USD = 10_000;

/** Cost of one compound: approve + claim + restake, at retail gas. */
export const DEFAULT_GAS_COST_USD = 5;

/** Annualised volatility assumed for a mid-cap pair when none is given. */
export const DEFAULT_ANNUAL_VOLATILITY = 0.5;

/** Divergence tolerated across a single compound before it is too much IL. */
export const DEFAULT_MAX_IL_PER_COMPOUND_PERCENT = 1;

/** Compounding more often than this costs more gas than it can earn. */
export const DEFAULT_MIN_COMPOUND_INTERVAL_HOURS = 6;

/** Upper bound on how long rewards are left unclaimed. */
export const DEFAULT_MAX_COMPOUND_INTERVAL_HOURS = 720;

/** Interval used by the trigger when no plan has been computed. */
export const DEFAULT_COMPOUND_INTERVAL_HOURS = 24;

/** Resolution of the interval search. */
export const DEFAULT_COMPOUND_SEARCH_STEPS = 24;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_30_DAYS = 1000 * 60 * 60 * 24 * 30;

/**
 * Rounds a number to `decimals` decimal places.
 * Complexity: O(1) time and space.
 */
export function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Impermanent loss of a 50/50 constant-product pool, as a signed fraction
 * (negative = a loss against simply holding both assets):
 *
 *   IL(P) = 2 * sqrt(P) / (1 + P) - 1
 *
 * where P is the price ratio between the two pooled assets since the position
 * was opened. Returns 0 for non-finite or negative inputs.
 *
 * Complexity: O(1) time and space.
 */
export function calculateImpermanentLoss(priceRatio: number): number {
  if (!Number.isFinite(priceRatio) || priceRatio < 0) return 0;

  return (2 * Math.sqrt(priceRatio)) / (1 + priceRatio) - 1;
}

/**
 * Gas-versus-reward compounding plan.
 *
 * Scores `steps` candidate intervals linearly spaced between `minIntervalHours`
 * and `maxIntervalHours` on net APY (gross APY minus annualised impermanent
 * loss minus annualised gas drag), selecting the highest net APY interval that
 * covers gas and stays within the caller's per-compound IL limit.
 *
 * Complexity: O(S) time and O(S) space where S is the number of search steps.
 */
export function calculateCompoundingPlan(
  inputs: CompoundingInputs,
): CompoundingPlan {
  const positionValueUsd = Math.max(
    0,
    inputs.positionValueUsd ?? DEFAULT_POSITION_VALUE_USD,
  );
  const grossApy = inputs.apy ?? 0;
  const gasCostUsd = Math.max(
    0,
    inputs.gasCostPerCompoundUsd ?? DEFAULT_GAS_COST_USD,
  );
  const volatility = Math.max(
    0,
    inputs.annualVolatility ?? DEFAULT_ANNUAL_VOLATILITY,
  );
  const minIntervalHours = Math.max(
    1,
    inputs.minIntervalHours ?? DEFAULT_MIN_COMPOUND_INTERVAL_HOURS,
  );
  const maxIntervalHours = Math.max(
    minIntervalHours,
    inputs.maxIntervalHours ?? DEFAULT_MAX_COMPOUND_INTERVAL_HOURS,
  );
  const ilLimitPercent =
    inputs.maxImpermanentLossPerCompoundPercent ??
    DEFAULT_MAX_IL_PER_COMPOUND_PERCENT;
  const steps = Math.max(2, inputs.steps ?? DEFAULT_COMPOUND_SEARCH_STEPS);

  const observedPriceRatio =
    inputs.priceRatio !== undefined && inputs.priceRatio > 0
      ? inputs.priceRatio
      : null;

  const hourlyRewardUsd =
    (positionValueUsd * (grossApy / 100)) / HOURS_PER_YEAR;
  const breakEvenIntervalHours =
    hourlyRewardUsd > 0 ? gasCostUsd / hourlyRewardUsd : Infinity;

  const allCandidates: CompoundingCandidate[] = [];
  const eligibleCandidates: CompoundingCandidate[] = [];
  let bestAll: CompoundingCandidate | undefined;
  let bestEligible: CompoundingCandidate | undefined;

  for (let step = 0; step < steps; step++) {
    const intervalHours =
      minIntervalHours +
      (maxIntervalHours - minIntervalHours) * (step / (steps - 1));

    const compoundsPerYear = HOURS_PER_YEAR / intervalHours;
    const annualGasUsd = compoundsPerYear * gasCostUsd;
    const gasDragApy =
      positionValueUsd > 0 ? (annualGasUsd / positionValueUsd) * 100 : 0;

    const priceRatio =
      observedPriceRatio ??
      1 + volatility * Math.sqrt(intervalHours / HOURS_PER_YEAR);
    const impermanentLossPercent = calculateImpermanentLoss(priceRatio) * 100;
    const impermanentLossApy = compoundsPerYear * impermanentLossPercent;
    const rewardAccruedUsd = hourlyRewardUsd * intervalHours;

    const candidate: CompoundingCandidate = {
      intervalHours: round(intervalHours),
      compoundsPerYear: round(compoundsPerYear),
      rewardAccruedUsd: round(rewardAccruedUsd),
      annualGasUsd: round(annualGasUsd),
      gasDragApy: round(gasDragApy),
      impermanentLossPercentPerCompound: round(impermanentLossPercent, 6),
      impermanentLossApy: round(impermanentLossApy),
      netApy: round(grossApy + impermanentLossApy - gasDragApy),
    };

    allCandidates.push(candidate);
    if (!bestAll || candidate.netApy > bestAll.netApy) {
      bestAll = candidate;
    }

    if (
      candidate.rewardAccruedUsd >= gasCostUsd &&
      Math.abs(candidate.impermanentLossPercentPerCompound) <= ilLimitPercent
    ) {
      eligibleCandidates.push(candidate);
      if (!bestEligible || candidate.netApy > bestEligible.netApy) {
        bestEligible = candidate;
      }
    }
  }

  const pool =
    eligibleCandidates.length > 0 ? eligibleCandidates : allCandidates;
  const best = (bestEligible ?? bestAll) as CompoundingCandidate;

  return {
    optimalIntervalHours: best.intervalHours,
    compoundsPerYear: best.compoundsPerYear,
    breakEvenIntervalHours: Number.isFinite(breakEvenIntervalHours)
      ? round(breakEvenIntervalHours)
      : null,
    grossApy,
    gasDragApy: best.gasDragApy,
    impermanentLossPercent: best.impermanentLossPercentPerCompound,
    impermanentLossApy: best.impermanentLossApy,
    netApy: best.netApy,
    profitable: best.netApy > 0,
    candidates: pool,
  };
}

/**
 * Evaluates whether an automated run should compound right now: enough time
 * must have elapsed since the last compound and pending rewards must cover gas.
 *
 * Complexity: O(1) time and space.
 */
export function evaluateCompoundingTrigger(
  input: CompoundingTriggerInput,
): CompoundingTriggerResult {
  const now = input.now ?? new Date();
  const positionValueUsd = Math.max(0, input.positionValueUsd ?? 0);
  const intervalHours = Math.max(
    1,
    input.recommendedIntervalHours ?? DEFAULT_COMPOUND_INTERVAL_HOURS,
  );
  const gasCostUsd = Math.max(
    0,
    input.gasCostPerCompoundUsd ?? DEFAULT_GAS_COST_USD,
  );
  const elapsedHours = input.lastCompoundedAt
    ? (now.getTime() - input.lastCompoundedAt.getTime()) / MS_PER_HOUR
    : Number.POSITIVE_INFINITY;
  const pendingRewardsUsd = Math.max(0, input.pendingRewardsUsd ?? 0);

  const intervalElapsed = elapsedHours >= intervalHours;
  const nextEligibleAt = input.lastCompoundedAt
    ? new Date(input.lastCompoundedAt.getTime() + intervalHours * MS_PER_HOUR)
    : null;

  const base = {
    elapsedHours: Number.isFinite(elapsedHours) ? round(elapsedHours) : null,
    intervalHours,
    pendingRewardsUsd: round(pendingRewardsUsd),
    gasCostUsd: round(gasCostUsd),
    nextEligibleAt,
  };

  if (positionValueUsd <= 0) {
    return { ...base, shouldCompound: false, reason: "no_position" };
  }

  if (!intervalElapsed) {
    return { ...base, shouldCompound: false, reason: "interval_not_elapsed" };
  }

  if (pendingRewardsUsd < gasCostUsd) {
    return { ...base, shouldCompound: false, reason: "rewards_below_gas" };
  }

  return { ...base, shouldCompound: true, reason: "ready" };
}

/**
 * Computes a protocol risk score on a 0..100 scale (higher = riskier) from
 * TVL, protocol age, audit count, and insurance coverage.
 *
 * Complexity: O(1) time and space.
 */
export function calculateProtocolRiskScore(
  metrics: ProtocolRiskMetricsInput,
  nowMs: number = Date.now(),
): number {
  let score = 0;

  if (metrics.tvl < 10_000_000) score += 30;
  else if (metrics.tvl < 100_000_000) score += 20;
  else if (metrics.tvl < 1_000_000_000) score += 10;

  if (metrics.launchDate) {
    const ageMonths =
      (nowMs - new Date(metrics.launchDate).getTime()) / MS_PER_30_DAYS;
    if (ageMonths < 6) score += 30;
    else if (ageMonths < 12) score += 20;
    else if (ageMonths < 24) score += 10;
  }

  if (!metrics.audits || metrics.audits.length === 0) score += 20;
  else score -= Math.min(10, metrics.audits.length * 3);

  if (!metrics.insurance) score += 15;

  return Math.min(100, score);
}

/**
 * Risk-adjusted yield score (`jpy = apy - riskScore * 0.1`).
 * Complexity: O(1) time and space.
 */
export function calculateRiskAdjustedYield(
  apy: number,
  riskScore: number,
): number {
  return apy - riskScore * 0.1;
}

/**
 * Allocation-weighted expected APY across a set of allocations.
 * Complexity: O(N) time and O(1) space.
 */
export function calculateExpectedAPY(
  allocations: readonly AllocationResult[],
): number {
  let totalAllocation = 0;
  let weightedApy = 0;

  for (const item of allocations) {
    totalAllocation += item.allocation;
    weightedApy += item.allocation * item.expectedApy;
  }

  if (totalAllocation <= 0) return 0;
  return weightedApy / totalAllocation;
}

/**
 * Allocation-weighted mean of a single yield metric, rounded to 4 decimals.
 * Complexity: O(N) time and O(1) space.
 */
export function calculateWeightedAverage(
  allocations: readonly AllocationResult[],
  metric: AllocationMetricKey,
  fallback: number,
): number {
  let totalAllocation = 0;
  let weightedSum = 0;

  for (const item of allocations) {
    totalAllocation += item.allocation;
    weightedSum += item.allocation * item[metric];
  }

  if (totalAllocation <= 0) return fallback;
  return round(weightedSum / totalAllocation, 4);
}

/**
 * Computes all allocation-weighted portfolio yield metrics in a single O(N)
 * pass and O(1) extra space.
 */
export function calculatePortfolioYieldSummary(
  allocations: readonly AllocationResult[],
): PortfolioYieldSummary {
  let totalAllocation = 0;
  let weightedExpectedApy = 0;
  let weightedNetApy = 0;
  let weightedIlPercent = 0;
  let weightedIlApy = 0;
  let weightedGasDragApy = 0;

  for (const item of allocations) {
    totalAllocation += item.allocation;
    weightedExpectedApy += item.allocation * item.expectedApy;
    weightedNetApy += item.allocation * item.netApy;
    weightedIlPercent += item.allocation * item.impermanentLossPercent;
    weightedIlApy += item.allocation * item.impermanentLossApy;
    weightedGasDragApy += item.allocation * item.gasDragApy;
  }

  if (totalAllocation <= 0) {
    return {
      expectedApy: 0,
      netApy: 0,
      impermanentLossPercent: 0,
      impermanentLossApy: 0,
      gasDragApy: 0,
    };
  }

  return {
    expectedApy: weightedExpectedApy / totalAllocation,
    netApy: round(weightedNetApy / totalAllocation, 4),
    impermanentLossPercent: round(weightedIlPercent / totalAllocation, 4),
    impermanentLossApy: round(weightedIlApy / totalAllocation, 4),
    gasDragApy: round(weightedGasDragApy / totalAllocation, 4),
  };
}

/**
 * Aggregates current capital per `protocol:token` key.
 * Complexity: O(P) time and O(K) space where K is unique protocol:token pairs.
 */
export function calculateCurrentAllocation(
  positions: readonly PositionAllocationInput[],
): Record<string, number> {
  const allocation: Record<string, number> = {};

  for (const position of positions) {
    const key = `${position.protocol}:${position.token_symbol}`;
    allocation[key] = (allocation[key] || 0) + position.current_amount;
  }

  return allocation;
}

/**
 * Computes normalized L1 allocation drift between current and target maps.
 * Complexity: O(|current| + |target|) time and O(1) extra space.
 */
export function calculateAllocationDrift(
  current: Record<string, number>,
  target: Record<string, number>,
): number {
  let totalDrift = 0;
  let targetSum = 0;

  for (const key of Object.keys(target)) {
    const targetVal = target[key] || 0;
    const currentVal = current[key] || 0;
    targetSum += targetVal;
    totalDrift += Math.abs(currentVal - targetVal);
  }

  for (const key of Object.keys(current)) {
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      totalDrift += Math.abs(current[key] || 0);
    }
  }

  return totalDrift / (targetSum || 1);
}
