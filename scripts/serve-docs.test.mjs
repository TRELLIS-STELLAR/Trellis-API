import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createDocsRequestHandler } = require("./serve-docs.js");

function invokeHandler(handler, method, url) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let statusCode = 200;
    let headers = {};

    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        cb();
      },
    });
    res.headersSent = false;
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      headers = hdrs;
      res.headersSent = true;
      return res;
    };
    res.on("finish", () => {
      resolve({
        statusCode,
        headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
    });
    res.on("error", reject);

    handler({ method, url }, res);
  });
}

test("serves Redoc HTML on / and streams OpenAPI JSON on /openapi.json", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-docs-"));
  const specPath = path.join(tmpDir, "openapi.json");
  const sampleSpec = {
    openapi: "3.0.0",
    info: { title: "Trellis", version: "1.0.0" },
    paths: {},
  };
  fs.writeFileSync(specPath, JSON.stringify(sampleSpec), "utf8");

  try {
    const handler = createDocsRequestHandler(specPath);

    const htmlRes = await invokeHandler(handler, "GET", "/");
    assert.equal(htmlRes.statusCode, 200);
    assert.match(htmlRes.headers["Content-Type"], /text\/html/);
    assert.match(htmlRes.body, /<redoc spec-url="\.\/openapi\.json"><\/redoc>/);

    const jsonRes = await invokeHandler(handler, "GET", "/openapi.json");
    assert.equal(jsonRes.statusCode, 200);
    assert.match(jsonRes.headers["Content-Type"], /application\/json/);
    assert.deepEqual(JSON.parse(jsonRes.body), sampleSpec);

    const headRes = await invokeHandler(handler, "HEAD", "/openapi.json");
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.body, "");

    const postRes = await invokeHandler(handler, "POST", "/");
    assert.equal(postRes.statusCode, 405);

    const notFoundRes = await invokeHandler(handler, "GET", "/unknown");
    assert.equal(notFoundRes.statusCode, 404);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("returns 404 JSON hint on /openapi.json when spec file is missing", async () => {
  const missingPath = path.join(os.tmpdir(), "non-existent-trellis-openapi.json");
  const handler = createDocsRequestHandler(missingPath);
  const res = await invokeHandler(handler, "GET", "/openapi.json");
  assert.equal(res.statusCode, 404);
  assert.match(JSON.parse(res.body).error, /docs:generate/);
});
