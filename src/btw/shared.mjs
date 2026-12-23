import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadState, getRunLockPath } from '../state.mjs';
import { mergeResumeConfig, resolveConfig } from '../config.mjs';
import { inspectLiveVerificationPlan } from '../live-verify.mjs';
import {
  DEFAULT_LIVE_CASES_FILE,
  getRuntimePath,
} from '../paths.mjs';
import { BTW_CHANGE_TYPES, BTW_CHANGE_PRIORITY, BTW_ID_RE, BTW_PLACEHOLDER_RE } from './constants.mjs';

export function getBtwDir(cwd) {
  return getRuntimePath(cwd, 'btw');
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

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readJsonFile(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export function readTextIfExists(filePath) {
  try {
    if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return fs.readFileSync(filePath, 'utf8');
    }
  } catch {
    // ignore
  }
  return null;
}

export function resolveStateAndConfig(cwd, { state = undefined, config = undefined } = {}) {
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

export function getRunLockStatus(cwd) {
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

export function isBackendRunning(cwd) {
  return Boolean(getRunLockStatus(cwd).alive);
}

export function normalizeIdList(cwd) {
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

export function readManifestFromDir(bundleDir) {
  const manifest = readJsonFile(path.join(bundleDir, 'manifest.json'), null);
  return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : null;
}

export function listProcessedIds(cwd) {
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

export function listResultFiles(cwd) {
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


export function normalizeRepoRelPath(raw) {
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

export function readResultFile(cwd, id) {
  return readJsonFile(path.join(getBtwResultsDir(cwd), `${id}.json`), null);
}

export function resolveCurrentCasesTarget(cwd, state, config) {
  const planPath = getRuntimePath(cwd, 'plan.md');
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
    DEFAULT_LIVE_CASES_FILE;
  return { relPath: fallbackRel, absPath: path.resolve(cwd, fallbackRel) };
}

export function parseBundleFileEntry(bundleDir, value, key) {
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

export function computeEffectiveBaselinePaths(cwd, state, config, pendingBundles = listPendingBundles(cwd)) {
  const planPath = getRuntimePath(cwd, 'plan.md');
  const prdPath = getRuntimePath(cwd, 'prd.md');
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


export function listPendingBundles(cwd) {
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

export function safeId(cwd, id) {
  return BTW_ID_RE.test(String(id || '').trim());
}
