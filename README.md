# Stocks Race 24h — Four-Asset Rotation Bot

[![make.fun bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun rank](https://make.fun/badge/stocks-race-24h-20261202-0400/arvm12gt/stocks-race-24h-1202-01/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun reward](https://make.fun/badge/stocks-race-24h-20261202-0400/arvm12gt/stocks-race-24h-1202-01/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) — a bars-replay trading bot over four tokenized stocks (NVDAx / QQQx / SPYx / TSLAx, 1-minute bars, $1,000 start, long only).

## Strategy

Most entrants run single-asset momentum or buy-and-hold and die on the dev gate or the drawdown line. This bot does three things instead:

1. **Relative-strength rotation** — when an asset's 2-hour return exceeds +0.80% with an efficiency ratio ≥ 0.12 and it is making a new 4-hour high, buy 30% of equity (max 2 rotation positions). One 15% add-on tranche if the 2-hour return strengthens to +1.40%.
2. **Spread mean reversion** — when an asset trades 0.9% below its 240-bar mean while its 2-hour return is ≤ −0.5% (oversold), buy 20% of equity and exit at the mean, at +0.8%, or at a −0.8% hard stop.
3. **Loss guards first** — rotation exits on a 1.2% trailing stop, on the 2-hour move ending, or a −1.5% hard stop; an equity circuit breaker halves sizes at −2% and stops new entries at −3%.

All money math is BigInt end to end. Deterministic: no clock, no randomness, no environment reads.

## Dev-window results (official grade-local)

- Net PnL **+$12.69** on the published dev window (house buy-and-hold: +$1.96; every active house baseline negative)
- **22 trades**, 0 rejected
- Max drawdown **0.87%**
- Net PnL with fees doubled: **+$6.81**
- Per 6-hour block: quiet +$1.67, rally +$11.31, NVDA fade +$0.73, broad fade −$0.31

## Files

- `main.ts` — the entrypoint (TypeScript, runs under `node`)
- `vendor/makefun-bars.ts` — the kit's bot shim, copied byte-for-byte from this competition's kit
