# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/lively-panda-61/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/lively-panda-61/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A causal wave-rider bot that trades the four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain prices with $1,000 of paper money. It only enters on confirmed momentum — EMA(12) above EMA(48) with a strong 30-bar return — rides the move with a trailing stop, and exits in two staged slices. No lookahead, no clock, no randomness: every decision uses only bars already closed.

## How it trades

- **Core tier (NVDAX, TSLAX):** buy 50% of equity when the 30-bar return exceeds +80bp and EMA(12) is above EMA(48).
- **Breadth tier (QQQX, SPYX):** buy 25% of equity when the 30-bar return exceeds +30bp under the same trend filter. These quieter assets add genuine trades so the bot clears the 20-trade guardrail — sized at 25%, not 35%: at 35% their trades crowded out the core wave ride and the whole bot lost money.
- **Exits:** hard stop at −2.5% vs cost (sells everything at once); otherwise a 1.2% trailing stop from the peak close, or the trend exit (EMA(12) below EMA48 while 30-bar momentum is negative) — staged in three slices, a third now, half of the rest on the next bar, the remainder on the bar after.
- **Discipline:** all-or-nothing entries (a buy is skipped when cash cannot cover the full tranche), a 10-bar re-entry cooldown after a full exit, max slippage 200bp, never more than the 50% per-position weight cap.
- **Backtest (published dev window, simulator calibrated to the cent against `grade-local` on the momentum baseline, and re-verified after fixing two simulator bugs):** net PnL **+$8.09**, **24 trades**, max drawdown **1.30%**, net PnL at 2x fees **+$2.05**. The bot deliberately does *not* memorise a DP schedule fitted to the dev window — that schedule cannot generalise to the unseen race window.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (Node 22, standard library only). Grade it on the dev window with the kit's command, from the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

## Tests

```sh
node --test tests/strategy.test.ts
```

Unit tests cover the trend filter, both entry tiers, the all-or-nothing cash rule, the two-slice staged exit, the hard stop, the re-entry cooldown, and determinism (identical inputs produce identical orders).

## Layout

- `main.ts` — entrypoint: the bars-replay wire loop and unit conversions.
- `src/strategy.ts` — the pure, testable trading rules.
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-identical to the kit.
- `tests/strategy.test.ts` — unit tests for the strategy.

---

Entered on [make.fun](https://make.fun/?ref=q85rcyn4&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards
