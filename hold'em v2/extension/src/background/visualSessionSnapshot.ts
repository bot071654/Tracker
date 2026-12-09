/**
 * Read-only visibility into the dedicated visual tracker session after each
 * captured frame (serviceWorker.ts's visualRegistry): how many captures it
 * has taken, what phase/round it is in, the nine cards its CardMemory holds,
 * whether this frame started a hand or advanced the round, how many
 * submissions it has made, and the last-hand / duplicate status.
 *
 * Observes the tracker only. TrackerOrchestrator, CardMemory and the
 * duplicate logic are used exactly as they are - nothing here changes how
 * they behave; the submit count comes from wrapping the ApiClient the
 * session was already given.
 *
 * Pure (no chrome.*), so it runs against the real TrackerOrchestrator in
 * unit tests, and serviceWorker.ts only has to call ingestFrameAndSnapshot().
 */

import type { ApiClient } from "../tracker/apiClient";
import type { TrackerOrchestrator } from "../tracker/tracker";
import type { LastHandStatus, TrackerViewState } from "../tracker/types";
import type { AdapterReading } from "../adapters/types";
import type { CardSlot, Phase } from "../core/types";
import { CARD_SLOTS } from "../core/state";

export interface CountingApiClient extends ApiClient {
  /** How many times submitHand() has been called through this client. */
  readonly submitAttempts: number;
}

/** Wraps an ApiClient to count submitHand() calls; every call is forwarded unchanged. */
export function countingApiClient(inner: ApiClient): CountingApiClient {
  let submitAttempts = 0;
  return {
    get submitAttempts() {
      return submitAttempts;
    },
    checkHealth: () => inner.checkHealth(),
    submitHand: (payload) => {
      // TrackerOrchestrator.submit() reaches this synchronously inside
      // ingest() (its first await is the call itself), so a count taken
      // before and after ingest() is exact for that one frame.
      submitAttempts += 1;
      return inner.submitHand(payload);
    },
  };
}

/** Running totals for one tab's visual session. Mutated by ingestFrameAndSnapshot(). */
export interface VisualTabStats {
  captures: number;
  submits: number;
}

export interface VisualSessionSnapshot {
  tabId: number;
  /** 1-based count of frames this tab's visual session has ingested. */
  captureCount: number;
  at: string;
  /** When the service worker that produced this snapshot started. A change between captures means it was restarted and the session state reset. */
  workerStartedAt: string;
  layoutFound: boolean;
  /** How many of the nine slots region detection found in this frame. */
  detectedSlots: number;
  phaseBefore: Phase;
  phaseAfter: Phase;
  roundIdBefore: number;
  /** The tracker's round id (CardMemory generation). */
  roundId: number;
  roundAdvanced: boolean;
  /** This frame made a hand appear (WAITING -> cards) or replaced the previous hand with a new one. */
  newHandStarted: boolean;
  /** The nine cards the session's CardMemory currently holds (null = none held for that slot). */
  cards: Record<CardSlot, string | null>;
  /** Cumulative submitHand() calls made by this tab's visual session. */
  submitCount: number;
  submitsThisFrame: number;
  lastHand: LastHandStatus;
  duplicate: boolean;
  apiStatus: TrackerViewState["apiStatus"];
  /** Which backend this session's submissions go to (e.g. "local-recording": no network). */
  apiBackend: string;
}

export interface FrameIngest {
  tabId: number;
  orchestrator: Pick<TrackerOrchestrator, "ingest" | "getState">;
  apiClient: CountingApiClient;
  apiBackend: string;
  stats: VisualTabStats;
  reading: AdapterReading;
  layoutFound: boolean;
  detectedSlots: number;
  workerStartedAt: string;
  now?: Date;
}

/** Feeds one captured frame to the session's real orchestrator and describes what that did. */
export function ingestFrameAndSnapshot(input: FrameIngest): VisualSessionSnapshot {
  const { orchestrator, apiClient, stats } = input;
  const before = orchestrator.getState();
  const submitsBefore = apiClient.submitAttempts;

  orchestrator.ingest(input.reading);

  const after = orchestrator.getState();
  const submitsThisFrame = apiClient.submitAttempts - submitsBefore;
  stats.captures += 1;
  stats.submits += submitsThisFrame;

  const roundAdvanced = after.roundId !== before.roundId;
  const handNowOnTable = after.phase !== "WAITING";
  const cards = {} as Record<CardSlot, string | null>;
  for (const slot of CARD_SLOTS) cards[slot] = after.cards[slot] ?? null;

  return {
    tabId: input.tabId,
    captureCount: stats.captures,
    at: (input.now ?? new Date()).toISOString(),
    workerStartedAt: input.workerStartedAt,
    layoutFound: input.layoutFound,
    detectedSlots: input.detectedSlots,
    phaseBefore: before.phase,
    phaseAfter: after.phase,
    roundIdBefore: before.roundId,
    roundId: after.roundId,
    roundAdvanced,
    newHandStarted: handNowOnTable && (before.phase === "WAITING" || roundAdvanced),
    cards,
    submitCount: stats.submits,
    submitsThisFrame,
    lastHand: after.lastHand,
    duplicate: after.lastHand.status === "duplicate",
    apiStatus: after.apiStatus,
    apiBackend: input.apiBackend,
  };
}

function cardsLine(cards: Record<CardSlot, string | null>): string {
  const pick = (slots: readonly CardSlot[]) => slots.map((slot) => cards[slot] ?? "--").join(" ");
  return `P[${pick(["player_1", "player_2"])}] B[${pick(["flop_1", "flop_2", "flop_3", "turn", "river"])}] D[${pick(["dealer_1", "dealer_2"])}]`;
}

/** One compact, copyable line per capture. */
export function formatSnapshotLine(s: VisualSessionSnapshot): string {
  const phase = s.phaseBefore === s.phaseAfter ? s.phaseAfter : `${s.phaseBefore}>${s.phaseAfter}`;
  const round = s.roundAdvanced ? `${s.roundIdBefore}>${s.roundId}` : String(s.roundId);
  const time = s.at.slice(11, 19);
  const worker = s.workerStartedAt.slice(11, 19);
  return [
    `#${s.captureCount} ${phase}`,
    `round ${round}`,
    `detected ${s.detectedSlots}/9${s.layoutFound ? "" : " (no layout)"}`,
    cardsLine(s.cards),
    `newHand:${s.newHandStarted ? "YES" : "no"} roundAdvanced:${s.roundAdvanced ? "YES" : "no"}`,
    `submits ${s.submitCount} (+${s.submitsThisFrame})`,
    `lastHand:${s.lastHand.status} duplicate:${s.duplicate ? "YES" : "no"}`,
    `api:${s.apiStatus} (${s.apiBackend})`,
    `at ${time} worker ${worker}`,
  ].join(" | ");
}

export function formatSnapshotLog(snapshots: readonly VisualSessionSnapshot[]): string {
  return snapshots.map(formatSnapshotLine).join("\n");
}
