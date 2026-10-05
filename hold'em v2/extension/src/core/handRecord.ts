/**
 * Builds the record for one completed hand: cards, hands, winner,
 * fingerprint. Ported from poker/hand_record.py.
 */

import type { CardSlot } from "./types";
import {
  InvalidCardError,
  compareHands,
  dealerQualifies,
  evaluateShowdown,
  evaluateStreet,
  normalizeCard,
  type HandResult,
} from "./handEvaluator";

export const COMMUNITY_ORDER: readonly CardSlot[] = ["flop_1", "flop_2", "flop_3", "turn", "river"];

// Fingerprint / DB-column order - poker/hand_record.py's CARD_ORDER. This is
// DELIBERATELY NOT the same as state.ts's CARD_SLOTS (dealer-first,
// calibration/iteration order). Two different canonical orders exist in the
// Python reference for two different purposes and must not be conflated -
// see the Phase 5 review and state.ts's CARD_SLOTS comment.
export const FINGERPRINT_CARD_ORDER: readonly CardSlot[] = [
  "player_1", "player_2",
  "flop_1", "flop_2", "flop_3",
  "turn", "river",
  "dealer_1", "dealer_2",
];

/**
 * Fingerprint for a completed hand, e.g. "8S-9C-2D-QH-3D-3H-6S-8D-QD".
 * `cards` must have all nine slots. Throws a plain Error (Python: ValueError,
 * not InvalidCardError - this is about missing slots, not malformed cards).
 */
export function buildFingerprint(cards: Partial<Record<CardSlot, string | null>>): string {
  const missing = FINGERPRINT_CARD_ORDER.filter((slot) => !cards[slot]);
  if (missing.length > 0) {
    throw new Error(`Incomplete hand, missing: ${missing.join(", ")}`);
  }
  return FINGERPRINT_CARD_ORDER.map((slot) => normalizeCard(cards[slot] as string)).join("-");
}

export interface HandsSoFarResult {
  playerHand: string | null;
  dealerHand: string | null;
  winner: "Player" | "Dealer" | "Tie" | null;
  qualified: boolean | null;
  playerBestFive: string[] | null;
  dealerBestFive: string[] | null;
}

function repeated(cards: Partial<Record<CardSlot, string | null>>): boolean {
  const known = Object.values(cards).filter((c): c is string => Boolean(c));
  return new Set(known).size !== known.length;
}

/**
 * Evaluate the table mid-hand, for the live display. Returns nulls rather
 * than throwing while cards are still missing or momentarily misread.
 */
export function handsSoFar(cards: Partial<Record<CardSlot, string | null>>): HandsSoFarResult {
  const result: HandsSoFarResult = {
    playerHand: null,
    dealerHand: null,
    winner: null,
    qualified: null,
    playerBestFive: null,
    dealerBestFive: null,
  };
  const community = COMMUNITY_ORDER.map((slot) => cards[slot] ?? null);

  let player: HandResult | null;
  let dealer: HandResult | null;
  try {
    player = evaluateStreet([cards.player_1 ?? null, cards.player_2 ?? null], community);
    dealer = evaluateStreet([cards.dealer_1 ?? null, cards.dealer_2 ?? null], community);
  } catch (error) {
    if (error instanceof InvalidCardError) return result; // a duplicate or unreadable card
    throw error;
  }

  if (player) {
    result.playerHand = player.name;
    result.playerBestFive = player.bestFive;
  }
  if (dealer) {
    result.dealerHand = dealer.name;
    result.dealerBestFive = dealer.bestFive;
  }
  if (player && dealer && !repeated(cards)) {
    // Each seat is evaluated on its own, so neither would notice a card
    // misread into both - the whole table is checked here via `repeated`.
    result.winner = compareHands(player, dealer);
    result.qualified = dealerQualifies(dealer);
  }
  return result;
}

// Flat, matching Python's flat dict (card slots + summary fields all
// top-level) rather than nesting the cards under their own key - this is
// what database/db.py's record_to_row and Tracker._store both expect.
export type HandRecord = Record<CardSlot, string> & {
  playerHand: string;
  dealerHand: string;
  winner: "Player" | "Dealer" | "Tie";
  dealerQualified: boolean;
  playerBestFive: string[];
  dealerBestFive: string[];
  handFingerprint: string;
};

/**
 * Turn nine recognised cards into the record that gets stored. Throws a
 * plain Error (Python: ValueError) if the same card was read into more than
 * one slot.
 */
export function buildHandRecord(cards: Record<CardSlot, string>): HandRecord {
  const normalized: Record<string, string> = {};
  for (const slot of FINGERPRINT_CARD_ORDER) {
    normalized[slot] = normalizeCard(cards[slot]);
  }

  // Nine cards come from one deck, so they must all differ. The evaluator
  // only ever sees one seat at a time and cannot catch a card misread into
  // both seats, so the whole table is checked here.
  const seen = Object.values(normalized);
  const counts = new Map<string, number>();
  for (const card of seen) counts.set(card, (counts.get(card) ?? 0) + 1);
  const repeatedCardList = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([card]) => card)
    .sort();
  if (repeatedCardList.length > 0) {
    throw new Error(`The same card was read in more than one place: ${repeatedCardList.join(", ")}`);
  }

  const community = ["flop_1", "flop_2", "flop_3", "turn", "river"].map((slot) => normalized[slot]);
  const [player, dealer] = evaluateShowdown(
    [normalized.player_1, normalized.player_2],
    [normalized.dealer_1, normalized.dealer_2],
    community,
  );

  return {
    ...normalized,
    playerHand: player.name,
    dealerHand: dealer.name,
    winner: compareHands(player, dealer),
    dealerQualified: dealerQualifies(dealer),
    playerBestFive: player.bestFive,
    dealerBestFive: dealer.bestFive,
    handFingerprint: buildFingerprint(normalized),
  } as HandRecord;
}
