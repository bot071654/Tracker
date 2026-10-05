#!/usr/bin/env node
/**
 * Scores the UNMODIFIED production pipeline end to end - detectCardRegions()
 * (real OpenCV) then recognizeCard() with the REAL templates the production
 * template builder produced in a browser (corpus/templates-prod.json) - on
 * corpus frames, against the fixture's ground-truth card labels. Read-only.
 *
 * analyze.cjs could only check where the recognizer places its rank/suit
 * regions, because Node has no canvas to build templates with. This closes
 * that gap: it checks the thing that actually matters - did it read the right
 * card, and how confident was it.
 *
 * Usage: node recognize.cjs <frame-name-prefix> [--detail]
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const EXT = path.resolve(__dirname, "..", "..", "..");
const CORPUS = path.resolve(__dirname, "..", "corpus");
const req = require("module").createRequire(path.join(EXT, "package.json"));
const PREFIX = process.argv[2] || "";
const DETAIL = process.argv.includes("--detail");

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-like-recognize-"));
execFileSync(process.execPath, [path.join(EXT, "node_modules", "typescript", "bin", "tsc"),
  "src/adapters/visualPractice/tableLayout.ts", "src/adapters/visualPractice/cardRecognition.ts",
  "src/core/state.ts", "src/core/types.ts", "src/core/cards.ts",
  "--module", "commonjs", "--target", "es2019", "--esModuleInterop", "--outDir", outDir, "--rootDir", "src", "--skipLibCheck"],
  { cwd: EXT, stdio: "inherit" });
const tableLayout = req(path.join(outDir, "adapters", "visualPractice", "tableLayout.js"));
const recognition = req(path.join(outDir, "adapters", "visualPractice", "cardRecognition.js"));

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

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a[2] * a[3] + b[2] * b[3] - inter);
}

function cropRegion(image, region) {
  const left = Math.max(0, Math.round(region.left)), top = Math.max(0, Math.round(region.top));
  const width = Math.max(1, Math.min(image.width - left, Math.round(region.width)));
  const height = Math.max(1, Math.min(image.height - top, Math.round(region.height)));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) { const s = ((top + y) * image.width + left) * 4; data.set(image.data.subarray(s, s + width * 4), y * width * 4); }
  return { data, width, height };
}

const tj = JSON.parse(fs.readFileSync(path.join(CORPUS, "templates-prod.json"), "utf8"));
const templates = {
  ranks: new Map(Object.entries(tj.ranks).map(([k, v]) => [k, { grid: Float32Array.from(v) }])),
  suits: new Map(Object.entries(tj.suits).map(([k, v]) => [k, { grid: Float32Array.from(v) }])),
};
const f = (v) => (v === undefined || v === null ? "-" : Number(v).toFixed(3));

function scoreFrame(cv, name) {
  const truth = JSON.parse(fs.readFileSync(path.join(CORPUS, `${name}.json`), "utf8"));
  const image = decodePng(fs.readFileSync(path.join(CORPUS, `${name}.png`)));
  const layout = tableLayout.detectCardRegions(cv, image, { scale: 1 });
  const regions = layout ? layout.regions : {};
  const rows = [];
  for (const [slot, t] of Object.entries(truth.cards)) {
    const det = regions[slot];
    if (!det) { rows.push({ slot, truth: t.card, status: "no region" }); continue; }
    const overlap = iou([det.left, det.top, det.width, det.height], t.rect);
    if (overlap < 0.5) { rows.push({ slot, truth: t.card, status: `misplaced (iou ${overlap.toFixed(2)})` }); continue; }
    const crop = cropRegion(image, det);
    const r = recognition.recognizeCard(crop, templates);
    rows.push({
      slot, truth: t.card, status: "read", read: r.card, correct: r.card === t.card, confident: r.confident,
      confidence: r.confidence, rankMargin: r.rankMargin, suitMargin: r.suitMargin,
      region: [det.left, det.top, det.width, det.height], crop: [crop.width, crop.height],
      rankRoi: r.rankRoi, suitRoi: r.suitRoi, failure: r.failureReason || null,
    });
  }
  return { name, image: `${image.width}x${image.height}`, layoutFound: layout !== null, truthCards: Object.keys(truth.cards).length, rows };
}

function run(cv) {
  const names = fs.readdirSync(CORPUS).filter((n) => n.endsWith(".json") && n.startsWith(PREFIX) && !n.startsWith("analysis") && !n.startsWith("templates")).map((n) => n.slice(0, -5)).sort();
  let tot = { cards: 0, read: 0, correct: 0, confident: 0, confidentWrong: 0, confidentCorrect: 0 };
  for (const name of names) {
    const r = scoreFrame(cv, name);
    const read = r.rows.filter((x) => x.status === "read");
    const correct = read.filter((x) => x.correct).length;
    const confident = read.filter((x) => x.confident).length;
    const confidentWrong = read.filter((x) => x.confident && !x.correct).length;
    tot.cards += r.truthCards; tot.read += read.length; tot.correct += correct; tot.confident += confident;
    tot.confidentWrong += confidentWrong; tot.confidentCorrect += read.filter((x) => x.confident && x.correct).length;
    console.log(`\n${name}  (${r.image})  layoutFound=${r.layoutFound}  cards=${r.truthCards}  regionsRead=${read.length}  correctLabel=${correct}  confident=${confident}  CONFIDENT&WRONG=${confidentWrong}`);
    if (DETAIL || read.length) {
      for (const x of r.rows) {
        if (x.status !== "read") { console.log(`   ${x.slot.padEnd(9)} truth ${x.truth.padEnd(4)} -> ${x.status}`); continue; }
        console.log(`   ${x.slot.padEnd(9)} truth ${x.truth.padEnd(4)} read ${String(x.read).padEnd(4)} ${x.correct ? "OK " : "BAD"} conf ${f(x.confidence)} margins r ${f(x.rankMargin)} s ${f(x.suitMargin)} ${x.confident ? "CONFIDENT" : "unconfident"}  region ${x.region.join(",")} crop ${x.crop.join("x")}${DETAIL ? `  rankRoi ${JSON.stringify(x.rankRoi)} suitRoi ${JSON.stringify(x.suitRoi)}` : ""}${x.failure ? "  [" + x.failure + "]" : ""}`);
      }
    }
  }
  console.log("\n=== TOTAL ===");
  console.log(JSON.stringify(tot));
  process.exit(0);
}

req(path.join(EXT, "vendor", "opencv-js-mv3", "opencv.js")).then(run, (e) => { console.error("cv load rejected:", e); process.exit(2); });
