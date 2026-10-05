# opencv.js (MV3-compatible build)

`opencv.js` in this directory is a **custom build**, not the `@techstark/opencv-js`
npm package. It replaces that package as of Phase 24's MV3 compatibility fix.

## Why this exists

The official prebuilt `opencv.js` (the one `@techstark/opencv-js` ships, downloaded
verbatim from `docs.opencv.org`) generates its runtime with Emscripten's default
`DYNAMIC_EXECUTION` setting, which uses `new Function(...)` for a few standard
Emscripten runtime paths (named exception-class wrappers, `dynCall` trampolines).
Manifest V3's content-security-policy for extension pages/service workers
categorically forbids `'unsafe-eval'` - `script-src`/`worker-src` may only be
`self`, `none`, or `wasm-unsafe-eval` (the last of which covers genuine
`WebAssembly.instantiate`, not `new Function`/`eval`). There is no manifest
override for this - it's a hard MV3 restriction. Loading the stock package as
the extension's service worker produced:

    Service worker registration failed. Status code: 15

(`kErrorScriptEvaluateFailed` - confirmed against Chromium's own source), because
the dynamic-codegen paths threw a CSP violation during the service worker's own
top-level module evaluation.

## What's different about this build

Built from the **official OpenCV 4.10.0 source** (`github.com/opencv/opencv`,
tag `4.10.0` - the same version `@techstark/opencv-js` wraps) via OpenCV's own
`platforms/js/build_js.py`, with one added Emscripten flag:

    -s DYNAMIC_EXECUTION=0

This disables the `new Function`/`eval`-based codegen paths entirely (Emscripten
falls back to static dispatch tables instead). Verified: the resulting
`opencv.js` contains **zero** occurrences of `eval(` or `new Function(` anywhere
in the file (checked programmatically, not just grepped for the bare words).
Otherwise this is the **unmodified default OpenCV.js build config** - same
module whitelist (`platforms/js/opencv_js.config.py`, untouched), same modules
enabled (core, imgproc, calib3d, dnn, features2d, flann, photo, objdetect,
video, js), same `WASM=1 SINGLE_FILE=1` packaging - so it exposes the same API
surface as the package it replaces.

Verified working (see `extension/scripts/verify-table-layout.cjs` and this
build's own throwaway test script, run during Phase 24): `cv.Mat`,
`cv.MatVector`, `cv.Size`, `cv.matFromImageData`, `cv.cvtColor`, `cv.inRange`,
`cv.morphologyEx`, `cv.findContours`, `cv.contourArea`, `cv.boundingRect`,
`cv.resize`, `cv.threshold`, `cv.matchTemplate`, and the constants
`tableLayout.ts` uses (`COLOR_RGB2HSV`, `COLOR_RGBA2RGB`, `CV_8U`, `CV_8UC3`,
`MORPH_CLOSE`, `MORPH_OPEN`, `RETR_EXTERNAL`, `CHAIN_APPROX_SIMPLE`,
`INTER_AREA`) - all present and functioning identically to the stock build.
All 15 of `tableLayout.ts`'s recognition scenarios pass unchanged against it.

Loading behavior is unchanged too: `module.exports` is a thenable (not a real
`Promise` - `x instanceof Promise` is `false`), same as the stock package. The
`await`-hangs-forever interop bug documented in
`extension/scripts/verify-table-layout.cjs` and `visualPracticeAdapter.ts`
still applies to *this* build as well (same underlying Emscripten
Promise-shaped export mechanism, unrelated to `DYNAMIC_EXECUTION`) - keep using
`.then(onFulfilled, onRejected)`, never `await`, anywhere in the load chain.

## Build environment used

- OpenCV source: `github.com/opencv/opencv`, tag `4.10.0`, shallow clone.
- Emscripten: emsdk `3.1.61` (period-appropriate for OpenCV 4.10.0's ~May 2024
  release - a much newer emsdk was available but not used, to avoid unrelated
  toolchain-skew risk).
- CMake 3.30.5 + Ninja 1.12.1 (portable, no Visual Studio/NMake required).
- Build command (from an activated emsdk environment, `opencv/` cloned at
  `../opencv` relative to this build):

  ```
  python opencv/platforms/js/build_js.py <build_dir> \
    --build_wasm \
    --cmake_option=-GNinja \
    --build_flags="-s DYNAMIC_EXECUTION=0 "
  ```

  Output: `<build_dir>/bin/opencv.js` - copied here unmodified.

## Do not

- Do not `npm install @techstark/opencv-js` back in as the runtime without
  re-verifying this whole CSP story - it will silently reintroduce the
  service-worker registration failure.
- Do not `await` anything derived from this module's default export (see
  above) - use `.then()`.
- Do not regenerate this file by hand - rebuild from source using the command
  above if it ever needs updating (e.g. a newer OpenCV version).
