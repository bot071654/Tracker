import { describe, expect, it } from "vitest";
import { TrackerOrchestrator } from "../../tracker/tracker";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../../tracker/apiClient";
import type { ApiHandPayload } from "../../tracker/types";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { READABLE } from "../../core/cards";
import {
  countingApiClient,
  formatSnapshotLine,
  formatSnapshotLog,
  ingestFrameAndSnapshot,
  type VisualSessionSnapshot,
  type VisualTabStats,
} from "../visualSessionSnapshot";

const HAND_1: Record<CardSlot, string> = {
  player_1: "8S", player_2: "9C",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  dealer_1: "8D", dealer_2: "QD",
};
const HAND_2: Record<CardSlot, string> = {
  player_1: "10H", player_2: "10D",
  flop_1: "3C", flop_2: "6S", flop_3: "9D",
  turn: "JH", river: "4C",
  dealer_1: "8H", dealer_2: "8S",
};

const UP_TO = {
  flop: ["player_1", "player_2", "flop_1", "flop_2", "flop_3"],
  turn: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn"],
  river: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn", "river"],
  complete: [...CARD_SLOTS],
} as const;

function cardsFor(hand: Record<CardSlot, string>, slots: readonly CardSlot[]): Partial<Record<CardSlot, string>> {
  return Object.fromEntries(slots.map((slot) => [slot, hand[slot]]));
}

function frame(cards: Partial<Record<CardSlot, string>>): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    const card = cards[slot] ?? null;
    seen[slot] = card;
    reads[slot] = card
      ? { present: true, card, confidence: 0.76, confident: 0.76 >= READABLE }
      : { present: false, card: null, confidence: 0, confident: false };
  }
  return { seen, reads };
}

class FakeApi implements ApiClient {
  calls: ApiHandPayload[] = [];
  async checkHealth(): Promise<HealthCheckResult> {
    return { ok: true, message: "ok" };
  }
  async submitHand(payload: ApiHandPayload): Promise<SubmitHandResult> {
    this.calls.push(payload);
    return { status: "created", id: 500 + this.calls.length, handFingerprint: payload.hand_fingerprint };
  }
}

const VISUAL_CONFIG = { clearFrames: 10, confirmFrames: 2, stableFramesRequired: 2 } as const;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function rig() {
  const inner = new FakeApi();
  const api = countingApiClient(inner);
  const orchestrator = new TrackerOrchestrator({ apiClient: api, ...VISUAL_CONFIG });
  const stats: VisualTabStats = { captures: 0, submits: 0 };
  const snapshots: VisualSessionSnapshot[] = [];
  async function capture(cards: Partial<Record<CardSlot, string>>, detectedSlots = Object.keys(cards).length): Promise<VisualSessionSnapshot> {
    const snapshot = ingestFrameAndSnapshot({
      tabId: 7,
      orchestrator,
      apiClient: api,
      apiBackend: "local-recording",
      stats,
      reading: frame(cards),
      layoutFound: detectedSlots > 0,
      detectedSlots,
      workerStartedAt: "2026-10-03T10:00:00.000Z",
      now: new Date("2026-10-03T10:00:05.000Z"),
    });
    snapshots.push(snapshot);
    await flush();
    return snapshot;
  }
  return { inner, api, orchestrator, stats, snapshots, capture };
}

describe("countingApiClient", () => {
  it("counts submitHand() calls and forwards each one and its result unchanged", async () => {
    const inner = new FakeApi();
    const api = countingApiClient(inner);
    expect(api.submitAttempts).toBe(0);
    const result = await api.submitHand({ hand_fingerprint: "x" } as ApiHandPayload);
    await api.submitHand({ hand_fingerprint: "y" } as ApiHandPayload);
    expect(api.submitAttempts).toBe(2);
    expect(inner.calls.map((c) => c.hand_fingerprint)).toEqual(["x", "y"]);
    expect(result).toMatchObject({ status: "created", handFingerprint: "x" });
  });

  it("forwards health checks and still counts a submit that fails", async () => {
    const failing: ApiClient = {
      checkHealth: async () => ({ ok: false, message: "down" }),
      submitHand: async () => {
        throw new Error("network down");
      },
    };
    const api = countingApiClient(failing);
    expect(await api.checkHealth()).toEqual({ ok: false, message: "down" });
    await expect(api.submitHand({} as ApiHandPayload)).rejects.toThrow("network down");
    expect(api.submitAttempts).toBe(1);
  });
});

describe("ingestFrameAndSnapshot - one hand across repeated captures", () => {
  it("reports capture count, phase, round, nine-card memory, new-hand and submit state for every capture", async () => {
    const { capture, snapshots } = rig();

    const empty = await capture({}, 0);
    expect(empty).toMatchObject({
      captureCount: 1, phaseBefore: "WAITING", phaseAfter: "WAITING", roundId: 0,
      newHandStarted: false, roundAdvanced: false, submitCount: 0, submitsThisFrame: 0, duplicate: false,
    });
    expect(Object.keys(empty.cards)).toEqual([...CARD_SLOTS]); // always all nine slots
    expect(Object.values(empty.cards).every((card) => card === null)).toBe(true);

    // Region detection cannot place player cards on their own (no community row), so the
    // first frame that shows cards is the flop stage: player + flop together.
    const flop = await capture(cardsFor(HAND_1, UP_TO.flop));
    expect(flop).toMatchObject({ captureCount: 2, phaseBefore: "WAITING", phaseAfter: "FLOP", newHandStarted: true, roundAdvanced: false, roundId: 0 });
    expect(flop.cards.flop_2).toBe("QH");

    const turn = await capture(cardsFor(HAND_1, UP_TO.turn));
    expect(turn).toMatchObject({ phaseAfter: "TURN", newHandStarted: false, roundId: 0, captureCount: 3 });
    const river = await capture(cardsFor(HAND_1, UP_TO.river));
    expect(river).toMatchObject({ phaseAfter: "RIVER", newHandStarted: false, roundId: 0, submitCount: 0 });

    // stableFramesRequired is 2: the first COMPLETE capture does not submit, the second does.
    const complete1 = await capture(cardsFor(HAND_1, UP_TO.complete));
    expect(complete1).toMatchObject({ phaseAfter: "COMPLETE", submitsThisFrame: 0, submitCount: 0 });
    const complete2 = await capture(cardsFor(HAND_1, UP_TO.complete));
    expect(complete2).toMatchObject({ submitsThisFrame: 1, submitCount: 1, lastHand: { status: "pending" } });

    // Repeated COMPLETE captures: no further submissions, the hand stays "saved", never "duplicate".
    const repeats = [];
    for (let i = 0; i < 4; i++) repeats.push(await capture(cardsFor(HAND_1, UP_TO.complete)));
    for (const repeat of repeats) {
      expect(repeat).toMatchObject({ phaseAfter: "COMPLETE", roundId: 0, submitsThisFrame: 0, submitCount: 1, duplicate: false, newHandStarted: false });
      expect(repeat.lastHand.status).toBe("saved");
    }
    expect(snapshots.map((s) => s.captureCount)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("advances the round exactly once when the table empties, then starts the next hand as a new hand", async () => {
    const { capture } = rig();
    for (let i = 0; i < 3; i++) await capture(cardsFor(HAND_1, UP_TO.complete));

    // Nine empty captures are bridged from memory; the tenth ends the hand.
    for (let i = 0; i < 9; i++) {
      const held = await capture({}, 0);
      expect(held).toMatchObject({ phaseAfter: "COMPLETE", roundAdvanced: false, roundId: 0 });
    }
    const cleared = await capture({}, 0);
    expect(cleared).toMatchObject({ phaseBefore: "COMPLETE", phaseAfter: "WAITING", roundAdvanced: true, roundIdBefore: 0, roundId: 1, newHandStarted: false });
    const more = await capture({}, 0);
    expect(more).toMatchObject({ roundAdvanced: false, roundId: 1 });

    const second = await capture(cardsFor(HAND_2, UP_TO.flop));
    expect(second).toMatchObject({ phaseBefore: "WAITING", phaseAfter: "FLOP", newHandStarted: true, roundId: 1, duplicate: false });
    expect(second.cards.player_1).toBe("10H");
  });

  it("flags a new hand that replaces the previous one without the table ever emptying", async () => {
    const { capture } = rig();
    for (let i = 0; i < 3; i++) await capture(cardsFor(HAND_1, UP_TO.complete));
    await capture(cardsFor(HAND_2, UP_TO.flop)); // first frame of the new deal: still held as the old hand
    const confirmed = await capture(cardsFor(HAND_2, UP_TO.flop)); // confirmFrames = 2
    expect(confirmed).toMatchObject({ roundAdvanced: true, roundId: 1, newHandStarted: true, phaseAfter: "FLOP" });
    expect(confirmed.cards.river).toBeNull();
  });

  it("reports a replay of an already-recorded hand after the table cleared as a duplicate, with no new submission", async () => {
    const { capture } = rig();
    for (let i = 0; i < 3; i++) await capture(cardsFor(HAND_1, UP_TO.complete));
    for (let i = 0; i < 10; i++) await capture({}, 0);
    let last!: VisualSessionSnapshot;
    for (let i = 0; i < 3; i++) last = await capture(cardsFor(HAND_1, UP_TO.complete));
    expect(last).toMatchObject({ duplicate: true, submitCount: 1, roundId: 1 });
    expect(last.lastHand.status).toBe("duplicate");
  });
});

describe("ingestFrameAndSnapshot - observation only", () => {
  it("leaves the tracker's behaviour identical to feeding it the same frames directly", async () => {
    const observed = rig();
    const plainApi = new FakeApi();
    const plain = new TrackerOrchestrator({ apiClient: plainApi, ...VISUAL_CONFIG });

    const sequence: Partial<Record<CardSlot, string>>[] = [
      {}, cardsFor(HAND_1, UP_TO.flop), cardsFor(HAND_1, UP_TO.turn), cardsFor(HAND_1, UP_TO.river),
      cardsFor(HAND_1, UP_TO.complete), cardsFor(HAND_1, UP_TO.complete), cardsFor(HAND_1, UP_TO.complete),
      ...Array.from({ length: 12 }, () => ({})), cardsFor(HAND_2, UP_TO.complete), cardsFor(HAND_2, UP_TO.complete),
    ];
    for (const cards of sequence) {
      await observed.capture(cards);
      plain.ingest(frame(cards));
      await flush();
      const a = observed.orchestrator.getState();
      const b = plain.getState();
      expect({ phase: a.phase, roundId: a.roundId, cards: a.cards, lastHand: a.lastHand.status }).toEqual({
        phase: b.phase, roundId: b.roundId, cards: b.cards, lastHand: b.lastHand.status,
      });
    }
    expect(observed.inner.calls.map((c) => c.hand_fingerprint)).toEqual(plainApi.calls.map((c) => c.hand_fingerprint));
  });
});

describe("formatSnapshotLine", () => {
  it("puts every field the manual validation needs on one line", async () => {
    const { capture } = rig();
    await capture(cardsFor(HAND_1, UP_TO.complete));
    const second = await capture(cardsFor(HAND_1, UP_TO.complete));
    const line = formatSnapshotLine(second);
    expect(line).toContain("#2 COMPLETE");
    expect(line).toContain("round 0");
    expect(line).toContain("detected 9/9");
    expect(line).toContain("P[8S 9C] B[2D QH 3D 3H 6S] D[8D QD]");
    expect(line).toContain("submits 1 (+1)");
    expect(line).toContain("lastHand:pending");
    expect(line).toContain("duplicate:no");
    expect(line).toContain("(local-recording)");
    expect(line).toContain("worker 10:00:00");
  });

  it("marks a phase change, a round advance and a missing layout", async () => {
    const { capture } = rig();
    const first = await capture({}, 0);
    expect(formatSnapshotLine(first)).toContain("(no layout)");
    const flop = await capture(cardsFor(HAND_1, UP_TO.flop));
    expect(formatSnapshotLine(flop)).toContain("WAITING>FLOP");
    expect(formatSnapshotLine(flop)).toContain("newHand:YES");
  });

  it("joins a log with one line per capture", async () => {
    const { capture, snapshots } = rig();
    await capture({}, 0);
    await capture({}, 0);
    expect(formatSnapshotLog(snapshots).split("\n")).toHaveLength(2);
  });
});
