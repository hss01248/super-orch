import fs from 'node:fs';
import { isInsideRuntimeDir } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
  REFINE_ANSWER_SCHEMA,
} from '../../prompts.mjs';
import {
  isLiveVerifyPlanReady,
} from '../../live-verify.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  appendQuestionsToPlan,
  countOpenQuestions,
  hasRealLockedPlan,
  isVerifyReady,
  parseRefineAskResult,
} from '../../pipeline/plan-utils.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';
import { inspectDeployPlanIndex } from '../../deploy/plan.mjs';

export async function runStage2BtwRefine(ctx) {
  const {
    agy,
    callAgy,
    callOpencode,
    config,
    cwd,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getLocalLiveExcludes,
    getPlanText,
    getPromptFlags,
    git,
    inspectPlan,
    isDone,
    isPrdFileReady,
    logger,
    mode,
    planPath,
    resume,
    setProgress,
    stageTag,
    state,
  } = ctx;

    // Optional single read-only refine round requested via /super-orch-btw needRefine: true.
    if (state.activeSteering?.needRefine && !isDone('btw_refine') && !isDone('implement')) {
      setProgress('btw_refine', `${stageTag(2)} DeepSeek 只读核查增量方案 (btw_refine)`);
      const btwPlanText = getPlanText();
      const btwCasesInfo = getLiveCasesResolution(btwPlanText);
      const btwCasesRel = btwCasesInfo.info.casesFileRelPath || btwCasesInfo.casesFile?.relPath || null;
      const btwAskSnapshot = snapshotProtectedAiFiles(cwd, [
        'plan.md',
        'prd.md',
        ...getLiveCasesProtectionEntries(btwPlanText),
        ...getLiveAssetsProtectionEntries(),
      ]);
      const beforeBtwAskFingerprint =
        typeof git.getWorkingTreeFingerprint === 'function'
          ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
          : null;
      try {
        const refineAskRes = await callOpencode({
          stageLabel: 'btw_refine_ask',
          logicalStep: 'btw_refine',
          sessionKey: 'coderRefine',
          prompt: PROMPTS.coderRefine(1, 1, {
            mode: state.mode || mode,
            casesFile: btwCasesRel,
            prdEnabled: state.prdEnabled,
            ...getPromptFlags(),
          }),
          initialSessionId: null,
          title: 'Super-Orch btw_refine (read-only)',
          timeoutMs: Math.min(config.stepTimeoutMs, 10 * 60 * 1000),
        });
        const afterBtwAskFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        restoreProtectedAiFiles(cwd, btwAskSnapshot, { logger, stageLabel: 'btw_refine_ask' });
        if (
          beforeBtwAskFingerprint &&
          afterBtwAskFingerprint &&
          beforeBtwAskFingerprint !== afterBtwAskFingerprint
        ) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          throw createTypedError(
            'DeepSeek modified repository files outside .super-orch/runtime/ during btw_refine; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }
        const askParsed = parseRefineAskResult(refineAskRes.text, btwPlanText);
        if (askParsed.source === 'json') {
          const appended = appendQuestionsToPlan(btwPlanText, askParsed.questions, {
            autoDefault: false,
            markNoQuestions: askParsed.noQuestions && countOpenQuestions(btwPlanText) === 0,
          });
          if (appended.changed) {
            fs.writeFileSync(planPath, appended.plan, 'utf8');
          }
        }
        const btwPlanAfterAsk = getPlanText();
        const btwAskNoQuestions = Boolean(
          askParsed.noQuestions &&
            (Array.isArray(askParsed.questions) ? askParsed.questions.length : 0) === 0,
        );
        const btwAskReadyForEarlyLock = Boolean(
          btwAskNoQuestions &&
            countOpenQuestions(btwPlanAfterAsk) === 0 &&
            hasRealLockedPlan(btwPlanAfterAsk) &&
            isVerifyReady(btwPlanAfterAsk, config) &&
            isLiveVerifyPlanReady(btwPlanAfterAsk, { cwd, config }) &&
            (!state.prdEnabled || isPrdFileReady()),
        );
        if (btwAskReadyForEarlyLock) {
          logger.ok(
            'DeepSeek reported no_questions during btw_refine and the plan is ready — locking early without Neo refine-answer.',
          );
          state.refineLocked = true;
          state.refineUnresolvedWarning = null;
          recordStepResult(state, 'btw_refine', {
            skipped: true,
            reason: 'no_questions_early_lock',
            durationSec: refineAskRes.durationSec || 0,
            usage: refineAskRes.usage ?? null,
          });
          saveState(cwd, state);
        } else {
          const btwDeployEnabled = config.deploy === true && state.deployCancelledByBtw !== true;
          const btwDeployPlanRel = btwDeployEnabled
            ? inspectDeployPlanIndex(btwPlanText, { cwd, config }).planFileRel
            : null;
          const btwAnswerSnapshot = snapshotProtectedAiFiles(cwd, [
            ...getLiveAssetsProtectionEntries(),
          ]).filter((item) => {
            if (item.name === 'plan.md' || item.name === 'prd.md') return false;
            if (btwDeployEnabled) {
              if (item.name === 'deploy-plan.md') return false;
              if (btwDeployPlanRel && item.name === btwDeployPlanRel) return false;
            }
            return true;
          });
          const btwAnswerExtraExcludes = [
            ...new Set([
              ...getCasesExtraExcludes(btwPlanText),
              ...(btwDeployEnabled && btwDeployPlanRel && !isInsideRuntimeDir(btwDeployPlanRel)
                ? [btwDeployPlanRel]
                : []),
            ]),
          ];
          const beforeBtwAnswerFingerprint =
            typeof git.getWorkingTreeFingerprint === 'function'
              ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: btwAnswerExtraExcludes })
              : null;
          const ansRes = await callAgy({
            stageLabel: 'btw_refine_answer',
            logicalStep: 'btw_refine',
            prompt: PROMPTS.neoRefineAnswer(1, 1, {
              casesFile: btwCasesRel,
              prdEnabled: state.prdEnabled,
              deployEnabled: btwDeployEnabled,
              deployPlanFile: btwDeployPlanRel,
              ...getPromptFlags(),
            }),
            schemaName: 'btw-refine-answer',
            schemaObj: REFINE_ANSWER_SCHEMA,
          });
          const btwAnswerExtraExcludesAfter = (() => {
            const set = new Set(btwAnswerExtraExcludes);
            try {
              const planAfter = getPlanText();
              const info = inspectPlan(planAfter);
              const rel = info.casesFileRelPath || info.casesFile?.relPath;
              if (rel && !isInsideRuntimeDir(rel) && !set.has(rel)) set.add(rel);
              if (btwDeployEnabled) {
                const deployIdx = inspectDeployPlanIndex(planAfter, { cwd, config });
                if (deployIdx.planFileRel && !isInsideRuntimeDir(deployIdx.planFileRel)) {
                  set.add(deployIdx.planFileRel);
                }
              }
            } catch {
              // fall back to pre-answer excludes
            }
            return [...set];
          })();
          const afterBtwAnswerFingerprint =
            typeof git.getWorkingTreeFingerprint === 'function'
              ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: btwAnswerExtraExcludesAfter })
              : null;
          restoreProtectedAiFiles(cwd, btwAnswerSnapshot, { logger, stageLabel: 'btw_refine_answer' });
          if (
            beforeBtwAnswerFingerprint &&
            afterBtwAnswerFingerprint &&
            beforeBtwAnswerFingerprint !== afterBtwAnswerFingerprint
          ) {
            ensureReviewMetrics().sourceGuardTriggered += 1;
            saveState(cwd, state);
            throw createTypedError(
              'Neo modified repository files outside .super-orch/runtime/ during btw_refine; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
              { kind: 'non_retryable', retryable: false },
            );
          }
          const answerOut = ansRes.structuredOutput || {};
          if (Boolean(answerOut.needs_human)) {
            state.refineNeedsHuman = {
              round: 1,
              summary: answerOut.summary ?? 'Human decision required during btw_refine',
              at: new Date().toISOString(),
            };
            saveState(cwd, state);
            const err = new Error(
              `Neo requested human input during btw_refine: ${state.refineNeedsHuman.summary}. Resolve it and run \`super-orch --resume\`.`,
            );
            err.needsHuman = true;
            err.retryable = false;
            throw err;
          }
          const btwRefinePlan = getPlanText();
          state.refineLocked = Boolean(
            answerOut.locked &&
              countOpenQuestions(btwRefinePlan) === 0 &&
              hasRealLockedPlan(btwRefinePlan) &&
              isVerifyReady(btwRefinePlan, config) &&
              isLiveVerifyPlanReady(btwRefinePlan, { cwd, config }) &&
              (!state.prdEnabled || isPrdFileReady()),
          );
          if (state.refineLocked) state.refineUnresolvedWarning = null;
          recordStepResult(state, 'btw_refine', {
            runner: 'agy',
            durationSec: (refineAskRes.durationSec || 0) + (ansRes.durationSec || 0),
            usage: ansRes.usage ?? refineAskRes.usage ?? null,
            conversationId: ansRes.conversationId || null,
            summary: answerOut.summary ?? null,
            locked: state.refineLocked,
          });
          saveState(cwd, state);
        }
        const btwRefineBtw = await drainBtwQueue({
          justFinishedStep: 'btw_refine',
          nextPlannedStep: 'input_gate',
        });
        if (btwRefineBtw.restart) return { restart: true };
      } catch (btwRefineErr) {
        if (btwRefineErr?.errorKind === 'non_retryable' || btwRefineErr?.needsHuman) throw btwRefineErr;
        logger.warn(`[btw_refine] Refine pass failed (non-fatal): ${btwRefineErr?.message || btwRefineErr}`);
        recordStepResult(state, 'btw_refine', {
          skipped: true,
          reason: 'runner_error',
          warning: btwRefineErr?.message || String(btwRefineErr),
        });
        saveState(cwd, state);
      }
    }
  return { restart: false };
}
