/**
 * Shared helpers for the Phase 28A hand-boundary tests (phase28HandSwap.repro.test.ts and
 * phase28HandSwap.matrix.test.ts). Test-only: drives the REAL TrackerOrchestrator / CardMemory with the visual
 * session's own tuning and hand-built readings shaped like recognizeStackedCard's.
 */
import { TrackerOrchestrator } from "../tracker";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../apiClient";
import type { ApiHandPayload } from "../types";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { CardMemory } from "../../core/memory";
import { READABLE } from "../../core/cards";
import { VISUAL_SESSION_TRACKER_CONFIG } from "../../background/visualCaptureSession";

export class RecordingApi implements ApiClient {
  calls: ApiHandPayload[] = [];
  async checkHealth(): Promise<HealthCheckResult> { return { ok: true, message: "ok" }; }
  async submitHand(p: ApiHandPayload): Promise<SubmitHandResult> { this.calls.push(p); return { status: "created", id: this.calls.length, handFingerprint: "" }; }
  /** The nine cards of each submitted hand, in the payload's slot order. */
  submitted(): string[] { return this.calls.map((c) => [c.player_1, c.player_2, c.flop_1, c.flop_2, c.flop_3, c.turn, c.river, c.dealer_1, c.dealer_2].join(" ")); }
}

export interface Hand { readonly player: readonly [string, string]; readonly board: readonly [string, string, string, string, string]; readonly dealer: readonly [string, string] }
// The live-like fixture's own hands (window.liveLike.HANDS): the cards the fixture really deals.
export const HANDS: Record<string, Hand> = {
  dealerWins: { player: ["8S", "9C"], board: ["2D", "QH", "3D", "3H", "6S"], dealer: ["8D", "QD"] },
  playerWins: { player: ["AS", "AH"], board: ["2D", "5H", "9C", "KD", "3S"], dealer: ["7C", "8C"] },
  tie: { player: ["AS", "AH"], board: ["2D", "3D", "4D", "5D", "6D"], dealer: ["KS", "KH"] },
  freshRelease: { player: ["10H", "10D"], board: ["3C", "6S", "9D", "JH", "4C"], dealer: ["8H", "8S"] },
  phase14History: { player: ["JC", "JD"], board: ["2C", "5C", "7S", "6H", "QS"], dealer: ["4S", "4H"] },
  phase15Persistence: { player: ["9S", "9H"], board: ["5S", "6C", "10S", "JS", "QC"], dealer: ["7D", "7H"] },
};
export const TIE = HANDS.tie;
export const PLAYER_WINS = HANDS.playerWins;
export const DEALER_WINS = HANDS.dealerWins;
export const HAND_NAMES = Object.keys(HANDS);

export const SLOT_ORDER: readonly CardSlot[] = ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn", "river", "dealer_1", "dealer_2"];
export const cardsOf = (h: Hand): Record<CardSlot, string> => ({
  player_1: h.player[0], player_2: h.player[1], flop_1: h.board[0], flop_2: h.board[1], flop_3: h.board[2], turn: h.board[3], river: h.board[4], dealer_1: h.dealer[0], dealer_2: h.dealer[1],
});
export const asRow = (c: Record<string, string | null>) => SLOT_ORDER.map((s) => c[s] ?? "--").join(" ");
export const handRow = (h: Hand) => asRow(cardsOf(h));

// Which slots a real table shows at each stage (the fixture's own visibility rules).
export const STAGE_SLOTS = {
  player: ["player_1", "player_2"],
  flop: ["player_1", "player_2", "flop_1", "flop_2", "flop_3"],
  turn: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn"],
  river: ["player_1", "player_2", "flop_1", "flop_2", "flop_3", "turn", "river"],
  complete: [...CARD_SLOTS],
} as const satisfies Record<string, readonly CardSlot[]>;
export type Stage = keyof typeof STAGE_SLOTS;
export const STAGES: readonly Stage[] = ["player", "flop", "turn", "river", "complete"];
export const pick = (cards: Record<CardSlot, string>, slots: readonly CardSlot[]) => Object.fromEntries(slots.map((s) => [s, cards[s]])) as Partial<Record<CardSlot, string>>;

export interface ReadOptions {
  /** Per-slot confidence (default 0.95 everywhere). `confident` follows READABLE unless forced below. */
  conf?: Partial<Record<CardSlot, number>> | number;
  /** Slots that are read correctly-looking but REFUSED by the recogniser (a gated spade): confident=false. */
  refused?: readonly CardSlot[];
}
export function reading(cards: Partial<Record<CardSlot, string>> | null, opts: ReadOptions = {}): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    const card = cards?.[slot] ?? null;
    seen[slot] = card;
    const c = typeof opts.conf === "number" ? opts.conf : opts.conf?.[slot] ?? 0.95;
    const confident = c >= READABLE && !opts.refused?.includes(slot);
    reads[slot] = card ? { present: true, card, confidence: c, confident } : { present: false, card: null, confidence: 0, confident: false };
  }
  return { seen, reads };
}

/**
 * A session configured exactly like the visual one; any Phase 28 rule can be switched off to show what it prevents.
 * `agreement` (Phase 28C) and `maskTimings` (Phase 28E) default to the boundary flag: newSession(false) is the PRE-28A session,
 * which has neither later guard, so the old "before" baselines stay exactly what they were.
 */
export function newSession(boundary = true, anchors = true, agreement = boundary, maskTimings = boundary) {
  const api = new RecordingApi();
  const { handBoundary, requireConfidentAnchors, requireFrameAgreement, maskUnobservedTimings, ...rest } = VISUAL_SESSION_TRACKER_CONFIG;
  const t = new TrackerOrchestrator({
    apiClient: api,
    ...rest,
    ...(boundary ? { handBoundary } : {}),
    ...(anchors ? { requireConfidentAnchors } : {}),
    ...(agreement ? { requireFrameAgreement } : {}),
    ...(maskTimings ? { maskUnobservedTimings } : {}),
  });
  return { api, t };
}
/**
 * Feeds the SAME frames to a session with the boundary rule ON and one with it OFF (the pre-28A behaviour) and
 * reports every frame at which they differ in cards, round id or submissions, and how often the rule fired.
 * A rule that only acts on a genuine hand boundary must make NO difference inside a hand.
 */
export function lockstep(frames: readonly AdapterReading[]) {
  const on = newSession(true);
  const off = newSession(false, true, true); // differs in the Phase 28A rule ONLY (the Phase 28C guard is on in both)
  const differing: number[] = [];
  frames.forEach((f, i) => {
    on.t.ingest(f);
    off.t.ingest(f);
    const a = on.t.getState();
    const b = off.t.getState();
    if (asRow(a.cards) !== asRow(b.cards) || a.roundId !== b.roundId || on.api.calls.length !== off.api.calls.length) differing.push(i);
  });
  return { differing, ruleFired: on.t.memoryBoundaryClears(), on, off };
}

export interface History { flop: number; turn: number; river: number; complete: number }
/** Hand A watched through its stages (like a real round), then hand B appears COMPLETE immediately for `nb` frames. */
export function swap(a: Hand, b: Hand, hist: History, nb: number, boundary = true, gap = 0) {
  const { api, t } = newSession(boundary);
  const ca = cardsOf(a);
  const cb = cardsOf(b);
  for (const stage of ["flop", "turn", "river", "complete"] as const) for (let i = 0; i < hist[stage]; i++) t.ingest(reading(pick(ca, STAGE_SLOTS[stage])));
  const roundBefore = t.getState().roundId;
  for (let i = 0; i < gap; i++) t.ingest(reading(null));
  const trace: string[] = [];
  for (let i = 0; i < nb; i++) { t.ingest(reading(cb)); trace.push(asRow(t.getState().cards)); }
  const real = new Set([asRow(ca), asRow(cb)]);
  const subs = api.submitted();
  return { api, t, trace, subs, composites: subs.filter((r) => !real.has(r)), roundBefore, A: asRow(ca), B: asRow(cb), held: asRow(t.getState().cards) };
}

