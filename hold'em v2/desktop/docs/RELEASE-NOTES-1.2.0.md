# Poker Hand Tracker 1.2.0 (Windows x64)

## New: win / lose / draw chances decide PLAY or DON'T PLAY
Once your two cards and the three flop cards are confirmed, the tracker works out, for those exact five cards, how often
you win, lose or draw against every possible turn, river and dealer hand, and whether calling loses less than folding on
average. The banner shows the decision with the chances beside it, on one line:

    PLAY NOW   WIN 61% | LOSE 34% | DRAW 5%

- PLAY when calling loses less than folding on average (payouts below); DON'T PLAY otherwise.
- Before the round result is known the banner says LEANING PLAY / LEANING DON'T PLAY with the same chances.
- The chances are not shown before the flop: there is nothing to calculate from, so ANTE / SKIP stay your own rules.
- The ten pattern rules are still detected and logged. To decide by them as before, set `"decision_source": "patterns"`
  in `%LOCALAPPDATA%\PokerHandTracker\config\scenario_engine.json`.
- Payouts assumed (standard Casino Hold'em): ante 1 + call 2; ante paytable Royal Flush 100, Straight Flush 20, Four of a
  Kind 10, Full House 3, Flush 2, anything else 1; call returned when the dealer does not qualify (pair of 4s or better).
  A table that pays differently: set `"ante_paytable"` in the same file.

## Also in 1.2.0
- **No stall when a hand is dealt.** The chances (about 0.15 s per new hand) are worked out on a background thread; the
  screen reading never waits. The first poll after the flop shows WAIT, the chances follow a moment later.
- **Uncertain card warning.** If one of your two cards or the flop was confirmed on a weak reading (best confidence below
  0.75; real reads are usually about 0.89), the banner names it beside the chances: `CHECK 9C | WIN 26% | ...`. The advice
  stands; look at that card first. `"uncertain_confidence": 0` in scenario_engine.json turns it off.
- **End-to-end test.** A synthetic round is run from screen pictures through card reading, the chances, the banner, the
  single save and the next-round SKIP ROUND (tests/test_end_to_end_flow.py).

## Checked against the 769 recorded rounds
- Calibration: hands given 50-65% won 57% of the time (predicted 56%); 65-80% won 73% (predicted 72%); other bands agree
  within their margin.
- On the same hands: following the chances lost 53 antes, the previous pattern rules 136, always calling 107.
- Expected long-run result following the chances: about -0.02 antes per hand. That is the house edge; no strategy removes it.

## Accuracy
Every turn/river pair is used exactly and 6 dealer hands are sampled per pair (6,486 rounds per situation), seeded from the
five cards so the numbers never flicker. Checked against a full exact count: within 0.5 points. About 0.15 s per new hand.

The tracker is read-only: it never clicks, bets or automates anything.
