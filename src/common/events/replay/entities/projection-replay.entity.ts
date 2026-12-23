import { Column, Entity, PrimaryColumn } from "typeorm";

/**
 * Durable checkpoint of an in-progress projection rebuild (#606).
 * Keyed by projection name + target version so a crashed rebuild resumes from
 * the last applied sequence instead of starting over.
 */
@Entity("projection_checkpoints")
export class ProjectionCheckpointEntity {
  @PrimaryColumn({ type: "varchar", length: 200 })
  projection: string;

  @PrimaryColumn({ type: "int" })
  version: number;

  @Column({ type: "int" })
  sequence: number;

  @Column({ type: "jsonb" })
  state: unknown;

  @Column({ type: "timestamptz" })
  savedAt: Date;

  @Column({ type: "varchar", length: 64, nullable: true })
  lastHash?: string | null;
}

/**
 * Active published version of each projection plus one previous version kept
 * for rollback (#606). One row per projection.
 */
@Entity("projection_replay_state")
export class ProjectionReplayStateEntity {
  @PrimaryColumn({ type: "varchar", length: 200 })
  projection: string;

  @Column({ type: "int" })
  version: number;

  @Column({ type: "int" })
  sequence: number;

  @Column({ type: "jsonb" })
  state: unknown;

  @Column({ type: "varchar", length: 64 })
  stateHash: string;

  @Column({ type: "timestamptz" })
  publishedAt: Date;

  @Column({ type: "int", nullable: true })
  previousVersion?: number | null;

  @Column({ type: "int", nullable: true })
  previousSequence?: number | null;

  @Column({ type: "jsonb", nullable: true })
  previousState?: unknown;

  @Column({ type: "varchar", length: 64, nullable: true })
  previousStateHash?: string | null;

  @Column({ type: "timestamptz", nullable: true })
  previousPublishedAt?: Date | null;
}
