# Hourly Momentum Sprint Bot

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Ktktkte/sol-hourly-sprint2-20261217/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Ktktkte/sol-hourly-sprint2-20261217/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

Entry for the [Free Solana Hourly Bars Sprint II](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
on make.fun: a deterministic Node 22 bot for the `agent-fun/bars-replay/v1` hourly replay.

## Strategy

Volatility-normalised multi-horizon momentum (3h/6h/12h/24h log returns, short
horizons weighted most, since the final window is only 72 bars and may start
without warm-up). A market-breadth regime gate scales target exposure from
cash-heavy in weak tape to ~95% invested when most symbols trend up, with a
floor when a single leader is exceptionally strong. The bot concentrates in
the top 3-4 positive-score symbols (each capped below the 25% weight limit),
rebalances every few bars with a hysteresis band to save fees, checks pool
price impact before sizing buys, and protects capital with per-position
stop-loss / trailing-stop exits, a post-stop cooldown, and a portfolio
drawdown brake that steps exposure down well before the 25% guardrail.
It also tracks its own fill count and rotates modestly late in the window
if needed to clear the minimum-trades guardrail.

No network, no randomness, no clock or environment reads: identical inputs
produce byte-identical orders.

## Layout

- `main.ts` — the strategy (erasable TypeScript, runs under Node 22 as-is)
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim, vendored
- `.makefun/owner.json` — entry owner wallet

## License

MIT — see [LICENSE](LICENSE).
