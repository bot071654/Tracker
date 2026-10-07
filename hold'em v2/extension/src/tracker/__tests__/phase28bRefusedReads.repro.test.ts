/**
 * Phase 28B - submission integrity for REFUSED reads (confident: false). Originally the characterization of a defect;
 * the DEFECT expectations are now regression expectations.
 *
 * The defect: recognizeStackedCard / recognizeCard return their BEST GUESS even when they refuse it, the adapter copies
 * that guess into `seen[slot]` regardless of `confident` (visualPracticeAdapter.layoutToReading), and CardMemory votes
 * whatever is in `seen`. So a refused read could become a slot's selected card - on a cold slot it was the only option,
 * whatever its score - reach COMPLETE, and be SUBMITTED although the recogniser had never accepted that card. Measured
 * on replays of real recogniser output, the dangerous reads are same-colour spade/club confusions at HIGH confidence
 * with a tiny suit margin (2S read as 2C at 0.89, margin 0.03), not low-confidence junk.
 *
 * The fix (TrackerOrchestratorConfig.requireConfidentAnchors, on for the visual session only): a hand is not submitted
 * while any selected card has never been read CONFIDENTLY in its slot since the last clear (CardMemory.unanchoredSlots(),
 * built on the confident-anchor map Phase 28A added). Voting, selection, phase and the displayed cards are unchanged:
 * refused reads still take part in all of them.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TrackerOrchestrator } from "../tracker";
import type { AdapterReading } from "../../adapters/types";
import type { CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { DEALER_WINS, HANDS, RecordingApi, STAGE_SLOTS, asRow, cardsOf, handRow, newSession, pick, reading } from "./phase28HandSwap.testutil";

/** Nine present cards where `slot` is a REFUSED read of `card` with the given confidence and margins. */
function tableWithRefused(slot: CardSlot, card: string, conf: number, margins: { rankMargin: number; suitMargin: number }, base = cardsOf(DEALER_WINS)): AdapterReading {
  const r = reading({ ...base, [slot]: card }, { refused: [slot], conf: { [slot]: conf } });
  r.reads[slot] = { ...r.reads[slot], ...margins };
  return r;
}
// DEALER_WINS has a 6 of SPADES on the river. A spade/club confusion at high confidence and a 0.02 suit margin is the
// refused read the real recogniser produces on blurred or half-scale frames.
const refusedClub = () => tableWithRefused("river", "6C", 0.9, { rankMargin: 0.4, suitMargin: 0.02 });
const refusedSpade = () => tableWithRefused("river", "6S", 0.9, { rankMargin: 0.4, suitMargin: 0.02 });
const GOOD = handRow(DEALER_WINS);
const WRONG = asRow({ ...cardsOf(DEALER_WINS), river: "6C" });

describe("Phase 28B: a card that was never read confidently cannot be the evidence for a submitted hand", () => {
  it("smallest case (was DEFECT): ONE refused wrong read (6S read as 6C), 2 identical frames, cold start -> the card is selected and shown, the hand is NOT submitted", () => {
    const { api, t } = newSession();
    t.ingest(refusedClub());
    t.ingest(refusedClub());
    expect(t.getState().phase).toBe("COMPLETE"); //          refused reads still drive the phase
    expect(t.getState().cards.river).toBe("6C"); //          ... are still selected and displayed
    expect(api.submitted()).toEqual([]); //                  ... but are not recorded (was: [WRONG])
    expect(t.unanchoredSlots()).toEqual(["river"]);
    for (let i = 0; i < 30; i++) t.ingest(refusedClub()); //  more of the same never changes that
    expect(api.submitted()).toEqual([]);
  });

  it("mutation guard: with the gate OFF (the previous behaviour) the very same frames DO submit the wrong hand", () => {
    const { api, t } = newSession(true, false);
    t.ingest(refusedClub());
    t.ingest(refusedClub());
    expect(api.submitted()).toEqual([WRONG]); // 8S 9C 2D QH 3D 3H 6C 8D QD - a hand with a card the recogniser refused
    expect(api.submitted()[0]).not.toBe(GOOD);
  });

  it("a refused wrong card cannot be submitted even when votes overtake an established confident card", () => {
    const { api, t } = newSession();
    for (let i = 0; i < 3; i++) t.ingest(reading(cardsOf(DEALER_WINS)));
    expect(api.submitted()).toEqual([GOOD]); // the confident hand is recorded once
    for (let i = 0; i < 20; i++) t.ingest(refusedClub());
    expect(t.getState().cards.river).toBe("6C"); //  the vote flipped (unchanged behaviour) ...
    expect(t.unanchoredSlots()).toEqual(["river"]); // ... to a card nothing ever accepted
    expect(api.submitted()).toEqual([GOOD]); //       so no second, wrong hand (was: a second submission)
  });

  it("control: a confidently read card is submitted as before", () => {
    const { api, t } = newSession();
    t.ingest(reading(cardsOf(DEALER_WINS)));
    expect(api.submitted()).toEqual([]); // one frame never was enough
    t.ingest(reading(cardsOf(DEALER_WINS)));
    expect(api.submitted()).toEqual([GOOD]);
    expect(t.unanchoredSlots()).toEqual([]);
  });

  it("a refused read followed by a confident read of the SAME card becomes anchored and the hand is submitted on that very frame", () => {
    const { api, t } = newSession();
    for (let i = 0; i < 3; i++) t.ingest(refusedSpade()); // the legitimate gated spade, seen refused three times
    expect(t.getState().cards.river).toBe("6S");
    expect(api.submitted()).toEqual([]);
    expect(t.unanchoredSlots()).toEqual(["river"]);
    t.ingest(reading(cardsOf(DEALER_WINS))); //              one confident read of it
    expect(t.unanchoredSlots()).toEqual([]);
    expect(api.submitted()).toEqual([GOOD]);
  });

  it("the anchor is for the EXACT selected card: a confident read of a different card does not anchor a refused selection", () => {
    const { api, t } = newSession();
    for (let i = 0; i < 5; i++) t.ingest(refusedClub()); // 6C selected on refused votes alone
    const seen: string[][] = [];
    for (let i = 0; i < 12; i++) {
      t.ingest(reading(cardsOf(DEALER_WINS))); //           confident 6S, slowly outvoting 6C
      seen.push([t.getState().cards.river ?? "-", String(t.unanchoredSlots().length), String(api.submitted().length)]);
    }
    expect(seen[0]).toEqual(["6C", "1", "0"]); //            6C still selected, unanchored, nothing submitted
    expect(api.submitted()).toEqual([GOOD]); //              and the only hand ever recorded is the correct one
    expect(api.submitted().some((row) => row === WRONG)).toBe(false);
    expect(t.getState().cards.river).toBe("6S");
    expect(t.unanchoredSlots()).toEqual([]);
  });

  it("refused-only evidence still takes part in phase, display and voting: both dealer cards refused junk -> COMPLETE and shown, not recorded; refused votes still accumulate", () => {
    const { api, t } = newSession();
    const base = cardsOf(DEALER_WINS);
    const junk = reading({ ...base, dealer_1: "KC", dealer_2: "4H" }, { refused: ["dealer_1", "dealer_2"], conf: { dealer_1: 0.3, dealer_2: 0.3 } });
    t.ingest(junk);
    t.ingest(junk);
    expect(t.getState().phase).toBe("COMPLETE");
    expect(t.getState().cards.dealer_1).toBe("KC");
    expect(api.submitted()).toEqual([]); // was: a hand whose dealer cards decide the winner
    expect(t.unanchoredSlots()).toEqual(["dealer_1", "dealer_2"]);

    const v = newSession();
    for (let i = 0; i < 3; i++) v.t.ingest(refusedClub());
    v.t.ingest(refusedSpade());
    expect(v.t.getState().cards.river).toBe("6C"); // three refused 6C outvote one refused 6S: voting is unchanged
  });

  it("the refused-correct and refused-wrong reads carry identical metadata (why the gate keys on confident anchors, not on the read) - and neither is recorded until read confidently", () => {
    const wrong = refusedClub();
    const right = refusedSpade();
    expect({ ...wrong.reads.river, card: "-" }).toEqual({ ...right.reads.river, card: "-" }); // nothing but `card` differs
    for (const frame of [wrong, right]) {
      const { api, t } = newSession();
      t.ingest(frame);
      t.ingest(frame);
      expect(api.submitted()).toEqual([]);
    }
  });

  it("duplicate-card behaviour is intact: the repeated-card gate still blocks a duplicate, whether the duplicate is confident (anchored) or refused", () => {
    const confidentDuplicate = reading({ ...cardsOf(DEALER_WINS), river: "3H" }); // the turn is already 3H; every read confident
    const a = newSession();
    a.t.ingest(confidentDuplicate);
    a.t.ingest(confidentDuplicate);
    expect(a.t.getState().phase).toBe("COMPLETE");
    expect(a.t.unanchoredSlots()).toEqual([]); //                                   so ONLY the repeated-card gate can have blocked it
    expect(a.api.submitted()).toEqual([]);

    const b = newSession();
    const refusedDuplicate = tableWithRefused("river", "3H", 0.9, { rankMargin: 0.4, suitMargin: 0.02 });
    b.t.ingest(refusedDuplicate);
    b.t.ingest(refusedDuplicate);
    expect(b.api.submitted()).toEqual([]);

    const off = newSession(true, false); // and with the new gate off the confident duplicate is blocked all the same
    off.t.ingest(confidentDuplicate);
    off.t.ingest(confidentDuplicate);
    expect(off.api.submitted()).toEqual([]);
  });

  it("a refused read still cannot displace a card that already has solid support (unchanged)", () => {
    const { t } = newSession();
    for (let i = 0; i < 3; i++) t.ingest(reading(cardsOf(DEALER_WINS)));
    for (let i = 0; i < 3; i++) t.ingest(refusedClub());
    expect(t.getState().cards.river).toBe("6S");
  });
});

// ------------------------------------------------------------------------------------------------------------
describe("the gate changes nothing but submission", () => {
  function lockstepMix(seed: number, refusedShare: number, frames = 400) {
    let s = seed >>> 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    const on = newSession(true, true);
    const off = newSession(true, false);
    const names = Object.keys(HANDS);
    let hand = HANDS[names[0]];
    // Real gating is PERSISTENT: the same spade/club is refused on every frame of a table. So each hand gets a fixed set
    // of refused slots (a share of them), applied to all of its frames, rather than independent per-frame coin flips
    // (which would let every slot get a confident read sooner or later and the gate would never bind).
    let gatedSlots = CARD_SLOTS.filter(() => rnd() < refusedShare);
    let cardDiffs = 0;
    for (let i = 0; i < frames; i++) {
      if (rnd() < 0.04) {
        hand = HANDS[names[Math.floor(rnd() * names.length)]];
        gatedSlots = CARD_SLOTS.filter(() => rnd() < refusedShare);
      }
      const slots = rnd() < 0.1 ? [] : rnd() < 0.3 ? STAGE_SLOTS.flop : CARD_SLOTS;
      const refused = gatedSlots;
      const frame = reading(slots.length ? pick(cardsOf(hand), slots) : null, { refused });
      on.t.ingest(frame);
      off.t.ingest(frame);
      const a = on.t.getState();
      const b = off.t.getState();
      if (asRow(a.cards) !== asRow(b.cards) || a.phase !== b.phase || a.roundId !== b.roundId) cardDiffs++;
    }
    return { cardDiffs, on, off };
  }

  it("with refused reads in the mix, cards, phase and round id are IDENTICAL frame for frame with and without the gate; the gate only ever withholds submissions", () => {
    let withheld = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const r = lockstepMix(seed, 0.2); // ~2 persistently refused slots per hand
      expect(r.cardDiffs, `seed ${seed}`).toBe(0);
      expect(r.on.api.calls.length).toBeLessThanOrEqual(r.off.api.calls.length);
      withheld += r.off.api.calls.length - r.on.api.calls.length;
    }
    expect(withheld).toBeGreaterThan(0); // and it did withhold some, so this is not vacuous
  });

  it("with every read confident (what a ground-truth DOM adapter produces) the gate is a no-op: sessions are identical, submissions included", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const r = lockstepMix(seed, 0);
      expect(r.cardDiffs).toBe(0);
      expect(r.on.api.submitted()).toEqual(r.off.api.submitted());
    }
  });
});

describe("DOM sessions are unchanged", () => {
  it("a default-configured orchestrator (what the DOM registry builds) has the gate OFF and behaves as before", () => {
    const api = new RecordingApi();
    const t = new TrackerOrchestrator({ apiClient: api }); // exactly what serviceWorker.ts's DOM registry passes (plus a history store)
    t.ingest(refusedClub());
    expect(api.submitted()).toEqual([WRONG]); // the previous behaviour, untouched, for sessions that do not opt in
  });

  const SRC = join(__dirname, "..", "..");
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === "__tests__" ? [] : sources(full);
      return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
    });
  }

  it("only the visual session's config enables the gate (and the Phase 28A rule): no other production file, and not the service worker", () => {
    const setters = sources(SRC).filter((f) => /requireConfidentAnchors\s*[:=]\s*true|requireFrameAgreement\s*[:=]\s*true|maskUnobservedTimings\s*[:=]\s*true|handBoundary\s*:\s*\{/.test(readFileSync(f, "utf8")));
    expect(setters.map((f) => f.replace(SRC, "").replace(/\\/g, "/"))).toEqual(["/background/visualCaptureSession.ts"]);
    const worker = readFileSync(join(SRC, "background", "serviceWorker.ts"), "utf8");
    expect(worker).not.toMatch(/requireConfidentAnchors|requireFrameAgreement|maskUnobservedTimings|handBoundary/);
  });
});
