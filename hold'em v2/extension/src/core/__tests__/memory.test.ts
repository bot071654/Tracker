import { describe, expect, it } from "vitest";
import { CardMemory } from "../memory";
import type { CardRead, CardSlot } from "../types";
import { CARD_SLOTS } from "../state";

function reads(cards: Partial<Record<CardSlot, string | null>>, confidence = 0.9): Record<CardSlot, CardRead> {
  const result = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    const card = cards[slot] ?? null;
    result[slot] = { present: Boolean(card), card, confidence: card ? confidence : 0, confident: Boolean(card) };
  }
  return result;
}

const FULL: Record<CardSlot, string | null> = {
  dealer_1: "8D", dealer_2: "QD",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  player_1: "8S", player_2: "9C",
};

describe("CardMemory - confirmation and holding", () => {
  it("holds a card once seen, through occlusion", () => {
    const memory = new CardMemory();
    memory.update(FULL, reads(FULL));

    const occluded = { ...FULL, dealer_1: null };
    const effective = memory.update(occluded, reads(occluded));

    expect(effective.dealer_1).toBe("8D");
    expect(memory.held.has("dealer_1")).toBe(true);
  });

  it("a card seen clearly ten times cannot be displaced by one bad frame", () => {
    const memory = new CardMemory();
    for (let i = 0; i < 10; i += 1) {
      memory.update(FULL, reads(FULL, 0.95));
    }
    // One bad frame reads flop_3 as a different card at just-above threshold.
    const bad = { ...FULL, flop_3: "KS" };
    const effective = memory.update(bad, reads(bad, 0.63));
    expect(effective.flop_3).toBe("3D");
  });

  it("normalizes update()'s return to a full 9-key record with nulls for unconfirmed slots", () => {
    const memory = new CardMemory();
    const partial = { player_1: "8S", player_2: "9C" } as Record<CardSlot, string | null>;
    const effective = memory.update(partial, reads(partial));
    expect(Object.keys(effective).sort()).toEqual([...CARD_SLOTS].sort());
    expect(effective.dealer_1).toBeNull();
  });
});

describe("CardMemory - clearing", () => {
  it("clears after clearFrames consecutive empty polls", () => {
    const memory = new CardMemory(3, 2);
    memory.update(FULL, reads(FULL));
    const generationBefore = memory.generation;

    const empty = Object.fromEntries(CARD_SLOTS.map((slot) => [slot, null])) as Record<CardSlot, string | null>;
    for (let i = 0; i < 3; i += 1) memory.update(empty, reads(empty));

    expect(memory.generation).toBe(generationBefore + 1);
    expect(memory.cards).toEqual({});
  });

  it("clears when the player's seat alone stays empty for twice clearFrames", () => {
    const memory = new CardMemory(2, 2);
    memory.update(FULL, reads(FULL));
    const generationBefore = memory.generation;

    // Everything but the player's seat keeps reading - the seat alone is
    // empty for clearFrames*2 polls.
    const seatEmpty = { ...FULL, player_1: null, player_2: null };
    for (let i = 0; i < 4; i += 1) memory.update(seatEmpty, reads(seatEmpty));

    expect(memory.generation).toBe(generationBefore + 1);
  });

  it("clears on a confirmed new deal (both hole cards read as a different pair)", () => {
    const memory = new CardMemory(10, 2);
    memory.update(FULL, reads(FULL));
    const generationBefore = memory.generation;

    const newDeal = { ...FULL, player_1: "AS", player_2: "KH" };
    memory.update(newDeal, reads(newDeal));
    memory.update(newDeal, reads(newDeal)); // confirm_frames = 2

    expect(memory.generation).toBe(generationBefore + 1);
    expect(memory.cards.player_1).toBe("AS");
  });

  it("does NOT treat a single differing hole card as a new deal (a misread, not a new hand)", () => {
    const memory = new CardMemory(10, 2);
    memory.update(FULL, reads(FULL));
    const generationBefore = memory.generation;

    // Only player_1 reads differently for a couple of polls - not a new deal.
    const misread = { ...FULL, player_1: "AS" };
    memory.update(misread, reads(misread));
    memory.update(misread, reads(misread));

    expect(memory.generation).toBe(generationBefore);
  });
});

describe("CardMemory - vote tie-break (first-occurrence wins, matching Python's max())", () => {
  it("keeps the first-seen card when two candidates tie exactly on voteScore", () => {
    const memory = new CardMemory();
    const cardsA = { ...FULL, flop_3: "KS" };
    const cardsB = { ...FULL, flop_3: "2S" };

    // Two readings, each at the exact same confidence, for two DIFFERENT
    // cards in the same slot - a genuine tie on voteScore. KS was seen
    // first, so it must remain the winner (Python's max() returns the
    // first-encountered item on a tie; a naive `>=` reduce would instead
    // let the LAST-inserted tie win).
    memory.update(cardsA, reads(cardsA, 0.7));
    memory.update(cardsB, reads(cardsB, 0.7));

    expect(memory.cards.flop_3).toBe("KS");
  });
});
