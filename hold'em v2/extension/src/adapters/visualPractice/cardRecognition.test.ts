/**
 * Pure-logic tests for cardRecognition.ts, using hand-built synthetic pixel
 * fixtures rather than real rendered text - this validates the ALGORITHM
 * (blob splitting, letterboxing, correlation matching, margin/confidence
 * gating, negative cases) independent of any particular font. Real-font
 * fidelity (does system-ui's actual "8" look enough like system-ui's actual
 * "8" template to match) was checked separately against the live practice
 * page before this file was written - see cardRecognition.ts's module
 * docstring for the "10H" blob-gap finding that shaped the split rule this
 * suite exercises.
 *
 * Test glyphs: each of the 13 ranks and 4 suits is assigned a distinct
 * "comb" pattern - a full-width baseline (so it is always one connected ink
 * blob, whatever the teeth look like) with 6 teeth above it, each either
 * tall or short per a 6-bit code. A first version of this file used plain
 * filled rectangles of varying width/height fractions instead, which looked
 * more font-like but was wrong: letterboxGlyph is aspect-ratio-preserving,
 * so two rectangles with the same width:height ratio (e.g. a small square
 * and a large square) normalise to the IDENTICAL glyph regardless of how
 * much of their source box they filled - the tests intermittently matched
 * the wrong rank because several shapes collapsed onto each other. A comb's
 * silhouette (which teeth are up) survives normalisation the rectangles'
 * aspect ratio alone did not.
 */

import { describe, expect, it } from "vitest";
import {
  BLACK_SUITS,
  GLYPH_HEIGHT,
  GLYPH_WIDTH,
  RANKS,
  RED_SUITS,
  SUITS,
  findInkBlobs,
  inkMask,
  letterboxGlyph,
  normalizedCrossCorrelation,
  recognizeCard,
  unionBox,
  type CardTemplates,
  type Glyph,
  type RawCrop,
} from "./cardRecognition";

const INK_BLACK: readonly [number, number, number] = [0x11, 0x11, 0x11];
const INK_RED: readonly [number, number, number] = [0xb4, 0x00, 0x00];
const BACKGROUND: readonly [number, number, number] = [0xfd, 0xfd, 0xfd];

function fillRect(
  data: Uint8ClampedArray,
  cropWidth: number,
  rect: { left: number; top: number; width: number; height: number },
  color: readonly [number, number, number],
): void {
  for (let y = rect.top; y < rect.top + rect.height; y++) {
    for (let x = rect.left; x < rect.left + rect.width; x++) {
      const p = (y * cropWidth + x) * 4;
      data[p] = color[0];
      data[p + 1] = color[1];
      data[p + 2] = color[2];
      data[p + 3] = 255;
    }
  }
}

function makeBackgroundCrop(width: number, height: number): RawCrop {
  const data = new Uint8ClampedArray(width * height * 4);
  fillRect(data, width, { left: 0, top: 0, width, height }, BACKGROUND);
  return { data, width, height };
}

// A "comb" code per symbol: 10 bits, each choosing whether that tooth is
// tall or short. Indices are scattered across the 10-bit space (i * 173 +
// 50, mod 1024 - 173 coprime with 1024 spreads consecutive indices apart;
// +50 avoids index 0 landing on code 0, an all-teeth-down pattern that is
// mostly indistinguishable baseline and was, empirically, confusable with
// other sparse patterns).
function bitsForIndex(index: number): boolean[] {
  const code = (index * 173 + 50) % 1024;
  return Array.from({ length: 10 }, (_, bit) => ((code >> bit) & 1) === 1);
}
const RANK_CODES: readonly boolean[][] = RANKS.map((_, i) => bitsForIndex(i));
const SUIT_CODES: readonly boolean[][] = SUITS.map((_, i) => bitsForIndex(i + RANKS.length));

const COMB_TEETH = 10;
const BASELINE_HEIGHT_FRAC = 0.12;

/**
 * A single symbol's ink footprint, as a Glyph (already letterboxed) built
 * directly from its comb code. Crops to the comb's own tight ink bounding
 * box (via the real findInkBlobs/unionBox pipeline) rather than the full
 * nominal canvas - matching how a real crop is normalised in
 * recognizeCard/cardTemplates.ts. Using the full canvas here first produced
 * spurious low-confidence failures for sparse codes: the full canvas's
 * fixed 48:40 aspect ratio does not match a sparse pattern's own tight
 * aspect ratio, so letterboxing the canvas and letterboxing the tight blob
 * scale the same ink differently.
 */
function combGlyph(bits: readonly boolean[]): Glyph {
  const boxW = 48;
  const boxH = 40;
  const mask = new Uint8Array(boxW * boxH);
  const baselineH = Math.max(2, Math.round(boxH * BASELINE_HEIGHT_FRAC));
  for (let y = boxH - baselineH; y < boxH; y++) {
    for (let x = 0; x < boxW; x++) mask[y * boxW + x] = 1;
  }
  const toothW = Math.floor(boxW / COMB_TEETH);
  bits.forEach((tall, t) => {
    if (!tall) return;
    const left = t * toothW + 1;
    const right = Math.min(boxW, left + toothW - 2);
    for (let y = 2; y < boxH - baselineH; y++) {
      for (let x = left; x < right; x++) mask[y * boxW + x] = 1;
    }
  });
  const blobs = findInkBlobs(mask, boxW, boxH);
  return letterboxGlyph(mask, boxW, unionBox(blobs));
}

function buildTestTemplates(): CardTemplates {
  const ranks = new Map<string, Glyph>();
  RANKS.forEach((rank, i) => ranks.set(rank, combGlyph(RANK_CODES[i])));
  const suits = new Map<string, Glyph>();
  SUITS.forEach((suit, i) => suits.set(suit, combGlyph(SUIT_CODES[i])));
  return { ranks, suits };
}

/**
 * A synthetic "captured card" crop: a rank comb then a gap then a suit
 * comb, on the practice page's real background colour, using the same
 * codes the matching template was built from - so a correctly-implemented
 * recognizer should read it back exactly.
 */
function renderCardCrop(
  rankBits: readonly boolean[],
  suitBits: readonly boolean[],
  options: { red?: boolean; gap?: number } = {},
): RawCrop {
  const rankBoxW = 48;
  const rankBoxH = 40;
  const suitBoxW = 36;
  const suitBoxH = 30;
  const gap = options.gap ?? 14;
  const width = 4 + rankBoxW + gap + suitBoxW + 4;
  const height = Math.max(rankBoxH, suitBoxH) + 8;
  const crop = makeBackgroundCrop(width, height);
  const ink = options.red ? INK_RED : INK_BLACK;

  paintCombInto(crop.data, width, 4, 4, rankBoxW, rankBoxH, rankBits, ink);
  paintCombInto(crop.data, width, 4 + rankBoxW + gap, 4, suitBoxW, suitBoxH, suitBits, ink);

  return crop;
}

/** Paints one comb glyph's ink directly into an RGBA crop buffer at (originX, originY). */
function paintCombInto(
  data: Uint8ClampedArray,
  cropWidth: number,
  originX: number,
  originY: number,
  boxW: number,
  boxH: number,
  bits: readonly boolean[],
  ink: readonly [number, number, number],
): void {
  const baselineH = Math.max(2, Math.round(boxH * BASELINE_HEIGHT_FRAC));
  fillRect(data, cropWidth, { left: originX, top: originY + boxH - baselineH, width: boxW, height: baselineH }, ink);
  const toothW = Math.floor(boxW / COMB_TEETH);
  bits.forEach((tall, t) => {
    if (!tall) return;
    const left = originX + t * toothW + 1;
    const right = Math.min(originX + boxW, left + toothW - 2);
    fillRect(data, cropWidth, { left, top: originY + 2, width: right - left, height: boxH - baselineH - 2 }, ink);
  });
}

describe("inkMask", () => {
  it("marks dark and red text as ink, and the card background as not-ink", () => {
    const crop = makeBackgroundCrop(4, 1);
    fillRect(crop.data, 4, { left: 0, top: 0, width: 1, height: 1 }, INK_BLACK);
    fillRect(crop.data, 4, { left: 1, top: 0, width: 1, height: 1 }, INK_RED);
    const mask = inkMask(crop);
    expect(Array.from(mask)).toEqual([1, 1, 0, 0]);
  });
});

describe("findInkBlobs", () => {
  it("separates two ink rectangles with a gap into two blobs, left to right", () => {
    const crop = makeBackgroundCrop(20, 10);
    fillRect(crop.data, 20, { left: 1, top: 1, width: 4, height: 4 }, INK_BLACK);
    fillRect(crop.data, 20, { left: 14, top: 1, width: 4, height: 4 }, INK_BLACK);
    const blobs = findInkBlobs(inkMask(crop), crop.width, crop.height);
    expect(blobs).toHaveLength(2);
    expect(blobs[0].left).toBeLessThan(blobs[1].left);
  });

  it("drops specks below the minimum blob size", () => {
    const crop = makeBackgroundCrop(20, 10);
    fillRect(crop.data, 20, { left: 5, top: 5, width: 1, height: 1 }, INK_BLACK); // 1px speck
    const blobs = findInkBlobs(inkMask(crop), crop.width, crop.height);
    expect(blobs).toHaveLength(0);
  });

  it("finds nothing in a pure background crop", () => {
    const crop = makeBackgroundCrop(10, 10);
    expect(findInkBlobs(inkMask(crop), crop.width, crop.height)).toHaveLength(0);
  });
});

describe("letterboxGlyph", () => {
  it("always produces a GLYPH_WIDTH x GLYPH_HEIGHT grid regardless of source shape", () => {
    const mask = new Uint8Array(100 * 5);
    for (let i = 0; i < mask.length; i++) mask[i] = 1;
    const glyph = letterboxGlyph(mask, 100, { left: 0, top: 0, right: 99, bottom: 4, pixels: 500 });
    expect(glyph.grid.length).toBe(GLYPH_WIDTH * GLYPH_HEIGHT);
  });

  it("preserves aspect ratio (a wide source stays proportionally wide after scaling)", () => {
    const mask = new Uint8Array(60 * 10).fill(1);
    const glyph = letterboxGlyph(mask, 60, { left: 0, top: 0, right: 59, bottom: 9, pixels: 600 });
    let minX = GLYPH_WIDTH;
    let maxX = 0;
    let minY = GLYPH_HEIGHT;
    let maxY = 0;
    for (let y = 0; y < GLYPH_HEIGHT; y++) {
      for (let x = 0; x < GLYPH_WIDTH; x++) {
        if (glyph.grid[y * GLYPH_WIDTH + x] > 0) {
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
        }
      }
    }
    const renderedAspect = (maxX - minX + 1) / (maxY - minY + 1);
    expect(renderedAspect).toBeCloseTo(6, 0); // source was 60x10 = 6:1
  });
});

describe("normalizedCrossCorrelation", () => {
  it("scores an identical pattern at (near) 1.0", () => {
    const glyph = combGlyph(RANK_CODES[0]);
    expect(normalizedCrossCorrelation(glyph.grid, glyph.grid)).toBeCloseTo(1.0, 6);
  });

  it("scores a blank grid as 0 against anything (no ink to correlate)", () => {
    const glyph = combGlyph(RANK_CODES[0]);
    const blank = new Float32Array(GLYPH_WIDTH * GLYPH_HEIGHT);
    expect(normalizedCrossCorrelation(glyph.grid, blank)).toBe(0);
  });
});

describe("recognizeCard - positive cases", () => {
  const templates = buildTestTemplates();

  it.each(RANKS.map((rank, i) => [rank, i] as const))("reads rank %s back correctly (black suit)", (rank, i) => {
    const crop = renderCardCrop(RANK_CODES[i], SUIT_CODES[0]); // "C"
    const result = recognizeCard(crop, templates);
    expect(result.present).toBe(true);
    expect(result.rank).toBe(rank);
    expect(result.suit).toBe("C");
    expect(result.card).toBe(`${rank}C`);
    expect(result.confident).toBe(true);
  });

  it.each(SUITS.map((suit, i) => [suit, i] as const))("reads suit %s back correctly", (suit, i) => {
    const crop = renderCardCrop(RANK_CODES[0], SUIT_CODES[i], { red: RED_SUITS.includes(suit) });
    const result = recognizeCard(crop, templates);
    expect(result.suit).toBe(suit);
    expect(result.confident).toBe(true);
  });

  it("narrows suit candidates by ink colour - a black suit never wins on a red crop", () => {
    // suit index 1 = "D" code rendered in red; if colour-narrowing worked,
    // only H/D (both red suits) can ever be picked, never C/S.
    const crop = renderCardCrop(RANK_CODES[0], SUIT_CODES[1], { red: true });
    const result = recognizeCard(crop, templates);
    expect(BLACK_SUITS).not.toContain(result.suit);
  });

  it("reads the exact validation hand's 9 cards", () => {
    // Dealer 8D QD, Board 2D QH 3D 3H 6S, Player 8S 9C - the practice page's
    // "dealerWins" fixture. rankIndex/suitIndex/red drawn straight from the
    // RANKS/SUITS declaration order this module already exports.
    const validationHand: readonly { rank: string; suit: string }[] = [
      { rank: "8", suit: "D" },
      { rank: "Q", suit: "D" },
      { rank: "2", suit: "D" },
      { rank: "Q", suit: "H" },
      { rank: "3", suit: "D" },
      { rank: "3", suit: "H" },
      { rank: "6", suit: "S" },
      { rank: "8", suit: "S" },
      { rank: "9", suit: "C" },
    ];
    for (const { rank, suit } of validationHand) {
      const rankIndex = RANKS.indexOf(rank as (typeof RANKS)[number]);
      const suitIndex = SUITS.indexOf(suit as (typeof SUITS)[number]);
      const crop = renderCardCrop(RANK_CODES[rankIndex], SUIT_CODES[suitIndex], { red: RED_SUITS.includes(suit) });
      const result = recognizeCard(crop, templates);
      expect(result.card).toBe(`${rank}${suit}`);
      expect(result.confident).toBe(true);
    }
  });
});

describe("recognizeCard - negative cases", () => {
  const templates = buildTestTemplates();

  it("reports not present for an empty (pure background) slot", () => {
    const result = recognizeCard(makeBackgroundCrop(60, 40), templates);
    expect(result.present).toBe(false);
    expect(result.card).toBeNull();
    expect(result.confident).toBe(false);
  });

  it("does not invent a card from a uniformly dark crop (e.g. a mis-cropped table background)", () => {
    const width = 60;
    const height = 40;
    const data = new Uint8ClampedArray(width * height * 4);
    fillRect(data, width, { left: 0, top: 0, width, height }, [6, 48, 24]); // #063018-ish felt
    const result = recognizeCard({ data, width, height }, templates);
    expect(result.card).toBeNull();
  });

  it("does not invent a card from a single ink blob (nothing to split into rank + suit)", () => {
    const crop = makeBackgroundCrop(40, 30);
    fillRect(crop.data, 40, { left: 10, top: 5, width: 15, height: 15 }, INK_BLACK);
    const result = recognizeCard(crop, templates);
    expect(result.present).toBe(true);
    expect(result.card).toBeNull();
  });

  it("does not invent a card from scattered noise specks (all below the blob-size floor)", () => {
    const crop = makeBackgroundCrop(40, 30);
    for (let i = 0; i < 10; i++) {
      fillRect(crop.data, 40, { left: 2 + i * 3, top: 2, width: 1, height: 1 }, INK_BLACK);
    }
    const result = recognizeCard(crop, templates);
    expect(result.present).toBe(false);
    expect(result.card).toBeNull();
  });

  it("degrades gracefully on a partial/clipped card (still reports present, low or no confidence)", () => {
    // Only the suit half of the crop is visible - one blob, so unreadable, not a guess.
    const crop = makeBackgroundCrop(30, 30);
    fillRect(crop.data, 30, { left: 5, top: 5, width: 18, height: 18 }, INK_BLACK);
    const result = recognizeCard(crop, templates);
    expect(result.card).toBeNull();
    expect(result.confident).toBe(false);
  });

  it("marks a low-confidence recognition as not confident, without hiding the best guess", () => {
    // Templates only cover a couple of ranks - deliberately absent
    // candidates score -1 and can never win, so an unmatched shape is
    // compared only against poor-fitting real candidates.
    const sparseTemplates: CardTemplates = {
      ranks: new Map([[RANKS[0], combGlyph(RANK_CODES[0])]]),
      suits: buildTestTemplates().suits,
    };
    const crop = renderCardCrop(RANK_CODES[6], SUIT_CODES[0]); // code #6, no matching template
    const result = recognizeCard(crop, sparseTemplates);
    expect(result.card).not.toBeNull(); // still reports its best guess
    expect(result.confidence).toBeLessThan(0.62);
    expect(result.confident).toBe(false);
  });

  it("flags an ambiguous reading (two near-identical rank candidates) as not confident", () => {
    // Two candidates so close that neither clears RANK_MARGIN over the
    // other. recognizeCard iterates the module's own RANKS constant, not
    // arbitrary template keys, so the margin logic is exercised via two
    // real ranks whose templates happen to be near-identical shapes.
    // Codes differing in exactly one of ten teeth - close enough that NCC
    // should not separate them by RANK_MARGIN.
    const nearA = [true, false, true, false, true, false, true, false, true, false];
    const nearB = [true, false, true, false, true, false, true, false, true, true];
    const closeTemplates: CardTemplates = {
      ranks: new Map([
        [RANKS[0], combGlyph(nearA)],
        [RANKS[1], combGlyph(nearB)],
      ]),
      suits: buildTestTemplates().suits,
    };
    const crop = renderCardCrop(nearA, SUIT_CODES[0]);
    const result = recognizeCard(crop, closeTemplates);
    expect(result.card).not.toBeNull();
    expect(result.rankMargin).toBeLessThan(0.1);
    expect(result.confident).toBe(false);
  });
});

// Paints a 1px ink ring around the very edge of a crop - touching all four
// sides and 4-connected all the way around, matching the shape a real
// chrome.tabs.captureVisibleTab() PNG's edge/corner anti-aliasing produced
// (see cardRecognition.ts's touchesAllFourEdges docstring for the forensic
// evidence this regression test is guarding against).
function paintBorderRing(data: Uint8ClampedArray, cropWidth: number, cropHeight: number, ink: readonly [number, number, number]): void {
  fillRect(data, cropWidth, { left: 0, top: 0, width: cropWidth, height: 1 }, ink);
  fillRect(data, cropWidth, { left: 0, top: cropHeight - 1, width: cropWidth, height: 1 }, ink);
  fillRect(data, cropWidth, { left: 0, top: 0, width: 1, height: cropHeight }, ink);
  fillRect(data, cropWidth, { left: cropWidth - 1, top: 0, width: 1, height: cropHeight }, ink);
}

describe("recognizeCard - border artifact filtering (real-capture regression)", () => {
  const templates = buildTestTemplates();

  it("ignores a border-spanning ring and still reads the real rank+suit underneath", () => {
    const rankIndex = RANKS.indexOf("8");
    const suitIndex = SUITS.indexOf("D");
    const crop = renderCardCrop(RANK_CODES[rankIndex], SUIT_CODES[suitIndex], { red: true });
    paintBorderRing(crop.data, crop.width, crop.height, INK_BLACK);

    const result = recognizeCard(crop, templates);
    expect(result.card).toBe("8D");
    expect(result.confident).toBe(true);
  });

  it("still rejects an artifact-only crop as unreadable rather than inventing a card", () => {
    const crop = makeBackgroundCrop(50, 40);
    paintBorderRing(crop.data, crop.width, crop.height, INK_BLACK);
    const result = recognizeCard(crop, templates);
    expect(result.card).toBeNull();
  });

  it("does NOT remove a legitimate blob that touches only one crop edge", () => {
    // A rank-shaped blob pinned to the very top edge (top === 0) but not
    // touching left/right/bottom - a plausible real layout, not an artifact.
    const width = 90;
    const height = 60;
    const crop = makeBackgroundCrop(width, height);
    const rankIndex = RANKS.indexOf("9");
    paintCombInto(crop.data, width, 10, 0, 48, 40, RANK_CODES[rankIndex], INK_BLACK); // top === 0
    paintCombInto(crop.data, width, 64, 10, 20, 30, SUIT_CODES[SUITS.indexOf("C")], INK_BLACK);

    const blobs = findInkBlobs(inkMask(crop), width, height);
    // The top-pinned rank blob touches only one edge, so it must survive filtering.
    expect(blobs.length).toBe(2);
    const result = recognizeCard(crop, templates);
    expect(result.card).toBe("9C");
  });

  it("retains a legitimate glyph that does not span the entire crop (baseline: no artifact present)", () => {
    const crop = renderCardCrop(RANK_CODES[RANKS.indexOf("K")], SUIT_CODES[SUITS.indexOf("H")], { red: true });
    const blobs = findInkBlobs(inkMask(crop), crop.width, crop.height);
    expect(blobs.length).toBe(2); // rank comb + suit comb, no artifact to filter
    const result = recognizeCard(crop, templates);
    expect(result.card).toBe("KH");
    expect(result.confident).toBe(true);
  });
});

describe("recognizeCard - one-frame diagnostic output (ROIs and failure reasons)", () => {
  const templates = buildTestTemplates();

  it("reports the rank and suit ROIs in crop coordinates, rank left of suit", () => {
    const crop = renderCardCrop(RANK_CODES[RANKS.indexOf("8")], SUIT_CODES[SUITS.indexOf("D")], { red: true });
    const result = recognizeCard(crop, templates);
    expect(result.rankRoi).toBeDefined();
    expect(result.suitRoi).toBeDefined();
    // renderCardCrop paints the rank comb's full-width baseline at x=4 (48 wide) and the suit comb's at x=66 (36 wide).
    expect(result.rankRoi).toMatchObject({ left: 4, width: 48 });
    expect(result.suitRoi).toMatchObject({ left: 66, width: 36 });
    const rank = result.rankRoi!;
    const suit = result.suitRoi!;
    expect(suit.left).toBeGreaterThanOrEqual(rank.left + rank.width);
    for (const roi of [rank, suit]) {
      expect(roi.top).toBeGreaterThanOrEqual(0);
      expect(roi.left + roi.width).toBeLessThanOrEqual(crop.width);
      expect(roi.top + roi.height).toBeLessThanOrEqual(crop.height);
    }
  });

  it("gives no failure reason for a confident read", () => {
    const crop = renderCardCrop(RANK_CODES[RANKS.indexOf("K")], SUIT_CODES[SUITS.indexOf("S")]);
    const result = recognizeCard(crop, templates);
    expect(result.confident).toBe(true);
    expect(result.failureReason).toBeUndefined();
  });

  it("explains an empty crop", () => {
    const result = recognizeCard(makeBackgroundCrop(60, 40), templates);
    expect(result.failureReason).toMatch(/no ink/);
    expect(result.rankRoi).toBeUndefined();
  });

  it("explains a crop with only one ink blob", () => {
    const crop = makeBackgroundCrop(40, 30);
    fillRect(crop.data, 40, { left: 10, top: 5, width: 15, height: 15 }, INK_BLACK);
    const result = recognizeCard(crop, templates);
    expect(result.present).toBe(true);
    expect(result.failureReason).toMatch(/one ink blob/);
  });

  it("explains a crop that holds only a border artefact", () => {
    const crop = makeBackgroundCrop(50, 40);
    paintBorderRing(crop.data, crop.width, crop.height, INK_BLACK);
    const result = recognizeCard(crop, templates);
    expect(result.failureReason).toMatch(/border artefact/);
  });

  it("explains why a best guess was not accepted, keeping the guess and its ROIs", () => {
    const sparseTemplates: CardTemplates = {
      ranks: new Map([[RANKS[0], combGlyph(RANK_CODES[0])]]),
      suits: buildTestTemplates().suits,
    };
    const result = recognizeCard(renderCardCrop(RANK_CODES[6], SUIT_CODES[0]), sparseTemplates);
    expect(result.confident).toBe(false);
    expect(result.card).not.toBeNull();
    expect(result.failureReason).toMatch(/confidence/);
    expect(result.rankRoi).toBeDefined();
  });
});

describe("unionBox", () => {
  it("bounds multiple boxes into one", () => {
    const box = unionBox([
      { left: 5, top: 5, right: 10, bottom: 10, pixels: 1 },
      { left: 0, top: 8, right: 3, bottom: 20, pixels: 1 },
    ]);
    expect(box).toEqual({ left: 0, top: 5, right: 10, bottom: 20, pixels: 2 });
  });
});
