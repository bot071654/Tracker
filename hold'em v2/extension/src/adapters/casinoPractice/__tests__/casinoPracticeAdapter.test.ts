// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import { CasinoPracticeAdapter } from "../casinoPracticeAdapter";
import { CARD_SLOTS } from "../../../core/state";

function setSlots(cards: Partial<Record<string, string>>): void {
  document.body.innerHTML = CARD_SLOTS.map((slot) => {
    const card = cards[slot];
    return `<div data-slot="${slot}"${card ? ` data-card="${card}"` : ""}></div>`;
  }).join("");
}

describe("CasinoPracticeAdapter.matches", () => {
  const adapter = new CasinoPracticeAdapter();

  it("matches the local casino-practice page on localhost", () => {
    expect(adapter.matches({ hostname: "localhost", pathname: "/casino-practice/index.html" })).toBe(true);
    expect(adapter.matches({ hostname: "127.0.0.1", pathname: "/casino-practice/" })).toBe(true);
  });

  it("does not match other hosts or paths, including the original demo page", () => {
    expect(adapter.matches({ hostname: "example.com", pathname: "/casino-practice/" })).toBe(false);
    expect(adapter.matches({ hostname: "localhost", pathname: "/demo/" })).toBe(false);
    expect(adapter.matches({ hostname: "localhost", pathname: "/sidepanel/" })).toBe(false);
  });
});

describe("CasinoPracticeAdapter.read - ground truth ({seen, reads} contract)", () => {
  const adapter = new CasinoPracticeAdapter();

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("reads every one of the nine card slots by name", () => {
    setSlots({ player_1: "8S", player_2: "9C", dealer_1: "8D" });
    const { seen } = adapter.read();
    expect(Object.keys(seen).sort()).toEqual([...CARD_SLOTS].sort());
  });

  it("reports a visible card as ground truth: confidence 1.0, confident true", () => {
    setSlots({ flop_1: "QH" });
    const { seen, reads } = adapter.read();
    expect(seen.flop_1).toBe("QH");
    expect(reads.flop_1).toEqual({ present: true, card: "QH", confidence: 1.0, confident: true });
  });

  it("reports an empty slot as present: false, card: null, confidence: 0", () => {
    setSlots({});
    const { seen, reads } = adapter.read();
    expect(seen.player_1).toBeNull();
    expect(reads.player_1).toEqual({ present: false, card: null, confidence: 0, confident: false });
  });

  it("never includes rankMargin/suitMargin - ground truth has no margin to report", () => {
    setSlots({ turn: "3H" });
    const { reads } = adapter.read();
    expect(reads.turn.rankMargin).toBeUndefined();
    expect(reads.turn.suitMargin).toBeUndefined();
  });

  it("treats a missing element the same as an empty slot", () => {
    document.body.innerHTML = `<div data-slot="player_1" data-card="8S"></div>`;
    const { seen, reads } = adapter.read();
    expect(seen.flop_3).toBeNull();
    expect(reads.flop_3.present).toBe(false);
  });

  it("reads a full nine-card table matching the README worked example", () => {
    setSlots({
      player_1: "8S", player_2: "9C",
      flop_1: "2D", flop_2: "QH", flop_3: "3D",
      turn: "3H", river: "6S",
      dealer_1: "8D", dealer_2: "QD",
    });
    const { seen } = adapter.read();
    expect(seen).toEqual({
      player_1: "8S", player_2: "9C",
      flop_1: "2D", flop_2: "QH", flop_3: "3D",
      turn: "3H", river: "6S",
      dealer_1: "8D", dealer_2: "QD",
    });
  });
});

describe("CasinoPracticeAdapter.siteId", () => {
  it("has a distinct siteId from the original DemoAdapter", () => {
    const adapter = new CasinoPracticeAdapter();
    expect(adapter.siteId).toBe("casino-practice-demo");
  });
});
