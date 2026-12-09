import { describe, expect, it } from "vitest";
import { ConnectionTracker } from "../connectionState";
import { initialViewState } from "../../tracker/types";
import { TrackerOrchestrator } from "../../tracker/tracker";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../../tracker/apiClient";
import type { ApiHandPayload } from "../../tracker/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";

class NoopApiClient implements ApiClient {
  async checkHealth(): Promise<HealthCheckResult> {
    return { ok: true, message: "ok" };
  }
  async submitHand(_payload: ApiHandPayload): Promise<SubmitHandResult> {
    return { status: "created", id: 1, handFingerprint: "" };
  }
}

function emptyReading() {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    seen[slot] = null;
    reads[slot] = { present: false, card: null, confidence: 0, confident: false };
  }
  return { seen, reads };
}

describe("ConnectionTracker", () => {
  it("has no lastSeen before any activity is noted", () => {
    const tracker = new ConnectionTracker();
    expect(tracker.lastSeen).toBeNull();
  });

  it("toMessage carries receivedAt: null before any activity - never a false positive", () => {
    const tracker = new ConnectionTracker();
    const message = tracker.toMessage(initialViewState());
    expect(message).toEqual({ type: "TRACKER_STATE_UPDATE", state: initialViewState(), receivedAt: null });
  });

  it("noteActivity records the injected clock's current time", () => {
    let now = 1000;
    const tracker = new ConnectionTracker(() => now);
    tracker.noteActivity();
    expect(tracker.lastSeen).toBe(1000);

    now = 2500;
    tracker.noteActivity();
    expect(tracker.lastSeen).toBe(2500);
  });

  it("toMessage always reflects the current lastSeen, for both live and snapshot use", () => {
    let now = 5000;
    const tracker = new ConnectionTracker(() => now);
    tracker.noteActivity();
    const state = initialViewState();

    const liveMessage = tracker.toMessage(state);
    const snapshotMessage = tracker.toMessage(state);
    expect(liveMessage.receivedAt).toBe(5000);
    expect(snapshotMessage.receivedAt).toBe(5000);
    expect(liveMessage).toEqual(snapshotMessage);
  });
});

/**
 * Composes ConnectionTracker + TrackerOrchestrator exactly the way
 * serviceWorker.ts does (connection.noteActivity() then orchestrator calls),
 * without any chrome.* mocking - this is the real fix's behavior, just
 * exercised directly instead of through chrome.runtime message plumbing.
 */
describe("ConnectionTracker + TrackerOrchestrator, wired as serviceWorker.ts wires them", () => {
  it("1. DEMO_CONNECTED (simulated) marks the connection alive before any card state exists", () => {
    let now = 0;
    const connection = new ConnectionTracker(() => now);
    const tracker = new TrackerOrchestrator({ apiClient: new NoopApiClient() });

    expect(connection.lastSeen).toBeNull(); // never connected yet - matches the reported bug's starting state

    now = 100;
    connection.noteActivity(); // what the DEMO_CONNECTED handler does

    const snapshot = connection.toMessage(tracker.getState());
    expect(snapshot.receivedAt).toBe(100);
    expect(snapshot.state.phase).toBe("WAITING"); // no card data yet - connection is independent of game state
  });

  it("2. a snapshot taken immediately after DEMO_CONNECTED is enough for the side panel to show connected", () => {
    const connection = new ConnectionTracker(() => 42);
    const tracker = new TrackerOrchestrator({ apiClient: new NoopApiClient() });

    connection.noteActivity();
    const snapshot = connection.toMessage(tracker.getState());

    // App.tsx's demoConnected check is `lastMessageAt !== null` (plus a
    // staleness window) - the field that used to be missing entirely.
    expect(snapshot.receivedAt).not.toBeNull();
  });

  it("3. ADAPTER_READING still drives phase/round/cards exactly as before, and also updates connection", () => {
    const connection = new ConnectionTracker(() => 999);
    const tracker = new TrackerOrchestrator({ apiClient: new NoopApiClient() });

    connection.noteActivity(); // what the ADAPTER_READING handler does before ingest()
    tracker.ingest(emptyReading());

    const message = connection.toMessage(tracker.getState());
    expect(message.state.phase).toBe("WAITING");
    expect(message.state.roundId).toBeGreaterThanOrEqual(0); // exact CardMemory generation mechanics are tracker.test.ts's concern, not this fix's
    expect(message.receivedAt).toBe(999);
  });
});
