/**
 * Synthesizes the rank and pip templates stackedIndexRecognition.ts matches
 * against. Deliberately the only file of the stacked-index path that touches
 * Canvas (OffscreenCanvas + Path2D + fillText, all available in an MV3 service
 * worker), mirroring cardTemplates.ts for the text path.
 *
 * WHAT THESE TEMPLATES ARE: fixture-compatible. Ranks are bold Arial-family
 * text (the live-like fixture draws its ranks that way) and the four pips are
 * the same plain geometric shapes the fixture draws (circles and polygons in a
 * unit square). They exist so the algorithm can be validated end to end. They
 * are NOT evidence of compatibility with any real external card artwork, whose
 * font and pip shapes will differ. The recogniser only sees a
 * StackedIndexTemplates value, so a taught set - rank and pip glyphs cut from
 * labelled captures of a real table and stored in the SerializedStackedTemplates
 * shape - replaces this provider without any change to the algorithm.
 *
 * Template and live glyph go through the same coverage -> sub-pixel box ->
 * area-averaged fit pipeline (stackedIndexRecognition.ts), so a template and
 * a captured crop of the same symbol differ only by what the capture did to it.
 */

import { RANKS, SUITS } from "./cardRecognition";
import { glyphFromCoverage, type StackedIndexTemplates } from "./stackedIndexRecognition";
import type { Glyph } from "./cardRecognition";

const CANVAS_WIDTH = 420;
const CANVAS_HEIGHT = 300;
// One large reference rendering, plus smaller ones at the pixel scales real captures
// land on (a card a few dozen to ~120 px wide) and at half-pixel offsets, so the
// anti-aliasing a capture produces is represented, not just the ideal shape.
const REFERENCE_PX = 200;
const RANK_FONT_SIZES = [18, 24, 30, 38] as const;
const PIP_SIZES = [14, 18, 22, 28] as const;
const SUBPIXEL_OFFSETS = [0, 0.5] as const;

function coverageOf(draw: (ctx: OffscreenCanvasRenderingContext2D) => void): { cov: Float32Array; width: number; height: number } {
  const canvas = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  ctx.fillStyle = "#000000";
  draw(ctx);
  const { data, width, height } = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  const cov = new Float32Array(width * height);
  for (let i = 0, p = 0; i < cov.length; i++, p += 4) {
    cov[i] = 1 - (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
  }
  return { cov, width, height };
}

/** The four pip silhouettes in a unit square - the same shapes the live-like fixture draws. */
function pipPath(suit: string): Path2D {
  const p = new Path2D();
  const circle = (cx: number, cy: number, r: number) => {
    p.moveTo(cx + r, cy);
    p.arc(cx, cy, r, 0, Math.PI * 2);
  };
  const poly = (pts: ReadonlyArray<readonly [number, number]>) => {
    p.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) p.lineTo(pts[i][0], pts[i][1]);
    p.closePath();
  };
  if (suit === "H") {
    circle(0.28, 0.3, 0.27);
    circle(0.72, 0.3, 0.27);
    poly([[0.03, 0.4], [0.5, 0.98], [0.97, 0.4]]);
  } else if (suit === "D") {
    poly([[0.5, 0], [0.92, 0.5], [0.5, 1], [0.08, 0.5]]);
  } else if (suit === "C") {
    circle(0.5, 0.27, 0.25);
    circle(0.26, 0.6, 0.25);
    circle(0.74, 0.6, 0.25);
    poly([[0.42, 0.55], [0.58, 0.55], [0.72, 1], [0.28, 1]]);
  } else {
    circle(0.28, 0.64, 0.27);
    circle(0.72, 0.64, 0.27);
    poly([[0.03, 0.56], [0.5, 0], [0.97, 0.56]]);
    poly([[0.42, 0.7], [0.58, 0.7], [0.72, 1], [0.28, 1]]);
  }
  return p;
}

function glyphOrThrow(what: string, draw: (ctx: OffscreenCanvasRenderingContext2D) => void): Glyph {
  const { cov, width, height } = coverageOf(draw);
  const glyph = glyphFromCoverage(cov, width, height);
  if (!glyph) throw new Error(`Template render for ${what} produced no ink - font failed to load?`);
  return glyph;
}

function rankVariants(rank: string): Glyph[] {
  const render = (px: number, offset: number) =>
    glyphOrThrow(`rank ${rank} at ${px}px`, (ctx) => {
      ctx.font = `700 ${px}px Arial, Helvetica, sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(rank, 24 + offset, 240 + offset);
    });
  const variants = [render(REFERENCE_PX, 0)];
  for (const px of RANK_FONT_SIZES) for (const offset of SUBPIXEL_OFFSETS) variants.push(render(px, offset));
  return variants;
}

function pipVariants(suit: string): Glyph[] {
  const render = (px: number, offset: number) =>
    glyphOrThrow(`pip ${suit} at ${px}px`, (ctx) => {
      ctx.save();
      ctx.translate(40 + offset, 40 + offset);
      ctx.scale(px, px);
      ctx.fill(pipPath(suit));
      ctx.restore();
    });
  const variants = [render(REFERENCE_PX, 0)];
  for (const px of PIP_SIZES) for (const offset of SUBPIXEL_OFFSETS) variants.push(render(px, offset));
  return variants;
}

let cached: StackedIndexTemplates | null = null;

/** Builds (and caches) the rank and pip template variants. Call once; canvas text rendering isn't free. */
export function buildStackedIndexTemplates(): StackedIndexTemplates {
  if (cached) return cached;
  const ranks = new Map<string, readonly Glyph[]>();
  for (const rank of RANKS) ranks.set(rank, rankVariants(rank));
  const suits = new Map<string, readonly Glyph[]>();
  for (const suit of SUITS) suits.set(suit, pipVariants(suit));
  cached = { ranks, suits };
  return cached;
}
