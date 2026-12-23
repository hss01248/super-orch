import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeRelPath, isInsideRuntimeDir } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import {
  resolveLiveCasesFile,
} from '../../live-verify.mjs';
import {
  DEFAULT_PRD_FILE,
} from '../../prd.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  captureChangedPathsSnapshot,
  pathChangedBeforeCall,
} from '../../pipeline/guards.mjs';

export async function runStage1Plan(ctx) {
  const {
    agy,
    callAgy,
    config,
    cwd,
    drainBtwQueue,
    ensureReviewMetrics,
    getLocalLiveExcludes,
    git,
    inspectPlan,
    isDone,
    logger,
    mode,
    planPath,
    prdFileExists,
    prdPath,
    resume,
    setProgress,
    stageTag,
    state,
    task,
    taskPath,
  } = ctx;

    // Stage 1: Initial Plan (Neo) — skipped if --from-plan with existing plan.md
    // =========================================================================
    if (!isDone('plan')) {
      if ((state.mode || mode) === 'from-plan' && fs.existsSync(planPath)) {
        logger.step(`${stageTag(1)} Using existing .super-orch/runtime/plan.md from interactive alignment`);
        recordStepResult(state, 'plan', { skipped: true, reason: 'existing_plan' });
        saveState(cwd, state);
      } else {
        if (!fs.existsSync(taskPath) && !(state.prdEnabled && prdFileExists())) {
          if ((state.mode || mode) === 'from-prd') {
            throw new Error(
              '--from-prd requires a non-empty enabled .super-orch/runtime/prd.md (and cannot be combined with --no-prd). Provide a valid product document or create .super-orch/runtime/task.md / .super-orch/runtime/plan.md first.',
            );
          }
          throw new Error('Missing .super-orch/runtime/task.md and .super-orch/runtime/plan.md. Provide --task or create .super-orch/runtime/plan.md first.');
        }
        setProgress('plan', `${stageTag(1)} Neo 制定初始计划 (.super-orch/runtime/plan.md)`);
        const prePlanCasesExcludes = (() => {
          const localExcludes = getLocalLiveExcludes();
          try {
            const r = resolveLiveCasesFile(cwd, { config });
            return r.invalid || r.conflict || !r.relPath || isInsideRuntimeDir(r.relPath)
              ? localExcludes
              : [...localExcludes, r.relPath];
          } catch {
            return localExcludes;
          }
        })();
        const beforePlanStatus =
          typeof git.getStatusShort === 'function'
            ? git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() })
            : '';
        const beforePlanChangedSnapshot = captureChangedPathsSnapshot(git, cwd, beforePlanStatus);
        const beforePlanFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: prePlanCasesExcludes })
            : null;
        const beforePlanPrdText = prdFileExists() ? fs.readFileSync(prdPath, 'utf8') : null;
        const res = await callAgy({
          stageLabel: 'plan',
          prompt: state.prdEnabled ? PROMPTS.neoPlanFromPrd() : PROMPTS.neoInitialPlan({ prdEnabled: state.prdEnabled }),
        });
        if (
          beforePlanPrdText !== null &&
          (!prdFileExists() || fs.readFileSync(prdPath, 'utf8') !== beforePlanPrdText)
        ) {
          fs.mkdirSync(path.dirname(prdPath), { recursive: true });
          fs.writeFileSync(prdPath, beforePlanPrdText, 'utf8');
          logger.warn(`[plan] Neo modified ${getRuntimeRelPath(cwd, 'prd.md')} during planning; restored pre-plan PRD snapshot.`);
        }
        const planTextAfterStage1 = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const postPlanCasesExcludes = (() => {
          const set = new Set(prePlanCasesExcludes);
          if (!planTextAfterStage1) return [...set];
          try {
            const info = inspectPlan(planTextAfterStage1);
            const rel = info.casesFileRelPath || info.casesFile?.relPath;
            if (rel && !isInsideRuntimeDir(rel) && !pathChangedBeforeCall(beforePlanChangedSnapshot, rel)) {
              set.add(rel);
            }
          } catch {
            // ignore resolution failure; fall back to pre-plan excludes
          }
          return [...set];
        })();
        const afterPlanFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: postPlanCasesExcludes })
            : null;
        if (beforePlanFingerprint && afterPlanFingerprint && beforePlanFingerprint !== afterPlanFingerprint) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          throw createTypedError(
            'Neo modified repository files outside .super-orch/runtime/ during initial planning; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }
        if (!fs.existsSync(planPath)) {
          throw new Error('Neo finished planning step but did not create .super-orch/runtime/plan.md');
        }
        recordStepResult(state, 'plan', {
          runner: 'agy',
          durationSec: res.durationSec,
          usage: res.usage,
          conversationId: res.conversationId,
        });
        saveState(cwd, state);
      }
    }

    const planBtw = await drainBtwQueue({
      justFinishedStep: isDone('plan') ? 'plan' : null,
      nextPlannedStep: 'refine',
    });
    if (planBtw.restart) return { restart: true };


  return { restart: false };
}
