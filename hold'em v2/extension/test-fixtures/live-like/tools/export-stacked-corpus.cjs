#!/usr/bin/env node
/**
 * Cuts the per-card crops the stacked-index recognition tests use out of the
 * c52-* corpus frames, using the UNMODIFIED production region detector (real
 * OpenCV) so each crop is exactly what the recognizer would be handed in the
 * extension: detectCardRegions() region, 3% padded, cropped from the frame.
 *
 * Writes (test data only, nothing here is part of the extension build):
 *   src/adapters/visualPractice/__fixtures__/stackedIndex/crops/<name>.png
 *   src/adapters/visualPractice/__fixtures__/stackedIndex/manifest.json
 *
 * Groups: pristine (a), tilt (t), jpeg (j), noise (n) are positives with a
 * ground-truth card; back and empty are negatives (card back / bare felt).
 *
 * Usage: node export-stacked-corpus.cjs
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const EXT = path.resolve(__dirname, "..", "..", "..");
const CORPUS = path.resolve(__dirname, "..", "corpus");
const OUT = path.join(EXT, "src", "adapters", "visualPractice", "__fixtures__", "stackedIndex");
const req = require("module").createRequire(path.join(EXT, "package.json"));

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stacked-corpus-"));
execFileSync(process.execPath, [path.join(EXT, "node_modules", "typescript", "bin", "tsc"),
  "src/adapters/visualPractice/tableLayout.ts", "src/core/state.ts", "src/core/types.ts", "src/core/cards.ts",
  "--module", "commonjs", "--target", "es2019", "--esModuleInterop", "--outDir", outDir, "--rootDir", "src", "--skipLibCheck"],
  { cwd: EXT, stdio: "inherit" });
const tableLayout = req(path.join(outDir, "adapters", "visualPractice", "tableLayout.js"));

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

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4, "ascii"); data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function encodePng(crop) {
  const { data, width, height } = crop;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4, d = y * (width * 3 + 1) + 1 + x * 3;
      raw[d] = data[s]; raw[d + 1] = data[s + 1]; raw[d + 2] = data[s + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a[2] * a[3] + b[2] * b[3] - inter);
}
function cropRect(image, left, top, width, height) {
  left = Math.max(0, Math.round(left)); top = Math.max(0, Math.round(top));
  width = Math.max(1, Math.min(image.width - left, Math.round(width)));
  height = Math.max(1, Math.min(image.height - top, Math.round(height)));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) { const s = ((top + y) * image.width + left) * 4; data.set(image.data.subarray(s, s + width * 4), y * width * 4); }
  return { data, width, height };
}

const toCrop = (rect, det) => [rect[0] - Math.max(0, Math.round(det.left)), rect[1] - Math.max(0, Math.round(det.top)), rect[2], rect[3]];
const GROUPS = { a: "pristine", t: "tilt", j: "jpeg", n: "noise" };
const TILT_DEG = { flop_1: -2.5, flop_2: -1.2, flop_3: 0, turn: 1.2, river: 2.5 };

function run(cv) {
  fs.rmSync(path.join(OUT, "crops"), { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, "crops"), { recursive: true });
  const manifest = [];
  const stats = {};
  const names = fs.readdirSync(CORPUS).filter((n) => /^c52-.*\.json$/.test(n)).map((n) => n.slice(0, -5)).sort();
  const emit = (entry, crop) => {
    entry.file = `crops/${entry.id}.png`;
    entry.width = crop.width; entry.height = crop.height;
    fs.writeFileSync(path.join(OUT, entry.file), encodePng(crop));
    manifest.push(entry);
  };
  let aTruth = null;
  for (const name of names) {
    const truth = JSON.parse(fs.readFileSync(path.join(CORPUS, `${name}.json`), "utf8"));
    const image = decodePng(fs.readFileSync(path.join(CORPUS, `${name}.png`)));
    const key = name.slice(4, 5);
    if (name === "c52-a0") aTruth = truth;
    if (name === "c52-back" || name === "c52-empty") continue;
    const group = GROUPS[key];
    const layout = tableLayout.detectCardRegions(cv, image, { scale: 1 });
    const regions = layout ? layout.regions : {};
    const s = (stats[group] = stats[group] || { truth: 0, detected: 0 });
    for (const [slot, t] of Object.entries(truth.cards)) {
      s.truth++;
      const det = regions[slot];
      if (!det || iou([det.left, det.top, det.width, det.height], t.rect) < 0.5) continue;
      s.detected++;
      const crop = cropRect(image, det.left, det.top, det.width, det.height);
      emit({
        id: `${name}-${slot}`, group, frame: name, slot, card: t.card,
        angleDeg: (TILT_DEG[slot] || 0) * (truth.state.tilt || 1),
        region: [det.left, det.top, det.width, det.height],
        // Ground-truth index rects (the fixture's own drawing coordinates), in CROP pixels.
        rankRect: toCrop(t.rankRect, det), suitRect: toCrop(t.suitRect, det),
      }, crop);
    }
  }

  // Text-style control: the practice-page-style cards the existing recognizer reads
  // (u-ctl corpus frame), kept so the tests can prove the text path is unchanged and
  // that the stacked path rejects the wrong profile's artwork.
  {
    const name = "u-ctl-1341x866@1";
    const truth = JSON.parse(fs.readFileSync(path.join(CORPUS, `${name}.json`), "utf8"));
    const image = decodePng(fs.readFileSync(path.join(CORPUS, `${name}.png`)));
    const layout = tableLayout.detectCardRegions(cv, image, { scale: 1 });
    for (const [slot, t] of Object.entries(truth.cards)) {
      const det = layout && layout.regions[slot];
      if (!det || iou([det.left, det.top, det.width, det.height], t.rect) < 0.5) continue;
      emit({ id: `textctl-${slot}`, group: "textStyle", frame: name, slot, card: t.card, region: [det.left, det.top, det.width, det.height] },
        cropRect(image, det.left, det.top, det.width, det.height));
    }
  }

  // Negatives. Backs: where the fixture draws the dealer's face-down cards;
  // padded 3% like a detector region. Empty: the same slot rects over bare felt.
  const back = JSON.parse(fs.readFileSync(path.join(CORPUS, "c52-back.json"), "utf8"));
  const backImg = decodePng(fs.readFileSync(path.join(CORPUS, "c52-back.png")));
  const sc = Math.min(back.viewportWidth / 1280, back.viewportHeight / 720);
  const offX = (back.viewportWidth - 1280 * sc) / 2, offY = (back.viewportHeight - 720 * sc) / 2;
  for (let i = 0; i < 2; i++) {
    const x = (offX + (584 + i * 70) * sc) * back.dpr, y = (offY + 205 * sc) * back.dpr, w = 62 * sc * back.dpr, h = 86 * sc * back.dpr;
    const pad = Math.round(0.03 * Math.max(w, h));
    emit({ id: `c52-back-dealer_${i + 1}`, group: "back", frame: "c52-back", slot: `dealer_${i + 1}`, card: null, region: [x - pad, y - pad, w + 2 * pad, h + 2 * pad] },
      cropRect(backImg, x - pad, y - pad, w + 2 * pad, h + 2 * pad));
  }
  const emptyImg = decodePng(fs.readFileSync(path.join(CORPUS, "c52-empty.png")));
  for (const [slot, t] of Object.entries(aTruth.cards)) {
    const [x, y, w, h] = t.rect;
    const pad = Math.round(0.03 * Math.max(w, h));
    emit({ id: `c52-empty-${slot}`, group: "empty", frame: "c52-empty", slot, card: null, region: [x - pad, y - pad, w + 2 * pad, h + 2 * pad] },
      cropRect(emptyImg, x - pad, y - pad, w + 2 * pad, h + 2 * pad));
  }

  fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest));
  const positives = manifest.filter((m) => m.card);
  const distinct = new Set(positives.map((m) => m.card));
  console.log("detection coverage by group:", JSON.stringify(stats));
  console.log(`crops: ${manifest.length} (${positives.length} positive, ${manifest.length - positives.length} negative); distinct cards in pristine: ${new Set(manifest.filter((m) => m.group === "pristine").map((m) => m.card)).size}/52; distinct overall: ${distinct.size}`);
  const bytes = fs.readdirSync(path.join(OUT, "crops")).reduce((n, f) => n + fs.statSync(path.join(OUT, "crops", f)).size, 0);
  console.log(`crop PNG bytes: ${bytes}`);
  process.exit(0);
}

req(path.join(EXT, "vendor", "opencv-js-mv3", "opencv.js")).then(run, (e) => { console.error("cv load rejected:", e); process.exit(2); });
