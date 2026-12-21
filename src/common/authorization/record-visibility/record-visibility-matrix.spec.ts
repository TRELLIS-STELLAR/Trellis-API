import {
  ProtectedRecord,
  RecordAccessActor,
  evaluateRecordAccess,
  fetchAuthorizedRecord,
} from "./record-visibility-auth";

describe("hidden and archived record authorization matrix", () => {
  const base = { ownerId: "user-1", tenantId: "tenant-a" };
  const active: ProtectedRecord = { ...base, id: "r-active", visibility: "ACTIVE" };
  const hidden: ProtectedRecord = { ...base, id: "r-hidden", visibility: "HIDDEN" };
  const archived: ProtectedRecord = { ...base, id: "r-archived", visibility: "ARCHIVED" };

  const admin: RecordAccessActor = { id: "admin-1", roles: ["ADMIN"], tenantId: "tenant-a" };
  const moderator: RecordAccessActor = { id: "mod-1", roles: ["moderator"], tenantId: "tenant-a" };
  const owner: RecordAccessActor = { id: "user-1", roles: ["USER"], tenantId: "tenant-a" };
  const stranger: RecordAccessActor = { id: "user-2", roles: ["USER"], tenantId: "tenant-a" };
  const otherTenantAdmin: RecordAccessActor = { id: "admin-2", roles: ["ADMIN"], tenantId: "tenant-b" };

  it("lets a moderator read, update and restore hidden records but not restore archived ones", () => {
    expect(evaluateRecordAccess(hidden, moderator, "READ").allowed).toBe(true);
    expect(evaluateRecordAccess(hidden, moderator, "UPDATE").allowed).toBe(true);
    expect(evaluateRecordAccess(hidden, moderator, "RESTORE").allowed).toBe(true);

    const archivedRestore = evaluateRecordAccess(archived, moderator, "RESTORE");
    expect(archivedRestore.allowed).toBe(false);
    expect(archivedRestore.statusCode).toBe(404);
  });

  it("keeps archived records immutable even for ADMIN and rejects restoring an active record", () => {
    const update = evaluateRecordAccess(archived, admin, "UPDATE");
    expect(update.allowed).toBe(false);
    expect(update.statusCode).toBe(403);

    const restoreActive = evaluateRecordAccess(active, admin, "RESTORE");
    expect(restoreActive.allowed).toBe(false);
    expect(restoreActive.statusCode).toBe(403);
  });

  it("returns 403 instead of 404 when masking unauthorized access is disabled", () => {
    const options = { maskUnauthorizedAsNotFound: false };
    expect(evaluateRecordAccess(hidden, stranger, "READ", options).statusCode).toBe(403);
    expect(evaluateRecordAccess(archived, owner, "RESTORE", options).statusCode).toBe(403);
    expect(evaluateRecordAccess(hidden, stranger, "READ").statusCode).toBe(404);
  });

  it("honours the owner read options and never lets owners mutate hidden records", () => {
    expect(evaluateRecordAccess(hidden, owner, "READ", { allowOwnerReadHidden: true }).allowed).toBe(true);
    expect(evaluateRecordAccess(hidden, owner, "UPDATE", { allowOwnerReadHidden: true }).allowed).toBe(false);
    expect(evaluateRecordAccess(archived, owner, "READ").allowed).toBe(true);
    expect(
      evaluateRecordAccess(archived, owner, "READ", { allowOwnerReadArchived: false }).allowed,
    ).toBe(false);
  });

  it("applies tenant isolation to non-admins only", () => {
    const outsider: RecordAccessActor = { id: "user-1", roles: ["USER"], tenantId: "tenant-b" };
    const denied = evaluateRecordAccess(active, outsider, "READ");
    expect(denied.allowed).toBe(false);
    expect(denied.statusCode).toBe(404);
    expect(evaluateRecordAccess(hidden, otherTenantAdmin, "READ").allowed).toBe(true);
  });

  it("does not retry a non-retryable fetch failure and surfaces the original error", async () => {
    const failure = Object.assign(new Error("storage corrupted"), { retryable: false });
    const fetcher = jest.fn().mockRejectedValue(failure);
    const sleep = jest.fn().mockResolvedValue(undefined);

    await expect(fetchAuthorizedRecord(fetcher, admin, "READ", { sleep })).rejects.toBe(failure);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("reports the masked status for an unauthorized fetch after a successful retry", async () => {
    const fetcher = jest
      .fn()
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce(hidden);
    const sleep = jest.fn().mockResolvedValue(undefined);

    await expect(fetchAuthorizedRecord(fetcher, stranger, "READ", { sleep })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});
