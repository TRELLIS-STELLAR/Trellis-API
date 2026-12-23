#!/usr/bin/env node
"use strict";

/**
 * Cross-platform Python OpenAPI SDK generator (issue #666).
 *
 * Replaces POSIX-only `$(npm run -s get-version 2>/dev/null || echo '0.1.0')`
 * shell substitution in `package.json` with a zero-dependency Node.js runner
 * that works identically on Windows (cmd.exe / PowerShell), macOS, and Linux.
 *
 * Complexity:
 * - Time:  O(M) to read and parse `package.json` metadata (bounded constant),
 *          O(A) to assemble generator CLI arguments (A = 8 fixed args).
 * - Space: O(M + A) transient memory before spawning the generator process.
 *
 * Usage:
 *   npm run openapi:client:python
 *   node scripts/generate-python-client.js
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json");
const DEFAULT_FALLBACK_VERSION = "0.1.0";
const DEFAULT_INPUT_SPEC = "docs/openapi.json";
const DEFAULT_OUTPUT_DIR = "sdks/python";
const DEFAULT_PACKAGE_NAME = "trellis_api";
const GENERATOR_PACKAGE = "@openapitools/openapi-generator-cli@2.42.0";

const SAFE_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const WINDOWS_CMD_NEEDS_QUOTING = /[\s"&|<>^(),;=!%]/;

/**
 * Reads `version` from `package.json`, falling back to `fallbackVersion` when
 * the file is unreadable, invalid JSON, or has a missing/unsafe version string.
 *
 * Complexity: O(M) time and space where M is the byte length of `package.json`.
 */
function readPackageVersion(
  packageJsonPath = DEFAULT_PACKAGE_JSON_PATH,
  fallbackVersion = DEFAULT_FALLBACK_VERSION,
) {
  try {
    const raw = fs.readFileSync(packageJsonPath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string") {
      const candidate = parsed.version.trim();
      if (SAFE_VERSION_PATTERN.test(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Fall through to deterministic fallback version.
  }
  return fallbackVersion;
}

/**
 * Quotes a single argument for `cmd.exe /d /s /c "..."` so delimiters such as
 * `=`, `,`, and whitespace are preserved verbatim when passed to `npx.cmd`.
 *
 * Complexity: O(L) time and space where L is the argument string length.
 */
function quoteWindowsCmdArg(arg) {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error("Invalid control character in generator argument");
  }
  if (!WINDOWS_CMD_NEEDS_QUOTING.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${escaped}"`;
}

/**
 * Builds the platform-appropriate `spawnSync` invocation for
 * `@openapitools/openapi-generator-cli`.
 *
 * - POSIX (macOS/Linux): invokes `npx` directly with `shell: false`.
 * - Windows (`win32`): invokes `cmd.exe /d /s /c "<cmd>"` with `shell: false`
 *   and `windowsVerbatimArguments: true` to execute `npx.cmd` reliably without
 *   CVE-2024-27980 `EINVAL` errors or Node.js `DEP0190` deprecation warnings.
 *
 * Complexity: O(A) time and space over the fixed argument list.
 */
function buildGeneratorCommand({
  version,
  platform = process.platform,
  cwd = REPO_ROOT,
  env = process.env,
  inputSpec = DEFAULT_INPUT_SPEC,
  outputDir = DEFAULT_OUTPUT_DIR,
  packageName = DEFAULT_PACKAGE_NAME,
} = {}) {
  const resolvedVersion =
    typeof version === "string" && SAFE_VERSION_PATTERN.test(version.trim())
      ? version.trim()
      : DEFAULT_FALLBACK_VERSION;

  const generatorArgs = [
    GENERATOR_PACKAGE,
    "generate",
    "-i",
    inputSpec,
    "-g",
    "python",
    "-o",
    outputDir,
    `--additional-properties=packageName=${packageName},packageVersion=${resolvedVersion}`,
  ];

  if (platform === "win32") {
    const comSpec = env?.ComSpec || env?.COMSPEC || "cmd.exe";
    const commandLine = ["npx.cmd", ...generatorArgs]
      .map(quoteWindowsCmdArg)
      .join(" ");

    return {
      command: comSpec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      options: {
        cwd,
        stdio: "inherit",
        shell: false,
        windowsVerbatimArguments: true,
      },
    };
  }

  return {
    command: "npx",
    args: generatorArgs,
    options: {
      cwd,
      stdio: "inherit",
      shell: false,
    },
  };
}

/**
 * Reads the package version and executes the Python OpenAPI client generator.
 * Returns the numeric process exit code.
 */
function runPythonClientGenerator({
  packageJsonPath = DEFAULT_PACKAGE_JSON_PATH,
  platform = process.platform,
  cwd = REPO_ROOT,
  env = process.env,
  spawnFn = spawnSync,
} = {}) {
  const version = readPackageVersion(packageJsonPath);
  const { command, args, options } = buildGeneratorCommand({
    version,
    platform,
    cwd,
    env,
  });

  const result = spawnFn(command, args, options);

  if (result.error) {
    console.error(
      `Failed to run OpenAPI Python generator (${command}): ${result.error.message}`,
    );
    return 1;
  }

  if (result.signal) {
    console.error(
      `OpenAPI Python generator terminated by signal: ${result.signal}`,
    );
    return 1;
  }

  return result.status ?? 0;
}

if (require.main === module) {
  process.exitCode = runPythonClientGenerator();
}

module.exports = {
  DEFAULT_FALLBACK_VERSION,
  DEFAULT_INPUT_SPEC,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_PACKAGE_NAME,
  GENERATOR_PACKAGE,
  buildGeneratorCommand,
  quoteWindowsCmdArg,
  readPackageVersion,
  runPythonClientGenerator,
};
