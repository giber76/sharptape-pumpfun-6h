# SharpTape strategy

## Signal
For every curve, keep its last 40 trades. A curve qualifies when, over that
tape: net inflow >= 4 SOL, at least 12 buys from at least 25 distinct
buyers, the largest buyer is at most 35% of buy SOL, price is up 2%..200%
over the tape and within 15% of the tape high, the newest 15 trades are
still net buying, the curve is 8..900 slots old, and its real SOL reserve
is 0.5..40 SOL. One entry per mint, ever.

## Ranking and sizing
Qualifying curves touched in the same batch are scored on inflow size,
buyer breadth, recent inflow and inflow density per slot, damped for an
already-stretched rise and for buyer concentration. The five open slots
fill sharpest-first; stake scales with score from a 0.20 SOL base, capped
at 0.45 SOL and by the harness per-order cap.

## Exits
Checked every batch: stop-loss at -8% of cost, take-profit at +150%,
trailing stop 20% below peak once up 20%, maximum hold 450 slots, and a
fade exit when the newest 15 trades net below -5 SOL. Sells go out at
full slippage tolerance so exits are never stranded by a fast curve.

## Determinism
No clock, no randomness, no I/O. Decisions are a pure function of the
batch stream, so both grader executions produce identical action logs.
