/**
 * Generic site-adapter runner: polls any SiteAdapter, deduplicates unchanged
 * readings, and relays them (plus a periodic "still alive" connection
 * announcement) via an injected `send` callback.
 *
 * No direct chrome.* dependency - `send` is the only way this module talks
 * to the outside world, so it is fully unit-testable without mocking the
 * extension APIs at all (the same discipline already used for
 * ConnectionTracker/TabSessionRegistry in background/).
 *
 * WIRE CONTRACT UNCHANGED: the message shapes and type strings sent here
 * (ADAPTER_READING, DEMO_CONNECTED) are exactly what background/serviceWorker.ts
 * already listens for. This runner is adapter-agnostic, but the message
 * names themselves are not renamed in this phase - see the Site Adapter
 * Registry phase report for why (avoiding an unrelated serviceWorker.ts
 * change). A future phase adding a second real site may want to generalize
 * "DEMO_CONNECTED" to something like "ADAPTER_CONNECTED"; not done here.
 */

import type { AdapterReading, SiteAdapter } from "../adapters/types";

export interface AdapterReadingMessage {
  type: "ADAPTER_READING";
  reading: AdapterReading;
}

export interface DemoConnectedMessage {
  type: "DEMO_CONNECTED";
}

export type RunnerMessage = AdapterReadingMessage | DemoConnectedMessage;

export interface RunSiteAdapterOptions {
  /** How often to poll the adapter for a fresh reading. */
  pollIntervalMs?: number;
  /**
   * How often to announce liveness, independent of whether the reading
   * changed. Deliberately separate from pollIntervalMs - it only signals
   * "a content script is alive," not card state, so it can be much slower.
   */
  heartbeatIntervalMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 2000;

export interface SiteAdapterRunnerHandle {
  /** Stops both timers and calls the adapter's own stop(). Idempotent-safe to call once. */
  stop(): void;
}

/**
 * Start polling `adapter` and relaying its output via `send`. Returns a
 * handle to stop the runner (clears both intervals, calls adapter.stop()).
 */
export function runSiteAdapter(
  adapter: SiteAdapter,
  send: (message: RunnerMessage) => void,
  options: RunSiteAdapterOptions = {},
): SiteAdapterRunnerHandle {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;

  adapter.start();

  function announceConnected(): void {
    send({ type: "DEMO_CONNECTED" });
  }

  let lastSignature: string | null = null;

  function poll(): void {
    const reading = adapter.read();

    // Change-detection only reduces message volume; it does not affect
    // correctness for a ground-truth adapter configured with
    // clearFrames=1/confirmFrames=1 downstream (see tracker/tracker.ts) - a
    // single received sample is already sufficient to drive every
    // transition, so repeats add nothing.
    const signature = JSON.stringify(reading);
    if (signature === lastSignature) return;
    lastSignature = signature;

    send({ type: "ADAPTER_READING", reading });
  }

  announceConnected();
  const heartbeatId = setInterval(announceConnected, heartbeatIntervalMs);

  const pollId = setInterval(poll, pollIntervalMs);
  poll();

  return {
    stop(): void {
      clearInterval(heartbeatId);
      clearInterval(pollId);
      adapter.stop();
    },
  };
}
