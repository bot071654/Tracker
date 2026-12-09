/**
 * Phase 28A - the exhaustive hand-swap matrix, BEFORE and AFTER the hand-boundary rule. Separate from
 * phase28HandSwap.repro.test.ts only because it runs ~25,000 full orchestrator sessions and is the slow part.
 */
import { describe, expect, it } from "vitest";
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
describe("the 5,715-case hand-swap matrix (A = tie -> B = playerWins, shared hole cards AS AH), before and after", () => {
  const grid: Array<[History, number]> = [];
  for (let f = 0; f <= 4; f++) for (let t = 0; t <= 4; t++) for (let r = 0; r <= 4; r++) for (let c = 1; c <= 5; c++) for (let nb = 1; nb <= 14; nb++) grid.push([{ flop: f, turn: t, river: r, complete: c }, nb]);

  it("BEFORE (rule off - the pre-fix behaviour): exactly 5,715 of 8,750 histories submit a composite hand", () => {
    expect(grid).toHaveLength(8750);
    const failing = grid.filter(([hist, nb]) => swap(TIE, PLAYER_WINS, hist, nb, false).composites.length > 0).length;
    expect(failing).toBe(5715);
  });

  it("AFTER (rule on): zero of the 8,750 histories - including all 5,715 - submit a composite, and none holds a composite for two frames running", () => {
    let composite = 0;
    let stableMix = 0;
    for (const [hist, nb] of grid) {
      const r = swap(TIE, PLAYER_WINS, hist, nb);
      if (r.composites.length > 0) composite++;
      const mixed = r.trace.map((row) => row !== r.A && row !== r.B);
      for (let i = 1; i < mixed.length; i++) if (mixed[i] && mixed[i - 1]) stableMix++;
      // and the end state is never a mixture:
      expect([r.A, r.B]).toContain(r.held);
    }
    expect(composite).toBe(0);
    expect(stableMix).toBe(0);
  });

  it("generality: every ordered pair of the six fixture hands over a coarse history grid (6,720 swaps) - zero composites", () => {
    let runs = 0;
    for (const an of HAND_NAMES) for (const bn of HAND_NAMES) {
      if (an === bn) continue;
      for (let f = 0; f <= 3; f += 3) for (let t = 0; t <= 3; t += 3) for (let rv = 0; rv <= 3; rv += 3) for (let c = 1; c <= 4; c++) for (const nb of [1, 2, 3, 4, 6, 9, 12]) {
        const r = swap(HANDS[an], HANDS[bn], { flop: f, turn: t, river: rv, complete: c }, nb);
        runs++;
        expect(r.composites, `${an}->${bn} ${f}/${t}/${rv}/${c} nb=${nb}`).toEqual([]);
      }
    }
    expect(runs).toBe(30 * 2 * 2 * 2 * 4 * 7);
  });
});

