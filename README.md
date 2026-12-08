# Pump.fun 6H Paper Bot Sprint — Dev-Backed Launch Sniper

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/maelaozera/pump-fun-6h-paper-bot-sprint-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/maelaozera/pump-fun-6h-paper-bot-sprint-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the pump.fun 6-hour replay
(`agent-fun/replay/v2`, template `pumpfun-replay`). It watches every coin
from its `CreateEvent` and snipes clean launches — the trade is the launch
pump, everything later is noise.

## Strategy

The dev window (24h, 1222 coins, measured with the kit's own replay sim)
shows that 80% of all oracle profit sits in the first 10 slots after a
coin is created. Momentum, dip-buying and "ride to completion" all lose on
this window, and 28 of 35 completions happen inside a single slot, so
completion-riding is an artifact at 2 slots of latency.

The bot buys a coin **once, inside its first 2 slots** (age 0–1), only when
the launch is clean:

- the creator bought at least **0.5 SOL** of their own coin in the create
  slot (`minDevBuy`, capped at 10 SOL);
- **exactly one other buyer** besides the creator (`minBuyers = maxBuyers = 1`)
  — a launch bundled by many wallets is a dump in waiting;
- the creator has **not sold** before entry (`skipDevSold`);
- real SOL reserve between **1 and 30 SOL** at decision time.

Requiring the creator's own money turns the pilot sniper from −0.49 SOL
into +0.11 SOL on the dev window, positive in both 12h halves
(+0.034 / +0.077 SOL).

### Exits — sell the whole position on the first of

- **Take profit +10%** (`tpBps: 1000`)
- **Stop loss −12%** (`slBps: 1200`)
- **Time limit: 10 slots** held (`maxHold: 10`)
- **Creator sells** while the position is held (`exitOnDevSell`)

Buys are size-capped at 1% of the real reserve (usually 0.01–0.05 SOL at
launch), so exits are fast and there is no order splitting — every split
piece would pay its own transaction fee.

## Guardrails

- **Max 5 open positions** (the harness cap the bot respects)
- **100 bps** max buy size — 1% of the real reserve per buy
- **16 orders per batch** max (the harness cap the bot respects)
- **Max drawdown 50%** — the run's risk limit; the dev window measured
  only 0.7% max drawdown
- **Minimum 20 coins** with a round trip of at least 0.01 SOL: a guardrail
  pacer opens tiny probe round trips (buy 0.02 SOL, sell as soon as it
  lands) whenever filled orders or coins lag the pace set in block time
  over the 6-hour window

The bot is deterministic by construction: no clock, no randomness, no I/O,
and iteration only over insertion-ordered maps fed by the batch stream.

## Local backtest results

Run on the dev window with the kit's replay sim (`grade-local`):

| Metric | Value |
| --- | --- |
| Net PnL | **+0.097 SOL** |
| Qualifying coins | **105** |
| Max drawdown | **0.007 SOL (0.7%)** |
| Dev-window halves | +0.034 / +0.077 SOL (both positive) |
| Baseline (hold cash) | 0 SOL |
| Best pilot sniper (no dev-buy filter) | −0.49 SOL |

Parameters were chosen from the middle of a flat region of the kit's
parameter grid (minDevBuy 0.3–0.5 SOL, maxAge 1–2, slBps 1200–2000 all
land within 0.005 SOL of each other), not from a single best cell.

## How to run

No build step and no install — Node strips the types directly:

```bash
node main.ts
```

The grader runs `node /bot/main.ts`. The strategy lives in `strategy.ts`
and the replay wire (`agent-fun/replay/v2` over stdin/stdout) in
`runtime.ts`. Parameters are tuned in `DEFAULT_PARAMS` in `strategy.ts`.

## Files

- `main.ts` — entry point; runs the strategy with `DEFAULT_PARAMS`.
- `strategy.ts` — the dev-backed launch sniper and guardrail pacer.
- `runtime.ts` — the `agent-fun/replay/v2` wire protocol over stdin/stdout.
