/**
 * Phase 27B integration: the adapter's recognition stage (layoutToReading) dispatches on an
 * explicit recognition profile. Frames are composed from the corpus crops - the crops the
 * unmodified production region detector produced on the live-like fixture and the practice-style
 * text cards - so what is exercised is the real adapter code path from detected regions to
 * the {seen, reads} contract, with the fixture's template snapshots standing in for the
 * Canvas-built templates.
 *
 * This is a synthetic fixture drawn by us. Passing it says nothing about any real external
 * card artwork.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CARD_SLOTS } from "../../core/state";
import type { CardSlot } from "../../core/types";
import { recognizeCard } from "./cardRecognition";
import { DEFAULT_RECOGNITION_PROFILE, ENVIRONMENT_PROFILES, profileForEnvironment, type ProfileTemplateSource } from "./recognitionProfiles";
import { recognizeStackedCard } from "./stackedIndexRecognition";
import { corpusGroup, loadProfileTemplateSource, type CorpusEntry } from "./stackedIndexCorpus.testutil";
import { layoutToReading } from "./visualPracticeAdapter";
import type { CardRegion } from "./tableLayout";

const source = loadProfileTemplateSource();

/** Lays the crops (one per slot) out on one felt-coloured frame; the regions are exactly where the crops went. */
function composeFrame(entries: readonly CorpusEntry[]) {
  const gap = 12;
  const width = entries.reduce((n, e) => n + e.crop.width + gap, gap);
  const height = Math.max(...entries.map((e) => e.crop.height)) + 2 * gap;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([20, 70, 45, 255], i);
  const regions: Partial<Record<CardSlot, CardRegion>> = {};
  let x = gap;
  for (const e of entries) {
    for (let row = 0; row < e.crop.height; row++) {
      data.set(e.crop.data.subarray(row * e.crop.width * 4, (row + 1) * e.crop.width * 4), ((gap + row) * width + x) * 4);
    }
    regions[e.slot as CardSlot] = { left: x, top: gap, width: e.crop.width, height: e.crop.height };
    x += e.crop.width + gap;
  }
  const image = { data, width, height };
  const layout = { regions, cardHeight: entries[0].crop.height, found: entries.length };
  return { image, layout, truth: Object.fromEntries(entries.map((e) => [e.slot, e.card])) as Record<string, string | null> };
}

/** The pip-art frames: every frame of the pristine corpus is one 9-slot table. */
const pipFrames = [...new Set(corpusGroup("pristine").map((e) => e.frame))].map((frame) => corpusGroup("pristine").filter((e) => e.frame === frame));
const textFrame = corpusGroup("textStyle");
const ctx = { metrics: null, tab: null } as const;

describe("adapter dispatch: the text profile", () => {
  it("is what you get with no profile at all (the default), and reads the practice-style text cards 9/9", () => {
    expect(DEFAULT_RECOGNITION_PROFILE).toBe("text");
    expect(textFrame).toHaveLength(9);
    const f = composeFrame(textFrame);
    const result = layoutToReading(f.layout, f.image, ctx, source);
    expect(result.diagnostics.recognitionProfile).toBe("text");
    for (const slot of CARD_SLOTS) {
      expect(result.reading.reads[slot], slot).toMatchObject({ present: true, card: f.truth[slot], confident: true });
      expect(result.reading.seen[slot]).toBe(f.truth[slot]);
    }
  });

  it("an explicit 'text' profile is identical to the default", () => {
    const f = composeFrame(textFrame);
    const a = layoutToReading(f.layout, f.image, ctx, source);
    const b = layoutToReading(f.layout, f.image, { ...ctx, profile: "text" }, source);
    expect(b.reading).toEqual(a.reading);
  });

  it("reads each slot exactly as the unchanged recognizeCard does on the same crop", () => {
    const f = composeFrame(textFrame);
    const result = layoutToReading(f.layout, f.image, { ...ctx, profile: "text" }, source);
    for (const e of textFrame) {
      const direct = recognizeCard(e.crop, source.text());
      expect(result.reading.reads[e.slot as CardSlot]).toMatchObject({ card: direct.card, confidence: direct.confidence, confident: direct.confident });
    }
  });
});

describe("adapter dispatch: the stackedIndex profile", () => {
  it("attempts a stacked read on all 9 slots of every pip frame, and is never confidently wrong", () => {
    expect(pipFrames.length).toBeGreaterThanOrEqual(6);
    let confidentCorrect = 0;
    let total = 0;
    for (const entries of pipFrames) {
      expect(entries).toHaveLength(9);
      const f = composeFrame(entries);
      const result = layoutToReading(f.layout, f.image, { ...ctx, profile: "stackedIndex" }, source);
      expect(result.diagnostics.recognitionProfile).toBe("stackedIndex");
      for (const slot of CARD_SLOTS) {
        const read = result.reading.reads[slot];
        expect(read.present, `${entries[0].frame} ${slot}`).toBe(true); // a recognition attempt was made
        expect(read.confident && read.card !== f.truth[slot], `${entries[0].frame} ${slot}: ${read.card} vs ${f.truth[slot]}`).toBe(false);
        total++;
        if (read.confident && read.card === f.truth[slot]) confidentCorrect++;
      }
    }
    expect(total).toBe(54);
    expect(confidentCorrect).toBeGreaterThanOrEqual(51); // the approved result: 51/54, the rest spade-gated
  });

  it("reads each slot exactly as recognizeStackedCard does on the same crop", () => {
    const f = composeFrame(pipFrames[0]);
    const result = layoutToReading(f.layout, f.image, { ...ctx, profile: "stackedIndex" }, source);
    for (const e of pipFrames[0]) {
      const direct = recognizeStackedCard(e.crop, source.stackedIndex());
      expect(result.reading.reads[e.slot as CardSlot]).toMatchObject({
        card: direct.card,
        confidence: direct.confidence,
        confident: direct.confident,
        rankMargin: direct.rankMargin,
        suitMargin: direct.suitMargin,
      });
    }
  });
});

describe("adapter dispatch: no fallback between profiles", () => {
  const confidentSlots = (frame: readonly CorpusEntry[], profile: "text" | "stackedIndex") => {
    const f = composeFrame(frame);
    const reads = layoutToReading(f.layout, f.image, { ...ctx, profile }, source).reading.reads;
    return CARD_SLOTS.filter((slot) => reads[slot].confident);
  };

  it("pip cards under the text profile are not read confidently (and not handed to the stacked recogniser)", () => {
    for (const frame of pipFrames) expect(confidentSlots(frame, "text")).toEqual([]);
  });

  it("text cards under the stackedIndex profile are not read confidently (and not handed to the text recogniser)", () => {
    expect(confidentSlots(textFrame, "stackedIndex")).toEqual([]);
  });

  it("builds only the templates of the profile in use", () => {
    const calls: string[] = [];
    const spy: ProfileTemplateSource = {
      text: () => (calls.push("text"), source.text()),
      stackedIndex: () => (calls.push("stackedIndex"), source.stackedIndex()),
    };
    const f = composeFrame(pipFrames[0]);
    layoutToReading(f.layout, f.image, { ...ctx, profile: "stackedIndex" }, spy);
    expect(new Set(calls)).toEqual(new Set(["stackedIndex"]));
    calls.length = 0;
    layoutToReading(f.layout, f.image, { ...ctx, profile: "text" }, spy);
    expect(new Set(calls)).toEqual(new Set(["text"]));
  });

  it("slots with no detected region still report no card, whichever the profile", () => {
    const f = composeFrame(pipFrames[0].slice(0, 5));
    const missing = CARD_SLOTS.filter((s) => !(s in f.layout.regions));
    expect(missing.length).toBe(4);
    for (const profile of ["text", "stackedIndex"] as const) {
      const reads = layoutToReading(f.layout, f.image, { ...ctx, profile }, source).reading.reads;
      for (const slot of missing) expect(reads[slot]).toEqual({ present: false, card: null, confidence: 0, confident: false });
    }
  });
});

describe("profile selection", () => {
  const cases: Array<[string | undefined, string]> = [
    ["http://127.0.0.1:4174/casino-practice/live-like/?spacing=74", "stackedIndex"],
    ["http://127.0.0.1:4174/casino-practice/live-like/", "stackedIndex"],
    ["http://localhost:4174/casino-practice/live-like/index.html", "stackedIndex"],
    ["http://127.0.0.1:4173/casino-practice/", "text"],
    ["http://127.0.0.1:4173/casino-practice/index.html?x=1", "text"],
    ["http://localhost:4173/casino-practice/", "text"],
    ["http://127.0.0.1:4173/demo/", "text"],
    // The fixture's path on a non-local host is NOT the fixture: default.
    ["https://example.com/casino-practice/live-like/", "text"],
    ["https://127.0.0.1.evil.example/casino-practice/live-like/", "text"],
    ["not a url", "text"],
    ["", "text"],
    [undefined, "text"],
  ];

  it("maps every environment to the same profile every time (a pure table lookup)", () => {
    for (const [url, expected] of cases) {
      for (let i = 0; i < 3; i++) expect(profileForEnvironment(url), String(url)).toBe(expected);
    }
  });

  it("only the live-like fixture is registered for stackedIndex; everything else is the default", () => {
    expect(ENVIRONMENT_PROFILES.filter((e) => e.profile === "stackedIndex").map((e) => e.id)).toEqual(["live-like-fixture"]);
    expect(ENVIRONMENT_PROFILES.every((e) => e.pathPrefix.startsWith("/casino-practice/live-like/"))).toBe(true);
  });

  it("neither recogniser reads a URL, a location or the DOM", () => {
    for (const file of ["cardRecognition.ts", "stackedIndexRecognition.ts"]) {
      const code = readFileSync(new URL(`./${file}`, import.meta.url), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/\b(location|href|document|window|chrome\.|new URL|navigator)\b/);
    }
  });
});
