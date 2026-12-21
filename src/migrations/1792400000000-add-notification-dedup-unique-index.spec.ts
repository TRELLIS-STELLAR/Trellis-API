import { AddNotificationDedupUniqueIndex1792400000000 } from "./1792400000000-add-notification-dedup-unique-index";

function mockQueryRunner() {
  return { query: jest.fn().mockResolvedValue(undefined) } as any;
}

describe("AddNotificationDedupUniqueIndex1792400000000", () => {
  const migration = new AddNotificationDedupUniqueIndex1792400000000();

  it("creates a partial unique index over active dedup keys", async () => {
    const q = mockQueryRunner();
    await migration.up(q);
    const sql = q.query.mock.calls.map(([s]: [string]) => s).join("\n");
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "UQ_notifications_user_dedup_active"');
    expect(sql).toContain('("userId", "deduplicationKey")');
    expect(sql).toContain('"deduplicationKey" IS NOT NULL');
    expect(sql).toContain('"deleted" = false');
  });

  it("drops the index on revert", async () => {
    const q = mockQueryRunner();
    await migration.down(q);
    expect(q.query).toHaveBeenCalledWith(
      'DROP INDEX IF EXISTS "UQ_notifications_user_dedup_active"',
    );
  });
});
