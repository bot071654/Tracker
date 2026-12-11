"""Win / lose / draw chances at the flop, and whether calling beats folding. READ-ONLY maths.

When the player's two cards and the three flop cards are known, everything still to come is the turn, the river and the
dealer's two cards. This module works out, for that exact situation:

    win, lose, tie         how often the player's final hand beats / loses to / ties the dealer's
    dealer_qualifies       how often the dealer has a pair of fours or better
    ev_call                the average result of calling, in antes (ante 1 + call 2), with the payouts below
    ev_fold                -1: folding always loses the ante
    decision               PLAY when calling loses less than folding on average, otherwise DON'T PLAY

How it is calculated: every one of the 1,081 possible turn/river pairs is used (exact), and for each of them
`dealer_samples` dealer hands are drawn from the cards that are left. The draw is seeded from the five known cards, so the
same situation always gives the same numbers (no flicker on the banner) and nothing here is random from one poll to the next.
With the default 6 dealer hands per board that is 6,486 complete rounds per situation; the percentages are within about
one point of the exact values.

PAYOUTS (standard Casino Hold'em; change them in config/scenario_engine.json if a table pays differently):
    dealer does not qualify  ante pays by the ante paytable, the call is returned
    player wins              ante pays by the paytable and the call pays 1:1
    dealer wins              ante and call are lost (-3)
    tie                      both are returned (0)
    ante paytable            Royal Flush 100, Straight Flush 20, Four of a Kind 10, Full House 3, Flush 2, anything else 1

Nothing here reads the screen, clicks, bets or sends anything. It is arithmetic on cards the tracker already confirmed.
"""

import hashlib
import random
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from itertools import combinations

from poker.hand_evaluator import HAND_NAMES, parse_card, RANK_VALUES

PLAY, DONT_PLAY = "PLAY", "DON'T_PLAY"       # the Scenario Engine's own words

DEFAULT_ANTE_PAYTABLE = {
    "Royal Flush": 100, "Straight Flush": 20, "Four of a Kind": 10, "Full House": 3, "Flush": 2,
}
DEFAULT_DEALER_SAMPLES = 6
QUALIFYING_PAIR = 4                            # a pair of fours or better (hand_evaluator.QUALIFYING_PAIR)

_SUITS = "SHDC"
DECK = [(value, suit) for value in range(2, 15) for suit in range(4)]


def _card(text):
    rank, suit = parse_card(text)
    return RANK_VALUES[rank], _SUITS.index(suit)


def _straight_high(rank_set):
    if 14 in rank_set:
        rank_set = rank_set | {1}
    for high in range(14, 4, -1):
        if high in rank_set and high - 1 in rank_set and high - 2 in rank_set and high - 3 in rank_set and high - 4 in rank_set:
            return high
    return None


def score7(cards):
    """The best five-card score of five to seven (value, suit) cards: the same tuple hand_evaluator.evaluate_hand gives."""
    counts = {}
    by_suit = ([], [], [], [])
    for value, suit in cards:
        counts[value] = counts.get(value, 0) + 1
        by_suit[suit].append(value)
    flush = next((values for values in by_suit if len(values) >= 5), None)
    if flush is not None:
        high = _straight_high(set(flush))
        if high:
            return (10, 14) if high == 14 else (9, high)
    groups = sorted(counts.items(), key=lambda item: (item[1], item[0]), reverse=True)
    top_value, top_count = groups[0]
    if top_count == 4:
        return (8, top_value, max(value for value in counts if value != top_value))
    if top_count == 3:
        pairs = [value for value, count in groups[1:] if count >= 2]
        if pairs:
            return (7, top_value, max(pairs))
    if flush is not None:
        return tuple([6] + sorted(flush, reverse=True)[:5])
    high = _straight_high(set(counts))
    if high:
        return (5, high)
    if top_count == 3:
        kickers = sorted((value for value in counts if value != top_value), reverse=True)[:2]
        return tuple([4, top_value] + kickers)
    if top_count == 2:
        pairs = sorted((value for value, count in counts.items() if count == 2), reverse=True)
        if len(pairs) >= 2:
            high_pair, low_pair = pairs[0], pairs[1]
            kicker = max(value for value in counts if value not in (high_pair, low_pair))
            return (3, high_pair, low_pair, kicker)
        kickers = sorted((value for value in counts if value != top_value), reverse=True)[:3]
        return tuple([2, top_value] + kickers)
    return tuple([1] + sorted(counts, reverse=True)[:5])


def _qualifies(score):
    return score[0] > 2 or (score[0] == 2 and score[1] >= QUALIFYING_PAIR)


def _seed(hole, flop):
    key = ",".join(sorted(hole)) + "|" + ",".join(sorted(flop))
    return int(hashlib.sha256(key.encode("ascii")).hexdigest()[:16], 16)


def call_result(player_score, dealer_score, paytable):
    """Antes won by calling one round with these final hands (ante 1 + call 2)."""
    ante = paytable.get(HAND_NAMES[player_score[0]], 1)
    if not _qualifies(dealer_score):
        return ante
    if player_score > dealer_score:
        return ante + 2
    if player_score < dealer_score:
        return -3
    return 0


# odds_if_ready works out a new hand on a background thread (the app). Tests that drive the tracker with instant scripted polls
# turn this off (tests/conftest.py) so the answer is there on the very poll that confirms the flop, as it is one real poll later.
BACKGROUND = True

_CACHE_SIZE = 512
_cache = OrderedDict()                 # key -> result tuple, most recently used last
_pending = set()                       # keys being worked out in the background
_lock = threading.Lock()
_executor = None


def _key(hole, flop, paytable, dealer_samples):
    hole = tuple(sorted(str(card).strip().upper() for card in hole))
    flop = tuple(sorted(str(card).strip().upper() for card in flop))
    paytable = dict(DEFAULT_ANTE_PAYTABLE if paytable is None else paytable)
    return hole, flop, tuple(sorted(paytable.items())), int(dealer_samples)


def _cached(key):
    with _lock:
        if key in _cache:
            _cache.move_to_end(key)
            return dict(_cache[key])
    return None


def _store(key, result):
    with _lock:
        _cache[key] = result
        _cache.move_to_end(key)
        while len(_cache) > _CACHE_SIZE:
            _cache.popitem(last=False)
        _pending.discard(key)


def odds(hole, flop, paytable=None, dealer_samples=DEFAULT_DEALER_SAMPLES):
    """The chances and the call/fold verdict for the player's two cards and the three flop cards (strings like "AS").

    Worked out here and now (about 0.15 s the first time, instant after that). The tracker uses odds_if_ready instead.
    """
    key = _key(hole, flop, paytable, dealer_samples)
    found = _cached(key)
    if found is not None:
        return found
    result = _odds(*key)
    _store(key, result)
    return dict(result)


def odds_if_ready(hole, flop, paytable=None, dealer_samples=DEFAULT_DEALER_SAMPLES):
    """The chances if they have already been worked out, else None - and they are then started on a background thread.

    For the tracker's screen-reading loop, which must not stall for the 0.15 s a new hand takes: the first poll after the flop
    is confirmed gets None (the engine says WAIT for that poll), a poll or two later the answer is there. A bad hand (a card
    twice, a card missing) raises ValueError here, at once, exactly as odds() does.
    """
    global _executor
    if not BACKGROUND:
        return odds(hole, flop, paytable, dealer_samples)
    key = _key(hole, flop, paytable, dealer_samples)
    found = _cached(key)
    if found is not None:
        return found
    known = [_card(card) for card in key[0] + key[1]]
    if len(known) != 5 or len(set(known)) != 5:
        raise ValueError("Need two hole cards and three flop cards, all different")
    with _lock:
        if key in _pending:
            return None
        _pending.add(key)
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="flop-odds")
    future = _executor.submit(_odds, *key)

    def done(finished):
        try:
            _store(key, finished.result())
        except Exception:  # noqa: BLE001 - a failure leaves the key free to be tried again
            with _lock:
                _pending.discard(key)
    future.add_done_callback(done)
    return None


def wait_until_idle(timeout=5.0):
    """Block until the background work started so far is finished (for tests and shutdown)."""
    if _executor is None:
        return True
    marker = _executor.submit(lambda: None)
    try:
        marker.result(timeout=timeout)
        return True
    except Exception:  # noqa: BLE001
        return False


def _odds(hole, flop, paytable_items, dealer_samples):
    paytable = dict(paytable_items)
    known = [_card(card) for card in hole + flop]
    if len(known) != 5 or len(set(known)) != 5:
        raise ValueError("Need two hole cards and three flop cards, all different")
    rest = [card for card in DECK if card not in set(known)]
    rng = random.Random(_seed(hole, flop))
    wins = losses = ties = qualifies = rounds = 0
    total = 0.0
    for turn, river in combinations(rest, 2):
        board = known[2:] + [turn, river]
        player = score7(known[:2] + board)
        left = [card for card in rest if card is not turn and card is not river]
        for _ in range(dealer_samples):
            first, second = rng.sample(left, 2)
            dealer = score7([first, second] + board)
            rounds += 1
            if _qualifies(dealer):
                qualifies += 1
            if player > dealer:
                wins += 1
            elif player < dealer:
                losses += 1
            else:
                ties += 1
            total += call_result(player, dealer, paytable)
    ev_call = total / rounds
    return (("win", wins / rounds), ("lose", losses / rounds), ("tie", ties / rounds),
            ("dealer_qualifies", qualifies / rounds), ("ev_call", ev_call), ("ev_fold", -1.0),
            ("decision", PLAY if ev_call > -1.0 else DONT_PLAY), ("rounds", rounds))


def summary(result):
    """Short text for the banner and the log, e.g. "WIN 61% | LOSE 34% | DRAW 5%"."""
    if not result:
        return ""
    return "WIN %d%% | LOSE %d%% | DRAW %d%%" % (round(100 * result["win"]), round(100 * result["lose"]), round(100 * result["tie"]))
