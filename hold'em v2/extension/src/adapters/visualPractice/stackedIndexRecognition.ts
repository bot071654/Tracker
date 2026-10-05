/**
 * Rank/suit recognition for cards printed with a STACKED index: the rank sits
 * directly above a drawn suit symbol (a pip) in the upper-left corner, and the
 * same index is repeated rotated 180 degrees in the lower-right corner, with a
 * barcode-like mark across the middle. This is the layout of the live-like test
 * fixture (test-fixtures/live-like/), and a common one for real tables.
 *
 * It is a SEPARATE recogniser from cardRecognition.ts, selected explicitly by a
 * recognition profile (see recognitionProfiles.ts) - never guessed, never a
 * fallback. cardRecognition.ts's text-card rule ("the last blob by x is the
 * suit, everything before it is the rank") is wrong for this layout: the last
 * blob by x is the mirrored second index's pip, and the union of everything
 * else swallows both ranks, the barcode and the primary pip. That is why that
 * recogniser reads these cards at confidence 0.05-0.3.
 *
 * recognition/card_detector.py's "stacked" branch does not solve this either:
 * it was written for small result-panel thumbnails with no second index, and
 * its 72%/95% strips would include the mirrored index. The ideas reused from it
 * are Otsu binarisation, the pip aspect check, clustering along y for a
 * stacked index, and treating a two-digit "10" as one rank. The rest is here.
 *
 * Algorithm (pure functions, no OpenCV, no canvas - unit-testable on raw pixels):
 *   1. Find the white card face (largest white component, filled row by row) and
 *      shrink it a little so the printed outline is never read as ink.
 *   2. Otsu-threshold the luminance inside the face: an adaptive ink mask, plus a
 *      0..1 "ink coverage" image for sub-pixel glyph fitting.
 *   3. Find ink blobs. Drop flat wide bars (the barcode) and blobs too large to
 *      be a glyph.
 *   4. Take the card centre; blobs left of it and above it are the primary
 *      index, blobs right of it and below it the mirrored one. The two are paired
 *      by 180-degree point symmetry; the mirrored index is never read, and an
 *      index that does not have a mirrored twin is not trusted.
 *   5. Cluster the primary blobs by y. The lowest cluster is the pip, the
 *      cluster above is the rank - a "10" is two side-by-side blobs at the same
 *      height, so it is one rank cluster.
 *   6. Fit each to a fixed grid (area-averaged, sub-pixel box) and match by
 *      normalised cross-correlation against rank / pip templates. Ink colour
 *      narrows the suit to two; a structural shape check can veto (never
 *      confirm) a suit the correlation picked.
 *   7. Accept only past the SAME confidence and margin gates the text path uses
 *      (core/cards.ts: READABLE, RANK_MARGIN, SUIT_MARGIN). None is lowered.
 *
 * KNOWN LIMITATION (accepted, documented - not to be "fixed" by loosening a gate):
 * a spade's pip correlates with the club template at ~0.93-0.95, so a spade's
 * suit margin often lands at 0.03-0.04, under SUIT_MARGIN (0.05). Such a card is
 * classified correctly internally (`card` is right) but is NOT confident, so it is
 * refused rather than accepted. On the live-like fixture that is 3 of 54 pristine
 * cards, 2 of 54 tilted, 2 of 18 JPEG and 2 of 18 noisy - every one a spade, and
 * every one a fail-safe refusal, never a wrong confident read. There is no
 * spade-specific exception and none should be added; the margin gate is the
 * safety property. Better (taught) spade/club templates are the legitimate fix.
 *
 * Templates are injected (StackedIndexTemplates). stackedIndexTemplates.ts
 * synthesizes fixture-compatible ones; a taught set (rank/pip glyphs cut from
 * labelled captures of a real table) can replace them through the same shape
 * with no change here. Synthetic templates validate the algorithm; they do not
 * prove compatibility with any real external card artwork.
 */

import { READABLE, RANK_MARGIN, SUIT_MARGIN } from "../../core/cards";
import {
  BLACK_SUITS,
  GLYPH_HEIGHT,
  GLYPH_WIDTH,
  RANKS,
  RED_SUITS,
  findInkBlobs,
  type BlobBox,
  type CardRecognitionResult,
  type Glyph,
  type RawCrop,
  type RecognitionRoi,
} from "./cardRecognition";

/**
 * Every label (a rank, a suit) has one or more template VARIANTS - the same
 * symbol at several sizes and sub-pixel offsets, or several taught samples of it
 * - and a glyph scores as its best variant. One idealised template per label
 * correlates worse with a real small capture than a variant rendered at the
 * capture's own scale does, which is what squeezed the margins between look-alike
 * pips (spade/club) and ranks (6/8).
 */
export interface StackedIndexTemplates {
  readonly ranks: ReadonlyMap<string, readonly Glyph[]>;
  readonly suits: ReadonlyMap<string, readonly Glyph[]>;
}

/** JSON-friendly template set: how a snapshot or a taught set is stored and loaded. Grids are 8-bit, base64. */
export interface SerializedStackedTemplates {
  readonly version: 2;
  readonly gridWidth: number;
  readonly gridHeight: number;
  readonly ranks: Record<string, string[]>;
  readonly suits: Record<string, string[]>;
}

function encodeGrid(grid: Float32Array): string {
  const bytes = Uint8Array.from(grid, (v) => Math.max(0, Math.min(255, Math.round(v * 255))));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function decodeGrid(text: string): Float32Array {
  const binary = atob(text);
  if (binary.length !== GLYPH_WIDTH * GLYPH_HEIGHT) throw new Error("stacked-index templates: bad grid size");
  return Float32Array.from(binary, (c) => c.charCodeAt(0) / 255);
}

export function serializeTemplates(templates: StackedIndexTemplates): SerializedStackedTemplates {
  const pack = (m: ReadonlyMap<string, readonly Glyph[]>) =>
    Object.fromEntries([...m].map(([label, variants]) => [label, variants.map((g) => encodeGrid(g.grid))]));
  return { version: 2, gridWidth: GLYPH_WIDTH, gridHeight: GLYPH_HEIGHT, ranks: pack(templates.ranks), suits: pack(templates.suits) };
}

export function templatesFromSerialized(json: SerializedStackedTemplates): StackedIndexTemplates {
  if (json.version !== 2 || json.gridWidth !== GLYPH_WIDTH || json.gridHeight !== GLYPH_HEIGHT) {
    throw new Error("stacked-index templates: unsupported version or grid size");
  }
  const unpack = (rec: Record<string, string[]>) =>
    new Map<string, readonly Glyph[]>(Object.entries(rec).map(([label, variants]) => [label, variants.map((t) => ({ grid: decodeGrid(t) }))]));
  return { ranks: unpack(json.ranks), suits: unpack(json.suits) };
}

// ---- tuning constants (all relative to the card face, so scale- and DPR-independent) ----------------

// Same "white card face" test tableLayout.ts and the Python reference use.
const FACE_VALUE_MIN = 150;
const FACE_SATURATION_MAX = 90;
/** The face must fill at least this share of the crop, else there is no card here (felt, a card back). */
const MIN_FACE_AREA_SHARE = 0.25;
/** How far the face is shrunk before reading ink, as a share of the smaller face side (the outline). */
const FACE_INSET_SHARE = 0.045;
/** Below this gap between paper and the darkest ink there is nothing to read. */
const MIN_INK_CONTRAST = 40;
/** The darkest ink level is this percentile of the face's luminance (robust to a few stray dark pixels). */
const INK_PERCENTILE = 0.02;
/**
 * Where, between the darkest ink and the paper, a pixel stops counting as ink.
 * Plain Otsu puts the cut halfway, which for red ink (luminance ~70) lands above
 * the barcode's mid-grey (~140) and fuses the bars to the pip. A cut nearer the
 * ink keeps real glyph strokes (they reach the darkest level) and leaves the grey.
 */
const INK_CUT = 0.33;
/**
 * A barcode bar is a long horizontal run of mid-grey: neither paper nor ink. In
 * "ink fraction" terms (0 = paper, 1 = darkest ink) it sits in this band, and it
 * is at least this share of the face width long - longer than any glyph stroke's
 * anti-aliased edge. The bars are drawn over the index, so where one crosses the
 * pip it hides part of it: those pixels are "don't care", not ink and not paper.
 */
const BAR_BAND = [0.2, 0.75] as const;
const BAR_MIN_RUN_SHARE = 0.2;
/** A bar hides at most this many rows of a glyph (share of face height) for the pieces above and below it to be re-joined. */
const BRIDGE_MAX_GAP_SHARE = 0.06;
/** A glyph with more than this share of its fitted cells hidden is not read. */
const MAX_HIDDEN_SHARE = 0.25;
/** A blob needs this share of the face area, and at least MIN_BLOB_PIXELS, to be a glyph rather than a speck. */
const MIN_BLOB_AREA_SHARE = 0.0006;
const MIN_BLOB_PIXELS = 4;
/**
 * Flat wide marks (barcode bars) are not glyphs. The bars themselves are already
 * removed as grey "hidden" pixels (findBarPixels), so what reaches this test is a
 * remnant, which is far flatter than anything drawn on a card. It must stay well
 * above the aspect of a heart's upper slab - the two lobes over the barcode bar
 * that cuts the pip, ~2.5 upright and 2.7-2.9 once a tilted card is rotated
 * upright (bilinear resampling shaves a row off it). At 2.5 that slab was taken
 * for a bar, the heart lost its top half, and a 10H read as a confident 10D.
 */
export const BAR_ASPECT = 4;
const BAR_MAX_HEIGHT_SHARE = 0.12;
/** An index glyph is never bigger than this share of the face. */
const MAX_GLYPH_WIDTH_SHARE = 0.45;
const MAX_GLYPH_HEIGHT_SHARE = 0.4;
/** Slack, as a share of face height, when deciding which side of the centre a blob is on. */
const CENTRE_SLACK_SHARE = 0.06;
/** Overlap (IoU) the primary index must have with the reflected secondary index, when a secondary exists at all. */
const MIN_SYMMETRY = 0.35;
/** Gap along y that separates the rank cluster from the pip cluster, as a share of face height. */
const CLUSTER_GAP_SHARE = 0.03;
/** A pip is roughly square: wide enough for a heart, narrow enough for a diamond (the Python reference's bounds). */
const PIP_ASPECT = [0.5, 1.6] as const;
const RANK_MAX_ASPECT = 2.2;
/** Ink excluded from the primary index but this close to it (share of the index's glyph height) makes the index suspect. */
const EXCLUDED_REACH_SHARE = 0.6;
/** Smaller than this, in crop pixels, a glyph is too coarse to correlate. */
const MIN_GLYPH_PIXELS = 6;

// ---- small pixel helpers ------------------------------------------------------------------------------

interface FaceBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface Face {
  /** Row-filled face mask, same size as the crop. */
  readonly mask: Uint8Array;
  readonly bounds: FaceBounds;
  readonly area: number;
}

function luminanceOf(crop: RawCrop): Float32Array {
  const lum = new Float32Array(crop.width * crop.height);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = 0.299 * crop.data[p] + 0.587 * crop.data[p + 1] + 0.114 * crop.data[p + 2];
  }
  return lum;
}

function findFace(crop: RawCrop): Face | null {
  const { width, height, data } = crop;
  if (width < 8 || height < 8 || data.length < width * height * 4) return null;
  const white = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < white.length; i++, p += 4) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const saturation = max === 0 ? 0 : ((max - min) * 255) / max;
    white[i] = max > FACE_VALUE_MIN && saturation < FACE_SATURATION_MAX ? 1 : 0;
  }
  // Largest 4-connected white component.
  const seen = new Uint8Array(white.length);
  let best: number[] | null = null;
  const stack: number[] = [];
  for (let start = 0; start < white.length; start++) {
    if (!white[start] || seen[start]) continue;
    const members: number[] = [];
    stack.push(start);
    seen[start] = 1;
    while (stack.length > 0) {
      const idx = stack.pop() as number;
      members.push(idx);
      const x = idx % width;
      if (x > 0 && white[idx - 1] && !seen[idx - 1]) (seen[idx - 1] = 1), stack.push(idx - 1);
      if (x < width - 1 && white[idx + 1] && !seen[idx + 1]) (seen[idx + 1] = 1), stack.push(idx + 1);
      if (idx >= width && white[idx - width] && !seen[idx - width]) (seen[idx - width] = 1), stack.push(idx - width);
      if (idx + width < white.length && white[idx + width] && !seen[idx + width]) (seen[idx + width] = 1), stack.push(idx + width);
    }
    if (!best || members.length > best.length) best = members;
  }
  if (!best || best.length < width * height * MIN_FACE_AREA_SHARE) return null;

  // Fill each row between its first and last face pixel: a convex card (tilted or not)
  // is then covered exactly, ink islands inside it included.
  const rowMin = new Int32Array(height).fill(width);
  const rowMax = new Int32Array(height).fill(-1);
  for (const idx of best) {
    const y = Math.floor(idx / width);
    const x = idx % width;
    if (x < rowMin[y]) rowMin[y] = x;
    if (x > rowMax[y]) rowMax[y] = x;
  }
  const mask = new Uint8Array(width * height);
  let area = 0;
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    if (rowMax[y] < 0) continue;
    for (let x = rowMin[y]; x <= rowMax[y]; x++) mask[y * width + x] = 1;
    area += rowMax[y] - rowMin[y] + 1;
    if (rowMin[y] < left) left = rowMin[y];
    if (rowMax[y] > right) right = rowMax[y];
    if (y < top) top = y;
    if (y > bottom) bottom = y;
  }
  return { mask, bounds: { left, top, right, bottom }, area };
}

/** Square-structuring-element erosion (two separable passes). */
function erode(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const pass1 = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let ok = 1;
      for (let dx = -radius; dx <= radius && ok; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= width || !mask[y * width + xx]) ok = 0;
      }
      pass1[y * width + x] = ok;
    }
  }
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let ok = 1;
      for (let dy = -radius; dy <= radius && ok; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height || !pass1[yy * width + x]) ok = 0;
      }
      out[y * width + x] = ok;
    }
  }
  return out;
}

/** Otsu's threshold over the luminance of the pixels in `zone`; also the two class means. */
function otsu(lum: Float32Array, zone: Uint8Array): { threshold: number; low: number; high: number } | null {
  const hist = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < lum.length; i++) {
    if (!zone[i]) continue;
    hist[Math.max(0, Math.min(255, Math.round(lum[i])))]++;
    total++;
  }
  if (total === 0) return null;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];
  let weightLow = 0;
  let sumLow = 0;
  let bestVariance = -1;
  let bestT = 0;
  for (let t = 0; t < 256; t++) {
    weightLow += hist[t];
    if (weightLow === 0) continue;
    const weightHigh = total - weightLow;
    if (weightHigh === 0) break;
    sumLow += t * hist[t];
    const meanLow = sumLow / weightLow;
    const meanHigh = (sumAll - sumLow) / weightHigh;
    const variance = weightLow * weightHigh * (meanLow - meanHigh) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      bestT = t;
    }
  }
  let sumL = 0;
  let nL = 0;
  let sumH = 0;
  let nH = 0;
  for (let t = 0; t < 256; t++) {
    if (t <= bestT) (sumL += t * hist[t]), (nL += hist[t]);
    else (sumH += t * hist[t]), (nH += hist[t]);
  }
  if (nL === 0 || nH === 0) return null;
  return { threshold: bestT + 0.5, low: sumL / nL, high: sumH / nH };
}

/**
 * A bar across a pip cuts it into slabs that are separate ink blobs. Wherever a
 * run of bar pixels is bounded by ink directly above and below it, the run is
 * joined to the ink for blob-finding (only: its pixels stay "hidden" for glyph
 * fitting and correlation). Returns a copy of `mask` with those runs set.
 */
function bridgeBars(mask: Uint8Array, hidden: Uint8Array, width: number, height: number, maxGap: number): Uint8Array {
  const out = Uint8Array.from(mask);
  for (let x = 0; x < width; x++) {
    let y = 0;
    while (y < height) {
      if (!hidden[y * width + x]) {
        y++;
        continue;
      }
      const start = y;
      while (y < height && hidden[y * width + x]) y++;
      // The row next to a bar is anti-aliased against it, so ink may sit one row further out.
      const inkAt = (row: number) => row >= 0 && row < height && mask[row * width + x] === 1;
      const above = inkAt(start - 1) || inkAt(start - 2);
      const below = inkAt(y) || inkAt(y + 1);
      if (above && below && y - start <= maxGap) for (let yy = start - 1; yy <= y; yy++) if (yy >= 0 && yy < height) out[yy * width + x] = 1;
    }
  }
  return out;
}

/** The darkest ink level on the card: a low percentile of the luminance inside `zone`. */
function darkestInk(lum: Float32Array, zone: Uint8Array): number {
  const hist = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < lum.length; i++) {
    if (!zone[i]) continue;
    hist[Math.max(0, Math.min(255, Math.round(lum[i])))]++;
    total++;
  }
  let seen = 0;
  for (let t = 0; t < 256; t++) {
    seen += hist[t];
    if (seen >= total * INK_PERCENTILE) return t;
  }
  return 255;
}

/** Pixels that belong to a horizontal barcode bar (see BAR_BAND), 1 = bar. One-pixel breaks inside a run are bridged. */
function findBarPixels(lum: Float32Array, zone: Uint8Array, width: number, height: number, paper: number, ink: number, minRun: number): Uint8Array {
  const bars = new Uint8Array(lum.length);
  const inBand = (i: number) => {
    if (!zone[i]) return false;
    const f = (paper - lum[i]) / (paper - ink);
    return f >= BAR_BAND[0] && f <= BAR_BAND[1];
  };
  for (let y = 0; y < height; y++) {
    let x = 0;
    while (x < width) {
      if (!inBand(y * width + x)) {
        x++;
        continue;
      }
      const start = x;
      let end = x;
      let gap = 0;
      for (let xx = x + 1; xx < width; xx++) {
        if (inBand(y * width + xx)) {
          end = xx;
          gap = 0;
        } else if (++gap > 1) break;
      }
      if (end - start + 1 >= minRun) for (let xx = start; xx <= end; xx++) bars[y * width + xx] = 1;
      x = end + 1;
    }
  }
  return bars;
}

const centreX = (b: BlobBox) => (b.left + b.right + 1) / 2;
const centreY = (b: BlobBox) => (b.top + b.bottom + 1) / 2;
const boxWidth = (b: BlobBox) => b.right - b.left + 1;
const boxHeight = (b: BlobBox) => b.bottom - b.top + 1;

function union(boxes: readonly BlobBox[]): BlobBox {
  return {
    left: Math.min(...boxes.map((b) => b.left)),
    top: Math.min(...boxes.map((b) => b.top)),
    right: Math.max(...boxes.map((b) => b.right)),
    bottom: Math.max(...boxes.map((b) => b.bottom)),
    pixels: boxes.reduce((n, b) => n + b.pixels, 0),
  };
}

function toRoi(box: BlobBox): RecognitionRoi {
  return { left: box.left, top: box.top, width: boxWidth(box), height: boxHeight(box) };
}

// ---- tilt ---------------------------------------------------------------------------------------------

/** Tilts smaller than this (radians, ~0.6 degrees) are left alone; larger than MAX_DESKEW (~15 degrees) is not a card on a table. */
const MIN_DESKEW = 0.0105;
const MAX_DESKEW = 0.26;

const centreOf = (b: FaceBounds) => ({ x: (b.left + b.right + 1) / 2, y: (b.top + b.bottom + 1) / 2 });

/**
 * How far the card is rotated, in radians (positive: its vertical edges lean so
 * x grows with y), from a straight-line fit to the left and right edges of the
 * filled face. The middle 60% of rows only - the rounded corners are not edge.
 */
function estimateTilt(face: Face, width: number): number {
  const { top, bottom } = face.bounds;
  const y0 = top + Math.round(0.2 * (bottom - top));
  const y1 = bottom - Math.round(0.2 * (bottom - top));
  const slope = (edge: (y: number) => number): number => {
    let n = 0;
    let sy = 0;
    let sx = 0;
    let syy = 0;
    let sxy = 0;
    for (let y = y0; y <= y1; y++) {
      const x = edge(y);
      if (x < 0) continue;
      n++;
      sy += y;
      sx += x;
      syy += y * y;
      sxy += x * y;
    }
    const denom = n * syy - sy * sy;
    return n < 5 || denom === 0 ? 0 : (n * sxy - sx * sy) / denom;
  };
  const leftEdge = (y: number) => {
    for (let x = 0; x < width; x++) if (face.mask[y * width + x]) return x;
    return -1;
  };
  const rightEdge = (y: number) => {
    for (let x = width - 1; x >= 0; x--) if (face.mask[y * width + x]) return x;
    return -1;
  };
  return Math.atan((slope(leftEdge) + slope(rightEdge)) / 2);
}

/** `crop` rotated by `angle` radians about `centre` (bilinear, edge pixels extended): dst = R(angle)(src - centre) + centre. */
function rotateCrop(crop: RawCrop, angle: number, centre: { x: number; y: number }): RawCrop {
  const { width, height, data } = crop;
  const out = new Uint8ClampedArray(data.length);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // src = R(-angle)(dst - centre) + centre, sampled at pixel centres.
      const dx = x + 0.5 - centre.x;
      const dy = y + 0.5 - centre.y;
      const sx = Math.min(width - 1.001, Math.max(0, centre.x + dx * cos + dy * sin - 0.5));
      const sy = Math.min(height - 1.001, Math.max(0, centre.y - dx * sin + dy * cos - 0.5));
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const d = (y * width + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const a = data[(y0 * width + x0) * 4 + ch];
        const b = data[(y0 * width + x0 + 1) * 4 + ch];
        const c = data[((y0 + 1) * width + x0) * 4 + ch];
        const e = data[((y0 + 1) * width + x0 + 1) * 4 + ch];
        out[d + ch] = a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + e * fx * fy;
      }
      out[d + 3] = 255;
    }
  }
  return { data: out, width, height };
}

/** A box in the rotated (upright) crop, mapped back into the original crop's coordinates as a bounding box. */
function boxToOriginal(box: BlobBox, a: StackedAnalysis, original: RawCrop): RecognitionRoi {
  if (a.rotation === 0) return toRoi(box);
  const centre = a.rotationCentre;
  const cos = Math.cos(a.rotation);
  const sin = Math.sin(a.rotation);
  const corners = [
    [box.left, box.top],
    [box.right + 1, box.top],
    [box.left, box.bottom + 1],
    [box.right + 1, box.bottom + 1],
  ].map(([px, py]) => {
    const dx = px - centre.x;
    const dy = py - centre.y;
    return { x: centre.x + dx * cos + dy * sin, y: centre.y - dx * sin + dy * cos };
  });
  const left = Math.max(0, Math.floor(Math.min(...corners.map((q) => q.x))));
  const top = Math.max(0, Math.floor(Math.min(...corners.map((q) => q.y))));
  const right = Math.min(original.width, Math.ceil(Math.max(...corners.map((q) => q.x))));
  const bottom = Math.min(original.height, Math.ceil(Math.max(...corners.map((q) => q.y))));
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

// ---- analysis ---------------------------------------------------------------------------------------------

export interface StackedAnalysis {
  /** Why no primary index could be isolated, or null when one was. */
  readonly failure: string | null;
  /** A card face was found (as opposed to felt, a card back, or an empty crop). */
  readonly present: boolean;
  readonly face: FaceBounds | null;
  /** The card's centre, in crop pixels - the point the two indices mirror through. */
  readonly centre: { readonly x: number; readonly y: number };
  readonly primary: readonly BlobBox[];
  readonly secondary: readonly BlobBox[];
  /** Overlap (IoU) of the primary index with the secondary index reflected through the centre (1 when no secondary is visible). */
  readonly symmetry: number;
  readonly rankBox: BlobBox | null;
  readonly suitBox: BlobBox | null;
  /** Ink coverage 0..1 (paper level to darkest ink), 0 outside the shrunken face. */
  readonly coverage: Float32Array;
  /** The thresholded ink mask the blobs came from. */
  readonly mask: Uint8Array;
  /** Barcode-bar pixels (1): neither ink nor paper, left out of both coverage and the mask. */
  readonly hidden: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** The crop everything above refers to: the input, rotated upright when the card was tilted. */
  readonly working: RawCrop;
  /** Radians the card was rotated by to make it upright (0 when it already was). */
  readonly rotation: number;
  /** The point it was rotated about, in the original crop's coordinates. */
  readonly rotationCentre: { readonly x: number; readonly y: number };
}

function failed(partial: Partial<StackedAnalysis> & { failure: string; width: number; height: number; working: RawCrop }): StackedAnalysis {
  return {
    rotation: 0,
    rotationCentre: { x: 0, y: 0 },
    present: false,
    face: null,
    centre: { x: partial.width / 2, y: partial.height / 2 },
    primary: [],
    secondary: [],
    symmetry: 0,
    rankBox: null,
    suitBox: null,
    coverage: new Float32Array(0),
    mask: new Uint8Array(0),
    hidden: new Uint8Array(0),
    ...partial,
  };
}

/**
 * Isolates the primary (upper-left) index of a crop and splits it into a rank
 * box and a pip box. Exported so tests - and diagnostics - can see exactly
 * what was kept and what was excluded.
 *
 * A tilted card is rotated upright first. `deskew: false` skips that, which is
 * only for comparing a read with and without it (a diagnostic and a test).
 */
export function analyzeStackedIndex(crop: RawCrop, options: { deskew?: boolean } = {}): StackedAnalysis {
  const original = findFace(crop);
  const angle = original ? estimateTilt(original, crop.width) : 0;
  if (options.deskew !== false && original && Math.abs(angle) >= MIN_DESKEW && Math.abs(angle) <= MAX_DESKEW) {
    const about = centreOf(original.bounds);
    const a = analyzeUpright(rotateCrop(crop, angle, about));
    return { ...a, rotation: angle, rotationCentre: about };
  }
  return analyzeUpright(crop);
}

function analyzeUpright(crop: RawCrop): StackedAnalysis {
  const { width, height } = crop;
  const face = findFace(crop);
  if (!face) return failed({ failure: "no white card face found in the crop", width, height, working: crop });

  const bounds = face.bounds;
  const faceW = bounds.right - bounds.left + 1;
  const faceH = bounds.bottom - bounds.top + 1;
  const centre = { x: (bounds.left + bounds.right + 1) / 2, y: (bounds.top + bounds.bottom + 1) / 2 };
  const base = { width, height, face: bounds, centre, present: true, working: crop, rotation: 0, rotationCentre: centre };

  const inset = Math.max(2, Math.round(Math.min(faceW, faceH) * FACE_INSET_SHARE));
  const zone = erode(face.mask, width, height, inset);
  const lum = luminanceOf(crop);
  const level = otsu(lum, zone);
  if (!level) return failed({ ...base, failure: "no card interior to read" });
  const paper = level.high;
  const ink = darkestInk(lum, zone);
  if (paper - ink < MIN_INK_CONTRAST) {
    return failed({ ...base, failure: "not enough contrast between the card and its ink" });
  }
  const cut = ink + INK_CUT * (paper - ink);

  const hidden = findBarPixels(lum, zone, width, height, paper, ink, Math.max(5, Math.round(BAR_MIN_RUN_SHARE * faceW)));
  const coverage = new Float32Array(width * height);
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) {
    if (!zone[i] || hidden[i]) continue;
    coverage[i] = Math.max(0, Math.min(1, (paper - lum[i]) / (paper - ink)));
    if (lum[i] < cut) mask[i] = 1;
  }

  const minPixels = Math.max(MIN_BLOB_PIXELS, Math.round(face.area * MIN_BLOB_AREA_SHARE));
  const blobMask = bridgeBars(mask, hidden, width, height, Math.max(2, Math.round(BRIDGE_MAX_GAP_SHARE * faceH)));
  // Blobs removed because they look like a bar or are too big to be a glyph. They are remembered:
  // a removed blob that sits right against the index may be part of it (see the guard below).
  const dropped: BlobBox[] = [];
  const blobs = findInkBlobs(blobMask, width, height).filter((b) => {
    if (b.pixels < minPixels) return false;
    const w = boxWidth(b);
    const h = boxHeight(b);
    const barLike = w > BAR_ASPECT * h && h < BAR_MAX_HEIGHT_SHARE * faceH;
    const tooBig = w > MAX_GLYPH_WIDTH_SHARE * faceW || h > MAX_GLYPH_HEIGHT_SHARE * faceH;
    if (barLike || tooBig) {
      dropped.push(b);
      return false;
    }
    return true;
  });

  const slack = CENTRE_SLACK_SHARE * faceH;
  const primary = blobs.filter((b) => centreX(b) < centre.x && centreY(b) < centre.y + slack);
  const secondary = blobs.filter((b) => centreX(b) > centre.x && centreY(b) > centre.y - slack);

  // 180-degree point symmetry, judged on the whole index rather than blob by blob: a bar can
  // cut the two pips differently, so their individual blobs need not match, but the boxes
  // around the whole primary index and around the whole secondary index still must.
  let symmetry = 1;
  if (primary.length > 0 && secondary.length > 0) {
    const p = union(primary);
    const q = union(secondary);
    // The secondary box reflected through the card centre.
    const mirroredQ = {
      left: 2 * centre.x - (q.right + 1),
      right: 2 * centre.x - q.left - 1,
      top: 2 * centre.y - (q.bottom + 1),
      bottom: 2 * centre.y - q.top - 1,
    };
    const ix = Math.min(p.right, mirroredQ.right) - Math.max(p.left, mirroredQ.left) + 1;
    const iy = Math.min(p.bottom, mirroredQ.bottom) - Math.max(p.top, mirroredQ.top) + 1;
    const inter = Math.max(0, ix) * Math.max(0, iy);
    const areaP = boxWidth(p) * boxHeight(p);
    const areaQ = (mirroredQ.right - mirroredQ.left + 1) * (mirroredQ.bottom - mirroredQ.top + 1);
    symmetry = inter / (areaP + areaQ - inter);
  }
  const shared = { ...base, coverage, mask, hidden, primary, secondary, symmetry };

  if (primary.length === 0) return failed({ ...shared, failure: "no ink in the upper-left index position" });
  if (secondary.length > 0 && symmetry < MIN_SYMMETRY) {
    return failed({ ...shared, failure: "the upper-left index has no matching mirrored index - not a stacked-index card" });
  }

  // Split the primary index along y: pip is the lowest cluster, the rank is the cluster above it.
  const gap = Math.max(1, Math.round(CLUSTER_GAP_SHARE * faceH));
  const ordered = [...primary].sort((a, b) => a.top - b.top);
  const clusters: BlobBox[][] = [[ordered[0]]];
  let clusterBottom = ordered[0].bottom;
  for (const b of ordered.slice(1)) {
    if (b.top - clusterBottom - 1 > gap) {
      clusters.push([b]);
      clusterBottom = b.bottom;
    } else {
      clusters[clusters.length - 1].push(b);
      clusterBottom = Math.max(clusterBottom, b.bottom);
    }
  }
  if (clusters.length < 2) return failed({ ...shared, failure: "the upper-left index has no separate rank and suit (one ink cluster)" });
  if (clusters.length > 2) return failed({ ...shared, failure: `ambiguous upper-left index structure (${clusters.length} ink clusters)` });

  const rankBox = union(clusters[0]);
  const suitBox = union(clusters[1]);

  // Fail safe: ink that was left out of the index but sits right beside it - a mark thrown out as a
  // bar or as too big a glyph (the top of a heart, whose limit shrinks with a face that a neighbour
  // has cut in half), or a glyph on the far side of the card centre (the "0" of a "10", when that
  // same cut drags the centre leftwards) - means the index may be incomplete. Reading the rest of it would be reading a different, smaller symbol,
  // so the card is not read at all.
  const indexBox = union([rankBox, suitBox]);
  const reach = Math.max(gap, Math.round(EXCLUDED_REACH_SHARE * Math.max(boxHeight(rankBox), boxHeight(suitBox))));
  const claimed = new Set<BlobBox>([...primary, ...secondary]);
  const excluded = [...dropped, ...blobs.filter((b) => !claimed.has(b))];
  const besideIndex = excluded.find(
    (m) => m.right >= indexBox.left - reach && m.left <= indexBox.right + reach && m.bottom >= indexBox.top - reach && m.top <= indexBox.bottom + reach,
  );
  if (besideIndex) {
    return failed({ ...shared, rankBox, suitBox, failure: "ink left out of the upper-left index lies right beside it - the index may be incomplete" });
  }

  const pipAspect = boxWidth(suitBox) / boxHeight(suitBox);
  if (pipAspect < PIP_ASPECT[0] || pipAspect > PIP_ASPECT[1] || boxWidth(suitBox) > MAX_GLYPH_WIDTH_SHARE * faceW) {
    return failed({ ...shared, rankBox, suitBox, failure: "the lower part of the upper-left index is not pip-shaped" });
  }
  if (boxWidth(rankBox) / boxHeight(rankBox) > RANK_MAX_ASPECT) {
    return failed({ ...shared, rankBox, suitBox, failure: "the upper part of the upper-left index is not rank-shaped" });
  }
  if (Math.min(boxHeight(rankBox), boxHeight(suitBox), boxWidth(suitBox)) < MIN_GLYPH_PIXELS) {
    return failed({ ...shared, rankBox, suitBox, failure: "the index glyphs are too small to read" });
  }
  return { ...shared, failure: null, rankBox, suitBox };
}

// ---- glyph fitting (shared with the template builder) ----------------------------------------------------

interface SubBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/**
 * The glyph's extent in continuous pixel-edge coordinates, from its ink
 * coverage: the first/last row and column that are inked, each pulled in by
 * how far from fully inked its strongest pixel is. An integer, thresholded box
 * would be wrong by up to a pixel per side - 8% of a 12px glyph - and wrong in
 * a different direction from a high-resolution template's, which is the one
 * thing that would make correct cards correlate worse than they should.
 */
export function coverageBox(cov: Float32Array, width: number, height: number, region?: { left: number; top: number; right: number; bottom: number }): SubBox | null {
  const x0 = Math.max(0, region ? region.left : 0);
  const y0 = Math.max(0, region ? region.top : 0);
  const x1 = Math.min(width - 1, region ? region.right : width - 1);
  const y1 = Math.min(height - 1, region ? region.bottom : height - 1);
  let peak = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) peak = Math.max(peak, cov[y * width + x]);
  if (peak <= 0) return null;
  const colMax = new Float32Array(x1 - x0 + 1);
  const rowMax = new Float32Array(y1 - y0 + 1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const v = cov[y * width + x] / peak;
      if (v > colMax[x - x0]) colMax[x - x0] = v;
      if (v > rowMax[y - y0]) rowMax[y - y0] = v;
    }
  }
  const FAINT = 0.12;
  const edges = (m: Float32Array, origin: number): [number, number] | null => {
    let first = -1;
    let last = -1;
    for (let i = 0; i < m.length; i++) {
      if (m[i] >= FAINT) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) return null;
    return [origin + first + (1 - Math.min(1, m[first])), origin + last + Math.min(1, m[last])];
  };
  const xs = edges(colMax, x0);
  const ys = edges(rowMax, y0);
  if (!xs || !ys || xs[1] - xs[0] <= 0 || ys[1] - ys[0] <= 0) return null;
  return { left: xs[0], right: xs[1], top: ys[0], bottom: ys[1] };
}

/** Area-averaged fit of the coverage inside `box` into the GLYPH_WIDTH x GLYPH_HEIGHT grid, aspect kept, centred on 0. */
export function fitCoverageGlyph(cov: Float32Array, width: number, height: number, box: SubBox): Glyph {
  const srcW = box.right - box.left;
  const srcH = box.bottom - box.top;
  const grid = new Float32Array(GLYPH_WIDTH * GLYPH_HEIGHT);
  const scale = Math.min(GLYPH_WIDTH / srcW, GLYPH_HEIGHT / srcH);
  const offX = (GLYPH_WIDTH - srcW * scale) / 2;
  const offY = (GLYPH_HEIGHT - srcH * scale) / 2;
  const cell = 1 / scale; // a target pixel's side, in source pixels
  for (let ty = 0; ty < GLYPH_HEIGHT; ty++) {
    const sy0 = Math.max(box.top, box.top + (ty - offY) / scale);
    const sy1 = Math.min(box.bottom, box.top + (ty + 1 - offY) / scale);
    if (sy1 <= sy0) continue;
    for (let tx = 0; tx < GLYPH_WIDTH; tx++) {
      const sx0 = Math.max(box.left, box.left + (tx - offX) / scale);
      const sx1 = Math.min(box.right, box.left + (tx + 1 - offX) / scale);
      if (sx1 <= sx0) continue;
      let sum = 0;
      for (let sy = Math.floor(sy0); sy < sy1; sy++) {
        if (sy < 0 || sy >= height) continue;
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        for (let sx = Math.floor(sx0); sx < sx1; sx++) {
          if (sx < 0 || sx >= width) continue;
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          sum += cov[sy * width + sx] * wx * wy;
        }
      }
      grid[ty * GLYPH_WIDTH + tx] = Math.min(1, sum / (cell * cell));
    }
  }
  return { grid };
}

/** A glyph from a full coverage image, boxed by its own ink - how templates are made. */
export function glyphFromCoverage(cov: Float32Array, width: number, height: number): Glyph | null {
  const box = coverageBox(cov, width, height);
  return box ? fitCoverageGlyph(cov, width, height, box) : null;
}

// ---- structural suit check ------------------------------------------------------------------------------

export interface SuitStructure {
  /** The suit the silhouette's shape points to, or null when it is not decisive. */
  readonly suit: string | null;
  readonly notch: number;
  readonly topWidth: number;
  readonly midWidth: number;
  readonly bottomWidth: number;
}

/**
 * A second opinion on the suit from the pip's silhouette alone - no templates:
 * a heart has a notch in the middle of its top and a diamond or spade has a
 * point there; a spade tapers to a point at the top where a club has a round
 * lobe. It abstains (null) unless the shape is clear. Used only to VETO a suit
 * the correlation picked, never to confirm or promote one: a wrong structural
 * verdict can therefore cost a reading but never create a wrong confident one.
 */
export function classifySuitStructure(grid: Float32Array, red: boolean): SuitStructure {
  const INK = 0.5;
  let x0 = GLYPH_WIDTH;
  let x1 = -1;
  let y0 = GLYPH_HEIGHT;
  let y1 = -1;
  for (let y = 0; y < GLYPH_HEIGHT; y++) {
    for (let x = 0; x < GLYPH_WIDTH; x++) {
      if (grid[y * GLYPH_WIDTH + x] >= INK) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const abstain: SuitStructure = { suit: null, notch: 0, topWidth: 0, midWidth: 0, bottomWidth: 0 };
  if (x1 < 0) return abstain;
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  if (w < 8 || h < 8) return abstain;

  const rowAt = (v: number) => Math.min(y1, Math.max(y0, Math.round(y0 + v * (h - 1))));
  const widthAt = (v: number) => {
    const y = rowAt(v);
    let first = -1;
    let last = -1;
    for (let x = x0; x <= x1; x++) {
      if (grid[y * GLYPH_WIDTH + x] >= INK) {
        if (first < 0) first = x;
        last = x;
      }
    }
    return first < 0 ? 0 : (last - first + 1) / w;
  };
  const firstInkRow = (u0: number, u1: number) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0 + Math.floor(u0 * (w - 1)); x <= x0 + Math.ceil(u1 * (w - 1)); x++) {
        if (grid[y * GLYPH_WIDTH + x] >= INK) return (y - y0) / (h - 1);
      }
    }
    return 1;
  };
  const centreTop = firstInkRow(0.42, 0.58);
  const sideTop = Math.min(firstInkRow(0.1, 0.35), firstInkRow(0.65, 0.9));
  const notch = centreTop - sideTop;
  const topWidth = widthAt(0.12);
  const midWidth = widthAt(0.6);
  const bottomWidth = widthAt(0.95);
  const out = (suit: string | null): SuitStructure => ({ suit, notch, topWidth, midWidth, bottomWidth });

  // The width of the silhouette just below its top edge tells all four apart: a heart's
  // two lobes span nearly the full width, a club's single lobe about half, a diamond's or
  // spade's point very little.
  if (red) {
    if (topWidth >= 0.7 && notch >= 0.02 && bottomWidth < 0.3) return out("H");
    if (topWidth < 0.35 && notch <= 0.03 && bottomWidth < 0.3) return out("D");
    return out(null);
  }
  if (topWidth < 0.35 && notch <= 0.03) return out("S");
  if (topWidth >= 0.36 && topWidth <= 0.62 && midWidth >= 0.75) return out("C");
  return out(null);
}

/**
 * Whether the silhouette is not inconsistent with `suit`. Looser than
 * classifySuitStructure (which must be decisive): a point at the top rules out a
 * heart and a wide double-lobed top rules out a diamond or spade, even when the
 * shape is too damaged (a bar fused to it, JPEG ringing) to name the suit.
 * Used only to veto.
 */
export function suitIsStructurallyPlausible(grid: Float32Array, red: boolean, suit: string): boolean {
  const s = classifySuitStructure(grid, red);
  if (s.topWidth === 0) return true; // nothing measurable: no opinion
  if (s.suit !== null) return s.suit === suit;
  if (suit === "D" || suit === "S") return s.topWidth < 0.5; // a point at the top
  if (suit === "H") return s.topWidth >= 0.6; // two lobes spanning the width
  if (suit === "C") return s.topWidth >= 0.3 && s.topWidth <= 0.75; // one lobe
  return true;
}

// ---- recognition ------------------------------------------------------------------------------------------

/** Normalised cross-correlation over the cells that are known (hidden <= 0.5), so a bar across a glyph costs it nothing. */
function maskedCorrelation(glyph: Float32Array, template: Float32Array, hiddenGrid: Float32Array): number {
  let n = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < glyph.length; i++) {
    if (hiddenGrid[i] > 0.5) continue;
    n++;
    ma += glyph[i];
    mb += template[i];
  }
  if (n < 16) return 0;
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < glyph.length; i++) {
    if (hiddenGrid[i] > 0.5) continue;
    const x = glyph[i] - ma;
    const y = template[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  const denom = Math.sqrt(da * db);
  return denom < 1e-6 ? 0 : num / denom;
}

interface LabelScores {
  readonly key: string;
  /** Masked correlation with each of the label's variants, in variant order. */
  readonly perVariant: readonly number[];
  readonly best: number;
}

function scoreLabel(glyph: Float32Array, key: string, variants: readonly Glyph[] | undefined, hiddenGrid: Float32Array): LabelScores {
  const perVariant = (variants ?? []).map((v) => maskedCorrelation(glyph, v.grid, hiddenGrid));
  return { key, perVariant, best: perVariant.length > 0 ? Math.max(...perVariant) : -1 };
}

/**
 * The winning label, its score, and how far it beat the runner-up.
 *
 * The margin is taken at the SAME variant for both: the winner's best score
 * minus the runner-up's score with the template variant that won (same size and
 * sub-pixel offset). Comparing each label's best-of-N against the other's
 * best-of-N would let the runner-up pick whichever of its N variants happens to
 * resemble this capture most, which shrinks every margin by selection alone -
 * and for look-alike pips (spade/club) is most of the gap. Under identical
 * rendering assumptions the two labels are compared like for like. (A runner-up
 * with fewer variants falls back to its own best.)
 */
function winnerAndMargin(scores: readonly LabelScores[]): { key: string; score: number; margin: number } {
  const sorted = [...scores].sort((a, b) => b.best - a.best);
  const winner = sorted[0];
  if (sorted.length < 2) return { key: winner.key, score: winner.best, margin: winner.best };
  const runner = sorted[1];
  const at = winner.perVariant.indexOf(winner.best);
  const runnerScore = at >= 0 && at < runner.perVariant.length ? runner.perVariant[at] : runner.best;
  return { key: winner.key, score: winner.best, margin: winner.best - runnerScore };
}

const NOT_PRESENT: CardRecognitionResult = { present: false, rank: null, suit: null, card: null, confidence: 0, confident: false };

function inkIsRedIn(crop: RawCrop, cov: Float32Array, box: BlobBox): boolean {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = box.top; y <= box.bottom; y++) {
    for (let x = box.left; x <= box.right; x++) {
      const i = y * crop.width + x;
      if (cov[i] < 0.5) continue;
      const p = i * 4;
      r += crop.data[p];
      g += crop.data[p + 1];
      b += crop.data[p + 2];
      n++;
    }
  }
  if (n === 0) return false;
  return r / n > g / n + 30 && r / n > b / n + 30;
}

/**
 * Suit symbols are left-right symmetric, so a part of a pip hidden under a barcode
 * bar can be filled in from its mirror image. The axis comes from the rows the bars
 * do not touch (their centre is exact), falling back to the box centre.
 * Returns the completed coverage and which hidden pixels are STILL unknown.
 */
function completeBySymmetry(
  cov: Float32Array,
  hidden: Uint8Array,
  width: number,
  height: number,
  box: BlobBox,
): { coverage: Float32Array; unknown: Uint8Array } {
  const margin = Math.ceil((box.right - box.left + 1) / 2);
  const x0 = Math.max(0, box.left - margin);
  const x1 = Math.min(width - 1, box.right + margin);
  let peak = 0;
  for (let y = box.top; y <= box.bottom; y++) for (let x = x0; x <= x1; x++) peak = Math.max(peak, cov[y * width + x]);
  const centres: number[] = [];
  for (let y = box.top; y <= box.bottom; y++) {
    let clean = true;
    let first = -1;
    let last = -1;
    for (let x = x0; x <= x1; x++) {
      if (hidden[y * width + x]) clean = false;
      if (cov[y * width + x] >= 0.35 * peak) {
        if (first < 0) first = x;
        last = x;
      }
    }
    if (clean && first >= 0) centres.push((first + last + 1) / 2);
  }
  centres.sort((a, b) => a - b);
  const axis = centres.length >= 3 ? centres[Math.floor(centres.length / 2)] : (box.left + box.right + 1) / 2;

  const coverage = Float32Array.from(cov);
  const unknown = new Uint8Array(hidden.length);
  for (let y = box.top; y <= box.bottom; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (!hidden[i]) continue;
      const mx = Math.round(2 * axis - x - 1);
      if (mx >= x0 && mx <= x1 && !hidden[y * width + mx]) coverage[i] = cov[y * width + mx];
      else unknown[i] = 1;
    }
  }
  return { coverage, unknown };
}

/** `cov` restricted to the pixels of `box` within one pixel of an ink-mask pixel. */
function gateToInk(cov: Float32Array, mask: Uint8Array, width: number, height: number, box: BlobBox): Float32Array {
  const out = new Float32Array(cov.length);
  for (let y = box.top; y <= box.bottom; y++) {
    for (let x = box.left; x <= box.right; x++) {
      let near = false;
      for (let dy = -1; dy <= 1 && !near; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && xx < width && yy >= 0 && yy < height && mask[yy * width + xx]) {
            near = true;
            break;
          }
        }
      }
      if (near) out[y * width + x] = cov[y * width + x];
    }
  }
  return out;
}


export interface StackedGlyphs {
  readonly analysis: StackedAnalysis;
  readonly rankGlyph: Glyph;
  readonly suitGlyph: Glyph;
  /** Cells of each glyph grid a barcode bar still hides after symmetry completion (>0.5 = hidden). */
  readonly rankHidden: Float32Array;
  readonly suitHidden: Float32Array;
  readonly red: boolean;
}

/** The fitted rank and pip glyphs of a crop's primary index, or why there are none. */
export function extractStackedGlyphs(crop: RawCrop, options: { deskew?: boolean } = {}): StackedGlyphs | { failure: string; present: boolean } {
  const a = analyzeStackedIndex(crop, options);
  if (a.failure !== null || !a.rankBox || !a.suitBox) return { failure: a.failure ?? "no index found", present: a.present };

  // Only the glyph's own ink (and its anti-aliased rim) is fitted: a barcode bar
  // lying across the pip is grey, not ink, and must not be drawn into the pip.
  const rankCov = gateToInk(a.coverage, a.mask, a.width, a.height, a.rankBox);
  const suitGated = gateToInk(a.coverage, a.mask, a.width, a.height, a.suitBox);
  // The pip is symmetric: what a bar hides of it is restored from its mirror half.
  const suitDone = completeBySymmetry(suitGated, a.hidden, a.width, a.height, a.suitBox);
  const suitCov = suitDone.coverage;
  const reach = Math.ceil((a.suitBox.right - a.suitBox.left + 1) / 2);
  const suitRegion = { left: a.suitBox.left - reach, right: a.suitBox.right + reach, top: a.suitBox.top, bottom: a.suitBox.bottom };
  const rankSub = coverageBox(rankCov, a.width, a.height, a.rankBox);
  const suitSub = coverageBox(suitCov, a.width, a.height, suitRegion);
  if (!rankSub || !suitSub) return { failure: "no ink coverage in the index regions", present: true };
  const rankGlyph = fitCoverageGlyph(rankCov, a.width, a.height, rankSub);
  const suitGlyph = fitCoverageGlyph(suitCov, a.width, a.height, suitSub);
  const rankHidden = fitCoverageGlyph(Float32Array.from(a.hidden), a.width, a.height, rankSub).grid;
  const suitHidden = fitCoverageGlyph(Float32Array.from(suitDone.unknown), a.width, a.height, suitSub).grid;
  const hiddenShare = (hiddenGrid: Float32Array, glyph: Float32Array) => {
    let inside = 0;
    let hid = 0;
    for (let i = 0; i < glyph.length; i++) {
      if (glyph[i] > 0.1 || hiddenGrid[i] > 0.1) inside++;
      if (hiddenGrid[i] > 0.5) hid++;
    }
    return inside === 0 ? 0 : hid / inside;
  };
  if (Math.max(hiddenShare(rankHidden, rankGlyph.grid), hiddenShare(suitHidden, suitGlyph.grid)) > MAX_HIDDEN_SHARE) {
    return { failure: "too much of the index is hidden under a barcode bar", present: true };
  }
  return { analysis: a, rankGlyph, suitGlyph, rankHidden, suitHidden, red: inkIsRedIn(a.working, suitCov, a.suitBox) };
}

/**
 * Recognises a stacked-index card from an already-cropped region. Same result
 * shape and the same acceptance gates as cardRecognition.recognizeCard, so the
 * rest of the pipeline cannot tell which recogniser produced a reading.
 */
export function recognizeStackedCard(crop: RawCrop, templates: StackedIndexTemplates, options: { deskew?: boolean } = {}): CardRecognitionResult {
  const g = extractStackedGlyphs(crop, options);
  if ("failure" in g) return { ...NOT_PRESENT, present: g.present, failureReason: g.failure };
  const { analysis: a, rankGlyph, suitGlyph, rankHidden, suitHidden, red } = g;

  const suitCandidates = red ? RED_SUITS : BLACK_SUITS;
  const bestRank = winnerAndMargin(RANKS.map((rank) => scoreLabel(rankGlyph.grid, rank, templates.ranks.get(rank), rankHidden)));
  const bestSuit = winnerAndMargin(suitCandidates.map((suit) => scoreLabel(suitGlyph.grid, suit, templates.suits.get(suit), suitHidden)));
  const confidence = Math.min(bestRank.score, bestSuit.score);

  const shortfalls: string[] = [];
  if (confidence < READABLE) shortfalls.push(`confidence ${confidence.toFixed(3)} below ${READABLE}`);
  if (bestRank.margin < RANK_MARGIN) shortfalls.push(`rank margin ${bestRank.margin.toFixed(3)} below ${RANK_MARGIN}`);
  if (bestSuit.margin < SUIT_MARGIN) shortfalls.push(`suit margin ${bestSuit.margin.toFixed(3)} below ${SUIT_MARGIN}`);

  // The structural check can only veto: a decisive silhouette that points at a different suit.
  if (!suitIsStructurallyPlausible(suitGlyph.grid, red, bestSuit.key)) {
    const verdict = classifySuitStructure(suitGlyph.grid, red).suit;
    shortfalls.push(verdict ? `suit silhouette points to ${verdict}, not ${bestSuit.key}` : `suit silhouette is not consistent with ${bestSuit.key}`);
  }

  return {
    present: true,
    rank: bestRank.key,
    suit: bestSuit.key,
    card: `${bestRank.key}${bestSuit.key}`,
    confidence,
    confident: shortfalls.length === 0,
    rankMargin: bestRank.margin,
    suitMargin: bestSuit.margin,
    rankRoi: boxToOriginal(a.rankBox as BlobBox, a, crop),
    suitRoi: boxToOriginal(a.suitBox as BlobBox, a, crop),
    ...(shortfalls.length > 0 ? { failureReason: shortfalls.join("; ") } : {}),
  };
}
