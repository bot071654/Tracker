/**
 * Phase 28C - submit-time consistency (TrackerOrchestratorConfig.requireFrameAgreement, on for the visual session only).
 *
 * The defect: a hand A seen only to the flop, replaced IN PLACE by a hand B that shares both hole cards and the first flop
 * card, contradicts only 2 slots (< handBoundary.minSlots 3). CardMemory keeps A's three flop votes, B's two cards at the
 * turn/river/dealer slots are new, and stableCompletion (which compares MEMORY snapshots, not the frame) is satisfied on B's
 * second frame - so a mixture of A and B was submitted, with every card confidently read (Phase 28B passes).
 * Observed (also in real Chrome, with no worker restart): AS AH 2D 3D 4D KD 3S 7C 8C.
 *
 * The invariant: a hand is submitted only on a frame whose shown cards equal the cards CardMemory holds for those slots.
 * Anything else is a pure deferral - memory, phase and stability keep running and the hand goes out once the votes have
 * converged. (Phase 29 tightened "every slot the frame shows" to "all nine slots, each shown and agreeing": a slot the frame
 * does not show cannot vouch for what memory holds there; see phase29ThinA.repro.test.ts.)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TrackerOrchestrator } from "../tracker";
import type { AdapterReading } from "../../adapters/types";
import type { CardSlot } from "../../core/types";
import { DEALER_WINS, HANDS, PLAYER_WINS, RecordingApi, STAGE_SLOTS, TIE, asRow, cardsOf, handRow, newSession, pick, reading, type Hand, type Stage } from "./phase28HandSwap.testutil";

beforeAll(() => { vi.useFakeTimers({ toFake: ["performance", "Date"] }); vi.setSystemTime(new Date("2026-10-06T12:00:00.000Z")); });
afterAll(() => vi.useRealTimers());

const frame = (hand: Hand, stage: Stage, opts = {}): AdapterReading => reading(pick(cardsOf(hand), STAGE_SLOTS[stage]), opts);
const feed = (s: ReturnType<typeof newSession>, hand: Hand, stage: Stage, n: number) => { for (let i = 0; i < n; i++) s.t.ingest(frame(hand, stage)); };
/** The full hand with some slots showing a DIFFERENT card (a confident misread / a stray card) in this one frame. */
const withShown = (hand: Hand, shown: Partial<Record<CardSlot, string | null>>): AdapterReading => reading({ ...cardsOf(hand), ...shown } as Record<CardSlot, string>);
const heldRow = (s: ReturnType<typeof newSession>) => asRow(s.t.getState().cards);
/** hand `h` known to memory up to the river, plus ONE agreeing COMPLETE frame: the next agreeing COMPLETE frame would submit. */
function armed(h: Hand = DEALER_WINS) {
  const s = newSession();
  feed(s, h, "flop", 1); feed(s, h, "turn", 1); feed(s, h, "river", 1); feed(s, h, "complete", 1);
  expect(s.api.submitted()).toEqual([]);
  return s;
}

describe("Phase 28C: the composite from an in-place swap of a partly seen hand", () => {
  it("without the guard the composite is submitted (the defect)", () => {
    const s = newSession(true, true, false);
    feed(s, TIE, "flop", 3);
    feed(s, PLAYER_WINS, "complete", 4);
    expect(s.api.submitted()).toContain("AS AH 2D 3D 4D KD 3S 7C 8C");
  });

  it("with the guard nothing is submitted while memory disagrees with the table, and B is submitted once, from agreeing memory", () => {
    const s = newSession();
    feed(s, TIE, "flop", 3);
    const trace: Array<{ held: string; subs: number }> = [];
    for (let i = 0; i < 10; i++) {
      s.t.ingest(frame(PLAYER_WINS, "complete"));
      trace.push({ held: heldRow(s), subs: s.api.submitted().length });
    }
    const composite = trace.filter((x) => x.held !== handRow(PLAYER_WINS)).map((x) => x.subs);
    expect(composite.length).toBeGreaterThan(0); // memory really was a mixture for some frames (the guard was exercised)
    expect(composite.every((n) => n === 0)).toBe(true); // ...and nothing was submitted in any of them
    expect(s.api.submitted()).toEqual([handRow(PLAYER_WINS)]); // convergence: B, exactly once
    expect(trace.at(-1)).toEqual({ held: handRow(PLAYER_WINS), subs: 1 });
  });

  it("the guard defers, it never clears: round id, memory and the hand on screen are untouched by it", () => {
    const on = newSession();
    const off = newSession(true, true, false);
    for (const s of [on, off]) { feed(s, TIE, "flop", 3); feed(s, PLAYER_WINS, "complete", 4); }
    expect(on.t.getState().roundId).toBe(off.t.getState().roundId);
    expect(heldRow(on)).toBe(heldRow(off));
    expect(on.t.memoryBoundaryClears()).toBe(off.t.memoryBoundaryClears());
  });
});

describe("Phase 28C: the invariant slot by slot", () => {
  it("a normal hand (frames agree with memory) is submitted exactly as before: same hand, same frame", () => {
    for (const [name, h] of Object.entries(HANDS)) {
      const on = newSession();
      const off = newSession(true, true, false);
      const when = (s: ReturnType<typeof newSession>) => {
        const at: number[] = [];
        let n = 0;
        for (const [stage, k] of [["flop", 2], ["turn", 2], ["river", 2], ["complete", 4]] as Array<[Stage, number]>) for (let i = 0; i < k; i++) { s.t.ingest(frame(h, stage)); n++; at.push(s.api.submitted().length); }
        return { at, subs: s.api.submitted() };
      };
      const a = when(on), b = when(off);
      expect(a, name).toEqual(b);
      expect(a.subs, name).toEqual([handRow(h)]);
    }
  });

  it("one slot disagreeing on the frame: no submission; the next agreeing frame submits the hand once", () => {
    const s = armed();
    s.t.ingest(withShown(DEALER_WINS, { turn: "KC" })); // memory still holds 3H (two votes against one), the frame shows KC
    expect(heldRow(s)).toBe(handRow(DEALER_WINS));
    expect(s.api.submitted()).toEqual([]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toHaveLength(1);
  });

  it("without the guard that same single-slot frame is submitted straight away (control: the guard is what defers it)", () => {
    const s = newSession(true, true, false);
    feed(s, DEALER_WINS, "flop", 1); feed(s, DEALER_WINS, "turn", 1); feed(s, DEALER_WINS, "river", 1); feed(s, DEALER_WINS, "complete", 1);
    s.t.ingest(withShown(DEALER_WINS, { turn: "KC" }));
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("several slots disagreeing on the frame: no submission until the frames agree again", () => {
    const s = armed();
    s.t.ingest(withShown(DEALER_WINS, { flop_1: "KC", turn: "JC", dealer_1: "4C" }));
    expect(heldRow(s)).toBe(handRow(DEALER_WINS));
    expect(s.api.submitted()).toEqual([]);
    s.t.ingest(withShown(DEALER_WINS, { river: "5C", dealer_2: "4H" }));
    expect(s.api.submitted()).toEqual([]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("a slot the frame does not show defers the submission (Phase 29), and the next frame that shows all nine submits the hand once", () => {
    const s = armed();
    s.t.ingest(withShown(DEALER_WINS, { flop_2: null, dealer_2: null })); // two cards not shown in this frame (occluded / region missed)
    expect(s.api.submitted()).toEqual([]);
    expect(heldRow(s)).toBe(handRow(DEALER_WINS)); // memory is untouched by the deferral
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toEqual([handRow(DEALER_WINS)]);
    s.t.ingest(frame(DEALER_WINS, "complete"));
    expect(s.api.submitted()).toHaveLength(1);
    // a hand whose nine cards are never all shown in one frame is never submitted, and nothing is invented
    const never = newSession();
    for (let i = 0; i < 8; i++) never.t.ingest(withShown(DEALER_WINS, { dealer_2: null }));
    expect(never.api.submitted()).toEqual([]);
  });
});

describe("Phase 28C: neighbouring rules are untouched", () => {
  it("Phase 28B still blocks a refused, never-confident card with the new guard OFF and with it ON", () => {
    const refusedWrong = () => reading({ ...cardsOf(DEALER_WINS), river: "6C" }, { refused: ["river"], conf: { river: 0.9 } });
    for (const agreement of [false, true]) {
      const s = newSession(true, true, agreement);
      for (let i = 0; i < 6; i++) s.t.ingest(refusedWrong());
      expect(s.api.submitted(), `agreement ${agreement}`).toEqual([]);
      expect(s.t.unanchoredSlots()).toEqual(["river"]);
    }
    const noGate = newSession(true, false, false);
    for (let i = 0; i < 6; i++) noGate.t.ingest(refusedWrong());
    expect(noGate.api.submitted()).toHaveLength(1); // the gate is what blocks it
  });

  it("the guard does not weaken Phase 28A: a full-hand in-place swap is still cleared at the boundary and submitted as B", () => {
    const s = newSession();
    feed(s, TIE, "complete", 3);
    feed(s, DEALER_WINS, "complete", 4);
    expect(s.api.submitted()).toEqual([handRow(TIE), handRow(DEALER_WINS)]);
  });

  it("the default (DOM) orchestrator has no frame-agreement rule: a disagreeing frame is submitted as before", () => {
    const api = new RecordingApi();
    const t = new TrackerOrchestrator({ apiClient: api });
    t.ingest(withShown(DEALER_WINS, { turn: "KC" }));
    expect(api.submitted()).toHaveLength(1);
    // and one hand, one submission, in the ordinary way
    const api2 = new RecordingApi();
    const t2 = new TrackerOrchestrator({ apiClient: api2 });
    for (let i = 0; i < 3; i++) t2.ingest(reading(cardsOf(DEALER_WINS)));
    expect(api2.submitted()).toEqual([handRow(DEALER_WINS)]);
  });
});
