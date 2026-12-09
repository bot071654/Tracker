import { describe, expect, it } from "vitest";
import { CARD_SLOTS } from "../../core/state";
import { collectViewportMetrics, isViewportMetrics } from "./viewportMetrics";

type Rect = { left: number; top: number; width: number; height: number };

function fakePage(options: {
  slotRects?: Record<string, Rect>;
  canvases?: number;
  videos?: number;
  innerWidth?: number;
  innerHeight?: number;
  dpr?: number;
}) {
  const slotRects = options.slotRects ?? {};
  const win = {
    innerWidth: options.innerWidth ?? 954,
    innerHeight: options.innerHeight ?? 585,
    devicePixelRatio: options.dpr ?? 1.5,
  };
  const doc = {
    documentElement: { clientWidth: (options.innerWidth ?? 954) - 15, clientHeight: options.innerHeight ?? 585 },
    querySelector(selector: string) {
      const match = /^\[data-slot="(.+)"\]$/.exec(selector);
      const rect = match ? slotRects[match[1]] : undefined;
      return rect ? { getBoundingClientRect: () => rect } : null;
    },
    querySelectorAll(selector: string) {
      if (selector === "[data-slot]") return new Array(Object.keys(slotRects).length);
      if (selector === "canvas") return new Array(options.canvases ?? 0);
      if (selector === "video") return new Array(options.videos ?? 0);
      return [];
    },
  };
  return { win, doc };
}

const CARD: Rect = { left: 400, top: 30, width: 48, height: 64 };

describe("collectViewportMetrics", () => {
  it("reports the window size, document client size and devicePixelRatio", () => {
    const { win, doc } = fakePage({ innerWidth: 954, innerHeight: 585, dpr: 1.5 });
    const metrics = collectViewportMetrics(win, doc);
    expect(metrics).toMatchObject({ innerWidth: 954, innerHeight: 585, clientWidth: 939, clientHeight: 585, devicePixelRatio: 1.5 });
  });

  it("collects a rectangle for each slot element that exists, and nothing for the rest", () => {
    const { win, doc } = fakePage({ slotRects: { dealer_1: CARD, player_2: { ...CARD, left: 500 } } });
    const metrics = collectViewportMetrics(win, doc);
    expect(Object.keys(metrics.slotRects).sort()).toEqual(["dealer_1", "player_2"]);
    expect(metrics.slotRects.dealer_1).toEqual(CARD);
    expect(metrics.rendering.domSlotCount).toBe(2);
  });

  it("skips a slot element with no size (hidden or collapsed)", () => {
    const { win, doc } = fakePage({ slotRects: { dealer_1: { ...CARD, width: 0 } } });
    expect(collectViewportMetrics(win, doc).slotRects.dealer_1).toBeUndefined();
  });

  it("classifies the rendering from what the page contains", () => {
    const domPage = fakePage({ slotRects: { dealer_1: CARD } });
    expect(collectViewportMetrics(domPage.win, domPage.doc).rendering.likely).toBe("dom");

    const canvasPage = fakePage({ canvases: 1 });
    expect(collectViewportMetrics(canvasPage.win, canvasPage.doc).rendering).toMatchObject({ likely: "canvas", canvasCount: 1, domSlotCount: 0 });

    const videoPage = fakePage({ videos: 1 });
    expect(collectViewportMetrics(videoPage.win, videoPage.doc).rendering.likely).toBe("video");

    const emptyPage = fakePage({});
    expect(collectViewportMetrics(emptyPage.win, emptyPage.doc).rendering.likely).toBe("unknown");
  });

  it("only ever looks at the nine known card slots", () => {
    const { win, doc } = fakePage({ slotRects: { not_a_slot: CARD } });
    const metrics = collectViewportMetrics(win, doc);
    expect(metrics.slotRects).toEqual({});
    expect(CARD_SLOTS).toHaveLength(9);
  });
});

describe("isViewportMetrics", () => {
  const valid = () => {
    const { win, doc } = fakePage({ slotRects: { dealer_1: CARD } });
    return collectViewportMetrics(win, doc);
  };

  it("accepts what collectViewportMetrics produces", () => {
    expect(isViewportMetrics(valid())).toBe(true);
  });

  it("rejects replies that are missing, the wrong type, or malformed", () => {
    expect(isViewportMetrics(undefined)).toBe(false);
    expect(isViewportMetrics(null)).toBe(false);
    expect(isViewportMetrics("metrics")).toBe(false);
    expect(isViewportMetrics({ ...valid(), innerWidth: Number.NaN })).toBe(false);
    expect(isViewportMetrics({ ...valid(), rendering: undefined })).toBe(false);
    expect(isViewportMetrics({ ...valid(), slotRects: undefined })).toBe(false);
  });
});
