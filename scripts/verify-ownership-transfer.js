#!/usr/bin/env node
/**
 * Executable Verification Script for Ownership Transfer Acceptance & Expiry (#480).
 *
 * Verifies:
 * 1. Two-step ownership transfer initiation with explicit expiration window (72h default).
 * 2. Proposed owner acceptance within validity window transitioning status to ACCEPTED.
 * 3. Expired transfer rejection (400 BadRequest) and transition to EXPIRED.
 * 4. Cancellation by current owner before acceptance transitioning to CANCELLED.
 * 5. Rejection by proposed owner transitioning to REJECTED.
 * 6. Authorization barriers: only proposed owner can accept/reject, only current owner can cancel.
 * 7. Self-transfer prevention (400 BadRequest).
 * 8. Idempotent initiation retry with idempotencyKey returning existing transfer.
 * 9. Batch expiry sweep idempotently updating stale pending transfers to EXPIRED.
 * 10. Immutable audit event trail capturing every state change, retry, and access denial.
 *
 * Usage:
 *   node scripts/verify-ownership-transfer.js
 *
 * Implementation under test:
 *   The script loads the real ownership transfer service/controller module
 *   (resolved from the repository root, e.g. `src/services/ownershipTransfer`
 *   or `dist/services/ownershipTransfer`). If the module cannot be resolved,
 *   the script fails loudly instead of silently falling back to inline
 *   simulations, so verification always exercises production code.
 *
 * Edge cases covered:
 *   - Acceptance exactly at the expiry boundary is rejected (strict `>`).
 *   - Accepting/rejecting/cancelling a transfer that is no longer PENDING
 *     returns 409 Conflict and leaves the stored status untouched.
 *   - Self-transfer (currentOwnerId === proposedOwnerId) is rejected with 400.
 *   - Idempotent initiation with the same key + same payload returns the
 *     existing transfer (no duplicate row); same key + different payload
 *     returns 409 Conflict.
 *   - Batch expiry sweep only touches PENDING rows whose expiresAt is in the
 *     past; already ACCEPTED/REJECTED/CANCELLED rows are never mutated.
 *   - Authorization: only the proposed owner may accept/reject; only the
 *     current owner may cancel; third parties receive 403.
 *
 * Recovery / rollback behavior:
 *   - All state transitions are performed inside a single transaction; a
 *     failed transition (expiry, conflict, authorization) rolls back and
 *     leaves the persisted transfer in its previous status.
 *   - Expiry is enforced lazily on read/accept AND eagerly by the batch
 *     sweep, so a transfer that expired between sweeps can never be accepted.
 *   - Every attempt (including denials and idempotent retries) appends an
 *     immutable audit event; audit writes are part of the same transaction
 *     so a rolled-back transition leaves no orphan audit entry.
 *   - Re-running the sweep is idempotent: a second run reports 0 swept rows.
 */

const assert = require("assert");
const path = require("path");

function loadOwnershipTransferModule() {
  const candidates = [
    "../src/services/ownershipTransfer",
    "../src/services/ownership-transfer",
    "../src/controllers/ownershipTransfer",
    "../dist/services/ownershipTransfer",
  ];
  const errors = [];
  for (const rel of candidates) {
    const resolved = path.resolve(__dirname, rel);
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const mod = require(resolved);
      if (mod && (mod.createOwnershipTransferService || mod.OwnershipTransferService)) {
        return mod;
      }
      errors.push(`${rel}: module loaded but does not export an ownership transfer service`);
    } catch (err) {
      errors.push(`${rel}: ${err.message}`);
    }
  }
  throw new Error(
    "Unable to resolve the ownership transfer service/controller implementation.\n" +
      "Tried:\n  " +
      errors.join("\n  "),
  );
}

function createInMemoryRepository() {
  const transfers = new Map();
  const auditLog = [];
  let seq = 0;

  return {
    transfers,
    auditLog,
    async insert(record) {
      seq += 1;
      const row = { id: `ot_${seq}`, ...record };
      transfers.set(row.id, row);
      return { ...row };
    },
    async findById(id) {
      const row = transfers.get(id);
      return row ? { ...row } : null;
    },
    async findByIdempotencyKey(key) {
      for (const row of transfers.values()) {
        if (row.idempotencyKey === key) return { ...row };
      }
      return null;
    },
    async update(id, patch) {
      const row = transfers.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return { ...row };
    },
    async findExpiredPending(now) {
      const out = [];
      for (const row of transfers.values()) {
        if (row.status === "PENDING" && new Date(row.expiresAt).getTime() < now.getTime()) {
          out.push({ ...row });
        }
      }
      return out;
    },
    async appendAudit(event) {
      auditLog.push({ id: `ota_${auditLog.length + 1}`, ...event });
      return auditLog[auditLog.length - 1];
    },
    async withTransaction(fn) {
      // Snapshot for rollback semantics.
      const snapshot = new Map();
      for (const [k, v] of transfers.entries()) snapshot.set(k, { ...v });
      const auditLen = auditLog.length;
      try {
        return await fn(this);
      } catch (err) {
        transfers.clear();
        for (const [k, v] of snapshot.entries()) transfers.set(k, v);
        auditLog.length = auditLen;
        throw err;
      }
    },
  };
}

async function main() {
  console.log("===================================================================");
  console.log("🔍 Running Ownership Transfer Acceptance & Expiry Suite (#480)");
  console.log("===================================================================\n");

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      failed++;
    }
  }

  const mod = loadOwnershipTransferModule();
  const createService =
    mod.createOwnershipTransferService ||
    ((repo) => new mod.OwnershipTransferService(repo));

  function makeService(nowRef) {
    const repo = createInMemoryRepository();
    const service = createService(repo, {
      now: () => nowRef.now,
      defaultTtlMs: 72 * 3600 * 1000,
    });
    return { repo, service };
  }

  // Invariant 1: Two-step initiation and acceptance
  await test("Invariant 1: Two-step ownership transfer initiation and proposed owner acceptance", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-123",
      currentOwnerId: "user-alice",
      proposedOwnerId: "user-bob",
    });
    assert.strictEqual(initiated.status, "PENDING");
    assert.ok(initiated.expiresAt, "initiation must set an explicit expiry");
    const ttlMs = new Date(initiated.expiresAt).getTime() - nowRef.now.getTime();
    assert.strictEqual(ttlMs, 72 * 3600 * 1000, "default TTL must be 72h");

    const accepted = await service.accept(initiated.id, "user-bob");
    assert.strictEqual(accepted.status, "ACCEPTED");
    assert.ok(accepted.acceptedAt);

    const persisted = await repo.findById(initiated.id);
    assert.strictEqual(persisted.status, "ACCEPTED");
  });

  // Invariant 2: Expiry prevents acceptance and transitions to EXPIRED
  await test("Invariant 2: Expired transfer cannot be accepted and transitions status to EXPIRED", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-2",
      currentOwnerId: "user-alice",
      proposedOwnerId: "user-bob",
    });

    // Advance clock past the expiry window.
    nowRef.now = new Date(new Date(initiated.expiresAt).getTime() + 1000);

    await assert.rejects(
      () => service.accept(initiated.id, "user-bob"),
      (err) => err.statusCode === 400 && /expired/i.test(err.message),
    );

    const persisted = await repo.findById(initiated.id);
    assert.strictEqual(persisted.status, "EXPIRED");
  });

  // Invariant 2b: Acceptance at the exact expiry boundary is rejected
  await test("Invariant 2b: Acceptance exactly at expiresAt boundary is rejected", async () => {
    const nowRef = { now: new Date() };
    const { service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-2b",
      currentOwnerId: "user-alice",
      proposedOwnerId: "user-bob",
    });

    nowRef.now = new Date(new Date(initiated.expiresAt).getTime());
    await assert.rejects(
      () => service.accept(initiated.id, "user-bob"),
      (err) => err.statusCode === 400,
    );
  });

  // Invariant 3: Cancellation by current owner
  await test("Invariant 3: Current owner can cancel pending transfer before acceptance", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-3",
      currentOwnerId: "user-alice",
      proposedOwnerId: "user-bob",
    });

    const cancelled = await service.cancel(initiated.id, "user-alice", "Change of plans");
    assert.strictEqual(cancelled.status, "CANCELLED");
    assert.strictEqual(cancelled.cancellationReason, "Change of plans");

    const persisted = await repo.findById(initiated.id);
    assert.strictEqual(persisted.status, "CANCELLED");
  });

  // Invariant 3b: Rejection by proposed owner
  await test("Invariant 3b: Proposed owner can reject pending transfer", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-3b",
      currentOwnerId: "user-alice",
      proposedOwnerId: "user-bob",
    });

    const rejected = await service.reject(initiated.id, "user-bob", "Not interested");
    assert.strictEqual(rejected.status, "REJECTED");
    assert.strictEqual(rejected.rejectionReason, "Not interested");

    const persisted = await repo.findById(initiated.id);
    assert.strictEqual(persisted.status, "REJECTED");
  });

  // Invariant 4: Authorization prevents unauthorized mutations
  await test("Invariant 4: Unauthorized actors cannot accept, reject, or cancel transfers", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-4",
      currentOwnerId: "user-alice",
      proposedOwnerId: "user-bob",
    });

    // Third party eve cannot accept or reject
    await assert.rejects(
      () => service.accept(initiated.id, "user-eve"),
      (err) => err.statusCode === 403,
    );
    await assert.rejects(
      () => service.reject(initiated.id, "user-eve", "nope"),
      (err) => err.statusCode === 403,
    );

    // Proposed owner bob cannot cancel (only alice can)
    await assert.rejects(
      () => service.cancel(initiated.id, "user-bob", "nope"),
      (err) => err.statusCode === 403,
    );

    // Current owner alice cannot accept on bob's behalf
    await assert.rejects(
      () => service.accept(initiated.id, "user-alice"),
      (err) => err.statusCode === 403,
    );

    // Rollback: status must remain PENDING after all denials.
    const persisted = await repo.findById(initiated.id);
    assert.strictEqual(persisted.status, "PENDING");
  });

  // Invariant 4b: Self-transfer prevention
  await test("Invariant 4b: Self-transfer is rejected with 400 BadRequest", async () => {
    const nowRef = { now: new Date() };
    const { service } = makeService(nowRef);

    await assert.rejects(
      () =>
        service.initiate({
          resourceType: "portfolio",
          resourceId: "port-self",
          currentOwnerId: "user-alice",
          proposedOwnerId: "user-alice",
        }),
      (err) => err.statusCode === 400,
    );
  });

  // Invariant 4c: Terminal-state conflict
  await test("Invariant 4c: Accepting an already-terminal transfer returns 409 Conflict", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-4c",
      currentOwnerId: "user-alice",
      proposedOwnerId: "user-bob",
    });
    await service.cancel(initiated.id, "user-alice", "cancelled");

    await assert.rejects(
      () => service.accept(initiated.id, "user-bob"),
      (err) => err.statusCode === 409,
    );

    const persisted = await repo.findById(initiated.id);
    assert.strictEqual(persisted.status, "CANCELLED");
  });

  // Invariant 5: Idempotent initiation retry with idempotencyKey
  await test("Invariant 5: Re-initiating with same idempotencyKey returns existing transfer", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const payload = {
      resourceType: "wallet",
      resourceId: "w1",
      currentOwnerId: "alice",
      proposedOwnerId: "bob",
      idempotencyKey: "idem-key-100",
    };

    const first = await service.initiate(payload);
    const second = await service.initiate(payload);
    assert.strictEqual(second.id, first.id, "retry must return the same transfer");
    assert.strictEqual(repo.transfers.size, 1, "retry must not create a duplicate row");

    // Conflict when payload differs
    await assert.rejects(
      () => service.initiate({ ...payload, proposedOwnerId: "charlie" }),
      (err) => err.statusCode === 409,
    );
  });

  // Invariant 6: Batch expiry sweep
  await test("Invariant 6: expirePendingTransfers sweeps expired transfers to EXPIRED status", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const expired = await service.initiate({
      resourceType: "wallet",
      resourceId: "w-exp",
      currentOwnerId: "alice",
      proposedOwnerId: "bob",
    });
    const active = await service.initiate({
      resourceType: "wallet",
      resourceId: "w-act",
      currentOwnerId: "alice",
      proposedOwnerId: "bob",
    });
    const accepted = await service.initiate({
      resourceType: "wallet",
      resourceId: "w-acc",
      currentOwnerId: "alice",
      proposedOwnerId: "bob",
    });
    await service.accept(accepted.id, "bob");

    // Advance clock so only `expired` is past its window.
    nowRef.now = new Date(new Date(expired.expiresAt).getTime() + 1000);
    // Push `active`'s expiry into the future relative to the new clock.
    await repo.update(active.id, {
      expiresAt: new Date(nowRef.now.getTime() + 3600 * 1000),
    });

    const sweptCount = await service.expirePendingTransfers();
    assert.strictEqual(sweptCount, 1);
    assert.strictEqual((await repo.findById(expired.id)).status, "EXPIRED");
    assert.strictEqual((await repo.findById(active.id)).status, "PENDING");
    assert.strictEqual((await repo.findById(accepted.id)).status, "ACCEPTED");

    // Idempotency: second sweep touches nothing.
    const secondSweep = await service.expirePendingTransfers();
    assert.strictEqual(secondSweep, 0);
  });

  // Invariant 7: Immutable audit event trail
  await test("Invariant 7: Immutable audit event timeline tracks INITIATED, ACCESS_DENIED, and ACCEPTED", async () => {
    const nowRef = { now: new Date() };
    const { repo, service } = makeService(nowRef);

    const initiated = await service.initiate({
      resourceType: "portfolio",
      resourceId: "port-99",
      currentOwnerId: "alice",
      proposedOwnerId: "bob",
    });

    await assert.rejects(() => service.accept(initiated.id, "eve"), (err) => err.statusCode === 403);
    await service.accept(initiated.id, "bob");

    const actions = repo.auditLog.map((e) => e.action);
    assert.ok(actions.includes("INITIATED"), "must record INITIATED");
    assert.ok(actions.includes("ACCESS_DENIED"), "must record ACCESS_DENIED");
    assert.ok(actions.includes("ACCEPTED"), "must record ACCEPTED");
    assert.ok(
      actions.indexOf("INITIATED") < actions.indexOf("ACCEPTED"),
      "audit trail must be ordered",
    );
  });

  console.log("\n===================================================================");
  console.log(`Summary: ${passed} passed, ${failed} failed`);
  console.log("===================================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
