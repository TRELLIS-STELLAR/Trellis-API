import {
  DeterministicSorter,
  DEFAULT_STATUS_PRIORITY,
} from "./deterministic-sorter";

interface TestEventRecord {
  id: string;
  status: string;
  timestamp: string;
  sequence?: number;
  payload?: string;
}

describe("DeterministicSorter", () => {
  const records: TestEventRecord[] = [
    {
      id: "evt-001",
      status: "COMPLETED",
      timestamp: "2026-10-18T10:00:00.000Z",
    },
    {
      id: "evt-002",
      status: "CRITICAL",
      timestamp: "2026-10-18T10:01:00.000Z",
    },
    {
      id: "evt-003",
      status: "PROCESSING",
      timestamp: "2026-10-18T10:00:30.000Z",
    },
    { id: "evt-004", status: "FAILED", timestamp: "2026-10-18T10:02:00.000Z" },
    { id: "evt-005", status: "PENDING", timestamp: "2026-10-18T10:00:45.000Z" },
    {
      id: "evt-006",
      status: "PROCESSING",
      timestamp: "2026-10-18T10:00:15.000Z",
    },
  ];

  describe("Status Priority & Multi-Tier Sorting", () => {
    it("should sort records according to status priority hierarchy", () => {
      const sorted = DeterministicSorter.sort(records, {
        sortFields: [{ field: "status", isStatus: true, direction: "ASC" }],
      });

      const sortedStatuses = sorted.map((r) => r.status);
      expect(sortedStatuses).toEqual([
        "CRITICAL",
        "PROCESSING",
        "PROCESSING",
        "PENDING",
        "COMPLETED",
        "FAILED",
      ]);
    });

    it("should break ties within the same status using timestamp", () => {
      const sorted = DeterministicSorter.sort(records, {
        sortFields: [
          { field: "status", isStatus: true, direction: "ASC" },
          { field: "timestamp", direction: "ASC" },
        ],
      });

      // evt-006 (10:00:15) should precede evt-003 (10:00:30) for PROCESSING status
      const processingEvents = sorted.filter((r) => r.status === "PROCESSING");
      expect(processingEvents[0].id).toBe("evt-006");
      expect(processingEvents[1].id).toBe("evt-003");
    });

    it("should deterministically break ties with identical timestamps and statuses using ID", () => {
      const identicalBatch: TestEventRecord[] = [
        {
          id: "id-zebra",
          status: "PENDING",
          timestamp: "2026-10-18T12:00:00.000Z",
        },
        {
          id: "id-alpha",
          status: "PENDING",
          timestamp: "2026-10-18T12:00:00.000Z",
        },
        {
          id: "id-charlie",
          status: "PENDING",
          timestamp: "2026-10-18T12:00:00.000Z",
        },
        {
          id: "id-bravo",
          status: "PENDING",
          timestamp: "2026-10-18T12:00:00.000Z",
        },
      ];

      const sortedAsc = DeterministicSorter.sort(identicalBatch, {
        sortFields: [
          { field: "status", isStatus: true },
          { field: "timestamp" },
        ],
        tieBreakerField: "id",
        tieBreakerDirection: "ASC",
      });

      expect(sortedAsc.map((r) => r.id)).toEqual([
        "id-alpha",
        "id-bravo",
        "id-charlie",
        "id-zebra",
      ]);

      const sortedDesc = DeterministicSorter.sort(identicalBatch, {
        sortFields: [
          { field: "status", isStatus: true },
          { field: "timestamp" },
        ],
        tieBreakerField: "id",
        tieBreakerDirection: "DESC",
      });

      expect(sortedDesc.map((r) => r.id)).toEqual([
        "id-zebra",
        "id-charlie",
        "id-bravo",
        "id-alpha",
      ]);
    });

    it("should allow custom status priority maps", () => {
      const customPriority = {
        FAILED: 1, // Prioritize errors first
        CRITICAL: 2,
        PROCESSING: 3,
        PENDING: 4,
        COMPLETED: 5,
      };

      const sorted = DeterministicSorter.sort(records, {
        sortFields: [
          {
            field: "status",
            isStatus: true,
            statusPriorityMap: customPriority,
            direction: "ASC",
          },
        ],
      });

      expect(sorted[0].status).toBe("FAILED");
      expect(sorted[1].status).toBe("CRITICAL");
    });
  });

  describe("Deterministic Cursor Pagination", () => {
    it("should paginate smoothly without duplicate items across page boundaries", () => {
      const allItems = records;
      const pageSize = 2;

      // Page 1
      const page1 = DeterministicSorter.paginate(allItems, {
        limit: pageSize,
        options: {
          sortFields: [{ field: "status", isStatus: true }],
          tieBreakerField: "id",
        },
      });

      expect(page1.items).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeDefined();

      // Page 2
      const page2 = DeterministicSorter.paginate(allItems, {
        limit: pageSize,
        cursor: page1.nextCursor!,
        options: {
          sortFields: [{ field: "status", isStatus: true }],
          tieBreakerField: "id",
        },
      });

      expect(page2.items).toHaveLength(2);
      expect(page2.hasMore).toBe(true);

      // Verify no overlap between page 1 and page 2
      const page1Ids = page1.items.map((i) => i.id);
      const page2Ids = page2.items.map((i) => i.id);
      for (const id of page2Ids) {
        expect(page1Ids).not.toContain(id);
      }

      // Page 3
      const page3 = DeterministicSorter.paginate(allItems, {
        limit: pageSize,
        cursor: page2.nextCursor!,
        options: {
          sortFields: [{ field: "status", isStatus: true }],
          tieBreakerField: "id",
        },
      });

      expect(page3.items).toHaveLength(2);
      expect(page3.hasMore).toBe(false);
      expect(page3.nextCursor).toBeNull();
    });

    it("should throw descriptive error on invalid cursor decoding", () => {
      expect(() =>
        DeterministicSorter.decodeCursor("invalid-corrupted-cursor!#$"),
      ).toThrow(/Invalid or corrupted pagination cursor/);
      const nonArrayCursor = Buffer.from(JSON.stringify({ id: "x" })).toString(
        "base64url",
      );
      expect(() => DeterministicSorter.decodeCursor(nonArrayCursor)).toThrow(
        /Invalid or corrupted pagination cursor/,
      );
    });

    it("should resume strictly after a deleted cursor anchor instead of resetting to page 1", () => {
      const page1 = DeterministicSorter.paginate(records, {
        limit: 2,
        options: {
          sortFields: [{ field: "status", isStatus: true }],
          tieBreakerField: "id",
        },
      });
      const anchorId = page1.items[page1.items.length - 1].id;
      const withoutAnchor = records.filter((r) => r.id !== anchorId);

      const page2 = DeterministicSorter.paginate(withoutAnchor, {
        limit: 2,
        cursor: page1.nextCursor!,
        options: {
          sortFields: [{ field: "status", isStatus: true }],
          tieBreakerField: "id",
        },
      });

      const page1Ids = page1.items.map((i) => i.id);
      for (const item of page2.items) {
        expect(page1Ids).not.toContain(item.id);
      }
      expect(page2.items.length).toBe(2);
    });

    it("should resume from the cursor tuple when the anchor's status changes between pages", () => {
      const options = {
        sortFields: [{ field: "status" as const, isStatus: true }],
        tieBreakerField: "id" as const,
      };
      const page1 = DeterministicSorter.paginate(records, {
        limit: 2,
        options,
      });
      expect(page1.items.map((i) => i.id)).toEqual(["evt-002", "evt-003"]);

      const mutated = records.map((r) =>
        r.id === "evt-003" ? { ...r, status: "FAILED" } : r,
      );
      const page2 = DeterministicSorter.paginate(mutated, {
        limit: 2,
        cursor: page1.nextCursor!,
        options,
      });

      // Must not skip evt-006 just because the anchor moved to the end of the list.
      expect(page2.items.map((i) => i.id)).toEqual(["evt-006", "evt-005"]);
    });
  });

  describe("Case Normalization, Mixed Timestamps, and NaN Safety", () => {
    it("should match status priority maps case-insensitively with whitespace trimming", () => {
      const mixedCase: TestEventRecord[] = [
        { id: "a", status: "completed", timestamp: "2026-10-18T10:00:00.000Z" },
        {
          id: "b",
          status: "  critical ",
          timestamp: "2026-10-18T10:00:00.000Z",
        },
        { id: "c", status: "Pending", timestamp: "2026-10-18T10:00:00.000Z" },
      ];
      const sorted = DeterministicSorter.sort(mixedCase, {
        sortFields: [
          {
            field: "status",
            isStatus: true,
            statusPriorityMap: { critical: 1, pending: 2, completed: 3 },
          },
        ],
      });
      expect(sorted.map((r) => r.id)).toEqual(["b", "c", "a"]);
    });

    it("should order ISO timestamps with timezone offsets chronologically and handle NaN numbers stably", () => {
      const tzRecords = [
        {
          id: "later",
          status: "PENDING",
          timestamp: "2026-10-18T12:00:00Z",
          sequence: 1,
        },
        {
          id: "earlier",
          status: "PENDING",
          timestamp: "2026-10-18T13:00:00+02:00",
          sequence: Number.NaN,
        },
      ];
      const byTime = DeterministicSorter.sort(tzRecords, {
        sortFields: [{ field: "timestamp", direction: "ASC" }],
      });
      expect(byTime.map((r) => r.id)).toEqual(["earlier", "later"]);

      const bySeq = DeterministicSorter.sort(tzRecords, {
        sortFields: [{ field: "sequence", direction: "ASC", nulls: "last" }],
      });
      expect(bySeq.map((r) => r.id)).toEqual(["later", "earlier"]);
    });

    it("should interpret zone-less ISO date-times as UTC", () => {
      const zoneLess = DeterministicSorter.sort(
        [
          { id: "z", status: "PENDING", timestamp: "2026-10-18T10:00:00Z" },
          { id: "n", status: "PENDING", timestamp: "2026-10-18T09:00:00" },
        ],
        { sortFields: [{ field: "timestamp", direction: "ASC" }] },
      );
      expect(zoneLess.map((r) => r.id)).toEqual(["n", "z"]);
    });
  });

  describe("Null and Undefined Handling", () => {
    it("should place nulls at the end when nulls: 'last'", () => {
      const itemsWithNulls: TestEventRecord[] = [
        {
          id: "1",
          status: "PENDING",
          timestamp: "2026-10-18T10:00:00Z",
          sequence: undefined,
        },
        {
          id: "2",
          status: "PENDING",
          timestamp: "2026-10-18T10:00:00Z",
          sequence: 10,
        },
        {
          id: "3",
          status: "PENDING",
          timestamp: "2026-10-18T10:00:00Z",
          sequence: 5,
        },
      ];

      const sorted = DeterministicSorter.sort(itemsWithNulls, {
        sortFields: [{ field: "sequence", direction: "ASC", nulls: "last" }],
      });

      expect(sorted[0].sequence).toBe(5);
      expect(sorted[1].sequence).toBe(10);
      expect(sorted[2].sequence).toBeUndefined();
    });
  });
});
