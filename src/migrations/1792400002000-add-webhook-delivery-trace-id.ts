import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds a nullable indexed `traceId` column to `webhook_deliveries` so each
 * outgoing webhook delivery records the OpenTelemetry W3C trace ID propagated
 * in its `traceparent` header (#164).
 */
export class AddWebhookDeliveryTraceId1792400002000 implements MigrationInterface {
  name = "AddWebhookDeliveryTraceId1792400002000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "webhook_deliveries"
        ADD COLUMN IF NOT EXISTS "traceId" varchar(64)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_webhook_deliveries_traceId"
        ON "webhook_deliveries" ("traceId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_webhook_deliveries_traceId"`,
    );
    await queryRunner.query(`
      ALTER TABLE "webhook_deliveries"
        DROP COLUMN IF EXISTS "traceId"
    `);
  }
}
