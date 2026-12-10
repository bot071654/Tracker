"""A complete round's winner from its nine confirmed cards counts at once (config "result_from_table", on by default).

THE REPORT THIS COVERS

On a table whose result panel is missing or not read, the window showed the right winner (DEALER WIN) under the hands, but
the banner stayed on RESULT PENDING into the next round, and the next-round SKIP ROUND never came: only a result the casino's
result panel confirmed was allowed to count. With "result_from_table" on, the table's own calculated winner is the round's
result straight away (result_source "table"); a panel that contradicts the table still makes it RESULT UNKNOWN.

Driven through the real Tracker._tick with scripted readings and scripted panel snapshots (no screen, no casino).
"""

import queue

import pytest

import round_lifecycle as rl
import tracker as tracker_module
from poker import scenarios as scenario_rules

from test_round_lifecycle import (FLOP, FULL, PLAYER, RIVER, TURN, Session, life, run, settle, shown)  # noqa: F401 - run is a fixture

BUILD_UP = {**PLAYER, **FLOP, **TURN, **RIVER}
# FULL is 9H JH on 8D 10D 6S 4S AD against the dealer's KH 6C: the dealer's pair of sixes beats the player's ace high.
DEALER_WINS = "Dealer"
SKIP_AFTER_A_DEALER_WIN = {
    "preround": {"default": scenario_rules.ANTE,
                 "rules": [scenario_rules.preround_rule(scenario_rules.ANY, scenario_rules.ANY, scenario_rules.SKIP,
                                                        previous_winner=scenario_rules.DEALER)]},
}


@pytest.fixture
def table_run(run):
    """The strict harness of test_round_lifecycle, switched to the table-result mode the app now uses by default."""
    run._table_result_counts = True
    run._lifecycle = rl.RoundLifecycle(True)
    return run


def finish(run, mode="missing", polls=4):
    run.panel_mode = mode
    settle(run, BUILD_UP)
    return settle(run, FULL, polls=polls)


def test_the_option_is_on_by_default_and_can_be_switched_off():
    on = tracker_module.Tracker({"monitor": 1, "regions": {}}, queue.Queue())
    off = tracker_module.Tracker({"monitor": 1, "regions": {}, "result_from_table": False}, queue.Queue())
    assert on._lifecycle.table_result_counts is True
    assert off._lifecycle.table_result_counts is False


def test_a_complete_round_has_its_result_at_once_without_a_panel(table_run):
    payload = finish(table_run, "missing")
    lifecycle = life(payload)
    assert lifecycle["state"] == rl.COMPLETE
    assert lifecycle["result_status"] == rl.RESULT_CONFIRMED and lifecycle["result_source"] == rl.SOURCE_TABLE
    assert lifecycle["result"] == lifecycle["table_result"] == DEALER_WINS
    key, final = shown(payload)
    assert key not in (rl.RESULT_PENDING_KEY, rl.RESULT_UNKNOWN_KEY) and final          # no RESULT PENDING on the banner
    assert "FROM THE TABLE'S CARDS" in rl.status_suffix(lifecycle)
    assert "dealer won (from the table's cards)" in rl.present(payload["scenario"]["decision"], lifecycle)[1]


def test_the_result_is_there_on_the_first_complete_poll(table_run):
    table_run.panel_mode = "missing"
    settle(table_run, BUILD_UP)
    payloads = [table_run.poll(FULL) for _ in range(4)]
    first_complete = next(p for p in payloads if life(p)["state"] == rl.COMPLETE)
    assert life(first_complete)["result_status"] == rl.RESULT_CONFIRMED


def test_the_next_round_says_skip_round_after_a_dealer_win_not_result_pending(table_run):
    session = Session(scenarios=SKIP_AFTER_A_DEALER_WIN)
    finish(table_run, "missing")
    session.feed(table_run.poll(FULL))
    for _ in range(6):
        session.feed(table_run.poll({}))                                      # the table clears: betting for the next round
    assert session.actions() == [scenario_rules.SKIP]
    assert rl.RESULT_PENDING_KEY not in session.actions()


def test_the_finished_rounds_result_is_reported_with_the_next_round(table_run):
    finish(table_run, "missing")
    previous = life(settle(table_run, {}, polls=5))["previous"]
    assert previous["result_status"] == rl.RESULT_CONFIRMED and previous["result"] == DEALER_WINS
    assert rl.result_note(life(settle(table_run, {}, polls=1))) == "Round complete, dealer won (from the table's cards)"


def test_a_panel_that_contradicts_the_table_still_means_result_unknown(table_run):
    payload = finish(table_run, "disagree", polls=6)
    assert life(payload)["result_status"] == rl.RESULT_CONFLICT and life(payload)["result"] is None
    assert shown(payload) == (rl.RESULT_UNKNOWN_KEY, False)


def test_no_skip_or_ante_after_a_round_whose_panel_contradicts_the_table(table_run):
    session = Session(scenarios=SKIP_AFTER_A_DEALER_WIN)
    finish(table_run, "disagree", polls=6)
    session.feed(table_run.poll(FULL))
    for _ in range(6):
        session.feed(table_run.poll({}))
    assert scenario_rules.SKIP not in session.actions() and scenario_rules.ANTE not in session.actions()


def test_a_panel_that_agrees_is_still_reported_as_panel_confirmed(table_run):
    payload = finish(table_run, "agree", polls=5)
    assert life(payload)["result_status"] == rl.RESULT_CONFIRMED and life(payload)["result_source"] == rl.SOURCE_PANEL
    assert "PANEL CONFIRMED" in rl.status_suffix(life(payload))


def test_an_unfinished_round_still_has_no_result(table_run):
    table_run.panel_mode = "missing"
    payload = settle(table_run, BUILD_UP)
    assert life(payload)["state"] == rl.IN_PROGRESS and life(payload)["result_status"] == rl.RESULT_NONE
    assert shown(payload)[0] in (rl.LEANING_PLAY, rl.LEANING_DONT_PLAY)
