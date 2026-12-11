"""The whole flow, end to end, on synthetic screen pictures (no casino, no network, no database).

    screen picture -> find the table (no calibration) -> read the nine cards -> card memory -> round lifecycle
    -> Scenario Engine with the win / lose / draw chances -> the window's banner (decision + chances)
    -> round complete: result from the nine cards, hand saved exactly once -> table clears -> next-round SKIP ROUND

Everything that runs is the real code - the real recognition on real pixels, the real Tracker._tick, the real window and
banner. Only the screen grab (it returns the synthetic pictures), the save (it records instead of writing) and the
database check are stood in for. The pictures are drawn by tests/synthetic_table.py and must never be used to teach cards.
"""

import queue

import pytest

import fake_cards
import round_lifecycle as rl
import synthetic_table as st
import tracker as tracker_module
from poker import flop_odds
from poker import scenario_engine as se
from poker import scenarios as scenario_rules
from poker.hand_record import build_hand_record

from test_decision_voice import application, engine, root  # noqa: F401 - fixtures

pytestmark = pytest.mark.skipif(not fake_cards.fonts_available(), reason="no fonts to draw the test cards with")

HAND = dict(st.FULL_HAND)            # player 8S 9C, flop 2D QH 3D, turn 3H, river 6S, dealer 8D QD: the dealer's queens win
PLAYER = {slot: HAND[slot] for slot in ("player_1", "player_2")}
FLOP = {slot: HAND[slot] for slot in ("flop_1", "flop_2", "flop_3")}
DEALER_DOWN = ("dealer_1", "dealer_2")
SKIP_AFTER_A_DEALER_WIN = {
    "preround": {"default": scenario_rules.ANTE,
                 "rules": [scenario_rules.preround_rule(scenario_rules.ANY, scenario_rules.ANY, scenario_rules.SKIP,
                                                        previous_winner=scenario_rules.DEALER)]},
    "flop": {"default": scenario_rules.PLAY, "rules": []},
}

# The round as the screen shows it, picture by picture.
STAGES = [
    ("player and flop", {**PLAYER, **FLOP}, DEALER_DOWN),
    ("turn", {**PLAYER, **FLOP, "turn": HAND["turn"]}, DEALER_DOWN),
    ("river", {**PLAYER, **FLOP, "turn": HAND["turn"], "river": HAND["river"]}, DEALER_DOWN),
    ("showdown", HAND, ()),
]


@pytest.fixture
def screen(monkeypatch):
    """The 'screen' is whichever synthetic picture the test put up; saves are recorded, never written."""
    shown = {"frame": st.table({})}
    saved = []
    monkeypatch.setattr(tracker_module, "grab_full_screen", lambda monitor=1: shown["frame"])
    monkeypatch.setattr(tracker_module, "monitor_origin", lambda monitor=1: (0, 0))

    def insert(record):
        if any(row["hand_fingerprint"] == record["hand_fingerprint"] for row in saved):
            return False, None
        saved.append(dict(record))
        return True, {"id": len(saved), "hand_fingerprint": record["hand_fingerprint"]}

    monkeypatch.setattr(tracker_module.db, "insert_hand", insert)
    monkeypatch.setattr(tracker_module.excel_export, "append_hand", lambda row: None)
    monkeypatch.setattr(tracker_module.Tracker, "ASYNC_SAVE", False)
    monkeypatch.setattr(se, "load_engine_config", lambda: se.EngineConfig())       # the shipped default: decide by the odds
    shown["saved"] = saved
    return shown


def run_round(screen, sink, polls=6):
    """Show each stage for a few polls; hand every update to `sink`. Returns {stage: last update}."""
    tracker = screen["tracker"]
    last = {}
    for name, cards, face_down in STAGES:
        screen["frame"] = st.table(cards, face_down=face_down)
        for _ in range(polls):
            tracker._tick()
            flop_odds.wait_until_idle()      # the chances are worked out off the loop; real polls are ~0.2 s apart
            while not tracker.events.empty():
                kind, payload = tracker.events.get_nowait()
                sink(kind, payload)
                if kind == "update":
                    last[name] = payload
    return last


def new_tracker():
    # The synthetic cards are drawn in a different font from the casino's and the dealer's read at about 0.78 - just under
    # the 0.80 a dealer card must reach in the app (the dealer's cards are on screen only briefly, so a weak read there is
    # refused). The bar is lowered for these pictures only; every other setting is the app's own.
    return tracker_module.Tracker({"monitor": 1, "regions": {}, "game_window_title": "", "exclude_own_windows": False,
                                   "clear_frames": 3, "stable_frames": 2,
                                   "dealer_min_confidence": 0.70, "dealer_strong_confidence": 0.75}, queue.Queue())


def test_one_round_from_pixels_to_the_saved_hand(screen):
    screen["tracker"] = new_tracker()
    last = run_round(screen, lambda kind, payload: None)

    # 1. every card was read from the picture, with no calibration
    shown = last["showdown"]["cards"]
    assert {slot: shown.get(slot) for slot in HAND} == HAND

    # 2. at the flop: the engine decided by the chances for exactly these five cards
    scenario = last["player and flop"]["scenario"]
    expected = flop_odds.odds(list(PLAYER.values()), list(FLOP.values()))
    assert scenario["odds"] == expected
    assert scenario["decision"] == (se.PLAY if expected["decision"] == flop_odds.PLAY else se.DONT_PLAY)
    assert "WIN" in scenario["reason"]

    # 3. the round completed and its result came from the nine cards straight away
    lifecycle = last["showdown"]["lifecycle"]
    assert lifecycle["state"] == rl.COMPLETE and lifecycle["result_status"] == rl.RESULT_CONFIRMED
    assert lifecycle["result"] == build_hand_record(HAND)["winner"] == "Dealer"

    # 4. the hand was saved exactly once, with the right cards
    assert len(screen["saved"]) == 1
    record = screen["saved"][0]
    assert {slot: record[slot] for slot in HAND} == HAND and record["winner"] == "Dealer"


def test_the_window_shows_the_decision_with_the_chances_then_skip_round(screen, application):
    application.scenarios = SKIP_AFTER_A_DEALER_WIN
    application.start()
    application.tracker._fake = True
    screen["tracker"] = new_tracker()
    banners = []

    def sink(kind, payload):
        application._handle_event(kind, payload)
        banner = application.decision_banner
        banners.append((banner.text, banner.detail))

    run_round(screen, sink)
    # While the hand is played: LEANING PLAY / LEANING DON'T PLAY with the chances beside it, the same all hand.
    in_hand = [entry for entry in banners if entry[0].startswith("LEANING")]
    assert in_hand, banners
    expected = flop_odds.summary(flop_odds.odds(list(PLAYER.values()), list(FLOP.values())))
    assert all(detail == expected for _, detail in in_hand)
    # Once the round is over the decision is final and shown as the word alone (nothing left to decide).
    assert any(text in ("PLAY NOW", "DON'T PLAY") and detail == "" for text, detail in banners)
    assert not any(text == "RESULT PENDING" for text, _ in banners)  # the result counts straight away (1.1.2)

    # the table clears: betting for the next round - the dealer won, so the rule says SKIP ROUND
    screen["frame"] = st.table({})
    for _ in range(8):
        screen["tracker"]._tick()
        while not screen["tracker"].events.empty():
            sink(*screen["tracker"].events.get_nowait())
    assert ("SKIP ROUND", "") in banners[-8:]
    assert screen["saved"] and len(screen["saved"]) == 1
