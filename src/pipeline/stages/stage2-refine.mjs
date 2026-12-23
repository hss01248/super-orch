import { runStage2RefineMain } from './stage2-refine-main.mjs';
import { runStage2BtwRefine } from './stage2-btw-refine.mjs';

export async function runStage2Refine(ctx) {
  if ((await runStage2RefineMain(ctx))?.restart) return { restart: true };
  if ((await runStage2BtwRefine(ctx))?.restart) return { restart: true };
  return { restart: false };
}
