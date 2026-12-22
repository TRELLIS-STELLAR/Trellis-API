import { QueryRunner } from "typeorm";
import { InitialBaselineSchema1700000001000 } from "./1700000001000-initial-baseline-schema";

describe("InitialBaselineSchema1700000001000", () => {
  let queryRunner: QueryRunner;
  let migration: InitialBaselineSchema1700000001000;

  beforeEach(() => {
    queryRunner = {
      query: jest.fn().mockResolvedValue(undefined),
    } as unknown as QueryRunner;
    migration = new InitialBaselineSchema1700000001000();
  });

  function calls(): string[] {
    return (queryRunner.query as jest.Mock).mock.calls.map(([sql]) =>
      String(sql),
    );
  }

  it("enables pgcrypto and uses gen_random_uuid() instead of uuid_generate_v4()", async () => {
    await migration.up(queryRunner);
    const statements = calls();
    const joined = statements.join("\n");

    expect(statements[0]).toBe('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');
    expect(joined).toContain("DEFAULT gen_random_uuid()");
    expect(joined).not.toContain("uuid_generate_v4()");
  });

  it("creates core tables required by subsequent incremental migrations", async () => {
    await migration.up(queryRunner);
    const joined = calls().join("\n");

    for (const table of [
      "users",
      "wallets",
      "refresh_tokens",
      "portfolios",
      "portfolio_assets",
      "webhook_events",
      "sensitive_action_events",
      "idempotency_records",
      "notifications",
      "invariant_reports",
    ]) {
      expect(joined).toContain(`CREATE TABLE "${table}"`);
    }
  });

  it("does not collide with tables created by dedicated migrations", async () => {
    await migration.up(queryRunner);
    const joined = calls().join("\n");

    for (const dedicatedTable of [
      "audit_logs",
      "modules",
      "tenant_module_states",
      "billing_audit_records",
      "payment_operations",
      "sensitive_action_chain_heads",
      "target_allocation_versions",
      "oracle_submission_history",
      "api_keys",
      "search_records",
      "approval_intents",
    ]) {
      expect(joined).not.toContain(`CREATE TABLE "${dedicatedTable}"`);
    }
  });

  it("leaves columns added by later ALTER TABLE migrations to those migrations", async () => {
    await migration.up(queryRunner);
    const statements = calls();

    const refreshTokensStmt = statements.find((s) =>
      s.startsWith('CREATE TABLE "refresh_tokens"'),
    );
    expect(refreshTokensStmt).toBeDefined();
    expect(refreshTokensStmt).not.toContain('"familyId"');

    const webhookEventsStmt = statements.find((s) =>
      s.startsWith('CREATE TABLE "webhook_events"'),
    );
    expect(webhookEventsStmt).toBeDefined();
    expect(webhookEventsStmt).not.toContain('"sourceSubscriptionId"');
    expect(webhookEventsStmt).not.toContain('"externalEventId"');
  });

  it("reverts foreign keys before dropping tables and drops tables before enum types", async () => {
    await migration.down(queryRunner);
    const statements = calls();

    const lastDropConstraintIdx = statements.reduce(
      (last, sql, idx) =>
        sql.startsWith("ALTER TABLE ") && sql.includes("DROP CONSTRAINT")
          ? idx
          : last,
      -1,
    );
    const firstDropTableIdx = statements.findIndex((sql) =>
      sql.startsWith("DROP TABLE "),
    );

    expect(lastDropConstraintIdx).toBeGreaterThanOrEqual(0);
    expect(firstDropTableIdx).toBeGreaterThan(lastDropConstraintIdx);

    // Every DROP TYPE for a table's enum must occur after DROP TABLE for that table.
    const dropTableIdxByName = new Map<string, number>();
    statements.forEach((sql, idx) => {
      const m = sql.match(/^DROP TABLE "([^"]+)"$/);
      if (m) dropTableIdxByName.set(m[1], idx);
    });

    statements.forEach((sql, idx) => {
      const m = sql.match(/^DROP TYPE "([^"]+)"$/);
      if (!m) return;
      const enumName = m[1];
      const owningTable = [...dropTableIdxByName.keys()].find((table) =>
        enumName.startsWith(`${table}_`),
      );
      if (owningTable) {
        expect(idx).toBeGreaterThan(dropTableIdxByName.get(owningTable)!);
      }
    });
  });
});
