/**
 * Builds the rank/suit template library cardRecognition.ts matches against,
 * by rendering the practice page's own card text with the practice page's
 * own font/weight/colour (see casino-practice.css's .card-slot rules) into
 * an OffscreenCanvas and running it through the same ink-mask/letterbox
 * pipeline a real captured crop goes through.
 *
 * Why synthesise instead of shipping template image assets: this page's
 * card rendering is deterministic CSS text, not photographed artwork - the
 * font a captured crop was rendered in and the font a template is rendered
 * in are literally the same font, resolved by the same browser engine on
 * the same machine, every time. A checked-in PNG library (as
 * recognition/templates/ has for the real-casino case this project also
 * targets) would need re-generating per font/OS and adds nothing a fresh
 * OffscreenCanvas render doesn't already give for free.
 *
 * OffscreenCanvas + 2D context + fillText are all available in an MV3
 * service worker, so this needs no new dependency.
 *
 * Deliberately the only file in this package that touches Canvas - kept out
 * of cardRecognition.ts so that module stays unit-testable on plain
 * synthetic pixel data (see its module docstring).
 */

import {
  RANKS,
  SUITS,
  findInkBlobs,
  inkMask,
  letterboxGlyph,
  unionBox,
  type CardTemplates,
  type Glyph,
  type RawCrop,
} from "./cardRecognition";

// Matches casino-practice.css's .card-slot.filled rules: font-weight 700,
// font-size 15px, system-ui/sans-serif, #111 ink on #fdfdfd. Rendered here
// at a fixed supersampled canvas size - the letterbox step in
// cardRecognition.ts normalises away any scale mismatch against a real
// capture, so this size only needs to be large enough that the glyph isn't
// clipped, not an exact match to any particular screen's pixel scale.
const RENDER_SCALE = 4;
const CANVAS_WIDTH = 160;
const CANVAS_HEIGHT = 96;
const FONT = `700 ${15 * RENDER_SCALE}px system-ui, sans-serif`;
const INK_COLOR = "#111";
const BACKGROUND_COLOR = "#fdfdfd";

function renderText(text: string): RawCrop {
  const canvas = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
  ctx.fillStyle = BACKGROUND_COLOR;
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  ctx.fillStyle = INK_COLOR;
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillText(text, 8, CANVAS_HEIGHT / 2);
  const imageData = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  return { data: imageData.data, width: imageData.width, height: imageData.height };
}

/** The rendered text's own ink, as one letterboxed glyph - no rank/suit split, this is a single symbol. */
function glyphForText(text: string): Glyph {
  const crop = renderText(text);
  const mask = inkMask(crop);
  const blobs = findInkBlobs(mask, crop.width, crop.height);
  if (blobs.length === 0) throw new Error(`Template render for "${text}" produced no ink - font failed to load?`);
  return letterboxGlyph(mask, crop.width, unionBox(blobs));
}

let cached: CardTemplates | null = null;

/** Builds (and caches) the 13 rank + 4 suit templates. Call once; OffscreenCanvas text rendering isn't free. */
export function buildCardTemplates(): CardTemplates {
  if (cached) return cached;
  const ranks = new Map<string, Glyph>();
  for (const rank of RANKS) ranks.set(rank, glyphForText(rank));
  const suits = new Map<string, Glyph>();
  for (const suit of SUITS) suits.set(suit, glyphForText(suit));
  cached = { ranks, suits };
  return cached;
}
