import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_NOISE_EXCLUDES,
  UNTRACKED_FILE_CHAR_LIMIT,
  UNTRACKED_PATCH_FILE_LIMIT,
  getHeadCommit,
  getStatusShort,
  git,
  isGitRepo,
  normalizeExcludes,
} from './core.mjs';

export function isBinaryBuffer(buf) {
  if (!buf || buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

export function collectUntrackedFiles(cwd, excludes = DEFAULT_NOISE_EXCLUDES) {
  return (git(cwd, ['ls-files', '--others', '--exclude-standard', '--', '.', ...excludes], { allowFail: true }) || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildUntrackedPatch(cwd, untrackedFiles) {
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

export function classifyDiffFileTier(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/');
  // Lowest priority (tier 3): auto-generated SDK/OpenAPI/localization/SQL snapshot artifacts
  if (/(^|\/)(open-api|openapi|generated|__generated__)\//i.test(p)) return 3;
  if (/\.(g|gr|drift)\.dart$/i.test(p)) return 3;
  if (/(^|\/)queries\/[^/]+\.sql$/i.test(p)) return 3;
  if (/(^|\/)i18n\/[^/]+\.json$/i.test(p)) return 3;
  if (/(^|\/)(docs|fixtures|mocks|__snapshots__|assets)\//i.test(p)) return 2;
  if (/\.(md|mdx|txt|snap|svg|png|jpe?g|gif|webp|ico|pdf|lock|json|ya?ml|toml)$/i.test(p)) return 2;
  if (/(^|\/)(test|tests|__tests__|spec|specs)\//i.test(p) || /\.(test|spec)\.[^/]+$/i.test(p)) return 1;
  return 0;
}

export function splitDiffIntoFileBlocks(diffText) {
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

export function formatPrioritizedDiff(diffText, availableChars) {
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

export const HYGIENE_PATTERNS = [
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

export function writeDiffShards(
  diffText,
  {
    shardDir,
    shardPrefix = 'diff',
    maxShardChars = 80_000,
  } = {},
) {
  if (!shardDir) return { shards: [], indexFile: null, files: [] };
  const { blocks } = splitDiffIntoFileBlocks(diffText);
  if (blocks.length === 0) return { shards: [], indexFile: null, files: [] };

  fs.mkdirSync(shardDir, { recursive: true });
  const ordered = [...blocks].sort((a, b) => a.tier - b.tier || a.idx - b.idx);
  const effectiveMax = Math.max(1_000, Number(maxShardChars) || 80_000);
  const shards = [];
  const fileIndex = [];

  let currentChunks = [];
  let currentFiles = [];
  let currentLen = 0;

  const flushShard = () => {
    if (currentChunks.length === 0) return;
    const shardNum = shards.length + 1;
    const shardName = `${shardPrefix}-${shardNum}.patch`;
    const shardPath = path.join(shardDir, shardName);
    const content = `${currentChunks.join('\n')}\n`;
    fs.writeFileSync(shardPath, content, 'utf8');
    shards.push({
      path: shardPath,
      name: shardName,
      chars: content.length,
      files: [...currentFiles],
    });
    currentChunks = [];
    currentFiles = [];
    currentLen = 0;
  };

  for (const block of ordered) {
    const hunks = block.text
      .split('\n')
      .filter((line) => /^@@\s/.test(line))
      .map((line) => line.trim());
    const blockText = block.text;
    if (currentChunks.length > 0 && currentLen + blockText.length + 1 > effectiveMax) {
      flushShard();
    }
    const targetShardNum = shards.length + 1;
    const targetShardName = `${shardPrefix}-${targetShardNum}.patch`;
    if (blockText.length > effectiveMax) {
      // Single large file gets its own dedicated shard (preserved completely, never silently truncated).
      if (currentChunks.length > 0) flushShard();
      const ownNum = shards.length + 1;
      const ownName = `${shardPrefix}-${ownNum}.patch`;
      const ownPath = path.join(shardDir, ownName);
      fs.writeFileSync(ownPath, `${blockText}\n`, 'utf8');
      shards.push({
        path: ownPath,
        name: ownName,
        chars: blockText.length + 1,
        files: [block.path],
      });
      fileIndex.push({
        path: block.path,
        added: block.added,
        removed: block.removed,
        shard: ownName,
        hunks,
      });
      continue;
    }
    currentChunks.push(blockText);
    currentFiles.push(block.path);
    currentLen += blockText.length + 1;
    fileIndex.push({
      path: block.path,
      added: block.added,
      removed: block.removed,
      shard: targetShardName,
      hunks,
    });
  }
  flushShard();

  const indexName = `${shardPrefix}-index.md`;
  const indexPath = path.join(shardDir, indexName);
  const indexLines = [
    `# Diff Shard Index (${shardPrefix})`,
    '',
    `- Total files: ${fileIndex.length}`,
    `- Total shards: ${shards.length}`,
    `- Max shard chars: ${effectiveMax}`,
    '',
    '## Shards',
    ...shards.map(
      (s) => `- \`${s.name}\` (${s.chars} chars, ${s.files.length} file(s)): ${s.files.join(', ')}`,
    ),
    '',
    '## File & Hunk Index',
    ...fileIndex.map((f) => {
      const hunkSummary = f.hunks.length > 0 ? ` — hunks: ${f.hunks.slice(0, 6).join(' | ')}${f.hunks.length > 6 ? ` (+${f.hunks.length - 6})` : ''}` : '';
      return `- \`${f.path}\` (+${f.added}/-${f.removed}) → \`${f.shard}\`${hunkSummary}`;
    }),
    '',
  ];
  fs.writeFileSync(indexPath, indexLines.join('\n'), 'utf8');
  return {
    shards,
    indexFile: indexPath,
    files: fileIndex,
  };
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
    shardDir = null,
    shardPrefix = null,
    maxShardChars = null,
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
  let diffShards = [];
  let diffIndexFile = null;
  let content = fullContent;
  if (fullContent.length > maxChars) {
    truncated = true;
    let shardNotice = '';
    if (shardDir || shardPrefix) {
      const targetDir = shardDir || path.dirname(outPath);
      const prefix = shardPrefix || `${path.basename(outPath, path.extname(outPath))}-diff`;
      const shardResult = writeDiffShards(diff, {
        shardDir: targetDir,
        shardPrefix: prefix,
        maxShardChars: maxShardChars || Math.min(80_000, Math.max(10_000, Math.floor(maxChars * 0.7))),
      });
      diffShards = shardResult.shards.map((s) => s.path);
      diffIndexFile = shardResult.indexFile;
      if (diffShards.length > 0) {
        const indexRel = diffIndexFile ? path.basename(diffIndexFile) : '';
        shardNotice = `\n- Complete diff shards (${diffShards.length}): ${shardResult.shards.map((s) => s.name).join(', ')}${indexRel ? ` (index: ${indexRel})` : ''}`;
      }
    }
    const truncNote = `\n\n... [TRUNCATED: full diff exceeded ${maxChars} chars. Full changed-file stat/context is preserved above; prioritized core source files first and inspect omitted/truncated files directly via git diff / shards / file reads.${shardNotice}] ...\n`;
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

  const changedFileSet = new Set();
  for (const line of diff.split('\n')) {
    const m = line.match(/^diff --git a\/.+? b\/(.+?)$/);
    if (m) changedFileSet.add(m[1].replace(/\\/g, '/'));
  }
  for (const rel of untrackedFiles) changedFileSet.add(rel.replace(/\\/g, '/'));
  const changedFiles = [...changedFileSet].sort();

  fs.writeFileSync(outPath, content, 'utf8');
  return {
    chars: content.length,
    truncated,
    truncatedFiles,
    omittedFiles,
    diffShards,
    diffIndexFile,
    stat,
    changedFiles,
    hygieneHints,
    empty: !stat && !diff.trim(),
    untrackedCount: untrackedFiles.length,
    omittedUntracked,
  };
}

/**
 * Write a lightweight diff stat summary (`git diff --stat` + untracked file names) without
 * materializing full patches, untracked file contents, or hygiene scans.
 */
export function writeDiffStatFile(
  cwd,
  {
    fromRef = null,
    toRef = null,
    outPath,
    diffExcludes = [],
  },
) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (!isGitRepo(cwd)) {
    fs.writeFileSync(outPath, '# Not a git repository\n', 'utf8');
    return { chars: 0, stat: '', empty: true, untrackedCount: 0 };
  }
  const excludes = normalizeExcludes(diffExcludes);
  let stat = '';
  let untrackedFiles = [];
  if (fromRef && toRef) {
    stat = (git(cwd, ['diff', '--stat', `${fromRef}..${toRef}`, '--', '.', ...excludes], { allowFail: true }) || '').trim();
  } else if (fromRef) {
    stat = (git(cwd, ['diff', '--stat', fromRef, '--', '.', ...excludes], { allowFail: true }) || '').trim();
    untrackedFiles = collectUntrackedFiles(cwd, excludes);
  } else {
    stat = getStatusShort(cwd);
    untrackedFiles = collectUntrackedFiles(cwd, excludes);
  }
  if (untrackedFiles.length > 0) {
    const untrackedLine = `# Untracked files (${untrackedFiles.length}): ${untrackedFiles.slice(0, 30).join(', ')}${untrackedFiles.length > 30 ? ` ... (+${untrackedFiles.length - 30} more)` : ''}`;
    stat = stat ? `${stat}\n${untrackedLine}` : untrackedLine;
  }
  const shortRef = (ref) => String(ref).slice(0, 12);
  const rangeLabel =
    fromRef && toRef
      ? `${shortRef(fromRef)}..${shortRef(toRef)}`
      : fromRef
        ? `${shortRef(fromRef)}..working-tree`
        : 'working-tree';
  const content = `# Diff Context\n- Range: ${rangeLabel}\n\n# Diff Stat\n${stat || '(no tracked changes)'}\n`;
  fs.writeFileSync(outPath, content, 'utf8');
  return {
    chars: content.length,
    stat,
    empty: !stat,
    untrackedCount: untrackedFiles.length,
  };
}

export function softResetToBase(cwd, baseCommit) {
  if (!isGitRepo(cwd) || !baseCommit) return false;
  const current = getHeadCommit(cwd);
  if (!current || current === baseCommit) return false;
  git(cwd, ['reset', '--soft', baseCommit]);
  return true;
}
