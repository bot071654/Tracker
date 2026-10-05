// Copies manifest.json -> dist/manifest.json as the last build step.
//
// Previously this was `cp manifest.json dist/manifest.json` in package.json's
// "build" script. On Windows, npm scripts run through cmd.exe by default,
// which has no `cp` command - so that step could silently fail there while
// the three `vite build` steps before it still succeeded, leaving
// dist/manifest.json stale (a real incident: it kept an old, invalid
// content_scripts match pattern - "http://localhost:*/demo/*", which isn't
// valid Chrome match-pattern syntax (match patterns have no port component)
// - after the source manifest had already been corrected, so the built
// extension kept failing to inject the content script even though the
// source looked right).
//
// Plain Node with no shell-specific syntax works identically under cmd.exe,
// PowerShell, and bash, so this class of failure can't recur.
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = join(root, "manifest.json");
const destination = join(root, "dist", "manifest.json");

copyFileSync(source, destination);
console.log(`Copied ${source} -> ${destination}`);
