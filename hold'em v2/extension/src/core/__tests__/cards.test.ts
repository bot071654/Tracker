import { describe, expect, it } from "vitest";
import {
  AMBIGUOUS,
  CONFIRMED,
  CONFIRMING,
  CORROBORATED_READING,
  CORROBORATING_READINGS,
  CONFIRMING_READINGS,
  EMPTY,
  HELD,
  READABLE,
  STRONG_READING,
  UNKNOWN,
  cardStatus,
  dealerEvidenceSufficient,
  isSettled,
  repeatedCards,
  uncertainSlots,
  undecidedHalf,
  voteScore,
} from "../cards";
import type { CardRead, CardSupport } from "../types";

function read(overrides: Partial<CardRead>): CardRead {
  return { present: true, card: "8D", confidence: 0.9, confident: true, ...overrides };
}

describe("voteScore / isSettled thresholds", () => {
  it("scores support as confidence cleared above READABLE, summed", () => {
    // Two readings at 0.9 each: (0.9-0.62)*2 = 0.56
    expect(voteScore([1.8, 2, 0.9])).toBeCloseTo(1.8 - READABLE * 2, 5);
  });

  it("is not settled with zero support", () => {
    expect(isSettled(null)).toBe(false);
    expect(isSettled([0, 0, 0])).toBe(false);
  });

  it("settles on two readings with one at/above STRONG_READING", () => {
    const support: CardSupport = [1.5, CONFIRMING_READINGS, STRONG_READING];
    expect(isSettled(support)).toBe(true);
  });

  it("does not settle on two readings below STRONG_READING", () => {
    const support: CardSupport = [1.3, 2, STRONG_READING - 0.01];
    expect(isSettled(support)).toBe(false);
  });

  it("settles on three readings with one at/above CORROBORATED_READING", () => {
    const support: CardSupport = [2.1, CORROBORATING_READINGS, CORROBORATED_READING];
    expect(isSettled(support)).toBe(true);
  });

  it("does not settle on three readings all below CORROBORATED_READING", () => {
    const support: CardSupport = [2.0, 3, CORROBORATED_READING - 0.01];
    expect(isSettled(support)).toBe(false);
  });
});

describe("undecidedHalf", () => {
  it("reports the suit margin phrase when the suit margin is too tight", () => {
    expect(undecidedHalf(read({ rankMargin: 0.5, suitMargin: 0.01 }))).toMatch(/other suit/);
  });

  it("reports the rank margin phrase when only the rank margin is too tight", () => {
    expect(undecidedHalf(read({ rankMargin: 0.02, suitMargin: 0.5 }))).toMatch(/next rank/);
  });

  it("is null when both margins are undefined (a non-margin recognition source)", () => {
    expect(undecidedHalf(read({}))).toBeNull();
  });

  it("is null when both margins clear their thresholds", () => {
    expect(undecidedHalf(read({ rankMargin: 0.5, suitMargin: 0.5 }))).toBeNull();
  });
});

describe("cardStatus", () => {
  it("is EMPTY with no reading and no memory", () => {
    const [status] = cardStatus(read({ present: false, card: null, confidence: 0, confident: false }), null);
    expect(status).toBe(EMPTY);
  });

  it("is CONFIRMED once settled and confidently read as the remembered card", () => {
    const support: CardSupport = [1.5, CONFIRMING_READINGS, STRONG_READING];
    const [status] = cardStatus(read({ card: "8D", confidence: 0.9 }), support, READABLE, "8D");
    expect(status).toBe(CONFIRMED);
  });

  it("is CONFIRMING on a single confident reading, not yet settled", () => {
    const [status] = cardStatus(read({ card: "8D", confidence: 0.9 }), [0.9, 1, 0.9], READABLE, null);
    expect(status).toBe(CONFIRMING);
  });

  it("is HELD when unreadable now but a settled value is remembered", () => {
    const support: CardSupport = [1.5, CONFIRMING_READINGS, STRONG_READING];
    const [status] = cardStatus(read({ present: false, card: null, confidence: 0, confident: false }), support);
    expect(status).toBe(HELD);
  });

  it("is AMBIGUOUS when a good-enough reading fails only its margin, unsettled", () => {
    const [status] = cardStatus(
      read({ confident: false, confidence: 0.7, card: "8D", rankMargin: 0.02, suitMargin: 0.5 }),
      null,
    );
    expect(status).toBe(AMBIGUOUS);
  });

  it("is UNKNOWN when nothing matched well enough to be readable", () => {
    const [status] = cardStatus(read({ confident: false, confidence: 0.3, card: "8D" }), null);
    expect(status).toBe(UNKNOWN);
  });

  it("treats a confident read of a DIFFERENT card than memory holds as CONFIRMING, not CONFIRMED", () => {
    const support: CardSupport = [1.5, CONFIRMING_READINGS, STRONG_READING];
    const [status] = cardStatus(read({ card: "10H", confidence: 0.9 }), support, READABLE, "KC");
    expect(status).toBe(CONFIRMING);
  });
});

describe("dealerEvidenceSufficient (dealer confidence gate)", () => {
  const minBest = 0.8;
  const minTotal = 1.5;
  const strong = 0.85;

  it("accepts a single very strong reading on its own", () => {
    expect(dealerEvidenceSufficient(0.9, 0.9, minBest, minTotal, strong)).toBe(true);
  });

  it("rejects a single reading that only just clears the ordinary threshold", () => {
    expect(dealerEvidenceSufficient(0.7, 0.7, minBest, minTotal, strong)).toBe(false);
  });

  it("accepts two decent looks that together clear both bars", () => {
    expect(dealerEvidenceSufficient(0.82, 1.6, minBest, minTotal, strong)).toBe(true);
  });

  it("rejects two looks where the best alone is not good enough", () => {
    expect(dealerEvidenceSufficient(0.75, 1.6, minBest, minTotal, strong)).toBe(false);
  });

  it("rejects a strong best reading whose total is too thin (single reading)", () => {
    expect(dealerEvidenceSufficient(0.82, 0.82, minBest, minTotal, strong)).toBe(false);
  });
});

describe("uncertainSlots / repeatedCards", () => {
  it("reports slots present but not confidently read", () => {
    expect(uncertainSlots({ flop_1: read({ present: true, confident: false }) })).toEqual(["flop_1"]);
  });

  it("finds cards read into more than one slot", () => {
    const clash = repeatedCards({ dealer_1: "10H", player_2: "10H", flop_1: "2D" });
    expect(clash).toEqual({ "10H": ["dealer_1", "player_2"] });
  });

  it("reports no clash on a clean table", () => {
    expect(repeatedCards({ player_1: "8S", player_2: "9C" })).toEqual({});
  });
});
