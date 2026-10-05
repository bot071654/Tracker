/**
 * Per-tab tracker sessions - the fix for "switched Chrome tabs but the side
 * panel kept showing the previous tab's demo state."
 *
 * Root cause this addresses: the service worker previously held exactly ONE
 * TrackerOrchestrator and ONE ConnectionTracker, shared globally. Any tab's
 * DEMO_CONNECTED/ADAPTER_READING updated that single instance, so the side
 * panel always displayed whichever tab last spoke - including a tab that
 * was no longer active, or not even the demo page anymore.
 *
 * The fix: one TrackerOrchestrator + one ConnectionTracker PER Chrome tab
 * id, in a Map here. Neither class changed at all (see connectionState.ts
 * and tracker/tracker.ts) - this only adds tab-scoped storage and a
 * "what should be shown right now" query around them, per the instruction
 * to extend rather than replace working logic.
 *
 * Deliberately chrome.*-free and pure (a plain Map plus two already-pure
 * collaborators), so it's directly unit-testable without mocking
 * chrome.tabs at all - the same pattern already used for ConnectionTracker
 * and TrackerOrchestrator.
 */

import { TrackerOrchestrator, type TrackerOrchestratorConfig } from "../tracker/tracker";
import { ConnectionTracker, type TrackerStateMessage } from "./connectionState";
import { initialViewState } from "../tracker/types";

export interface TabSession {
  readonly tabId: number;
  readonly connection: ConnectionTracker;
  readonly orchestrator: TrackerOrchestrator;
}

export class TabSessionRegistry {
  private readonly sessions = new Map<number, TabSession>();

  constructor(private readonly orchestratorConfig: TrackerOrchestratorConfig) {}

  /**
   * The existing session for a tab, or a freshly created one. Reused as-is
   * across a page reload (same tabId) - only chrome.tabs.onRemoved should
   * ever call remove() for a tab that is genuinely gone. A reload's fresh
   * DEMO_CONNECTED just calls noteActivity() on the SAME session, restoring
   * a live connection without discarding whatever the orchestrator already
   * held (which self-corrects within one poll anyway, since the demo
   * adapter is ground-truth and the orchestrator's CardMemory is configured
   * with clearFrames=1 - see tracker/tracker.ts).
   */
  getOrCreate(tabId: number): TabSession {
    let session = this.sessions.get(tabId);
    if (!session) {
      session = {
        tabId,
        connection: new ConnectionTracker(),
        orchestrator: new TrackerOrchestrator(this.orchestratorConfig),
      };
      this.sessions.set(tabId, session);
    }
    return session;
  }

  /** Read-only lookup - never creates a session as a side effect. */
  get(tabId: number): TabSession | undefined {
    return this.sessions.get(tabId);
  }

  has(tabId: number): boolean {
    return this.sessions.has(tabId);
  }

  /** Drop a tab's session entirely - called when the tab closes. */
  remove(tabId: number): void {
    this.sessions.delete(tabId);
  }

  /**
   * What the side panel should display for a given tab id - the single
   * place that decides "connected" vs "not active." `tabId` is typically
   * whichever tab Chrome currently reports as active; null means no active
   * tab is known yet. A tab with no session (never ran the demo page, or
   * its session was removed on close) is indistinguishable from "nothing
   * has ever connected" - both correctly render as not-connected in the
   * side panel, with no special-casing needed there.
   */
  messageForTab(tabId: number | null): TrackerStateMessage {
    const session = tabId !== null ? this.sessions.get(tabId) : undefined;
    if (!session) {
      return { type: "TRACKER_STATE_UPDATE", state: initialViewState(), receivedAt: null };
    }
    return session.connection.toMessage(session.orchestrator.getState());
  }
}
