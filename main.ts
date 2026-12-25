// Entrypoint the grader runs: node main.ts speaking agent-fun/replay/v2.
// Intent: coppercurrent dip-bounce pyramid with a +40% profit lock; the
// strategy module owns every decision, this file only wires the shim.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
