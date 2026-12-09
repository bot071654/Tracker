/**
 * MV3 service worker. Phase 8 adds the Tracker Orchestrator here; Phase 7's
 * two jobs (open the side panel, badge the demo tab) are unchanged.
 *
 * Why the orchestrator lives here rather than in the content script or the
 * side panel:
 *   - It must run wherever core/orchestration logic runs, and the content
 *     script must stay DOM-only (section 2/3).
 *   - The side panel's page is destroyed the moment it is closed, which
 *     would lose CardMemory/dedupe state even more readily than the service
 *     worker does - MV3 does not offer a location with guaranteed
 *     lifetime, so this is the better of two imperfect options.
 *
 * MV3 lifecycle note (documented, not solved - out of scope per "keep this
 * small"): Chrome can terminate an idle service worker and start a fresh
 * one on the next event, which re-creates the whole TabSessionRegistry
 * (below) with no sessions. For the ground-truth demo adapter this is
 * low-consequence - a single fresh reading immediately re-establishes the
 * correct cards (see tracker/tracker.ts's clearFrames=1 reasoning) - but a
 * future adapter backed by noisy recognition would need real persistence
 * (chrome.storage.session) before this matters. Not built here.
 *
 * No long-lived timer: sessions are driven purely by incoming
 * ADAPTER_READING/DEMO_CONNECTED messages (section 15) - nothing here polls
 * on its own.
 *
 * TAB-AWARENESS (this revision): the service worker used to hold exactly
 * ONE TrackerOrchestrator + ONE ConnectionTracker, shared by every tab -
 * so switching from the demo tab to an unrelated tab left the side panel
 * showing the demo tab's now-stale state forever. Fixed with
 * TabSessionRegistry (background/tabSessions.ts): one session per Chrome
 * tab id, keyed by `sender.tab.id` for content-script messages and by
 * `chrome.tabs.query`'s current active tab for panel-originated ones.
 * Neither TrackerOrchestrator nor ConnectionTracker changed - the registry
 * only adds tab-scoped storage around them (see that file's docstring).
 */

import { createApiClient } from "../tracker/apiClient";
import type { AdapterReadingMessage, DemoConnectedMessage } from "../content/demoContent";
import { TabSessionRegistry } from "./tabSessions";
import { selectAdapter } from "../adapters/registry";
import { createChromeHistoryStore } from "./chromeHistoryStore";
import { buildApiClients, resolveApiMode } from "./apiClients";
import { createVisualRegistry, ingestVisualCapture, type VisualCaptureSessionContext } from "./visualCaptureSession";
import { formatSnapshotLine, type VisualSessionSnapshot, type VisualTabStats } from "./visualSessionSnapshot";
import {
  CASINO_PRACTICE_PATH,
  captureAndDetect,
  ensureCvLoadStarted,
  type CaptureResult,
} from "../adapters/visualPractice/visualPracticeAdapter";

// Which ApiClient each kind of session talks to is decided in ONE place
// (apiClients.ts): DOM sessions use the production client unless this build
// was made with VITE_API_MODE=local (`npm run build:practice-local`), and
// the visual-recognition session NEVER does - it always records locally.
const apiClients = buildApiClients({
  mode: resolveApiMode(import.meta.env.VITE_API_MODE),
  createProduction: createApiClient,
});

// One historyStore instance shared by every tab's TrackerOrchestrator (Phase
// 15): TabSessionRegistry still creates one orchestrator per tab (unchanged
// - see that file), but since they all read/write the SAME chrome.storage.local
// key, pre-round history behaves as the extension's shared hand history
// (persists across tabs, service-worker restarts, and extension reloads)
// rather than starting fresh per tab, matching Python's own single-history
// model (app.py's self.history) rather than TabSessionRegistry's per-tab
// card-state isolation, which is a deliberately different concern.
const registry = new TabSessionRegistry({ apiClient: apiClients.dom, historyStore: createChromeHistoryStore() });

// A second, completely separate TabSessionRegistry for visual-recognition
// (captureVisibleTab()) sessions - deliberately its own Map, not a new
// entry in `registry` above, so a toolbar-click capture's recognition-based
// reading can never mix into the same CardMemory as casino-practice's
// existing, perfect DOM ground truth (they'd otherwise share a tabId and
// the ground truth's continuous 250ms stream would dominate any vote,
// proving nothing about whether the visual source can drive tracking on
// its own). Reuses TabSessionRegistry/TrackerOrchestrator/CardMemory
// completely unchanged - no parallel implementation.
//
// Deliberately NO historyStore override here (falls back to
// TrackerOrchestrator's own in-memory-only default): createChromeHistoryStore()
// always reads/writes the same fixed chrome.storage.local key regardless of
// how many times it's called, so passing a second instance of it would
// silently share the SAME persisted pre-round history with `registry`
// above - the opposite of the isolation this second registry exists for.
//
// The visual session's tuning (clear 10 / confirm 2 / stable 2) and its
// per-capture steps live in visualCaptureSession.ts so the tests run the very
// same wiring; `registry` above keeps its existing defaults untouched, so no
// ground-truth session's behavior changes. Note stable 2: a hand is recorded
// on the SECOND consecutive identical COMPLETE capture, not the first.
//
// The visual session's client is a local in-memory recorder wrapped to COUNT
// submitHand() calls (apiClients.ts) - it has no network access at all, so a
// recognised hand can never reach the production API from here.
const visualApiClient = apiClients.visual;
const visualRegistry = createVisualRegistry(visualApiClient);

// Per-capture diagnostics for the visual session. In-memory like the session
// itself: an MV3 service worker that idles out (~30s with no events) is
// restarted with a fresh visualRegistry, which resets all of this -
// workerStartedAt is recorded in every snapshot so a restart between two
// captures is visible rather than silent.
const workerStartedAt = new Date().toISOString();
const visualTabStats = new Map<number, VisualTabStats>();
const visualCaptureContext: VisualCaptureSessionContext = {
  registry: visualRegistry,
  apiClient: visualApiClient,
  apiBackend: apiClients.visualBackend,
  workerStartedAt,
  stats: visualTabStats,
};
const visualSessionLog: VisualSessionSnapshot[] = [];
const VISUAL_SESSION_LOG_LIMIT = 50;

// CRITICAL: an EARLIER version of this file called
// chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }) inside
// onInstalled. That setting is Chrome's own PERSISTED per-extension state,
// not something derived fresh from source on every load - simply deleting
// the code that set it does NOT unset it. Chrome's own docs: "when true,
// clicking the extension's icon will toggle showing the extension's entry
// in the side panel" - and while this is on, chrome.action.onClicked does
// not fire at all (the declarative auto-open behavior replaces the event
// entirely). This is the confirmed, most likely explanation for
// "clicking the icon did nothing, not even a failed capture attempt" - the
// click was still being consumed by the STALE, previously-persisted
// true value, so the onClicked listener below never ran. Setting this to
// false explicitly and unconditionally (every service-worker start, not
// just onInstalled - a stale value survives service-worker restarts too)
// is the fix.
console.log("[VP-capture] disabling openPanelOnActionClick (was previously set true by earlier code; must be explicitly reversed, not just deleted)");
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch((error) => {
  console.error("[VP-capture] setPanelBehavior(false) failed", error);
});

// The Chrome tab the side panel should currently reflect. Kept up to date by
// chrome.tabs.onActivated (below); REQUEST_TRACKER_SNAPSHOT re-queries fresh
// instead of trusting this cache, so a snapshot taken right after a cold
// service-worker start is never wrong even if this hasn't resolved yet.
let activeTabId: number | null = null;

async function refreshActiveTabId(): Promise<number | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;
  } catch {
    activeTabId = null;
  }
  return activeTabId;
}

void refreshActiveTabId(); // best-effort initial value at service-worker startup

/** Push tabId's current state to the panel, but ONLY if tabId is the active tab. */
function broadcastIfActive(tabId: number): void {
  if (tabId !== activeTabId) return;
  chrome.runtime.sendMessage(registry.messageForTab(tabId)).catch(() => {
    // No listener yet (side panel not open) - it asks for a fresh snapshot
    // itself on open (see REQUEST_TRACKER_SNAPSHOT below), so nothing is lost.
  });
}

// Generalized from an earlier version that only recognized "/demo/" by a
// hardcoded pathname check - that predated the Site Adapter Registry and was
// never updated when CasinoPracticeAdapter was added, so the badge silently
// stayed blank on that page even though tracking worked correctly. Now
// reuses the SAME dispatch selectAdapter() already uses for the content
// script, so a future registered adapter's page needs no change here either.
function isTrackedUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return selectAdapter({ hostname: parsed.hostname, pathname: parsed.pathname }) !== null;
  } catch {
    return false;
  }
}

async function updateBadge(tabId: number, url: string | undefined): Promise<void> {
  const active = isTrackedUrl(url);
  await chrome.action.setBadgeText({ tabId, text: active ? "DEMO" : "" });
  if (active) {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#1a7f37" });
  }
}

chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
  void updateBadge(tabId, tab.url);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  activeTabId = tabId;
  // Immediately reflect whatever this tab's session says (its own restored
  // state if it has one, or "not connected" if it doesn't) - the side panel
  // does not need to wait for the next ADAPTER_READING to catch up.
  chrome.runtime.sendMessage(registry.messageForTab(tabId)).catch(() => {});
  chrome.tabs
    .get(tabId)
    .then((tab) => updateBadge(tabId, tab.url))
    .catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  registry.remove(tabId);
  visualRegistry.remove(tabId);
  visualTabStats.delete(tabId);
  if (tabId === activeTabId) {
    activeTabId = null;
    chrome.runtime.sendMessage(registry.messageForTab(null)).catch(() => {});
  }
});

function isAdapterReadingMessage(message: unknown): message is AdapterReadingMessage {
  return Boolean(message) && (message as { type?: unknown }).type === "ADAPTER_READING";
}

function isDemoConnectedMessage(message: unknown): message is DemoConnectedMessage {
  return Boolean(message) && (message as { type?: unknown }).type === "DEMO_CONNECTED";
}

interface RequestSnapshotMessage {
  type: "REQUEST_TRACKER_SNAPSHOT";
}

interface RetryLastHandMessage {
  type: "RETRY_LAST_HAND";
}

function isRequestSnapshotMessage(message: unknown): message is RequestSnapshotMessage {
  return Boolean(message) && (message as { type?: unknown }).type === "REQUEST_TRACKER_SNAPSHOT";
}

function isRetryMessage(message: unknown): message is RetryLastHandMessage {
  return Boolean(message) && (message as { type?: unknown }).type === "RETRY_LAST_HAND";
}

/** A capture result plus what the visual tracker session looked like right after ingesting it. */
export type VisualCaptureResult = CaptureResult & {
  visualSession?: VisualSessionSnapshot;
  /** Every capture's snapshot so far (capped), oldest first. */
  visualSessionLog?: VisualSessionSnapshot[];
};

export type CaptureVisualPracticeResponse =
  | { ok: true; result: VisualCaptureResult }
  | { ok: false; error: string };

export interface VisualCaptureResultMessage {
  type: "VISUAL_CAPTURE_RESULT";
  response: CaptureVisualPracticeResponse;
}

interface RequestVisualCaptureResultMessage {
  type: "REQUEST_VISUAL_CAPTURE_RESULT";
}

function isRequestVisualCaptureResultMessage(message: unknown): message is RequestVisualCaptureResultMessage {
  return Boolean(message) && (message as { type?: unknown }).type === "REQUEST_VISUAL_CAPTURE_RESULT";
}

// captureAndDetect()'s onError can receive chrome.runtime.lastError, which
// is a PLAIN OBJECT ({message: string}) - never `instanceof Error` - so the
// old `error instanceof Error ? error.message : String(error)` fell through
// to String({message:"..."}), which is literally the string "[object
// Object]". That is the exact, confirmed cause of the side panel showing
// "[object Object]" instead of the real failure reason. This handles the
// three shapes onError actually receives: real Error, chrome.runtime.lastError
// (or anything else with a string .message), and, as a last resort, anything
// JSON-serializable (so an unexpected shape is still legible, not "[object
// Object]").
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

// Phase 24's manual debug trigger only - captures whichever tab was just
// clicked into (captureVisibleTab's own constraint: only the active/visible
// tab) and runs region-detection on it. Deliberately NOT wired into
// TabSessionRegistry or the orchestrator - see visualPracticeAdapter.ts's
// module docstring for why this whole path stays outside the regular
// tracking pipeline this phase, and for why everything past this point is
// callback-style rather than async/await (chrome.tabs.query above is
// unaffected - only code causally downstream of the OpenCV.js load is).
//
// WHY THIS IS TRIGGERED BY chrome.action.onClicked, NOT A SIDE-PANEL BUTTON:
// chrome.tabs.captureVisibleTab() requires either <all_urls> or activeTab
// (confirmed: host_permissions matching the tab's URL do NOT satisfy it on
// their own - see https://developer.chrome.com/docs/extensions/reference/api/tabs).
// activeTab only activates in response to specific qualifying user gestures,
// and a click on a button INSIDE an already-open side panel is NOT one of
// them - this is a confirmed, filed Chromium bug (crbug.com/1453437;
// https://groups.google.com/a/chromium.org/g/chromium-extensions/c/DET2SXCFnDg),
// reproduced by multiple independent developers even for direct in-panel
// button clicks, not just "opening" the panel. A toolbar action-icon click
// IS a qualifying gesture, so capture is triggered from there instead -
// this is also why chrome.sidePanel.setPanelBehavior({openPanelOnActionClick})
// was removed above: Chrome does not fire action.onClicked when that
// declarative behavior is active, so the two are mutually exclusive.
let latestVisualCapture: CaptureVisualPracticeResponse | null = null;

function broadcastVisualCaptureResult(response: CaptureVisualPracticeResponse): void {
  latestVisualCapture = response;
  const message: VisualCaptureResultMessage = { type: "VISUAL_CAPTURE_RESULT", response };
  chrome.runtime.sendMessage(message).catch(() => {
    // No listener yet (side panel not open) - it asks for the latest result
    // itself on open via REQUEST_VISUAL_CAPTURE_RESULT, so nothing is lost.
  });
}

// ONE captured frame: capture -> region detection -> recognition -> the
// dedicated visual tracker session -> broadcast. Shared by both triggers
// below (toolbar click, keyboard command) so neither duplicates the other.
function captureVisualFrame(tabId: number): void {
  captureAndDetect(
    tabId,
    (result) => {
      console.log("[VP-capture] detectCardRegions completed", result.diagnostics);
      console.log("[VP-frame] one-frame diagnostic", result.frame);
      // Dedicated visual session (visualRegistry, NOT `registry`) - see that
      // registry's own docstring for why this stays isolated from
      // casino-practice's existing DOM-ground-truth session for this same tab.
      const snapshot = ingestVisualCapture(visualCaptureContext, {
        tabId,
        reading: result.reading,
        layoutFound: result.diagnostics.layoutFound,
        detectedSlots: result.diagnostics.slotsFound.length,
      });
      visualSessionLog.push(snapshot);
      if (visualSessionLog.length > VISUAL_SESSION_LOG_LIMIT) visualSessionLog.shift();
      console.log("[VP-session]", formatSnapshotLine(snapshot));
      broadcastVisualCaptureResult({
        ok: true,
        result: { ...result, visualSession: snapshot, visualSessionLog: [...visualSessionLog] },
      });
      console.log("[VP-capture] response sent (VISUAL_CAPTURE_RESULT broadcast, ok:true)");
    },
    (error) => {
      console.error("[VP-capture] error:", error);
      broadcastVisualCaptureResult({ ok: false, error: describeError(error) });
      console.log("[VP-capture] response sent (VISUAL_CAPTURE_RESULT broadcast, ok:false)");
    },
  );
}

function isCasinoPracticeTab(tab: chrome.tabs.Tab | undefined): tab is chrome.tabs.Tab & { id: number } {
  return Boolean(tab && tab.id && tab.url && tab.url.includes(CASINO_PRACTICE_PATH));
}

console.log("[VP-capture] serviceWorker module evaluated, chrome.action.onClicked listener about to be registered");

chrome.action.onClicked.addListener((tab) => {
  console.log("[VP-capture] request received (chrome.action.onClicked fired)");
  console.log("[VP-capture] active tab:", { id: tab.id, url: tab.url, windowId: tab.windowId });
  if (tab.windowId !== undefined) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch((error) => {
      console.error("[VP-error] sidePanel.open failed", error);
    });
  }
  if (!isCasinoPracticeTab(tab)) {
    console.log("[VP-capture] active tab is not casino-practice - opened panel only, no capture attempted", tab.url);
    return;
  }
  captureVisualFrame(tab.id);
});

// One-frame diagnostic trigger that does NOT open the side panel. The
// toolbar handler above always calls chrome.sidePanel.open(), and an opening
// panel narrows the tab's viewport (found earlier in this project) - so a
// capture taken through it can never be a "panel closed" baseline. A keyboard
// command grants activeTab exactly as a toolbar click does (Chrome's
// documented gesture list includes "executing a keyboard shortcut from the
// commands API"), so captureVisibleTab() works, with no new permission. The
// result is kept in latestVisualCapture; open the side panel afterwards (from
// Chrome's own side-panel menu, not the toolbar icon, which would trigger a
// fresh capture) to read it.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "capture-one-frame") return;
  console.log("[VP-capture] request received (capture-one-frame command) - side panel left as-is");
  if (isCasinoPracticeTab(tab)) {
    captureVisualFrame(tab.id);
    return;
  }
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, ([active]) => {
    if (isCasinoPracticeTab(active)) {
      captureVisualFrame(active.id);
    } else {
      console.log("[VP-capture] active tab is not casino-practice - no capture attempted", active?.url);
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (isAdapterReadingMessage(message)) {
    const tabId = sender.tab?.id;
    if (tabId !== undefined) {
      const session = registry.getOrCreate(tabId);
      session.connection.noteActivity();
      session.orchestrator.ingest(message.reading);
      // checkApi() runs once per NEW session rather than once globally at
      // module load, since each tab now owns its own orchestrator/apiStatus.
      if (session.orchestrator.getState().apiStatus === "idle") void session.orchestrator.checkApi();
      broadcastIfActive(tabId);
    }
    return false;
  }
  if (isDemoConnectedMessage(message)) {
    const tabId = sender.tab?.id;
    if (tabId !== undefined) {
      registry.getOrCreate(tabId).connection.noteActivity();
      broadcastIfActive(tabId); // no game-state change to report, but the connection itself is now newsworthy
    }
    return false;
  }
  if (isRequestSnapshotMessage(message)) {
    void refreshActiveTabId().then((tabId) => sendResponse(registry.messageForTab(tabId)));
    return true; // sendResponse happens asynchronously above
  }
  if (isRetryMessage(message)) {
    void refreshActiveTabId().then((tabId) => {
      const session = tabId !== null ? registry.get(tabId) : undefined;
      void session?.orchestrator.retry();
    });
    return false;
  }
  if (isRequestVisualCaptureResultMessage(message)) {
    sendResponse(latestVisualCapture);
    return false;
  }
  return false;
});

// MUST run here: unconditionally, synchronously, at true top level, AFTER
// every addListener() call above. Two hard constraints, both empirically
// confirmed (a throwaway standalone test extension, not just docs/guesswork
// - see ensureCvLoadStarted()'s docstring in visualPracticeAdapter.ts for
// the full writeup):
//   1. importScripts() of a script not already loaded during this worker's
//      *own* installation is unconditionally rejected once installation
//      ends - Chrome's exact wording is "importScripts() of new scripts
//      after service worker installation is not allowed". This is NOT a
//      timing race to retry past - every call from inside any event
//      listener (chrome.action.onClicked, alarms, etc.), no matter how
//      synchronous or how zero-await, fails 100% of the time. Only a call
//      during the worker's initial top-level script evaluation works.
//   2. A blocking call here (importScripts() synchronously parses/executes
//      the ~10.9MB file, ~50-400ms) does NOT reintroduce the earlier
//      "toolbar click produced no logs at all" bug IF every addListener()
//      call already ran first: registering a listener takes effect
//      immediately, before the subsequent synchronous work finishes, so any
//      event that arrives during this blocking call is queued by Chrome and
//      delivered once the worker's synchronous pass ends - confirmed by
//      forcing a click during/immediately after this exact call ordering
//      and observing it still reach the listener, with cv already cached.
//      A *static* top-level ES import can't be reordered this way (imports
//      always evaluate before the importing module's own body, per spec) -
//      that's what caused the original bug. A plain function call can.
ensureCvLoadStarted();
