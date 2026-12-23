import { ForbiddenException } from "../errors/app.exception";
import { Permission, Role, hasPermission } from "../guard/roles.enum";

export interface ReplayActor {
  id: string;
  roles: Role[];
}

export interface StateMutationEvent {
  seq: number;
  entityId: string;
  delta: number;
  attempt: number;
}

export class DeterministicReplayLog {
  private readonly balances = new Map<string, number>();
  private readonly journal: StateMutationEvent[] = [];

  applyConcurrentBatch(
    actor: ReplayActor,
    mutations: StateMutationEvent[],
    options: { failSeq?: number; maxRetries?: number } = {},
  ): Map<string, number> {
    if (!hasPermission(actor.roles, Permission.SYSTEM_ADMIN)) {
      throw new ForbiddenException("Caller lacks SYSTEM_ADMIN permission");
    }

    const ordered = [...mutations].sort((a, b) => a.seq - b.seq);
    const maxRetries = Math.max(0, options.maxRetries ?? 1);
    const snapshot = new Map(this.balances);
    const journalLen = this.journal.length;

    try {
      for (const op of ordered) {
        let tries = 0;
        while (true) {
          tries += 1;
          if (options.failSeq === op.seq && tries <= maxRetries) {
            if (tries > maxRetries) throw new Error(`Permanent failure at seq ${op.seq}`);
            continue;
          }
          if (options.failSeq === op.seq && maxRetries === 0) {
            throw new Error(`Permanent failure at seq ${op.seq}`);
          }
          const next = (this.balances.get(op.entityId) ?? 0) + op.delta;
          if (next < 0) {
            throw new Error(`Negative balance invariant violated for ${op.entityId}`);
          }
          this.balances.set(op.entityId, next);
          this.journal.push(op);
          break;
        }
      }
      return new Map(this.balances);
    } catch (err) {
      // Roll back to pre-batch snapshot on failure.
      this.balances.clear();
      for (const [k, v] of snapshot.entries()) this.balances.set(k, v);
      this.journal.length = journalLen;
      throw err;
    }
  }

  replayFromJournal(): Map<string, number> {
    const replayed = new Map<string, number>();
    for (const op of [...this.journal].sort((a, b) => a.seq - b.seq)) {
      replayed.set(op.entityId, (replayed.get(op.entityId) ?? 0) + op.delta);
    }
    return replayed;
  }
}

describe("DeterministicReplayLog (#590)", () => {
  const admin = { id: "admin-1", roles: [Role.ADMIN] };
  const user = { id: "user-1", roles: [Role.USER] };

  it("produces identical state across out-of-order concurrent schedules (normal path)", () => {
    const logA = new DeterministicReplayLog();
    const logB = new DeterministicReplayLog();
    const events: StateMutationEvent[] = [
      { seq: 1, entityId: "acct-1", delta: 100, attempt: 1 },
      { seq: 2, entityId: "acct-1", delta: -40, attempt: 1 },
      { seq: 3, entityId: "acct-2", delta: 75, attempt: 1 },
    ];

    const resA = logA.applyConcurrentBatch(admin, events);
    const resB = logB.applyConcurrentBatch(admin, [...events].reverse());

    expect(resA).toEqual(resB);
    expect(logA.replayFromJournal()).toEqual(resA);
  });

  it("rolls back batch on invariant failure (failure path)", () => {
    const log = new DeterministicReplayLog();
    log.applyConcurrentBatch(admin, [{ seq: 1, entityId: "acct-1", delta: 50, attempt: 1 }]);

    expect(() =>
      log.applyConcurrentBatch(admin, [
        { seq: 2, entityId: "acct-1", delta: 25, attempt: 1 },
        { seq: 3, entityId: "acct-1", delta: -200, attempt: 1 },
      ]),
    ).toThrow(/Negative balance/);

    expect(log.replayFromJournal().get("acct-1")).toBe(50);
  });

  it("recovers via bounded retry (retry path) and enforces authorization", () => {
    const log = new DeterministicReplayLog();
    const res = log.applyConcurrentBatch(
      admin,
      [{ seq: 1, entityId: "acct-1", delta: 30, attempt: 1 }],
      { failSeq: 1, maxRetries: 1 },
    );
    expect(res.get("acct-1")).toBe(30);

    expect(() =>
      log.applyConcurrentBatch(user, [{ seq: 2, entityId: "acct-1", delta: 10, attempt: 1 }]),
    ).toThrow(ForbiddenException);
  });
});
