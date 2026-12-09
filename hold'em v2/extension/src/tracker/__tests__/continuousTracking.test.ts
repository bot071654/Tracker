/**
 * Phase 26: continuous READ-ONLY tracking. Drives the real, production
 * TrackerOrchestrator (-> CardMemory -> derivePhase -> RoundTimer ->
 * stableCompletion -> dedupe -> submit) with a long sequence of
 * recognition-shaped frames, the way repeated captures of the controlled
 * practice page would arrive, and checks the lifecycle holds up over time:
 *
 *   WAITING -> player cards -> flop -> turn -> river -> dealer revealed
 *           -> COMPLETE -> empty -> WAITING -> next hand
 *
 * Every scenario runs twice: with the visual session's tuning (10/2/2, see
 * serviceWorker.ts's visualRegistry) and with the ground-truth defaults
 * (1/1/1), because a repeated-frame source and a change-deduplicated one
 * stress different parts of the same code.
 *
 * Alongside the orchestrator, each rig feeds the same frames to a twin
 * CardMemory (the same production class, same config). TrackerOrchestrator
 * keeps its memory private; the twin only lets a test read `cards`, `held`
 * and `generation`. The orchestrator's published roundId IS the memory's
 * generation, and every row asserts the two agree.
 *
 * Set PHASE26_TRACE=1 to print the stage-by-stage table.
 */

import { describe, expect, it } from "vitest";
import { TrackerOrchestrator, type TrackerOrchestratorConfig } from "../tracker";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../apiClient";
import type { ApiHandPayload } from "../types";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { READABLE } from "../../core/cards";
import { CardMemory } from "../../core/memory";

type Hand = Record<CardSlot, string>;
type Stage = "player" | "flop" | "turn" | "river" | "complete";

// Two of the practice page's own built-in hands (casino-practice.ts HANDS).
const HAND_1: Hand = {
  player_1: "8S", player_2: "9C",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  dealer_1: "8D", dealer_2: "QD",
}; // dealerWins: Dealer, two pair
const HAND_2: Hand = {
  player_1: "10H", player_2: "10D",
  flop_1: "3C", flop_2: "6S", flop_3: "9D",
  turn: "JH", river: "4C",
  dealer_1: "8H", dealer_2: "8S",
}; // freshRelease: Player, pair of tens (a "10" and a face card)

// The real per-slot confidences the verified toolbar capture produced for HAND_1.
const HAND_1_CONFIDENCE: Partial<Record<CardSlot, number>> = {
  dealer_1: 0.761, dealer_2: 0.8, flop_1: 0.8, flop_2: 0.746, flop_3: 0.748,
  turn: 0.788, river: 0.7, player_1: 0.755, player_2: 0.708,
};

const STAGE_SLOTS: Record<Stage, readonly CardSlot[]> = {
  player: ["player_1", "player_2"],
  flop: ["player_1", "player_2", "flop_1", "flop_2", "flop_3"],
  turn: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn"],
  river: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn", "river"],
  complete: CARD_SLOTS,
};

function handUpTo(hand: Hand, stage: Stage): Partial<Record<CardSlot, string>> {
  const cards: Partial<Record<CardSlot, string>> = {};
  for (const slot of STAGE_SLOTS[stage]) cards[slot] = hand[slot];
  return cards;
}

class FakeApiClient implements ApiClient {
  submitCalls: ApiHandPayload[] = [];
  async checkHealth(): Promise<HealthCheckResult> {
    return { ok: true, message: "ok" };
  }
  async submitHand(payload: ApiHandPayload): Promise<SubmitHandResult> {
    this.submitCalls.push(payload);
    return { status: "created", id: 1000 + this.submitCalls.length, handFingerprint: payload.hand_fingerprint };
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A frame shaped like recognizeCard's output: best guess in `seen`, real confidence in `reads`. */
function frame(cards: Partial<Record<CardSlot, string | null>>, confidence: Partial<Record<CardSlot, number>> = {}): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    const card = cards[slot] ?? null;
    seen[slot] = card;
    if (!card) {
      reads[slot] = { present: false, card: null, confidence: 0, confident: false };
      continue;
    }
    const conf = confidence[slot] ?? 0.75;
    reads[slot] = { present: true, card, confidence: conf, confident: conf >= READABLE };
  }
  return { seen, reads };
}

interface Row {
  label: string;
  phase: string;
  roundId: number;
  memoryGeneration: number;
  cards: string;
  held: string;
  submits: number;
  lastHand: string;
}

function describeCards(cards: Record<CardSlot, string | null>): string {
  const pick = (slots: readonly CardSlot[]) => slots.map((slot) => cards[slot] ?? "--").join(" ");
  return `P[${pick(["player_1", "player_2"])}] B[${pick(["flop_1", "flop_2", "flop_3", "turn", "river"])}] D[${pick(["dealer_1", "dealer_2"])}]`;
}

class Rig {
  readonly api = new FakeApiClient();
  readonly tracker: TrackerOrchestrator;
  readonly memory: CardMemory;
  readonly rows: Row[] = [];

  constructor(private readonly config: Partial<TrackerOrchestratorConfig>) {
    this.tracker = new TrackerOrchestrator({ apiClient: this.api, ...config });
    this.memory = new CardMemory(config.clearFrames ?? 1, config.confirmFrames ?? 1);
  }

  get framesToClear(): number {
    return this.config.clearFrames ?? 1;
  }
  get framesToConfirmDeal(): number {
    return this.config.confirmFrames ?? 1;
  }
  get framesToConfirmComplete(): number {
    return this.config.stableFramesRequired ?? 1;
  }

  /** Ingest `times` identical frames, then let any submission settle. */
  async feed(cards: Partial<Record<CardSlot, string | null>>, times = 1, confidence: Partial<Record<CardSlot, number>> = {}): Promise<void> {
    for (let i = 0; i < times; i++) {
      const reading = frame(cards, confidence);
      this.tracker.ingest(reading);
      this.memory.update(reading.seen, reading.reads);
    }
    await flush();
  }

  snap(label: string): Row {
    const state = this.tracker.getState();
    const row: Row = {
      label,
      phase: state.phase,
      roundId: state.roundId,
      memoryGeneration: this.memory.generation,
      cards: describeCards(state.cards),
      held: [...this.memory.held].sort().join(",") || "-",
      submits: this.api.submitCalls.length,
      lastHand: state.lastHand.status,
    };
    this.rows.push(row);
    // The published round id IS the memory generation - they can never disagree.
    expect(row.roundId).toBe(row.memoryGeneration);
    return row;
  }

  trace(title: string): void {
    if (process.env.PHASE26_TRACE !== "1") return;
    console.log(`\n=== ${title} ===`);
    console.table(this.rows);
  }
}

const CONFIGS = [
  ["visual session tuning (clear 10 / confirm 2 / stable 2)", { clearFrames: 10, confirmFrames: 2, stableFramesRequired: 2 }],
  ["ground-truth defaults (clear 1 / confirm 1 / stable 1)", {}],
] as const;

describe.each(CONFIGS)("continuous tracking - %s", (_name, config) => {
  it("an empty table, however long it is polled, stays WAITING in the same round (no round-id churn)", async () => {
    const rig = new Rig(config);
    await rig.feed({}, 1);
    const first = rig.snap("1 empty frame");
    await rig.feed({}, 60);
    const later = rig.snap("61 empty frames");

    expect(first.phase).toBe("WAITING");
    expect(later.phase).toBe("WAITING");
    expect(later.roundId).toBe(first.roundId);
    expect(later.roundId).toBe(0);
    expect(rig.api.submitCalls).toHaveLength(0);
    rig.trace(`empty-table polling [${_name}]`);
  });

  it("tracks one complete hand through every stage with partial card states, then back to WAITING", async () => {
    const rig = new Rig(config);

    await rig.feed({}, 3);
    expect(rig.snap("1 empty / WAITING")).toMatchObject({ phase: "WAITING", roundId: 0, submits: 0 });

    await rig.feed(handUpTo(HAND_1, "player"), 3, HAND_1_CONFIDENCE);
    expect(rig.snap("2 player cards")).toMatchObject({ phase: "PLAYER_CARDS", roundId: 0, submits: 0 });

    await rig.feed(handUpTo(HAND_1, "flop"), 3, HAND_1_CONFIDENCE);
    expect(rig.snap("3 + flop")).toMatchObject({ phase: "FLOP", roundId: 0, submits: 0 });

    await rig.feed(handUpTo(HAND_1, "turn"), 3, HAND_1_CONFIDENCE);
    expect(rig.snap("4 + turn")).toMatchObject({ phase: "TURN", roundId: 0, submits: 0 });

    await rig.feed(handUpTo(HAND_1, "river"), 3, HAND_1_CONFIDENCE);
    expect(rig.snap("5 + river")).toMatchObject({ phase: "RIVER", roundId: 0, submits: 0 });

    await rig.feed(handUpTo(HAND_1, "complete"), rig.framesToConfirmComplete, HAND_1_CONFIDENCE);
    const complete = rig.snap("6 + dealer revealed / COMPLETE");
    expect(complete).toMatchObject({ phase: "COMPLETE", roundId: 0, submits: 1, lastHand: "saved" });
    expect(complete.cards).toBe("P[8S 9C] B[2D QH 3D 3H 6S] D[8D QD]");

    // Unchanged COMPLETE frames, repeatedly.
    await rig.feed(handUpTo(HAND_1, "complete"), 10, HAND_1_CONFIDENCE);
    expect(rig.snap("7 COMPLETE, 10 more identical frames")).toMatchObject({
      phase: "COMPLETE", roundId: 0, submits: 1, lastHand: "saved",
    });

    // The table empties: a brief gap is bridged from memory, then the hand ends.
    if (rig.framesToClear > 1) {
      await rig.feed({}, rig.framesToClear - 1);
      const held = rig.snap(`8a empty x${rig.framesToClear - 1} (still held)`);
      expect(held).toMatchObject({ phase: "COMPLETE", roundId: 0, submits: 1 });
      expect(held.held).not.toBe("-");
    }
    await rig.feed({}, 1);
    expect(rig.snap("8b table cleared / WAITING")).toMatchObject({ phase: "WAITING", roundId: 1, submits: 1, held: "-" });
    expect(rig.memory.cards).toEqual({});

    // Keep polling the empty table: still the same round, nothing recorded.
    await rig.feed({}, 40);
    expect(rig.snap("9 empty x40 more")).toMatchObject({ phase: "WAITING", roundId: 1, submits: 1 });

    rig.trace(`first hand lifecycle [${_name}]`);
  });

  it("repeated identical COMPLETE frames record the hand once and never relabel it a duplicate", async () => {
    const rig = new Rig(config);
    await rig.feed(handUpTo(HAND_1, "complete"), 3, HAND_1_CONFIDENCE);
    const saved = rig.tracker.getState().lastHand;
    expect(saved.status).toBe("saved");

    await rig.feed(handUpTo(HAND_1, "complete"), 25, HAND_1_CONFIDENCE);

    expect(rig.api.submitCalls).toHaveLength(1);
    expect(rig.tracker.getState().lastHand).toEqual(saved); // still "saved (#id)", not "duplicate"
    expect(rig.tracker.getState().roundId).toBe(0);
    expect(rig.memory.generation).toBe(0);
  });

  it("empty frames after a completed hand advance the round exactly once, however many arrive", async () => {
    const rig = new Rig(config);
    await rig.feed(handUpTo(HAND_1, "complete"), 3, HAND_1_CONFIDENCE);
    await rig.feed({}, rig.framesToClear + 100);
    expect(rig.tracker.getState().roundId).toBe(1);
    expect(rig.tracker.getState().phase).toBe("WAITING");
  });

  it("a second hand gets a new round, is recorded separately, and is not a duplicate of the first", async () => {
    const rig = new Rig(config);
    await rig.feed(handUpTo(HAND_1, "complete"), 3, HAND_1_CONFIDENCE);
    await rig.feed({}, rig.framesToClear + 5);
    rig.snap("hand 1 done, table cleared");

    await rig.feed(handUpTo(HAND_2, "player"), 3);
    expect(rig.snap("H2 player cards")).toMatchObject({ phase: "PLAYER_CARDS", roundId: 1, lastHand: "saved", submits: 1 });
    expect(rig.memory.cards.player_1).toBe("10H");

    await rig.feed(handUpTo(HAND_2, "flop"), 3);
    await rig.feed(handUpTo(HAND_2, "turn"), 3);
    await rig.feed(handUpTo(HAND_2, "river"), 3);
    expect(rig.snap("H2 river")).toMatchObject({ phase: "RIVER", roundId: 1, submits: 1 });

    await rig.feed(handUpTo(HAND_2, "complete"), rig.framesToConfirmComplete + 5);
    const second = rig.snap("H2 COMPLETE");
    expect(second).toMatchObject({ phase: "COMPLETE", roundId: 1, submits: 2, lastHand: "saved" });
    expect(second.cards).toBe("P[10H 10D] B[3C 6S 9D JH 4C] D[8H 8S]");

    // Two different hands, two different fingerprints, the first untouched.
    const [first, again] = rig.api.submitCalls;
    expect(first.hand_fingerprint).not.toBe(again.hand_fingerprint);
    expect(first).toMatchObject({ player_1: "8S", dealer_1: "8D", winner: "Dealer" });
    expect(again).toMatchObject({ player_1: "10H", dealer_1: "8H", winner: "Player" });
    // History keeps both, newest first.
    expect(rig.tracker.getHistory().map((entry) => entry.winner)).toEqual(["Player", "Dealer"]);

    rig.trace(`second hand [${_name}]`);
  });

  it("replaying the identical hand after the table clears IS reported as a duplicate, with no second submission", async () => {
    const rig = new Rig(config);
    await rig.feed(handUpTo(HAND_1, "complete"), 3, HAND_1_CONFIDENCE);
    await rig.feed({}, rig.framesToClear + 5);
    await rig.feed(handUpTo(HAND_1, "complete"), 4, HAND_1_CONFIDENCE);

    expect(rig.api.submitCalls).toHaveLength(1);
    expect(rig.tracker.getState().lastHand.status).toBe("duplicate");
    expect(rig.tracker.getState().roundId).toBe(1);
  });

  it("back-to-back hands with no empty table (new deal detected) advance the round once and do not blend boards", async () => {
    const rig = new Rig(config);
    await rig.feed(handUpTo(HAND_1, "complete"), 3, HAND_1_CONFIDENCE);
    expect(rig.tracker.getState().roundId).toBe(0);

    // The next hand's hole cards appear straight over the old table.
    await rig.feed(handUpTo(HAND_2, "player"), rig.framesToConfirmDeal + 2);

    const state = rig.tracker.getState();
    expect(state.roundId).toBe(1);
    expect(state.phase).toBe("PLAYER_CARDS");
    expect(state.cards.player_1).toBe("10H");
    expect(state.cards.flop_1).toBeNull(); // hand 1's board is gone, not blended
    expect(rig.api.submitCalls).toHaveLength(1);
  });

  it("a single misread frame mid-hand changes neither the card nor the round", async () => {
    const rig = new Rig(config);
    await rig.feed(handUpTo(HAND_1, "flop"), 4, HAND_1_CONFIDENCE);
    const before = rig.snap("flop, stable");

    await rig.feed({ ...handUpTo(HAND_1, "flop"), flop_2: "KS" }, 1, { ...HAND_1_CONFIDENCE, flop_2: 0.3 });
    const after = rig.snap("one misread of flop_2");

    expect(after.cards).toBe(before.cards);
    expect(after.roundId).toBe(before.roundId);
    expect(after.phase).toBe("FLOP");
  });
});
