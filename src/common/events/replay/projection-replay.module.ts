import { Module } from "@nestjs/common";
import { TypeOrmModule, getRepositoryToken } from "@nestjs/typeorm";
import { AuthModule } from "../../../core/auth/auth.module";
import { ProjectionReplayController } from "./projection-replay.controller";
import {
  PROJECTION_CHECKPOINT_STORE,
  PROJECTION_STORE,
  ProjectionReplayService,
} from "./projection-replay.service";
import { TypeOrmCheckpointStore, TypeOrmProjectionStore } from "./durable-replay.stores";
import {
  ProjectionCheckpointEntity,
  ProjectionReplayStateEntity,
} from "./entities/projection-replay.entity";

/**
 * Versioned event replay for rebuilding projections (#606). Exports
 * `ProjectionReplayService` so owning modules can register their projections.
 * Checkpoints and published versions are persisted through TypeORM so a
 * rebuild survives a restart and rollback works across replicas.
 */
@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature([
      ProjectionCheckpointEntity,
      ProjectionReplayStateEntity,
    ]),
  ],
  controllers: [ProjectionReplayController],
  providers: [
    ProjectionReplayService,
    {
      provide: PROJECTION_CHECKPOINT_STORE,
      useFactory: (repo) => new TypeOrmCheckpointStore(repo),
      inject: [getRepositoryToken(ProjectionCheckpointEntity)],
    },
    {
      provide: PROJECTION_STORE,
      useFactory: (repo) => new TypeOrmProjectionStore(repo),
      inject: [getRepositoryToken(ProjectionReplayStateEntity)],
    },
  ],
  exports: [ProjectionReplayService],
})
export class ProjectionReplayModule {}
