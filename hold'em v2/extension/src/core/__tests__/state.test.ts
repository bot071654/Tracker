import { describe, expect, it } from "vitest";
import { COMPLETE, FLOP, PLAYER_CARDS, RIVER, TURN, WAITING, derivePhase } from "../state";
import type { CardSlot } from "../types";

const EMPTY: Record<CardSlot, string | null> = {
  player_1: null, player_2: null,
  flop_1: null, flop_2: null, flop_3: null,
  turn: null, river: null,
  dealer_1: null, dealer_2: null,
};

function cards(overrides: Partial<Record<CardSlot, string | null>>): Record<CardSlot, string | null> {
  return { ...EMPTY, ...overrides };
}

// Mirrors tests/test_fingerprint.py and test_integration.py's phase-
// transition expectations for tracker.derive_state (now core.state.derive_state).
describe("derivePhase", () => {
  it("is WAITING with no player cards", () => {
    expect(derivePhase(EMPTY)).toBe(WAITING);
  });

  it("is PLAYER_CARDS once both hole cards are read but the flop is not", () => {
    expect(derivePhase(cards({ player_1: "8S", player_2: "9C" }))).toBe(PLAYER_CARDS);
  });

  it("is still WAITING if only one hole card is read", () => {
    expect(derivePhase(cards({ player_1: "8S" }))).toBe(WAITING);
  });

  it("is FLOP once all three flop cards are read but not the turn", () => {
    expect(
      derivePhase(cards({ player_1: "8S", player_2: "9C", flop_1: "2D", flop_2: "QH", flop_3: "3D" })),
    ).toBe(FLOP);
  });

  it("is TURN once the turn is read but not the river", () => {
    expect(
      derivePhase(
        cards({ player_1: "8S", player_2: "9C", flop_1: "2D", flop_2: "QH", flop_3: "3D", turn: "3H" }),
      ),
    ).toBe(TURN);
  });

  it("is RIVER once the river is read but the dealer's cards are not", () => {
    expect(
      derivePhase(
        cards({
          player_1: "8S", player_2: "9C", flop_1: "2D", flop_2: "QH", flop_3: "3D", turn: "3H", river: "6S",
        }),
      ),
    ).toBe(RIVER);
  });

  it("is COMPLETE once all nine cards are read", () => {
    expect(
      derivePhase(
        cards({
          player_1: "8S", player_2: "9C", flop_1: "2D", flop_2: "QH", flop_3: "3D", turn: "3H", river: "6S",
          dealer_1: "8D", dealer_2: "QD",
        }),
      ),
    ).toBe(COMPLETE);
  });
});
