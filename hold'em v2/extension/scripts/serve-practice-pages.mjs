// Dependency-free static file server for the two built practice pages
// (dist/demo/, dist/casino-practice/), plus the dist/assets/ bundles they
// load. Node built-ins only (node:http, node:fs, node:path, node:url) - no
// npm packages, so a tester needs only a Node.js install, never
// `npm install` or the TypeScript/Vite/React toolchain.
//
// Why this exists at all: demo.ts/casino-practice.ts use TypeScript-only
// syntax and only ever ran via Vite's dev-time transform (`npm run dev`).
// Once built (see vite.config.ts's rollupOptions.input), they're plain
// ES-module JS/CSS/HTML - but still need to be served over http://, not
// opened via file://, both because browsers refuse to fetch `type="module"`
// scripts over file:// and because DemoAdapter/CasinoPracticeAdapter's own
// matches() (and the extension's host_permissions) only recognize
// localhost/127.0.0.1 origins - unchanged by this script on purpose, to
// avoid touching either adapter or the manifest's permission set.
//
// Serves ONLY three route prefixes - "demo", "casino-practice", "assets" -
// deliberately excluding manifest.json/background/content/src even though
// they live in the same dist/ folder this script reads from. Binds to
// 127.0.0.1 only (never 0.0.0.0), makes no outbound network requests of its
// own, and rejects any request path that would resolve outside its allowed
// subdirectory (path-traversal protection - see resolveSafePath below).
//
// Pure helpers (resolveSafePath, getMimeType) are exported for unit testing
// and have no side effects; the actual http.createServer wiring only runs
// when this file is executed directly (see isMainModule at the bottom) -
// the same "keep I/O at the edge, keep logic pure and testable" discipline
// already used throughout extension/src/.
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 4173;

const ALLOWED_PREFIXES = new Set(["demo", "casino-practice", "assets"]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function getMimeType(filePath) {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function decodePathname(requestUrl) {
  try {
    const withoutQuery = requestUrl.split("?")[0].split("#")[0];
    return decodeURIComponent(withoutQuery);
  } catch {
    return null; // malformed percent-encoding
  }
}

/**
 * Maps a request URL to either the landing page, a safe file path strictly
 * inside one of the three allowed dist/ subdirectories, or null (404) - for
 * an unrecognized prefix, a request escaping its subdirectory via `..`
 * (even percent-encoded, since decoding happens before path resolution), or
 * malformed input. `rootDir` is the dist/ folder to serve from.
 */
export function resolveSafePath(rootDir, requestUrl) {
  const pathname = decodePathname(requestUrl ?? "/");
  if (pathname === null) return null;
  if (pathname === "/" || pathname === "") return { kind: "index" };

  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return { kind: "index" };

  const [prefix, ...rest] = segments;
  if (!ALLOWED_PREFIXES.has(prefix)) return null;

  let relativePath;
  if (rest.length === 0) {
    if (prefix === "assets") return null; // no directory index for bare "/assets"
    relativePath = "index.html";
  } else {
    relativePath = rest.join("/");
  }

  const prefixRoot = resolve(rootDir, prefix);
  const candidate = resolve(prefixRoot, relativePath);

  // Containment check: candidate must be prefixRoot itself or strictly
  // inside it. Catches `..` traversal regardless of how it was encoded,
  // since decoding already happened above and resolve() normalizes `..`
  // segments before this comparison runs.
  if (candidate !== prefixRoot && !candidate.startsWith(prefixRoot + sep)) {
    return null;
  }

  return { kind: "file", path: candidate };
}

function landingPageHtml() {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><title>Hold'em Tracker - Practice Pages</title></head>
  <body style="font-family: system-ui, sans-serif; padding: 24px;">
    <h1>Hold'em Tracker - Local Practice Pages</h1>
    <p>Not a real casino - synthetic/local data only, no betting.</p>
    <ul>
      <li><a href="/demo/index.html">Local Demo Table</a></li>
      <li><a href="/casino-practice/index.html">Casino Hold'em Practice Table</a></li>
    </ul>
  </body>
</html>`;
}

async function handleRequest(req, res, rootDir) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  const result = resolveSafePath(rootDir, req.url ?? "/");
  if (!result) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  if (result.kind === "index") {
    const body = landingPageHtml();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }

  if (!existsSync(result.path)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  try {
    const body = await readFile(result.path);
    res.writeHead(200, { "Content-Type": getMimeType(result.path) });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Internal Server Error");
  }
}

function isMainModule() {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const here = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(here, "..", "dist");
  const port = Number(process.env.PORT) || DEFAULT_PORT;

  if (!existsSync(rootDir) || !existsSync(join(rootDir, "demo")) || !existsSync(join(rootDir, "casino-practice"))) {
    console.error(`${rootDir} is missing the built practice pages - run "npm run build" first.`);
    process.exit(1);
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res, rootDir);
  });

  server.listen(port, HOST, () => {
    console.log(`Serving local practice pages at http://${HOST}:${port}/`);
    console.log(`  - http://${HOST}:${port}/demo/index.html`);
    console.log(`  - http://${HOST}:${port}/casino-practice/index.html`);
    console.log("Press Ctrl+C to stop.");
  });
}
