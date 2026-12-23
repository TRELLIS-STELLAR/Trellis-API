import { AddWebhookDeliveryTraceId1792400002000 } from "./1792400002000-add-webhook-delivery-trace-id";

describe("AddWebhookDeliveryTraceId1792400002000", () => {
  const migration = new AddWebhookDeliveryTraceId1792400002000();
  let queryRunner: { query: jest.Mock };

  beforeEach(() => {
    queryRunner = { query: jest.fn().mockResolvedValue(undefined) };
  });

  it("has a stable migration name", () => {
    expect(migration.name).toBe("AddWebhookDeliveryTraceId1792400002000");
  });

  it("up() adds the nullable traceId column and index idempotently", async () => {
    await migration.up(queryRunner as never);

    expect(queryRunner.query).toHaveBeenCalledTimes(2);
    const alterSql = queryRunner.query.mock.calls[0][0] as string;
    const indexSql = queryRunner.query.mock.calls[1][0] as string;

    expect(alterSql).toContain('ALTER TABLE "webhook_deliveries"');
    expect(alterSql).toContain(
      'ADD COLUMN IF NOT EXISTS "traceId" varchar(64)',
    );
    expect(indexSql).toContain(
      'CREATE INDEX IF NOT EXISTS "IDX_webhook_deliveries_traceId"',
    );
    expect(indexSql).toContain('ON "webhook_deliveries" ("traceId")');
  });

  it("down() drops the index and traceId column idempotently", async () => {
    await migration.down(queryRunner as never);

    expect(queryRunner.query).toHaveBeenCalledTimes(2);
    const dropIndexSql = queryRunner.query.mock.calls[0][0] as string;
    const dropColumnSql = queryRunner.query.mock.calls[1][0] as string;

    expect(dropIndexSql).toContain(
      'DROP INDEX IF EXISTS "IDX_webhook_deliveries_traceId"',
    );
    expect(dropColumnSql).toContain('ALTER TABLE "webhook_deliveries"');
    expect(dropColumnSql).toContain('DROP COLUMN IF EXISTS "traceId"');
  });
});
