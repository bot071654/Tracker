/**
 * Main Vite config: builds the Side Panel (React) and serves the whole
 * project in dev mode, which is also how the local demo page is iterated on
 * (`npm run dev` -> http://localhost:5173/demo/index.html).
 *
 * Phase 11 (release packaging) adds the two practice pages (demo/,
 * casino-practice/) as production build entries alongside the side panel.
 * Reason: demo.ts/casino-practice.ts use TypeScript-only syntax (e.g. `type
 * Hand = ...`), which is a syntax error in a real browser - they only ever
 * ran via Vite's dev-time TS transform (`npm run dev`). A tester with only
 * the built `dist/` output and no Node/npm toolchain had no way to actually
 * open a working practice page. Building them here the same way the side
 * panel already is (plain HTML + Rollup-bundled JS, output path mirrors
 * source path under outDir - see the existing dist/src/sidepanel/index.html
 * precedent) fixes that with no new build config file and no format change.
 *
 * The background service worker and content script each need a DIFFERENT
 * output format than this build produces (see vite.background.config.ts and
 * vite.content.config.ts) - MV3 content scripts must be classic scripts,
 * not ES modules, while the side panel and service worker are ES
 * modules/React. A single Vite build can't emit two formats for two
 * entries in one pass without an MV3-specific plugin, which this project
 * deliberately avoids adding. Hence three small config files instead of
 * the one named in the original file list - see the Phase 7 report.
 */

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    // FALSE deliberately: this config's outDir is the bare `dist` root,
    // which vite.background.config.ts and vite.content.config.ts also
    // write into (dist/background, dist/content). With this true, running
    // this config's `vite build` on its own (skipping the full
    // `npm run build` chain) silently deletes whatever those two configs
    // had already written - a real incident found alongside the
    // scripts/copy-manifest.mjs bug. The two child configs keep their own
    // emptyOutDir: true safely, since each only ever empties its own
    // subfolder.
    emptyOutDir: false,
    rollupOptions: {
      input: {
        sidepanel: "src/sidepanel/index.html",
        demo: "demo/index.html",
        casinoPractice: "casino-practice/index.html",
      },
    },
  },
});
