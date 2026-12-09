/**
 * Pre-round history's persistence abstraction (Phase 15). Deliberately
 * chrome.*-free - the same "keep chrome.* at the outermost edge only"
 * discipline already used for ApiClient (apiClient.ts), ConnectionTracker,
 * and TabSessionRegistry. The real chrome.storage.local-backed
 * implementation lives in background/chromeHistoryStore.ts and is injected
 * via TrackerOrchestratorConfig, exactly like ApiClient already is - so
 * TrackerOrchestrator itself never imports chrome.storage and stays fully
 * unit-testable with a fake in-memory store.
 */

// Matches Python's app.py HISTORY_ROUNDS (the pre-round rules' only
// consumer, player_win_streak, breaks at the first non-win, so nothing
// beyond a handful of rounds is ever actually read - Phase 14 report,
// section I). Single source of truth - tracker.ts and chromeHistoryStore.ts
// both import this rather than each keeping their own copy.
export const HISTORY_ROUNDS = 10;

/** The subset of a completed hand decidePreround()/playerWinStreak() need - unchanged from Phase 14. */
export interface PreroundHistoryEntry {
  winner: "Player" | "Dealer" | "Tie";
  playerHand: string;
  dealerHand: string;
}

export interface HistoryStore {
  /** Most-recent-first, already capped at HISTORY_ROUNDS (or empty). */
  load(): Promise<PreroundHistoryEntry[]>;
  /** Replace the persisted history wholesale with `history` (already capped by the caller). */
  save(history: readonly PreroundHistoryEntry[]): Promise<void>;
}
