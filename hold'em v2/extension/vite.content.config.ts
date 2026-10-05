/**
 * Builds the content script as a single self-contained IIFE at
 * dist/content/demoContent.js - Manifest V3 content scripts declared via
 * content_scripts.js are loaded as classic scripts, not ES modules, so this
 * must have no unresolved `import`/`export` statements left in the output.
 */

import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist/content",
    emptyOutDir: true,
    // A minified single-line IIFE means every real-Chrome error's stack
    // trace reads "demoContent.js:1" no matter which statement actually
    // threw - unhelpful when diagnosing exactly this kind of "which
    // operation threw" question (Phase 24 investigation). A source map
    // costs nothing at runtime (DevTools only fetches/uses it when its
    // console is open) and turns that into an actual source line/column.
    sourcemap: true,
    lib: {
      entry: "src/content/demoContent.ts",
      name: "HoldemTrackerDemoContent",
      formats: ["iife"],
      fileName: () => "demoContent.js",
    },
  },
});
