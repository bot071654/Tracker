/**
 * Builds the background service worker as a single classic (non-module)
 * script at dist/background/serviceWorker.js, matching manifest.json's
 * background.service_worker path.
 *
 * DELIBERATELY NOT "type": "module" (a change made during the Phase 24 MV3
 * capture-permission investigation) - see visualPracticeAdapter.ts's module
 * docstring and vendor/opencv-js-mv3/README.md for the full writeup. Short
 * version: chrome.action.onClicked's listener must be registered
 * synchronously in the service worker's FIRST execution pass or Chrome
 * silently drops the click that woke it. A static top-level `import` of the
 * ~10.9MB vendored OpenCV.js forced its entire synchronous parse/eval to
 * complete first (ES modules evaluate imports before the importing module's
 * own body), which is exactly what was causing "clicking the toolbar icon
 * does nothing at all". Dynamic `import()` cannot fix this either -
 * confirmed empirically (not just per Chrome's own docs): it is rejected in
 * every ServiceWorkerGlobalScope with "import() is disallowed on
 * ServiceWorkerGlobalScope by the HTML specification" - a spec-level
 * restriction, not an MV3-specific one. The fix: a classic (non-module)
 * service worker, so `importScripts()` - synchronous, and (confirmed
 * empirically) safe to call lazily from inside an event handler rather than
 * at top level - can load OpenCV.js on demand, the first time a capture is
 * actually requested, without ever delaying listener registration.
 *
 * OpenCV.js itself is NOT bundled into this file for exactly that reason -
 * see scripts/copy-opencv.mjs, which copies vendor/opencv-js-mv3/opencv.js
 * to dist/background/opencv.js unmodified, for visualPracticeAdapter.ts to
 * importScripts() by chrome.runtime.getURL("background/opencv.js") at
 * runtime.
 */

import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist/background",
    emptyOutDir: true,
    lib: {
      entry: "src/background/serviceWorker.ts",
      formats: ["iife"],
      name: "HoldemTrackerServiceWorker", // required by the iife format; unused (no exports)
      fileName: () => "serviceWorker.js",
    },
  },
});
