/**
 * Which round timings were actually OBSERVED (Phase 28E).
 *
 * core/rounds.ts's RoundTimer - kept verbatim from the Python reference - stamps a round's start on the first poll that
 * shows cards, and the flop on the first poll at FLOP or later. That is exact when the tracker watched the hand being dealt,
 * and fabricated when it began watching an already-active hand (a restarted service worker, a tab opened mid-hand, the first
 * capture of a visual session) or - for the visual session - when the 2-card PLAYER stage cannot be seen at all: the "start"
 * is then just the first frame, deal->flop reads 0, and the round shrinks to what happened to be seen.
 *
 * This class mirrors the timer's round boundaries (a new generation, or cards after a WAITING poll) and remembers how each
 * round was first seen, so TrackerOrchestrator can null the values whose starting moment was never observed. The timer itself
 * is not touched; null is its own "not seen" representation (RoundTimer.timings()'s docstring), already accepted by the
 * backend model, the database columns and the spreadsheet export.
 *
 * A moment counts as observed only when the tracker saw the table in an EARLIER state and then saw it arrive there:
 *   deal (round start)  the round's first non-WAITING phase was PLAYER_CARDS, and it was not the tracker's very first poll
 *                       (a first poll that already shows cards is a hand under way: Python's started_mid_hand)
 *   flop                the round's first phase was PLAYER_CARDS (the flop was then watched arriving), or FLOP right after
 *                       the tracker had already seen the table without it (not its first poll)
 *   showdown            the round's first phase was before COMPLETE
 * and each reported interval needs both of its ends:
 *   round_started_at / round_seconds / deal_to_flop_seconds     need the deal
 *   flop_to_showdown_seconds                                    needs the flop
 *   seconds_since_previous_round                                needs this round's deal AND the previous round's showdown
 *
 * Normal DOM hands (PLAYER stage seen, tracker already running) keep every value; a visual session never sees the deal, so
 * its start-derived values are null while flop_to_showdown survives when the flop was watched arriving.
 */

import type { Phase, RoundTimings } from "../core/types";
import { COMPLETE, FLOP, PLAYER_CARDS, WAITING } from "../core/state";

const ORDER: readonly Phase[] = ["WAITING", "PLAYER_CARDS", "FLOP", "TURN", "RIVER", "COMPLETE"];
const rank = (phase: Phase) => ORDER.indexOf(phase);

export class TimingObservation {
  private seenAnyPoll = false;
  private generation: number | null = null;
  private idle = true;
  // The round currently being timed.
  private firstPhase: Phase | null = null;
  private tracking = false; // the tracker's very first poll already showed cards (a hand under way)
  private reachedComplete = false;
  // Was the showdown of the most recently ended round that reached one observed? (null = no such round yet.)
  private previousShowdownObserved: boolean | null = null;

  /** Mirror of RoundTimer.observe(): same round boundaries, plus how each round was first seen. */
  observe(phase: Phase, generation: number | null = null): void {
    const firstPoll = !this.seenAnyPoll;
    this.seenAnyPoll = true;

    if (generation !== null && generation !== this.generation) {
      this.generation = generation;
      this.endRound();
      this.idle = true;
    }

    if (phase === WAITING) {
      this.idle = true;
      return;
    }

    if (this.idle) {
      this.endRound();
      this.idle = false;
      this.firstPhase = phase;
      this.tracking = firstPoll;
    }

    if (phase === COMPLETE) this.reachedComplete = true;
  }

  /** Same moment the timer moves a finished round's showdown into previousShowdownAt: only a round that had one counts. */
  private endRound(): void {
    if (this.reachedComplete && this.firstPhase !== null) {
      this.previousShowdownObserved = rank(this.firstPhase) < rank(COMPLETE);
    }
    this.firstPhase = null;
    this.tracking = false;
    this.reachedComplete = false;
  }

  /** `timings` with every value whose starting moment was not observed replaced by null. */
  mask(timings: RoundTimings): RoundTimings {
    const first = this.firstPhase;
    if (first === null) return timings; // no round in progress: nothing was stamped, nothing to mask
    const dealObserved = !this.tracking && first === PLAYER_CARDS;
    const flopObserved = first === PLAYER_CARDS || (first === FLOP && !this.tracking);
    const showdownObserved = rank(first) < rank(COMPLETE);
    return {
      roundStartedAt: dealObserved ? timings.roundStartedAt : null,
      dealToFlopSeconds: dealObserved && flopObserved ? timings.dealToFlopSeconds : null,
      flopToShowdownSeconds: flopObserved && showdownObserved ? timings.flopToShowdownSeconds : null,
      roundSeconds: dealObserved && showdownObserved ? timings.roundSeconds : null,
      secondsSincePreviousRound: dealObserved && this.previousShowdownObserved === true ? timings.secondsSincePreviousRound : null,
    };
  }
}
