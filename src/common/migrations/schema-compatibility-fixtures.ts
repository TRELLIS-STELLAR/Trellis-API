import { BadRequestException, ForbiddenException } from "../errors/app.exception";
import { Permission, Role, hasPermission } from "../guard/roles.enum";

/**
 * Schema migration compatibility fixtures and verifier (#592).
 *
 * Validates that v1 -> v2 schema migrations remain backward-compatible for
 * existing readers, supports retryable dry-run/verification checks, enforces
 * authorization for fixture execution, and provides deterministic rollback plans.
 */
export interface MigrationActor {
  id: string;
  roles: Role[];
}

export interface SchemaFieldSpec {
  name: string;
  type: "string" | "number" | "boolean" | "timestamp" | "json";
  required: boolean;
  defaultValue?: unknown;
}

export interface SchemaCompatibilityFixture {
  id: string;
  fromVersion: string;
  toVersion: string;
  legacySample: Record<string, unknown>;
  migratedSample: Record<string, unknown>;
  targetSchema: SchemaFieldSpec[];
  rollbackSql: string;
}

export interface CompatibilityCheckResult {
  fixtureId: string;
  compatible: boolean;
  errors: string[];
  attempts: number;
  rollbackSql: string;
}

export const DEFAULT_MIGRATION_COMPATIBILITY_FIXTURES: SchemaCompatibilityFixture[] = [
  {
    id: "vault-account-v1-to-v2",
    fromVersion: "1.0.0",
    toVersion: "2.0.0",
    legacySample: {
      id: "acct-001",
      owner: "GALICE123",
      balanceStroops: 500000,
    },
    migratedSample: {
      id: "acct-001",
      owner: "GALICE123",
      balanceStroops: 500000,
      schemaVersion: 2,
      migratedAt: "2026-12-01T00:00:00.000Z",
    },
    targetSchema: [
      { name: "id", type: "string", required: true },
      { name: "owner", type: "string", required: true },
      { name: "balanceStroops", type: "number", required: true },
      { name: "schemaVersion", type: "number", required: true, defaultValue: 2 },
      { name: "migratedAt", type: "timestamp", required: false },
    ],
    rollbackSql:
      "ALTER TABLE vault_accounts DROP COLUMN IF EXISTS schema_version, DROP COLUMN IF EXISTS migrated_at;",
  },
];

export class SchemaCompatibilityRunner {
  verifyFixture(
    actor: MigrationActor,
    fixture: SchemaCompatibilityFixture,
    options: { maxAttempts?: number; probe?: (attempt: number) => void } = {},
  ): CompatibilityCheckResult {
    if (!hasPermission(actor.roles, Permission.SYSTEM_ADMIN)) {
      throw new ForbiddenException(
        "Caller lacks SYSTEM_ADMIN permission to run schema compatibility fixtures",
      );
    }

    const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
    let attempts = 0;
    let lastError: unknown;

    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        options.probe?.(attempts);
        const errors: string[] = [];

        // 1. Legacy fields must survive migration unchanged (backward compatibility).
        for (const [key, value] of Object.entries(fixture.legacySample)) {
          if (fixture.migratedSample[key] !== value) {
            errors.push(`Legacy field '${key}' changed or dropped during migration`);
          }
        }

        // 2. Target schema required fields and types must be satisfied.
        for (const field of fixture.targetSchema) {
          const val = fixture.migratedSample[field.name];
          if (val === undefined || val === null) {
            if (field.required && field.defaultValue === undefined) {
              errors.push(`Missing required target field '${field.name}'`);
            }
            continue;
          }
          if (field.type === "number" && typeof val !== "number") {
            errors.push(`Field '${field.name}' expected number`);
          } else if (
            (field.type === "string" || field.type === "timestamp") &&
            typeof val !== "string"
          ) {
            errors.push(`Field '${field.name}' expected string`);
          } else if (field.type === "boolean" && typeof val !== "boolean") {
            errors.push(`Field '${field.name}' expected boolean`);
          }
        }

        if (!fixture.rollbackSql.trim()) {
          throw new BadRequestException("Fixture must include a non-empty rollbackSql");
        }

        return {
          fixtureId: fixture.id,
          compatible: errors.length === 0,
          errors,
          attempts,
          rollbackSql: fixture.rollbackSql,
        };
      } catch (err) {
        lastError = err;
        if (err instanceof BadRequestException || attempts >= maxAttempts) {
          throw err;
        }
      }
    }

    throw lastError;
  }
}
