// SPDX-License-Identifier: MIT

export type VectorClock = Record<string, number>;

export type EditRole = 'owner' | 'editor' | 'admin' | 'viewer' | 'anonymous';

export interface EditActor {
  subjectId?: string;
  roles: EditRole[];
}

export interface DocumentRecord {
  resourceId: string;
  ownerId: string;
  editors: string[];
  content: string;
  version: number;
  vectorClock: VectorClock;
  updatedAtMs: number;
}

export interface IncomingEdit {
  resourceId: string;
  actorId: string;
  content: string;
  baseVersion: number;
  actorClock: VectorClock;
  resolution?: 'mine' | 'theirs' | 'merged';
  mergedContent?: string;
}

export interface DocumentStore {
  get(resourceId: string): Promise<DocumentRecord | null>;
  casSave(
    resourceId: string,
    expectedVersion: number,
    next: DocumentRecord,
  ): Promise<'ok' | 'version_mismatch'>;
}

export interface ConflictResolutionResult {
  status: 200 | 400 | 401 | 403 | 404 | 409 | 503;
  attempts: number;
  body:
    | { ok: true; record: DocumentRecord }
    | {
        error: string;
        conflict?: {
          resourceId: string;
          baseVersion: number;
          remote: DocumentRecord;
          localContent: string;
        };
      };
}

export interface ConflictResolverOptions {
  maxRetries?: number;
  baseBackoffMs?: number;
  nowMs?: () => number;
}

export type ClockRelation = 'before' | 'after' | 'equal' | 'concurrent';

export function compareVectorClocks(a: VectorClock, b: VectorClock): ClockRelation {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let aGe = true;
  let bGe = true;

  for (const key of keys) {
    const av = a[key] ?? 0;
    const bv = b[key] ?? 0;
    if (av < bv) aGe = false;
    if (bv < av) bGe = false;
  }

  if (aGe && bGe) return 'equal';
  if (aGe) return 'after';
  if (bGe) return 'before';
  return 'concurrent';
}

function mergeClocks(local: VectorClock, remote: VectorClock, actorId: string): VectorClock {
  const merged: VectorClock = { ...remote };
  for (const [k, v] of Object.entries(local)) {
    merged[k] = Math.max(merged[k] ?? 0, v);
  }
  merged[actorId] = (merged[actorId] ?? 0) + 1;
  return merged;
}

function canEdit(record: DocumentRecord, actor: EditActor): boolean {
  if (!actor.subjectId) return false;
  if (actor.roles.includes('admin')) return true;
  if (record.ownerId === actor.subjectId) return true;
  return record.editors.includes(actor.subjectId);
}

export function createConflictResolver(
  store: DocumentStore,
  options: ConflictResolverOptions = {},
) {
  const maxRetries = options.maxRetries ?? 2;
  const baseBackoffMs = options.baseBackoffMs ?? 5;
  const nowMs = options.nowMs ?? (() => Date.now());

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function applyEdit(
    edit: IncomingEdit,
    actor: EditActor,
  ): Promise<ConflictResolutionResult> {
    if (!actor.subjectId || actor.roles.includes('anonymous')) {
      return { status: 401, attempts: 0, body: { error: 'UNAUTHORIZED' } };
    }
    if (actor.subjectId !== edit.actorId && !actor.roles.includes('admin')) {
      return { status: 403, attempts: 0, body: { error: 'ACTOR_MISMATCH' } };
    }
    if (!edit.resourceId || edit.baseVersion < 0) {
      return { status: 400, attempts: 0, body: { error: 'INVALID_EDIT_PAYLOAD' } };
    }

    let attempt = 0;

    while (true) {
      attempt += 1;
      try {
        const current = await store.get(edit.resourceId);
        if (!current) {
          return { status: 404, attempts: attempt, body: { error: 'NOT_FOUND' } };
        }

        if (!canEdit(current, actor)) {
          return { status: 403, attempts: attempt, body: { error: 'FORBIDDEN' } };
        }

        const relation = compareVectorClocks(edit.actorClock, current.vectorClock);
        const versionMatches = current.version === edit.baseVersion;
        const isDivergent = !versionMatches && relation === 'concurrent';

        if (isDivergent && !edit.resolution) {
          return {
            status: 409,
            attempts: attempt,
            body: {
              error: 'CONCURRENT_EDIT_CONFLICT',
              conflict: {
                resourceId: current.resourceId,
                baseVersion: edit.baseVersion,
                remote: current,
                localContent: edit.content,
              },
            },
          };
        }

        let resolvedContent = edit.content;
        if (edit.resolution === 'theirs') {
          resolvedContent = current.content;
        } else if (edit.resolution === 'merged') {
          resolvedContent = edit.mergedContent ?? edit.content;
        }

        const nextRecord: DocumentRecord = {
          ...current,
          content: resolvedContent,
          version: current.version + 1,
          vectorClock: mergeClocks(edit.actorClock, current.vectorClock, edit.actorId),
          updatedAtMs: nowMs(),
        };

        const casOutcome = await store.casSave(edit.resourceId, current.version, nextRecord);
        if (casOutcome === 'version_mismatch') {
          if (attempt > maxRetries) {
            return { status: 409, attempts: attempt, body: { error: 'CAS_VERSION_CONFLICT' } };
          }
          await sleep(baseBackoffMs * 2 ** (attempt - 1));
          continue;
        }

        return { status: 200, attempts: attempt, body: { ok: true, record: nextRecord } };
      } catch (err) {
        const transient =
          err instanceof Error &&
          (err.message.includes('TRANSIENT') || err.message.includes('TIMEOUT'));
        if (!transient || attempt > maxRetries) {
          return {
            status: 503,
            attempts: attempt,
            body: { error: 'DOCUMENT_STORE_UNAVAILABLE' },
          };
        }
        await sleep(baseBackoffMs * 2 ** (attempt - 1));
      }
    }
  }

  return { applyEdit };
}