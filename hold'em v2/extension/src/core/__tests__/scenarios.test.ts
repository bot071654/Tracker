import { describe, expect, it } from "vitest";
import {
  ANTE,
  DEALER,
  DEFAULTS,
  FOLD,
  PLAY,
  PLAYER,
  SKIP,
  addStandardRules,
  decideFlop,
  decideFromCards,
  decidePreround,
  flopRule,
  playerWinStreak,
  preroundRule,
  sameQuestion,
  standardRules,
  unsettledSlots,
} from "../scenarios";
import { HIGH_AKQ_HOLE, FLOP_PAIRED } from "../boardFeatures";
import type { CardSlot, CardStatus } from "../types";

describe("preroundRule / flopRule construction", () => {
  it("rejects an unknown action", () => {
    expect(() => preroundRule("Any", "Any", "raise")).toThrow();
    expect(() => flopRule("Any", "Any", "raise")).toThrow();
  });

  it("auto-describes a rule when no name is given", () => {
    const rule = preroundRule("Any", "Any", ANTE, undefined, DEALER);
    expect(rule.name).toMatch(/dealer won/);
  });
});

describe("sameQuestion", () => {
  it("treats two rules asking the same question as the same, ignoring metadata", () => {
    const a = { hand: "High Card", condition: "Any", action: PLAY, name: "A" };
    const b = { hand: "High Card", condition: "Any", action: FOLD, name: "B", taught: "round-1" };
    expect(sameQuestion(a, b)).toBe(true); // action/name/taught are metadata, not the question
  });

  it("treats rules with a different question as different", () => {
    const a = { hand: "High Card", condition: "Any", action: PLAY };
    const b = { hand: "Pair", condition: "Any", action: PLAY };
    expect(sameQuestion(a, b)).toBe(false);
  });
});

describe("standardRules / addStandardRules", () => {
  it("never adds a rule the user already has for the same question", () => {
    const scenarios = { preround: { ...DEFAULTS.preround, rules: [] }, flop: { ...DEFAULTS.flop, rules: [] } };
    const firstAdd = addStandardRules(scenarios);
    const secondAdd = addStandardRules(scenarios);
    expect(firstAdd).toBe(standardRules().preround.rules.length + standardRules().flop.rules.length);
    expect(secondAdd).toBe(0);
  });
});

describe("playerWinStreak", () => {
  it("counts consecutive player wins from the most recent round", () => {
    const history = [{ winner: PLAYER }, { winner: PLAYER }, { winner: DEALER }];
    expect(playerWinStreak(history)).toBe(2);
  });

  it("is 0 when the most recent round was not a player win", () => {
    expect(playerWinStreak([{ winner: DEALER }, { winner: PLAYER }])).toBe(0);
  });
});

describe("decidePreround", () => {
  it("uses the section default with no previous round", () => {
    const [action, rule] = decidePreround(DEFAULTS, null);
    expect(action).toBe(DEFAULTS.preround.default);
    expect(rule).toBeNull();
  });

  it("fires the first matching rule, in order", () => {
    const scenarios = {
      preround: {
        default: ANTE,
        rules: [preroundRule("Any", "Any", SKIP, undefined, DEALER), preroundRule("Any", "Any", ANTE, undefined, PLAYER)],
      },
      flop: DEFAULTS.flop,
    };
    const [action] = decidePreround(scenarios, { winner: DEALER });
    expect(action).toBe(SKIP);
  });

  it("a streak rule requires the streak, and is skipped if not met", () => {
    // Rule and default use DIFFERENT actions (SKIP vs ANTE) so the assertion
    // actually proves the streak gate blocked the rule, rather than both
    // paths coincidentally producing the same action.
    const scenarios = {
      preround: { default: ANTE, rules: [preroundRule("Any", "Any", SKIP, "streak", "Any", 2)] },
      flop: DEFAULTS.flop,
    };
    const [onlyOneWin] = decidePreround(scenarios, { winner: PLAYER }, [{ winner: PLAYER }]);
    expect(onlyOneWin).toBe(ANTE); // streak of 1 < 2 required - falls through to default

    const [twoWins] = decidePreround(scenarios, { winner: PLAYER }, [{ winner: PLAYER }, { winner: PLAYER }]);
    expect(twoWins).toBe(SKIP); // streak of 2 meets the requirement - rule fires
  });
});

describe("decideFlop", () => {
  it("is [null, null] before there are features", () => {
    expect(decideFlop(DEFAULTS, null)).toEqual([null, null]);
  });

  it("fires the flop-paired standard rule", () => {
    const scenarios = { preround: DEFAULTS.preround, flop: { default: "play", rules: [flopRule("Any", FLOP_PAIRED, PLAY)] } };
    const features = { hand: "High Card", draw: "no draw", pair: null, overcards: 0, flopPaired: true, highest: null, highestHole: null };
    const [action, rule] = decideFlop(scenarios, features);
    expect(action).toBe(PLAY);
    expect(rule).not.toBeNull();
  });

  it("the High Card + HIGH_AKQ_HOLE standard rule matches only the player's own big card", () => {
    const scenarios = {
      preround: DEFAULTS.preround,
      flop: { default: FOLD, rules: [flopRule("High Card", HIGH_AKQ_HOLE, PLAY)] },
    };
    const withBigHole = {
      hand: "High Card", draw: "no draw", pair: null, overcards: 1, flopPaired: false, highest: "A", highestHole: "A",
    };
    const withoutBigHole = {
      // highestHole is "J" - not A/K/Q - even though an ace is showing on
      // the board (highest = "A"). This is the exact distinction the
      // README calls out: an ace on the flop plays for both seats.
      hand: "High Card", draw: "no draw", pair: null, overcards: 0, flopPaired: false, highest: "A", highestHole: "J",
    };
    expect(decideFlop(scenarios, withBigHole)[0]).toBe(PLAY);
    expect(decideFlop(scenarios, withoutBigHole)[0]).toBe(FOLD); // ace is on the board, not in hand
  });
});

describe("unsettledSlots / decideFromCards gating", () => {
  const settled: Partial<Record<CardSlot, CardStatus>> = {
    player_1: "CONFIRMED", player_2: "CONFIRMED",
    flop_1: "CONFIRMED", flop_2: "CONFIRMED", flop_3: "HELD",
  };

  it("is empty once all five decision cards are CONFIRMED or HELD", () => {
    expect(unsettledSlots(settled)).toEqual([]);
  });

  it("names the slots that are not yet safe to decide on", () => {
    const partial = { ...settled, flop_3: "CONFIRMING" as CardStatus };
    expect(unsettledSlots(partial)).toEqual(["flop_3"]);
  });

  it("decideFromCards withholds a flop recommendation while any decision card is unsettled", () => {
    const scenarios = { preround: DEFAULTS.preround, flop: { default: PLAY, rules: [flopRule("Any", FLOP_PAIRED, PLAY)] } };
    const cards = { player_1: "8S", player_2: "9C", flop_1: "3D", flop_2: "3H", flop_3: "6S" };
    const statuses: Partial<Record<CardSlot, CardStatus>> = { ...settled, flop_3: "CONFIRMING" };

    const result = decideFromCards(scenarios, cards, null, null, statuses);
    expect(result.waitingFor).toEqual(["flop_3"]);
    expect(result.features).toBeNull();
  });

  it("decideFromCards decides once every decision card is settled", () => {
    const scenarios = { preround: DEFAULTS.preround, flop: { default: "fold", rules: [flopRule("Any", FLOP_PAIRED, PLAY)] } };
    const cards = { player_1: "8S", player_2: "9C", flop_1: "3D", flop_2: "3H", flop_3: "6S" };
    const result = decideFromCards(scenarios, cards, null, null, settled);
    expect(result.waitingFor).toEqual([]);
    expect(result.flopAction).toBe(PLAY); // the flop is paired (3D/3H)
  });
});
