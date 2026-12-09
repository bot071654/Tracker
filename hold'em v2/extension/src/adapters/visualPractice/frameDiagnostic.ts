/**
 * The one-frame diagnostic: a read-only description of what the existing
 * capture -> region detection -> card recognition pipeline did with ONE
 * captured frame, assembled from values those stages already produce. No
 * detection or recognition logic lives here - this only arranges their
 * outputs (plus the page's viewport metrics) into a report, and checks the
 * coordinate chain
 *
 *   viewport CSS px  ->  captured image px  ->  detected card region
 *                    ->  card crop  ->  rank / suit ROI
 *
 * Pure (no chrome.*, no OpenCV, no DOM), so it is unit-testable on plain data.
 *
 * Mapping check: when the page reports each slot's bounding rectangle in
 * viewport CSS pixels, that rectangle is scaled by (image size / viewport
 * size) to where the card SHOULD be in the screenshot, then compared with
 * where region detection actually found it. The scale is reported, never
 * silently applied to anything - detection and recognition work on the
 * image alone. Detected regions are padded by tableLayout.ts's toRegion(),
 * so a perfect mapping shows a small positive width/height delta and an IoU
 * just under 1.0, not exactly 1.0.
 */

import { CARD_SLOTS } from "../../core/state";
import type { CardSlot } from "../../core/types";
import type { CardRegion } from "./tableLayout";
import type { CardRecognitionResult, RecognitionRoi } from "./cardRecognition";
import type { CssRect, ViewportMetrics } from "./viewportMetrics";

export interface SlotObservation {
  slot: CardSlot;
  region: CardRegion | null;
  crop: { width: number; height: number } | null;
  result: CardRecognitionResult | null;
}

export interface FrameEnvironment {
  /** window.innerWidth / innerHeight at capture time, in CSS px. Null when the page could not be asked. */
  viewportWidth: number | null;
  viewportHeight: number | null;
  /** documentElement.clientWidth / clientHeight (viewport minus any scrollbar). */
  clientWidth: number | null;
  clientHeight: number | null;
  devicePixelRatio: number | null;
  imageWidth: number;
  imageHeight: number;
  /** chrome.tabs.get's reported tab size, for comparison only. */
  tabWidth: number | null;
  tabHeight: number | null;
  /** Captured image pixels per viewport CSS pixel. */
  scaleX: number | null;
  scaleY: number | null;
  /** scaleX / devicePixelRatio - about 1 when the capture is at the display's native resolution. */
  scaleVsDevicePixelRatio: number | null;
  rendering: ViewportMetrics["rendering"] | null;
  metricsAvailable: boolean;
}

export interface MappingCheck {
  domRectCss: CssRect;
  /** domRectCss scaled into captured-image pixels. */
  expectedImageRect: CssRect;
  /** detected region minus expectedImageRect, in image px (positive width/height = detection is larger). */
  delta: { left: number; top: number; width: number; height: number };
  iou: number;
}

export interface SlotDiagnostic {
  slot: CardSlot;
  detected: boolean;
  region: CardRegion | null;
  crop: { width: number; height: number } | null;
  rankRoi: RecognitionRoi | null;
  suitRoi: RecognitionRoi | null;
  rank: string | null;
  suit: string | null;
  card: string | null;
  confidence: number | null;
  confident: boolean | null;
  failureReason: string | null;
  mapping: MappingCheck | null;
}

export interface FrameDiagnostic {
  environment: FrameEnvironment;
  coordinateMapping: {
    transform: string;
    slotsChecked: number;
    meanIou: number | null;
    note: string;
  };
  slots: SlotDiagnostic[];
}

export interface FrameDiagnosticInput {
  image: { width: number; height: number };
  metrics: ViewportMetrics | null;
  tab: { width?: number; height?: number } | null;
  slots: readonly SlotObservation[];
}

function round(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function roundRect(rect: CssRect): CssRect {
  return { left: round(rect.left, 1), top: round(rect.top, 1), width: round(rect.width, 1), height: round(rect.height, 1) };
}

/** Intersection over union of two rectangles, 0..1. */
export function intersectionOverUnion(a: CssRect, b: CssRect): number {
  const x1 = Math.max(a.left, b.left);
  const y1 = Math.max(a.top, b.top);
  const x2 = Math.min(a.left + a.width, b.left + b.width);
  const y2 = Math.min(a.top + a.height, b.top + b.height);
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.width * a.height + b.width * b.height - intersection;
  return union > 0 ? intersection / union : 0;
}

function buildEnvironment(input: FrameDiagnosticInput): FrameEnvironment {
  const { image, metrics, tab } = input;
  const usable = metrics !== null && metrics.innerWidth > 0 && metrics.innerHeight > 0;
  const scaleX = usable ? image.width / metrics.innerWidth : null;
  const scaleY = usable ? image.height / metrics.innerHeight : null;
  const dpr = metrics && metrics.devicePixelRatio > 0 ? metrics.devicePixelRatio : null;
  return {
    viewportWidth: metrics?.innerWidth ?? null,
    viewportHeight: metrics?.innerHeight ?? null,
    clientWidth: metrics?.clientWidth ?? null,
    clientHeight: metrics?.clientHeight ?? null,
    devicePixelRatio: metrics?.devicePixelRatio ?? null,
    imageWidth: image.width,
    imageHeight: image.height,
    tabWidth: tab?.width ?? null,
    tabHeight: tab?.height ?? null,
    scaleX: scaleX === null ? null : round(scaleX, 4),
    scaleY: scaleY === null ? null : round(scaleY, 4),
    scaleVsDevicePixelRatio: scaleX !== null && dpr !== null ? round(scaleX / dpr, 4) : null,
    rendering: metrics?.rendering ?? null,
    metricsAvailable: metrics !== null,
  };
}

function checkMapping(
  region: CardRegion,
  domRect: CssRect,
  scaleX: number,
  scaleY: number,
): MappingCheck {
  const expected: CssRect = {
    left: domRect.left * scaleX,
    top: domRect.top * scaleY,
    width: domRect.width * scaleX,
    height: domRect.height * scaleY,
  };
  const detected: CssRect = { left: region.left, top: region.top, width: region.width, height: region.height };
  return {
    domRectCss: roundRect(domRect),
    expectedImageRect: roundRect(expected),
    delta: {
      left: round(detected.left - expected.left, 1),
      top: round(detected.top - expected.top, 1),
      width: round(detected.width - expected.width, 1),
      height: round(detected.height - expected.height, 1),
    },
    iou: round(intersectionOverUnion(expected, detected), 3),
  };
}

export function buildFrameDiagnostic(input: FrameDiagnosticInput): FrameDiagnostic {
  const environment = buildEnvironment(input);
  const { scaleX, scaleY } = environment;
  const canMap = scaleX !== null && scaleY !== null;

  const slots: SlotDiagnostic[] = CARD_SLOTS.map((slot) => {
    const observation = input.slots.find((entry) => entry.slot === slot);
    const region = observation?.region ?? null;
    const result = observation?.result ?? null;
    const domRect = input.metrics?.slotRects[slot];

    let failureReason: string | null = null;
    if (!region) failureReason = "no card region detected for this slot";
    else if (!result) failureReason = "region detected but the recognizer was not run";
    else failureReason = result.failureReason ?? null;

    return {
      slot,
      detected: region !== null,
      region,
      crop: observation?.crop ?? null,
      rankRoi: result?.rankRoi ?? null,
      suitRoi: result?.suitRoi ?? null,
      rank: result?.rank ?? null,
      suit: result?.suit ?? null,
      card: result?.card ?? null,
      confidence: result ? round(result.confidence, 4) : null,
      confident: result ? result.confident : null,
      failureReason,
      mapping: region && domRect && canMap ? checkMapping(region, domRect, scaleX, scaleY) : null,
    };
  });

  const checked = slots.filter((entry) => entry.mapping !== null);
  const meanIou = checked.length > 0 ? round(checked.reduce((sum, entry) => sum + (entry.mapping?.iou ?? 0), 0) / checked.length, 3) : null;

  let transform: string;
  let note: string;
  if (!canMap) {
    transform = "unavailable - the page did not report its viewport size";
    note = "No viewport metrics: the screenshot pipeline ran on the image alone, but the DOM-to-image mapping could not be checked.";
  } else if (checked.length === 0) {
    transform = `imagePx = viewportCssPx x (${scaleX}, ${scaleY})`;
    note =
      "The page reported no [data-slot] rectangles (cards are not DOM elements here, or none are visible), so there is nothing to compare detected regions against.";
  } else {
    transform = `imagePx = viewportCssPx x (${scaleX}, ${scaleY})`;
    note =
      "Compared each reported slot rectangle, scaled by that transform, with the detected region. Detected regions are padded by tableLayout.toRegion(), so a small positive width/height delta and an IoU just under 1.0 is expected for a correct mapping.";
  }

  return {
    environment,
    coordinateMapping: { transform, slotsChecked: checked.length, meanIou, note },
    slots,
  };
}
