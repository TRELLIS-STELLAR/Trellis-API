#!/usr/bin/env node
"use strict";

/**
 * Verifies package.json runtime dependencies against actual codebase imports
 * and rejects Node.js built-in-shadowing or duplicate Redis client packages
 * (issues #644, #647).
 *
 * Complexity:
 * - Time:  O(S + C + D) where S is total source bytes scanned across src/ and
 *          scripts/, C is total bytes of package.json scripts, and D is the
 *          number of declared dependencies.
 * - Space: O(U) where U is the number of unique imported package names.
 */

const fs = require("node:fs");
const { isBuiltin } = require("node:module");
const path = require("node:path");

const SOURCE_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".cjs"]);

/**
 * Runtime peer dependencies loaded dynamically by NestJS or TypeScript without
 * necessarily appearing as direct ES/CommonJS imports in application code.
 */
const FRAMEWORK_IMPLICIT_DEPENDENCIES = new Set([
  "@nestjs/platform-socket.io",
  "multer",
  "passport",
  "reflect-metadata",
  "swagger-ui-express",
]);

/**
 * Pre-existing runtime dependencies not yet cleaned up outside issue #647.
 * Treated as a strict ratchet: no new unused dependency may be added, and
 * entries here should be removed as they are adopted or dropped.
 */
const BASELINE_IGNORED_DEPENDENCIES = new Set([
  "@nestjs/cqrs",
  "@sentry/nestjs",
  "@willsoto/nestjs-prometheus",
  "jsonwebtoken",
  "openai",
]);

const STATIC_IMPORT_RE =
  /(?:^|[;\r\n])\s*(?:import|export)\b[^;"']*?\bfrom\s*["']([^"']+)["']/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\r\n])\s*import\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g;

/**
 * Normalizes a module specifier to its bare npm package name in O(k) time
 * (k = specifier length), or returns null for relative/alias/node: specifiers.
 */
function extractPackageName(specifier) {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("src/")
  ) {
    return null;
  }

  if (specifier.startsWith("@")) {
    const firstSlash = specifier.indexOf("/");
    if (firstSlash === -1) return null;
    const secondSlash = specifier.indexOf("/", firstSlash + 1);
    return secondSlash === -1 ? specifier : specifier.slice(0, secondSlash);
  }

  const slash = specifier.indexOf("/");
  return slash === -1 ? specifier : specifier.slice(0, slash);
}

/**
 * Extracts all bare npm package names referenced by imports/requires in a
 * source file. Strips block and full-line comments to avoid false negatives.
 */
function extractSpecifiers(source) {
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

  const packages = new Set();
  for (const pattern of [
    STATIC_IMPORT_RE,
    SIDE_EFFECT_IMPORT_RE,
    DYNAMIC_IMPORT_RE,
  ]) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(cleaned)) !== null) {
      const pkgName = extractPackageName(match[1]);
      if (pkgName) packages.add(pkgName);
    }
  }
  return packages;
}

function isProductionSourceFile(fileName) {
  if (!SOURCE_EXTENSIONS.has(path.extname(fileName))) return false;
  if (
    fileName.endsWith(".d.ts") ||
    fileName.endsWith(".spec.ts") ||
    fileName.endsWith(".test.ts") ||
    fileName.endsWith(".spec.js") ||
    fileName.endsWith(".test.js") ||
    fileName.endsWith(".test.mjs")
  ) {
    return false;
  }
  return true;
}

function collectSourceFiles(directory, out = []) {
  if (!fs.existsSync(directory)) return out;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      collectSourceFiles(fullPath, out);
    } else if (entry.isFile() && isProductionSourceFile(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

function collectUsedPackages(rootDir, pkg) {
  const used = new Set();
  const scanDirs = [path.join(rootDir, "src"), path.join(rootDir, "scripts")];

  for (const dir of scanDirs) {
    for (const filePath of collectSourceFiles(dir)) {
      const content = fs.readFileSync(filePath, "utf8");
      for (const pkgName of extractSpecifiers(content)) {
        used.add(pkgName);
      }
    }
  }

  const scriptCommands = Object.values(pkg.scripts || {}).join(" ");
  if (scriptCommands) {
    for (const depName of Object.keys(pkg.dependencies || {})) {
      const escaped = depName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tokenRe = new RegExp(`(?:^|[\\s'"/])${escaped}(?:$|[\\s'"/@])`);
      if (tokenRe.test(scriptCommands)) {
        used.add(depName);
      }
    }
  }

  return used;
}

/**
 * Analyzes package.json dependencies against used package names.
 * Pure function for deterministic testing (O(D) time, O(D) space).
 */
function analyzeDependencies(pkg, usedPackages, options = {}) {
  const implicitDeps =
    options.implicitDependencies ?? FRAMEWORK_IMPLICIT_DEPENDENCIES;
  const baselineIgnored =
    options.baselineIgnored ?? BASELINE_IGNORED_DEPENDENCIES;

  const dependencies = Object.keys(pkg.dependencies || {});
  const devDependencies = Object.keys(pkg.devDependencies || {});

  const builtinShadowing = [];
  for (const [section, names] of [
    ["dependencies", dependencies],
    ["devDependencies", devDependencies],
  ]) {
    for (const name of names) {
      if (isBuiltin(name)) {
        builtinShadowing.push(`${name} (in ${section})`);
      }
    }
  }

  const duplicateRedisDriver =
    (dependencies.includes("redis") || devDependencies.includes("redis")) &&
    (dependencies.includes("ioredis") || devDependencies.includes("ioredis"));

  const unused = [];
  for (const name of dependencies) {
    if (isBuiltin(name)) continue;
    if (usedPackages.has(name) || implicitDeps.has(name)) continue;

    if (name.startsWith("@types/")) {
      const target = name.slice("@types/".length);
      if (usedPackages.has(target) || implicitDeps.has(target)) continue;
    }

    if (baselineIgnored.has(name)) continue;
    unused.push(name);
  }

  builtinShadowing.sort();
  unused.sort();

  return { builtinShadowing, duplicateRedisDriver, unused };
}

function run(rootDir = path.resolve(__dirname, "..")) {
  const pkgPath = path.join(rootDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const usedPackages = collectUsedPackages(rootDir, pkg);
  const { builtinShadowing, duplicateRedisDriver, unused } =
    analyzeDependencies(pkg, usedPackages);

  let failed = false;

  if (builtinShadowing.length > 0) {
    failed = true;
    console.error("Node.js built-in-shadowing packages found in package.json:");
    for (const entry of builtinShadowing) {
      console.error(`  - ${entry}`);
    }
  }

  if (duplicateRedisDriver) {
    failed = true;
    console.error(
      "Duplicate Redis client detected: use ioredis everywhere and remove the `redis` package (#644).",
    );
  }

  if (unused.length > 0) {
    failed = true;
    console.error("Unused runtime dependencies found in package.json:");
    for (const name of unused) {
      console.error(`  - ${name}`);
    }
  }

  if (failed) return 1;

  console.log(
    `Dependency check passed: ${Object.keys(pkg.dependencies || {}).length} runtime dependencies verified (${usedPackages.size} unique imports scanned).`,
  );
  return 0;
}

if (require.main === module) {
  process.exitCode = run(
    process.argv[2] ? path.resolve(process.argv[2]) : undefined,
  );
}

module.exports = {
  FRAMEWORK_IMPLICIT_DEPENDENCIES,
  BASELINE_IGNORED_DEPENDENCIES,
  extractPackageName,
  extractSpecifiers,
  collectUsedPackages,
  analyzeDependencies,
  run,
};
