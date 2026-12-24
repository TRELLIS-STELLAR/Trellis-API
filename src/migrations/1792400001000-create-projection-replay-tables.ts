import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Durable storage for versioned projection replay (#606).
 *
 * - projection_checkpoints: resumable rebuild checkpoints keyed by
 *   (projection, version).
 * - projection_replay_state: active published projection plus one previous
 *   version for rollback, one row per projection.
 *
 * Additive and idempotent (IF NOT EXISTS).
 */
export class CreateProjectionReplayTables1792400001000
  implements MigrationInterface
{
  name = "CreateProjectionReplayTables1792400001000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "projection_checkpoints" (` +
        `"projection" varchar(200) NOT NULL, ` +
        `"version" integer NOT NULL, ` +
        `"sequence" integer NOT NULL, ` +
        `"state" jsonb NOT NULL, ` +
        `"savedAt" timestamptz NOT NULL, ` +
        `"lastHash" varchar(64), ` +
        `CONSTRAINT "PK_projection_checkpoints" PRIMARY KEY ("projection", "version")` +
        `)`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "projection_replay_state" (` +
        `"projection" varchar(200) NOT NULL, ` +
        `"version" integer NOT NULL, ` +
        `"sequence" integer NOT NULL, ` +
        `"state" jsonb NOT NULL, ` +
        `"stateHash" varchar(64) NOT NULL, ` +
        `"publishedAt" timestamptz NOT NULL, ` +
        `"previousVersion" integer, ` +
        `"previousSequence" integer, ` +
        `"previousState" jsonb, ` +
        `"previousStateHash" varchar(64), ` +
        `"previousPublishedAt" timestamptz, ` +
        `CONSTRAINT "PK_projection_replay_state" PRIMARY KEY ("projection")` +
        `)`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "projection_replay_state"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "projection_checkpoints"`);
  }
}
