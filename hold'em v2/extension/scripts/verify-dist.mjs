// Post-build sanity check. Catches exactly the class of bug this was
// written after: a build that reports success while dist/ is actually
// stale or inconsistent with the source manifest (see
// scripts/copy-manifest.mjs's comment for the incident). Run automatically
// as the last step of `npm run build`; can also be run on its own via
// `npm run verify`.
//
// Checks, in order:
//   1. dist/manifest.json exists and is valid JSON
//   2. every file manifest.json references actually exists in dist/
//   3. dist/manifest.json's content_scripts match pattern is IDENTICAL to
//      the source manifest.json's (the exact bug: source fixed, dist stale)
//   4. the built content script's source contains the ADAPTER_READING
//      message type (i.e. the right file actually got bundled)
//   5. the built service worker's source contains an ADAPTER_READING
//      listener
//   6. dist/demo/index.html and dist/casino-practice/index.html (Phase 11's
//      packaged practice pages) exist, same as the sidepanel's
//   7. dist/assets/ contains no file that NONE of the three built HTML
//      entries (sidepanel, demo, casino-practice) actually reference (see
//      scripts/clean-sidepanel-dist.mjs's comment for the incident this
//      catches: content-hashed bundles from an older build left behind
//      because this build's own outDir can't be safely emptied wholesale)
//
// Exits with a non-zero status and a clear message on any failure, so a CI
// step or a habit of running `npm run verify` after `npm run build` cannot
// silently ship a broken dist/.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const distDir = join(root, "dist");

const failures = [];

function fail(message) {
  failures.push(message);
}

function readJson(path, label) {
  if (!existsSync(path)) {
    fail(`${label} does not exist: ${path}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`${label} is not valid JSON: ${error.message}`);
    return null;
  }
}

const sourceManifest = readJson(join(root, "manifest.json"), "source manifest.json");
const distManifest = readJson(join(distDir, "manifest.json"), "dist/manifest.json");

if (distManifest) {
  const sidePanelPath = distManifest.side_panel?.default_path;
  const serviceWorkerPath = distManifest.background?.service_worker;
  const contentScriptPaths = (distManifest.content_scripts ?? []).flatMap((entry) => entry.js ?? []);

  for (const [label, relativePath] of [
    ["side_panel.default_path", sidePanelPath],
    ["background.service_worker", serviceWorkerPath],
    ...contentScriptPaths.map((p, i) => [`content_scripts[${i}].js`, p]),
  ]) {
    if (!relativePath) {
      fail(`manifest.json is missing ${label}`);
      continue;
    }
    const absolute = join(distDir, relativePath);
    if (!existsSync(absolute)) {
      fail(`manifest.json references ${label} = "${relativePath}", but dist${relativePath.startsWith("/") ? "" : "/"}${relativePath} does not exist`);
    }
  }
}

if (sourceManifest && distManifest) {
  const sourcePatterns = JSON.stringify(sourceManifest.content_scripts?.[0]?.matches ?? []);
  const distPatterns = JSON.stringify(distManifest.content_scripts?.[0]?.matches ?? []);
  if (sourcePatterns !== distPatterns) {
    fail(
      `dist/manifest.json's content_scripts match pattern is STALE - ` +
        `source has ${sourcePatterns}, dist has ${distPatterns}. ` +
        `Re-run "npm run build" (this is exactly the bug that motivated this check).`,
    );
  }
  const sourceHostPerms = JSON.stringify(sourceManifest.host_permissions ?? []);
  const distHostPerms = JSON.stringify(distManifest.host_permissions ?? []);
  if (sourceHostPerms !== distHostPerms) {
    fail(`dist/manifest.json's host_permissions is stale relative to source manifest.json.`);
  }
}

const contentScriptPath = join(distDir, "content", "demoContent.js");
if (existsSync(contentScriptPath)) {
  const source = readFileSync(contentScriptPath, "utf8");
  if (!source.includes("ADAPTER_READING")) {
    fail(`dist/content/demoContent.js does not contain "ADAPTER_READING" - wrong build or stale bundle.`);
  }
  if (/^\s*(import|export)\s/m.test(source)) {
    fail(`dist/content/demoContent.js contains an import/export statement - it must be a self-contained classic script for MV3 content_scripts.`);
  }
} else {
  fail(`dist/content/demoContent.js does not exist.`);
}

const serviceWorkerPath = join(distDir, "background", "serviceWorker.js");
if (existsSync(serviceWorkerPath)) {
  const source = readFileSync(serviceWorkerPath, "utf8");
  if (!source.includes("ADAPTER_READING")) {
    fail(`dist/background/serviceWorker.js does not contain "ADAPTER_READING" - the orchestrator's listener may be missing from this build.`);
  }
  // `npm run build:practice-local` passes --expect-local-api: that build must
  // be unable to reach the production API, so the production host must not
  // be anywhere in the worker, and the local recorder must be.
  if (process.argv.includes("--expect-local-api")) {
    if (/holdem-api-production|railway\.app/i.test(source)) {
      fail(`dist/background/serviceWorker.js contains the production API host - a practice-local build must not (was .env.production loaded?).`);
    }
    if (!source.includes("local practice API (in-memory, no network)")) {
      fail(`dist/background/serviceWorker.js does not contain the local recording API client - this is not a practice-local build.`);
    }
  }
} else {
  fail(`dist/background/serviceWorker.js does not exist.`);
}

// Every HTML entry the sidepanel Vite config builds (vite.config.ts's
// rollupOptions.input) - Phase 11 added demo/casino-practice alongside the
// original sidepanel. All three land in the same shared dist/assets/, so
// the orphan check below unions references across all three rather than
// just the side panel's.
const builtHtmlEntries = [
  { label: "dist/src/sidepanel/index.html", path: join(distDir, "src", "sidepanel", "index.html") },
  { label: "dist/demo/index.html", path: join(distDir, "demo", "index.html") },
  { label: "dist/casino-practice/index.html", path: join(distDir, "casino-practice", "index.html") },
];

const assetsDir = join(distDir, "assets");
const referencedAssets = new Set();

for (const entry of builtHtmlEntries) {
  if (!existsSync(entry.path)) {
    fail(`${entry.label} does not exist - expected build output from vite.config.ts's rollupOptions.input.`);
    continue;
  }
  const html = readFileSync(entry.path, "utf8");
  for (const match of html.matchAll(/\/assets\/([^"'\s]+)/g)) {
    referencedAssets.add(match[1]);
  }
}

for (const assetFile of referencedAssets) {
  const assetPath = join(assetsDir, assetFile);
  if (!existsSync(assetPath)) {
    fail(`An HTML entry references /assets/${assetFile}, but dist/assets/${assetFile} does not exist.`);
  }
}

if (existsSync(assetsDir)) {
  const filesOnDisk = readdirSync(assetsDir);
  const orphaned = filesOnDisk.filter((file) => !referencedAssets.has(file));
  if (orphaned.length > 0) {
    fail(
      `dist/assets/ contains ${orphaned.length} file(s) not referenced by any built HTML entry ` +
        `(stale bundle(s) from a previous build: ${orphaned.join(", ")}). ` +
        `Re-run "npm run build" (scripts/clean-sidepanel-dist.mjs should have removed these).`,
    );
  }
}

if (failures.length > 0) {
  console.error("dist verification FAILED:\n");
  for (const message of failures) console.error(`  - ${message}`);
  console.error(`\n${failures.length} problem(s) found.`);
  process.exit(1);
}

console.log("dist verification passed: manifest is valid JSON, every referenced file exists, dist/manifest.json matches source, and both bundles contain the expected message type.");
