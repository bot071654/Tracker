/**
 * Timing the round as the tracker watches it happen, plus the stable-
 * completion gate. Ported from core/rounds.py.
 */

import type { CardSlot, Phase, RoundTimings } from "./types";
import { COMPLETE, FLOP, RIVER, TURN, WAITING } from "./state";

/** Monotonic clock in SECONDS (matches Python's time.monotonic() units). */
export type Clock = () => number;
export type WallClock = () => Date;

const defaultClock: Clock = () => performance.now() / 1000;
const defaultWallClock: WallClock = () => new Date();

/**
 * Times the round as the tracker watches it happen. Four moments matter,
 * each recorded the first time it is reached so a flickering read cannot
 * move it: started, flop, showdown, cleared. See core/rounds.py's
 * RoundTimer docstring for the full rationale (monotonic vs wall clock).
 */
export class RoundTimer {
  private clock: Clock;
  private wallClock: WallClock;

  startedAt: number | null = null;
  startedWall: Date | null = null;
  flopAt: number | null = null;
  showdownAt: number | null = null;
  previousShowdownAt: number | null = null;
  generation: number | null = null;
  private idle = true;

  constructor(clock: Clock = defaultClock, wallClock: WallClock = defaultWallClock) {
    this.clock = clock;
    this.wallClock = wallClock;
  }

  /** Fold one poll into the timings. */
  observe(state: Phase, generation: number | null = null): void {
    const now = this.clock();

    if (generation !== null && generation !== this.generation) {
      this.generation = generation;
      this.beginNewRound();
      // The table need never have looked empty - a new deal can be
      // recognised straight from new player cards - so the round is
      // re-armed here and starts on the cards seen in this same poll.
      this.idle = true;
    }

    if (state === WAITING) {
      this.idle = true;
      return;
    }

    if (this.idle) {
      this.beginNewRound();
      this.idle = false;
      this.startedAt = now;
      this.startedWall = this.wallClock();
    }

    if (this.flopAt === null && (state === FLOP || state === TURN || state === RIVER || state === COMPLETE)) {
      this.flopAt = now;
    }
    if (this.showdownAt === null && state === COMPLETE) {
      this.showdownAt = now;
    }
  }

  private beginNewRound(): void {
    if (this.showdownAt !== null) {
      this.previousShowdownAt = this.showdownAt;
    }
    this.startedAt = null;
    this.startedWall = null;
    this.flopAt = null;
    this.showdownAt = null;
  }

  private static gap(earlier: number | null, later: number | null): number | null {
    if (earlier === null || later === null) return null;
    return Math.round(Math.max(0.0, later - earlier) * 100) / 100;
  }

  /** The round's timings in seconds, with null for anything not seen. */
  timings(): RoundTimings {
    return {
      roundStartedAt: this.startedWall,
      dealToFlopSeconds: RoundTimer.gap(this.startedAt, this.flopAt),
      flopToShowdownSeconds: RoundTimer.gap(this.flopAt, this.showdownAt),
      roundSeconds: RoundTimer.gap(this.startedAt, this.showdownAt),
      secondsSincePreviousRound: RoundTimer.gap(this.previousShowdownAt, this.startedAt),
    };
  }

  /** One line for the log. */
  describe(): string {
    const t = this.timings();
    const parts: string[] = [];
    const items: Array<[number | null, string]> = [
      [t.roundSeconds, "round"],
      [t.dealToFlopSeconds, "deal->flop"],
      [t.flopToShowdownSeconds, "flop->showdown"],
      [t.secondsSincePreviousRound, "since last round"],
    ];
    for (const [value, label] of items) {
      if (value !== null) parts.push(`${label} ${value.toFixed(1)}s`);
    }
    return parts.length ? parts.join(", ") : "no timings yet";
  }
}

export interface StableState {
  cards: readonly (string | null)[] | null;
  count: number;
}

function arraysEqual(a: readonly (string | null)[], b: readonly (string | null)[]): boolean {
  // Python compares tuples with `==` (deep value equality); JS arrays compare
  // by reference with `===`, so this explicit check is required - the same
  // spirit as compareScores in handEvaluator.ts, but for equality rather
  // than ordering.
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Whether a COMPLETE table has now read the same nine cards `required`
 * times running. Python: core.rounds.stable_completion
 *
 * IMPORTANT: state !== COMPLETE resets unconditionally, before `required`
 * is even consulted - preserved exactly from the Python (Phase 4.3 review),
 * so a misconfigured `required <= 0` still cannot make a non-COMPLETE phase
 * "ready."
 */
export function stableCompletion(
  state: Phase,
  cards: Record<CardSlot, string | null>,
  cardSlots: readonly CardSlot[],
  previous: StableState,
  required: number,
): readonly [StableState, boolean] {
  if (state !== COMPLETE) {
    return [{ cards: null, count: 0 }, false];
  }

  const snapshot = cardSlots.map((slot) => cards[slot]);
  const updated: StableState =
    previous.cards !== null && arraysEqual(snapshot, previous.cards)
      ? { cards: snapshot, count: previous.count + 1 }
      : { cards: snapshot, count: 1 };

  return [updated, updated.count >= required];
}
