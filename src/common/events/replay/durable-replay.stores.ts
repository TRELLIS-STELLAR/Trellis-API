import { Repository } from "typeorm";
import {
  CheckpointStore,
  ProjectionCheckpoint,
  ProjectionStore,
  PublishedProjection,
} from "./event-replay";
import {
  ProjectionCheckpointEntity,
  ProjectionReplayStateEntity,
} from "./entities/projection-replay.entity";

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Durable checkpoint store for projection rebuilds (#606).
 *
 * Rows are keyed by (projection, version). A successor with the same key
 * overwrites the checkpoint (save is an upsert), so repeated checkpoints
 * during one rebuild never grow unbounded.
 */
export class TypeOrmCheckpointStore implements CheckpointStore {
  constructor(
    private readonly repo: Repository<ProjectionCheckpointEntity>,
  ) {}

  async load(
    projection: string,
    version: number,
  ): Promise<ProjectionCheckpoint | null> {
    const row = await this.repo.findOne({ where: { projection, version } });
    if (!row) return null;
    return {
      projection: row.projection,
      version: row.version,
      sequence: row.sequence,
      state: structuredClone(row.state),
      savedAt: toIso(row.savedAt),
      lastHash: row.lastHash ?? null,
    };
  }

  async save(checkpoint: ProjectionCheckpoint): Promise<void> {
    await this.repo.save(
      this.repo.create({
        projection: checkpoint.projection,
        version: checkpoint.version,
        sequence: checkpoint.sequence,
        state: structuredClone(checkpoint.state),
        savedAt: new Date(checkpoint.savedAt),
        lastHash: checkpoint.lastHash ?? null,
      }),
    );
  }

  async clear(projection: string, version: number): Promise<void> {
    await this.repo.delete({ projection, version });
  }
}

/**
 * Durable projection store with blue/green publish and one rollback level
 * (#606). `swap` atomically stores the new active version and the previous
 * active version in the same row; `rollback` restores it and clears the
 * previous slot.
 */
export class TypeOrmProjectionStore implements ProjectionStore {
  constructor(
    private readonly repo: Repository<ProjectionReplayStateEntity>,
  ) {}

  async getActive(projection: string): Promise<PublishedProjection | null> {
    const row = await this.repo.findOne({ where: { projection } });
    return row ? this.toPublished(row) : null;
  }

  async swap(next: PublishedProjection): Promise<PublishedProjection | null> {
    const existing = await this.repo.findOne({
      where: { projection: next.projection },
    });
    const prior = existing ? this.toPublished(existing) : null;

    await this.repo.save(
      this.repo.create({
        projection: next.projection,
        version: next.version,
        sequence: next.sequence,
        state: structuredClone(next.state),
        stateHash: next.stateHash,
        publishedAt: new Date(next.publishedAt),
        previousVersion: prior?.version ?? null,
        previousSequence: prior?.sequence ?? null,
        previousState: prior ? structuredClone(prior.state) : null,
        previousStateHash: prior?.stateHash ?? null,
        previousPublishedAt: prior ? new Date(prior.publishedAt) : null,
      }),
    );
    return prior;
  }

  async rollback(projection: string): Promise<PublishedProjection | null> {
    const row = await this.repo.findOne({ where: { projection } });
    if (!row || row.previousVersion === null || row.previousVersion === undefined) {
      return null;
    }

    const restored: PublishedProjection = {
      projection: row.projection,
      version: row.previousVersion,
      sequence: row.previousSequence ?? row.sequence,
      state: structuredClone(row.previousState),
      stateHash: row.previousStateHash ?? "",
      publishedAt: toIso(row.previousPublishedAt ?? row.publishedAt),
    };

    await this.repo.save({
      ...row,
      version: restored.version,
      sequence: restored.sequence,
      state: restored.state,
      stateHash: restored.stateHash,
      publishedAt: new Date(restored.publishedAt),
      previousVersion: null,
      previousSequence: null,
      previousState: null,
      previousStateHash: null,
      previousPublishedAt: null,
    });
    return restored;
  }

  private toPublished(
    row: ProjectionReplayStateEntity,
  ): PublishedProjection {
    return {
      projection: row.projection,
      version: row.version,
      sequence: row.sequence,
      state: structuredClone(row.state),
      stateHash: row.stateHash,
      publishedAt: toIso(row.publishedAt),
    };
  }
}
