import { SettlementFinalityWatcherService } from "./settlement-finality-watcher.service";
import {
  ChainTransactionStatus,
  ReorgEvent,
  SettlementActor,
  SettlementAuthorizationError,
  SettlementChainReader,
  SettlementWatchState,
  TransientSettlementWatchError,
} from "./settlement-finality.types";

const WATCHER_ACTOR: SettlementActor = {
  actorId: "watcher-bot",
  role: "settlement_watcher",
};

const ADMIN_ACTOR: SettlementActor = {
  actorId: "admin-1",
  role: "admin",
};

const OWNER_ACTOR: SettlementActor = {
  actorId: "user-alice",
  role: "user",
  ownerId: "owner-alice",
};

const OTHER_USER: SettlementActor = {
  actorId: "user-bob",
  role: "user",
  ownerId: "owner-bob",
};

describe("SettlementFinalityWatcherService (#516)", () => {
  let service: SettlementFinalityWatcherService;
  let latestSequence: number;
  let txStatusMap: Map<string, ChainTransactionStatus>;
  let reader: SettlementChainReader;

  beforeEach(() => {
    latestSequence = 100;
    txStatusMap = new Map();
    reader = {
      getLatestLedger: async () => ({
        sequence: latestSequence,
        hash: `hash-${latestSequence}`,
      }),
      getTransactionFinality: async (txHash: string) => {
        return txStatusMap.get(txHash) ?? { status: "NOT_FOUND" };
      },
    };

    service = new SettlementFinalityWatcherService({
      defaultRequiredConfirmations: 3,
      maxPollRetries: 3,
      maxRollbackRetries: 2,
      retryDelayMs: 0,
      now: () => new Date("2026-12-16T00:00:00.000Z"),
    });
    service.setChainReader(reader);
  });

  describe("normal path to finality", () => {
    it("tracks confirmations from WATCHING -> CONFIRMING -> FINALIZED and is idempotent once finalized", async () => {
      const reg = service.registerSettlement(
        {
          paymentId: "pay-1",
          operationId: "op-1",
          ownerId: "owner-alice",
          transactionHash: "tx-1",
          ledgerSequence: 100,
          ledgerHash: "ledger-hash-100",
          amount: "250.00",
          asset: "USDC",
        },
        WATCHER_ACTOR,
      );
      expect(reg.state).toBe(SettlementWatchState.WATCHING);

      // Re-registering same paymentId is idempotent
      const regAgain = service.registerSettlement(
        {
          paymentId: "pay-1",
          operationId: "op-1",
          ownerId: "owner-alice",
          transactionHash: "tx-1",
          ledgerSequence: 100,
          ledgerHash: "ledger-hash-100",
          amount: "250.00",
          asset: "USDC",
        },
        WATCHER_ACTOR,
      );
      expect(regAgain.paymentId).toBe("pay-1");

      // Pending tx remains WATCHING
      txStatusMap.set("tx-1", { status: "PENDING" });
      const pending = await service.pollSettlement("pay-1", WATCHER_ACTOR);
      expect(pending.state).toBe(SettlementWatchState.WATCHING);

      // Confirmed at sequence 100 while latest is 101 -> 2 confirmations -> CONFIRMING
      latestSequence = 101;
      txStatusMap.set("tx-1", {
        status: "CONFIRMED",
        ledgerSequence: 100,
        ledgerHash: "ledger-hash-100",
      });
      const confirming = await service.pollSettlement("pay-1", WATCHER_ACTOR);
      expect(confirming.state).toBe(SettlementWatchState.CONFIRMING);
      expect(confirming.confirmations).toBe(2);

      // Latest advances to 102 -> 3 confirmations -> FINALIZED
      latestSequence = 102;
      const finalized = await service.pollSettlement("pay-1", WATCHER_ACTOR);
      expect(finalized.state).toBe(SettlementWatchState.FINALIZED);
      expect(finalized.confirmations).toBe(3);

      // Polling again after FINALIZED returns immediately without re-querying
      const all = await service.pollAll(WATCHER_ACTOR);
      expect(all[0].state).toBe(SettlementWatchState.FINALIZED);
    });
  });

  describe("reorg detection & rollback handler", () => {
    it("detects ledger hash mismatch, executes rollback handlers, and records rollback receipt", async () => {
      const events: ReorgEvent[] = [];
      service.registerRollbackHandler(async (event) => {
        events.push(event);
        return "ledger_credit_reversed";
      });
      service.registerRollbackHandler(async () => undefined);

      service.registerSettlement(
        {
          paymentId: "pay-reorg-1",
          operationId: "op-reorg-1",
          ownerId: "owner-alice",
          transactionHash: "tx-reorg-1",
          ledgerSequence: 200,
          ledgerHash: "orig-hash-200",
          amount: "500.00",
          asset: "XLM",
        },
        WATCHER_ACTOR,
      );

      latestSequence = 201;
      txStatusMap.set("tx-reorg-1", {
        status: "CONFIRMED",
        ledgerSequence: 200,
        ledgerHash: "forked-hash-200",
      });

      const res = await service.pollSettlement("pay-reorg-1", WATCHER_ACTOR);
      expect(res.state).toBe(SettlementWatchState.ROLLED_BACK);
      expect(res.rollbackReceipt).not.toBeNull();
      expect(res.rollbackReceipt?.compensatedAmount).toBe("500.00");
      expect(res.rollbackReceipt?.handlerResults).toEqual([
        "ledger_credit_reversed",
        "ok",
      ]);
      expect(events).toHaveLength(1);
      expect(events[0].expectedLedgerHash).toBe("orig-hash-200");
      expect(events[0].observedLedgerHash).toBe("forked-hash-200");

      // Idempotent retryRollback when already ROLLED_BACK does not double-reverse
      const idempotent = await service.retryRollback(
        "pay-reorg-1",
        ADMIN_ACTOR,
      );
      expect(idempotent.state).toBe(SettlementWatchState.ROLLED_BACK);
      expect(events).toHaveLength(1);
    });

    it("detects disappeared transaction (NOT_FOUND) as a reorg and rolls back", async () => {
      service.registerRollbackHandler(async () => "marked_recovery_required");

      service.registerSettlement(
        {
          paymentId: "pay-vanished",
          operationId: "op-vanished",
          ownerId: "owner-alice",
          transactionHash: "tx-vanished",
          ledgerSequence: 300,
          ledgerHash: "hash-300",
          amount: "75.00",
          asset: "USDC",
        },
        WATCHER_ACTOR,
      );

      txStatusMap.set("tx-vanished", { status: "NOT_FOUND" });
      const res = await service.pollSettlement("pay-vanished", WATCHER_ACTOR);
      expect(res.state).toBe(SettlementWatchState.ROLLED_BACK);
      expect(res.rollbackReceipt?.handlerResults).toEqual([
        "marked_recovery_required",
      ]);
    });

    it("transitions to ROLLBACK_FAILED on handler failure and recovers via retryRollback", async () => {
      let calls = 0;
      service.registerRollbackHandler(async () => {
        calls++;
        if (calls <= 2) {
          throw new Error("DB lock timeout during rollback");
        }
        return "recovered_rollback";
      });

      service.registerSettlement(
        {
          paymentId: "pay-rb-fail",
          operationId: "op-rb-fail",
          ownerId: "owner-alice",
          transactionHash: "tx-rb-fail",
          ledgerSequence: 400,
          ledgerHash: "hash-400",
          amount: "100.00",
          asset: "USDC",
        },
        WATCHER_ACTOR,
      );

      txStatusMap.set("tx-rb-fail", { status: "NOT_FOUND" });
      const failed = await service.pollSettlement("pay-rb-fail", WATCHER_ACTOR);
      expect(failed.state).toBe(SettlementWatchState.ROLLBACK_FAILED);
      expect(failed.lastError).toContain("DB lock timeout");

      // Manual retry recovers cleanly
      const recovered = await service.retryRollback("pay-rb-fail", ADMIN_ACTOR);
      expect(recovered.state).toBe(SettlementWatchState.ROLLED_BACK);
      expect(recovered.rollbackReceipt?.handlerResults).toEqual([
        "recovered_rollback",
      ]);
    });
  });

  describe("failure & retry paths", () => {
    it("retries transient RPC errors during polling without triggering a false reorg rollback", async () => {
      let attempts = 0;
      service.setChainReader({
        getLatestLedger: async () => {
          attempts++;
          if (attempts < 3) {
            throw new TransientSettlementWatchError("Horizon 503");
          }
          return { sequence: 105, hash: "hash-105" };
        },
        getTransactionFinality: async () => ({
          status: "CONFIRMED",
          ledgerSequence: 100,
          ledgerHash: "hash-100",
        }),
      });

      service.registerSettlement(
        {
          paymentId: "pay-transient",
          operationId: "op-transient",
          ownerId: "owner-alice",
          transactionHash: "tx-transient",
          ledgerSequence: 100,
          ledgerHash: "hash-100",
          amount: "40.00",
          asset: "XLM",
        },
        WATCHER_ACTOR,
      );

      const res = await service.pollSettlement("pay-transient", WATCHER_ACTOR);
      expect(res.state).toBe(SettlementWatchState.FINALIZED);
      expect(attempts).toBe(3);
    });

    it("marks settlement WATCH_DEGRADED when RPC retries are exhausted and handles permanent FAILED_ON_CHAIN", async () => {
      service.setChainReader({
        getLatestLedger: async () => {
          throw new TransientSettlementWatchError("Horizon unreachable");
        },
        getTransactionFinality: async () => ({ status: "PENDING" }),
      });

      service.registerSettlement(
        {
          paymentId: "pay-degraded",
          operationId: "op-degraded",
          ownerId: "owner-alice",
          transactionHash: "tx-degraded",
          ledgerSequence: 100,
          ledgerHash: "hash-100",
          amount: "10.00",
          asset: "XLM",
        },
        WATCHER_ACTOR,
      );

      const degraded = await service.pollSettlement(
        "pay-degraded",
        WATCHER_ACTOR,
      );
      expect(degraded.state).toBe(SettlementWatchState.WATCH_DEGRADED);
      expect(degraded.consecutiveFailures).toBe(3);

      // Permanent on-chain failure
      service.setChainReader(reader);
      txStatusMap.set("tx-degraded", {
        status: "FAILED_ON_CHAIN",
        reason: "tx_insufficient_balance",
      });
      const failed = await service.pollSettlement(
        "pay-degraded",
        WATCHER_ACTOR,
      );
      expect(failed.state).toBe(SettlementWatchState.SETTLEMENT_FAILED);
      expect(failed.lastError).toBe("tx_insufficient_balance");
    });

    it("validates error guards for invalid confirmations, missing reader, unknown payment, and invalid retry state", async () => {
      expect(() =>
        service.registerSettlement(
          {
            paymentId: "bad-conf",
            operationId: "op-bad",
            ownerId: "owner-alice",
            transactionHash: "tx-bad",
            ledgerSequence: 1,
            ledgerHash: "h1",
            amount: "1",
            asset: "XLM",
            requiredConfirmations: 0,
          },
          WATCHER_ACTOR,
        ),
      ).toThrow("requiredConfirmations");

      const unconfigured = new SettlementFinalityWatcherService({
        retryDelayMs: 1,
      });
      unconfigured.registerSettlement(
        {
          paymentId: "no-reader",
          operationId: "op-nr",
          ownerId: "owner-alice",
          transactionHash: "tx-nr",
          ledgerSequence: 1,
          ledgerHash: "h1",
          amount: "1",
          asset: "XLM",
        },
        WATCHER_ACTOR,
      );
      await expect(
        unconfigured.pollSettlement("no-reader", WATCHER_ACTOR),
      ).rejects.toThrow("SettlementChainReader is not configured");

      await expect(
        service.pollSettlement("does-not-exist", WATCHER_ACTOR),
      ).rejects.toThrow("Settlement not found");

      await expect(
        service.retryRollback("does-not-exist", ADMIN_ACTOR),
      ).rejects.toThrow("Settlement not found");

      service.registerSettlement(
        {
          paymentId: "watching-only",
          operationId: "op-w",
          ownerId: "owner-alice",
          transactionHash: "tx-w",
          ledgerSequence: 1,
          ledgerHash: "h1",
          amount: "1",
          asset: "XLM",
        },
        WATCHER_ACTOR,
      );
      await expect(
        service.retryRollback("watching-only", ADMIN_ACTOR),
      ).rejects.toThrow("Cannot retry rollback");
    });
  });

  describe("authorization paths", () => {
    it("enforces role and owner isolation on reads and writes", () => {
      expect(() =>
        service.registerSettlement(
          {
            paymentId: "pay-auth",
            operationId: "op-auth",
            ownerId: "owner-alice",
            transactionHash: "tx-auth",
            ledgerSequence: 10,
            ledgerHash: "h10",
            amount: "5",
            asset: "XLM",
          },
          OWNER_ACTOR,
        ),
      ).toThrow(SettlementAuthorizationError);

      service.registerSettlement(
        {
          paymentId: "pay-auth",
          operationId: "op-auth",
          ownerId: "owner-alice",
          transactionHash: "tx-auth",
          ledgerSequence: 10,
          ledgerHash: "h10",
          amount: "5",
          asset: "XLM",
        },
        ADMIN_ACTOR,
      );

      // Owner and admin can read; other user cannot
      expect(service.getSettlement("pay-auth", OWNER_ACTOR)?.paymentId).toBe(
        "pay-auth",
      );
      expect(service.getSettlement("pay-auth", ADMIN_ACTOR)?.paymentId).toBe(
        "pay-auth",
      );
      expect(service.getSettlement("missing", ADMIN_ACTOR)).toBeNull();
      expect(() => service.getSettlement("pay-auth", OTHER_USER)).toThrow(
        SettlementAuthorizationError,
      );
      expect(() =>
        service.getSettlement("pay-auth", null as unknown as SettlementActor),
      ).toThrow(SettlementAuthorizationError);
    });
  });
});
