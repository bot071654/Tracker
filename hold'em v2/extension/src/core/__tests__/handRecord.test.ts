import { describe, expect, it } from "vitest";
import { buildFingerprint, buildHandRecord, handsSoFar } from "../handRecord";
import type { CardSlot } from "../types";

// Identical fixture to tests/test_duplicate_cards.py's FULL in the Python
// reference - lets the fingerprint be cross-checked against a known value
// the Python suite already asserts.
const FULL: Record<CardSlot, string> = {
  dealer_1: "8D", dealer_2: "QD",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  player_1: "8S", player_2: "9C",
};

describe("buildFingerprint", () => {
  it("matches the known Python fixture value exactly (test_duplicate_cards.py::test_a_valid_hand_is_still_accepted)", () => {
    expect(buildFingerprint(FULL)).toBe("8S-9C-2D-QH-3D-3H-6S-8D-QD");
  });

  it("throws naming the missing slots for an incomplete hand", () => {
    const incomplete = { ...FULL, river: null } as unknown as Record<CardSlot, string | null>;
    expect(() => buildFingerprint(incomplete)).toThrow(/river/);
  });
});

describe("buildHandRecord", () => {
  it("builds the full record matching the README worked example", () => {
    const record = buildHandRecord(FULL);
    expect(record.playerHand).toBe("Pair");
    expect(record.dealerHand).toBe("Two Pair");
    expect(record.winner).toBe("Dealer");
    expect(record.handFingerprint).toBe("8S-9C-2D-QH-3D-3H-6S-8D-QD");
  });

  it("rejects the same card read in two seats", () => {
    const clash = { ...FULL, player_2: "10H", dealer_1: "10H" };
    expect(() => buildHandRecord(clash)).toThrow(/10H/);
  });

  it("rejects a repeat inside one seat's own cards", () => {
    const clash = { ...FULL, river: "8S" }; // 8S is also player_1
    expect(() => buildHandRecord(clash)).toThrow();
  });
});

describe("handsSoFar", () => {
  it("reports nothing before the flop", () => {
    const result = handsSoFar({ player_1: "8S", player_2: "9C" });
    expect(result.playerHand).toBeNull();
    expect(result.winner).toBeNull();
  });

  it("reports the player's hand once the flop is out, before the dealer's cards", () => {
    const result = handsSoFar({ player_1: "8S", player_2: "9C", flop_1: "2D", flop_2: "QH", flop_3: "3D" });
    expect(result.playerHand).not.toBeNull();
    expect(result.dealerHand).toBeNull();
    expect(result.winner).toBeNull();
  });

  it("reports the winner only once both seats and the whole board are known", () => {
    const result = handsSoFar(FULL);
    expect(result.winner).toBe("Dealer");
    expect(result.qualified).toBe(true);
  });

  it("reports nothing (not a crash) when a card was read into two places", () => {
    const clash = { ...FULL, player_2: "10H", dealer_1: "10H" };
    const result = handsSoFar(clash);
    expect(result.winner).toBeNull();
  });
});
