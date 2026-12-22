#!/usr/bin/env node
"use strict";

/**
 * Lightweight zero-dependency Redoc server for `docs/openapi.json` (issue #664).
 *
 * Serves the exported OpenAPI v3 spec using Redoc v2 (matching the GitHub Pages
 * publication in `.github/workflows/build-check.yml`) without booting the
 * NestJS API or requiring a database connection.
 *
 * Complexity:
 * - Time:  O(1) routing per request; O(S) streaming I/O for a spec of size S.
 * - Space: O(1) resident memory (spec is streamed directly from disk).
 *
 * Usage:
 *   npm run docs:generate
 *   npm run docs:serve
 *   DOCS_PORT=8080 npm run docs:serve
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const DEFAULT_SPEC_PATH = path.resolve(__dirname, "..", "docs", "openapi.json");
const DEFAULT_PORT = 8080;

const REDOC_HTML = `<!DOCTYPE html>
<html lang="en">
  <head>
    <title>Trellis API Reference</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>body { margin: 0; padding: 0; }</style>
  </head>
  <body>
    <redoc spec-url="./openapi.json"></redoc>
    <script src="https://cdn.jsdelivr.net/npm/redoc@2/bundles/redoc.standalone.js"></script>
  </body>
</html>
`;

function createDocsRequestHandler(specPath = DEFAULT_SPEC_PATH) {
  return (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const pathname = new URL(req.url || "/", "http://localhost").pathname;

    if (pathname === "/" || pathname === "/index.html") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : REDOC_HTML);
      return;
    }

    if (pathname === "/openapi.json") {
      if (!fs.existsSync(specPath)) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            error: "docs/openapi.json not found. Run `npm run docs:generate` first.",
          }),
        );
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });

      if (req.method === "HEAD") {
        res.end();
        return;
      }

      const stream = fs.createReadStream(specPath);
      stream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end("Failed to read OpenAPI specification");
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  };
}

function createDocsServer(specPath = DEFAULT_SPEC_PATH) {
  return http.createServer(createDocsRequestHandler(specPath));
}

function main() {
  if (!fs.existsSync(DEFAULT_SPEC_PATH)) {
    console.error(
      `OpenAPI specification not found at ${DEFAULT_SPEC_PATH}.\n` +
        "Run `npm run docs:generate` (or `npm run openapi:export`) first.",
    );
    process.exit(1);
  }

  const parsedPort = Number(process.env.DOCS_PORT ?? DEFAULT_PORT);
  const port =
    Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
      ? parsedPort
      : DEFAULT_PORT;

  const server = createDocsServer(DEFAULT_SPEC_PATH);
  server.listen(port, "127.0.0.1", () => {
    console.log(`Trellis API Reference (Redoc): http://127.0.0.1:${port}/`);
    console.log(`OpenAPI JSON spec:             http://127.0.0.1:${port}/openapi.json`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main();
}

module.exports = {
  createDocsRequestHandler,
  createDocsServer,
  DEFAULT_SPEC_PATH,
  REDOC_HTML,
};
