/**
 * Scenarios: the user's own rules about when to ante and when to fold.
 * Ported from poker/scenarios.py.
 *
 * Rules are stored as loose, dict-like objects with SNAKE_CASE keys
 * (matching config/scenarios.json's actual on-disk field names verbatim,
 * e.g. `previous_dealer_hand`, `player_win_streak`) rather than camelCase -
 * a deliberate choice so an existing scenarios.json can eventually be
 * imported without a key-renaming step. This mirrors Python's own
 * looseness: poker/scenarios.py never assumes a fixed rule schema either
 * (see sameQuestion, which compares whatever keys are present).
 *
 * NOT ported: load(path)/save(scenarios, path) - config/scenarios.json file
 * I/O. A future loadScenarios()/saveScenarios() will be written fresh
 * against chrome.storage instead.
 */

import { HAND_NAMES } from "./handEvaluator";
import { ACCEPTED_STATUSES } from "./scenarioEngine";
import {
  BOARD_CONDITIONS,
  DRAWS,
  FLOP_PAIRED,
  FLOP_SLOTS,
  HIGH_AKQ,
  HIGH_AKQ_HOLE,
  HIGH_CARDS,
  HOLE_SLOTS,
  OVERCARDS,
  PAIR_SOURCES,
  describeFlopFromSlots,
  type FlopFeatures,
} from "./boardFeatures";
import type { CardSlot, CardStatus } from "./types";

export const ANY = "Any";
export const HAND_CHOICES: string[] = [
  ANY,
  ...Object.keys(HAND_NAMES)
    .map(Number)
    .sort((a, b) => a - b)
    .map((key) => HAND_NAMES[key]),
];

// The five cards a flop rule is about: the player's two and the flop's three.
export const DECISION_SLOTS: readonly CardSlot[] = [...HOLE_SLOTS, ...FLOP_SLOTS];

// The evaluator's own name for a hand with no pair or better.
export const HIGH_CARD = HAND_NAMES[1];

export const CONDITION_CHOICES: string[] = [
  ANY,
  ...DRAWS,
  ...PAIR_SOURCES,
  ...Object.keys(OVERCARDS)
    .map(Number)
    .sort((a, b) => a - b)
    .map((key) => OVERCARDS[key]),
  ...BOARD_CONDITIONS,
];

export const PLAYER = "Player";
export const DEALER = "Dealer";
export const TIE = "Tie";
export const WINNER_CHOICES = [ANY, PLAYER, DEALER, TIE];

export const STREAK_CHOICES = [ANY, "2", "3", "4"];

export function streakFromChoice(choice: string): number {
  if (choice === ANY) return 0;
  const parsed = Number(choice);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function streakChoice(streak: number): string {
  return streak ? String(streak) : ANY;
}

export const ANTE = "ante";
export const SKIP = "skip";
export const PLAY = "play";
export const FOLD = "fold";

// Keys on a rule that are not part of the question it asks.
export const METADATA_KEYS = ["action", "name", "taught"] as const;

export const PREROUND_ACTIONS = [ANTE, SKIP];
export const FLOP_ACTIONS = [PLAY, FOLD];

export const ACTION_LABELS: Record<string, string> = {
  [ANTE]: "Ante",
  [SKIP]: "Skip round",
  [PLAY]: "Play on",
  [FOLD]: "Fold",
};

/** A scenario rule: loose, dict-like, snake_case keys (see module docstring). */
export type Rule = Record<string, string | number | boolean | undefined>;

export interface ScenarioSection {
  default: string;
  rules: Rule[];
}

export interface Scenarios {
  preround: ScenarioSection;
  flop: ScenarioSection;
}

export const DEFAULTS: Scenarios = {
  preround: { default: ANTE, rules: [] },
  flop: { default: PLAY, rules: [] },
};

// -- building rules -----------------------------------------------------------

/** A rule about the round that just finished. */
export function preroundRule(
  previousDealerHand: string | null,
  previousPlayerHand: string | null,
  action: string,
  name?: string,
  previousWinner: string = ANY,
  playerWinStreak = 0,
): Rule {
  if (!PREROUND_ACTIONS.includes(action)) throw new Error(`Unknown action ${action}`);
  if (!WINNER_CHOICES.includes(previousWinner)) throw new Error(`Unknown winner ${previousWinner}`);
  const rule: Rule = {
    previous_dealer_hand: previousDealerHand || ANY,
    previous_player_hand: previousPlayerHand || ANY,
    previous_winner: previousWinner || ANY,
    player_win_streak: playerWinStreak || 0,
    action,
  };
  rule.name = name || describePreround(rule);
  return rule;
}

/** A rule about the situation on the flop. */
export function flopRule(hand: string | null, condition: string | null, action: string, name?: string): Rule {
  if (!FLOP_ACTIONS.includes(action)) throw new Error(`Unknown action ${action}`);
  const rule: Rule = { hand: hand || ANY, condition: condition || ANY, action };
  rule.name = name || describeFlopRule(rule);
  return rule;
}

function describePreround(rule: Rule): string {
  const parts: string[] = [];
  const streak = Number(rule.player_win_streak) || 0;
  if (streak) {
    parts.push(`the player won the last ${streak} rounds`);
  } else if ((rule.previous_winner ?? ANY) !== ANY) {
    parts.push(`${String(rule.previous_winner).toLowerCase()} won`);
  }
  if ((rule.previous_dealer_hand ?? ANY) !== ANY) parts.push(`dealer had ${rule.previous_dealer_hand}`);
  if ((rule.previous_player_hand ?? ANY) !== ANY) parts.push(`player had ${rule.previous_player_hand}`);
  const condition = parts.length ? parts.join(" and ") : "every round";
  return `If ${condition}, ${ACTION_LABELS[rule.action as string].toLowerCase()}`;
}

function describeFlopRule(rule: Rule): string {
  const parts: string[] = [];
  if ((rule.hand ?? ANY) !== ANY) parts.push(String(rule.hand));
  if ((rule.condition ?? ANY) !== ANY) parts.push(String(rule.condition));
  const condition = parts.length ? parts.join(" with ") : "any flop";
  return `If ${condition}, ${ACTION_LABELS[rule.action as string].toLowerCase()}`;
}

// -- the standard set ---------------------------------------------------------

/** The rules the app ships with, ready to be added to a user's own set. */
export function standardRules(): Scenarios {
  return {
    preround: {
      default: ANTE,
      rules: [
        preroundRule(ANY, ANY, ANTE, "If the player won the last 2 rounds, increase bet and play", ANY, 2),
        preroundRule(ANY, ANY, SKIP, "If the dealer won the last round, skip this one", DEALER),
        preroundRule(ANY, ANY, ANTE, "If the player won the last round, play", PLAYER),
      ],
    },
    flop: {
      default: PLAY,
      rules: [
        flopRule(ANY, FLOP_PAIRED, PLAY, "If the flop is paired, play on"),
        flopRule(
          HIGH_CARD,
          HIGH_AKQ_HOLE,
          PLAY,
          "If the hand is High Card and one of my two cards is A, K or Q, play on",
        ),
      ],
    },
  };
}

/** Add any standard rule the user does not already have. Returns how many. */
export function addStandardRules(scenarios: Scenarios, section?: "preround" | "flop"): number {
  let added = 0;
  const wanted = standardRules();
  const sections: Array<"preround" | "flop"> = section ? [section] : ["preround", "flop"];
  for (const key of sections) {
    if (!scenarios[key]) scenarios[key] = { default: DEFAULTS[key].default, rules: [] };
    if (!scenarios[key].rules) scenarios[key].rules = [];
    for (const rule of wanted[key].rules) {
      if (scenarios[key].rules.some((other) => sameQuestion(rule, other))) continue;
      scenarios[key].rules.push(rule);
      added += 1;
    }
  }
  return added;
}

/** True when two rules ask about the same situation, whatever they do. */
export function sameQuestion(one: Rule, other: Rule): boolean {
  const keys = new Set([...Object.keys(one), ...Object.keys(other)]);
  for (const key of METADATA_KEYS) keys.delete(key);
  for (const key of keys) {
    if (one[key] !== other[key]) return false;
  }
  return true;
}

// -- applying rules -------------------------------------------------------

function matchesCondition(condition: string, features: FlopFeatures): boolean {
  if (condition === ANY) return true;
  if (DRAWS.includes(condition)) return features.draw === condition;
  if (PAIR_SOURCES.includes(condition)) return features.pair === condition;
  if (Object.values(OVERCARDS).includes(condition)) return OVERCARDS[features.overcards] === condition;
  if (condition === FLOP_PAIRED) return Boolean(features.flopPaired);
  if (condition === HIGH_AKQ) return features.highest !== null && HIGH_CARDS.includes(features.highest);
  if (condition === HIGH_AKQ_HOLE) return features.highestHole !== null && HIGH_CARDS.includes(features.highestHole);
  return false;
}

/** Does this flop condition hold for this situation? Public name for matchesCondition. */
export function conditionHolds(condition: string, features: FlopFeatures): boolean {
  return matchesCondition(condition, features);
}

/**
 * How many rounds in a row the player has just won. `history` is the
 * recorded rounds, most recent first. Counting stops at the first round the
 * player did not win.
 */
export function playerWinStreak(history: ReadonlyArray<{ winner?: string } | null | undefined> | null | undefined): number {
  let streak = 0;
  for (const record of history ?? []) {
    if ((record ?? {}).winner !== PLAYER) break;
    streak += 1;
  }
  return streak;
}

/** [action, rule] for the round about to start. */
export function decidePreround(
  scenarios: Scenarios,
  previous: Record<string, unknown> | null,
  history?: ReadonlyArray<Record<string, unknown> | null> | null,
): readonly [string, Rule | null] {
  const section = scenarios.preround ?? DEFAULTS.preround;
  if (!previous) return [section.default ?? ANTE, null];

  const effectiveHistory = history ?? [previous as { winner?: string }];
  const streak = playerWinStreak(effectiveHistory as Array<{ winner?: string }>);

  for (const rule of section.rules ?? []) {
    const dealerHand = rule.previous_dealer_hand ?? ANY;
    const playerHand = rule.previous_player_hand ?? ANY;
    const winner = rule.previous_winner ?? ANY;
    const wantedStreak = Number(rule.player_win_streak) || 0;
    if (dealerHand !== ANY && previous.dealer_hand !== dealerHand) continue;
    if (playerHand !== ANY && previous.player_hand !== playerHand) continue;
    if (winner !== ANY && previous.winner !== winner) continue;
    if (wantedStreak && streak < wantedStreak) continue;
    return [rule.action as string, rule];
  }
  return [section.default ?? ANTE, null];
}

/** [action, rule] for the flop decision, or [null, null] before the flop. */
export function decideFlop(scenarios: Scenarios, features: FlopFeatures | null): readonly [string | null, Rule | null] {
  if (!features) return [null, null];
  const section = scenarios.flop ?? DEFAULTS.flop;
  for (const rule of section.rules ?? []) {
    if ((rule.hand ?? ANY) !== ANY && features.hand !== rule.hand) continue;
    if (!matchesCondition(String(rule.condition ?? ANY), features)) continue;
    return [rule.action as string, rule];
  }
  return [section.default ?? PLAY, null];
}

/** Which of the five decision cards the tracker has not settled yet. */
export function unsettledSlots(statuses: Partial<Record<CardSlot, CardStatus>> | null | undefined): CardSlot[] {
  return DECISION_SLOTS.filter((slot) => !ACCEPTED_STATUSES.includes((statuses ?? {})[slot] as CardStatus));
}

export interface DecisionResult {
  features: FlopFeatures | null;
  waitingFor: CardSlot[];
  flopAction: string | null;
  flopRule: Rule | null;
  preroundAction: string;
  preroundRule: Rule | null;
}

/** What the rules say about the table as the tracker currently reads it. */
export function decideFromCards(
  scenarios: Scenarios,
  cards: Partial<Record<CardSlot, string | null>> | null,
  previous: Record<string, unknown> | null = null,
  history: ReadonlyArray<Record<string, unknown> | null> | null = null,
  statuses: Partial<Record<CardSlot, CardStatus>> | null = null,
): DecisionResult {
  const waitingFor = statuses !== null ? unsettledSlots(statuses) : [];
  const features = waitingFor.length ? null : describeFlopFromSlots(cards ?? {});
  const [flopAction, flopRuleUsed] = decideFlop(scenarios, features);
  const [preroundAction, preroundRuleUsed] = decidePreround(scenarios, previous, history);
  return {
    features,
    waitingFor,
    flopAction,
    flopRule: flopRuleUsed,
    preroundAction,
    preroundRule: preroundRuleUsed,
  };
}
