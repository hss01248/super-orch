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

function normalizeExtraExcludePaths(extraExcludes = []) {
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

function extraExcludeSpecs(extraExcludes = []) {
  return normalizeExtraExcludePaths(extraExcludes).map((rel) => `:!${rel}`);
}

function statusPathspec(extraExcludes = []) {
  const defaultSpecs = defaultPrivateExcludeSpecs(extraExcludes);
  return ['.', ':!.ai', ...defaultSpecs, ...extraExcludeSpecs(extraExcludes)];
}

function defaultPrivateExcludeSpecs(existing = []) {
  const normalizedExisting = normalizeExtraExcludePaths(existing);
  return normalizedExisting.includes(DEFAULT_LIVE_LOCAL_EXCLUDE)
    ? []
    : [`:!${DEFAULT_LIVE_LOCAL_EXCLUDE}`];
}

export function getStatusShort(cwd, { extraExcludes = [] } = {}) {
  const out = git(cwd, ['status', '--short', '--', ...statusPathspec(extraExcludes)], { allowFail: true });
  return (out || '').trim();
}

export function hasWorkingChanges(cwd, { extraExcludes = [] } = {}) {
  return getStatusShort(cwd, { extraExcludes }).length > 0;
}

/**
 * Content-sensitive fingerprint of repository state and business workspace changes (excluding .ai/).
 * Covers HEAD commit, staged/unstaged diffs, status entries, and untracked file contents so
 * read-only / plan-refine turns cannot slip edits through `git add` or `git commit`.
 */
export function getWorkingTreeFingerprint(cwd, { extraExcludes = [] } = {}) {
  if (!isGitRepo(cwd)) return null;
  const head = getHeadCommit(cwd) || '<no-head>';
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
    try {
      hash.update(fs.readFileSync(path.join(cwd, rel)));
    } catch {
      hash.update('<unreadable>');
    }
  }
  return hash.digest('hex');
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
      '.ai',
      DEFAULT_LIVE_LOCAL_EXCLUDE,
      ...excludes.filter((rel) => rel !== '.ai' && !rel.startsWith('.ai/')),
    ]),
  ];
  git(cwd, ['reset', '-q', 'HEAD', '--', ...resetPaths], { allowFail: true });
  const staged = git(cwd, ['diff', '--cached', '--name-only'], { allowFail: true });
  if (!staged || !staged.trim()) {
    return getHeadCommit(cwd);
  }
  git(cwd, ['commit', '--no-verify', '-m', `chore(super-orch-wip): ${label}`]);
  return getHeadCommit(cwd);
}

export const DEFAULT_NOISE_EXCLUDES = [
  ':!.ai',
  ':!.live-tests/local',
  ':!package-lock.json',
  ':!pnpm-lock.yaml',
  ':!yarn.lock',
  ':!*.lock',
  ':!*.min.js',
  ':!*.min.css',
  ':!*.map',
  ':!*.snap',
];
const DEFAULT_LIVE_LOCAL_EXCLUDE = '.live-tests/local';

const UNTRACKED_PATCH_FILE_LIMIT = 30;
const UNTRACKED_FILE_CHAR_LIMIT = 8000;

function normalizeExcludes(extraExcludes = []) {
  const result = [...DEFAULT_NOISE_EXCLUDES];
  if (!result.includes(':!.live-tests/local')) result.push(':!.live-tests/local');
  for (const item of Array.isArray(extraExcludes) ? extraExcludes : []) {
    const raw = String(item || '').trim();
    if (!raw) continue;
    const spec = raw.startsWith(':!') ? raw : `:!${raw}`;
    if (!result.includes(spec)) result.push(spec);
  }
  return result;
}

function isBinaryBuffer(buf) {
  if (!buf || buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function collectUntrackedFiles(cwd, excludes = DEFAULT_NOISE_EXCLUDES) {
  return (git(cwd, ['ls-files', '--others', '--exclude-standard', '--', '.', ...excludes], { allowFail: true }) || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildUntrackedPatch(cwd, untrackedFiles) {
  const shown = untrackedFiles.slice(0, UNTRACKED_PATCH_FILE_LIMIT);
  const omitted = untrackedFiles.slice(UNTRACKED_PATCH_FILE_LIMIT);
  const patches = [];
  for (const rel of shown) {
    const full = path.join(cwd, rel);
    let buf;
    try {
      buf = fs.readFileSync(full);
    } catch {
      patches.push(`diff --git a/${rel} b/${rel}\nnew file (binary or unreadable): ${rel}\n`);
      continue;
    }
    if (isBinaryBuffer(buf)) {
      patches.push(`diff --git a/${rel} b/${rel}\nnew file mode 100644\nBinary file (${buf.length} bytes): ${rel}\n`);
      continue;
    }
    let content = buf.toString('utf8');
    let truncatedFile = false;
    if (content.length > UNTRACKED_FILE_CHAR_LIMIT) {
      truncatedFile = true;
      content = content.slice(0, UNTRACKED_FILE_CHAR_LIMIT);
    }
    const lines = content.split(/\r?\n/);
    const body = lines.map((line) => `+${line}`).join('\n');
    patches.push(
      [
        `diff --git a/${rel} b/${rel}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${rel}`,
        `@@ -0,0 +1,${lines.length} @@`,
        body,
        ...(truncatedFile
          ? [`... [file truncated at ${UNTRACKED_FILE_CHAR_LIMIT} chars; read ${rel} directly] ...`]
          : []),
        '',
      ].join('\n'),
    );
  }
  if (omitted.length > 0) {
    patches.push(
      `# Untracked files omitted from patch (${omitted.length}): ${omitted.join(', ')}\n`,
    );
  }
  return { patches, shown, omitted };
}

function classifyDiffFileTier(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/');
  if (/(^|\/)(docs|fixtures|mocks|__snapshots__|assets)\//i.test(p)) return 2;
  if (/\.(md|mdx|txt|snap|svg|png|jpe?g|gif|webp|ico|pdf|lock|json|ya?ml|toml)$/i.test(p)) return 2;
  if (/(^|\/)(test|tests|__tests__|spec|specs)\//i.test(p) || /\.(test|spec)\.[^/]+$/i.test(p)) return 1;
  return 0;
}

function splitDiffIntoFileBlocks(diffText) {
  const lines = String(diffText || '').split('\n');
  const preamble = [];
  const blocks = [];
  let current = null;

  for (const line of lines) {
    const match = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (match) {
      if (current) blocks.push(current);
      current = { path: match[2], lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) blocks.push(current);

  const finalizedBlocks = blocks.map((b, idx) => {
    let added = 0;
    let removed = 0;
    for (const l of b.lines) {
      if (l.startsWith('+') && !l.startsWith('+++')) added += 1;
      else if (l.startsWith('-') && !l.startsWith('---')) removed += 1;
    }
    const text = b.lines.join('\n');
    return {
      path: b.path,
      tier: classifyDiffFileTier(b.path),
      idx,
      added,
      removed,
      text,
    };
  });

  return {
    preamble: preamble.join('\n').trim(),
    blocks: finalizedBlocks,
  };
}

function formatPrioritizedDiff(diffText, availableChars) {
  const { preamble, blocks } = splitDiffIntoFileBlocks(diffText);
  if (blocks.length === 0) {
    return { text: String(diffText || '').slice(0, availableChars), truncatedFiles: [], omittedFiles: [] };
  }

  const ordered = [...blocks].sort((a, b) => a.tier - b.tier || a.idx - b.idx);
  const preambleBlock = preamble ? `${preamble}\n` : '';
  const remainingBudget = Math.max(0, availableChars - preambleBlock.length);
  const fairShare = Math.max(1500, Math.floor((remainingBudget / ordered.length) * 1.8));
  const softCap = Math.min(15_000, fairShare);

  const parts = [];
  const truncatedFiles = [];
  const omittedFiles = [];
  let used = 0;

  // Reserve a small tail budget when we have multiple files so core files keep visibility.
  for (let i = 0; i < ordered.length; i += 1) {
    const block = ordered[i];
    const remainingFiles = ordered.length - i;
    const budgetLeft = remainingBudget - used;
    if (budgetLeft < 160) {
      for (let j = i; j < ordered.length; j += 1) omittedFiles.push(ordered[j].path);
      break;
    }

    const perFileLimit = Math.max(
      240,
      Math.min(softCap, Math.floor(budgetLeft / Math.max(1, Math.min(remainingFiles, 2)))),
    );
    const sep = parts.length > 0 ? '\n' : '';
    const allowedTextLen = Math.max(0, Math.min(budgetLeft - sep.length, block.text.length > softCap ? perFileLimit : budgetLeft - sep.length));

    if (block.text.length <= allowedTextLen) {
      parts.push(`${sep}${block.text}`);
      used += sep.length + block.text.length;
      continue;
    }

    const marker = `\n... [file patch truncated for ${block.path}; +${block.added}/-${block.removed} lines total; read ${block.path} directly] ...`;
    if (allowedTextLen <= marker.length + 80) {
      if (block.text.length <= budgetLeft - sep.length) {
        parts.push(`${sep}${block.text}`);
        used += sep.length + block.text.length;
      } else {
        omittedFiles.push(block.path);
      }
      continue;
    }
    const snippet = block.text.slice(0, allowedTextLen - marker.length);
    parts.push(`${sep}${snippet}${marker}`);
    used += sep.length + snippet.length + marker.length;
    truncatedFiles.push(block.path);
  }

  let text = `${preambleBlock}${parts.join('')}`;
  if (omittedFiles.length > 0) {
    const omitLine = `\n... [files omitted due to diff budget (${omittedFiles.length}): ${omittedFiles.slice(0, 20).join(', ')}${omittedFiles.length > 20 ? ` ... (+${omittedFiles.length - 20} more)` : ''}] ...`;
    if (text.length + omitLine.length <= availableChars) {
      text += omitLine;
    } else {
      text = `${text.slice(0, Math.max(0, availableChars - omitLine.length))}${omitLine}`;
    }
  }
  return { text: text.slice(0, availableChars), truncatedFiles, omittedFiles };
}

export function getChangedFiles(cwd, { fromRef = null, toRef = null, diffExcludes = [] } = {}) {
  if (!isGitRepo(cwd)) return [];
  const excludes = normalizeExcludes(diffExcludes);
  const files = new Set();
  const collectNames = (args) => {
    const out = git(cwd, args, { allowFail: true }) || '';
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) files.add(trimmed.replace(/\\/g, '/'));
    }
  };
  if (fromRef && toRef) {
    collectNames(['diff', '--name-only', `${fromRef}..${toRef}`, '--', '.', ...excludes]);
  } else if (fromRef) {
    collectNames(['diff', '--name-only', fromRef, '--', '.', ...excludes]);
    for (const rel of collectUntrackedFiles(cwd, excludes)) files.add(rel.replace(/\\/g, '/'));
  } else {
    collectNames(['diff', '--name-only', '--', '.', ...excludes]);
    collectNames(['diff', '--cached', '--name-only', '--', '.', ...excludes]);
    for (const rel of collectUntrackedFiles(cwd, excludes)) files.add(rel.replace(/\\/g, '/'));
  }
  return [...files].sort();
}

const HYGIENE_PATTERNS = [
  { kind: 'TODO/FIXME', re: /\b(?:TODO|FIXME|HACK|XXX)\b/ },
  { kind: 'debugger', re: /\bdebugger\b/ },
  { kind: 'console.log', re: /\bconsole\.log\s*\(/ },
];

export function extractAddedLineHints(diffText, { maxHints = 10 } = {}) {
  const countsByKind = {};
  const samples = [];
  let total = 0;
  let currentFile = null;
  let nextNewLine = 0;

  for (const line of String(diffText || '').split(/\r?\n/)) {
    const fileMatch = line.match(/^diff --git a\/.+? b\/(.+?)$/);
    if (fileMatch) {
      currentFile = fileMatch[1];
      nextNewLine = 0;
      continue;
    }
    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      nextNewLine = Number(hunkMatch[1]);
      continue;
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      const content = line.slice(1);
      for (const { kind, re } of HYGIENE_PATTERNS) {
        if (re.test(content)) {
          countsByKind[kind] = (countsByKind[kind] || 0) + 1;
          total += 1;
          if (samples.length < maxHints && currentFile) {
            samples.push(`${currentFile}:${nextNewLine || '?'} (${kind})`);
          }
          break;
        }
      }
      if (nextNewLine > 0) nextNewLine += 1;
    } else if (!line.startsWith('-') && nextNewLine > 0) {
      nextNewLine += 1;
    }
  }
  return { total, countsByKind, samples };
}

export function writeDiffFile(
  cwd,
  {
    fromRef = null,
    toRef = null,
    outPath,
    maxChars = 120_000,
    note = null,
    diffExcludes = [],
    extraContextLines = [],
  },
) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (!isGitRepo(cwd)) {
    fs.writeFileSync(outPath, '# Not a git repository\n', 'utf8');
    return { chars: 0, truncated: false, stat: '', empty: true, untrackedCount: 0, omittedUntracked: [] };
  }

  const excludes = normalizeExcludes(diffExcludes);
  let stat = '';
  let diff = '';
  let untrackedFiles = [];
  let omittedUntracked = [];

  if (fromRef && toRef) {
    stat = (git(cwd, ['diff', '--stat', `${fromRef}..${toRef}`, '--', '.', ...excludes], { allowFail: true }) || '').trim();
    diff = git(cwd, ['diff', `${fromRef}..${toRef}`, '--', '.', ...excludes], { allowFail: true }) || '';
  } else if (fromRef) {
    // Include untracked files summary + tracked diff against fromRef
    stat = (git(cwd, ['diff', '--stat', fromRef, '--', '.', ...excludes], { allowFail: true }) || '').trim();
    diff = git(cwd, ['diff', fromRef, '--', '.', ...excludes], { allowFail: true }) || '';
    untrackedFiles = collectUntrackedFiles(cwd, excludes);
    if (untrackedFiles.length > 0) {
      const untrackedStatLine = `# Untracked files (${untrackedFiles.length}, not in git diff --stat): ${untrackedFiles.slice(0, 20).join(', ')}${untrackedFiles.length > 20 ? ` ... (+${untrackedFiles.length - 20} more)` : ''}`;
      stat = stat ? `${stat}\n${untrackedStatLine}` : untrackedStatLine;
      const untrackedPatch = buildUntrackedPatch(cwd, untrackedFiles);
      omittedUntracked = untrackedPatch.omitted;
      diff += `\n${untrackedPatch.patches.join('\n')}`;
    }
  } else {
    stat = getStatusShort(cwd);
    const unstagedDiff = git(cwd, ['diff', '--', '.', ...excludes], { allowFail: true }) || '';
    const stagedDiff = git(cwd, ['diff', '--cached', '--', '.', ...excludes], { allowFail: true }) || '';
    diff = [stagedDiff, unstagedDiff].filter((part) => part.trim()).join('\n');
    untrackedFiles = collectUntrackedFiles(cwd, excludes);
    if (untrackedFiles.length > 0) {
      const untrackedPatch = buildUntrackedPatch(cwd, untrackedFiles);
      omittedUntracked = untrackedPatch.omitted;
      diff += `\n${untrackedPatch.patches.join('\n')}`;
    }
  }

  const hygieneHints = extractAddedLineHints(diff);
  const shortRef = (ref) => String(ref).slice(0, 12);
  const rangeLabel =
    fromRef && toRef
      ? `${shortRef(fromRef)}..${shortRef(toRef)}`
      : fromRef
        ? `${shortRef(fromRef)}..working-tree`
        : 'working-tree';
  const contextLines = [
    '# Diff Context',
    `- Range: ${rangeLabel}`,
    ...(note ? [`- Note: ${note}`] : []),
    ...(Array.isArray(extraContextLines) ? extraContextLines.filter(Boolean).map((l) => `- ${l}`) : []),
    ...(hygieneHints.total > 0
      ? [
          `- Added-line hygiene hints: ${hygieneHints.total} match(es) [${Object.entries(hygieneHints.countsByKind)
            .map(([k, v]) => `${k}:${v}`)
            .join(', ')}]${hygieneHints.samples.length > 0 ? ` e.g. ${hygieneHints.samples.slice(0, 5).join(', ')}` : ''}`,
        ]
      : []),
    ...(untrackedFiles.length > 0
      ? [`- Untracked files: ${untrackedFiles.length} (shown up to ${UNTRACKED_PATCH_FILE_LIMIT}${omittedUntracked.length > 0 ? `, omitted ${omittedUntracked.length}` : ''})`]
      : []),
    '',
    '',
  ];
  const contextBlock = contextLines.join('\n');
  const statBlock = `# Diff Stat\n${stat || '(no tracked changes)'}\n\n`;
  const patchHeader = '# Diff Patch\n';
  const fullContent = `${contextBlock}${statBlock}${patchHeader}${diff}`;

  let truncated = false;
  let truncatedFiles = [];
  let omittedFiles = [];
  let content = fullContent;
  if (fullContent.length > maxChars) {
    truncated = true;
    const truncNote = `\n\n... [TRUNCATED: full diff exceeded ${maxChars} chars. Full changed-file stat/context is preserved above; prioritized core source files first and inspect omitted/truncated files directly via git diff / file reads.] ...\n`;
    const fixedLen = contextBlock.length + statBlock.length + patchHeader.length + truncNote.length;
    const available = maxChars - fixedLen;
    if (available <= 0) {
      const prefixBudget = Math.max(0, maxChars - truncNote.length);
      content = `${`${contextBlock}${statBlock}${patchHeader}`.slice(0, prefixBudget)}${truncNote}`;
    } else {
      const prioritized = formatPrioritizedDiff(diff, available);
      truncatedFiles = prioritized.truncatedFiles;
      omittedFiles = prioritized.omittedFiles;
      content = `${contextBlock}${statBlock}${patchHeader}${prioritized.text}${truncNote}`;
    }
  }

  fs.writeFileSync(outPath, content, 'utf8');
  return {
    chars: content.length,
    truncated,
    truncatedFiles,
    omittedFiles,
    stat,
    hygieneHints,
    empty: !stat && !diff.trim(),
    untrackedCount: untrackedFiles.length,
    omittedUntracked,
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
function copyDirTreeBestEffort(src, dest) {
  try {
    fs.mkdirSync(dest, { recursive: true });
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      const from = path.join(src, entry.name);
      const to = path.join(dest, entry.name);
      if (entry.isDirectory()) copyDirTreeBestEffort(from, to);
      else if (entry.isFile()) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    }
  } catch {
    // best-effort copy fallback
  }
}

function moveDirEntryBestEffort(src, dest) {
  try {
    fs.renameSync(src, dest);
    return true;
  } catch {
    try {
      const stat = fs.statSync(src);
      if (stat.isDirectory()) {
        copyDirTreeBestEffort(src, dest);
        fs.rmSync(src, { recursive: true, force: true });
      } else if (stat.isFile()) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        fs.unlinkSync(src);
      }
      return true;
    } catch {
      return false;
    }
  }
}

function mergeDirTreeBestEffort(src, dest) {
  if (!fs.existsSync(src)) return;
  try {
    fs.mkdirSync(dest, { recursive: true });
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      const from = path.join(src, entry.name);
      const to = path.join(dest, entry.name);
      let destExists = false;
      try {
        destExists = fs.existsSync(to);
      } catch {
        destExists = false;
      }
      if (destExists) {
        let destStat = null;
        try {
          destStat = fs.statSync(to);
        } catch {
          destStat = null;
        }
        if (entry.isDirectory() && destStat && destStat.isDirectory()) {
          mergeDirTreeBestEffort(from, to);
          continue;
        }
        try {
          if (destStat && destStat.isDirectory()) fs.rmSync(to, { recursive: true, force: true });
          else fs.unlinkSync(to);
        } catch {
          continue;
        }
      }
      moveDirEntryBestEffort(from, to);
    }
    try {
      fs.rmdirSync(src);
    } catch {
      // ignore leftover temp directory
    }
  } catch {
    // best-effort merge fallback
  }
}

export function rollbackWorkingTreeTo(cwd, targetRef, { extraExcludes = [] } = {}) {
  if (!isGitRepo(cwd) || !targetRef) return false;
  const excludes = normalizeExtraExcludePaths(extraExcludes);
  if (!excludes.includes(DEFAULT_LIVE_LOCAL_EXCLUDE)) excludes.push(DEFAULT_LIVE_LOCAL_EXCLUDE);
  const preserved = [];
  const relocateDir = (full, rel) => {
    try {
      const aiDir = path.join(cwd, '.ai');
      fs.mkdirSync(aiDir, { recursive: true });
      let idx = preserved.length;
      let tempPath = path.join(aiDir, `.rollback-preserve-${process.pid}-${idx}`);
      while (fs.existsSync(tempPath)) {
        idx += 1;
        tempPath = path.join(aiDir, `.rollback-preserve-${process.pid}-${idx}`);
      }
      try {
        fs.renameSync(full, tempPath);
      } catch {
        copyDirTreeBestEffort(full, tempPath);
        fs.rmSync(full, { recursive: true, force: true });
      }
      preserved.push({ rel, full, existed: true, kind: 'relocated-dir', tempPath });
    } catch {
      // Ignore unreadable/locked excluded directories; rollback must still proceed.
    }
  };
  for (const rel of excludes) {
    const full = path.resolve(cwd, rel);
    const relInside = path.relative(cwd, full);
    if (!relInside || relInside.startsWith('..') || path.isAbsolute(relInside)) continue;
    try {
      if (!fs.existsSync(full)) {
        preserved.push({ rel, full, existed: false, kind: 'path', content: null });
        continue;
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        relocateDir(full, rel);
      } else if (stat.isFile()) {
        try {
          preserved.push({ rel, full, existed: true, kind: 'file', content: fs.readFileSync(full) });
        } catch {
          // ignore unreadable excluded file
        }
      }
    } catch {
      // Ignore unreadable excluded paths; rollback must still proceed.
    }
  }
  const restorePreserved = () => {
    for (const item of preserved) {
      try {
        if (item.existed) {
          if (item.kind === 'relocated-dir') {
            if (!item.tempPath || !fs.existsSync(item.tempPath)) continue;
            if (!fs.existsSync(item.full)) {
              fs.mkdirSync(path.dirname(item.full), { recursive: true });
              try {
                fs.renameSync(item.tempPath, item.full);
              } catch {
                copyDirTreeBestEffort(item.tempPath, item.full);
                fs.rmSync(item.tempPath, { recursive: true, force: true });
              }
            } else {
              mergeDirTreeBestEffort(item.tempPath, item.full);
              if (fs.existsSync(item.tempPath)) {
                try {
                  fs.rmSync(item.tempPath, { recursive: true, force: true });
                } catch {
                  // best effort temp cleanup
                }
              }
            }
          } else {
            fs.mkdirSync(path.dirname(item.full), { recursive: true });
            fs.writeFileSync(item.full, item.content);
          }
        } else if (fs.existsSync(item.full)) {
          const tracked = git(cwd, ['ls-files', '--', item.rel], { allowFail: true });
          if (tracked && tracked.trim()) continue;
          const stat = fs.statSync(item.full);
          if (stat.isFile()) fs.unlinkSync(item.full);
          else if (stat.isDirectory()) fs.rmSync(item.full, { recursive: true, force: true });
        }
      } catch {
        // best-effort preservation
      }
    }
  };
  try {
    git(cwd, ['reset', '--hard', targetRef]);
    // Do NOT pass `-x`: keep ignored `.ai/` artifacts intact; also explicitly exclude `.ai`,
    // `.live-tests/local` and all caller-provided excludes from clean.
    const cleanArgs = ['clean', '-fd', '-e', '.ai'];
    for (const rel of excludes) cleanArgs.push('-e', rel);
    git(cwd, cleanArgs, { allowFail: true });
  } finally {
    // Restore excluded files/directories (e.g. custom non-.ai live cases file, `.live-tests/local/`)
    // that reset/clean may have touched.
    restorePreserved();
  }
  return true;
}

export function createGitGuard() {
  return {
    isGitRepo,
    getHeadCommit,
    getStatusShort,
    hasWorkingChanges,
    getWorkingTreeFingerprint,
    getChangedFiles,
    createCheckpoint,
    writeDiffFile,
    softResetToBase,
    rollbackWorkingTreeTo,
  };
}
