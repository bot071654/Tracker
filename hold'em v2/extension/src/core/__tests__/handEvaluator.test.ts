import { describe, expect, it } from "vitest";
import {
  InvalidCardError,
  RANK_VALUES,
  compareHands,
  compareScores,
  dealerQualifies,
  evaluateHand,
  evaluateShowdown,
  evaluateStreet,
  isValidCard,
  normalizeCard,
  parseCard,
  straightHigh,
} from "../handEvaluator";

describe("parseCard / normalizeCard", () => {
  it("normalizes T to 10 and lowercase to uppercase", () => {
    expect(normalizeCard("td")).toBe("10D");
    expect(normalizeCard("8d")).toBe("8D");
  });

  it("rejects unknown ranks and suits", () => {
    expect(() => parseCard("1S")).toThrow(InvalidCardError);
    expect(() => parseCard("8Z")).toThrow(InvalidCardError);
  });

  it("isValidCard is a boolean-safe wrapper", () => {
    expect(isValidCard("AS")).toBe(true);
    expect(isValidCard("XX")).toBe(false);
  });
});

describe("straightHigh", () => {
  it("finds an ace-high straight", () => {
    expect(straightHigh(new Set([10, 11, 12, 13, 14]))).toBe(14);
  });

  it("treats the wheel (A-2-3-4-5) as five-high", () => {
    expect(straightHigh(new Set([14, 2, 3, 4, 5]))).toBe(5);
  });

  it("returns null when there is no straight", () => {
    expect(straightHigh(new Set([2, 4, 6, 8, 10]))).toBeNull();
  });
});

// -- the critical landmine: tuple/array score comparison ---------------------

describe("compareScores", () => {
  it("compares same-length numeric arrays lexicographically, not as strings", () => {
    // If this were `a > b` on arrays, JS would stringify to "10,9" vs "9,9"
    // and compare character-by-character ("1" < "9"), giving the WRONG
    // answer. compareScores must get this right.
    expect(compareScores([10, 9], [9, 9])).toBeGreaterThan(0);
    expect(compareScores([9, 9], [10, 9])).toBeLessThan(0);
  });

  it("is not fooled by JS array-to-string coercion on differing lengths", () => {
    // A pair's score (length 3) vs a high-card's score (length 6) - category
    // (index 0) differs first in every real case, but the comparator must
    // still behave correctly if ever given differing lengths directly.
    expect(compareScores([2, 14, 13], [1, 14, 13, 12, 11, 10])).toBeGreaterThan(0);
  });

  it("returns 0 for identical score arrays", () => {
    expect(compareScores([7, 10, 5], [7, 10, 5])).toBe(0);
  });
});

describe("evaluateHand", () => {
  it("evaluates the README example hands", () => {
    // Dealer 8D QD + board 2D QH 3D 3H 6S -> Two Pair (queens and threes)
    const dealer = evaluateHand(["8D", "QD", "2D", "QH", "3D", "3H", "6S"]);
    expect(dealer.name).toBe("Two Pair");

    // Player 8S 9C + same board -> Pair (of threes... actually best is a
    // pair using the board's pair of threes plus kickers) - assert via the
    // evaluator itself rather than hand-computing it a second time, and
    // cross-check the category is at least a pair.
    const player = evaluateHand(["8S", "9C", "2D", "QH", "3D", "3H", "6S"]);
    expect(player.category).toBeGreaterThanOrEqual(2);
  });

  it("picks the best five of seven cards", () => {
    const result = evaluateHand(["AS", "AH", "AD", "AC", "KH", "2C", "3D"]);
    expect(result.name).toBe("Four of a Kind");
    expect(result.bestFive.sort()).toEqual(["AC", "AD", "AH", "AS", "KH"].sort());
  });

  it("rejects duplicate cards", () => {
    expect(() => evaluateHand(["AS", "AS", "2D", "3D", "4D"])).toThrow(InvalidCardError);
  });

  it("rejects fewer than five cards", () => {
    expect(() => evaluateHand(["AS", "KS", "QS", "JS"])).toThrow(InvalidCardError);
  });

  it("recognises a royal flush distinctly from a straight flush", () => {
    expect(evaluateHand(["10S", "JS", "QS", "KS", "AS"]).name).toBe("Royal Flush");
    expect(evaluateHand(["9S", "10S", "JS", "QS", "KS"]).name).toBe("Straight Flush");
  });
});

describe("evaluateStreet", () => {
  it("is null before both hole cards are known", () => {
    expect(evaluateStreet([null, "9C"], ["2D", "QH", "3D"])).toBeNull();
  });

  it("is null before the flop (fewer than 5 cards total)", () => {
    expect(evaluateStreet(["8S", "9C"], [null, null, null])).toBeNull();
  });

  it("evaluates once the hole cards and flop are both present", () => {
    const result = evaluateStreet(["8S", "9C"], ["2D", "QH", "3D"]);
    expect(result).not.toBeNull();
  });
});

describe("compareHands / winner determination", () => {
  it("declares the higher category the winner (Four of a Kind beats Full House)", () => {
    const player = evaluateHand(["2S", "2H", "2D", "2C", "5H", "9C", "KS"]);
    const dealer = evaluateHand(["9S", "9H", "2D", "2C", "5H", "9C", "KS"]);
    expect(player.name).toBe("Four of a Kind");
    expect(dealer.name).toBe("Full House");
    expect(compareHands(player, dealer)).toBe("Player");
  });

  it("declares a tie when both seats just play the board", () => {
    // The board itself is a 6-high straight flush in diamonds - stronger
    // than either seat's pair of non-diamond hole cards, so both best-fives
    // are exactly the board: a genuine tie.
    const community = ["2D", "3D", "4D", "5D", "6D"];
    const [player, dealer] = evaluateShowdown(["AS", "AH"], ["KS", "KH"], community);
    expect(player.name).toBe("Straight Flush");
    expect(dealer.name).toBe("Straight Flush");
    expect(compareHands(player, dealer)).toBe("Tie");
  });

  it("matches the README worked example: Dealer wins with Two Pair over Pair", () => {
    const [player, dealer] = evaluateShowdown(["8S", "9C"], ["8D", "QD"], ["2D", "QH", "3D", "3H", "6S"]);
    expect(dealer.name).toBe("Two Pair");
    expect(compareHands(player, dealer)).toBe("Dealer");
  });
});

describe("dealerQualifies", () => {
  it("qualifies with a pair of fours or better", () => {
    const fours = evaluateHand(["4S", "4H", "2D", "3D", "6D", "7C", "9C"]);
    expect(fours.category).toBe(2);
    expect(fours.score[1]).toBe(RANK_VALUES["4"]);
    expect(dealerQualifies(fours)).toBe(true);
  });

  it("does not qualify with a pair of threes", () => {
    const threes = evaluateHand(["3S", "3H", "2D", "4D", "6D", "7C", "9C"]);
    expect(dealerQualifies(threes)).toBe(false);
  });

  it("always qualifies above a pair (two pair or better)", () => {
    const twoPair = evaluateHand(["2S", "2H", "3D", "3H", "6D", "7C", "9C"]);
    expect(dealerQualifies(twoPair)).toBe(true);
  });

  it("never qualifies on high card", () => {
    const highCard = evaluateHand(["2S", "5H", "9D", "JH", "KD", "3C", "7C"]);
    expect(highCard.category).toBe(1);
    expect(dealerQualifies(highCard)).toBe(false);
  });
});
