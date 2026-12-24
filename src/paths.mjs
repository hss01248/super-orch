import fs from 'node:fs';
import path from 'node:path';

export const SUPER_ORCH_ROOT = '.super-orch';
export const DEFAULT_RUNTIME_DIR = '.super-orch/runtime';
export const LEGACY_RUNTIME_DIR = '.ai';
export const DEFAULT_LIVE_TESTS_DIR = '.super-orch/live-tests';
export const LEGACY_LIVE_TESTS_DIR = '.live-tests';
export const DEFAULT_LIVE_LOCAL_SUBDIR = 'local';
export const DEFAULT_DEPLOY_DIR = '.super-orch/deploy';
export const DEFAULT_DEPLOY_LOCAL_SUBDIR = 'local';
export const DEFAULT_DEPLOY_RELEASES_DIR = '.super-orch/deploy/releases';
export const DEFAULT_RUNTIME_RELEASES_DIR = '.super-orch/runtime/releases';

export const DEFAULT_LIVE_CASES_FILE = `${DEFAULT_RUNTIME_DIR}/live-verify-cases.md`;
export const LEGACY_LIVE_CASES_FILE = `${LEGACY_RUNTIME_DIR}/live-verify-cases.md`;
export const DEFAULT_PRD_FILE = `${DEFAULT_RUNTIME_DIR}/prd.md`;
export const LEGACY_PRD_FILE = `${LEGACY_RUNTIME_DIR}/prd.md`;
export const DEFAULT_PRD_INITIAL_FILE = `${DEFAULT_RUNTIME_DIR}/prd-initial.md`;
export const LEGACY_PRD_INITIAL_FILE = `${LEGACY_RUNTIME_DIR}/prd-initial.md`;
export const DEFAULT_LIVE_INPUTS_FILE = `${DEFAULT_RUNTIME_DIR}/live-inputs.local.env`;
export const DEFAULT_FLOW_CONFIG_FILE = `${DEFAULT_RUNTIME_DIR}/flow.json`;
export const DEFAULT_DEPLOY_PLAN_FILE = `${DEFAULT_RUNTIME_DIR}/deploy-plan.md`;
export const LEGACY_DEPLOY_PLAN_FILE = `${LEGACY_RUNTIME_DIR}/deploy-plan.md`;

function toPosix(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Detect whether a workspace uses the unified `.super-orch/runtime/` layout or
 * falls back to the legacy `.ai/` directory for backward compatibility.
 *
 * Resolution order:
 * 1. If `<cwd>/.super-orch/runtime` exists -> new layout (`.super-orch/runtime`)
 * 2. Else if `<cwd>/.ai` exists -> legacy layout (`.ai`, `legacy: true`)
 * 3. Else -> new layout (`.super-orch/runtime`)
 */
export function resolveRuntimeDirInfo(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const newAbs = path.join(resolvedCwd, ...DEFAULT_RUNTIME_DIR.split('/'));
  if (fs.existsSync(newAbs)) {
    return { relPath: DEFAULT_RUNTIME_DIR, absPath: newAbs, legacy: false };
  }
  const legacyAbs = path.join(resolvedCwd, LEGACY_RUNTIME_DIR);
  if (fs.existsSync(legacyAbs)) {
    return { relPath: LEGACY_RUNTIME_DIR, absPath: legacyAbs, legacy: true };
  }
  return { relPath: DEFAULT_RUNTIME_DIR, absPath: newAbs, legacy: false };
}

export function getRuntimeDirRel(cwd) {
  return resolveRuntimeDirInfo(cwd).relPath;
}

export function getRuntimeDir(cwd) {
  return resolveRuntimeDirInfo(cwd).absPath;
}

export function getRuntimeRelPath(cwd, ...segments) {
  const base = getRuntimeDirRel(cwd);
  const tail = segments
    .map((s) => toPosix(s))
    .filter(Boolean)
    .join('/');
  return tail ? `${base}/${tail}` : base;
}

export function getRuntimePath(cwd, ...segments) {
  const base = getRuntimeDir(cwd);
  return segments.length > 0 ? path.join(base, ...segments) : base;
}

/**
 * Resolve the default project-level live-tests directory.
 * Prefers `.super-orch/live-tests`; falls back to legacy `.live-tests` only when
 * the new directory does not exist yet and the legacy directory already exists.
 */
export function resolveDefaultLiveTestsDirInfo(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const newAbs = path.join(resolvedCwd, ...DEFAULT_LIVE_TESTS_DIR.split('/'));
  if (fs.existsSync(newAbs)) {
    return { relPath: DEFAULT_LIVE_TESTS_DIR, absPath: newAbs, legacy: false };
  }
  const legacyAbs = path.join(resolvedCwd, LEGACY_LIVE_TESTS_DIR);
  if (fs.existsSync(legacyAbs)) {
    return { relPath: LEGACY_LIVE_TESTS_DIR, absPath: legacyAbs, legacy: true };
  }
  return { relPath: DEFAULT_LIVE_TESTS_DIR, absPath: newAbs, legacy: false };
}

export function resolveDefaultLiveTestsDirRel(cwd) {
  return resolveDefaultLiveTestsDirInfo(cwd).relPath;
}

export function getRuntimeFileOrDefault(cwd, fileName) {
  return getRuntimeRelPath(cwd, fileName);
}

/**
 * Returns true when `relPath` sits inside the runtime directory (`.super-orch/runtime`
 * or legacy `.ai`).
 */
export function isInsideRuntimeDir(relPath, runtimeDirRel = null) {
  const norm = toPosix(relPath);
  if (!norm) return false;
  const candidates = new Set([DEFAULT_RUNTIME_DIR, LEGACY_RUNTIME_DIR]);
  if (runtimeDirRel) {
    const custom = toPosix(runtimeDirRel);
    if (custom) candidates.add(custom);
  }
  for (const prefix of candidates) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/**
 * Strip the runtime directory prefix (`.super-orch/runtime/` or `.ai/`) from a
 * repo-relative path. Returns null if the path is not inside a runtime directory.
 */
export function stripRuntimeDirPrefix(relPath, runtimeDirRel = null) {
  const norm = toPosix(relPath);
  if (!norm) return null;
  const candidates = [];
  if (runtimeDirRel) candidates.push(toPosix(runtimeDirRel));
  if (!candidates.includes(DEFAULT_RUNTIME_DIR)) candidates.push(DEFAULT_RUNTIME_DIR);
  if (!candidates.includes(LEGACY_RUNTIME_DIR)) candidates.push(LEGACY_RUNTIME_DIR);
  for (const prefix of candidates) {
    if (norm.startsWith(`${prefix}/`)) {
      return norm.slice(prefix.length + 1);
    }
  }
  return null;
}

/**
 * Check if a candidate `liveTestsDir` collides with reserved harness directories
 * (`.git`, `.ai`, `.super-orch` root itself, or `.super-orch/runtime`).
 */
export function getReservedLiveTestsReason(posixNorm) {
  const lower = toPosix(posixNorm).toLowerCase();
  if (!lower) return 'path is empty';
  if (lower === '.git' || lower.startsWith('.git/')) {
    return `path is reserved for harness artifacts: ${posixNorm}`;
  }
  if (lower === LEGACY_RUNTIME_DIR || lower.startsWith(`${LEGACY_RUNTIME_DIR}/`)) {
    return `path is reserved for harness artifacts: ${posixNorm}`;
  }
  if (lower === SUPER_ORCH_ROOT) {
    return `path must be a subdirectory under ${SUPER_ORCH_ROOT} (e.g. ${DEFAULT_LIVE_TESTS_DIR}), not the root itself`;
  }
  if (lower === DEFAULT_RUNTIME_DIR || lower.startsWith(`${DEFAULT_RUNTIME_DIR}/`)) {
    return `path is reserved for harness runtime artifacts: ${posixNorm}`;
  }
  return null;
}

/**
 * Normalize default runtime exclude pathspecs used by git-guard/diff/rollback.
 * Includes both `.super-orch/runtime` and legacy `.ai` so neither layout leaks
 * into business diffs or WIP checkpoints.
 */
export function getRuntimeExcludePaths(cwd = null) {
  const set = new Set([DEFAULT_RUNTIME_DIR, LEGACY_RUNTIME_DIR]);
  if (cwd) {
    const info = resolveRuntimeDirInfo(cwd);
    if (info.relPath) set.add(info.relPath);
  }
  return [...set];
}

export function getLocalLiveExcludePaths(cwd = null, liveTestsDir = null) {
  const set = new Set([
    `${DEFAULT_LIVE_TESTS_DIR}/${DEFAULT_LIVE_LOCAL_SUBDIR}`,
    `${LEGACY_LIVE_TESTS_DIR}/${DEFAULT_LIVE_LOCAL_SUBDIR}`,
  ]);
  if (liveTestsDir) {
    const norm = toPosix(liveTestsDir);
    if (norm) set.add(`${norm}/${DEFAULT_LIVE_LOCAL_SUBDIR}`);
  } else if (cwd) {
    const norm = toPosix(resolveDefaultLiveTestsDirRel(cwd));
    if (norm) set.add(`${norm}/${DEFAULT_LIVE_LOCAL_SUBDIR}`);
  }
  return [...set];
}

export function getLocalDeployExcludePaths(cwd = null) {
  void cwd;
  return [
    `${DEFAULT_DEPLOY_DIR}/${DEFAULT_DEPLOY_LOCAL_SUBDIR}`,
    DEFAULT_DEPLOY_RELEASES_DIR,
  ];
}

export function getLocalDeployPrivateExcludePaths() {
  return [`${DEFAULT_DEPLOY_DIR}/${DEFAULT_DEPLOY_LOCAL_SUBDIR}`];
}

/**
 * Entries written into `.git/info/exclude` for the active workspace layout.
 * `.super-orch/deploy/releases/` is intentionally NOT excluded so `--commit` can
 * track and submit the shared release ledger/summaries.
 */
export function getGitInfoExcludeEntries(cwd, { liveTestsDir = null } = {}) {
  const runtimeRel = getRuntimeDirRel(cwd);
  const liveRel = liveTestsDir ? toPosix(liveTestsDir) : resolveDefaultLiveTestsDirRel(cwd);
  const entries = [`${runtimeRel}/`];
  if (liveRel) entries.push(`${liveRel}/${DEFAULT_LIVE_LOCAL_SUBDIR}/`);
  entries.push(`${DEFAULT_DEPLOY_DIR}/${DEFAULT_DEPLOY_LOCAL_SUBDIR}/`);
  return [...new Set(entries)];
}
