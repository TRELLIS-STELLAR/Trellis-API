import type {
  AuthAccessPolicy,
  DeFiAdapterPolicy,
  DomainPolicyMap,
  NotificationRoutingPolicy,
  PortfolioRebalancingPolicy,
  TradingPolicy,
} from "./policy.types";

export const DEFAULT_MAX_SNAPSHOT_AGE_SECONDS = 300;

export const DEFAULT_TRADING_POLICY: TradingPolicy = {
  enabled: true,
  maxOrderAmount: 100_000,
  allowedAssets: undefined,
  allowedSides: ["buy", "sell"],
};

export const DEFAULT_DEFI_ADAPTER_POLICY: DeFiAdapterPolicy = {
  enabledAdapters: ["aave", "compound"],
  allowedChains: ["stellar", "ethereum", "polygon"],
  maxSlippageBps: 100,
  minHealthFactor: 1.25,
  emergencyExitOnly: false,
};

export const DEFAULT_PORTFOLIO_REBALANCING_POLICY: PortfolioRebalancingPolicy = {
  autoRebalanceEnabled: true,
  minTradeSizeUsd: 10,
  maxSingleAssetWeightPct: 75,
  driftThresholdPct: 5,
};

export const DEFAULT_AUTH_ACCESS_POLICY: AuthAccessPolicy = {
  requireMfaForSensitiveActions: false,
  minKycTier: 1,
  sessionTtlMinutes: 60,
  revokeUnverifiedSessions: false,
  disallowedRoles: [],
};

export const DEFAULT_NOTIFICATION_ROUTING_POLICY: NotificationRoutingPolicy = {
  mandatorySecurityChannels: ["email", "in_app"],
  digestWindowMinutes: 15,
  suppressMarketingChannels: false,
  maxDeliveryRetries: 3,
};

export function defaultDomainPolicies(): DomainPolicyMap {
  return {
    trading: {
      ...DEFAULT_TRADING_POLICY,
      allowedSides: [...DEFAULT_TRADING_POLICY.allowedSides],
    },
    defi_adapters: {
      ...DEFAULT_DEFI_ADAPTER_POLICY,
      enabledAdapters: [...DEFAULT_DEFI_ADAPTER_POLICY.enabledAdapters],
      allowedChains: [...DEFAULT_DEFI_ADAPTER_POLICY.allowedChains],
    },
    portfolio_rebalancing: {
      ...DEFAULT_PORTFOLIO_REBALANCING_POLICY,
    },
    auth_access: {
      ...DEFAULT_AUTH_ACCESS_POLICY,
      disallowedRoles: [...DEFAULT_AUTH_ACCESS_POLICY.disallowedRoles],
    },
    notification_routing: {
      ...DEFAULT_NOTIFICATION_ROUTING_POLICY,
      mandatorySecurityChannels: [
        ...DEFAULT_NOTIFICATION_ROUTING_POLICY.mandatorySecurityChannels,
      ],
    },
  };
}

