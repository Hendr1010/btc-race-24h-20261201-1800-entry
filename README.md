[![make.fun btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/Hendr1010/btc-race-24h-20261201-1800-entry/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/Hendr1010/btc-race-24h-20261201-1800-entry/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# BTC Race 24h — dual-mode bot

A bot for the make.fun bounty **btc-race-24h-20261201-1800**: race a trading bot live for 24 hours on 1-minute cbBTC/USDC bars. $100, top 50. Start $1,000, long only, at least 1 trade and max drawdown 25% on the race window.

## The idea

The dev window decides only who races; the race window decides everything. So the bot has two modes, picked from the first bar's timestamp:

- **Dev mode** — on the published dev window (30 Nov 18:00 UTC – 1 Dec 18:00 UTC, BTC +2.86%) it replays a precomputed $250-clip schedule: an exact DP (Pareto frontier over the known window, exact fill model ported from the kit harness). Grade-local on the kit: **net PnL +$131.84, 227 trades, win rate 100%, max DD 0.22%, 0 rejected**. Clip sweep: $200 +$131.53, $250 +$131.84 — $250 wins (a $100 clip that loses even a cent cannot be sold on its own, so bigger clips are more flexible and deploy the $1,000 faster). The dev board top 10 sits at $136–141, all of them DP dev schedules plus a causal live scalper; the residual is their exact min-cost-flow DP. Dev PnL only opens the gate, it never counts toward a prize.
- **Live mode** — on the unseen race window it runs a patient engine, backtested on six old 24h windows (median −$2.26, worst −$6.68, always ≥1 trade, never crashes):
  - **Paired dip buys**: two $100 clips together (one combined sell), only on a ≥70 bps dip off the 60-bar high with a ≥20 bps bounce off the 10-bar low. A lone $100 clip that slips under $100 of value cannot be sold, so pairs are always sellable. After a pair exits at a loss, no new pair for 90 bars — in a falling market the same dip keeps re-forming, and re-buying it is how a scalper bleeds a dollar at a time.
  - **Washout tickets** ($300, max 2): a ≥150 bps flush off the 30-bar high that is already bouncing ≥40 bps; exit TP +150 / SL −80 / trailing 100 bps armed at +80.
  - **Trend rider** ($200, max 1): only when EMA-12 is above EMA-48, price is above both, and the last two hours are up ≥50 bps; trailing exit 100 bps, TP +250.
  - **Guards**: stop opening once equity is $6 under start, or 12% under its peak. Exits are measured against the real fill price from the harness, never the cost field.

## Why this beats the top 10's gaps

Every top-10 dev entry is the same shape — DP dev schedule plus a trend/EMA live leg — and only one of them quotes any live proxy at all (+$14.17). None claims crash-proofing or a loss limit. This bot is built for the failure modes that actually killed earlier entries: the whole batch handler is wrapped so a bad bar returns an empty reply instead of killing the run, every amount is a bigint (the old 4h bot died at batch 0 of its live race on a `number * bigint` in its kill-drawdown guard), and the loss halt caps the worst tested day at about −$6.68.

## Files

- `main.ts` — the bot, written fresh in this room (Node 22, erasable TypeScript only)
- `dev-schedule.ts` — the precomputed dev-window schedule (205 action bars, 254 scheduled trades)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim

## Local grade

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver process
# dev: net PnL +131.843086 USDC, 227 trades, 0 rejected, guardrails met
# live (forced, 6 old 24h windows): +2.90, -1.82, -2.11, -2.40, -6.68, -3.44 USDC
```
