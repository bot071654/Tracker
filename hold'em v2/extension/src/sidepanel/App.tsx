/**
 * Side Panel shell. Phase 8 adds API status and last-hand status on top of
 * Phase 7's connection/phase/round/cards display - nothing else changes
 * (no redesign, per section 14).
 *
 * Listens for TRACKER_STATE_UPDATE broadcasts from the service worker's
 * TrackerOrchestrator, and asks for one snapshot on mount so the panel
 * shows the current state immediately rather than waiting for the next
 * hand-state change.
 *
 * Connection-lifecycle fix: both the live broadcast AND the on-mount
 * snapshot response now carry the SAME `receivedAt` (from the service
 * worker's ConnectionTracker - background/connectionState.ts), and both are
 * fed through the one `applyTrackerState` function below. Previously the
 * snapshot-response handler updated `state` but never `lastMessageAt`, so a
 * panel opened before the first card change stayed stuck on "Waiting for
 * demo page..." even once it had a perfectly valid snapshot - this is the
 * bug that fix closes, purely in this display layer.
 */

import { useEffect, useState } from "react";
import { CARD_SLOTS } from "../core/state";
import type { TrackerStateMessage } from "../background/connectionState";
import type { TrackerViewState } from "../tracker/types";
import { formatSnapshotLog, type VisualSessionSnapshot } from "../background/visualSessionSnapshot";

function isTrackerStateMessage(message: unknown): message is TrackerStateMessage {
  return Boolean(message) && (message as { type?: unknown }).type === "TRACKER_STATE_UPDATE";
}

// Phase 24 debug tool's message shape (background/serviceWorker.ts). Capture
// is triggered by clicking the extension's TOOLBAR ICON, not a button in
// here - see serviceWorker.ts's chrome.action.onClicked docstring for why
// (a confirmed Chromium bug means activeTab does not grant
// captureVisibleTab() access for gestures originating inside an already-open
// side panel, even direct button clicks - only a toolbar-icon click
// qualifies). This panel only displays whatever the icon-click produced.
interface CaptureVisualPracticeResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface VisualCaptureResultMessage {
  type: "VISUAL_CAPTURE_RESULT";
  response: CaptureVisualPracticeResponse;
}

function isVisualCaptureResultMessage(message: unknown): message is VisualCaptureResultMessage {
  return Boolean(message) && (message as { type?: unknown }).type === "VISUAL_CAPTURE_RESULT";
}

const STALE_AFTER_MS = 5000;

const API_LABEL: Record<TrackerViewState["apiStatus"], string> = {
  idle: "Idle",
  checking: "Checking...",
  connected: "Connected",
  disconnected: "Disconnected",
};

const API_COLOR: Record<TrackerViewState["apiStatus"], string> = {
  idle: "#888",
  checking: "#b8860b",
  connected: "#1a7f37",
  disconnected: "#b42318",
};

const SCENARIO_COLOR: Record<string, string> = {
  PLAY: "#1a7f37",
  "DON'T_PLAY": "#b42318",
};

const PREROUND_COLOR: Record<string, string> = {
  ante: "#1a7f37",
  skip: "#b42318",
};

function lastHandLabel(state: TrackerViewState["lastHand"]): string {
  switch (state.status) {
    case "none":
      return "--";
    case "pending":
      return "Pending...";
    case "saved":
      return `Saved${state.id !== undefined ? ` (#${state.id})` : ""}`;
    case "duplicate":
      return "Duplicate (already recorded)";
    case "error":
      return `Error: ${state.message}`;
    default:
      return "--";
  }
}

export function App() {
  const [state, setState] = useState<TrackerViewState | null>(null);
  const [lastMessageAt, setLastMessageAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [visualCapture, setVisualCapture] = useState<{ text: string; ok: boolean; log: string | null } | null>(null);

  useEffect(() => {
    // Shared by the live broadcast listener AND the on-mount snapshot
    // response, so the two paths can never disagree about connection state
    // (see the module docstring - this is the fix itself).
    function applyTrackerState(message: TrackerStateMessage): void {
      setState(message.state);
      setLastMessageAt(message.receivedAt);
    }

    function applyVisualCapture(response: CaptureVisualPracticeResponse | null): void {
      if (!response) {
        setVisualCapture(null);
        return;
      }
      const sessionLog = response.ok
        ? (response.result as { visualSessionLog?: VisualSessionSnapshot[] } | undefined)?.visualSessionLog
        : undefined;
      setVisualCapture({
        ok: response.ok,
        text: response.ok ? JSON.stringify(response.result, null, 2) : (response.error ?? "Unknown error"),
        log: sessionLog && sessionLog.length > 0 ? formatSnapshotLog(sessionLog) : null,
      });
    }

    function handleMessage(message: unknown): void {
      if (isTrackerStateMessage(message)) applyTrackerState(message);
      if (isVisualCaptureResultMessage(message)) applyVisualCapture(message.response);
    }
    chrome.runtime.onMessage.addListener(handleMessage);

    chrome.runtime
      .sendMessage({ type: "REQUEST_TRACKER_SNAPSHOT" })
      .then((response: unknown) => {
        if (isTrackerStateMessage(response)) applyTrackerState(response);
      })
      .catch(() => {
        // Service worker not ready yet - the next broadcast will arrive normally.
      });

    // Shows whatever the LAST toolbar-icon-click capture produced, if any -
    // e.g. reopening the panel after it was closed during a capture.
    chrome.runtime
      .sendMessage({ type: "REQUEST_VISUAL_CAPTURE_RESULT" })
      .then((response: unknown) => applyVisualCapture(response as CaptureVisualPracticeResponse | null))
      .catch(() => {
        // Service worker not ready yet - a later icon click will broadcast normally.
      });

    return () => chrome.runtime.onMessage.removeListener(handleMessage);
  }, []);

  // Re-render every second so "Connected to demo page" correctly goes stale
  // if the content script's messages stop arriving.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const demoConnected = lastMessageAt !== null && now - lastMessageAt < STALE_AFTER_MS;

  function retry(): void {
    chrome.runtime.sendMessage({ type: "RETRY_LAST_HAND" }).catch(() => {});
  }

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: 12, fontSize: 14, color: "#111" }}>
      <h1 style={{ fontSize: 16, marginBottom: 8 }}>Hold'em Tracker</h1>

      <p>
        Connection:{" "}
        <strong style={{ color: demoConnected ? "#1a7f37" : "#888" }}>
          {demoConnected ? "Connected to demo page" : "Waiting for demo page..."}
        </strong>
      </p>
      <p>
        API:{" "}
        <strong style={{ color: API_COLOR[state?.apiStatus ?? "idle"] }}>
          {API_LABEL[state?.apiStatus ?? "idle"]}
        </strong>
      </p>
      <p>
        Phase: <strong>{state?.phase ?? "--"}</strong>
      </p>
      <p>
        Round: <strong>{state?.roundId ?? "--"}</strong>
      </p>

      <table style={{ borderCollapse: "collapse", marginTop: 8 }}>
        <tbody>
          <tr>
            {CARD_SLOTS.map((slot) => (
              <td key={slot} style={{ padding: 4, border: "1px solid #ccc", textAlign: "center" }}>
                <div style={{ fontSize: 10, color: "#666" }}>{slot}</div>
                <div style={{ fontWeight: 700 }}>{state?.cards[slot] ?? "--"}</div>
              </td>
            ))}
          </tr>
        </tbody>
      </table>

      <p style={{ marginTop: 12 }}>
        Scenario:{" "}
        <strong style={{ color: state?.scenarioDecision ? SCENARIO_COLOR[state.scenarioDecision.decision] : "#888" }}>
          {state?.scenarioDecision ? state.scenarioDecision.decision : "--"}
        </strong>
        {state?.scenarioDecision && (
          <span style={{ display: "block", fontSize: 12, color: "#666" }}>
            {state.scenarioDecision.detectedHand} - {state.scenarioDecision.reason}
          </span>
        )}
      </p>

      <p style={{ marginTop: 12 }}>
        Pre-round:{" "}
        <strong style={{ color: state?.preroundAction ? PREROUND_COLOR[state.preroundAction] : "#888" }}>
          {state?.preroundAction ? state.preroundAction.toUpperCase() : "--"}
        </strong>
        {state?.preroundReason && (
          <span style={{ display: "block", fontSize: 12, color: "#666" }}>{state.preroundReason}</span>
        )}
      </p>

      <p style={{ marginTop: 12 }}>
        Last hand: <strong>{lastHandLabel(state?.lastHand ?? { status: "none" })}</strong>
        {state?.lastHand.status === "error" && (
          <button style={{ marginLeft: 8 }} onClick={retry}>
            Retry
          </button>
        )}
      </p>

      {!demoConnected && (
        <p style={{ marginTop: 12, fontSize: 12, color: "#888" }}>
          Open a local practice page in a tab to see live state here - either
          extension/demo/index.html or extension/casino-practice/index.html, served over
          http://localhost or http://127.0.0.1.
        </p>
      )}

      <hr style={{ margin: "16px 0", border: "none", borderTop: "1px solid #ddd" }} />
      <p style={{ fontSize: 12, color: "#888", marginBottom: 4 }}>
        Read-only capture diagnostic (region detection + card recognition) - not part of regular
        tracking. To capture: make casino-practice the active tab, then either click the Hold'em
        Tracker toolbar icon (opens this panel) or press Alt+Shift+K (captures with this panel
        left closed; open it afterwards from Chrome's side-panel menu to read the result). Not a
        button in this panel - Chrome only grants capture access to the icon click or the shortcut.
      </p>
      {visualCapture?.log && (
        <>
          <p style={{ fontSize: 12, color: "#888", margin: "8px 0 4px" }}>
            Visual tracker session - one line per capture (select all and copy):
          </p>
          <pre
            style={{
              padding: 8,
              fontSize: 11,
              maxHeight: 220,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              background: "#f4f7fb",
              border: "1px solid #3b6ea5",
              userSelect: "all",
            }}
          >
            {visualCapture.log}
          </pre>
        </>
      )}
      {visualCapture && (
        <pre
          style={{
            marginTop: 8,
            padding: 8,
            fontSize: 11,
            maxHeight: 200,
            overflow: "auto",
            background: visualCapture.ok ? "#f0f7f0" : "#fdf0ef",
            border: `1px solid ${visualCapture.ok ? "#1a7f37" : "#b42318"}`,
          }}
        >
          {visualCapture.text}
        </pre>
      )}
    </main>
  );
}
