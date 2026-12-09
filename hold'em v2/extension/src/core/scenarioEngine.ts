/**
 * Scenario Engine: PLAY / DON'T_PLAY / WAIT from the player's cards and the
 * flop. Ported from poker/scenario_engine.py.
 *
 * DRY-RUN ONLY. Nothing in this module acts; it only computes a decision and
 * says why.
 *
 * NOT ported for this MVP (deliberate scope trim, see Phase 6 report):
 *   - load_engine_config/save_engine_config (config/scenario_engine.json
 *     file I/O) - a future loadEngineConfig()/saveEngineConfig() will be
 *     written fresh against chrome.storage instead.
 *   - format_decision/format_dealer (log-text formatting) - cosmetic,
 *     needed by no test and no other module in this port.
 */

import type { CardSlot, CardStatus } from "./types";
import {
  HAND_NAMES,
  InvalidCardError,
  RANK_VALUES,
  dealerQualifies,
  evaluateHand,
  normalizeCard,
  parseCard,
  straightHigh,
} from "./handEvaluator";

// There is deliberately no way to turn this off - documentation-as-a-
// guarantee, never branched on, exactly as in Python.
export const DRY_RUN = true;

export const PLAYER_SLOTS: readonly CardSlot[] = ["player_1", "player_2"];
export const FLOP_SLOTS: readonly CardSlot[] = ["flop_1", "flop_2", "flop_3"];
export const BOARD_SLOTS: readonly CardSlot[] = [...FLOP_SLOTS, "turn", "river"];
export const DEALER_SLOTS: readonly CardSlot[] = ["dealer_1", "dealer_2"];

// -- decisions ----------------------------------------------------------------
export const PLAY = "PLAY";
export const DONT_PLAY = "DON'T_PLAY";
export const WAIT = "WAIT";

// -- individual scenarios -------------------------------------------------
export const HIGH_CARD_AKQ = "HIGH_CARD_AKQ";
export const PLAYER_PAIR = "PLAYER_PAIR";
export const COMBINED_PAIR = "COMBINED_PAIR";
export const FLOP_PAIR = "FLOP_PAIR";
export const PLAYER_PAIR_PLUS_FLOP_PAIR = "PLAYER_PAIR_PLUS_FLOP_PAIR";
export const COMBINED_TWO_PAIR = "COMBINED_TWO_PAIR";
export const PLAYER_PAIR_CARD_PLUS_FLOP_PAIR = "PLAYER_PAIR_CARD_PLUS_FLOP_PAIR";
export const PLAYER_PAIR_PLUS_FLOP_MATCH = "PLAYER_PAIR_PLUS_FLOP_MATCH";
export const PLAYER_CARD_PLUS_FLOP_PAIR = "PLAYER_CARD_PLUS_FLOP_PAIR";
export const STRAIGHT = "STRAIGHT";

// -- hand groups, strongest first -------------------------------------------
export const HIGH_CARD = "HIGH_CARD";
export const FLUSH = "FLUSH";
export const PAIR = "PAIR";
export const TWO_PAIR = "TWO_PAIR";
export const THREE_OF_A_KIND = "THREE_OF_A_KIND";
export const FULL_HOUSE = "FULL_HOUSE";
export const FOUR_OF_A_KIND = "FOUR_OF_A_KIND";
export const STRAIGHT_FLUSH = "STRAIGHT_FLUSH";
export const ROYAL_FLUSH = "ROYAL_FLUSH";
export const NONE_GROUP = "NONE";

// Derived from HAND_NAMES, not hand-typed, so the two vocabularies cannot
// drift apart. Python: CATEGORY_KEYS (Phase 5 review flagged this as a
// discipline to preserve, not just a style choice).
export const CATEGORY_KEYS: Record<number, string> = Object.fromEntries(
  Object.entries(HAND_NAMES).map(([category, name]) => [Number(category), name.toUpperCase().replace(/ /g, "_")]),
);

export const GROUP_STRENGTH: Record<string, number> = Object.fromEntries(
  Object.entries(CATEGORY_KEYS).map(([category, name]) => [name, Number(category)]),
);

export const SCENARIO_GROUP: Record<string, string> = {
  [HIGH_CARD_AKQ]: HIGH_CARD,
  [PLAYER_PAIR]: PAIR,
  [COMBINED_PAIR]: PAIR,
  [FLOP_PAIR]: PAIR,
  [PLAYER_PAIR_PLUS_FLOP_PAIR]: TWO_PAIR,
  [COMBINED_TWO_PAIR]: TWO_PAIR,
  [PLAYER_PAIR_CARD_PLUS_FLOP_PAIR]: TWO_PAIR,
  [PLAYER_PAIR_PLUS_FLOP_MATCH]: THREE_OF_A_KIND,
  [PLAYER_CARD_PLUS_FLOP_PAIR]: THREE_OF_A_KIND,
  [STRAIGHT]: STRAIGHT,
};

export const ALL_SCENARIOS = Object.keys(SCENARIO_GROUP);

// Actual hands that always match a rule and always use the player's cards
// (the flop has only three), so the hand itself is the primary scenario.
// FLUSH is deliberately absent: no rule covers it.
export const PRIMARY_FROM_HAND = new Set([STRAIGHT, FULL_HOUSE, FOUR_OF_A_KIND, STRAIGHT_FLUSH, ROYAL_FLUSH]);

export const WAIT_REASON = "Waiting for confirmed player + flop cards";

// Hand statuses the tracker reports - named here as strings so the engine
// never needs to import the capture stack.
export const CONFIRMED_STATUS: CardStatus = "CONFIRMED";
export const HELD_STATUS: CardStatus = "HELD";
export const ACCEPTED_STATUSES: readonly CardStatus[] = [CONFIRMED_STATUS, HELD_STATUS];

export const HIGH_CARD_SOURCES = ["player", "player_and_flop"] as const;
export type HighCardSource = (typeof HIGH_CARD_SOURCES)[number];

export interface EngineConfig {
  highCardRanks: string[];
  highCardSource: HighCardSource;
  highCardMinCount: number;
  playScenarios: string[];
  minReadings: number;
}

export function defaultEngineConfig(): EngineConfig {
  return {
    highCardRanks: ["A", "K", "Q"],
    highCardSource: "player",
    highCardMinCount: 1,
    playScenarios: [...ALL_SCENARIOS],
    minReadings: 2,
  };
}

/** Mutates and returns `config`, matching Python's EngineConfig.validate(). */
export function validateEngineConfig(config: EngineConfig): EngineConfig {
  config.highCardRanks = config.highCardRanks.map((rank) => {
    let text = String(rank).trim().toUpperCase();
    text = text === "T" ? "10" : text;
    if (!(text in RANK_VALUES)) throw new Error(`Unknown rank in highCardRanks: ${rank}`);
    return text;
  });
  if (!HIGH_CARD_SOURCES.includes(config.highCardSource)) {
    throw new Error(`highCardSource must be one of ${HIGH_CARD_SOURCES.join(", ")}`);
  }
  config.highCardMinCount = Math.max(1, Math.trunc(config.highCardMinCount));
  const unknown = config.playScenarios.filter((name) => !(name in SCENARIO_GROUP));
  if (unknown.length > 0) throw new Error(`Unknown scenario(s) in playScenarios: ${unknown.join(", ")}`);
  config.minReadings = Math.max(1, Math.trunc(config.minReadings));
  return config;
}

// -- card helpers -------------------------------------------------------------

function ranksOf(cards: readonly string[]): string[] {
  return cards.map((card) => parseCard(card)[0]);
}

function pairRanks(rankList: readonly string[]): Set<string> {
  return new Set(rankList.filter((rank) => rankList.filter((r) => r === rank).length >= 2));
}

function checkCards(playerCards: readonly string[], flopCards: readonly string[]): readonly [string[], string[]] {
  const player = playerCards.map(normalizeCard);
  const flop = flopCards.map(normalizeCard);
  if (player.length !== 2) throw new InvalidCardError(`Need exactly 2 player cards, got ${player.length}`);
  if (flop.length !== 3) throw new InvalidCardError(`Need exactly 3 flop cards, got ${flop.length}`);
  const everything = [...player, ...flop];
  if (new Set(everything).size !== everything.length) {
    throw new InvalidCardError(`The same card appears twice: ${everything.join(" ")}`);
  }
  return [player, flop];
}

// -- the scenario checks ------------------------------------------------------

export function detectHighCardScenario(
  playerCards: readonly string[],
  flopCards: readonly string[],
  config: EngineConfig = defaultEngineConfig(),
): Record<string, boolean> {
  const pool = config.highCardSource === "player_and_flop" ? [...playerCards, ...flopCards] : [...playerCards];
  const count = ranksOf(pool).filter((rank) => config.highCardRanks.includes(rank)).length;
  return { [HIGH_CARD_AKQ]: count >= config.highCardMinCount };
}

export function detectPairScenarios(
  playerCards: readonly string[],
  flopCards: readonly string[],
): Record<string, boolean> {
  const [p1, p2] = ranksOf(playerCards);
  const flop = ranksOf(flopCards);
  const pocket = p1 === p2;
  return {
    [PLAYER_PAIR]: pocket,
    [COMBINED_PAIR]: !pocket && (flop.includes(p1) || flop.includes(p2)),
    [FLOP_PAIR]: !pocket && pairRanks(flop).size > 0,
  };
}

export function detectTwoPairScenarios(
  playerCards: readonly string[],
  flopCards: readonly string[],
): Record<string, boolean> {
  const [p1, p2] = ranksOf(playerCards);
  const flop = ranksOf(flopCards);
  const pocket = p1 === p2;
  const flopPairs = pairRanks(flop);
  const matched = [p1, p2].filter((rank) => flop.includes(rank));
  const flopPairsMinusP1 = new Set([...flopPairs].filter((rank) => rank !== p1));
  const flopPairsMinusMatched = new Set([...flopPairs].filter((rank) => !matched.includes(rank)));
  return {
    [PLAYER_PAIR_PLUS_FLOP_PAIR]: pocket && flopPairsMinusP1.size > 0,
    [COMBINED_TWO_PAIR]: !pocket && flop.includes(p1) && flop.includes(p2),
    [PLAYER_PAIR_CARD_PLUS_FLOP_PAIR]: !pocket && matched.length === 1 && flopPairsMinusMatched.size > 0,
  };
}

export function detectThreeOfKindScenarios(
  playerCards: readonly string[],
  flopCards: readonly string[],
): Record<string, boolean> {
  const [p1, p2] = ranksOf(playerCards);
  const flop = ranksOf(flopCards);
  return {
    [PLAYER_PAIR_PLUS_FLOP_MATCH]: p1 === p2 && flop.includes(p1),
    // Every hole card against every flop rank, not fixed positions.
    [PLAYER_CARD_PLUS_FLOP_PAIR]: [p1, p2].some((rank) => flop.filter((r) => r === rank).length >= 2),
  };
}

export function detectStraightScenario(
  playerCards: readonly string[],
  flopCards: readonly string[],
): Record<string, boolean> {
  const values = new Set(ranksOf([...playerCards, ...flopCards]).map((rank) => RANK_VALUES[rank]));
  return { [STRAIGHT]: values.size === 5 && straightHigh(values) !== null };
}

export function detectAllScenarios(
  playerCards: readonly string[],
  flopCards: readonly string[],
  config: EngineConfig = defaultEngineConfig(),
): Record<string, boolean> {
  const found: Record<string, boolean> = {
    ...detectHighCardScenario(playerCards, flopCards, config),
    ...detectPairScenarios(playerCards, flopCards),
    ...detectTwoPairScenarios(playerCards, flopCards),
    ...detectThreeOfKindScenarios(playerCards, flopCards),
    ...detectStraightScenario(playerCards, flopCards),
  };
  const ordered: Record<string, boolean> = {};
  for (const name of ALL_SCENARIOS) ordered[name] = found[name];
  return ordered;
}

function primaryScenario(detectedCategory: number, matched: readonly string[]): string {
  const detected = CATEGORY_KEYS[detectedCategory];
  if (PRIMARY_FROM_HAND.has(detected) && matched.length > 0) return detected;
  const groups = matched.map((name) => SCENARIO_GROUP[name]);
  if (groups.length === 0) return NONE_GROUP;
  // Python: max(groups, key=lambda group: GROUP_STRENGTH[group]) -
  // first-occurrence tie-break preserved (strict `>`, not `>=`).
  let best = groups[0];
  let bestStrength = GROUP_STRENGTH[best];
  for (const group of groups.slice(1)) {
    const strength = GROUP_STRENGTH[group];
    if (strength > bestStrength) {
      best = group;
      bestStrength = strength;
    }
  }
  return best;
}

function groupFlags(checks: Record<string, boolean>): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  for (const group of [PAIR, TWO_PAIR, THREE_OF_A_KIND, STRAIGHT]) {
    flags[group] = Object.entries(checks).some(([name, value]) => value && SCENARIO_GROUP[name] === group);
  }
  flags[HIGH_CARD_AKQ] = checks[HIGH_CARD_AKQ];
  return flags;
}

export interface PlayerDecision {
  playerCards: string[];
  flopCards: string[];
  detectedHand: string;
  matchedScenarios: string[];
  scenarioChecks: Record<string, boolean>;
  groupFlags: Record<string, boolean>;
  primaryScenario: string;
  decision: typeof PLAY | typeof DONT_PLAY;
  reason: string;
  dryRun: true;
}

/**
 * The decision for five confirmed cards. Throws InvalidCardError on bad
 * input - callers with unconfirmed cards want evaluateRound(), which
 * returns WAIT instead of ever reaching this.
 */
export function detectPlayerDecision(
  playerCards: readonly string[],
  flopCards: readonly string[],
  config: EngineConfig = defaultEngineConfig(),
): PlayerDecision {
  const [player, flop] = checkCards(playerCards, flopCards);
  const checks = detectAllScenarios(player, flop, config);
  const matched = Object.entries(checks)
    .filter(([, hit]) => hit)
    .map(([name]) => name);
  const evaluated = evaluateHand([...player, ...flop]);
  const detected = CATEGORY_KEYS[evaluated.category];
  const deciding = matched.filter((name) => config.playScenarios.includes(name));
  const decision = deciding.length > 0 ? PLAY : DONT_PLAY;

  let reason: string;
  if (deciding.length > 0) {
    reason = `matched ${deciding.join(", ")}`;
  } else if (matched.length > 0) {
    reason = `matched ${matched.join(", ")}, none of which is set to play`;
  } else {
    reason = `no pair, two pair, trips or straight, and no ${config.highCardRanks.join("/")} in the ${
      config.highCardSource === "player" ? "player's cards" : "player's cards or the flop"
    }`;
  }

  return {
    playerCards: player,
    flopCards: flop,
    detectedHand: detected,
    matchedScenarios: matched,
    scenarioChecks: checks,
    groupFlags: groupFlags(checks),
    primaryScenario: primaryScenario(evaluated.category, matched),
    decision,
    reason,
    dryRun: true,
  };
}

// -- dealer qualification: separate from the player's decision ---------------

function rankNameFor(value: number): string {
  return Object.entries(RANK_VALUES).find(([, v]) => v === value)![0];
}

export interface DealerQualification {
  dealerCards: string[];
  boardCards: string[];
  dealerHand: string | null;
  dealerHandDetail: string | null;
  dealerBestFive: string[] | null;
  dealerQualified: boolean | null;
  reason: string | null;
}

/** Does the dealer's final hand qualify (pair of 4s or better)? */
export function evaluateDealerQualification(
  dealerCards: readonly (string | null)[] | null,
  boardCards: readonly (string | null)[] | null,
): DealerQualification {
  const dealer = (dealerCards ?? []).filter((card): card is string => Boolean(card));
  const board = (boardCards ?? []).filter((card): card is string => Boolean(card));
  const result: DealerQualification = {
    dealerCards: dealer,
    boardCards: board,
    dealerHand: null,
    dealerHandDetail: null,
    dealerBestFive: null,
    dealerQualified: null,
    reason: null,
  };
  if (dealer.length !== 2 || dealer.length + board.length < 5) {
    result.reason = "waiting for the dealer's cards and the board";
    return result;
  }

  let evaluated;
  try {
    evaluated = evaluateHand([...dealer, ...board]);
  } catch (error) {
    if (error instanceof InvalidCardError) {
      result.reason = `cannot evaluate: ${error.message}`;
      return result;
    }
    throw error;
  }

  const category = evaluated.category;
  let detail = CATEGORY_KEYS[category];
  if (category === 2) {
    detail = `PAIR OF ${rankNameFor(evaluated.score[1])}s`;
  }
  const qualified = dealerQualifies(evaluated);
  return {
    dealerCards: dealer.map(normalizeCard),
    boardCards: board.map(normalizeCard),
    dealerHand: CATEGORY_KEYS[category],
    dealerHandDetail: detail,
    dealerBestFive: evaluated.bestFive,
    dealerQualified: qualified,
    reason: qualified ? `${detail} is pair of 4s or better` : `${detail} is below a pair of 4s`,
  };
}

// -- confirmation gate --------------------------------------------------------

export interface SlotInfo {
  card: string | null;
  status: CardStatus | null;
  readings: number;
}

/** Why one slot's card is not confirmed, or null when it is. */
export function slotProblem(
  slot: string,
  info: SlotInfo | null | undefined,
  config: EngineConfig = defaultEngineConfig(),
): string | null {
  const card = info?.card ?? null;
  const status = info?.status ?? "EMPTY";
  const readings = info?.readings ?? 0;
  if (!card) return `${slot}: no card (${status})`;
  if (!ACCEPTED_STATUSES.includes(status as CardStatus)) return `${slot}: ${card} is ${status}`;
  if (readings < config.minReadings) return `${slot}: ${card} has ${readings} reading(s), needs ${config.minReadings}`;
  return null;
}

/**
 * Which of the five decision cards are not safe to decide on yet. `slots`
 * maps slot -> {card, status, readings} for at least the player and flop
 * slots. Empty return means all five are confirmed.
 */
export function gateSlots(
  slots: Partial<Record<CardSlot, SlotInfo>>,
  config: EngineConfig = defaultEngineConfig(),
): string[] {
  const problems = [...PLAYER_SLOTS, ...FLOP_SLOTS]
    .map((slot) => slotProblem(slot, slots[slot], config))
    .filter((problem): problem is string => problem !== null);
  if (problems.length === 0) {
    const cards = [...PLAYER_SLOTS, ...FLOP_SLOTS].map((slot) => slots[slot]!.card as string);
    if (new Set(cards).size !== cards.length) {
      problems.push(`the same card is read in two places: ${cards.join(" ")}`);
    }
  }
  return problems;
}

export interface RoundEvaluation {
  playerCards: (string | null)[];
  flopCards: (string | null)[];
  detectedHand: string | null;
  matchedScenarios: string[];
  scenarioChecks: Record<string, boolean>;
  groupFlags: Record<string, boolean>;
  primaryScenario: string | null;
  decision: string;
  reason: string;
  waitReasons: string[];
  dryRun: true;
  roundId: number | string | null;
  dealerCards: string[];
  dealerHand: string | null;
  dealerQualified: boolean | null;
}

/**
 * The full result for one poll: WAIT, or the decision with its reasons.
 * `dealer` is attached for the log/UI and never changes the decision.
 */
export function evaluateRound(
  slots: Partial<Record<CardSlot, SlotInfo>>,
  roundId: number | string | null = null,
  config: EngineConfig = defaultEngineConfig(),
  dealer: DealerQualification | null = null,
): RoundEvaluation {
  const player = PLAYER_SLOTS.map((slot) => slots[slot]?.card ?? null);
  const flop = FLOP_SLOTS.map((slot) => slots[slot]?.card ?? null);
  const problems = gateSlots(slots, config);

  let base: Omit<RoundEvaluation, "roundId" | "dealerCards" | "dealerHand" | "dealerQualified">;
  if (problems.length > 0) {
    base = {
      playerCards: player,
      flopCards: flop,
      detectedHand: null,
      matchedScenarios: [],
      scenarioChecks: {},
      groupFlags: {},
      primaryScenario: null,
      decision: WAIT,
      reason: WAIT_REASON,
      waitReasons: problems,
      dryRun: true,
    };
  } else {
    try {
      const decision = detectPlayerDecision(player as string[], flop as string[], config);
      base = { ...decision, waitReasons: [] };
    } catch (error) {
      if (!(error instanceof InvalidCardError)) throw error;
      base = {
        playerCards: player,
        flopCards: flop,
        detectedHand: null,
        matchedScenarios: [],
        scenarioChecks: {},
        groupFlags: {},
        primaryScenario: null,
        decision: WAIT,
        reason: "cards cannot be evaluated",
        waitReasons: [error.message],
        dryRun: true,
      };
    }
  }

  return {
    ...base,
    roundId,
    dealerCards: dealer?.dealerCards ?? [],
    dealerHand: dealer?.dealerHandDetail ?? null,
    dealerQualified: dealer?.dealerQualified ?? null,
  };
}

// -- following a live session without spamming the log -----------------------

/**
 * Runs the engine each poll and tracks what changed, without itself logging
 * (log-text formatting is out of scope for this MVP - see the module
 * docstring). The dedup bookkeeping (loggedWait/lastDecisionKey/dealerKey)
 * is preserved structurally so a future logging pass can use it exactly as
 * Python's ScenarioMonitor does; without a logger attached it is presently
 * inert beyond determining `changed` flags a caller could act on.
 */
export class ScenarioMonitor {
  config: EngineConfig;
  // Python: self.round_id = object() - a value guaranteed to be `!=` to
  // anything else, so the very first observe() call is always "a new round"
  // even if a real round id could legitimately be 0/null later. Symbol() is
  // the direct TS equivalent (Phase 5/9 finding).
  private roundId: unknown = Symbol("scenario-monitor-initial-round");
  private loggedWait = false;
  private lastDecisionKey: string | null = null;
  private dealerKey: string | null = null;
  lastResult: RoundEvaluation | null = null;

  constructor(config: EngineConfig = defaultEngineConfig()) {
    this.config = config;
  }

  private newRound(roundId: unknown): void {
    this.roundId = roundId;
    this.loggedWait = false;
    this.lastDecisionKey = null;
    this.dealerKey = null;
  }

  observe(
    slots: Partial<Record<CardSlot, SlotInfo>>,
    roundId: number | string,
    dealerCards: readonly (string | null)[] | null = null,
    boardReady = false,
  ): RoundEvaluation {
    if (roundId !== this.roundId) this.newRound(roundId);

    let dealer: DealerQualification | null = null;
    const board = BOARD_SLOTS.map((slot) => slots[slot]?.card ?? null);
    if (boardReady && dealerCards && dealerCards.every(Boolean) && board.every(Boolean)) {
      dealer = evaluateDealerQualification(dealerCards, board);
    }

    const result = evaluateRound(slots, roundId, this.config, dealer);
    this.lastResult = result;

    if (result.decision === WAIT) {
      if (this.lastDecisionKey === null && !this.loggedWait) {
        this.loggedWait = FLOP_SLOTS.some((slot) => Boolean(slots[slot]?.card));
      }
    } else {
      const key = JSON.stringify([result.playerCards, result.flopCards, result.decision, result.matchedScenarios]);
      if (key !== this.lastDecisionKey) this.lastDecisionKey = key;
    }

    if (dealer && dealer.dealerQualified !== null) {
      const key = JSON.stringify([dealer.dealerCards, dealer.boardCards]);
      if (key !== this.dealerKey) this.dealerKey = key;
    }

    return result;
  }
}
