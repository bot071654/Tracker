/**
 * What the player's situation on the flop actually looks like. Ported from
 * poker/board_features.py.
 *
 * The string vocabulary below (NO_DRAW, FLUSH_DRAW, PAIR_ON_BOARD, etc.) is
 * not just internal to this module - it is stored verbatim in
 * config/scenarios.json's rule conditions in the Python reference, so these
 * exact strings are a de facto data format. Kept byte-identical.
 */

import type { CardSlot } from "./types";
import { RANK_VALUES, evaluateHand, parseCard, straightHigh } from "./handEvaluator";

export const FLOP_SLOTS: readonly CardSlot[] = ["flop_1", "flop_2", "flop_3"];
export const HOLE_SLOTS: readonly CardSlot[] = ["player_1", "player_2"];

export const NO_DRAW = "no draw";
export const FLUSH_DRAW = "four to a flush";
export const OPEN_STRAIGHT = "four to a straight (open)";
export const GUTSHOT = "four to a straight (gutshot)";

export const DRAWS = [FLUSH_DRAW, OPEN_STRAIGHT, GUTSHOT, NO_DRAW];

export const PAIR_ON_BOARD = "pair only on the board";
export const PAIR_FROM_HOLE = "pair uses one of my cards";
export const POCKET_PAIR = "pocket pair";

export const PAIR_SOURCES = [PAIR_FROM_HOLE, POCKET_PAIR, PAIR_ON_BOARD];

export const OVERCARDS: Record<number, string> = { 0: "no overcards", 1: "one overcard", 2: "two overcards" };

export const FLOP_PAIRED = "the flop is paired";
export const HIGH_AKQ = "highest card showing is A, K or Q";
export const HIGH_AKQ_HOLE = "one of my two cards is A, K or Q";
export const HIGH_CARDS = ["A", "K", "Q"];

export const BOARD_CONDITIONS = [FLOP_PAIRED, HIGH_AKQ, HIGH_AKQ_HOLE];

/** True when four of the five cards share a suit - one short of a flush. */
export function flushDraw(cards: readonly string[]): boolean {
  const suits = cards.map((card) => parseCard(card)[1]);
  return [...new Set(suits)].some((suit) => suits.filter((s) => s === suit).length === 4);
}

export function isFlush(cards: readonly string[]): boolean {
  const suits = cards.map((card) => parseCard(card)[1]);
  return [...new Set(suits)].some((suit) => suits.filter((s) => s === suit).length >= 5);
}

/**
 * Ranks that would complete a straight, given these cards. Two or more
 * means the draw is open at both ends (or a double gutshot); exactly one
 * means a gutshot.
 */
export function straightOuts(cards: readonly string[]): number[] {
  const values = new Set(cards.map((card) => RANK_VALUES[parseCard(card)[0]]));
  if (straightHigh(values) !== null) return []; // already a straight; nothing to draw to
  const outs: number[] = [];
  for (let rank = 2; rank <= 14; rank += 1) {
    const withRank = new Set(values);
    withRank.add(rank);
    if (straightHigh(withRank) !== null) outs.push(rank);
  }
  return outs;
}

/** OPEN_STRAIGHT, GUTSHOT or null. */
export function straightDraw(cards: readonly string[]): string | null {
  const outs = straightOuts(cards);
  if (outs.length >= 2) return OPEN_STRAIGHT;
  if (outs.length === 1) return GUTSHOT;
  return null;
}

/** How many hole cards are higher than every card on the board. */
export function overcardCount(holeCards: readonly string[], boardCards: readonly string[]): number {
  if (boardCards.length === 0) return 0;
  const highest = Math.max(...boardCards.map((card) => RANK_VALUES[parseCard(card)[0]]));
  return holeCards.filter((card) => RANK_VALUES[parseCard(card)[0]] > highest).length;
}

/**
 * Where the player's pair comes from, or null when there is no pair. Only
 * reports on a pair: with two pair or better the question stops being
 * interesting.
 */
export function pairSource(holeCards: readonly string[], boardCards: readonly string[]): string | null {
  const holeRanks = holeCards.map((card) => parseCard(card)[0]);
  const boardRanks = boardCards.map((card) => parseCard(card)[0]);

  if (holeRanks.length === 2 && holeRanks[0] === holeRanks[1]) return POCKET_PAIR;
  if (holeRanks.some((rank) => boardRanks.includes(rank))) return PAIR_FROM_HOLE;
  if (new Set(boardRanks).size < boardRanks.length) return PAIR_ON_BOARD;
  return null;
}

/** True when two of the board cards share a rank - about the board alone. */
export function flopIsPaired(boardCards: readonly (string | null)[]): boolean {
  const ranks = boardCards.filter((card): card is string => Boolean(card)).map((card) => parseCard(card)[0]);
  return new Set(ranks).size < ranks.length;
}

/** The highest rank among `cards`, e.g. "A", or null when there are none. */
export function highestRank(cards: readonly (string | null)[]): string | null {
  const known = cards.filter((card): card is string => Boolean(card));
  if (known.length === 0) return null;
  let best = known[0];
  for (const card of known.slice(1)) {
    if (RANK_VALUES[parseCard(card)[0]] > RANK_VALUES[parseCard(best)[0]]) best = card;
  }
  return parseCard(best)[0];
}

export interface FlopFeatures {
  hand: string;
  draw: string;
  pair: string | null;
  overcards: number;
  flopPaired: boolean;
  highest: string | null;
  highestHole: string | null;
}

/**
 * Everything a rule can ask about the player's flop situation. Returns null
 * until both hole cards and the whole flop are known, or if a card was read
 * into two places.
 */
export function describeFlop(
  holeCards: readonly (string | null)[],
  boardCards: readonly (string | null)[],
): FlopFeatures | null {
  const hole = holeCards.filter((card): card is string => Boolean(card));
  const board = boardCards.filter((card): card is string => Boolean(card));
  if (hole.length < 2 || board.length < 3) return null;

  const cards = [...hole, ...board];
  if (new Set(cards).size !== cards.length) return null; // a card was read into two places

  const draw = flushDraw(cards) && !isFlush(cards) ? FLUSH_DRAW : straightDraw(cards) ?? NO_DRAW;

  return {
    hand: evaluateHand(cards).name,
    draw,
    pair: pairSource(hole, board),
    overcards: overcardCount(hole, board),
    flopPaired: flopIsPaired(board),
    highest: highestRank(cards),
    highestHole: highestRank(hole),
  };
}

/** describeFlop for a slot dictionary, as the tracker reports it. */
export function describeFlopFromSlots(cards: Partial<Record<CardSlot, string | null>>): FlopFeatures | null {
  return describeFlop(
    HOLE_SLOTS.map((slot) => cards[slot] ?? null),
    FLOP_SLOTS.map((slot) => cards[slot] ?? null),
  );
}

/** A short readable line, e.g. "High Card, four to a flush". */
export function summarise(features: FlopFeatures | null): string {
  if (!features) return "--";
  const parts = [features.hand];
  if (features.draw !== NO_DRAW) parts.push(features.draw);
  if (features.pair === PAIR_ON_BOARD) parts.push("pair is on the board");
  else if (features.hand === "High Card" && features.overcards) parts.push(OVERCARDS[features.overcards]);
  return parts.join(", ");
}
