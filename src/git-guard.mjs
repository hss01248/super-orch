import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function git(cwd, args, { allowFail = false } = {}) {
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

export function getStatusShort(cwd) {
  const out = git(cwd, ['status', '--short', '--', '.', ':!.ai'], { allowFail: true });
  return (out || '').trim();
}

export function hasWorkingChanges(cwd) {
  return getStatusShort(cwd).length > 0;
}

/**
 * Content-sensitive fingerprint of repository state and business workspace changes (excluding .ai/).
 * Covers HEAD commit, staged/unstaged diffs, status entries, and untracked file contents so
 * read-only / plan-refine turns cannot slip edits through `git add` or `git commit`.
 */
export function getWorkingTreeFingerprint(cwd) {
  if (!isGitRepo(cwd)) return null;
  const head = getHeadCommit(cwd) || '<no-head>';
  const status = git(cwd, ['status', '--porcelain', '--', '.', ':!.ai'], { allowFail: true }) || '';
  const diff =
    head !== '<no-head>'
      ? git(cwd, ['diff', 'HEAD', '--', '.', ':!.ai'], { allowFail: true }) || ''
      : [
          git(cwd, ['diff', '--', '.', ':!.ai'], { allowFail: true }) || '',
          git(cwd, ['diff', '--cached', '--', '.', ':!.ai'], { allowFail: true }) || '',
        ].join('\n--- staged ---\n');
  const untracked = (git(cwd, ['ls-files', '--others', '--exclude-standard', '--', '.', ':!.ai'], { allowFail: true }) || '')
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
    try {
      hash.update(fs.readFileSync(path.join(cwd, rel)));
    } catch {
      hash.update('<unreadable>');
    }
  }
  return hash.digest('hex');
}

/**
 * Commit current workspace changes (excluding .ai/) as a temporary WIP checkpoint
 * so later Neo audits only inspect clean incremental diffs.
 */
export function createCheckpoint(cwd, label) {
  if (!isGitRepo(cwd)) return null;
  if (!hasWorkingChanges(cwd)) {
    return getHeadCommit(cwd);
  }
  git(cwd, ['add', '-A']);
  git(cwd, ['reset', '-q', 'HEAD', '--', '.ai'], { allowFail: true });
  const staged = git(cwd, ['diff', '--cached', '--name-only'], { allowFail: true });
  if (!staged || !staged.trim()) {
    return getHeadCommit(cwd);
  }
  git(cwd, ['commit', '--no-verify', '-m', `chore(duoflow-wip): ${label}`]);
  return getHeadCommit(cwd);
}

const NOISE_EXCLUDES = [
  ':!.ai',
  ':!package-lock.json',
  ':!pnpm-lock.yaml',
  ':!yarn.lock',
  ':!*.lock',
  ':!*.min.js',
  ':!*.min.css',
  ':!*.map',
];

export function writeDiffFile(cwd, { fromRef = null, toRef = null, outPath, maxChars = 120_000 }) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (!isGitRepo(cwd)) {
    fs.writeFileSync(outPath, '# Not a git repository\n', 'utf8');
    return { chars: 0, truncated: false, stat: '', empty: true };
  }

  let stat = '';
  let diff = '';

  if (fromRef && toRef) {
    stat = (git(cwd, ['diff', '--stat', `${fromRef}..${toRef}`, '--', '.', ...NOISE_EXCLUDES], { allowFail: true }) || '').trim();
    diff = git(cwd, ['diff', `${fromRef}..${toRef}`, '--', '.', ...NOISE_EXCLUDES], { allowFail: true }) || '';
  } else if (fromRef) {
    // Include untracked files summary + tracked diff against fromRef
    stat = (git(cwd, ['diff', '--stat', fromRef, '--', '.', ...NOISE_EXCLUDES], { allowFail: true }) || '').trim();
    diff = git(cwd, ['diff', fromRef, '--', '.', ...NOISE_EXCLUDES], { allowFail: true }) || '';
    const untracked = (
      git(cwd, ['ls-files', '--others', '--exclude-standard', '--', '.', ':!.ai'], { allowFail: true }) || ''
    )
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (untracked.length > 0) {
      const extra = [];
      for (const rel of untracked.slice(0, 30)) {
        const full = path.join(cwd, rel);
        try {
          const content = fs.readFileSync(full, 'utf8');
          extra.push(`\n--- /dev/null\n+++ b/${rel}\n${content.slice(0, 8000)}\n`);
        } catch {
          extra.push(`\n# Untracked binary or unreadable file: ${rel}\n`);
        }
      }
      diff += extra.join('\n');
    }
  } else {
    stat = getStatusShort(cwd);
    diff = git(cwd, ['diff', '--', '.', ...NOISE_EXCLUDES], { allowFail: true }) || '';
  }

  let truncated = false;
  let content = `# Diff Stat\n${stat || '(no tracked changes)'}\n\n# Diff Patch\n${diff}`;
  if (content.length > maxChars) {
    truncated = true;
    content =
      content.slice(0, maxChars) +
      `\n\n... [TRUNCATED: full diff exceeded ${maxChars} chars; inspect individual files directly if needed] ...\n`;
  }

  fs.writeFileSync(outPath, content, 'utf8');
  return {
    chars: content.length,
    truncated,
    stat,
    empty: !stat && !diff.trim(),
  };
}

export function softResetToBase(cwd, baseCommit) {
  if (!isGitRepo(cwd) || !baseCommit) return false;
  const current = getHeadCommit(cwd);
  if (!current || current === baseCommit) return false;
  git(cwd, ['reset', '--soft', baseCommit]);
  return true;
}

/**
 * Cleanly roll back tracked and untracked business files to `targetRef` while preserving `.ai/`.
 * Only call when `targetRef` is a safe checkpoint (or clean baseCommit).
 */
export function rollbackWorkingTreeTo(cwd, targetRef) {
  if (!isGitRepo(cwd) || !targetRef) return false;
  git(cwd, ['reset', '--hard', targetRef]);
  // Do NOT pass `-x`: keep ignored `.ai/` artifacts intact; also explicitly exclude `.ai` as defense-in-depth.
  git(cwd, ['clean', '-fd', '-e', '.ai'], { allowFail: true });
  return true;
}

export function createGitGuard() {
  return {
    isGitRepo,
    getHeadCommit,
    getStatusShort,
    hasWorkingChanges,
    getWorkingTreeFingerprint,
    createCheckpoint,
    writeDiffFile,
    softResetToBase,
    rollbackWorkingTreeTo,
  };
}
