/**
 * Core data contracts, from the Phase 5 specification (derived from
 * core/cards.py, core/state.py, core/memory.py, core/rounds.py, and
 * tracker.py's "update" event payload in the Python reference implementation).
 *
 * Compile-time only - no runtime values live here. See state.ts for the
 * runtime slot/phase constants.
 */

// -- Slot model ---------------------------------------------------------
// Exact names from config/settings.py (CARD_SLOTS) and core/state.py
// (PLAYER_SLOTS / FLOP_SLOTS / DEALER_SLOTS). Do not rename.

export type PlayerSlot = "player_1" | "player_2";
export type FlopSlot = "flop_1" | "flop_2" | "flop_3";
export type DealerSlot = "dealer_1" | "dealer_2";
export type BoardSlot = FlopSlot | "turn" | "river";
export type CardSlot = PlayerSlot | FlopSlot | "turn" | "river" | DealerSlot;

// -- Game phase -------------------------------------------------------------
// core/state.py's six constants. String values kept identical to the
// Python literals so logs/behavior stay comparable.

export type Phase =
  | "WAITING"
  | "PLAYER_CARDS"
  | "FLOP"
  | "TURN"
  | "RIVER"
  | "COMPLETE";

// -- Card confirmation vocabulary --------------------------------------------
// core/cards.py's six statuses.

export type CardStatus =
  | "EMPTY"
  | "UNKNOWN"
  | "AMBIGUOUS"
  | "CONFIRMING"
  | "CONFIRMED"
  | "HELD";

// -- CardRead -----------------------------------------------------------
// Strict subset of recognition/card_recognizer.py's read_slot() output -
// only the fields core/cards.py's card_status() actually consumes.
// Deliberately excluded (recognition/diagnostic-only, not part of this
// contract): ratio, rank_confidence, suit_confidence, detail, per-slot ms,
// dealer_face.

export interface CardRead {
  /** Whether this slot's region shows a card at all this poll. */
  present: boolean;
  /** Recognised card in hand-evaluator notation ("8D", "10H", "AS"), or null. */
  card: string | null;
  /** 0.0-1.0. Meaning is recognition-mechanism-specific; required regardless. */
  confidence: number;
  /** Whether `confidence` (and, if present, the margins) cleared the acceptance bar. */
  confident: boolean;
  /**
   * 0.0-1.0. How far the winning rank beat the second-best rank candidate.
   * RECOGNITION-SPECIFIC: only meaningful for a recognizer that scores
   * multiple rank candidates (template matching). Omit for a ground-truth
   * adapter - cardStatus already treats its absence as "not applicable."
   */
  rankMargin?: number;
  /** Same as rankMargin, for the suit candidate. RECOGNITION-SPECIFIC. */
  suitMargin?: number;
}

// -- CardSupport --------------------------------------------------------------
// CardMemory's per-slot tally. A labeled tuple to preserve core/memory.py's
// positional (total, readings, best) access pattern.

export type CardSupport = readonly [total: number, readings: number, best: number];

// -- RoundTimings -------------------------------------------------------------
// core/rounds.py's RoundTimer.timings() output, verbatim.

export interface RoundTimings {
  roundStartedAt: Date | null;
  dealToFlopSeconds: number | null;
  flopToShowdownSeconds: number | null;
  roundSeconds: number | null;
  secondsSincePreviousRound: number | null;
}

// -- NormalizedGameState ------------------------------------------------------
// The Tracker Engine's per-poll-cycle output - the TS equivalent of
// tracker.py's "update" event payload, with recognition-diagnostic and
// UI-only fields removed (panels, dealer-watch, scenario result, the
// always-null "action" automation placeholder, perf timing, emitted_at).
// No site-identifying data - see the Phase 5 boundary rules.

export interface NormalizedGameState {
  phase: Phase;
  roundId: number;
  cards: Record<CardSlot, string | null>;
  seen: Record<CardSlot, string | null>;
  reads: Record<CardSlot, CardRead>;
  statuses: Record<CardSlot, CardStatus>;
  held: ReadonlySet<CardSlot>;
  uncertain: CardSlot[];
  startedMidHand: boolean;
  timings: RoundTimings;
}
