/**
 * What the PAGE knows about its own viewport at capture time - the one thing
 * the service worker cannot see (it has no window.innerWidth /
 * devicePixelRatio of its own). Collected by the content script on request
 * and used ONLY to validate coordinate mapping and describe the rendering
 * environment in the one-frame diagnostic (frameDiagnostic.ts).
 *
 * Deliberately reads geometry only: each [data-slot] element's bounding
 * rectangle, never its text or data-card attribute. Card recognition still
 * works purely from the captured screenshot's pixels - the rectangles exist
 * so the diagnostic can check "where the DOM says the card is" against
 * "where region detection found it" on a page that happens to expose them.
 * On a page whose cards are drawn on a canvas, WebGL surface or video,
 * there are simply no slot rectangles and the diagnostic reports that the
 * mapping check is unavailable; the screenshot pipeline is unaffected.
 *
 * Takes structural window/document types so it can be unit-tested without a
 * DOM implementation (vitest runs in the node environment by default).
 */

import { CARD_SLOTS } from "../../core/state";
import type { CardSlot } from "../../core/types";

/** Message the service worker sends to the content script to ask for these metrics. */
export const VIEWPORT_METRICS_REQUEST = "GET_VIEWPORT_METRICS";

/** A rectangle in viewport CSS pixels (getBoundingClientRect's coordinate space). */
export interface CssRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type LikelyRendering = "dom" | "canvas" | "video" | "unknown";

export interface RenderingProbe {
  /** How many [data-slot] elements exist (the practice page's DOM contract). */
  domSlotCount: number;
  canvasCount: number;
  videoCount: number;
  /**
   * Best single guess from the counts above. A <canvas> could be 2D or WebGL;
   * telling them apart means creating a context on it, which would alter the
   * page, so this probe does not try.
   */
  likely: LikelyRendering;
}

export interface ViewportMetrics {
  innerWidth: number;
  innerHeight: number;
  clientWidth: number;
  clientHeight: number;
  devicePixelRatio: number;
  rendering: RenderingProbe;
  slotRects: Partial<Record<CardSlot, CssRect>>;
}

interface MetricsWindow {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly devicePixelRatio: number;
}

interface MetricsElement {
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

interface MetricsDocument {
  readonly documentElement: { readonly clientWidth: number; readonly clientHeight: number };
  querySelector(selector: string): MetricsElement | null;
  querySelectorAll(selector: string): ArrayLike<unknown>;
}

export function collectViewportMetrics(win: MetricsWindow, doc: MetricsDocument): ViewportMetrics {
  const slotRects: Partial<Record<CardSlot, CssRect>> = {};
  for (const slot of CARD_SLOTS) {
    const element = doc.querySelector(`[data-slot="${slot}"]`);
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      slotRects[slot] = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }
  }

  const domSlotCount = doc.querySelectorAll("[data-slot]").length;
  const canvasCount = doc.querySelectorAll("canvas").length;
  const videoCount = doc.querySelectorAll("video").length;
  const likely: LikelyRendering =
    domSlotCount > 0 ? "dom" : canvasCount > 0 ? "canvas" : videoCount > 0 ? "video" : "unknown";

  return {
    innerWidth: win.innerWidth,
    innerHeight: win.innerHeight,
    clientWidth: doc.documentElement.clientWidth,
    clientHeight: doc.documentElement.clientHeight,
    devicePixelRatio: win.devicePixelRatio,
    rendering: { domSlotCount, canvasCount, videoCount, likely },
    slotRects,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Runtime check for a message response - it crossed a process boundary, so don't trust its shape. */
export function isViewportMetrics(value: unknown): value is ViewportMetrics {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const rendering = v.rendering as Record<string, unknown> | undefined;
  return (
    isFiniteNumber(v.innerWidth) &&
    isFiniteNumber(v.innerHeight) &&
    isFiniteNumber(v.clientWidth) &&
    isFiniteNumber(v.clientHeight) &&
    isFiniteNumber(v.devicePixelRatio) &&
    Boolean(rendering) &&
    typeof rendering?.likely === "string" &&
    Boolean(v.slotRects) &&
    typeof v.slotRects === "object"
  );
}
