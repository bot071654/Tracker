/**
 * Phase 29 - the all-nine-cards submission gate (TrackerOrchestratorConfig.requireFrameAgreement, on for the visual session only).
 *
 * The defect (found by the Phase 29 stress validation, reproduced in real Chrome): a previous hand A known only thinly (one
 * COMPLETE frame in this worker - e.g. right after a service-worker restart) that is replaced IN PLACE by a hand B sharing most
 * of its cards, shown stage by stage, was submitted as a MIXTURE of the two, once per stage (each mixture has a new fingerprint,
 * so dedupe does not help). Observed: tie -> playerWins submitted
 *   AS AH 2D 5H 9C 5D 6D KS KH | AS AH 2D 5H 9C KD 6D KS KH | AS AH 2D 5H 9C KD 3S KS KH   and only then the real hand.
 *
 * Why 28A/28B/28C did not stop it: 28A saw only 2 contradicted slots (< minSlots 3: the hole cards and flop_1 are shared); 28B
 * saw every held card read confidently; 28C compared the frame with memory only in the slots the frame SHOWS, and a flop-stage
 * frame does not show the turn/river/dealer slots where A's stale cards were still held - so the phase stayed COMPLETE (it is
 * derived from memory) and stableCompletion was satisfied. Every mixed row in the Phase 29 sweeps was submitted on a frame that
 * did not show all nine cards; none on a frame that did.
 *
 * The fix is a submission gate only: the frame being ingested must show all nine cards and each must equal the card memory
 * holds. Anything else defers: memory, votes, the stability count and the 28A/28B rules are untouched.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdapterReading } from "../../adapters/types";
import type { CardSlot } from "../../core/types";
import { DEALER_WINS, HANDS, PLAYER_WINS, SLOT_ORDER, STAGE_SLOTS, TIE, asRow, cardsOf, handRow, newSession, pick, reading, type Hand, type Stage } from "./phase28HandSwap.testutil";

beforeAll(() => { vi.useFakeTimers({ toFake: ["performance", "Date"] }); });
afterAll(() => vi.useRealTimers());

type Cards = Record<CardSlot, string>;
const frame = (h: Hand | Cards, stage: Stage): AdapterReading => reading(pick("player" in h ? cardsOf(h) : h, STAGE_SLOTS[stage]));
const cardsFromRow = (row: string): Cards => Object.fromEntries(row.split(" ").map((c, i) => [SLOT_ORDER[i], c])) as Cards;
type Plan = Array<[Stage, number]>;
const STAGED: Plan = [["flop", 3], ["turn", 3], ["river", 3], ["complete", 4]];

/** A (thin: `aComplete` COMPLETE frames) replaced in place by B shown stage by stage; reports submissions after every frame. */
function swap(a: Hand, b: Hand, aComplete: number, plan: Plan = STAGED) {
  const s = newSession();
  for (let i = 0; i < aComplete; i++) s.t.ingest(frame(a, "complete"));
  const after: Array<{ stage: Stage; subs: number }> = [];
  for (const [stage, n] of plan) for (let i = 0; i < n; i++) { s.t.ingest(frame(b, stage)); after.push({ stage, subs: s.api.submitted().length }); }
  const real = new Set([handRow(a), handRow(b)]);
  return { rows: s.api.submitted(), composite: s.api.submitted().filter((r) => !real.has(r)), after };
}

describe("Phase 29: a thinly known hand replaced in place by one that shares most of its cards", () => {
  it("tie (one COMPLETE frame) -> playerWins, stage by stage: no mixture, nothing submitted before B's own COMPLETE frames, then exactly the real hand", () => {
    const r = swap(TIE, PLAYER_WINS, 1);
    expect(r.composite).toEqual([]);
    expect(r.after.filter((x) => x.stage !== "complete").every((x) => x.subs === 0)).toBe(true); // 0 mixed submissions before the real hand
    expect(r.rows).toEqual([handRow(PLAYER_WINS)]);
  });

  it("the other direction (playerWins -> tie) is the same", () => {
    const r = swap(PLAYER_WINS, TIE, 1);
    expect(r.composite).toEqual([]);
    expect(r.after.filter((x) => x.stage !== "complete").every((x) => x.subs === 0)).toBe(true);
    expect(r.rows).toEqual([handRow(TIE)]);
  });

  it("every ordered pair of fixture hands x thin/thick A x empty gaps x B stage plans: no mixture, and B always arrives", () => {
    const names = Object.keys(HANDS);
    const plans: Plan[] = [STAGED, [["flop", 1], ["turn", 1], ["river", 1], ["complete", 4]], [["flop", 2], ["complete", 4]], [["flop", 1], ["river", 2], ["complete", 4]], [["complete", 4]]];
    let runs = 0;
    for (const an of names) for (const bn of names) {
      if (an === bn) continue;
      for (const aComplete of [1, 2, 3]) for (const gap of [0, 1, 3, 12]) for (const plan of plans) {
        const s = newSession();
        const a = HANDS[an], b = HANDS[bn];
        for (let i = 0; i < aComplete; i++) s.t.ingest(frame(a, "complete"));
        for (let i = 0; i < gap; i++) s.t.ingest(reading(null));
        for (const [stage, n] of plan) for (let i = 0; i < n; i++) s.t.ingest(frame(b, stage));
        runs++;
        const real = new Set([handRow(a), handRow(b)]);
        expect(s.api.submitted().filter((r) => !real.has(r)), `${an}->${bn} A x${aComplete} gap ${gap} ${JSON.stringify(plan)}`).toEqual([]);
        expect(s.api.submitted(), `${an}->${bn} A x${aComplete} gap ${gap} ${JSON.stringify(plan)}`).toContain(handRow(b));
      }
    }
    expect(runs).toBe(30 * 3 * 4 * 5);
  });

  it("the multi-restart case found by the sweep (three restarts around a near-identical hand) submits no mixture", () => {
    const A = cardsFromRow("KC 7C 5S 9C 2D JS 6D AH 5C"), B = cardsFromRow("KC 7C JD 9C 2D JS 6D 7D 2S");
    const frames: AdapterReading[] = [
      frame(A, "flop"), frame(A, "flop"), frame(A, "turn"), frame(A, "turn"), frame(A, "river"), frame(A, "river"), frame(A, "complete"), frame(A, "complete"),
      reading(null), // one empty frame between the hands
      frame(B, "flop"), frame(B, "turn"), frame(B, "river"), frame(B, "complete"), frame(B, "complete"), frame(B, "complete"),
    ];
    const cuts = new Set([1, 5, 7]);
    let s = newSession();
    const sessions = [s];
    frames.forEach((f, i) => { if (cuts.has(i)) { s = newSession(); sessions.push(s); } s.t.ingest(f); });
    const rows = sessions.flatMap((x) => x.api.submitted());
    const real = new Set([asRow(A), asRow(B)]);
    expect(rows.filter((r) => !real.has(r))).toEqual([]);
    expect(rows).toContain(asRow(B));
    // the worker that started at A's second COMPLETE frame (thin A) followed by B stage by stage - the exact shape that used to mix
    const thin = newSession();
    for (const f of [frame(A, "complete"), reading(null), frame(B, "flop"), frame(B, "turn"), frame(B, "river"), frame(B, "complete"), frame(B, "complete"), frame(B, "complete")]) thin.t.ingest(f);
    expect(thin.api.submitted()).toEqual([asRow(B)]);
  });
});

describe("Phase 29: what still submits", () => {
  it("a genuine complete nine-card frame submits, exactly once, on the same frame as before the gate", () => {
    const on = newSession();
    const off = newSession(true, true, false);
    const at = (s: ReturnType<typeof newSession>) => { const subs: number[] = []; for (let i = 0; i < 6; i++) { s.t.ingest(frame(DEALER_WINS, "complete")); subs.push(s.api.submitted().length); } return subs; };
    expect(at(on)).toEqual(at(off));
    expect(on.api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("every normal clean hand (all six fixtures, five stage plans, with and without a leading empty frame) submits as before, never on a partial frame", () => {
    const plans: Plan[] = [[["flop", 2], ["turn", 2], ["river", 2], ["complete", 4]], [["flop", 1], ["turn", 1], ["river", 1], ["complete", 3]], [["flop", 2], ["complete", 4]], [["flop", 1], ["river", 2], ["complete", 4]], [["complete", 4]]];
    for (const [name, h] of Object.entries(HANDS)) for (const plan of plans) for (const lead of [0, 1]) {
      const run = (agreement: boolean) => {
        const s = newSession(true, true, agreement);
        if (lead) s.t.ingest(reading(null));
        const subs: number[] = [];
        for (const [stage, n] of plan) for (let i = 0; i < n; i++) { s.t.ingest(frame(h, stage)); subs.push(s.api.submitted().length); }
        return { subs, rows: s.api.submitted() };
      };
      const on = run(true), off = run(false);
      expect(on, `${name} ${JSON.stringify(plan)} lead ${lead}`).toEqual(off);
      expect(on.rows).toEqual([handRow(h)]);
    }
  });

  it("a partial frame is withheld even when memory holds a complete hand; the next frame that shows all nine submits it", () => {
    const s = newSession();
    for (const stage of ["flop", "turn", "river"] as Stage[]) s.t.ingest(frame(DEALER_WINS, stage));
    s.t.ingest(frame(DEALER_WINS, "complete")); // armed: memory COMPLETE, one agreeing complete frame
    s.t.ingest(frame(DEALER_WINS, "flop")); // a frame that shows only five cards
    expect(s.api.submitted()).toEqual([]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("a card that is missing for a few frames and then reappears: the correct hand is submitted, once, and only when all nine show", () => {
    const s = newSession();
    const missing = (n: number) => { for (let i = 0; i < n; i++) s.t.ingest(reading({ ...cardsOf(DEALER_WINS), dealer_2: undefined } as unknown as Cards)); };
    s.t.ingest(frame(DEALER_WINS, "flop")); s.t.ingest(frame(DEALER_WINS, "turn")); s.t.ingest(frame(DEALER_WINS, "river"));
    s.t.ingest(frame(DEALER_WINS, "complete"));
    missing(3);
    expect(s.api.submitted()).toEqual([]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toHaveLength(1);
  });

  it("a frame whose card disagrees with memory is withheld (28C unchanged), as is a frame with a different card in a slot memory also holds", () => {
    const s = newSession();
    for (const stage of ["flop", "turn", "river", "complete"] as Stage[]) s.t.ingest(frame(DEALER_WINS, stage));
    s.t.ingest(reading({ ...cardsOf(DEALER_WINS), turn: "KC" }));
    expect(s.api.submitted()).toEqual([]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("the gate defers only: it never clears memory, changes the round, or moves the 28A boundary count", () => {
    const on = newSession();
    const off = newSession(true, true, false);
    for (const s of [on, off]) { for (let i = 0; i < 1; i++) s.t.ingest(frame(TIE, "complete")); for (const [stage, n] of STAGED) for (let i = 0; i < n; i++) s.t.ingest(frame(PLAYER_WINS, stage)); }
    expect(on.t.getState().roundId).toBe(off.t.getState().roundId);
    expect(asRow(on.t.getState().cards)).toBe(asRow(off.t.getState().cards));
    expect(on.t.memoryBoundaryClears()).toBe(off.t.memoryBoundaryClears());
    expect(on.t.unanchoredSlots()).toEqual(off.t.unanchoredSlots());
  });
});
