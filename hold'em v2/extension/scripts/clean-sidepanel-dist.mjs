// Removes dist/assets/ before the sidepanel's `vite build` runs.
//
// Why this exists: vite.config.ts (the sidepanel build) deliberately sets
// emptyOutDir: false, because its outDir is the bare `dist` root that
// vite.background.config.ts and vite.content.config.ts ALSO write into
// (dist/background, dist/content) - emptying it would delete their output
// too (see vite.config.ts's comment). But that means the sidepanel build's
// own content-hashed bundle filenames (dist/assets/sidepanel-<hash>.js) are
// never cleaned between builds either, so dist/assets/ silently accumulates
// one orphaned file per build forever - a real, observed incident: two
// different hashes were found sitting in dist/assets/ from two different
// build runs, only one of them actually referenced by the built
// dist/src/sidepanel/index.html.
//
// Confirmed safe to delete dist/assets/ wholesale here: only the sidepanel
// build (a Vite "app" build, which emits hashed assets) writes there.
// vite.background.config.ts and vite.content.config.ts both use Vite's
// `lib` mode with a fixed fileName, writing directly into their own
// dist/background/ and dist/content/ - neither ever touches dist/assets/.
//
// Plain Node, no shell-specific syntax - same pattern as
// copy-manifest.mjs/verify-dist.mjs, works identically under cmd.exe,
// PowerShell, and bash.
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const sidepanelAssetsDir = join(root, "dist", "assets");

if (existsSync(sidepanelAssetsDir)) {
  rmSync(sidepanelAssetsDir, { recursive: true, force: true });
  console.log(`Removed stale ${sidepanelAssetsDir}`);
} else {
  console.log(`${sidepanelAssetsDir} does not exist yet - nothing to clean`);
}
