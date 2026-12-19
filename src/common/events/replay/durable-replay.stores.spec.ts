import { TypeOrmCheckpointStore, TypeOrmProjectionStore } from "./durable-replay.stores";
import {
  ProjectionCheckpointEntity,
  ProjectionReplayStateEntity,
} from "./entities/projection-replay.entity";

function checkpointRepo() {
  const rows = new Map<string, ProjectionCheckpointEntity>();
  const key = (projection: string, version: number) =>
    `${projection}@${version}`;
  return {
    rows,
    repo: {
      findOne: jest.fn(async ({ where }) =>
        rows.get(key(where.projection, where.version)) ?? null,
      ),
      create: jest.fn((x) => x),
      save: jest.fn(async (row) => {
        rows.set(key(row.projection, row.version), { ...row });
        return row;
      }),
      delete: jest.fn(async ({ projection, version }) => {
        rows.delete(key(projection, version));
      }),
    },
  };
}

function stateRepo() {
  const rows = new Map<string, ProjectionReplayStateEntity>();
  return {
    rows,
    repo: {
      findOne: jest.fn(async ({ where }) => rows.get(where.projection) ?? null),
      create: jest.fn((x) => x),
      save: jest.fn(async (row) => {
        rows.set(row.projection, { ...row });
        return row;
      }),
    },
  };
}

describe("Durable projection replay stores (#606)", () => {
  it("saves, loads and clears checkpoints per projection version", async () => {
    const { repo } = checkpointRepo();
    const store = new TypeOrmCheckpointStore(repo as any);

    await store.save({
      projection: "user-directory",
      version: 1,
      sequence: 42,
      state: { users: { u1: { role: "USER" } } },
      savedAt: "2026-12-19T10:00:00.000Z",
      lastHash: "abc",
    });

    const loaded = await store.load("user-directory", 1);
    expect(loaded).toMatchObject({
      projection: "user-directory",
      version: 1,
      sequence: 42,
      state: { users: { u1: { role: "USER" } } },
      savedAt: "2026-12-19T10:00:00.000Z",
      lastHash: "abc",
    });
    // A different version has its own checkpoint.
    expect(await store.load("user-directory", 2)).toBeNull();

    await store.clear("user-directory", 1);
    expect(await store.load("user-directory", 1)).toBeNull();
  });

  it("publishes a new version, keeps the previous one and rolls back", async () => {
    const { repo } = stateRepo();
    const store = new TypeOrmProjectionStore(repo as any);

    await store.swap({
      projection: "user-directory",
      version: 1,
      sequence: 5,
      state: { v: 1 },
      stateHash: "h1",
      publishedAt: "2026-12-19T10:00:00.000Z",
    });
    const prior = await store.swap({
      projection: "user-directory",
      version: 2,
      sequence: 9,
      state: { v: 2 },
      stateHash: "h2",
      publishedAt: "2026-12-19T11:00:00.000Z",
    });

    expect(prior?.version).toBe(1);
    expect((await store.getActive("user-directory"))?.version).toBe(2);

    const restored = await store.rollback("user-directory");
    expect(restored?.version).toBe(1);
    expect((await store.getActive("user-directory"))?.state).toEqual({ v: 1 });
    // The rollback slot is single-use.
    expect(await store.rollback("user-directory")).toBeNull();
  });

  it("returns null rollback when no previous version exists", async () => {
    const { repo } = stateRepo();
    const store = new TypeOrmProjectionStore(repo as any);
    expect(await store.rollback("missing")).toBeNull();

    await store.swap({
      projection: "p",
      version: 1,
      sequence: 1,
      state: {},
      stateHash: "h",
      publishedAt: "2026-12-19T10:00:00.000Z",
    });
    expect(await store.rollback("p")).toBeNull();
  });
});
