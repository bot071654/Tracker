/**
 * Rank/suit recognition for the practice page's rendered card text (e.g.
 * "8D", "10H"). A phase downstream of, and deliberately isolated from,
 * tableLayout.ts's region detection - this file never touches a CardRegion's
 * detection, only what a caller crops out of one afterwards.
 *
 * Pure functions only: no OpenCV, no chrome.*, no Canvas/OffscreenCanvas
 * import. Matches tableLayout.ts's own "inject platform specifics at the
 * edge" discipline - this module is unit-testable on plain synthetic pixel
 * data, and template synthesis (which needs a real Canvas 2D text renderer)
 * lives in cardTemplates.ts instead, producing a CardTemplates value that is
 * passed in here, never built in here.
 *
 * Approach: template matching (normalised cross-correlation), not OCR -
 * mirrors recognition/card_recognizer.py's philosophy one level down (rank
 * and suit scored separately against a small template library, suit
 * candidates narrowed by ink colour first, confidence gated by a margin over
 * the runner-up rather than a raw score alone) but adapted for what this
 * page actually renders. A real playing card's corner index has an
 * ambiguous rank/suit split (a photographed "10" can look like a side-by-
 * side or stacked pair, sometimes touching its pip) - recognition/
 * card_detector.py exists mostly to resolve that ambiguity. This page has
 * none of it: a card is one line of plain CSS text, so the suit is always
 * the LAST connected ink blob and the rank is everything before it, with no
 * candidate splits to try.
 *
 * That rule was checked against the page's actual rendering (Chrome/
 * system-ui on the dev machine) before being chosen over the more obvious
 * "split at the biggest horizontal gap": rendering "10H" via the same
 * font/weight/size the page uses produces three separate ink blobs ("1",
 * "0", "H") where the gap between "1" and "0" (a side-bearing artefact of
 * the "1" glyph) is LARGER than the gap between "0" and the suit letter.
 * Splitting at the biggest gap would cut "10H" into "1" / "0H" - wrong.
 * Taking the last blob as the suit and everything before it as one rank
 * region (never split further) is correct regardless of gap size, and is
 * also why this module never needs to separate "1" from "0" - the whole
 * rank substring is matched as a single glyph against synthesised
 * whole-substring rank templates ("10", not "1" then "0").
 */

import { RANK_MARGIN, SUIT_MARGIN, READABLE } from "../../core/cards";

export const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"] as const;
export const SUITS = ["C", "D", "H", "S"] as const;
export const RED_SUITS: readonly string[] = ["H", "D"];
export const BLACK_SUITS: readonly string[] = ["C", "S"];

// Every extracted or synthesised glyph is letterboxed into this fixed grid
// before matching - what makes matching scale-invariant (a hi-DPI capture's
// much-larger-in-pixels crop matches the same templates as a 1x capture's
// smaller one). Mirrors card_detector.py's fit_glyph/RANK_SIZE, sized down
// since this page's card text is much smaller than a photographed card's
// printed index.
export const GLYPH_WIDTH = 32;
export const GLYPH_HEIGHT = 44;

export interface Glyph {
  /** GLYPH_WIDTH*GLYPH_HEIGHT ink-intensity values, row-major, 0 (background) - 1 (ink). */
  readonly grid: Float32Array;
}

export interface CardTemplates {
  readonly ranks: ReadonlyMap<string, Glyph>;
  readonly suits: ReadonlyMap<string, Glyph>;
}

/** A tightly-packed RGBA crop - like ImageData, but not required to be a real DOM ImageData instance. */
export interface RawCrop {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

/** A glyph region in CROP pixel coordinates (origin = the crop's top-left). */
export interface RecognitionRoi {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface CardRecognitionResult {
  readonly present: boolean;
  readonly rank: string | null;
  readonly suit: string | null;
  readonly card: string | null;
  readonly confidence: number;
  readonly confident: boolean;
  readonly rankMargin?: number;
  readonly suitMargin?: number;
  /** Where the rank glyph(s) were found inside the crop. Diagnostic output only. */
  readonly rankRoi?: RecognitionRoi;
  /** Where the suit glyph was found inside the crop. Diagnostic output only. */
  readonly suitRoi?: RecognitionRoi;
  /** Why no card was read, or why a best guess was not accepted. Diagnostic output only. */
  readonly failureReason?: string;
}

function toRoi(box: BlobBox): RecognitionRoi {
  return { left: box.left, top: box.top, width: box.right - box.left + 1, height: box.bottom - box.top + 1 };
}

// Below this luminance a pixel counts as ink (dark or red text) rather than
// the card's light background. The practice page's card background is
// #fdfdfd (luminance ~253); its text colours are #111 (~17) and #b40000
// (~54) - a wide, deliberately generous margin sits between them.
const INK_LUMINANCE_MAX = 190;

// Ink blobs smaller than this many pixels are anti-aliasing specks or
// crop-edge noise, not glyphs.
const MIN_BLOB_PIXELS = 3;

function luminance(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** Per-pixel ink/not-ink mask for a crop, row-major, same size as the crop. */
export function inkMask(crop: RawCrop): Uint8Array {
  const { data, width, height } = crop;
  const mask = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
    mask[i] = luminance(data[p], data[p + 1], data[p + 2]) < INK_LUMINANCE_MAX ? 1 : 0;
  }
  return mask;
}

export interface BlobBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  pixels: number;
}

/**
 * 4-connected ink blobs in a mask, left to right. Plain array-backed flood
 * fill rather than a union-find structure - crops here are small (a card
 * slot, not a full screen), so this is fast without the extra machinery.
 */
export function findInkBlobs(mask: Uint8Array, width: number, height: number): BlobBox[] {
  const seen = new Uint8Array(mask.length);
  const blobs: BlobBox[] = [];
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    let left = start % width;
    let right = left;
    let top = Math.floor(start / width);
    let bottom = top;
    let pixels = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length > 0) {
      const idx = stack.pop() as number;
      const x = idx % width;
      const y = Math.floor(idx / width);
      pixels++;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      if (x > 0 && mask[idx - 1] && !seen[idx - 1]) {
        seen[idx - 1] = 1;
        stack.push(idx - 1);
      }
      if (x < width - 1 && mask[idx + 1] && !seen[idx + 1]) {
        seen[idx + 1] = 1;
        stack.push(idx + 1);
      }
      if (idx - width >= 0 && mask[idx - width] && !seen[idx - width]) {
        seen[idx - width] = 1;
        stack.push(idx - width);
      }
      if (idx + width < mask.length && mask[idx + width] && !seen[idx + width]) {
        seen[idx + width] = 1;
        stack.push(idx + width);
      }
    }
    if (pixels >= MIN_BLOB_PIXELS) blobs.push({ left, top, right, bottom, pixels });
  }
  return blobs.sort((a, b) => a.left - b.left);
}

export function unionBox(boxes: readonly BlobBox[]): BlobBox {
  return {
    left: Math.min(...boxes.map((b) => b.left)),
    top: Math.min(...boxes.map((b) => b.top)),
    right: Math.max(...boxes.map((b) => b.right)),
    bottom: Math.max(...boxes.map((b) => b.bottom)),
    pixels: boxes.reduce((sum, b) => sum + b.pixels, 0),
  };
}

/** Scale a masked region into GLYPH_WIDTH x GLYPH_HEIGHT, aspect preserved, centred on 0. */
export function letterboxGlyph(mask: Uint8Array, width: number, box: BlobBox): Glyph {
  const srcW = box.right - box.left + 1;
  const srcH = box.bottom - box.top + 1;
  const grid = new Float32Array(GLYPH_WIDTH * GLYPH_HEIGHT);
  if (srcW <= 0 || srcH <= 0) return { grid };
  const scale = Math.min(GLYPH_WIDTH / srcW, GLYPH_HEIGHT / srcH);
  const newW = Math.max(1, Math.min(GLYPH_WIDTH, Math.round(srcW * scale)));
  const newH = Math.max(1, Math.min(GLYPH_HEIGHT, Math.round(srcH * scale)));
  const offX = Math.floor((GLYPH_WIDTH - newW) / 2);
  const offY = Math.floor((GLYPH_HEIGHT - newH) / 2);
  // Nearest-neighbour sampling: these glyphs are tiny and already
  // anti-aliased by the original render, so a cheap resample is sharp
  // enough for correlation matching without a filtering pass.
  for (let y = 0; y < newH; y++) {
    const sy = box.top + Math.min(srcH - 1, Math.floor(y / scale));
    for (let x = 0; x < newW; x++) {
      const sx = box.left + Math.min(srcW - 1, Math.floor(x / scale));
      grid[(offY + y) * GLYPH_WIDTH + (offX + x)] = mask[sy * width + sx];
    }
  }
  return { grid };
}

/** Whether the ink inside `box` reads as red (hearts/diamonds) rather than black (clubs/spades). */
export function inkIsRed(crop: RawCrop, mask: Uint8Array, box: BlobBox): boolean {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = box.top; y <= box.bottom; y++) {
    for (let x = box.left; x <= box.right; x++) {
      const i = y * crop.width + x;
      if (!mask[i]) continue;
      const p = i * 4;
      r += crop.data[p];
      g += crop.data[p + 1];
      b += crop.data[p + 2];
      n++;
    }
  }
  if (n === 0) return false;
  r /= n;
  g /= n;
  b /= n;
  return r > g + 30 && r > b + 30;
}

/** Normalised cross-correlation (like cv2.matchTemplate's TM_CCOEFF_NORMED), -1..1. */
export function normalizedCrossCorrelation(a: Float32Array, b: Float32Array): number {
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < a.length; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= a.length;
  meanB /= b.length;
  let num = 0;
  let denomA = 0;
  let denomB = 0;
  for (let i = 0; i < a.length; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denomA += da * da;
    denomB += db * db;
  }
  const denom = Math.sqrt(denomA * denomB);
  if (denom < 1e-6) return 0; // one side is blank - no meaningful correlation to report
  return num / denom;
}

interface ScoredCandidate {
  key: string;
  score: number;
}

/** Highest-scoring candidate and how far it beat the runner-up (0 if there was none to beat). */
function bestAndMargin(scores: readonly ScoredCandidate[]): { best: ScoredCandidate; margin: number } {
  const sorted = [...scores].sort((a, b) => b.score - a.score);
  const best = sorted[0];
  const margin = sorted.length > 1 ? best.score - sorted[1].score : best.score;
  return { best, margin };
}

const NOT_PRESENT: CardRecognitionResult = {
  present: false,
  rank: null,
  suit: null,
  card: null,
  confidence: 0,
  confident: false,
};

/**
 * Whether a blob's bounding box touches all four edges of the crop - never
 * true for a real rank or suit glyph (always a small, centred mark well
 * inside the card's face), but true for the edge/corner anti-aliasing ring
 * a real chrome.tabs.captureVisibleTab() PNG produces where the card's
 * rendered face (border-radius, and the boundary against the darker table
 * felt) meets the crop boundary. Confirmed by forensic capture: every real
 * captured slot showed exactly 3 ink blobs where a synthetic/canvas-
 * rendered crop of the same card showed 2, with the extra blob's own
 * bounding box landing at precisely {0,0,width-1,height-1} regardless of
 * which rank was actually printed - while the unaffected suit blob (never
 * touching an edge) matched correctly with a strong margin on every slot.
 * Left unfiltered, this artifact was the leftmost blob by construction, so
 * the existing "last blob is the suit, everything before it is the rank"
 * grouping swept it into the rank union, whose bounding box it then
 * dominated completely.
 */
function touchesAllFourEdges(box: BlobBox, cropWidth: number, cropHeight: number): boolean {
  return box.left === 0 && box.top === 0 && box.right === cropWidth - 1 && box.bottom === cropHeight - 1;
}

/**
 * Recognises a card from an already-cropped region (see cardTemplates.ts /
 * visualPracticeAdapter.ts for how the crop and templates are produced).
 * Never invents a card when the ink can't be split into a rank part and a
 * suit part: with fewer than 2 ink blobs, `card` stays null - present-but-
 * unreadable, not a guess.
 */
export function recognizeCard(crop: RawCrop, templates: CardTemplates): CardRecognitionResult {
  const mask = inkMask(crop);
  const rawBlobs = findInkBlobs(mask, crop.width, crop.height);
  const blobs = rawBlobs.filter((blob) => !touchesAllFourEdges(blob, crop.width, crop.height));
  if (blobs.length === 0) {
    const failureReason =
      rawBlobs.length === 0
        ? "no ink found in the crop"
        : "only a crop-spanning border artefact found - no glyph ink";
    return { ...NOT_PRESENT, failureReason };
  }
  if (blobs.length < 2) {
    return {
      ...NOT_PRESENT,
      present: true,
      failureReason: "only one ink blob found - cannot split a rank from a suit",
    };
  }

  const suitBox = blobs[blobs.length - 1];
  const rankBox = unionBox(blobs.slice(0, -1));

  const rankGlyph = letterboxGlyph(mask, crop.width, rankBox);
  const suitGlyph = letterboxGlyph(mask, crop.width, suitBox);
  const suitCandidates = inkIsRed(crop, mask, suitBox) ? RED_SUITS : BLACK_SUITS;

  const rankScores: ScoredCandidate[] = RANKS.map((rank) => {
    const template = templates.ranks.get(rank);
    return { key: rank, score: template ? normalizedCrossCorrelation(rankGlyph.grid, template.grid) : -1 };
  });
  const suitScores: ScoredCandidate[] = suitCandidates.map((suit) => {
    const template = templates.suits.get(suit);
    return { key: suit, score: template ? normalizedCrossCorrelation(suitGlyph.grid, template.grid) : -1 };
  });

  const { best: bestRank, margin: rankMargin } = bestAndMargin(rankScores);
  const { best: bestSuit, margin: suitMargin } = bestAndMargin(suitScores);
  const confidence = Math.min(bestRank.score, bestSuit.score);
  const confident = confidence >= READABLE && rankMargin >= RANK_MARGIN && suitMargin >= SUIT_MARGIN;

  // Diagnostic-only: why a best guess was NOT accepted. Derived from the
  // same three comparisons `confident` already makes - no new decision logic.
  const shortfalls: string[] = [];
  if (confidence < READABLE) shortfalls.push(`confidence ${confidence.toFixed(3)} below ${READABLE}`);
  if (rankMargin < RANK_MARGIN) shortfalls.push(`rank margin ${rankMargin.toFixed(3)} below ${RANK_MARGIN}`);
  if (suitMargin < SUIT_MARGIN) shortfalls.push(`suit margin ${suitMargin.toFixed(3)} below ${SUIT_MARGIN}`);

  return {
    present: true,
    rank: bestRank.key,
    suit: bestSuit.key,
    card: `${bestRank.key}${bestSuit.key}`,
    confidence,
    confident,
    rankMargin,
    suitMargin,
    rankRoi: toRoi(rankBox),
    suitRoi: toRoi(suitBox),
    ...(shortfalls.length > 0 ? { failureReason: shortfalls.join("; ") } : {}),
  };
}
