import "dotenv/config";
import { readFileSync } from "fs";
import { join } from "path";
import type { ConfigService } from "@nestjs/config";
import type { TypeOrmModuleOptions } from "@nestjs/typeorm";
import { DataSource, type LoggerOptions, type LogLevel } from "typeorm";
import type { PostgresConnectionOptions } from "typeorm/driver/postgres/PostgresConnectionOptions";

/**
 * Subset of environment variables consumed by the shared TypeORM configuration.
 * Accepting a plain key/value map keeps every resolver pure, O(1), and directly
 * unit-testable without mutating `process.env`.
 */
export interface TypeOrmEnvConfig {
  NODE_ENV?: string;
  DATABASE_URL?: string;
  DATABASE_PASSWORD?: string;
  DB_HOST?: string;
  DB_PORT?: string;
  DB_USERNAME?: string;
  DB_PASSWORD?: string;
  DB_NAME?: string;
  DB_DATABASE?: string;
  TYPEORM_LOGGING?: string;
  DB_SYNCHRONIZE?: string;
  DB_MIGRATIONS_RUN?: string;
  DATABASE_SSL?: string;
  DATABASE_SSL_REJECT_UNAUTHORIZED?: string;
  DATABASE_SSL_CA?: string;
  DATABASE_SSL_CA_PATH?: string;
}

/**
 * TLS options forwarded by TypeORM / node-postgres (`pg`) to Node's `tls.connect()`.
 */
export interface PostgresSslConfig {
  rejectUnauthorized: boolean;
  ca?: string | string[];
}

export type FileReader = (path: string, encoding: BufferEncoding) => string;

const VALID_TYPEORM_LOG_LEVELS: ReadonlySet<LogLevel> = new Set<LogLevel>([
  "query",
  "schema",
  "error",
  "warn",
  "info",
  "log",
  "migration",
]);

const SOURCE_ROOT = join(__dirname, "..");
const IS_COMPILED_JS = __filename.endsWith(".js");

const SSL_URL_PARAMS_TO_STRIP: ReadonlySet<string> = new Set([
  "ssl",
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "uselibpqcompat",
]);

function toGlobPath(...segments: string[]): string {
  return join(...segments).replace(/\\/g, "/");
}

/**
 * Migration glob patterns shared by both the TypeORM CLI and runtime boot.
 * - Compiled `dist/` runtime (`*.js`) matches only `!(*.spec).js` so emitted
 *   `.d.ts` declaration files are never `require()`d by Node.
 * - Source `ts-node` runtime (`*.ts`) matches only `!(*.spec|*.d).ts` so Jest
 *   specs and `.d.ts` files are excluded.
 */
export const SHARED_MIGRATION_PATHS: readonly string[] = IS_COMPILED_JS
  ? [
      toGlobPath(SOURCE_ROOT, "migrations", "!(*.spec).js"),
      toGlobPath(SOURCE_ROOT, "**", "migration", "!(*.spec).js"),
      toGlobPath(SOURCE_ROOT, "**", "migrations", "!(*.spec).js"),
    ]
  : [
      toGlobPath(SOURCE_ROOT, "migrations", "!(*.spec|*.d).ts"),
      toGlobPath(SOURCE_ROOT, "**", "migration", "!(*.spec|*.d).ts"),
      toGlobPath(SOURCE_ROOT, "**", "migrations", "!(*.spec|*.d).ts"),
    ];

/**
 * Strips SSL query parameters (`ssl`, `sslmode`, `sslrootcert`, `sslcert`,
 * `sslkey`, `uselibpqcompat`) from `DATABASE_URL` so `pg-connection-string`
 * cannot silently clobber `ssl.ca` or downgrade `ssl.rejectUnauthorized: true`.
 *
 * Complexity: O(q) over the URL's query parameters (typically O(1)).
 */
export function stripConflictingSslQueryParams(databaseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    return databaseUrl;
  }

  let changed = false;
  for (const key of Array.from(parsed.searchParams.keys())) {
    if (SSL_URL_PARAMS_TO_STRIP.has(key.toLowerCase())) {
      parsed.searchParams.delete(key);
      changed = true;
    }
  }

  return changed ? parsed.toString() : databaseUrl;
}

/**
 * Resolves TypeORM query logging from `TYPEORM_LOGGING` (issue #635).
 *
 * - Default: `false` (no per-query SQL or parameter PII in logs).
 * - `"true"` -> `true`, `"all"` -> `"all"`.
 * - Comma-separated `LogLevel` list (e.g. `"error,warn"`) -> validated array.
 *
 * Complexity: O(k) time and space where k <= 7 valid log levels (bounded O(1)).
 */
export function resolveTypeOrmLogging(env: TypeOrmEnvConfig): LoggerOptions {
  const raw = env.TYPEORM_LOGGING?.trim();
  if (!raw || raw.toLowerCase() === "false") {
    return false;
  }

  const normalized = raw.toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "all") {
    return "all";
  }

  const levels = new Set<LogLevel>();
  for (const token of normalized.split(",")) {
    const level = token.trim() as LogLevel;
    if (VALID_TYPEORM_LOG_LEVELS.has(level)) {
      levels.add(level);
    }
  }

  return levels.size > 0 ? Array.from(levels) : false;
}

/**
 * Resolves runtime schema synchronization (issue #634).
 *
 * - Production: ALWAYS `false` (fail-closed — even if `DB_SYNCHRONIZE=true` is set).
 * - Test: `true` unless `DB_SYNCHRONIZE=false`.
 * - Development / other: `false` by default; requires explicit `DB_SYNCHRONIZE=true`.
 *
 * Complexity: O(1) time and space.
 */
export function resolveTypeOrmSynchronize(env: TypeOrmEnvConfig): boolean {
  const nodeEnv = (env.NODE_ENV ?? "development").trim().toLowerCase();
  if (nodeEnv === "production") {
    return false;
  }
  if (nodeEnv === "test") {
    return env.DB_SYNCHRONIZE?.trim().toLowerCase() !== "false";
  }
  return env.DB_SYNCHRONIZE?.trim().toLowerCase() === "true";
}

/**
 * Resolves whether pending migrations execute automatically on runtime boot (#634).
 * Defaults to `false` so deployments can run `npm run migration:run` as an
 * explicit release step, or opt in via `DB_MIGRATIONS_RUN=true`.
 *
 * Complexity: O(1) time and space.
 */
export function resolveTypeOrmMigrationsRun(env: TypeOrmEnvConfig): boolean {
  return env.DB_MIGRATIONS_RUN?.trim().toLowerCase() === "true";
}

/**
 * Resolves PostgreSQL TLS options (issue #636).
 *
 * - Production enables TLS by default unless explicitly disabled via `DATABASE_SSL=false`.
 * - Non-production enables TLS when `DATABASE_SSL=true` or a CA is configured.
 * - Certificate verification (`rejectUnauthorized: true`) is ON by default whenever
 *   TLS is enabled; opt out only with `DATABASE_SSL_REJECT_UNAUTHORIZED=false`.
 * - Supports custom CA bundles via `DATABASE_SSL_CA` (inline PEM, `\n` unescaped)
 *   and/or `DATABASE_SSL_CA_PATH` (PEM file path).
 *
 * Complexity: O(1) without CA; O(|CA|) time and space once at startup when reading a CA bundle.
 */
export function resolveTypeOrmSsl(
  env: TypeOrmEnvConfig,
  readFile: FileReader = readFileSync,
): false | PostgresSslConfig {
  const isProduction =
    (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  const explicitSsl = env.DATABASE_SSL?.trim().toLowerCase();
  const inlineCaRaw = env.DATABASE_SSL_CA?.trim();
  const caPath = env.DATABASE_SSL_CA_PATH?.trim();

  if (explicitSsl === "false") {
    return false;
  }

  const sslEnabled =
    explicitSsl === "true" || isProduction || Boolean(inlineCaRaw || caPath);
  if (!sslEnabled) {
    return false;
  }

  const rejectUnauthorized =
    env.DATABASE_SSL_REJECT_UNAUTHORIZED?.trim().toLowerCase() !== "false";

  const caCerts: string[] = [];
  if (inlineCaRaw) {
    caCerts.push(inlineCaRaw.replace(/\\n/g, "\n"));
  }
  if (caPath) {
    let fileContent: string;
    try {
      fileContent = readFile(caPath, "utf8").trim();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to read DATABASE_SSL_CA_PATH ("${caPath}"): ${reason}`,
      );
    }
    if (!fileContent) {
      throw new Error(`DATABASE_SSL_CA_PATH ("${caPath}") is empty`);
    }
    caCerts.push(fileContent);
  }

  const sslConfig: PostgresSslConfig = { rejectUnauthorized };
  if (caCerts.length === 1) {
    sslConfig.ca = caCerts[0];
  } else if (caCerts.length > 1) {
    sslConfig.ca = caCerts;
  }

  return sslConfig;
}

/**
 * Builds the shared PostgreSQL connection options consumed by both the
 * NestJS runtime (`AppModule`) and the TypeORM migration CLI (`DataSource`).
 */
export function buildSharedTypeOrmOptions(
  env: TypeOrmEnvConfig,
  readFile: FileReader = readFileSync,
  options: { requireProductionUrl?: boolean } = {},
): PostgresConnectionOptions {
  const isProduction =
    (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  const databaseUrl = env.DATABASE_URL?.trim();

  if (options.requireProductionUrl && isProduction && !databaseUrl) {
    throw new Error("DATABASE_URL must be set in production");
  }

  const parsedPort = Number(env.DB_PORT ?? 5432);
  const port =
    Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 5432;
  const ssl = resolveTypeOrmSsl(env, readFile);

  return {
    type: "postgres",
    ...(databaseUrl
      ? { url: stripConflictingSslQueryParams(databaseUrl) }
      : {
          host: env.DB_HOST?.trim() || "localhost",
          port,
          username: env.DB_USERNAME?.trim() || "postgres",
          password: env.DB_PASSWORD ?? env.DATABASE_PASSWORD,
          database:
            env.DB_NAME?.trim() || env.DB_DATABASE?.trim() || "swaptrade",
        }),
    migrations: [...SHARED_MIGRATION_PATHS],
    synchronize: false,
    migrationsRun: false,
    logging: resolveTypeOrmLogging(env),
    ssl,
  };
}

/**
 * Extracts `TypeOrmEnvConfig` from NestJS `ConfigService`.
 * NestJS `ConfigService.get()` already resolves validated config and falls back
 * to `process.env`, so reading through it keeps runtime resolution deterministic.
 */
function extractEnvFromConfigService(
  configService: ConfigService,
): TypeOrmEnvConfig {
  const get = (key: keyof TypeOrmEnvConfig): string | undefined => {
    const value = configService.get<string | number | boolean | undefined>(key);
    return value !== undefined && value !== null ? String(value) : undefined;
  };

  return {
    NODE_ENV: get("NODE_ENV"),
    DATABASE_URL: get("DATABASE_URL"),
    DATABASE_PASSWORD: get("DATABASE_PASSWORD"),
    DB_HOST: get("DB_HOST"),
    DB_PORT: get("DB_PORT"),
    DB_USERNAME: get("DB_USERNAME"),
    DB_PASSWORD: get("DB_PASSWORD"),
    DB_NAME: get("DB_NAME"),
    DB_DATABASE: get("DB_DATABASE"),
    TYPEORM_LOGGING: get("TYPEORM_LOGGING"),
    DB_SYNCHRONIZE: get("DB_SYNCHRONIZE"),
    DB_MIGRATIONS_RUN: get("DB_MIGRATIONS_RUN"),
    DATABASE_SSL: get("DATABASE_SSL"),
    DATABASE_SSL_REJECT_UNAUTHORIZED: get("DATABASE_SSL_REJECT_UNAUTHORIZED"),
    DATABASE_SSL_CA: get("DATABASE_SSL_CA"),
    DATABASE_SSL_CA_PATH: get("DATABASE_SSL_CA_PATH"),
  };
}

/**
 * Runtime `TypeOrmModule.forRootAsync` factory shared with `src/app.module.ts`.
 */
export function createRuntimeTypeOrmOptions(
  configService: ConfigService,
  overrides: Partial<
    Pick<
      PostgresConnectionOptions & TypeOrmModuleOptions,
      "subscribers" | "autoLoadEntities" | "extra"
    >
  > = {},
): TypeOrmModuleOptions {
  const env = extractEnvFromConfigService(configService);
  const shared = buildSharedTypeOrmOptions(env, readFileSync, {
    requireProductionUrl: true,
  });

  return {
    ...shared,
    autoLoadEntities: true,
    synchronize: resolveTypeOrmSynchronize(env),
    migrationsRun: resolveTypeOrmMigrationsRun(env),
    extra: {
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    },
    ...overrides,
  };
}

/**
 * CLI `DataSource` options used by `npm run migration:*` and backfill scripts.
 * `synchronize` is unconditionally `false`.
 */
export function createCliDataSourceOptions(
  env: TypeOrmEnvConfig = process.env,
  readFile: FileReader = readFileSync,
): PostgresConnectionOptions {
  return {
    ...buildSharedTypeOrmOptions(env, readFile),
    entities: [
      IS_COMPILED_JS
        ? toGlobPath(SOURCE_ROOT, "**", "*.entity.js")
        : toGlobPath(SOURCE_ROOT, "**", "!(*.d).entity.ts"),
      IS_COMPILED_JS
        ? toGlobPath(SOURCE_ROOT, "**", "entities", "*.entity.js")
        : toGlobPath(SOURCE_ROOT, "**", "entities", "!(*.d).entity.ts"),
    ],
    synchronize: false,
    migrationsRun: false,
  };
}

export default new DataSource(createCliDataSourceOptions());
