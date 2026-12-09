/**
 * Models the actual Chrome visual-capture sequence - the same complete hand
 * captured over and over - through the extension's REAL wiring:
 * buildApiClients() (local recorder) -> createVisualRegistry()
 * (TabSessionRegistry with VISUAL_SESSION_TRACKER_CONFIG) ->
 * ingestVisualCapture() (the exact per-capture step serviceWorker.ts runs)
 * -> the real TrackerOrchestrator / CardMemory / stableCompletion / dedupe.
 *
 * Written after a manual Chrome run printed, for one complete hand captured
 * twice:
 *
 *   #1 WAITING>COMPLETE | ... | newHand:YES | submits 0 (+0) | lastHand:none    | api:checking
 *   #2 COMPLETE         | ... | newHand:no  | submits 1 (+1) | lastHand:pending | api:connected
 *
 * which looked like a duplicate being submitted. It is not: the visual
 * session requires stableFramesRequired = 2, so capture #1 only arms the
 * check and capture #2 is the hand's FIRST eligible - and only - submission.
 * These tests pin that contract so it cannot drift unnoticed, and show it is
 * one setting (not state initialised differently) that separates this
 * session from a ground-truth one.
 */

import { describe, expect, it } from "vitest";
import { TrackerOrchestrator } from "../../tracker/tracker";
import { createLocalRecordingApiClient } from "../../tracker/localApiClient";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { READABLE } from "../../core/cards";
import { buildApiClients } from "../apiClients";
import {
  VISUAL_SESSION_TRACKER_CONFIG,
  createVisualRegistry,
  ingestVisualCapture,
  type VisualCaptureSessionContext,
} from "../visualCaptureSession";
import { formatSnapshotLine, type VisualSessionSnapshot, type VisualTabStats } from "../visualSessionSnapshot";

// The hand the manual run captured: Player 10H 10D, Board 3C 6S 9D JH 4C, Dealer 8H 8S.
const HAND: Record<CardSlot, string> = {
  player_1: "10H", player_2: "10D",
  flop_1: "3C", flop_2: "6S", flop_3: "9D",
  turn: "JH", river: "4C",
  dealer_1: "8H", dealer_2: "8S",
};

function completeFrame(hand: Record<CardSlot, string> = HAND): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    seen[slot] = hand[slot];
    reads[slot] = { present: true, card: hand[slot], confidence: 0.76, confident: 0.76 >= READABLE };
  }
  return { seen, reads };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const TAB = 99;

/** The extension's real visual-session wiring, built exactly as serviceWorker.ts builds it. */
function realWiring() {
  const clients = buildApiClients({
    mode: "local",
    createProduction: () => {
      throw new Error("production client must not be built");
    },
  });
  const registry = createVisualRegistry(clients.visual);
  const context: VisualCaptureSessionContext = {
    registry,
    apiClient: clients.visual,
    apiBackend: clients.visualBackend,
    workerStartedAt: "2026-10-03T10:00:00.000Z",
    stats: new Map<number, VisualTabStats>(),
  };
  async function capture(reading: AdapterReading = completeFrame()): Promise<VisualSessionSnapshot> {
    const snapshot = ingestVisualCapture(context, { tabId: TAB, reading, layoutFound: true, detectedSlots: 9, now: new Date("2026-10-03T10:00:05.000Z") });
    return snapshot;
  }
  return { clients, registry, context, capture };
}

/** The line minus its trailing "at <time> worker <time>" field, which differs on every run. */
function stable(snapshot: VisualSessionSnapshot): string {
  return formatSnapshotLine(snapshot).split(" | ").slice(0, 8).join(" | ");
}

describe("the real visual-session wiring", () => {
  it("is configured with clear 10 / confirm 2 / stable 2 - the setting behind everything below - plus the Phase 28A hand-boundary rule, the Phase 28B confident-anchor submission gate the Phase 28C frame-agreement gate and the Phase 28E observed-timing mask", () => {
    expect(VISUAL_SESSION_TRACKER_CONFIG).toEqual({
      clearFrames: 10,
      confirmFrames: 2,
      stableFramesRequired: 2,
      handBoundary: { minSlots: 3, frames: 2 },
      requireConfidentAnchors: true, // Phase 28B
      requireFrameAgreement: true, // Phase 28C
      maskUnobservedTimings: true, // Phase 28E
    });
  });
});

describe("the same complete hand captured repeatedly, as in the manual Chrome run", () => {
  it("reproduces the observed #1 and #2 lines exactly", async () => {
    const { capture } = realWiring();

    const first = await capture();
    expect(stable(first)).toBe(
      "#1 WAITING>COMPLETE | round 0 | detected 9/9 | P[10H 10D] B[3C 6S 9D JH 4C] D[8H 8S] | " +
        "newHand:YES roundAdvanced:no | submits 0 (+0) | lastHand:none duplicate:no | api:checking (local-recording)",
    );
    await flush(); // real captures are seconds apart

    const second = await capture();
    expect(stable(second)).toBe(
      "#2 COMPLETE | round 0 | detected 9/9 | P[10H 10D] B[3C 6S 9D JH 4C] D[8H 8S] | " +
        "newHand:no roundAdvanced:no | submits 1 (+1) | lastHand:pending duplicate:no | api:connected (local-recording)",
    );
  });

  it("#2 is the hand's FIRST eligible submission, not a duplicate: capture #1 only arms the check", async () => {
    const { capture, clients } = realWiring();
    const first = await capture();
    expect(first.submitCount).toBe(0);
    expect(clients.visual.submitAttempts).toBe(0); // nothing was even attempted at #1
    await flush();
    const second = await capture();
    expect(second.submitsThisFrame).toBe(1);
    expect(clients.visual.submitAttempts).toBe(1);
  });

  it("then records the hand exactly once however many identical captures follow, and settles on saved - never duplicate", async () => {
    const { capture, clients } = realWiring();
    await capture();
    await flush();
    await capture();
    await flush();

    const later: VisualSessionSnapshot[] = [];
    for (let i = 0; i < 6; i++) {
      later.push(await capture());
      await flush();
    }

    for (const snapshot of later) {
      expect(snapshot).toMatchObject({ phaseAfter: "COMPLETE", roundId: 0, submitsThisFrame: 0, submitCount: 1, duplicate: false, newHandStarted: false, roundAdvanced: false });
      expect(snapshot.lastHand.status).toBe("saved");
    }
    expect(clients.visual.submitAttempts).toBe(1);
  });

  it("'pending' is only the in-flight state of that one submission and does not disturb dedupe: a capture taken before it resolves submits nothing", async () => {
    const { capture, clients } = realWiring();
    await capture();
    await flush();
    const second = await capture();
    expect(second.lastHand.status).toBe("pending");

    // Immediately again, before the local recorder's promise has resolved.
    const third = await capture();
    expect(third.submitsThisFrame).toBe(0);
    expect(third.lastHand.status).toBe("pending"); // untouched: not relabelled "duplicate"
    expect(clients.visual.submitAttempts).toBe(1);

    await flush();
    const fourth = await capture();
    expect(fourth.lastHand.status).toBe("saved");
    expect(fourth.submitsThisFrame).toBe(0);
  });

  it("the newHand flag is display-only: it does not gate submission (#2 submits with newHand:no)", async () => {
    const { capture } = realWiring();
    const first = await capture();
    await flush();
    const second = await capture();
    expect(first.newHandStarted).toBe(true);
    expect(first.submitsThisFrame).toBe(0); // a new hand does not submit...
    expect(second.newHandStarted).toBe(false);
    expect(second.submitsThisFrame).toBe(1); // ...and a not-new one does: submission follows stability only
  });
});

describe("what separates this session from a ground-truth one", () => {
  it("only stableFramesRequired: with the 1/1/1 defaults the same frames submit at capture #1, with no state initialised differently", async () => {
    const recorder = createLocalRecordingApiClient();
    const groundTruthLike = new TrackerOrchestrator({ apiClient: recorder });
    groundTruthLike.ingest(completeFrame());
    await flush();
    expect(recorder.submissions).toHaveLength(1);
    expect(groundTruthLike.getState().lastHand.status).toBe("saved");

    // And a visual-config session built by hand shows the other side of the same coin.
    const visualLike = new TrackerOrchestrator({ apiClient: createLocalRecordingApiClient(), ...VISUAL_SESSION_TRACKER_CONFIG });
    visualLike.ingest(completeFrame());
    await flush();
    expect(visualLike.getState().lastHand.status).toBe("none");
  });

  it("both sessions start from identical state: nothing recorded, round 0, WAITING, no stability progress", () => {
    const { registry } = realWiring();
    const visual = registry.getOrCreate(TAB).orchestrator.getState();
    const dom = new TrackerOrchestrator({ apiClient: createLocalRecordingApiClient() }).getState();
    expect({ phase: visual.phase, roundId: visual.roundId, lastHand: visual.lastHand.status }).toEqual({
      phase: dom.phase, roundId: dom.roundId, lastHand: dom.lastHand.status,
    });
  });
});
