import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  computeLiveVerifyMetrics,
} from '../../stats.mjs';
import { createLiveCoderRunner } from './stage7-live-coder.mjs';
import { runStage7PostPhase } from './stage7-live-post.mjs';
import { runStage7VerifyPhase } from './stage7-live-verify.mjs';
import { runStage7FailPhase } from './stage7-live-fail.mjs';
import { resolveLiveVerifyDecision } from '../live-decision.mjs';

export async function runStage7Live(ctx) {
  const {
    clearStaleLiveVerifyBlocker,
    config,
    cwd,
    drainBtwQueue,
    getLocalLiveExcludes,
    getPlanText,
    git,
    inspectPlan,
    isDone,
    logger,
    opencode,
    orca,
    refreshLiveVerifyState,
    setProgress,
    stageTag,
    state,
    verify,
  } = ctx;


    // Stage 7: Real-environment Live Verify (4-layer drivers) + live_fix +
    // lightweight live_triage + conditional post-live incremental audit
    // =========================================================================
    const stage7PlanInfo = inspectPlan(getPlanText());
    ctx.stage7PlanInfo = stage7PlanInfo;
    if (stage7PlanInfo.enabled) refreshLiveVerifyState(stage7PlanInfo);

  const runLiveCoderStageWithVerify = createLiveCoderRunner(ctx);

    if (!isDone('live_verify')) {
      const stage7Decision = resolveLiveVerifyDecision(config, stage7PlanInfo);
      state.liveVerifyDecision = stage7Decision;
      if (!stage7Decision.configEnabled || !stage7Decision.planEnabled) {
        const skipReason = stage7Decision.planEnabled ? stage7Decision.reason : 'none';
        state.liveVerifyStatus = 'skipped';
        state.liveVerifyNeedsHuman = null;
        state.liveVerifyGateApproved = false;
        state.liveVerifyProgress = {
          ...state.liveVerifyProgress,
          phase: 'done',
        };
        recordStepResult(state, 'live_verify', {
          skipped: true,
          reason: skipReason,
          decisionReason: stage7Decision.reason,
        });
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

          const s7 = {
            effectiveDriversFor,
            fingerprint,
            fingerprintChanged,
            markLiveStageCodeChanged,
            maxLiveFixRounds,
            mergeCaseLists,
            planInfo,
            planTextNow,
            progress,
            runLiveCoderStageWithVerify,
          };
          if (progress.phase === 'audit_post_live' || progress.phase === 'fix_post_live') {
            const postOut = await runStage7PostPhase(ctx, s7);
            if (postOut?.restart) return { restart: true };
            if (postOut?.continue) continue;
          }
          const verifyOut = await runStage7VerifyPhase(ctx, s7);
          if (verifyOut?.restart) return { restart: true };
          if (verifyOut?.continue) continue;
          const failOut = await runStage7FailPhase(ctx, s7, verifyOut.shared);
          if (failOut?.restart) return { restart: true };
          if (failOut?.continue) continue;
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

