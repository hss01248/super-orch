import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DEPLOY_RELEASES_DIR,
  DEFAULT_RUNTIME_RELEASES_DIR,
  getRuntimePath,
  getRuntimeRelPath,
} from '../../paths.mjs';
import { recordStepResult, saveState } from '../../state.mjs';
import { PROMPTS } from '../../prompts.mjs';
import { createTypedError } from '../../retry.mjs';
import { redactSecretValues } from '../../live-verify.mjs';
import { resolveVerifyCommands } from '../../verify.mjs';
import { writeSummaryFile } from '../summary.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../guards.mjs';
import {
  refreshDeployArchiveCopies,
  runDeployEngine,
  syncDeploySectionToFiles,
} from '../../deploy.mjs';

export const DEPLOY_PROTECTED_RUNTIME_FILES = [
  'plan.md',
  'prd.md',
  'prd-initial.md',
  'summary.md',
  'state.json',
  'live-verify-cases.md',
  'e2e-report.md',
  'deploy-preview.md',
  'deploy-report.md',
  'report.md',
];

function toPosixRelPath(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '');
}

function deepEqualJsonValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJsonValue(item, b[idx]));
  }
  if (typeof a === 'object') {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqualJsonValue(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function isHarnessOwnedStateCallAppend(beforeState, afterState, harnessState) {
  if (
    !beforeState ||
    typeof beforeState !== 'object' ||
    Array.isArray(beforeState) ||
    !afterState ||
    typeof afterState !== 'object' ||
    Array.isArray(afterState)
  ) {
    return false;
  }
  const beforeKeys = Object.keys(beforeState).filter((key) => key !== 'calls' && key !== 'updatedAt');
  const afterKeys = Object.keys(afterState).filter((key) => key !== 'calls' && key !== 'updatedAt');
  if (beforeKeys.length !== afterKeys.length) return false;
  for (const key of beforeKeys) {
    if (!Object.prototype.hasOwnProperty.call(afterState, key)) return false;
    if (!deepEqualJsonValue(beforeState[key], afterState[key])) return false;
  }
  if (
    beforeState.calls !== undefined &&
    beforeState.calls !== null &&
    !Array.isArray(beforeState.calls)
  ) {
    return false;
  }
  if (
    afterState.calls !== undefined &&
    afterState.calls !== null &&
    !Array.isArray(afterState.calls)
  ) {
    return false;
  }
  const beforeCalls = Array.isArray(beforeState.calls) ? beforeState.calls : [];
  const afterCalls = Array.isArray(afterState.calls) ? afterState.calls : [];
  if (afterCalls.length < beforeCalls.length) return false;
  for (let i = 0; i < beforeCalls.length; i += 1) {
    if (!deepEqualJsonValue(beforeCalls[i], afterCalls[i])) return false;
  }
  const harnessCalls = Array.isArray(harnessState?.calls) ? harnessState.calls : [];
  if (harnessCalls.length < beforeCalls.length) return false;
  const appended = afterCalls.slice(beforeCalls.length);
  const expectedSuffix = harnessCalls.slice(beforeCalls.length);
  if (appended.length !== expectedSuffix.length) return false;
  for (let i = 0; i < appended.length; i += 1) {
    if (!deepEqualJsonValue(appended[i], expectedSuffix[i])) return false;
  }
  return true;
}

/**
 * Build the shared protected-runtime snapshot entry list for readonly deploy AI
 * operations (stage8 AI Check/Diagnose plus unified release summary/check/diagnose).
 */
export function buildDeployProtectedSnapshotEntries({
  cwd,
  deployPlanRel = null,
  release = null,
  releaseId = null,
  env = null,
} = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const entries = [...DEPLOY_PROTECTED_RUNTIME_FILES];
  const addRel = (raw) => {
    const rel = toPosixRelPath(raw);
    if (!rel) return;
    if (!entries.includes(rel)) entries.push(rel);
  };
  addRel(deployPlanRel);
  const releaseContext = release && typeof release === 'object' ? release : null;
  const resolvedReleaseId = String(
    releaseId || releaseContext?.releaseId || '',
  ).trim();
  const resolvedEnv = String(
    env || releaseContext?.env || releaseContext?.envName || '',
  ).trim();
  if (releaseContext || releaseId || env) {
    if (resolvedReleaseId) {
      const relDir = `${DEFAULT_RUNTIME_RELEASES_DIR}/${resolvedReleaseId}`;
      entries.push({
        name: relDir,
        full: path.resolve(resolvedCwd, ...DEFAULT_RUNTIME_RELEASES_DIR.split('/'), resolvedReleaseId),
        directory: true,
      });
    }
    if (resolvedEnv) {
      addRel(`${DEFAULT_RUNTIME_RELEASES_DIR}/latest-${resolvedEnv}.json`);
    }
    addRel(`${DEFAULT_DEPLOY_RELEASES_DIR}/ledger.jsonl`);
  }
  return entries;
}

export const buildDeployProtectedRuntimeEntries = buildDeployProtectedSnapshotEntries;

function currentRedactionValues(ctx) {
  try {
    if (typeof ctx.ensureRedactionValuesInitialized === 'function') {
      ctx.ensureRedactionValuesInitialized();
    }
  } catch {
    // best-effort redaction init
  }
  try {
    const values = typeof ctx.getCurrentRedactionValues === 'function' ? ctx.getCurrentRedactionValues() : [];
    return Array.isArray(values) ? values : [];
  } catch {
    return [];
  }
}

function writeDeploySummary(ctx, extraRedactValues = []) {
  const { cwd, config, state, git, logger } = ctx;
  const redactionValues = [
    ...new Set([
      ...currentRedactionValues(ctx),
      ...(Array.isArray(extraRedactValues) ? extraRedactValues : []),
    ]),
  ];
  let verifyInfo = { source: 'none', commands: [] };
  try {
    if (typeof ctx.getVerifyInfo === 'function') {
      verifyInfo = ctx.getVerifyInfo();
    } else {
      const planText = fs.existsSync(getRuntimePath(cwd, 'plan.md'))
        ? fs.readFileSync(getRuntimePath(cwd, 'plan.md'), 'utf8')
        : '';
      verifyInfo = resolveVerifyCommands({ cwd, config, planText });
    }
  } catch {
    verifyInfo = { source: 'none', commands: [] };
  }
  let gitStat = '';
  try {
    if (git && typeof git.isGitRepo === 'function' && git.isGitRepo(cwd) && typeof git.getStatusShort === 'function') {
      const excludes = typeof ctx.getLocalLiveExcludes === 'function' ? ctx.getLocalLiveExcludes() : [];
      gitStat = git.getStatusShort(cwd, { extraExcludes: excludes });
    }
  } catch {
    gitStat = '';
  }
  try {
    return writeSummaryFile(cwd, state, {
      verifyInfo,
      gitStat,
      redactValues: redactionValues,
    });
  } catch (err) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[deploy] Failed to refresh summary.md: ${err?.message || err}`);
    }
    return null;
  }
}

function formatCommandSummary(step) {
  const firstLine = String(step?.command ?? step ?? '')
    .split(/\r?\n/)[0]
    .trim();
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine;
}

function buildGatePreviewDetails({ planInfo, target, commit, branch, redactValues = [] }) {
  const metadata = planInfo?.metadata || {};
  const riskLevel = metadata.riskLevel || 'low';
  const releaseChanges = String(planInfo?.releaseChanges || '').replace(/\s+/g, ' ').trim();
  const deployCommands = Array.isArray(planInfo?.deployCommands) ? planInfo.deployCommands : [];
  const rollbackCommands = Array.isArray(planInfo?.rollbackCommands) ? planInfo.rollbackCommands : [];
  const safe = (value) => redactSecretValues(String(value ?? ''), redactValues);
  const shortRelease = releaseChanges
    ? releaseChanges.length > 300
      ? `${releaseChanges.slice(0, 297)}...`
      : releaseChanges
    : 'none';
  const summary = safe(
    [
      `target=${target || metadata.environment || 'unspecified'}`,
      `branch=${branch || 'n/a'}`,
      `commit=${commit || 'n/a'}`,
      `risk=${riskLevel}`,
      `release=${shortRelease}`,
      `deployCommands=${deployCommands.length}${deployCommands[0] ? ` first=${formatCommandSummary(deployCommands[0])}` : ''}`,
      `rollbackCommands=${rollbackCommands.length}${rollbackCommands[0] ? ` first=${formatCommandSummary(rollbackCommands[0])}` : ''}`,
    ].join(' · '),
  );
  return {
    riskLevel,
    releaseChanges: safe(shortRelease),
    deployCommands,
    rollbackCommands,
    summary,
  };
}

function persistDeployTerminalState(
  ctx,
  {
    syncReport = true,
    planFileRel = null,
    includeFormalReport = true,
    onlyIfMarkerExists = false,
    extraRedactValues = [],
  } = {},
) {
  const { cwd, config, state, logger } = ctx;
  saveState(cwd, state);
  if (syncReport) {
    try {
      syncDeploySectionToFiles(cwd, state, {
        logger,
        includeFormalReport,
        onlyIfMarkerExists,
      });
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[deploy] Failed to update report deploy section: ${err?.message || err}`);
      }
    }
  }
  writeDeploySummary(ctx, extraRedactValues);
  try {
    refreshDeployArchiveCopies(cwd, state, {
      logger,
      config,
      planFileRel,
    });
  } catch (err) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[deploy] Failed to refresh archive deploy artifacts: ${err?.message || err}`);
    }
  }
}

function createReadonlyDeployCoder(ctx, stageLabel, buildPrompt) {
  return async (context = {}) => {
    const { cwd, state, logger, git } = ctx;
    const redactValues = currentRedactionValues(ctx);
    const extraExcludes =
      typeof ctx.getLocalLiveExcludes === 'function' ? ctx.getLocalLiveExcludes() : [];
    const beforeFingerprint =
      git && typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes })
        : null;
    const deployPlanRel =
      context?.planFileRel ||
      context?.planInfo?.planFileRel ||
      state?.deployPlanFile ||
      state?.config?.deployPlanFile ||
      ctx.config?.deployPlanFile ||
      null;
    const protectedSnapshot = snapshotProtectedAiFiles(
      cwd,
      buildDeployProtectedSnapshotEntries({ cwd, deployPlanRel }),
    );
    let callResult = null;
    let callError = null;
    try {
      callResult = await ctx.callOpencode({
        stageLabel,
        prompt: buildPrompt(context),
        title: `Super-Orch ${stageLabel}`,
        initialSessionId: null,
        timeoutMs: Math.min(Number(ctx.config?.stepTimeoutMs) || 15 * 60 * 1000, 5 * 60 * 1000),
        redactValues,
      });
    } catch (err) {
      callError = err;
    }
    // The runner bridge itself persists state.json when recording a model call; treat
    // that harness-owned state append as expected rather than as a guard violation.
    try {
      const stateEntry = protectedSnapshot.find(
        (entry) => entry && !entry.directory && /(?:^|[\\/])state\.json$/i.test(String(entry.full || entry.name || '')),
      );
      if (stateEntry && stateEntry.exists && stateEntry.content) {
        const stateAbs = stateEntry.full;
        if (fs.existsSync(stateAbs)) {
          const originalBuf = Buffer.isBuffer(stateEntry.content)
            ? stateEntry.content
            : Buffer.from(String(stateEntry.content), 'utf8');
          const currentBuf = fs.readFileSync(stateAbs);
          if (!originalBuf.equals(currentBuf)) {
            const beforeState = JSON.parse(originalBuf.toString('utf8').replace(/^\uFEFF/, ''));
            const afterState = JSON.parse(currentBuf.toString('utf8').replace(/^\uFEFF/, ''));
            if (isHarnessOwnedStateCallAppend(beforeState, afterState, state)) {
              stateEntry.content = currentBuf;
            }
          }
        }
      }
    } catch {
      // best-effort harness state append detection
    }
    const restored = restoreProtectedAiFiles(cwd, protectedSnapshot, {
      logger,
      stageLabel,
    });
    const afterFingerprint =
      git && typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes })
        : null;
    const fingerprintChanged = Boolean(
      beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint,
    );
    if (fingerprintChanged || restored.length > 0) {
      try {
        if (typeof ctx.ensureReviewMetrics === 'function') {
          const metrics = ctx.ensureReviewMetrics();
          if (fingerprintChanged) metrics.sourceGuardTriggered += 1;
          if (restored.length > 0) metrics.protectedAiRestoredCount += restored.length;
        } else {
          state.reviewMetrics = state.reviewMetrics && typeof state.reviewMetrics === 'object'
            ? state.reviewMetrics
            : { sourceGuardTriggered: 0, protectedAiRestoredCount: 0 };
          if (fingerprintChanged) state.reviewMetrics.sourceGuardTriggered = (state.reviewMetrics.sourceGuardTriggered || 0) + 1;
          if (restored.length > 0) state.reviewMetrics.protectedAiRestoredCount = (state.reviewMetrics.protectedAiRestoredCount || 0) + restored.length;
        }
      } catch {
        // ignore metrics failure
      }
      saveState(cwd, state);
      throw createTypedError(
        `DeepSeek modified repository files outside .super-orch/runtime/ during ${stageLabel} (read-only deploy guard); restored protected files and refusing to continue deploy.`,
        { kind: 'non_retryable', retryable: false },
      );
    }
    if (callError) throw callError;
    return callResult?.text ?? '';
  };
}

async function drainDeploySafetyPoint(ctx) {
  if (typeof ctx.drainBtwQueue !== 'function') return { restart: false };
  const { isDone } = ctx;
  const finished = typeof isDone === 'function' && isDone('archive') ? 'archive' : null;
  const btw = await ctx.drainBtwQueue({
    justFinishedStep: finished,
    nextPlannedStep: 'deploy',
  });
  return btw || { restart: false };
}

/**
 * Stage 8 thin wrapper around the independent deploy engine. Owns state.json
 * persistence, btw cancellation, readonly coder guards, report section updates,
 * summary refresh, archive refresh, and needs_human pause signaling.
 */
export async function runStage8Deploy(ctx) {
  const { cwd, config, state, logger, git, isDone } = ctx;

  const btw = await drainDeploySafetyPoint(ctx);
  if (btw.restart) return { restart: true };

  const deployRequested = config?.deploy === true;
  const cancelled = state.deployCancelledByBtw === true;

  const enterSkipped = (reason) => {
    state.deployEnabled = false;
    state.deployStatus = 'skipped';
    state.deployNeedsHuman = null;
    state.deployGateApproved = false;
    state.deployGateApprovalFingerprint = null;
    state.deployCommit = null;
    state.deployRollbackRef = null;
    state.deployTarget = state.deployTarget || null;
    state.deploySummary = {
      status: 'skipped',
      reason,
      at: new Date().toISOString(),
    };
    state.currentStep = 'deploy';
    for (const artifact of ['deploy-preview.md', 'deploy-report.md']) {
      try {
        const target = getRuntimePath(cwd, artifact);
        if (fs.existsSync(target) && fs.statSync(target).isFile()) fs.unlinkSync(target);
      } catch {
        // best-effort stale deploy artifact cleanup
      }
      if (state.archiveDir) {
        try {
          const archiveAbs = path.isAbsolute(state.archiveDir)
            ? state.archiveDir
            : path.resolve(cwd, state.archiveDir);
          const archivedTarget = path.join(archiveAbs, artifact);
          if (fs.existsSync(archivedTarget) && fs.statSync(archivedTarget).isFile()) {
            fs.unlinkSync(archivedTarget);
          }
        } catch {
          // best-effort stale archive cleanup
        }
      }
    }
    recordStepResult(state, 'deploy', { skipped: true, reason });
    persistDeployTerminalState(ctx, { syncReport: true, onlyIfMarkerExists: true });
    if (logger && typeof logger.info === 'function') {
      logger.info(`[deploy] Skipped (${reason}).`);
    }
    return { restart: false, status: 'skipped', reason };
  };

  // Cancellation / --no-deploy override always wins, even over a prior terminal deploy state.
  if (cancelled || !deployRequested) {
    if (!cancelled && isDone('deploy') && state.deployStatus === 'skipped' && !state.deployNeedsHuman) {
      return { restart: false, status: 'skipped', skippedExisting: true };
    }
    return enterSkipped(cancelled ? 'cancelled_by_btw' : 'deploy_disabled');
  }
  state.deployEnabled = true;

  // A deploy command may already have run before an AI Check/Diagnose error; never auto-retry it.
  if (
    state.deployNeedsHuman &&
    (state.deployNeedsHuman.phase === 'rollback' || state.deployNeedsHuman.phase === 'post_deploy')
  ) {
    state.deployStatus = 'failed';
    state.status = 'needs_human';
    state.currentStep = 'deploy';
    saveState(cwd, state);
    const message =
      state.deployNeedsHuman.phase === 'rollback'
        ? 'Previous deploy rollback failed; refusing to re-run deploy on resume. Fix the issue and run `super-orch --rollback`.'
        : 'Previous deploy execution already ran commands and then failed during AI Check/Diagnose; refusing to auto-retry deploy on resume. Inspect deploy-report.md and run `super-orch --rollback` or start a new run.';
    if (logger && typeof logger.err === 'function') logger.err(`[deploy] ${message}`);
    const err = new Error(message);
    err.needsHuman = true;
    err.retryable = false;
    err.deployHuman = true;
    throw err;
  }

  const terminalStatuses = new Set(['passed', 'rolled_back']);
  if (
    typeof isDone === 'function' &&
    isDone('deploy') &&
    terminalStatuses.has(state.deployStatus) &&
    !state.deployNeedsHuman
  ) {
    return { restart: false, status: state.deployStatus, skippedExisting: true };
  }

  const redactValues = currentRedactionValues(ctx);
  const onAiCheck =
    typeof ctx.callOpencode === 'function'
      ? createReadonlyDeployCoder(ctx, 'deploy_ai_check', (context) =>
          PROMPTS.coderDeployAiCheck({
            aiCheck: context.aiCheck,
            metadata: context.metadata,
            target: context.target,
            commit: context.commit,
            branch: context.branch,
            planFileRel: context.planFileRel,
            deploySteps: context.deploySteps,
            healthSteps: context.healthSteps,
          }),
        )
      : null;
  const onDiagnose =
    typeof ctx.callOpencode === 'function'
      ? createReadonlyDeployCoder(ctx, 'deploy_diagnose', (context) =>
          PROMPTS.coderDeployDiagnose({
            failedStage: context.failedStage,
            failedCommand: context.failedCommand,
            exitCode: context.exitCode,
            timedOut: context.timedOut,
            errors: context.errors,
            metadata: context.metadata,
            target: context.target,
            commit: context.commit,
            branch: context.branch,
            planFileRel: context.planFileRel,
            deploySteps: context.deploySteps,
            healthSteps: context.healthSteps,
          }),
        )
      : null;

  let result;
  try {
    result = await runDeployEngine({
      cwd,
      config,
      approved: state.deployGateApproved === true,
      approvedFingerprint: state.deployGateApprovalFingerprint || null,
      git,
      logger,
      redactValues,
      onAiCheck,
      onDiagnose,
      now: new Date(),
    });
  } catch (err) {
    state.deployGateApproved = false;
    state.deployGateApprovalFingerprint = null;
    const failedResult = err && typeof err === 'object' ? err.deployResult : null;
    if (failedResult && typeof failedResult === 'object') {
      const errors = Array.isArray(failedResult.errors) ? failedResult.errors.filter(Boolean) : [String(err?.message || err)];
      const failedStage = failedResult.failedStage || 'ai_check';
      state.deployTarget =
        failedResult.target || failedResult.planInfo?.metadata?.environment || state.deployTarget || null;
      state.deployCommit = failedResult.commit || state.deployCommit || null;
      state.deployRollbackRef =
        failedResult.rollbackRef || failedResult.commit || state.deployRollbackRef || null;
      if (failedResult.planInfo?.planFileRel) {
        state.deployPlanFile = failedResult.planInfo.planFileRel;
      }
      state.deployStatus = 'failed';
      state.deployNeedsHuman = {
        kind: 'deploy_failed',
        phase: 'post_deploy',
        failedStage,
        failedCommand: failedResult.failedCommand || null,
        exitCode: failedResult.exitCode ?? null,
        timedOut: Boolean(failedResult.timedOut),
        errors,
        diagnose: failedResult.diagnose || null,
        previewPath: failedResult.previewPath || null,
        reportPath: failedResult.reportPath || null,
        at: new Date().toISOString(),
        hint: '部署命令可能已执行，但 AI Check/Diagnose 失败；不会自动重试部署。请查看 deploy-report.md，然后运行 super-orch --rollback 或重新开始运行',
      };
      state.deploySummary = {
        status: 'failed',
        failedStage,
        failedCommand: failedResult.failedCommand || null,
        exitCode: failedResult.exitCode ?? null,
        target: state.deployTarget || null,
        commit: state.deployCommit || null,
        error: errors[0] || 'deploy failed',
        at: new Date().toISOString(),
      };
      state.currentStep = 'deploy';
      state.status = 'needs_human';
      recordStepResult(state, 'deploy', {
        status: 'failed',
        target: state.deployTarget || null,
        commit: state.deployCommit || null,
        failedStage,
        failedCommand: failedResult.failedCommand || null,
        exitCode: failedResult.exitCode ?? null,
        reportPath: failedResult.reportPath || null,
      });
      try {
        persistDeployTerminalState(ctx, {
          syncReport: true,
          planFileRel: failedResult.planInfo?.planFileRel || state.deployPlanFile || null,
          includeFormalReport: false,
          extraRedactValues: currentRedactionValues(ctx),
        });
      } catch {
        saveState(cwd, state);
      }
      try {
        err.needsHuman = true;
        err.deployHuman = true;
      } catch {
        // ignore read-only error object
      }
    } else {
      saveState(cwd, state);
    }
    throw err;
  }
  state.deployGateApproved = false;
  state.deployGateApprovalFingerprint = null;

  const planInfo = result.planInfo || null;
  const target = result.target || planInfo?.metadata?.environment || state.deployTarget || null;
  const commit = result.commit || state.deployCommit || null;
  const branch = result.branch || null;
  const effectiveRedactValues = [
    ...new Set([
      ...(Array.isArray(redactValues) ? redactValues : []),
      ...(Array.isArray(result.redactValues) ? result.redactValues : []),
    ]),
  ];
  state.deployTarget = target;
  state.deployCommit = commit;
  state.deployRollbackRef = result.rollbackRef || commit || state.deployRollbackRef || null;
  const planFileRel = planInfo?.planFileRel || null;
  if (planFileRel) state.deployPlanFile = planFileRel;
  const shouldSyncReport = Boolean(
    result.previewPath ||
      result.reportPath ||
      ['passed', 'failed', 'gate'].includes(result.status),
  );

  if (result.status === 'gate') {
    const gateDetails = buildGatePreviewDetails({
      planInfo,
      target,
      commit,
      branch,
      redactValues: effectiveRedactValues,
    });
    state.deployStatus = 'needs_human';
    state.deployNeedsHuman = {
      kind: 'deploy_gate',
      gate: 'gated',
      target,
      branch,
      commit,
      riskLevel: gateDetails.riskLevel,
      summary: gateDetails.summary,
      previewPath: result.previewPath || null,
      reportPath: result.reportPath || null,
      approvalFingerprint: result.approvalFingerprint || null,
      at: new Date().toISOString(),
      hint: '审查 deploy-preview.md 后运行 super-orch --resume 单次放行本次部署；部署默认不自动执行',
    };
    state.deploySummary = {
      status: 'gate',
      gate: 'gated',
      target,
      branch,
      commit,
      riskLevel: gateDetails.riskLevel,
      summary: gateDetails.summary,
      previewPath: result.previewPath || null,
      at: new Date().toISOString(),
    };
    state.currentStep = 'deploy';
    state.status = 'needs_human';
    persistDeployTerminalState(ctx, {
      syncReport: shouldSyncReport,
      planFileRel,
      includeFormalReport: false,
      extraRedactValues: effectiveRedactValues,
    });
    const previewRel = result.previewPath || getRuntimeRelPath(cwd, 'deploy-preview.md');
    const previewBlock = redactSecretValues(
      [
        '🙋 [部署门控] 等待人工确认（未执行部署）',
        `- 目标环境: ${target || 'unspecified'}`,
        `- 当前分支: ${branch || 'n/a'}`,
        `- 当前 Commit: ${commit || 'n/a'}`,
        `- 风险等级: ${gateDetails.riskLevel}`,
        `- 变更风险说明: ${gateDetails.releaseChanges}`,
        `- 部署命令 (${gateDetails.deployCommands.length}): ${gateDetails.deployCommands.map((step, idx) => `${idx + 1}. ${formatCommandSummary(step)}`).join(' | ') || 'none'}`,
        `- 回滚命令 (${gateDetails.rollbackCommands.length}): ${gateDetails.rollbackCommands.map((step, idx) => `${idx + 1}. ${formatCommandSummary(step)}`).join(' | ') || 'none'}`,
        `- 预览文件: ${previewRel}`,
        '审查 deploy-preview.md 后运行 super-orch --resume 单次放行本次部署；部署默认不自动执行。',
      ].join('\n'),
      effectiveRedactValues,
    );
    if (logger && typeof logger.block === 'function') logger.block(`\n${previewBlock}`);
    else if (logger && typeof logger.info === 'function') logger.info(previewBlock);
    const message = `Deploy gate requires approval: review ${result.previewPath || getRuntimeRelPath(cwd, 'deploy-preview.md')} then run \`super-orch --resume\` (single-use approval).`;
    const safeMessage = redactSecretValues(message, effectiveRedactValues);
    if (logger && typeof logger.warn === 'function') logger.warn(`[deploy] ${safeMessage}`);
    const err = new Error(safeMessage);
    err.needsHuman = true;
    err.retryable = false;
    err.deployHuman = true;
    throw err;
  }

  if (result.status === 'blocked') {
    const kind = result.blockedKind || 'deploy_plan_blocked';
    const errors = Array.isArray(result.errors) ? [...result.errors] : [];
    const hints = {
      deploy_plan_blocked:
        '修复 plan.md ## Deploy Plan / deploy-plan.md 合规问题（或使用 --no-deploy）后运行 super-orch --resume',
      deploy_dirty_tree:
        '提交或清理工作区未提交改动（git commit / git stash）后运行 super-orch --resume；部署会重新解析当前 HEAD 作为 deployCommit',
      deploy_env_blocked:
        '填写 .super-orch/runtime/live-inputs.local.env / .super-orch/live-tests/local/profiles.local.env 中缺失键后运行 super-orch --resume',
      deploy_branch_mismatch:
        '切换到 BranchConstraint 允许的分支后运行 super-orch --resume（或调整 deploy-plan.md BranchConstraint）',
    };
    state.deployStatus = 'needs_human';
    state.deployNeedsHuman = {
      kind,
      target,
      commit,
      errors,
      ...(Array.isArray(result.missingEnvKeys) && result.missingEnvKeys.length > 0
        ? { missingEnvKeys: [...result.missingEnvKeys] }
        : {}),
      ...(result.statusShort ? { statusShort: result.statusShort } : {}),
      ...(result.branch ? { branch: result.branch } : {}),
      previewPath: result.previewPath || null,
      reportPath: result.reportPath || null,
      at: new Date().toISOString(),
      hint: hints[kind] || '处理部署前置条件后运行 super-orch --resume',
    };
    state.deploySummary = {
      status: 'blocked',
      kind,
      target,
      commit,
      errors: errors.slice(0, 6),
      at: new Date().toISOString(),
    };
    state.currentStep = 'deploy';
    state.status = 'needs_human';
    persistDeployTerminalState(ctx, {
      syncReport: shouldSyncReport,
      planFileRel,
      includeFormalReport: false,
      extraRedactValues: effectiveRedactValues,
    });
    const message = `Deploy blocked (${kind}): ${errors[0] || state.deployNeedsHuman.hint}`;
    const safeMessage = redactSecretValues(message, effectiveRedactValues);
    if (logger && typeof logger.warn === 'function') logger.warn(`[deploy] ${safeMessage}`);
    const err = new Error(safeMessage);
    err.needsHuman = true;
    err.retryable = false;
    err.deployHuman = true;
    throw err;
  }

  if (result.status === 'failed') {
    const errors = Array.isArray(result.errors) ? [...result.errors] : [];
    const failedStage = result.failedStage || 'deploy';
    state.deployStatus = 'failed';
    state.deployNeedsHuman = {
      kind: 'deploy_failed',
      failedStage,
      failedCommand: result.failedCommand || null,
      exitCode: result.exitCode ?? null,
      timedOut: Boolean(result.timedOut),
      errors,
      diagnose: result.diagnose || null,
      previewPath: result.previewPath || null,
      reportPath: result.reportPath || null,
      at: new Date().toISOString(),
      hint: '部署或健康检查失败；未自动修改代码、重试或回滚。修复后运行 super-orch --resume 重试，或运行 super-orch --rollback 执行显式回滚',
    };
    state.deploySummary = {
      status: 'failed',
      failedStage,
      failedCommand: result.failedCommand || null,
      exitCode: result.exitCode ?? null,
      target,
      commit,
      error: errors[0] || 'deploy failed',
      at: new Date().toISOString(),
    };
    state.currentStep = 'deploy';
    state.status = 'needs_human';
    recordStepResult(state, 'deploy', {
      status: 'failed',
      target,
      commit,
      failedStage,
      failedCommand: result.failedCommand || null,
      exitCode: result.exitCode ?? null,
      timedOut: Boolean(result.timedOut),
      reportPath: result.reportPath || null,
    });
    persistDeployTerminalState(ctx, {
      syncReport: shouldSyncReport,
      planFileRel,
      includeFormalReport: false,
      extraRedactValues: effectiveRedactValues,
    });
    const message = `Deploy failed at ${failedStage}${result.failedCommand ? ` (${String(result.failedCommand).split(/\r?\n/)[0]})` : ''}: ${errors[0] || 'unknown error'}. Nothing was auto-fixed or rolled back; inspect deploy-report.md, fix, then run \`super-orch --resume\` to retry or \`super-orch --rollback\` to roll back explicitly.`;
    const safeMessage = redactSecretValues(message, effectiveRedactValues);
    if (logger && typeof logger.err === 'function') logger.err(`[deploy] ${safeMessage}`);
    const err = new Error(safeMessage);
    err.needsHuman = true;
    err.retryable = false;
    err.deployHuman = true;
    throw err;
  }

  if (result.status === 'passed') {
    state.deployStatus = 'passed';
    state.deployNeedsHuman = null;
    state.deploySummary = {
      status: 'passed',
      target,
      commit,
      rollbackRef: result.rollbackRef || commit || null,
      commandCount: Array.isArray(result.deploySteps) ? result.deploySteps.length : 0,
      healthCount: Array.isArray(result.healthSteps) ? result.healthSteps.length : 0,
      ...(result.aiCheckResult
        ? { aiCheckOk: Boolean(result.aiCheckResult.ok), aiCheckSummary: result.aiCheckResult.summary || '' }
        : {}),
      at: new Date().toISOString(),
    };
    state.currentStep = 'deploy';
    recordStepResult(state, 'deploy', {
      status: 'passed',
      target,
      commit,
      rollbackRef: result.rollbackRef || commit || null,
      commandCount: Array.isArray(result.deploySteps) ? result.deploySteps.length : 0,
      healthCount: Array.isArray(result.healthSteps) ? result.healthSteps.length : 0,
      ...(result.aiCheckResult ? { aiCheckOk: Boolean(result.aiCheckResult.ok) } : {}),
      reportPath: result.reportPath || null,
    });
    persistDeployTerminalState(ctx, {
      syncReport: shouldSyncReport,
      planFileRel,
      extraRedactValues: effectiveRedactValues,
    });
    if (logger && typeof logger.ok === 'function') {
      logger.ok(
        `[deploy] 部署通过 (target=${target || 'n/a'}, commit=${commit ? commit.slice(0, 12) : 'n/a'})`,
      );
    }
    return { restart: false, status: 'passed', result };
  }

  const unexpected = `Unexpected deploy engine status: ${result.status}`;
  const err = createTypedError(unexpected, { kind: 'non_retryable', retryable: false });
  throw err;
}
