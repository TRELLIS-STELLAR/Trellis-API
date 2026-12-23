import { ForbiddenException } from "../common/errors/app.exception";
import { Role } from "../common/guard/roles.enum";
import { IncrementalSearchSyncService } from "./incremental-cursor-sync";

describe("IncrementalSearchSyncService (#514)", () => {
  const admin = { id: "admin-1", roles: [Role.ADMIN] };
  const user = { id: "user-1", roles: [Role.USER] };

  it("advances cursor incrementally and prunes stale documents (normal path)", () => {
    const svc = new IncrementalSearchSyncService();
    const first = svc.syncAndPrune(
      admin,
      [
        { id: "doc-old", updatedAtSeq: 1 },
        { id: "doc-new", updatedAtSeq: 5 },
      ],
      0,
    );
    expect(first).toEqual({
      previousCursor: 0,
      nextCursor: 5,
      upserted: 2,
      pruned: 0,
      attempts: 1,
    });

    const second = svc.syncAndPrune(admin, [{ id: "doc-latest", updatedAtSeq: 8 }], 4);
    expect(second.pruned).toBe(1);
    expect(svc.getIndexedIds()).toEqual(["doc-new", "doc-latest"]);
  });

  it("preserves cursor on failure and succeeds on retry", () => {
    const svc = new IncrementalSearchSyncService();
    expect(() =>
      svc.syncAndPrune(admin, [{ id: "doc-1", updatedAtSeq: 3 }], 0, {
        probe: () => {
          throw new Error("Search backend timeout");
        },
      }),
    ).toThrow(/timeout/);
    expect(svc.getCursor()).toBe(0);

    let calls = 0;
    const retried = svc.syncAndPrune(admin, [{ id: "doc-1", updatedAtSeq: 3 }], 0, {
      maxAttempts: 2,
      probe: () => {
        calls += 1;
        if (calls === 1) throw new Error("Transient");
      },
    });
    expect(retried.attempts).toBe(2);
    expect(svc.getCursor()).toBe(3);
  });

  it("rejects unauthorized callers", () => {
    const svc = new IncrementalSearchSyncService();
    expect(() => svc.syncAndPrune(user, [], 0)).toThrow(ForbiddenException);
  });
});
