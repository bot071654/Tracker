import { describe, expect, it } from "vitest";
import { parseStoredHistory } from "../chromeHistoryStore";

// parseStoredHistory is the pure, chrome-free part of chromeHistoryStore.ts
// (see that file's docstring) - deliberately the only part of Phase 15's
// chrome.storage.local integration that is unit-tested directly, matching
// this codebase's established discipline of never mocking chrome.* in tests
// (background/serviceWorker.ts, content/demoContent.ts are likewise
// untested here - only the pure logic they wrap is).

describe("parseStoredHistory", () => {
  it("returns an empty array for undefined (nothing ever stored)", () => {
    expect(parseStoredHistory(undefined)).toEqual([]);
  });

  it("returns an empty array for anything that is not an array", () => {
    expect(parseStoredHistory(null)).toEqual([]);
    expect(parseStoredHistory("not an array")).toEqual([]);
    expect(parseStoredHistory({ winner: "Player" })).toEqual([]);
    expect(parseStoredHistory(42)).toEqual([]);
  });

  it("passes through a well-formed history array unchanged", () => {
    const history = [
      { winner: "Player", playerHand: "Pair", dealerHand: "High Card" },
      { winner: "Dealer", playerHand: "High Card", dealerHand: "Two Pair" },
    ];
    expect(parseStoredHistory(history)).toEqual(history);
  });

  it("drops entries with a missing or invalid winner", () => {
    const result = parseStoredHistory([
      { winner: "Player", playerHand: "Pair", dealerHand: "High Card" },
      { winner: "NotAWinner", playerHand: "Pair", dealerHand: "High Card" },
      { playerHand: "Pair", dealerHand: "High Card" }, // missing winner entirely
    ]);
    expect(result).toEqual([{ winner: "Player", playerHand: "Pair", dealerHand: "High Card" }]);
  });

  it("drops entries missing playerHand/dealerHand or with the wrong type", () => {
    const result = parseStoredHistory([
      { winner: "Player", playerHand: "Pair", dealerHand: "High Card" },
      { winner: "Player", playerHand: 7, dealerHand: "High Card" }, // wrong type
      { winner: "Dealer", playerHand: "Pair" }, // missing dealerHand
      null,
      "garbage",
      42,
    ]);
    expect(result).toEqual([{ winner: "Player", playerHand: "Pair", dealerHand: "High Card" }]);
  });

  it("re-caps at HISTORY_ROUNDS (10) even if storage somehow holds more", () => {
    const oversized = Array.from({ length: 15 }, (_, i) => ({
      winner: "Player" as const,
      playerHand: `Pair-${i}`,
      dealerHand: "High Card",
    }));
    const result = parseStoredHistory(oversized);
    expect(result).toHaveLength(10);
    expect(result[0]).toEqual({ winner: "Player", playerHand: "Pair-0", dealerHand: "High Card" });
  });
});
