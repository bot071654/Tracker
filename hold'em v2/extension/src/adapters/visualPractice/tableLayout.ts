/**
 * Finding the 9 card regions in a captured image of the practice page, by
 * shape and position rather than by fixed coordinates - a direct TypeScript
 * port of the previous Python bot's recognition\table_layout.py, using
 * OpenCV.js in place of opencv-python.
 *
 * Phase 24 (first slice): region-finding ONLY. No rank/suit reading here -
 * see the module docstring in visualPracticeAdapter.ts for why, and for
 * where the actual chrome.tabs.captureVisibleTab() capture happens (never
 * here - this file is deliberately chrome.*-free and OpenCV.js-instance-free
 * so it is unit-testable with plain synthetic pixel data, matching this
 * codebase's established "keep platform/IO specifics at the edge, inject
 * into pure logic" discipline already used for ApiClient/HistoryStore).
 *
 * `cv` (the loaded OpenCV.js module) is always passed in by the caller,
 * never imported here - see the module-level note on why, in this file's
 * README-equivalent: extension/src/adapters/visualPractice/ package
 * docstring is this comment block. Callers:
 *   - visualPracticeAdapter.ts (production): imports the vendored,
 *     MV3-compatible build at vendor/opencv-js-mv3/opencv.js (NOT the
 *     @techstark/opencv-js package - see that directory's README.md for
 *     why) via a plain `.then()`, never `await` - both this package's own
 *     default export AND the vendored build's are thenables (not real
 *     Promises), and `await` on either one hangs indefinitely (a reproduced
 *     interop issue - see scripts/verify-table-layout.cjs's docstring for
 *     the full root-cause writeup).
 *   - scripts/verify-table-layout.cjs (tests): `createRequire(__filename)`
 *     + a plain top-level `.then()` for the exact same reason - Node's
 *     native ESM `import`, Vitest (any pool config), and `await` in any
 *     form all hang on this package/build; only a callback with zero async
 *     functions on the call stack resolves reliably. Keeping this file's
 *     own top level free of any cv import means neither caller's loading
 *     mechanism ever needs to touch the other's.
 *
 * Ported thresholds/constants are UNCHANGED from the Python original -
 * these are the same empirically-tuned values, not re-derived, since the
 * practice page's own rendered card-slot boxes (white-filled `.card-slot`
 * divs at 44x60 CSS px, aspect ratio ~0.73) sit comfortably inside them
 * without needing new tuning - see tableLayout.test.ts for the fixture that
 * confirms this rather than assuming it.
 */

import { CARD_SLOTS } from "../../core/state";
import type { CardSlot } from "../../core/types";

// The loaded OpenCV.js module - untyped (no official TS types package for
// @techstark/opencv-js), matching this codebase's existing "any" allowance
// for exactly this kind of untyped-but-necessary third-party surface.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OpenCvModule = any;

/**
 * Structurally identical to the DOM's ImageData (data/width/height), but
 * declared locally rather than depending on the "dom" lib's ImageData type
 * or a real ImageData instance - the Node/Vitest test environment has
 * neither reliably available, and OpenCV.js's matFromImageData() only ever
 * reads these three fields regardless of the object's actual class.
 */
export interface RawImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CardRegion {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type SlotRegions = Partial<Record<CardSlot, CardRegion>>;

export interface DetectedLayout {
  regions: SlotRegions;
  cardHeight: number;
  found: number;
}

export const COMMUNITY_SLOTS: readonly CardSlot[] = ["flop_1", "flop_2", "flop_3", "turn", "river"];
export const DEALER_SLOTS: readonly CardSlot[] = ["dealer_1", "dealer_2"];
export const PLAYER_SLOTS: readonly CardSlot[] = ["player_1", "player_2"];

// -- constants, ported unchanged from recognition/table_layout.py -----------

const FACE_VALUE_MIN = 150;
const FACE_SATURATION_MAX = 90;
const ASPECT_RANGE: readonly [number, number] = [0.55, 1.05];
const MIN_FILL = 0.7;
// Fill-ratio floor for a box assembled from 2+ merged fragments (see
// mergeVerticallyStackedFragments below) - deliberately much lower than
// MIN_FILL. A real card's large bold rank+suit text can occupy roughly a
// third of its face, so a merged box's white COVERAGE is legitimately low
// even for a genuine card - MIN_FILL's 0.7 assumes a solid, text-free blob
// (true for every synthetic-canvas test that predates the real-capture
// investigation this constant came from) and would reject real captures
// outright. This floor still guards against nonsense merges (e.g. two
// unrelated specks far apart getting stitched into a huge, mostly-empty
// box) without assuming the box is text-free.
const MIN_FILL_MERGED = 0.15;
const MIN_CARD_WIDTH = 25;
const MIN_CARD_HEIGHT = 35;
const DEFAULT_DETECT_SCALE = 0.5;
const SIZE_TOLERANCE = 0.25;
const ROW_TOLERANCE = 0.5;
const ROW_GAP_LIMIT = 1.5;
const PAD_RATIO = 0.03;
const BOARD_PITCH = 1.05;

// -- the mask: card faces as white on black ----------------------------------

function cardMask(cv: OpenCvModule, src: OpenCvModule): OpenCvModule {
  const rgb = new cv.Mat();
  const hsv = new cv.Mat();
  const mask = new cv.Mat();
  const low = new cv.Mat(src.rows, src.cols, cv.CV_8UC3, [0, 0, FACE_VALUE_MIN + 1, 0]);
  const high = new cv.Mat(src.rows, src.cols, cv.CV_8UC3, [179, FACE_SATURATION_MAX - 1, 255, 255]);
  const closeKernel = cv.Mat.ones(5, 5, cv.CV_8U);
  const openKernel = cv.Mat.ones(3, 3, cv.CV_8U);
  try {
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    cv.inRange(hsv, low, high, mask);
    cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, closeKernel);
    cv.morphologyEx(mask, mask, cv.MORPH_OPEN, openKernel);
    return mask.clone();
  } finally {
    rgb.delete();
    hsv.delete();
    low.delete();
    high.delete();
    closeKernel.delete();
    openKernel.delete();
    mask.delete();
  }
}

// -- finding card-shaped boxes ------------------------------------------------

// A raw contour's bounding rect + its own cv.contourArea(), collected before
// any filtering - needed by the merge step below, which must see ALL
// fragments (not just ones that already pass size/aspect) since a single
// card's margin strip can easily be smaller than MIN_CARD_WIDTH/HEIGHT on
// its own.
interface RawFragment {
  rect: Box;
  area: number;
  fragmentCount: number;
}

// A real captured card face (confirmed against actual production captures,
// not synthetic-only) has its rank+suit rendered as large, bold text
// filling much of the card - e.g. "8D", "QD" - which the HSV mask correctly
// classifies as non-white, splitting what should be ONE white blob into
// several small disconnected margin-strip fragments (typically ~10-15px
// tall, spanning most of the card's width) rather than one MIN_CARD_
// WIDTH/HEIGHT-sized region. This merges fragments that are vertically
// stacked (small Y gap) AND horizontally overlapping (their X-ranges
// intersect) into one combined box - i.e. plausibly pieces of the SAME
// card's white margin, split by its own text.
//
// The X-overlap requirement is what keeps this safe: two ADJACENT cards in
// the same row (e.g. dealer_1/dealer_2, only ~6-12px apart) have
// NON-overlapping X-ranges by definition, so they are never merged no
// matter how small that gap is or how large TEXT_GAP_MERGE_PX needs to be to
// bridge the gap WITHIN one text-heavy card (which can be larger than the
// between-card gap).
//
// X-overlap alone is NOT sufficient, though - a card's own contour and an
// UNRELATED card in the row above/below it can easily have overlapping
// X-ranges too (5 community cards are wider than 2 dealer/player cards, so
// some community card is likely to sit under a dealer card), and the
// vertical gap BETWEEN ROWS can be smaller than the gap WITHIN one
// text-heavy card. Relying on the downstream aspect-ratio filter to catch a
// bad cross-row merge doesn't work: merging is destructive (the two
// original fragments stop existing as separate candidates once combined),
// so a bad merge doesn't just get rejected - it takes a perfectly valid
// single-row card down with it. The real fix: only ever consider a fragment
// as a merge candidate if it does NOT already independently pass
// size+aspect+fill on its own (`isAlreadyComplete`). A solid, text-free
// synthetic card (or any fragment that's already a complete, correctly-
// shaped card by itself) is left untouched, exactly matching this
// function's pre-existing behavior for every scenario that isn't the real
// text-fragmentation bug - only genuinely-incomplete fragments (too short
// because the card's own bold text ate the middle) are eligible to merge
// with each other.
const TEXT_GAP_MERGE_PX = 70;

function mergeVerticallyStackedFragments(
  fragments: readonly RawFragment[],
  isAlreadyComplete: (fragment: RawFragment) => boolean,
): RawFragment[] {
  const complete: RawFragment[] = [];
  const clusters: RawFragment[] = [];
  for (const f of fragments) {
    const copy: RawFragment = { rect: { ...f.rect }, area: f.area, fragmentCount: 1 };
    (isAlreadyComplete(f) ? complete : clusters).push(copy);
  }
  let mergedAny = true;
  while (mergedAny) {
    mergedAny = false;
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i].rect;
        const b = clusters[j].rect;
        const xOverlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        if (xOverlap <= 0) continue; // different column - never merge (keeps adjacent cards separate)
        const gap = a.y <= b.y ? b.y - (a.y + a.height) : a.y - (b.y + b.height);
        if (gap > TEXT_GAP_MERGE_PX) continue;
        const nx = Math.min(a.x, b.x);
        const ny = Math.min(a.y, b.y);
        const nx2 = Math.max(a.x + a.width, b.x + b.width);
        const ny2 = Math.max(a.y + a.height, b.y + b.height);
        clusters[i] = {
          rect: { x: nx, y: ny, width: nx2 - nx, height: ny2 - ny },
          area: clusters[i].area + clusters[j].area,
          fragmentCount: clusters[i].fragmentCount + clusters[j].fragmentCount,
        };
        clusters.splice(j, 1);
        mergedAny = true;
        break outer;
      }
    }
  }
  return [...complete, ...clusters];
}

function findCardBoxes(
  cv: OpenCvModule,
  src: OpenCvModule,
  scale: number = DEFAULT_DETECT_SCALE,
  minSize?: readonly [number, number],
): Box[] {
  const [minWidth, minHeight] = minSize ?? [MIN_CARD_WIDTH, MIN_CARD_HEIGHT];
  if (!src || src.rows === 0 || src.cols === 0) return [];

  let small = src;
  const ownsSmall = Boolean(scale && scale !== 1.0);
  if (ownsSmall) {
    small = new cv.Mat();
    cv.resize(src, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
  }
  const effectiveScale = ownsSmall ? scale : 1.0;

  const mask = cardMask(cv, small);
  const rawFragments: RawFragment[] = [];
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  try {
    cv.findContours(mask, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < contours.size(); i++) {
      const contour = contours.get(i);
      try {
        rawFragments.push({ rect: cv.boundingRect(contour), area: cv.contourArea(contour), fragmentCount: 1 });
      } finally {
        contour.delete();
      }
    }
  } finally {
    mask.delete();
    contours.delete();
    hierarchy.delete();
    if (ownsSmall) small.delete();
  }

  function passesAsSingleCard(f: RawFragment): boolean {
    const { rect, area } = f;
    if (rect.width < minWidth * effectiveScale || rect.height < minHeight * effectiveScale) return false;
    const aspect = rect.width / rect.height;
    if (aspect < ASPECT_RANGE[0] || aspect > ASPECT_RANGE[1]) return false;
    return area / (rect.width * rect.height) >= MIN_FILL;
  }

  const boxes: Box[] = [];
  for (const fragment of mergeVerticallyStackedFragments(rawFragments, passesAsSingleCard)) {
    const { rect, area, fragmentCount } = fragment;
    if (rect.width < minWidth * effectiveScale || rect.height < minHeight * effectiveScale) continue;
    const aspect = rect.width / rect.height;
    if (aspect < ASPECT_RANGE[0] || aspect > ASPECT_RANGE[1]) continue;
    const fillRatio = area / (rect.width * rect.height);
    // A single, unmerged contour must still look like a solid blob (the
    // original, unchanged behavior every synthetic-canvas test relies on).
    // A box assembled from 2+ merged fragments is expected to have a large
    // non-white middle (the card's own text) by construction - see
    // MIN_FILL_MERGED's docstring.
    if (fillRatio < (fragmentCount > 1 ? MIN_FILL_MERGED : MIN_FILL)) continue;
    boxes.push({
      x: Math.round(rect.x / effectiveScale),
      y: Math.round(rect.y / effectiveScale),
      width: Math.round(rect.width / effectiveScale),
      height: Math.round(rect.height / effectiveScale),
    });
  }
  return boxes;
}

/** The height the table's own cards are, or null - see table_layout.py's dominant_card_size. */
function dominantCardSize(boxes: readonly Box[]): number | null {
  if (boxes.length === 0) return null;
  const heights = boxes.map((box) => box.height).sort((a, b) => b - a);
  for (const height of heights) {
    const group = heights.filter(
      (other) => (1 - SIZE_TOLERANCE) * height <= other && other <= (1 + SIZE_TOLERANCE) * height,
    );
    if (group.length >= 2) return group.reduce((sum, value) => sum + value, 0) / group.length;
  }
  return null;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function splitAtGaps(row: readonly Box[]): Box[][] {
  if (row.length < 2) return [[...row]];
  const limit = Math.max(...row.map((box) => box.width)) * ROW_GAP_LIMIT;
  const pieces: Box[][] = [];
  let current: Box[] = [row[0]];
  for (const box of row.slice(1)) {
    const previous = current[current.length - 1];
    if (box.x - (previous.x + previous.width) > limit) {
      pieces.push(current);
      current = [box];
    } else {
      current.push(box);
    }
  }
  pieces.push(current);
  return pieces;
}

/** Boxes gathered into rows, top row first, each ordered left to right. */
function groupRows(boxes: readonly Box[], cardHeight: number): Box[][] {
  const tolerance = cardHeight * ROW_TOLERANCE;
  const bands: { boxes: Box[]; centre: number }[] = [];
  const sorted = [...boxes].sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2));
  for (const box of sorted) {
    const centre = box.y + box.height / 2;
    const last = bands[bands.length - 1];
    if (last && Math.abs(centre - last.centre) <= tolerance) {
      last.boxes.push(box);
    } else {
      bands.push({ boxes: [box], centre });
    }
  }
  const rows: Box[][] = [];
  for (const band of bands) {
    rows.push(...splitAtGaps([...band.boxes].sort((a, b) => a.x - b.x)));
  }
  return rows.sort((a, b) => a[0].y + a[0].height / 2 - (b[0].y + b[0].height / 2));
}

function rowCentre(row: readonly Box[]): number {
  return row.reduce((sum, box) => sum + box.x + box.width / 2, 0) / row.length;
}

/** True when `row` is lined up over the board rather than off to one side. */
function isOverBoard(row: readonly Box[], community: readonly Box[]): boolean {
  const centre = rowCentre(row);
  const last = community[community.length - 1];
  return centre >= community[0].x && centre <= last.x + last.width;
}

/** The board slot each visible community card is in - see table_layout.py's _board_slots. */
function boardSlots(community: readonly Box[], anchor: readonly Box[] | null): Partial<Record<CardSlot, Box>> | null {
  if (!anchor) {
    const result: Partial<Record<CardSlot, Box>> = {};
    community.forEach((box, index) => {
      result[COMMUNITY_SLOTS[index]] = box;
    });
    return result;
  }
  const width = median(community.map((box) => box.width));
  const centres = community.map((box) => box.x + box.width / 2);
  const neighbourGaps = centres.slice(1).map((c, i) => c - centres[i]).filter((gap) => gap <= width * 1.4);
  const pitch = neighbourGaps.length ? Math.min(...neighbourGaps) : width * BOARD_PITCH;
  const middle = rowCentre(anchor);

  const board: Partial<Record<CardSlot, Box>> = {};
  for (let i = 0; i < community.length; i++) {
    const position = 2 + Math.round((centres[i] - middle) / pitch);
    if (position < 0 || position >= COMMUNITY_SLOTS.length) return null;
    const slot = COMMUNITY_SLOTS[position];
    if (board[slot]) return null;
    board[slot] = community[i];
  }
  return board;
}

/** Which row is whose - see table_layout.py's assign_slots. */
function assignSlots(rows: readonly Box[][]): Partial<Record<CardSlot, Box>> {
  let community: Box[] | null = null;
  for (const row of rows) {
    if (row.length >= 3 && row.length <= 5 && (!community || row.length > community.length)) {
      community = row;
    }
  }
  if (!community) return {};

  const index = rows.indexOf(community);
  const hands = (candidates: readonly Box[][]) =>
    candidates.filter((row) => row.length === 2 && isOverBoard(row, community as Box[]));
  const above = hands(rows.slice(0, index));
  const below = hands(rows.slice(index + 1));
  const anchor = below.length ? below[0] : above.length ? above[above.length - 1] : null;

  const board = boardSlots(community, anchor);
  if (!board) return {};

  const slots: Partial<Record<CardSlot, Box>> = { ...board };
  if (above.length) {
    const lastAbove = above[above.length - 1];
    DEALER_SLOTS.forEach((slot, i) => {
      slots[slot] = lastAbove[i];
    });
  }
  if (below.length) {
    const firstBelow = below[0];
    PLAYER_SLOTS.forEach((slot, i) => {
      slots[slot] = firstBelow[i];
    });
  }
  return slots;
}

/** One found card as the padded region dict the rest of the app passes around. */
function toRegion(
  box: Box,
  frameWidth: number,
  frameHeight: number,
  smallest?: readonly [number, number],
  pad: number = PAD_RATIO,
): CardRegion {
  let { width, height } = box;
  const { x, y } = box;
  if (smallest) {
    width = Math.max(width, smallest[0]);
    height = Math.max(height, smallest[1]);
  }
  const padX = Math.round(width * pad);
  const padY = Math.round(height * pad);
  const left = Math.max(0, x - padX);
  const top = Math.max(0, y - padY);
  const right = Math.min(frameWidth, x + width + padX);
  const bottom = Math.min(frameHeight, y + height + padY);
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * Find the 9 card slots visible in one captured image of the practice page.
 * Returns null when the table cannot be read off this image at all - see
 * table_layout.py's locate(). No calibration/fallback concept exists here
 * (Phase 24's first slice has no static-calibration analog at all - single
 * source only).
 */
export function detectCardRegions(
  cv: OpenCvModule,
  image: RawImageData,
  options: { scale?: number } = {},
): DetectedLayout | null {
  const scale = options.scale ?? DEFAULT_DETECT_SCALE;
  const src = cv.matFromImageData(image);
  try {
    const boxes = findCardBoxes(cv, src, scale);
    const cardHeight = dominantCardSize(boxes);
    if (cardHeight === null) return null;

    const table = boxes.filter(
      (box) => (1 - SIZE_TOLERANCE) * cardHeight <= box.height && box.height <= (1 + SIZE_TOLERANCE) * cardHeight,
    );
    const slots = assignSlots(groupRows(table, cardHeight));
    if (Object.keys(slots).length === 0) return null;

    const smallest: [number, number] = [
      median(table.map((box) => box.width)),
      median(table.map((box) => box.height)),
    ];

    const regions: SlotRegions = {};
    for (const slot of CARD_SLOTS) {
      const box = slots[slot];
      if (box) regions[slot] = toRegion(box, image.width, image.height, smallest);
    }

    return { regions, cardHeight, found: Object.keys(regions).length };
  } finally {
    src.delete();
  }
}

/**
 * True when a layout is worth adopting - both player slots found, plus at
 * least 3 of the 5 community slots. See table_layout.py's looks_plausible.
 */
export function looksPlausible(layout: DetectedLayout | null): boolean {
  if (!layout) return false;
  const { regions } = layout;
  const hasPlayers = PLAYER_SLOTS.every((slot) => Boolean(regions[slot]));
  const communityCount = COMMUNITY_SLOTS.filter((slot) => Boolean(regions[slot])).length;
  return hasPlayers && communityCount >= 3;
}
