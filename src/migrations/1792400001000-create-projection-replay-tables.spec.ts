import { CreateProjectionReplayTables1792400001000 } from "./1792400001000-create-projection-replay-tables";

function mockQueryRunner() {
  return { query: jest.fn().mockResolvedValue(undefined) } as any;
}

describe("CreateProjectionReplayTables1792400001000", () => {
  const migration = new CreateProjectionReplayTables1792400001000();

  it("creates checkpoint and published-projection tables idempotently", async () => {
    const q = mockQueryRunner();
    await migration.up(q);
    const sql = q.query.mock.calls.map(([s]: [string]) => s).join("\n");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "projection_checkpoints"');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "projection_replay_state"');
    expect(sql).toContain('PRIMARY KEY ("projection", "version")');
    expect(sql).toContain('PRIMARY KEY ("projection")');
    expect(sql).toContain('"previousState" jsonb');
  });

  it("drops both tables on revert", async () => {
    const q = mockQueryRunner();
    await migration.down(q);
    const sql = q.query.mock.calls.map(([s]: [string]) => s).join("\n");
    expect(sql).toContain('DROP TABLE IF EXISTS "projection_replay_state"');
    expect(sql).toContain('DROP TABLE IF EXISTS "projection_checkpoints"');
  });
});
