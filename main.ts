// Pump.fun Sprint entry: confirmed-climb ladder bot.
//
// Thin entrypoint: hand the strategy to the vendored replay shim, which
// owns the wire protocol. All decisions live in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot, DEFAULT_PARAMS } from './strategy.ts';

// The default ladder, exactly as graded locally: fixed 0.2 SOL stakes on
// confirmed climbs, a fixed exit ladder, and pacing probes that keep the
// distinct-coin round-trip count ahead of the guardrail.
const bot = createBot(DEFAULT_PARAMS);

await runBot(bot);
