import { BadRequestException, ForbiddenException } from "../errors/app.exception";
import { Role } from "../guard/roles.enum";
import {
  DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES,
  SchemaCompatibilityRunner,
} from "./schema-compatibility-fixtures";

describe("SchemaCompatibilityRunner (#592)", () => {
  const runner = new SchemaCompatibilityRunner();
  const admin = { id: "admin-1", roles: [Role.ADMIN] };
  const viewer = { id: "viewer-1", roles: [Role.USER] };

  it("verifies backward-compatible migration fixtures (normal path)", () => {
    const result = runner.verifyFixture(
      admin,
      DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES[0],
    );
    expect(result.compatible).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.attempts).toBe(1);
    expect(result.rollbackSql).toContain("DROP COLUMN");
  });

  it("detects dropped or altered legacy fields (failure path)", () => {
    const broken = {
      ...DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES[0],
      migratedSample: {
        ...DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES[0].migratedSample,
        balanceStroops: 0,
      },
    };
    const result = runner.verifyFixture(admin, broken);
    expect(result.compatible).toBe(false);
    expect(result.errors[0]).toContain("balanceStroops");
  });

  it("retries transient probe failures up to maxAttempts (retry path)", () => {
    let calls = 0;
    const result = runner.verifyFixture(
      admin,
      DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES[0],
      {
        maxAttempts: 3,
        probe: () => {
          calls += 1;
          if (calls < 2) {
            throw new Error("Transient snapshot lock");
          }
        },
      },
    );
    expect(result.compatible).toBe(true);
    expect(result.attempts).toBe(2);
  });

  it("rejects callers lacking SYSTEM_ADMIN permission (authorization path)", () => {
    expect(() =>
      runner.verifyFixture(viewer, DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES[0]),
    ).toThrow(ForbiddenException);
  });

  it("rejects fixtures without rollback SQL", () => {
    const noRollback = {
      ...DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES[0],
      rollbackSql: "   ",
    };
    expect(() => runner.verifyFixture(admin, noRollback)).toThrow(
      BadRequestException,
    );
  });
});
