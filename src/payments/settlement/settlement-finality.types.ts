export enum SettlementWatchState {
  WATCHING = "WATCHING",
  CONFIRMING = "CONFIRMING",
  FINALIZED = "FINALIZED",
  REORG_DETECTED = "REORG_DETECTED",
  ROLLED_BACK = "ROLLED_BACK",
  ROLLBACK_FAILED = "ROLLBACK_FAILED",
  SETTLEMENT_FAILED = "SETTLEMENT_FAILED",
  WATCH_DEGRADED = "WATCH_DEGRADED",
}

export interface SettlementActor {
  actorId: string;
  role: "admin" | "settlement_watcher" | "service_actor" | "user";
  ownerId?: string;
}

export interface RegisterSettlementInput {
  paymentId: string;
  operationId: string;
  ownerId: string;
  transactionHash: string;
  ledgerSequence: number;
  ledgerHash: string;
  amount: string;
  asset: string;
  requiredConfirmations?: number;
}

export interface TrackedSettlement {
  paymentId: string;
  operationId: string;
  ownerId: string;
  transactionHash: string;
  initialLedgerSequence: number;
  initialLedgerHash: string;
  currentLedgerSequence: number | null;
  currentLedgerHash: string | null;
  amount: string;
  asset: string;
  requiredConfirmations: number;
  confirmations: number;
  state: SettlementWatchState;
  consecutiveFailures: number;
  lastError: string | null;
  rollbackReceipt: ReorgRollbackReceipt | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChainTransactionStatus {
  status: "PENDING" | "CONFIRMED" | "FAILED_ON_CHAIN" | "NOT_FOUND";
  ledgerSequence?: number;
  ledgerHash?: string;
  reason?: string;
}

export interface SettlementChainReader {
  getLatestLedger(): Promise<{ sequence: number; hash: string }>;
  getTransactionFinality(
    transactionHash: string,
  ): Promise<ChainTransactionStatus>;
}

export interface ReorgEvent {
  reorgId: string;
  paymentId: string;
  operationId: string;
  transactionHash: string;
  expectedLedgerSequence: number;
  expectedLedgerHash: string;
  observedLedgerSequence: number | null;
  observedLedgerHash: string | null;
  reason: string;
  detectedAt: Date;
}

export interface ReorgRollbackReceipt {
  reorgId: string;
  paymentId: string;
  operationId: string;
  previousState: SettlementWatchState;
  compensatedAmount: string;
  asset: string;
  attempts: number;
  rolledBackAt: Date;
  handlerResults: string[];
}

export type ReorgRollbackHandler = (
  event: ReorgEvent,
  settlement: TrackedSettlement,
) => Promise<string | void>;

export class SettlementAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementAuthorizationError";
  }
}

export class TransientSettlementWatchError extends Error {
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "TransientSettlementWatchError";
  }
}

export interface SettlementWatcherOptions {
  defaultRequiredConfirmations?: number;
  maxPollRetries?: number;
  maxRollbackRetries?: number;
  retryDelayMs?: number;
  now?: () => Date;
}
