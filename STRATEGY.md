# Strategy — BTC Ledger bot

## Idea

Trade ETH, SOL and RAY against BTC on 15-minute candles, chasing uptrends
while keeping drawdown shallow, because the score is final BTC times
(1 − worst drawdown). A bot that rides a trend and gives it all back scores
worse than a bot that banks a smaller gain cleanly.

## Signals (per asset, from its own closes only)

- **Trend**: EMA-24 vs EMA-144 of log closes (6h vs 36h). Bullish when the
  fast EMA sits above the slow one.
- **Momentum**: log close minus log close 24 steps ago (6h). Entries need it
  positive, so we only buy into a trend that is still moving, not one that
  has already rolled over.
- **Warm-up**: no trades before 144 closes, so the slow EMA is meaningful.
  Decoupling the warm-up from the slow span was tried and scored worse —
  early entries on an unconverged EMA whipsaw.

## Entries and exits

- **Buy** 33% of total holdings when bullish with positive momentum and no
  open position in that asset. One position per asset at a time; 33% lets all
  three assets enter in the same step without tripping the balance check.
- **Sell all** when the fast EMA crosses back under the slow EMA.
- **Stop**: sell all if the close falls 10% under the entry fill price.
- **Drawdown guard**: if total holdings fall 4% under their peak, sell every
  position. When flat again the peak re-baselines, so the guard measures the
  next leg from the new level instead of locking the bot out forever.

## Ledger

The bot tracks its own BTC balance, positions and pending orders with the same
floor arithmetic the harness uses (BigInt, pBTC), so it knows its total
holdings, peak equity and drawdown on every line. Buys fill at the next
candle's open with the 0.3% fee; sells the same. No order is stacked on a
pending one.

## Practice results (kit dev window, Dec 1–4 2026)

- Score 1.0429 BTC, final 1.0638 BTC, worst drawdown 1.96%, 7 trades,
  0 rejected, deterministic across the grader's two runs.
- Tuning: 30 parameter sets graded. Slower EMAs, wider stops and fewer
  trades won consistently (fast EMA-8 scored 0.981, the kit's momentum
  baseline 0.621 with 440 trades). The 120–168 slow-EMA plateau scored
  1.035–1.043; 144 sits in its middle. Bigger size (50%) and early entries
  both scored worse.

## Determinism

No clock, no randomness, no network, no environment reads. The output is a
pure function of the input candle lines, so two runs on the same data give
identical decisions.
