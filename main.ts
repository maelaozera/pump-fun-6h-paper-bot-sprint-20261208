// Dev-backed launch sniper for the Pump.fun 6H Paper Bot Sprint
// (make.fun competition u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
//
// The grader runs `node /bot/main.ts`; Node strips the types, no build and
// no install. The strategy lives in strategy.ts and the replay wire
// (agent-fun/replay/v2 over stdin/stdout) in runtime.ts.
//
// What it does, in one line: it watches every coin from its CreateEvent
// and buys a clean launch once, inside its first 2 slots — the creator
// must have bought at least 0.5 SOL of their own coin in the create slot
// and exactly one other wallet may have bought beside them — then sells
// the whole position on the first of a +10% take profit, a -12% stop,
// a 10-slot time limit, or the creator selling. A guardrail pacer keeps
// the run above 20 coins with a round trip of at least 0.01 SOL. See
// strategy.ts for the dev-window evidence behind those numbers:
// +0.09 SOL net on the dev window (both 12h halves positive, max
// drawdown 0.9%), against hold-cash 0 and the best pilot at -0.35 SOL.

import { runBot } from './runtime.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
