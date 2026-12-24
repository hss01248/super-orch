import fs from 'node:fs';
import {
  saveState,
} from '../../state.mjs';
import {
  resolveStageCoderEffort,
  resolveStageNeo,
} from '../../config.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import {
  redactSecretValues,
} from '../../live-verify.mjs';
import {
  resolveVerifyCommands,
} from '../../verify.mjs';
import {
  applyBtwToState,
  drainBtwInbox,
  hasPendingBtwInbox,
  writeBtwResult,
} from '../../btw.mjs';
import {
  classifyError,
  createTypedError,
  isInvalidSessionError,
  withSmartRetry,
} from '../../retry.mjs';
import {
  appendCall,
  formatCallSummary,
} from '../../stats.mjs';
import {
  DEFAULT_LIVE_TESTS_DIR,
  DEFAULT_RUNTIME_DIR,
  resolveDefaultLiveTestsDirInfo,
  resolveRuntimeDirInfo,
} from '../../paths.mjs';

export function localizePromptPaths(prompt, cwd) {
  if (typeof prompt !== 'string' || !prompt) return prompt;
  let out = prompt;
  const runtimeInfo = resolveRuntimeDirInfo(cwd);
  if (runtimeInfo.legacy && runtimeInfo.relPath !== DEFAULT_RUNTIME_DIR) {
    out = out.replaceAll(DEFAULT_RUNTIME_DIR, runtimeInfo.relPath);
  }
  const liveTestsInfo = resolveDefaultLiveTestsDirInfo(cwd);
  if (liveTestsInfo.legacy && liveTestsInfo.relPath !== DEFAULT_LIVE_TESTS_DIR) {
    out = out.replaceAll(DEFAULT_LIVE_TESTS_DIR, liveTestsInfo.relPath);
  }
  return out;
}

function resolveErrorCategory(err) {
  if (!err || typeof err !== 'object') return 'unknown';
  const direct = err.errorCategory || err.category || err.errorKind || err.kind;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  try {
    return classifyError(err).category || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function createRunnerBridge(ctx) {
  const {
    agy,
    config,
    cwd,
    getPlanText,
    git,
    inspectPlan,
    logger,
    opencode,
    planPath,
    refreshLiveVerifyState,
    sleep,
    syncOrcaBadge,
  } = ctx;

  const isDone = (stepName) => ctx.state.completedSteps.includes(stepName);

  const setProgress = (stepName, comment, { icon = '⏳', tag = null } = {}) => {
    ctx.state.currentStep = stepName;
    saveState(cwd, ctx.state);
    logger.step(`${comment}`);
    const inferredTag = tag || (comment.match(/^\[([^\]]+)\]/)?.[1] ?? null);
    syncOrcaBadge({
      icon,
      tag: inferredTag,
      comment: `Super-Orch ${comment}`,
      workspaceStatus: 'in-progress',
    });
  };

  const recordCall = (call) => {
    const record = appendCall(ctx.state, call);
    saveState(cwd, ctx.state);
    return record;
  };

  const drainBtwQueue = async ({ justFinishedStep = null, nextPlannedStep = null } = {}) => {
    if (!hasPendingBtwInbox(cwd)) return { applied: false, restart: false };
    let merged = null;
    try {
      merged = drainBtwInbox(cwd);
    } catch (err) {
      logger.warn(`[btw] Failed to drain steering inbox: ${err?.message || err}`);
      return { applied: false, restart: false };
    }
    if (!merged) return { applied: false, restart: false };
    const wasCompletedForApply = ctx.completedBtwWakeupPending;
    ctx.completedBtwWakeupPending = false;
    const result = applyBtwToState(cwd, ctx.state, merged, {
      config,
      git,
      justFinishedStep,
      nextPlannedStep,
      wasCompleted: wasCompletedForApply,
    });
    const primaryId = merged.primaryId || merged.id;
    if (!result.ok) {
      const errorText = (result.errors || ['apply failed']).join('; ');
      logger.err(`[btw] Failed to apply steering bundle(s) ${merged.mergedIds?.join(', ') || primaryId}: ${errorText}`);
      try {
        if (primaryId) {
          writeBtwResult(cwd, primaryId, {
            id: primaryId,
            mergedIds: merged.mergedIds || (merged.id ? [merged.id] : []),
            status: 'error',
            error: errorText,
            route: null,
            at: new Date().toISOString(),
          });
        }
      } catch {
        // result receipt is best-effort
      }
      return { applied: false, restart: false, error: errorText };
    }
    const summaryText = result.summary || merged.summary || '';
    try {
      if (primaryId) {
        writeBtwResult(cwd, primaryId, {
          id: primaryId,
          mergedIds: result.ids || merged.mergedIds || [],
          changeType: result.requestedChangeType,
          effectiveChangeType: result.action,
          action: result.action,
          route: result.action,
          summary: summaryText,
          clearedSteps: result.clearedSteps || [],
          forceVerifyOnSelfReview: Boolean(result.forceVerifyOnSelfReview),
          needRefine: Boolean(result.needRefine),
          steeringBaseCp: result.steeringBaseCp || null,
          checkpoint: result.steeringBaseCp || null,
          deltaFile: result.deltaFile || null,
          mergedAuditReview: result.mergedAuditReview || null,
          degradedFromRollback: Boolean(result.degradedFromRollback),
          warnings: result.warnings || [],
          message: `Absorbed steering change(s) ${result.ids.join(', ') || primaryId} (${result.action})`,
          justFinishedStep,
          nextPlannedStep,
          at: new Date().toISOString(),
        });
      }
    } catch (err) {
      logger.warn(`[btw] Failed to write steering result receipt: ${err?.message || err}`);
    }
    try {
      if (fs.existsSync(planPath)) {
        const refreshed = inspectPlan(getPlanText());
        if (refreshed.enabled) refreshLiveVerifyState(refreshed);
      }
    } catch {
      // best-effort live coverage ctx.state refresh
    }
    saveState(cwd, ctx.state);
    logger.ok(
      `[btw] Absorbed steering change(s) ${result.ids.join(', ') || primaryId} (${result.requestedChangeType} -> ${result.action}): ${summaryText}${result.clearedSteps?.length ? ` · cleared=${result.clearedSteps.join(',')}` : ''}${result.steeringBaseCp ? ` · steeringBaseCp=${String(result.steeringBaseCp).slice(0, 8)}` : ''}${result.forceVerifyOnSelfReview ? ' · forceVerifyOnSelfReview=true' : ''}${result.needRefine ? ' · needRefine=true' : ''}`,
    );
    for (const warning of result.warnings || []) {
      logger.warn(`[btw] ${warning}`);
    }
    syncOrcaBadge({
      icon: '🎯',
      tag: 'Steering',
      comment: `Super-Orch 🎯 已吸收中途调整 (Steering ${result.action}): ${summaryText}${result.clearedSteps?.length ? ` · 新路线将重跑 ${result.clearedSteps.slice(0, 4).join(', ')}` : ' · 沿用当前路线'}`,
      workspaceStatus: 'in-progress',
    });
    return {
      applied: true,
      restart: Boolean(result.restart),
      result,
      merged,
    };
  };

  const callAgy = async ({
    stageLabel,
    logicalStep = stageLabel,
    prompt,
    schemaName = null,
    schemaObj = null,
    timeoutMs = config.stepTimeoutMs,
  }) =>
    withSmartRetry({
      maxRetries: config.maxTransientRetries,
      baseBackoffMs: config.retryBackoffMs,
      sleepFn: sleep,
      onRetry: ({ nextAttempt, maxRetries, info, delayMs }) => {
        logger.warn(
          `[RETRY ${nextAttempt}/${maxRetries}] agy (${stageLabel}) hit ${info.category}: ${info.reason} — retrying in ${Math.round(delayMs / 1000)}s`,
        );
        syncOrcaBadge({
          icon: '⏳',
          tag: `重试 ${nextAttempt}/${maxRetries}`,
          comment: `Super-Orch ⏳ Neo 异常重试 (${nextAttempt}/${maxRetries}): ${info.category}`,
          workspaceStatus: 'in-progress',
        });
      },
      fn: async ({ attempt }) => {
        const attemptStartedAt = Date.now();
        const { model: stageNeoModel, effort: stageNeoEffort } = resolveStageNeo(config, stageLabel);
        try {
          const localizedPrompt = localizePromptPaths(prompt, cwd);
          const res = await agy({
            cwd,
            prompt: localizedPrompt,
            model: stageNeoModel,
            effort: stageNeoEffort,
            schemaName,
            schemaObj,
            timeoutMs,
            idleTimeoutMs: config.idleTimeoutMs,
            verbose: config.verbose,
            logger,
          });
          const durationSec = Number.isFinite(res?.durationSec)
            ? res.durationSec
            : (Date.now() - attemptStartedAt) / 1000;
          const recorded = recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'agy',
            model: stageNeoModel,
            effort: stageNeoEffort ?? config.neoEffort ?? null,
            sessionReused: false,
            kind: 'model',
            attempt,
            durationSec,
            usage: res?.usage,
            requestCount: res?.requestCount ?? null,
            toolCount: res?.toolCount ?? null,
            ok: true,
            errorCategory: null,
          });
          if (logger) logger.ok(formatCallSummary(recorded));
          return res;
        } catch (err) {
          recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'agy',
            model: stageNeoModel,
            effort: stageNeoEffort ?? config.neoEffort ?? null,
            sessionReused: false,
            kind: 'model',
            attempt,
            durationSec: (Date.now() - attemptStartedAt) / 1000,
            usage: err?.usage || null,
            requestCount: err?.requestCount ?? null,
            toolCount: err?.toolCount ?? null,
            ok: false,
            error: err?.message,
            errorCategory: resolveErrorCategory(err),
          });
          throw err;
        }
      },
    });

  const ensureReviewMetrics = () => {
    ctx.state.reviewMetrics = {
      selfReviewChangedFiles: null,
      selfReviewVerifySkipped: false,
      diffTruncatedCount: 0,
      sourceGuardTriggered: 0,
      protectedAiRestoredCount: 0,
      ...ctx.state.reviewMetrics,
    };
    return ctx.state.reviewMetrics;
  };

  const callOpencode = async ({
    stageLabel,
    logicalStep = stageLabel,
    sessionKey = null,
    prompt,
    title,
    initialSessionId = null,
    timeoutMs = config.stepTimeoutMs,
    extraEnv = null,
    redactValues = null,
  }) => {
    let capturedSessionId = initialSessionId || null;
    const liveEnvExtras = extraEnv && typeof extraEnv === 'object' ? extraEnv : null;
    const secretValues = Array.isArray(redactValues) ? redactValues : [];
    const redactCallText = (value) => redactSecretValues(value, secretValues);

    const res = await withSmartRetry({
      maxRetries: config.maxTransientRetries,
      baseBackoffMs: config.retryBackoffMs,
      sleepFn: sleep,
      onRetry: ({ nextAttempt, maxRetries, info, delayMs, err }) => {
        if (err?.sessionId && !capturedSessionId) {
          capturedSessionId = err.sessionId;
        }
        if (sessionKey && capturedSessionId) {
          ctx.state.sessions[sessionKey] = capturedSessionId;
          saveState(cwd, ctx.state);
        }
        const willFresh = info.category === 'timeout_idle' && nextAttempt >= 2;
        const modeNote = willFresh
          ? 'switching to fresh session'
          : capturedSessionId
            ? `resuming session ${capturedSessionId.slice(0, 12)}...`
            : 'restarting';
        logger.warn(
          `[RETRY ${nextAttempt}/${maxRetries}] opencode (${stageLabel}) hit ${info.category}: ${redactCallText(info.reason)} — ${modeNote} in ${Math.round(delayMs / 1000)}s`,
        );
        syncOrcaBadge({
          icon: '⏳',
          tag: `重试 ${nextAttempt}/${maxRetries}`,
          comment: `Super-Orch ⏳ DeepSeek 异常重试 (${nextAttempt}/${maxRetries}): ${info.category}`,
          workspaceStatus: 'in-progress',
        });
      },
      fn: async ({ attempt, lastError, lastClassification }) => {
        let attemptSessionId = capturedSessionId;
        let attemptPrompt = prompt;

        if (attempt > 0) {
          const category = lastClassification?.category || 'transient';
          const reason = `${category}: ${lastError?.message || 'interrupted'}`;
          // If idle-stalled twice in a row, or the saved session is invalid/expired, drop it and start fresh
          const forceFreshOnRetry =
            (category === 'timeout_idle' && attempt >= 2) || category === 'invalid_session';

          if (forceFreshOnRetry) {
            capturedSessionId = null;
            attemptSessionId = null;
            attemptPrompt = [
              PROMPTS.coderContinueAfterInterrupt({
                stageLabel,
                reason,
                freshSession: true,
              }),
              '',
              'Original stage objective and output contract (preserve all required outputs and protected-file rules):',
              prompt,
            ].join('\n');
          } else if (capturedSessionId) {
            attemptSessionId = capturedSessionId;
            attemptPrompt = PROMPTS.coderContinueAfterInterrupt({
              stageLabel,
              reason,
              freshSession: false,
            });
          }
        }

        const attemptStartedAt = Date.now();
        const attemptEffort = resolveStageCoderEffort(config, stageLabel);
        const attemptSessionReused = Boolean(attemptSessionId);
        try {
          const localizedAttemptPrompt = localizePromptPaths(attemptPrompt, cwd);
          const res = await opencode({
            cwd,
            prompt: localizedAttemptPrompt,
            model: config.coderModel,
            effort: attemptEffort,
            sessionId: attemptSessionId,
            standalone: config.standalone,
            title: attempt > 0 ? `${title} [retry #${attempt}]` : title,
            timeoutMs,
            idleTimeoutMs: config.idleTimeoutMs,
            verbose: config.verbose,
            ...(liveEnvExtras ? { extraEnv: liveEnvExtras, redactValues: secretValues } : {}),
            onSessionId: (sid) => {
              if (!sid) return;
              capturedSessionId = sid;
              if (sessionKey) {
                ctx.state.sessions[sessionKey] = sid;
                saveState(cwd, ctx.state);
              }
            },
            logger,
          });
          const durationSec = Number.isFinite(res?.durationSec)
            ? res.durationSec
            : (Date.now() - attemptStartedAt) / 1000;
          const recorded = recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'opencode',
            model: config.coderModel,
            effort: attemptEffort,
            sessionReused: attemptSessionReused,
            kind: 'model',
            attempt,
            durationSec,
            usage: res?.usage,
            requestCount: res?.requestCount ?? null,
            toolCount: res?.toolCount ?? null,
            ok: true,
            errorCategory: null,
          });
          if (logger) logger.ok(formatCallSummary(recorded));
          return res;
        } catch (err) {
          recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'opencode',
            model: config.coderModel,
            effort: attemptEffort,
            sessionReused: attemptSessionReused,
            kind: 'model',
            attempt,
            durationSec: (Date.now() - attemptStartedAt) / 1000,
            usage: err?.usage || null,
            requestCount: err?.requestCount ?? null,
            toolCount: err?.toolCount ?? null,
            ok: false,
            error: redactCallText(err?.message),
            errorCategory: resolveErrorCategory(err),
          });
          if (attemptSessionId && isInvalidSessionError(err)) {
            // Saved/resumed session no longer exists (e.g. stale ctx.state from another run): drop it and
            // retry once in a fresh session using the continuation prompt instead of failing fast.
            capturedSessionId = null;
            if (sessionKey) {
              ctx.state.sessions[sessionKey] = null;
              saveState(cwd, ctx.state);
            }
            throw createTypedError(
              redactCallText(
                `opencode session ${String(attemptSessionId).slice(0, 12)} is invalid or expired (${err?.message || 'session error'}); retrying in a fresh session`,
              ),
              { kind: 'invalid_session', retryable: true, sessionId: null },
            );
          }
          if (secretValues.length > 0 && err && typeof err.message === 'string') {
            const redacted = redactCallText(err.message);
            if (redacted !== err.message) {
              try {
                err.message = redacted;
              } catch {
                throw createTypedError(redacted, { kind: err.errorKind || 'non_retryable', retryable: false, sessionId: err.sessionId });
              }
            }
          }
          throw err;
        }
      },
    });

    if (res.sessionId && sessionKey) {
      ctx.state.sessions[sessionKey] = res.sessionId;
      saveState(cwd, ctx.state);
    }
    return res;
  };

  const getVerifyInfo = () => {
    const planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
    return resolveVerifyCommands({ cwd, config, planText });
  };


  return {
    isDone,
    setProgress,
    recordCall,
    drainBtwQueue,
    callAgy,
    ensureReviewMetrics,
    callOpencode,
    getVerifyInfo,
  };
}
