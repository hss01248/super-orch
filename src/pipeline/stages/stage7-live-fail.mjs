import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  LIVE_TRIAGE_SCHEMA,
  PROMPTS,
} from '../../prompts.mjs';
import {
  enforceLiveCasesOnlyEdit,
} from '../../live-verify.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  extractBalancedJsonObjects,
} from '../../pipeline/plan-utils.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
  validateUpdatedCasesFile,
} from '../../pipeline/guards.mjs';

export async function runStage7FailPhase(ctx, s7, shared = {}) {
  const { attemptNum, parsedRes } = shared;
  const {
    agy,
    callAgy,
    config,
    cwd,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesResolution,
    git,
    logger,
    opencode,
    pauseLiveVerifyHuman,
    planPath,
    resume,
    stageTag,
    state,
    verify,
  } = ctx;
  const {
    fingerprint,
    fingerprintChanged,
    markLiveStageCodeChanged,
    maxLiveFixRounds,
    planTextNow,
    progress,
    runLiveCoderStageWithVerify,
  } = s7;

          // FAIL flow
          logger.warn(
            `[live_verify_r${attemptNum}] FAIL (failed_cases=${parsedRes.failedCases.join(', ') || 'n/a'})`,
          );
          if (progress.fixRoundsRun >= maxLiveFixRounds) {
            const humanAction = '达修复上限，请查看 .super-orch/runtime/e2e-report.md';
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
                  '轻量裁决预算已用尽，请人工审阅 .super-orch/runtime/blocker.md 后运行 super-orch --resume',
                blockedReason: 'live_triage_budget_exhausted',
                reason: 'live_triage_budget_exhausted',
                extra: { blockerReason: fixRes.blocker.reason || null },
              });
            }
            const nextTriageRound = progress.triageCount + 1;
            const triageStageLabel = `live_triage_r${nextTriageRound}`;
            logger.step(`${stageTag(7)} 轻量 live_triage 裁决 (Neo)`);
            const beforeTriagePlanText = fs.existsSync(planPath)
              ? fs.readFileSync(planPath, 'utf8')
              : '';
            const blockerPath = getRuntimePath(cwd, 'blocker.md');
            const handoffPath = getRuntimePath(cwd, 'replan-handoff.md');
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
            const restoreTriageDocs = () => {
              try {
                restoreProtectedAiFiles(cwd, triageProtectedSnapshot, {
                  logger,
                  stageLabel: triageStageLabel,
                });
              } catch {
                // ignore restore failure
              }
              try {
                if (
                  beforeTriagePlanText &&
                  fs.existsSync(planPath) &&
                  fs.readFileSync(planPath, 'utf8') !== beforeTriagePlanText
                ) {
                  fs.writeFileSync(planPath, beforeTriagePlanText, 'utf8');
                }
              } catch {
                // ignore plan restore failure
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
            };
            let triageRes;
            try {
              triageRes = await callAgy({
                stageLabel: triageStageLabel,
                logicalStep: 'live_triage',
                prompt: PROMPTS.neoLiveTriage({
                  triggerReason: fixRes.blocker.reason || 'blocker_during_live_fix',
                }),
                schemaName: `live-triage-${nextTriageRound}`,
                schemaObj: LIVE_TRIAGE_SCHEMA,
              });
            } catch (triageErr) {
              restoreTriageDocs();
              throw triageErr;
            }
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
                  `[${triageStageLabel}] Restored .super-orch/runtime/plan.md to pre-triage snapshot before halting.`,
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
            progress.triageCount = nextTriageRound;
            saveState(cwd, state);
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
              return { continue: true };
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
                  'PATCH_CODE_GUIDANCE 小修仍触发 blocker，请人工审阅 .super-orch/runtime/blocker.md 后运行 super-orch --resume',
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
                  'PATCH_CODE_GUIDANCE 小修后静态校验重试耗尽，请查看 .super-orch/runtime/verify-error.log 并修复后运行 super-orch --resume',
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
            return { continue: true };
          }
          if (fixRes.verifyFailed) {
            pauseLiveVerifyHuman({
              kind: 'live_verify_failed',
              tag: 'E2E失败',
              humanAction:
                'live_fix 后静态校验重试耗尽，请查看 .super-orch/runtime/verify-error.log 并修复后运行 super-orch --resume',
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
          return { continue: true };
  return { action: "none" };
}
