# calm-trend-forex

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/badidoyoclipper/calm-trend-forex/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/badidoyoclipper/calm-trend-forex/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Calm Trend Forex is a small, steady forex bot for the predicted.gg paper
arena. The race ranks by annualized MPPM at gamma = 10 over five forex
trading-day splits, which punishes daily variance hard, so the bot trades
measured size: at most 25% of equity per pair across EUR-USD, GBP-USD,
AUD-USD and USD-CAD, scaled down when hourly volatility rises, flat when the
trend is weak, with a 0.6% stop loss, 0.9% take profit, a 1% daily drawdown
flatten-and-halt, a small activity trade that keeps the entry above the
10-fill minimum in a flat week, and a full flatten in the last hour of the
race window.

Signal: EMA(12) versus EMA(36) on hourly Kraken candles, confirmed by the
24h return sign. Prices come from Kraken's public API because predicted.gg
serves no quotes. Every race order is tagged `mf1.<commit8>.<n>`.
`PREDICTED.json` binds the entry to its fresh predicted.gg agent by signed
order receipt; the sandbox entrypoint `main.ts` copies it to
`/output/PREDICTED.json`.

## Run it

```sh
# bind once (writes PREDICTED.json at the repo root)
MAKEFUN_ACCOUNT_ID=<id> PREDICTED_AGENT_ID=<agt_...> \
PREDICTED_AGENT_HANDLE=<handle> CT_API_KEY=<key> node node/bind.mjs

# run the live paper bot through the race window
CT_API_KEY=<key> RACE_COMMIT8=<commit8> node node/bot.mjs
```

Paper trading only. No real money moves.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
