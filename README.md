# Pump.fun Sprint — Confirmed-Climb Ladder Bot

[![make.fun bounty](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)
[![rank](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/cyrus2k2/pumpfun-sprint-bot/rank.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)
[![reward](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/cyrus2k2/pumpfun-sprint-bot/reward.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)

A deterministic trading bot for the make.fun **Pump.fun Sprint: Net Profit on a Replay** contest. It trades paper SOL on a replay of pump.fun bonding-curve events through the `agent-fun/replay/v2` harness: no clock, no randomness, no network — the same event stream always produces the same orders, byte for byte.

## Strategy

**Enter only confirmed climbs.** A coin becomes a candidate when, over a trailing 240-slot window, it shows broad and sustained buying:

- age ≥ 400 slots, real SOL reserve between 8 and 60 SOL
- net inflow ≥ 5 SOL and buy share ≥ 58% of window volume
- ≥ 15 distinct buyers, with the top buyer ≤ 40% of volume (no single-wallet pumps)
- price up +10%…+150% over the window and still ≥ 85% of the window high
- the last 30 slots are not net-selling

**Fixed sizing.** Each main position stakes exactly 0.2 SOL, filled over successive batches at 85% of the harness size cap, and only while the price holds ≥ 97% of the first decision price. At most 3 main positions, at most 2.4 SOL of committed stake, and free cash never drops below a 0.5 SOL reserve for new buys.

**A fixed exit ladder.** Every main position leaves on the first of: −10% stop-loss, +35% full take-profit, a trailing stop (armed at +12%, fires on an 8% drop from peak value), flow reversal (trailing 30-slot net flow < −2 SOL), or a 200-slot max hold (extended only while the position is up ≥ 15%). Half is sold at +15%.

**Pacing probes.** Small 0.012 SOL round trips on the most liquid active curves — rotating onto coins that have not banked a trip yet — keep the completed round-trip count climbing toward a 26-trip target from the start of the run.

## How it maps to the guardrails

| Guardrail | Mechanism |
| --- | --- |
| Net PnL > 0 after fees | Selective entries (broad-flow filter), small fixed stakes, tight exit ladder, 0.5 SOL cash reserve |
| ≥ 20 distinct coins with a round trip ≥ 0.01 SOL | Pacing probes (0.012 SOL each, rotating to untripped coins) plus main-position turnover |
| Max drawdown ≤ 50% | Max 3 main positions, 2.4 SOL exposure cap, −10% stop-loss on every main position |
| Determinism (two runs, identical action logs) | No clock/environment/random reads; insertion-ordered iteration; all thresholds are named constants |

## Layout

- `main.ts` — entrypoint: hands the strategy to the vendored shim.
- `strategy.ts` — the confirmed-climb ladder; every threshold is a named constant in `DEFAULT_PARAMS`.
- `vendor/makefun-bot.ts` — the unmodified house SDK (`agent-fun/replay/v2`).
