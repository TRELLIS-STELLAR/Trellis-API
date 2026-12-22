import type { ContributorDiagnosticsIO } from "./contributor-diagnostics";
import {
  ContributorSetupAuthorizationError,
  runContributorSetupDiagnostics,
} from "./contributor-setup-workflow";

function makeHealthyIO(overrides: Partial<ContributorDiagnosticsIO> = {}): ContributorDiagnosticsIO {
  const files: Record<string, string | null> = {
    ".env.example": "PORT=3000\nDATABASE_URL=postgresql://localhost/dev\nJWT_SECRET=example\n",
    ".env": "PORT=3000\nDATABASE_URL=postgresql://localhost/dev\nJWT_SECRET=real-local-secret-value\n",
  };
  return {
    exec: (cmd) => {
      if (cmd.includes("node --version")) return "v22.0.0";
      if (cmd.includes("npm --version")) return "10.8.0";
      if (cmd.includes("tsc --version")) return "Version 5.6.0";
      if (cmd.includes("nest --version")) return "10.4.9";
      if (cmd.includes("ts-node --version")) return "v10.9.2";
      if (cmd.includes("git rev-parse") || cmd.includes("git --version")) return ".git";
      return "ok";
    },
    getEnv: () => undefined,
    readFile: (p) => {
      if (p in files) return files[p];
      if (p.includes("package.json")) return '{"version":"10.0.0"}';
      return "{}";
    },
    ...overrides,
  };
}

describe("Contributor setup diagnostics workflow (#627)", () => {
  const contributor = { id: "contrib-1", role: "CONTRIBUTOR" as const };
  const viewer = { id: "view-1", role: "VIEWER" as const };

  it("normal path: passes healthy environment, checks .env parity, and redacts sensitive env keys", async () => {
    const bundle = await runContributorSetupDiagnostics(contributor, makeHealthyIO(), {
      includeRedactedEnvPreview: true,
      probeDatabase: async () => true,
    });

    expect(bundle.ready).toBe(true);
    expect(bundle.missingEnvKeys).toEqual([]);
    expect(bundle.envPreview?.PORT).toBe("3000");
    expect(bundle.envPreview?.JWT_SECRET).toBe("[REDACTED]");
  });

  it("failure path: flags missing .env, missing keys, and unreachable database", async () => {
    const ioMissingKey = makeHealthyIO({
      readFile: (p) => {
        if (p === ".env.example") return "PORT=3000\nREDIS_URL=redis://localhost:6379\n";
        if (p === ".env") return "PORT=3000\n";
        return "{}";
      },
    });

    const bundle = await runContributorSetupDiagnostics(contributor, ioMissingKey, {
      probeDatabase: async () => {
        throw new Error("ECONNREFUSED");
      },
      maxProbeAttempts: 2,
    });

    expect(bundle.ready).toBe(false);
    expect(bundle.missingEnvKeys).toEqual(["REDIS_URL"]);
    expect(bundle.formattedReport).toContain("services:database-probe");
  });

  it("retry path: recovers transient database probe failure", async () => {
    let tries = 0;
    const bundle = await runContributorSetupDiagnostics(contributor, makeHealthyIO(), {
      maxProbeAttempts: 3,
      probeDatabase: async () => {
        tries += 1;
        if (tries < 2) throw new Error("starting_up");
        return true;
      },
    });

    expect(tries).toBe(2);
    expect(bundle.ready).toBe(true);
  });

  it("authorization path: rejects anonymous actors and blocks VIEWER env preview export", async () => {
    await expect(
      runContributorSetupDiagnostics({ id: "", role: "ANONYMOUS" }, makeHealthyIO()),
    ).rejects.toThrow(ContributorSetupAuthorizationError);

    await expect(
      runContributorSetupDiagnostics(viewer, makeHealthyIO(), { includeRedactedEnvPreview: true }),
    ).rejects.toThrow(ContributorSetupAuthorizationError);
  });
});
