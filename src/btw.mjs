import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadState, getRunLockPath } from './state.mjs';
import { mergeResumeConfig, resolveConfig } from './config.mjs';
import {
  detectSecretWarnings,
  evaluateLiveCoverage,
  inspectLiveVerificationPlan,
  isLiveVerifyPlanReady,
  resolveLiveCasesFile,
} from './live-verify.mjs';
import { inspectPrdDocument } from './prd.mjs';
import { createGitGuard } from './git-guard.mjs';
import {
  extractMarkdownSection,
  extractVerifyCommandsFromPlan,
  joinMarkdownH2,
  splitMarkdownH2,
} from './verify.mjs';
import { hasRealLockedPlan, isVerifyReady } from './pipeline.mjs';

export const BTW_CHANGE_TYPES = ['note_only', 'patch_tests', 'delta_implement', 'rollback_and_redo'];
export const BTW_CHANGE_PRIORITY = {
  note_only: 0,
  patch_tests: 1,
  delta_implement: 2,
  rollback_and_redo: 3,
};
const BTW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BTW_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;

export function getBtwDir(cwd) {
  return path.join(cwd, '.ai', 'btw');
}
export function getBtwStagingDir(cwd) {
  return path.join(getBtwDir(cwd), 'staging');
}
export function getBtwInboxDir(cwd) {
  return path.join(getBtwDir(cwd), 'inbox');
}
export function getBtwProcessedDir(cwd) {
  return path.join(getBtwDir(cwd), 'processed');
}
export function getBtwResultsDir(cwd) {
  return path.join(getBtwDir(cwd), 'results');
}

export function ensureBtwDirs(cwd) {
  for (const dir of [
    getBtwDir(cwd),
    getBtwStagingDir(cwd),
    getBtwInboxDir(cwd),
    getBtwProcessedDir(cwd),
    getBtwResultsDir(cwd),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function atomicWriteFileSync(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonFile(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function readTextIfExists(filePath) {
  try {
    if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return fs.readFileSync(filePath, 'utf8');
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveStateAndConfig(cwd, { state = undefined, config = undefined } = {}) {
  let resolvedState = state;
  if (resolvedState === undefined) {
    try {
      resolvedState = loadState(cwd);
    } catch {
      resolvedState = null;
    }
  }
  let resolvedConfig = config;
  if (resolvedConfig === undefined) {
    try {
      resolvedConfig =
        resolvedState?.config && typeof resolvedState.config === 'object'
          ? mergeResumeConfig(cwd, resolvedState.config, {})
          : resolveConfig(cwd);
    } catch {
      try {
        resolvedConfig = resolveConfig(cwd);
      } catch {
        resolvedConfig = {};
      }
    }
  }
  return { state: resolvedState || null, config: resolvedConfig || {} };
}

function getRunLockStatus(cwd) {
  const lockPath = getRunLockPath(cwd);
  if (!fs.existsSync(lockPath)) {
    return { exists: false, pid: null, alive: false, mode: null, startedAt: null };
  }
  const info = readJsonFile(lockPath, null);
  if (!info || typeof info !== 'object') {
    return { exists: true, pid: null, alive: false, mode: null, startedAt: null };
  }
  return {
    exists: true,
    pid: Number.isInteger(info.pid) ? info.pid : null,
    alive: isPidAlive(info.pid),
    mode: info.mode || null,
    startedAt: info.startedAt || null,
  };
}

function isBackendRunning(cwd) {
  return Boolean(getRunLockStatus(cwd).alive);
}

function normalizeIdList(cwd) {
  const inboxDir = getBtwInboxDir(cwd);
  if (!fs.existsSync(inboxDir)) return [];
  try {
    return fs
      .readdirSync(inboxDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && BTW_ID_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function readManifestFromDir(bundleDir) {
  const manifest = readJsonFile(path.join(bundleDir, 'manifest.json'), null);
  return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : null;
}

function listProcessedIds(cwd) {
  const dir = getBtwProcessedDir(cwd);
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return [];
  }
}

function listResultFiles(cwd) {
  const dir = getBtwResultsDir(cwd);
  if (!fs.existsSync(dir)) return [];
  try {
    const files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => {
        const full = path.join(dir, entry.name);
        let stat = null;
        try {
          stat = fs.statSync(full);
        } catch {
          stat = null;
        }
        return { full, name: entry.name, mtimeMs: stat?.mtimeMs || 0 };
      });
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    return files
      .map((entry) => {
        const parsed = readJsonFile(entry.full, null);
        if (!parsed || typeof parsed !== 'object') return null;
        return { ...parsed, ...(parsed.at ? { at: parsed.at } : { at: new Date(entry.mtimeMs).toISOString() }) };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function resolveCurrentCasesTarget(cwd, state, config) {
  const planPath = path.join(cwd, '.ai', 'plan.md');
  const planText = readTextIfExists(planPath) || '';
  try {
    const info = inspectLiveVerificationPlan(planText, { cwd, config });
    if (info.casesFileRelPath) {
      return { relPath: info.casesFileRelPath, absPath: path.resolve(cwd, info.casesFileRelPath) };
    }
  } catch {
    // fall through
  }
  const fallbackRel =
    state?.liveVerifyCasesFile ||
    config?.liveCasesFile ||
    '.ai/live-verify-cases.md';
  return { relPath: fallbackRel, absPath: path.resolve(cwd, fallbackRel) };
}

function parseBundleFileEntry(bundleDir, value, key) {
  let raw = value;
  if (raw === true) raw = `${key}.md`;
  if (raw === null || raw === undefined || raw === false) return { present: false };
  if (typeof raw !== 'string') {
    return { present: true, invalid: true, invalidReason: `files.${key} must be a string path` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { present: false };
  const posix = trimmed.replace(/\\/g, '/');
  if (
    posix.includes('\0') ||
    posix.startsWith('/') ||
    /^[A-Za-z]:/.test(posix) ||
    path.isAbsolute(posix)
  ) {
    return { present: true, invalid: true, invalidReason: `files.${key} must be bundle-relative` };
  }
  const norm = path.posix.normalize(posix);
  if (norm === '.' || norm === '..' || norm.startsWith('../')) {
    return { present: true, invalid: true, invalidReason: `files.${key} escapes bundle directory` };
  }
  const absPath = path.resolve(bundleDir, norm);
  const relToBundle = path.relative(bundleDir, absPath);
  if (!relToBundle || relToBundle.startsWith('..') || path.isAbsolute(relToBundle)) {
    return { present: true, invalid: true, invalidReason: `files.${key} escapes bundle directory` };
  }
  return { present: true, relPath: norm, absPath };
}

function collectManifestSecretWarnings(value, label, out, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const warning of detectSecretWarnings(value, label)) out.push(warning);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectManifestSecretWarnings(item, `${label}[${idx}]`, out, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      collectManifestSecretWarnings(child, `${label}.${key}`, out, depth + 1);
    }
  }
}

function normalizeRepoRelPath(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (
    (s.startsWith('`') && s.endsWith('`')) ||
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s.replace(/\/+/g, '/');
}

function resolveRollbackTargetInfo(state, rawTarget) {
  const raw = String(rawTarget ?? '').trim();
  if (!raw) return { raw, ref: null, kind: null, error: 'rollbackTarget is required for rollback_and_redo' };
  if (raw === 'base') {
    return {
      raw,
      kind: 'base',
      ref: state?.baseCommit || null,
      error: state?.baseCommit ? null : 'state.baseCommit is not available',
    };
  }
  if (/^cp[0-9]+$/.test(raw)) {
    const ref = state?.checkpoints && Object.prototype.hasOwnProperty.call(state.checkpoints, raw)
      ? state.checkpoints[raw]
      : null;
    return {
      raw,
      kind: raw,
      ref: ref || null,
      error: ref ? null : `rollbackTarget ${raw} is not recorded in current state`,
    };
  }
  const candidates = [];
  if (state?.baseCommit) candidates.push(state.baseCommit);
  for (const value of Object.values(state?.checkpoints || {})) {
    if (typeof value === 'string' && value && !candidates.includes(value)) candidates.push(value);
  }
  if (state?.activeSteering?.steeringBaseCp && typeof state.activeSteering.steeringBaseCp === 'string') {
    if (!candidates.includes(state.activeSteering.steeringBaseCp)) {
      candidates.push(state.activeSteering.steeringBaseCp);
    }
  }
  const lower = raw.toLowerCase();
  const match = candidates.find(
    (ref) =>
      String(ref).toLowerCase() === lower ||
      (lower.length >= 7 && String(ref).toLowerCase().startsWith(lower)),
  );
  return {
    raw,
    kind: 'sha',
    ref: match || null,
    error: match ? null : 'rollbackTarget is not a recorded checkpoint SHA in current state',
  };
}

function validateCasesRelPath(cwd, config, rawCasesRelPath) {
  const normalized = normalizeRepoRelPath(rawCasesRelPath);
  if (!normalized) return { ok: false, error: 'files.casesRelPath is empty' };
  const resolved = resolveLiveCasesFile(cwd, {
    config,
    planCasesFile: normalized,
    planUsesNewFormat: true,
  });
  if (resolved.invalid) {
    return {
      ok: false,
      error: 'files.casesRelPath is invalid, unsafe, or reserved',
      resolved,
    };
  }
  if (resolved.conflict) {
    return {
      ok: false,
      error: 'files.casesRelPath conflicts with configured liveCasesFile',
      resolved,
    };
  }
  if (!resolved.relPath) {
    return { ok: false, error: 'files.casesRelPath could not be resolved safely', resolved };
  }
  return { ok: true, relPath: resolved.relPath, absPath: path.resolve(cwd, resolved.relPath), resolved };
}

/**
 * 0ms Shift-Left validation for a /super-orch-btw bundle directory.
 * Never echoes plaintext credentials (only generic secret-detection warnings are returned).
 */
export function validateBtwBundle(cwd, bundleDir, { state, config, source: defaultSource = 'cli' } = {}) {
  const errors = [];
  const warnings = [];
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const resolvedBundleDir = path.resolve(resolvedCwd, String(bundleDir || ''));
  const { state: resolvedState, config: resolvedConfig } = resolveStateAndConfig(resolvedCwd, {
    state,
    config,
  });
  if (!bundleDir || !fs.existsSync(resolvedBundleDir) || !fs.statSync(resolvedBundleDir).isDirectory()) {
    return {
      ok: false,
      valid: false,
      errors: [`Bundle directory not found: ${String(bundleDir || '')}`],
      warnings,
      bundleDir: resolvedBundleDir,
      manifest: null,
      changeType: null,
    };
  }
  const manifestPath = path.join(resolvedBundleDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      valid: false,
      errors: ['manifest.json not found in bundle directory'],
      warnings,
      bundleDir: resolvedBundleDir,
      manifest: null,
      changeType: null,
    };
  }
  const rawManifest = readJsonFile(manifestPath, null);
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    return {
      ok: false,
      valid: false,
      errors: ['manifest.json is not valid JSON object'],
      warnings,
      bundleDir: resolvedBundleDir,
      manifest: null,
      changeType: null,
    };
  }

  if (rawManifest.version !== 1) {
    errors.push('manifest.version must be 1');
  }
  if (rawManifest.id !== undefined && rawManifest.id !== null) {
    if (typeof rawManifest.id !== 'string' || !BTW_ID_RE.test(rawManifest.id.trim())) {
      errors.push('manifest.id must be a safe identifier string');
    }
  }
  if (rawManifest.createdAt !== undefined && typeof rawManifest.createdAt !== 'string') {
    errors.push('manifest.createdAt must be a string');
  }
  const source = rawManifest.source === undefined ? defaultSource || 'cli' : rawManifest.source;
  if (source !== 'chat' && source !== 'cli') {
    errors.push('manifest.source must be "chat" or "cli"');
  }
  if (typeof rawManifest.summary !== 'string' || !rawManifest.summary.trim()) {
    errors.push('manifest.summary is required and must be a non-empty string');
  }
  const changeType = rawManifest.changeType;
  if (!BTW_CHANGE_TYPES.includes(changeType)) {
    errors.push('manifest.changeType must be one of note_only, patch_tests, delta_implement, rollback_and_redo');
  }
  let needRefine = false;
  if (rawManifest.needRefine !== undefined) {
    if (typeof rawManifest.needRefine !== 'boolean') {
      errors.push('manifest.needRefine must be a boolean');
    } else {
      needRefine = rawManifest.needRefine;
    }
  }
  let steeringNotes = [];
  if (rawManifest.steeringNotes !== undefined) {
    if (!Array.isArray(rawManifest.steeringNotes)) {
      errors.push('manifest.steeringNotes must be an array of strings');
    } else if (rawManifest.steeringNotes.some((note) => typeof note !== 'string')) {
      errors.push('manifest.steeringNotes entries must be strings');
    } else {
      steeringNotes = rawManifest.steeringNotes.map((note) => note.trim()).filter(Boolean);
    }
  }
  const filesRaw = rawManifest.files;
  if (filesRaw !== undefined && (filesRaw === null || typeof filesRaw !== 'object' || Array.isArray(filesRaw))) {
    errors.push('manifest.files must be an object');
  }
  const filesObj = filesRaw && typeof filesRaw === 'object' && !Array.isArray(filesRaw) ? filesRaw : {};

  const fileEntries = {};
  for (const key of ['plan', 'prd', 'cases', 'delta']) {
    if (filesObj[key] === undefined) {
      fileEntries[key] = { present: false };
      continue;
    }
    const entry = parseBundleFileEntry(resolvedBundleDir, filesObj[key], key);
    fileEntries[key] = entry;
    if (entry.invalid) {
      errors.push(entry.invalidReason);
      continue;
    }
    if (!entry.present) continue;
    if (!fs.existsSync(entry.absPath) || !fs.statSync(entry.absPath).isFile()) {
      errors.push(`files.${key} file not found in bundle`);
      entry.missing = true;
      continue;
    }
    try {
      entry.content = fs.readFileSync(entry.absPath, 'utf8');
    } catch {
      errors.push(`files.${key} file is unreadable`);
      entry.missing = true;
    }
  }

  // Implicit delta.md at bundle root when manifest.files.delta is not declared.
  let deltaEntry = fileEntries.delta;
  if (!deltaEntry || !deltaEntry.present) {
    const implicitDelta = path.join(resolvedBundleDir, 'delta.md');
    if (fs.existsSync(implicitDelta) && fs.statSync(implicitDelta).isFile()) {
      deltaEntry = {
        present: true,
        relPath: 'delta.md',
        absPath: implicitDelta,
        content: fs.readFileSync(implicitDelta, 'utf8'),
        implicit: true,
      };
      fileEntries.delta = deltaEntry;
    } else {
      deltaEntry = { present: false };
    }
  }
  const deltaText = deltaEntry?.content ?? null;
  const hasDelta = Boolean(deltaText && deltaText.trim());
  if (deltaText !== null) {
    const deltaWithoutComments = deltaText.replace(/<!--[\s\S]*?-->/g, '');
    if (BTW_PLACEHOLDER_RE.test(deltaWithoutComments)) {
      errors.push('delta.md contains unresolved placeholder markers');
    }
  }

  if (changeType === 'note_only') {
    if (steeringNotes.length === 0 && !hasDelta) {
      errors.push('note_only requires at least one non-empty steeringNotes entry or a non-empty delta.md');
    }
  } else if (changeType === 'patch_tests') {
    if (!fileEntries.plan?.present && !fileEntries.cases?.present) {
      errors.push('patch_tests requires plan.md and/or cases.md in the bundle');
    }
  } else if (changeType === 'delta_implement' || changeType === 'rollback_and_redo') {
    if (!hasDelta) {
      errors.push(`${changeType} requires a non-empty delta.md in the bundle`);
    }
  }

  // casesRelPath safety + consistency with merged effective plan/config target.
  const planText = fileEntries.plan?.present ? fileEntries.plan.content : null;
  const prdText = fileEntries.prd?.present ? fileEntries.prd.content : null;
  const casesText = fileEntries.cases?.present ? fileEntries.cases.content : null;
  const queuedBaselinePaths = (() => {
    try {
      return computeEffectiveBaselinePaths(resolvedCwd, resolvedState, resolvedConfig) || null;
    } catch {
      return null;
    }
  })();
  const effectivePlanText =
    planText !== null
      ? planText
      : readTextIfExists(queuedBaselinePaths?.plan || path.join(resolvedCwd, '.ai', 'plan.md')) || '';
  let casesRelPath = null;
  if (filesObj.casesRelPath !== undefined && filesObj.casesRelPath !== null && filesObj.casesRelPath !== '') {
    if (typeof filesObj.casesRelPath !== 'string') {
      errors.push('manifest.files.casesRelPath must be a string');
    } else {
      const casesRelCheck = validateCasesRelPath(resolvedCwd, resolvedConfig, filesObj.casesRelPath);
      if (!casesRelCheck.ok) {
        errors.push(casesRelCheck.error);
      } else {
        casesRelPath = casesRelCheck.relPath;
      }
    }
  }

  // Secret scan across ALL manifest free-text fields + bundle documents (never echo matched values).
  const secretWarnings = [];
  collectManifestSecretWarnings(rawManifest, 'manifest', secretWarnings);
  if (deltaText !== null) secretWarnings.push(...detectSecretWarnings(deltaText, 'delta.md'));
  if (planText !== null) secretWarnings.push(...detectSecretWarnings(planText, 'plan.md'));
  if (prdText !== null) secretWarnings.push(...detectSecretWarnings(prdText, 'prd.md'));
  if (casesText !== null) secretWarnings.push(...detectSecretWarnings(casesText, 'cases.md'));
  const dedupedSecretWarnings = [...new Set(secretWarnings)];
  for (const warning of dedupedSecretWarnings) {
    errors.push(`Secret scan blocked bundle: ${warning}`);
    if (!warnings.includes(warning)) warnings.push(warning);
  }

  // PRD completeness/placeholder validation when carried.
  if (prdText !== null) {
    const prdInfo = inspectPrdDocument(prdText);
    if (prdInfo.missingSections.length > 0) {
      errors.push(`PRD is missing required section(s): ${prdInfo.missingSections.join(', ')}`);
    }
    if (prdInfo.hasPlaceholder) {
      errors.push('PRD contains unresolved placeholder markers');
    }
    if (!prdInfo.ready && prdInfo.missingSections.length === 0 && !prdInfo.hasPlaceholder) {
      errors.push('PRD is not ready');
    }
  }

  // Merged state 0ms preflight for plan/cases/Live Verification coverage.
  const carriesPlanOrCases = Boolean(fileEntries.plan?.present || fileEntries.cases?.present);
  let liveInfo = null;
  if (carriesPlanOrCases) {
    if (!effectivePlanText.trim()) {
      errors.push('.ai/plan.md is missing');
    } else {
      if (!hasRealLockedPlan(effectivePlanText)) {
        errors.push('Effective plan Locked Plan is missing, incomplete, or contains placeholders');
      }
      if (!isVerifyReady(effectivePlanText, resolvedConfig)) {
        errors.push('Effective plan Verify Commands are missing, empty, or contain placeholders');
      }
    }
    let casesOverride = casesText !== null ? casesText : null;
    if (casesOverride === null && queuedBaselinePaths?.cases) {
      const baselineCasesAbs = path.resolve(queuedBaselinePaths.cases);
      const inboxRoot = path.resolve(resolvedCwd, '.ai', 'btw', 'inbox');
      const relToInbox = path.relative(inboxRoot, baselineCasesAbs);
      if (relToInbox && !relToInbox.startsWith('..') && !path.isAbsolute(relToInbox)) {
        let targetCasesRelPath = null;
        try {
          targetCasesRelPath =
            inspectLiveVerificationPlan(effectivePlanText, { cwd: resolvedCwd, config: resolvedConfig })
              .casesFileRelPath || null;
        } catch {
          targetCasesRelPath = null;
        }
        const queuedCasesRelPath = queuedBaselinePaths.casesRelPath || null;
        const targetMatchesQueuedCases =
          !queuedCasesRelPath || (targetCasesRelPath && targetCasesRelPath === queuedCasesRelPath);
        if (targetMatchesQueuedCases) {
          const baselineCasesContent = readTextIfExists(baselineCasesAbs);
          if (baselineCasesContent !== null) casesOverride = baselineCasesContent;
        }
      }
    }
    liveInfo = inspectLiveVerificationPlan(effectivePlanText, {
      cwd: resolvedCwd,
      config: resolvedConfig,
      casesContentOverride: casesOverride,
    });
    if (liveInfo.hasPlaceholder) {
      errors.push('Plan or live cases contain unresolved placeholder markers');
    }
    for (const warning of liveInfo.secretWarnings || []) {
      const msg = `Secret scan blocked bundle: ${warning}`;
      if (!errors.includes(msg)) errors.push(msg);
    }
    if (casesRelPath && liveInfo.casesFileRelPath && casesRelPath !== liveInfo.casesFileRelPath) {
      errors.push('files.casesRelPath does not match the resolved Test Cases File target');
    }
    if (fileEntries.cases?.present && !casesRelPath) {
      errors.push('files.casesRelPath is required when files.cases is supplied');
    }
    if (liveInfo.enabled) {
      const ready = isLiveVerifyPlanReady(effectivePlanText, {
        cwd: resolvedCwd,
        config: resolvedConfig,
        casesContentOverride: casesOverride,
      });
      const errorsBefore = errors.length;
      if (!ready) {
        if (liveInfo.casesFileInvalid) {
          errors.push(`Live cases file path is invalid: ${liveInfo.casesFileInvalidReason || 'invalid path'}`);
        }
        if (liveInfo.casesFileConflict) {
          errors.push('Live cases file path conflicts with configured liveCasesFile');
        }
        if (liveInfo.casesFileMissing) {
          errors.push(`Live cases file is missing: ${liveInfo.casesFileRelPath || '(unknown)'}`);
        }
        if (liveInfo.casesFileUnreadable) {
          errors.push(`Live cases file is unreadable: ${liveInfo.casesFileRelPath || '(unknown)'}`);
        }
        if ((liveInfo.drivers || []).length === 0) {
          errors.push('Live Verification Plan has no valid Driver');
        }
        if ((liveInfo.invalidDrivers || []).length > 0) {
          errors.push(`Live Verification Plan lists unsupported driver(s): ${liveInfo.invalidDrivers.join(', ')}`);
        }
        if ((liveInfo.missingBaseSuites || []).length > 0) {
          errors.push(`Live Verification Plan Base Suite file(s) missing: ${liveInfo.missingBaseSuites.join(', ')}`);
        }
        if ((liveInfo.invalidBaseSuites || []).length > 0) {
          errors.push(`Live Verification Plan Base Suite path(s) invalid: ${liveInfo.invalidBaseSuites.join(', ')}`);
        }
        if ((liveInfo.missingSelectedSuites || []).length > 0) {
          errors.push(`Live Verification Plan Selected Suites missing: ${liveInfo.missingSelectedSuites.join(', ')}`);
        }
        if ((liveInfo.invalidSelectedSuites || []).length > 0) {
          errors.push(`Live Verification Plan Selected Suites invalid: ${liveInfo.invalidSelectedSuites.join(', ')}`);
        }
        if ((liveInfo.invalidSuiteExemptions || []).length > 0) {
          errors.push('Live Verification Plan has invalid Suite Exemptions');
        }
        if (liveInfo.suiteSelection && liveInfo.suiteSelection.ok === false) {
          errors.push(
            `Live suite selection incomplete: ${(liveInfo.suiteSelection.missingSelectedSuites || []).join(', ') || 'missing required suites'}`,
          );
        }
        if ((liveInfo.dataModeViolations || []).length > 0) {
          errors.push(`Account DataMode violations: ${liveInfo.dataModeViolations.length} violation(s)`);
        }
        if ((liveInfo.invalidFixtureRefs || []).length > 0) {
          errors.push(`Invalid Fixture reference(s): ${liveInfo.invalidFixtureRefs.join(', ')}`);
        }
        if ((liveInfo.liveAssets?.errors || []).length > 0) {
          errors.push(`Live asset repository errors: ${(liveInfo.liveAssets.errors || []).join('; ')}`);
        }
        if (liveInfo.validCaseCount < 1) {
          errors.push('Live Verification Plan has no valid E2E case');
        }
        if ((liveInfo.duplicateCaseIds || []).length > 0) {
          errors.push(`Duplicate E2E case IDs: ${liveInfo.duplicateCaseIds.join(', ')}`);
        }
        if ((liveInfo.requiredInputsErrors || []).length > 0) {
          errors.push(`Required Human Inputs errors: ${liveInfo.requiredInputsErrors.join('; ')}`);
        }
        if ((liveInfo.invalidSurfaces || []).length > 0) {
          errors.push(`Unsupported Affected Surface(s): ${liveInfo.invalidSurfaces.join(', ')}`);
        }
        if ((liveInfo.casesFileMissingSurface || []).length > 0) {
          errors.push(`Cases missing required Surface metadata: ${liveInfo.casesFileMissingSurface.join(', ')}`);
        }
        if ((liveInfo.invalidCaseSurfaces || []).length > 0) {
          errors.push(`Invalid or driver-incompatible case Surface(s): ${liveInfo.invalidCaseSurfaces.join(', ')}`);
        }
        if (liveInfo.scopeAndroidUncovered) {
          errors.push('Scope references Android files but Live Verification Plan has no android coverage or exemption');
        }
        if (liveInfo.coverage?.ok === false) {
          const parts = [];
          if ((liveInfo.coverage.missingSurfaces || []).length > 0) {
            parts.push(`missingSurfaces=${liveInfo.coverage.missingSurfaces.join(',')}`);
          }
          if ((liveInfo.coverage.uncoveredCases || []).length > 0) {
            parts.push(`uncoveredCases=${liveInfo.coverage.uncoveredCases.join(',')}`);
          }
          if ((liveInfo.coverage.invalidCaseSurfaces || []).length > 0) {
            parts.push(`invalidCases=${liveInfo.coverage.invalidCaseSurfaces.join(',')}`);
          }
          if ((liveInfo.coverage.missingAffectedSurfaces)) parts.push('missingAffectedSurfaces');
          errors.push(`Live verification coverage check failed${parts.length ? `: ${parts.join('; ')}` : ''}`);
        }
        if (errors.length === errorsBefore) {
          errors.push('Live Verification Plan is not ready');
        }
      }
    }
  }

  // rollbackTarget validation + startedDirty safety warning.
  let rollbackTarget = null;
  let rollbackTargetInfo = null;
  let rollbackBlocked = false;
  if (changeType === 'rollback_and_redo') {
    if (typeof rawManifest.rollbackTarget !== 'string' || !rawManifest.rollbackTarget.trim()) {
      errors.push('rollback_and_redo requires manifest.rollbackTarget');
    } else {
      rollbackTarget = rawManifest.rollbackTarget.trim();
      rollbackTargetInfo = resolveRollbackTargetInfo(resolvedState, rollbackTarget);
      if (rollbackTargetInfo.error) {
        errors.push(rollbackTargetInfo.error);
      } else if (
        resolvedState?.startedDirty === true &&
        (rollbackTarget === 'base' || rollbackTargetInfo.ref === resolvedState?.baseCommit)
      ) {
        rollbackBlocked = true;
        warnings.push(
          'rollbackTarget resolves to base commit while state.startedDirty=true: rollback to base is forbidden and will safely degrade to delta_implement',
        );
      }
    }
  } else if (rawManifest.rollbackTarget !== undefined && rawManifest.rollbackTarget !== null && rawManifest.rollbackTarget !== '') {
    errors.push('manifest.rollbackTarget is only allowed for rollback_and_redo');
  }

  const normalizedFiles = {};
  for (const key of ['plan', 'prd', 'cases', 'delta']) {
    const entry = fileEntries[key];
    if (entry?.present && !entry.invalid && entry.relPath) normalizedFiles[key] = entry.relPath;
  }
  if (casesRelPath) normalizedFiles.casesRelPath = casesRelPath;
  const normalizedManifest = {
    version: 1,
    id: typeof rawManifest.id === 'string' && rawManifest.id.trim() ? rawManifest.id.trim() : null,
    createdAt: rawManifest.createdAt || null,
    source,
    summary: typeof rawManifest.summary === 'string' ? rawManifest.summary.trim() : '',
    changeType,
    needRefine,
    ...(rollbackTarget ? { rollbackTarget } : {}),
    files: normalizedFiles,
    steeringNotes,
  };

  const valid = errors.length === 0;
  const hasSecretHits = dedupedSecretWarnings.length > 0;
  const sanitizeFileEntry = (entry) => {
    if (!entry?.present) return null;
    const { content, ...safe } = entry;
    void content;
    return safe;
  };
  return {
    ok: valid,
    valid,
    errors,
    warnings,
    bundleDir: resolvedBundleDir,
    manifest: hasSecretHits
      ? {
          version: 1,
          id: null,
          createdAt: null,
          source: 'cli',
          summary: '[REDACTED]',
          changeType: BTW_CHANGE_TYPES.includes(changeType) ? changeType : null,
          needRefine: false,
          files: {},
          steeringNotes: [],
        }
      : normalizedManifest,
    changeType: hasSecretHits ? null : changeType,
    summary: hasSecretHits ? '' : normalizedManifest.summary,
    needRefine,
    rollbackTarget: hasSecretHits ? null : rollbackTarget,
    rollbackTargetInfo: hasSecretHits ? null : rollbackTargetInfo,
    rollbackBlocked,
    steeringNotes: hasSecretHits ? [] : steeringNotes,
    files: hasSecretHits
      ? { plan: null, prd: null, cases: null, delta: null }
      : {
          plan: sanitizeFileEntry(fileEntries.plan),
          prd: sanitizeFileEntry(fileEntries.prd),
          cases: sanitizeFileEntry(fileEntries.cases),
          delta: sanitizeFileEntry(deltaEntry),
        },
    casesRelPath: hasSecretHits ? null : casesRelPath,
    secretWarnings: dedupedSecretWarnings,
    liveInfo: hasSecretHits ? null : liveInfo,
  };
}

function generateBtwId(cwd) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  ensureBtwDirs(cwd);
  const existingDirs = new Set([
    ...normalizeIdList(cwd),
    ...listProcessedIds(cwd),
    ...(() => {
      try {
        return fs.readdirSync(getBtwResultsDir(cwd)).map((n) => n.replace(/\.json$/i, ''));
      } catch {
        return [];
      }
    })(),
  ]);
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const sameStamp = [...existingDirs].filter((id) => id.startsWith(`${stamp}-`)).length;
    const seq = String(sameStamp + 1 + attempt).padStart(3, '0');
    const rand = crypto.randomBytes(3).toString('hex');
    const id = `${stamp}-${seq}-${rand}`;
    if (
      !existingDirs.has(id) &&
      !fs.existsSync(path.join(getBtwInboxDir(cwd), id)) &&
      !fs.existsSync(path.join(getBtwProcessedDir(cwd), id)) &&
      !fs.existsSync(path.join(getBtwResultsDir(cwd), `${id}.json`))
    ) {
      return id;
    }
  }
  return `${stamp}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function deriveEffectiveAfterStep(state, backendRunning) {
  if (!backendRunning) {
    if (!state) return 'next_run';
    if (state.status === 'completed') return 'resume_incremental';
    if (state.status === 'running') return 'next_safety_point';
    return 'resume';
  }
  const step = state?.currentStep || null;
  if (!step) return 'next_safety_point';
  return `after_${step}`;
}

function readResultFile(cwd, id) {
  return readJsonFile(path.join(getBtwResultsDir(cwd), `${id}.json`), null);
}

function computeEffectiveBaselinePaths(cwd, state, config, pendingBundles = listPendingBundles(cwd)) {
  const planPath = path.join(cwd, '.ai', 'plan.md');
  const prdPath = path.join(cwd, '.ai', 'prd.md');
  const currentCases = resolveCurrentCasesTarget(cwd, state, config);
  const effectiveBaselinePaths = {
    plan: planPath,
    prd: prdPath,
    cases: currentCases.absPath,
    casesRelPath: currentCases.relPath || null,
  };
  // Chained follow-up baseline: last queued bundle carrying each file wins.
  for (const bundle of pendingBundles) {
    const manifest = bundle.manifest || {};
    const files = manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
    for (const key of ['plan', 'prd', 'cases']) {
      if (typeof files[key] === 'string' && files[key].trim()) {
        const entry = parseBundleFileEntry(bundle.dir, files[key], key);
        if (entry.present && !entry.invalid && entry.absPath) {
          effectiveBaselinePaths[key] = entry.absPath;
          if (key === 'cases') {
            const declaredRel =
              typeof files.casesRelPath === 'string' && files.casesRelPath.trim()
                ? normalizeRepoRelPath(files.casesRelPath)
                : '';
            effectiveBaselinePaths.casesRelPath =
              declaredRel && !declaredRel.startsWith('..') && !path.isAbsolute(declaredRel)
                ? declaredRel
                : null;
          }
        }
      }
    }
  }
  return effectiveBaselinePaths;
}

export function getBtwStatus(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const lock = getRunLockStatus(resolvedCwd);
  const backendRunning = Boolean(lock.alive);
  const { state: loadedState, config } = resolveStateAndConfig(resolvedCwd, {});
  const pendingBundles = listPendingBundles(resolvedCwd);
  const results = listResultFiles(resolvedCwd);
  const effectiveBaselinePaths = computeEffectiveBaselinePaths(
    resolvedCwd,
    loadedState,
    config,
    pendingBundles,
  );
  const stateSummary = loadedState
    ? {
        exists: true,
        status: loadedState.status || null,
        currentStep: loadedState.currentStep || null,
        completedSteps: Array.isArray(loadedState.completedSteps) ? [...loadedState.completedSteps] : [],
        steeringCount: Number(loadedState.steeringCount || 0),
        deltaCycle: Number(loadedState.deltaCycle || 0),
        steeringNotes: Array.isArray(loadedState.steeringNotes) ? [...loadedState.steeringNotes] : [],
        steeringHistory: Array.isArray(loadedState.steeringHistory) ? [...loadedState.steeringHistory] : [],
        activeSteering: loadedState.activeSteering || null,
        replanCount: Number(loadedState.replanCount || 0),
        baseCommit: loadedState.baseCommit || null,
        startedDirty: Boolean(loadedState.startedDirty),
        error: loadedState.error || null,
        updatedAt: loadedState.updatedAt || null,
      }
    : { exists: false };
  return {
    cwd: resolvedCwd,
    backendRunning,
    runLock: lock,
    lock,
    state: stateSummary,
    status: loadedState?.status || null,
    currentStep: loadedState?.currentStep || null,
    steeringCount: loadedState ? Number(loadedState.steeringCount || 0) : 0,
    deltaCycle: loadedState ? Number(loadedState.deltaCycle || 0) : 0,
    steeringHistory: Array.isArray(loadedState?.steeringHistory) ? [...loadedState.steeringHistory] : [],
    pendingBundles,
    pending: pendingBundles,
    inbox: pendingBundles,
    pendingCount: pendingBundles.length,
    queuedCount: pendingBundles.length,
    effectiveBaselinePaths,
    results,
    recentResults: results.slice(0, 10),
    lastResult: results[0] || null,
    btwDir: getBtwDir(resolvedCwd),
  };
}

function listPendingBundles(cwd) {
  const inboxDir = getBtwInboxDir(cwd);
  return normalizeIdList(cwd).map((id) => {
    const dir = path.join(inboxDir, id);
    const manifest = readManifestFromDir(dir) || {};
    return {
      id,
      dir,
      path: dir,
      summary: typeof manifest.summary === 'string' ? manifest.summary : '',
      changeType: manifest.changeType || null,
      needRefine: Boolean(manifest.needRefine),
      createdAt: manifest.createdAt || null,
      manifest,
    };
  });
}

export function listBtwBundles(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const pending = listPendingBundles(resolvedCwd);
  const processedDir = getBtwProcessedDir(resolvedCwd);
  const processed = listProcessedIds(resolvedCwd).map((id) => {
    const dir = path.join(processedDir, id);
    const manifest = readManifestFromDir(dir) || {};
    return {
      id,
      dir,
      path: dir,
      summary: typeof manifest.summary === 'string' ? manifest.summary : '',
      changeType: manifest.changeType || null,
      manifest,
      result: readResultFile(resolvedCwd, id),
    };
  });
  const results = listResultFiles(resolvedCwd);
  return {
    pending,
    inbox: pending,
    processed,
    results,
    recentResults: results.slice(0, 10),
  };
}

export function hasPendingBtwInbox(cwd) {
  return normalizeIdList(cwd).length > 0;
}

export function cancelBtwBundle(cwd, id) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const rawId = String(id ?? '').trim();
  if (!rawId || !BTW_ID_RE.test(rawId)) {
    return { ok: false, cancelled: false, id: rawId, code: 'INVALID_ID', reason: 'Invalid change id' };
  }
  const inboxBundleDir = path.join(getBtwInboxDir(resolvedCwd), rawId);
  if (fs.existsSync(inboxBundleDir)) {
    try {
      fs.rmSync(inboxBundleDir, { recursive: true, force: true });
      return {
        ok: true,
        cancelled: true,
        id: rawId,
        queuedCount: normalizeIdList(resolvedCwd).length,
      };
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        id: rawId,
        code: 'CANCEL_FAILED',
        reason: err?.message || 'Failed to remove queued bundle',
      };
    }
  }
  if (fs.existsSync(path.join(getBtwProcessedDir(resolvedCwd), rawId))) {
    return {
      ok: false,
      cancelled: false,
      id: rawId,
      code: 'ALREADY_CONSUMED',
      reason: `Change ${rawId} has already been consumed and can no longer be cancelled`,
    };
  }
  if (fs.existsSync(path.join(getBtwResultsDir(resolvedCwd), `${rawId}.json`))) {
    return {
      ok: false,
      cancelled: false,
      id: rawId,
      code: 'ALREADY_CONSUMED',
      reason: `Change ${rawId} has already been consumed and can no longer be cancelled`,
    };
  }
  return {
    ok: false,
    cancelled: false,
    id: rawId,
    code: 'NOT_FOUND',
    reason: `Change ${rawId} was not found in the inbox`,
  };
}

function copyBundleFilesToDir(cwd, bundleDir, destDir, validation, normalizedManifest) {
  fs.mkdirSync(destDir, { recursive: true });
  atomicWriteFileSync(
    path.join(destDir, 'manifest.json'),
    `${JSON.stringify(normalizedManifest, null, 2)}\n`,
  );
  const copied = new Set(['manifest.json']);
  const copyEntry = (entry) => {
    if (!entry?.present || entry.invalid || entry.missing || !entry.relPath || !entry.absPath) return;
    if (copied.has(entry.relPath)) return;
    const dest = path.resolve(destDir, entry.relPath);
    const rel = path.relative(destDir, dest);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(entry.absPath, dest);
    copied.add(entry.relPath);
  };
  for (const key of ['plan', 'prd', 'cases', 'delta']) {
    const entry = validation.files?.[key];
    if (entry?.present) copyEntry(entry);
  }
  const implicitDelta = path.join(bundleDir, 'delta.md');
  if (
    !copied.has('delta.md') &&
    fs.existsSync(implicitDelta) &&
    fs.statSync(implicitDelta).isFile() &&
    validation.files?.delta?.present
  ) {
    copyEntry({
      present: true,
      relPath: 'delta.md',
      absPath: implicitDelta,
    });
  }
  return copied;
}

export function submitBtwBundle(cwd, bundleDir, { source = 'cli', state, config } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const validation = validateBtwBundle(resolvedCwd, bundleDir, { state, config, source });
  if (!validation.valid) {
    return {
      ok: false,
      valid: false,
      errors: validation.errors,
      warnings: validation.warnings,
      changeType: validation.changeType,
      summary: validation.summary,
    };
  }
  const { state: loadedState } = resolveStateAndConfig(resolvedCwd, { state, config });
  ensureBtwDirs(resolvedCwd);
  const id = generateBtwId(resolvedCwd);
  const now = new Date().toISOString();
  const manifest = {
    ...validation.manifest,
    id,
    createdAt: validation.manifest.createdAt || now,
    source: validation.manifest.source || source || 'cli',
    needRefine: Boolean(validation.manifest.needRefine),
    steeringNotes: Array.isArray(validation.manifest.steeringNotes)
      ? validation.manifest.steeringNotes
      : [],
  };
  if (!manifest.files || typeof manifest.files !== 'object') manifest.files = {};
  const tempDir = path.join(
    getBtwStagingDir(resolvedCwd),
    `.submit-${id}-${crypto.randomBytes(3).toString('hex')}`,
  );
  const inboxDir = path.join(getBtwInboxDir(resolvedCwd), id);
  try {
    copyBundleFilesToDir(resolvedCwd, validation.bundleDir, tempDir, validation, manifest);
    fs.renameSync(tempDir, inboxDir);
    const stagingRoot = path.resolve(getBtwStagingDir(resolvedCwd));
    const relFromStaging = path.relative(stagingRoot, validation.bundleDir);
    if (
      relFromStaging &&
      !relFromStaging.startsWith('..') &&
      !path.isAbsolute(relFromStaging) &&
      fs.existsSync(validation.bundleDir)
    ) {
      try {
        fs.rmSync(validation.bundleDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup of the consumed staging draft
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
    return {
      ok: false,
      valid: false,
      errors: [`Failed to submit bundle atomically: ${err?.message || err}`],
      warnings: validation.warnings,
      changeType: validation.changeType,
      summary: validation.summary,
    };
  }
  const backendRunning = isBackendRunning(resolvedCwd);
  const currentStep = loadedState?.currentStep || null;
  const queuedCount = normalizeIdList(resolvedCwd).length;
  return {
    ok: true,
    valid: true,
    id,
    changeType: validation.changeType,
    summary: validation.summary,
    backendRunning,
    currentStep,
    effectiveAfterStep: deriveEffectiveAfterStep(loadedState, backendRunning),
    queuedCount,
    cancelCommand: `super-orch btw cancel ${id}`,
    bundleDir: inboxDir,
    warnings: validation.warnings,
  };
}

function safeId(cwd, id) {
  return BTW_ID_RE.test(String(id || '').trim());
}

export function writeBtwResult(cwd, id, payload = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const resultId = String(id || '').trim();
  if (!resultId || !safeId(resolvedCwd, resultId)) {
    throw new Error('Invalid btw result id');
  }
  ensureBtwDirs(resolvedCwd);
  const at = payload.at || new Date().toISOString();
  const record = { ...payload, id: payload.id || resultId, at, timestamp: payload.timestamp || at };
  atomicWriteFileSync(
    path.join(getBtwResultsDir(resolvedCwd), `${resultId}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  return record;
}

function mergeDrainedBundles(cwd, entries) {
  const ids = entries.map((entry) => entry.id);
  const primary = entries[entries.length - 1];
  const primaryId = primary.id;
  const manifests = entries.map((entry) => entry.manifest || {});
  let changeType = 'note_only';
  for (const manifest of manifests) {
    if ((BTW_CHANGE_PRIORITY[manifest.changeType] ?? -1) > (BTW_CHANGE_PRIORITY[changeType] ?? 0)) {
      changeType = manifest.changeType;
    }
  }
  let needRefine = false;
  const steeringNotes = [];
  const summaries = [];
  let rollbackTarget = null;
  let casesRelPath = null;
  let createdAt = null;
  let source = null;
  const fileContents = { plan: null, prd: null, cases: null, delta: null };
  const deltaParts = [];
  for (const entry of entries) {
    const manifest = entry.manifest || {};
    const dir = entry.dir;
    if (!createdAt && manifest.createdAt) createdAt = manifest.createdAt;
    if (manifest.source) source = manifest.source;
    if (manifest.needRefine === true) needRefine = true;
    if (typeof manifest.summary === 'string' && manifest.summary.trim()) summaries.push(manifest.summary.trim());
    if (Array.isArray(manifest.steeringNotes)) {
      for (const note of manifest.steeringNotes) {
        if (typeof note === 'string' && note.trim()) steeringNotes.push(note.trim());
      }
    }
    if (typeof manifest.rollbackTarget === 'string' && manifest.rollbackTarget.trim()) {
      rollbackTarget = manifest.rollbackTarget.trim();
    }
    const files = manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
    if (typeof files.casesRelPath === 'string' && files.casesRelPath.trim()) {
      // casesRelPath is repo-relative, not bundle-relative; normalize safely.
      const norm = normalizeRepoRelPath(files.casesRelPath);
      if (norm && !norm.startsWith('..') && !path.isAbsolute(norm)) casesRelPath = norm;
    }
    for (const key of ['plan', 'prd', 'cases']) {
      if (typeof files[key] !== 'string' || !files[key].trim()) continue;
      const parsed = parseBundleFileEntry(dir, files[key], key);
      if (!parsed.present || parsed.invalid) continue;
      const content = readTextIfExists(parsed.absPath);
      if (content === null) continue;
      fileContents[key] = {
        content,
        relPath: parsed.relPath,
        absPath: parsed.absPath,
        bundleId: entry.id,
        bundleDir: dir,
      };
    }
    let deltaPath = null;
    if (typeof files.delta === 'string' && files.delta.trim()) {
      const parsed = parseBundleFileEntry(dir, files.delta, 'delta');
      if (parsed.present && !parsed.invalid) deltaPath = parsed.absPath;
    }
    if (!deltaPath) deltaPath = path.join(dir, 'delta.md');
    const delta = readTextIfExists(deltaPath);
    if (delta !== null && delta.trim()) {
      deltaParts.push(delta.trim());
      fileContents.delta = { content: delta, absPath: deltaPath, bundleId: entry.id, bundleDir: dir };
    }
  }
  const summary = summaries.length > 0 ? [...new Set(summaries)].join(' | ') : '';
  const mergedManifest = {
    version: 1,
    id: primaryId,
    createdAt: createdAt || new Date().toISOString(),
    source: source || 'cli',
    summary,
    changeType,
    needRefine,
    ...(rollbackTarget ? { rollbackTarget } : {}),
    files: {
      ...(fileContents.plan ? { plan: fileContents.plan.relPath } : {}),
      ...(fileContents.prd ? { prd: fileContents.prd.relPath } : {}),
      ...(fileContents.cases ? { cases: fileContents.cases.relPath } : {}),
      ...(casesRelPath ? { casesRelPath } : {}),
    },
    steeringNotes,
  };
  const deltaText = deltaParts.join('\n\n');
  return {
    id: primaryId,
    primaryId,
    ids,
    mergedIds: ids,
    dirs: entries.map((entry) => entry.dir),
    primaryDir: primary.dir,
    manifests,
    manifest: mergedManifest,
    summaries,
    summary,
    changeType,
    needRefine,
    rollbackTarget,
    steeringNotes,
    casesRelPath,
    deltaText,
    deltaFileContent: deltaText,
    fileContents,
    planText: fileContents.plan ? fileContents.plan.content : null,
    prdText: fileContents.prd ? fileContents.prd.content : null,
    casesText: fileContents.cases ? fileContents.cases.content : null,
  };
}

function moveDirBestEffort(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
    return;
  } catch {
    // cross-device fallback
  }
  fs.cpSync(src, dest, { recursive: true });
  fs.rmSync(src, { recursive: true, force: true });
}

export function drainBtwInbox(cwd, { moveToProcessed = true } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const inboxDir = getBtwInboxDir(resolvedCwd);
  const ids = normalizeIdList(resolvedCwd);
  if (ids.length === 0) return null;
  const entries = [];
  for (const id of ids) {
    const dir = path.join(inboxDir, id);
    const manifest = readManifestFromDir(dir);
    if (!manifest) continue;
    entries.push({ id, dir, manifest });
  }
  if (entries.length === 0) return null;
  const merged = mergeDrainedBundles(resolvedCwd, entries);
  if (moveToProcessed) {
    ensureBtwDirs(resolvedCwd);
    for (const entry of entries) {
      const dest = path.join(getBtwProcessedDir(resolvedCwd), entry.id);
      if (!fs.existsSync(dest)) {
        try {
          moveDirBestEffort(entry.dir, dest);
        } catch {
          // ignore archive move failure; the merged payload is still available in memory
        }
      }
    }
  }
  return merged;
}

export function appendSteeringSectionToPlan(planText, options = {}) {
  const source = String(planText ?? '');
  const opts =
    typeof options === 'string' || Array.isArray(options) ? { notes: options } : options || {};
  const rawNotes = opts.notes !== undefined ? opts.notes : opts.steeringNotes;
  const rawLogs = opts.logLines !== undefined ? opts.logLines : opts.log !== undefined ? opts.log : opts.logEntry;
  const notes = (Array.isArray(rawNotes) ? rawNotes : rawNotes ? [rawNotes] : [])
    .map((note) => String(note ?? '').trim())
    .filter(Boolean);
  const logLines = (Array.isArray(rawLogs) ? rawLogs : rawLogs ? [rawLogs] : [])
    .map((line) => String(line ?? '').trim())
    .filter(Boolean);
  const includeNotes = (opts.includeNotes ?? true) && notes.length > 0;
  const includeLog = (opts.includeLog ?? true) && logLines.length > 0;
  if (!includeNotes && !includeLog) return source;
  const parsed = splitMarkdownH2(source);
  const eol = parsed.eol || '\n';
  const findSection = (pattern) =>
    parsed.sections.find((section) => pattern.test(section.heading.replace(/^##\s+/, '').trim()));
  const appendLinesToSection = (heading, lines) => {
    let section = findSection(
      heading === '## Steering Notes' ? /^steering\s+notes$/i : /^steering\s+log$/i,
    );
    if (!section) {
      section = { heading, lines: [] };
      parsed.sections.push(section);
    }
    while (section.lines.length > 0 && !section.lines[section.lines.length - 1].trim()) {
      section.lines.pop();
    }
    if (section.lines.length > 0) section.lines.push('');
    section.lines.push(...lines);
    section.lines.push('');
  };
  if (includeNotes) {
    appendLinesToSection(
      '## Steering Notes',
      notes.flatMap((note) => {
        const lines = note.split(/\r?\n/);
        return [`- ${lines[0]}`, ...lines.slice(1).map((line) => `  ${line}`)];
      }),
    );
  }
  if (includeLog) {
    appendLinesToSection(
      '## Steering Log',
      logLines.flatMap((line) => {
        const lines = line.split(/\r?\n/);
        const first = lines[0].startsWith('- ') ? lines[0] : `- ${lines[0]}`;
        return [first, ...lines.slice(1).map((line) => `  ${line}`)];
      }),
    );
  }
  let out = joinMarkdownH2(parsed);
  if (!out.endsWith(eol)) out += eol;
  return out;
}

const DOWNSTREAM_FROM_SELF_REVIEW = [
  'self_review',
  'audit_1',
  'fix_1',
  'audit_2',
  'fix_2',
  'audit_3',
  'fix_3',
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
  'live_promote',
  'sync_prd',
  'report',
  'publish_prd',
  'publish',
  'archive',
];

const DOWNSTREAM_FROM_IMPLEMENT = [
  'implement',
  'self_review',
  'audit_1',
  'fix_1',
  'audit_2',
  'fix_2',
  'audit_3',
  'fix_3',
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
  'live_promote',
  'sync_prd',
  'report',
  'publish_prd',
  'publish',
  'archive',
];

const DOWNSTREAM_FROM_LIVE_VERIFY = [
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
  'live_promote',
  'sync_prd',
  'report',
  'publish_prd',
  'publish',
  'archive',
];

function inputKeySet(info) {
  const set = new Set();
  const inputs = info?.requiredHumanInputs;
  if (!inputs) return set;
  for (const item of Array.isArray(inputs.env) ? inputs.env : []) {
    if (item?.key) set.add(`env:${String(item.key).toUpperCase()}`);
  }
  for (const item of Array.isArray(inputs.manual) ? inputs.manual : []) {
    if (item?.ackKey) set.add(`manual:${String(item.ackKey).toUpperCase()}`);
    else if (item?.id) set.add(`manual:${String(item.id).toUpperCase()}`);
  }
  return set;
}

function liveInputsAdded(oldInfo, newInfo) {
  const oldSet = inputKeySet(oldInfo);
  for (const key of inputKeySet(newInfo)) {
    if (!oldSet.has(key)) return true;
  }
  return false;
}

function newAffectedSurfaces(oldInfo, newInfo) {
  const oldSet = new Set(Array.isArray(oldInfo?.affectedSurfaces) ? oldInfo.affectedSurfaces : []);
  return (Array.isArray(newInfo?.affectedSurfaces) ? newInfo.affectedSurfaces : []).filter(
    (surface) => !oldSet.has(surface),
  );
}

function computeBtwRoutingPlan({
  cwd,
  state,
  bundle,
  config = {},
  justFinishedStep = null,
  oldPlanText = null,
  newPlanText = null,
  oldCasesText = null,
  newCasesText = null,
  processedId = null,
  wasCompleted = false,
}) {
  const planPath = path.join(cwd, '.ai', 'plan.md');
  const oldPlan = oldPlanText !== null ? oldPlanText : readTextIfExists(planPath) || '';
  const newPlan = newPlanText !== null ? newPlanText : oldPlan;
  let oldCases = oldCasesText;
  let oldCasesRel = null;
  if (oldCases === null) {
    try {
      const oldInfoOnDisk = inspectLiveVerificationPlan(oldPlan, { cwd, config });
      oldCasesRel = oldInfoOnDisk.casesFileRelPath || null;
      if (oldCasesRel) {
        oldCases = readTextIfExists(path.resolve(cwd, oldCasesRel));
      }
    } catch {
      oldCases = null;
    }
  }
  const newCases = newCasesText !== null ? newCasesText : oldCases;
  const oldInfo = inspectLiveVerificationPlan(oldPlan, {
    cwd,
    config,
    casesContentOverride: oldCases ?? null,
  });
  const newInfo = inspectLiveVerificationPlan(newPlan, {
    cwd,
    config,
    casesContentOverride: newCases ?? null,
  });
  const oldCommands = extractVerifyCommandsFromPlan(oldPlan);
  const newCommands = extractVerifyCommandsFromPlan(newPlan);
  const verifyCommandsChanged = oldCommands.join('\n') !== newCommands.join('\n');
  const oldLiveSection = extractMarkdownSection(oldPlan, /^live\s+verification\s+plan$/i).trim();
  const newLiveSection = extractMarkdownSection(newPlan, /^live\s+verification\s+plan$/i).trim();
  const livePlanChanged = oldLiveSection !== newLiveSection;
  const casesChanged = (oldCases ?? '') !== (newCases ?? '');
  const inputsAdded = liveInputsAdded(oldInfo, newInfo);
  const surfacesAdded = newAffectedSurfaces(oldInfo, newInfo);
  const liveInputOrSurfaceChanged = inputsAdded || surfacesAdded.length > 0;
  const implementDone = Boolean(state?.completedSteps?.includes('implement'));
  const liveVerifyDone = Boolean(state?.completedSteps?.includes('live_verify'));
  const completedSteps = new Set();
  const addCleared = (names) => {
    for (const name of names) {
      if (name && state?.completedSteps?.includes(name)) completedSteps.add(name);
    }
  };

  const requestedChangeType = bundle?.changeType || bundle?.manifest?.changeType || 'note_only';
  let action = BTW_CHANGE_TYPES.includes(requestedChangeType) ? requestedChangeType : 'note_only';
  let rollbackTargetInfo = null;
  let degradedFromRollback = false;
  let warning = null;
  if (action === 'rollback_and_redo') {
    rollbackTargetInfo = resolveRollbackTargetInfo(state, bundle?.rollbackTarget || bundle?.manifest?.rollbackTarget);
    const mentionedTarget = bundle?.rollbackTarget || bundle?.manifest?.rollbackTarget || '';
    if (rollbackTargetInfo.error) {
      return {
        action: 'rollback_and_redo',
        requestedChangeType,
        error: rollbackTargetInfo.error,
        completedSteps: [],
        clearCompletedSteps: [],
        stepsToClear: [],
        forceVerifyOnSelfReview: false,
        requireBtwRefine: false,
        needsBtwRefine: false,
        requiresBtwRefine: false,
        runBtwRefine: false,
        clearInputGate: false,
        needsInputGate: false,
        requiresInputGate: false,
        livePlanChanged,
        casesChanged,
        inputsAdded,
        surfacesAdded,
        mergedAuditReview: null,
        rollbackTargetInfo,
        degradedFromRollback: false,
        warning: null,
        restart: false,
        verifyCommandsChanged,
        implementDone,
        liveVerifyDone,
      };
    }
    const baseTarget =
      mentionedTarget === 'base' || rollbackTargetInfo.ref === state?.baseCommit;
    const rollbackAllowed = !(state?.startedDirty === true && baseTarget);
    if (!rollbackAllowed) {
      action = 'delta_implement';
      degradedFromRollback = true;
      warning =
        'rollback_and_redo target resolves to base commit while startedDirty=true; safely degraded to delta_implement instead of rolling back pre-existing user changes';
    }
  }

  let forceVerifyOnSelfReview = false;
  let clearInputGate = false;
  let requireBtwRefine = false;
  let mergedAuditReview = null;
  let restart = false;
  const completedRun = Boolean(wasCompleted || state?.status === 'completed');

  if (action === 'note_only') {
    // no step clearing
  } else if (action === 'patch_tests') {
    if (verifyCommandsChanged && implementDone) {
      addCleared(DOWNSTREAM_FROM_SELF_REVIEW);
      forceVerifyOnSelfReview = true;
    } else if (liveVerifyDone || completedRun || casesChanged || livePlanChanged) {
      addCleared(DOWNSTREAM_FROM_LIVE_VERIFY);
    }
    if (liveInputOrSurfaceChanged) {
      clearInputGate = true;
      if (state?.completedSteps?.includes('input_gate')) addCleared(['input_gate']);
    }
    restart = completedSteps.size > 0 || casesChanged || livePlanChanged;
  } else if (action === 'delta_implement' || action === 'rollback_and_redo') {
    addCleared(DOWNSTREAM_FROM_IMPLEMENT);
    if (state?.completedSteps?.includes('btw_refine')) addCleared(['btw_refine']);
    if (livePlanChanged || casesChanged || liveInputOrSurfaceChanged) {
      clearInputGate = true;
      if (state?.completedSteps?.includes('input_gate')) addCleared(['input_gate']);
    }
    requireBtwRefine = Boolean(bundle?.needRefine || bundle?.manifest?.needRefine);
    restart = true;
  }

  const finishedStep = justFinishedStep || null;
  if (action === 'delta_implement' && finishedStep) {
    const plainAuditMatch = /^audit_(\d+)$/.exec(finishedStep);
    const isPostLiveAudit = finishedStep === 'audit_post_live';
    if (plainAuditMatch || isPostLiveAudit) {
      const round = plainAuditMatch ? Number(plainAuditMatch[1]) : null;
      const stepName = isPostLiveAudit ? 'audit_post_live' : finishedStep;
      const fixStepName = isPostLiveAudit ? 'fix_post_live' : `fix_${round}`;
      const fixDone = Boolean(state?.completedSteps?.includes(fixStepName));
      const info = state?.steps?.[stepName] || {};
      const blockingCount = Number(info.blockingCount || 0);
      const actionItemsCount = Number(info.actionItemsCount || 0);
      const sourceFile = isPostLiveAudit ? '.ai/review-post-live.md' : `.ai/review-${round}.md`;
      if (!fixDone && (blockingCount > 0 || actionItemsCount > 0)) {
        const resolvedProcessedId =
          processedId || bundle?.primaryId || bundle?.id || bundle?.ids?.at(-1) || 'merged';
        mergedAuditReview = {
          enabled: true,
          ...(round !== null ? { round } : {}),
          ...(isPostLiveAudit ? { kind: 'audit_post_live' } : {}),
          sourceFile,
          processedId: resolvedProcessedId,
          targetRelative: `.ai/btw/processed/${resolvedProcessedId}/merged-review.md`,
          blockingCount,
          actionItemsCount,
        };
      } else {
        mergedAuditReview = {
          enabled: false,
          ...(round !== null ? { round } : {}),
          ...(isPostLiveAudit ? { kind: 'audit_post_live' } : {}),
          sourceFile,
          processedId: null,
          targetRelative: null,
          blockingCount,
          actionItemsCount,
          reason: fixDone ? 'fix_already_done' : 'no_action_items',
        };
      }
    }
  }

  const clearedList = [...completedSteps];
  return {
    action,
    requestedChangeType,
    completedSteps: clearedList,
    clearCompletedSteps: clearedList,
    stepsToClear: clearedList,
    forceVerifyOnSelfReview,
    requireBtwRefine,
    needsBtwRefine: requireBtwRefine,
    requiresBtwRefine: requireBtwRefine,
    runBtwRefine: requireBtwRefine,
    clearInputGate,
    needsInputGate: clearInputGate,
    requiresInputGate: clearInputGate,
    livePlanChanged,
    casesChanged,
    inputsAdded,
    surfacesAdded,
    verifyCommandsChanged,
    mergedAuditReview,
    rollbackTargetInfo,
    rollbackAllowed: action === 'rollback_and_redo',
    degradedFromRollback,
    warning,
    restart,
    implementDone,
    liveVerifyDone,
  };
}

export function buildBtwRoutingPlan(...args) {
  let cwd = process.cwd();
  let state = null;
  let bundle = null;
  let ctx = {};
  if (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    const opts = args[0];
    cwd = path.resolve(opts.cwd || cwd);
    state = opts.state || null;
    bundle = opts.bundle || opts.merged || opts.change || null;
    ctx = opts;
  } else {
    cwd = path.resolve(args[0] || cwd);
    const looksLikeState = (v) =>
      Boolean(v && typeof v === 'object' && (Array.isArray(v.completedSteps) || v.checkpoints || v.status));
    if (looksLikeState(args[1])) {
      state = args[1];
      bundle = args[2] || null;
      ctx = args[3] || {};
    } else if (looksLikeState(args[2])) {
      bundle = args[1] || null;
      state = args[2];
      ctx = args[3] || {};
    } else {
      bundle = args[1] || null;
      ctx = args[2] || {};
      state = ctx.state || null;
    }
  }
  const { config } = resolveStateAndConfig(cwd, { state: state === null ? undefined : state, config: ctx.config });
  const planPath = path.join(cwd, '.ai', 'plan.md');
  const oldPlanText = ctx.oldPlanText !== undefined ? ctx.oldPlanText : readTextIfExists(planPath) || '';
  const newPlanText =
    ctx.newPlanText !== undefined
      ? ctx.newPlanText
      : bundle?.planText !== undefined && bundle?.planText !== null
        ? bundle.planText
        : oldPlanText;
  return computeBtwRoutingPlan({
    cwd,
    state: state || { completedSteps: [], steps: {} },
    bundle,
    config: ctx.config || config,
    justFinishedStep: ctx.justFinishedStep || null,
    oldPlanText,
    newPlanText,
    oldCasesText: ctx.oldCasesText !== undefined ? ctx.oldCasesText : null,
    newCasesText: ctx.newCasesText !== undefined ? ctx.newCasesText : bundle?.casesText !== undefined ? bundle.casesText : null,
    processedId: ctx.processedId || ctx.primaryId || bundle?.primaryId || bundle?.id || null,
    wasCompleted: Boolean(ctx.wasCompleted),
  });
}

function buildBtwCheckpointExcludes(cwd, state, config) {
  const excludes = [];
  try {
    const liveTestsDir = config?.liveTestsDir || '.live-tests';
    excludes.push(`${liveTestsDir}/local`);
  } catch {
    // ignore
  }
  const addRelIfInside = (rawPath) => {
    if (!rawPath || typeof rawPath !== 'string') return;
    const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
    const rel = path.relative(cwd, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const norm = rel.replace(/\\/g, '/');
      if (norm && !excludes.includes(norm)) excludes.push(norm);
    }
  };
  addRelIfInside(state?.formalReportPath || null);
  addRelIfInside(state?.publishedPrd?.fullPath || null);
  try {
    const planText = readTextIfExists(path.join(cwd, '.ai', 'plan.md')) || '';
    const info = inspectLiveVerificationPlan(planText, { cwd, config });
    if (info.casesFileRelPath && !info.casesFileRelPath.startsWith('.ai/')) {
      addRelIfInside(info.casesFileRelPath);
    }
  } catch {
    // ignore
  }
  return [...new Set(excludes)];
}

function resetAuditState(state) {
  state.audit1Verdict = null;
  state.audit1BlockingCount = 0;
  state.audit1HasActionItems = true;
  state.audit2Verdict = null;
  state.auditRounds = [];
  state.finalAuditVerdict = null;
  state.finalAuditBlockingCount = 0;
  state.auditNeedsHuman = null;
  state.reviewUnresolvedWarning = null;
}

function resetLiveVerifyProgressState(state, { preserveLiveFixTracking = false } = {}) {
  const prev = state.liveVerifyProgress && typeof state.liveVerifyProgress === 'object' ? state.liveVerifyProgress : {};
  const totalFixRoundsRun = Number(prev.totalFixRoundsRun ?? prev.fixRoundsRun ?? 0) || 0;
  state.liveVerifyProgress = {
    phase: 'verify',
    preLiveCp: preserveLiveFixTracking ? prev.preLiveCp ?? null : null,
    latestLiveCp: preserveLiveFixTracking ? prev.latestLiveCp ?? null : null,
    attempts: 0,
    passedCases: [],
    pendingCases: [],
    failedCases: [],
    fixRoundsRun: 0,
    totalFixRoundsRun,
    triageCount: 0,
    liveFixMadeChanges: preserveLiveFixTracking ? true : false,
    fallbackToDeskdive: false,
    lastStatus: null,
    driversUsed: [],
    waitCount: 0,
  };
  state.liveVerifyStatus = null;
  state.liveVerifyNeedsHuman = null;
  state.liveVerifyGateApproved = false;
  state.liveVerifyMetrics = null;
  state.liveVerifyWait = null;
}

function deleteOldReviewArtifacts(aiDir, clearedSet, resetAll = false, resetLiveArtifacts = false) {
  const remove = (name) => {
    try {
      const full = path.join(aiDir, name);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) fs.unlinkSync(full);
    } catch {
      // ignore
    }
  };
  if (resetAll) {
    remove('self-review.md');
    for (const round of [1, 2, 3]) {
      remove(`review-${round}.md`);
      remove(`review-${round}.diff`);
      remove(`fix-${round}-response.md`);
    }
    remove('review-post-live.md');
    remove('review-post-live.diff');
    remove('fix-post-live-response.md');
    remove('e2e-report.md');
    remove('live-fix-response.md');
    return;
  }
  if (clearedSet.has('self_review')) remove('self-review.md');
  for (const round of [1, 2, 3]) {
    if (clearedSet.has(`audit_${round}`) || clearedSet.has(`fix_${round}`)) {
      remove(`review-${round}.md`);
      remove(`review-${round}.diff`);
      remove(`fix-${round}-response.md`);
    }
  }
  if (clearedSet.has('audit_post_live') || clearedSet.has('fix_post_live')) {
    remove('review-post-live.md');
    remove('review-post-live.diff');
    remove('fix-post-live-response.md');
  }
  if (resetLiveArtifacts || clearedSet.has('live_verify') || clearedSet.has('live_fix')) {
    remove('e2e-report.md');
    remove('live-fix-response.md');
  }
}

function refreshBtwLiveCoverageState(cwd, state, config) {
  try {
    const planText = readTextIfExists(path.join(cwd, '.ai', 'plan.md')) || '';
    const info = inspectLiveVerificationPlan(planText, { cwd, config });
    if (info.casesFileRelPath) state.liveVerifyCasesFile = info.casesFileRelPath;
    if (!info.enabled) return;
    const cov = evaluateLiveCoverage(info, null, { cwd, planText });
    const coverageOk = Boolean(
      cov.ok &&
        !info.scopeAndroidUncovered &&
        !info.casesFileConflict &&
        !info.casesFileInvalid &&
        !info.casesFileMissing &&
        !info.casesFileUnreadable &&
        (info.duplicateCaseIds || []).length === 0 &&
        (info.requiredInputsErrors || []).length === 0 &&
        (info.casesFileMissingSurface || []).length === 0 &&
        (info.invalidSurfaces || []).length === 0 &&
        (info.missingSelectedSuites || []).length === 0 &&
        (info.invalidSelectedSuites || []).length === 0 &&
        (info.invalidSuiteExemptions || []).length === 0 &&
        (info.dataModeViolations || []).length === 0 &&
        (info.invalidFixtureRefs || []).length === 0 &&
        (info.liveAssets?.errors || []).length === 0 &&
        info.suiteSelection?.ok !== false,
    );
    state.liveVerifyCoverage = {
      ok: coverageOk,
      affectedSurfaces: [...(info.affectedSurfaces || [])],
      missingSurfaces: [...(cov.missingSurfaces || [])],
      exemptions: (info.surfaceExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
      missingSurfaceCases: [...(cov.missingSurfaceCases || [])],
      duplicateCaseIds: [...(info.duplicateCaseIds || [])],
      selectedSuites: [...(info.selectedSuites || [])],
      dataModeViolations: (info.dataModeViolations || []).map((v) => ({ ...v })),
      invalidFixtureRefs: [...(info.invalidFixtureRefs || [])],
      updatedAt: new Date().toISOString(),
    };
  } catch {
    // coverage refresh is best-effort
  }
}

function normalizeApplyArgs(cwdOrOpts, stateOrBundle, bundleOrCtx, maybeCtx) {
  const looksLikeState = (v) =>
    Boolean(v && typeof v === 'object' && (Array.isArray(v.completedSteps) || v.checkpoints || v.status));
  if (cwdOrOpts && typeof cwdOrOpts === 'object' && !Array.isArray(cwdOrOpts)) {
    const opts = cwdOrOpts;
    return {
      cwd: path.resolve(opts.cwd || process.cwd()),
      state: opts.state || null,
      bundle: opts.bundle || opts.merged || null,
      ctx: opts,
    };
  }
  const cwd = path.resolve(cwdOrOpts || process.cwd());
  if (looksLikeState(stateOrBundle)) {
    return {
      cwd,
      state: stateOrBundle,
      bundle: bundleOrCtx || maybeCtx || null,
      ctx: maybeCtx || {},
    };
  }
  if (looksLikeState(bundleOrCtx)) {
    return {
      cwd,
      state: bundleOrCtx,
      bundle: stateOrBundle || null,
      ctx: maybeCtx || {},
    };
  }
  if (bundleOrCtx && typeof bundleOrCtx === 'object' && looksLikeState(bundleOrCtx.state)) {
    return {
      cwd,
      state: bundleOrCtx.state,
      bundle: stateOrBundle || null,
      ctx: bundleOrCtx,
    };
  }
  return {
    cwd,
    state: bundleOrCtx?.state || maybeCtx?.state || null,
    bundle: stateOrBundle || null,
    ctx: bundleOrCtx && typeof bundleOrCtx === 'object' ? bundleOrCtx : maybeCtx || {},
  };
}

export function applyBtwToState(cwdOrOpts, stateOrBundle, bundleOrCtx, maybeCtx) {
  const { cwd, state, bundle, ctx } = normalizeApplyArgs(cwdOrOpts, stateOrBundle, bundleOrCtx, maybeCtx);
  if (!state || !bundle) {
    return { ok: false, applied: false, errors: ['applyBtwToState requires state and bundle'] };
  }
  const { config } = resolveStateAndConfig(cwd, { state, config: ctx.config });
  state.completedSteps = Array.isArray(state.completedSteps) ? state.completedSteps : [];
  state.steps = state.steps && typeof state.steps === 'object' ? state.steps : {};
  state.steeringCount = Number.isFinite(Number(state.steeringCount)) ? Math.max(0, Math.trunc(Number(state.steeringCount))) : 0;
  state.steeringHistory = Array.isArray(state.steeringHistory) ? state.steeringHistory : [];
  state.steeringNotes = Array.isArray(state.steeringNotes) ? state.steeringNotes : [];
  state.deltaCycle = Number.isFinite(Number(state.deltaCycle)) ? Math.max(0, Math.trunc(Number(state.deltaCycle))) : 0;
  const wasCompleted = ctx.wasCompleted === true || state.status === 'completed';
  const planPath = path.join(cwd, '.ai', 'plan.md');
  const prdPath = path.join(cwd, '.ai', 'prd.md');
  const aiDir = path.join(cwd, '.ai');
  const oldPlanText = readTextIfExists(planPath) || '';
  const oldCasesRelCheck = (() => {
    try {
      return inspectLiveVerificationPlan(oldPlanText, { cwd, config }).casesFileRelPath || null;
    } catch {
      return null;
    }
  })();
  const oldCasesText = oldCasesRelCheck ? readTextIfExists(path.resolve(cwd, oldCasesRelCheck)) : null;
  const planFromBundle = bundle.planText !== undefined ? bundle.planText : bundle.fileContents?.plan?.content ?? null;
  const prdFromBundle = bundle.prdText !== undefined ? bundle.prdText : bundle.fileContents?.prd?.content ?? null;
  const casesFromBundle = bundle.casesText !== undefined ? bundle.casesText : bundle.fileContents?.cases?.content ?? null;
  const newPlanBase = planFromBundle !== null && planFromBundle !== undefined ? planFromBundle : oldPlanText;
  const newCasesText = casesFromBundle !== null && casesFromBundle !== undefined ? casesFromBundle : oldCasesText;
  const ids = Array.isArray(bundle.mergedIds)
    ? bundle.mergedIds
    : Array.isArray(bundle.ids)
      ? bundle.ids
      : bundle.id
        ? [bundle.id]
        : [];
  const primaryId = bundle.primaryId || bundle.id || ids[ids.length - 1] || null;
  const steeringNotes = Array.isArray(bundle.steeringNotes)
    ? bundle.steeringNotes.map((note) => String(note || '').trim()).filter(Boolean)
    : [];
  const deltaText = typeof bundle.deltaText === 'string' ? bundle.deltaText : '';
  const originalChangeType = bundle.changeType || bundle.manifest?.changeType || 'note_only';
  const routing = computeBtwRoutingPlan({
    cwd,
    state,
    bundle: {
      ...bundle,
      changeType: originalChangeType,
      needRefine: Boolean(bundle.needRefine || bundle.manifest?.needRefine),
      rollbackTarget: bundle.rollbackTarget || bundle.manifest?.rollbackTarget || null,
    },
    config,
    justFinishedStep: ctx.justFinishedStep || null,
    oldPlanText,
    newPlanText: newPlanBase,
    oldCasesText,
    newCasesText,
    processedId: primaryId,
    wasCompleted,
  });
  if (routing.error) {
    return { ok: false, applied: false, errors: [routing.error], routing };
  }
  const effectiveAction = routing.action;
  const warnings = Array.isArray(bundle.warnings) ? [...bundle.warnings] : [];
  if (routing.warning) warnings.push(routing.warning);
  const seq = state.steeringCount + 1;
  const now = new Date().toISOString();
  const git = ctx.git !== undefined ? ctx.git : createGitGuard();
  const extraExcludes = buildBtwCheckpointExcludes(cwd, state, config);
  let steeringBaseCp = null;
  let degradedFromRollback = Boolean(routing.degradedFromRollback);
  let effectiveActionFinal = effectiveAction;
  let rolledBack = false;

  if (effectiveAction === 'rollback_and_redo') {
    const targetRef = routing.rollbackTargetInfo?.ref || null;
    if (
      targetRef &&
      git &&
      typeof git.rollbackWorkingTreeTo === 'function' &&
      git.isGitRepo?.(cwd) !== false
    ) {
      try {
        rolledBack = Boolean(git.rollbackWorkingTreeTo(cwd, targetRef, { extraExcludes }));
      } catch {
        rolledBack = false;
      }
    }
    if (!rolledBack) {
      effectiveActionFinal = 'delta_implement';
      degradedFromRollback = true;
      warnings.push(
        'rollback_and_redo could not roll back the working tree safely; degraded to delta_implement',
      );
    } else {
      steeringBaseCp = targetRef;
    }
  }

  const implementDoneBefore = state.completedSteps.includes('implement');
  if (effectiveActionFinal === 'delta_implement') {
    if (implementDoneBefore || routing.requestedChangeType === 'rollback_and_redo') {
      if (!steeringBaseCp) {
        if (git && typeof git.createCheckpoint === 'function' && git.isGitRepo?.(cwd) !== false) {
          try {
            steeringBaseCp = git.createCheckpoint(cwd, `checkpoint-steering-${seq} before ${routing.requestedChangeType}`, {
              extraExcludes,
            });
          } catch {
            steeringBaseCp = null;
          }
        }
      }
      if (!steeringBaseCp) {
        steeringBaseCp =
          state.checkpoints?.cp6 ||
          state.checkpoints?.cp5 ||
          state.checkpoints?.cp0 ||
          state.baseCommit ||
          null;
      }
      if (steeringBaseCp) {
        state.checkpoints = state.checkpoints && typeof state.checkpoints === 'object' ? state.checkpoints : {};
        state.checkpoints[`cp_steering_${seq}`] = steeringBaseCp;
      }
    }
  }

  // Extra notes: note_only notes may come from steeringNotes and/or delta.md (merged bundles
  // concatenate both), so keep delta content even when steeringNotes are also present.
  const notesForState = [...steeringNotes];
  if (effectiveActionFinal === 'note_only' && deltaText.trim()) {
    const deltaNote = deltaText.trim();
    if (!notesForState.includes(deltaNote)) notesForState.push(deltaNote);
  }

  const logSummary =
    typeof bundle.summary === 'string' && bundle.summary.trim()
      ? bundle.summary.trim().replace(/\s+/g, ' ')
      : routing.requestedChangeType;
  const logLineParts = [
    `[${now}]`,
    `seq=${seq}`,
    `ids=${ids.join(',') || primaryId || 'n/a'}`,
    `type=${routing.requestedChangeType}`,
    `action=${effectiveActionFinal}`,
    `summary=${logSummary}`,
    `cleared=${routing.completedSteps.join(',') || 'none'}`,
    ...(routing.forceVerifyOnSelfReview ? ['forceVerifyOnSelfReview=true'] : []),
    ...(routing.requireBtwRefine ? ['needRefine=true'] : []),
    ...(degradedFromRollback ? ['degraded=rollback_to_base_blocked'] : []),
  ];
  const logLines = [`- ${logLineParts.join(' ')}`];
  if (notesForState.length > 0 && effectiveActionFinal !== 'note_only') {
    logLines.push(`  - steeringNotes: ${notesForState.join(' | ').replace(/\s+/g, ' ')}`);
  }
  const appendedPlan = appendSteeringSectionToPlan(newPlanBase, {
    notes: effectiveActionFinal === 'note_only' ? notesForState : [],
    includeNotes: effectiveActionFinal === 'note_only',
    logLines,
    includeLog: true,
  });
  atomicWriteFileSync(planPath, appendedPlan.endsWith('\n') ? appendedPlan : `${appendedPlan}\n`);

  if (prdFromBundle !== null && prdFromBundle !== undefined) {
    atomicWriteFileSync(prdPath, prdFromBundle.endsWith('\n') ? prdFromBundle : `${prdFromBundle}\n`);
    try {
      const prdInfo = inspectPrdDocument(prdFromBundle);
      state.prdEnabled = config?.prd !== false && prdInfo.enabled;
    } catch {
      // leave state.prdEnabled unchanged on inspection failure
    }
  }

  let targetCasesRel = bundle.casesRelPath || bundle.manifest?.files?.casesRelPath || null;
  if (casesFromBundle !== null && casesFromBundle !== undefined) {
    if (!targetCasesRel) {
      try {
        targetCasesRel = inspectLiveVerificationPlan(appendedPlan, { cwd, config }).casesFileRelPath || null;
      } catch {
        targetCasesRel = null;
      }
    }
    if (targetCasesRel) {
      const normalizedRel = normalizeRepoRelPath(targetCasesRel);
      const abs = path.resolve(cwd, normalizedRel);
      const relToCwd = path.relative(cwd, abs);
      if (normalizedRel && relToCwd && !relToCwd.startsWith('..') && !path.isAbsolute(relToCwd)) {
        atomicWriteFileSync(abs, casesFromBundle.endsWith('\n') ? casesFromBundle : `${casesFromBundle}\n`);
        state.liveVerifyCasesFile = normalizedRel;
      }
    }
  }

  let deltaFile = null;
  if (effectiveActionFinal === 'delta_implement' || effectiveActionFinal === 'rollback_and_redo') {
    deltaFile = `.ai/btw-delta-${seq}.md`;
    const deltaBody = [
      `# Super-Orch Incremental Delta #${seq}`,
      '',
      `- **Change IDs**: ${ids.join(', ') || primaryId || 'n/a'}`,
      `- **Requested Type**: ${routing.requestedChangeType}`,
      `- **Action**: ${effectiveActionFinal}`,
      `- **Applied At**: ${now}`,
      `- **Summary**: ${logSummary}`,
      `- **Need Refine**: ${Boolean(routing.requireBtwRefine)}`,
      `- **Steering Base Checkpoint**: ${steeringBaseCp || 'n/a'}`,
      '',
      '## Delta Instructions',
      '',
      deltaText.trim() || '(see steering notes below)',
      '',
      ...(notesForState.length > 0
        ? ['## Steering Notes', '', ...notesForState.map((note) => `- ${note}`), '']
        : []),
      ...(routing.mergedAuditReview?.enabled
        ? [
            '## Merged Audit Review',
            '',
            `Read \`${routing.mergedAuditReview.targetRelative}\` and fix all still-valid B*/R* findings together with this delta.`,
            '',
          ]
        : []),
    ].join('\n');
    atomicWriteFileSync(path.join(aiDir, `btw-delta-${seq}.md`), deltaBody);
  }

  // A1 audit: snapshot merged review before old review files are cleared.
  let mergedAuditReviewPath = null;
  let mergedAuditReviewRound = null;
  let mergedAuditReviewBlockingCount = null;
  if (routing.mergedAuditReview?.enabled) {
    const sourceReview = path.join(cwd, routing.mergedAuditReview.sourceFile);
    if (fs.existsSync(sourceReview) && fs.statSync(sourceReview).isFile()) {
      const processedIdForReview = routing.mergedAuditReview.processedId || primaryId || 'merged';
      const targetDir = path.join(getBtwProcessedDir(cwd), processedIdForReview);
      fs.mkdirSync(targetDir, { recursive: true });
      const dest = path.join(targetDir, 'merged-review.md');
      fs.copyFileSync(sourceReview, dest);
      mergedAuditReviewPath = `.ai/btw/processed/${processedIdForReview}/merged-review.md`;
      mergedAuditReviewRound = routing.mergedAuditReview.round;
      mergedAuditReviewBlockingCount = routing.mergedAuditReview.blockingCount;
    }
  }

  // Apply completedSteps cleanup and resets for the chosen route.
  const clearedSet = new Set(routing.completedSteps);
  const patchTestsLiveReset =
    effectiveActionFinal === 'patch_tests' && (routing.casesChanged || routing.livePlanChanged);
  const patchTestsStage7Only =
    effectiveActionFinal === 'patch_tests' &&
    !clearedSet.has('implement') &&
    !clearedSet.has('self_review') &&
    !clearedSet.has('audit_1') &&
    (patchTestsLiveReset ||
      [...clearedSet].some((step) => DOWNSTREAM_FROM_LIVE_VERIFY.includes(step)));
  const preserveLiveFixTracking = Boolean(
    patchTestsStage7Only &&
      !wasCompleted &&
      !routing.liveVerifyDone &&
      (state.liveVerifyProgress?.liveFixMadeChanges === true ||
        state.steps?.audit_post_live?.verdict === 'RE_REVIEW'),
  );
  const patchTestsCompletedStage7Rerun = Boolean(patchTestsStage7Only && wasCompleted);
  const patchTestsRerunsSelfReview =
    effectiveActionFinal === 'patch_tests' &&
    clearedSet.has('self_review') &&
    !clearedSet.has('implement') &&
    implementDoneBefore;
  let patchTestsFreshCp = null;
  if (
    patchTestsRerunsSelfReview &&
    git &&
    typeof git.createCheckpoint === 'function' &&
    git.isGitRepo?.(cwd) !== false
  ) {
    try {
      patchTestsFreshCp = git.createCheckpoint(
        cwd,
        `checkpoint-steering-${seq} before patch_tests self_review`,
        { extraExcludes },
      );
    } catch {
      patchTestsFreshCp = null;
    }
  }
  let patchTestsPreLiveCp = null;
  if (
    patchTestsCompletedStage7Rerun &&
    git &&
    typeof git.createCheckpoint === 'function' &&
    git.isGitRepo?.(cwd) !== false
  ) {
    try {
      patchTestsPreLiveCp = git.createCheckpoint(
        cwd,
        `checkpoint-steering-${seq} before patch_tests live_verify`,
        { extraExcludes },
      );
    } catch {
      patchTestsPreLiveCp = null;
    }
  }
  for (const stepName of clearedSet) {
    const idx = state.completedSteps.indexOf(stepName);
    if (idx >= 0) state.completedSteps.splice(idx, 1);
    if (state.steps) delete state.steps[stepName];
  }
  const clearCheckpointKeys = (keys) => {
    if (!state.checkpoints || typeof state.checkpoints !== 'object') return;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(state.checkpoints, key)) {
        state.checkpoints[key] = null;
      }
    }
  };
  if (effectiveActionFinal === 'delta_implement' || effectiveActionFinal === 'rollback_and_redo') {
    clearCheckpointKeys(['cp0', 'cp1', 'cp2', 'cp3', 'cp4', 'cp5', 'cp6']);
  } else if (effectiveActionFinal === 'patch_tests') {
    if (clearedSet.has('self_review')) {
      clearCheckpointKeys(['cp1', 'cp2', 'cp3', 'cp4', 'cp5', 'cp6']);
    } else if (
      !preserveLiveFixTracking &&
      (patchTestsLiveReset ||
        [...clearedSet].some((step) => DOWNSTREAM_FROM_LIVE_VERIFY.includes(step)))
    ) {
      clearCheckpointKeys(['cp5', 'cp6']);
    }
  }
  if (patchTestsFreshCp) {
    state.checkpoints = state.checkpoints && typeof state.checkpoints === 'object' ? state.checkpoints : {};
    state.checkpoints[`cp_steering_${seq}`] = patchTestsFreshCp;
    state.checkpoints.cp0 = patchTestsFreshCp;
  }
  if (clearedSet.has('archive')) state.archiveDir = null;
  const auditAffected =
    effectiveActionFinal === 'delta_implement' ||
    effectiveActionFinal === 'rollback_and_redo' ||
    ['self_review', 'audit_1', 'fix_1', 'audit_2', 'fix_2', 'audit_3', 'fix_3'].some((step) =>
      clearedSet.has(step),
    );
  const liveAffected =
    effectiveActionFinal === 'delta_implement' ||
    effectiveActionFinal === 'rollback_and_redo' ||
    clearedSet.has('self_review') ||
    patchTestsLiveReset ||
    [...clearedSet].some((step) => DOWNSTREAM_FROM_LIVE_VERIFY.includes(step));
  if (liveAffected && state.steps) {
    for (const stepName of ['live_verify', 'live_fix', 'live_triage', 'audit_post_live', 'fix_post_live', 'live_promote']) {
      if (!clearedSet.has(stepName)) delete state.steps[stepName];
    }
  }
  if (auditAffected) resetAuditState(state);
  if (liveAffected) {
    resetLiveVerifyProgressState(state, { preserveLiveFixTracking });
    if (patchTestsCompletedStage7Rerun && patchTestsPreLiveCp) {
      state.checkpoints = state.checkpoints && typeof state.checkpoints === 'object' ? state.checkpoints : {};
      state.checkpoints[`cp_steering_${seq}`] = patchTestsPreLiveCp;
      state.liveVerifyProgress.preLiveCp = patchTestsPreLiveCp;
    }
  }
  if (clearedSet.has('live_promote') || (liveAffected && !preserveLiveFixTracking)) {
    state.livePromoteSummary = null;
  }
  if (
    effectiveActionFinal === 'delta_implement' ||
    effectiveActionFinal === 'rollback_and_redo' ||
    clearedSet.has('implement')
  ) {
    state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
    state.sessions.coderImpl = null;
  }
  deleteOldReviewArtifacts(
    aiDir,
    clearedSet,
    effectiveActionFinal === 'delta_implement' || effectiveActionFinal === 'rollback_and_redo',
    liveAffected,
  );
  if (wasCompleted) {
    state.deltaCycle += 1;
    if (clearedSet.size > 0) {
      state.status = 'running';
      state.archiveDir = null;
    }
  } else if (clearedSet.size > 0 && state.status === 'completed') {
    state.status = 'running';
  }

  if (notesForState.length > 0) {
    for (const note of notesForState) {
      if (!state.steeringNotes.includes(note)) state.steeringNotes.push(note);
    }
  }

  // Active steering metadata used by prompt injection / incremental implement / self_review.
  const activeSteering = {
    seq,
    id: primaryId,
    ids: [...ids],
    requestedChangeType: routing.requestedChangeType,
    changeType: effectiveActionFinal,
    action: effectiveActionFinal,
    summary: logSummary,
    needRefine: Boolean(routing.requireBtwRefine),
    forceVerifyOnSelfReview: Boolean(routing.forceVerifyOnSelfReview),
    deltaFile,
    steeringBaseCp,
    mergedAuditReview: mergedAuditReviewPath,
    ...(mergedAuditReviewRound ? { mergedAuditReviewRound } : {}),
    ...(mergedAuditReviewBlockingCount !== null ? { mergedAuditReviewBlockingCount } : {}),
    incrementalImplement:
      effectiveActionFinal === 'rollback_and_redo' ||
      (effectiveActionFinal === 'delta_implement' &&
        (implementDoneBefore || routing.requestedChangeType === 'rollback_and_redo')),
    verifyCommandsChanged: Boolean(routing.verifyCommandsChanged),
    clearInputGate: Boolean(routing.clearInputGate),
    degradedFromRollback,
    ...(routing.warning ? { warning: routing.warning } : {}),
    appliedAt: now,
    justFinishedStep: ctx.justFinishedStep || null,
    nextPlannedStep: ctx.nextPlannedStep || null,
  };
  if (effectiveActionFinal === 'note_only') {
    // Keep any existing active steering; note_only only appends notes/log.
  } else if (effectiveActionFinal === 'patch_tests') {
    const previousActive =
      state.activeSteering && typeof state.activeSteering === 'object' ? state.activeSteering : {};
    // A patch_tests bundle may arrive after a delta was absorbed but before its incremental
    // implement ran; keep the pending delta baseline/delta file instead of clobbering it.
    const preservePendingIncremental = Boolean(
      !implementDoneBefore && previousActive.incrementalImplement && previousActive.deltaFile,
    );
    const preservedFields = preservePendingIncremental
      ? {
          deltaFile: previousActive.deltaFile,
          steeringBaseCp: previousActive.steeringBaseCp,
          needRefine: Boolean(previousActive.needRefine || activeSteering.needRefine),
          mergedAuditReview: activeSteering.mergedAuditReview || previousActive.mergedAuditReview || null,
          incrementalImplement: true,
          ...(previousActive.mergedAuditReviewRound
            ? { mergedAuditReviewRound: previousActive.mergedAuditReviewRound }
            : {}),
          ...(previousActive.mergedAuditReviewBlockingCount !== undefined
            ? { mergedAuditReviewBlockingCount: previousActive.mergedAuditReviewBlockingCount }
            : {}),
        }
      : {
          deltaFile: activeSteering.deltaFile,
          steeringBaseCp: activeSteering.steeringBaseCp,
          needRefine: Boolean(activeSteering.needRefine),
          mergedAuditReview: activeSteering.mergedAuditReview,
          incrementalImplement: Boolean(activeSteering.incrementalImplement),
        };
    state.activeSteering = {
      ...previousActive,
      ...activeSteering,
      ...preservedFields,
      forceVerifyOnSelfReview: Boolean(
        routing.forceVerifyOnSelfReview ||
          (preservePendingIncremental && previousActive.forceVerifyOnSelfReview),
      ),
    };
    if (!preservePendingIncremental) {
      delete state.activeSteering.mergedAuditReviewRound;
      delete state.activeSteering.mergedAuditReviewBlockingCount;
    }
  } else {
    state.activeSteering = activeSteering;
  }

  state.steeringCount = seq;
  const historyEntry = {
    seq,
    at: now,
    appliedAt: now,
    id: primaryId,
    ids: [...ids],
    changeType: routing.requestedChangeType,
    requestedChangeType: routing.requestedChangeType,
    effectiveChangeType: effectiveActionFinal,
    action: effectiveActionFinal,
    summary: logSummary,
    steeringNotes: [...notesForState],
    clearedSteps: [...routing.completedSteps],
    completedSteps: [...routing.completedSteps],
    forceVerifyOnSelfReview: Boolean(routing.forceVerifyOnSelfReview),
    needRefine: Boolean(routing.requireBtwRefine),
    steeringBaseCp,
    deltaFile,
    mergedAuditReview: mergedAuditReviewPath,
    degradedFromRollback,
    ...(routing.warning ? { warning: routing.warning } : {}),
    warnings: [...warnings],
    justFinishedStep: ctx.justFinishedStep || null,
    nextPlannedStep: ctx.nextPlannedStep || null,
  };
  state.steeringHistory.push(historyEntry);
  refreshBtwLiveCoverageState(cwd, state, config);
  const restart = Boolean(
    routing.restart ||
      clearedSet.size > 0 ||
      effectiveActionFinal === 'delta_implement' ||
      patchTestsLiveReset,
  );

  return {
    ok: true,
    applied: true,
    action: effectiveActionFinal,
    effectiveAction: effectiveActionFinal,
    requestedChangeType: routing.requestedChangeType,
    changeType: effectiveActionFinal,
    seq,
    id: primaryId,
    ids: [...ids],
    summary: logSummary,
    clearedSteps: [...routing.completedSteps],
    clearedCompletedSteps: [...routing.completedSteps],
    forceVerifyOnSelfReview: Boolean(routing.forceVerifyOnSelfReview),
    needRefine: Boolean(routing.requireBtwRefine),
    requireBtwRefine: Boolean(routing.requireBtwRefine),
    clearInputGate: Boolean(routing.clearInputGate),
    mergedAuditReview: mergedAuditReviewPath,
    steeringBaseCp,
    deltaFile,
    incrementalImplement: activeSteering.incrementalImplement,
    degradedFromRollback,
    warnings,
    restart,
    routing,
    state,
  };
}

/**
 * Read a single queued bundle (without consuming) by id; used by tests / diagnostics.
 */
export function getBtwBundle(cwd, id) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  if (!safeId(resolvedCwd, id)) return null;
  const dir = path.join(getBtwInboxDir(resolvedCwd), String(id));
  if (!fs.existsSync(dir)) return null;
  const manifest = readManifestFromDir(dir) || {};
  return { id: String(id), dir, path: dir, manifest };
}
