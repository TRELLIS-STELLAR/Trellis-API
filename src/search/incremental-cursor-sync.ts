import { ForbiddenException } from "../common/errors/app.exception";
import { Permission, Role, hasPermission } from "../common/guard/roles.enum";

export interface SearchSyncActor {
  id: string;
  roles: Role[];
}

export interface IndexDocument {
  id: string;
  updatedAtSeq: number;
  deleted?: boolean;
}

export interface SyncRunResult {
  previousCursor: number;
  nextCursor: number;
  upserted: number;
  pruned: number;
  attempts: number;
}

export class IncrementalSearchSyncService {
  private cursor = 0;
  private readonly index = new Map<string, IndexDocument>();

  syncAndPrune(
    actor: SearchSyncActor,
    changes: IndexDocument[],
    staleBeforeSeq: number,
    options: { maxAttempts?: number; probe?: (attempt: number) => void } = {},
  ): SyncRunResult {
    if (!hasPermission(actor.roles, Permission.SYSTEM_ADMIN)) {
      throw new ForbiddenException("Caller lacks SYSTEM_ADMIN permission");
    }

    const previousCursor = this.cursor;
    const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
    let attempts = 0;
    let lastError: unknown;

    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        options.probe?.(attempts);
        let upserted = 0;
        let nextCursor = previousCursor;

        for (const doc of changes) {
          if (doc.updatedAtSeq <= previousCursor) continue;
          if (doc.deleted) {
            this.index.delete(doc.id);
          } else {
            this.index.set(doc.id, doc);
            upserted += 1;
          }
          if (doc.updatedAtSeq > nextCursor) {
            nextCursor = doc.updatedAtSeq;
          }
        }

        let pruned = 0;
        for (const [id, doc] of this.index.entries()) {
          if (doc.updatedAtSeq < staleBeforeSeq) {
            this.index.delete(id);
            pruned += 1;
          }
        }

        this.cursor = nextCursor;
        return { previousCursor, nextCursor, upserted, pruned, attempts };
      } catch (err) {
        lastError = err;
        this.cursor = previousCursor;
        if (attempts >= maxAttempts) throw err;
      }
    }

    throw lastError;
  }

  getIndexedIds(): string[] {
    return Array.from(this.index.keys());
  }

  getCursor(): number {
    return this.cursor;
  }
}
