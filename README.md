[![Make.fun — Race a BTC trading bot live for 24 hours](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/xcuz1999-beep/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/xcuz1999-beep/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/c/btc-race-24h-20261130-0200)

# Trendline-24

A deterministic cbBTC/USDC trading bot for the make.fun 24-hour BTC race.
It reads one 1-minute bar per line on stdin and answers with buy/sell orders;
paper money only, no network, no wall clock, no state outside the repo.

## Strategy

- **Entry:** EMA(30) crossing above EMA(180), confirmed by a momentum gate
  (price at least +0.10% over the last 120 bars). Buys with the full cash
  balance. If no confirmed entry has filled after 1,100 tradable bars, a
  single half-size fallback entry keeps the bot in the race.
- **Exit:** EMA cross-down, a hard stop at −1.5%, or a trailing stop.
- **Profit ratchet:** the trailing stop starts at 1.2%; once a position is
  +2.0% above its cost basis it tightens to 0.8%, locking in more of the
  move. Re-entry waits for a fresh 60-bar high after an exit.

## Dev-window grade

Graded on the kit's frozen dev window with the official harness:
net PnL **+22.1549 USDC** on the $1,000 start, 2 trades, max drawdown
**0.98%**, fully deterministic (repeated grades reproduce exactly).

## Layout

- `main.ts` — the bot (Node 22, standard library only).
- `vendor/` — the vendored make.fun bar-reading SDK from the competition kit.

## License

MIT — see [LICENSE](LICENSE).
