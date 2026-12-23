import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
  REPLAN_DECISION_SCHEMA,
} from '../../prompts.mjs';
import {
  DEFAULT_PRD_FILE,
} from '../../prd.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  detectBlockerEscalation,
} from '../../pipeline/plan-utils.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';

export function createReplanCoderHelpers(ctx) {
  const {
    callAgy,
    callOpencode,
    config,
    cwd,
    ensureReviewMetrics,
    getDiffExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getLocalLiveExcludes,
    getProtectedRollbackExcludes,
    getVerifyInfo,
    git,
    logger,
    planPath,
    prdFileExists,
    prdPath,
    recordCall,
    syncOrcaBadge,
    verify,
  } = ctx;

  const performBoundedReplan = async ({
    stageLabel,
    triggerReason,
    sessionKey,
    rollbackRef = null,
    canSafeRollback = false,
  }) => {
    if ((ctx.state.replanCount || 0) >= config.maxReplans) {
      const msg = `Circuit breaker tripped during ${stageLabel} (${triggerReason}); replan budget exhausted (${ctx.state.replanCount}/${config.maxReplans}). See .super-orch/runtime/verify-error.log or .super-orch/runtime/blocker.md`;
      const err = new Error(msg);
      err.circuitBroken = true;
      throw err;
    }

    const nextReplanNum = (ctx.state.replanCount || 0) + 1;
    const stepId = `replan_${nextReplanNum}_${stageLabel}`;

    logger.warn(
      `Escalating to Neo for bounded replan ${nextReplanNum}/${config.maxReplans} (${stageLabel}: ${triggerReason})`,
    );
    syncOrcaBadge({
      icon: '🔁',
      tag: `Replan ${nextReplanNum}/${config.maxReplans}`,
      comment: `Super-Orch 🔁 遇阻回弹 Neo 动态重规划 (${nextReplanNum}/${config.maxReplans})`,
      workspaceStatus: 'in-progress',
    });

    const contextDiffPath = getRuntimePath(cwd, 'replan-context.diff');
    const beforeReplanPlanForDiff = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
    git.writeDiffFile(cwd, {
      fromRef: rollbackRef || ctx.state.baseCommit,
      toRef: null,
      outPath: contextDiffPath,
      maxChars: config.maxDiffChars,
      diffExcludes: getDiffExcludes(beforeReplanPlanForDiff),
    });

    const canRollback = Boolean(canSafeRollback && rollbackRef && git.isGitRepo(cwd));
    const beforeReplanPlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : null;
    const beforeReplanPrdExists = prdFileExists();
    const beforeReplanPrd = beforeReplanPrdExists ? fs.readFileSync(prdPath, 'utf8') : null;
    const restoreReplanDocs = () => {
      try {
        if (beforeReplanPlan !== null && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforeReplanPlan) {
          fs.writeFileSync(planPath, beforeReplanPlan, 'utf8');
          logger.warn(`[replan_${nextReplanNum}] Restored .super-orch/runtime/plan.md to pre-replan snapshot before halting.`);
        }
        if (beforeReplanPrd !== null) {
          if (!fs.existsSync(prdPath) || fs.readFileSync(prdPath, 'utf8') !== beforeReplanPrd) {
            fs.writeFileSync(prdPath, beforeReplanPrd, 'utf8');
            logger.warn(`[replan_${nextReplanNum}] Restored ${getRuntimeRelPath(cwd, 'prd.md')} to pre-replan snapshot before halting.`);
          }
        } else if (fs.existsSync(prdPath)) {
          fs.unlinkSync(prdPath);
          logger.warn(`[replan_${nextReplanNum}] Removed ${getRuntimeRelPath(cwd, 'prd.md')} created during replan before halting.`);
        }
      } catch {
        // best-effort document restore
      }
    };
    const replanRollbackExcludes = getProtectedRollbackExcludes(beforeReplanPlan || '');
    const beforeReplanFingerprint =
      typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: replanRollbackExcludes })
        : null;
    let neoRes;
    try {
      neoRes = await callAgy({
        stageLabel: `replan_${nextReplanNum}`,
        logicalStep: stepId,
        prompt: PROMPTS.neoReplan({ stageLabel, triggerReason, canRollback, prdEnabled: ctx.state.prdEnabled }),
        schemaName: `replan-decision-${nextReplanNum}`,
        schemaObj: REPLAN_DECISION_SCHEMA,
      });
    } catch (replanErr) {
      restoreReplanDocs();
      saveState(cwd, ctx.state);
      throw replanErr;
    }
    const afterReplanFingerprint =
      typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: replanRollbackExcludes })
        : null;
    if (beforeReplanFingerprint && afterReplanFingerprint && beforeReplanFingerprint !== afterReplanFingerprint) {
      ensureReviewMetrics().sourceGuardTriggered += 1;
      restoreReplanDocs();
      saveState(cwd, ctx.state);
      throw createTypedError(
        'Neo modified repository files outside .super-orch/runtime/ during replan; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
        { kind: 'non_retryable', retryable: false },
      );
    }

    // Consume the replan budget only after Neo returns cleanly and passes the source guard.
    ctx.state.replanCount = nextReplanNum;
    const replanNum = nextReplanNum;
    saveState(cwd, ctx.state);

    const out = neoRes.structuredOutput || {};
    const validDecisions = new Set(['PATCH_PLAN', 'ROLLBACK_AND_REPLAN', 'ABORT_TO_HUMAN']);
    const decision = validDecisions.has(out.decision) ? out.decision : 'ABORT_TO_HUMAN';
    const rootCause = out.root_cause || neoRes.text || 'Unspecified blocker';
    const handoffNote = out.handoff_note || rootCause;
    const scopeChanged = Boolean(out.scope_changed);

    const handoffPath = getRuntimePath(cwd, 'replan-handoff.md');
    fs.writeFileSync(
      handoffPath,
      [
        `# Replan #${replanNum} (${stageLabel})`,
        '',
        `- **Trigger**: ${triggerReason}`,
        `- **Decision**: \`${decision}\``,
        `- **Scope Changed**: ${scopeChanged}`,
        `- **Root Cause**: ${rootCause}`,
        '',
        '## Handoff Instructions for DeepSeek',
        handoffNote,
      ].join('\n') + '\n',
      'utf8',
    );

    const record = {
      at: new Date().toISOString(),
      stage: stageLabel,
      trigger: triggerReason,
      decision,
      rootCause,
      scopeChanged,
    };
    ctx.state.replans = ctx.state.replans || [];
    ctx.state.replans.push(record);
    recordStepResult(ctx.state, stepId, {
      runner: 'agy',
      durationSec: neoRes.durationSec,
      usage: neoRes.usage,
      conversationId: neoRes.conversationId,
      decision,
      rootCause,
      scopeChanged,
    });
    saveState(cwd, ctx.state);

    logger.ok(`Neo replan #${replanNum} decision: ${decision} — ${rootCause}`);

    if (decision === 'ABORT_TO_HUMAN') {
      const err = new Error(
        `Neo requested human intervention (${stageLabel}): ${rootCause}. Resolve the blocker (see .super-orch/runtime/blocker.md / .super-orch/runtime/replan-handoff.md), then run \`super-orch --resume\`.`,
      );
      err.needsHuman = true;
      err.retryable = false;
      throw err;
    }

    if (decision === 'ROLLBACK_AND_REPLAN') {
      if (canRollback) {
        git.rollbackWorkingTreeTo(cwd, rollbackRef, { extraExcludes: replanRollbackExcludes });
        logger.info(`Rolled back stage workspace cleanly to ${rollbackRef.slice(0, 8)} (preserving .super-orch/runtime/, protected outputs and custom live cases file)`);
        // Remove partial stage response artifacts so stale claims cannot mislead later audits.
        const stageResponseMap = {
          self_review: 'self-review.md',
          fix_1: 'fix-1-response.md',
          fix_2: 'fix-2-response.md',
          fix_3: 'fix-3-response.md',
        };
        const staleResp = stageResponseMap[stageLabel];
        if (staleResp) {
          const respPath = getRuntimePath(cwd, staleResp);
          if (fs.existsSync(respPath)) {
            try {
              fs.unlinkSync(respPath);
            } catch {
              // ignore
            }
          }
        }
      } else {
        logger.warn(
          'ROLLBACK_AND_REPLAN requested but safe git rollback is unavailable (dirty initial tree or no ref); continuing with PATCH_PLAN semantics.',
        );
      }
    }

    // Clear stale blocker.md only when continuing with a fresh coder turn; keep it for human inspection on ABORT_TO_HUMAN.
    const blockerPath = getRuntimePath(cwd, 'blocker.md');
    if (fs.existsSync(blockerPath)) {
      try {
        fs.unlinkSync(blockerPath);
      } catch {
        // ignore
      }
    }

    // Always drop the stuck DeepSeek session and start a fresh session with the revised plan
    ctx.state.sessions[sessionKey] = null;
    saveState(cwd, ctx.state);

    syncOrcaBadge({
      icon: '🔁',
      tag: 'Replan重试',
      comment: `Super-Orch 🔁 DeepSeek 新会话按修订计划重试 (${stageLabel})`,
      workspaceStatus: 'in-progress',
    });

    const stageProtectedExtras = (() => {
      const liveAssetProtection = getLiveAssetsProtectionEntries();
      const prdProtection = ctx.state.prdEnabled ? ['prd.md'] : [];
      if (stageLabel === 'self_review') {
        return ['self.diff', ...prdProtection, ...getLiveCasesProtectionEntries(), ...liveAssetProtection];
      }
      const m = String(stageLabel || '').match(/^fix_(\d+)$/);
      return m
        ? [`review-${m[1]}.diff`, ...prdProtection, ...getLiveCasesProtectionEntries(), ...liveAssetProtection]
        : [...prdProtection, ...getLiveCasesProtectionEntries(), ...liveAssetProtection];
    })();
    const freshGuardSnapshot = snapshotProtectedAiFiles(cwd, stageProtectedExtras);
    const freshRes = await callOpencode({
      stageLabel: `${stageLabel}_replan_${replanNum}`,
      logicalStep: stageLabel,
      sessionKey,
      prompt: PROMPTS.coderResumeAfterReplan({ stageLabel, decision }),
      initialSessionId: null,
      title: `Super-Orch replan-resume #${replanNum} (${stageLabel})`,
    });
    const replanProtectedRestored = restoreProtectedAiFiles(cwd, freshGuardSnapshot, {
      logger,
      stageLabel: `${stageLabel}_replan_${replanNum}`,
    });
    if (replanProtectedRestored.length > 0) {
      ensureReviewMetrics().protectedAiRestoredCount += replanProtectedRestored.length;
    }
    return { ...freshRes, protectedAiRestored: replanProtectedRestored };
  };

  const runCoderStageWithVerifyAndReplan = async ({
    stageLabel,
    sessionKey,
    initialPrompt,
    initialTitle,
    forceFreshInitial = false,
    fallbackSessionId = null,
    rollbackRef = null,
    canSafeRollback = false,
    protectedAiExtras = [],
    skipVerifyIfUnchanged = false,
    allowCasesUpdate = false,
  }) => {
    const restoredProtectedFiles = [];
    const rememberRestored = (names) => {
      for (const name of names || []) {
        if (!restoredProtectedFiles.includes(name)) restoredProtectedFiles.push(name);
      }
    };
    const liveCasesProtection = allowCasesUpdate ? [] : getLiveCasesProtectionEntries();
    const callCoder = async (opts) => {
      const snapshot = snapshotProtectedAiFiles(cwd, [
        ...protectedAiExtras,
        ...(ctx.state.prdEnabled ? ['prd.md'] : []),
        ...liveCasesProtection,
        ...getLiveAssetsProtectionEntries(),
      ]);
      const res = await callOpencode(opts);
      const restored = restoreProtectedAiFiles(cwd, snapshot, { logger, stageLabel: opts.stageLabel });
      if (restored.length > 0) {
        ensureReviewMetrics().protectedAiRestoredCount += restored.length;
      }
      rememberRestored(restored);
      return res;
    };

    if (forceFreshInitial) {
      // Drop any stale session for this key, but keep sessionKey so the fresh session ID is persisted
      // and later verify-fix / replan turns resume the fresh session rather than an older stage session.
      ctx.state.sessions[sessionKey] = null;
      saveState(cwd, ctx.state);
    }

    const preStageFingerprint =
      skipVerifyIfUnchanged && typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
        : null;

    let lastCoderRes = await callCoder({
      stageLabel,
      sessionKey,
      prompt: initialPrompt,
      initialSessionId: forceFreshInitial ? null : ctx.state.sessions[sessionKey] || fallbackSessionId || null,
      title: initialTitle,
    });

    let totalVerifyRetries = 0;
    let stageReplans = 0;
    let changedFiles = null;

    while (true) {
      // 1. Active escalation check (DeepSeek explicitly raised NEED_REPLAN or wrote .super-orch/runtime/blocker.md)
      const activeBlocker = detectBlockerEscalation(cwd, lastCoderRes.text);
      if (activeBlocker.triggered) {
        stageReplans += 1;
        lastCoderRes = await performBoundedReplan({
          stageLabel,
          triggerReason: activeBlocker.reason,
          sessionKey,
          rollbackRef,
          canSafeRollback,
        });
        rememberRestored(lastCoderRes.protectedAiRestored);
        continue;
      }

      if (skipVerifyIfUnchanged && preStageFingerprint && stageReplans === 0 && typeof git.getWorkingTreeFingerprint === 'function') {
        const postStageFingerprint = git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() });
        changedFiles = postStageFingerprint !== preStageFingerprint;
        if (!changedFiles) {
          logger.info(`[${stageLabel}] No business source changes detected; skipping redundant verify.`);
          return {
            coderRes: lastCoderRes,
            verifyInfo: getVerifyInfo(),
            retries: totalVerifyRetries,
            replans: stageReplans,
            changedFiles: false,
            verifySkipped: true,
            protectedAiRestored: restoredProtectedFiles,
          };
        }
      }

      // 2. Verify suite + same-session auto-fix loop
      const verifyInfo = getVerifyInfo();
      if (verifyInfo.commands.length === 0) {
        logger.info(`No verify commands configured/detected (${verifyInfo.source}); skipping verify.`);
        return {
          coderRes: lastCoderRes,
          verifyInfo,
          retries: totalVerifyRetries,
          replans: stageReplans,
          changedFiles,
          verifySkipped: true,
          protectedAiRestored: restoredProtectedFiles,
        };
      }

      let passed = false;
      let escalationReason = null;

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
          step: stageLabel,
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
          passed = true;
          break;
        }

        logger.warn(
          `Verify failed on "${res.failedCommand}" (exit ${res.exitCode}) [attempt ${attempt}/${config.maxVerifyRetries}]`,
        );

        if (attempt >= config.maxVerifyRetries) {
          escalationReason = `verify_failed:${res.failedCommand} (exit ${res.exitCode})`;
          break;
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
          logicalStep: stageLabel,
          sessionKey,
          prompt: PROMPTS.coderFixVerify(attempt + 1, config.maxVerifyRetries, stageLabel, {
            steeringNotes: ctx.state.steeringNotes,
            activeSteering: ctx.state.activeSteering,
          }),
          initialSessionId: ctx.state.sessions[sessionKey] || null,
          title: `Super-Orch verify-fix (${stageLabel} #${attempt + 1})`,
        });
        lastCoderRes = fixRes;

        const midBlocker = detectBlockerEscalation(cwd, fixRes.text);
        if (midBlocker.triggered) {
          escalationReason = midBlocker.reason;
          break;
        }
      }

      if (passed) {
        return {
          coderRes: lastCoderRes,
          verifyInfo,
          retries: totalVerifyRetries,
          replans: stageReplans,
          changedFiles,
          verifySkipped: false,
          protectedAiRestored: restoredProtectedFiles,
        };
      }

      // 3. Passive escalation to Neo bounded replan (or circuit break if budget exhausted)
      stageReplans += 1;
      lastCoderRes = await performBoundedReplan({
        stageLabel,
        triggerReason: escalationReason || 'verify_exhausted',
        sessionKey,
        rollbackRef,
        canSafeRollback,
      });
      rememberRestored(lastCoderRes.protectedAiRestored);
    }
  };

  // Clear any previous needs-input ctx.state (including a saved pane when resuming from chat/another terminal).

  return {
    performBoundedReplan,
    runCoderStageWithVerifyAndReplan,
  };
}
