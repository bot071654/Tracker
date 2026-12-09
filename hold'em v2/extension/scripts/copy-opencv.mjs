// Copies vendor/opencv-js-mv3/opencv.js -> dist/background/opencv.js,
// unmodified, as a build step separate from the vite.background.config.ts
// bundle. See that config file's docstring for why: the service worker
// deliberately does NOT import OpenCV.js at all (statically or dynamically -
// dynamic import() is rejected in every ServiceWorkerGlobalScope). Instead
// visualPracticeAdapter.ts calls
// importScripts(chrome.runtime.getURL("background/opencv.js")) lazily, the
// first time a capture is actually requested - so this raw file must exist
// at that exact dist path for the built extension to find it.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = join(root, "vendor", "opencv-js-mv3", "opencv.js");
const destinationDir = join(root, "dist", "background");
const destination = join(destinationDir, "opencv.js");

mkdirSync(destinationDir, { recursive: true });
copyFileSync(source, destination);
console.log(`Copied ${source} -> ${destination}`);
