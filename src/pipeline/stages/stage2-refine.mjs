import fs from 'node:fs';
import { recordStepResult, saveState } from '../../state.mjs';
import { evaluateDeployPlanGate } from '../../deploy/plan.mjs';
import { runStage2RefineMain } from './stage2-refine-main.mjs';
import { runStage2BtwRefine } from './stage2-btw-refine.mjs';

export async function runStage2Refine(ctx) {
  if ((await runStage2RefineMain(ctx))?.restart) return { restart: true };
  if ((await runStage2BtwRefine(ctx))?.restart) return { restart: true };

  // Deterministic pre-implement deploy gate runs AFTER both main refine and btw_refine.
  const { config, cwd, getPlanText, logger, planPath, state } = ctx;
  const deployRequested = config?.deploy === true && state.deployCancelledByBtw !== true;
  if (deployRequested) {
    const finalPlanText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : getPlanText();
    const deployGateState = evaluateDeployPlanGate(cwd, finalPlanText, config);
    if (deployGateState?.ready !== true) {
      const deployErrors =
        deployGateState?.errors?.length > 0
          ? [...deployGateState.errors]
          : ['Deploy Plan is not ready (plan.md ## Deploy Plan / deploy-plan.md)'];
      state.deployNeedsHuman = {
        kind: 'deploy_plan_blocked',
        at: new Date().toISOString(),
        errors: deployErrors.slice(0, 12),
        planFile: deployGateState?.info?.planFileRel || deployGateState?.index?.planFileRel || null,
        hint: '修复 .super-orch/runtime/plan.md 的 ## Deploy Plan 与 deploy-plan.md（或使用 --no-deploy）后运行 super-orch --resume',
      };
      state.deployStatus = 'needs_human';
      state.deploySummary = {
        status: 'blocked',
        kind: 'deploy_plan_blocked',
        errors: deployErrors.slice(0, 6),
        at: new Date().toISOString(),
      };
      state.status = 'needs_human';
      state.currentStep = 'deploy';
      recordStepResult(state, 'deploy', {
        skipped: true,
        reason: 'deploy_plan_blocked',
        errors: deployErrors.slice(0, 3),
      });
      saveState(cwd, state);
      const message = `Deploy plan is not ready (${deployErrors[0] || 'validation failed'}); refusing to enter Stage 3 implement. Fix plan.md ## Deploy Plan / deploy-plan.md or run with --no-deploy, then \`super-orch --resume\`.`;
      if (logger && typeof logger.warn === 'function') logger.warn(`[preflight] ${message}`);
      const err = new Error(message);
      err.needsHuman = true;
      err.retryable = false;
      err.deployHuman = true;
      throw err;
    }
  }
  return { restart: false };
}
