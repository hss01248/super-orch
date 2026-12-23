import fs from 'node:fs';
import path from 'node:path';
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

export async function runStage2Refine(ctx) {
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
    getPlanText,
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

    // Stage 2: Challenge & Refine (DeepSeek <-> Neo, up to maxRefineRounds)
    // =========================================================================
    let preflightNotes = [];
    const refinePrevPlanPath = path.join(cwd, '.ai', 'refine-prev-plan.md');
    const refinePlanDiffPath = path.join(cwd, '.ai', 'refine-plan.diff');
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
            logger.warn(`[${askStep}] Restored .ai/plan.md to pre-refine snapshot before halting.`);
          }
          throw createTypedError(
            'DeepSeek modified repository files outside .ai/ during refine-ask; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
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

        if (noQuestions && lockedPlanReady && verifySectionReady && liveVerifyReady && askPrdReady && actualOpenQuestions === 0) {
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
            `[${askStep}] Early lock rejected (lockedPlan=${lockedPlanReady}, verifyReady=${verifySectionReady}, liveVerifyReady=${liveVerifyReady}, prdReady=${askPrdReady}, liveCasesReady=${askLiveReadiness.liveCasesReady}, liveCoverageReady=${askLiveReadiness.liveCoverageReady}, openQuestions=${actualOpenQuestions}) — asking Neo to finalize.`,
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
        const beforeAnswerCasesSnapshot = beforeAnswerCasesRel
          ? snapshotProtectedAiFiles(cwd, [
              { name: beforeAnswerCasesRel, full: path.resolve(cwd, beforeAnswerCasesRel) },
              ...getLiveAssetsProtectionEntries(),
            ]).filter((item) => item.name !== 'plan.md' && !/^review-\d+\.md$/.test(item.name))
          : [];
        const answerExtraExcludes = getCasesExtraExcludes(beforeAnswerPlan);
        const beforeAnswerStatus =
          typeof git.getStatusShort === 'function'
            ? git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() })
            : '';
        const beforeAnswerChangedSnapshot = captureChangedPathsSnapshot(git, cwd, beforeAnswerStatus);
        const beforeAnswerFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: answerExtraExcludes })
            : null;
        const res = await callAgy({
          stageLabel: ansStep,
          prompt: PROMPTS.neoRefineAnswer(round, config.maxRefineRounds, {
            casesFile: beforeAnswerCasesRel,
            prdEnabled: state.prdEnabled,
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
              !rel.startsWith('.ai/') &&
              !set.has(rel) &&
              !pathChangedBeforeCall(beforeAnswerChangedSnapshot, rel)
            ) {
              set.add(rel);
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
            logger.warn(`[${ansStep}] Restored .ai/plan.md to pre-answer snapshot before halting.`);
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
              logger.warn(`[${ansStep}] Restored ${DEFAULT_PRD_FILE} to pre-answer snapshot before halting.`);
            } else if (fs.existsSync(prdPath)) {
              fs.unlinkSync(prdPath);
              logger.warn(`[${ansStep}] Removed ${DEFAULT_PRD_FILE} created during refine-answer before halting.`);
            }
          } catch {
            // best-effort PRD restore
          }
          throw createTypedError(
            'Neo modified repository files outside .ai/ during refine-answer; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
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
                `[${ansStep}] Neo removed ${DEFAULT_PRD_FILE} during refine-answer; restored pre-answer snapshot.`,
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
                  `[${ansStep}] Neo attempted to disable confirmed ${DEFAULT_PRD_FILE} during refine-answer; restored pre-answer snapshot.`,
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
            logger.info(`[${ansStep}] Neo updated ${DEFAULT_PRD_FILE} during refine-answer.`);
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
          liveCasesReady &&
          liveCoverageReady &&
          (wantsLocked || isFinalRound);

        if (needsHuman) {
          state.refineNeedsHuman = {
            round,
            remainingOpenCount,
            summary: answerOut.summary ?? 'Human decision required on open questions in .ai/plan.md',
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
            `Neo requested human input during refine round ${round}: ${state.refineNeedsHuman.summary}. Resolve [OPEN] items in .ai/plan.md and run \`super-orch --resume\`.`,
          );
          err.needsHuman = true;
          err.retryable = false;
          throw err;
        }

        if (!locked && wantsLocked) {
          logger.warn(
            `[${ansStep}] Neo reported locked=true but plan is not ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}, prdReady=${prdReady}, liveVerifyReady=${liveVerifyReady}, liveCasesReady=${liveCasesReady}, liveCoverageReady=${liveCoverageReady}) — keeping refine unlocked.`,
          );
        }
        if (!locked && isFinalRound) {
          logger.warn(
            `[${ansStep}] Refine final round still not fully ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}, prdReady=${prdReady}, liveVerifyReady=${liveVerifyReady}, liveCasesReady=${liveCasesReady}, liveCoverageReady=${liveCoverageReady}); proceeding to implement with warning.`,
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
            'DeepSeek modified repository files outside .ai/ during btw_refine; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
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
          const btwAnswerSnapshot = snapshotProtectedAiFiles(cwd, [
            ...getLiveAssetsProtectionEntries(),
          ]).filter((item) => item.name !== 'plan.md' && item.name !== 'prd.md');
          const btwAnswerExtraExcludes = getCasesExtraExcludes(btwPlanText);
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
              if (rel && !rel.startsWith('.ai/') && !set.has(rel)) set.add(rel);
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
              'Neo modified repository files outside .ai/ during btw_refine; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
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
              hasRealLockedPlan(btwRefinePlan) &&
              isVerifyReady(btwRefinePlan, config) &&
              isLiveVerifyPlanReady(btwRefinePlan, { cwd, config }),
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
