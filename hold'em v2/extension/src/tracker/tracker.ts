/**
 * The Tracker Orchestrator: adapter reading -> NormalizedGameState -> core
 * calculations -> completed hand -> dedupe -> API submission.
 *
 * Contains NO DOM-specific recognition logic (Phase 8, section 2) - its
 * only input is an AdapterReading ({seen, reads}), the exact Phase 5/7
 * contract any SiteAdapter produces. It does not know or care whether that
 * reading came from the demo page's data attributes or a future adapter's
 * different mechanism.
 *
 * Reuses the Phase 6 core UNCHANGED: CardMemory, derivePhase, RoundTimer,
 * stableCompletion, repeatedCards, buildHandRecord. Nothing here
 * reimplements any of that.
 *
 * Round identity: CardMemory.generation only (Phase 8, section 5) - there is
 * no second, independently-incrementing round counter here. The demo page's
 * own on-page round counter (extension/demo/demo.ts) is display-only for a
 * human watching that page and is never read by this orchestrator.
 */

import { CardMemory, type HandBoundaryConfig } from "../core/memory";
import { RoundTimer, stableCompletion, type StableState } from "../core/rounds";
import { derivePhase } from "../core/state";
import { repeatedCards } from "../core/cards";
import { CARD_SLOTS } from "../core/state";
import { buildHandRecord, type HandRecord } from "../core/handRecord";
import { detectPlayerDecision, type PlayerDecision } from "../core/scenarioEngine";
import { decidePreround, standardRules } from "../core/scenarios";
import type { AdapterReading } from "../adapters/types";
import type { CardSlot } from "../core/types";
import { FingerprintDedupe } from "./dedupe";
import { TimingObservation } from "./timingObservation";
import { toApiPayload, initialViewState, type TrackerViewState } from "./types";
import type { ApiClient, SubmitHandResult } from "./apiClient";
import { HISTORY_ROUNDS, type HistoryStore, type PreroundHistoryEntry } from "./historyStore";

/**
 * scenarioEngine.ts's PLAY/DON'T_PLAY decision for the current cards, or
 * null before both player cards and all three flop cards are known.
 *
 * Deliberately calls detectPlayerDecision() directly rather than going
 * through evaluateRound()/gateSlots()/ScenarioMonitor (Phase 13 report,
 * section D): those assume a noisy recognizer's multi-poll confirmation
 * model (a card needs >= 2 readings to count as CONFIRMED), but
 * runSiteAdapter.ts's own change-dedup means a stable ground-truth card is
 * typically ingested only once - readings would stall at 1 and the gate
 * would report every hand as perpetually unsettled. `cards` here is
 * already the orchestrator's ground-truth-appropriate result of
 * CardMemory.update(), so calling detectPlayerDecision() on it directly
 * needs no readings/status machinery at all.
 *
 * Pure and defensive: detectPlayerDecision() throws InvalidCardError if the
 * same card was read into two of these five slots (a misread) - caught
 * here and treated the same as "not yet decidable" (null), exactly like
 * the existing buildHandRecord() try/catch a few lines below in ingest().
 */
function computeScenarioDecision(cards: Record<CardSlot, string | null>): PlayerDecision | null {
  const { player_1, player_2, flop_1, flop_2, flop_3 } = cards;
  if (!player_1 || !player_2 || !flop_1 || !flop_2 || !flop_3) return null;
  try {
    return detectPlayerDecision([player_1, player_2], [flop_1, flop_2, flop_3]);
  } catch {
    return null;
  }
}

/**
 * scenarios.ts's decidePreround()/playerWinStreak() read a loose,
 * snake_case dict (previous.dealer_hand, previous.player_hand,
 * previous.winner - the same shape as a stored Python hand record), NOT
 * the camelCase PreroundHistoryEntry this module stores/publishes. This is
 * the one-line adapter between the two, kept private so nothing outside
 * this module needs to know decidePreround's own field-naming convention.
 */
function toPreroundRecord(entry: PreroundHistoryEntry): Record<string, unknown> {
  return { winner: entry.winner, player_hand: entry.playerHand, dealer_hand: entry.dealerHand };
}

/**
 * The ANTE/SKIP decision for the round about to start, from the in-memory
 * round history (Phase 14 report, sections C/I/J: in-memory only, matching
 * Python's own primary mechanism - no chrome.storage, no backend read).
 * `history` must already be most-recent-first. Returns {null, null} before
 * any hand has completed this session - decidePreround() itself never
 * returns null (it falls back to the section default), so that case is
 * special-cased here rather than inside decidePreround().
 */
function computePreroundDecision(
  history: readonly PreroundHistoryEntry[],
): { preroundAction: "ante" | "skip" | null; preroundReason: string | null } {
  if (history.length === 0) return { preroundAction: null, preroundReason: null };

  const records = history.map(toPreroundRecord);
  const [action, rule] = decidePreround(standardRules(), records[0], records);
  return {
    preroundAction: action as "ante" | "skip",
    preroundReason: rule ? String(rule.name) : "default rule",
  };
}

// Default when no historyStore is configured - Phase 14's exact behavior
// (in-memory only, nothing reaches chrome.storage.local), preserved for
// every existing caller/test that constructs a TrackerOrchestrator without
// one. A FRESH instance per orchestrator (see the constructor) - never one
// shared module-level singleton, which would leak state between unrelated
// TrackerOrchestrator instances (different tabs in production, or
// different test cases).
//
// Genuinely stateful (Phase 19 correction): save() actually remembers what
// was saved, for later load() calls to return - it is no longer a pure
// no-op. That distinction didn't matter before Phase 19, when only
// hydrate() ever called load() (once, before anything had been saved);
// appendToHistory()'s new read-before-write logic calls load() on every
// append and trusts its result as the authoritative state, so a load()
// that always returned [] would silently discard everything appended so
// far on every single hand.
function createInMemoryOnlyHistoryStore(): HistoryStore {
  let stored: PreroundHistoryEntry[] = [];
  return {
    async load() {
      return stored;
    },
    async save(history) {
      stored = [...history];
    },
  };
}

export interface TrackerOrchestratorConfig {
  apiClient: ApiClient;
  /**
   * CardMemory/stableCompletion tuning. Defaults (1/1/1) are correct for a
   * GROUND-TRUTH adapter like the demo page: there is no flicker or
   * occlusion to smooth over, so requiring more than one confirming poll
   * only adds latency with no correctness benefit. A future adapter backed
   * by noisy recognition should pass Python's own defaults (clearFrames=10,
   * confirmFrames=2, stableFramesRequired=2) instead - these are
   * constructor parameters, not a core-logic change (core/memory.ts and
   * core/rounds.ts are unmodified).
   */
  clearFrames?: number;
  confirmFrames?: number;
  stableFramesRequired?: number;
  /**
   * Opt-in hand-boundary detection by confident contradiction (see core/memory.ts's HandBoundaryConfig).
   * Absent = CardMemory behaves exactly as before. The visual-capture session sets it; the ground-truth
   * DOM sessions do not.
   */
  handBoundary?: HandBoundaryConfig;
  /**
   * Submission integrity (Phase 28B). When true, a hand is not submitted while any of its selected cards has never
   * been read CONFIDENTLY in its slot since the last clear (CardMemory.unanchoredSlots()). Refused reads still vote,
   * drive the phase and show in the view; they just cannot be the only evidence for a recorded card. Absent/false =
   * exactly the previous behaviour. The visual-capture session sets it; the ground-truth DOM sessions do not.
   */
  requireConfidentAnchors?: boolean;
  /**
   * Submission integrity (Phases 28C + 29). When true, a hand is submitted only on a frame that shows ALL nine cards,
   * each equal to the card CardMemory holds for that slot: a slot the frame does not show, or shows differently, defers the
   * submission. This is a pure deferral: memory, votes, phase and the stability count carry on, so the hand goes out on the
   * first frame that shows everything and agrees. It stops a hand that was replaced in place from being recorded as a
   * mixture of the old and the new cards - both while the old hand's votes still outweigh the new ones (28C) and while the
   * new hand's frames do not yet show the slots where the old hand's stale cards are still held (29). Absent/false = exactly
   * the previous behaviour. The visual-capture session sets it; the ground-truth DOM sessions do not.
   */
  requireFrameAgreement?: boolean;
  /**
   * Truthful timings (Phase 28E). When true, a timing value is only submitted if the tracker actually observed the moments
   * it is measured between (see timingObservation.ts); anything else - a hand already under way when the tracker started
   * (e.g. after a service-worker restart), or a deal that can never be seen (the visual session cannot see the 2-card
   * PLAYER stage) - is sent as null, the timer's own "not seen". The hand itself is submitted exactly as before.
   * RoundTimer is untouched. Absent/false = exactly the previous behaviour. The visual-capture session sets it; the
   * ground-truth DOM sessions do not.
   */
  maskUnobservedTimings?: boolean;
  /**
   * Pre-round history persistence (Phase 15). Defaults to an in-memory-only
   * no-op store, matching Phase 14's exact original behavior - inject
   * background/chromeHistoryStore.ts's createChromeHistoryStore() (done
   * once in serviceWorker.ts) for real chrome.storage.local persistence.
   */
  historyStore?: HistoryStore;
}

export type TrackerListener = (state: TrackerViewState) => void;

export class TrackerOrchestrator {
  private readonly memory: CardMemory;
  private readonly timer = new RoundTimer();
  private readonly dedupe = new FingerprintDedupe();
  private readonly api: ApiClient;
  private readonly stableFramesRequired: number;
  private readonly requireConfidentAnchors: boolean;
  private readonly requireFrameAgreement: boolean;
  private readonly maskUnobservedTimings: boolean;
  private readonly observation = new TimingObservation();

  private stable: StableState = { cards: null, count: 0 };
  // Which hand ingest() last acted on, and in which round (memory
  // generation) - lets a repeated frame of that same hand be told apart from
  // a genuine replay of it in a later round. See ingest().
  private handledHand: { generation: number; fingerprint: string } | null = null;
  private view: TrackerViewState = initialViewState();
  private pendingRetry: HandRecord | null = null;
  private listeners: TrackerListener[] = [];
  private readonly historyStore: HistoryStore;
  // Most-recent-first, capped at HISTORY_ROUNDS. Starts empty (Phase 15
  // requirement 7: "start with a safe empty/default state") and is
  // asynchronously hydrated from historyStore - see hydrate(). Appended to
  // ONLY on a genuinely new ("created") submission - see appendToHistory()
  // - never on a duplicate (a replayed identical hand is not a new round
  // for streak-counting) or a failed one (it never reached the server).
  private history: PreroundHistoryEntry[] = [];
  // False until hydrate()'s load() resolves. While false, appendToHistory()
  // still updates `history`/the live view immediately (ingest() stays fully
  // synchronous per requirement 7) but does NOT persist yet - see
  // appendToHistory()'s comment for why saving early would be wrong.
  private hydrated = false;

  constructor(config: TrackerOrchestratorConfig) {
    this.api = config.apiClient;
    this.memory = new CardMemory(config.clearFrames ?? 1, config.confirmFrames ?? 1, config.handBoundary);
    this.stableFramesRequired = config.stableFramesRequired ?? 1;
    this.requireConfidentAnchors = config.requireConfidentAnchors ?? false;
    this.requireFrameAgreement = config.requireFrameAgreement ?? false;
    this.maskUnobservedTimings = config.maskUnobservedTimings ?? false;
    this.historyStore = config.historyStore ?? createInMemoryOnlyHistoryStore();
    void this.hydrate();
  }

  /**
   * Loads persisted history once, then recomputes/publishes the pre-round
   * decision (Phase 15 requirement 6). Race protection (requirement 8): if
   * a hand completes and calls appendToHistory() BEFORE this resolves,
   * `this.history` already holds that entry when this callback runs - it is
   * placed in FRONT of what was loaded (it is newer than anything already
   * persisted), then the combined, deduplicated-by-position list is
   * re-capped and persisted. This is correct regardless of which happens
   * first: if hydration wins the race, `this.history` is still empty here
   * and this is equivalent to a plain load; if a completed hand wins the
   * race, it is preserved rather than overwritten by stale/empty storage.
   *
   * Reviewed for Phase 19 (cross-tab overwrite fix): unchanged, and does
   * NOT need the same fix as appendToHistory() below. This method's own
   * `loaded` is already a fresh read of the shared store - as the one-time
   * initial load, it has no stale local cache to be wrong about the way
   * appendToHistory()'s old code did. The only entries merged in here
   * (`this.history`'s pre-hydration contents) are ones THIS orchestrator
   * itself created locally before it had anywhere else to put them, never
   * a stale copy of what another tab has since written.
   */
  private async hydrate(): Promise<void> {
    const loaded = await this.historyStore.load();
    this.history = [...this.history, ...loaded].slice(0, HISTORY_ROUNDS);
    this.hydrated = true;
    void this.historyStore.save(this.history);
    this.setView(computePreroundDecision(this.history));
  }

  /**
   * Extends history with a genuinely new ("created") completed hand and
   * recomputes the pre-round decision.
   *
   * Phase 19 fix (cross-tab overwrite, Phase 18 report's Approach #2 -
   * read-before-write): once hydrated, the persisted array is NEVER built
   * from this.history alone - another tab's TrackerOrchestrator may have
   * saved more recently than this one last read, and this.history would
   * then be stale. Instead: load the CURRENT shared state fresh, prepend
   * this new entry to THAT, cap, adopt it as this.history, and save it.
   * This closes the "Tab B saves using stale history and overwrites Tab
   * A's newly-created entry" race from the Phase 18 report - see that
   * report for the exact interleaving and why a plain in-memory cache
   * (the old code) couldn't avoid it.
   *
   * Before hydration, the ORIGINAL Phase 15 behavior is preserved exactly:
   * append locally only, un-persisted - hydrate()'s own merge (above)
   * reconciles it with real storage once loading finishes, so persisting
   * here too would risk overwriting real prior history with just this one
   * entry before we've even seen what else exists.
   *
   * Duplicate protection: deliberately NOT a content-based check on
   * {winner, playerHand, dealerHand} (e.g. "skip if it matches the
   * newest persisted entry"). Tried exactly that first and it produced a
   * real false positive: two genuinely different hands in a win streak
   * routinely share the identical triple (same winner, same hand-type
   * names), so such a check would silently drop a real second win rather
   * than a true duplicate - confirmed by the existing streak test
   * failing under it. The actual, sufficient guarantee already exists one
   * layer up: ingest()'s FingerprintDedupe check-and-mark happens
   * synchronously before submit() is ever invoked, so a single
   * TrackerOrchestrator can never call appendToHistory() twice for the
   * same completed hand in the first place - no additional check is safe
   * to add here without a richer identifier than the existing three
   * fields provide (explicitly out of scope for this fix).
   */
  private async appendToHistory(
    entry: PreroundHistoryEntry,
  ): Promise<{ preroundAction: "ante" | "skip" | null; preroundReason: string | null }> {
    if (!this.hydrated) {
      this.history = [entry, ...this.history].slice(0, HISTORY_ROUNDS);
      return computePreroundDecision(this.history);
    }

    const latest = await this.historyStore.load();
    const merged = [entry, ...latest].slice(0, HISTORY_ROUNDS);

    this.history = merged;
    await this.historyStore.save(merged);
    return computePreroundDecision(merged);
  }

  /** The raw round history (most-recent-first, capped at HISTORY_ROUNDS). See tracker.test.ts for why this is exposed. */
  getHistory(): readonly PreroundHistoryEntry[] {
    return this.history;
  }

  onStateChange(listener: TrackerListener): () => void {
    this.listeners.push(listener);
    listener(this.view); // give the new listener the current state immediately
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }

  /** Diagnostics: the slots whose selected card has never been read confidently since the last clear (Phase 28B). */
  unanchoredSlots(): CardSlot[] {
    return this.memory.unanchoredSlots();
  }

  /** Diagnostics: how many hand boundaries CardMemory has declared by confident contradiction (Phase 28A). */
  memoryBoundaryClears(): number {
    return this.memory.boundaryClears;
  }

  getState(): TrackerViewState {
    return this.view;
  }

  /** Check the API once (e.g. at startup) without waiting for a hand. */
  async checkApi(): Promise<void> {
    this.setView({ apiStatus: "checking" });
    try {
      const result = await this.api.checkHealth();
      this.setView({ apiStatus: result.ok ? "connected" : "disconnected" });
    } catch {
      this.setView({ apiStatus: "disconnected" });
    }
  }

  /** Re-attempt the last failed submission, if there is one. Section 13. */
  async retry(): Promise<void> {
    if (!this.pendingRetry) return;
    await this.submit(this.pendingRetry);
  }

  /**
   * Fold one poll's adapter reading in. Pure orchestration - see the module
   * docstring for exactly which core functions this calls and in what
   * order (mirrors tracker.py's Tracker._tick sequencing).
   */
  ingest(reading: AdapterReading): void {
    const cards = this.memory.update(reading.seen, reading.reads);
    const phase = derivePhase(cards);
    this.timer.observe(phase, this.memory.generation);
    if (this.maskUnobservedTimings) this.observation.observe(phase, this.memory.generation);

    const [stable, ready] = stableCompletion(phase, cards, CARD_SLOTS, this.stable, this.stableFramesRequired);
    this.stable = stable;

    const scenarioDecision = computeScenarioDecision(cards);

    this.setView({ phase, roundId: this.memory.generation, cards, scenarioDecision });

    if (!ready) return;

    // Same gate tracker.py's _tick applies before storing: a card read into
    // two slots means the hand cannot be right, so it is not submitted.
    const conflicts = repeatedCards(cards);
    if (Object.keys(conflicts).length > 0) return;

    // Phase 28B: every card in a recorded hand must have been read confidently at least once. Until the last
    // unanchored card gets such a read this returns here each frame - the stability count above keeps running, so
    // the hand is submitted on the very frame its last card is anchored.
    if (this.requireConfidentAnchors && this.memory.unanchoredSlots().length > 0) return;

    // Phases 28C + 29: a hand is one coherent observation of the table. The frame being ingested must show ALL nine cards
    // and every one must be the card memory holds for that slot. A slot the frame does not show cannot vouch for what memory
    // holds there (it may be a stale card of a previous hand that a partial frame - a flop-stage frame, a missed region - never
    // contradicts), so it defers the submission exactly like a disagreeing card; memory, votes and the stability count carry
    // on and the hand goes out on the first frame that shows everything and agrees.
    if (this.requireFrameAgreement && CARD_SLOTS.some((slot) => reading.seen[slot] === null || reading.seen[slot] !== cards[slot])) return;

    let record: HandRecord;
    try {
      record = buildHandRecord(cards as Record<CardSlot, string>);
    } catch {
      return; // defensive only - phase===COMPLETE with no conflicts should never throw here
    }

    if (this.dedupe.hasSubmitted(record.handFingerprint)) {
      // The very same hand, still on the table in the very same round: just
      // another frame of a hand already handled (the normal case when frames
      // arrive continuously, e.g. repeated captures). Nothing new happened,
      // so lastHand must keep describing the original outcome - without this
      // the first repeated frame turned "Saved (#N)" into "Duplicate".
      const sameRound =
        this.handledHand !== null &&
        this.handledHand.generation === this.memory.generation &&
        this.handledHand.fingerprint === record.handFingerprint;
      if (sameRound) return;
      this.handledHand = { generation: this.memory.generation, fingerprint: record.handFingerprint };

      // Same fingerprint already submitted THIS session (e.g. the operator
      // replayed an identical practice-page hand after New Round) - no
      // redundant network call (that's the whole point of client-side
      // dedupe, on top of the server's own ON CONFLICT DO NOTHING), but
      // lastHand must still be told about THIS attempt. Without this, the
      // early return below left lastHand at whatever it was before (the
      // first submission's "saved" status) even though phase/roundId/cards
      // just above already correctly reflect the new, current COMPLETE
      // read - a stale "Saved (#N)" that looks like it describes the hand
      // just played, when it actually describes a previous one.
      this.setView({ lastHand: { status: "duplicate", fingerprint: record.handFingerprint } });
      return;
    }
    this.dedupe.markSubmitted(record.handFingerprint);
    this.handledHand = { generation: this.memory.generation, fingerprint: record.handFingerprint };

    void this.submit(record);
  }

  private async submit(record: HandRecord): Promise<void> {
    this.pendingRetry = null;
    this.setView({ lastHand: { status: "pending", fingerprint: record.handFingerprint } });

    // Phase 21: the API call's own try/catch covers ONLY api.submitHand()
    // itself, and returns immediately on failure - nothing below this
    // point can any longer be reached by an API-layer error, and nothing
    // below this point can throw its way INTO this catch either. This is
    // the fix for the bug that catch existed to handle before: it used to
    // also wrap appendToHistory(), so a chrome.storage failure AFTER a
    // successful "created" response was indistinguishable from the API
    // call itself having failed - forgetting the dedupe mark, arming a
    // retry, and reporting "error" for a hand that was already safely
    // recorded in Railway.
    let result: SubmitHandResult;
    try {
      const timings = this.maskUnobservedTimings ? this.observation.mask(this.timer.timings()) : this.timer.timings();
      result = await this.api.submitHand(toApiPayload(record, timings));
    } catch (error) {
      // Un-mark so a manual retry can re-attempt without needing a fresh
      // hand (section 13: allow a later retry, never a duplicate POST for
      // the SAME accepted hand - this only re-arms a hand that never
      // actually reached the server).
      this.dedupe.forget(record.handFingerprint);
      this.pendingRetry = record;
      this.setView({
        apiStatus: "disconnected",
        lastHand: { status: "error", fingerprint: record.handFingerprint, message: String(error) },
      });
      return;
    }

    // From here on the API call has already succeeded (created OR
    // duplicate) - this outcome is now final and must not be downgraded by
    // anything that happens afterward.
    //
    // Re-mark on success even though ingest() already marked it before
    // calling submit(): retry() calls submit() directly, bypassing that
    // marking, so without this a successful retry would leave the
    // fingerprint dedupe-unmarked and a later re-observation of the same
    // COMPLETE state could submit it again.
    this.dedupe.markSubmitted(record.handFingerprint);

    const patch: Partial<TrackerViewState> = {
      apiStatus: "connected",
      lastHand:
        result.status === "created"
          ? { status: "saved", fingerprint: record.handFingerprint, id: result.id }
          : { status: "duplicate", fingerprint: record.handFingerprint },
    };

    if (result.status === "created") {
      // Only a genuinely new hand extends the history a streak/previous-
      // round rule reads - a duplicate resubmission of an already-known
      // hand must not let the operator "win the last round" twice by
      // replaying it.
      //
      // Isolated in its own try/catch (Phase 21): history is advisory
      // bookkeeping, never the source of truth for whether the hand was
      // recorded. If appendToHistory()'s storage I/O fails, the hand is
      // ALREADY safely in Railway by this point - lastHand must stay
      // "saved", the dedupe mark must stay, and no retry may be offered
      // (retrying would just re-POST an already-accepted hand). Logged
      // only; nothing else about this submission's outcome changes.
      try {
        Object.assign(
          patch,
          await this.appendToHistory({ winner: record.winner, playerHand: record.playerHand, dealerHand: record.dealerHand }),
        );
      } catch (historyError) {
        console.error("Failed to persist pre-round history after a successful submission:", historyError);
      }
    }

    this.setView(patch);
  }

  private setView(patch: Partial<TrackerViewState>): void {
    this.view = { ...this.view, ...patch };
    for (const listener of this.listeners) listener(this.view);
  }
}
