import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  AUDIT_VERDICT_SCHEMA,
  PROMPTS,
} from '../../prompts.mjs';
import {
  collectReferencedAccountIds,
  loadLayeredLiveInputSources,
  loadLiveAssetsContext,
  mergeRequiredHumanInputsWithAccounts,
  resolveMainWorktreeRoot,
} from '../../live-assets.mjs';
import {
  evaluateLiveInputReadiness,
  formatLiveVerifyPreflightNotes,
  generateLiveInputsTemplate,
  getLiveInputsFilePath,
  isLiveVerifyPlanReady,
  parseRequiredHumanInputs,
  probeLiveVerifyEnvironment,
  resolveLiveCasesFile,
  surfaceListFromExemptions,
} from '../../live-verify.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  PROTECTED_CODER_AI_FILES,
  restoreCasesFileSnapshot,
  restoreProtectedAiFiles,
  reviewRequestsCasesUpdate,
  snapshotProtectedAiFiles,
  validateUpdatedCasesFile,
} from '../../pipeline/guards.mjs';
import {
  buildPreAuditContext,
  checkFixResponseCoverage,
  parseAuditVerdict,
  reconcileAuditReviewFile,
} from '../../pipeline/audit-utils.mjs';
import { writeChangeManifest } from '../../pipeline/change-manifest.mjs';

export const DEFAULT_COMPACT_FIX_INPUT_BUDGET = 120_000;
export const DEFAULT_SMALL_FIX_INPUT_THRESHOLD = 50_000;

export function shouldUseCompactFixSession({
  round,
  auditInfo = null,
  prevFixStep = null,
  inputBudget = DEFAULT_COMPACT_FIX_INPUT_BUDGET,
  smallFixThreshold = DEFAULT_SMALL_FIX_INPUT_THRESHOLD,
} = {}) {
  if (Number(round || 0) < 2) {
    return { compact: false, reason: 'round_1' };
  }
  const prevInput = Number(
    prevFixStep?.usage?.inputTokens ??
      prevFixStep?.usage?.input_tokens ??
      prevFixStep?.usage?.input ??
      0,
  );
  const budget = Math.max(10_000, Number(inputBudget) || DEFAULT_COMPACT_FIX_INPUT_BUDGET);
  if (prevInput >= budget) {
    return { compact: true, reason: `prev_input_tokens_exceeded_${prevInput}` };
  }
  const actionCount = Number(auditInfo?.actionItemsCount ?? 0);
  const blockingCount = Number(auditInfo?.blockingCount ?? 0);
  const threshold = Math.max(0, Number(smallFixThreshold) ?? DEFAULT_SMALL_FIX_INPUT_THRESHOLD);
  if (actionCount > 0 && actionCount <= 2 && blockingCount <= 2 && prevInput >= threshold) {
    return { compact: true, reason: `small_fix_scope_${actionCount}` };
  }
  return { compact: false, reason: 'reuse_prev_session' };
}

export function createAuditFixHelpers(ctx) {
  const {
    agy,
    callAgy,
    config,
    cwd,
    deps,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getDiffExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getLiveReadinessBreakdown,
    getLocalLiveExcludes,
    getPlanText,
    getPromptFlags,
    getProtectedRollbackExcludes,
    getVerifyInfo,
    git,
    inspectPlan,
    isDone,
    liveTestsDirRel,
    logger,
    opencode,
    orca,
    recordAuditRoundSummary,
    refreshLiveVerifyState,
    resume,
    runCoderStageWithVerifyAndReplan,
    setProgress,
    state,
    stageTag,
  } = ctx;

    const runAuditRound = async ({
      round,
      fromRef,
      toRef,
      diffNote = null,
      prevReviewFile = null,
      prevResponseFile = null,
      missingResponseIds = [],
      isFinalRound = false,
      checkpointKey = null,
    }) => {
      const stepName = `audit_${round}`;
      const diffPath = getRuntimePath(cwd, `review-${round}.diff`);
      const reviewPath = getRuntimePath(cwd, `review-${round}.md`);
      let effectiveToRef = toRef;
      let humanEditNote = null;

      // If resuming from a needs_human pause during this audit, capture any manual edits the user made
      // so Neo audits the updated code and the source-guard rollback never wipes user edits.
      if (state.auditNeedsHuman?.stage === stepName && git.isGitRepo(cwd) && git.hasWorkingChanges(cwd, {
        extraExcludes: getCasesExtraExcludes(),
      })) {
        const humanCp = git.createCheckpoint(cwd, `checkpoint-human before ${stepName} resume`, {
          extraExcludes: getCasesExtraExcludes(),
        });
        if (humanCp) {
          effectiveToRef = humanCp;
          if (checkpointKey) {
            state.checkpoints[checkpointKey] = humanCp;
            saveState(cwd, state);
          }
          humanEditNote = `Includes human edits made after ${stepName} needs_human pause (checkpoint ${humanCp.slice(0, 8)}).`;
          logger.info(`[${stepName}] Captured human edits into checkpoint ${humanCp.slice(0, 8)} before resuming audit.`);
        } else {
          effectiveToRef = null;
          humanEditNote = `Includes uncommitted human edits made after ${stepName} needs_human pause.`;
        }
      }

      const verifyInfo = getVerifyInfo();
      const auditPlanTextForDiff = getPlanText();
      const auditDiffExcludes = getDiffExcludes(auditPlanTextForDiff);
      const selfReviewExists =
        round === 1 && fs.existsSync(getRuntimePath(cwd, 'self-review.md'));
      const selfDiffPath = getRuntimePath(cwd, 'self.diff');
      const canReuseSelfDiff = Boolean(
        round === 1 &&
          state.steps.self_review?.changedFiles === false &&
          state.checkpoints.cp0 &&
          effectiveToRef === state.checkpoints.cp0 &&
          !humanEditNote &&
          fs.existsSync(selfDiffPath),
      );
      let reusableSelfDiffBody = null;
      let changedFiles = [];
      if (canReuseSelfDiff) {
        try {
          const selfDiffRaw = fs.readFileSync(selfDiffPath, 'utf8');
          const statIdx = selfDiffRaw.indexOf('# Diff Stat\n');
          if (statIdx >= 0 && !selfDiffRaw.includes('... [TRUNCATED:')) {
            reusableSelfDiffBody = selfDiffRaw.slice(statIdx);
            const reusedFiles = new Set();
            for (const line of reusableSelfDiffBody.split('\n')) {
              const m = line.match(/^diff --git a\/.+? b\/(.+?)$/);
              if (m) reusedFiles.add(m[1].replace(/\\/g, '/'));
            }
            changedFiles = [...reusedFiles].sort();
          }
        } catch {
          reusableSelfDiffBody = null;
        }
      }
      if (!reusableSelfDiffBody && typeof git.getChangedFiles === 'function') {
        changedFiles = git.getChangedFiles(cwd, {
          fromRef,
          toRef: effectiveToRef,
          diffExcludes: auditDiffExcludes,
        });
      }
      const preAuditLines = buildPreAuditContext({
        cwd,
        state,
        fromRef,
        toRef: effectiveToRef,
        verifyInfo,
        diffExcludes: auditDiffExcludes,
        changedFiles,
        missingResponseIds,
        humanEditNote,
        selfReviewExists,
        config,
      });

      let diffResult;
      if (reusableSelfDiffBody !== null) {
        const shortRef = (ref) => String(ref).slice(0, 12);
        const rangeLabel =
          fromRef && effectiveToRef
            ? `${shortRef(fromRef)}..${shortRef(effectiveToRef)}`
            : fromRef
              ? `${shortRef(fromRef)}..working-tree`
              : 'working-tree';
        const headerLines = [
          '# Diff Context',
          `- Range: ${rangeLabel}`,
          ...(diffNote ? [`- Note: ${diffNote}`] : []),
          '- Reused unchanged `.super-orch/runtime/self.diff` (self_review made no business edits)',
          ...preAuditLines.filter(Boolean).map((l) => `- ${l}`),
          '',
          '',
        ];
        const reusedContent = `${headerLines.join('\n')}${reusableSelfDiffBody}`;
        if (reusedContent.length <= config.maxDiffChars) {
          fs.mkdirSync(path.dirname(diffPath), { recursive: true });
          fs.writeFileSync(diffPath, reusedContent, 'utf8');
          diffResult = { chars: reusedContent.length, truncated: false, reused: true };
        }
      }
      if (!diffResult) {
        diffResult = git.writeDiffFile(cwd, {
          fromRef,
          toRef: effectiveToRef,
          outPath: diffPath,
          maxChars: config.maxDiffChars,
          note: diffNote,
          diffExcludes: auditDiffExcludes,
          extraContextLines: preAuditLines,
          shardDir: path.dirname(diffPath),
          shardPrefix: `review-${round}-diff`,
        });
      }
      if (diffResult?.truncated) {
        ensureReviewMetrics().diffTruncatedCount += 1;
        logger.warn(
          `[${stepName}] Diff exceeded ${config.maxDiffChars} chars and was sharded (shards=${diffResult.diffShards?.length || 0}, truncated=${diffResult.truncatedFiles?.length || 0}, omitted=${diffResult.omittedFiles?.length || 0}).`,
        );
      }
      try {
        writeChangeManifest(cwd, {
          state,
          stage: stepName,
          fromRef,
          toRef: effectiveToRef,
          changedFiles,
          diffFile: diffPath,
          diffTruncated: Boolean(diffResult?.truncated),
          diffShards: diffResult?.diffShards || [],
          diffIndexFile: diffResult?.diffIndexFile || null,
          verifyInfo,
        });
      } catch {
        // manifest generation is best-effort
      }

      // Clear any stale review file from an earlier attempt so only this audit's output is consumed.
      if (fs.existsSync(reviewPath)) {
        try {
          fs.unlinkSync(reviewPath);
        } catch {
          // ignore cleanup failure
        }
      }
      const beforeFingerprint =
        typeof git.getWorkingTreeFingerprint === 'function'
          ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
          : null;
      const auditPlanTextBefore = auditPlanTextForDiff;
      const auditCasesInfo = getLiveCasesResolution(auditPlanTextBefore);
      const auditCasesRel = auditCasesInfo.info.casesFileRelPath || auditCasesInfo.casesFile?.relPath || null;
      const auditRollbackExtraExcludes = getProtectedRollbackExcludes(auditPlanTextBefore);
      const auditCasesSnapshot = snapshotProtectedAiFiles(cwd, [
        ...(state.prdEnabled ? ['prd.md'] : []),
        ...getLiveCasesProtectionEntries(),
        ...getLiveAssetsProtectionEntries(),
      ]).filter((item) => !PROTECTED_CODER_AI_FILES.includes(item.name));
      const promptFlags = getPromptFlags();
      const prompt =
        round === 1
          ? PROMPTS.neoAudit1({
              casesFile: auditCasesRel,
              prdEnabled: state.prdEnabled,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
              ...promptFlags,
            })
          : PROMPTS.neoAudit2({
              round,
              prevReviewFile: prevReviewFile || `.super-orch/runtime/review-${round - 1}.md`,
              prevResponseFile: prevResponseFile || `.super-orch/runtime/fix-${round - 1}-response.md`,
              isFinalRound,
              casesFile: auditCasesRel,
              prdEnabled: state.prdEnabled,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
              ...promptFlags,
            });
      const res = await callAgy({
        stageLabel: stepName,
        prompt,
        schemaName: `audit-${round}-verdict`,
        schemaObj: AUDIT_VERDICT_SCHEMA,
      });
      const afterFingerprint =
        typeof git.getWorkingTreeFingerprint === 'function'
          ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
          : null;
      const restoredAuditCases = restoreProtectedAiFiles(cwd, auditCasesSnapshot, {
        logger,
        stageLabel: stepName,
      });
      if (restoredAuditCases.length > 0) {
        ensureReviewMetrics().protectedAiRestoredCount += restoredAuditCases.length;
      }
      if (beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint) {
        ensureReviewMetrics().sourceGuardTriggered += 1;
        saveState(cwd, state);
        let restored = false;
        if (effectiveToRef && typeof git.rollbackWorkingTreeTo === 'function') {
          try {
            restored = git.rollbackWorkingTreeTo(cwd, effectiveToRef, {
              extraExcludes: auditRollbackExtraExcludes,
            });
          } catch {
            restored = false;
          }
        }
        throw createTypedError(
          `Neo modified repository files outside .super-orch/runtime/ during ${stepName}; refusing to continue.${
            restored
              ? ` Restored workspace to checkpoint ${effectiveToRef.slice(0, 8)}.`
              : ' Inspect `git status`, restore source files, and run `super-orch --resume`.'
          }`,
          { kind: 'non_retryable', retryable: false },
        );
      }

      const audit = parseAuditVerdict(res, { reviewPath });
      for (const warning of audit.warnings) {
        logger.warn(`[${stepName}] ${warning}`);
      }
      const reconciliation = reconcileAuditReviewFile(reviewPath, audit, {
        title: `Audit ${round}`,
        fallbackText: res.text,
        logger,
        stageLabel: stepName,
      });
      const { verdict, blockingCount, actionItemsCount } = audit;

      if (audit.needsHuman) {
        state.auditNeedsHuman = {
          stage: stepName,
          verdict,
          blockingCount,
          actionItemsCount,
          summary: audit.summary || `Human decision required (see .super-orch/runtime/review-${round}.md)`,
          at: new Date().toISOString(),
        };
        saveState(cwd, state);
        if (audit.summary) {
          logger.warn(`  [Neo audit-${round}] ${audit.summary}`);
        }
        const err = new Error(
          `Neo requested human input during ${stepName}: ${state.auditNeedsHuman.summary}. Resolve the decision (see .super-orch/runtime/review-${round}.md and update .super-orch/runtime/plan.md or code if needed), then run \`super-orch --resume\`.`,
        );
        err.needsHuman = true;
        err.retryable = false;
        throw err;
      }

      state.auditNeedsHuman = null;
      if (round === 1) {
        state.audit1Verdict = verdict;
        state.audit1BlockingCount = blockingCount;
        state.audit1HasActionItems = actionItemsCount > 0 || blockingCount > 0 || verdict === 'RE_REVIEW';
      } else if (round === 2) {
        state.audit2Verdict = verdict;
      }
      state.finalAuditVerdict = verdict;
      state.finalAuditBlockingCount = blockingCount;
      recordAuditRoundSummary({
        round,
        verdict,
        verdictSource: audit.verdictSource,
        blockingCount,
        actionItemsCount,
        blockingIds: audit.blockingIds || [],
        truncated: Boolean(diffResult?.truncated),
      });

      logger.ok(
        `Audit ${round} verdict: ${verdict} (blocking=${blockingCount}, actionItems=${actionItemsCount}${audit.verdictSource !== 'structured' ? `, source=${audit.verdictSource}` : ''})`,
      );
      if (audit.summary) {
        logger.info(`  [Neo audit-${round}] ${audit.summary}`);
      }
      for (const issue of audit.keyIssues.slice(0, 4)) {
        logger.info(`  [Neo issue] - ${issue}`);
      }
      recordStepResult(state, stepName, {
        runner: 'agy',
        durationSec: res.durationSec,
        usage: res.usage,
        conversationId: res.conversationId,
        verdict,
        verdictSource: audit.verdictSource,
        blockingCount,
        actionItemsCount,
        ...(audit.blockingIds?.length > 0 ? { blockingIds: audit.blockingIds } : {}),
        ...(audit.recommendedIds?.length > 0 ? { recommendedIds: audit.recommendedIds } : {}),
        summary: audit.summary || null,
        ...(diffResult?.truncated ? { diffTruncated: true } : {}),
        ...(diffResult?.diffShards?.length > 0 ? { diffShards: diffResult.diffShards } : {}),
        ...(diffResult?.diffIndexFile ? { diffIndexFile: diffResult.diffIndexFile } : {}),
        ...(audit.warnings.length > 0 ? { parseWarnings: audit.warnings } : {}),
        ...(reconciliation.reviewVerdictMismatch ? { reviewVerdictMismatch: true } : {}),
      });
      saveState(cwd, state);
      return audit;
    };

    const runFixRound = async ({ round, rollbackRef, nextCheckpointKey, nextCheckpointLabel, hasActionItems }) => {
      const fixStep = `fix_${round}`;
      if (!hasActionItems) {
        logger.ok(`Audit ${round} approved with zero action items — skipping Fix ${round}`);
        if (nextCheckpointKey) state.checkpoints[nextCheckpointKey] = rollbackRef;
        recordStepResult(state, fixStep, { skipped: true, reason: 'no_action_items' });
        saveState(cwd, state);
        return { skipped: true, missingResponseIds: [] };
      }

      setProgress(
        fixStep,
        round === 1 ? `${stageTag(5)} DeepSeek 按 Audit 1 意见修复` : `${stageTag(6)} DeepSeek 终审收尾修复 (Round ${round})`,
      );
      const reviewPath = getRuntimePath(cwd, `review-${round}.md`);
      const casesResolution = getLiveCasesResolution(getPlanText());
      const casesRelPath = casesResolution.info.casesFileRelPath || casesResolution.casesFile?.relPath || null;
      const reviewText = fs.existsSync(reviewPath) ? fs.readFileSync(reviewPath, 'utf8') : '';
      const allowCasesUpdate = Boolean(
        casesRelPath && reviewRequestsCasesUpdate(reviewText, casesRelPath),
      );
      const casesBeforeFix = casesRelPath && fs.existsSync(path.resolve(cwd, casesRelPath))
        ? fs.readFileSync(path.resolve(cwd, casesRelPath), 'utf8')
        : null;
      const auditInfoBeforeFix = state.steps[`audit_${round}`] || {};
      const prevFixStep = round > 1 ? state.steps[`fix_${round - 1}`] || null : null;
      const fixSessionPlan = shouldUseCompactFixSession({
        round,
        auditInfo: auditInfoBeforeFix,
        prevFixStep,
        inputBudget: config?.compactFixInputBudget,
      });
      const prevFixSessionId =
        round > 1 && !fixSessionPlan.compact
          ? state.sessions[`coderFix${round - 1}`] || null
          : null;
      if (fixSessionPlan.compact) {
        logger.info(
          `[${fixStep}] Using compact fresh fix session (${fixSessionPlan.reason}) to avoid context bloat.`,
        );
      }
      const fixPromptFlags = getPromptFlags();
      const { coderRes, retries, replans, protectedAiRestored } = await runCoderStageWithVerifyAndReplan({
        stageLabel: fixStep,
        sessionKey: `coderFix${round}`,
        fallbackSessionId: prevFixSessionId,
        forceFreshInitial: fixSessionPlan.compact,
        initialPrompt:
          round === 1
            ? PROMPTS.coderFixAudit1({
                casesFile: casesRelPath,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
                liveVerifyEnabled: fixPromptFlags.liveVerifyEnabled,
              })
            : PROMPTS.coderFixAudit2({
                round,
                casesFile: casesRelPath,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
                liveVerifyEnabled: fixPromptFlags.liveVerifyEnabled,
                compactSession: fixSessionPlan.compact,
              }),
        initialTitle: round === 1 ? 'Super-Orch fix-1' : round === 2 ? 'Super-Orch fix-2 (final)' : `Super-Orch fix-${round} (final)`,
        rollbackRef,
        canSafeRollback: Boolean(rollbackRef),
        protectedAiExtras: [`review-${round}.diff`],
        skipVerifyIfUnchanged: true,
        allowCasesUpdate,
      });
      if (allowCasesUpdate && casesRelPath) {
        const casesAbs = path.resolve(cwd, casesRelPath);
        const casesAfterFix = fs.existsSync(casesAbs) ? fs.readFileSync(casesAbs, 'utf8') : null;
        if (casesAfterFix !== casesBeforeFix) {
          const casesValidation = validateUpdatedCasesFile(cwd, config, getPlanText());
          if (!casesValidation.ok) {
            restoreCasesFileSnapshot(cwd, casesRelPath, casesBeforeFix);
            ensureReviewMetrics().protectedAiRestoredCount += 1;
            logger.warn(
              `[${fixStep}] Whitelisted cases-file update left ${casesRelPath} missing/invalid or reduced affected-surface coverage; restored pre-fix snapshot.`,
            );
          } else {
            const responseFile = getRuntimePath(cwd, `fix-${round}-response.md`);
            try {
              const existing = fs.existsSync(responseFile) ? fs.readFileSync(responseFile, 'utf8') : '';
              if (!/cases-updated/i.test(existing)) {
                fs.mkdirSync(path.dirname(responseFile), { recursive: true });
                fs.writeFileSync(
                  responseFile,
                  `${existing.trimEnd()}${existing.trim() ? '\n' : ''}- [cases-updated] ${casesRelPath} — updated per review finding\n`,
                  'utf8',
                );
              }
            } catch {
              // response recording is best-effort
            }
          }
        }
      }

      const auditInfo = state.steps[`audit_${round}`] || {};
      const requiredBlockingIds = Array.isArray(auditInfo.blockingIds) ? auditInfo.blockingIds : [];
      const responsePath = getRuntimePath(cwd, `fix-${round}-response.md`);
      const coverage =
        requiredBlockingIds.length > 0
          ? checkFixResponseCoverage(responsePath, requiredBlockingIds)
          : { exists: fs.existsSync(responsePath), missingIds: [], respondedIds: [] };
      if (coverage.missingIds.length > 0) {
        logger.warn(
          `[${fixStep}] ${coverage.exists ? `fix-${round}-response.md` : `Missing fix-${round}-response.md`} did not record status for blocking ID(s): ${coverage.missingIds.join(', ')}`,
        );
      }

      const nextCp = git.createCheckpoint(cwd, nextCheckpointLabel, {
        extraExcludes: getCasesExtraExcludes(),
      });
      if (nextCheckpointKey) state.checkpoints[nextCheckpointKey] = nextCp;
      try {
        const fixChangedFiles = typeof git.getChangedFiles === 'function'
          ? git.getChangedFiles(cwd, {
              fromRef: state.baseCommit,
              toRef: nextCp,
              diffExcludes: getDiffExcludes(getPlanText()),
            })
          : [];
        writeChangeManifest(cwd, {
          state,
          stage: fixStep,
          fromRef: state.baseCommit,
          toRef: nextCp,
          changedFiles: fixChangedFiles,
          diffFile: getRuntimePath(cwd, `review-${round}.diff`),
          verifyInfo: getVerifyInfo(),
          verifyOk: true,
        });
      } catch {
        // manifest generation is best-effort
      }
      recordStepResult(state, fixStep, {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
        checkpoint: nextCp,
        ...(fixSessionPlan.compact
          ? { compactSession: true, sessionStrategyReason: fixSessionPlan.reason }
          : {}),
        ...(coverage.missingIds.length > 0 ? { missingResponseIds: coverage.missingIds } : {}),
        ...(protectedAiRestored.length > 0 ? { protectedAiRestored } : {}),
      });
      saveState(cwd, state);
      return { skipped: false, missingResponseIds: coverage.missingIds, checkpoint: nextCp };
    };

  return {
    runAuditRound,
    runFixRound,
  };
}
