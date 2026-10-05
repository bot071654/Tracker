/**
 * Accumulates what each slot has been read as over the course of a hand.
 * Ported from core/memory.py (see that module's docstring for the full
 * rationale behind vote-weighting and the three clear conditions).
 */

import type { CardRead, CardSlot } from "./types";
import { CARD_SLOTS, PLAYER_SLOTS } from "./state";
import { voteScore } from "./cards";

type Tally = Map<string, [total: number, readings: number, best: number]>;

export class CardMemory {
  readonly clearFrames: number;
  readonly confirmFrames: number;

  private votes: Map<CardSlot, Tally> = new Map();
  /** slot -> best-supported card. Partial: only slots ever confirmed since the last clear. */
  cards: Partial<Record<CardSlot, string>> = {};
  held: Set<CardSlot> = new Set();
  /** Bumped on every clear, so hands can't blend. */
  generation = 0;

  private emptyStreak = 0;
  private seatEmptyStreak = 0;
  private newDealStreak = 0;

  constructor(clearFrames = 10, confirmFrames = 2) {
    this.clearFrames = Math.max(1, Math.trunc(clearFrames));
    this.confirmFrames = Math.max(1, Math.trunc(confirmFrames));
  }

  /** (total confidence, readings, best single reading) behind `slot`. */
  support(slot: CardSlot): readonly [number, number, number] {
    const card = this.cards[slot];
    const tally = card ? this.votes.get(slot)?.get(card) : undefined;
    return tally ? [tally[0], tally[1], tally[2]] : [0.0, 0, 0.0];
  }

  /** Short description of why a slot reads the way it does, for the log. */
  evidence(slot: CardSlot): string {
    const [, readings, best] = this.support(slot);
    return readings ? `${best.toFixed(2)}/${readings}` : "-";
  }

  /**
   * Drop specific slots so they are read again from scratch. `reason` is
   * accepted (unused here) so future orchestration code can pass one, the
   * way tracker.py's call sites do, once logging is ported (Phase 8).
   */
  forget(slots: readonly CardSlot[], _reason?: string): void {
    const dropped = slots.filter((slot) => slot in this.cards);
    if (dropped.length === 0) return;
    for (const slot of dropped) {
      delete this.cards[slot];
      this.votes.delete(slot);
      this.held.delete(slot);
    }
  }

  /**
   * Drops the tally. `generation` - the round id the tracker publishes -
   * advances only when there was a hand to drop.
   *
   * Python's core/memory.py bumps it on EVERY clear. That is harmless when
   * each reading is rare and de-duplicated, but a source that reports every
   * captured frame (visual capture) keeps feeding empty polls to an empty
   * table: every clearFrames of them cleared the already-empty memory again,
   * so the round id climbed for as long as the table stayed empty (Phase 26
   * measured 0 -> 6 over 61 empty frames, and 0 -> 61 with clearFrames=1).
   * Clearing nothing is not the end of a round, so it no longer starts one:
   * a hand's end still advances the id exactly once, at the clear that
   * actually removes it. The streak counters reset either way.
   */
  clear(_reason?: string): void {
    const hadHand = Object.keys(this.cards).length > 0 || this.votes.size > 0;
    this.votes = new Map();
    this.cards = {};
    this.held = new Set();
    this.emptyStreak = 0;
    this.seatEmptyStreak = 0;
    this.newDealStreak = 0;
    if (hadHand) this.generation += 1;
  }

  /**
   * True when both player cards have read as a different pair repeatedly.
   * One frame is not enough - see core/memory.py's _is_new_deal docstring.
   */
  private isNewDeal(cards: Record<CardSlot, string | null>): boolean {
    const fresh = [cards.player_1, cards.player_2];
    const known = [this.cards.player_1, this.cards.player_2];
    const allFresh = fresh.every((c): c is string => Boolean(c));
    const allKnown = known.every((c): c is string => Boolean(c));
    if (!allFresh || !allKnown) {
      this.newDealStreak = 0;
      return false;
    }
    const knownSet = new Set(known as string[]);
    const overlaps = (fresh as string[]).some((card) => knownSet.has(card));
    if (overlaps) {
      this.newDealStreak = 0;
      return false;
    }
    this.newDealStreak += 1;
    return this.newDealStreak >= this.confirmFrames;
  }

  /**
   * Fold this poll into memory and return the effective cards.
   *
   * Python's CardMemory.update returns a partial dict (only slots ever
   * confirmed). This port normalizes the return to a full 9-key record with
   * `null` for unconfirmed slots - a deliberate, documented compatibility
   * difference: every Python call site either uses `.get()` (defaulting to
   * None) or is only reached once all 9 keys are already guaranteed present
   * (see stableCompletion), so this is behaviorally equivalent everywhere
   * while avoiding TypeScript's partial/full record ambiguity.
   */
  update(
    cards: Record<CardSlot, string | null>,
    reads: Record<CardSlot, CardRead>,
  ): Record<CardSlot, string | null> {
    const anyPresent = CARD_SLOTS.some((slot) => reads[slot]?.present);
    this.emptyStreak = anyPresent ? 0 : this.emptyStreak + 1;

    const seatPresent = PLAYER_SLOTS.some((slot) => reads[slot]?.present);
    this.seatEmptyStreak = seatPresent ? 0 : this.seatEmptyStreak + 1;

    if (this.emptyStreak >= this.clearFrames) {
      this.clear("table empty");
    } else if (this.seatEmptyStreak >= this.clearFrames * 2) {
      // Belt and braces: if the table never quite reads as empty, the
      // player's seat emptying still ends the hand.
      this.clear("player seat empty");
    }

    if (this.isNewDeal(cards)) {
      this.clear("new player cards");
    }

    for (const slot of CARD_SLOTS) {
      const card = cards[slot];
      if (!card) continue;
      const confidence = Math.max(0.01, reads[slot].confidence);
      let tally = this.votes.get(slot);
      if (!tally) {
        tally = new Map();
        this.votes.set(slot, tally);
      }
      const entry = tally.get(card) ?? [0.0, 0, 0.0];
      entry[0] += confidence;
      entry[1] += 1;
      entry[2] = Math.max(entry[2], confidence);
      tally.set(card, entry);

      // Python: max(tally, key=lambda option: vote_score(tally[option])) -
      // Python's max() returns the FIRST item on a tie (dict iteration order
      // = insertion order). A naive `>=` reduce would let the LAST-inserted
      // tie win instead, so this loop uses strict `>`.
      let winner: string | undefined;
      let winnerScore = -Infinity;
      for (const [option, value] of tally) {
        const score = voteScore(value);
        if (winner === undefined || score > winnerScore) {
          winner = option;
          winnerScore = score;
        }
      }

      this.cards[slot] = winner;
    }

    this.held = new Set(
      (Object.keys(this.cards) as CardSlot[]).filter((slot) => !cards[slot]),
    );

    const effective = {} as Record<CardSlot, string | null>;
    for (const slot of CARD_SLOTS) effective[slot] = this.cards[slot] ?? null;
    return effective;
  }
}
