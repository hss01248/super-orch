import {
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import {
  detectBlockerEscalation,
} from '../../pipeline/plan-utils.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';

export function createLiveCoderRunner(ctx) {
  const {
    callOpencode,
    config,
    cwd,
    ensureReviewMetrics,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getStage7LiveEnvContext,
    getVerifyInfo,
    logger,
    recordCall,
    state,
    syncOrcaBadge,
    verify,
  } = ctx;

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

  return runLiveCoderStageWithVerify;
}
