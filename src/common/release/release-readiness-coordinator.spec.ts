import {
  ReleaseReadinessAuthorizationError,
  ReleaseReadinessCoordinator,
  ReleaseReadinessValidationError,
} from "./release-readiness-coordinator";
import type { ReleaseGateEvidence } from "./release-gate";

const NOW = new Date("2026-06-15T12:00:00.000Z");

function makePassingEvidence(releaseId = "rel-2026.06"): ReleaseGateEvidence {
  return {
    releaseId,
    tests: {
      requiredSuites: ["unit", "e2e"],
      suites: [
        { name: "unit", passed: 120, failed: 0 },
        { name: "e2e", passed: 25, failed: 0 },
      ],
    },
    migrations: [
      {
        filename: "001_add_note.ts",
        content: `
          export class AddNote001 {
            async up(q: any): Promise<void> { await q.query('ALTER TABLE users ADD COLUMN note TEXT'); }
            async down(q: any): Promise<void> { await q.query('ALTER TABLE users DROP COLUMN note'); }
          }
        `,
      },
    ],
    rollback: {
      rehearsedAt: "2026-06-14T10:00:00.000Z",
      rehearsedBy: "rel-mgr-1",
      previousVersion: "0.0.9",
      revertCommand: "git revert HEAD",
      outcome: "passed",
    },
    recovery: {
      backupVerifiedAt: "2026-06-14T08:00:00.000Z",
      restoreDrillAt: "2026-06-14T09:00:00.000Z",
      restoreOutcome: "passed",
      targetRpoMinutes: 15,
      targetRtoMinutes: 30,
      measuredRpoMinutes: 5,
      measuredRtoMinutes: 12,
      invariantsConsistent: true,
      criticalFailures: 0,
    },
  };
}

describe("ReleaseReadinessCoordinator (#629)", () => {
  const manager = { id: "rel-mgr-1", role: "RELEASE_MANAGER" as const };
  const user = { id: "u-1", role: "USER" as const };

  it("normal & rollback path: passes healthy release gates and supports emergency sign-off revocation", async () => {
    const coord = new ReleaseReadinessCoordinator();
    const res = await coord.evaluate(
      manager,
      makePassingEvidence("rel-1"),
      [{ name: "healthz", endpoint: "/health", probeFn: async () => ({ ok: true, status: 200 }) }],
      { gateOptions: { now: NOW } },
    );

    expect(res.overallStatus).toBe("READY");
    expect(res.blockingSummary).toEqual([]);

    const revoked = coord.revokeSignOff(manager, "rel-1", "canary error spike");
    expect(revoked.overallStatus).toBe("REVOKED");
    expect(revoked.revokedReason).toBe("canary error spike");
  });

  it("failure path: blocks release when required smoke probes fail or releaseId is empty", async () => {
    const coord = new ReleaseReadinessCoordinator();
    const blocked = await coord.evaluate(
      manager,
      makePassingEvidence("rel-fail"),
      [{ name: "db-ping", endpoint: "/health/db", probeFn: async () => ({ ok: false, status: 503, error: "db down" }) }],
      { gateOptions: { now: NOW }, smokeOptions: { maxAttempts: 2, backoffMs: 1 } },
    );
    expect(blocked.overallStatus).toBe("BLOCKED");
    expect(blocked.blockingSummary.some((s) => s.includes("smoke:db-ping"))).toBe(true);

    await expect(coord.evaluate(manager, makePassingEvidence(""), [])).rejects.toThrow(
      ReleaseReadinessValidationError,
    );
  });

  it("retry path: recovers transient smoke probe errors and deduplicates by idempotencyKey", async () => {
    const coord = new ReleaseReadinessCoordinator();
    let probeCalls = 0;

    const r1 = await coord.evaluate(
      manager,
      makePassingEvidence("rel-retry"),
      [
        {
          name: "horizon",
          endpoint: "/health/horizon",
          probeFn: async () => {
            probeCalls += 1;
            return probeCalls < 2 ? { ok: false, status: 502 } : { ok: true, status: 200 };
          },
        },
      ],
      { gateOptions: { now: NOW }, smokeOptions: { maxAttempts: 3, backoffMs: 1 }, idempotencyKey: "k-1" },
    );
    expect(r1.overallStatus).toBe("READY");
    expect(probeCalls).toBe(2);

    const r2 = await coord.evaluate(
      manager,
      makePassingEvidence("rel-retry"),
      [],
      { gateOptions: { now: NOW }, idempotencyKey: "k-1" },
    );
    expect(r2.alreadyProcessed).toBe(true);
    expect(probeCalls).toBe(2);
  });

  it("authorization path: rejects unprivileged users", async () => {
    const coord = new ReleaseReadinessCoordinator();
    await expect(coord.evaluate(user, makePassingEvidence("rel-auth"), [])).rejects.toThrow(
      ReleaseReadinessAuthorizationError,
    );
  });
});
