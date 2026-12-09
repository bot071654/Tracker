/**
 * Phase 27B: stacked-index (rank above a drawn pip, mirrored second index)
 * recognition, and the explicit recognition-profile dispatch around it.
 *
 * Data: crops of the live-like fixture's pip artwork as cut by the unmodified
 * production detector (see stackedIndexCorpus.testutil.ts). The card labels and
 * index rectangles are the fixture's own ground truth.
 *
 * What these tests do and do not show: they show the algorithm reads the
 * stacked-index layout this fixture draws, with templates synthesized to fit it,
 * and rejects what it should not read. They do NOT show compatibility with any
 * real external card artwork - that fixture art was written by us.
 *
 * Set STACKED_REPORT=<file> to also write the accuracy breakdown as JSON.
 */

import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recognizeCard, type CardRecognitionResult, type CardTemplates, type Glyph, type RawCrop } from "./cardRecognition";
import {
  DEFAULT_RECOGNITION_PROFILE,
  profileForEnvironment,
  recognizeWithProfile,
  type ProfileTemplateSource,
} from "./recognitionProfiles";
import {
  BAR_ASPECT,
  analyzeStackedIndex,
  classifySuitStructure,
  recognizeStackedCard,
  serializeTemplates,
  templatesFromSerialized,
  type SerializedStackedTemplates,
  type StackedIndexTemplates,
} from "./stackedIndexRecognition";
import {
  addGrain,
  boxBlur,
  corpusGroup,
  fillRect,
  flipHorizontal,
  flipVertical,
  loadJson,
  lowContrast,
  overlapFromRight,
  rotateCrop,
  type CorpusEntry,
  type Rect,
} from "./stackedIndexCorpus.testutil";

// ---- shared fixtures -------------------------------------------------------------------------------

const stackedTemplates: StackedIndexTemplates = templatesFromSerialized(loadJson<SerializedStackedTemplates>("stacked-templates.json"));

function loadTextTemplates(): CardTemplates {
  const json = loadJson<{ ranks: Record<string, number[]>; suits: Record<string, number[]> }>("text-templates.json");
  const toMap = (rec: Record<string, number[]>) => new Map<string, Glyph>(Object.entries(rec).map(([k, v]) => [k, { grid: Float32Array.from(v) }]));
  return { ranks: toMap(json.ranks), suits: toMap(json.suits) };
}
const textTemplates = loadTextTemplates();

const source: ProfileTemplateSource = { text: () => textTemplates, stackedIndex: () => stackedTemplates };
const stacked = (crop: RawCrop) => recognizeStackedCard(crop, stackedTemplates);

const pristine = corpusGroup("pristine");
const tilted = corpusGroup("tilt");
const jpeg = corpusGroup("jpeg");
const noise = corpusGroup("noise");
const textStyle = corpusGroup("textStyle");
const backs = corpusGroup("back");
const empties = corpusGroup("empty");

interface Tally {
  total: number;
  confidentCorrect: number;
  confidentWrong: number;
  /** Read the right card but the gates (unchanged) refused it. */
  correctUnconfident: number;
  /** Not confident and not the right card (includes no card at all). */
  rejected: number;
  wrong: Array<{ id: string; truth: string | null; read: string | null; confidence: number }>;
}

function tally(entries: ReadonlyArray<{ id: string; card: string | null; crop: RawCrop }>, read: (crop: RawCrop) => CardRecognitionResult): Tally {
  const t: Tally = { total: entries.length, confidentCorrect: 0, confidentWrong: 0, correctUnconfident: 0, rejected: 0, wrong: [] };
  for (const e of entries) {
    const r = read(e.crop);
    if (r.confident && r.card === e.card) t.confidentCorrect++;
    else if (r.confident) {
      t.confidentWrong++;
      t.wrong.push({ id: e.id, truth: e.card, read: r.card, confidence: r.confidence });
    } else if (r.card !== null && r.card === e.card) t.correctUnconfident++;
    else t.rejected++;
  }
  return t;
}

/**
 * The one known, deliberate limitation (see the report in the Phase 27B notes): a spade's pip
 * correlates with the club template at ~0.93-0.95, so its suit margin lands at 0.03-0.04 against
 * the unchanged 0.05 gate. The card is READ correctly but not accepted. A test that tolerates a
 * miss tolerates exactly this and nothing else: right card, spade, refused for the suit margin
 * (or the silhouette veto) alone - never a wrong card, never a rank problem, never a no-read.
 */
function isKnownSpadeGating(truth: string | null, r: CardRecognitionResult): boolean {
  return (
    truth !== null &&
    truth.endsWith("S") &&
    !r.confident &&
    r.card === truth &&
    /^suit margin [\d.]+ below [\d.]+(; suit silhouette .*)?$|^suit silhouette .*$/.test(r.failureReason ?? "")
  );
}

/** Everything that is not confidently right must be the known spade gating. */
function unexplainedMisses(entries: ReadonlyArray<{ id: string; card: string | null; crop: RawCrop }>, read: (crop: RawCrop) => CardRecognitionResult) {
  return entries
    .map((e) => ({ e, r: read(e.crop) }))
    .filter(({ e, r }) => !(r.confident && r.card === e.card) && !isKnownSpadeGating(e.card, r))
    .map(({ e, r }) => ({ id: e.id, truth: e.card, read: r.card, confident: r.confident, reason: r.failureReason }));
}

const centreOf = (r: { left: number; top: number; width: number; height: number }) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const inside = (p: { x: number; y: number }, rect: Rect, grow = 0) =>
  p.x >= rect[0] - grow && p.x <= rect[0] + rect[2] + grow && p.y >= rect[1] - grow && p.y <= rect[1] + rect[3] + grow;
function iou(a: { left: number; top: number; width: number; height: number }, b: Rect): number {
  const x1 = Math.max(a.left, b[0]);
  const y1 = Math.max(a.top, b[1]);
  const x2 = Math.min(a.left + a.width, b[0] + b[2]);
  const y2 = Math.min(a.top + a.height, b[1] + b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.width * a.height + b[2] * b[3] - inter);
}
/** The same rect reflected through the crop's centre: where the mirrored second index sits. */
const mirrored = (r: Rect, crop: RawCrop): Rect => [crop.width - (r[0] + r[2]), crop.height - (r[1] + r[3]), r[2], r[3]];

// ---- 1. the text recognizer is unchanged, and still cannot read this artwork -------------------------

describe("text profile: existing recognizer", () => {
  it("fails the pip-art fixture: no pristine crop is read confidently and correctly", () => {
    const t = tally(pristine, (c) => recognizeCard(c, textTemplates));
    expect(t.confidentCorrect).toBe(0);
    expect(t.confidentWrong).toBe(0); // it fails safe: low confidence, not a wrong confident read
  });

  it("still reads the practice-page-style text cards (9/9 confident and correct)", () => {
    expect(textStyle).toHaveLength(9);
    const t = tally(textStyle, (c) => recognizeCard(c, textTemplates));
    expect(t.confidentCorrect).toBe(9);
  });

  it("recognizeWithProfile('text') is exactly recognizeCard - same result object contents", () => {
    for (const e of [...textStyle, ...pristine.slice(0, 12), ...backs, ...empties]) {
      expect(recognizeWithProfile("text", e.crop, source)).toEqual(recognizeCard(e.crop, textTemplates));
    }
  });

  it("the default profile is text", () => {
    expect(DEFAULT_RECOGNITION_PROFILE).toBe("text");
    expect(profileForEnvironment(undefined)).toBe("text");
    expect(profileForEnvironment("http://127.0.0.1:4173/casino-practice/")).toBe("text");
    expect(profileForEnvironment("https://example.com/")).toBe("text");
  });
});

// ---- profile dispatch ----------------------------------------------------------------------------------

describe("profile dispatch", () => {
  it("the live-like fixture environment selects stackedIndex", () => {
    expect(profileForEnvironment("http://127.0.0.1:4174/casino-practice/live-like/?spacing=74")).toBe("stackedIndex");
  });

  it("recognizeWithProfile('stackedIndex') is exactly recognizeStackedCard", () => {
    for (const e of pristine.slice(0, 12)) {
      expect(recognizeWithProfile("stackedIndex", e.crop, source)).toEqual(stacked(e.crop));
    }
  });

  it("builds only the templates of the profile in use", () => {
    const calls: string[] = [];
    const spy: ProfileTemplateSource = {
      text: () => (calls.push("text"), textTemplates),
      stackedIndex: () => (calls.push("stackedIndex"), stackedTemplates),
    };
    recognizeWithProfile("text", textStyle[0].crop, spy);
    expect(calls).toEqual(["text"]);
    recognizeWithProfile("stackedIndex", pristine[0].crop, spy);
    expect(calls).toEqual(["text", "stackedIndex"]);
  });

  it("a wrong profile rejects instead of falling back to the other algorithm", () => {
    // Text-style cards through the stacked recognizer: never a confident read.
    const wrongStacked = tally(textStyle, (c) => recognizeWithProfile("stackedIndex", c, source));
    expect(wrongStacked.confidentCorrect).toBe(0);
    expect(wrongStacked.confidentWrong).toBe(0);
    // Pip cards through the text recognizer: never a confident read.
    const wrongText = tally(pristine, (c) => recognizeWithProfile("text", c, source));
    expect(wrongText.confidentCorrect + wrongText.confidentWrong).toBe(0);
  });
});

// ---- 2-4. where the stacked recognizer looks -----------------------------------------------------------

describe("stacked index: regions", () => {
  const withRois = pristine.map((e) => ({ e, r: stacked(e.crop) })).filter(({ r }) => r.rankRoi && r.suitRoi);

  it("finds a rank and a suit region on every pristine crop", () => {
    expect(withRois).toHaveLength(pristine.length);
  });

  it("the rank ROI lands on the upper-left index (centre inside the ground-truth rank rect, 3px tolerance)", () => {
    const misses = withRois.filter(({ e, r }) => !inside(centreOf(r.rankRoi!), e.rankRect!, 3)).map(({ e }) => e.id);
    expect(misses).toEqual([]);
  });

  it("the suit ROI lands on the pip below the rank (IoU with the drawn pip >= 0.5, and below the rank)", () => {
    const bad = withRois.filter(({ e, r }) => iou(r.suitRoi!, e.suitRect!) < 0.5 || r.suitRoi!.top < r.rankRoi!.top + r.rankRoi!.height - 1).map(({ e }) => e.id);
    expect(bad).toEqual([]);
  });

  it("neither ROI touches the mirrored bottom-right index", () => {
    const touching = withRois
      .filter(({ e, r }) => {
        const rankMirror = mirrored(e.rankRect!, e.crop);
        const suitMirror = mirrored(e.suitRect!, e.crop);
        return iou(r.rankRoi!, rankMirror) > 0 || iou(r.suitRoi!, suitMirror) > 0 || iou(r.rankRoi!, suitMirror) > 0 || iou(r.suitRoi!, rankMirror) > 0;
      })
      .map(({ e }) => e.id);
    expect(touching).toEqual([]);
  });

  it("separates the primary index from the secondary one by the card's 180-degree symmetry", () => {
    for (const e of pristine.slice(0, 20)) {
      const a = analyzeStackedIndex(e.crop);
      expect(a.failure, e.id).toBeNull();
      const mid = a.centre;
      for (const b of a.primary) expect(b.left + (b.right - b.left) / 2, e.id).toBeLessThan(mid.x);
      expect(a.secondary.length, e.id).toBeGreaterThan(0);
      for (const b of a.secondary) expect(b.left + (b.right - b.left) / 2, e.id).toBeGreaterThan(mid.x);
      expect(a.symmetry, e.id).toBeGreaterThanOrEqual(0.35);
    }
  });

  it("ignores the mid-card barcode bars", () => {
    for (const e of pristine.slice(0, 20)) {
      const a = analyzeStackedIndex(e.crop);
      // The bars themselves are found as grey "hidden" pixels, not as blobs ...
      expect(a.hidden.some((v) => v === 1), `${e.id} found no barcode bar pixels`).toBe(true);
      for (const b of [...a.primary, ...a.secondary]) {
        const w = b.right - b.left + 1;
        const h = b.bottom - b.top + 1;
        // ... and no kept blob is flat like a bar. A heart's upper slab (two lobes, ~2.5:1 upright and
        // up to ~2.9:1 once a tilted card is rotated upright) is a glyph and must NOT be dropped as one.
        expect(w > BAR_ASPECT * h && h < 0.12 * e.crop.height, `${e.id} kept a flat wide bar`).toBe(false);
      }
    }
  });
});

// ---- 5-7. recognition accuracy ------------------------------------------------------------------------

describe("stacked index: recognition", () => {
  it("reads the named cards 2D 3D 6S 8D 8S 9C QD QH correctly - confidently, bar the known spade gating", () => {
    for (const card of ["2D", "3D", "6S", "8D", "8S", "9C", "QD", "QH"]) {
      const matches = pristine.filter((e) => e.card === card);
      expect(matches.length, card).toBeGreaterThan(0);
      for (const e of matches) {
        const r = stacked(e.crop);
        expect(r.card, e.id).toBe(card);
        if (!card.endsWith("S")) expect(r.confident, e.id).toBe(true);
        else expect(r.confident || isKnownSpadeGating(card, r), e.id).toBe(true);
      }
    }
  });

  it("covers all 52 cards in the pristine corpus", () => {
    expect(new Set(pristine.map((e) => e.card)).size).toBe(52);
  });

  it("pristine: zero confident-wrong, and every miss is the known spade gating", () => {
    const t = tally(pristine, stacked);
    expect(t.wrong).toEqual([]);
    expect(unexplainedMisses(pristine, stacked)).toEqual([]);
    // Every heart, diamond and club is read confidently and correctly.
    const nonSpades = pristine.filter((e) => !e.card!.endsWith("S"));
    expect(nonSpades.length).toBeGreaterThan(0);
    expect(tally(nonSpades, stacked)).toMatchObject({ confidentCorrect: nonSpades.length, confidentWrong: 0 });
    // And the spades are not getting worse: 51 of 54 pristine cards confident today.
    expect(t.confidentCorrect).toBeGreaterThanOrEqual(51);
  });

  it("reads all four 10s (a two-digit rank above its pip), the 10 of spades bar the known spade gating", () => {
    const tens = pristine.filter((e) => e.card!.startsWith("10"));
    expect(new Set(tens.map((e) => e.card)).size).toBe(4);
    for (const e of tens) {
      const r = stacked(e.crop);
      expect(r.card, e.id).toBe(e.card);
      expect(r.confident || isKnownSpadeGating(e.card, r), e.id).toBe(true);
      if (!e.card!.endsWith("S")) expect(r.confident, e.id).toBe(true);
    }
  });

  it("reads every heart confidently and correctly on every tilted and pristine crop (a heart's upper slab must survive deskew)", () => {
    // Regression: rotating a tilted card upright shaved a row off the heart's upper slab, a "flat bar"
    // filter then dropped it, and the half-heart left read as a confident diamond (10H -> 10D).
    const hearts = [...pristine, ...tilted, ...jpeg, ...noise].filter((e) => e.card!.endsWith("H"));
    expect(hearts.length).toBe([...pristine, ...tilted, ...jpeg, ...noise].filter((e) => e.card!.endsWith("H")).length);
    expect(new Set(hearts.map((e) => e.group)).size).toBe(4); // pristine, tilt, jpeg and noise all contribute
    expect(pristine.find((e) => e.id === "c52-a4-river")!.card).toBe("10H");
    const t = tally(hearts, stacked);
    expect(t.wrong).toEqual([]);
    expect(t.confidentCorrect).toBe(hearts.length);
  });

  it("deskew never turns a card the upright read gets right into a confident-wrong read", () => {
    for (const e of [...pristine, ...tilted]) {
      const upright = recognizeStackedCard(e.crop, stackedTemplates, { deskew: false });
      const deskewed = recognizeStackedCard(e.crop, stackedTemplates, { deskew: true });
      expect(deskewed.confident && deskewed.card !== e.card, `${e.id} deskewed`).toBe(false);
      expect(upright.confident && upright.card !== e.card, `${e.id} not deskewed`).toBe(false);
    }
  });

  it("reads tilted cards (board cards at up to 7.5 degrees): zero wrong, every miss the known spade gating", () => {
    expect(tilted.some((e) => Math.abs(e.angleDeg ?? 0) >= 5)).toBe(true);
    const t = tally(tilted, stacked);
    expect(t.wrong).toEqual([]);
    expect(unexplainedMisses(tilted, stacked)).toEqual([]);
    expect(t.confidentCorrect).toBeGreaterThanOrEqual(52); // 52 of 54 today; 48 without deskew
  });

  it("never reads a wrong card confidently on any rotation (extra tilt of -18..+18 degrees on top of the crop's own)", () => {
    const wrong: string[] = [];
    let confidentCorrect = 0;
    let total = 0;
    for (const degrees of [-18, -14, -10, -7.5, -5, -3, -1.5, 1.5, 3, 5, 7.5, 10, 14, 18]) {
      for (const e of pristine) {
        const r = stacked(rotateCrop(e.crop, degrees));
        total++;
        if (r.confident && r.card === e.card) confidentCorrect++;
        else if (r.confident) wrong.push(`${e.id}@${degrees}: ${e.card} -> ${r.card}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(confidentCorrect / total).toBeGreaterThanOrEqual(0.7); // 76% measured; the point is the zero above
  });

  it("never reads a wrong card confidently on compressed or noisy captures; misses are only the known spade gating", () => {
    const t = tally([...jpeg, ...noise], stacked);
    expect(t.wrong).toEqual([]);
    expect(unexplainedMisses([...jpeg, ...noise], stacked)).toEqual([]);
    expect(t.confidentCorrect / t.total).toBeGreaterThanOrEqual(0.85); // 32 of 36 today
  });

  it("derives the card from whichever templates it is given (swapped suit labels swap the answer)", () => {
    const swapped: StackedIndexTemplates = {
      ranks: stackedTemplates.ranks,
      suits: new Map([
        ["C", stackedTemplates.suits.get("S")!],
        ["S", stackedTemplates.suits.get("C")!],
        ["D", stackedTemplates.suits.get("H")!],
        ["H", stackedTemplates.suits.get("D")!],
      ]),
    };
    const e = pristine.find((x) => x.card === "8D")!;
    expect(recognizeStackedCard(e.crop, swapped).card).toBe("8H");
  });

  it("templates survive a serialize / parse round trip with identical results", () => {
    const again = templatesFromSerialized(JSON.parse(JSON.stringify(serializeTemplates(stackedTemplates))));
    for (const e of pristine.slice(0, 15)) expect(recognizeStackedCard(e.crop, again)).toEqual(stacked(e.crop));
  });
});

// ---- structural suit check ----------------------------------------------------------------------------

describe("structural suit check", () => {
  it("classifies each suit's own template as that suit", () => {
    for (const suit of ["H", "D", "C", "S"]) {
      const verdict = classifySuitStructure(stackedTemplates.suits.get(suit)![0].grid, suit === "H" || suit === "D");
      expect(verdict.suit, suit).toBe(suit);
    }
  });

  it("never classifies a red grid as a black suit or the reverse", () => {
    for (const suit of ["H", "D"]) expect(["H", "D", null]).toContain(classifySuitStructure(stackedTemplates.suits.get(suit)![0].grid, true).suit);
    for (const suit of ["C", "S"]) expect(["C", "S", null]).toContain(classifySuitStructure(stackedTemplates.suits.get(suit)![0].grid, false).suit);
  });

  it("abstains on a featureless blob rather than guessing", () => {
    const blob = new Float32Array(32 * 44).fill(0);
    for (let y = 10; y < 34; y++) for (let x = 6; x < 26; x++) blob[y * 32 + x] = 1;
    expect(classifySuitStructure(blob, true).suit).toBeNull();
  });
});

// ---- 8-11. overlap, occlusion, and inputs that must be rejected -----------------------------------------

const sample = pristine.filter((_, i) => i % 2 === 0).slice(0, 27); // 27 varied cards incl. 10s

describe("stacked index: overlap and partial occlusion", () => {
  const coverCards = [pristine[5], pristine[17], pristine[40]];
  const overlapped = (share: number) =>
    pristine.flatMap((e) =>
      coverCards.filter((c) => c.id !== e.id).map((c) => ({ ...e, id: `${e.id}+${Math.round(share * 100)}%by:${c.id}`, crop: overlapFromRight(e.crop, c.crop, Math.round(e.crop.width * share)) })),
    );

  it("reads a card a neighbour overlaps by about a tenth of its width (the fixture's board overlap)", () => {
    // The neighbour clips the mirrored index's outer edge; the primary index is untouched.
    for (const share of [0.05, 0.1]) {
      const entries = overlapped(share);
      const t = tally(entries, stacked);
      expect(t.wrong, `${share}`).toEqual([]);
      expect(t.confidentCorrect / t.total, `${share}`).toBeGreaterThanOrEqual(0.9); // 94-96% measured
      expect(unexplainedMisses(entries, stacked), `${share}`).toEqual([]);
    }
  });

  it("never reads a wrong card confidently at ANY overlap from 5% to 60% (over three different covering cards)", () => {
    // Regression: at 45% the 'card face' is the 43-column sliver left of the neighbour, whose centre sits far
    // left of the real one. The "0" of a 10 fell on the wrong side of it and a lone "1" read as a 4 (10H -> 4H);
    // a heart's upper slab, wider than 45% of that sliver, was dropped as 'too big a glyph' and 6H read as 6D.
    // Readability past about 10% is NOT claimed: a card that is mostly hidden has to be refused, and is.
    const wrong: string[] = [];
    for (const share of [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.6]) {
      wrong.push(...tally(overlapped(share), stacked).wrong.map((w) => `${w.id}: ${w.truth} -> ${w.read}`));
    }
    expect(wrong).toEqual([]);
  });

  it("refuses a card half-hidden by its neighbour instead of reading the half it can see", () => {
    for (const id of ["c52-a4-river", "c52-a3-dealer_1"]) {
      // 10H and 6H: the two cards the old code misread at 45%.
      const e = pristine.find((x) => x.id === id)!;
      const r = stacked(overlapFromRight(e.crop, pristine[5].crop, Math.round(e.crop.width * 0.45)));
      expect(r.confident && r.card !== e.card, `${id} ${e.card} read as ${r.card}`).toBe(false);
      expect(r.confident, id).toBe(false);
    }
  });

  it("refuses an index with ink right beside it that was left out of it", () => {
    // 10H whose neighbour hides the right half: only the "1" stays inside the face's (false) centre.
    const e = pristine.find((x) => x.id === "c52-a4-river")!;
    const a = analyzeStackedIndex(overlapFromRight(e.crop, pristine[5].crop, Math.round(e.crop.width * 0.45)));
    expect(a.failure).not.toBeNull();
  });

  it("does not read a card whose primary rank is hidden", () => {
    const hidden = sample.map((e) => ({ ...e, crop: fillRect(e.crop, [e.rankRect![0] - 2, e.rankRect![1] - 2, e.rankRect![2] + 4, e.rankRect![3] + 4], [250, 250, 250]) }));
    const t = tally(hidden, stacked);
    expect(t.wrong).toEqual([]);
    expect(t.confidentCorrect).toBe(0);
  });

  it("does not read a card whose primary pip is hidden", () => {
    const hidden = sample.map((e) => ({ ...e, crop: fillRect(e.crop, [e.suitRect![0] - 2, e.suitRect![1] - 2, e.suitRect![2] + 4, e.suitRect![3] + 4], [250, 250, 250]) }));
    const t = tally(hidden, stacked);
    expect(t.wrong).toEqual([]);
    expect(t.confidentCorrect).toBe(0);
  });

  it("does not read a card whose whole upper-left index is covered by something dark", () => {
    const hidden = sample.map((e) => ({ ...e, crop: fillRect(e.crop, [0, 0, e.crop.width * 0.5, e.crop.height * 0.6], [20, 60, 40]) }));
    const t = tally(hidden, stacked);
    expect(t.wrong).toEqual([]);
    expect(t.confidentCorrect).toBe(0);
  });
});

describe("stacked index: rejection", () => {
  it("rejects bare felt", () => {
    const t = tally(empties, stacked);
    expect(t.confidentCorrect + t.confidentWrong).toBe(0);
    expect(empties.length).toBeGreaterThan(0);
  });

  it("rejects the back of a card", () => {
    const t = tally(backs, stacked);
    expect(t.confidentCorrect + t.confidentWrong).toBe(0);
    expect(backs.length).toBeGreaterThan(0);
  });

  it("rejects an unreadable crop", () => {
    for (const crop of [{ data: new Uint8ClampedArray(0), width: 0, height: 0 }, { data: new Uint8ClampedArray(4 * 10 * 10).fill(255), width: 10, height: 10 }]) {
      const r = stacked(crop);
      expect(r.confident).toBe(false);
      expect(r.card).toBeNull();
    }
  });

  it("does not read heavily blurred cards confidently", () => {
    const t = tally(sample.map((e) => ({ ...e, crop: boxBlur(e.crop, 5) })), stacked);
    expect(t.wrong).toEqual([]);
    expect(t.confidentCorrect).toBe(0);
  });

  it("never reads a washed-out card confidently and wrongly", () => {
    for (const factor of [0.3, 0.12, 0.06]) {
      const t = tally(sample.map((e) => ({ ...e, crop: lowContrast(e.crop, factor) })), stacked);
      expect(t.wrong, `contrast ${factor}`).toEqual([]);
    }
  });

  it("never reads a card confidently and wrongly when flipped, mirrored, or very noisy", () => {
    const hostile = [
      ...sample.map((e) => ({ ...e, id: `${e.id}/flipV`, crop: flipVertical(e.crop) })),
      ...sample.map((e) => ({ ...e, id: `${e.id}/flipH`, crop: flipHorizontal(e.crop) })),
      ...sample.map((e) => ({ ...e, id: `${e.id}/grain`, crop: addGrain(e.crop, 90, 7) })),
    ];
    const t = tally(hostile, stacked);
    expect(t.wrong).toEqual([]);
  });

  it("text-style artwork is rejected by the stacked recognizer", () => {
    const t = tally(textStyle, stacked);
    expect(t.confidentCorrect + t.confidentWrong).toBe(0);
  });

  it("zero confident-wrong across the whole negative and ambiguous corpus", () => {
    const negatives = [
      ...empties,
      ...backs,
      ...textStyle,
      ...sample.map((e) => ({ ...e, crop: boxBlur(e.crop, 3) })),
      ...sample.map((e) => ({ ...e, crop: boxBlur(e.crop, 5) })),
      ...sample.map((e) => ({ ...e, crop: lowContrast(e.crop, 0.12) })),
      ...sample.map((e) => ({ ...e, crop: flipVertical(e.crop) })),
      ...sample.map((e) => ({ ...e, crop: flipHorizontal(e.crop) })),
      ...sample.map((e) => ({ ...e, crop: addGrain(e.crop, 90, 3) })),
      ...sample.map((e) => ({ ...e, crop: fillRect(e.crop, e.rankRect!, [250, 250, 250]) })),
      ...sample.map((e) => ({ ...e, crop: fillRect(e.crop, e.suitRect!, [250, 250, 250]) })),
      ...sample.map((e) => ({ ...e, crop: fillRect(e.crop, [0, 0, e.crop.width * 0.5, e.crop.height * 0.6], [20, 60, 40]) })),
    ] as CorpusEntry[];
    const t = tally(negatives, stacked);
    expect(t.wrong).toEqual([]);
    expect(t.total).toBe(empties.length + backs.length + textStyle.length + 9 * sample.length);
  });
});

// ---- accuracy report (optional) -------------------------------------------------------------------------

describe("accuracy report", () => {
  it("summarises accuracy by group, rank and suit", () => {
    const groups: Record<string, CorpusEntry[]> = { pristine, tilted, jpeg, noise };
    const report: Record<string, unknown> = {};
    for (const [name, entries] of Object.entries(groups)) {
      const t = tally(entries, stacked);
      report[name] = { total: t.total, confidentCorrect: t.confidentCorrect, confidentWrong: t.confidentWrong, correctUnconfident: t.correctUnconfident, rejected: t.rejected, wrong: t.wrong };
    }
    const byRank: Record<string, { total: number; ok: number }> = {};
    const bySuit: Record<string, { total: number; ok: number }> = {};
    const misses: Array<{ id: string; truth: string; read: string | null; confidence: number; confident: boolean; reason?: string }> = [];
    for (const e of [...pristine, ...tilted, ...jpeg, ...noise]) {
      const r = stacked(e.crop);
      const ok = r.confident && r.card === e.card;
      const rank = e.card!.slice(0, -1);
      const suit = e.card!.slice(-1);
      (byRank[rank] ??= { total: 0, ok: 0 }).total++;
      (bySuit[suit] ??= { total: 0, ok: 0 }).total++;
      if (ok) {
        byRank[rank].ok++;
        bySuit[suit].ok++;
      } else misses.push({ id: e.id, truth: e.card!, read: r.card, confidence: r.confidence, confident: r.confident, reason: r.failureReason });
    }
    report.byRank = byRank;
    report.bySuit = bySuit;
    report.misses = misses;
    if (process.env.STACKED_REPORT) writeFileSync(process.env.STACKED_REPORT, JSON.stringify(report, null, 1));
    expect(Object.keys(byRank).length).toBe(13);
    expect(Object.keys(bySuit).length).toBe(4);
  });
});
