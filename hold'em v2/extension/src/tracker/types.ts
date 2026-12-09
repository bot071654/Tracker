/**
 * Types owned by the Tracker Orchestrator (extension/src/tracker/). Not to
 * be confused with core/types.ts (the Phase 5 data contracts) or
 * adapters/types.ts (the SiteAdapter boundary) - this file is specifically
 * the orchestrator's own view-state and wire-format shapes.
 */

import type { HandRecord } from "../core/handRecord";
import type { RoundTimings } from "../core/types";
import type { CardSlot, Phase } from "../core/types";
import type { PlayerDecision } from "../core/scenarioEngine";

export type ApiStatus = "idle" | "checking" | "connected" | "disconnected";

/** The outcome of the most recent completed hand, for the side panel. */
export type LastHandStatus =
  | { status: "none" }
  | { status: "pending"; fingerprint: string }
  | { status: "saved"; fingerprint: string; id?: number }
  | { status: "duplicate"; fingerprint: string }
  | { status: "error"; fingerprint: string; message: string };

/** What the orchestrator publishes after every ingest() call. */
export interface TrackerViewState {
  phase: Phase;
  roundId: number;
  cards: Record<CardSlot, string | null>;
  apiStatus: ApiStatus;
  lastHand: LastHandStatus;
  /**
   * scenarioEngine.ts's PLAY/DON'T_PLAY decision for the current player +
   * flop cards, or null before both are fully known (Phase 13). Recomputed
   * fresh on every ingest() - see tracker.ts's ingest() for why this calls
   * detectPlayerDecision() directly rather than evaluateRound()/gateSlots().
   */
  scenarioDecision: PlayerDecision | null;
  /**
   * scenarios.ts's decidePreround() ANTE/SKIP decision for the round about
   * to start, from the in-memory round history (Phase 14). null until at
   * least one hand has been successfully saved this session - see
   * tracker.ts's computePreroundDecision().
   */
  preroundAction: "ante" | "skip" | null;
  /** The matched rule's name, or "default rule" when none matched. null iff preroundAction is null. */
  preroundReason: string | null;
}

export function initialViewState(): TrackerViewState {
  const cards = {} as Record<CardSlot, string | null>;
  return {
    phase: "WAITING",
    roundId: 0,
    cards,
    apiStatus: "idle",
    lastHand: { status: "none" },
    scenarioDecision: null,
    preroundAction: null,
    preroundReason: null,
  };
}

/**
 * The wire format POSTed to /api/hands - exactly
 * poker.hand_record.build_hand_record()'s field names (see
 * backend/app/main.py's HandRecordIn), not the TS HandRecord's camelCase
 * summary fields. This is the one place that translation happens.
 */
export interface ApiHandPayload {
  player_1: string;
  player_2: string;
  flop_1: string;
  flop_2: string;
  flop_3: string;
  turn: string;
  river: string;
  dealer_1: string;
  dealer_2: string;
  player_hand: string;
  dealer_hand: string;
  winner: "Player" | "Dealer" | "Tie";
  dealer_qualified: boolean;
  hand_fingerprint: string;
  round_started_at: string | null;
  deal_to_flop_seconds: number | null;
  flop_to_showdown_seconds: number | null;
  round_seconds: number | null;
  seconds_since_previous_round: number | null;
}

export function toApiPayload(record: HandRecord, timings: RoundTimings): ApiHandPayload {
  return {
    player_1: record.player_1,
    player_2: record.player_2,
    flop_1: record.flop_1,
    flop_2: record.flop_2,
    flop_3: record.flop_3,
    turn: record.turn,
    river: record.river,
    dealer_1: record.dealer_1,
    dealer_2: record.dealer_2,
    player_hand: record.playerHand,
    dealer_hand: record.dealerHand,
    winner: record.winner,
    dealer_qualified: record.dealerQualified,
    hand_fingerprint: record.handFingerprint,
    round_started_at: timings.roundStartedAt ? timings.roundStartedAt.toISOString() : null,
    deal_to_flop_seconds: timings.dealToFlopSeconds,
    flop_to_showdown_seconds: timings.flopToShowdownSeconds,
    round_seconds: timings.roundSeconds,
    seconds_since_previous_round: timings.secondsSincePreviousRound,
  };
}
