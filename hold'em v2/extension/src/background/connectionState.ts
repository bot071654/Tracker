/**
 * Tracks "is a content script currently alive," independently of game-state
 * changes.
 *
 * Why this exists: the side panel's Connection indicator used to be inferred
 * purely from TRACKER_STATE_UPDATE broadcasts, which only fire on an actual
 * CardMemory/phase change (via TrackerOrchestrator.onStateChange). Opening
 * the demo page sends its first ADAPTER_READING immediately, but if the side
 * panel wasn't open yet to receive that one broadcast, the panel had no way
 * to know a content script was alive until the NEXT state change (e.g. the
 * user clicking a deal control) - exactly the reported bug. This class is
 * the single source of truth for "when did we last hear from a content
 * script," fed by both DEMO_CONNECTED (an explicit announcement + periodic
 * heartbeat, see content/demoContent.ts) and ADAPTER_READING, and read by
 * both the live broadcast path and the on-open snapshot request - so the two
 * paths can never disagree.
 *
 * Deliberately pure and chrome.*-free, the same pattern as
 * tracker/tracker.ts's TrackerOrchestrator, so it is unit-testable without
 * mocking the extension APIs at all.
 */

import type { TrackerViewState } from "../tracker/types";

export interface TrackerStateMessage {
  type: "TRACKER_STATE_UPDATE";
  state: TrackerViewState;
  /** When a content script was last heard from, or null if never. */
  receivedAt: number | null;
}

export class ConnectionTracker {
  private lastSeenAt: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** Call whenever a message that could only come from a live content script arrives. */
  noteActivity(): void {
    this.lastSeenAt = this.now();
  }

  get lastSeen(): number | null {
    return this.lastSeenAt;
  }

  /** The message to broadcast or respond with - always consistent with lastSeen. */
  toMessage(state: TrackerViewState): TrackerStateMessage {
    return { type: "TRACKER_STATE_UPDATE", state, receivedAt: this.lastSeenAt };
  }
}
