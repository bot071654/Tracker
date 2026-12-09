/**
 * Proves the dedicated visual-tracking session pattern serviceWorker.ts
 * uses: a SECOND, independently-configured TabSessionRegistry instance
 * (visualRegistry), completely separate from the existing DOM/ground-truth
 * one, that can receive a captureAndDetect()-produced CaptureResult.reading
 * without ever touching casino-practice's existing DOM session for the same
 * tab. No new class, no duplicated TrackerOrchestrator/CardMemory logic -
 * both registries here are the exact same, unmodified TabSessionRegistry
 * (background/tabSessions.ts) constructed twice with different config, the
 * same pattern serviceWorker.ts wires up for real.
 */

import { describe, expect, it } from "vitest";
import { TabSessionRegistry } from "../tabSessions";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../../tracker/apiClient";
import type { ApiHandPayload } from "../../tracker/types";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { READABLE } from "../../core/cards";

class NoopApiClient implements ApiClient {
  async checkHealth(): Promise<HealthCheckResult> {
    return { ok: true, message: "ok" };
  }
  async submitHand(_payload: ApiHandPayload): Promise<SubmitHandResult> {
    return { status: "created", id: 1, handFingerprint: "" };
  }
}

// Ground-truth shape, matching CasinoPracticeAdapter/DemoAdapter exactly.
function domReadingFor(cards: Partial<Record<CardSlot, string | null>>): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    const card = cards[slot] ?? null;
    seen[slot] = card;
    reads[slot] = card
      ? { present: true, card, confidence: 1, confident: true }
      : { present: false, card: null, confidence: 0, confident: false };
  }
  return { seen, reads };
}

// Recognition shape, matching cardRecognition.ts's recognizeCard() output
// (confidence-weighted, `confident` reflects whether it cleared READABLE) -
// the same helper pattern as tracker/__tests__/visualRecognitionIntegration.test.ts.
function visualReadingFor(
  cards: Partial<Record<CardSlot, string | null>>,
  confidence: Partial<Record<CardSlot, number>> = {},
): AdapterReading {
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

// Mirrors serviceWorker.ts's two registries exactly: `dom` uses the
// existing, unchanged defaults (1/1/1 - correct for a ground-truth
// adapter); `visual` uses the noisier tuning TrackerOrchestratorConfig's
// own docstring already documents for "a future adapter backed by noisy
// recognition" - a source-specific config for this ONE registry, no global
// default touched.
function buildRegistries(): { dom: TabSessionRegistry; visual: TabSessionRegistry } {
  const apiClient = new NoopApiClient();
  return {
    dom: new TabSessionRegistry({ apiClient }),
    visual: new TabSessionRegistry({ apiClient, clearFrames: 10, confirmFrames: 2, stableFramesRequired: 2 }),
  };
}

const TAB = 42; // the SAME tab id used against both registries throughout - the isolation under test

describe("dedicated visual tracker session - creation", () => {
  it("getOrCreate() on a fresh visual registry returns a real session with its own orchestrator/connection", () => {
    const { visual } = buildRegistries();
    const session = visual.getOrCreate(TAB);
    expect(session.tabId).toBe(TAB);
    expect(session.orchestrator.getState().phase).toBe("WAITING");
    expect(session.connection.lastSeen).toBeNull();
  });

  it("getOrCreate() called twice for the same tab returns the SAME session object (not recreated)", () => {
    const { visual } = buildRegistries();
    const first = visual.getOrCreate(TAB);
    const second = visual.getOrCreate(TAB);
    expect(second).toBe(first);
  });
});

describe("dedicated visual tracker session - ingesting CaptureResult.reading", () => {
  it("a recognition-shaped reading ingested into the visual session is reflected in its state", () => {
    const { visual } = buildRegistries();
    const session = visual.getOrCreate(TAB);
    session.orchestrator.ingest(visualReadingFor({ dealer_1: "8D" }, { dealer_1: 0.761 }));
    expect(session.orchestrator.getState().cards.dealer_1).toBe("8D");
  });

  it("a full, confidence-weighted validation hand reaches COMPLETE through the visual session", () => {
    const { visual } = buildRegistries();
    const session = visual.getOrCreate(TAB);
    const hand: Record<CardSlot, string> = {
      player_1: "8S", player_2: "9C",
      flop_1: "2D", flop_2: "QH", flop_3: "3D",
      turn: "3H", river: "6S",
      dealer_1: "8D", dealer_2: "QD",
    };
    const confidence: Record<CardSlot, number> = {
      dealer_1: 0.761, dealer_2: 0.8, flop_1: 0.8, flop_2: 0.746, flop_3: 0.748,
      turn: 0.788, river: 0.7, player_1: 0.755, player_2: 0.708,
    };
    session.orchestrator.ingest(visualReadingFor(hand, confidence));
    const state = session.orchestrator.getState();
    for (const slot of CARD_SLOTS) expect(state.cards[slot]).toBe(hand[slot]);
    expect(state.phase).toBe("COMPLETE");
  });
});

describe("dedicated visual tracker session - isolation from the DOM session", () => {
  it("the SAME tab id in two separate registries never cross-contaminates", () => {
    const { dom, visual } = buildRegistries();

    dom.getOrCreate(TAB).orchestrator.ingest(domReadingFor({ player_1: "AS", player_2: "AH" }));
    visual.getOrCreate(TAB).orchestrator.ingest(visualReadingFor({ player_1: "8S", player_2: "9C" }, { player_1: 0.9, player_2: 0.9 }));

    expect(dom.get(TAB)?.orchestrator.getState().cards.player_1).toBe("AS");
    expect(visual.get(TAB)?.orchestrator.getState().cards.player_1).toBe("8S");
  });

  it("connection activity on the visual session does not mark the DOM session as connected, and vice versa", () => {
    const { dom, visual } = buildRegistries();
    visual.getOrCreate(TAB).connection.noteActivity();

    expect(visual.get(TAB)?.connection.lastSeen).not.toBeNull();
    expect(dom.has(TAB)).toBe(false); // the DOM registry was never touched for this tab
  });

  it("a low-confidence visual misread does not affect the DOM session's ground-truth state for the same tab", () => {
    const { dom, visual } = buildRegistries();
    dom.getOrCreate(TAB).orchestrator.ingest(domReadingFor({ dealer_1: "8D" }));
    visual.getOrCreate(TAB).orchestrator.ingest(visualReadingFor({ dealer_1: "7D" }, { dealer_1: 0.09 }));

    expect(dom.get(TAB)?.orchestrator.getState().cards.dealer_1).toBe("8D");
    expect(visual.get(TAB)?.orchestrator.getState().cards.dealer_1).toBe("7D"); // its own, unconfident, isolated read
  });
});

describe("dedicated visual tracker session - source-specific configuration", () => {
  it("the visual registry's noisier tuning lets a stray low-confidence misread get outvoted by repeated correct reads", () => {
    const { visual } = buildRegistries();
    const session = visual.getOrCreate(TAB);
    const seat = { player_1: "8S", player_2: "9C" }; // keep the seat populated - see visualRecognitionIntegration.test.ts's note on CardMemory's seat-empty auto-clear
    for (let i = 0; i < 3; i++) {
      session.orchestrator.ingest(visualReadingFor({ ...seat, dealer_1: "8D" }, { dealer_1: 0.76 }));
    }
    session.orchestrator.ingest(visualReadingFor({ ...seat, dealer_1: "7D" }, { dealer_1: 0.09 }));
    for (let i = 0; i < 3; i++) {
      session.orchestrator.ingest(visualReadingFor({ ...seat, dealer_1: "8D" }, { dealer_1: 0.76 }));
    }
    expect(session.orchestrator.getState().cards.dealer_1).toBe("8D");
  });

  it("the DOM registry's existing 1/1/1 tuning is unaffected by the visual registry's different config existing", () => {
    const { dom } = buildRegistries();
    dom.getOrCreate(TAB).orchestrator.ingest(domReadingFor({ player_1: "8S", player_2: "9C" }));
    expect(dom.get(TAB)?.orchestrator.getState().phase).toBe("PLAYER_CARDS");
  });
});

describe("dedicated visual tracker session - cleanup/lifecycle", () => {
  it("removing a tab from the visual registry clears only that registry's session", () => {
    const { dom, visual } = buildRegistries();
    dom.getOrCreate(TAB).orchestrator.ingest(domReadingFor({ player_1: "8S", player_2: "9C" }));
    visual.getOrCreate(TAB).orchestrator.ingest(visualReadingFor({ player_1: "8S", player_2: "9C" }, { player_1: 0.9, player_2: 0.9 }));

    visual.remove(TAB);

    expect(visual.has(TAB)).toBe(false);
    expect(dom.has(TAB)).toBe(true); // untouched - a real chrome.tabs.onRemoved calls remove() on BOTH registries itself
  });

  it("a closed tab's visual session, once removed, is fresh (not resurrected) if the same tab id is reused", () => {
    const { visual } = buildRegistries();
    visual.getOrCreate(TAB).orchestrator.ingest(visualReadingFor({ dealer_1: "8D" }, { dealer_1: 0.76 }));
    visual.remove(TAB);

    const fresh = visual.getOrCreate(TAB);
    expect(fresh.orchestrator.getState().phase).toBe("WAITING");
  });
});
