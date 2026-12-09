// Bundles tools/prod-entry.ts into tools/prod-bundle.js (an IIFE exposing
// window.__prod) using the esbuild already in node_modules. Test tooling only.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extensionDir = join(here, "..", "..", "..");
const { buildSync } = createRequire(join(extensionDir, "package.json"))("esbuild");

const result = buildSync({
  entryPoints: [join(here, "prod-entry.ts")],
  outfile: join(here, "prod-bundle.js"),
  bundle: true,
  format: "iife",
  globalName: "__prod",
  platform: "browser",
  target: "es2020",
  logLevel: "warning",
});
console.log(`bundled -> tools/prod-bundle.js (${result.errors.length} errors, ${result.warnings.length} warnings)`);
