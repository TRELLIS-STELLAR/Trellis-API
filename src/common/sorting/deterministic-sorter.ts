/**
 * Deterministic Sorting and Cursor Pagination for Mixed-Status Records and Events.
 *
 * Guarantees reproducible, drift-free ordering across pagination queries, batch arrivals,
 * and concurrent updates by applying a multi-tiered comparator:
 * 1. Status Priority (active/transient statuses prioritized over terminal statuses, or custom map)
 * 2. Primary Timestamp (createdAt / timestamp) with ISO string normalization
 * 3. Secondary Sequence / Monotonic Nonce (if present)
 * 4. Deterministic Unique Tie-Breaker (id / UUID)
 */

export type SortDirection = "ASC" | "DESC";

export interface StatusPriorityMap {
  [status: string]: number;
}

/**
 * Standard lifecycle status priority:
 * Lower number = higher priority in ascending order.
 * Active / in-flight states are grouped together, followed by terminal states.
 */
export const DEFAULT_STATUS_PRIORITY: StatusPriorityMap = {
  // Urgent / In-flight
  CRITICAL: 10,
  RETRYING: 20,
  PROCESSING: 30,
  PENDING: 40,
  QUEUED: 50,
  // Terminal / Closed
  COMPLETED: 100,
  SUCCEEDED: 100,
  SETTLED: 100,
  MATCHED: 100,
  FAILED: 200,
  CANCELLED: 210,
  EXPIRED: 220,
  REJECTED: 230,
};

export interface SortFieldConfig<T> {
  field: keyof T;
  direction?: SortDirection;
  nulls?: "first" | "last";
  isStatus?: boolean;
  statusPriorityMap?: StatusPriorityMap;
}

export interface DeterministicSortOptions<T> {
  sortFields?: SortFieldConfig<T>[];
  tieBreakerField?: keyof T;
  tieBreakerDirection?: SortDirection;
}

export interface CursorPaginationOptions<T> {
  limit: number;
  cursor?: string;
  options?: DeterministicSortOptions<T>;
}

export interface CursorPaginationResult<T> {
  items: T[];
  nextCursor: string | null;
  prevCursor: string | null;
  total: number;
  hasMore: boolean;
}

function compareDeterministicStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function normalizeStatusKey(value: unknown): string {
  return String(value).trim().toUpperCase();
}

function normalizePriorityMap(
  priorityMap: StatusPriorityMap,
): StatusPriorityMap {
  const normalized: StatusPriorityMap = {};
  for (const [key, value] of Object.entries(priorityMap)) {
    normalized[normalizeStatusKey(key)] = value;
  }
  return normalized;
}

const ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/;

function parseTimestampIfDate(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === "string") {
    // Only treat ISO-8601-like strings as timestamps so ordinary text isn't mis-parsed.
    const match = ISO_TIMESTAMP_RE.exec(value);
    if (match) {
      const [, datePart, timePart, zonePart] = match;
      // Interpret zone-less date-times as UTC so ordering never depends on the
      // host timezone; plain calendar dates are already parsed as UTC.
      const normalized = timePart
        ? `${datePart}T${timePart}${zonePart ?? "Z"}`
        : datePart;
      const ms = Date.parse(normalized);
      return Number.isNaN(ms) ? null : ms;
    }
  }
  return null;
}

function buildComparator<T extends Record<string, unknown>>(
  options: DeterministicSortOptions<T> = {},
): (a: T, b: T) => number {
  const sortConfigs = options.sortFields ?? [];
  const tieBreakerField = options.tieBreakerField ?? ("id" as keyof T);
  const tieBreakerDirection = options.tieBreakerDirection ?? "ASC";
  const normalizedMaps = sortConfigs.map((config) =>
    config.isStatus
      ? normalizePriorityMap(
          config.statusPriorityMap ?? DEFAULT_STATUS_PRIORITY,
        )
      : null,
  );

  return (a: T, b: T) => {
    // 1. Evaluate explicit sort field configurations
    for (let i = 0; i < sortConfigs.length; i++) {
      const config = sortConfigs[i];
      const field = config.field;
      const dir = config.direction ?? "ASC";
      const nulls = config.nulls ?? (dir === "ASC" ? "last" : "first");
      const valA = a[field];
      const valB = b[field];

      // Null / undefined handling
      if (valA === undefined || valA === null) {
        if (valB === undefined || valB === null) continue;
        return nulls === "first" ? -1 : 1;
      }
      if (valB === undefined || valB === null) {
        return nulls === "first" ? 1 : -1;
      }

      // Status priority comparison (case- and whitespace-insensitive)
      if (config.isStatus) {
        const priorityMap = normalizedMaps[i]!;
        const normA = normalizeStatusKey(valA);
        const normB = normalizeStatusKey(valB);
        const prioA = priorityMap[normA] ?? 999;
        const prioB = priorityMap[normB] ?? 999;

        if (prioA !== prioB) {
          return dir === "ASC" ? prioA - prioB : prioB - prioA;
        }

        const statusCmp = compareDeterministicStrings(normA, normB);
        if (statusCmp !== 0) {
          return dir === "ASC" ? statusCmp : -statusCmp;
        }
        continue;
      }

      // Timestamp / Date comparison (supports mixed Date and ISO string values safely)
      if (valA instanceof Date || valB instanceof Date) {
        const timeA = parseTimestampIfDate(valA);
        const timeB = parseTimestampIfDate(valB);
        if (timeA === null && timeB === null) continue;
        if (timeA === null) return nulls === "first" ? -1 : 1;
        if (timeB === null) return nulls === "first" ? 1 : -1;
        if (timeA !== timeB) {
          return dir === "ASC" ? timeA - timeB : timeB - timeA;
        }
        continue;
      }

      const isoTimeA =
        typeof valA === "string" ? parseTimestampIfDate(valA) : null;
      const isoTimeB =
        typeof valB === "string" ? parseTimestampIfDate(valB) : null;
      if (isoTimeA !== null && isoTimeB !== null) {
        if (isoTimeA !== isoTimeB) {
          return dir === "ASC" ? isoTimeA - isoTimeB : isoTimeB - isoTimeA;
        }
        continue;
      }

      // Number comparison (guard NaN to preserve comparator transitivity)
      if (typeof valA === "number" && typeof valB === "number") {
        const nanA = Number.isNaN(valA);
        const nanB = Number.isNaN(valB);
        if (nanA && nanB) continue;
        if (nanA) return nulls === "first" ? -1 : 1;
        if (nanB) return nulls === "first" ? 1 : -1;
        if (valA !== valB) {
          return dir === "ASC" ? valA - valB : valB - valA;
        }
        continue;
      }

      // Locale-independent string comparison
      if (typeof valA === "string" && typeof valB === "string") {
        const cmp = compareDeterministicStrings(valA, valB);
        if (cmp !== 0) {
          return dir === "ASC" ? cmp : -cmp;
        }
        continue;
      }

      // Fallback deterministic string comparison for mixed/other scalar types
      const fallbackCmp = compareDeterministicStrings(
        String(valA),
        String(valB),
      );
      if (fallbackCmp !== 0) {
        return dir === "ASC" ? fallbackCmp : -fallbackCmp;
      }
    }

    // 2. Deterministic Tie-Breaker (locale-independent)
    const tieA = a[tieBreakerField];
    const tieB = b[tieBreakerField];

    if (
      tieA !== undefined &&
      tieA !== null &&
      tieB !== undefined &&
      tieB !== null
    ) {
      const tieCmp = compareDeterministicStrings(String(tieA), String(tieB));
      if (tieCmp !== 0) {
        return tieBreakerDirection === "ASC" ? tieCmp : -tieCmp;
      }
    } else if (tieA === undefined || tieA === null) {
      if (tieB !== undefined && tieB !== null) return 1;
    } else {
      return -1;
    }

    return 0;
  };
}

export class DeterministicSorter {
  /**
   * Sort an array of records deterministically using multi-tiered criteria and tie-breaking.
   */
  static sort<T extends Record<string, any>>(
    records: T[],
    options: DeterministicSortOptions<T> = {},
  ): T[] {
    const cloned = [...records];
    return cloned.sort(buildComparator(options));
  }

  /**
   * Encodes a record's deterministic position into an opaque base64 pagination cursor.
   */
  static encodeCursor<T extends Record<string, any>>(
    record: T,
    fields: (keyof T)[],
  ): string {
    const payload = fields.map((f) => {
      const val = record[f];
      return val instanceof Date ? val.toISOString() : val;
    });
    return Buffer.from(JSON.stringify(payload)).toString("base64url");
  }

  /**
   * Decodes an opaque pagination cursor back into values.
   */
  static decodeCursor(cursor: string): any[] {
    try {
      const decoded = Buffer.from(cursor, "base64url").toString("utf8");
      const parsed = JSON.parse(decoded);
      if (!Array.isArray(parsed)) {
        throw new Error("Cursor payload must be an array");
      }
      return parsed;
    } catch {
      throw new Error("Invalid or corrupted pagination cursor");
    }
  }

  /**
   * Paginate a collection deterministically with cursor generation.
   * Resumes strictly after the cursor tuple (rather than looking up the anchor
   * by id alone), so deleted anchors and anchors whose sort keys changed
   * between page requests never rewind pagination to page 1. If a mutable sort
   * key moves a record across the cursor boundary, clients should dedupe by id
   * (standard at-least-once keyset pagination semantics).
   */
  static paginate<T extends Record<string, any>>(
    records: T[],
    options: CursorPaginationOptions<T>,
  ): CursorPaginationResult<T> {
    const comparator = buildComparator(options.options);
    const sorted = [...records].sort(comparator);
    const limit = Math.max(1, options.limit);
    const sortFields = options.options?.sortFields ?? [];
    const tieBreaker = options.options?.tieBreakerField ?? ("id" as keyof T);

    let startIndex = 0;

    if (options.cursor) {
      const decoded = this.decodeCursor(options.cursor);
      const expectedLength = sortFields.length + 1;
      if (decoded.length !== expectedLength) {
        throw new Error("Invalid or corrupted pagination cursor");
      }

      // Build a synthetic anchor from the cursor tuple and resume at the first
      // item strictly greater under the active comparator.
      const anchor: Record<string, unknown> = {};
      for (let i = 0; i < sortFields.length; i++) {
        anchor[sortFields[i].field as string] = decoded[i];
      }
      anchor[tieBreaker as string] = decoded[decoded.length - 1];

      const nextIdx = sorted.findIndex(
        (item) => comparator(item, anchor as T) > 0,
      );
      startIndex = nextIdx === -1 ? sorted.length : nextIdx;
    }

    const items = sorted.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < sorted.length;

    const cursorFields = [...sortFields.map((s) => s.field), tieBreaker];

    const nextCursor =
      hasMore && items.length > 0
        ? this.encodeCursor(items[items.length - 1], cursorFields)
        : null;

    const prevCursor =
      startIndex > 0 && items.length > 0
        ? this.encodeCursor(items[0], cursorFields)
        : null;

    return {
      items,
      nextCursor,
      prevCursor,
      total: sorted.length,
      hasMore,
    };
  }
}
