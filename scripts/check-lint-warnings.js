#!/usr/bin/env node
"use strict";

/**
 * Tracks @typescript-eslint/no-explicit-any and @typescript-eslint/no-unused-vars
 * warning counts and enforces a non-increasing ratchet ceiling (issue #662).
 *
 * Complexity:
 * - Time:  O(M) single pass over all M ESLint messages (plus O(F log K) for top-K summary, K=10).
 * - Space: O(1) for rule counters + O(K) bounded array for top offenders.
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const TRACKED_RULES = [
  "@typescript-eslint/no-explicit-any",
  "@typescript-eslint/no-unused-vars",
];

// Ratchet ceilings pinned to the post-cleanup measured counts (reduced from
// 1,782 / 473 = 2,255 baseline to 1,753 / 454 = 2,207). Lower these values as
// additional folders are cleaned and promoted to `error`.
const WARNING_CEILINGS = {
  "@typescript-eslint/no-explicit-any": 1753,
  "@typescript-eslint/no-unused-vars": 454,
};

function loadEslintReport(args) {
  const inputIdx = args.indexOf("--input");
  if (inputIdx !== -1 && args[inputIdx + 1]) {
    return JSON.parse(fs.readFileSync(args[inputIdx + 1], "utf8"));
  }

  const eslintBin = path.resolve(
    process.cwd(),
    "node_modules",
    ".bin",
    process.platform === "win32" ? "eslint.cmd" : "eslint",
  );

  const result = spawnSync(
    eslintBin,
    ["{src,test}/**/*.ts", "--format", "json"],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );

  if (!result.stdout || !result.stdout.trim()) {
    throw new Error(
      `ESLint produced no JSON output (exit=${result.status}): ${result.stderr || ""}`,
    );
  }

  // Strip any leading banner lines printed before the JSON array.
  const jsonStart = result.stdout.indexOf("[");
  if (jsonStart === -1) {
    throw new Error("Could not locate JSON array in ESLint output");
  }

  return JSON.parse(result.stdout.slice(jsonStart));
}

function summarizeWarnings(report, topLimit = 10) {
  const counts = Object.fromEntries(TRACKED_RULES.map((rule) => [rule, 0]));
  const topOffenders = [];
  const cwdPrefix = process.cwd() + path.sep;

  for (const fileResult of report) {
    let fileTotal = 0;
    for (const msg of fileResult.messages || []) {
      if (msg.severity === 1 && Object.prototype.hasOwnProperty.call(counts, msg.ruleId)) {
        counts[msg.ruleId] += 1;
        fileTotal += 1;
      }
    }

    if (fileTotal > 0) {
      const relPath = fileResult.filePath.startsWith(cwdPrefix)
        ? fileResult.filePath.slice(cwdPrefix.length)
        : fileResult.filePath;
      if (topOffenders.length < topLimit || fileTotal > topOffenders[topOffenders.length - 1].count) {
        topOffenders.push({ file: relPath, count: fileTotal });
        topOffenders.sort((a, b) => b.count - a.count);
        if (topOffenders.length > topLimit) {
          topOffenders.pop();
        }
      }
    }
  }

  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return { counts, total, topOffenders };
}

function main() {
  const report = loadEslintReport(process.argv.slice(2));
  const { counts, total, topOffenders } = summarizeWarnings(report);

  console.log("ESLint warning tracker (#662):");
  let exceeded = false;
  for (const rule of TRACKED_RULES) {
    const count = counts[rule];
    const ceiling = WARNING_CEILINGS[rule];
    const status = count <= ceiling ? "OK" : "EXCEEDED";
    console.log(`  - ${rule}: ${count} (ceiling: ${ceiling}) [${status}]`);
    if (count > ceiling) exceeded = true;
  }
  console.log(`  - Total tracked warnings: ${total}`);

  if (topOffenders.length > 0) {
    console.log("Top remaining offenders:");
    for (const entry of topOffenders) {
      console.log(`  ${String(entry.count).padStart(4, " ")}  ${entry.file}`);
    }
  }

  if (exceeded) {
    console.error(
      "ESLint warning count exceeded ratchet ceiling. Fix new warnings or reduce existing ones.",
    );
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { summarizeWarnings, TRACKED_RULES, WARNING_CEILINGS };
