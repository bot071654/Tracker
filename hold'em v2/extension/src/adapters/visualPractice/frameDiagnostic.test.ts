import { describe, expect, it } from "vitest";
import { CARD_SLOTS } from "../../core/state";
import type { CardSlot } from "../../core/types";
import type { CardRecognitionResult } from "./cardRecognition";
import { buildFrameDiagnostic, intersectionOverUnion, type SlotObservation } from "./frameDiagnostic";
import type { ViewportMetrics } from "./viewportMetrics";

// A real run's numbers: a 954 x 585 CSS-px viewport at devicePixelRatio 1.5,
// captured as a 1431 x 878 image (the dimensions the real toolbar capture
// reported) - a scale of 1431 / 954 = 1.5.
const IMAGE = { width: 1431, height: 878 };

function metrics(overrides: Partial<ViewportMetrics> = {}): ViewportMetrics {
  return {
    innerWidth: 954,
    innerHeight: 585,
    clientWidth: 954,
    clientHeight: 585,
    devicePixelRatio: 1.5,
    rendering: { domSlotCount: 1, canvasCount: 0, videoCount: 0, likely: "dom" },
    slotRects: { dealer_1: { left: 400, top: 30, width: 48, height: 64 } },
    ...overrides,
  };
}

// dealer_1's DOM rect x 1.5 = (600, 45.0, 72, 96.1); tableLayout.toRegion()
// then pads each side by 3% of the card, giving this detected region.
const DEALER_1_REGION = { left: 598, top: 42, width: 76, height: 102 };

const READ_8D: CardRecognitionResult = {
  present: true,
  rank: "8",
  suit: "D",
  card: "8D",
  confidence: 0.7608860278,
  confident: true,
  rankMargin: 0.2358,
  suitMargin: 0.5036,
  rankRoi: { left: 20, top: 40, width: 18, height: 24 },
  suitRoi: { left: 38, top: 44, width: 15, height: 16 },
};

function dealer1Observation(result: CardRecognitionResult | null = READ_8D): SlotObservation {
  return { slot: "dealer_1", region: DEALER_1_REGION, crop: { width: 76, height: 102 }, result };
}

function slotOf(diagnostic: ReturnType<typeof buildFrameDiagnostic>, slot: CardSlot) {
  const entry = diagnostic.slots.find((s) => s.slot === slot);
  if (!entry) throw new Error(`no ${slot} entry`);
  return entry;
}

describe("buildFrameDiagnostic - environment", () => {
  it("reports viewport, devicePixelRatio, image size and the capture scale", () => {
    const { environment } = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: { width: 954, height: 585 }, slots: [] });
    expect(environment).toMatchObject({
      viewportWidth: 954,
      viewportHeight: 585,
      devicePixelRatio: 1.5,
      imageWidth: 1431,
      imageHeight: 878,
      tabWidth: 954,
      tabHeight: 585,
      metricsAvailable: true,
    });
    expect(environment.scaleX).toBe(1.5);
    expect(environment.scaleY).toBeCloseTo(1.5009, 3);
    expect(environment.scaleVsDevicePixelRatio).toBe(1);
  });

  it("passes the rendering probe through", () => {
    const probe = { domSlotCount: 0, canvasCount: 1, videoCount: 0, likely: "canvas" as const };
    const { environment } = buildFrameDiagnostic({ image: IMAGE, metrics: metrics({ rendering: probe }), tab: null, slots: [] });
    expect(environment.rendering).toEqual(probe);
  });

  it("flags a capture that is not at the display's native resolution (scale differs from DPR)", () => {
    // Same image, but a viewport reported at 1431 CSS px wide: scale 1.0 against a DPR of 1.5.
    const { environment } = buildFrameDiagnostic({ image: IMAGE, metrics: metrics({ innerWidth: 1431 }), tab: null, slots: [] });
    expect(environment.scaleX).toBe(1);
    expect(environment.scaleVsDevicePixelRatio).toBeCloseTo(0.6667, 3);
  });

  it("still reports the image when the page could not be asked for metrics", () => {
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: null, tab: null, slots: [dealer1Observation()] });
    expect(diagnostic.environment).toMatchObject({
      metricsAvailable: false,
      viewportWidth: null,
      devicePixelRatio: null,
      scaleX: null,
      imageWidth: 1431,
      imageHeight: 878,
    });
    expect(diagnostic.coordinateMapping.slotsChecked).toBe(0);
    expect(diagnostic.coordinateMapping.transform).toMatch(/unavailable/);
    // The screenshot pipeline's own output is unaffected by missing metrics.
    expect(slotOf(diagnostic, "dealer_1")).toMatchObject({ card: "8D", detected: true });
  });
});

describe("buildFrameDiagnostic - per-slot geometry and recognition", () => {
  it("always returns all nine slots in the project's slot order", () => {
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: null, slots: [dealer1Observation()] });
    expect(diagnostic.slots.map((s) => s.slot)).toEqual([...CARD_SLOTS]);
  });

  it("reports region, crop, ROIs, rank, suit, card and rounded confidence for a detected slot", () => {
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: null, slots: [dealer1Observation()] });
    expect(slotOf(diagnostic, "dealer_1")).toMatchObject({
      detected: true,
      region: DEALER_1_REGION,
      crop: { width: 76, height: 102 },
      rankRoi: READ_8D.rankRoi,
      suitRoi: READ_8D.suitRoi,
      rank: "8",
      suit: "D",
      card: "8D",
      confidence: 0.7609,
      confident: true,
      failureReason: null,
    });
  });

  it("explains a slot with no detected region", () => {
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: null, slots: [dealer1Observation()] });
    expect(slotOf(diagnostic, "river")).toMatchObject({
      detected: false,
      region: null,
      card: null,
      confidence: null,
      failureReason: "no card region detected for this slot",
    });
  });

  it("carries the recognizer's own failure reason through", () => {
    const failed: CardRecognitionResult = {
      present: true, rank: null, suit: null, card: null, confidence: 0, confident: false,
      failureReason: "only one ink blob found - cannot split a rank from a suit",
    };
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: null, slots: [dealer1Observation(failed)] });
    const entry = slotOf(diagnostic, "dealer_1");
    expect(entry.detected).toBe(true);
    expect(entry.card).toBeNull();
    expect(entry.failureReason).toMatch(/one ink blob/);
  });

  it("notes a detected region whose recognizer never ran", () => {
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: null, slots: [dealer1Observation(null)] });
    expect(slotOf(diagnostic, "dealer_1").failureReason).toMatch(/not run/);
  });
});

describe("buildFrameDiagnostic - coordinate mapping", () => {
  it("scales the DOM rectangle into image pixels and compares it with the detected region", () => {
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: null, slots: [dealer1Observation()] });
    const mapping = slotOf(diagnostic, "dealer_1").mapping!;
    expect(mapping.domRectCss).toEqual({ left: 400, top: 30, width: 48, height: 64 });
    expect(mapping.expectedImageRect.left).toBeCloseTo(600, 0);
    expect(mapping.expectedImageRect.width).toBeCloseTo(72, 0);
    // Detection carries ~3% padding per side: starts up-left of the DOM rect and is a few px larger.
    expect(mapping.delta.left).toBeCloseTo(-2, 0);
    expect(mapping.delta.top).toBeLessThan(0);
    expect(mapping.delta.width).toBeGreaterThan(0);
    expect(mapping.delta.height).toBeGreaterThan(0);
    expect(mapping.iou).toBeGreaterThan(0.85);
    expect(mapping.iou).toBeLessThan(1);
    expect(diagnostic.coordinateMapping).toMatchObject({ slotsChecked: 1 });
    expect(diagnostic.coordinateMapping.meanIou).toBe(mapping.iou);
    expect(diagnostic.coordinateMapping.transform).toContain("1.5");
  });

  it("exposes a wrong mapping instead of hiding it: a detection in the wrong place scores a low IoU", () => {
    const wrongPlace: SlotObservation = { ...dealer1Observation(), region: { left: 900, top: 500, width: 76, height: 102 } };
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: metrics(), tab: null, slots: [wrongPlace] });
    const mapping = slotOf(diagnostic, "dealer_1").mapping!;
    expect(mapping.iou).toBe(0);
    expect(mapping.delta.left).toBeGreaterThan(200);
  });

  it("reports the mapping check as unavailable when the page exposes no slot rectangles", () => {
    const noDom = metrics({ slotRects: {}, rendering: { domSlotCount: 0, canvasCount: 1, videoCount: 0, likely: "canvas" } });
    const diagnostic = buildFrameDiagnostic({ image: IMAGE, metrics: noDom, tab: null, slots: [dealer1Observation()] });
    expect(slotOf(diagnostic, "dealer_1").mapping).toBeNull();
    expect(diagnostic.coordinateMapping.slotsChecked).toBe(0);
    expect(diagnostic.coordinateMapping.meanIou).toBeNull();
    expect(diagnostic.coordinateMapping.note).toMatch(/no \[data-slot\] rectangles/);
    // The image pipeline's result is still reported in full.
    expect(slotOf(diagnostic, "dealer_1").card).toBe("8D");
  });
});

describe("intersectionOverUnion", () => {
  const box = { left: 0, top: 0, width: 10, height: 10 };

  it("is 1 for identical rectangles and 0 for disjoint ones", () => {
    expect(intersectionOverUnion(box, box)).toBe(1);
    expect(intersectionOverUnion(box, { ...box, left: 50 })).toBe(0);
  });

  it("is 1/3 for two equal squares overlapping by half", () => {
    expect(intersectionOverUnion(box, { ...box, left: 5 })).toBeCloseTo(1 / 3, 6);
  });

  it("is 0 for a zero-area pair", () => {
    const empty = { left: 0, top: 0, width: 0, height: 0 };
    expect(intersectionOverUnion(empty, empty)).toBe(0);
  });
});
