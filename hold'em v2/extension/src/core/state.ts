/**
 * The round's game phase, from the set of recognised cards alone.
 *
 * Ported from core/state.py. No OS, DOM, or capture dependency - a pure
 * function of a slot -> card map.
 *
 * BOARD_SLOTS lived in poker/scenario_engine.py in the Python reference
 * rather than core/state.py (Phase 5 review, open item #2) - moved here
 * since this is the natural home for every slot-group constant.
 */

import type { BoardSlot, CardSlot, DealerSlot, FlopSlot, Phase, PlayerSlot } from "./types";

export const WAITING: Phase = "WAITING";
export const PLAYER_CARDS: Phase = "PLAYER_CARDS";
export const FLOP: Phase = "FLOP";
export const TURN: Phase = "TURN";
export const RIVER: Phase = "RIVER";
export const COMPLETE: Phase = "COMPLETE";

export const PLAYER_SLOTS: readonly PlayerSlot[] = ["player_1", "player_2"];
export const FLOP_SLOTS: readonly FlopSlot[] = ["flop_1", "flop_2", "flop_3"];
export const DEALER_SLOTS: readonly DealerSlot[] = ["dealer_1", "dealer_2"];
export const BOARD_SLOTS: readonly BoardSlot[] = [...FLOP_SLOTS, "turn", "river"];

// Calibration/iteration order - config.settings.CARD_SLOTS. This is NOT the
// same order as handRecord.ts's FINGERPRINT_CARD_ORDER (player-first) - the
// two must stay separate (see handRecord.ts).
export const CARD_SLOTS: readonly CardSlot[] = [
  "dealer_1", "dealer_2",
  "flop_1", "flop_2", "flop_3",
  "turn", "river",
  "player_1", "player_2",
];

function have(cards: Record<string, string | null | undefined>, slots: readonly string[]): boolean {
  return slots.every((slot) => Boolean(cards[slot]));
}

/**
 * Current game phase from the set of recognised cards.
 * Python: core.state.derive_state(cards)
 */
export function derivePhase(cards: Record<CardSlot, string | null>): Phase {
  if (!have(cards, PLAYER_SLOTS)) return WAITING;
  if (!have(cards, FLOP_SLOTS)) return PLAYER_CARDS;
  if (!cards.turn) return FLOP;
  if (!cards.river) return TURN;
  if (!have(cards, DEALER_SLOTS)) return RIVER;
  return COMPLETE;
}
