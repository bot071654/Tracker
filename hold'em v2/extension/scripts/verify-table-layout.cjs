#!/usr/bin/env node
/**
 * Verifies tableLayout.ts (OpenCV.js region-finding for the visual-practice
 * adapter, Phase 24) against a real WASM load of the vendored, MV3-compatible
 * opencv.js build (vendor/opencv-js-mv3/ - NOT the @techstark/opencv-js
 * package; see that directory's README.md for why), covering every scenario
 * the acceptance criteria called for: all 9 cards, partial phases, empty/new
 * round, changed cards between polls, and a different viewport/DPR.
 *
 * This is NOT run through `npx vitest run` / `npm test`, deliberately - two
 * confirmed, reproduced interop bugs make that impossible here (both the
 * original @techstark/opencv-js package AND the vendored replacement share
 * this bug - it's an Emscripten default-export-as-thenable pattern, unrelated
 * to the DYNAMIC_EXECUTION=0 MV3 fix):
 *
 * 1. Native `await` on the module's default export (a thenable, not a real
 *    Promise: `x instanceof Promise` is false) never settles.
 *    This reproduces identically whether the `await` is on the raw
 *    thenable, or on a `new Promise((resolve, reject) => thenable.then(...))`
 *    wrapper around it - the trigger is having ANY async-function frame on
 *    the call stack between the JS engine and the load, not the thenable
 *    itself. Only a plain top-level `.then(onFulfilled, onRejected)`
 *    callback, invoked with no async function anywhere on the stack,
 *    resolves reliably (well under a second). Reproduced identically in
 *    plain Node, and in a real Chromium tab loading this package through
 *    Vite's dev-server ESM bundle - so it is not a Node- or Vitest-specific
 *    quirk, and cannot be dodged by switching test runners.
 * 2. Because of (1), and because Vitest's own test/beforeAll callbacks are
 *    always invoked from inside Vitest's own async runner (an async frame
 *    on the stack regardless of whether the callback itself is declared
 *    `async`), this package cannot be loaded from inside a Vitest test at
 *    all, in any pool configuration (threads, forks, deps.inline all
 *    tried and hang identically).
 *
 * So: this script loads the package the one proven-reliable way (a
 * top-level `.then()`, no async function involved), compiles tableLayout.ts
 * with `tsc` to plain CommonJS first (Vitest normally does this
 * transform, but here nothing but plain `node` is in the loop), and then
 * runs the exact same scenarios a Vitest spec would have.
 *
 * Run with: node scripts/verify-table-layout.cjs
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXTENSION_DIR = path.resolve(__dirname, "..");
const req = require("module").createRequire(path.join(EXTENSION_DIR, "package.json"));

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-table-layout-"));

function compile() {
  // Invoke the TypeScript compiler's JS entry point directly with `node`,
  // rather than the node_modules/.bin/tsc(.cmd) wrapper: on Windows, running
  // that wrapper through a shell mis-splits this path on the apostrophe in
  // "hold'em" (cmd.exe treats it as an unterminated quote). Going straight
  // to `node <tsc.js>` needs no shell at all.
  const tscJs = path.join(EXTENSION_DIR, "node_modules", "typescript", "bin", "tsc");
  execFileSync(
    process.execPath,
    [
      tscJs,
      "src/adapters/visualPractice/tableLayout.ts",
      "src/core/state.ts",
      "src/core/types.ts",
      "--module",
      "commonjs",
      "--target",
      "es2019",
      "--esModuleInterop",
      "--outDir",
      outDir,
      "--rootDir",
      "src",
      "--skipLibCheck",
    ],
    { cwd: EXTENSION_DIR, stdio: "inherit" }
  );
}

const CARD_WIDTH = 44;
const CARD_HEIGHT = 60;
const GAP = 6;
const PITCH = CARD_WIDTH + GAP;
const CENTRE_X = 172;
const ROW_Y = { dealer: 50, community: 150, player: 250 };
const CANVAS = { width: 350, height: 330 };
const BACKGROUND = [8, 8, 8, 255];
const CARD_FILL = [253, 253, 253, 255];

function paintRect(data, canvasWidth, x, y, w, h, colour) {
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) {
      const idx = (row * canvasWidth + col) * 4;
      data[idx] = colour[0];
      data[idx + 1] = colour[1];
      data[idx + 2] = colour[2];
      data[idx + 3] = colour[3];
    }
  }
}

function xFor(offsetFromCentre) {
  return Math.round(CENTRE_X - CARD_WIDTH / 2 + offsetFromCentre * PITCH);
}

function makeHelpers(CARD_SLOTS) {
  function renderSyntheticTable(options = {}) {
    const present = new Set(options.present ?? CARD_SLOTS);
    const bigText = new Set(options.bigTextSlots ?? []);
    const dpr = options.dpr ?? 1;
    const width = Math.round((options.width ?? CANVAS.width) * dpr);
    const height = Math.round((options.height ?? CANVAS.height) * dpr);
    const data = new Uint8ClampedArray(width * height * 4);
    paintRect(data, width, 0, 0, width, height, BACKGROUND);
    const cardW = Math.round(CARD_WIDTH * dpr);
    const cardH = Math.round(CARD_HEIGHT * dpr);
    const place = (slot, x, y) => {
      if (!present.has(slot)) return;
      const px = Math.round(x * dpr);
      const py = Math.round(y * dpr);
      paintRect(data, width, px, py, cardW, cardH, CARD_FILL);
      if (bigText.has(slot)) {
        // Simulates a large, bold rank+suit glyph (e.g. "8D", "QH") filling
        // much of the card face - this is the real-world shape the fix
        // targets: a dark region eating the middle of the card, leaving only
        // thin white margin strips top/bottom (and some left/right), each on
        // its own too small/wrong-shaped to pass the size/aspect filters
        // alone. None of the OTHER scenarios in this file exercise this at
        // all (every other card here is a flat, text-free rectangle), which
        // is why they kept passing throughout the real investigation this
        // bug came from despite production being broken.
        const textW = Math.round(cardW * 0.6);
        const textH = Math.round(cardH * 0.55);
        const textX = px + Math.round((cardW - textW) / 2);
        const textY = py + Math.round((cardH - textH) / 2);
        paintRect(data, width, textX, textY, textW, textH, BACKGROUND);
      }
    };
    place("dealer_1", xFor(-0.5), ROW_Y.dealer);
    place("dealer_2", xFor(0.5), ROW_Y.dealer);
    place("flop_1", xFor(-2), ROW_Y.community);
    place("flop_2", xFor(-1), ROW_Y.community);
    place("flop_3", xFor(0), ROW_Y.community);
    place("turn", xFor(1), ROW_Y.community);
    place("river", xFor(2), ROW_Y.community);
    place("player_1", xFor(-0.5), ROW_Y.player);
    place("player_2", xFor(0.5), ROW_Y.player);
    return { data, width, height };
  }

  function foundSlots(layout) {
    if (!layout) return [];
    return CARD_SLOTS.filter((slot) => Boolean(layout.regions[slot]));
  }

  return { renderSyntheticTable, foundSlots };
}

function runChecks(cv, tableLayout, state) {
  const { detectCardRegions, looksPlausible } = tableLayout;
  const { CARD_SLOTS } = state;
  const { renderSyntheticTable, foundSlots } = makeHelpers(CARD_SLOTS);

  const results = [];
  function check(name, condition, detail) {
    results.push({ name, pass: Boolean(condition), detail });
  }

  // DEFAULT_DETECT_SCALE=0.5 (ported unchanged from the Python original,
  // tuned for large mss desktop captures) shrinks this source's 44x60
  // practice-page cards to 22x30 - below MIN_CARD_WIDTH/HEIGHT (25x35) - so
  // real detection would silently find nothing at dpr=1. This source's
  // images are already small; skip the downsample entirely.
  const opts = { scale: 1 };

  {
    const layout = detectCardRegions(cv, renderSyntheticTable(), opts);
    check("all-9: layout found", layout !== null);
    check(
      "all-9: all 9 slots present",
      JSON.stringify(foundSlots(layout).sort()) === JSON.stringify([...CARD_SLOTS].sort()),
      foundSlots(layout).join(",")
    );
    check("all-9: looksPlausible", looksPlausible(layout));
    const flop3 = layout?.regions.flop_3;
    check("all-9: flop_3 near expected x", !!flop3 && Math.abs(flop3.left - xFor(0)) <= 4, JSON.stringify(flop3));
  }

  {
    const layout = detectCardRegions(cv, renderSyntheticTable({ present: [] }), opts);
    check("waiting: null layout", layout === null);
  }
  {
    const layout = detectCardRegions(cv, renderSyntheticTable({ present: ["player_1", "player_2"] }), opts);
    check("player-cards-only: null layout (no community row yet)", layout === null);
  }
  {
    const layout = detectCardRegions(
      cv,
      renderSyntheticTable({ present: ["player_1", "player_2", "flop_1", "flop_2", "flop_3"] }),
      opts
    );
    check("flop: plausible", looksPlausible(layout));
    check(
      "flop: exact 5 slots",
      JSON.stringify(foundSlots(layout).sort()) ===
        JSON.stringify(["flop_1", "flop_2", "flop_3", "player_1", "player_2"].sort()),
      foundSlots(layout).join(",")
    );
  }
  {
    const layout = detectCardRegions(
      cv,
      renderSyntheticTable({ present: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn"] }),
      opts
    );
    check(
      "turn: exact 6 slots, turn correctly mapped",
      JSON.stringify(foundSlots(layout).sort()) ===
        JSON.stringify(["flop_1", "flop_2", "flop_3", "turn", "player_1", "player_2"].sort()),
      foundSlots(layout).join(",")
    );
  }
  {
    const layout = detectCardRegions(
      cv,
      renderSyntheticTable({ present: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn", "river"] }),
      opts
    );
    check(
      "river: exactly 7 slots, dealer absent",
      foundSlots(layout).length === 7 && !layout?.regions.dealer_1 && !layout?.regions.dealer_2,
      foundSlots(layout).join(",")
    );
  }

  {
    const full = detectCardRegions(cv, renderSyntheticTable(), opts);
    const empty = detectCardRegions(cv, renderSyntheticTable({ present: [] }), opts);
    check("new-round: full then empty -> null, independent calls", full !== null && empty === null);
  }

  {
    const first = detectCardRegions(cv, renderSyntheticTable({ present: ["player_1", "player_2"] }), opts);
    const second = detectCardRegions(cv, renderSyntheticTable({ present: CARD_SLOTS }), opts);
    check(
      "changed: first null, second all 9",
      first === null && JSON.stringify(foundSlots(second).sort()) === JSON.stringify([...CARD_SLOTS].sort())
    );
  }

  {
    const layout = detectCardRegions(cv, renderSyntheticTable({ dpr: 2 }), opts);
    check(
      "dpr-2x: all 9 slots found",
      JSON.stringify(foundSlots(layout).sort()) === JSON.stringify([...CARD_SLOTS].sort()),
      foundSlots(layout).join(",")
    );
  }
  {
    const layout = detectCardRegions(cv, renderSyntheticTable({ width: 500, height: 450 }), opts);
    check(
      "larger-viewport: all 9 slots found",
      JSON.stringify(foundSlots(layout).sort()) === JSON.stringify([...CARD_SLOTS].sort()),
      foundSlots(layout).join(",")
    );
  }

  // Real-capture regression: every card rendered with a large bold "rank"
  // glyph punched through its middle (see renderSyntheticTable's bigText
  // handling) - this is the actual shape that broke production (confirmed
  // against real captured crops showing "8D", "QD" etc. filling most of the
  // card face), which none of the scenarios above exercise at all.
  {
    const layout = detectCardRegions(cv, renderSyntheticTable({ bigTextSlots: CARD_SLOTS }), opts);
    check("big-text-all-9: layout found", layout !== null);
    check(
      "big-text-all-9: all 9 slots present",
      JSON.stringify(foundSlots(layout).sort()) === JSON.stringify([...CARD_SLOTS].sort()),
      foundSlots(layout).join(",")
    );
    check("big-text-all-9: looksPlausible", looksPlausible(layout));
  }
  // Adjacent cards (dealer_1/dealer_2, only GAP=6px apart) must stay
  // SEPARATE regions even with the text-gap merge fix active - the fix
  // merges same-column vertically-stacked fragments, never side-by-side
  // ones, but this proves it end-to-end rather than trusting that by
  // construction alone.
  {
    const layout = detectCardRegions(cv, renderSyntheticTable({ bigTextSlots: ["dealer_1", "dealer_2"] }), opts);
    const d1 = layout?.regions.dealer_1;
    const d2 = layout?.regions.dealer_2;
    check(
      "big-text: adjacent dealer cards stay separate (not merged into one)",
      !!d1 && !!d2 && d1.width < CARD_WIDTH * 1.5 && d2.width < CARD_WIDTH * 1.5,
      JSON.stringify({ d1, d2 })
    );
  }

  check("looksPlausible(null) is false", looksPlausible(null) === false);

  const passCount = results.filter((r) => r.pass).length;
  for (const r of results) {
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}${r.detail ? "  [" + r.detail + "]" : ""}`);
  }
  console.log(`\n${passCount}/${results.length} passed`);
  try {
    fs.rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup of the tmp compile output
  }
  process.exit(passCount === results.length ? 0 : 1);
}

compile();
const tableLayout = req(path.join(outDir, "adapters", "visualPractice", "tableLayout.js"));
const state = req(path.join(outDir, "core", "state.js"));

// See the module docstring above: this MUST be a plain top-level `.then()`
// with no async function anywhere on the call stack, or it hangs forever.
req(path.join(EXTENSION_DIR, "vendor", "opencv-js-mv3", "opencv.js")).then(
  (cv) => runChecks(cv, tableLayout, state),
  (error) => {
    console.error("cv load rejected:", error);
    process.exit(2);
  }
);
