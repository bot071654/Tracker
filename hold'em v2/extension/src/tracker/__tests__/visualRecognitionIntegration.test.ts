/**
 * Proves that a recognition-shaped AdapterReading (confidence < 1.0, the
 * way cardRecognition.ts's recognizeCard() actually produces one) enters
 * and is correctly handled by the EXISTING, UNMODIFIED production ingest
 * path - TrackerOrchestrator.ingest() -> CardMemory.update() - with no
 * parallel implementation and no changes to either class.
 *
 * Deliberately does NOT wire visualPracticeAdapter into any tab session or
 * the casino-practice tracking path: that page already has a perfect
 * ground-truth session via CasinoPracticeAdapter (adapters/casinoPractice/),
 * and feeding a second, recognition-based source into the SAME session
 * there would prove nothing (the ground truth's continuous stream would
 * dominate). This file instead exercises the SAME orchestrator/memory
 * classes the production pipeline already uses, fed with recognition-shaped
 * readings built by hand - proving the plumbing independently of where a
 * future phase decides those readings should come from.
 *
 * Confidence values below are the REAL ones the verified real-Chrome
 * toolbar capture produced for the project's canonical validation hand
 * (Dealer 8D QD, Board 2D QH 3D 3H 6S, Player 8S 9C) - used only to make
 * these fixtures realistic, never hard-coded into any production file.
 */

import { describe, expect, it } from "vitest";
import { TrackerOrchestrator } from "../tracker";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../apiClient";
import type { ApiHandPayload } from "../types";
import type { AdapterReading } from "../../adapters/types";
import type { CaptureResult } from "../../adapters/visualPractice/visualPracticeAdapter";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { READABLE } from "../../core/cards";

// -- Task 3: the type contract itself ---------------------------------------
//
// This function only typechecks if CaptureResult["reading"] is ALREADY
// assignable to AdapterReading with no cast and no conversion. If a future
// change to either type broke that compatibility, `tsc --noEmit` (already
// run as part of this project's standard verification) would fail to
// compile this file - proof enforced at the type level, at zero runtime
// cost, with no conversion layer added anywhere in production code.
function captureResultReadingIsAnAdapterReading(capture: CaptureResult): AdapterReading {
  return capture.reading;
}

class FakeApiClient implements ApiClient {
  submitCalls: ApiHandPayload[] = [];
  healthResult: HealthCheckResult = { ok: true, message: "PostgreSQL connected" };
  submitResult: SubmitHandResult = { status: "created", id: 1, handFingerprint: "" };

  async checkHealth(): Promise<HealthCheckResult> {
    return this.healthResult;
  }

  async submitHand(payload: ApiHandPayload): Promise<SubmitHandResult> {
    this.submitCalls.push(payload);
    return this.submitResult;
  }
}

function flush(): Promise<void> {
  // TrackerOrchestrator.submit() is async (awaits the fake API); flush microtasks.
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Dealer 8D QD, Board 2D QH 3D 3H 6S, Player 8S 9C - the same hand this
// whole project has used as its canonical worked example (tracker.test.ts's
// own FULL_HAND) and the exact validation hand the real Chrome toolbar
// capture verified end to end.
const VALIDATION_HAND: Record<CardSlot, string> = {
  player_1: "8S", player_2: "9C",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  dealer_1: "8D", dealer_2: "QD",
};

// The REAL per-slot confidence values the verified real-Chrome toolbar
// capture produced for VALIDATION_HAND, after the border-artifact fix.
const VALIDATION_HAND_CONFIDENCE: Record<CardSlot, number> = {
  dealer_1: 0.761, dealer_2: 0.8,
  flop_1: 0.8, flop_2: 0.746, flop_3: 0.748,
  turn: 0.788, river: 0.7,
  player_1: 0.755, player_2: 0.708,
};

/**
 * Builds an AdapterReading the way recognizeCard() actually shapes one:
 * `card` is the best guess whenever the ink could be split into rank+suit
 * (even below the confidence bar - recognizeCard only returns null when it
 * genuinely can't split the ink, never merely because it's unsure), and
 * `confident` reflects whether it cleared READABLE - the real CardRead
 * contract a recognition source produces, not the ground-truth adapters'
 * always-1.0/always-confident shape.
 */
function recognitionReadingFor(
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

describe("visual recognition -> TrackerOrchestrator.ingest() plumbing", () => {
  it("Task 3: a value typed as CaptureResult['reading'] passes into ingest() with no cast and no conversion", () => {
    const reading: CaptureResult["reading"] = recognitionReadingFor({ dealer_1: "8D" }, { dealer_1: 0.761 });
    // Also exercises the compile-time contract function above so it isn't
    // flagged as unused - its return value is the same reading either way.
    expect(captureResultReadingIsAnAdapterReading({ reading, diagnostics: {} as CaptureResult["diagnostics"] })).toBe(
      reading,
    );
    const tracker = new TrackerOrchestrator({ apiClient: new FakeApiClient() });
    expect(() => tracker.ingest(reading)).not.toThrow();
  });

  it("1. a single recognition-shaped reading can be ingested and is reflected in tracker state", () => {
    const tracker = new TrackerOrchestrator({ apiClient: new FakeApiClient() });
    tracker.ingest(recognitionReadingFor({ dealer_1: "8D" }, { dealer_1: 0.761 }));
    expect(tracker.getState().cards.dealer_1).toBe("8D");
  });

  it("2. CardMemory accepts confidence-weighted reads across a full, realistic hand", () => {
    const tracker = new TrackerOrchestrator({ apiClient: new FakeApiClient() });
    tracker.ingest(recognitionReadingFor(VALIDATION_HAND, VALIDATION_HAND_CONFIDENCE));
    const state = tracker.getState();
    for (const slot of CARD_SLOTS) {
      expect(state.cards[slot]).toBe(VALIDATION_HAND[slot]);
    }
    expect(state.phase).toBe("COMPLETE");
  });

  // CardMemory has a real, intentional auto-clear: if the player seat reads
  // empty for clearFrames*2 consecutive polls, it treats the hand as over
  // and wipes all votes (core/memory.ts's seatEmptyStreak) - correct
  // production behaviour, not something these tests should trip by
  // accident. Both tests below therefore keep the player seat populated on
  // every poll, exactly as a real multi-slot polling session would, so what
  // is being examined stays isolated to dealer_1's own vote tally.
  const STABLE_PLAYER_SEAT = { player_1: "8S", player_2: "9C" } as const;

  it("3. repeated noisy readings converge on the correct card despite an occasional wrong low-confidence guess", () => {
    // clearFrames/confirmFrames/stableFramesRequired are passed per-instance
    // here (illustrating the extension point already built into
    // TrackerOrchestratorConfig - see the final report) rather than as a
    // global default change.
    const tracker = new TrackerOrchestrator({
      apiClient: new FakeApiClient(),
      clearFrames: 10,
      confirmFrames: 2,
      stableFramesRequired: 2,
    });
    for (let i = 0; i < 3; i++) {
      tracker.ingest(
        recognitionReadingFor({ ...STABLE_PLAYER_SEAT, dealer_1: "8D" }, { ...VALIDATION_HAND_CONFIDENCE, dealer_1: 0.76 }),
      );
    }
    // A stray misread shaped exactly like the real pre-fix failure mode:
    // a plausible-looking guess at very low, correctly-unconfident confidence.
    tracker.ingest(
      recognitionReadingFor({ ...STABLE_PLAYER_SEAT, dealer_1: "7D" }, { ...VALIDATION_HAND_CONFIDENCE, dealer_1: 0.09 }),
    );
    for (let i = 0; i < 3; i++) {
      tracker.ingest(
        recognitionReadingFor({ ...STABLE_PLAYER_SEAT, dealer_1: "8D" }, { ...VALIDATION_HAND_CONFIDENCE, dealer_1: 0.76 }),
      );
    }
    expect(tracker.getState().cards.dealer_1).toBe("8D");
  });

  it("4. a single low-confidence incorrect candidate does not displace an already-stable high-confidence candidate", () => {
    const tracker = new TrackerOrchestrator({ apiClient: new FakeApiClient() });
    for (let i = 0; i < 5; i++) {
      tracker.ingest(
        recognitionReadingFor({ ...STABLE_PLAYER_SEAT, dealer_1: "8D" }, { ...VALIDATION_HAND_CONFIDENCE, dealer_1: 0.76 }),
      );
    }
    expect(tracker.getState().cards.dealer_1).toBe("8D");

    tracker.ingest(
      recognitionReadingFor({ ...STABLE_PLAYER_SEAT, dealer_1: "7D" }, { ...VALIDATION_HAND_CONFIDENCE, dealer_1: 0.09 }),
    );
    expect(tracker.getState().cards.dealer_1).toBe("8D"); // unchanged by the single stray low-confidence read
  });

  it("bonus: a completed, confidence-weighted hand is submitted through the full pipeline exactly like a ground-truth one", async () => {
    const api = new FakeApiClient();
    const tracker = new TrackerOrchestrator({ apiClient: api });
    tracker.ingest(recognitionReadingFor(VALIDATION_HAND, VALIDATION_HAND_CONFIDENCE));
    await flush();
    expect(api.submitCalls).toHaveLength(1);
    expect(tracker.getState().lastHand.status).toBe("saved");
  });
});
