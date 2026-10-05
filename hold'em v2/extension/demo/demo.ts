/**
 * Local controlled/demo practice page logic.
 *
 * This is deliberately the ONLY place that owns the page's DOM contract
 * (`[data-slot]` elements with a `data-card` attribute) that
 * src/adapters/demo/demoAdapter.ts reads. No screenshots, OCR, or pixel
 * matching anywhere here - card state is set directly as known values, by
 * design, so the extension side can be tested deterministically.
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

  const stateElement = document.getElementById("demo-state");
  stateElement?.setAttribute("data-phase", phase);
  stateElement?.setAttribute("data-round-id", String(roundId));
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
