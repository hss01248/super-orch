import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  AUDIT_VERDICT_SCHEMA,
  PROMPTS,
} from '../../prompts.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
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

export async function runStage7PostPhase(ctx, s7) {
  const {
    agy,
    callAgy,
    config,
    cwd,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getDiffExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getPlanText,
    getProtectedRollbackExcludes,
    getVerifyInfo,
    git,
    logger,
    opencode,
    pauseLiveVerifyHuman,
    resume,
    stageTag,
    state,
    verify,
  } = ctx;
  const {
    fingerprint,
    fingerprintChanged,
    planTextNow,
    progress,
    runLiveCoderStageWithVerify,
  } = s7;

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
              return { continue: true };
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
            const diffPath = getRuntimePath(cwd, 'review-post-live.diff');
            const reviewPath = getRuntimePath(cwd, 'review-post-live.md');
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
              'Live verify report present: `.super-orch/runtime/e2e-report.md` — inspect sanitized acceptance evidence and `.super-orch/runtime/live-fix-response.md` if present',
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
                diffPath: getRuntimeRelPath(cwd, 'review-post-live.diff'),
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
                `Neo modified repository files outside .super-orch/runtime/ during audit_post_live; refusing to continue.${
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
                  '请查看 .super-orch/runtime/review-post-live.md 完成人工决策后运行 super-orch --resume',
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
              return { continue: true };
            }
            progress.phase = 'done';
            saveState(cwd, state);
            return { continue: true };
          }

          if (progress.phase === 'fix_post_live') {
            logger.step(`${stageTag(7)} DeepSeek 修复增量终审项 (fix_post_live)`);
            const postFixCasesRes = getLiveCasesResolution(planTextNow);
            const postFixCasesRel =
              postFixCasesRes.info.casesFileRelPath || postFixCasesRes.casesFile?.relPath || null;
            const postFixReviewPath = getRuntimePath(cwd, 'review-post-live.md');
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
                  const respFile = getRuntimePath(cwd, 'fix-post-live-response.md');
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
                  'fix_post_live 触发 blocker，请人工审阅 .super-orch/runtime/blocker.md 后运行 super-orch --resume',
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
                  'fix_post_live 后静态校验重试耗尽，请查看 .super-orch/runtime/verify-error.log 并修复后运行 super-orch --resume',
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
            return { continue: true };
          }

  return { action: "none" };
}
