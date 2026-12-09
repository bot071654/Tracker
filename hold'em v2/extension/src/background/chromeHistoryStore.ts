/**
 * chrome.storage.local-backed HistoryStore (Phase 15). The ONLY file that
 * touches chrome.storage for pre-round history - TrackerOrchestrator only
 * ever sees the chrome-free HistoryStore interface (tracker/historyStore.ts),
 * the same "chrome.* at the outermost edge only" discipline already used
 * for TabSessionRegistry/ConnectionTracker.
 *
 * Storage shape is deliberately minimal (Phase 15 requirement 3/4): only
 * PreroundHistoryEntry's three fields per round - winner, playerHand,
 * dealerHand. No cards, no OCR/recognition data, no API/DB credentials, no
 * full HandRecord, nothing resembling a screenshot. This is genuinely all
 * decidePreround()/playerWinStreak() ever read (scenarios.ts, unchanged).
 */

import { HISTORY_ROUNDS, type HistoryStore, type PreroundHistoryEntry } from "../tracker/historyStore";

const STORAGE_KEY = "holdemTracker.preroundHistory";

const WINNERS = new Set(["Player", "Dealer", "Tie"]);

function isValidEntry(value: unknown): value is PreroundHistoryEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.winner === "string" &&
    WINNERS.has(entry.winner) &&
    typeof entry.playerHand === "string" &&
    typeof entry.dealerHand === "string"
  );
}

/**
 * Defensive parsing of whatever chrome.storage.local actually returns -
 * pure and chrome-free on purpose, so it's unit-testable without mocking
 * chrome.storage at all (tracker.test.ts-style discipline). Anything not
 * shaped like a valid PreroundHistoryEntry is dropped rather than trusted;
 * the result is always re-capped, in case a future format change or a
 * hand-edited storage value ever holds more than HISTORY_ROUNDS entries.
 */
export function parseStoredHistory(value: unknown): PreroundHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isValidEntry).slice(0, HISTORY_ROUNDS);
}

export function createChromeHistoryStore(): HistoryStore {
  return {
    async load(): Promise<PreroundHistoryEntry[]> {
      const result = await chrome.storage.local.get(STORAGE_KEY);
      return parseStoredHistory(result[STORAGE_KEY]);
    },
    async save(history: readonly PreroundHistoryEntry[]): Promise<void> {
      await chrome.storage.local.set({ [STORAGE_KEY]: history.slice(0, HISTORY_ROUNDS) });
    },
  };
}
