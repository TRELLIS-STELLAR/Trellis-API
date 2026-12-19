import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  DEFAULT_FALLBACK_VERSION,
  GENERATOR_PACKAGE,
  buildGeneratorCommand,
  quoteWindowsCmdArg,
  readPackageVersion,
  runPythonClientGenerator,
} = require("./generate-python-client.js");

test("readPackageVersion reads valid semver version from package.json", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-py-sdk-"));
  const pkgPath = path.join(tmpDir, "package.json");
  fs.writeFileSync(pkgPath, JSON.stringify({ version: "1.4.2-beta.1" }), "utf8");

  try {
    assert.equal(readPackageVersion(pkgPath), "1.4.2-beta.1");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readPackageVersion falls back to 0.1.0 when missing, malformed, or unsafe", () => {
  const missingPath = path.join(os.tmpdir(), "does-not-exist-package.json");
  assert.equal(readPackageVersion(missingPath), DEFAULT_FALLBACK_VERSION);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-py-sdk-bad-"));
  const badJsonPath = path.join(tmpDir, "bad.json");
  const unsafeVersionPath = path.join(tmpDir, "unsafe.json");
  fs.writeFileSync(badJsonPath, "{not-valid-json", "utf8");
  fs.writeFileSync(
    unsafeVersionPath,
    JSON.stringify({ version: "1.0.0 && calc.exe" }),
    "utf8",
  );

  try {
    assert.equal(readPackageVersion(badJsonPath), DEFAULT_FALLBACK_VERSION);
    assert.equal(readPackageVersion(unsafeVersionPath), DEFAULT_FALLBACK_VERSION);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildGeneratorCommand builds direct npx invocation on macOS and Linux", () => {
  for (const platform of ["darwin", "linux"]) {
    const cmd = buildGeneratorCommand({ version: "0.2.5", platform });
    assert.equal(cmd.command, "npx");
    assert.equal(cmd.options.shell, false);
    assert.deepEqual(cmd.args, [
      GENERATOR_PACKAGE,
      "generate",
      "-i",
      "docs/openapi.json",
      "-g",
      "python",
      "-o",
      "sdks/python",
      "--additional-properties=packageName=trellis_api,packageVersion=0.2.5",
    ]);
  }
});

test("buildGeneratorCommand wraps npx.cmd cleanly via cmd.exe on Windows", () => {
  const cmd = buildGeneratorCommand({
    version: "0.2.5",
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
  });

  assert.equal(cmd.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(cmd.options.shell, false);
  assert.equal(cmd.options.windowsVerbatimArguments, true);
  assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(
    cmd.args[3],
    /^"npx\.cmd @openapitools\/openapi-generator-cli@2\.42\.0 generate -i docs\/openapi\.json -g python -o sdks\/python "--additional-properties=packageName=trellis_api,packageVersion=0\.2\.5""$/,
  );
});

test("quoteWindowsCmdArg quotes delimiters and rejects control characters", () => {
  assert.equal(quoteWindowsCmdArg("generate"), "generate");
  assert.equal(
    quoteWindowsCmdArg("--additional-properties=a=1,b=2"),
    '"--additional-properties=a=1,b=2"',
  );
  assert.throws(() => quoteWindowsCmdArg("bad\narg"), /control character/);
});

test("runPythonClientGenerator spawns generator with package.json version and propagates status", () => {
  const calls = [];
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0 };
  };

  const exitCode = runPythonClientGenerator({
    platform: "linux",
    spawnFn: fakeSpawn,
  });

  assert.equal(exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "npx");
  assert.ok(
    calls[0].args.some((arg) =>
      arg.includes("packageName=trellis_api,packageVersion=0.1.0"),
    ),
  );

  const errorCode = runPythonClientGenerator({
    platform: "win32",
    spawnFn: () => ({ error: new Error("ENOENT") }),
  });
  assert.equal(errorCode, 1);
});
