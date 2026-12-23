#!/usr/bin/env node
/**
 * Executable verification script for strict file-type allow-list validation (#607).
 * Imports the real TypeScript module directly via Node 24 type stripping.
 *
 * Usage:
 *   node scripts/verify-allow-list-validation.js
 */
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

async function main() {
  const modPath = pathToFileURL(
    path.resolve(
      __dirname,
      "../src/common/validators/allow-list/file-type-allow-list.ts",
    ),
  ).href;

  const { checkFileTypeAllowList, fileTypeAllowListMode } =
    await import(modPath);

  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
  ]);
  const pdf = Buffer.from("%PDF-1.7\n");

  // 1. Valid extension + MIME + content agreement
  assert.equal(
    checkFileTypeAllowList({ originalname: "a.png", mimetype: "image/png", buffer: png }).allowed,
    true,
  );
  assert.equal(
    checkFileTypeAllowList({
      originalname: "notes.txt",
      mimetype: "text/plain",
      buffer: Buffer.from("hello\tworld\n"),
    }).allowed,
    true,
  );

  // 2. Active-content & polyglot rejections
  assert.equal(
    checkFileTypeAllowList({
      originalname: "logo.svg",
      mimetype: "image/svg+xml",
      buffer: Buffer.from("<svg onload=alert(1)>"),
    }).allowed,
    false,
  );
  assert.equal(
    checkFileTypeAllowList({
      originalname: "disguised.txt",
      mimetype: "text/plain",
      buffer: Buffer.from("<!DOCTYPE html><script>alert(1)</script>"),
    }).allowed,
    false,
  );
  assert.equal(
    checkFileTypeAllowList({
      originalname: "disguised-svg.txt",
      mimetype: "text/plain",
      buffer: Buffer.from("<svg onload=alert(1)></svg>"),
    }).allowed,
    false,
  );
  assert.equal(
    checkFileTypeAllowList({
      originalname: "binary.txt",
      mimetype: "text/plain",
      buffer: Buffer.from([0x41, 0x07, 0x42]),
    }).allowed,
    false,
  );

  // 3. BiDi override, control chars, and whitespace-padded double extensions
  assert.equal(
    checkFileTypeAllowList({
      originalname: "report\u202Efdp.pdf",
      mimetype: "application/pdf",
      buffer: pdf,
    }).allowed,
    false,
  );
  assert.equal(
    checkFileTypeAllowList({
      originalname: "invoice.exe .pdf",
      mimetype: "application/pdf",
      buffer: pdf,
    }).allowed,
    false,
  );
  assert.equal(
    checkFileTypeAllowList({
      originalname: "notes.xml.txt",
      mimetype: "text/plain",
      buffer: Buffer.from("plain text"),
    }).allowed,
    false,
  );

  // 4. Category restriction and rollout mode parsing
  assert.equal(
    checkFileTypeAllowList(
      { originalname: "a.png", mimetype: "image/png", buffer: png },
      { categories: ["document"] },
    ).allowed,
    false,
  );
  assert.equal(fileTypeAllowListMode(undefined), "enforce");
  assert.equal(fileTypeAllowListMode("REPORT"), "report");
  assert.equal(fileTypeAllowListMode("off"), "off");

  console.log("PASS: strict file-type allow-list verification passed all scenarios.");
}

main().catch((err) => {
  console.error("FAIL: allow-list verification failed:", err);
  process.exit(1);
});
