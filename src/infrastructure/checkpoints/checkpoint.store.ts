import { randomBytes } from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import type { CheckpointMetadata } from "./checkpoint.types";

export const CHECKPOINT_STORE = "CHECKPOINT_STORE";

export interface CheckpointStore {
  loadAll(): Promise<CheckpointMetadata[]>;
  save(checkpoint: CheckpointMetadata): Promise<void>;
  delete(operationId: string): Promise<void>;
}

const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DATE_FIELDS = [
  "createdAt",
  "updatedAt",
  "completedAt",
  "rolledBackAt",
  "expiresAt",
  "leaseExpiresAt",
] as const;

function reviveCheckpoint(raw: unknown, source: string): CheckpointMetadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Checkpoint file '${source}' does not contain an object`);
  }

  const record = raw as Record<string, unknown>;
  const requiredStrings = [
    "operationId",
    "operationType",
    "idempotencyKey",
    "status",
  ];
  for (const field of requiredStrings) {
    if (typeof record[field] !== "string" || !(record[field] as string)) {
      throw new Error(
        `Checkpoint file '${source}' is missing required field '${field}'`,
      );
    }
  }

  if (
    !OPERATION_ID_PATTERN.test(record.operationId as string) ||
    path.basename(source) !== `${record.operationId}.json`
  ) {
    throw new Error(
      `Checkpoint file '${source}' has an invalid operationId or filename`,
    );
  }

  const checkpoint = { ...record } as Record<string, unknown>;
  for (const field of DATE_FIELDS) {
    const value = checkpoint[field];
    if (value === undefined || value === null) {
      delete checkpoint[field];
      continue;
    }
    const date = new Date(value as string);
    if (Number.isNaN(date.getTime())) {
      throw new Error(
        `Checkpoint file '${source}' has an invalid '${field}' timestamp`,
      );
    }
    checkpoint[field] = date;
  }

  return checkpoint as unknown as CheckpointMetadata;
}

/**
 * Durable checkpoint store backed by one JSON document per operation.
 *
 * Writes are staged to a temp file, fsynced and atomically renamed so a
 * process crash never leaves a truncated checkpoint in place of the previous
 * committed state. A corrupt file fails loudly instead of silently dropping
 * evidence of an external side effect.
 */
export class FileCheckpointStore implements CheckpointStore {
  constructor(private readonly directory: string) {}

  async loadAll(): Promise<CheckpointMetadata[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }

    const files = entries
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort();
    const checkpoints: CheckpointMetadata[] = [];

    for (const file of files) {
      const fullPath = path.join(this.directory, file);
      const contents = await fs.readFile(fullPath, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(contents);
      } catch (error) {
        throw new Error(
          `Checkpoint file '${fullPath}' is corrupt: ${(error as Error).message}`,
        );
      }
      checkpoints.push(reviveCheckpoint(parsed, fullPath));
    }

    return checkpoints;
  }

  async save(checkpoint: CheckpointMetadata): Promise<void> {
    this.assertOperationId(checkpoint.operationId);
    await fs.mkdir(this.directory, { recursive: true });

    const target = this.fileFor(checkpoint.operationId);
    const temp = path.join(
      this.directory,
      `.${checkpoint.operationId}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );

    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(temp, "w", 0o600);
      await handle.writeFile(JSON.stringify(checkpoint, null, 2), "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temp, target);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async delete(operationId: string): Promise<void> {
    this.assertOperationId(operationId);
    await fs.rm(this.fileFor(operationId), { force: true });
  }

  private fileFor(operationId: string): string {
    this.assertOperationId(operationId);
    return path.join(this.directory, `${operationId}.json`);
  }

  private assertOperationId(operationId: string): void {
    if (!OPERATION_ID_PATTERN.test(operationId)) {
      throw new Error(
        `Invalid checkpoint operation id '${operationId}'; use 1-128 characters from [A-Za-z0-9._-] starting with a letter or digit`,
      );
    }
  }
}
