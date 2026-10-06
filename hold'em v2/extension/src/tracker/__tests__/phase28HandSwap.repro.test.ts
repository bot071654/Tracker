/**
 * Phase 28A - hand-boundary regression tests. Originally the Phase 28 CHARACTERIZATION of a defect; the
 * DEFECT expectations are now regression expectations that REQUIRE a clean hand transition.
 *
 * The defect: "Hand A COMPLETE -> Hand B replaces it immediately, no empty frames", with overlapping hole
 * cards, made CardMemory hold - and the tracker submit - a COMPOSITE of A's and B's cards, because the
 * per-slot votes flip at different frames when slots have unequal histories. The fix is an opt-in rule in
 * core/memory.ts (HandBoundaryConfig): a boundary is declared when `minSlots` (3) slots are CONFIDENTLY
 * contradicted - same fresh card, against a card that was itself confidently read - in `frames` (2)
 * consecutive frames. The visual session enables it (VISUAL_SESSION_TRACKER_CONFIG); everything else does not.
 *
 * These tests drive the REAL TrackerOrchestrator / CardMemory with the visual session's own tuning and
 * hand-built readings shaped like recognizeStackedCard's. Deterministic: every read carries confidence
 * 0.95 unless a test says otherwise, so a slot flips exactly when B's votes strictly exceed A's.
 */
import { describe, expect, it } from "vitest";
import { TrackerOrchestrator } from "../tracker";
import type { AdapterReading } from "../../adapters/types";
import type { CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { CardMemory } from "../../core/memory";
import {
  RecordingApi,
  HANDS,
  TIE,
  PLAYER_WINS,
  DEALER_WINS,
  HAND_NAMES,
  SLOT_ORDER,
  cardsOf,
  asRow,
  handRow,
  STAGE_SLOTS,
  STAGES,
  pick,
  reading,
  newSession,
  lockstep,
  swap,
  type Hand,
  type Stage,
  type ReadOptions,
  type History,
} from "./phase28HandSwap.testutil";

// ------------------------------------------------------------------------------------------------------------
describe("regression: in-place hand swap (Hand A COMPLETE -> Hand B immediately, no empty frames)", () => {
  // The smallest failing case found by exhaustive search (6 frames in all). It used to submit
  // AS AH 2D 3D 4D KD 3S 7C 8C - a hand that was never dealt.
  it("minimal case: A = 2 flop frames + 1 complete frame, then B x3 -> a clean transition, no composite ever submitted", () => {
    const r = swap(TIE, PLAYER_WINS, { flop: 2, turn: 0, river: 0, complete: 1 }, 3);
    expect(r.composites).toEqual([]);
    expect(r.held).toBe(r.B); // B, all nine cards, by the third B frame
    expect(r.t.getState().roundId).toBe(r.roundBefore + 1); // one hand ended, one began
    expect(r.t.getState().phase).toBe("COMPLETE");
    expect(r.t.memoryBoundaryClears()).toBe(1);
  });

  it("the transition is clean at the boundary frame itself: after B's 2nd frame memory holds B and nothing of A", () => {
    const r = swap(TIE, PLAYER_WINS, { flop: 2, turn: 0, river: 0, complete: 1 }, 6);
    expect(r.trace[1]).toBe(r.B); // B#2: the confirming frame
    for (const row of r.trace.slice(1)) expect(row).toBe(r.B); // and it stays B
    // At most ONE transient mixed frame (B#1, before the boundary is confirmed), never two in a row:
    const mixed = r.trace.map((row) => row !== r.A && row !== r.B);
    expect(mixed.slice(1).some(Boolean)).toBe(false);
    expect(r.subs.filter((row) => row === r.B)).toHaveLength(1); // B submitted exactly once
  });

  it("then the new hand is submitted once, A once, nothing else", () => {
    const r = swap(TIE, PLAYER_WINS, { flop: 2, turn: 2, river: 2, complete: 3 }, 8);
    expect(r.subs).toEqual([r.A, r.B]);
  });

  // -- shared / partly shared / different hole cards -------------------------------------------------------
  const holeVariants: Array<[string, Hand, boolean]> = [
    ["shares BOTH hole cards (AS AH)", PLAYER_WINS, true],
    ["shares ONE hole card (AS QC)", { ...PLAYER_WINS, player: ["AS", "QC"] }, true],
    ["same pair, other order (AH AS)", { ...PLAYER_WINS, player: ["AH", "AS"] }, true],
    ["shares NO hole card (8S 9C)", DEALER_WINS, false],
  ];
  for (const [name, b, needsBoundaryRule] of holeVariants) {
    it(`B ${name}: clean transition, zero composites, across every staged history of A`, () => {
      let runs = 0;
      for (let f = 0; f <= 3; f++) for (let t = 0; t <= 3; t++) for (let r = 0; r <= 3; r++) for (let c = 1; c <= 4; c++) {
        for (const nb of [2, 3, 5, 9]) {
          const out = swap(TIE, b, { flop: f, turn: t, river: r, complete: c }, nb);
          runs++;
          expect(out.composites, `${f}/${t}/${r}/${c} nb=${nb}`).toEqual([]);
          // From the 2nd B frame on, memory holds exactly B (it is the confirming frame, then stable):
          if (nb >= 2) expect(out.held, `${f}/${t}/${r}/${c} nb=${nb}`).toBe(asRow(cardsOf(b)));
        }
      }
      expect(runs).toBe(4 * 4 * 4 * 4 * 4);
      // The boundary rule is what handles overlapping hole cards; the existing new-deal rule handles disjoint ones.
      const probe = swap(TIE, b, { flop: 2, turn: 2, river: 2, complete: 3 }, 6);
      if (needsBoundaryRule) expect(probe.t.memoryBoundaryClears()).toBeGreaterThan(0);
    });
  }

  it("unequal slot vote histories (the cause of the defect): dealer/river/turn each seen fewer times than the flop - clean for all", () => {
    for (const hist of [{ flop: 5, turn: 3, river: 2, complete: 1 }, { flop: 1, turn: 1, river: 1, complete: 6 }, { flop: 4, turn: 0, river: 0, complete: 1 }, { flop: 0, turn: 0, river: 4, complete: 1 }]) {
      for (const nb of [2, 3, 4, 6, 10]) {
        const r = swap(TIE, PLAYER_WINS, hist, nb);
        expect(r.composites, JSON.stringify(hist) + " nb=" + nb).toEqual([]);
        expect(r.held).toBe(r.B);
      }
    }
  });

  it("an empty gap before B: 0, 5, 9 empty frames are now clean via the boundary rule; 10+ via the empty-table clear", () => {
    for (const gap of [0, 3, 5, 9]) {
      const r = swap(TIE, PLAYER_WINS, { flop: 2, turn: 2, river: 2, complete: 3 }, 6, true, gap);
      expect(r.composites, `gap ${gap}`).toEqual([]);
      expect(r.held).toBe(r.B);
      expect(r.t.memoryBoundaryClears(), `gap ${gap}`).toBe(1);
      expect(r.t.getState().roundId).toBe(r.roundBefore + 1);
    }
    for (const gap of [10, 11, 20]) {
      const r = swap(TIE, PLAYER_WINS, { flop: 2, turn: 2, river: 2, complete: 3 }, 6, true, gap);
      expect(r.composites, `gap ${gap}`).toEqual([]);
      expect(r.held).toBe(r.B);
      expect(r.t.memoryBoundaryClears(), `gap ${gap}: the empty-table clear got there first`).toBe(0);
      expect(r.t.getState().roundId).toBe(r.roundBefore + 1);
    }
  });
});

// ------------------------------------------------------------------------------------------------------------
describe("the rule must NOT fire inside one hand (false-positive guards)", () => {
  /** Plays a hand through its real stages with the given frames per stage; returns the session. */
  function play(hand: Hand, framesPerStage: readonly number[], extra?: (t: TrackerOrchestrator, stage: Stage, i: number) => void) {
    const { api, t } = newSession();
    const cards = cardsOf(hand);
    STAGES.forEach((stage, si) => { for (let i = 0; i < framesPerStage[si]; i++) { t.ingest(reading(pick(cards, STAGE_SLOTS[stage]))); extra?.(t, stage, i); } });
    return { api, t, cards };
  }

  it("legitimate NORMAL PROGRESSION: every fixture hand, every 1-3 frames per stage (1,458 runs) - 0 boundaries, round 0, hand submitted once and correct", () => {
    let runs = 0;
    let falsePositives = 0;
    for (const name of HAND_NAMES) {
      const frames = [1, 2, 3];
      for (const p of frames) for (const f of frames) for (const t of frames) for (const r of frames) for (const c of [2, 3, 4]) {
        const s = play(HANDS[name], [p, f, t, r, c]);
        runs++;
        falsePositives += s.t.memoryBoundaryClears();
        expect(s.t.getState().roundId, `${name} ${p}${f}${t}${r}${c}`).toBe(0);
        expect(s.t.getState().phase).toBe("COMPLETE");
        expect(s.api.submitted()).toEqual([handRow(HANDS[name])]);
      }
    }
    expect(runs).toBe(6 * 3 * 3 * 3 * 3 * 3);
    expect(falsePositives).toBe(0);
  });

  it("legitimate UNCHANGED COMPLETE hand: 40 identical frames - no boundary, round 0, exactly one submission", () => {
    const s = play(DEALER_WINS, [1, 1, 1, 1, 1]);
    for (let i = 0; i < 40; i++) s.t.ingest(reading(s.cards));
    expect(s.t.memoryBoundaryClears()).toBe(0);
    expect(s.t.getState().roundId).toBe(0);
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("gated cards are preserved for tracking: a hand whose spades are REFUSED (confident=false) is held, shown, drives the phase and is never a boundary - and is submitted the moment each has been read confidently once (Phase 28B)", () => {
    const { api, t } = newSession();
    const cards = cardsOf(DEALER_WINS); // 8S, 6S and 9C-hand spades/clubs
    for (let i = 0; i < 30; i++) t.ingest(reading(cards, { refused: ["player_1", "river", "player_2"] }));
    expect(t.memoryBoundaryClears()).toBe(0);
    expect(t.getState().roundId).toBe(0);
    expect(t.getState().phase).toBe("COMPLETE");
    expect(asRow(t.getState().cards)).toBe(handRow(DEALER_WINS)); // refused-but-correct cards still vote, are selected and displayed
    // ...but a card that was NEVER read confidently cannot be the only evidence for a recorded hand (changed by 28B):
    expect(api.submitted()).toEqual([]);
    expect(t.unanchoredSlots()).toEqual(["river", "player_1", "player_2"]);
    // One confident read of each is enough; the hand is recorded on that very frame.
    t.ingest(reading(cards));
    expect(t.unanchoredSlots()).toEqual([]);
    expect(api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("a hand swap is still detected when some of B's cards are gated: the confident ones carry the boundary, the gated ones are still held and shown (and, since 28B, recorded once each is read confidently)", () => {
    const { api, t } = newSession();
    const a = cardsOf(TIE);
    for (let i = 0; i < 2; i++) t.ingest(reading(pick(a, STAGE_SLOTS.flop)));
    t.ingest(reading(a));
    const b = cardsOf(PLAYER_WINS);
    // B's AS (player_1) and 3S (river) are spades the recogniser refuses; five other slots are confident.
    for (let i = 0; i < 4; i++) t.ingest(reading(b, { refused: ["player_1", "river"] }));
    expect(asRow(t.getState().cards)).toBe(handRow(PLAYER_WINS)); // including the gated AS and 3S
    expect(api.submitted().every((row) => row === handRow(TIE) || row === handRow(PLAYER_WINS))).toBe(true);
    expect(t.memoryBoundaryClears()).toBe(1);
    // 28B: B is not recorded while AS and 3S are unanchored ...
    expect(api.submitted()).not.toContain(handRow(PLAYER_WINS));
    expect(t.unanchoredSlots()).toEqual(["river", "player_1"]);
    // ... and is recorded as soon as they have each been read confidently once.
    t.ingest(reading(b));
    expect(api.submitted()).toContain(handRow(PLAYER_WINS));
  });

  it("SINGLE conflicting slot: one slot confidently misread for 20 frames - the rule is silent and changes nothing (ordinary vote overtaking is unchanged)", () => {
    const cards = cardsOf(DEALER_WINS);
    const frames = [...Array(3).fill(reading(cards)), ...Array(20).fill(reading({ ...cards, river: "KC" }))];
    const r = lockstep(frames);
    expect(r.ruleFired).toBe(0);
    expect(r.differing).toEqual([]); // identical to the pre-28A session at every single frame
    // and the other eight cards were never disturbed:
    for (const slot of CARD_SLOTS.filter((x) => x !== "river")) expect(r.on.t.getState().cards[slot]).toBe(cards[slot]);
    expect(r.on.t.getState().roundId).toBe(0);
  });

  it("TWO conflicting slots held consistently for 20 frames: below minSlots (3) - the rule is silent and changes nothing", () => {
    const cards = cardsOf(DEALER_WINS);
    const frames = [...Array(3).fill(reading(cards)), ...Array(20).fill(reading({ ...cards, river: "KC", turn: "QS" }))];
    const r = lockstep(frames);
    expect(r.ruleFired).toBe(0);
    expect(r.differing).toEqual([]);
    for (const slot of CARD_SLOTS.filter((x) => x !== "river" && x !== "turn")) expect(r.on.t.getState().cards[slot]).toBe(cards[slot]);
    expect(r.on.t.getState().roundId).toBe(0);
  });

  it("...whereas THREE slots contradicted consistently for 2 consecutive frames is a boundary (the defined threshold)", () => {
    const cards = cardsOf(DEALER_WINS);
    const three = { ...cards, flop_1: "KC", flop_2: "QS", flop_3: "4H" };
    const { t } = newSession();
    for (let i = 0; i < 3; i++) t.ingest(reading(cards));
    t.ingest(reading(three));
    expect(t.memoryBoundaryClears()).toBe(0); // one frame is never enough
    t.ingest(reading(three));
    expect(t.memoryBoundaryClears()).toBe(1);
    expect(t.getState().roundId).toBe(1);
  });

  it("MULTIPLE conflicting slots, but a different fresh card each frame (noise, not a new hand): no boundary", () => {
    const { t } = newSession();
    const cards = cardsOf(DEALER_WINS);
    for (let i = 0; i < 3; i++) t.ingest(reading(cards));
    const junk = ["KC", "QS", "4H", "7D", "JC", "10S"];
    for (let i = 0; i < 12; i++) t.ingest(reading({ ...cards, flop_1: junk[i % 6], flop_2: junk[(i + 1) % 6], flop_3: junk[(i + 2) % 6], turn: junk[(i + 3) % 6] }));
    expect(t.memoryBoundaryClears()).toBe(0);
    expect(t.getState().roundId).toBe(0);
  });

  it("MULTIPLE conflicting slots for ONE frame only, then the old hand again: a glitch, not a boundary", () => {
    const { t } = newSession();
    const cards = cardsOf(DEALER_WINS);
    for (let i = 0; i < 3; i++) t.ingest(reading(cards));
    t.ingest(reading(cardsOf(PLAYER_WINS))); // one frame of another hand
    for (let i = 0; i < 6; i++) t.ingest(reading(cards));
    expect(t.memoryBoundaryClears()).toBe(0);
    expect(asRow(t.getState().cards)).toBe(handRow(DEALER_WINS));
    expect(t.getState().roundId).toBe(0);
  });

  it("REFUSED (unconfident) contradictions never count: nine slots of another hand, refused, for 20 frames - no boundary", () => {
    const { t } = newSession();
    const cards = cardsOf(DEALER_WINS);
    for (let i = 0; i < 3; i++) t.ingest(reading(cards));
    for (let i = 0; i < 20; i++) t.ingest(reading(cardsOf(PLAYER_WINS), { refused: [...CARD_SLOTS] }));
    expect(t.memoryBoundaryClears()).toBe(0);
  });

  it("the contradiction must be CONFIDENT in every frame of the run: one refused frame, then one confident frame, is not a boundary", () => {
    // Hands sharing hole cards (AS AH), so the pre-existing new-deal rule stays out of the way and only the new rule is exercised.
    const { t } = newSession();
    const a = cardsOf(TIE);
    const b = cardsOf(PLAYER_WINS);
    for (let i = 0; i < 3; i++) t.ingest(reading(a));
    t.ingest(reading(b, { refused: [...CARD_SLOTS] })); // frame 1 of "B": every card refused
    t.ingest(reading(b)); //                                 frame 2 of "B": confident
    expect(t.memoryBoundaryClears()).toBe(0);
    t.ingest(reading(b)); //                                 a second CONFIDENT frame completes a real run
    expect(t.memoryBoundaryClears()).toBe(1);
  });

  it("a held card that was only ever GUESSED (never read confidently) is self-corrected by votes, not by wiping the hand", () => {
    const { t } = newSession();
    const cards = cardsOf(DEALER_WINS);
    const guessed = { ...cards, flop_1: "KC", flop_2: "QS", flop_3: "4H" };
    for (let i = 0; i < 3; i++) t.ingest(reading(guessed, { refused: ["flop_1", "flop_2", "flop_3"], conf: 0.3 })); // refused guesses only
    for (let i = 0; i < 4; i++) t.ingest(reading(cards)); // then the true cards, confidently
    expect(t.memoryBoundaryClears()).toBe(0);
    expect(t.getState().roundId).toBe(0);
    expect(asRow(t.getState().cards)).toBe(handRow(DEALER_WINS));
  });

  it("seeded noise soak (6 hands x 400 frames, up to 2 random confident misreads per frame): the rule never fires and the session is IDENTICAL to the pre-28A one at every frame", () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const wrong = ["KC", "QS", "4H", "7D", "JC", "10S", "AC", "2H", "5D", "9H"];
    let fired = 0;
    let frames = 0;
    let differing = 0;
    for (const name of HAND_NAMES) {
      const cards = cardsOf(HANDS[name]);
      const seq: AdapterReading[] = [];
      for (let i = 0; i < 400; i++) {
        const noisy = { ...cards } as Record<CardSlot, string>;
        const k = Math.floor(rnd() * 3); // 0, 1 or 2 slots misread this frame
        for (let j = 0; j < k; j++) noisy[CARD_SLOTS[Math.floor(rnd() * 9)]] = wrong[Math.floor(rnd() * wrong.length)];
        seq.push(reading(noisy));
      }
      const r = lockstep(seq);
      fired += r.ruleFired;
      differing += r.differing.length;
      frames += seq.length;
    }
    expect(frames).toBe(2400);
    expect(fired).toBe(0); // zero false positives from the new rule
    expect(differing).toBe(0); // and zero behavioural difference from the pre-28A session
  });

  it("the rule is OFF unless configured: a bare CardMemory (and the ground-truth DOM sessions) behave exactly as before", () => {
    expect(new CardMemory(10, 2).boundary).toBeNull();
    const { api, t } = newSession(false);
    const a = cardsOf(TIE);
    for (let i = 0; i < 2; i++) t.ingest(reading(pick(a, STAGE_SLOTS.flop)));
    t.ingest(reading(a));
    for (let i = 0; i < 3; i++) t.ingest(reading(cardsOf(PLAYER_WINS)));
    expect(t.memoryBoundaryClears()).toBe(0);
    expect(api.submitted().some((row) => row !== handRow(TIE) && row !== handRow(PLAYER_WINS))).toBe(true); // the old defect, with the rule off
  });
});

// ------------------------------------------------------------------------------------------------------------
describe("unchanged and out of scope (documented so a later change to them is deliberate)", () => {
  it("a frame where layout detection failed still looks like an empty table: ten of them clear a COMPLETE hand", () => {
    const { api, t } = newSession();
    const a = cardsOf(DEALER_WINS);
    for (let i = 0; i < 3; i++) t.ingest(reading(a));
    const round = t.getState().roundId;
    for (let i = 0; i < 9; i++) t.ingest(reading(null));
    expect(t.getState().phase).toBe("COMPLETE");
    t.ingest(reading(null));
    expect(t.getState().phase).toBe("WAITING");
    expect(t.getState().roundId).toBe(round + 1);
    for (let i = 0; i < 3; i++) t.ingest(reading(a));
    expect(api.submitted()).toHaveLength(1);
  });

  it("a refused read still votes and is still SELECTED on a cold start (unchanged) - but, since Phase 28B, a card never read confidently is not recorded", () => {
    const { api, t } = newSession();
    const noisy = { ...cardsOf(DEALER_WINS), river: "6D" }; // truth is 6S
    for (let i = 0; i < 3; i++) t.ingest(reading(noisy, { conf: { river: 0.3 } }));
    expect(t.getState().cards.river).toBe("6D"); // voting and selection: unchanged
    expect(api.submitted()).toEqual([]); //          recording: changed by 28B (was a hand with 6D)
    expect(t.unanchoredSlots()).toEqual(["river"]);
  });

  it("...but once a card has solid support a refused read cannot displace it", () => {
    const { t } = newSession();
    const cards = cardsOf(DEALER_WINS);
    for (let i = 0; i < 3; i++) t.ingest(reading(cards));
    for (let i = 0; i < 3; i++) t.ingest(reading({ ...cards, river: "6D" }, { conf: { river: 0.3 } }));
    expect(t.getState().cards.river).toBe("6S");
  });
});
