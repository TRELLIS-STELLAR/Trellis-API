import { ConfigService } from "@nestjs/config";
import {
  buildSharedTypeOrmOptions,
  createCliDataSourceOptions,
  createRuntimeTypeOrmOptions,
  resolveTypeOrmLogging,
  resolveTypeOrmMigrationsRun,
  resolveTypeOrmSsl,
  resolveTypeOrmSynchronize,
  SHARED_MIGRATION_PATHS,
  stripConflictingSslQueryParams,
} from "./typeorm.config";

describe("typeorm.config (issues #634, #635, #636)", () => {
  describe("resolveTypeOrmLogging (#635)", () => {
    it("defaults to false in production and development when TYPEORM_LOGGING is unset", () => {
      expect(resolveTypeOrmLogging({ NODE_ENV: "production" })).toBe(false);
      expect(resolveTypeOrmLogging({ NODE_ENV: "development" })).toBe(false);
      expect(resolveTypeOrmLogging({})).toBe(false);
    });

    it("enables full logging only when explicitly opted in", () => {
      expect(resolveTypeOrmLogging({ TYPEORM_LOGGING: "true" })).toBe(true);
      expect(resolveTypeOrmLogging({ TYPEORM_LOGGING: "all" })).toBe("all");
      expect(resolveTypeOrmLogging({ TYPEORM_LOGGING: "false" })).toBe(false);
    });

    it("parses and deduplicates valid comma-separated TypeORM log levels", () => {
      expect(
        resolveTypeOrmLogging({
          TYPEORM_LOGGING: "error, warn, error, migration",
        }),
      ).toEqual(["error", "warn", "migration"]);
    });

    it("fails closed to false when TYPEORM_LOGGING contains only unknown levels", () => {
      expect(
        resolveTypeOrmLogging({ TYPEORM_LOGGING: "verbose,invalid" }),
      ).toBe(false);
    });
  });

  describe("resolveTypeOrmSynchronize (#634)", () => {
    it("always returns false in production, even if DB_SYNCHRONIZE=true", () => {
      expect(resolveTypeOrmSynchronize({ NODE_ENV: "production" })).toBe(false);
      expect(
        resolveTypeOrmSynchronize({
          NODE_ENV: "production",
          DB_SYNCHRONIZE: "true",
        }),
      ).toBe(false);
    });

    it("defaults to false in development and requires explicit DB_SYNCHRONIZE=true", () => {
      expect(resolveTypeOrmSynchronize({ NODE_ENV: "development" })).toBe(
        false,
      );
      expect(
        resolveTypeOrmSynchronize({
          NODE_ENV: "development",
          DB_SYNCHRONIZE: "true",
        }),
      ).toBe(true);
    });

    it("defaults to true in test unless explicitly disabled", () => {
      expect(resolveTypeOrmSynchronize({ NODE_ENV: "test" })).toBe(true);
      expect(
        resolveTypeOrmSynchronize({
          NODE_ENV: "test",
          DB_SYNCHRONIZE: "false",
        }),
      ).toBe(false);
    });
  });

  describe("resolveTypeOrmMigrationsRun (#634)", () => {
    it("defaults to false and turns on only when DB_MIGRATIONS_RUN=true", () => {
      expect(resolveTypeOrmMigrationsRun({})).toBe(false);
      expect(resolveTypeOrmMigrationsRun({ DB_MIGRATIONS_RUN: "false" })).toBe(
        false,
      );
      expect(resolveTypeOrmMigrationsRun({ DB_MIGRATIONS_RUN: "true" })).toBe(
        true,
      );
    });
  });

  describe("resolveTypeOrmSsl (#636)", () => {
    it("enables strict certificate verification by default in production", () => {
      expect(resolveTypeOrmSsl({ NODE_ENV: "production" })).toEqual({
        rejectUnauthorized: true,
      });
    });

    it("supports explicit opt-out via DATABASE_SSL_REJECT_UNAUTHORIZED=false", () => {
      expect(
        resolveTypeOrmSsl({
          NODE_ENV: "production",
          DATABASE_SSL_REJECT_UNAUTHORIZED: "false",
        }),
      ).toEqual({
        rejectUnauthorized: false,
      });
    });

    it("allows explicitly disabling TLS via DATABASE_SSL=false", () => {
      expect(
        resolveTypeOrmSsl({ NODE_ENV: "production", DATABASE_SSL: "false" }),
      ).toBe(false);
    });

    it("disables TLS by default in non-production unless enabled or a CA is configured", () => {
      expect(resolveTypeOrmSsl({ NODE_ENV: "development" })).toBe(false);
      expect(
        resolveTypeOrmSsl({ NODE_ENV: "development", DATABASE_SSL: "true" }),
      ).toEqual({ rejectUnauthorized: true });
    });

    it("loads inline CA bundles and unescapes literal newline sequences", () => {
      const result = resolveTypeOrmSsl({
        NODE_ENV: "production",
        DATABASE_SSL_CA:
          "-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----",
      });
      expect(result).toEqual({
        rejectUnauthorized: true,
        ca: "-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----",
      });
    });

    it("loads CA bundles from DATABASE_SSL_CA_PATH via file reader", () => {
      const mockRead = jest
        .fn()
        .mockReturnValue(
          "-----BEGIN CERTIFICATE-----\nFILE\n-----END CERTIFICATE-----\n",
        );

      const result = resolveTypeOrmSsl(
        {
          NODE_ENV: "development",
          DATABASE_SSL_CA_PATH: "/etc/ssl/certs/rds-ca.pem",
        },
        mockRead,
      );

      expect(mockRead).toHaveBeenCalledWith(
        "/etc/ssl/certs/rds-ca.pem",
        "utf8",
      );
      expect(result).toEqual({
        rejectUnauthorized: true,
        ca: "-----BEGIN CERTIFICATE-----\nFILE\n-----END CERTIFICATE-----",
      });
    });

    it("combines inline CA and file CA when both are supplied", () => {
      const mockRead = jest.fn().mockReturnValue("FILE_CA");
      const result = resolveTypeOrmSsl(
        {
          NODE_ENV: "production",
          DATABASE_SSL_CA: "INLINE_CA",
          DATABASE_SSL_CA_PATH: "/etc/ssl/ca.pem",
        },
        mockRead,
      );

      expect(result).toEqual({
        rejectUnauthorized: true,
        ca: ["INLINE_CA", "FILE_CA"],
      });
    });

    it("strips conflicting SSL query params so pg cannot clobber ca or downgrade rejectUnauthorized", () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const ConnectionParameters = require("pg/lib/connection-parameters");

      const cleaned = stripConflictingSslQueryParams(
        "postgresql://user:pass@rds.example.com:5432/trellis?sslmode=no-verify&application_name=trellis",
      );
      expect(cleaned).toBe(
        "postgresql://user:pass@rds.example.com:5432/trellis?application_name=trellis",
      );

      const opts = buildSharedTypeOrmOptions({
        NODE_ENV: "production",
        DATABASE_URL:
          "postgresql://user:pass@rds.example.com:5432/trellis?sslmode=require&application_name=trellis",
        DATABASE_SSL_CA:
          "-----BEGIN CERTIFICATE-----\\nTEST\\n-----END CERTIFICATE-----",
      });

      const pgParams = new ConnectionParameters({
        connectionString: opts.url,
        ssl: opts.ssl,
      });

      expect(pgParams.ssl).toEqual({
        rejectUnauthorized: true,
        ca: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
      });
      expect(pgParams.application_name).toBe("trellis");
    });

    it("fails fast if DATABASE_SSL_CA_PATH cannot be read or is empty", () => {
      const failingRead = jest.fn(() => {
        throw new Error("ENOENT");
      });
      expect(() =>
        resolveTypeOrmSsl(
          { NODE_ENV: "production", DATABASE_SSL_CA_PATH: "/missing.pem" },
          failingRead,
        ),
      ).toThrow(/Failed to read DATABASE_SSL_CA_PATH/);

      const emptyRead = jest.fn().mockReturnValue("   \n");
      expect(() =>
        resolveTypeOrmSsl(
          { NODE_ENV: "production", DATABASE_SSL_CA_PATH: "/empty.pem" },
          emptyRead,
        ),
      ).toThrow(/is empty/);
    });
  });

  describe("shared runtime & CLI options", () => {
    it("throws in production when DATABASE_URL is missing and required", () => {
      expect(() =>
        buildSharedTypeOrmOptions({ NODE_ENV: "production" }, undefined, {
          requireProductionUrl: true,
        }),
      ).toThrow("DATABASE_URL must be set in production");
    });

    it("produces matching TLS, logging, and migration paths for runtime and CLI", () => {
      const envValues: Record<string, string> = {
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://user:pass@db.example.com:5432/trellis",
        TYPEORM_LOGGING: "error,warn",
        DB_SYNCHRONIZE: "true",
      };
      const configService = {
        get: (key: string) => envValues[key],
      } as unknown as ConfigService;

      const runtimeOpts = createRuntimeTypeOrmOptions(configService);
      const cliOpts = createCliDataSourceOptions(envValues);

      expect(runtimeOpts.synchronize).toBe(false);
      expect(cliOpts.synchronize).toBe(false);
      expect(runtimeOpts.logging).toEqual(["error", "warn"]);
      expect(cliOpts.logging).toEqual(["error", "warn"]);
      expect((runtimeOpts as { ssl?: unknown }).ssl).toEqual({
        rejectUnauthorized: true,
      });
      expect(cliOpts.ssl).toEqual({ rejectUnauthorized: true });
      expect(runtimeOpts.migrations).toEqual([...SHARED_MIGRATION_PATHS]);
      expect(cliOpts.migrations).toEqual([...SHARED_MIGRATION_PATHS]);
      expect(
        SHARED_MIGRATION_PATHS.every(
          (pattern) =>
            pattern.includes("!(*.spec") && !pattern.endsWith(".{ts,js}"),
        ),
      ).toBe(true);
    });
  });
});
