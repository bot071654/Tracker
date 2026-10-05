/**
 * How a slot's card reading stands: the confirmation vocabulary and
 * thresholds. Ported from core/cards.py.
 *
 * Also carries undecidedHalf() and its two margin constants (RANK_MARGIN,
 * SUIT_MARGIN), which lived in recognition/card_recognizer.py in the Python
 * reference. The Phase 5 review found that function to be pure and portable
 * in its own right - it only compares two already-computed numbers against
 * fixed thresholds - so it is folded in here rather than carried into a
 * recognition-specific module this port deliberately excludes.
 */

import type { CardRead, CardStatus, CardSupport } from "./types";
import { CARD_SLOTS } from "./state";

export const EMPTY: CardStatus = "EMPTY";
export const UNKNOWN: CardStatus = "UNKNOWN";
export const AMBIGUOUS: CardStatus = "AMBIGUOUS";
export const CONFIRMING: CardStatus = "CONFIRMING";
export const CONFIRMED: CardStatus = "CONFIRMED";
export const HELD: CardStatus = "HELD";

export const CONFIRMING_READINGS = 2;

// What "well enough matched to be worth arguing about" means. Mirrors
// config/settings.py's default confidence_threshold (0.62).
export const READABLE = 0.62;

// Two readings confirm a card only if one of them was clearly good.
export const STRONG_READING = 0.75;
export const CORROBORATING_READINGS = 3;

// A third reading stands in for some of that strength, but not all of it.
export const CORROBORATED_READING = 0.72;

// undecidedHalf's thresholds - recognition/card_recognizer.py in Python.
export const RANK_MARGIN = 0.1;
export const SUIT_MARGIN = 0.05;

/** Python: core.cards.vote_score */
export function voteScore(support: CardSupport | null | undefined): number {
  if (!support) return 0.0;
  const [total, readings] = support;
  return total - READABLE * readings;
}

/** Python: core.cards.is_settled */
export function isSettled(support: CardSupport | null | undefined): boolean {
  if (!support) return false;
  const [, readings, best] = support;
  return (
    (readings >= CORROBORATING_READINGS && best >= CORROBORATED_READING) ||
    (readings >= CONFIRMING_READINGS && best >= STRONG_READING)
  );
}

/**
 * Which half of a reading was too close to call, as a phrase, or null.
 * Python: recognition.card_recognizer.undecided_half
 */
export function undecidedHalf(read: CardRead): string | null {
  const { rankMargin, suitMargin } = read;
  if (suitMargin !== undefined && suitMargin < SUIT_MARGIN) {
    return `only beat the other suit of its colour by ${suitMargin.toFixed(3)}`;
  }
  if (rankMargin !== undefined && rankMargin < RANK_MARGIN) {
    return `only beat the next rank by ${rankMargin.toFixed(3)}`;
  }
  return null;
}

/**
 * How a slot's reading stands, as [status, note]. A tuple (not an object) to
 * mirror Python's `return status, note` unpacking at call sites.
 * Python: core.cards.card_status
 */
export function cardStatus(
  read: CardRead | null | undefined,
  support: CardSupport | null | undefined = null,
  readable: number = READABLE,
  card: string | null = null,
): readonly [CardStatus, string] {
  const readings = support ? support[1] : 0;
  const remembered = readings > 0;
  const settled = isSettled(support);

  if (!read || !read.present) {
    if (settled) return [HELD, `kept from ${readings} earlier reading(s)`];
    if (remembered) return [CONFIRMING, `not there now, seen ${readings} time(s) - not settled`];
    return [EMPTY, "nothing there"];
  }

  if (read.confident) {
    if (card && read.card && read.card !== card) {
      return [CONFIRMING, `reads ${read.card} at ${read.confidence.toFixed(2)}, memory still holds ${card}`];
    }
    if (settled) {
      return [CONFIRMED, `${read.card} seen ${readings} times, best ${(support as CardSupport)[2].toFixed(2)}`];
    }
    if (readings >= CONFIRMING_READINGS) {
      return [
        CONFIRMING,
        `${read.card} seen ${readings} times but best only ${(support as CardSupport)[2].toFixed(2)}`,
      ];
    }
    return [CONFIRMING, `${read.card} at ${read.confidence.toFixed(2)}, not yet seen twice`];
  }

  const confidence = read.confidence ?? 0.0;
  // Which half of the card - the rank or the suit - was too close to call.
  const undecided = read.card ? undecidedHalf(read) : null;
  if (settled) {
    const doubt = undecided && confidence >= readable ? "ambiguous this poll" : "unreadable this poll";
    return [HELD, `${doubt}, kept from ${readings} reading(s)`];
  }
  if (undecided && confidence >= readable) {
    return [AMBIGUOUS, `${read.card} at ${confidence.toFixed(2)}, but ${undecided}`];
  }
  if (remembered) {
    return [CONFIRMING, `unreadable this poll, seen ${readings} time(s) - not settled`];
  }
  if (read.card) {
    return [UNKNOWN, `nothing matched well - closest was ${read.card} at ${confidence.toFixed(2)}`];
  }
  return [UNKNOWN, `present but not readable (${confidence.toFixed(2)})`];
}

/**
 * Whether a dealer-slot reading is backed by enough evidence to keep.
 * Python: core.cards.dealer_evidence_sufficient
 */
export function dealerEvidenceSufficient(
  best: number,
  total: number,
  minBest: number,
  minTotal: number,
  strong: number,
): boolean {
  return best >= strong || (best >= minBest && total >= minTotal);
}

/** Python: core.cards.uncertain_slots */
export function uncertainSlots(reads: Record<string, CardRead>): string[] {
  return Object.entries(reads)
    .filter(([, read]) => read.present && !read.confident)
    .map(([slot]) => slot);
}

/** Python: core.cards.describe */
export function describeTable(cards: Record<string, string | null>): string {
  return CARD_SLOTS.map((slot) => `${slot}=${cards[slot] ?? "--"}`).join(" ");
}

/** Python: core.cards.repeated_cards */
export function repeatedCards(cards: Record<string, string | null>): Record<string, string[]> {
  const places = new Map<string, string[]>();
  for (const slot of CARD_SLOTS) {
    const card = cards[slot];
    if (card) {
      const list = places.get(card) ?? [];
      list.push(slot);
      places.set(card, list);
    }
  }
  const result: Record<string, string[]> = {};
  for (const [card, slots] of places) {
    if (slots.length > 1) result[card] = slots;
  }
  return result;
}
