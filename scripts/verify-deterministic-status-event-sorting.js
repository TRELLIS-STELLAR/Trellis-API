#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

async function main() {
  const modPath = pathToFileURL(
    path.resolve(
      __dirname,
      "../src/common/sorting/status-event-list-sorter.ts",
    ),
  ).href;

  const {
    sortStatusList,
    sortEventList,
    fetchAndSortStatusList,
    fetchAndSortEventList,
    UnauthorizedListSortError,
    DeterministicSortValidationError,
  } = await import(modPath);

  // 1. Deterministic status sorting (permutation invariant)
  const statuses = [
    { id: "s-b", status: "OPERATIONAL", updatedAt: "2026-11-20T10:00:00Z" },
    { id: "s-a", status: "OPERATIONAL", updatedAt: "2026-11-20T10:00:00Z" },
    { id: "s-c", status: "OUTAGE", updatedAt: "2026-11-20T09:00:00Z" },
    { id: "s-d", status: "DEGRADED", updatedAt: "2026-11-20T11:00:00Z" },
  ];
  const s1 = sortStatusList(statuses);
  const s2 = sortStatusList([...statuses].reverse());
  assert.deepEqual(
    s1.map((x) => x.id),
    ["s-c", "s-d", "s-a", "s-b"],
  );
  assert.deepEqual(
    s2.map((x) => x.id),
    s1.map((x) => x.id),
  );

  // 2. Deterministic event sorting
  const events = [
    { id: "e-2", type: "SYNC", timestamp: "2026-11-20T10:00:00Z", sequence: 1 },
    { id: "e-1", type: "SYNC", timestamp: "2026-11-20T10:00:00Z", sequence: 1 },
    {
      id: "e-3",
      type: "ALERT",
      timestamp: "2026-11-20T10:00:00Z",
      sequence: 2,
    },
  ];
  const e1 = sortEventList(events);
  assert.deepEqual(
    e1.map((x) => x.id),
    ["e-3", "e-1", "e-2"],
  );

  // 3. Retry recovery path
  let calls = 0;
  const retried = await fetchAndSortStatusList(
    async () => {
      calls += 1;
      if (calls === 1) throw new Error("transient network error");
      return statuses;
    },
    {
      maxAttempts: 3,
      backoffMs: 0,
      sleep: async () => undefined,
      actor: { id: "ops-1", roles: ["OPERATOR"] },
    },
  );
  assert.equal(retried.attempts, 2);
  assert.equal(retried.total, 4);

  // 4. Failure path (invalid timestamp fails fast)
  await assert.rejects(
    () =>
      fetchAndSortEventList(
        async () => [{ id: "bad", type: "X", timestamp: "invalid-date" }],
        { maxAttempts: 3, backoffMs: 0, sleep: async () => undefined },
      ),
    (err) => err instanceof DeterministicSortValidationError,
  );

  // 5. Authorization path (unauthorized tenant rejected before fetch)
  let fetched = false;
  await assert.rejects(
    () =>
      fetchAndSortEventList(
        async () => {
          fetched = true;
          return events;
        },
        {
          actor: { id: "u-1", roles: ["USER"], tenantId: "t-1" },
          requiredTenantId: "t-2",
        },
      ),
    (err) => err instanceof UnauthorizedListSortError,
  );
  assert.equal(fetched, false);

  // 6. Case-insensitive custom status priority & NaN severity safety
  const normalizedStatuses = sortStatusList(
    [
      {
        id: "n-1",
        status: "  pending ",
        severity: Number.NaN,
        updatedAt: "2026-11-20T10:00:00Z",
      },
      {
        id: "n-2",
        status: "PENDING",
        severity: 1,
        updatedAt: "2026-11-20T10:00:00Z",
      },
      {
        id: "n-3",
        status: "critical",
        severity: 5,
        updatedAt: "2026-11-20T09:00:00Z",
      },
    ],
    { statusPriority: { critical: 1, pending: 2 } },
  );
  assert.deepEqual(
    normalizedStatuses.map((x) => x.id),
    ["n-3", "n-2", "n-1"],
  );

  // 7. Mixed-status event prioritization (opt-in)
  const mixedEvents = [
    {
      id: "m-ok",
      type: "SYNC",
      status: "COMPLETED",
      timestamp: "2026-11-20T12:00:00Z",
    },
    {
      id: "m-crit",
      type: "ALERT",
      status: "critical",
      timestamp: "2026-11-20T09:00:00Z",
    },
    {
      id: "m-pend",
      type: "RETRY",
      status: "PENDING",
      timestamp: "2026-11-20T11:00:00Z",
    },
  ];
  assert.deepEqual(
    sortEventList(mixedEvents, { prioritizeByStatus: true }).map((x) => x.id),
    ["m-crit", "m-pend", "m-ok"],
  );

  // 8. DeterministicSorter: deleted cursor anchor resume, case normalization, and non-array cursor rejection
  const sorterModPath = pathToFileURL(
    path.resolve(__dirname, "../src/common/sorting/deterministic-sorter.ts"),
  ).href;
  const { DeterministicSorter } = await import(sorterModPath);

  const records = [
    { id: "evt-1", status: "completed", timestamp: "2026-10-18T10:00:00Z" },
    { id: "evt-2", status: "CRITICAL", timestamp: "2026-10-18T10:01:00Z" },
    { id: "evt-3", status: "  processing ", timestamp: "2026-10-18T10:00:30Z" },
    { id: "evt-4", status: "FAILED", timestamp: "2026-10-18T10:02:00Z" },
    { id: "evt-5", status: "Pending", timestamp: "2026-10-18T10:00:45Z" },
  ];
  const sortOpts = {
    sortFields: [{ field: "status", isStatus: true, direction: "ASC" }],
    tieBreakerField: "id",
  };
  const page1 = DeterministicSorter.paginate(records, {
    limit: 2,
    options: sortOpts,
  });
  assert.deepEqual(
    page1.items.map((r) => r.id),
    ["evt-2", "evt-3"],
  );
  const withoutAnchor = records.filter((r) => r.id !== "evt-3");
  const page2 = DeterministicSorter.paginate(withoutAnchor, {
    limit: 2,
    cursor: page1.nextCursor,
    options: sortOpts,
  });
  assert.deepEqual(
    page2.items.map((r) => r.id),
    ["evt-5", "evt-1"],
  );

  const nonArrayCursor = Buffer.from(JSON.stringify({ id: "x" })).toString(
    "base64url",
  );
  assert.throws(
    () => DeterministicSorter.decodeCursor(nonArrayCursor),
    /Invalid or corrupted/,
  );

  const movedAnchor = records.map((r) =>
    r.id === "evt-3" ? { ...r, status: "FAILED" } : r,
  );
  const page2Moved = DeterministicSorter.paginate(movedAnchor, {
    limit: 2,
    cursor: page1.nextCursor,
    options: sortOpts,
  });
  assert.deepEqual(
    page2Moved.items.map((r) => r.id),
    ["evt-5", "evt-1"],
  );

  // 9. Mixed timezone ISO timestamp ordering & NaN safety
  const tzSorted = DeterministicSorter.sort(
    [
      {
        id: "later",
        status: "PENDING",
        timestamp: "2026-10-18T12:00:00Z",
        seq: 1,
      },
      {
        id: "earlier",
        status: "PENDING",
        timestamp: "2026-10-18T13:00:00+02:00",
        seq: Number.NaN,
      },
    ],
    { sortFields: [{ field: "timestamp", direction: "ASC" }] },
  );
  assert.deepEqual(
    tzSorted.map((r) => r.id),
    ["earlier", "later"],
  );

  console.log(
    "PASS: deterministic status and event sorting passed all scenarios.",
  );
}

main().catch((err) => {
  console.error("FAIL: deterministic sorting verification failed:", err);
  process.exit(1);
});
