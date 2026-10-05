#!/usr/bin/env node
/**
 * Diagnostic companion to analyze.cjs: shows WHAT the detector's white-face
 * mask and contour step sees in a corpus frame, using the same constants as
 * src/adapters/visualPractice/tableLayout.ts (FACE_VALUE_MIN 150,
 * FACE_SATURATION_MAX 90, 5x5 close, 3x3 open, RETR_EXTERNAL contours,
 * ASPECT 0.55-1.05, MIN_FILL 0.7, min 25 x 35). Read-only; it reimplements
 * nothing the detector decides - it only lists the connected white regions
 * so a failure can be explained rather than guessed at.
 *
 * Also runs a CONTROL: a practice-page-style synthetic table (plain white
 * cards on a dark background) through the exact same PNG-free path, so a
 * "0 found" on the corpus can be told apart from a broken harness.
 *
 * Usage: node probe-mask.cjs [frame-name ...]   (default: dealerWins-complete)
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");
const os = require("os");

const EXT = path.resolve(__dirname, "..", "..", "..");
const CORPUS = path.resolve(__dirname, "..", "corpus");
const req = require("module").createRequire(path.join(EXT, "package.json"));

// ---- same PNG decoder as analyze.cjs (kept local so each tool stands alone) ----
function decodePng(buf) {
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("ascii", pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) throw new Error("unsupported PNG");
  const bpp = colorType === 6 ? 4 : 3, stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], s = y * (stride + 1) + 1, d = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[s + i], a = i >= bpp ? px[d + i - bpp] : 0, b = y > 0 ? px[d - stride + i] : 0, c = y > 0 && i >= bpp ? px[d - stride + i - bpp] : 0;
      let v;
      if (f === 0) v = x; else if (f === 1) v = x + a; else if (f === 2) v = x + b; else if (f === 3) v = x + ((a + b) >> 1);
      else { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      px[d + i] = v & 255;
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++) { rgba[j++] = px[i * bpp]; rgba[j++] = px[i * bpp + 1]; rgba[j++] = px[i * bpp + 2]; rgba[j++] = bpp === 4 ? px[i * bpp + 3] : 255; }
  return { data: rgba, width, height };
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-like-probe-"));
execFileSync(process.execPath, [path.join(EXT, "node_modules", "typescript", "bin", "tsc"),
  "src/adapters/visualPractice/tableLayout.ts", "src/core/state.ts", "src/core/types.ts",
  "--module", "commonjs", "--target", "es2019", "--esModuleInterop", "--outDir", outDir, "--rootDir", "src", "--skipLibCheck"],
  { cwd: EXT, stdio: "inherit" });
const tableLayout = req(path.join(outDir, "adapters", "visualPractice", "tableLayout.js"));

function controlImage() {
  // Practice-page-style: plain white 44x60 cards (1.5x scaled) on a dark felt - the shape the detector was built for.
  const s = 1.5, W = 700, H = 420, cw = Math.round(44 * s), ch = Math.round(60 * s), gap = Math.round(6 * s);
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { data[i * 4] = 8; data[i * 4 + 1] = 40; data[i * 4 + 2] = 24; data[i * 4 + 3] = 255; }
  const row = (n, y) => { const total = n * cw + (n - 1) * gap; let x = Math.round((W - total) / 2); for (let i = 0; i < n; i++, x += cw + gap) for (let yy = y; yy < y + ch; yy++) for (let xx = x; xx < x + cw; xx++) { const p = (yy * W + xx) * 4; data[p] = data[p + 1] = data[p + 2] = 253; } };
  row(2, 40); row(5, 150); row(2, 260);
  return { data, width: W, height: H };
}

function describe(cv, label, image) {
  const src = cv.matFromImageData(image);
  const rgb = new cv.Mat(), hsv = new cv.Mat(), mask = new cv.Mat();
  const low = new cv.Mat(src.rows, src.cols, cv.CV_8UC3, [0, 0, 151, 0]);
  const high = new cv.Mat(src.rows, src.cols, cv.CV_8UC3, [179, 89, 255, 255]);
  cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV); cv.inRange(hsv, low, high, mask);
  const k5 = cv.Mat.ones(5, 5, cv.CV_8U), k3 = cv.Mat.ones(3, 3, cv.CV_8U);
  cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, k5); cv.morphologyEx(mask, mask, cv.MORPH_OPEN, k3);
  const white = cv.countNonZero(mask);
  const contours = new cv.MatVector(), hier = new cv.Mat();
  cv.findContours(mask, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
  const rows = [];
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i), r = cv.boundingRect(c), area = cv.contourArea(c);
    rows.push({ x: r.x, y: r.y, w: r.width, h: r.height, aspect: +(r.width / r.height).toFixed(2), fill: +(area / (r.width * r.height)).toFixed(2), area: Math.round(area) });
    c.delete();
  }
  rows.sort((a, b) => b.area - a.area);
  const passes = (r) => r.w >= 25 && r.h >= 35 && r.aspect >= 0.55 && r.aspect <= 1.05 && r.fill >= 0.7;
  console.log(`\n--- ${label}  (${image.width}x${image.height}) ---`);
  console.log(`white-face pixels after close/open: ${white} (${((white / (image.width * image.height)) * 100).toFixed(2)}% of frame); contours: ${rows.length}; pass size/aspect/fill alone: ${rows.filter(passes).length}`);
  console.log("largest connected white regions (x,y,w,h aspect fill area)  [* = passes the single-card filters]:");
  for (const r of rows.slice(0, 14)) console.log(`  ${passes(r) ? "*" : " "} ${r.x},${r.y}  ${r.w}x${r.h}  aspect ${r.aspect}  fill ${r.fill}  area ${r.area}`);
  const layout = tableLayout.detectCardRegions(cv, image, { scale: 1 });
  console.log(`detectCardRegions -> ${layout ? `${layout.found} slots (${Object.keys(layout.regions).join(",")})` : "null"}`);
  [src, rgb, hsv, mask, low, high, k5, k3, hier].forEach((m) => m.delete()); contours.delete();
}

req(path.join(EXT, "vendor", "opencv-js-mv3", "opencv.js")).then((cv) => {
  describe(cv, "CONTROL: practice-style synthetic table (answer known: 9 slots)", controlImage());
  const names = process.argv.slice(2).length ? process.argv.slice(2) : ["dealerWins-complete"];
  for (const n of names) {
    const image = decodePng(fs.readFileSync(path.join(CORPUS, `${n}.png`)));
    const truth = JSON.parse(fs.readFileSync(path.join(CORPUS, `${n}.json`), "utf8"));
    describe(cv, `CORPUS: ${n}`, image);
    console.log("ground-truth card rects (x,y,w,h):");
    for (const [slot, c] of Object.entries(truth.cards)) console.log(`    ${slot.padEnd(9)} ${c.card.padEnd(4)} ${c.rect.map((v) => Math.round(v)).join(",")}`);
  }
  process.exit(0);
}, (e) => { console.error("cv load rejected:", e); process.exit(2); });
