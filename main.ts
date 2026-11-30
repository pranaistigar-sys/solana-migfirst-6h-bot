// Entry point for the 6-hour Solana memecoin paper-trading sprint.
//
// Migration-first bot: buy fresh launches early on dispersed, creator-free
// momentum, and exit before the graduation zone — never ride a coin into its
// completion. See strategy.ts for the full design.
//
// Runs under the grader as `node /bot/main.ts` (Node strips the types; no
// build step, no install, no network, no clock, no randomness).

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createMigFirstBot } from './strategy.ts';

await runBot(createMigFirstBot(DEFAULT_PARAMS));
