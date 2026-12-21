import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Database-level guard for notification deduplication (#610).
 *
 * The service checks for an existing notification before inserting, but two
 * concurrent requests can both pass that read and insert a row each. A partial
 * unique index closes that race: at most one non-deleted notification can
 * exist per (userId, deduplicationKey). Soft-deleted rows and rows without a
 * key are excluded so a key can be reused after a notification is deleted and
 * notifications without deduplication keys are unaffected.
 *
 * Additive and idempotent: IF NOT EXISTS makes a re-run a no-op.
 */
export class AddNotificationDedupUniqueIndex1792400000000
  implements MigrationInterface
{
  name = "AddNotificationDedupUniqueIndex1792400000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_notifications_user_dedup_active" ` +
        `ON "notifications" ("userId", "deduplicationKey") ` +
        `WHERE "deduplicationKey" IS NOT NULL AND "deleted" = false`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_notifications_user_dedup_active"`,
    );
  }
}
