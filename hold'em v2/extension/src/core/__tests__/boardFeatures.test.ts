import { describe, expect, it } from "vitest";
import {
  FLUSH_DRAW,
  GUTSHOT,
  NO_DRAW,
  OPEN_STRAIGHT,
  PAIR_FROM_HOLE,
  PAIR_ON_BOARD,
  POCKET_PAIR,
  describeFlop,
  describeFlopFromSlots,
  flopIsPaired,
  highestRank,
  overcardCount,
  pairSource,
  summarise,
} from "../boardFeatures";

describe("pairSource", () => {
  it("identifies a pocket pair", () => {
    expect(pairSource(["8S", "8H"], ["2D", "3D", "6D"])).toBe(POCKET_PAIR);
  });

  it("identifies a pair using one hole card", () => {
    expect(pairSource(["8S", "9C"], ["8D", "3D", "6D"])).toBe(PAIR_FROM_HOLE);
  });

  it("identifies a pair sitting only on the board", () => {
    expect(pairSource(["8S", "9C"], ["3D", "3H", "6D"])).toBe(PAIR_ON_BOARD);
  });

  it("is null with no pair anywhere", () => {
    expect(pairSource(["8S", "9C"], ["2D", "3D", "6D"])).toBeNull();
  });
});

describe("straight/flush draws (via describeFlop)", () => {
  it("recognises four to a flush", () => {
    const features = describeFlop(["8D", "9D"], ["2D", "5D", "KC"]);
    expect(features?.draw).toBe(FLUSH_DRAW);
  });

  it("recognises an open-ended straight draw", () => {
    const features = describeFlop(["7C", "8H"], ["5D", "6S", "2C"]);
    expect(features?.draw).toBe(OPEN_STRAIGHT);
  });

  it("recognises a gutshot straight draw", () => {
    const features = describeFlop(["7C", "9H"], ["5D", "6S", "2C"]);
    expect(features?.draw).toBe(GUTSHOT);
  });

  it("reports no draw when there is none", () => {
    const features = describeFlop(["2C", "9H"], ["5D", "KS", "7C"]);
    expect(features?.draw).toBe(NO_DRAW);
  });

  it("does not call a made flush a 'draw'", () => {
    const features = describeFlop(["8D", "9D"], ["2D", "5D", "KD"]);
    expect(features?.draw).not.toBe(FLUSH_DRAW);
  });
});

describe("overcardCount / highestRank", () => {
  it("counts hole cards higher than every board card", () => {
    expect(overcardCount(["AS", "KH"], ["2D", "3D", "6D"])).toBe(2);
    expect(overcardCount(["AS", "2H"], ["5D", "3D", "6D"])).toBe(1);
    expect(overcardCount(["2S", "3H"], ["5D", "9D", "6D"])).toBe(0);
  });

  it("is 0 overcards before there is a board", () => {
    expect(overcardCount(["AS", "KH"], [])).toBe(0);
  });

  it("finds the highest rank across hole and board cards", () => {
    expect(highestRank(["8D", "9D", "KC", "2C"])).toBe("K");
  });
});

describe("flopIsPaired", () => {
  it("is true when two board cards share a rank", () => {
    expect(flopIsPaired(["3D", "3H", "6S"])).toBe(true);
  });

  it("is false on a fully distinct board", () => {
    expect(flopIsPaired(["3D", "4H", "6S"])).toBe(false);
  });
});

describe("HIGH_AKQ vs HIGH_AKQ_HOLE - two different questions", () => {
  // "An ace on the flop is the dealer's ace as well and plays the same for
  // both seats, so a hand can be 'A high' with nothing in it" - the README's
  // own framing, preserved as an explicit test of the distinction.
  it("HIGH_AKQ (highest showing) can be true purely from the board", () => {
    const features = describeFlop(["2S", "3H"], ["AD", "5D", "6S"]);
    expect(features?.highest).toBe("A");
    expect(features?.highestHole).not.toBe("A");
  });

  it("HIGH_AKQ_HOLE (highest hole) is only true from the player's own two cards", () => {
    const features = describeFlop(["AS", "3H"], ["2D", "5D", "6S"]);
    expect(features?.highestHole).toBe("A");
  });
});

describe("describeFlop gating and describeFlopFromSlots", () => {
  it("is null before both hole cards and the whole flop are known", () => {
    expect(describeFlop([null, "9C"], ["2D", "QH", "3D"])).toBeNull();
    expect(describeFlop(["8S", "9C"], ["2D", null, "3D"])).toBeNull();
  });

  it("is null when a card was read into two places", () => {
    expect(describeFlop(["8S", "9C"], ["8S", "QH", "3D"])).toBeNull();
  });

  it("reads from a slot dictionary the same way (only the 3-card flop, not turn/river)", () => {
    // 2D/QH/3D has no pair by itself - the pair in the FULL fixture used
    // elsewhere comes from flop_3 (3D) + turn (3H), which this function
    // deliberately does not see (board_features/scenarios only look at the
    // flop for this decision, not the turn or river).
    const features = describeFlopFromSlots({
      player_1: "8S", player_2: "9C", flop_1: "2D", flop_2: "QH", flop_3: "3D",
    });
    expect(features).not.toBeNull();
    expect(features?.pair).toBeNull();
  });
});

describe("summarise", () => {
  it("renders a dash for no features", () => {
    expect(summarise(null)).toBe("--");
  });

  it("mentions the draw when there is one", () => {
    const features = describeFlop(["8D", "9D"], ["2D", "5D", "KC"]);
    expect(summarise(features)).toContain(FLUSH_DRAW);
  });
});
