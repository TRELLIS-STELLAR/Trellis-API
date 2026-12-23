# Deterministic Sorting for Status and Event Lists

`src/common/sorting/status-event-list-sorter.ts` provides a focused vertical slice for reproducible, permutation-invariant ordering of status and event lists (`sortStatusList`, `sortEventList`, `fetchAndSortStatusList`, `fetchAndSortEventList`).

## Covered Paths

- **Normal path**:
  - `sortStatusList` orders by status priority (highest urgency first), optional `severity` ascending, `updatedAt` (default `DESC`), and `id` tie-breaker (`ASC`).
  - `sortEventList` orders by `timestamp` (default `DESC`), optional monotonic `sequence`, `type` (`ASC`), and `id` tie-breaker (`ASC`).
  - `DeterministicSorter` uses locale-independent code-unit ordering, normalizes status priority keys (trim + uppercase), and compares timestamps chronologically across `Date`, ISO offsets, and timezone-less ISO strings (interpreted as UTC).
  - `sortEventList` supports opt-in mixed-status ordering via `prioritizeByStatus: true` and `statusPriority`; the default remains timestamp-first for backward compatibility.
  - Neither function mutates the caller's input array.
- **Retry path**: `fetchAndSortStatusList` and `fetchAndSortEventList` retry transient fetch errors up to `maxAttempts` (default `3`) with exponential backoff (`100 * 2^(attempt - 1)` ms unless `backoffMs` is set).
- **Failure path**:
  - Validation errors (`DeterministicSortValidationError`: missing `id`, invalid timestamp, or duplicate `id` when `rejectDuplicateIds: true`) and errors marked `retryable: false` fail fast without extra retry attempts.
  - Persistent fetch errors surface after exhausting `maxAttempts`.
- **Authorization path**:
  - When `requireAuthorizedActor: true`, `actor`, or `requiredTenantId` is provided, actor role membership (`ADMIN`, `OPERATOR`, `AUDITOR`, `USER` by default) and tenant scope are checked before any fetch executes, throwing `UnauthorizedListSortError` fail-closed.

## Edge Cases

- **Tied timestamps and statuses**: Resolved deterministically via `id` lexicographical tie-breaking, guaranteeing identical output regardless of upstream arrival order.
- **Mixed-status casing/whitespace**: Caller-supplied priority maps and item statuses are normalized (`trim().toUpperCase()`), so `"pending"`, `"Pending"`, and `" pending "` receive the same priority.
- **Non-finite values**: `NaN` severity sorts after finite severities (`+Infinity`), and `NaN` sequence values are treated as absent so comparators stay transitive.
- **Missing `sequence` on mixed events**: Events with a numeric `sequence` sort ahead of events without one when timestamps tie.
- **Unknown statuses**: Assigned fallback priority `999` so they sort deterministically after known lifecycle states.
- **Malformed timestamps**: Rejected by default (`rejectInvalidTimestamps: true`); when disabled, sorted consistently to the end (`-Infinity`).
- **Cursor pagination**: `DeterministicSorter.paginate` resumes strictly after the decoded cursor tuple under the active comparator, not by id lookup alone. Deleted anchors and anchors whose sort key changed between pages therefore never rewind to page 1 or skip rows. If a mutable sort key moves a record across the cursor boundary, records can be seen at most once more; clients should dedupe by `id` (standard keyset-pagination semantics).
- **Invalid cursors**: Non-array JSON payloads, malformed base64/JSON, and cursors whose tuple length does not match the active sort configuration are rejected with `Invalid or corrupted pagination cursor`.
- **Fetch results**: A fetcher resolving to a non-array is rejected with `DeterministicSortValidationError` and not retried.

## Recovery and Rollback Behavior

- Sorting is pure and stateless; if a fetch fails after retry exhaustion, callers can safely retry the read request without side effects.
- Cursor consumers should dedupe by `id` across pages if records can change status or timestamps while a client is paginating; restarting without a cursor is always safe.
- Rolling back this feature requires only reverting the additive module; no database schema or persisted state is modified.

## Contract Preservation

`DeterministicSorter` (`src/common/sorting/deterministic-sorter.ts`) keeps its existing static method signatures (`sort`, `encodeCursor`, `decodeCursor`, `paginate`) and result shape. The opt-in `prioritizeByStatus` option on `sortEventList` defaults to `false`, preserving timestamp-first ordering for existing callers. All existing API endpoints remain backward compatible.

## Automated Tests and Executable Verification

```bash
npx jest src/common/sorting/deterministic-sorter.spec.ts \
  src/common/sorting/status-event-list-sorter.spec.ts --runInBand
node scripts/verify-deterministic-status-event-sorting.js
```
