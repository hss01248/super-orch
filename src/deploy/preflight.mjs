import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveDefaultLiveTestsDirRel } from '../paths.mjs';
import { resolveMainWorktreeRoot } from '../live-assets.mjs';
import { evaluateLiveInputReadiness } from '../live-verify.mjs';
import { createGitGuard } from '../git-guard.mjs';
import {
  SECRET_KEY_NAME_RE,
  deriveDeployEnvName,
  loadDeployEnvLayers,
} from './env-layers.mjs';

export function getCurrentGitBranch(cwd) {
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '').trim();
  } catch {
    return '';
  }
}

function globToRegExp(pattern) {
  const escaped = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export function branchMatchesConstraint(branch, constraint) {
  const raw = String(constraint ?? '').trim();
  if (!raw || /^(?:none|n\/a|any|\*|无)$/i.test(raw)) return true;
  const branchName = String(branch ?? '').trim();
  if (!branchName) return false;
  const regexMatch = raw.match(/^\/(.+)\/([a-z]*)$/i);
  if (regexMatch) {
    try {
      return new RegExp(regexMatch[1], regexMatch[2] || '').test(branchName);
    } catch {
      return false;
    }
  }
  const alternatives = raw
    .split(/[,\s|]+/)
    .map((item) => item.trim().replace(/^["'`]|["'`]$/g, ''))
    .filter(Boolean);
  if (alternatives.length === 0) return true;
  return alternatives.some((pattern) => {
    if (/[*?]/.test(pattern)) return globToRegExp(pattern).test(branchName);
    return branchName === pattern;
  });
}

function buildExtraEnvAndRedactions(envRequirements, mergedEnv, fileEnv = null) {
  const extraEnv = {};
  const redactValues = [];
  for (const item of Array.isArray(envRequirements) ? envRequirements : []) {
    const key = String(item?.key || '').trim();
    if (!key) continue;
    if (!Object.prototype.hasOwnProperty.call(mergedEnv || {}, key)) continue;
    const rawValue = mergedEnv[key];
    if (rawValue === undefined || rawValue === null || String(rawValue) === '') continue;
    extraEnv[key] = String(rawValue);
    if (item.secret || SECRET_KEY_NAME_RE.test(key)) {
      redactValues.push(String(rawValue));
    }
  }
  for (const source of [fileEnv, mergedEnv]) {
    if (!source || typeof source !== 'object') continue;
    for (const [key, rawValue] of Object.entries(source)) {
      if (!SECRET_KEY_NAME_RE.test(key)) continue;
      if (rawValue === undefined || rawValue === null) continue;
      const val = String(rawValue);
      if (val.trim().length >= 4 && !/^(?:1|true|false|yes|no|on|off)$/i.test(val.trim())) {
        redactValues.push(val);
      }
    }
  }
  return {
    extraEnv,
    redactValues: [...new Set(redactValues)],
  };
}

/**
 * Resolve layered local env sources for deploy commands and validate required env keys.
 */
export function resolveDeployCommandEnv(
  cwd,
  planInfo,
  config = null,
  { processEnv = process.env, mainRepoRoot = null, envName = null, extraEnv = null } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const effectiveEnvName = deriveDeployEnvName({ envName, planInfo });
  let layered = {
    env: {},
    fileEnv: {},
    files: [],
    layers: [],
    redactValues: [],
    enabledDeployLayers: false,
  };
  try {
    layered = loadDeployEnvLayers(resolvedCwd, {
      config,
      processEnv,
      extraEnv,
      envName: effectiveEnvName,
      explicitEnvName: envName,
      mainRepoRoot: mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd),
    });
  } catch {
    layered = {
      env: {},
      fileEnv: {},
      files: [],
      layers: [],
      redactValues: [],
      enabledDeployLayers: false,
    };
  }
  const mergedEnv = layered.env || {};
  const requirements = Array.isArray(planInfo?.envRequirements) ? planInfo.envRequirements : [];
  const readiness = evaluateLiveInputReadiness(
    { env: requirements },
    mergedEnv,
  );
  const { extraEnv: resolvedExtraEnv, redactValues: builtRedactValues } = buildExtraEnvAndRedactions(
    requirements,
    mergedEnv,
    layered.fileEnv,
  );
  const redactValues = [
    ...new Set([
      ...(Array.isArray(layered.redactValues) ? layered.redactValues : []),
      ...builtRedactValues,
    ]),
  ];
  return {
    layered,
    mergedEnv,
    extraEnv: resolvedExtraEnv,
    redactValues,
    readiness,
    missingEnvKeys: [...(readiness.missingEnvKeys || [])],
    requiredEnvKeys: requirements.filter((item) => item.required !== false).map((item) => item.key),
    envName: effectiveEnvName,
    enabledDeployLayers: Boolean(layered.enabledDeployLayers),
  };
}

function resolveHeadCommit(cwd, git) {
  try {
    if (git && typeof git.getHeadCommit === 'function') {
      const out = git.getHeadCommit(cwd);
      if (out) return String(out).trim();
    }
  } catch {
    // fall through to direct git read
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

/**
 * Deterministic deploy preflight: realtime HEAD, branch constraint, clean working tree,
 * and layered required env key readiness.
 */
export function runDeployPreflight({
  cwd,
  planInfo,
  config = null,
  git: gitInput = null,
  processEnv = process.env,
  mainRepoRoot = null,
  envName = null,
} = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const git = gitInput || createGitGuard();
  const errors = [];
  const warnings = [];
  let deployCommit = resolveHeadCommit(resolvedCwd, git);
  const branch = getCurrentGitBranch(resolvedCwd);
  const liveTestsDirRel = config?.liveTestsDir || resolveDefaultLiveTestsDirRel(resolvedCwd);
  const extraExcludes = [
    `${liveTestsDirRel}/local`,
    'profiles.local.env',
    'paths.local.json',
    'live-inputs.local.env',
    '.super-orch/deploy/local',
    '.super-orch/deploy/releases',
  ];
  if (
    !planInfo?.isProductionOrHighRisk &&
    typeof planInfo?.planFileRel === 'string' &&
    planInfo.planFileRel.trim()
  ) {
    extraExcludes.push(planInfo.planFileRel.trim());
  }

  const metadata = planInfo?.metadata || {};
  const branchConstraint = metadata.branchConstraint || null;
  let branchOk = true;
  if (branchConstraint && !branchMatchesConstraint(branch, branchConstraint)) {
    branchOk = false;
    errors.push(
      `Current branch "${branch || '(unknown)'}" does not match BranchConstraint "${branchConstraint}"`,
    );
  }

  let isGit = false;
  try {
    isGit = git && typeof git.isGitRepo === 'function' ? Boolean(git.isGitRepo(resolvedCwd)) : false;
  } catch {
    isGit = false;
  }
  let dirty = false;
  let dirtyCheckError = null;
  let statusShort = '';
  if (isGit) {
    try {
      if (typeof git.getStatusShort === 'function') {
        statusShort = String(git.getStatusShort(resolvedCwd, { extraExcludes }) || '').trim();
        dirty = statusShort.length > 0;
      } else if (typeof git.hasWorkingChanges === 'function') {
        dirty = Boolean(git.hasWorkingChanges(resolvedCwd, { extraExcludes }));
      }
    } catch (err) {
      dirtyCheckError = err?.message || String(err);
      dirty = false;
    }
  }

  const requireCleanTree = planInfo?.effectiveRequireCleanTree !== false;
  let dirtyBlocked = false;
  if (dirtyCheckError && requireCleanTree) {
    dirtyBlocked = true;
    errors.push(`Deploy failed to verify clean working tree (RequireCleanTree=true): ${dirtyCheckError}`);
  } else if (dirtyCheckError) {
    warnings.push(`Failed to check working tree cleanliness: ${dirtyCheckError}`);
  } else if (requireCleanTree && dirty) {
    dirtyBlocked = true;
    errors.push(
      `Deploy requires a clean working tree (RequireCleanTree=true)${statusShort ? `: ${statusShort.split(/\r?\n/).slice(0, 6).join(' | ')}` : ''}`,
    );
  } else if (!requireCleanTree && dirty) {
    warnings.push('Working tree is dirty but RequireCleanTree=false (non-production deploy allowed)');
  }

  const envCtx = resolveDeployCommandEnv(resolvedCwd, planInfo, config, {
    processEnv,
    mainRepoRoot: mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd),
    envName,
  });
  const envBlocked = envCtx.missingEnvKeys.length > 0;
  if (envBlocked) {
    errors.push(
      `Deploy environment is missing required env key(s): ${envCtx.missingEnvKeys.join(', ')} (fill .super-orch/runtime/live-inputs.local.env or .super-orch/deploy/local/<env>.local.env / profiles.local.env; values are never logged)`,
    );
  }

  let blockedKind = null;
  if (dirtyBlocked) blockedKind = 'deploy_dirty_tree';
  else if (envBlocked) blockedKind = 'deploy_env_blocked';
  else if (!branchOk) blockedKind = 'deploy_branch_mismatch';

  return {
    ok: errors.length === 0,
    blockedKind,
    errors,
    warnings,
    deployCommit,
    commit: deployCommit,
    branch,
    isGitRepo: isGit,
    dirty,
    statusShort,
    branchOk,
    envOk: !envBlocked,
    missingEnvKeys: [...envCtx.missingEnvKeys],
    extraEnv: envCtx.extraEnv,
    redactValues: envCtx.redactValues,
    envContext: envCtx,
  };
}
