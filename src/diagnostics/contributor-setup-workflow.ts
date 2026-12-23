import {
  formatContributorReport,
  runContributorChecks,
  type ContributorDiagnosticsIO,
} from "./contributor-diagnostics";
import type { DiagnosticCheck } from "./diagnostics-checks";

export type DiagnosticsActorRole = "ANONYMOUS" | "VIEWER" | "CONTRIBUTOR" | "MAINTAINER";

export interface DiagnosticsActor {
  id: string;
  role: DiagnosticsActorRole;
}

export class ContributorSetupAuthorizationError extends Error {
  readonly code = "DIAGNOSTICS_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "ContributorSetupAuthorizationError";
  }
}

export interface ContributorSetupOptions {
  probeDatabase?: () => Promise<boolean>;
  maxProbeAttempts?: number;
  includeRedactedEnvPreview?: boolean;
}

export interface ContributorSetupBundle {
  ready: boolean;
  checks: DiagnosticCheck[];
  formattedReport: string;
  missingEnvKeys: string[];
  envPreview: Record<string, string> | null;
}

function parseEnvKeys(content: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!content) return map;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    map.set(key, val);
  }
  return map;
}

function redactEnvValue(key: string, value: string): string {
  if (/SECRET|TOKEN|PASSWORD|KEY|DSN|URL/i.test(key)) {
    return value ? "[REDACTED]" : "";
  }
  return value;
}

export function checkEnvExampleParity(io: ContributorDiagnosticsIO): {
  check: DiagnosticCheck;
  missingKeys: string[];
} {
  const exampleRaw = io.readFile(".env.example");
  const envRaw = io.readFile(".env");
  if (!exampleRaw) {
    return {
      missingKeys: [],
      check: {
        name: "config:env-parity",
        status: "skip",
        detail: ".env.example not present; skipping parity comparison",
      },
    };
  }
  if (!envRaw) {
    return {
      missingKeys: [],
      check: {
        name: "config:env-parity",
        status: "fail",
        detail: ".env is missing; cannot verify required keys against .env.example",
        remediation: "Copy .env.example to .env and populate local development values.",
      },
    };
  }

  const exampleMap = parseEnvKeys(exampleRaw);
  const actualMap = parseEnvKeys(envRaw);
  const missingKeys = [...exampleMap.keys()].filter((k) => !actualMap.has(k));

  if (missingKeys.length > 0) {
    return {
      missingKeys,
      check: {
        name: "config:env-parity",
        status: "warn",
        detail: `Missing ${missingKeys.length} key(s) from .env.example: ${missingKeys.slice(0, 5).join(", ")}`,
        remediation: "Add missing keys from .env.example to your local .env file.",
      },
    };
  }

  return {
    missingKeys: [],
    check: {
      name: "config:env-parity",
      status: "pass",
      detail: `All ${exampleMap.size} key(s) from .env.example are present in .env`,
    },
  };
}

/**
 * Runs contributor setup diagnostics with env parity verification, retryable
 * local service probing, secret redaction, and actor authorization (#627).
 */
export async function runContributorSetupDiagnostics(
  actor: DiagnosticsActor,
  io: ContributorDiagnosticsIO,
  options: ContributorSetupOptions = {},
): Promise<ContributorSetupBundle> {
  if (!actor?.id?.trim() || actor.role === "ANONYMOUS") {
    throw new ContributorSetupAuthorizationError("Authenticated contributor or maintainer actor is required");
  }
  if (options.includeRedactedEnvPreview && actor.role === "VIEWER") {
    throw new ContributorSetupAuthorizationError(
      "VIEWER role is not permitted to export local environment previews",
    );
  }

  const baseChecks = await runContributorChecks(io);
  const parity = checkEnvExampleParity(io);
  const checks: DiagnosticCheck[] = [...baseChecks, parity.check];

  if (options.probeDatabase) {
    const maxAttempts = Math.max(1, options.maxProbeAttempts ?? 3);
    let ok = false;
    let attempts = 0;
    let lastErr = "unreachable";

    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        ok = await options.probeDatabase();
        if (ok) break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    checks.push(
      ok
        ? {
            name: "services:database-probe",
            status: "pass",
            detail: `Database reachable (attempt ${attempts}/${maxAttempts})`,
          }
        : {
            name: "services:database-probe",
            status: "fail",
            detail: `Database probe failed after ${attempts} attempt(s): ${lastErr}`,
            remediation: "Start local Postgres (`docker compose up -d postgres`) and verify DATABASE_URL.",
          },
    );
  }

  let envPreview: Record<string, string> | null = null;
  if (options.includeRedactedEnvPreview) {
    const map = parseEnvKeys(io.readFile(".env"));
    envPreview = {};
    for (const [k, v] of map.entries()) {
      envPreview[k] = redactEnvValue(k, v);
    }
  }

  const hasFailure = checks.some((c) => c.status === "fail");
  return {
    ready: !hasFailure,
    checks,
    formattedReport: formatContributorReport(checks),
    missingEnvKeys: parity.missingKeys,
    envPreview,
  };
}
