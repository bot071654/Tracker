"""The player's own pair rule decides pair hands instead of the odds (EngineConfig.pair_rule).

    a pair of 2s or 3s -> PLAY;  a higher pair with A, K, Q or J in the hole -> PLAY;  a higher pair without one -> DON'T_PLAY
The pair may use the player's own cards or lie on the flop. Any other made hand is left to the odds.
"""

import json

import pytest

from poker import scenario_engine as se

PLAYS = [
    (["3S", "7C"], ["3H", "9D", "KC"]),          # a pair of 3s with a card of mine
    (["7S", "5C"], ["2H", "2D", "9C"]),          # a pair of 2s only on the flop, nothing high in hand
    (["8S", "KC"], ["8H", "4D", "2C"]),          # a pair of 8s with a K beside it
    (["5S", "JC"], ["9H", "9D", "2C"]),          # a flop pair of 9s, J in hand
    (["QS", "4C"], ["QH", "8D", "2C"]),          # a pair of queens: the Q is in my hand
    (["AS", "AD"], ["7H", "4D", "2C"]),          # pocket aces
]
FOLDS = [
    (["8S", "9C"], ["8H", "4D", "2C"]),          # a pair of 8s, nothing high
    (["7S", "7C"], ["9H", "4D", "2C"]),          # pocket 7s
    (["7S", "5C"], ["AH", "AD", "2C"]),          # aces on the flop only, none in my hand
    (["5S", "10C"], ["10H", "4D", "2C"]),        # a 10 is not one of the named cards
]


@pytest.mark.parametrize("hole, flop", PLAYS)
def test_these_pairs_play(hole, flop):
    result = se.detect_player_decision(hole, flop)
    assert result["decision"] == se.PLAY and result["my_rule_applied"]
    assert result["reason"].startswith("Your pair rule: pair of ")


@pytest.mark.parametrize("hole, flop", FOLDS)
def test_these_pairs_do_not_play_whatever_the_chances_say(hole, flop):
    result = se.detect_player_decision(hole, flop)
    assert result["decision"] == se.DONT_PLAY and result["my_rule_applied"]
    assert result["odds"] is not None                      # the chances are still worked out and shown


@pytest.mark.parametrize("hole, flop", [
    (["9S", "3D"], ["7H", "2C", "KD"]),          # high card with no A/K/Q/J in the hole
    (["8S", "9C"], ["8H", "9D", "2C"]),          # two pair
    (["8S", "8D"], ["8H", "2C", "KD"]),          # three of a kind
    (["4S", "5C"], ["6H", "7D", "8C"]),          # straight
])
def test_other_hands_are_left_to_the_odds(hole, flop):
    result = se.detect_player_decision(hole, flop)
    assert result["my_rule_applied"] is False
    assert result["decision"] == (se.PLAY if result["odds"]["decision"] == "PLAY" else se.DONT_PLAY)


def test_the_rule_can_be_switched_off():
    config = se.EngineConfig(pair_rule=False).validate()
    result = se.detect_player_decision(*FOLDS[0], config)
    assert result["decision"] == se.PLAY and result["my_rule_applied"] is False


def test_it_does_not_touch_the_structural_pattern_mode():
    config = se.EngineConfig(decision_source="patterns").validate()
    result = se.detect_player_decision(*FOLDS[0], config)
    assert result["decision"] == se.PLAY and result["my_rule_applied"] is False


def test_an_existing_settings_file_gets_the_rule_and_can_change_its_ranks(tmp_path):
    path = tmp_path / "scenario_engine.json"
    path.write_text(json.dumps({"min_readings": 2}), encoding="utf-8")
    assert se.load_engine_config(str(path)).pair_rule is True
    path.write_text(json.dumps({"pair_rule_high_cards": ["A", "t"]}), encoding="utf-8")
    assert se.load_engine_config(str(path)).pair_rule_high_cards == ["A", "10"]
    with pytest.raises(ValueError):
        se.EngineConfig(pair_rule_low_ranks=["X"]).validate()


# -- the High Card rule: A, K, Q or J in the hole plays -----------------------------------------------------------------

# Hands with nothing made that the odds alone fold, but that hold one of the named cards.
OVERRIDDEN = [(["2S", "KD"], ["5H", "8D", "6H"]), (["QD", "2D"], ["AS", "6C", "7C"]), (["3H", "AC"], ["5S", "8S", "KS"])]


@pytest.mark.parametrize("hole, flop", OVERRIDDEN)
def test_a_high_card_hand_with_a_named_card_plays_even_when_the_odds_would_fold(hole, flop):
    odds_only = se.detect_player_decision(hole, flop, se.EngineConfig(high_card_rule=False).validate())
    assert odds_only["decision"] == se.DONT_PLAY
    result = se.detect_player_decision(hole, flop)
    assert result["decision"] == se.PLAY and result["my_rule_applied"]
    assert result["reason"].startswith("Your High Card rule: ")


def test_when_the_odds_already_say_play_the_rule_is_not_claimed():
    result = se.detect_player_decision(["AS", "KD"], ["7H", "2C", "9D"])
    assert result["decision"] == se.PLAY and result["my_rule_applied"] is False


def test_without_a_named_card_the_odds_decide_a_high_card_hand():
    result = se.detect_player_decision(["3C", "7D"], ["JH", "QS", "2D"])
    assert result["decision"] == se.DONT_PLAY and result["my_rule_applied"] is False


# -- the rule window says what the banner follows ---------------------------------------------------------------------------

def test_the_banner_rules_are_listed_in_words():
    assert se.banner_rules(se.EngineConfig().validate()) == [
        "Pair of 2s or 3s: PLAY",
        "Higher pair with A, K, Q or J in my hand: PLAY",
        "Higher pair without one: DON'T PLAY",
        "High Card with A, K, Q or J in my hand: PLAY",
        "Anything else: by the WIN / LOSE / DRAW chances"]


def test_the_list_follows_the_settings():
    off = se.EngineConfig(pair_rule=False, high_card_rule=False).validate()
    assert se.banner_rules(off) == ["Every hand: by the WIN / LOSE / DRAW chances"]
    assert "pattern" in se.banner_rules(se.EngineConfig(decision_source="patterns").validate())[0]


def test_the_flop_rules_window_shows_them_above_the_saved_rules():
    import tkinter as tk
    from ui import rule_windows
    try:
        root = tk.Tk()
    except tk.TclError:
        pytest.skip("no display")
    root.withdraw()
    try:
        window = rule_windows.FlopRules(root)
        assert window.banner_rules == se.banner_rules(se.load_engine_config())
        assert "banner does not follow this list" in window.list_heading
        window.destroy()
    finally:
        root.destroy()


# -- the saved rules can ask for a jack too (1.3.2) -------------------------------------------------------------------------

def test_the_rule_editor_offers_the_condition_with_a_jack_and_it_matches_one():
    from poker import scenarios
    from poker.board_features import HIGH_AKQ_HOLE, HIGH_AKQJ_HOLE, describe_flop
    assert HIGH_AKQJ_HOLE in scenarios.CONDITION_CHOICES and HIGH_AKQ_HOLE in scenarios.CONDITION_CHOICES
    jack = describe_flop(["JS", "3C"], ["8H", "5D", "2S"])
    ten = describe_flop(["10S", "3C"], ["8H", "5D", "2S"])
    assert scenarios.condition_holds(HIGH_AKQJ_HOLE, jack) and not scenarios.condition_holds(HIGH_AKQ_HOLE, jack)
    assert not scenarios.condition_holds(HIGH_AKQJ_HOLE, ten)
    rule = scenarios.flop_rule("High Card", HIGH_AKQJ_HOLE, scenarios.PLAY)
    assert rule["name"] == "If High Card with one of my two cards is A, K, Q or J, play on"
