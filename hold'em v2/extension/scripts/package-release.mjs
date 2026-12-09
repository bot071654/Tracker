// Assembles release/ - a clean, curated folder containing exactly what a
// tester needs, and nothing else. Run via `npm run package`, which chains
// `npm run build` first so release/ always reflects a freshly verified
// dist/ (see package.json).
//
// Deliberately an ALLOW-list copy (only these named things end up in
// release/), not a copy-everything-then-exclude approach - that way nothing
// new added to extension/ later (a stray dev file, a future .env, etc.) can
// silently leak into a release by omission. What's copied:
//   - dist/                         -> release/dist/        (Load unpacked here)
//   - scripts/serve-practice-pages.mjs -> release/scripts/serve-practice-pages.mjs
//   - a short, self-contained tester quick-start -> release/README.txt
//
// Explicitly NOT copied: node_modules/, src/ (TypeScript source), the raw
// demo/*.ts and casino-practice/*.ts, package.json/package-lock.json,
// .env*, tsconfig.json, the vite.*.config.ts files, or any test file -
// none of these are referenced by the allow-list above, so none of them
// can end up in release/ by construction.
//
// Plain Node, no shell-specific syntax - same pattern as the other
// scripts/*.mjs files, works identically under cmd.exe, PowerShell, and bash.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const distDir = join(root, "dist");
const releaseDir = join(root, "release");

if (!existsSync(distDir)) {
  console.error(`${distDir} does not exist - run "npm run build" first (or use "npm run package", which does this automatically).`);
  process.exit(1);
}

rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(releaseDir, { recursive: true });

cpSync(distDir, join(releaseDir, "dist"), { recursive: true });

mkdirSync(join(releaseDir, "scripts"), { recursive: true });
cpSync(
  join(root, "scripts", "serve-practice-pages.mjs"),
  join(releaseDir, "scripts", "serve-practice-pages.mjs"),
);

const readmeText = `Hold'em Tracker - Tester Package
=================================

This folder is self-contained. You need only:
  - Google Chrome
  - Node.js (only to run the one server script below - no "npm install")

1. Load the extension
----------------------
Open chrome://extensions, turn on "Developer mode" (top right), click
"Load unpacked", and select the "dist" folder next to this file.

2. Start the local practice pages
-----------------------------------
From this folder, run:

    node scripts/serve-practice-pages.mjs

Leave it running. It serves two local, synthetic practice pages at:

    http://127.0.0.1:4173/demo/index.html
    http://127.0.0.1:4173/casino-practice/index.html

Neither page is a real casino, has any betting control, or makes any
external network request - both are local-only practice tables with
synthetic card data, used to exercise the extension end to end.

3. Try it
----------
Open either practice-page URL above in a Chrome tab, then click the
Hold'em Tracker extension's icon to open its side panel. Confirm
"Connection: Connected" and "API: Connected", then use the page's deal
controls to play out one hand and confirm it shows as Saved, and replaying
the same hand shows as Duplicate.

Troubleshooting
----------------
See the "Troubleshooting" section of the project's extension/README.md for
common issues (side panel not connecting, API disconnected, etc.).
`;

writeFileSync(join(releaseDir, "README.txt"), readmeText);

console.log(`Created ${releaseDir}`);
console.log("Contents:");
console.log("  - dist/                          (load unpacked in Chrome)");
console.log("  - scripts/serve-practice-pages.mjs  (run with: node scripts/serve-practice-pages.mjs)");
console.log("  - README.txt                     (tester quick-start)");
