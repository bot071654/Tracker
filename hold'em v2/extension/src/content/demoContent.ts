/**
 * Content script injected only on the local demo page (see manifest.json's
 * content_scripts.matches - scoped to http(s)://localhost|127.0.0.1/demo/*,
 * nothing broader).
 *
 * Site Adapter Registry phase: this file's job has shrunk to "pick the
 * adapter for this page (selectAdapter, adapters/registry.ts) and wire its
 * output to chrome.runtime.sendMessage." The poll/heartbeat/dedup machinery
 * that used to live directly here is now the generic, adapter-agnostic
 * runSiteAdapter() (./runSiteAdapter.ts), reusable by a future authorized
 * site's own content script without copy-pasting this file. Behavior,
 * timing, and every message sent are UNCHANGED by this refactor.
 *
 * Earlier history, still true: the Tracker Orchestrator (src/tracker/) owns
 * phase derivation and round identity alone - this script contains no
 * core/orchestration logic (Phase 8, sections 2-3), and no screenshots, OCR,
 * or pixel matching - DemoAdapter reads DOM data attributes only (see
 * adapters/demo/demoAdapter.ts).
 *
 * "Extension context invalidated" handling: content scripts already
 * injected into an open tab are NOT torn down or re-injected when the
 * extension itself is reloaded/updated - only a page navigation/refresh
 * does that. So a content-script instance from a previous extension load
 * can keep running indefinitely in an already-open tab, its runSiteAdapter
 * poll/heartbeat timers (every 250ms/2000ms) still firing and still calling
 * `send`, even though the extension context it was injected under no
 * longer exists. `chrome.runtime.sendMessage()` in that state does not
 * just reject - Chrome documents it as able to throw SYNCHRONOUSLY, which
 * bypasses a `.catch()` entirely and surfaces as an uncaught error (exactly
 * "Uncaught Error: Extension context invalidated" seen in chrome://extensions'
 * Errors page). This context can never recover - only a fresh page load
 * creates a new, valid content-script instance - so instead of merely
 * swallowing each repeat error forever, `stop()` is called the moment
 * invalidation is detected, ending the runner for good.
 *
 * `guardedSend` below is the actual guard, extracted as a standalone,
 * dependency-injected function specifically so it is unit-testable without
 * a real browser - see __tests__/demoContent.test.ts, which drives it
 * through every invalidation shape (id undefined, sendMessage throwing
 * synchronously, sendMessage rejecting asynchronously, and the normal
 * working case) and asserts nothing ever escapes uncaught. This is the
 * same "keep chrome.* / IO at the edge, injected into pure testable logic"
 * discipline already used for runSiteAdapter.ts, ApiClient, etc.
 */

import { selectAdapter } from "../adapters/registry";
import { VIEWPORT_METRICS_REQUEST, collectViewportMetrics } from "../adapters/visualPractice/viewportMetrics";
import { runSiteAdapter, type RunnerMessage } from "./runSiteAdapter";

// Re-exported so background/serviceWorker.ts's existing
// `import type {...} from "../content/demoContent"` keeps working unchanged -
// the message contract itself didn't move, just its implementation.
export type { AdapterReadingMessage, DemoConnectedMessage } from "./runSiteAdapter";

/** The minimal slice of the chrome.runtime surface guardedSend needs - lets tests inject a fake. */
export interface MinimalRuntime {
  readonly id: string | undefined;
  sendMessage(message: unknown): Promise<unknown>;
}

/**
 * Sends one message, treating extension-context invalidation as a terminal
 * condition (calls `stop`) rather than an error to merely swallow. Every
 * branch is inside the ONE try/catch, including the `runtime.id` read
 * itself - Chrome's own docs only promise that property reads as
 * `undefined` once invalidated, never that reading it is 100% guaranteed
 * not to throw, so an earlier version of this guard that read `.id` BEFORE
 * the try/catch had the same class of gap as the original bug it fixed.
 */
export function guardedSend(message: RunnerMessage, runtime: MinimalRuntime, stop: () => void): void {
  try {
    if (!runtime.id) {
      console.warn("[DC-invalidated] chrome.runtime.id is falsy - stopping this instance", message.type);
      stop();
      return;
    }
    runtime.sendMessage(message).catch((error: unknown) => {
      // No listener yet - harmless, the next poll/heartbeat will retry.
      console.log("[DC-send-rejected] (usually harmless - no listener yet)", message.type, error);
    });
  } catch (error) {
    // Extension context invalidated (or any other synchronous throw from
    // the two operations above) - see the module docstring. This context
    // can never recover, so stop polling entirely rather than repeating
    // this on every future tick.
    console.error("[DC-invalidated] threw synchronously - stopping this instance", message.type, error);
    stop();
  }
}

const adapter = selectAdapter(window.location);

if (adapter) {
  console.log("[DC-init] content script instance starting", { url: window.location.href, siteId: adapter.siteId });
  let handle: ReturnType<typeof runSiteAdapter> | undefined;
  handle = runSiteAdapter(adapter, (message) => guardedSend(message, chrome.runtime, () => handle?.stop()));

  // One-frame capture diagnostic (adapters/visualPractice/frameDiagnostic.ts):
  // the service worker cannot see this page's viewport size or
  // devicePixelRatio, so it asks for them just before capturing. Read-only,
  // geometry only - see viewportMetrics.ts. Does not touch the adapter or
  // the polling above.
  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message && (message as { type?: unknown }).type === VIEWPORT_METRICS_REQUEST) {
        sendResponse(collectViewportMetrics(window, document));
      }
      return false;
    });
  } catch (error) {
    console.warn("[DC-metrics] could not register the viewport-metrics responder", error);
  }
}
