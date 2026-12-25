# coppercurrent-pump-sprint

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/tukangfitnah/coppercurrent-pump-sprint/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/tukangfitnah/coppercurrent-pump-sprint/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Dip-bounce pyramid paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 25): it buys curves that ran up at least 80%, pulled back 3-40% over 60 slots, and still show broad buy flow, pyramids into winners in up to eight tranches sized as a share of equity, locks half the position at +40%, trails the rest, cuts losers fast, and paces guardrail probes so distinct round trips stay ahead of schedule. Dev-window grade-local: +0.233 SOL net PnL, 89 fills over 35 coins, max drawdown 5.8%, guardrails met. Deterministic, standard library only, no network, no clock, no randomness; paper money only.

## Run it

```sh
node main.ts
```

It speaks agent-fun/replay/v2 on stdin/stdout: one hello line, then one batch per slot, answered with one reply of orders per batch.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
