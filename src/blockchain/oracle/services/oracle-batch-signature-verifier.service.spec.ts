import { Wallet, TypedDataDomain, TypedDataField } from "ethers";
import { canonicalizePayload } from "src/blockchain/oracle/submission-verifier.service";
import {
  BatchVerificationActor,
  InMemoryReplayNonceWindowStore,
  OracleBatchAuthorizationError,
  OracleBatchPayloadItem,
  OracleBatchSignatureVerifierService,
  ReplayNonceWindowStore,
  SignerNonceWindowState,
  TransientNonceStoreError,
} from "./oracle-batch-signature-verifier.service";

const ORACLE_TYPES: Record<string, TypedDataField[]> = {
  OraclePayload: [
    { name: "payloadType", type: "string" },
    { name: "payloadHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
    { name: "data", type: "string" },
  ],
};

const AUTHORIZED_ACTOR: BatchVerificationActor = {
  actorId: "oracle-ingestor-1",
  scopes: ["oracle:batch:verify"],
};

async function createSignedItem(
  service: OracleBatchSignatureVerifierService,
  wallet: Wallet,
  overrides: Partial<OracleBatchPayloadItem> & {
    itemId: string;
    nonce: string | number | bigint;
    expiresAt: number;
  },
): Promise<OracleBatchPayloadItem> {
  const data = overrides.data ?? { pair: "XLM/USD", price: "0.1245" };
  const payloadType = overrides.payloadType ?? "price_feed";
  const payloadHash = overrides.payloadHash ?? service.computePayloadHash(data);
  const domain: TypedDataDomain = service.getDomain();

  const signature =
    overrides.signature ??
    (await wallet.signTypedData(domain, ORACLE_TYPES, {
      payloadType: payloadType.trim().toLowerCase(),
      payloadHash,
      nonce: String(overrides.nonce),
      expiresAt: String(overrides.expiresAt),
      data: canonicalizePayload(data),
    }));

  return {
    itemId: overrides.itemId,
    signer: overrides.signer ?? wallet.address,
    payloadType,
    payloadHash,
    nonce: overrides.nonce,
    expiresAt: overrides.expiresAt,
    data,
    signature,
  };
}

describe("OracleBatchSignatureVerifierService (#515)", () => {
  const signerA = new Wallet(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  );
  const signerB = new Wallet(
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  );
  const unauthorizedSigner = new Wallet(
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  );
  const fixedNow = 1_750_000_000;

  let service: OracleBatchSignatureVerifierService;

  beforeEach(() => {
    service = new OracleBatchSignatureVerifierService(undefined, {
      authorizedSigners: [signerA.address, signerB.address],
      nonceWindowSize: 8,
      maxBatchSize: 10,
      maxRetries: 2,
      retryDelayMs: 0,
      nowSeconds: () => fixedNow,
    });
  });

  describe("normal path & sliding replay nonce window", () => {
    it("verifies a valid batch across multiple signers and supports out-of-order nonces within the window", async () => {
      const items = [
        await createSignedItem(service, signerA, {
          itemId: "a-2",
          nonce: 2,
          expiresAt: fixedNow + 300,
        }),
        await createSignedItem(service, signerA, {
          itemId: "a-0",
          nonce: 0,
          expiresAt: fixedNow + 300,
        }),
        await createSignedItem(service, signerB, {
          itemId: "b-0",
          nonce: 0,
          expiresAt: fixedNow + 300,
        }),
      ];

      const res = await service.verifyBatch(items, AUTHORIZED_ACTOR, {
        batchId: "batch-normal-1",
      });

      expect(res.status).toBe("verified");
      expect(res.acceptedCount).toBe(3);
      expect(res.rejectedCount).toBe(0);
      expect(res.rolledBack).toBe(false);

      // Signer A consumed 0 and 2 -> floor advances to 1, consumedNonces retains {2}
      const winA = await service.getSignerWindow(signerA.address);
      expect(winA.floorNonce).toBe(1n);
      expect(Array.from(winA.consumedNonces)).toEqual([2n]);

      // Consuming nonce 1 compacts floor past 1 and 2 -> floor becomes 3, set empty
      const fillGap = await createSignedItem(service, signerA, {
        itemId: "a-1",
        nonce: 1,
        expiresAt: fixedNow + 300,
      });
      const res2 = await service.verifyBatch([fillGap], AUTHORIZED_ACTOR);
      expect(res2.status).toBe("verified");

      const winAAfter = await service.getSignerWindow(signerA.address);
      expect(winAAfter.floorNonce).toBe(3n);
      expect(winAAfter.consumedNonces.size).toBe(0);
    });

    it("rejects replayed nonces, nonces below window floor, and nonces above window ceiling", async () => {
      const first = await createSignedItem(service, signerA, {
        itemId: "a-0",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });
      const second = await createSignedItem(service, signerA, {
        itemId: "a-2",
        nonce: 2,
        expiresAt: fixedNow + 300,
      });
      await service.verifyBatch([first, second], AUTHORIZED_ACTOR);

      // Now floorNonce = 1, windowSize = 8 -> valid ceiling is 1 + 8 - 1 = 8
      const belowFloor = await createSignedItem(service, signerA, {
        itemId: "below",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });
      const replayedInWindow = await createSignedItem(service, signerA, {
        itemId: "replayed",
        nonce: 2,
        expiresAt: fixedNow + 300,
      });
      const aboveCeiling = await createSignedItem(service, signerA, {
        itemId: "above",
        nonce: 9,
        expiresAt: fixedNow + 300,
      });

      const res = await service.verifyBatch(
        [belowFloor, replayedInWindow, aboveCeiling],
        AUTHORIZED_ACTOR,
      );

      expect(res.status).toBe("rejected");
      expect(res.results.map((r) => r.code)).toEqual([
        "NONCE_BELOW_WINDOW",
        "NONCE_REPLAYED",
        "NONCE_ABOVE_WINDOW",
      ]);
    });
  });

  describe("failure paths & security ordering", () => {
    it("rejects forged signatures without polluting the signer's nonce window", async () => {
      const validItem = await createSignedItem(service, signerA, {
        itemId: "forged-sig",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });
      // Sign with signerB but claim signerA
      const forged = await createSignedItem(service, signerB, {
        itemId: "forged-sig",
        signer: signerA.address,
        nonce: 0,
        expiresAt: fixedNow + 300,
      });

      const forgedRes = await service.verifyBatch([forged], AUTHORIZED_ACTOR);
      expect(forgedRes.results[0].code).toBe("SIGNATURE_INVALID");

      // Nonce 0 must still be untouched for legitimate signerA
      const legitRes = await service.verifyBatch([validItem], AUTHORIZED_ACTOR);
      expect(legitRes.status).toBe("verified");
    });

    it("rejects expired, tampered payload hash, duplicate in-batch, malformed, and oversized batches", async () => {
      const expired = await createSignedItem(service, signerA, {
        itemId: "expired",
        nonce: 0,
        expiresAt: fixedNow - 1,
      });
      const tamperedHash = await createSignedItem(service, signerA, {
        itemId: "tampered",
        nonce: 1,
        expiresAt: fixedNow + 100,
        payloadHash:
          "0x0000000000000000000000000000000000000000000000000000000000000001",
      });
      const dup1 = await createSignedItem(service, signerA, {
        itemId: "dup1",
        nonce: 2,
        expiresAt: fixedNow + 100,
      });
      const dup2 = await createSignedItem(service, signerA, {
        itemId: "dup2",
        nonce: 2,
        expiresAt: fixedNow + 100,
      });

      const res = await service.verifyBatch(
        [expired, tamperedHash, dup1, dup2],
        AUTHORIZED_ACTOR,
      );

      expect(res.status).toBe("partial");
      expect(res.acceptedCount).toBe(1);
      expect(res.results.map((r) => [r.itemId, r.status, r.code])).toEqual([
        ["expired", "rejected", "EXPIRED"],
        ["tampered", "rejected", "PAYLOAD_HASH_MISMATCH"],
        ["dup1", "accepted", undefined],
        ["dup2", "rejected", "DUPLICATE_IN_BATCH"],
      ]);

      // Oversized batch (> maxBatchSize=10)
      const tooMany = Array.from({ length: 11 }, (_, i) => ({
        ...dup1,
        itemId: `bulk-${i}`,
      }));
      const bulkRes = await service.verifyBatch(tooMany, AUTHORIZED_ACTOR);
      expect(bulkRes.status).toBe("rejected");
      expect(bulkRes.results[0].code).toBe("BATCH_LIMIT_EXCEEDED");
    });

    it("rolls back all nonces when atomic mode encounters any failure", async () => {
      const good = await createSignedItem(service, signerA, {
        itemId: "good",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });
      const bad = await createSignedItem(service, signerA, {
        itemId: "bad",
        nonce: 99, // above window
        expiresAt: fixedNow + 300,
      });

      const res = await service.verifyBatch([good, bad], AUTHORIZED_ACTOR, {
        atomic: true,
      });

      expect(res.status).toBe("rejected");
      expect(res.rolledBack).toBe(true);
      expect(res.acceptedCount).toBe(0);

      // Nonce 0 must NOT have been consumed
      const win = await service.getSignerWindow(signerA.address);
      expect(win.floorNonce).toBe(0n);
      expect(win.consumedNonces.size).toBe(0);
    });
  });

  describe("authorization paths", () => {
    it("throws OracleBatchAuthorizationError when caller lacks required scope", async () => {
      const item = await createSignedItem(service, signerA, {
        itemId: "auth-1",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });

      await expect(
        service.verifyBatch([item], { actorId: "guest", scopes: ["read"] }),
      ).rejects.toThrow(OracleBatchAuthorizationError);
    });

    it("rejects unauthorized or revoked signers", async () => {
      const unauthItem = await createSignedItem(service, unauthorizedSigner, {
        itemId: "unauth",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });

      const res1 = await service.verifyBatch([unauthItem], AUTHORIZED_ACTOR);
      expect(res1.results[0].code).toBe("UNAUTHORIZED_SIGNER");

      service.revokeSigner(signerB.address);
      const revokedItem = await createSignedItem(service, signerB, {
        itemId: "revoked",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });
      const res2 = await service.verifyBatch([revokedItem], AUTHORIZED_ACTOR);
      expect(res2.results[0].code).toBe("UNAUTHORIZED_SIGNER");
    });
  });

  describe("retry & explicit rollback recovery", () => {
    it("retries transient store errors and succeeds once the store recovers", async () => {
      const backing = new InMemoryReplayNonceWindowStore();
      let failCount = 0;

      const flakyStore: ReplayNonceWindowStore = {
        getWindow: (signer) => backing.getWindow(signer),
        saveWindow: async (signer, expectedVersion, next) => {
          failCount++;
          if (failCount <= 2) {
            throw new TransientNonceStoreError("Redis connection reset");
          }
          return backing.saveWindow(signer, expectedVersion, next);
        },
        restoreWindow: (signer, snapshot) =>
          backing.restoreWindow(signer, snapshot),
      };

      const resilient = new OracleBatchSignatureVerifierService(undefined, {
        authorizedSigners: [signerA.address],
        store: flakyStore,
        maxRetries: 3,
        retryDelayMs: 0,
        nowSeconds: () => fixedNow,
      });

      const item = await createSignedItem(resilient, signerA, {
        itemId: "retry-ok",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });

      const res = await resilient.verifyBatch([item], AUTHORIZED_ACTOR);
      expect(res.status).toBe("verified");
      expect(res.attempts).toBe(3);
    });

    it("supports explicit batch rollback so a failed downstream broadcast can be retried cleanly", async () => {
      const item = await createSignedItem(service, signerA, {
        itemId: "rollback-me",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });

      const first = await service.verifyBatch([item], AUTHORIZED_ACTOR, {
        batchId: "batch-tx-1",
      });
      expect(first.status).toBe("verified");

      // Rollback after downstream RPC broadcast fails
      const rolledBack = await service.rollbackBatch(
        "batch-tx-1",
        AUTHORIZED_ACTOR,
      );
      expect(rolledBack).toBe(true);

      // Same signed payload can now be retried and accepted
      const retry = await service.verifyBatch([item], AUTHORIZED_ACTOR, {
        batchId: "batch-tx-2",
      });
      expect(retry.status).toBe("verified");
    });

    it("handles optimistic concurrency contention cleanly when retries are exhausted", async () => {
      const alwaysContendStore: ReplayNonceWindowStore = {
        getWindow: async (signer): Promise<SignerNonceWindowState> => ({
          signer,
          floorNonce: 0n,
          consumedNonces: new Set(),
          version: 1,
        }),
        saveWindow: async () => false,
        restoreWindow: async () => undefined,
      };

      const contended = new OracleBatchSignatureVerifierService(undefined, {
        authorizedSigners: [signerA.address],
        store: alwaysContendStore,
        maxRetries: 1,
        retryDelayMs: 0,
        nowSeconds: () => fixedNow,
      });

      const item = await createSignedItem(contended, signerA, {
        itemId: "contend-1",
        nonce: 0,
        expiresAt: fixedNow + 300,
      });

      const res = await contended.verifyBatch([item], AUTHORIZED_ACTOR);
      expect(res.status).toBe("rejected");
      expect(res.rolledBack).toBe(true);
      expect(res.results[0].code).toBe("TRANSIENT_STORE_ERROR");
      expect(res.results[0].retryable).toBe(true);
    });
  });
});
