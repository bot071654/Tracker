/**
 * Test-only loader for the stacked-index recognition corpus in
 * __fixtures__/stackedIndex/. Not imported by any production module, so it is
 * never bundled into the extension.
 *
 * The crops are what the UNMODIFIED production region detector (real OpenCV)
 * handed out on frames of the live-like fixture (test-fixtures/live-like/):
 * see test-fixtures/live-like/tools/export-stacked-corpus.cjs, which writes
 * them. Their card labels and index rectangles come from the fixture's own
 * drawing code, not from any recognizer.
 */

import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import type { CardTemplates, Glyph, RawCrop } from "./cardRecognition";
import type { ProfileTemplateSource } from "./recognitionProfiles";
import { templatesFromSerialized, type SerializedStackedTemplates } from "./stackedIndexRecognition";

const DIR = new URL("./__fixtures__/stackedIndex/", import.meta.url);

export type CorpusGroup = "pristine" | "tilt" | "jpeg" | "noise" | "textStyle" | "back" | "empty";

export type Rect = readonly [number, number, number, number];

export interface CorpusEntry {
  readonly id: string;
  readonly group: CorpusGroup;
  readonly frame: string;
  readonly slot: string;
  /** Ground-truth card ("10H"), or null for a negative (card back / bare felt). */
  readonly card: string | null;
  readonly angleDeg?: number;
  /** Ground-truth index rects in CROP pixels: [left, top, width, height]. */
  readonly rankRect?: Rect;
  readonly suitRect?: Rect;
  readonly crop: RawCrop;
}

function decodeRgbPng(buf: Buffer): RawCrop {
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
  }
  const stride = width * 3;
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= 3 ? px[dst + i - 3] : 0;
      const b = y > 0 ? px[dst - stride + i] : 0;
      const c = y > 0 && i >= 3 ? px[dst - stride + i - 3] : 0;
      let v: number;
      if (filter === 0) v = x;
      else if (filter === 1) v = x + a;
      else if (filter === 2) v = x + b;
      else if (filter === 3) v = x + ((a + b) >> 1);
      else {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      px[dst + i] = v & 255;
    }
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = px[i * 3];
    data[i * 4 + 1] = px[i * 3 + 1];
    data[i * 4 + 2] = px[i * 3 + 2];
    data[i * 4 + 3] = 255;
  }
  return { data, width, height };
}

let cached: CorpusEntry[] | null = null;

export function loadCorpus(): readonly CorpusEntry[] {
  if (cached) return cached;
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", DIR), "utf8")) as Array<Omit<CorpusEntry, "crop"> & { file: string }>;
  cached = manifest.map((m) => ({
    id: m.id,
    group: m.group,
    frame: m.frame,
    slot: m.slot,
    card: m.card,
    angleDeg: m.angleDeg,
    rankRect: m.rankRect,
    suitRect: m.suitRect,
    crop: decodeRgbPng(readFileSync(new URL(m.file, DIR))),
  }));
  return cached;
}

export function corpusGroup(...groups: CorpusGroup[]): CorpusEntry[] {
  return loadCorpus().filter((e) => groups.includes(e.group));
}

export function loadJson<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, DIR), "utf8")) as T;
}

// ---- degradations, applied to a corpus crop to build ambiguous / hostile inputs ----------------------

function clone(crop: RawCrop): RawCrop {
  return { data: new Uint8ClampedArray(crop.data), width: crop.width, height: crop.height };
}

/** Separable box blur of the given radius (a stand-in for soft video). */
export function boxBlur(crop: RawCrop, radius: number): RawCrop {
  const { width, height } = crop;
  const out = clone(crop);
  const tmp = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let sum = 0;
        let n = 0;
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          sum += crop.data[(y * width + xx) * 4 + ch];
          n++;
        }
        tmp[(y * width + x) * 3 + ch] = sum / n;
      }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let sum = 0;
        let n = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const yy = Math.min(height - 1, Math.max(0, y + dy));
          sum += tmp[(yy * width + x) * 3 + ch];
          n++;
        }
        out.data[(y * width + x) * 4 + ch] = sum / n;
      }
    }
  }
  return out;
}

/** Pulls every channel toward mid grey: factor 1 = unchanged, 0 = flat grey. */
export function lowContrast(crop: RawCrop, factor: number): RawCrop {
  const out = clone(crop);
  for (let i = 0; i < out.data.length; i += 4) {
    for (let ch = 0; ch < 3; ch++) out.data[i + ch] = 128 + (crop.data[i + ch] - 128) * factor;
  }
  return out;
}

export function fillRect(crop: RawCrop, rect: Rect, color: readonly [number, number, number]): RawCrop {
  const out = clone(crop);
  const [left, top, width, height] = rect;
  for (let y = Math.max(0, Math.floor(top)); y < Math.min(crop.height, Math.ceil(top + height)); y++) {
    for (let x = Math.max(0, Math.floor(left)); x < Math.min(crop.width, Math.ceil(left + width)); x++) {
      const p = (y * crop.width + x) * 4;
      out.data[p] = color[0];
      out.data[p + 1] = color[1];
      out.data[p + 2] = color[2];
    }
  }
  return out;
}

/** Copies `source`'s leftmost `columns` pixel columns over `crop`'s rightmost ones: a neighbouring card overlapping this one. */
export function overlapFromRight(crop: RawCrop, source: RawCrop, columns: number): RawCrop {
  const out = clone(crop);
  for (let y = 0; y < crop.height; y++) {
    for (let c = 0; c < columns; c++) {
      const sy = Math.min(source.height - 1, y);
      const s = (sy * source.width + c) * 4;
      const d = (y * crop.width + (crop.width - columns + c)) * 4;
      out.data[d] = source.data[s];
      out.data[d + 1] = source.data[s + 1];
      out.data[d + 2] = source.data[s + 2];
    }
  }
  return out;
}

export function flipVertical(crop: RawCrop): RawCrop {
  const out = clone(crop);
  for (let y = 0; y < crop.height; y++) {
    out.data.set(crop.data.subarray(y * crop.width * 4, (y + 1) * crop.width * 4), (crop.height - 1 - y) * crop.width * 4);
  }
  return out;
}

export function flipHorizontal(crop: RawCrop): RawCrop {
  const out = clone(crop);
  for (let y = 0; y < crop.height; y++) {
    for (let x = 0; x < crop.width; x++) {
      const s = (y * crop.width + x) * 4;
      const d = (y * crop.width + (crop.width - 1 - x)) * 4;
      out.data[d] = crop.data[s];
      out.data[d + 1] = crop.data[s + 1];
      out.data[d + 2] = crop.data[s + 2];
    }
  }
  return out;
}

/** Deterministic additive grain, so a "noisy" input is the same on every run. */
export function addGrain(crop: RawCrop, amplitude: number, seed = 1): RawCrop {
  const out = clone(crop);
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < out.data.length; i += 4) {
    const n = (rand() - 0.5) * 2 * amplitude;
    for (let ch = 0; ch < 3; ch++) out.data[i + ch] = crop.data[i + ch] + n;
  }
  return out;
}

/**
 * `crop` rotated by `degrees` about its centre (bilinear), the uncovered corners
 * filled with the crop's own top-left pixel (the felt around the card). Stacks
 * on whatever tilt the crop already has: a tilt sweep, not a new card.
 */
export function rotateCrop(crop: RawCrop, degrees: number): RawCrop {
  const { width, height, data } = crop;
  const out = new Uint8ClampedArray(data.length);
  const angle = (degrees * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const cx = width / 2;
  const cy = height / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const sx = cx + dx * cos + dy * sin - 0.5;
      const sy = cy - dx * sin + dy * cos - 0.5;
      const d = (y * width + x) * 4;
      out[d + 3] = 255;
      if (sx < 0 || sy < 0 || sx > width - 1.001 || sy > height - 1.001) {
        out[d] = data[0];
        out[d + 1] = data[1];
        out[d + 2] = data[2];
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      for (let ch = 0; ch < 3; ch++) {
        out[d + ch] =
          data[(y0 * width + x0) * 4 + ch] * (1 - fx) * (1 - fy) +
          data[(y0 * width + x0 + 1) * 4 + ch] * fx * (1 - fy) +
          data[((y0 + 1) * width + x0) * 4 + ch] * (1 - fx) * fy +
          data[((y0 + 1) * width + x0 + 1) * 4 + ch] * fx * fy;
      }
    }
  }
  return { data: out, width, height };
}

/**
 * Both profiles' templates from the fixture snapshots (the real builders need Canvas, a browser API).
 * `text-templates.json` is cardTemplates.ts's own output, `stacked-templates.json` stackedIndexTemplates.ts's.
 */
export function loadProfileTemplateSource(): ProfileTemplateSource {
  const text = loadJson<{ ranks: Record<string, number[]>; suits: Record<string, number[]> }>("text-templates.json");
  const toMap = (rec: Record<string, number[]>) => new Map<string, Glyph>(Object.entries(rec).map(([k, v]) => [k, { grid: Float32Array.from(v) }]));
  const textTemplates: CardTemplates = { ranks: toMap(text.ranks), suits: toMap(text.suits) };
  const stacked = templatesFromSerialized(loadJson<SerializedStackedTemplates>("stacked-templates.json"));
  return { text: () => textTemplates, stackedIndex: () => stacked };
}
