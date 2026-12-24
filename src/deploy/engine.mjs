import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getRuntimePath } from '../paths.mjs';
import { redactSecretValues } from '../live-verify.mjs';
import { createGitGuard } from '../git-guard.mjs';
import {
  inspectDeployPlan,
  inspectDeployPlanIndex,
  validateDeployPlanRelPath,
} from './plan.mjs';
import {
  getCurrentGitBranch,
  resolveDeployCommandEnv,
  runDeployPreflight,
} from './preflight.mjs';
import {
  runCommandSteps,
  writeDeployPreview,
  writeDeployReport,
} from './runner.mjs';

function normalizeNow(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  if (typeof now === 'string' || typeof now === 'number') {
    const parsed = new Date(now);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function getRollbackCommit(cwd, git) {
  try {
    if (git && typeof git.getHeadCommit === 'function') {
      const out = git.getHeadCommit(cwd);
      if (out) return String(out).trim();
    }
  } catch {
    // fall through to direct git
  }
  try {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function readPlanText(cwd) {
  const planPath = getRuntimePath(cwd, 'plan.md');
  try {
    return fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
  } catch {
    return '';
  }
}

function resolveEnginePlan(
  cwd,
  config,
  planPath,
  {
    planTextOverride = null,
    planFileRelOverride = null,
    skipPlanIndexCheck = false,
  } = {},
) {
  const planText = readPlanText(cwd);
  const index = inspectDeployPlanIndex(planText, { cwd, config });
  const hasTextOverride = typeof planTextOverride === 'string';
  const hasFileOverride =
    typeof planFileRelOverride === 'string' && planFileRelOverride.trim().length > 0;
  const planIndexText = hasTextOverride || skipPlanIndexCheck ? '' : planText;
  if (hasTextOverride) {
    const options = { planTextOverride, skipProfileCompose: true };
    if (hasFileOverride) {
      const checked = validateDeployPlanRelPath(cwd, planFileRelOverride.trim());
      options.planFilePath = checked.valid ? checked.relPath : planFileRelOverride.trim();
    } else if (typeof planPath === 'string' && planPath.trim()) {
      options.planFilePath = planPath.trim();
    } else if (index.planFileRel) {
      options.planFilePath = index.planFileRel;
    }
    const info = inspectDeployPlan(cwd, planIndexText, config, options);
    return {
      planText,
      index,
      info,
      explicitDeployPlanPath: true,
      skipPlanIndexCheck: true,
    };
  }
  let overrideOptions = {};
  if (hasFileOverride) {
    const checked = validateDeployPlanRelPath(cwd, planFileRelOverride.trim());
    const rel = checked.valid ? checked.relPath : planFileRelOverride.trim();
    overrideOptions = { planFileRel: rel };
    const info = inspectDeployPlan(cwd, planIndexText, config, overrideOptions);
    return {
      planText,
      index,
      info,
      explicitDeployPlanPath: true,
      skipPlanIndexCheck: Boolean(skipPlanIndexCheck),
    };
  }
  if (typeof planPath === 'string' && planPath.trim()) {
    const trimmed = planPath.trim();
    const resolvedAbs = path.resolve(cwd, trimmed);
    const runtimePlanAbs = getRuntimePath(cwd, 'plan.md');
    const looksLikePlanDoc =
      resolvedAbs.toLowerCase() === runtimePlanAbs.toLowerCase() || /(?:^|[\\/])plan\.md$/i.test(trimmed);
    if (looksLikePlanDoc) {
      let planDocText = planText;
      try {
        if (fs.existsSync(resolvedAbs) && fs.statSync(resolvedAbs).isFile()) {
          planDocText = fs.readFileSync(resolvedAbs, 'utf8');
        }
      } catch {
        // keep runtime plan text
      }
      const planIndex = inspectDeployPlanIndex(planDocText, { cwd, config });
      const info = inspectDeployPlan(cwd, skipPlanIndexCheck ? '' : planDocText, config);
      return {
        planText: planDocText,
        index: planIndex,
        info,
        explicitDeployPlanPath: false,
        skipPlanIndexCheck: Boolean(skipPlanIndexCheck),
      };
    }
    let relOverride = trimmed;
    if (path.isAbsolute(trimmed)) {
      const rel = path.relative(path.resolve(cwd), path.resolve(cwd, trimmed));
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        relOverride = rel.replace(/\\/g, '/');
      }
    }
    overrideOptions = { planFilePath: relOverride };
  }
  const info = inspectDeployPlan(cwd, planIndexText, config, overrideOptions);
  return {
    planText,
    index,
    info,
    explicitDeployPlanPath: Boolean(overrideOptions.planFilePath),
    skipPlanIndexCheck: Boolean(skipPlanIndexCheck),
  };
}

function isActivePlan(index, info) {
  return Boolean(index?.enabled || info?.exists);
}

function planInfoForReport(info, { forceSafe = false } = {}) {
  if (!info) return info;
  const hasSecretWarnings = Array.isArray(info.secretWarnings) && info.secretWarnings.length > 0;
  if (!forceSafe && info.ready === true && !hasSecretWarnings && !info.hasPlaceholder) {
    return info;
  }
  return {
    ...info,
    releaseChanges: '',
    deployCommands: [],
    healthCommands: [],
    rollbackCommands: [],
    commands: [],
    healthChecks: [],
    rollback: [],
    aiCheck: null,
    rawText: '',
  };
}

function makeFailureResult({
  status = 'failed',
  blockedKind = null,
  errors = [],
  planInfo = null,
  commit = null,
  branch = null,
  target = null,
  failedStage = null,
  failedCommand = null,
  exitCode = null,
  timedOut = false,
  deploySteps = [],
  healthSteps = [],
  rollbackSteps = [],
  aiCheckResult = null,
  diagnose = null,
  previewPath = null,
  redactValues = [],
  approvalFingerprint = null,
}) {
  return {
    ok: false,
    status,
    blockedKind,
    needsHuman: true,
    errors: errors.map(String),
    failedStage,
    failedCommand,
    exitCode,
    timedOut,
    commit,
    branch,
    target: target || planInfo?.metadata?.environment || 'unspecified',
    rollbackRef: commit,
    gate: planInfo?.effectiveGate || 'gated',
    planInfo,
    deploySteps,
    healthSteps,
    rollbackSteps,
    aiCheckResult,
    diagnose,
    previewPath,
    reportPath: null,
    approvalFingerprint: approvalFingerprint || null,
    redactValues: Array.isArray(redactValues) ? redactValues : [],
  };
}

const AI_CHECK_NEGATIVE_RE =
  /(?:^|\b)(?:fail|failed|failure|error|errored|unhealthy|blocked|invalid|not\s+(?:ok|pass(?:ed)?|healthy|ready|successful)|不通过|未通过|失败|异常|错误|有问题)(?:\b|$)/i;
const AI_CHECK_POSITIVE_RE =
  /^\s*(?:ok|pass|passed|success|successful|healthy|通过|正常)(?:[\s.!！:：,;；-].*)?$/i;

function normalizeAiCheckOutput(raw, redactValues = []) {
  if (raw === true) return { ok: true, summary: 'AI Check passed', issues: [] };
  if (raw === false) return { ok: false, summary: 'AI Check failed', issues: [] };
  if (typeof raw === 'string') {
    const text = redactSecretValues(raw, redactValues);
    const parsed = extractJsonObject(text);
    if (parsed && typeof parsed === 'object') {
      const normalized = normalizeAiCheckOutput(parsed, redactValues);
      if (normalized.explicit) return normalized;
    }
    const trimmed = text.trim();
    const failed = AI_CHECK_NEGATIVE_RE.test(trimmed) || !AI_CHECK_POSITIVE_RE.test(trimmed);
    return {
      ok: !failed && trimmed.length > 0,
      summary: trimmed.slice(0, 800),
      issues: failed && trimmed ? [trimmed.slice(0, 800)] : [],
    };
  }
  if (raw && typeof raw === 'object') {
    let ok = raw.ok;
    let explicit = typeof ok === 'boolean';
    if (!explicit && typeof raw.passed === 'boolean') {
      ok = raw.passed;
      explicit = true;
    } else if (!explicit && typeof raw.success === 'boolean') {
      ok = raw.success;
      explicit = true;
    } else if (!explicit && typeof raw.status === 'string') {
      const status = raw.status.trim();
      if (/^(?:ok|pass|passed|success|successful|healthy|通过|正常)$/i.test(status)) {
        ok = true;
        explicit = true;
      } else if (/^(?:fail|failed|failure|error|unhealthy|blocked|失败|不通过|未通过|异常|错误)$/i.test(status)) {
        ok = false;
        explicit = true;
      }
    }
    const summary = redactSecretValues(String(raw.summary || raw.text || ''), redactValues);
    const issues = Array.isArray(raw.issues)
      ? raw.issues.map((item) => redactSecretValues(String(item), redactValues))
      : [];
    if (!explicit) {
      const summaryText = String(raw.summary || raw.text || '').trim();
      ok =
        Boolean(summaryText) &&
        !AI_CHECK_NEGATIVE_RE.test(summaryText) &&
        AI_CHECK_POSITIVE_RE.test(summaryText);
    }
    return { ok, summary, issues, explicit };
  }
  return { ok: false, summary: 'AI Check returned no result', issues: [], explicit: false };
}

export function computeDeployApprovalFingerprint({ commit, target, gate, planInfo }) {
  const payload = {
    commit: commit || null,
    target: target || null,
    gate: gate || null,
    planFileRel: planInfo?.planFileRel || null,
    deployCommands: planInfo?.deployCommands || [],
    healthCommands: planInfo?.healthCommands || [],
    rollbackCommands: planInfo?.rollbackCommands || [],
    envRequirements: planInfo?.envRequirements || [],
    aiCheck: planInfo?.aiCheck || null,
    aiDiagnose: planInfo?.aiDiagnose === true,
    requireCleanTree: planInfo?.effectiveRequireCleanTree !== false,
    metadata: planInfo?.metadata || {},
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function extractJsonObject(text) {
  const source = String(text ?? '');
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = fenced ? [fenced[1], source] : [source];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // keep trying
    }
  }
  return null;
}

function normalizeDiagnoseOutput(raw, redactValues = []) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const text = redactSecretValues(raw, redactValues);
    const parsed = extractJsonObject(text);
    if (parsed) {
      return {
        summary: redactSecretValues(String(parsed.summary || ''), redactValues),
        rootCause: redactSecretValues(String(parsed.rootCause || parsed.root_cause || ''), redactValues),
        suggestion: redactSecretValues(String(parsed.suggestion || parsed.handoff || parsed.fix || ''), redactValues),
        issues: Array.isArray(parsed.issues) ? parsed.issues.map((i) => redactSecretValues(String(i), redactValues)) : [],
      };
    }
    return { summary: text.trim().slice(0, 2000), rootCause: '', suggestion: '', issues: [] };
  }
  if (typeof raw === 'object') {
    return {
      summary: redactSecretValues(String(raw.summary || raw.text || ''), redactValues),
      rootCause: redactSecretValues(String(raw.rootCause || raw.root_cause || ''), redactValues),
      suggestion: redactSecretValues(String(raw.suggestion || raw.handoff || raw.fix || ''), redactValues),
      issues: Array.isArray(raw.issues)
        ? raw.issues.map((item) => redactSecretValues(String(item), redactValues))
        : [],
    };
  }
  return { summary: redactSecretValues(String(raw), redactValues), rootCause: '', suggestion: '', issues: [] };
}

function buildWriteData({
  cwd,
  planInfo,
  result,
  commit,
  branch,
  target,
  now,
  planFileRel,
  mode,
  redactValues,
  runtimeOutDir = null,
}) {
  const reportPath = writeDeployReport(
    cwd,
    {
      planInfo,
      result,
      commit,
      branch,
      target,
      now,
      planFileRel,
      mode,
      redactValues,
    },
    runtimeOutDir ? { outDir: runtimeOutDir } : {},
  );
  return reportPath;
}

async function maybeDiagnose({ cwd, planInfo, config, resultContext, onDiagnose, redactValues }) {
  const info = planInfo;
  const aiDiagnose = info?.aiDiagnose === true || config?.deployAiDiagnose === true;
  if (!onDiagnose || typeof onDiagnose !== 'function' || !aiDiagnose) return null;
  try {
    const raw = await onDiagnose({
      cwd,
      planInfo: info,
      planFileRel: info?.planFileRel || null,
      metadata: info?.metadata || {},
      target: info?.metadata?.environment || 'unspecified',
      commit: resultContext.commit,
      branch: resultContext.branch,
      failedStage: resultContext.failedStage,
      failedCommand: resultContext.failedCommand,
      exitCode: resultContext.exitCode,
      timedOut: Boolean(resultContext.timedOut),
      errors: resultContext.errors || [],
      deploySteps: resultContext.deploySteps || [],
      healthSteps: resultContext.healthSteps || [],
    });
    return normalizeDiagnoseOutput(raw, redactValues);
  } catch (err) {
    if (err?.errorKind === 'non_retryable' || err?.retryable === false) throw err;
    return {
      summary: redactSecretValues(err?.message || String(err), redactValues),
      rootCause: '',
      suggestion: '',
      issues: [],
    };
  }
}

/**
 * Standalone deterministic deploy engine. Decoupled from pipeline state.
 * Fail-closed: validates the plan a second time, enforces production hard locks,
 * executes deploy commands then health checks in order, never auto-edits code or
 * auto-retries/auto-rolls back on failure.
 */
export async function runDeployEngine({
  cwd,
  planPath = null,
  planTextOverride = null,
  planFileRelOverride = null,
  skipPlanIndexCheck = false,
  envName = null,
  runtimeOutDir = null,
  config = null,
  extraEnv = null,
  redactValues = [],
  approved = false,
  approvedFingerprint = null,
  git: gitInput = null,
  logger = null,
  onAiCheck = null,
  onDiagnose = null,
  now = new Date(),
  processEnv = process.env,
  mainRepoRoot = null,
} = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const git = gitInput || createGitGuard();
  const resolvedNow = normalizeNow(now);
  const inputRedactValues = Array.isArray(redactValues) ? [...redactValues] : [];
  const {
    index,
    info,
    explicitDeployPlanPath,
    skipPlanIndexCheck: resolvedSkipIndexCheck,
  } = resolveEnginePlan(resolvedCwd, config, planPath, {
    planTextOverride,
    planFileRelOverride,
    skipPlanIndexCheck,
  });
  const planFileRel = info?.planFileRel || index?.planFileRel || null;
  const baseTarget = info?.metadata?.environment || 'unspecified';

  const recordPreview = (commit, branch, redact = redactValues) => {
    try {
      return writeDeployPreview(
        resolvedCwd,
        {
          planInfo: info,
          commit,
          branch,
          target: baseTarget,
          now: resolvedNow,
          planFileRel,
          redactValues: Array.isArray(redact) ? redact : [],
        },
        runtimeOutDir ? { outDir: runtimeOutDir } : {},
      );
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[deploy] Failed to write deploy-preview.md: ${err?.message || err}`);
      }
      return null;
    }
  };
  const recordReport = (result, { commit = null, branch = null, mode = 'deploy', redact = redactValues } = {}) => {
    const reportPath = buildWriteData({
      cwd: resolvedCwd,
      planInfo: planInfoForReport(info),
      result,
      commit,
      branch,
      target: baseTarget,
      now: resolvedNow,
      planFileRel,
      mode,
      redactValues: redact,
      runtimeOutDir,
    });
    result.reportPath = reportPath;
    return reportPath;
  };

  const skipIndexGate = Boolean(resolvedSkipIndexCheck);
  const planGateBlocked = skipIndexGate
    ? !info.exists
    : explicitDeployPlanPath
      ? !info.exists
      : !isActivePlan(index, info) || !index.enabled || !info.exists;
  if (planGateBlocked) {
    const errors = [
      ...(explicitDeployPlanPath ? [] : index?.errors || []),
      ...(!explicitDeployPlanPath && !index?.enabled && !skipIndexGate
        ? ['plan.md ## Deploy Plan is missing or not enabled (Enabled: true required)']
        : []),
      ...(info.exists ? [] : [`Deploy plan file not found: ${planFileRel || '.super-orch/runtime/deploy-plan.md'}`]),
      ...(explicitDeployPlanPath ? info?.errors || [] : []),
    ];
    const failed = makeFailureResult({
      status: 'blocked',
      blockedKind: 'deploy_plan_blocked',
      errors: [...new Set(errors)],
      planInfo: info,
      target: baseTarget,
      redactValues: inputRedactValues,
    });
    recordReport(failed, { redact: inputRedactValues });
    failed.ok = false;
    return failed;
  }

  if (!info.ready) {
    const failed = makeFailureResult({
      status: 'blocked',
      blockedKind: 'deploy_plan_blocked',
      errors: [
        ...new Set([
          ...(explicitDeployPlanPath ? [] : index.errors || []),
          ...(info.errors || []),
        ]),
      ],
      planInfo: info,
      target: baseTarget,
      redactValues: inputRedactValues,
    });
    recordReport(failed, { redact: inputRedactValues });
    return failed;
  }

  if (info.aiCheck && info.aiDiagnose && typeof onAiCheck !== 'function') {
    const failed = makeFailureResult({
      status: 'blocked',
      blockedKind: 'deploy_plan_blocked',
      errors: [
        'AI Check requires a runtime readonly onAiCheck callback when AiDiagnose=true; refusing to silently skip AI Check',
      ],
      planInfo: info,
      target: baseTarget,
      redactValues: inputRedactValues,
    });
    recordReport(failed, { redact: inputRedactValues });
    return failed;
  }

  const preflight = runDeployPreflight({
    cwd: resolvedCwd,
    planInfo: info,
    config,
    git,
    envName,
    processEnv: {
      ...(processEnv || process.env || {}),
      ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
    },
    mainRepoRoot,
  });
  const commit = preflight.deployCommit || null;
  const branch = preflight.branch || null;
  const mergedRedact = [...new Set([...(Array.isArray(redactValues) ? redactValues : []), ...(preflight.redactValues || [])])];
  const approvalFingerprint = computeDeployApprovalFingerprint({
    commit,
    target: baseTarget,
    gate: info.effectiveGate,
    planInfo: info,
  });
  const mergedEnv = {
    ...(preflight.extraEnv || {}),
    ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
  };

  if (!preflight.ok) {
    const failed = makeFailureResult({
      status: 'blocked',
      blockedKind: preflight.blockedKind || 'deploy_plan_blocked',
      errors: preflight.errors,
      planInfo: info,
      commit,
      branch,
      target: baseTarget,
      approvalFingerprint,
      redactValues: mergedRedact,
    });
    failed.missingEnvKeys = [...(preflight.missingEnvKeys || [])];
    failed.dirty = Boolean(preflight.dirty);
    failed.branchOk = preflight.branchOk !== false;
    failed.statusShort = preflight.statusShort || '';
    failed.deployCommit = commit;
    recordReport(failed, { commit, branch, redact: mergedRedact });
    return failed;
  }

  const previewPath = recordPreview(commit, branch, mergedRedact);
  const approvalValid =
    approved === true &&
    Boolean(approvedFingerprint) &&
    String(approvedFingerprint) === approvalFingerprint;

  if (info.effectiveGate === 'gated' && !approvalValid) {
    const gateResult = {
      ok: false,
      status: 'gate',
      blockedKind: 'deploy_gate',
      needsHuman: true,
      errors: [],
      gate: 'gated',
      commit,
      branch,
      target: baseTarget,
      rollbackRef: commit,
      planInfo: info,
      deploySteps: [],
      healthSteps: [],
      aiCheckResult: null,
      diagnose: null,
      previewPath,
      reportPath: null,
      approvalFingerprint,
      redactValues: mergedRedact,
    };
    recordReport(gateResult, { commit, branch, redact: mergedRedact });
    return gateResult;
  }

  const stepOptions = {
    timeoutMs:
      Number.isFinite(Number(config?.deployTimeoutMs)) && Number(config.deployTimeoutMs) > 0
        ? Math.trunc(Number(config.deployTimeoutMs))
        : 15 * 60 * 1000,
    env: mergedEnv,
    processEnv,
    logger,
    redactValues: mergedRedact,
  };

  const deployRun = await runCommandSteps(resolvedCwd, info.deployCommands, stepOptions);
  if (!deployRun.ok) {
    const failed = makeFailureResult({
      status: 'failed',
      errors: [
        ...preflight.warnings,
        deployRun.failedRes?.timedOut
          ? `Deploy command timed out: ${deployRun.failedCommand}`
          : `Deploy command failed (exit ${deployRun.failedRes?.exitCode ?? 1}): ${deployRun.failedCommand}`,
      ],
      planInfo: info,
      commit,
      branch,
      target: baseTarget,
      failedStage: 'deploy',
      failedCommand: deployRun.failedCommand,
      exitCode: deployRun.failedRes?.exitCode ?? 1,
      timedOut: Boolean(deployRun.failedRes?.timedOut),
      deploySteps: deployRun.results,
      previewPath,
      approvalFingerprint,
      redactValues: mergedRedact,
    });
    try {
      failed.diagnose = await maybeDiagnose({
        cwd: resolvedCwd,
        planInfo: info,
        config,
        resultContext: failed,
        onDiagnose,
        redactValues: mergedRedact,
      });
    } catch (err) {
      failed.errors = [...failed.errors, `Diagnose failed: ${err?.message || err}`];
      recordReport(failed, { commit, branch, redact: mergedRedact });
      try {
        err.deployResult = failed;
      } catch {
        // ignore read-only error attachment failure
      }
      throw err;
    }
    recordReport(failed, { commit, branch, redact: mergedRedact });
    if (logger && typeof logger.err === 'function') {
      logger.err(`[deploy] ${failed.errors[failed.errors.length - 1]}`);
    }
    return failed;
  }

  const healthRun = await runCommandSteps(resolvedCwd, info.healthCommands, stepOptions);
  if (!healthRun.ok) {
    const failed = makeFailureResult({
      status: 'failed',
      errors: [
        ...preflight.warnings,
        healthRun.failedRes?.timedOut
          ? `Health check command timed out: ${healthRun.failedCommand}`
          : `Health check command failed (exit ${healthRun.failedRes?.exitCode ?? 1}): ${healthRun.failedCommand}`,
      ],
      planInfo: info,
      commit,
      branch,
      target: baseTarget,
      failedStage: 'health',
      failedCommand: healthRun.failedCommand,
      exitCode: healthRun.failedRes?.exitCode ?? 1,
      timedOut: Boolean(healthRun.failedRes?.timedOut),
      deploySteps: deployRun.results,
      healthSteps: healthRun.results,
      previewPath,
      approvalFingerprint,
      redactValues: mergedRedact,
    });
    try {
      failed.diagnose = await maybeDiagnose({
        cwd: resolvedCwd,
        planInfo: info,
        config,
        resultContext: failed,
        onDiagnose,
        redactValues: mergedRedact,
      });
    } catch (err) {
      failed.errors = [...failed.errors, `Diagnose failed: ${err?.message || err}`];
      recordReport(failed, { commit, branch, redact: mergedRedact });
      try {
        err.deployResult = failed;
      } catch {
        // ignore read-only error attachment failure
      }
      throw err;
    }
    recordReport(failed, { commit, branch, redact: mergedRedact });
    if (logger && typeof logger.err === 'function') {
      logger.err(`[deploy] ${failed.errors[failed.errors.length - 1]}`);
    }
    return failed;
  }

  let aiCheckResult = null;
  if (info.aiCheck) {
    if (info.aiDiagnose) {
      if (typeof onAiCheck === 'function') {
        try {
          const raw = await onAiCheck({
            cwd: resolvedCwd,
            planInfo: info,
            planFileRel,
            metadata: info.metadata,
            aiCheck: info.aiCheck,
            target: baseTarget,
            commit,
            branch,
            deploySteps: deployRun.results,
            healthSteps: healthRun.results,
          });
          aiCheckResult = normalizeAiCheckOutput(raw, mergedRedact);
        } catch (err) {
          if (err?.errorKind === 'non_retryable' || err?.retryable === false) {
            const failed = makeFailureResult({
              status: 'failed',
              errors: [`AI Check failed: ${err?.message || String(err)}`],
              planInfo: info,
              commit,
              branch,
              target: baseTarget,
              failedStage: 'ai_check',
              failedCommand: 'AI Check',
              exitCode: 1,
              deploySteps: deployRun.results,
              healthSteps: healthRun.results,
              aiCheckResult: {
                ok: false,
                summary: redactSecretValues(err?.message || String(err), mergedRedact),
                issues: [redactSecretValues(err?.message || String(err), mergedRedact)],
              },
              previewPath,
              approvalFingerprint,
              redactValues: mergedRedact,
            });
            recordReport(failed, { commit, branch, redact: mergedRedact });
            try {
              err.deployResult = failed;
            } catch {
              // ignore read-only error attachment failure
            }
            throw err;
          }
          aiCheckResult = {
            ok: false,
            summary: redactSecretValues(err?.message || String(err), mergedRedact),
            issues: [redactSecretValues(err?.message || String(err), mergedRedact)],
          };
        }
        if (!aiCheckResult.ok) {
          const failed = makeFailureResult({
            status: 'failed',
            errors: [
              `AI Check failed${aiCheckResult.summary ? `: ${aiCheckResult.summary}` : ''}`,
            ],
            planInfo: info,
            commit,
            branch,
            target: baseTarget,
            failedStage: 'ai_check',
            failedCommand: 'AI Check',
            exitCode: 1,
            deploySteps: deployRun.results,
            healthSteps: healthRun.results,
            aiCheckResult,
            previewPath,
            approvalFingerprint,
            redactValues: mergedRedact,
          });
          try {
            failed.diagnose = await maybeDiagnose({
              cwd: resolvedCwd,
              planInfo: info,
              config,
              resultContext: failed,
              onDiagnose,
              redactValues: mergedRedact,
            });
          } catch (err) {
            failed.errors = [...failed.errors, `Diagnose failed: ${err?.message || err}`];
            recordReport(failed, { commit, branch, redact: mergedRedact });
            try {
              err.deployResult = failed;
            } catch {
              // ignore read-only error attachment failure
            }
            throw err;
          }
          recordReport(failed, { commit, branch, redact: mergedRedact });
          return failed;
        }
      }
    }
  }

  const passed = {
    ok: true,
    status: 'passed',
    blockedKind: null,
    needsHuman: false,
    errors: [],
    gate: info.effectiveGate,
    commit,
    branch,
    target: baseTarget,
    rollbackRef: commit,
    planInfo: info,
    deploySteps: deployRun.results,
    healthSteps: healthRun.results,
    aiCheckResult,
    diagnose: null,
    previewPath,
    reportPath: null,
    approvalFingerprint,
    redactValues: mergedRedact,
  };
  recordReport(passed, { commit, branch, redact: mergedRedact });
  if (logger && typeof logger.ok === 'function') {
    logger.ok(
      `[deploy] Deploy passed (${baseTarget}, commit ${commit ? commit.slice(0, 8) : 'n/a'}; commands=${deployRun.results.length}, health=${healthRun.results.length})`,
    );
  }
  return passed;
}

/**
 * Standalone deterministic rollback entry. Validates plan existence, no plaintext secrets,
 * and non-empty `## 5. Rollback Commands`, then executes rollback commands in order.
 */
export async function runDeployRollback({
  cwd,
  planPath = null,
  planTextOverride = null,
  planFileRelOverride = null,
  skipPlanIndexCheck = false,
  envName = null,
  runtimeOutDir = null,
  skipEnvCheck = false,
  explicitDeployPlanPath = false,
  config = null,
  extraEnv = null,
  redactValues = [],
  git: gitInput = null,
  logger = null,
  now = new Date(),
  processEnv = process.env,
  mainRepoRoot = null,
} = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const git = gitInput || createGitGuard();
  const resolvedNow = normalizeNow(now);
  const resolvedPlan = resolveEnginePlan(resolvedCwd, config, planPath, {
    planTextOverride,
    planFileRelOverride,
    skipPlanIndexCheck,
  });
  const { index, info } = resolvedPlan;
  const planFileRel = info?.planFileRel || index?.planFileRel || null;
  const baseTarget = info?.metadata?.environment || 'unspecified';
  const isStandaloneRollback = Boolean(
    planPath ||
      explicitDeployPlanPath ||
      resolvedPlan.explicitDeployPlanPath ||
      planTextOverride ||
      planFileRelOverride ||
      skipPlanIndexCheck ||
      config?.deployPlanFileExplicit,
  );

  const errors = [];
  if (!info.exists) {
    errors.push(`Deploy plan file not found: ${planFileRel || '.super-orch/runtime/deploy-plan.md'}`);
  }
  if (info.secretWarnings && info.secretWarnings.length > 0) {
    errors.push('Rollback refused: deploy plan contains plaintext credential warning(s)');
  }
  if (info.hasPlaceholder) {
    errors.push('Rollback refused: deploy plan contains unresolved placeholder markers');
  }
  if (info.exists && info.rollbackCommands.length === 0) {
    errors.push('Deploy plan has no ## 5. Rollback Commands to execute');
  }
  if (!isStandaloneRollback && !index?.enabled) {
    errors.push('Deploy plan is not enabled in plan.md ## Deploy Plan (Enabled: true required)');
  }
  if (errors.length === 0 && Array.isArray(info.errors) && info.errors.length > 0) {
    errors.push(...info.errors);
  }

  const redactBase = Array.isArray(redactValues) ? [...redactValues] : [];
  const writeRollbackReport = (result, { commit = null, branch = null, redact = redactBase } = {}) => {
    const reportPath = writeDeployReport(
      resolvedCwd,
      {
        planInfo: planInfoForReport(info, { forceSafe: true }),
        result,
        commit,
        branch,
        target: baseTarget,
        now: resolvedNow,
        planFileRel,
        mode: 'rollback',
        redactValues: redact,
      },
      runtimeOutDir ? { outDir: runtimeOutDir } : {},
    );
    result.reportPath = reportPath;
    return reportPath;
  };

  if (errors.length > 0) {
    const failed = makeFailureResult({
      status: 'failed',
      errors: [...new Set(errors)],
      planInfo: info,
      target: baseTarget,
    });
    failed.rollbackSteps = [];
    failed.rolledBack = false;
    failed.envCheckSkipped = false;
    failed.redactValues = [...redactBase];
    writeRollbackReport(failed, { redact: redactBase });
    return failed;
  }

  const envCtx = resolveDeployCommandEnv(resolvedCwd, info, config, {
    envName,
    processEnv: {
      ...(processEnv || process.env || {}),
      ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
    },
    mainRepoRoot,
  });
  const mergedRedact = [...new Set([...redactBase, ...(envCtx.redactValues || [])])];
  const missingEnvKeys = Array.isArray(envCtx.missingEnvKeys) ? [...envCtx.missingEnvKeys] : [];
  if (missingEnvKeys.length > 0 && skipEnvCheck !== true) {
    const failed = makeFailureResult({
      status: 'failed',
      errors: [
        `Rollback refused: missing required environment variable(s): ${missingEnvKeys.join(', ')} (fill .super-orch/runtime/live-inputs.local.env or .super-orch/deploy/local/<env>.local.env / profiles.local.env, or pass --skip-env-check to bypass deliberately; values are never logged)`,
      ],
      planInfo: info,
      target: baseTarget,
      failedStage: 'preflight_env',
    });
    failed.rollbackSteps = [];
    failed.rolledBack = false;
    failed.missingEnvKeys = missingEnvKeys;
    failed.envCheckSkipped = false;
    failed.redactValues = [...mergedRedact];
    writeRollbackReport(failed, { redact: mergedRedact });
    return failed;
  }
  const envCheckSkipped = skipEnvCheck === true;
  const envWarnings = [];
  if (envCheckSkipped) {
    envWarnings.push(
      missingEnvKeys.length > 0
        ? `Rollback env preflight skipped (--skip-env-check): missing required env key(s): ${missingEnvKeys.join(', ')}`
        : 'Rollback env preflight skipped (--skip-env-check)',
    );
  }
  const commit = getRollbackCommit(resolvedCwd, git);
  const branch = getCurrentGitBranch(resolvedCwd);

  const mergedEnv = {
    ...(envCtx.extraEnv || {}),
    ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
  };
  const rollbackRun = await runCommandSteps(resolvedCwd, info.rollbackCommands, {
    timeoutMs:
      Number.isFinite(Number(config?.deployTimeoutMs)) && Number(config.deployTimeoutMs) > 0
        ? Math.trunc(Number(config.deployTimeoutMs))
        : 15 * 60 * 1000,
    env: mergedEnv,
    processEnv,
    logger,
    redactValues: mergedRedact,
  });

  if (!rollbackRun.ok) {
    const failed = makeFailureResult({
      status: 'failed',
      errors: [
        rollbackRun.failedRes?.timedOut
          ? `Rollback command timed out: ${rollbackRun.failedCommand}`
          : `Rollback command failed (exit ${rollbackRun.failedRes?.exitCode ?? 1}): ${rollbackRun.failedCommand}`,
      ],
      planInfo: info,
      commit,
      branch,
      target: baseTarget,
      failedStage: 'rollback',
      failedCommand: rollbackRun.failedCommand,
      exitCode: rollbackRun.failedRes?.exitCode ?? 1,
      timedOut: Boolean(rollbackRun.failedRes?.timedOut),
      rollbackSteps: rollbackRun.results,
    });
    failed.rolledBack = false;
    failed.envCheckSkipped = envCheckSkipped;
    failed.missingEnvKeys = missingEnvKeys;
    failed.warnings = envWarnings;
    failed.redactValues = [...mergedRedact];
    writeRollbackReport(failed, { commit, branch, redact: mergedRedact });
    return failed;
  }

  const passed = {
    ok: true,
    status: 'rolled_back',
    rolledBack: true,
    blockedKind: null,
    needsHuman: false,
    errors: [],
    warnings: envWarnings,
    gate: info.effectiveGate,
    commit,
    branch,
    target: baseTarget,
    rollbackRef: commit,
    planInfo: info,
    deploySteps: [],
    healthSteps: [],
    rollbackSteps: rollbackRun.results,
    aiCheckResult: null,
    diagnose: null,
    previewPath: null,
    reportPath: null,
    envCheckSkipped,
    missingEnvKeys,
    redactValues: mergedRedact,
  };
  writeRollbackReport(passed, { commit, branch, redact: mergedRedact });
  if (logger && typeof logger.ok === 'function') {
    logger.ok(`[deploy] Rollback completed (commit ${commit ? commit.slice(0, 8) : 'n/a'})`);
  }
  return passed;
}


