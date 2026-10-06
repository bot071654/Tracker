// Phase 28C: what a service-worker restart does to a visual session mid-hand. A restart = a brand-new orchestrator + a fresh
// recorder (everything in the worker is volatile). Characterization only: no production code is changed by this file.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdapterReading } from "../../adapters/types";
import { DEALER_WINS, PLAYER_WINS, STAGE_SLOTS, TIE, cardsOf, handRow, newSession, pick, reading, type Hand, type Stage } from "./phase28HandSwap.testutil";

beforeAll(() => { vi.useFakeTimers({ toFake: ["performance", "Date"] }); vi.setSystemTime(new Date("2026-10-06T12:00:00.000Z")); });
afterAll(() => vi.useRealTimers());

const frame = (hand: Hand, stage: Stage, opts = {}): AdapterReading => reading(pick(cardsOf(hand), STAGE_SLOTS[stage]), opts);
const feed = (s: ReturnType<typeof newSession>, hand: Hand, steps: Array<[Stage, number]>) => steps.forEach(([stage, n]) => { for (let i = 0; i < n; i++) s.t.ingest(frame(hand, stage)); });
const REST: Array<[string, Array<[Stage, number]>, Array<[Stage, number]>]> = [
  ["flop", [["flop", 2]], [["flop", 1], ["turn", 2], ["river", 2], ["complete", 4]]],
  ["turn", [["flop", 2], ["turn", 2]], [["turn", 1], ["river", 2], ["complete", 4]]],
  ["river", [["flop", 2], ["turn", 2], ["river", 2]], [["complete", 4]]],
  ["complete, armed", [["flop", 2], ["complete", 1]], [["complete", 3]]],
];

describe("Phase 28C: restart during an active hand", () => {
  it.each(REST)("restart at %s: the new worker records exactly the real hand, from a clean state", (_name, before, after) => {
    const pre = newSession();
    feed(pre, DEALER_WINS, before);
    const post = newSession(); // the worker is terminated and restarted
    expect(post.t.getState().roundId).toBe(0);
    feed(post, DEALER_WINS, after);
    expect(post.api.submitted()).toEqual([handRow(DEALER_WINS)]);
    expect(pre.api.submitted()).toEqual([]); // a hand that had not completed is simply lost with the worker (safe loss)
    expect(post.t.unanchoredSlots()).toEqual([]);
  });

  it("restart after submission: the same hand is submitted again (the visual recorder is volatile, so nothing can dedupe it)", () => {
    const pre = newSession();
    feed(pre, DEALER_WINS, [["flop", 2], ["complete", 2]]);
    expect(pre.api.submitted()).toEqual([handRow(DEALER_WINS)]);
    const post = newSession();
    feed(post, DEALER_WINS, [["complete", 3]]);
    expect(post.api.submitted()).toEqual([handRow(DEALER_WINS)]);
  });

  it("Phase 28B survives a restart: a refused card is never recorded, even one that was anchored before the restart", () => {
    const pre = newSession();
    for (let i = 0; i < 3; i++) pre.t.ingest(reading(cardsOf(DEALER_WINS)));
    expect(pre.api.submitted()).toHaveLength(1);
    const refusedWrong = () => reading({ ...cardsOf(DEALER_WINS), river: "6C" }, { refused: ["river"], conf: { river: 0.9 } });
    const post = newSession();
    for (let i = 0; i < 6; i++) post.t.ingest(refusedWrong());
    expect(post.api.submitted()).toEqual([]);
    expect(post.t.unanchoredSlots()).toEqual(["river"]);
  });

  it("a new hand after a restart inherits nothing from the pre-restart hand", () => {
    const pre = newSession();
    feed(pre, DEALER_WINS, [["flop", 2]]);
    const post = newSession();
    feed(post, PLAYER_WINS, [["flop", 2], ["complete", 4]]);
    expect(post.api.submitted()).toEqual([handRow(PLAYER_WINS)]);
  });

  // Found by this investigation (reproducible WITHOUT a restart): hand A seen only to the flop, then replaced IN PLACE by hand B sharing both
  // hole cards and the first flop card. Only two slots are contradicted (< handBoundary.minSlots 3), so Phase 28A does not fire, and every card is
  // confidently read, so Phase 28B does not withhold: a composite was submitted. Fixed by Phase 28C (requireFrameAgreement); see phase28cFrameAgreement.test.ts.
  it("a partial hand A replaced in place by B does not submit a composite", () => {
    const s = newSession();
    feed(s, TIE, [["flop", 3]]);
    feed(s, PLAYER_WINS, [["complete", 4]]);
    const real = new Set([handRow(TIE), handRow(PLAYER_WINS)]);
    expect(s.api.submitted().filter((r) => !real.has(r))).toEqual([]);
  });
});
