import path from 'node:path';
import { getRuntimePath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import { writeChangeManifest } from '../change-manifest.mjs';

export async function runStages3To6(ctx) {
  const {
    config,
    cwd,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getDiffExcludes,
    getLiveCasesResolution,
    getPlanText,
    getPromptFlags,
    git,
    isDone,
    logger,
    maxAuditRounds,
    opencode,
    resume,
    runAuditRound,
    runCoderStageWithVerifyAndReplan,
    runFixRound,
    setProgress,
    state,
    stageTag,
    verify,
  } = ctx;

    // Stage 3: Implement (DeepSeek) + Verify Circuit Breaker + Bounded Replan + CP0
    // =========================================================================
    if (!isDone('implement')) {
      setProgress('implement', `${stageTag(3)} DeepSeek 按 Locked Plan 实施编码`);
      const implementSteering = state.activeSteering && typeof state.activeSteering === 'object' ? state.activeSteering : null;
      const incrementalImplement = Boolean(
        implementSteering?.incrementalImplement && implementSteering?.deltaFile,
      );
      const implementRollbackRef = incrementalImplement
        ? implementSteering.steeringBaseCp || state.baseCommit
        : state.baseCommit;
      const implementCanRollback = incrementalImplement
        ? Boolean(implementSteering.steeringBaseCp) &&
          !(state.startedDirty && implementRollbackRef === state.baseCommit)
        : Boolean(state.baseCommit && !state.startedDirty);
      const { coderRes, retries, replans, protectedAiRestored } = await runCoderStageWithVerifyAndReplan({
        stageLabel: 'implement',
        sessionKey: 'coderImpl',
        initialPrompt: incrementalImplement
          ? PROMPTS.coderDeltaImplement({
              deltaFile: implementSteering.deltaFile,
              seq: implementSteering.seq,
              steeringBaseCp: implementSteering.steeringBaseCp,
              mergedReviewFile: implementSteering.mergedAuditReview || null,
              steeringNotes: state.steeringNotes,
              activeSteering: implementSteering,
            })
          : PROMPTS.coderImplement({
              steeringNotes: state.steeringNotes,
              activeSteering: implementSteering,
            }),
        initialTitle: incrementalImplement ? 'Super-Orch incremental implement' : 'Super-Orch implement',
        rollbackRef: implementRollbackRef,
        canSafeRollback: implementCanRollback,
      });
      const cp0 = git.createCheckpoint(cwd, 'checkpoint-0 after implement', {
        extraExcludes: getCasesExtraExcludes(),
      });
      state.checkpoints.cp0 = cp0;
      try {
        const implFiles = typeof git.getChangedFiles === 'function'
          ? git.getChangedFiles(cwd, {
              fromRef: state.baseCommit,
              toRef: cp0,
              diffExcludes: getDiffExcludes(getPlanText()),
            })
          : [];
        writeChangeManifest(cwd, {
          state,
          stage: 'implement',
          fromRef: state.baseCommit,
          toRef: cp0,
          changedFiles: implFiles,
          verifyInfo: typeof ctx.getVerifyInfo === 'function' ? ctx.getVerifyInfo() : null,
          verifyOk: true,
        });
      } catch {
        // manifest generation is best-effort
      }
      recordStepResult(state, 'implement', {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
        checkpoint: cp0,
        ...(incrementalImplement
          ? { incremental: true, deltaFile: implementSteering.deltaFile, steeringBaseCp: implementSteering.steeringBaseCp }
          : {}),
        ...(protectedAiRestored.length > 0 ? { protectedAiRestored } : {}),
      });
      saveState(cwd, state);
    }
    const implementBtw = await drainBtwQueue({
      justFinishedStep: 'implement',
      nextPlannedStep: 'self_review',
    });
    if (implementBtw.restart) return { restart: true };

    // =========================================================================
    // Stage 4: Objective Self-Review (Fresh DeepSeek Session) + Verify + CP1
    // =========================================================================
    if (!isDone('self_review')) {
      setProgress('self_review', `${stageTag(4)} DeepSeek 新会话独立自审与修复`, { icon: '🔍' });
      const selfDiffPath = getRuntimePath(cwd, 'self.diff');
      git.writeDiffFile(cwd, {
        fromRef: state.baseCommit,
        toRef: null,
        outPath: selfDiffPath,
        maxChars: config.maxDiffChars,
        diffExcludes: getDiffExcludes(getPlanText()),
      });

      const selfRollbackRef = state.checkpoints.cp0 || state.baseCommit;
      const canRollbackSelf = Boolean(state.checkpoints.cp0);

      // Intentionally pass forceFreshInitial: true so self-review runs in a clean fresh session.
      // Uses its own session key so verify-fix / replan resume the fresh self-review session,
      // not the earlier implementation session.
      const selfCasesInfo = getLiveCasesResolution(getPlanText());
      const selfCasesRel =
        selfCasesInfo.info.casesFileRelPath || selfCasesInfo.casesFile?.relPath || null;
      const { coderRes, retries, replans, changedFiles, verifySkipped, protectedAiRestored } =
        await runCoderStageWithVerifyAndReplan({
          stageLabel: 'self_review',
          sessionKey: 'coderSelfReview',
          initialPrompt: PROMPTS.coderSelfReviewFresh({
            casesFile: selfCasesRel,
            prdEnabled: state.prdEnabled,
            steeringNotes: state.steeringNotes,
            activeSteering: state.activeSteering,
            ...getPromptFlags(),
          }),
          initialTitle: 'Super-Orch self-review (fresh)',
          forceFreshInitial: true,
          rollbackRef: selfRollbackRef,
          canSafeRollback: canRollbackSelf,
          protectedAiExtras: ['self.diff'],
          skipVerifyIfUnchanged: Boolean(
            state.checkpoints.cp0 && !state.activeSteering?.forceVerifyOnSelfReview,
          ),
        });

      const rm = ensureReviewMetrics();
      if (typeof changedFiles === 'boolean') rm.selfReviewChangedFiles = changedFiles;
      rm.selfReviewVerifySkipped = Boolean(verifySkipped && changedFiles === false);

      const cp1 =
        verifySkipped && changedFiles === false && state.checkpoints.cp0
          ? state.checkpoints.cp0
          : git.createCheckpoint(cwd, 'checkpoint-1 after self-review', {
              extraExcludes: getCasesExtraExcludes(),
            });
      state.checkpoints.cp1 = cp1;
      try {
        const selfFiles = typeof git.getChangedFiles === 'function'
          ? git.getChangedFiles(cwd, {
              fromRef: state.baseCommit,
              toRef: cp1,
              diffExcludes: getDiffExcludes(getPlanText()),
            })
          : [];
        writeChangeManifest(cwd, {
          state,
          stage: 'self_review',
          fromRef: state.baseCommit,
          toRef: cp1,
          changedFiles: selfFiles,
          diffFile: selfDiffPath,
          verifyInfo: typeof ctx.getVerifyInfo === 'function' ? ctx.getVerifyInfo() : null,
          verifyOk: true,
        });
      } catch {
        // manifest generation is best-effort
      }
      recordStepResult(state, 'self_review', {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
        ...(typeof changedFiles === 'boolean' ? { changedFiles } : {}),
        ...(verifySkipped && changedFiles === false ? { verifySkipped: true } : {}),
        checkpoint: cp1,
        ...(protectedAiRestored.length > 0 ? { protectedAiRestored } : {}),
      });
      if (state.activeSteering?.forceVerifyOnSelfReview) {
        delete state.activeSteering.forceVerifyOnSelfReview;
        state.activeSteering.forceVerifyClearedAt = new Date().toISOString();
      }
      saveState(cwd, state);
    }
    const selfReviewBtw = await drainBtwQueue({
      justFinishedStep: 'self_review',
      nextPlannedStep: 'audit_1',
    });
    if (selfReviewBtw.restart) return { restart: true };

    // =========================================================================
    // Stage 5: Audit 1 (Neo) + Fix 1 (DeepSeek) + Verify + CP2
    // =========================================================================
    if (!isDone('audit_1')) {
      setProgress('audit_1', `${stageTag(5)} Neo 深度审计 #1`, { icon: '🔍' });
      await runAuditRound({
        round: 1,
        fromRef: state.baseCommit,
        toRef: state.checkpoints.cp1,
        checkpointKey: 'cp1',
        isFinalRound: maxAuditRounds === 1,
      });
    }
    const audit1Btw = await drainBtwQueue({
      justFinishedStep: 'audit_1',
      nextPlannedStep: 'fix_1',
    });
    if (audit1Btw.restart) return { restart: true };

    if (!isDone('fix_1')) {
      const audit1Info = state.steps.audit_1 || {};
      const hasAudit1ActionItems =
        state.audit1HasActionItems == null
          ? Number(audit1Info.actionItemsCount || 0) > 0 ||
            Number(audit1Info.blockingCount || 0) > 0 ||
            audit1Info.verdict === 'RE_REVIEW'
          : state.audit1HasActionItems;
      await runFixRound({
        round: 1,
        rollbackRef: state.checkpoints.cp1,
        nextCheckpointKey: 'cp2',
        nextCheckpointLabel: 'checkpoint-2 after audit-1 fixes',
        hasActionItems: hasAudit1ActionItems,
      });
    }
    const fix1Btw = await drainBtwQueue({
      justFinishedStep: 'fix_1',
      nextPlannedStep: 'audit_2',
    });
    if (fix1Btw.restart) return { restart: true };

    // =========================================================================
    // Stage 6: Conditional Audit 2 (+ optional Audit 3 when maxAuditRounds >= 3)
    // =========================================================================
    const stageHasReplan = (stageName) =>
      Number(state.steps[stageName]?.replans || 0) > 0 ||
      (Array.isArray(state.replans) && state.replans.some((r) => r?.stage === stageName));
    const fix1Replanned = stageHasReplan('fix_1');
    const shouldRunAudit2 =
      maxAuditRounds >= 2 &&
      (config.forceAudit2 || state.audit1Verdict === 'RE_REVIEW' || fix1Replanned);

    if (!isDone('audit_2')) {
      if (!shouldRunAudit2) {
        const reason = maxAuditRounds < 2 ? 'max_audit_rounds_1' : 'audit1_approved';
        logger.ok(
          maxAuditRounds < 2
            ? 'maxAuditRounds=1 — skipping Audit 2'
            : `Audit 1 verdict is ${state.audit1Verdict} — skipping Audit 2`,
        );
        recordStepResult(state, 'audit_2', { skipped: true, reason });
        saveState(cwd, state);
      } else {
        setProgress('audit_2', `${stageTag(6)} Neo 增量终审 #2`, { icon: '🔍' });
        const hasIncrementalRefs =
          state.checkpoints.cp1 &&
          state.checkpoints.cp2 &&
          state.checkpoints.cp1 !== state.checkpoints.cp2;
        const diffNote = hasIncrementalRefs
          ? `Incremental diff of fix_1 checkpoint (cp1..cp2) since Audit 1.${fix1Replanned ? ' (fix_1 triggered replan — verify revised Locked Plan.)' : ''}`
          : 'Full diff since base commit..cp2 because fix_1 produced no new checkpoint (NOT a small incremental diff).';
        if (!hasIncrementalRefs) {
          logger.info('Audit 2 is using a full diff (baseCommit..cp2) because cp1 === cp2.');
        }
        await runAuditRound({
          round: 2,
          fromRef: hasIncrementalRefs ? state.checkpoints.cp1 : state.baseCommit,
          toRef: state.checkpoints.cp2,
          diffNote,
          checkpointKey: 'cp2',
          missingResponseIds: state.steps.fix_1?.missingResponseIds || [],
          isFinalRound: maxAuditRounds < 3,
        });
      }
    }
    const audit2Btw = await drainBtwQueue({
      justFinishedStep: 'audit_2',
      nextPlannedStep: 'fix_2',
    });
    if (audit2Btw.restart) return { restart: true };

    if (!isDone('fix_2')) {
      const audit2Info = state.steps.audit_2 || {};
      const audit2Verdict = audit2Info.verdict || state.audit2Verdict;
      const needFix2 =
        !audit2Info.skipped &&
        (Number(audit2Info.actionItemsCount || 0) > 0 ||
          Number(audit2Info.blockingCount || 0) > 0 ||
          audit2Verdict === 'RE_REVIEW');
      await runFixRound({
        round: 2,
        rollbackRef: state.checkpoints.cp2,
        nextCheckpointKey: 'cp3',
        nextCheckpointLabel: 'checkpoint-3 after audit-2 final fixes',
        hasActionItems: needFix2,
      });
    }
    const fix2Btw = await drainBtwQueue({
      justFinishedStep: 'fix_2',
      nextPlannedStep: 'audit_3',
    });
    if (fix2Btw.restart) return { restart: true };

    // Optional Audit 3 + Fix 3 when maxAuditRounds >= 3 and blocking issues or fix_2 replan remain.
    const audit2InfoForR3 = state.steps.audit_2 || {};
    const fix2Replanned = stageHasReplan('fix_2');
    const shouldRunAudit3 =
      maxAuditRounds >= 3 &&
      !audit2InfoForR3.skipped &&
      (Number(audit2InfoForR3.blockingCount || 0) > 0 || fix2Replanned);

    if (shouldRunAudit3) {
      if (!isDone('audit_3')) {
        setProgress('audit_3', `${stageTag(6)} Neo 增量终审 #3`, { icon: '🔍' });
        const hasInc3 =
          state.checkpoints.cp2 &&
          state.checkpoints.cp3 &&
          state.checkpoints.cp2 !== state.checkpoints.cp3;
        const diffNote3 = hasInc3
          ? 'Incremental diff of fix_2 checkpoint (cp2..cp3) since Audit 2.'
          : 'Full diff since base commit..cp3 because fix_2 produced no new checkpoint (NOT a small incremental diff).';
        await runAuditRound({
          round: 3,
          fromRef: hasInc3 ? state.checkpoints.cp2 : state.baseCommit,
          toRef: state.checkpoints.cp3,
          diffNote: diffNote3,
          checkpointKey: 'cp3',
          missingResponseIds: state.steps.fix_2?.missingResponseIds || [],
          isFinalRound: true,
        });
      }
      const audit3Btw = await drainBtwQueue({
        justFinishedStep: 'audit_3',
        nextPlannedStep: 'fix_3',
      });
      if (audit3Btw.restart) return { restart: true };

      if (!isDone('fix_3')) {
        const audit3Info = state.steps.audit_3 || {};
        const needFix3 =
          !audit3Info.skipped &&
          (Number(audit3Info.actionItemsCount || 0) > 0 ||
            Number(audit3Info.blockingCount || 0) > 0 ||
            audit3Info.verdict === 'RE_REVIEW');
        await runFixRound({
          round: 3,
          rollbackRef: state.checkpoints.cp3,
          nextCheckpointKey: 'cp4',
          nextCheckpointLabel: 'checkpoint-4 after audit-3 final fixes',
          hasActionItems: needFix3,
        });
      }
      const fix3Btw = await drainBtwQueue({
        justFinishedStep: 'fix_3',
        nextPlannedStep: 'live_verify',
      });
      if (fix3Btw.restart) return { restart: true };
    }

    const auditStageBtw = await drainBtwQueue({
      justFinishedStep: isDone('fix_3')
        ? 'fix_3'
        : isDone('audit_3')
          ? 'audit_3'
          : isDone('fix_2')
            ? 'fix_2'
            : isDone('audit_2')
              ? 'audit_2'
              : null,
      nextPlannedStep: 'live_verify',
    });
    if (auditStageBtw.restart) return { restart: true };

    // Track final audit verdict & unresolved warning before Finalize / Strict Audit gate.
    const executedAuditRounds = [1, 2, 3]
      .map((round) => ({ round, info: state.steps[`audit_${round}`], fixInfo: state.steps[`fix_${round}`] }))
      .filter((entry) => entry.info && !entry.info.skipped);
    const lastAuditEntry = executedAuditRounds.at(-1) || null;
    const lastAuditVerdict = lastAuditEntry
      ? lastAuditEntry.info.verdict ||
        (lastAuditEntry.round === 2 ? state.audit2Verdict : lastAuditEntry.round === 1 ? state.audit1Verdict : state.finalAuditVerdict)
      : state.audit2Verdict || state.audit1Verdict || null;
    const lastAuditBlocking = Number(lastAuditEntry?.info?.blockingCount ?? state.finalAuditBlockingCount ?? 0);
    const lastAuditActionItems = Number(lastAuditEntry?.info?.actionItemsCount ?? 0);
    const lastFixAttempted = Boolean(lastAuditEntry?.fixInfo && !lastAuditEntry.fixInfo.skipped);

    state.finalAuditVerdict = lastAuditVerdict;
    state.finalAuditBlockingCount = lastAuditBlocking;
    if (lastAuditEntry && lastAuditVerdict === 'RE_REVIEW') {
      state.reviewUnresolvedWarning = {
        stage: `audit_${lastAuditEntry.round}`,
        stageLabel: `Audit ${lastAuditEntry.round}`,
        verdict: 'RE_REVIEW',
        blockingCount: lastAuditBlocking,
        actionItemsCount: lastAuditActionItems,
        summary: lastAuditEntry.info.summary || state.reviewUnresolvedWarning?.summary || null,
        fixAttempted: lastFixAttempted,
        at: state.reviewUnresolvedWarning?.at || new Date().toISOString(),
      };
    } else {
      state.reviewUnresolvedWarning = null;
    }

    // Optional strict-audit gate: refuse to mark completed when final audit still has blocking > 0 without re-audit.
    if (config.strictAudit && lastAuditEntry && lastAuditBlocking > 0 && lastFixAttempted) {
      state.auditNeedsHuman = {
        stage: `audit_${lastAuditEntry.round}`,
        kind: 'strict_audit_gate',
        round: lastAuditEntry.round,
        verdict: lastAuditVerdict,
        blockingCount: lastAuditBlocking,
        actionItemsCount: lastAuditActionItems,
        summary: `Strict audit gate: Audit ${lastAuditEntry.round} still reported ${lastAuditBlocking} blocking issue(s) after final fix (not re-audited).`,
        at: new Date().toISOString(),
      };
      saveState(cwd, state);
      const err = new Error(
        `Strict audit gate blocked completion: Audit ${lastAuditEntry.round} still reported ${lastAuditBlocking} blocking issue(s) after final fix (not re-audited). Inspect .super-orch/runtime/review-${lastAuditEntry.round}.md and .super-orch/runtime/fix-${lastAuditEntry.round}-response.md.`,
      );
      err.needsHuman = true;
      err.retryable = false;
      throw err;
    }

  return { restart: false };
}
