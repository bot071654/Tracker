/**
 * Accumulates what each slot has been read as over the course of a hand.
 * Ported from core/memory.py (see that module's docstring for the full
 * rationale behind vote-weighting and the three clear conditions).
 */

import type { CardRead, CardSlot } from "./types";
import { CARD_SLOTS, PLAYER_SLOTS } from "./state";
import { voteScore } from "./cards";

type Tally = Map<string, [total: number, readings: number, best: number]>;

/**
 * Opt-in hand-boundary detection by CONFIDENT CONTRADICTION (Phase 28A). Off unless supplied, in which
 * case CardMemory behaves exactly as ported from core/memory.py.
 *
 * The problem it closes: votes are per slot, and slots have unequal histories (a dealer card is only
 * ever seen at COMPLETE, the river only from RIVER), so when a new hand replaces a finished one with no
 * empty frames in between and the player's hole cards overlap (isNewDeal needs NO overlap), the slots
 * flip at different frames and the table holds - and stableCompletion then accepts - a composite of
 * both hands. Stability was being treated as coherence.
 *
 * A boundary is declared only on evidence that cannot arise inside one hand:
 *   - a slot is CONTRADICTED in a frame when memory holds card h for it, h was itself read CONFIDENTLY at
 *     least once since the last clear (it is anchored), and this frame reads the slot present, CONFIDENT,
 *     and as a different card;
 *   - `minSlots` slots must be contradicted, by the SAME fresh card each, in `frames` consecutive
 *     frames, measured against what was held when the run began (so votes flipping meanwhile cannot hide it).
 * One misread, two misreads, a refused (unconfident) read of any number of slots, a held card that was
 * only ever guessed, or a one-frame glitch therefore never reset a hand. Cards appearing late in a hand
 * (a slot that was empty) are not contradictions: only a held card being contradicted is.
 */
export interface HandBoundaryConfig {
  /** Distinct slots that must be confidently contradicted (>= 2; the visual session uses 3). */
  readonly minSlots: number;
  /** Consecutive frames the same contradiction must hold (>= 1; the visual session uses 2). */
  readonly frames: number;
}

export class CardMemory {
  readonly clearFrames: number;
  readonly confirmFrames: number;
  /** Null (the default) = no confident-contradiction boundary detection. */
  readonly boundary: HandBoundaryConfig | null;
  private boundaryCount = 0;
  /** How many times a hand boundary was declared by confident contradiction (read-only; diagnostics and tests). */
  get boundaryClears(): number {
    return this.boundaryCount;
  }

  private votes: Map<CardSlot, Tally> = new Map();
  /** slot -> best-supported card. Partial: only slots ever confirmed since the last clear. */
  cards: Partial<Record<CardSlot, string>> = {};
  held: Set<CardSlot> = new Set();
  /** Bumped on every clear, so hands can't blend. */
  generation = 0;

  private emptyStreak = 0;
  private seatEmptyStreak = 0;
  private newDealStreak = 0;
  /** slot -> card -> number of CONFIDENT reads of it voted since the last clear (what makes a held card "anchored"). */
  private confidentVotes: Map<CardSlot, Map<string, number>> = new Map();
  /** An unconfirmed run of confident contradictions: what was held when it began, and what contradicted it. */
  private boundaryRun: { streak: number; slots: Map<CardSlot, { held: string; fresh: string }> } | null = null;

  constructor(clearFrames = 10, confirmFrames = 2, boundary?: HandBoundaryConfig) {
    this.clearFrames = Math.max(1, Math.trunc(clearFrames));
    this.confirmFrames = Math.max(1, Math.trunc(confirmFrames));
    this.boundary = boundary
      ? { minSlots: Math.max(2, Math.trunc(boundary.minSlots)), frames: Math.max(1, Math.trunc(boundary.frames)) }
      : null;
  }

  /** (total confidence, readings, best single reading) behind `slot`. */
  support(slot: CardSlot): readonly [number, number, number] {
    const card = this.cards[slot];
    const tally = card ? this.votes.get(slot)?.get(card) : undefined;
    return tally ? [tally[0], tally[1], tally[2]] : [0.0, 0, 0.0];
  }

  /**
   * The slots whose SELECTED card has never been read confidently, in that slot, since the last clear (Phase 28B).
   * Such a card is only a candidate: refused reads vote, so a refused guess can be selected - and, on a cold slot,
   * be the only option - without the recogniser ever having accepted it. This is the "anchor" Phase 28A already
   * tracks for the hand-boundary rule. It changes nothing in memory: voting, selection and the returned cards are
   * exactly as before; it only reports.
   */
  unanchoredSlots(): CardSlot[] {
    return CARD_SLOTS.filter((slot) => {
      const card = this.cards[slot];
      return Boolean(card) && (this.confidentVotes.get(slot)?.get(card as string) ?? 0) < 1;
    });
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
      this.confidentVotes.delete(slot);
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
    this.confidentVotes = new Map();
    this.boundaryRun = null;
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
   * True when `boundary.frames` consecutive frames each confidently contradict at least `boundary.minSlots`
   * held, anchored cards with the same fresh cards. Evaluated BEFORE this frame's votes are folded in, so
   * "held" is what the table held when the frame arrived. See HandBoundaryConfig.
   */
  private isHandBoundary(cards: Record<CardSlot, string | null>, reads: Record<CardSlot, CardRead>): boolean {
    const config = this.boundary;
    if (!config) return false;

    if (this.boundaryRun) {
      // The run continues only while enough of the SAME contradictions are confidently repeated.
      const kept = new Map([...this.boundaryRun.slots].filter(([slot, c]) => reads[slot]?.present && reads[slot].confident && cards[slot] === c.fresh));
      if (kept.size >= config.minSlots) {
        this.boundaryRun = { streak: this.boundaryRun.streak + 1, slots: kept };
        return this.boundaryRun.streak >= config.frames;
      }
      this.boundaryRun = null; // broken: fall through and see whether THIS frame starts a new run
    }

    const contradictions = new Map<CardSlot, { held: string; fresh: string }>();
    for (const slot of CARD_SLOTS) {
      const held = this.cards[slot];
      const fresh = cards[slot];
      const read = reads[slot];
      if (!held || !fresh || fresh === held) continue;
      if (!read?.present || !read.confident) continue; // a refused read never contradicts anything
      if ((this.confidentVotes.get(slot)?.get(held) ?? 0) < 1) continue; // the held card was only ever a guess
      contradictions.set(slot, { held, fresh });
    }
    if (contradictions.size < config.minSlots) return false;
    this.boundaryRun = { streak: 1, slots: contradictions };
    return config.frames <= 1;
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
    } else if (this.isHandBoundary(cards, reads)) {
      // A new hand replaced the old one in place. Same effect as the clears above: the round id advances
      // and this frame's reads become the first votes of the new hand - nothing of the old one survives.
      this.boundaryCount += 1;
      this.clear("hand boundary");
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
      if (reads[slot].confident) {
        let anchors = this.confidentVotes.get(slot);
        if (!anchors) {
          anchors = new Map();
          this.confidentVotes.set(slot, anchors);
        }
        anchors.set(card, (anchors.get(card) ?? 0) + 1);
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
