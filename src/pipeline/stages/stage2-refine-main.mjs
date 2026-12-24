import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from '../../paths.mjs';
import { getRuntimeRelPath, isInsideRuntimeDir } from '../../paths.mjs';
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
  DEFAULT_PRD_FILE,
  inspectPrdDocument,
} from '../../prd.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  appendQuestionsToPlan,
  buildPlanDiffText,
  countOpenQuestions,
  enforceOpenQuestionsOnlyEdit,
  hasRealLockedPlan,
  isNonNegativeFiniteNumber,
  isVerifyReady,
  parseRefineAskResult,
  preflightPlan,
} from '../../pipeline/plan-utils.mjs';
import {
  PROTECTED_CODER_AI_FILES,
  captureChangedPathsSnapshot,
  pathChangedBeforeCall,
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';
import { evaluateDeployPlanGate, inspectDeployPlanIndex } from '../../deploy/plan.mjs';

export async function runStage2RefineMain(ctx) {
  const {
    agy,
    callAgy,
    callOpencode,
    config,
    cwd,
    deps,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getLiveReadinessBreakdown,
    getLocalLiveExcludes,
    getPromptFlags,
    git,
    inspectPlan,
    isDone,
    isPrdFileReady,
    logger,
    mode,
    opencode,
    planPath,
    prdFileExists,
    prdPath,
    refreshLiveVerifyState,
    resume,
    setProgress,
    stageTag,
    state,
  } = ctx;
  const effectiveMode = state.mode || mode;
  const isDeployRequested = () => config.deploy === true && state.deployCancelledByBtw !== true;
  let deployReady = !isDeployRequested();
  let deployGateState = null;
  const refreshDeployReadiness = (planText) => {
    if (!isDeployRequested()) {
      deployReady = true;
      deployGateState = null;
      return;
    }
    deployGateState = evaluateDeployPlanGate(cwd, planText, config);
    deployReady = deployGateState.ready === true;
  };

    // Stage 2: Challenge & Refine (DeepSeek <-> Neo, up to maxRefineRounds)
    // =========================================================================
    let preflightNotes = [];
    const refinePrevPlanPath = getRuntimePath(cwd, 'refine-prev-plan.md');
    const refinePlanDiffPath = getRuntimePath(cwd, 'refine-plan.diff');
    if (config.maxRefineRounds > 0 && !state.refineLocked && fs.existsSync(planPath)) {
      const preflight = preflightPlan(cwd, fs.readFileSync(planPath, 'utf8'), config, {
        ...(typeof deps.probeLiveEnv === 'function' ? { probeLiveEnv: deps.probeLiveEnv } : {}),
        prdEnabled: state.prdEnabled,
      });
      if (preflight.changed) {
        fs.writeFileSync(planPath, preflight.plan, 'utf8');
        logger.info(`[preflight] Added missing plan section(s): ${preflight.addedSections.join(', ')}`);
      }
      preflightNotes = preflight.notes;
      if (isDeployRequested() && typeof preflight.deployReady === 'boolean') {
        deployReady = preflight.deployReady;
        deployGateState = {
          ready: preflight.deployReady,
          enabled: preflight.deployEnabled,
          info: preflight.deployInfo || null,
          errors: [...(preflight.deployNotes || [])],
        };
      }
      for (const note of preflightNotes) {
        logger.warn(`[preflight] ${note}`);
      }
      if (preflight.liveVerifyInfo?.enabled) {
        refreshLiveVerifyState(preflight.liveVerifyInfo);
        if (preflight.androidProbe) {
          state.liveVerifyPrepProbe = {
            at: new Date().toISOString(),
            ok: preflight.androidProbe.ok === true,
            blockedReason: preflight.androidProbe.blockedReason || null,
          };
        }
        saveState(cwd, state);
      }
    }

    for (let round = 1; round <= config.maxRefineRounds; round += 1) {
      if (state.refineLocked) break;

      const askStep = `refine_${round}_coder`;
      const ansStep = `refine_${round}_neo`;

      if (!isDone(askStep)) {
        setProgress(askStep, `${stageTag(2)} DeepSeek 方案细化与提问 (Round ${round}/${config.maxRefineRounds})`);
        const beforePlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        let hasPlanDiff = false;
        if (round > 1 && fs.existsSync(refinePrevPlanPath) && beforePlan) {
          const prevPlan = fs.readFileSync(refinePrevPlanPath, 'utf8');
          const diffText = buildPlanDiffText(prevPlan, beforePlan);
          if (diffText) {
            fs.writeFileSync(refinePlanDiffPath, `${diffText}\n`, 'utf8');
            hasPlanDiff = true;
          }
        }
        const reuseRefineSession = state.sessions.coderRefine || null;
        const beforeCasesInfo = getLiveCasesResolution(beforePlan);
        const refineCasesSnapshot = snapshotProtectedAiFiles(cwd, [
          ...getLiveCasesProtectionEntries(beforePlan),
          ...getLiveAssetsProtectionEntries(),
          ...(state.prdEnabled ? ['prd.md'] : []),
        ]).filter((item) => !PROTECTED_CODER_AI_FILES.includes(item.name));
        const beforeFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        const res = await callOpencode({
          stageLabel: askStep,
          sessionKey: 'coderRefine',
          prompt: PROMPTS.coderRefine(round, config.maxRefineRounds, {
            mode: state.mode || mode,
            preflightNotes,
            hasPlanDiff,
            resumedSession: Boolean(reuseRefineSession),
            casesFile: beforeCasesInfo.casesFile?.relPath || null,
            prdEnabled: state.prdEnabled,
            ...getPromptFlags(),
          }),
          initialSessionId: reuseRefineSession,
          title: `Super-Orch refine-ask #${round}`,
        });
        const afterFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        const refineCasesRestored = restoreProtectedAiFiles(cwd, refineCasesSnapshot, {
          logger,
          stageLabel: askStep,
        });
        if (refineCasesRestored.length > 0) {
          ensureReviewMetrics().protectedAiRestoredCount += refineCasesRestored.length;
        }
        if (beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          if (refineCasesRestored.length > 0) {
            // snapshots already restored above
          }
          if (beforePlan && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforePlan) {
            fs.writeFileSync(planPath, beforePlan, 'utf8');
            logger.warn(`[${askStep}] Restored .super-orch/runtime/plan.md to pre-refine snapshot before halting.`);
          }
          throw createTypedError(
            'DeepSeek modified repository files outside .super-orch/runtime/ during refine-ask; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }

        const rawPlanAfter = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : beforePlan;
        let guard = { plan: rawPlanAfter, changed: false, qaChanged: false, outOfScope: false };
        if (beforePlan) {
          guard = enforceOpenQuestionsOnlyEdit(beforePlan, rawPlanAfter);
          if (guard.outOfScope) {
            logger.warn(
              `[${askStep}] DeepSeek edited plan sections outside ## Open Questions (Q&A); restored non-Q&A sections${guard.qaChanged ? ' while keeping Q&A changes' : ' and discarded all plan edits'}.`,
            );
          }
          if (guard.changed || guard.outOfScope) {
            fs.writeFileSync(planPath, guard.plan, 'utf8');
          }
        }
        let planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : guard.plan;
        const ask = parseRefineAskResult(res.text, planText);
        for (const warning of ask.warnings || []) {
          logger.warn(`[${askStep}] ${warning}`);
        }

        refreshDeployReadiness(planText);
        const noQuestions = ask.noQuestions;
        const preAppendOpenCount = countOpenQuestions(planText);
        const lockedPlanReady = hasRealLockedPlan(planText);
        const verifySectionReady = isVerifyReady(planText, config);
        const liveVerifyReady = isLiveVerifyPlanReady(planText, { cwd, config });
        const askPrdReady = !state.prdEnabled || isPrdFileReady();
        const askLiveReadiness = getLiveReadinessBreakdown(planText);
        const canAutoDefaultEarlyLock =
          ask.source === 'json' &&
          !noQuestions &&
          ask.blockingCount === 0 &&
          ask.questions.length > 0 &&
          preAppendOpenCount === 0 &&
          lockedPlanReady &&
          verifySectionReady &&
          liveVerifyReady &&
          askPrdReady &&
          deployReady &&
          askLiveReadiness.liveCasesReady &&
          askLiveReadiness.liveCoverageReady;

        let autoDefaultedCount = 0;
        if (ask.source === 'json') {
          const appended = appendQuestionsToPlan(planText, ask.questions, {
            autoDefault: canAutoDefaultEarlyLock,
            markNoQuestions: noQuestions && preAppendOpenCount === 0,
          });
          if (appended.changed) {
            planText = appended.plan;
            fs.writeFileSync(planPath, planText, 'utf8');
            autoDefaultedCount = appended.autoDefaultedCount;
            if (appended.addedCount > 0) {
              logger.info(
                `[${askStep}] Harness recorded ${appended.addedCount} question(s) into ## Open Questions (Q&A) (${appended.addedIds.join(', ')}${autoDefaultedCount ? `, ${autoDefaultedCount} auto-defaulted` : ''}).`,
              );
            }
          }
        }

        const actualOpenQuestions = countOpenQuestions(planText);
        recordStepResult(state, askStep, {
          runner: 'opencode',
          durationSec: res.durationSec,
          usage: res.usage,
          sessionId: res.sessionId,
          noQuestions,
          questionSource: ask.source,
          questionCount: ask.questionCount,
          blockingCount: ask.blockingCount,
          actualOpenQuestions,
          ...(autoDefaultedCount > 0 ? { autoDefaultedCount } : {}),
          ...(guard.outOfScope ? { outOfScopePlanEdits: true } : {}),
        });
        const refineAskBtw = await drainBtwQueue({
          justFinishedStep: askStep,
          nextPlannedStep: ansStep,
        });
        if (refineAskBtw.restart) return { restart: true };

        if (noQuestions && lockedPlanReady && verifySectionReady && liveVerifyReady && askPrdReady && deployReady && actualOpenQuestions === 0) {
          logger.ok(
            `DeepSeek reported no_questions and Locked Plan is ready — locking early after round ${round}`,
          );
          state.refineLocked = true;
          recordStepResult(state, ansStep, { skipped: true, reason: 'no_questions_early_lock' });
          saveState(cwd, state);
          break;
        }
        if (canAutoDefaultEarlyLock && actualOpenQuestions === 0) {
          logger.ok(
            `DeepSeek reported only non-blocking refinement(s) (blocking=0) and plan is ready — auto-defaulting ${autoDefaultedCount} item(s) and locking early after round ${round}`,
          );
          state.refineLocked = true;
          recordStepResult(state, ansStep, {
            skipped: true,
            reason: 'non_blocking_auto_default_early_lock',
            autoDefaultedCount,
          });
          saveState(cwd, state);
          break;
        }
        if (noQuestions) {
          logger.warn(
            `[${askStep}] Early lock rejected (lockedPlan=${lockedPlanReady}, verifyReady=${verifySectionReady}, liveVerifyReady=${liveVerifyReady}, prdReady=${askPrdReady}, deployReady=${deployReady}, liveCasesReady=${askLiveReadiness.liveCasesReady}, liveCoverageReady=${askLiveReadiness.liveCoverageReady}, openQuestions=${actualOpenQuestions}) — asking Neo to finalize.`,
          );
        }
        saveState(cwd, state);
      }

      if (!state.refineLocked && !isDone(ansStep)) {
        setProgress(ansStep, `${stageTag(2)} Neo 解答并收敛定稿 (Round ${round}/${config.maxRefineRounds})`);
        const beforeAnswerPlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const beforeAnswerPrdExists = prdFileExists();
        const beforeAnswerPrdText = beforeAnswerPrdExists ? fs.readFileSync(prdPath, 'utf8') : null;
        if (beforeAnswerPlan) {
          fs.writeFileSync(refinePrevPlanPath, beforeAnswerPlan, 'utf8');
        }
        const beforeAnswerCasesInfo = getLiveCasesResolution(beforeAnswerPlan);
        const beforeAnswerCasesRel =
          beforeAnswerCasesInfo.info.casesFileRelPath || beforeAnswerCasesInfo.casesFile?.relPath || null;
        const beforeAnswerDeployIndex = isDeployRequested()
          ? inspectDeployPlanIndex(beforeAnswerPlan, { cwd, config })
          : null;
        const beforeAnswerCasesSnapshot = snapshotProtectedAiFiles(cwd, [
          ...(beforeAnswerCasesRel
            ? [{ name: beforeAnswerCasesRel, full: path.resolve(cwd, beforeAnswerCasesRel) }]
            : []),
          ...getLiveAssetsProtectionEntries(),
        ]).filter((item) => item.name !== 'plan.md' && !/^review-\d+\.md$/.test(item.name));
        const beforeAnswerStatus =
          typeof git.getChangedFiles !== 'function' && typeof git.getStatusShort === 'function'
            ? git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() })
            : '';
        const beforeAnswerChangedSnapshot = captureChangedPathsSnapshot(git, cwd, beforeAnswerStatus);
        const answerExtraExcludeSet = new Set(getCasesExtraExcludes(beforeAnswerPlan));
        const beforeAnswerDeployRel =
          beforeAnswerDeployIndex?.planFileRel && !isInsideRuntimeDir(beforeAnswerDeployIndex.planFileRel)
            ? beforeAnswerDeployIndex.planFileRel
            : null;
        if (
          beforeAnswerDeployRel &&
          !answerExtraExcludeSet.has(beforeAnswerDeployRel)
        ) {
          answerExtraExcludeSet.add(beforeAnswerDeployRel);
        }
        const answerExtraExcludes = [...answerExtraExcludeSet];
        const beforeAnswerFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: answerExtraExcludes })
            : null;
        const res = await callAgy({
          stageLabel: ansStep,
          prompt: PROMPTS.neoRefineAnswer(round, config.maxRefineRounds, {
            casesFile: beforeAnswerCasesRel,
            prdEnabled: state.prdEnabled,
            deployEnabled: isDeployRequested(),
            deployPlanFile: beforeAnswerDeployIndex?.planFileRel || null,
            ...getPromptFlags(),
          }),
          schemaName: `refine-answer-r${round}`,
          schemaObj: REFINE_ANSWER_SCHEMA,
        });
        const answerExtraExcludesAfter = (() => {
          const set = new Set(answerExtraExcludes);
          try {
            const planAfter = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
            if (!planAfter) return [...set];
            const info = inspectPlan(planAfter);
            const rel = info.casesFileRelPath || info.casesFile?.relPath;
            if (
              rel &&
              !isInsideRuntimeDir(rel) &&
              !set.has(rel) &&
              !pathChangedBeforeCall(beforeAnswerChangedSnapshot, rel)
            ) {
              set.add(rel);
            }
            if (isDeployRequested()) {
              const deployIndexAfter = inspectDeployPlanIndex(planAfter, { cwd, config });
              const deployRel = deployIndexAfter?.planFileRel;
              if (
                deployRel &&
                !isInsideRuntimeDir(deployRel) &&
                !set.has(deployRel) &&
                !pathChangedBeforeCall(beforeAnswerChangedSnapshot, deployRel)
              ) {
                set.add(deployRel);
              }
            }
          } catch {
            // fall back to pre-answer excludes
          }
          return [...set];
        })();
        const afterAnswerFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: answerExtraExcludesAfter })
            : null;
        if (beforeAnswerFingerprint && afterAnswerFingerprint && beforeAnswerFingerprint !== afterAnswerFingerprint) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          if (beforeAnswerPlan && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforeAnswerPlan) {
            fs.writeFileSync(planPath, beforeAnswerPlan, 'utf8');
            logger.warn(`[${ansStep}] Restored .super-orch/runtime/plan.md to pre-answer snapshot before halting.`);
          }
          if (beforeAnswerCasesSnapshot.length > 0) {
            restoreProtectedAiFiles(cwd, beforeAnswerCasesSnapshot, {
              logger,
              stageLabel: ansStep,
            });
          }
          try {
            if (beforeAnswerPrdText !== null) {
              fs.writeFileSync(prdPath, beforeAnswerPrdText, 'utf8');
              logger.warn(`[${ansStep}] Restored ${getRuntimeRelPath(cwd, 'prd.md')} to pre-answer snapshot before halting.`);
            } else if (fs.existsSync(prdPath)) {
              fs.unlinkSync(prdPath);
              logger.warn(`[${ansStep}] Removed ${getRuntimeRelPath(cwd, 'prd.md')} created during refine-answer before halting.`);
            }
          } catch {
            // best-effort PRD restore
          }
          throw createTypedError(
            'Neo modified repository files outside .super-orch/runtime/ during refine-answer; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }

        let prdUpdatedByNeo = false;
        let prdReady = true;
        if (state.prdEnabled) {
          let prdAfterAnswerExists = prdFileExists();
          let prdAfterAnswerText = prdAfterAnswerExists ? fs.readFileSync(prdPath, 'utf8') : '';
          if (!prdAfterAnswerExists && beforeAnswerPrdText !== null) {
            try {
              fs.mkdirSync(path.dirname(prdPath), { recursive: true });
              fs.writeFileSync(prdPath, beforeAnswerPrdText, 'utf8');
              prdAfterAnswerExists = true;
              prdAfterAnswerText = beforeAnswerPrdText;
              logger.warn(
                `[${ansStep}] Neo removed ${getRuntimeRelPath(cwd, 'prd.md')} during refine-answer; restored pre-answer snapshot.`,
              );
            } catch {
              // best-effort PRD restore
            }
          }
          prdUpdatedByNeo = prdAfterAnswerText !== (beforeAnswerPrdText ?? '');
          if (prdAfterAnswerExists) {
            const prdAfterAnswerInfo = inspectPrdDocument(prdAfterAnswerText);
            if (
              beforeAnswerPrdText !== null &&
              !prdAfterAnswerInfo.enabled &&
              (effectiveMode === 'from-prd' || state.prdGateApproved)
            ) {
              try {
                fs.mkdirSync(path.dirname(prdPath), { recursive: true });
                fs.writeFileSync(prdPath, beforeAnswerPrdText, 'utf8');
                prdUpdatedByNeo = false;
                logger.warn(
                  `[${ansStep}] Neo attempted to disable confirmed ${getRuntimeRelPath(cwd, 'prd.md')} during refine-answer; restored pre-answer snapshot.`,
                );
              } catch {
                // best-effort PRD restore
              }
              state.prdEnabled = true;
            } else {
              state.prdEnabled = prdAfterAnswerInfo.enabled;
            }
          }
          prdReady = !state.prdEnabled || isPrdFileReady();
          if (prdUpdatedByNeo) {
            logger.info(`[${ansStep}] Neo updated ${getRuntimeRelPath(cwd, 'prd.md')} during refine-answer.`);
          }
        }
        const answerOut = res.structuredOutput || {};
        const planAfterAnswer = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const actualOpenCount = countOpenQuestions(planAfterAnswer);
        const rawReportedOpen = answerOut.open_count;
        const reportedOpenCount = isNonNegativeFiniteNumber(rawReportedOpen)
          ? Math.trunc(rawReportedOpen)
          : null;
        const remainingOpenCount = Math.max(actualOpenCount, reportedOpenCount ?? 0);
        const lockedPlanReady = hasRealLockedPlan(planAfterAnswer);
        const verifyReady = isVerifyReady(planAfterAnswer, config);
        const liveVerifyReady = isLiveVerifyPlanReady(planAfterAnswer, { cwd, config });
        prdReady = !state.prdEnabled || isPrdFileReady();
        refreshDeployReadiness(planAfterAnswer);
        const answerLiveReadiness = getLiveReadinessBreakdown(planAfterAnswer);
        const liveCasesReady = answerLiveReadiness.liveCasesReady;
        const liveCoverageReady = answerLiveReadiness.liveCoverageReady;
        if (answerLiveReadiness.info.enabled) {
          refreshLiveVerifyState(answerLiveReadiness.info);
        }
        const needsHuman = Boolean(answerOut.needs_human);
        const isFinalRound = round >= config.maxRefineRounds;
        const wantsLocked = Boolean(answerOut.locked);
        const locked =
          !needsHuman &&
          remainingOpenCount === 0 &&
          lockedPlanReady &&
          verifyReady &&
          prdReady &&
          liveVerifyReady &&
          deployReady &&
          liveCasesReady &&
          liveCoverageReady &&
          (wantsLocked || isFinalRound);

        if (needsHuman) {
          state.refineNeedsHuman = {
            round,
            remainingOpenCount,
            summary: answerOut.summary ?? 'Human decision required on open questions in .super-orch/runtime/plan.md',
            at: new Date().toISOString(),
          };
          state.refineUnresolvedWarning = {
            round,
            remainingOpenCount,
            actualOpenCount,
            reportedOpenCount,
            needsHuman: true,
            at: new Date().toISOString(),
          };
          saveState(cwd, state);
          if (answerOut.summary) {
            logger.warn(`  [Neo refine] ${answerOut.summary}`);
          }
          const err = new Error(
            `Neo requested human input during refine round ${round}: ${state.refineNeedsHuman.summary}. Resolve [OPEN] items in .super-orch/runtime/plan.md and run \`super-orch --resume\`.`,
          );
          err.needsHuman = true;
          err.retryable = false;
          throw err;
        }

        if (!locked && wantsLocked) {
          logger.warn(
            `[${ansStep}] Neo reported locked=true but plan is not ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}, prdReady=${prdReady}, liveVerifyReady=${liveVerifyReady}, deployReady=${deployReady}, liveCasesReady=${liveCasesReady}, liveCoverageReady=${liveCoverageReady}) — keeping refine unlocked.`,
          );
        }
        if (!locked && isFinalRound) {
          logger.warn(
            `[${ansStep}] Refine final round still not fully ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}, prdReady=${prdReady}, liveVerifyReady=${liveVerifyReady}, deployReady=${deployReady}, liveCasesReady=${liveCasesReady}, liveCoverageReady=${liveCoverageReady}); proceeding to implement with warning.`,
          );
        }
        state.refineLocked = locked;
        state.refineNeedsHuman = null;
        if (locked) {
          state.refineUnresolvedWarning = null;
        } else if (isFinalRound) {
          state.refineUnresolvedWarning = {
            round,
            remainingOpenCount,
            actualOpenCount,
            reportedOpenCount,
            lockedPlanReady,
            verifyReady,
            prdReady,
            liveVerifyReady,
            deployReady,
            liveCasesReady,
            liveCoverageReady,
            at: new Date().toISOString(),
          };
        }
        recordStepResult(state, ansStep, {
          runner: 'agy',
          durationSec: res.durationSec,
          usage: res.usage,
          conversationId: res.conversationId,
          locked,
          lockedPlanReady,
          verifyReady,
          prdReady,
          liveVerifyReady,
          deployReady,
          liveCasesReady,
          liveCoverageReady,
          ...(prdUpdatedByNeo ? { prdUpdated: true } : {}),
          openCount: reportedOpenCount ?? actualOpenCount,
          actualOpenCount,
          remainingOpenCount,
          summary: answerOut.summary ?? null,
        });
        saveState(cwd, state);
        if (answerOut.summary) {
          logger.info(`  [Neo refine] ${answerOut.summary}`);
        }
        const refineAnsBtw = await drainBtwQueue({
          justFinishedStep: ansStep,
          nextPlannedStep: round < config.maxRefineRounds ? `refine_${round + 1}_coder` : 'btw_refine',
        });
        if (refineAnsBtw.restart) return { restart: true };
        if (locked) {
          logger.ok(`Plan locked after refine round ${round}`);
          break;
        }
      }
    }

    const refineBtw = await drainBtwQueue({
      justFinishedStep: isDone(`refine_${config.maxRefineRounds}_neo`)
        ? `refine_${config.maxRefineRounds}_neo`
        : state.refineLocked
          ? 'refine_locked'
          : null,
      nextPlannedStep: 'btw_refine',
    });
    if (refineBtw.restart) return { restart: true };

    // Deterministic pre-implement deploy gate (also covers maxRefineRounds=0 and already-locked resumes).
    if (isDeployRequested()) {
      const finalPlanText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : getPlanText();
      refreshDeployReadiness(finalPlanText);
      if (!deployReady) {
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
        logger.warn(`[preflight] ${message}`);
        const err = new Error(message);
        err.needsHuman = true;
        err.retryable = false;
        err.deployHuman = true;
        throw err;
      }
    }

  return { restart: false };
}
