import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  execFileSync,
} from 'node:child_process';
import {
  DEFAULT_LIVE_TESTS_DIR,
  LEGACY_LIVE_TESTS_DIR,
  getLocalDeployExcludePaths,
  getLocalLiveExcludePaths,
  getRuntimeExcludePaths,
} from '../paths.mjs';

export function git(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 25 * 1024 * 1024,
    });
  } catch (err) {
    if (allowFail) return null;
    const msg = (err.stderr || err.stdout || err.message || '').toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${msg}`);
  }
}

export function isGitRepo(cwd) {
  const out = git(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
  return out !== null && out.trim() === 'true';
}

export function getHeadCommit(cwd) {
  const out = git(cwd, ['rev-parse', '--verify', 'HEAD'], { allowFail: true });
  return out ? out.trim() : null;
}

export function normalizeExtraExcludePaths(extraExcludes = []) {
  const out = [];
  for (const item of Array.isArray(extraExcludes) ? extraExcludes : []) {
    let raw = String(item || '').trim();
    if (!raw) continue;
    if (raw.startsWith(':!')) raw = raw.slice(2);
    raw = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
    while (raw.startsWith('./')) raw = raw.slice(2);
    if (!raw || raw.includes('\0')) continue;
    if (path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('/')) continue;
    const normalized = path.posix.normalize(raw);
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) continue;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export function extraExcludeSpecs(extraExcludes = []) {
  return normalizeExtraExcludePaths(extraExcludes).map((rel) => `:!${rel}`);
}

export function statusPathspec(extraExcludes = []) {
  const runtimeSpecs = getRuntimeExcludePaths().map((rel) => `:!${rel}`);
  const defaultSpecs = defaultPrivateExcludeSpecs(extraExcludes);
  return ['.', ...runtimeSpecs, ...defaultSpecs, ...extraExcludeSpecs(extraExcludes)];
}

export function defaultPrivateExcludeSpecs(existing = []) {
  const normalizedExisting = normalizeExtraExcludePaths(existing);
  return [...new Set([...getLocalLiveExcludePaths(), ...getLocalDeployExcludePaths()])]
    .filter((rel) => !normalizedExisting.includes(rel))
    .map((rel) => `:!${rel}`);
}

export function getStatusShort(cwd, { extraExcludes = [] } = {}) {
  const out = git(cwd, ['status', '--short', '--', ...statusPathspec(extraExcludes)], { allowFail: true });
  return (out || '').trim();
}

export function hasWorkingChanges(cwd, { extraExcludes = [] } = {}) {
  return getStatusShort(cwd, { extraExcludes }).length > 0;
}

export const FINGERPRINT_FULL_HASH_LIMIT = 256 * 1024;
const FINGERPRINT_SAMPLE_BYTES = 4096;

/**
 * Content-sensitive fingerprint of repository state and business workspace changes (excluding .ai/).
 * Covers HEAD commit, staged/unstaged diffs, status entries, and untracked file contents so
 * read-only / plan-refine turns cannot slip edits through `git add` or `git commit`.
 * Large untracked files (>256 KB) hash size + mtimeMs + head/tail samples to avoid stalling on logs/binaries.
 */
export function getWorkingTreeFingerprint(cwd, { extraExcludes = [] } = {}) {
  const headRaw = git(cwd, ['rev-parse', '--verify', 'HEAD'], { allowFail: true });
  const inRepo =
    headRaw !== null ||
    (() => {
      const flag = git(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
      return flag !== null && flag.trim() === 'true';
    })();
  if (!inRepo) return null;
  const head = headRaw ? headRaw.trim() : '<no-head>';
  const pathspec = statusPathspec(extraExcludes);
  const status = git(cwd, ['status', '--porcelain', '--', ...pathspec], { allowFail: true }) || '';
  const diff =
    head !== '<no-head>'
      ? git(cwd, ['diff', 'HEAD', '--', ...pathspec], { allowFail: true }) || ''
      : [
          git(cwd, ['diff', '--', ...pathspec], { allowFail: true }) || '',
          git(cwd, ['diff', '--cached', '--', ...pathspec], { allowFail: true }) || '',
        ].join('\n--- staged ---\n');
  const untracked = (git(cwd, ['ls-files', '--others', '--exclude-standard', '--', ...pathspec], { allowFail: true }) || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
  const hash = crypto
    .createHash('sha256')
    .update(`head:${head}\n`)
    .update(`status:${status}\n`)
    .update(`diff:${diff}`);
  for (const rel of untracked) {
    hash.update(`\n--- untracked:${rel} ---\n`);
    const full = path.join(cwd, rel);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.size > FINGERPRINT_FULL_HASH_LIMIT) {
        const fd = fs.openSync(full, 'r');
        try {
          const headBuf = Buffer.allocUnsafe(FINGERPRINT_SAMPLE_BYTES);
          const headRead = fs.readSync(fd, headBuf, 0, FINGERPRINT_SAMPLE_BYTES, 0);
          const tailOffset = Math.max(0, stat.size - FINGERPRINT_SAMPLE_BYTES);
          const tailBuf = Buffer.allocUnsafe(FINGERPRINT_SAMPLE_BYTES);
          const tailRead = fs.readSync(fd, tailBuf, 0, FINGERPRINT_SAMPLE_BYTES, tailOffset);
          hash
            .update(`large:${stat.size}:${stat.mtimeMs}\n`)
            .update(headBuf.subarray(0, headRead))
            .update(tailBuf.subarray(0, tailRead));
        } finally {
          fs.closeSync(fd);
        }
      } else {
        hash.update(fs.readFileSync(full));
      }
    } catch {
      hash.update('<unreadable>');
    }
  }
  return hash.digest('hex');
}

function unstageExcludedPaths(cwd, resetPaths) {
  if (!Array.isArray(resetPaths) || resetPaths.length === 0) return;
  const hasHead = Boolean(getHeadCommit(cwd));
  if (hasHead) {
    git(cwd, ['reset', '-q', 'HEAD', '--', ...resetPaths]);
  } else {
    git(cwd, ['rm', '--cached', '-r', '-f', '--ignore-unmatch', '--', ...resetPaths]);
  }
}

/**
 * Commit current workspace changes (excluding .ai/ and extraExcludes) as a temporary WIP checkpoint
 * so later Neo audits only inspect clean incremental diffs.
 */
export function createCheckpoint(cwd, label, { extraExcludes = [] } = {}) {
  if (!isGitRepo(cwd)) return null;
  const excludes = normalizeExtraExcludePaths(extraExcludes);
  if (!hasWorkingChanges(cwd, { extraExcludes: excludes })) {
    return getHeadCommit(cwd);
  }
  git(cwd, ['add', '-A']);
  const resetPaths = [
    ...new Set([
      ...getRuntimeExcludePaths(cwd),
      ...getLocalLiveExcludePaths(cwd),
      ...getLocalDeployExcludePaths(cwd),
      ...excludes.filter(
        (rel) =>
          rel !== '.ai' &&
          !rel.startsWith('.ai/') &&
          rel !== '.super-orch/runtime' &&
          !rel.startsWith('.super-orch/runtime/'),
      ),
    ]),
  ];
  unstageExcludedPaths(cwd, resetPaths);
  const staged = git(cwd, ['diff', '--cached', '--name-only'], { allowFail: true });
  if (!staged || !staged.trim()) {
    return getHeadCommit(cwd);
  }
  git(cwd, ['commit', '--no-verify', '-m', `chore(super-orch-wip): ${label}`]);
  return getHeadCommit(cwd);
}

/**
 * Commit all final workspace changes on the current branch/worktree (without merging or pushing).
 * Always excludes runtime dirs (`.super-orch/runtime`, `.ai`), local live-test dirs, and caller excludes.
 */
export function createFinalCommit(cwd, subject, { body = '', extraExcludes = [] } = {}) {
  if (!isGitRepo(cwd)) {
    return { committed: false, commit: null, skippedReason: 'not_git_repo', filesCount: 0 };
  }
  const excludes = normalizeExtraExcludePaths(extraExcludes);
  git(cwd, ['add', '-A']);
  const resetPaths = [
    ...new Set([
      ...getRuntimeExcludePaths(cwd),
      ...getLocalLiveExcludePaths(cwd),
      ...getLocalDeployExcludePaths(cwd),
      ...excludes.filter(
        (rel) =>
          rel !== '.ai' &&
          !rel.startsWith('.ai/') &&
          rel !== '.super-orch/runtime' &&
          !rel.startsWith('.super-orch/runtime/'),
      ),
    ]),
  ];
  unstageExcludedPaths(cwd, resetPaths);
  const staged = git(cwd, ['diff', '--cached', '--name-only'], { allowFail: true });
  const files = (staged || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (files.length === 0) {
    return { committed: false, commit: getHeadCommit(cwd), skippedReason: 'no_changes', filesCount: 0 };
  }
  const args = ['commit', '--no-verify', '-m', String(subject || 'feat: complete super-orch task')];
  const bodyText = String(body || '').trim();
  if (bodyText) args.push('-m', bodyText);
  git(cwd, args);
  return { committed: true, commit: getHeadCommit(cwd), filesCount: files.length };
}

export const DEFAULT_LIVE_LOCAL_EXCLUDE = `${DEFAULT_LIVE_TESTS_DIR}/local`;
export const LEGACY_LIVE_LOCAL_EXCLUDE = `${LEGACY_LIVE_TESTS_DIR}/local`;

export const DEFAULT_NOISE_EXCLUDES = [
  ':!.super-orch/runtime',
  ':!.ai',
  `:!${DEFAULT_LIVE_LOCAL_EXCLUDE}`,
  `:!${LEGACY_LIVE_LOCAL_EXCLUDE}`,
  ':!package-lock.json',
  ':!pnpm-lock.yaml',
  ':!yarn.lock',
  ':!*.lock',
  ':!*.min.js',
  ':!*.min.css',
  ':!*.map',
  ':!*.snap',
];

export const UNTRACKED_PATCH_FILE_LIMIT = 30;
export const UNTRACKED_FILE_CHAR_LIMIT = 8000;

export function normalizeExcludes(extraExcludes = []) {
  const result = [...DEFAULT_NOISE_EXCLUDES];
  for (const item of Array.isArray(extraExcludes) ? extraExcludes : []) {
    const raw = String(item || '').trim();
    if (!raw) continue;
    const spec = raw.startsWith(':!') ? raw : `:!${raw}`;
    if (!result.includes(spec)) result.push(spec);
  }
  return result;
}
