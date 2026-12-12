# Poker Hand Tracker 1.3.0 (Windows x64)

## Your own two rules now drive the banner
Both look at your two cards plus the three flop cards, and take priority over the win / lose / draw chances. The chances are
still calculated and shown, and the banner says MY RULE beside them when one of your rules made the decision.

| Your hand at the flop | Decision |
|---|---|
| A pair of 2s or 3s | PLAY |
| A higher pair, with A, K, Q or J in your hand | PLAY |
| A higher pair, without one | DON'T PLAY |
| High Card, with A, K, Q or J in your hand | PLAY |
| High Card, without one | decided by the chances |
| Two Pair or better | decided by the chances |

Settings in scenario_engine.json: "pair_rule": false or "high_card_rule": false turn a rule off; "pair_rule_low_ranks",
"pair_rule_high_cards" and "high_card_rule_ranks" change the named ranks.

## What it did on 897 recorded rounds (standard Casino Hold'em payouts)
No rules -49 antes; High Card rule only -54; pair rule only -161; both rules -166. The pair rule can say DON'T PLAY on a
strong hand (for example a pair of 8s with no A, K, Q or J, which wins about 74% of the time).

The tracker is read-only: it never clicks, bets or automates anything.
