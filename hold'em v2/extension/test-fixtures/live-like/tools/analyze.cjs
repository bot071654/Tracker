#!/usr/bin/env node
/**
 * Evidence harness for the live-like rendering fixture. Runs the project's
 * UNMODIFIED production code - detectCardRegions() (real OpenCV.js, the same
 * vendored build the extension ships) and recognizeCard() - on the corpus
 * frames the fixture exported, and scores them against the fixture's ground
 * truth. Read-only: it changes nothing under src/.
 *
 * Plain synchronous code on purpose: awaiting the OpenCV module hangs in this
 * project (see scripts/verify-table-layout.cjs's docstring), so the only
 * async hop is the one top-level .then() that receives `cv`.
 *
 * What it can and cannot say about recognition: the production templates are
 * synthesised from a browser canvas (cardTemplates.ts), which Node does not
 * have - so this checks the part of recognition that does not need them:
 * WHERE recognizeCard places its rank and suit regions of interest, versus
 * where the fixture drew the rank and the suit pip. It does not (and cannot
 * here) score the final rank/suit labels.
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const EXT = path.resolve(__dirname, "..", "..", "..");
const CORPUS = path.resolve(__dirname, "..", "corpus");
const req = require("module").createRequire(path.join(EXT, "package.json"));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-like-analyze-"));

execFileSync(
  process.execPath,
  [
    path.join(EXT, "node_modules", "typescript", "bin", "tsc"),
    "src/adapters/visualPractice/tableLayout.ts",
    "src/adapters/visualPractice/cardRecognition.ts",
    "src/core/state.ts",
    "src/core/types.ts",
    "src/core/cards.ts",
    "--module", "commonjs", "--target", "es2019", "--esModuleInterop",
    "--outDir", outDir, "--rootDir", "src", "--skipLibCheck",
  ],
  { cwd: EXT, stdio: "inherit" },
);
const tableLayout = req(path.join(outDir, "adapters", "visualPractice", "tableLayout.js"));
const recognition = req(path.join(outDir, "adapters", "visualPractice", "cardRecognition.js"));

// ---- minimal PNG decoder (8-bit RGB/RGBA, non-interlaced - what canvas.toBlob emits) ----
function decodePng(buf) {
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported PNG (depth ${bitDepth}, colour ${colorType}, interlace ${interlace})`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? px[dst + i - bpp] : 0;
      const b = y > 0 ? px[dst - stride + i] : 0;
      const c = y > 0 && i >= bpp ? px[dst - stride + i - bpp] : 0;
      let v;
      if (filter === 0) v = x;
      else if (filter === 1) v = x + a;
      else if (filter === 2) v = x + b;
      else if (filter === 3) v = x + ((a + b) >> 1);
      else {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      px[dst + i] = v & 255;
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++) {
    rgba[j++] = px[i * bpp]; rgba[j++] = px[i * bpp + 1]; rgba[j++] = px[i * bpp + 2];
    rgba[j++] = bpp === 4 ? px[i * bpp + 3] : 255;
  }
  return { data: rgba, width, height };
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

const regionRect = (r) => [r.left, r.top, r.width, r.height];
const centreIn = (roi, rect, pad) => {
  const cx = roi.left + roi.width / 2, cy = roi.top + roi.height / 2;
  return cx >= rect[0] - pad && cx <= rect[0] + rect[2] + pad && cy >= rect[1] - pad && cy <= rect[1] + pad + rect[3];
};

function cropRegion(image, region) {
  const left = Math.max(0, Math.round(region.left)), top = Math.max(0, Math.round(region.top));
  const width = Math.max(1, Math.min(image.width - left, Math.round(region.width)));
  const height = Math.max(1, Math.min(image.height - top, Math.round(region.height)));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const s = ((top + y) * image.width + left) * 4;
    data.set(image.data.subarray(s, s + width * 4), y * width * 4);
  }
  return { data, width, height };
}

const EMPTY_TEMPLATES = { ranks: new Map(), suits: new Map() };

function analyseFrame(cv, name) {
  const truth = JSON.parse(fs.readFileSync(path.join(CORPUS, `${name}.json`), "utf8"));
  const image = decodePng(fs.readFileSync(path.join(CORPUS, `${name}.png`)));
  let layout = null;
  let error = null;
  const t0 = Date.now();
  try {
    layout = tableLayout.detectCardRegions(cv, image, { scale: 1 });
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  const ms = Date.now() - t0;
  const regions = layout ? layout.regions : {};
  const truthSlots = Object.keys(truth.cards);
  const detectedSlots = Object.keys(regions);

  const perSlot = {};
  let found = 0, misplaced = 0, missed = 0, ious = [];
  let splitTried = 0, rankOk = 0, suitOk = 0, noSplit = 0;
  for (const slot of truthSlots) {
    const t = truth.cards[slot];
    const det = regions[slot];
    if (!det) { missed++; perSlot[slot] = { status: "missed" }; continue; }
    const v = iou(regionRect(det), t.rect);
    ious.push(v);
    const entry = { status: v >= 0.5 ? "found" : "misplaced", iou: Math.round(v * 1000) / 1000 };
    if (v >= 0.5) {
      found++;
      const crop = cropRegion(image, det);
      const rec = recognition.recognizeCard(crop, EMPTY_TEMPLATES);
      splitTried++;
      if (!rec.rankRoi || !rec.suitRoi) {
        noSplit++;
        entry.split = `none (${rec.failureReason || "unknown"})`;
      } else {
        const toCrop = (r) => [r[0] - det.left, r[1] - det.top, r[2], r[3]];
        const rOk = centreIn(rec.rankRoi, toCrop(t.rankRect), 4);
        const sOk = centreIn(rec.suitRoi, toCrop(t.suitRect), 4);
        if (rOk) rankOk++;
        if (sOk) suitOk++;
        entry.split = { rankRoi: rec.rankRoi, suitRoi: rec.suitRoi, rankOnTruth: rOk, suitOnTruth: sOk };
      }
    } else misplaced++;
    perSlot[slot] = entry;
  }
  const falsePositives = detectedSlots.filter((s) => !truth.cards[s]);
  // Detections that sit on a small summary-strip icon rather than a table card.
  const onDistractor = detectedSlots.filter((s) =>
    truth.distractors.some((d) => iou(regionRect(regions[s]), d) > 0.3),
  );

  return {
    name,
    image: `${image.width}x${image.height}`,
    truthCards: truthSlots.length,
    detected: detectedSlots.length,
    layoutFound: layout !== null,
    plausible: tableLayout.looksPlausible(layout),
    found, misplaced, missed,
    meanIou: ious.length ? Math.round((ious.reduce((a, b) => a + b, 0) / ious.length) * 1000) / 1000 : null,
    falsePositives, onDistractor,
    split: { tried: splitTried, rankOk, suitOk, noSplit },
    ms, error, perSlot,
  };
}

function summarise(rows) {
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  const truth = sum("truthCards");
  const found = sum("found");
  const tried = rows.reduce((a, r) => a + r.split.tried, 0);
  return {
    frames: rows.length,
    truthCards: truth,
    found, misplaced: sum("misplaced"), missed: sum("missed"),
    foundPct: truth ? Math.round((found / truth) * 1000) / 10 : null,
    framesFullyFound: rows.filter((r) => r.truthCards > 0 && r.found === r.truthCards).length,
    framesWithFalsePositives: rows.filter((r) => r.falsePositives.length > 0).length,
    plausibleFrames: rows.filter((r) => r.plausible).length,
    splitTried: tried,
    rankRoiOnTruthPct: tried ? Math.round((rows.reduce((a, r) => a + r.split.rankOk, 0) / tried) * 1000) / 10 : null,
    suitRoiOnTruthPct: tried ? Math.round((rows.reduce((a, r) => a + r.split.suitOk, 0) / tried) * 1000) / 10 : null,
    noSplit: rows.reduce((a, r) => a + r.split.noSplit, 0),
  };
}

const PREFIX = process.argv[2] || "";

function run(cv) {
  const names = fs.readdirSync(CORPUS)
    .filter((f) => f.endsWith(".json") && !f.startsWith("analysis"))
    .map((f) => f.slice(0, -5))
    .filter((n) => (PREFIX ? n.startsWith(PREFIX) : !/^w\d+-/.test(n)))
    .sort();
  const rows = names.map((n) => analyseFrame(cv, n));

  console.log("\nframe".padEnd(26) + "image".padEnd(11) + "truth det found miss mispl  meanIoU  FP  plaus  rankROI suitROI noSplit");
  for (const r of rows) {
    console.log(
      r.name.padEnd(25) + " " + r.image.padEnd(10) +
      String(r.truthCards).padStart(4) + String(r.detected).padStart(4) + String(r.found).padStart(6) +
      String(r.missed).padStart(5) + String(r.misplaced).padStart(6) +
      String(r.meanIou ?? "-").padStart(9) + String(r.falsePositives.length).padStart(5) + String(r.plausible ? "yes" : "no").padStart(7) +
      `  ${r.split.rankOk}/${r.split.tried}`.padEnd(9) + `${r.split.suitOk}/${r.split.tried}`.padEnd(8) + String(r.split.noSplit).padStart(5) +
      (r.error ? `  ERROR ${r.error}` : ""),
    );
  }

  const bare = (r) => r.name.slice(PREFIX.length);
  const groups = {
    "ALL frames with cards": rows.filter((r) => r.truthCards > 0),
    "base hands x stages (flop..complete)": rows.filter((r) => /^[a-zA-Z0-9]+-(flop|turn|river|complete)$/.test(bare(r))),
    "complete tables only": rows.filter((r) => /-complete$/.test(bare(r))),
    "viewport / DPR variants": rows.filter((r) => bare(r).startsWith("view-")),
    "layout stress (tilt/overlap)": rows.filter((r) => bare(r).startsWith("stress-")),
    "compression / noise": rows.filter((r) => bare(r).startsWith("compress-") || bare(r).startsWith("noise-")),
    "negatives (empty, player-only)": rows.filter((r) => bare(r) === "empty" || bare(r) === "player-only"),
  };
  const summary = {};
  for (const [label, set] of Object.entries(groups)) summary[label] = summarise(set);
  console.log("\n=== SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(CORPUS, `analysis${PREFIX ? "-" + PREFIX.replace(/-$/, "") : ""}.json`), JSON.stringify({ summary, rows }, null, 2));
  console.log(`\nWrote ${path.join(CORPUS, "analysis.json")}`);
  process.exit(0);
}

// Plain top-level .then() with no async frame on the stack - see the docstring.
req(path.join(EXT, "vendor", "opencv-js-mv3", "opencv.js")).then(run, (e) => {
  console.error("cv load rejected:", e);
  process.exit(2);
});
