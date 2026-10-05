/**
 * Deterministic 7-card poker hand evaluation. Ported from
 * poker/hand_evaluator.py.
 *
 * Cards use the same notation: a rank ("2".."10","J","Q","K","A") followed
 * by a suit letter (S/H/D/C). "TD" is accepted on input and normalised to
 * "10D".
 */

export const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"] as const;
export const SUITS = ["S", "H", "D", "C"] as const;

export const RANK_VALUES: Record<string, number> = Object.fromEntries(
  RANKS.map((rank, index) => [rank, index + 2]),
);

export const SUIT_NAMES: Record<string, string> = { S: "Spades", H: "Hearts", D: "Diamonds", C: "Clubs" };

export const HAND_NAMES: Record<number, string> = {
  1: "High Card",
  2: "Pair",
  3: "Two Pair",
  4: "Three of a Kind",
  5: "Straight",
  6: "Flush",
  7: "Full House",
  8: "Four of a Kind",
  9: "Straight Flush",
  10: "Royal Flush",
};

export const ALL_CARDS: string[] = RANKS.flatMap((rank) => SUITS.map((suit) => rank + suit));

export class InvalidCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCardError";
  }
}

/** Split a card string into [rank, suit]. Throws InvalidCardError. */
export function parseCard(card: string): readonly [string, string] {
  if (typeof card !== "string") {
    throw new InvalidCardError(`Card must be a string, got ${JSON.stringify(card)}`);
  }
  const text = card.trim().toUpperCase();
  if (text.length < 2) {
    throw new InvalidCardError(`Card too short: ${JSON.stringify(card)}`);
  }
  let rank = text.slice(0, -1);
  const suit = text.slice(-1);
  if (rank === "T") rank = "10";
  if (!(rank in RANK_VALUES)) {
    throw new InvalidCardError(`Unknown rank ${JSON.stringify(rank)} in card ${JSON.stringify(card)}`);
  }
  if (!(suit in SUIT_NAMES)) {
    throw new InvalidCardError(`Unknown suit ${JSON.stringify(suit)} in card ${JSON.stringify(card)}`);
  }
  return [rank, suit];
}

/** Return the canonical form of a card string, e.g. "td" -> "10D". */
export function normalizeCard(card: string): string {
  const [rank, suit] = parseCard(card);
  return rank + suit;
}

/** True when the string names a real card. */
export function isValidCard(card: string): boolean {
  try {
    parseCard(card);
    return true;
  } catch (error) {
    if (error instanceof InvalidCardError) return false;
    throw error;
  }
}

const RANK_WORDS: Record<string, string> = {
  "2": "Two", "3": "Three", "4": "Four", "5": "Five", "6": "Six", "7": "Seven",
  "8": "Eight", "9": "Nine", "10": "Ten", J: "Jack", Q: "Queen", K: "King", A: "Ace",
};

/** Human-readable card name, e.g. "8D" -> "Eight of Diamonds". */
export function cardName(card: string): string {
  const [rank, suit] = parseCard(card);
  return `${RANK_WORDS[rank]} of ${SUIT_NAMES[suit]}`;
}

/**
 * Highest card of a straight within `values`, or null. Handles the wheel
 * (A-2-3-4-5), whose high card counts as 5.
 *
 * Exported (unlike Python's leading-underscore `_straight_high`): it's
 * imported directly by boardFeatures.ts and scenarioEngine.ts, exactly as
 * poker/board_features.py and poker/scenario_engine.py import it from
 * poker/hand_evaluator.py despite the underscore in Python.
 */
export function straightHigh(values: ReadonlySet<number>): number | null {
  const unique = new Set(values);
  if (unique.has(14)) unique.add(1); // ace plays low
  for (let high = 14; high >= 5; high -= 1) {
    let all = true;
    for (let offset = 0; offset < 5; offset += 1) {
      if (!unique.has(high - offset)) {
        all = false;
        break;
      }
    }
    if (all) return high;
  }
  return null;
}

/**
 * Score exactly five cards as [category, ...tiebreakers]. Bigger (compared
 * with compareScores, NEVER with `>`) beats smaller.
 */
function scoreFive(cards: readonly string[]): number[] {
  const parsed = cards.map(parseCard);
  const values = parsed.map(([rank]) => RANK_VALUES[rank]).sort((a, b) => b - a);
  const suits = parsed.map(([, suit]) => suit);

  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  // Sort by count first, then by rank, both descending - gives the
  // tiebreaker order directly. Python: sorted(..., key=(count, rank), reverse=True)
  const byCount = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const shape = byCount.map(([, count]) => count);
  const ordered = byCount.map(([value]) => value);

  const isFlush = new Set(suits).size === 1;
  const high = straightHigh(new Set(values));

  if (isFlush && high !== null) {
    return high === 14 ? [10, 14] : [9, high];
  }
  if (shape[0] === 4) return [8, ordered[0], ordered[1]];
  if (shape[0] === 3 && shape[1] === 2) return [7, ordered[0], ordered[1]];
  if (isFlush) return [6, ...values];
  if (high !== null) return [5, high];
  if (shape[0] === 3) return [4, ...ordered];
  if (shape[0] === 2 && shape[1] === 2) return [3, ...ordered];
  if (shape[0] === 2) return [2, ...ordered];
  return [1, ...values];
}

/**
 * Numeric lexicographical comparison of two score tuples, mirroring
 * Python's native tuple comparison (`a > b`) used throughout this module.
 *
 * THIS IS THE SINGLE MOST IMPORTANT FUNCTION IN THIS PORT. JavaScript's `>`
 * on two arrays coerces both to strings and compares THOSE - which is wrong
 * in general (score tuples have different lengths across hand categories,
 * e.g. a pair's score is length 3 and a high-card's is length 6; even
 * same-length numeric tuples can compare incorrectly once stringified, e.g.
 * "10" < "9" as strings). Every score comparison in this module goes
 * through this function instead of `>`/`<`.
 *
 * Returns negative if a < b, positive if a > b, zero if equal - the
 * standard JS comparator contract.
 */
export function compareScores(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const av = a[i] ?? -Infinity;
    const bv = b[i] ?? -Infinity;
    if (av !== bv) return av - bv;
  }
  return 0;
}

function* combinations<T>(items: readonly T[], size: number): Generator<T[]> {
  const n = items.length;
  if (size > n) return;
  const indices = Array.from({ length: size }, (_, i) => i);
  for (;;) {
    yield indices.map((i) => items[i]);
    let i = size - 1;
    while (i >= 0 && indices[i] === i + n - size) i -= 1;
    if (i < 0) return;
    indices[i] += 1;
    for (let j = i + 1; j < size; j += 1) indices[j] = indices[j - 1] + 1;
  }
}

export interface HandResult {
  name: string;
  category: number;
  bestFive: string[];
  score: number[];
}

/** Evaluate 5-7 cards and return the best five-card hand. */
export function evaluateHand(cards: readonly string[]): HandResult {
  const normalized = cards.map(normalizeCard);
  if (normalized.length < 5) {
    throw new InvalidCardError(`Need at least 5 cards, got ${normalized.length}`);
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new InvalidCardError(`Duplicate cards: ${[...new Set(normalized)].sort().join(", ")}`);
  }

  let bestScore: number[] | null = null;
  let bestFive: string[] | null = null;
  for (const combo of combinations(normalized, 5)) {
    const score = scoreFive(combo);
    if (bestScore === null || compareScores(score, bestScore) > 0) {
      bestScore = score;
      bestFive = combo;
    }
  }

  return {
    name: HAND_NAMES[bestScore![0]],
    category: bestScore![0],
    bestFive: bestFive!,
    score: bestScore!,
  };
}

/**
 * One seat's best hand from the cards on the table so far. Returns null
 * when the hand cannot be worked out yet (a hole card unknown, or fewer
 * than five cards in all).
 */
export function evaluateStreet(
  holeCards: readonly (string | null)[],
  communityCards: readonly (string | null)[],
): HandResult | null {
  if (holeCards.length === 0 || !holeCards.every(Boolean)) return null;
  const cards = [...(holeCards as string[]), ...communityCards.filter((c): c is string => Boolean(c))];
  if (cards.length < 5) return null;
  return evaluateHand(cards);
}

/** Who has the stronger hand: "Player", "Dealer" or "Tie". */
export function compareHands(playerResult: HandResult, dealerResult: HandResult): "Player" | "Dealer" | "Tie" {
  const cmp = compareScores(playerResult.score, dealerResult.score);
  if (cmp > 0) return "Player";
  if (cmp < 0) return "Dealer";
  return "Tie";
}

// In Casino Hold'em the dealer needs a pair of fours or better to qualify.
export const QUALIFYING_PAIR = RANK_VALUES["4"];

/** True when the dealer's hand is a pair of fours or better. */
export function dealerQualifies(dealerResult: HandResult): boolean {
  const { category, score } = dealerResult;
  if (category > 2) return true;
  if (category === 2) return score[1] >= QUALIFYING_PAIR;
  return false;
}

/** Evaluate both seats against a shared board. */
export function evaluateShowdown(
  playerCards: readonly string[],
  dealerCards: readonly string[],
  communityCards: readonly string[],
): readonly [HandResult, HandResult] {
  const player = evaluateHand([...playerCards, ...communityCards]);
  const dealer = evaluateHand([...dealerCards, ...communityCards]);
  return [player, dealer];
}
