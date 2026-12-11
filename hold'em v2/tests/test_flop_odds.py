"""Win / lose / draw chances at the flop decide PLAY / DON'T PLAY (poker/flop_odds.py, Scenario Engine decision_source "odds").

Pure arithmetic on cards: nothing here reads a screen, clicks or bets.
"""

import json
import random
import tkinter as tk

import pytest

from poker import flop_odds as fo
from poker import scenario_engine as se
from poker.hand_evaluator import ALL_CARDS, evaluate_hand

WEAK = (["3C", "7D"], ["JH", "QS", "2D"])          # nothing, no draw, two overcards on the board
STRONG = (["8S", "8D"], ["8H", "2C", "KD"])        # a set
CLOSE = (["AS", "KD"], ["7H", "2C", "9D"])          # ace-king high


# -- the fast scorer is the app's own hand ranking -----------------------------------------------------------------------

def test_the_fast_scorer_ranks_every_hand_exactly_as_the_hand_evaluator_does():
    rng = random.Random(20261211)
    for _ in range(4000):
        cards = rng.sample(ALL_CARDS, rng.choice((5, 6, 7)))
        assert fo.score7([fo._card(card) for card in cards]) == evaluate_hand(cards)["score"], cards


@pytest.mark.parametrize("cards", [
    ["AS", "KS", "QS", "JS", "10S", "2D", "3C"],        # royal flush
    ["5H", "4H", "3H", "2H", "AH", "KD", "QC"],         # steel wheel
    ["9C", "9D", "9H", "9S", "2D", "2C", "KH"],         # quads
    ["7C", "7D", "7H", "4S", "4D", "4C", "KH"],         # two sets make a full house
    ["AC", "2D", "3H", "4S", "5D", "9C", "KH"],         # wheel straight
    ["KC", "KD", "QH", "QS", "JD", "JC", "2H"],         # three pairs
])
def test_edge_hands_score_the_same(cards):
    assert fo.score7([fo._card(card) for card in cards]) == evaluate_hand(cards)["score"]


# -- the chances ----------------------------------------------------------------------------------------------------------

def test_the_chances_add_up_and_are_the_same_every_time():
    first = fo.odds(*CLOSE)
    assert abs(first["win"] + first["lose"] + first["tie"] - 1) < 1e-9
    assert fo.odds(*CLOSE) == first
    assert fo.odds(list(reversed(CLOSE[0])), list(reversed(CLOSE[1]))) == first        # card order does not matter
    assert first["rounds"] == 1081 * fo.DEFAULT_DEALER_SAMPLES


def test_the_chances_are_close_to_a_much_larger_sample():
    usual, larger = fo.odds(*CLOSE), fo.odds(*CLOSE, dealer_samples=40)
    for key in ("win", "lose", "tie", "dealer_qualifies"):
        assert abs(usual[key] - larger[key]) < 0.02, key
    assert abs(usual["ev_call"] - larger["ev_call"]) < 0.08


def test_a_set_plays_and_wins_almost_always():
    result = fo.odds(*STRONG)
    assert result["decision"] == fo.PLAY and result["win"] > 0.9 and result["ev_call"] > 1


def test_a_hand_with_nothing_folds():
    result = fo.odds(*WEAK)
    assert result["decision"] == fo.DONT_PLAY and result["win"] < 0.25 and result["ev_call"] < -1


def test_ace_king_high_is_close_but_calling_loses_less_than_folding():
    result = fo.odds(*CLOSE)
    assert result["decision"] == fo.PLAY and -1 < result["ev_call"] < 0 and 0.45 < result["win"] < 0.6


def test_the_paytable_changes_the_result_of_calling():
    standard = fo.odds(*CLOSE)
    stingy = fo.odds(*CLOSE, paytable={})                                    # every ante win pays only 1:1
    assert stingy["ev_call"] <= standard["ev_call"] and stingy["win"] == standard["win"]


def test_a_card_twice_or_a_missing_card_is_refused():
    with pytest.raises(ValueError):
        fo.odds(["AS", "AS"], ["2C", "3D", "4H"])
    with pytest.raises(ValueError):
        fo.odds(["AS"], ["2C", "3D", "4H"])


def test_the_summary_text():
    assert fo.summary({"win": 0.614, "lose": 0.336, "tie": 0.05}) == "WIN 61% | LOSE 34% | DRAW 5%"
    assert fo.summary(None) == ""


# -- the Scenario Engine decides by the chances by default ------------------------------------------------------------------

def test_the_engine_decides_by_the_chances_by_default():
    assert se.EngineConfig().decision_source == "odds"
    weak = se.detect_player_decision(*WEAK)
    assert weak["decision"] == se.DONT_PLAY and weak["odds"]["decision"] == fo.DONT_PLAY
    assert "WIN" in weak["reason"] and "folding loses less" in weak["reason"]
    close = se.detect_player_decision(*CLOSE)
    assert close["decision"] == se.PLAY and "calling loses less" in close["reason"]
    assert "[ODDS]" in se.format_decision(dict(close, round_id=1))


def test_the_old_pattern_rules_are_still_available():
    result = se.detect_player_decision(*WEAK, se.EngineConfig(decision_source="patterns").validate())
    assert result["odds"] is None and result["decision"] == se.DONT_PLAY
    assert result["matched_scenarios"] == []


def test_the_rules_are_still_detected_when_the_chances_decide():
    result = se.detect_player_decision(*STRONG)
    assert se.PLAYER_PAIR_PLUS_FLOP_MATCH in result["matched_scenarios"]


def test_an_unknown_decision_source_is_refused():
    with pytest.raises(ValueError):
        se.EngineConfig(decision_source="guess").validate()


def test_an_existing_config_file_without_the_new_settings_gets_the_chances(tmp_path):
    path = tmp_path / "scenario_engine.json"
    path.write_text(json.dumps({"high_card_ranks": ["A", "K", "Q"], "min_readings": 2}), encoding="utf-8")
    assert se.load_engine_config(str(path)).decision_source == "odds"
    path.write_text(json.dumps({"decision_source": "patterns"}), encoding="utf-8")
    assert se.load_engine_config(str(path)).decision_source == "patterns"


# -- the banner shows them beside the decision ----------------------------------------------------------------------------

@pytest.fixture
def banner():
    try:
        root = tk.Tk()
    except tk.TclError:
        pytest.skip("no display")
    root.withdraw()
    from ui import decision_banner as db
    made = db.DecisionBanner(root, sound=False)
    made.start()
    yield made
    made.destroy()
    root.destroy()


def test_the_chances_appear_beside_the_decision_and_the_banner_stays_one_line(banner):
    height = banner.height
    banner.show(se.PLAY, "", round_id=1, detail="WIN 61% | LOSE 34% | DRAW 5%")
    assert banner.text == "PLAY NOW" and banner.detail == "WIN 61% | LOSE 34% | DRAW 5%"
    assert banner.height == height
    assert banner.width >= banner.title_font.measure("PLAY NOW") + banner.detail_font.measure(banner.detail)


def test_new_chances_for_the_same_decision_are_not_a_new_decision(banner):
    assert banner.show(se.PLAY, "", round_id=1, detail="WIN 61% | LOSE 34% | DRAW 5%") is True
    assert banner.show(se.PLAY, "", round_id=1, detail="WIN 62% | LOSE 33% | DRAW 5%") is False
    assert banner.detail == "WIN 62% | LOSE 33% | DRAW 5%"


def test_a_decision_without_chances_shows_none_and_the_banner_shrinks_back(banner):
    banner.show(se.PLAY, "", round_id=1, detail="WIN 61% | LOSE 34% | DRAW 5%")
    banner.show(se.WAIT, "", round_id=1)
    assert banner.detail == "" and banner.width == banner._base_width


# -- worked out off the tracker's loop (1.2.0) -----------------------------------------------------------------------------

@pytest.fixture
def background(monkeypatch):
    monkeypatch.setattr(fo, "BACKGROUND", True)


def _forget():
    with fo._lock:
        fo._cache.clear()
        fo._pending.clear()


def test_the_tracker_never_waits_for_the_chances_it_gets_wait_then_the_answer(background):
    _forget()
    hole, flop = ["QC", "JD"], ["4H", "9S", "2C"]
    assert fo.odds_if_ready(hole, flop) is None                 # started in the background, nothing to wait for
    assert fo.wait_until_idle(timeout=10)
    ready = fo.odds_if_ready(hole, flop)
    assert ready == fo.odds(hole, flop)                         # the same answer the direct call gives


def test_a_hand_is_worked_out_once_however_often_it_is_asked_for(monkeypatch, background):
    _forget()
    calls = []
    real = fo._odds
    monkeypatch.setattr(fo, "_odds", lambda *key: calls.append(key) or real(*key))
    for _ in range(5):
        fo.odds_if_ready(["KC", "JD"], ["4H", "9S", "2C"])
    fo.wait_until_idle(timeout=10)
    assert len(calls) == 1


def test_a_bad_hand_is_refused_at_once_not_in_the_background(background):
    with pytest.raises(ValueError):
        fo.odds_if_ready(["AS", "AS"], ["2C", "3D", "4H"])


def test_the_engine_in_the_trackers_loop_says_wait_until_the_chances_are_ready(background):
    _forget()
    hole, flop = ["10C", "JD"], ["4H", "9S", "2C"]
    first = se.detect_player_decision(hole, flop, background=True)
    assert first["decision"] == se.WAIT and first["reason"] == se.ODDS_PENDING_REASON and first["odds"] is None
    fo.wait_until_idle(timeout=10)
    later = se.detect_player_decision(hole, flop, background=True)
    assert later["decision"] in (se.PLAY, se.DONT_PLAY) and later["odds"] == fo.odds(hole, flop)


def test_the_cache_keeps_its_size():
    _forget()
    rng = random.Random(3)
    for _ in range(fo._CACHE_SIZE + 5):
        cards = rng.sample(ALL_CARDS, 5)
        key = fo._key(cards[:2], cards[2:], None, 1)
        fo._store(key, (("win", 0.5),))
    assert len(fo._cache) == fo._CACHE_SIZE


# -- uncertain card reads (1.2.0) -----------------------------------------------------------------------------------------

def _slots(best):
    cards = {"player_1": "AS", "player_2": "KD", "flop_1": "7H", "flop_2": "2C", "flop_3": "9D"}
    return {slot: {"card": card, "status": "CONFIRMED", "readings": 3, "best": best.get(slot, 0.9)}
            for slot, card in cards.items()}


def test_a_weakly_read_decision_card_is_reported_and_the_decision_stands():
    result = se.evaluate_round(_slots({"player_2": 0.70, "flop_3": 0.74}), round_id=1)
    assert result["uncertain_cards"] == ["KD", "9D"]
    assert result["decision"] == se.PLAY                                 # the advice is unchanged; it is only flagged


def test_well_read_cards_are_not_reported():
    assert se.evaluate_round(_slots({}), round_id=1)["uncertain_cards"] == []


def test_the_warning_can_be_turned_off():
    config = se.EngineConfig(uncertain_confidence=0).validate()
    assert se.evaluate_round(_slots({"player_1": 0.63}), round_id=1, config=config)["uncertain_cards"] == []


def test_slots_without_a_confidence_are_never_reported():
    slots = _slots({})
    for slot in slots.values():
        slot.pop("best")
    assert se.evaluate_round(slots, round_id=1)["uncertain_cards"] == []
