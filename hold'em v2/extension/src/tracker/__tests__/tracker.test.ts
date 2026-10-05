import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrackerOrchestrator } from "../tracker";
import { createApiClient } from "../apiClient";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../apiClient";
import type { ApiHandPayload } from "../types";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import type { HistoryStore, PreroundHistoryEntry } from "../historyStore";

// Ground-truth reads, matching what DemoAdapter actually produces (Phase 7).
function readingFor(cards: Partial<Record<CardSlot, string | null>>): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    const card = cards[slot] ?? null;
    seen[slot] = card;
    reads[slot] = card
      ? { present: true, card, confidence: 1.0, confident: true }
      : { present: false, card: null, confidence: 0, confident: false };
  }
  return { seen, reads };
}

// The README/Phase-6 worked example: Dealer Two Pair beats Player Pair.
const FULL_HAND: Record<CardSlot, string> = {
  player_1: "8S", player_2: "9C",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  dealer_1: "8D", dealer_2: "QD",
};
const EXPECTED_FINGERPRINT = "8S-9C-2D-QH-3D-3H-6S-8D-QD";

function dealTo(stage: "empty" | "player" | "flop" | "turn" | "river" | "complete"): AdapterReading {
  const cards: Partial<Record<CardSlot, string>> = {};
  if (stage === "empty") return readingFor(cards);
  cards.player_1 = FULL_HAND.player_1;
  cards.player_2 = FULL_HAND.player_2;
  if (stage === "player") return readingFor(cards);
  cards.flop_1 = FULL_HAND.flop_1;
  cards.flop_2 = FULL_HAND.flop_2;
  cards.flop_3 = FULL_HAND.flop_3;
  if (stage === "flop") return readingFor(cards);
  cards.turn = FULL_HAND.turn;
  if (stage === "turn") return readingFor(cards);
  cards.river = FULL_HAND.river;
  if (stage === "river") return readingFor(cards);
  cards.dealer_1 = FULL_HAND.dealer_1;
  cards.dealer_2 = FULL_HAND.dealer_2;
  return readingFor(cards);
}

class FakeApiClient implements ApiClient {
  submitCalls: ApiHandPayload[] = [];
  healthResult: HealthCheckResult = { ok: true, message: "PostgreSQL connected" };
  submitResult: SubmitHandResult | (() => SubmitHandResult) = { status: "created", id: 1, handFingerprint: "" };
  submitError: Error | null = null;

  async checkHealth(): Promise<HealthCheckResult> {
    return this.healthResult;
  }

  async submitHand(payload: ApiHandPayload): Promise<SubmitHandResult> {
    this.submitCalls.push(payload);
    if (this.submitError) throw this.submitError;
    return typeof this.submitResult === "function" ? this.submitResult() : this.submitResult;
  }
}

function flush(): Promise<void> {
  // Orchestrator.submit() is async (awaits the fake API); flush microtasks.
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("TrackerOrchestrator - phase transitions (items 1-6)", () => {
  let api: FakeApiClient;
  let tracker: TrackerOrchestrator;

  beforeEach(() => {
    api = new FakeApiClient();
    tracker = new TrackerOrchestrator({ apiClient: api });
  });

  it("1. reports WAITING with no cards", () => {
    tracker.ingest(dealTo("empty"));
    expect(tracker.getState().phase).toBe("WAITING");
  });

  it("2. reports PLAYER_CARDS once both hole cards are read", () => {
    tracker.ingest(dealTo("player"));
    expect(tracker.getState().phase).toBe("PLAYER_CARDS");
  });

  it("3. reports FLOP once the flop is read", () => {
    tracker.ingest(dealTo("flop"));
    expect(tracker.getState().phase).toBe("FLOP");
  });

  it("4. reports TURN once the turn is read", () => {
    tracker.ingest(dealTo("turn"));
    expect(tracker.getState().phase).toBe("TURN");
  });

  it("5. reports RIVER once the river is read", () => {
    tracker.ingest(dealTo("river"));
    expect(tracker.getState().phase).toBe("RIVER");
  });

  it("6. reports COMPLETE once all nine cards are read", () => {
    tracker.ingest(dealTo("complete"));
    expect(tracker.getState().phase).toBe("COMPLETE");
  });

  it("emits every phase to a subscribed listener, in the correct order", () => {
    const seen: string[] = [];
    tracker.onStateChange((state) => seen.push(state.phase));
    for (const stage of ["empty", "player", "flop", "turn", "river", "complete"] as const) {
      tracker.ingest(dealTo(stage));
    }
    // Collapse consecutive duplicates: COMPLETE fires a second, phase-
    // unchanged emission internally (the "pending" submission status), and
    // the exact emission COUNT is an implementation detail, not the
    // contract - the ORDER of distinct phases is what must be correct.
    const collapsed = seen.filter((phase, i) => i === 0 || phase !== seen[i - 1]);
    expect(collapsed).toEqual(["WAITING", "PLAYER_CARDS", "FLOP", "TURN", "RIVER", "COMPLETE"]);
  });
});

describe("TrackerOrchestrator - hand completion and dedupe (items 7-10)", () => {
  let api: FakeApiClient;
  let tracker: TrackerOrchestrator;

  beforeEach(() => {
    api = new FakeApiClient();
    tracker = new TrackerOrchestrator({ apiClient: api });
  });

  it("7. COMPLETE creates exactly one HandRecord submission with the expected fingerprint", async () => {
    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls).toHaveLength(1);
    expect(api.submitCalls[0].hand_fingerprint).toBe(EXPECTED_FINGERPRINT);
    expect(api.submitCalls[0].winner).toBe("Dealer");
  });

  it("8. re-observing the same COMPLETE state does not POST twice", async () => {
    tracker.ingest(dealTo("complete"));
    tracker.ingest(dealTo("complete"));
    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls).toHaveLength(1);
  });

  it("9. the same fingerprint is used for the record and the API payload", async () => {
    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls[0].hand_fingerprint).toBe(EXPECTED_FINGERPRINT);
    expect(tracker.getState().lastHand).toMatchObject({ status: "saved", fingerprint: EXPECTED_FINGERPRINT });
  });

  it("10. a new round (New Round -> a different hand) allows a new hand to be submitted", async () => {
    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls).toHaveLength(1);

    // New round: table clears, then a different hand is dealt.
    tracker.ingest(readingFor({}));
    const otherHand: Record<CardSlot, string> = {
      player_1: "AS", player_2: "AH",
      flop_1: "2D", flop_2: "5H", flop_3: "9C",
      turn: "KD", river: "3S",
      dealer_1: "7C", dealer_2: "8C",
    };
    tracker.ingest({
      seen: otherHand,
      reads: Object.fromEntries(
        CARD_SLOTS.map((slot) => [slot, { present: true, card: otherHand[slot], confidence: 1, confident: true }]),
      ) as Record<CardSlot, CardRead>,
    });
    await flush();

    expect(api.submitCalls).toHaveLength(2);
    expect(api.submitCalls[1].hand_fingerprint).not.toBe(EXPECTED_FINGERPRINT);
    expect(tracker.getState().roundId).toBeGreaterThan(0);
  });

  it("10b. regression: replaying the EXACT SAME hand after New Round shows Duplicate, not a stale Saved status", async () => {
    // Reproduces the Phase 12 field report: first submission saves with an
    // id; New Round; the operator deliberately deals the identical fixture
    // again (same fingerprint). No second network call should fire (that's
    // client-side dedupe doing its job), but the side panel must not keep
    // showing the first submission's "Saved (#N)" as if it described this
    // new attempt - it must show "duplicate" instead.
    api.submitResult = { status: "created", id: 1320, handFingerprint: EXPECTED_FINGERPRINT };

    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls).toHaveLength(1);
    expect(tracker.getState().lastHand).toMatchObject({ status: "saved", id: 1320 });

    // New round: table clears, then the SAME hand is dealt again.
    tracker.ingest(readingFor({}));
    tracker.ingest(dealTo("complete"));
    await flush();

    // No redundant POST - client-side dedupe still prevents it.
    expect(api.submitCalls).toHaveLength(1);
    // But lastHand must reflect THIS attempt, not silently keep the old one.
    expect(tracker.getState().lastHand).toEqual({ status: "duplicate", fingerprint: EXPECTED_FINGERPRINT });
  });
});

describe("TrackerOrchestrator - scenario decision (Phase 13)", () => {
  let api: FakeApiClient;
  let tracker: TrackerOrchestrator;

  beforeEach(() => {
    api = new FakeApiClient();
    tracker = new TrackerOrchestrator({ apiClient: api });
  });

  it("is null before all 5 decision cards (2 player + 3 flop) are known", () => {
    tracker.ingest(dealTo("player")); // player cards only, no flop yet
    expect(tracker.getState().scenarioDecision).toBeNull();
  });

  it("decides DON'T_PLAY once the flop is dealt for a hand matching no scenario", () => {
    // FULL_HAND's player (8S/9C) + flop (2D/QH/3D): no pair, no A/K/Q, no straight.
    tracker.ingest(dealTo("flop"));
    const decision = tracker.getState().scenarioDecision;
    expect(decision).not.toBeNull();
    expect(decision?.decision).toBe("DON'T_PLAY");
  });

  it("decides PLAY once the flop is dealt for a hand matching a scenario", () => {
    const playHand: Record<CardSlot, string> = {
      player_1: "AS", player_2: "AH", // pocket aces: PLAYER_PAIR and HIGH_CARD_AKQ both match
      flop_1: "2D", flop_2: "5H", flop_3: "9C",
      turn: "KD", river: "3S",
      dealer_1: "7C", dealer_2: "8C",
    };
    tracker.ingest({
      seen: playHand,
      reads: Object.fromEntries(
        CARD_SLOTS.map((slot) => [slot, { present: true, card: playHand[slot], confidence: 1, confident: true }]),
      ) as Record<CardSlot, CardRead>,
    });
    const decision = tracker.getState().scenarioDecision;
    expect(decision).not.toBeNull();
    expect(decision?.decision).toBe("PLAY");
  });

  it("resets to null when the cards are cleared for a new round", () => {
    tracker.ingest(dealTo("flop"));
    expect(tracker.getState().scenarioDecision).not.toBeNull();

    tracker.ingest(readingFor({})); // New Round: table clears
    expect(tracker.getState().scenarioDecision).toBeNull();
  });

  it("a repeated-card conflict among the 5 decision slots does not crash and leaves the decision null", () => {
    const conflicting: Partial<Record<CardSlot, string>> = {
      player_1: "8S",
      player_2: "9C",
      flop_1: "8S", // same card as player_1 - detectPlayerDecision's checkCards throws for this
      flop_2: "QH",
      flop_3: "3D",
    };
    expect(() => tracker.ingest(readingFor(conflicting))).not.toThrow();
    expect(tracker.getState().scenarioDecision).toBeNull();
  });
});

describe("TrackerOrchestrator - pre-round history (Phase 14)", () => {
  let api: FakeApiClient;
  let tracker: TrackerOrchestrator;

  beforeEach(() => {
    api = new FakeApiClient();
    tracker = new TrackerOrchestrator({ apiClient: api });
  });

  // Pocket aces vs. a dealer who never pairs - always a clean Player win.
  // `river` is varied across calls to produce distinct fingerprints (a
  // client-side-dedupe-blocked replay of the SAME hand would never reach
  // submit() at all - Phase 12 - so distinct hands are required to actually
  // exercise repeated submit() calls here).
  function playerWinHand(river: string): Record<CardSlot, string> {
    return {
      player_1: "AS", player_2: "AH",
      flop_1: "2D", flop_2: "4H", flop_3: "6C",
      turn: "9S", river,
      dealer_1: "7D", dealer_2: "8H",
    };
  }

  function ingestComplete(cards: Record<CardSlot, string>): void {
    tracker.ingest({
      seen: cards,
      reads: Object.fromEntries(
        CARD_SLOTS.map((slot) => [slot, { present: true, card: cards[slot], confidence: 1, confident: true }]),
      ) as Record<CardSlot, CardRead>,
    });
  }

  it("is null/null before any hand has completed (default behavior, no history)", () => {
    tracker.ingest(dealTo("flop")); // mid-hand, nothing completed yet
    expect(tracker.getState().preroundAction).toBeNull();
    expect(tracker.getState().preroundReason).toBeNull();
    expect(tracker.getHistory()).toEqual([]);
  });

  it("dealer won the previous round -> skip", async () => {
    api.submitResult = { status: "created", id: 1, handFingerprint: EXPECTED_FINGERPRINT };
    tracker.ingest(dealTo("complete")); // FULL_HAND: dealer wins (Two Pair beats Pair)
    await flush();

    expect(tracker.getState().preroundAction).toBe("skip");
    expect(tracker.getState().preroundReason).toBe("If the dealer won the last round, skip this one");
  });

  it("player won the previous round (streak of 1) -> ante, via the plain previous-winner rule", async () => {
    api.submitResult = () => ({ status: "created", id: 2, handFingerprint: `p-${Math.random()}` });
    ingestComplete(playerWinHand("3D"));
    await flush();

    expect(tracker.getState().preroundAction).toBe("ante");
    expect(tracker.getState().preroundReason).toBe("If the player won the last round, play");
  });

  it("two consecutive player wins -> ante via the streak rule specifically, not the plain previous-winner rule", async () => {
    api.submitResult = () => ({ status: "created", id: 3, handFingerprint: `p-${Math.random()}` });
    ingestComplete(playerWinHand("3D"));
    await flush();
    tracker.ingest(readingFor({})); // New Round - clears CardMemory's vote tally before the next hand
    ingestComplete(playerWinHand("3C"));
    await flush();

    expect(tracker.getState().preroundAction).toBe("ante");
    // Rule order: streak>=2 is checked BEFORE the plain previous-winner
    // rule, so its name (not rule 3's) is the one that must appear here.
    expect(tracker.getState().preroundReason).toBe("If the player won the last 2 rounds, increase bet and play");
  });

  it("history is capped at 10 entries, oldest evicted first", async () => {
    api.submitResult = () => ({ status: "created", id: 4, handFingerprint: `p-${Math.random()}` });
    const rivers = ["3D", "3C", "5D", "5C", "10D", "10C", "JD", "JC", "QD", "QC", "KD"];
    expect(rivers).toHaveLength(11); // one more than HISTORY_ROUNDS

    for (const river of rivers) {
      tracker.ingest(readingFor({})); // New Round - clears CardMemory's vote tally before each hand
      ingestComplete(playerWinHand(river));
      await flush();
    }

    expect(tracker.getHistory()).toHaveLength(10);
    // Most-recent-first: the 11th (last submitted, river KD) is at index 0;
    // the very first submission (river 3D) was evicted entirely.
    expect(tracker.getHistory()[0]).toMatchObject({ winner: "Player" });
  });

  it("a duplicate API result does not enter history", async () => {
    api.submitResult = { status: "duplicate", handFingerprint: EXPECTED_FINGERPRINT };
    tracker.ingest(dealTo("complete"));
    await flush();

    expect(tracker.getState().lastHand).toEqual({ status: "duplicate", fingerprint: EXPECTED_FINGERPRINT });
    expect(tracker.getHistory()).toEqual([]);
    expect(tracker.getState().preroundAction).toBeNull();
  });

  it("a failed submission does not enter history", async () => {
    api.submitError = new Error("network down");
    tracker.ingest(dealTo("complete"));
    await flush();

    expect(tracker.getState().lastHand).toMatchObject({ status: "error" });
    expect(tracker.getHistory()).toEqual([]);
    expect(tracker.getState().preroundAction).toBeNull();
  });
});

// Fake HistoryStore double for Phase 15: tracks every save() call and can
// optionally defer load()'s resolution under test control, to exercise the
// hydration-race path (requirement 8/J) deterministically.
// Genuinely stateful (Phase 19 correction - see tracker.ts's
// createInMemoryOnlyHistoryStore() for why this matters now): save()
// updates what subsequent load() calls return, exactly like real
// chrome.storage.local (and unlike this class's pre-Phase-19 version,
// which always returned its constructor argument forever, regardless of
// any save() call - harmless before appendToHistory() started trusting
// load()'s result as authoritative, actively wrong afterward).
//
// Only the FIRST load() call is ever gated when constructed with
// { deferred: true } - matching the real scenario under test (hydrate()'s
// one-time initial read is slow), not "every read from this store is slow
// forever."
class FakeHistoryStore implements HistoryStore {
  saveCalls: PreroundHistoryEntry[][] = [];
  private current: PreroundHistoryEntry[];
  private readonly firstLoadGate: Promise<void> | null;
  private releaseFirstLoad: (() => void) | null = null;
  private firstLoadConsumed = false;

  constructor(initial: PreroundHistoryEntry[] = [], options: { deferred?: boolean } = {}) {
    this.current = initial;
    this.firstLoadGate = options.deferred ? new Promise((resolve) => (this.releaseFirstLoad = resolve)) : null;
  }

  async load(): Promise<PreroundHistoryEntry[]> {
    if (this.firstLoadGate && !this.firstLoadConsumed) {
      this.firstLoadConsumed = true;
      await this.firstLoadGate;
    }
    return this.current;
  }

  async save(history: readonly PreroundHistoryEntry[]): Promise<void> {
    this.current = [...history];
    this.saveCalls.push([...history]);
  }

  /** Only valid when constructed with { deferred: true }. Sets what the delayed first load() discovers, then releases it. */
  resolveDeferredLoad(value: PreroundHistoryEntry[]): void {
    this.current = value;
    this.releaseFirstLoad?.();
  }
}

describe("TrackerOrchestrator - persisted pre-round history (Phase 15)", () => {
  let api: FakeApiClient;

  beforeEach(() => {
    api = new FakeApiClient();
  });

  // Pocket aces vs. a dealer who can never catch up, for ANY river value:
  // the fixed ranks (2, 7, J, K on the board; 3, 9 for the dealer) have no
  // run longer than 2 consecutive (2,3), so a single added river card can
  // never complete a 5-card straight for the dealer, and no suit reaches
  // more than 3 cards even with a same-suit river, so no flush either - the
  // dealer's best possible hand from any river is one pair, always below
  // the player's pair of aces. (Distinct fixture from the Phase 14 block's
  // playerWinHand, whose river variants turned out NOT to be safe this way
  // - see this function's history for the incident that motivated re-
  // deriving it carefully instead of reusing that one.)
  function playerWinHand(river: string): Record<CardSlot, string> {
    return {
      player_1: "AS", player_2: "AH",
      flop_1: "2C", flop_2: "7D", flop_3: "JS",
      turn: "KC", river,
      dealer_1: "3D", dealer_2: "9C",
    };
  }

  function ingestComplete(tracker: TrackerOrchestrator, cards: Record<CardSlot, string>): void {
    tracker.ingest({
      seen: cards,
      reads: Object.fromEntries(
        CARD_SLOTS.map((slot) => [slot, { present: true, card: cards[slot], confidence: 1, confident: true }]),
      ) as Record<CardSlot, CardRead>,
    });
  }

  it("A. empty storage hydrates to empty history", async () => {
    const store = new FakeHistoryStore([]);
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    expect(tracker.getHistory()).toEqual([]);
    expect(tracker.getState().preroundAction).toBeNull();
    expect(tracker.getState().preroundReason).toBeNull();
  });

  it("B. existing persisted history hydrates correctly", async () => {
    const persisted: PreroundHistoryEntry[] = [
      { winner: "Player", playerHand: "Pair", dealerHand: "High Card" },
    ];
    const store = new FakeHistoryStore(persisted);
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    expect(tracker.getHistory()).toEqual(persisted);
    expect(tracker.getState().preroundAction).toBe("ante");
    expect(tracker.getState().preroundReason).toBe("If the player won the last round, play");
  });

  it("C. history remains capped at 10 after hydrating a full 10 and then creating one more", async () => {
    const tenDealerWins: PreroundHistoryEntry[] = Array.from({ length: 10 }, () => ({
      winner: "Dealer",
      playerHand: "High Card",
      dealerHand: "Pair",
    }));
    const store = new FakeHistoryStore(tenDealerWins);
    api.submitResult = () => ({ status: "created", id: 1, handFingerprint: `c-${Math.random()}` });
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush(); // hydration completes with 10 entries already

    ingestComplete(tracker, playerWinHand("4D"));
    await flush();

    expect(tracker.getHistory()).toHaveLength(10);
    expect(tracker.getHistory()[0]).toMatchObject({ winner: "Player" }); // newest first, oldest dealer-win evicted
  });

  it("D. a created hand is persisted via historyStore.save()", async () => {
    const store = new FakeHistoryStore([]);
    api.submitResult = { status: "created", id: 1, handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush(); // hydration completes first (empty)

    tracker.ingest(dealTo("complete")); // FULL_HAND: dealer wins
    await flush();

    expect(store.saveCalls.at(-1)).toEqual([{ winner: "Dealer", playerHand: "Pair", dealerHand: "Two Pair" }]);
  });

  it("E. a duplicate API result is not persisted as a new history entry", async () => {
    const store = new FakeHistoryStore([]);
    api.submitResult = { status: "duplicate", handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    const savesBefore = store.saveCalls.length;
    tracker.ingest(dealTo("complete"));
    await flush();

    expect(tracker.getHistory()).toEqual([]);
    expect(store.saveCalls.length).toBe(savesBefore); // no additional save() call
  });

  it("F. a failed submission is not persisted", async () => {
    const store = new FakeHistoryStore([]);
    api.submitError = new Error("network down");
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    const savesBefore = store.saveCalls.length;
    tracker.ingest(dealTo("complete"));
    await flush();

    expect(tracker.getHistory()).toEqual([]);
    expect(store.saveCalls.length).toBe(savesBefore);
  });

  it("G. New Round does not clear persisted history", async () => {
    const store = new FakeHistoryStore([]);
    api.submitResult = { status: "created", id: 1, handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    tracker.ingest(dealTo("complete"));
    await flush();
    expect(tracker.getHistory()).toHaveLength(1);

    tracker.ingest(readingFor({})); // New Round - clears CardMemory only

    expect(tracker.getHistory()).toHaveLength(1); // untouched
    expect(tracker.getState().preroundAction).toBe("skip"); // still reflects the prior dealer win
  });

  it("H. a hydrated previous Player Win produces ANTE", async () => {
    const store = new FakeHistoryStore([{ winner: "Player", playerHand: "Two Pair", dealerHand: "Pair" }]);
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    expect(tracker.getState().preroundAction).toBe("ante");
  });

  it("I. a hydrated previous Dealer Win produces SKIP", async () => {
    const store = new FakeHistoryStore([{ winner: "Dealer", playerHand: "Pair", dealerHand: "Two Pair" }]);
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    expect(tracker.getState().preroundAction).toBe("skip");
  });

  it("J. a hydration race does not lose a newly-created hand", async () => {
    const store = new FakeHistoryStore([], { deferred: true }); // load() will not resolve until told to
    api.submitResult = { status: "created", id: 1, handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    // Hydration is deliberately still pending here.

    tracker.ingest(dealTo("complete")); // completes and is appended to history BEFORE hydrate() resolves
    await flush();

    expect(tracker.getHistory()).toEqual([{ winner: "Dealer", playerHand: "Pair", dealerHand: "Two Pair" }]);
    expect(tracker.getState().preroundAction).toBe("skip"); // already correct even though hydration hasn't finished

    // Now hydration resolves with an OLDER, already-persisted entry.
    store.resolveDeferredLoad([{ winner: "Player", playerHand: "High Card", dealerHand: "High Card" }]);
    await flush();

    // The locally-created entry (newer) must survive, placed BEFORE the
    // older persisted one, not lost or overwritten by it.
    expect(tracker.getHistory()).toEqual([
      { winner: "Dealer", playerHand: "Pair", dealerHand: "Two Pair" },
      { winner: "Player", playerHand: "High Card", dealerHand: "High Card" },
    ]);
  });

  it("K. Phase 12 dedupe still works with a historyStore configured", async () => {
    const store = new FakeHistoryStore([]);
    api.submitResult = { status: "created", id: 1, handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    tracker.ingest(dealTo("complete"));
    await flush();
    expect(tracker.getState().lastHand).toMatchObject({ status: "saved", id: 1 });

    tracker.ingest(readingFor({})); // New Round
    tracker.ingest(dealTo("complete")); // exact same hand replayed
    await flush();

    expect(tracker.getState().lastHand).toEqual({ status: "duplicate", fingerprint: EXPECTED_FINGERPRINT });
    expect(tracker.getHistory()).toHaveLength(1); // the replay did not add a second entry
  });

  it("L. Phase 14 streak behavior still works with a historyStore configured", async () => {
    const store = new FakeHistoryStore([]);
    api.submitResult = () => ({ status: "created", id: 1, handFingerprint: `l-${Math.random()}` });
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: store });
    await flush();

    ingestComplete(tracker, playerWinHand("3C"));
    await flush();
    tracker.ingest(readingFor({}));
    ingestComplete(tracker, playerWinHand("4D"));
    await flush();

    expect(tracker.getState().preroundAction).toBe("ante");
    expect(tracker.getState().preroundReason).toBe("If the player won the last 2 rounds, increase bet and play");
  });
});

describe("TrackerOrchestrator - API success/failure/retry (items 11-13)", () => {
  it("11. API success updates apiStatus and lastHand to saved", async () => {
    const api = new FakeApiClient();
    api.submitResult = { status: "created", id: 42, handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api });

    tracker.ingest(dealTo("complete"));
    await flush();

    expect(tracker.getState().apiStatus).toBe("connected");
    expect(tracker.getState().lastHand).toEqual({ status: "saved", fingerprint: EXPECTED_FINGERPRINT, id: 42 });
  });

  it("12. API failure updates apiStatus and lastHand to error, without throwing", async () => {
    const api = new FakeApiClient();
    api.submitError = new Error("network down");
    const tracker = new TrackerOrchestrator({ apiClient: api });

    expect(() => tracker.ingest(dealTo("complete"))).not.toThrow();
    await flush();

    expect(tracker.getState().apiStatus).toBe("disconnected");
    expect(tracker.getState().lastHand.status).toBe("error");
  });

  it("13. retry() re-submits the failed hand exactly once, and does not duplicate a later success", async () => {
    const api = new FakeApiClient();
    api.submitError = new Error("network down");
    const tracker = new TrackerOrchestrator({ apiClient: api });

    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls).toHaveLength(1);
    expect(tracker.getState().lastHand.status).toBe("error");

    // Fix the "network" and retry.
    api.submitError = null;
    api.submitResult = { status: "created", id: 7, handFingerprint: EXPECTED_FINGERPRINT };
    await tracker.retry();

    expect(api.submitCalls).toHaveLength(2); // exactly one retry POST, not zero and not many
    expect(tracker.getState().lastHand).toEqual({ status: "saved", fingerprint: EXPECTED_FINGERPRINT, id: 7 });

    // A further retry with nothing pending must not POST again.
    await tracker.retry();
    expect(api.submitCalls).toHaveLength(2);
  });

  it("13b. after a successful retry, re-observing the same COMPLETE state does not re-submit", async () => {
    const api = new FakeApiClient();
    api.submitError = new Error("network down");
    const tracker = new TrackerOrchestrator({ apiClient: api });

    tracker.ingest(dealTo("complete"));
    await flush();

    api.submitError = null;
    api.submitResult = { status: "created", id: 9, handFingerprint: EXPECTED_FINGERPRINT };
    await tracker.retry();
    expect(api.submitCalls).toHaveLength(2);

    // The demo page still shows the same completed hand on the next poll.
    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls).toHaveLength(2); // still 2 - not re-submitted
  });
});

describe("TrackerOrchestrator - malformed/incomplete state (item 14)", () => {
  it("does not submit while any card is still missing", async () => {
    const api = new FakeApiClient();
    const tracker = new TrackerOrchestrator({ apiClient: api });

    tracker.ingest(dealTo("river")); // dealer cards still missing
    await flush();

    expect(api.submitCalls).toHaveLength(0);
  });

  it("does not submit when the same card is read into two slots, even at COMPLETE", async () => {
    const api = new FakeApiClient();
    const tracker = new TrackerOrchestrator({ apiClient: api });

    const clash: Record<CardSlot, string> = { ...FULL_HAND, dealer_1: FULL_HAND.player_1 }; // 8S in two places
    tracker.ingest({
      seen: clash,
      reads: Object.fromEntries(
        CARD_SLOTS.map((slot) => [slot, { present: true, card: clash[slot], confidence: 1, confident: true }]),
      ) as Record<CardSlot, CardRead>,
    });
    await flush();

    expect(api.submitCalls).toHaveLength(0);
  });
});

describe("TrackerOrchestrator - demo adapter compatibility (item 15)", () => {
  it("accepts a real DemoAdapter reading shape end to end", async () => {
    // Mirrors exactly what src/adapters/demo/demoAdapter.ts's read() returns
    // for a ground-truth page (see its own tests) - present/card/confidence
    // /confident only, no rankMargin/suitMargin.
    const api = new FakeApiClient();
    const tracker = new TrackerOrchestrator({ apiClient: api });

    const reading: AdapterReading = dealTo("complete");
    for (const slot of CARD_SLOTS) {
      expect(reading.reads[slot]).not.toHaveProperty("rankMargin");
      expect(reading.reads[slot]).not.toHaveProperty("suitMargin");
    }

    tracker.ingest(reading);
    await flush();
    expect(api.submitCalls).toHaveLength(1);
  });
});

describe("TrackerOrchestrator - checkApi", () => {
  it("reflects a successful health check as connected", async () => {
    const api = new FakeApiClient();
    api.healthResult = { ok: true, message: "PostgreSQL connected" };
    const tracker = new TrackerOrchestrator({ apiClient: api });

    await tracker.checkApi();
    expect(tracker.getState().apiStatus).toBe("connected");
  });

  it("reflects a health-check exception as disconnected", async () => {
    const api = new FakeApiClient();
    api.checkHealth = vi.fn().mockRejectedValue(new Error("offline"));
    const tracker = new TrackerOrchestrator({ apiClient: api });

    await tracker.checkApi();
    expect(tracker.getState().apiStatus).toBe("disconnected");
  });
});

// End-to-end integration for Phase 17 (items B/E): the REAL createApiClient
// (not the hand-rolled FakeApiClient used everywhere else in this file),
// with only global fetch mocked, wired into a REAL TrackerOrchestrator -
// proving the actual timeout wiring flows all the way through the actual
// production error/retry path, not just that tracker.ts's catch block
// handles rejections in general (already covered separately, above).
describe("TrackerOrchestrator - submitHand timeout integration (Phase 17, items B/E)", () => {
  let originalFetch: typeof fetch;
  // A longer wait than the tiny submitTimeoutMs used below, so the abort's
  // rejection has definitely propagated through submit()'s catch by the
  // time assertions run - flush()'s own setTimeout(resolve, 0) is not
  // reliably ordered after a setTimeout(fn, N>0) firing elsewhere.
  function flushPastTimeout(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 50));
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("B. a timed-out submission reaches the existing error/retry state: pendingRetry populated, lastHand.status 'error', apiStatus 'disconnected', Retry available", async () => {
    globalThis.fetch = vi.fn((_url, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    }) as unknown as typeof fetch;

    const api = createApiClient("http://fake-api", { submitTimeoutMs: 5 });
    const tracker = new TrackerOrchestrator({ apiClient: api });

    tracker.ingest(dealTo("complete"));
    await flushPastTimeout();

    const state = tracker.getState();
    expect(state.apiStatus).toBe("disconnected");
    expect(state.lastHand.status).toBe("error");
    expect(state.lastHand).toMatchObject({ message: expect.stringContaining("timed out after 5ms") });
    // "Retry available" (App.tsx renders the button whenever lastHand.status
    // === "error") is exactly this condition - already asserted above.
  });

  it("E. retry() after a timeout can successfully submit the same hand", async () => {
    let callCount = 0;
    globalThis.fetch = vi.fn((_url, init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        // First attempt: times out, same as item B.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }
      // Retry: succeeds.
      return Promise.resolve(
        new Response(JSON.stringify({ status: "created", id: 7, hand_fingerprint: EXPECTED_FINGERPRINT }), {
          status: 200,
        }),
      );
    }) as unknown as typeof fetch;

    const api = createApiClient("http://fake-api", { submitTimeoutMs: 5 });
    const tracker = new TrackerOrchestrator({ apiClient: api });

    tracker.ingest(dealTo("complete"));
    await flushPastTimeout();
    expect(tracker.getState().lastHand.status).toBe("error");

    await tracker.retry();

    expect(tracker.getState().lastHand).toEqual({
      status: "saved",
      fingerprint: EXPECTED_FINGERPRINT,
      id: 7,
    });
    expect(tracker.getState().apiStatus).toBe("connected");
    expect(callCount).toBe(2); // exactly one timeout attempt, one successful retry - no second retry mechanism invented
  });
});

// A second, distinct hand fixture for the two-tab tests below - dealer wins
// with FULL_HAND (Two Pair beats Pair, fingerprint EXPECTED_FINGERPRINT);
// this one is a clean Player win, giving two independently-valid, safely
// distinct fingerprints without inventing new card sets from scratch.
const OTHER_HAND: Record<CardSlot, string> = {
  player_1: "AS", player_2: "AH",
  flop_1: "2D", flop_2: "5H", flop_3: "9C",
  turn: "KD", river: "3S",
  dealer_1: "7C", dealer_2: "8C",
};
const OTHER_FINGERPRINT = "AS-AH-2D-5H-9C-KD-3S-7C-8C";

function ingestFullHandCards(tracker: TrackerOrchestrator, cards: Record<CardSlot, string>): void {
  tracker.ingest({
    seen: cards,
    reads: Object.fromEntries(
      CARD_SLOTS.map((slot) => [slot, { present: true, card: cards[slot], confidence: 1, confident: true }]),
    ) as Record<CardSlot, CardRead>,
  });
}

describe("TrackerOrchestrator - cross-tab history consistency (Phase 19)", () => {
  // Two independent TrackerOrchestrators (simulating two browser tabs)
  // sharing ONE FakeHistoryStore (simulating the one shared
  // chrome.storage.local key) - the exact setup the Phase 18 report's race
  // depends on. Each tab gets its OWN FakeApiClient (their submissions are
  // otherwise unrelated), but both point at the SAME historyStore instance,
  // matching serviceWorker.ts's real wiring (one createChromeHistoryStore()
  // instance shared across every TabSessionRegistry.getOrCreate() call).

  it("1-7. Tab B completing a hand with stale local history does not overwrite Tab A's newly-created entry", async () => {
    const seedEntry: PreroundHistoryEntry = { winner: "Tie", playerHand: "Straight", dealerHand: "Straight" };
    const store = new FakeHistoryStore([seedEntry]); // "Z" in the Phase 18 report's example

    const apiA = new FakeApiClient();
    const apiB = new FakeApiClient();
    const tabA = new TrackerOrchestrator({ apiClient: apiA, historyStore: store });
    const tabB = new TrackerOrchestrator({ apiClient: apiB, historyStore: store });
    await flush(); // both tabs hydrate from the same seed: this.history = [seedEntry] in BOTH

    // Tab A completes hand C (dealer wins - FULL_HAND).
    apiA.submitResult = { status: "created", id: 1, handFingerprint: EXPECTED_FINGERPRINT };
    tabA.ingest(dealTo("complete"));
    await flush();

    // Tab B completes hand D (player wins - OTHER_HAND) using its OWN
    // local history, which is still just [seedEntry] - it never learned
    // about Tab A's hand C.
    apiB.submitResult = { status: "created", id: 2, handFingerprint: OTHER_FINGERPRINT };
    ingestFullHandCards(tabB, OTHER_HAND);
    await flush();

    // 6/7. The SHARED store (what a fresh hydration or the OTHER tab would
    // see) must contain BOTH C and D, newest-first, not just D with C lost.
    const persisted = store.saveCalls.at(-1);
    expect(persisted).toEqual([
      { winner: "Player", playerHand: "Pair", dealerHand: "High Card" }, // D (Tab B's hand)
      { winner: "Dealer", playerHand: "Pair", dealerHand: "Two Pair" }, // C (Tab A's hand) - NOT lost
      seedEntry, // Z
    ]);
    // Tab B's own live view reflects the same correct, merged result.
    expect(tabB.getHistory()).toEqual(persisted);
  });

  it("8. the 10-entry cap still holds correctly under interleaved two-tab writes", async () => {
    const store = new FakeHistoryStore([]);
    const apiA = new FakeApiClient();
    const apiB = new FakeApiClient();
    const tabA = new TrackerOrchestrator({ apiClient: apiA, historyStore: store });
    const tabB = new TrackerOrchestrator({ apiClient: apiB, historyStore: store });
    await flush();

    // 11 hands total, alternating tabs, each with a distinct fingerprint -
    // reuses the same safe river-varying pattern as the existing Phase 14
    // cap test, split across two orchestrators instead of one.
    function playerWinHand(river: string): Record<CardSlot, string> {
      return {
        player_1: "AS", player_2: "AH",
        flop_1: "2C", flop_2: "7D", flop_3: "JS",
        turn: "KC", river,
        dealer_1: "3D", dealer_2: "9C",
      };
    }
    const rivers = ["3C", "4D", "5D", "5C", "6D", "6S", "8D", "10D", "10C", "QD", "QC"];
    expect(rivers).toHaveLength(11);

    // Sequential, each awaited to completion before the next starts -
    // matching what's actually possible in real usage (one human can only
    // complete one hand, in one tab, at a time; even "interleaved across
    // two tabs" means A-then-B-then-A, not eleven truly simultaneous
    // completions). Firing all eleven synchronously first would create a
    // worse-than-realistic pile-up of overlapping appendToHistory() calls
    // all reading the same stale snapshot before any of them saved -
    // exactly the residual risk the Phase 18 report already disclosed for
    // Approach #2, not the ordinary interleaving this test means to cover.
    for (const [i, river] of rivers.entries()) {
      const tab = i % 2 === 0 ? tabA : tabB;
      const api = i % 2 === 0 ? apiA : apiB;
      api.submitResult = { status: "created", id: i, handFingerprint: `cap-${river}` };
      tab.ingest(readingFor({})); // New Round - clears THIS tab's own CardMemory vote tally before its next hand
      ingestFullHandCards(tab, playerWinHand(river));
      await flush();
    }

    const persisted = store.saveCalls.at(-1);
    expect(persisted).toHaveLength(10); // capped, not 11 - the oldest (first-submitted) entry was evicted
    // Every surviving entry is a genuine, uncorrupted Player win (pocket
    // aces beat the dealer regardless of which river landed - see
    // playerWinHand's own safety reasoning) - not asserting the dealer's
    // exact hand-type string, since it legitimately varies by river
    // (e.g. river "3C" pairs the dealer's own 3D; the others don't).
    expect(persisted?.every((entry) => entry.winner === "Player" && entry.playerHand === "Pair")).toBe(true);
  });

  it("9. no duplicate history entry is created when both tabs independently complete the SAME hand", async () => {
    // A single FakeApiClient shared by both tabs, modelling Railway's own
    // fingerprint uniqueness (ON CONFLICT DO NOTHING) rather than each
    // tab's independent, session-local FingerprintDedupe - this is exactly
    // the realistic scenario (two tabs open to the same practice fixture)
    // where each tab's OWN dedupe can't help, since neither knows about
    // the other's submission.
    class SharedBackendFakeApiClient implements ApiClient {
      private readonly created = new Set<string>();
      submitCalls: ApiHandPayload[] = [];
      async checkHealth(): Promise<HealthCheckResult> {
        return { ok: true, message: "ok" };
      }
      async submitHand(payload: ApiHandPayload): Promise<SubmitHandResult> {
        this.submitCalls.push(payload);
        if (this.created.has(payload.hand_fingerprint)) {
          return { status: "duplicate", handFingerprint: payload.hand_fingerprint };
        }
        this.created.add(payload.hand_fingerprint);
        return { status: "created", id: this.submitCalls.length, handFingerprint: payload.hand_fingerprint };
      }
    }

    const store = new FakeHistoryStore([]);
    const sharedApi = new SharedBackendFakeApiClient();
    const tabA = new TrackerOrchestrator({ apiClient: sharedApi, historyStore: store });
    const tabB = new TrackerOrchestrator({ apiClient: sharedApi, historyStore: store });
    await flush();

    // Both tabs deal and complete the EXACT same fixture (same fingerprint).
    tabA.ingest(dealTo("complete"));
    await flush();
    ingestFullHandCards(tabB, {
      player_1: "8S", player_2: "9C",
      flop_1: "2D", flop_2: "QH", flop_3: "3D",
      turn: "3H", river: "6S",
      dealer_1: "8D", dealer_2: "QD",
    }); // identical to FULL_HAND / EXPECTED_FINGERPRINT
    await flush();

    expect(sharedApi.submitCalls).toHaveLength(2); // both tabs tried
    expect(tabA.getState().lastHand).toMatchObject({ status: "saved" });
    expect(tabB.getState().lastHand).toEqual({ status: "duplicate", fingerprint: EXPECTED_FINGERPRINT });

    // Exactly ONE history entry for this hand - not two.
    const persisted = store.saveCalls.at(-1);
    expect(persisted).toEqual([{ winner: "Dealer", playerHand: "Pair", dealerHand: "Two Pair" }]);
  });
});

describe("TrackerOrchestrator - history persistence failure is isolated from a successful submission (Phase 21)", () => {
  // Deliberately NOT reusing the shared FakeHistoryStore class - these two
  // tests need a store whose load()/save() actively reject, which is a
  // one-off concern specific to this describe block rather than a general
  // capability every other FakeHistoryStore-using test should carry.

  it("Test 1: a history save() failure does not affect an already-successful submission", async () => {
    // First save() call is hydrate()'s own (fire-and-forget, unawaited,
    // with no error handling of its own - a separate, pre-existing gap
    // noted in the Phase 20 report as B1, out of this phase's scope to
    // fix). Letting THAT one succeed keeps this test focused purely on
    // appendToHistory()'s save() failing, without also tripping an
    // unrelated unhandled-rejection warning from hydrate()'s own call.
    let saveCalls = 0;
    const throwingStore: HistoryStore = {
      async load() {
        return [];
      },
      async save(): Promise<void> {
        saveCalls += 1;
        if (saveCalls === 1) return;
        throw new Error("storage quota exceeded");
      },
    };
    const api = new FakeApiClient();
    api.submitResult = { status: "created", id: 55, handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: throwingStore });
    await flush(); // hydration (load() succeeds - only save() throws)

    tracker.ingest(dealTo("complete"));
    await flush();

    const state = tracker.getState();
    expect(state.lastHand).toEqual({ status: "saved", fingerprint: EXPECTED_FINGERPRINT, id: 55 });
    expect(state.apiStatus).toBe("connected");

    // "pendingRetry === null": retry() must be a no-op (no new API call) -
    // if pendingRetry had incorrectly been set, retry() would re-submit.
    const callsBeforeRetry = api.submitCalls.length;
    await tracker.retry();
    expect(api.submitCalls).toHaveLength(callsBeforeRetry);

    // "dedupe still considers the fingerprint submitted": replaying the
    // identical hand must show Duplicate (client-side dedupe), not attempt
    // a second real API call.
    tracker.ingest(readingFor({}));
    tracker.ingest(dealTo("complete"));
    await flush();
    expect(api.submitCalls).toHaveLength(callsBeforeRetry); // still no second API call
    expect(tracker.getState().lastHand).toEqual({ status: "duplicate", fingerprint: EXPECTED_FINGERPRINT });
  });

  it("Test 2: a history load() failure inside appendToHistory (after successful hydration) does not affect an already-successful submission", async () => {
    // First load() call is hydrate()'s own initial read (must succeed, so
    // this.hydrated becomes true and appendToHistory() takes the
    // read-before-write branch that actually calls load() again); the
    // SECOND call is appendToHistory()'s, which is the one this test needs
    // to fail.
    let loadCalls = 0;
    const throwingStore: HistoryStore = {
      async load() {
        loadCalls += 1;
        if (loadCalls === 1) return [];
        throw new Error("storage unavailable");
      },
      async save(): Promise<void> {
        // no-op
      },
    };
    const api = new FakeApiClient();
    api.submitResult = { status: "created", id: 56, handFingerprint: EXPECTED_FINGERPRINT };
    const tracker = new TrackerOrchestrator({ apiClient: api, historyStore: throwingStore });
    await flush(); // hydration succeeds

    tracker.ingest(dealTo("complete"));
    await flush(); // appendToHistory()'s own load() now throws

    const state = tracker.getState();
    expect(state.lastHand).toEqual({ status: "saved", fingerprint: EXPECTED_FINGERPRINT, id: 56 });
    expect(state.apiStatus).toBe("connected");

    const callsBeforeRetry = api.submitCalls.length;
    await tracker.retry();
    expect(api.submitCalls).toHaveLength(callsBeforeRetry); // pendingRetry was null - retry() was a no-op
  });

  it("preserves existing behavior: a genuine API failure still arms retry normally", async () => {
    const api = new FakeApiClient();
    api.submitError = new Error("network down");
    const tracker = new TrackerOrchestrator({ apiClient: api });

    tracker.ingest(dealTo("complete"));
    await flush();

    expect(tracker.getState().lastHand).toMatchObject({ status: "error" });
    expect(tracker.getState().apiStatus).toBe("disconnected");

    // Contrast with Test 1/2 above: a genuine API failure DOES arm retry.
    api.submitError = null; // FakeApiClient checks submitError before submitResult
    api.submitResult = { status: "created", id: 99, handFingerprint: EXPECTED_FINGERPRINT };
    await tracker.retry();
    expect(tracker.getState().lastHand).toEqual({ status: "saved", fingerprint: EXPECTED_FINGERPRINT, id: 99 });
  });
});
