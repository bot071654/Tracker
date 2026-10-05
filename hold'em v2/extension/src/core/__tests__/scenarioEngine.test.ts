import { describe, expect, it } from "vitest";
import {
  CONFIRMED_STATUS,
  DONT_PLAY,
  FLOP_PAIR,
  HELD_STATUS,
  HIGH_CARD_AKQ,
  PLAY,
  PLAYER_PAIR,
  ScenarioMonitor,
  STRAIGHT,
  WAIT,
  defaultEngineConfig,
  detectAllScenarios,
  detectHighCardScenario,
  detectPlayerDecision,
  evaluateDealerQualification,
  evaluateRound,
  gateSlots,
  slotProblem,
  validateEngineConfig,
} from "../scenarioEngine";
import type { SlotInfo } from "../scenarioEngine";
import type { CardStatus } from "../types";

function confirmed(card: string, readings = 2): SlotInfo {
  return { card, status: CONFIRMED_STATUS, readings };
}

function slotInfo(card: string | null, status: CardStatus, readings: number): SlotInfo {
  return { card, status, readings };
}

describe("detectHighCardScenario", () => {
  it("matches by default only on the player's own two hole cards", () => {
    // An ace on the flop should NOT count by default (high_card_source = "player").
    const withHoleAce = detectHighCardScenario(["AS", "2H"], ["3D", "4D", "5D"]);
    expect(withHoleAce[HIGH_CARD_AKQ]).toBe(true);

    const withFlopAceOnly = detectHighCardScenario(["2S", "3H"], ["AD", "4D", "5D"]);
    expect(withFlopAceOnly[HIGH_CARD_AKQ]).toBe(false);
  });

  it("counts the flop too when high_card_source is player_and_flop", () => {
    const config = { ...defaultEngineConfig(), highCardSource: "player_and_flop" as const };
    const result = detectHighCardScenario(["2S", "3H"], ["AD", "4D", "5D"], config);
    expect(result[HIGH_CARD_AKQ]).toBe(true);
  });
});

describe("detectAllScenarios - the ten named scenarios", () => {
  it("matches PLAYER_PAIR for a pocket pair", () => {
    const checks = detectAllScenarios(["8S", "8H"], ["2D", "3D", "6D"]);
    expect(checks[PLAYER_PAIR]).toBe(true);
  });

  it("matches FLOP_PAIR for a board pair the player does not share", () => {
    const checks = detectAllScenarios(["8S", "9H"], ["3D", "3H", "6D"]);
    expect(checks[FLOP_PAIR]).toBe(true);
    expect(checks[PLAYER_PAIR]).toBe(false);
  });

  it("matches STRAIGHT across the five cards", () => {
    const checks = detectAllScenarios(["7C", "8H"], ["5D", "6S", "9C"]);
    expect(checks[STRAIGHT]).toBe(true);
  });
});

describe("detectPlayerDecision", () => {
  it("decides PLAY when a play-scenario matches", () => {
    const decision = detectPlayerDecision(["8S", "8H"], ["2D", "3D", "6D"]);
    expect(decision.decision).toBe(PLAY);
    expect(decision.matchedScenarios).toContain(PLAYER_PAIR);
  });

  it("decides DON'T_PLAY when nothing matches", () => {
    const decision = detectPlayerDecision(["2S", "5H"], ["9D", "JD", "KC"]);
    expect(decision.decision).toBe(DONT_PLAY);
  });

  it("respects a play_scenarios config that excludes a matched scenario", () => {
    const config = { ...defaultEngineConfig(), playScenarios: [] };
    const decision = detectPlayerDecision(["8S", "8H"], ["2D", "3D", "6D"], config);
    expect(decision.decision).toBe(DONT_PLAY);
    expect(decision.matchedScenarios).toContain(PLAYER_PAIR); // still detected, just not deciding
  });

  it("the FULL HOUSE overlap example from the module docstring matches multiple rules but still decides PLAY", () => {
    // 7S 7D hole with 7H KC KD flop: full house, but also matches the trips
    // and two-pair structural rules - the decision is PLAY either way.
    const decision = detectPlayerDecision(["7S", "7D"], ["7H", "KC", "KD"]);
    expect(decision.detectedHand).toBe("FULL_HOUSE");
    expect(decision.decision).toBe(PLAY);
  });
});

describe("validateEngineConfig", () => {
  it("normalizes T to 10 and uppercases ranks", () => {
    const config = validateEngineConfig({ ...defaultEngineConfig(), highCardRanks: ["t", "k"] });
    expect(config.highCardRanks).toEqual(["10", "K"]);
  });

  it("rejects an unknown rank", () => {
    expect(() => validateEngineConfig({ ...defaultEngineConfig(), highCardRanks: ["Z"] })).toThrow();
  });

  it("rejects an unknown scenario in playScenarios", () => {
    expect(() => validateEngineConfig({ ...defaultEngineConfig(), playScenarios: ["NOT_REAL"] })).toThrow();
  });
});

describe("evaluateDealerQualification", () => {
  it("qualifies with a pair of fours or better", () => {
    const result = evaluateDealerQualification(["4S", "4H"], ["2D", "6D", "9C", "JH", "KS"]);
    expect(result.dealerQualified).toBe(true);
  });

  it("does not qualify below a pair of fours", () => {
    const result = evaluateDealerQualification(["3S", "3H"], ["2D", "6D", "9C", "JH", "KS"]);
    expect(result.dealerQualified).toBe(false);
    expect(result.dealerHandDetail).toMatch(/3/);
  });

  it("is pending while the dealer's cards or the board are incomplete", () => {
    const result = evaluateDealerQualification(["4S", "4H"], ["2D", "6D"]);
    expect(result.dealerQualified).toBeNull();
  });
});

describe("slotProblem / gateSlots (scenario gating)", () => {
  it("has no problem for a card that is CONFIRMED with enough readings", () => {
    expect(slotProblem("player_1", confirmed("8S", 2))).toBeNull();
  });

  it("has no problem for a card that is HELD (settled, currently covered)", () => {
    expect(slotProblem("player_1", { card: "8S", status: HELD_STATUS, readings: 2 })).toBeNull();
  });

  it("reports a problem for a CONFIRMING card (not yet settled)", () => {
    expect(slotProblem("player_1", slotInfo("8S", "CONFIRMING", 1))).toMatch(/CONFIRMING/);
  });

  it("reports a problem for no card at all", () => {
    expect(slotProblem("player_1", null)).toMatch(/no card/);
  });

  it("reports a problem when readings are below min_readings even if CONFIRMED", () => {
    const config = { ...defaultEngineConfig(), minReadings: 3 };
    expect(slotProblem("player_1", confirmed("8S", 1), config)).toMatch(/needs 3/);
  });

  it("gateSlots is empty once all five decision cards are confirmed with no clash", () => {
    const slots = {
      player_1: confirmed("8S"), player_2: confirmed("9C"),
      flop_1: confirmed("2D"), flop_2: confirmed("QH"), flop_3: confirmed("3D"),
    };
    expect(gateSlots(slots)).toEqual([]);
  });

  it("gateSlots reports a clash when the same card is read into two of the five decision slots", () => {
    const slots = {
      player_1: confirmed("8S"), player_2: confirmed("9C"),
      flop_1: confirmed("8S"), flop_2: confirmed("QH"), flop_3: confirmed("3D"),
    };
    expect(gateSlots(slots).some((message) => message.includes("same card"))).toBe(true);
  });

  it("gateSlots reports every unsettled slot, not just the first", () => {
    const slots = {
      player_1: confirmed("8S"),
      player_2: slotInfo("9C", "CONFIRMING", 1),
      flop_1: confirmed("2D"), flop_2: confirmed("QH"),
      flop_3: slotInfo(null, "EMPTY", 0),
    };
    const problems = gateSlots(slots);
    expect(problems).toHaveLength(2);
  });
});

describe("evaluateRound", () => {
  it("returns WAIT with reasons while any decision slot is unsettled", () => {
    const result = evaluateRound({ player_1: confirmed("8S") });
    expect(result.decision).toBe(WAIT);
    expect(result.waitReasons.length).toBeGreaterThan(0);
  });

  it("decides once all five decision slots are settled", () => {
    const slots = {
      player_1: confirmed("8S"), player_2: confirmed("8H"),
      flop_1: confirmed("2D"), flop_2: confirmed("3D"), flop_3: confirmed("6D"),
    };
    const result = evaluateRound(slots, 42);
    expect(result.decision).toBe(PLAY); // pocket pair
    expect(result.roundId).toBe(42);
  });

  it("attaches the dealer's qualification without letting it change the player decision", () => {
    const slots = {
      player_1: confirmed("2S"), player_2: confirmed("5H"),
      flop_1: confirmed("9D"), flop_2: confirmed("JD"), flop_3: confirmed("KC"),
    };
    const dealer = evaluateDealerQualification(["4S", "4H"], ["9D", "JD", "KC", "2C", "3C"]);
    const result = evaluateRound(slots, 1, defaultEngineConfig(), dealer);
    expect(result.decision).toBe(DONT_PLAY); // unaffected by dealer qualification
    expect(result.dealerQualified).toBe(true);
  });
});

describe("ScenarioMonitor", () => {
  it("recomputes and exposes the last result on each observe()", () => {
    const monitor = new ScenarioMonitor();
    const slots = {
      player_1: confirmed("8S"), player_2: confirmed("8H"),
      flop_1: confirmed("2D"), flop_2: confirmed("3D"), flop_3: confirmed("6D"),
    };
    const result = monitor.observe(slots, "round-1");
    expect(result.decision).toBe(PLAY);
    expect(monitor.lastResult).toBe(result);
  });

  it("treats a new round id as a fresh round, independent of the last", () => {
    const monitor = new ScenarioMonitor();
    monitor.observe({ player_1: confirmed("8S") }, "round-1");
    const secondRoundResult = monitor.observe(
      {
        player_1: confirmed("2S"), player_2: confirmed("5H"),
        flop_1: confirmed("9D"), flop_2: confirmed("JD"), flop_3: confirmed("KC"),
      },
      "round-2",
    );
    expect(secondRoundResult.decision).toBe(DONT_PLAY);
  });
});
