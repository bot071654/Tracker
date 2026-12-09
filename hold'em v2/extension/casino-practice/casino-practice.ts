/**
 * Local controlled/practice Casino-Hold'em-styled page logic.
 *
 * This is a second, independent local practice page alongside
 * extension/demo/ - it exists to prove the Site Adapter Registry dispatches
 * correctly between two different pages, not to replace the original demo.
 *
 * Owns the SAME DOM contract as extension/demo/demo.ts (`[data-slot]`
 * elements with a `data-card` attribute), which
 * src/adapters/casinoPractice/casinoPracticeAdapter.ts reads. No
 * screenshots, OCR, pixel matching, or real casino connection anywhere here
 * - card state is set directly as known synthetic values.
 *
 * Reuses the already-ported, already-tested tracker core (derivePhase,
 * buildHandRecord) rather than reimplementing phase/result logic here.
 */

import { CARD_SLOTS, derivePhase } from "../src/core/state";
import { buildHandRecord } from "../src/core/handRecord";
import type { CardSlot } from "../src/core/types";

type Hand = Record<CardSlot, string>;

const RED_SUITS = new Set(["H", "D"]);

const HANDS: Record<string, Hand> = {
  dealerWins: {
    player_1: "8S", player_2: "9C",
    flop_1: "2D", flop_2: "QH", flop_3: "3D",
    turn: "3H", river: "6S",
    dealer_1: "8D", dealer_2: "QD",
  },
  playerWins: {
    player_1: "AS", player_2: "AH",
    flop_1: "2D", flop_2: "5H", flop_3: "9C",
    turn: "KD", river: "3S",
    dealer_1: "7C", dealer_2: "8C",
  },
  tie: {
    player_1: "AS", player_2: "AH",
    flop_1: "2D", flop_2: "3D", flop_3: "4D",
    turn: "5D", river: "6D",
    dealer_1: "KS", dealer_2: "KH",
  },
  // Phase 12: a fourth fixture, distinct from every card ever used by the
  // three above (and by demo/demo.ts's identical three) - added specifically
  // so a release-validation pass has a hand guaranteed never already
  // recorded in Railway, without gambling on which of the original three
  // happens to be unused. Player pairs tens, dealer pairs eights (qualifies
  // - beats "pair of 4s or better"), board has no accidental straight/flush
  // across either seat's best-of-7: Winner: Player.
  freshRelease: {
    player_1: "10H", player_2: "10D",
    flop_1: "3C", flop_2: "6S", flop_3: "9D",
    turn: "JH", river: "4C",
    dealer_1: "8H", dealer_2: "8S",
  },
  // Phase 14: a fifth fixture, distinct from every card used by the four
  // above (and by demo/demo.ts's identical three) - the Phase 14 live
  // history test found every existing fixture already recorded in Railway,
  // so its hand fingerprint always came back Duplicate and pre-round
  // history stayed empty. Player pairs jacks, dealer pairs fours (exactly
  // the qualifying threshold - "pair of 4s or better"), no accidental
  // straight/flush across either seat's best-of-7: Winner: Player.
  phase14History: {
    player_1: "JC", player_2: "JD",
    flop_1: "2C", flop_2: "5C", flop_3: "7S",
    turn: "6H", river: "QS",
    dealer_1: "4S", dealer_2: "4H",
  },
  // Phase 15: a sixth fixture, distinct from every card used by the five
  // above (and by demo/demo.ts's identical three) - needed for the real
  // service-worker-restart persistence test (create a hand, confirm
  // Pre-round, reload the extension, confirm it survives), which requires a
  // fingerprint guaranteed never already recorded in Railway. Player pairs
  // nines, dealer pairs sevens (qualifies), no accidental straight/flush
  // across either seat's best-of-7 (player's 4 spades among 7 cards is one
  // short of a flush, verified): Winner: Player.
  phase15Persistence: {
    player_1: "9S", player_2: "9H",
    flop_1: "5S", flop_2: "6C", flop_3: "10S",
    turn: "JS", river: "QC",
    dealer_1: "7D", dealer_2: "7H",
  },
};

function emptyCards(): Record<CardSlot, string | null> {
  const cards = {} as Record<CardSlot, string | null>;
  for (const slot of CARD_SLOTS) cards[slot] = null;
  return cards;
}

let currentHandName: keyof typeof HANDS = "dealerWins";
let cards: Record<CardSlot, string | null> = emptyCards();
let roundId = 1;

function currentHand(): Hand {
  return HANDS[currentHandName];
}

function statusFor(phase: string): string {
  if (phase === "WAITING") return "NEXT GAME SOON";
  if (phase === "COMPLETE") return "ROUND COMPLETE";
  return "ROUND IN PROGRESS";
}

function render(): void {
  const phase = derivePhase(cards);

  for (const slot of CARD_SLOTS) {
    const element = document.querySelector<HTMLElement>(`[data-slot="${slot}"]`);
    if (!element) continue;
    const card = cards[slot];
    if (card) {
      element.dataset.card = card;
      element.textContent = card;
      element.classList.add("filled");
      element.classList.toggle("red", RED_SUITS.has(card.slice(-1)));
    } else {
      delete element.dataset.card;
      element.textContent = "--";
      element.classList.remove("filled", "red");
    }
  }

  const stateElement = document.getElementById("table-state");
  stateElement?.setAttribute("data-phase", phase);
  stateElement?.setAttribute("data-round-id", String(roundId));
  const statusLabel = document.getElementById("status-label");
  if (statusLabel) statusLabel.textContent = statusFor(phase);
  const phaseLabel = document.getElementById("phase-label");
  if (phaseLabel) phaseLabel.textContent = phase;
  const roundLabel = document.getElementById("round-label");
  if (roundLabel) roundLabel.textContent = String(roundId);

  renderResult(phase);

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-hand]")) {
    button.setAttribute("aria-pressed", String(button.dataset.hand === currentHandName));
  }
}

function renderResult(phase: string): void {
  const section = document.getElementById("result");
  const text = document.getElementById("result-text");
  if (!section || !text) return;

  if (phase !== "COMPLETE") {
    section.hidden = true;
    return;
  }

  try {
    const record = buildHandRecord(cards as Record<CardSlot, string>);
    text.textContent =
      `Player: ${record.playerHand} | Dealer: ${record.dealerHand} | ` +
      `Winner: ${record.winner}` +
      (record.dealerQualified ? "" : " (dealer did not qualify)");
    section.hidden = false;
  } catch (error) {
    text.textContent = `Could not evaluate: ${(error as Error).message}`;
    section.hidden = false;
  }
}

// -- deal controls ------------------------------------------------------

const ACTIONS: Record<string, () => void> = {
  empty: () => {
    cards = emptyCards();
  },
  player: () => {
    cards.player_1 = currentHand().player_1;
    cards.player_2 = currentHand().player_2;
  },
  flop: () => {
    cards.flop_1 = currentHand().flop_1;
    cards.flop_2 = currentHand().flop_2;
    cards.flop_3 = currentHand().flop_3;
  },
  turn: () => {
    cards.turn = currentHand().turn;
  },
  river: () => {
    cards.river = currentHand().river;
  },
  complete: () => {
    cards.dealer_1 = currentHand().dealer_1;
    cards.dealer_2 = currentHand().dealer_2;
  },
  newRound: () => {
    roundId += 1;
    cards = emptyCards();
  },
};

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-action]")) {
  button.addEventListener("click", () => {
    const action = button.dataset.action;
    if (action && ACTIONS[action]) {
      ACTIONS[action]();
      render();
    }
  });
}

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-hand]")) {
  button.addEventListener("click", () => {
    const hand = button.dataset.hand;
    if (hand && hand in HANDS) {
      currentHandName = hand as keyof typeof HANDS;
      cards = emptyCards();
      render();
    }
  });
}

render();
