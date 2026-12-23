import { Injectable, Logger, Optional } from "@nestjs/common";
import {
  RegisterSettlementInput,
  ReorgEvent,
  ReorgRollbackHandler,
  ReorgRollbackReceipt,
  SettlementActor,
  SettlementAuthorizationError,
  SettlementChainReader,
  SettlementWatcherOptions,
  SettlementWatchState,
  TrackedSettlement,
  TransientSettlementWatchError,
} from "./settlement-finality.types";

const TERMINAL_STATES = new Set<SettlementWatchState>([
  SettlementWatchState.FINALIZED,
  SettlementWatchState.ROLLED_BACK,
  SettlementWatchState.SETTLEMENT_FAILED,
]);

/**
 * Watches submitted payment settlements until ledger finality is achieved,
 * detects chain reorganizations (missing tx or mismatched ledger hash), and
 * executes idempotent rollback handlers with bounded retry and recovery.
 */
@Injectable()
export class SettlementFinalityWatcherService {
  private readonly logger = new Logger(SettlementFinalityWatcherService.name);
  private readonly settlements = new Map<string, TrackedSettlement>();
  private readonly rollbackReceipts = new Map<string, ReorgRollbackReceipt>();
  private readonly rollbackHandlers: ReorgRollbackHandler[] = [];
  private chainReader?: SettlementChainReader;

  private readonly defaultRequiredConfirmations: number;
  private readonly maxPollRetries: number;
  private readonly maxRollbackRetries: number;
  private readonly retryDelayMs: number;
  private readonly now: () => Date;

  constructor(@Optional() options: SettlementWatcherOptions = {}) {
    this.defaultRequiredConfirmations =
      options.defaultRequiredConfirmations ?? 3;
    this.maxPollRetries = options.maxPollRetries ?? 3;
    this.maxRollbackRetries = options.maxRollbackRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 10;
    this.now = options.now ?? (() => new Date());
  }

  setChainReader(reader: SettlementChainReader): void {
    this.chainReader = reader;
  }

  registerRollbackHandler(handler: ReorgRollbackHandler): void {
    this.rollbackHandlers.push(handler);
  }

  registerSettlement(
    input: RegisterSettlementInput,
    actor: SettlementActor,
  ): TrackedSettlement {
    this.assertWriteAuthorized(actor);

    const existing = this.settlements.get(input.paymentId);
    if (existing) {
      return { ...existing };
    }

    const requiredConfirmations =
      input.requiredConfirmations ?? this.defaultRequiredConfirmations;
    if (!Number.isInteger(requiredConfirmations) || requiredConfirmations < 1) {
      throw new Error("requiredConfirmations must be a positive integer");
    }

    const now = this.now();
    const record: TrackedSettlement = {
      paymentId: input.paymentId,
      operationId: input.operationId,
      ownerId: input.ownerId,
      transactionHash: input.transactionHash,
      initialLedgerSequence: input.ledgerSequence,
      initialLedgerHash: input.ledgerHash,
      currentLedgerSequence: input.ledgerSequence,
      currentLedgerHash: input.ledgerHash,
      amount: input.amount,
      asset: input.asset,
      requiredConfirmations,
      confirmations: 0,
      state: SettlementWatchState.WATCHING,
      consecutiveFailures: 0,
      lastError: null,
      rollbackReceipt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.settlements.set(input.paymentId, record);
    return { ...record };
  }

  getSettlement(
    paymentId: string,
    actor: SettlementActor,
  ): TrackedSettlement | null {
    const record = this.settlements.get(paymentId);
    if (!record) return null;
    this.assertReadAuthorized(actor, record.ownerId);
    return { ...record };
  }

  async pollSettlement(
    paymentId: string,
    actor: SettlementActor,
  ): Promise<TrackedSettlement> {
    this.assertWriteAuthorized(actor);

    const record = this.settlements.get(paymentId);
    if (!record) {
      throw new Error(`Settlement not found for paymentId=${paymentId}`);
    }

    if (TERMINAL_STATES.has(record.state)) {
      return { ...record };
    }

    if (!this.chainReader) {
      throw new Error("SettlementChainReader is not configured");
    }

    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxPollRetries; attempt++) {
      try {
        const [latestLedger, txStatus] = await Promise.all([
          this.chainReader.getLatestLedger(),
          this.chainReader.getTransactionFinality(record.transactionHash),
        ]);

        record.consecutiveFailures = 0;
        record.lastError = null;
        record.updatedAt = this.now();

        if (txStatus.status === "FAILED_ON_CHAIN") {
          record.state = SettlementWatchState.SETTLEMENT_FAILED;
          record.lastError = txStatus.reason ?? "Transaction failed on-chain";
          return { ...record };
        }

        if (txStatus.status === "NOT_FOUND") {
          return this.handleReorg(
            record,
            null,
            null,
            txStatus.reason ??
              "Previously observed transaction disappeared from canonical chain",
          );
        }

        if (txStatus.status === "PENDING") {
          record.state = SettlementWatchState.WATCHING;
          return { ...record };
        }

        // Confirmed on chain — verify ledger hash consistency for reorg detection
        const observedSeq =
          txStatus.ledgerSequence ?? record.initialLedgerSequence;
        const observedHash = txStatus.ledgerHash ?? record.initialLedgerHash;

        if (
          observedSeq !== record.initialLedgerSequence ||
          observedHash !== record.initialLedgerHash
        ) {
          return this.handleReorg(
            record,
            observedSeq,
            observedHash,
            `Ledger mismatch: expected (${record.initialLedgerSequence}, ${record.initialLedgerHash}), got (${observedSeq}, ${observedHash})`,
          );
        }

        record.currentLedgerSequence = observedSeq;
        record.currentLedgerHash = observedHash;
        record.confirmations = Math.max(
          1,
          latestLedger.sequence - observedSeq + 1,
        );

        if (record.confirmations >= record.requiredConfirmations) {
          record.state = SettlementWatchState.FINALIZED;
        } else {
          record.state = SettlementWatchState.CONFIRMING;
        }

        return { ...record };
      } catch (error) {
        lastErr = error;
        record.consecutiveFailures++;
        record.lastError =
          error instanceof Error ? error.message : String(error);
        record.updatedAt = this.now();

        const retryable =
          error instanceof TransientSettlementWatchError ||
          (error as { retryable?: boolean })?.retryable === true;

        if (retryable && attempt < this.maxPollRetries) {
          await this.sleep(this.retryDelayMs * attempt);
          continue;
        }

        record.state = SettlementWatchState.WATCH_DEGRADED;
        this.logger.warn(
          `Settlement poll degraded for ${paymentId} after ${attempt} attempts: ${record.lastError}`,
        );
        return { ...record };
      }
    }

    /* istanbul ignore next */
    throw lastErr;
  }

  async pollAll(actor: SettlementActor): Promise<TrackedSettlement[]> {
    this.assertWriteAuthorized(actor);
    const results: TrackedSettlement[] = [];
    for (const paymentId of this.settlements.keys()) {
      results.push(await this.pollSettlement(paymentId, actor));
    }
    return results;
  }

  /**
   * Manually retry a failed reorg rollback (recovery path).
   */
  async retryRollback(
    paymentId: string,
    actor: SettlementActor,
  ): Promise<TrackedSettlement> {
    this.assertWriteAuthorized(actor);

    const record = this.settlements.get(paymentId);
    if (!record) {
      throw new Error(`Settlement not found for paymentId=${paymentId}`);
    }

    if (record.state === SettlementWatchState.ROLLED_BACK) {
      return { ...record };
    }

    if (
      record.state !== SettlementWatchState.ROLLBACK_FAILED &&
      record.state !== SettlementWatchState.REORG_DETECTED
    ) {
      throw new Error(
        `Cannot retry rollback for settlement in state ${record.state}`,
      );
    }

    return this.handleReorg(
      record,
      record.currentLedgerSequence,
      record.currentLedgerHash,
      record.lastError ?? "Manual rollback retry",
    );
  }

  private async handleReorg(
    record: TrackedSettlement,
    observedSeq: number | null,
    observedHash: string | null,
    reason: string,
  ): Promise<TrackedSettlement> {
    const previousState = record.state;
    const reorgId = `reorg:${record.paymentId}:${record.initialLedgerSequence}:${observedHash ?? "missing"}`;

    // Idempotent rollback check
    const existingReceipt = this.rollbackReceipts.get(reorgId);
    if (existingReceipt) {
      record.state = SettlementWatchState.ROLLED_BACK;
      record.rollbackReceipt = existingReceipt;
      return { ...record };
    }

    record.state = SettlementWatchState.REORG_DETECTED;
    record.currentLedgerSequence = observedSeq;
    record.currentLedgerHash = observedHash;
    record.lastError = reason;
    record.updatedAt = this.now();

    const event: ReorgEvent = {
      reorgId,
      paymentId: record.paymentId,
      operationId: record.operationId,
      transactionHash: record.transactionHash,
      expectedLedgerSequence: record.initialLedgerSequence,
      expectedLedgerHash: record.initialLedgerHash,
      observedLedgerSequence: observedSeq,
      observedLedgerHash: observedHash,
      reason,
      detectedAt: this.now(),
    };

    for (let attempt = 1; attempt <= this.maxRollbackRetries; attempt++) {
      try {
        const handlerResults: string[] = [];
        for (const handler of this.rollbackHandlers) {
          const outcome = await handler(event, { ...record });
          handlerResults.push(typeof outcome === "string" ? outcome : "ok");
        }

        const receipt: ReorgRollbackReceipt = {
          reorgId,
          paymentId: record.paymentId,
          operationId: record.operationId,
          previousState,
          compensatedAmount: record.amount,
          asset: record.asset,
          attempts: attempt,
          rolledBackAt: this.now(),
          handlerResults,
        };

        this.rollbackReceipts.set(reorgId, receipt);
        record.rollbackReceipt = receipt;
        record.state = SettlementWatchState.ROLLED_BACK;
        record.lastError = null;
        record.updatedAt = this.now();
        return { ...record };
      } catch (error) {
        record.lastError =
          error instanceof Error ? error.message : String(error);
        record.updatedAt = this.now();
        if (attempt < this.maxRollbackRetries) {
          await this.sleep(this.retryDelayMs * attempt);
          continue;
        }
        record.state = SettlementWatchState.ROLLBACK_FAILED;
        this.logger.error(
          `Reorg rollback failed for payment ${record.paymentId} after ${attempt} attempts: ${record.lastError}`,
        );
        return { ...record };
      }
    }

    /* istanbul ignore next */
    return { ...record };
  }

  private assertWriteAuthorized(actor: SettlementActor): void {
    if (
      !actor ||
      (actor.role !== "admin" &&
        actor.role !== "settlement_watcher" &&
        actor.role !== "service_actor")
    ) {
      throw new SettlementAuthorizationError(
        `Actor '${actor?.actorId ?? "unknown"}' with role '${actor?.role ?? "none"}' is not authorized to mutate settlement watcher state`,
      );
    }
  }

  private assertReadAuthorized(actor: SettlementActor, ownerId: string): void {
    if (!actor) {
      throw new SettlementAuthorizationError("Missing actor context");
    }
    if (
      actor.role === "admin" ||
      actor.role === "settlement_watcher" ||
      actor.role === "service_actor"
    ) {
      return;
    }
    if (actor.role === "user" && actor.ownerId === ownerId) {
      return;
    }
    throw new SettlementAuthorizationError(
      `Actor '${actor.actorId}' is not authorized to view settlement owned by '${ownerId}'`,
    );
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
