// Entrypoint for the pumpfun-replay/v2 harness (Pump.fun 6H Paper Sprint).
// The grader runs `node /bot/main.ts` with Node 22 type stripping: no build
// step, no installs, no network. The strategy lives in strategy.ts and the
// protocol shim in vendor/makefun-bot.ts (the kit SDK, vendored byte for byte).
//
// The bot is a pure function of the batch stream it receives on stdin: it
// reads hello/batch/done lines, answers each batch with an orders reply, and
// holds no state outside the strategy object created here. Identical input
// therefore produces byte-identical replies, which the grader requires.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from './strategy.ts';

// Fail fast on a malformed parameter set instead of trading on NaN thresholds:
// every numeric parameter must be finite before the first batch is answered.
function assertFiniteParams(p: Params): void {
  for (const [key, value] of Object.entries(p)) {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`parameter ${key} is not finite: ${value}`);
    }
  }
}

assertFiniteParams(DEFAULT_PARAMS);
const bot = createStrategy(DEFAULT_PARAMS);

try {
  await runBot(bot);
} catch (err) {
  // Protocol-level failure: report on stderr (stdout is the reply channel)
  // and exit non-zero so the harness records a clean bot failure.
  console.error(`bot failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
