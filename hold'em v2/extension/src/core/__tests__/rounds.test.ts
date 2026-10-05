import { describe, expect, it } from "vitest";
import { RoundTimer, stableCompletion, type StableState } from "../rounds";
import { COMPLETE, FLOP, PLAYER_CARDS, WAITING } from "../state";
import type { CardSlot } from "../types";

describe("RoundTimer", () => {
  function timerWithClock() {
    let now = 0;
    let wall = 0;
    const timer = new RoundTimer(
      () => now,
      () => new Date(wall),
    );
    return {
      timer,
      advance(seconds: number) {
        now += seconds;
        wall += seconds * 1000;
      },
    };
  }

  it("has no timings before anything is observed", () => {
    const { timer } = timerWithClock();
    expect(timer.timings().roundSeconds).toBeNull();
    expect(timer.describe()).toBe("no timings yet");
  });

  it("stamps the start on first sight of cards, and marks the flop/showdown", () => {
    const { timer, advance } = timerWithClock();
    timer.observe(PLAYER_CARDS, 1);
    advance(2);
    timer.observe(FLOP, 1);
    advance(3);
    timer.observe(COMPLETE, 1);

    const timings = timer.timings();
    expect(timings.dealToFlopSeconds).toBeCloseTo(2, 5);
    expect(timings.roundSeconds).toBeCloseTo(5, 5);
    expect(timings.flopToShowdownSeconds).toBeCloseTo(3, 5);
  });

  it("resets to idle on WAITING and starts a fresh round on the next cards", () => {
    const { timer, advance } = timerWithClock();
    timer.observe(PLAYER_CARDS, 1);
    advance(1);
    timer.observe(COMPLETE, 1);
    timer.observe(WAITING, 1);
    advance(4);
    timer.observe(PLAYER_CARDS, 1);

    // previous round's showdown -> this round's start should be ~4s.
    expect(timer.timings().secondsSincePreviousRound).toBeCloseTo(4, 5);
  });

  it("starts a fresh round when the generation changes, even without seeing WAITING first", () => {
    const { timer, advance } = timerWithClock();
    timer.observe(PLAYER_CARDS, 1);
    advance(1);
    timer.observe(COMPLETE, 1);
    advance(1);
    // New generation, cards already present - no WAITING poll in between.
    timer.observe(PLAYER_CARDS, 2);

    const timings = timer.timings();
    expect(timings.dealToFlopSeconds).toBeNull(); // fresh round, flop not seen yet
    expect(timings.roundSeconds).toBeNull();
  });
});

// -- stableCompletion: dedicated tests -----------------------------------
// The Phase 4 review flagged this function as having no dedicated Python
// unit test (only indirect coverage via Tracker._tick in test_integration.py
// / test_duplicate_cards.py / test_screenshot.py). These tests pin its exact
// contract directly.

const CARD_SLOTS: readonly CardSlot[] = ["player_1", "player_2", "flop_1"];

function cardsOf(values: (string | null)[]): Record<CardSlot, string | null> {
  return { player_1: values[0], player_2: values[1], flop_1: values[2] } as Record<CardSlot, string | null>;
}

const EMPTY_STABLE: StableState = { cards: null, count: 0 };

describe("stableCompletion", () => {
  it("resets to not-ready when the phase is not COMPLETE, regardless of the previous count", () => {
    const previous: StableState = { cards: ["8S", "9C", "2D"], count: 5 };
    const [updated, ready] = stableCompletion(FLOP, cardsOf(["8S", "9C", "2D"]), CARD_SLOTS, previous, 2);
    expect(ready).toBe(false);
    expect(updated).toEqual({ cards: null, count: 0 });
  });

  it("is not ready on the first COMPLETE snapshot when required > 1", () => {
    const [updated, ready] = stableCompletion(COMPLETE, cardsOf(["8S", "9C", "2D"]), CARD_SLOTS, EMPTY_STABLE, 2);
    expect(ready).toBe(false);
    expect(updated.count).toBe(1);
  });

  it("becomes ready once the same snapshot repeats `required` times running", () => {
    let state = EMPTY_STABLE;
    let ready = false;
    for (let i = 0; i < 2; i += 1) {
      [state, ready] = stableCompletion(COMPLETE, cardsOf(["8S", "9C", "2D"]), CARD_SLOTS, state, 2);
    }
    expect(ready).toBe(true);
    expect(state.count).toBe(2);
  });

  it("restarts the count at one when the snapshot changes mid-streak (a card caught mid-animation)", () => {
    let [state] = stableCompletion(COMPLETE, cardsOf(["8S", "9C", "2D"]), CARD_SLOTS, EMPTY_STABLE, 3);
    expect(state.count).toBe(1);
    let ready: boolean;
    [state, ready] = stableCompletion(COMPLETE, cardsOf(["8S", "9C", "KS"]), CARD_SLOTS, state, 3);
    expect(state.count).toBe(1); // restarted, not incremented to 2
    expect(ready).toBe(false);
  });

  it("is ready immediately when required is 1", () => {
    const [, ready] = stableCompletion(COMPLETE, cardsOf(["8S", "9C", "2D"]), CARD_SLOTS, EMPTY_STABLE, 1);
    expect(ready).toBe(true);
  });

  it("never becomes ready for a non-COMPLETE phase even if required <= 0 (degenerate config)", () => {
    const [, ready] = stableCompletion(WAITING, cardsOf([null, null, null]), CARD_SLOTS, EMPTY_STABLE, 0);
    expect(ready).toBe(false);
  });
});
