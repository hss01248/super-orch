import fs from 'node:fs';
import path from 'node:path';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  AUDIT_VERDICT_SCHEMA,
  LIVE_TRIAGE_SCHEMA,
  PROMPTS,
} from '../../prompts.mjs';
import {
  acquireResourceLocks,
  enforceLiveCasesOnlyEdit,
  evaluateLiveInputReadiness,
  evaluateLiveVerifyCoverage,
  parseLiveVerifyResult,
  probeLiveVerifyEnvironment,
  releaseResourceLocks,
  resolveResourceLockKeys,
  waitForHumanAction,
} from '../../live-verify.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  computeLiveVerifyMetrics,
} from '../../stats.mjs';
import {
  detectBlockerEscalation,
  extractBalancedJsonObjects,
} from '../../pipeline/plan-utils.mjs';
import {
  restoreCasesFileSnapshot,
  restoreProtectedAiFiles,
  reviewRequestsCasesUpdate,
  snapshotProtectedAiFiles,
  validateUpdatedCasesFile,
} from '../../pipeline/guards.mjs';
import {
  buildPreAuditContext,
  parseAuditVerdict,
  reconcileAuditReviewFile,
} from '../../pipeline/audit-utils.mjs';

export async function runStage7Live(ctx) {
  const {
    agy,
    callAgy,
    callOpencode,
    clearStaleLiveVerifyBlocker,
    config,
    getCurrentRedactionValues,
    cwd,
    deps,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getDiffExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getLocalLiveExcludes,
    getPlanText,
    getProtectedRollbackExcludes,
    getStage7LiveEnvContext,
    getVerifyInfo,
    git,
    inspectPlan,
    isDone,
    logger,
    mode,
    normalizeStage7HumanRecord,
    notifyStage7HumanOnce,
    opencode,
    orca,
    pauseLiveVerifyHuman,
    planPath,
    recordCall,
    redactWithCurrentSecrets,
    refreshLiveVerifyState,
    resume,
    setProgress,
    stage7ReportPath,
    stageTag,
    state,
    syncOrcaBadge,
    verify,
  } = ctx;

    // Stage 7: Real-environment Live Verify (4-layer drivers) + live_fix +
    // lightweight live_triage + conditional post-live incremental audit
    // =========================================================================
    const stage7PlanInfo = inspectPlan(getPlanText());
    ctx.stage7PlanInfo = stage7PlanInfo;
    if (stage7PlanInfo.enabled) refreshLiveVerifyState(stage7PlanInfo);

    const runLiveCoderStageWithVerify = async ({
      stageLabel,
      logicalStep = stageLabel,
      sessionKey,
      initialPrompt,
      initialTitle,
      forceFreshInitial = true,
      protectedExtras = [],
      allowCasesUpdate = false,
      injectLiveInputs = false,
    }) => {
      const restoredNames = [];
      const casesProtection = allowCasesUpdate ? [] : getLiveCasesProtectionEntries();
      const callCoder = async (opts) => {
        const snapshot = snapshotProtectedAiFiles(cwd, [
          'e2e-report.md',
          'review-post-live.md',
          'review-post-live.diff',
          ...(state.prdEnabled ? ['prd.md'] : []),
          ...casesProtection,
          ...protectedExtras,
          ...getLiveAssetsProtectionEntries(),
        ]);
        const callOpts = { ...opts };
        if (injectLiveInputs) {
          const liveEnvCtx = getStage7LiveEnvContext();
          callOpts.extraEnv = liveEnvCtx.extraEnv;
          callOpts.redactValues = liveEnvCtx.redactValues;
        }
        const res = await callOpencode(callOpts);
        const restored = restoreProtectedAiFiles(cwd, snapshot, {
          logger,
          stageLabel: opts.stageLabel,
        });
        if (restored.length > 0) {
          ensureReviewMetrics().protectedAiRestoredCount += restored.length;
        }
        for (const name of restored) {
          if (!restoredNames.includes(name)) restoredNames.push(name);
        }
        return res;
      };

      if (forceFreshInitial) {
        state.sessions[sessionKey] = null;
        saveState(cwd, state);
      }
      let lastRes = await callCoder({
        stageLabel,
        logicalStep,
        sessionKey,
        prompt: initialPrompt,
        initialSessionId: forceFreshInitial ? null : state.sessions[sessionKey] || null,
        title: initialTitle,
      });
      let totalVerifyRetries = 0;
      const verifyInfo = getVerifyInfo();
      const firstBlocker = detectBlockerEscalation(cwd, lastRes.text);
      if (firstBlocker.triggered) {
        return {
          coderRes: lastRes,
          verifyInfo,
          retries: 0,
          verifySkipped: false,
          verifyFailed: false,
          failedCommand: null,
          blocker: firstBlocker,
          protectedAiRestored: restoredNames,
        };
      }
      if (!verifyInfo.commands || verifyInfo.commands.length === 0) {
        logger.info(
          `[${stageLabel}] No verify commands configured/detected (${verifyInfo.source}); skipping verify.`,
        );
        return {
          coderRes: lastRes,
          verifyInfo,
          retries: 0,
          verifySkipped: true,
          verifyFailed: false,
          failedCommand: null,
          blocker: { triggered: false, reason: null },
          protectedAiRestored: restoredNames,
        };
      }
      for (let attempt = 0; attempt <= config.maxVerifyRetries; attempt += 1) {
        const verifyStartedAt = Date.now();
        const res = await verify(cwd, verifyInfo.commands, {
          timeoutMs: config.verifyTimeoutMs,
          logger,
        });
        const verifyDurationSec = Number.isFinite(res?.durationSec)
          ? res.durationSec
          : (Date.now() - verifyStartedAt) / 1000;
        recordCall({
          step: logicalStep,
          stage: `${stageLabel}_verify`,
          runner: 'verify',
          model: 'local-verify',
          kind: 'verify',
          durationSec: verifyDurationSec,
          usage: null,
          ok: Boolean(res?.ok),
        });
        if (res.ok) {
          logger.ok(`Verify passed (${verifyInfo.commands.join(' && ')})`);
          return {
            coderRes: lastRes,
            verifyInfo,
            retries: totalVerifyRetries,
            verifySkipped: false,
            verifyFailed: false,
            failedCommand: null,
            blocker: { triggered: false, reason: null },
            protectedAiRestored: restoredNames,
          };
        }
        logger.warn(
          `Verify failed on "${res.failedCommand}" (exit ${res.exitCode}) [attempt ${attempt}/${config.maxVerifyRetries}]`,
        );
        if (attempt >= config.maxVerifyRetries) {
          return {
            coderRes: lastRes,
            verifyInfo,
            retries: totalVerifyRetries,
            verifySkipped: false,
            verifyFailed: true,
            failedCommand: res.failedCommand || null,
            escalationReason: `verify_failed:${res.failedCommand} (exit ${res.exitCode})`,
            blocker: { triggered: false, reason: null },
            protectedAiRestored: restoredNames,
          };
        }
        totalVerifyRetries += 1;
        syncOrcaBadge({
          icon: '⚠️',
          tag: `修验 ${attempt + 1}/${config.maxVerifyRetries}`,
          comment: `Super-Orch ⚠️ 校验失败，DeepSeek 自动修复 (${attempt + 1}/${config.maxVerifyRetries})`,
          workspaceStatus: 'in-progress',
        });
        const fixRes = await callCoder({
          stageLabel: `${stageLabel}_verify_fix_${attempt + 1}`,
          logicalStep,
          sessionKey,
          prompt: PROMPTS.coderFixVerify(attempt + 1, config.maxVerifyRetries, stageLabel, {
            steeringNotes: state.steeringNotes,
            activeSteering: state.activeSteering,
          }),
          initialSessionId: state.sessions[sessionKey] || null,
          title: `Super-Orch verify-fix (${stageLabel} #${attempt + 1})`,
        });
        lastRes = fixRes;
        const midBlocker = detectBlockerEscalation(cwd, fixRes.text);
        if (midBlocker.triggered) {
          return {
            coderRes: fixRes,
            verifyInfo,
            retries: totalVerifyRetries,
            verifySkipped: false,
            verifyFailed: false,
            failedCommand: res.failedCommand || null,
            blocker: midBlocker,
            protectedAiRestored: restoredNames,
          };
        }
      }
      return {
        coderRes: lastRes,
        verifyInfo,
        retries: totalVerifyRetries,
        verifySkipped: false,
        verifyFailed: true,
        failedCommand: null,
        escalationReason: 'verify_exhausted',
        blocker: { triggered: false, reason: null },
        protectedAiRestored: restoredNames,
      };
    };

    if (!isDone('live_verify')) {
      if (config.liveVerify === false || !stage7PlanInfo.enabled) {
        const skipReason = stage7PlanInfo.enabled ? 'config_disabled' : 'none';
        state.liveVerifyStatus = 'skipped';
        state.liveVerifyNeedsHuman = null;
        state.liveVerifyGateApproved = false;
        state.liveVerifyProgress = {
          ...state.liveVerifyProgress,
          phase: 'done',
        };
        recordStepResult(state, 'live_verify', { skipped: true, reason: skipReason });
        state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
        saveState(cwd, state);
        logger.info(`[Stage 7] Live Verify skipped (reason=${skipReason})`);
      } else {
        clearStaleLiveVerifyBlocker();
        const progress = state.liveVerifyProgress;
        progress.phase = ['verify', 'audit_post_live', 'fix_post_live', 'final_verify', 'done'].includes(
          progress.phase,
        )
          ? progress.phase
          : 'verify';
        if (!progress.latestLiveCp) {
          progress.latestLiveCp = state.checkpoints.cp6 || state.checkpoints.cp5 || null;
        }
        progress.passedCases = Array.isArray(progress.passedCases) ? progress.passedCases : [];
        progress.pendingCases = Array.isArray(progress.pendingCases) ? progress.pendingCases : [];
        progress.failedCases = Array.isArray(progress.failedCases) ? progress.failedCases : [];
        progress.driversUsed = Array.isArray(progress.driversUsed) ? progress.driversUsed : [];
        progress.attempts = Number.isFinite(Number(progress.attempts)) ? Number(progress.attempts) : 0;
        progress.fixRoundsRun = Number.isFinite(Number(progress.fixRoundsRun))
          ? Number(progress.fixRoundsRun)
          : 0;
        progress.totalFixRoundsRun = Number.isFinite(Number(progress.totalFixRoundsRun))
          ? Number(progress.totalFixRoundsRun)
          : 0;
        progress.triageCount = Number.isFinite(Number(progress.triageCount))
          ? Number(progress.triageCount)
          : 0;
        if (!progress.preLiveCp) {
          progress.preLiveCp =
            state.checkpoints.cp4 ||
            state.checkpoints.cp3 ||
            state.checkpoints.cp2 ||
            state.checkpoints.cp1 ||
            state.checkpoints.cp0 ||
            state.baseCommit ||
            null;
          saveState(cwd, state);
        }

        const maxLiveFixRounds = Math.max(
          0,
          Math.min(3, Math.trunc(Number(config.maxLiveFixRounds ?? 3))),
        );
        const fingerprint = () =>
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        const fingerprintChanged = (before, after) => Boolean(before && after && before !== after);
        const markLiveStageCodeChanged = (changed) => {
          if (!changed) return;
          progress.liveFixMadeChanges = true;
          progress.passedCases = [];
          progress.driversUsed = [];
          if (progress.phase === 'final_verify') progress.phase = 'verify';
        };
        const mergeCaseLists = (...lists) => {
          const merged = new Map();
          for (const list of lists) {
            for (const raw of Array.isArray(list) ? list : []) {
              const id = String(raw ?? '').trim();
              if (!id) continue;
              const upper = id.toUpperCase();
              if (!merged.has(upper)) merged.set(upper, id);
            }
          }
          return [...merged.values()];
        };
        const effectiveDriversFor = (info, fallback) => {
          const drivers = Array.isArray(info.drivers) ? [...info.drivers] : [];
          if (!fallback) return drivers;
          const mapped = drivers.map((d) => (d === 'orca-computer' ? 'deskdive' : d));
          if (!mapped.includes('deskdive')) mapped.push('deskdive');
          return [...new Set(mapped)];
        };

        setProgress('live_verify', `${stageTag(7)} DeepSeek 真实环境 E2E 验收 (live_verify)`);

        while (true) {
          const planTextNow = getPlanText();
          const planInfo = inspectPlan(planTextNow);
          refreshLiveVerifyState(planInfo);
          if (!planInfo.enabled) {
            state.liveVerifyStatus = 'skipped';
            progress.phase = 'done';
            recordStepResult(state, 'live_verify', { skipped: true, reason: 'none' });
            state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            saveState(cwd, state);
            break;
          }

          if (progress.phase === 'done') {
            state.liveVerifyStatus = 'passed';
            state.liveVerifyNeedsHuman = null;
            progress.phase = 'done';
            const lvMetrics = computeLiveVerifyMetrics(state);
            recordStepResult(state, 'live_verify', {
              runner: 'opencode',
              status: 'PASS',
              verdict: 'PASS',
              lastStatus: 'PASS',
              attempts: lvMetrics.attemptCount,
              driversUsed: lvMetrics.driversUsed,
              passedCount: lvMetrics.passedCaseCount,
              failedCount: lvMetrics.failedCaseCount,
              pendingCount: lvMetrics.pendingCaseCount,
              passedCases: lvMetrics.passedCases,
              failedCases: lvMetrics.failedCases,
              pendingCases: lvMetrics.pendingCases,
              fixRounds: lvMetrics.totalFixRoundsRun,
              triageCount: lvMetrics.triageCount,
              liveFixMadeChanges: lvMetrics.liveFixMadeChanges,
              postLiveAuditVerdict: lvMetrics.postLiveAuditVerdict,
              durationSec: lvMetrics.durationSec,
            });
            state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            state.liveVerifyGateApproved = false;
            saveState(cwd, state);
            logger.ok('[Stage 7] Live Verify 完成并闭环');
            break;
          }

          if (progress.phase === 'audit_post_live') {
            const preLiveCp = progress.preLiveCp;
            const latestLiveCp =
              progress.latestLiveCp || state.checkpoints.cp6 || state.checkpoints.cp5 || null;
            const hasRefDiff = Boolean(preLiveCp && latestLiveCp && preLiveCp !== latestLiveCp);
            const hasWorktreeChanges = Boolean(
              typeof git.hasWorkingChanges === 'function' &&
                git.hasWorkingChanges(cwd, { extraExcludes: getCasesExtraExcludes() }),
            );
            if (
              !progress.liveFixMadeChanges ||
              config.postLiveAudit === false ||
              (!hasRefDiff && !hasWorktreeChanges && preLiveCp)
            ) {
              logger.info(
                '[audit_post_live] No business code changes since preLiveCp or postLiveAudit disabled — skipping incremental audit.',
              );
              progress.phase = 'done';
              saveState(cwd, state);
              continue;
            }

            logger.step(`${stageTag(7)} Neo 增量审计 live_fix 改动 (audit_post_live)`);
            let fromRef = preLiveCp;
            let toRef = latestLiveCp && preLiveCp !== latestLiveCp ? latestLiveCp : null;
            let humanEditNote = null;
            const resumedFromGate = state.liveVerifyNeedsHuman?.kind === 'post_live_strict_audit_gate';
            let humanCp = null;
            if (hasWorktreeChanges) {
              humanCp =
                typeof git.createCheckpoint === 'function'
                  ? git.createCheckpoint(
                      cwd,
                      resumedFromGate
                        ? 'checkpoint-human before audit_post_live resume'
                        : 'checkpoint-human before audit_post_live',
                      { extraExcludes: getCasesExtraExcludes() },
                    )
                  : null;
              if (humanCp) {
                if (resumedFromGate) state.checkpoints.cp5 = humanCp;
                progress.latestLiveCp = humanCp;
                toRef = humanCp;
                humanEditNote = resumedFromGate
                  ? `Includes human edits made after post_live_strict_audit_gate pause (checkpoint ${humanCp.slice(0, 8)}).`
                  : `Includes uncommitted working-tree edits made during Stage 7 (checkpoint ${humanCp.slice(0, 8)}).`;
                logger.info(
                  `[audit_post_live] Captured working-tree edits into checkpoint ${humanCp.slice(0, 8)} before resuming audit.`,
                );
              } else {
                toRef = null;
                humanEditNote = resumedFromGate
                  ? 'Includes uncommitted human edits made after post_live_strict_audit_gate pause.'
                  : 'Includes uncommitted working-tree edits made during Stage 7.';
              }
            }
            if (resumedFromGate) {
              state.liveVerifyNeedsHuman = null;
            }
            if (humanCp || resumedFromGate) {
              saveState(cwd, state);
            }
            if (!fromRef) fromRef = state.baseCommit || null;
            const diffPath = path.join(cwd, '.ai', 'review-post-live.diff');
            const reviewPath = path.join(cwd, '.ai', 'review-post-live.md');
            const postLiveDiffExcludes = getDiffExcludes(planTextNow);
            const changedFiles =
              typeof git.getChangedFiles === 'function'
                ? git.getChangedFiles(cwd, {
                    fromRef,
                    toRef,
                    diffExcludes: postLiveDiffExcludes,
                  })
                : [];
            const preAuditLines = buildPreAuditContext({
              cwd,
              state,
              fromRef,
              toRef,
              verifyInfo: getVerifyInfo(),
              diffExcludes: postLiveDiffExcludes,
              changedFiles,
              humanEditNote,
              selfReviewExists: false,
              config,
            });
            preAuditLines.push(
              `Live verify status: PASS (attempts=${progress.attempts}, passedCases=${progress.passedCases.join(', ') || 'n/a'}, fixRounds=${progress.totalFixRoundsRun})`,
            );
            preAuditLines.push(
              'Live verify report present: `.ai/e2e-report.md` — inspect sanitized acceptance evidence and `.ai/live-fix-response.md` if present',
            );
            const diffResult = git.writeDiffFile(cwd, {
              fromRef,
              toRef,
              outPath: diffPath,
              maxChars: config.maxDiffChars,
              note: `Incremental diff after live_fix (${String(preLiveCp || state.baseCommit || 'base').slice(0, 12)}..${String(toRef || 'working-tree').slice(0, 12)}).`,
              diffExcludes: postLiveDiffExcludes,
              extraContextLines: preAuditLines,
            });
            if (diffResult?.truncated) {
              ensureReviewMetrics().diffTruncatedCount += 1;
              logger.warn('[audit_post_live] Diff truncated with file-level prioritization.');
            }
            if (fs.existsSync(reviewPath)) {
              try {
                fs.unlinkSync(reviewPath);
              } catch {
                // ignore cleanup failure
              }
            }
            const postLiveCasesRes = getLiveCasesResolution(planTextNow);
            const postLiveCasesRel =
              postLiveCasesRes.info.casesFileRelPath || postLiveCasesRes.casesFile?.relPath || null;
            const postLiveRollbackExtraExcludes = getProtectedRollbackExcludes(planTextNow);
            const auditProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
              'e2e-report.md',
              'live-fix-response.md',
              'review-post-live.diff',
              ...(state.prdEnabled ? ['prd.md'] : []),
              ...getLiveCasesProtectionEntries(),
              ...getLiveAssetsProtectionEntries(),
            ]);
            const beforeAuditFp = fingerprint();
            const auditRes = await callAgy({
              stageLabel: 'audit_post_live',
              logicalStep: 'audit_post_live',
              prompt: PROMPTS.neoAuditPostLive({
                preLiveCp,
                cp5: toRef || null,
                diffPath: '.ai/review-post-live.diff',
                casesFile: postLiveCasesRel,
                prdEnabled: state.prdEnabled,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              }),
              schemaName: 'audit-post-live-verdict',
              schemaObj: AUDIT_VERDICT_SCHEMA,
            });
            const afterAuditFp = fingerprint();
            const restoredAudit = restoreProtectedAiFiles(cwd, auditProtectedSnapshot, {
              logger,
              stageLabel: 'audit_post_live',
            });
            if (restoredAudit.length > 0) {
              ensureReviewMetrics().protectedAiRestoredCount += restoredAudit.length;
            }
            if (fingerprintChanged(beforeAuditFp, afterAuditFp)) {
              ensureReviewMetrics().sourceGuardTriggered += 1;
              saveState(cwd, state);
              let restored = false;
              const rollbackTarget = progress.latestLiveCp || preLiveCp || state.baseCommit;
              if (rollbackTarget && typeof git.rollbackWorkingTreeTo === 'function') {
                try {
                  restored = git.rollbackWorkingTreeTo(cwd, rollbackTarget, {
                    extraExcludes: postLiveRollbackExtraExcludes,
                  });
                } catch {
                  restored = false;
                }
              }
              throw createTypedError(
                `Neo modified repository files outside .ai/ during audit_post_live; refusing to continue.${
                  restored
                    ? ` Restored workspace to checkpoint ${String(rollbackTarget).slice(0, 8)}.`
                    : ' Inspect `git status`, restore source files, and run `super-orch --resume`.'
                }`,
                { kind: 'non_retryable', retryable: false },
              );
            }
            const audit = parseAuditVerdict(auditRes, { reviewPath });
            for (const warning of audit.warnings) logger.warn(`[audit_post_live] ${warning}`);
            const reconciliation = reconcileAuditReviewFile(reviewPath, audit, {
              title: 'Post-Live Audit',
              fallbackText: auditRes.text,
              logger,
              stageLabel: 'audit_post_live',
            });
            logger.ok(
              `Audit post-live verdict: ${audit.verdict} (blocking=${audit.blockingCount}, actionItems=${audit.actionItemsCount})`,
            );
            if (audit.summary) logger.info(`  [Neo audit-post-live] ${audit.summary}`);
            for (const issue of audit.keyIssues.slice(0, 4)) {
              logger.info(`  [Neo issue] - ${issue}`);
            }
            if (audit.needsHuman) {
              pauseLiveVerifyHuman({
                kind: 'post_live_strict_audit_gate',
                tag: '人工确认',
                humanAction:
                  audit.summary ||
                  '请查看 .ai/review-post-live.md 完成人工决策后运行 super-orch --resume',
                blockedReason: `audit_post_live_needs_human:${audit.verdict}`,
                reason: 'needs_human',
                summary: audit.summary || null,
                extra: {
                  verdict: audit.verdict,
                  blockingCount: audit.blockingCount,
                  blockingIds: audit.blockingIds || [],
                },
              });
            }
            recordStepResult(state, 'audit_post_live', {
              runner: 'agy',
              durationSec: auditRes.durationSec,
              usage: auditRes.usage,
              conversationId: auditRes.conversationId,
              verdict: audit.verdict,
              verdictSource: audit.verdictSource,
              blockingCount: audit.blockingCount,
              actionItemsCount: audit.actionItemsCount,
              ...(audit.blockingIds?.length > 0 ? { blockingIds: audit.blockingIds } : {}),
              ...(audit.recommendedIds?.length > 0 ? { recommendedIds: audit.recommendedIds } : {}),
              summary: audit.summary || null,
              ...(diffResult?.truncated ? { diffTruncated: true } : {}),
              ...(audit.warnings.length > 0 ? { parseWarnings: audit.warnings } : {}),
              ...(reconciliation.reviewVerdictMismatch ? { reviewVerdictMismatch: true } : {}),
              ...(restoredAudit.length > 0 ? { protectedAiRestored: restoredAudit } : {}),
            });
            saveState(cwd, state);
            const postLiveAuditBtw = await drainBtwQueue({
              justFinishedStep: 'audit_post_live',
              nextPlannedStep: 'fix_post_live',
            });
            if (postLiveAuditBtw.restart) return { restart: true };
            const hasPostActionItems =
              audit.actionItemsCount > 0 || audit.blockingCount > 0 || audit.verdict === 'RE_REVIEW';
            if (hasPostActionItems) {
              progress.phase = 'fix_post_live';
              saveState(cwd, state);
              continue;
            }
            progress.phase = 'done';
            saveState(cwd, state);
            continue;
          }

          if (progress.phase === 'fix_post_live') {
            logger.step(`${stageTag(7)} DeepSeek 修复增量终审项 (fix_post_live)`);
            const postFixCasesRes = getLiveCasesResolution(planTextNow);
            const postFixCasesRel =
              postFixCasesRes.info.casesFileRelPath || postFixCasesRes.casesFile?.relPath || null;
            const postFixReviewPath = path.join(cwd, '.ai', 'review-post-live.md');
            const postFixReviewText = fs.existsSync(postFixReviewPath)
              ? fs.readFileSync(postFixReviewPath, 'utf8')
              : '';
            const allowPostFixCasesUpdate = Boolean(
              postFixCasesRel && reviewRequestsCasesUpdate(postFixReviewText, postFixCasesRel),
            );
            const postFixCasesAbs = postFixCasesRel ? path.resolve(cwd, postFixCasesRel) : null;
            const postFixCasesBefore =
              postFixCasesAbs && fs.existsSync(postFixCasesAbs)
                ? fs.readFileSync(postFixCasesAbs, 'utf8')
                : null;
            const fixRes = await runLiveCoderStageWithVerify({
              stageLabel: 'fix_post_live',
              logicalStep: 'fix_post_live',
              sessionKey: 'coderFixPostLive',
              initialPrompt: PROMPTS.coderFixPostLive({
                casesFile: postFixCasesRel,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              }),
              initialTitle: 'Super-Orch fix-post-live',
              forceFreshInitial: true,
              protectedExtras: ['live-fix-response.md'],
              allowCasesUpdate: allowPostFixCasesUpdate,
            });
            if (allowPostFixCasesUpdate && postFixCasesAbs) {
              const postFixCasesAfter = fs.existsSync(postFixCasesAbs)
                ? fs.readFileSync(postFixCasesAbs, 'utf8')
                : null;
              if (postFixCasesAfter !== postFixCasesBefore) {
                const casesValidation = validateUpdatedCasesFile(cwd, config, getPlanText());
                if (!casesValidation.ok) {
                  restoreCasesFileSnapshot(cwd, postFixCasesRel, postFixCasesBefore);
                  ensureReviewMetrics().protectedAiRestoredCount += 1;
                  logger.warn(
                    `[fix_post_live] Whitelisted cases-file update left ${postFixCasesRel} missing/invalid or reduced affected-surface coverage; restored pre-fix snapshot.`,
                  );
                } else {
                  const respFile = path.join(cwd, '.ai', 'fix-post-live-response.md');
                  try {
                    const existing = fs.existsSync(respFile) ? fs.readFileSync(respFile, 'utf8') : '';
                    if (!/cases-updated/i.test(existing)) {
                      fs.mkdirSync(path.dirname(respFile), { recursive: true });
                      fs.writeFileSync(
                        respFile,
                        `${existing.trimEnd()}${existing.trim() ? '\n' : ''}- [cases-updated] ${postFixCasesRel} — updated per post-live review finding\n`,
                        'utf8',
                      );
                    }
                  } catch {
                    // best-effort response recording
                  }
                }
              }
            }
            if (fixRes.blocker?.triggered) {
              pauseLiveVerifyHuman({
                kind: 'live_verify_failed',
                tag: 'E2E失败',
                humanAction:
                  'fix_post_live 触发 blocker，请人工审阅 .ai/blocker.md 后运行 super-orch --resume',
                blockedReason: `fix_post_live_blocker:${fixRes.blocker.reason || 'blocker'}`,
                reason: 'fix_post_live_blocker',
                extra: { blockerReason: fixRes.blocker.reason || null },
              });
            }
            if (fixRes.verifyFailed) {
              pauseLiveVerifyHuman({
                kind: 'live_verify_failed',
                tag: 'E2E失败',
                humanAction:
                  'fix_post_live 后静态校验重试耗尽，请查看 .ai/verify-error.log 并修复后运行 super-orch --resume',
                blockedReason: `static_verify_failed_after_fix_post_live:${fixRes.escalationReason || 'verify_exhausted'}`,
                reason: 'static_verify_failed',
                extra: { failedCommand: fixRes.failedCommand || null },
              });
            }
            const cp6 =
              typeof git.createCheckpoint === 'function'
                ? git.createCheckpoint(cwd, 'checkpoint-6 after fix_post_live', {
                    extraExcludes: getCasesExtraExcludes(),
                  })
                : null;
            if (cp6) state.checkpoints.cp6 = cp6;
            if (cp6) progress.latestLiveCp = cp6;
            recordStepResult(state, 'fix_post_live', {
              runner: 'opencode',
              durationSec: fixRes.coderRes?.durationSec,
              usage: fixRes.coderRes?.usage,
              sessionId: fixRes.coderRes?.sessionId,
              verifyRetries: fixRes.retries || 0,
              verifySkipped: Boolean(fixRes.verifySkipped),
              checkpoint: cp6,
              ...(Array.isArray(fixRes.protectedAiRestored) && fixRes.protectedAiRestored.length > 0
                ? { protectedAiRestored: fixRes.protectedAiRestored }
                : {}),
            });
            progress.phase = 'final_verify';
            progress.passedCases = [];
            progress.pendingCases = [];
            progress.failedCases = [];
            progress.driversUsed = [];
            progress.lastStatus = null;
            saveState(cwd, state);
            logger.ok('[fix_post_live] checkpoint cp6 recorded; scheduling final live_verify confirmation.');
            const fixPostLiveBtw = await drainBtwQueue({
              justFinishedStep: 'fix_post_live',
              nextPlannedStep: 'live_verify',
            });
            if (fixPostLiveBtw.restart) return { restart: true };
            continue;
          }

          // phase === 'verify' || phase === 'final_verify'
          const attemptPhase = progress.phase === 'final_verify' ? 'final_verify' : 'verify';
          const effectiveDrivers = effectiveDriversFor(planInfo, Boolean(progress.fallbackToDeskdive));
          const probePlanInfo = { ...planInfo, drivers: effectiveDrivers };
          const probeFn =
            typeof deps.probeLiveEnv === 'function' ? deps.probeLiveEnv : probeLiveVerifyEnvironment;
          let probeRes;
          try {
            probeRes = await probeFn({
              cwd,
              planInfo: probePlanInfo,
              orca,
              execSyncFn: deps.execSyncFn,
            });
          } catch (probeErr) {
            probeRes = {
              ok: false,
              blockedReason: `probe_error:${probeErr?.message || probeErr}`,
              humanAction: '真实环境探测失败，请修复环境后运行 super-orch --resume',
              details: null,
            };
          }
          if (!probeRes || probeRes.ok !== true) {
            const blockedReason = probeRes?.blockedReason || 'env_probe_failed';
            const humanAction =
              probeRes?.humanAction || '修复真实环境前置条件后运行 super-orch --resume';
            state.liveVerifyStatus = 'env_blocked';
            pauseLiveVerifyHuman({
              kind: 'live_verify_env_blocked',
              tag: '环境未就绪',
              humanAction,
              blockedReason,
              reason: 'env_probe_failed',
              extra: { status: 'ENV_BLOCKED', phase: attemptPhase },
            });
          }

          const gateRequired =
            config.liveVerifyGate === 'gated' ||
            planInfo.gate === 'gated' ||
            Boolean(progress.fallbackToDeskdive);
          if (gateRequired && !state.liveVerifyGateApproved) {
            const desk = effectiveDrivers.includes('deskdive');
            const tag = desk ? '切DeskDive' : '前台门控';
            const humanAction = desk
              ? '自绘界面需接管鼠标，请释放鼠标后运行 super-orch --resume'
              : '当前为前台门控模式，请释放鼠标并保持目标应用前台后运行 super-orch --resume';
            const comment = desk
              ? `🙋 [切DeskDive] ${humanAction}`
              : `🙋 [前台门控] ${humanAction}`;
            pauseLiveVerifyHuman({
              kind: 'live_verify_gate',
              tag,
              humanAction,
              comment,
              blockedReason: desk ? 'deskdive_mouse_takeover_gate' : 'foreground_gate',
              reason: 'gate',
              extra: { fallbackToDeskdive: Boolean(progress.fallbackToDeskdive) },
            });
          }

          const lockKeys = resolveResourceLockKeys(planInfo, {
            forceDeskdive: Boolean(progress.fallbackToDeskdive),
          });
          const lockRes = acquireResourceLocks(lockKeys, {
            ...(deps.lockDir !== undefined ? { lockDir: deps.lockDir } : {}),
            ...(deps.lockWaitMs !== undefined ? { waitMs: deps.lockWaitMs } : {}),
            ...(deps.lockPollMs !== undefined ? { pollMs: deps.lockPollMs } : {}),
          });
          if (!lockRes.ok) {
            pauseLiveVerifyHuman({
              kind: 'live_verify_lock_busy',
              tag: '资源锁占用',
              humanAction: `资源锁 ${lockRes.busyKey || 'unknown'} 正被其他 Worktree 占用，请等待释放后运行 super-orch --resume`,
              blockedReason: `resource_lock_busy:${lockRes.busyKey || 'unknown'}`,
              reason: 'lock_busy',
              extra: { busyKey: lockRes.busyKey || null },
            });
          }
          const lockHandles = lockRes.handles;
          let parsedRes = null;
          let attemptNum = progress.attempts;
          let executed = false;
          try {
            progress.attempts += 1;
            attemptNum = progress.attempts;
            state.sessions.coderLiveVerify = null;
            saveState(cwd, state);
            const skipPassedCases =
              progress.lastStatus === 'ENV_BLOCKED' ? [...progress.passedCases] : [];
            const previouslyFailedCases =
              progress.lastStatus === 'FAIL' ||
              (!progress.lastStatus &&
                Array.isArray(progress.failedCases) &&
                progress.failedCases.length > 0)
                ? [...progress.failedCases]
                : [];
            const deskMode = effectiveDrivers.includes('deskdive') || Boolean(progress.fallbackToDeskdive);
            const liveEnvCtx = getStage7LiveEnvContext();
            const liveCasesRelForPrompt =
              liveEnvCtx.planInfo.casesFileRelPath || planInfo.casesFileRelPath || planInfo.testCasesFileRaw || null;
            const prompt = PROMPTS.coderLiveVerify({
              attempt: attemptNum,
              phase: attemptPhase,
              passedCases: [...progress.passedCases],
              pendingCases: [...progress.pendingCases],
              previouslyFailedCases,
              skipPassedCases,
              fallbackToDeskdive: deskMode,
              driversUsed: [...progress.driversUsed],
              casesFile: liveCasesRelForPrompt,
              adbSerial: planInfo.adbSerial || null,
              androidPackage: planInfo.androidPackage || null,
              prdEnabled: state.prdEnabled,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            });
            const beforeFp = fingerprint();
            const liveProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
              'review-post-live.md',
              'review-post-live.diff',
              ...(state.prdEnabled ? ['prd.md'] : []),
              ...getLiveCasesProtectionEntries(),
              ...getLiveAssetsProtectionEntries(),
            ]);
            try {
              if (fs.existsSync(stage7ReportPath)) fs.unlinkSync(stage7ReportPath);
            } catch {
              // ignore stale report cleanup failure
            }
            executed = true;
            const res = await callOpencode({
              stageLabel: `live_verify_r${attemptNum}`,
              logicalStep: 'live_verify',
              sessionKey: 'coderLiveVerify',
              prompt,
              initialSessionId: null,
              title: `Super-Orch live_verify #${attemptNum}`,
              timeoutMs: config.liveVerifyTimeoutMs ?? 15 * 60 * 1000,
              extraEnv: liveEnvCtx.extraEnv,
              redactValues: liveEnvCtx.redactValues,
            });
            const afterFp = fingerprint();
            const restored = restoreProtectedAiFiles(cwd, liveProtectedSnapshot, {
              logger,
              stageLabel: `live_verify_r${attemptNum}`,
            });
            if (restored.length > 0) {
              ensureReviewMetrics().protectedAiRestoredCount += restored.length;
            }
            if (fingerprintChanged(beforeFp, afterFp)) {
              ensureReviewMetrics().sourceGuardTriggered += 1;
              saveState(cwd, state);
              throw createTypedError(
                'DeepSeek modified business source files during live_verify; refusing to continue. Restore repository files and run `super-orch --resume`.',
                { kind: 'non_retryable', retryable: false },
              );
            }
            parsedRes = parseLiveVerifyResult(res.text, { reportPath: stage7ReportPath });
            if (getCurrentRedactionValues().length > 0) {
              for (const key of ['summary', 'humanAction', 'blockedReason']) {
                if (typeof parsedRes[key] === 'string') {
                  parsedRes[key] = redactWithCurrentSecrets(parsedRes[key]);
                }
              }
              parsedRes.warnings = (parsedRes.warnings || []).map((w) => redactWithCurrentSecrets(String(w)));
              try {
                if (fs.existsSync(stage7ReportPath)) {
                  const rawReport = fs.readFileSync(stage7ReportPath, 'utf8');
                  const redactedReport = redactWithCurrentSecrets(rawReport);
                  if (redactedReport !== rawReport) fs.writeFileSync(stage7ReportPath, redactedReport, 'utf8');
                }
              } catch {
                // sanitized report best-effort
              }
            }
            for (const warning of parsedRes.warnings || []) {
              logger.warn(`[live_verify_r${attemptNum}] ${warning}`);
            }
          } finally {
            try {
              releaseResourceLocks(lockHandles);
            } catch {
              // ignore lock release failure
            }
            if (executed) state.liveVerifyGateApproved = false;
            saveState(cwd, state);
          }

          const priorLastStatus = typeof progress.lastStatus === 'string' ? progress.lastStatus : null;
          const priorPassedCases = Array.isArray(progress.passedCases) ? [...progress.passedCases] : [];
          const priorDriversUsed = Array.isArray(progress.driversUsed) ? [...progress.driversUsed] : [];
          const mergePriorProgress = priorLastStatus === 'ENV_BLOCKED';
          progress.lastStatus = parsedRes.status;
          progress.passedCases = mergePriorProgress
            ? mergeCaseLists(priorPassedCases, parsedRes.passedCases)
            : [...parsedRes.passedCases];
          progress.pendingCases = [...parsedRes.pendingCases];
          progress.failedCases = [...parsedRes.failedCases];
          progress.driversUsed = mergePriorProgress
            ? [...new Set([...priorDriversUsed, ...(Array.isArray(parsedRes.driversUsed) ? parsedRes.driversUsed : [])])]
            : [...new Set(Array.isArray(parsedRes.driversUsed) ? parsedRes.driversUsed : [])];
          state.liveVerifyStatus =
            parsedRes.status === 'ENV_BLOCKED' ? 'env_blocked' : 'failed';
          state.steps.live_verify = {
            ...(state.steps.live_verify && typeof state.steps.live_verify === 'object'
              ? state.steps.live_verify
              : {}),
            updatedAt: new Date().toISOString(),
            status: parsedRes.status,
            lastStatus: parsedRes.status,
            attempt: attemptNum,
            phase: attemptPhase,
            driversUsed: [...progress.driversUsed],
            passedCount: parsedRes.passedCount,
            failedCount: parsedRes.failedCount,
            blockedCount: parsedRes.blockedCount,
            passedCases: [...progress.passedCases],
            failedCases: [...parsedRes.failedCases],
            pendingCases: [...parsedRes.pendingCases],
            blockedReason: parsedRes.blockedReason,
            humanAction: parsedRes.humanAction,
            summary: parsedRes.summary,
          };
          saveState(cwd, state);
          logger.info(
            `[live_verify_r${attemptNum}] status=${parsedRes.status} (passed=${parsedRes.passedCount}, failed=${parsedRes.failedCount}, blocked=${parsedRes.blockedCount}${parsedRes.driversUsed.length ? `, drivers=${parsedRes.driversUsed.join('+')}` : ''})`,
          );
          const liveAttemptBtw = await drainBtwQueue({
            justFinishedStep: 'live_verify',
            nextPlannedStep:
              parsedRes.status === 'PASS'
                ? 'audit_post_live'
                : parsedRes.status === 'FAIL'
                  ? 'live_fix'
                  : 'live_verify',
          });
          if (liveAttemptBtw.restart) return { restart: true };

          if (
            parsedRes.fallbackRequested &&
            parsedRes.status === 'ENV_BLOCKED' &&
            planInfo.fallback === 'deskdive' &&
            Array.isArray(planInfo.drivers) &&
            planInfo.drivers.includes('orca-computer') &&
            !progress.fallbackToDeskdive
          ) {
            progress.fallbackToDeskdive = true;
            saveState(cwd, state);
            logger.warn(
              `[live_verify_r${attemptNum}] DeepSeek reported treeText degradation and requested DeskDive fallback; switching to gated DeskDive mode.`,
            );
            continue;
          }

          if (parsedRes.status === 'ENV_BLOCKED') {
            const action =
              parsedRes.humanAction ||
              (parsedRes.fallbackRequested
                ? '计划未允许 DeskDive 降级或环境仍不可用；请修复真实环境或调整计划后运行 super-orch --resume'
                : '请按现场提示完成人工操作后运行 super-orch --resume');
            const lower = action.toLowerCase();
            const tag =
              /登录|扫码|验证码|2fa|二次认证|认证|login|qr/.test(lower)
                ? '等待登录'
                : /鼠标|deskdive|自绘/.test(lower)
                  ? '切DeskDive'
                  : '环境阻断';
            if (parsedRes.fallbackRequested) {
              // Fallback requests that could not be applied (plan disallows it / already in DeskDive)
              // keep the legacy immediate needs_human pause; inline TTY waiting is only for
              // human-actionable ENV_BLOCKED (non fallback_requested) pauses.
              pauseLiveVerifyHuman({
                kind: 'live_verify_env_blocked',
                tag,
                humanAction: action,
                blockedReason: parsedRes.blockedReason || `env_blocked:${attemptNum}`,
                reason: 'env_blocked',
                summary: parsedRes.summary || null,
                extra: {
                  status: 'ENV_BLOCKED',
                  attempt: attemptNum,
                  blockedCount: parsedRes.blockedCount,
                  passedCases: [...progress.passedCases],
                  pendingCases: [...progress.pendingCases],
                  fallbackRequested: true,
                },
              });
            }
            const waitRecord = normalizeStage7HumanRecord({
              kind: 'live_verify_env_blocked',
              tag,
              humanAction: action,
              blockedReason: parsedRes.blockedReason || `env_blocked:${attemptNum}`,
              reason: 'env_blocked',
              summary: parsedRes.summary || null,
              extra: {
                status: 'ENV_BLOCKED',
                attempt: attemptNum,
                blockedCount: parsedRes.blockedCount,
                passedCases: [...progress.passedCases],
                pendingCases: [...progress.pendingCases],
                fallbackRequested: false,
              },
            });
            state.liveVerifyNeedsHuman = waitRecord;
            state.liveVerifyStatus = 'env_blocked';
            state.status = 'needs_human';
            const waitEnvCtx = getStage7LiveEnvContext();
            const waitReadiness = evaluateLiveInputReadiness(
              waitEnvCtx.requiredInputs,
              waitEnvCtx.mergedEnv,
              {
                missingAssetRoots: waitEnvCtx.missingAssetRoots || [],
                missingFixtures: waitEnvCtx.missingFixtures || [],
              },
            );
            const configuredWaitTimeout = Number(config.liveHumanWaitTimeoutMs);
            const waitTimeoutMs =
              Number.isFinite(configuredWaitTimeout) && configuredWaitTimeout >= 0
                ? Math.trunc(configuredWaitTimeout)
                : 600000;
            state.liveVerifyWait = {
              active: true,
              startedAt: new Date().toISOString(),
              timeoutMs: waitTimeoutMs,
              inputsFile: '.ai/live-inputs.local.env',
              humanAction: waitRecord.humanAction,
              missingEnvKeys: [...waitReadiness.missingEnvKeys],
              missingManualTasks: [...waitReadiness.missingManualTasks],
            };
            const waitStdin = deps.stdin !== undefined ? deps.stdin : process.stdin;
            const waitStdout = deps.stdout !== undefined ? deps.stdout : process.stdout;
            const waitUsesTty =
              deps.isTTY === false
                ? false
                : (deps.isTTY === true ||
                    Boolean(waitStdin && waitStdout && waitStdin.isTTY && waitStdout.isTTY)) &&
                  Boolean(waitStdin && typeof waitStdin.on === 'function');
            let waitCountIncremented = false;
            if (waitUsesTty) {
              progress.waitCount = Math.max(0, Number(progress.waitCount || 0) || 0) + 1;
              waitCountIncremented = true;
              state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            }
            saveState(cwd, state);
            await notifyStage7HumanOnce(waitRecord);
            if (waitUsesTty) {
              logger.info(
                `[Stage 7] 正在终端等待人工操作：${waitRecord.humanAction}。本地输入文件：.ai/live-inputs.local.env；缺失项：${
                  [
                    ...waitReadiness.missingEnvKeys,
                    ...waitReadiness.missingManualTasks,
                  ].join(', ') || '无'
                }（仅显示键名/任务名，不显示值）。按 Enter 继续重试，输入 q 退出后可用 --resume 续跑。`,
              );
            }
            const liveWaitFn =
              typeof deps.waitForHumanInput === 'function'
                ? deps.waitForHumanInput
                : waitForHumanAction;
            let waitRes;
            try {
              waitRes = await liveWaitFn({
                humanAction: waitRecord.humanAction,
                inputsFile: '.ai/live-inputs.local.env',
                missingItems: waitReadiness.missingItems,
                timeoutMs: waitTimeoutMs,
                stdin: waitStdin,
                stdout: waitStdout,
                isTTY: deps.isTTY,
                signal: deps.waitSignal || deps.signal || null,
              });
            } catch {
              waitRes = { action: 'quit' };
            }
            const waitAction = waitRes?.action || 'non_tty';
            if (waitAction === 'non_tty' && waitCountIncremented) {
              progress.waitCount = Math.max(0, Number(progress.waitCount || 0) - 1);
            }
            if (waitAction === 'continue') {
              const afterWaitCtx = getStage7LiveEnvContext();
              const afterWaitReadiness = evaluateLiveInputReadiness(
                afterWaitCtx.requiredInputs,
                afterWaitCtx.mergedEnv,
                {
                  missingAssetRoots: afterWaitCtx.missingAssetRoots || [],
                  missingFixtures: afterWaitCtx.missingFixtures || [],
                },
              );
              if (!afterWaitReadiness.ready) {
                const stillMissing = [
                  ...afterWaitReadiness.missingEnvKeys,
                  ...afterWaitReadiness.missingManualTasks,
                ];
                state.liveVerifyWait = {
                  ...state.liveVerifyWait,
                  active: false,
                  action: 'missing_inputs',
                  finishedAt: new Date().toISOString(),
                  missingEnvKeys: [...afterWaitReadiness.missingEnvKeys],
                  missingManualTasks: [...afterWaitReadiness.missingManualTasks],
                };
                state.liveVerifyNeedsHuman = normalizeStage7HumanRecord({
                  ...waitRecord,
                  comment: null,
                  humanAction: `${waitRecord.humanAction}（仍缺少输入: ${stillMissing.join(', ') || 'required inputs'}；请补充 .ai/live-inputs.local.env 后运行 super-orch --resume）`,
                });
                state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
                saveState(cwd, state);
                const err = new Error(
                  `Live Verify paused for human action (${state.liveVerifyNeedsHuman.kind}): ${state.liveVerifyNeedsHuman.humanAction}. Run \`super-orch --resume\` after resolving it.`,
                );
                err.needsHuman = true;
                err.retryable = false;
                err.stage7Human = true;
                throw err;
              }
              state.liveVerifyWait = {
                ...state.liveVerifyWait,
                active: false,
                action: 'continue',
                finishedAt: new Date().toISOString(),
              };
              state.liveVerifyNeedsHuman = null;
              state.status = 'running';
              state.error = null;
              state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
              saveState(cwd, state);
              logger.ok(
                '[Stage 7] 人工输入已就绪，重新获取资源锁并继续 live_verify（保留已通过用例/已用驱动，不消耗 live_fix 轮次）。',
              );
              continue;
            }
            state.liveVerifyWait = {
              ...state.liveVerifyWait,
              active: false,
              action: waitAction,
              finishedAt: new Date().toISOString(),
            };
            state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            saveState(cwd, state);
            const err = new Error(
              `Live Verify paused for human action (${waitRecord.kind}): ${waitRecord.humanAction}. Run \`super-orch --resume\` after resolving it.`,
            );
            err.needsHuman = true;
            err.retryable = false;
            err.stage7Human = true;
            err.stage7AlreadyNotified = true;
            throw err;
          }

          if (parsedRes.status === 'PASS') {
            const coverageCheck = evaluateLiveVerifyCoverage(planInfo, parsedRes, {
              plannedDrivers: planInfo.drivers,
              cumulativeDriversUsed: [...progress.driversUsed],
              cumulativePassedCases: [...progress.passedCases],
              fallbackToDeskdive: Boolean(progress.fallbackToDeskdive),
            });
            if (!coverageCheck.ok || coverageCheck.coverageGap) {
              const gapSummary = `Live Verify coverage gap: ${coverageCheck.notes.join('; ') || 'required coverage missing'}`;
              state.liveVerifyStatus = 'failed';
              pauseLiveVerifyHuman({
                kind: 'live_verify_coverage_gap',
                tag: '覆盖缺口',
                humanAction: `${gapSummary}。请补齐受影响端 E2E 用例/环境后运行 super-orch --resume`,
                blockedReason: `live_verify_coverage_gap:surfaces=${coverageCheck.missingSurfaces.join(',') || 'none'};drivers=${coverageCheck.missingDrivers.join(',') || 'none'}`,
                reason: 'coverage_gap',
                summary: gapSummary,
                extra: {
                  coverageGap: true,
                  missingSurfaces: [...coverageCheck.missingSurfaces],
                  missingDrivers: [...coverageCheck.missingDrivers],
                  passedCases: [...progress.passedCases],
                  pendingCases: [...progress.pendingCases],
                },
              });
            }
            state.liveVerifyStatus = 'passed';
            if (attemptPhase === 'final_verify') {
              const postAuditStep = state.steps.audit_post_live || {};
              const postBlocking = Number(postAuditStep.blockingCount || 0);
              if (config.strictAudit && postBlocking > 0) {
                pauseLiveVerifyHuman({
                  kind: 'post_live_strict_audit_gate',
                  tag: '终审门控',
                  humanAction: `增量终审仍有 ${postBlocking} 个 blocking 未复审，请修复代码/验证后运行 super-orch --resume`,
                  blockedReason: `post_live_strict_audit_gate:blocking=${postBlocking}`,
                  reason: 'strict_audit_gate',
                  summary: postAuditStep.summary || null,
                  extra: {
                    blockingCount: postBlocking,
                    blockingIds: postAuditStep.blockingIds || [],
                  },
                });
              }
              progress.phase = 'done';
              saveState(cwd, state);
              continue;
            }
            const preCp = progress.preLiveCp;
            const latestLiveCp =
              progress.latestLiveCp || state.checkpoints.cp6 || state.checkpoints.cp5 || null;
            const refChanged = Boolean(preCp && latestLiveCp && preCp !== latestLiveCp);
            const worktreeChanged = Boolean(
              preCp &&
                typeof git.hasWorkingChanges === 'function' &&
                git.hasWorkingChanges(cwd, { extraExcludes: getCasesExtraExcludes() }),
            );
            const needsPostAudit = Boolean(
              progress.liveFixMadeChanges &&
                config.postLiveAudit !== false &&
                (refChanged || worktreeChanged || !preCp),
            );
            if (needsPostAudit) {
              progress.phase = 'audit_post_live';
              saveState(cwd, state);
              logger.info(
                '[live_verify] PASS after live_fix code changes; scheduling incremental audit_post_live.',
              );
              continue;
            }
            progress.phase = 'done';
            saveState(cwd, state);
            continue;
          }

          // FAIL flow
          logger.warn(
            `[live_verify_r${attemptNum}] FAIL (failed_cases=${parsedRes.failedCases.join(', ') || 'n/a'})`,
          );
          if (progress.fixRoundsRun >= maxLiveFixRounds) {
            const humanAction = '达修复上限，请查看 .ai/e2e-report.md';
            pauseLiveVerifyHuman({
              kind: 'live_verify_failed',
              tag: 'E2E失败',
              humanAction,
              blockedReason:
                parsedRes.blockedReason ||
                `live_verify_failed:${parsedRes.failedCases.join(',') || 'unknown'}`,
              reason: 'max_live_fix_rounds_exhausted',
              summary: parsedRes.summary || null,
              extra: {
                status: 'FAIL',
                failedCases: [...parsedRes.failedCases],
                fixRoundsRun: progress.fixRoundsRun,
                attempts: attemptNum,
              },
            });
          }

          const fixRoundNum = progress.fixRoundsRun + 1;
          logger.step(
            `${stageTag(7)} live_fix 修复真实环境 E2E 失败 (Round ${fixRoundNum}/${maxLiveFixRounds})`,
          );
          const beforeFixFp = fingerprint();
          const liveFixCasesResolution = getLiveCasesResolution(planTextNow);
          const liveFixCasesRel =
            liveFixCasesResolution.info.casesFileRelPath ||
            liveFixCasesResolution.casesFile?.relPath ||
            null;
          const fixRes = await runLiveCoderStageWithVerify({
            stageLabel: `live_fix_r${fixRoundNum}`,
            logicalStep: 'live_fix',
            sessionKey: 'coderLiveFix',
            initialPrompt: PROMPTS.coderLiveFix({
              attempt: fixRoundNum,
              maxRounds: maxLiveFixRounds,
              fixRound: fixRoundNum,
              casesFile: liveFixCasesRel,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            }),
            initialTitle: `Super-Orch live_fix #${fixRoundNum}`,
            forceFreshInitial: true,
            injectLiveInputs: true,
          });
          const afterFixFp = fingerprint();
          const fixChanged = fingerprintChanged(beforeFixFp, afterFixFp);
          markLiveStageCodeChanged(fixChanged);
          if (fixRes.blocker?.triggered) {
            if (progress.triageCount >= 1) {
              pauseLiveVerifyHuman({
                kind: 'live_triage_abort',
                tag: '需人工决策',
                humanAction:
                  '轻量裁决预算已用尽，请人工审阅 .ai/blocker.md 后运行 super-orch --resume',
                blockedReason: 'live_triage_budget_exhausted',
                reason: 'live_triage_budget_exhausted',
                extra: { blockerReason: fixRes.blocker.reason || null },
              });
            }
            progress.triageCount += 1;
            saveState(cwd, state);
            const triageStageLabel = `live_triage_r${progress.triageCount}`;
            logger.step(`${stageTag(7)} 轻量 live_triage 裁决 (Neo)`);
            const beforeTriagePlanText = fs.existsSync(planPath)
              ? fs.readFileSync(planPath, 'utf8')
              : '';
            const blockerPath = path.join(cwd, '.ai', 'blocker.md');
            const handoffPath = path.join(cwd, '.ai', 'replan-handoff.md');
            const beforeTriageHandoffText = fs.existsSync(handoffPath)
              ? fs.readFileSync(handoffPath, 'utf8')
              : null;
            const triageCasesInfo = getLiveCasesResolution(beforeTriagePlanText);
            const beforeTriageCasesRel =
              triageCasesInfo.info.casesFileRelPath || triageCasesInfo.casesFile?.relPath || null;
            const beforeTriageCasesAbs = beforeTriageCasesRel ? path.resolve(cwd, beforeTriageCasesRel) : null;
            const beforeTriageCasesText =
              beforeTriageCasesAbs && fs.existsSync(beforeTriageCasesAbs)
                ? fs.readFileSync(beforeTriageCasesAbs, 'utf8')
                : null;
            const triageExtraExcludes = getCasesExtraExcludes(beforeTriagePlanText);
            const beforeTriageFp =
              typeof git.getWorkingTreeFingerprint === 'function'
                ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: triageExtraExcludes })
                : fingerprint();
            const triageProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
              'e2e-report.md',
              'live-fix-response.md',
              'review-post-live.md',
              'review-post-live.diff',
              ...(state.prdEnabled ? ['prd.md'] : []),
              ...getLiveAssetsProtectionEntries(),
            ]).filter((item) => item.name !== 'plan.md');
            const triageRes = await callAgy({
              stageLabel: triageStageLabel,
              logicalStep: 'live_triage',
              prompt: PROMPTS.neoLiveTriage({
                triggerReason: fixRes.blocker.reason || 'blocker_during_live_fix',
              }),
              schemaName: `live-triage-${progress.triageCount}`,
              schemaObj: LIVE_TRIAGE_SCHEMA,
            });
            const afterTriageFp =
              typeof git.getWorkingTreeFingerprint === 'function'
                ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: triageExtraExcludes })
                : fingerprint();
            const restoredTriage = restoreProtectedAiFiles(cwd, triageProtectedSnapshot, {
              logger,
              stageLabel: triageStageLabel,
            });
            if (restoredTriage.length > 0) {
              ensureReviewMetrics().protectedAiRestoredCount += restoredTriage.length;
            }
            if (fingerprintChanged(beforeTriageFp, afterTriageFp)) {
              ensureReviewMetrics().sourceGuardTriggered += 1;
              if (
                beforeTriagePlanText &&
                fs.existsSync(planPath) &&
                fs.readFileSync(planPath, 'utf8') !== beforeTriagePlanText
              ) {
                fs.writeFileSync(planPath, beforeTriagePlanText, 'utf8');
                logger.warn(
                  `[${triageStageLabel}] Restored .ai/plan.md to pre-triage snapshot before halting.`,
                );
              }
              if (beforeTriageCasesAbs) {
                try {
                  if (beforeTriageCasesText === null) {
                    if (fs.existsSync(beforeTriageCasesAbs)) fs.unlinkSync(beforeTriageCasesAbs);
                  } else {
                    fs.writeFileSync(beforeTriageCasesAbs, beforeTriageCasesText, 'utf8');
                  }
                } catch {
                  // ignore cases restore failure
                }
              }
              saveState(cwd, state);
              throw createTypedError(
                `Neo modified business source files during ${triageStageLabel}; refusing to continue. Restore repository files and run \`super-orch --resume\`.`,
                { kind: 'non_retryable', retryable: false },
              );
            }
            let triageOut = triageRes.structuredOutput;
            if (!triageOut || typeof triageOut !== 'object' || Array.isArray(triageOut)) {
              triageOut = null;
              for (const candidate of extractBalancedJsonObjects(triageRes.text || '').reverse()) {
                try {
                  const parsed = JSON.parse(candidate);
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    triageOut = parsed;
                    break;
                  }
                } catch {
                  // try next candidate
                }
              }
            }
            triageOut = triageOut && typeof triageOut === 'object' ? triageOut : {};
            const validTriageDecisions = new Set([
              'PATCH_TEST_CASES',
              'PATCH_CODE_GUIDANCE',
              'ABORT_TO_HUMAN',
            ]);
            const triageDecision = validTriageDecisions.has(triageOut.decision)
              ? triageOut.decision
              : 'ABORT_TO_HUMAN';
            const triageRootCause = String(
              triageOut.root_cause || triageRes.text || 'live_fix reported blocker',
            ).trim();
            const triageHandoff = String(triageOut.handoff_note || triageRootCause).trim();
            const triageScopeChanged = Boolean(triageOut.scope_changed);
            const triageCasesAfter =
              beforeTriageCasesAbs && fs.existsSync(beforeTriageCasesAbs)
                ? fs.readFileSync(beforeTriageCasesAbs, 'utf8')
                : null;
            const triageCasesChanged = triageCasesAfter !== beforeTriageCasesText;
            const restoreTriageCases = (label) => {
              if (!beforeTriageCasesAbs) return;
              try {
                if (beforeTriageCasesText === null) {
                  if (fs.existsSync(beforeTriageCasesAbs)) fs.unlinkSync(beforeTriageCasesAbs);
                } else {
                  fs.writeFileSync(beforeTriageCasesAbs, beforeTriageCasesText, 'utf8');
                }
                logger.warn(
                  `[${label}] Restored independent live cases file to pre-triage snapshot.`,
                );
              } catch {
                // best-effort restore
              }
            };
            if (triageDecision !== 'PATCH_TEST_CASES' && triageCasesChanged) {
              restoreTriageCases(triageStageLabel);
            }
            recordStepResult(state, 'live_triage', {
              runner: 'agy',
              durationSec: triageRes.durationSec,
              usage: triageRes.usage,
              conversationId: triageRes.conversationId,
              decision: triageDecision,
              rootCause: triageRootCause,
              scopeChanged: triageScopeChanged,
              trigger: fixRes.blocker.reason || 'blocker_during_live_fix',
            });
            if (triageDecision === 'ABORT_TO_HUMAN') {
              const handoffNow = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, 'utf8') : '';
              if (!handoffNow.trim() || handoffNow === beforeTriageHandoffText) {
                fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
                fs.writeFileSync(
                  handoffPath,
                  `# Live Triage Handoff (ABORT_TO_HUMAN)\n\n- **Root Cause**: ${triageRootCause}\n\n${triageHandoff}\n`,
                  'utf8',
                );
              }
              if (!fs.existsSync(blockerPath)) {
                fs.writeFileSync(
                  blockerPath,
                  `# Live Triage Blocker\n\n${triageRootCause}\n`,
                  'utf8',
                );
              }
              saveState(cwd, state);
              pauseLiveVerifyHuman({
                kind: 'live_triage_abort',
                tag: '需人工决策',
                humanAction: `Neo 拒绝在第 7 步自动大改，需要人工拍板：${triageRootCause}`,
                blockedReason: `live_triage_abort:${triageRootCause}`,
                reason: 'ABORT_TO_HUMAN',
                summary: triageHandoff,
                extra: {
                  rootCause: triageRootCause,
                  handoffNote: triageHandoff,
                  scopeChanged: triageScopeChanged,
                },
              });
            }
            if (triageDecision === 'PATCH_TEST_CASES') {
              const afterTriagePlanText = fs.existsSync(planPath)
                ? fs.readFileSync(planPath, 'utf8')
                : beforeTriagePlanText;
              const guard = enforceLiveCasesOnlyEdit(beforeTriagePlanText, afterTriagePlanText);
              if (guard.outOfScope) {
                logger.warn(
                  `[${triageStageLabel}] Neo edited plan sections outside ## Replan Log; restored out-of-scope sections (PATCH_TEST_CASES must edit the independent cases file).`,
                );
              }
              if (guard.changed || guard.outOfScope) {
                fs.writeFileSync(planPath, guard.plan, 'utf8');
              }
              // Validate cases-file modifications; never allow deleting/weakening coverage.
              let casesRejected = false;
              if (triageCasesChanged) {
                const casesValidation = validateUpdatedCasesFile(cwd, config, guard.plan);
                if (!casesValidation.ok) {
                  casesRejected = true;
                  restoreTriageCases(triageStageLabel);
                  ensureReviewMetrics().protectedAiRestoredCount += 1;
                  state.steps.live_triage = {
                    ...(state.steps.live_triage || {}),
                    casesUpdateRejected: true,
                  };
                  logger.warn(
                    `[${triageStageLabel}] PATCH_TEST_CASES would leave the cases file missing/invalid or reduce affected-surface coverage; restored cases snapshot.`,
                  );
                }
              }
              if (fs.existsSync(blockerPath)) fs.unlinkSync(blockerPath);
              if (triageCasesChanged && !casesRejected) {
                progress.passedCases = [];
                progress.driversUsed = [];
              }
              progress.lastStatus = 'FAIL';
              saveState(cwd, state);
              logger.ok(
                `[${triageStageLabel}] decision=PATCH_TEST_CASES — independent cases file updated${casesRejected ? ' (invalid/coverage-reducing update rejected and restored)' : ''}; zero business code change, skipping static verify and fix-round consumption.`,
              );
              const triagePatchBtw = await drainBtwQueue({
                justFinishedStep: 'live_triage',
                nextPlannedStep: 'live_verify',
              });
              if (triagePatchBtw.restart) return { restart: true };
              continue;
            }

            // PATCH_CODE_GUIDANCE
            const handoffNow = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, 'utf8') : '';
            if (!handoffNow.trim() || handoffNow === beforeTriageHandoffText) {
              fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
              fs.writeFileSync(
                handoffPath,
                `# Live Triage Guidance\n\n- **Root Cause**: ${triageRootCause}\n- **Scope Changed**: ${triageScopeChanged}\n\n${triageHandoff}\n`,
                'utf8',
              );
            }
            if (fs.existsSync(blockerPath)) fs.unlinkSync(blockerPath);
            const beforeGuidFp = fingerprint();
            const guidRes = await runLiveCoderStageWithVerify({
              stageLabel: `live_fix_r${fixRoundNum}_guidance`,
              logicalStep: 'live_fix',
              sessionKey: 'coderLiveFix',
              initialPrompt: PROMPTS.coderLiveFix({
                attempt: fixRoundNum,
                maxRounds: maxLiveFixRounds,
                guidance: true,
                fixRound: fixRoundNum,
                casesFile: liveFixCasesRel,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              }),
              initialTitle: `Super-Orch live_fix guidance #${fixRoundNum}`,
              forceFreshInitial: true,
              injectLiveInputs: true,
            });
            const afterGuidFp = fingerprint();
            const guidChanged = fingerprintChanged(beforeGuidFp, afterGuidFp);
            markLiveStageCodeChanged(guidChanged);
            if (guidRes.blocker?.triggered) {
              pauseLiveVerifyHuman({
                kind: 'live_triage_abort',
                tag: '需人工决策',
                humanAction:
                  'PATCH_CODE_GUIDANCE 小修仍触发 blocker，请人工审阅 .ai/blocker.md 后运行 super-orch --resume',
                blockedReason: `live_triage_abort:${guidRes.blocker.reason || 'blocker_after_guidance'}`,
                reason: 'blocker_after_guidance',
                extra: { blockerReason: guidRes.blocker.reason || null },
              });
            }
            if (guidRes.verifyFailed) {
              pauseLiveVerifyHuman({
                kind: 'live_verify_failed',
                tag: 'E2E失败',
                humanAction:
                  'PATCH_CODE_GUIDANCE 小修后静态校验重试耗尽，请查看 .ai/verify-error.log 并修复后运行 super-orch --resume',
                blockedReason: `static_verify_failed_after_guidance:${guidRes.escalationReason || 'verify_exhausted'}`,
                reason: 'static_verify_failed',
                extra: { failedCommand: guidRes.failedCommand || null },
              });
            }
            const cp5Guid =
              typeof git.createCheckpoint === 'function'
                ? git.createCheckpoint(cwd, `checkpoint-5 after live_fix guidance round ${fixRoundNum}`, {
                    extraExcludes: getCasesExtraExcludes(),
                  })
                : null;
            if (cp5Guid) state.checkpoints.cp5 = cp5Guid;
            if (cp5Guid) progress.latestLiveCp = cp5Guid;
            progress.fixRoundsRun += 1;
            progress.totalFixRoundsRun += 1;
            recordStepResult(state, 'live_fix', {
              runner: 'opencode',
              durationSec: guidRes.coderRes?.durationSec,
              usage: guidRes.coderRes?.usage,
              sessionId: guidRes.coderRes?.sessionId,
              verifyRetries: guidRes.retries || 0,
              verifySkipped: Boolean(guidRes.verifySkipped),
              attempt: fixRoundNum,
              changedFiles: guidChanged,
              checkpoint: cp5Guid,
              guidance: true,
              ...(Array.isArray(guidRes.protectedAiRestored) && guidRes.protectedAiRestored.length > 0
                ? { protectedAiRestored: guidRes.protectedAiRestored }
                : {}),
            });
            progress.lastStatus = 'FAIL';
            saveState(cwd, state);
            logger.ok(
              `[${triageStageLabel}] decision=PATCH_CODE_GUIDANCE — localized fix applied and static verify passed; re-running live_verify.`,
            );
            const liveFixGuidanceBtw = await drainBtwQueue({
              justFinishedStep: 'live_fix',
              nextPlannedStep: 'live_verify',
            });
            if (liveFixGuidanceBtw.restart) return { restart: true };
            continue;
          }
          if (fixRes.verifyFailed) {
            pauseLiveVerifyHuman({
              kind: 'live_verify_failed',
              tag: 'E2E失败',
              humanAction:
                'live_fix 后静态校验重试耗尽，请查看 .ai/verify-error.log 并修复后运行 super-orch --resume',
              blockedReason: `static_verify_failed_after_live_fix:${fixRes.escalationReason || 'verify_exhausted'}`,
              reason: 'static_verify_failed',
              extra: { failedCommand: fixRes.failedCommand || null },
            });
          }
          const cp5 =
            typeof git.createCheckpoint === 'function'
              ? git.createCheckpoint(cwd, `checkpoint-5 after live_fix round ${fixRoundNum}`, {
                  extraExcludes: getCasesExtraExcludes(),
                })
              : null;
          if (cp5) state.checkpoints.cp5 = cp5;
          if (cp5) progress.latestLiveCp = cp5;
          progress.fixRoundsRun += 1;
          progress.totalFixRoundsRun += 1;
          recordStepResult(state, 'live_fix', {
            runner: 'opencode',
            durationSec: fixRes.coderRes?.durationSec,
            usage: fixRes.coderRes?.usage,
            sessionId: fixRes.coderRes?.sessionId,
            verifyRetries: fixRes.retries || 0,
            verifySkipped: Boolean(fixRes.verifySkipped),
            attempt: fixRoundNum,
            changedFiles: fixChanged,
            checkpoint: cp5,
            ...(Array.isArray(fixRes.protectedAiRestored) && fixRes.protectedAiRestored.length > 0
              ? { protectedAiRestored: fixRes.protectedAiRestored }
              : {}),
          });
          progress.lastStatus = 'FAIL';
          saveState(cwd, state);
          logger.ok(
            `[live_fix_r${fixRoundNum}] static verify passed and checkpoint cp5 recorded; re-running live_verify.`,
          );
          const liveFixBtw = await drainBtwQueue({
            justFinishedStep: 'live_fix',
            nextPlannedStep: 'live_verify',
          });
          if (liveFixBtw.restart) return { restart: true };
          continue;
        }
      }
    }

    const liveVerifyBtw = await drainBtwQueue({
      justFinishedStep: isDone('live_verify') ? 'live_verify' : null,
      nextPlannedStep: 'live_promote',
    });
    if (liveVerifyBtw.restart) return { restart: true };


  return { restart: false };
}
