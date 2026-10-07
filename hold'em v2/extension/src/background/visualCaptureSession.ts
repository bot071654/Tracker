/**
 * The dedicated visual tracker session's real wiring, in one place that
 * both serviceWorker.ts and the tests call - so a test of "what happens when
 * the same COMPLETE frame is captured twice" runs the exact configuration and
 * per-capture steps the extension runs, not a hand-copied approximation.
 *
 * Moved out of serviceWorker.ts unchanged (same config values, same call
 * order); nothing about the session's behaviour differs.
 *
 * WHEN A HAND IS RECORDED. stableFramesRequired is 2, so a hand is submitted
 * on the SECOND consecutive capture that reads the same nine cards, not the
 * first: capture #1 of a complete table only arms the check (count 1 of 2,
 * nothing submitted), capture #2 is the first eligible submission, and every
 * identical capture after that is a no-op. The value is deliberate: a noisy
 * source should not record a hand off a single frame that might be a
 * misread (Python's own default is also 2).
 */

import type { AdapterReading } from "../adapters/types";
import { TabSessionRegistry } from "./tabSessions";
import {
  ingestFrameAndSnapshot,
  type CountingApiClient,
  type VisualSessionSnapshot,
  type VisualTabStats,
} from "./visualSessionSnapshot";

/**
 * The noisier CardMemory/stableCompletion tuning TrackerOrchestratorConfig's
 * own docstring documents for "a future adapter backed by noisy
 * recognition" (Python's own defaults). Applies to the visual session only;
 * ground-truth DOM sessions keep the 1/1/1 defaults.
 */
export const VISUAL_SESSION_TRACKER_CONFIG = {
  clearFrames: 10,
  confirmFrames: 2,
  stableFramesRequired: 2,
  // Phase 28A: a new hand that replaces a finished one in place - no empty frames, even with shared hole
  // cards - is recognised by 3+ slots CONFIDENTLY contradicting the held hand, with the same fresh cards,
  // in 2 consecutive frames (core/memory.ts's HandBoundaryConfig). Without it the per-slot votes flip at
  // different frames and a composite of both hands is held and submitted.
  handBoundary: { minSlots: 3, frames: 2 },
  // Phase 28B: a refused read (confident: false) still votes and can be the selected card, but a hand is only
  // submitted once every selected card has been read confidently at least once (CardMemory.unanchoredSlots()).
  requireConfidentAnchors: true,
  // Phases 28C + 29: a hand is only submitted on a frame that shows all nine cards, each exactly the card memory holds (no slot
  // where a replaced hand's votes still outweigh the table, and none that the frame does not show), so an in-place swap
  // cannot be recorded as a mixture.
  requireFrameAgreement: true,
  // Phase 28E: the 2-card PLAYER stage yields no layout, so a visual session never sees a deal, and a worker restart
  // mid-hand starts it on a hand already under way. A timing is only sent when the moments it spans were observed;
  // the rest are null (TimingObservation), never a 0 or a first-frame time presented as the start.
  maskUnobservedTimings: true,
} as const;

/**
 * A registry separate from the DOM one, with NO historyStore override (the
 * tracker's in-memory default): createChromeHistoryStore() uses one fixed
 * chrome.storage.local key, so passing it here would silently share
 * persisted pre-round history with the DOM sessions.
 */
export function createVisualRegistry(apiClient: CountingApiClient): TabSessionRegistry {
  return new TabSessionRegistry({ apiClient, ...VISUAL_SESSION_TRACKER_CONFIG });
}

export interface VisualCaptureSessionContext {
  registry: TabSessionRegistry;
  apiClient: CountingApiClient;
  apiBackend: string;
  workerStartedAt: string;
  stats: Map<number, VisualTabStats>;
}

export interface VisualCaptureInput {
  tabId: number;
  reading: AdapterReading;
  layoutFound: boolean;
  detectedSlots: number;
  now?: Date;
}

/** One captured frame into the tab's visual session; returns what the session looked like after it. */
export function ingestVisualCapture(context: VisualCaptureSessionContext, input: VisualCaptureInput): VisualSessionSnapshot {
  const { tabId } = input;
  const session = context.registry.getOrCreate(tabId);
  session.connection.noteActivity();
  // Same once-per-new-session health check the DOM path does - here against
  // the local recorder, so it never leaves the browser. (It is why capture
  // #1 of a session reports api:checking and later captures api:connected.)
  if (session.orchestrator.getState().apiStatus === "idle") void session.orchestrator.checkApi();

  const stats = context.stats.get(tabId) ?? { captures: 0, submits: 0 };
  context.stats.set(tabId, stats);

  return ingestFrameAndSnapshot({
    tabId,
    orchestrator: session.orchestrator,
    apiClient: context.apiClient,
    apiBackend: context.apiBackend,
    stats,
    reading: input.reading,
    layoutFound: input.layoutFound,
    detectedSlots: input.detectedSlots,
    workerStartedAt: context.workerStartedAt,
    now: input.now,
  });
}
