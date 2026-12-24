import path from 'node:path';

const READONLY_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'list_dir',
  'grep',
  'grep_search',
  'glob',
  'find_by_name',
  'search',
  'find',
  'fast_batch_search',
  'fast_read_slices',
  'fast_quick_outline',
  'mcp_agy-fast_fast_batch_search',
  'mcp_agy-fast_fast_read_slices',
  'mcp_agy-fast_fast_quick_outline',
]);

const EDIT_TOOLS = new Set([
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'fast_apply_edits',
  'mcp_agy-fast_fast_apply_edits',
]);

const WRITE_TOOLS = new Set(['write', 'write_file', 'write_to_file']);

const SHELL_TOOLS = new Set(['shell', 'bash', 'run_command']);

const READONLY_SHELL_RE =
  /^(?:sed\s+-n|grep|egrep|fgrep|rg|head|tail|cat\s+(?!>>?)|ls|dir|find|wc|pwd|git\s+(?:status|diff|log|show|rev-parse|branch)|Get-Content|Get-ChildItem|Select-String)\b/i;

export function toDisplayPath(rawPath, cwd = null) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  if (!cwd) return rawPath.replace(/\\/g, '/');
  try {
    const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    const rel = path.relative(cwd, resolved);
    if (!rel) return '.';
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  } catch {
    // ignore
  }
  return rawPath.replace(/\\/g, '/');
}

export function truncateInline(str, maxLen = 100) {
  const single = String(str || '').replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

export function countLines(text) {
  if (!text || typeof text !== 'string') return 0;
  return text.split(/\r?\n/).length;
}

export function isReadOnlyShellCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  // Any redirection or destructive/write operator makes it non-readonly
  if (/(?:^|[^0-9])>>?\s*[^\s&]/.test(cmd)) return false;
  if (/\b(?:pytest|npm|pnpm|yarn|node\s+--test|node\s+--check|gradlew|cargo|go\s+test|tsc|eslint|tee|rm|rmdir|del|erase|mv|move|cp|copy|mkdir|touch|chmod|chown|Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|New-Item|git\s+(?:add|commit|reset|checkout|clean))\b/i.test(cmd)) {
    return false;
  }
  if (/\s-(?:delete|exec|execdir|ok|okdir)\b/i.test(cmd)) return false;
  const segments = cmd.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((seg) => READONLY_SHELL_RE.test(seg));
}

/**
 * Normalize tool call metadata from either OpenCode or Antigravity stream-json into a common record.
 */
export function normalizeToolEvent({ tool, input = {}, status = 'completed', cwd = null }) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const name = String(tool || 'tool');
  const isError = status === 'error' || status === 'ERROR' || status === 'FAILED';
  const rawFile =
    safeInput.path ||
    safeInput.Path ||
    safeInput.filePath ||
    safeInput.file_path ||
    safeInput.TargetFile ||
    safeInput.target_file ||
    safeInput.DirectoryPath ||
    safeInput.SearchPath ||
    '';
  const file = rawFile ? toDisplayPath(rawFile, cwd) : '';

  if (EDIT_TOOLS.has(name)) {
    const oldLines = countLines(safeInput.oldString ?? safeInput.old_string ?? safeInput.Target ?? safeInput.TargetContent ?? '');
    const newLines = countLines(safeInput.newString ?? safeInput.new_string ?? safeInput.Replacement ?? safeInput.ReplacementContent ?? '');
    return {
      kind: isError ? 'important' : 'edit',
      tool: name,
      file: file || '(file)',
      added: newLines,
      removed: oldLines,
      isError,
      rawSummary: `edit ${file || '(file)'}${oldLines || newLines ? ` (+${newLines}/-${oldLines} lines)` : ''}${isError ? ' [ERROR]' : ''}`,
    };
  }

  if (WRITE_TOOLS.has(name)) {
    const lines = countLines(safeInput.content ?? safeInput.Content ?? safeInput.CodeContent ?? safeInput.text ?? '');
    return {
      kind: 'important',
      tool: name,
      file: file || '(file)',
      lines,
      isWrite: true,
      isError,
      rawSummary: `write ${file || '(file)'}${lines ? ` (${lines} lines)` : ''}${isError ? ' [ERROR]' : ''}`,
    };
  }

  if (SHELL_TOOLS.has(name)) {
    const command = safeInput.command || safeInput.CommandLine || safeInput.cmd || '';
    const readonly = !isError && isReadOnlyShellCommand(command);
    const shortCmd = truncateInline(command, 100);
    return {
      kind: readonly ? 'inspect' : 'important',
      tool: 'shell',
      target: shortCmd || '(command)',
      isError,
      rawSummary: `shell: ${shortCmd || '(command)'}${isError ? ' [ERROR]' : ''}`,
    };
  }

  if (READONLY_TOOLS.has(name)) {
    const pat = safeInput.pattern || safeInput.Query || safeInput.query || '';
    const target = file || (pat ? `"${truncateInline(pat, 40)}"` : '.');
    const detail = pat && file ? `"${truncateInline(pat, 40)}" in ${file}` : target;
    return {
      kind: isError ? 'important' : 'inspect',
      tool: name,
      target,
      isError,
      rawSummary: `${name} ${detail}${isError ? ' [ERROR]' : ''}`,
    };
  }

  const detail =
    file ||
    truncateInline(
      safeInput.command || safeInput.CommandLine || safeInput.query || safeInput.Query || safeInput.pattern || safeInput.url || '',
      90,
    );
  return {
    kind: 'important',
    tool: name,
    target: detail,
    isError,
    rawSummary: `${name}${detail ? `: ${detail}` : ''}${isError ? ' [ERROR]' : ''}`,
  };
}

/**
 * High-signal terminal activity reporter that collapses noisy consecutive read/grep/sed bursts
 * and consecutive edits to the same file into concise summary lines (while keeping `--verbose`
 * available and preserving all raw JSON events in `.super-orch/runtime/run.log`).
 */
export function createActivityReporter({
  label,
  cwd = null,
  logger = null,
  verbose = false,
  inspectBatchSize = 6,
  flushIntervalMs = 25_000,
  nowFn = () => Date.now(),
}) {
  let inspectCount = 0;
  let inspectLastTarget = '';
  let inspectFirstAt = 0;

  let pendingEdit = null; // { file, count, added, removed, firstAt }

  const touchedFiles = new Set();
  let totalEdits = 0;
  let totalWrites = 0;

  const emit = (msg) => {
    if (logger) logger.info(`  [${label}] ${msg}`);
  };

  const flushInspect = () => {
    if (inspectCount <= 0) return;
    const suffix = inspectLastTarget ? ` (last: ${truncateInline(inspectLastTarget, 60)})` : '';
    emit(`inspecting ${inspectCount} item${inspectCount > 1 ? 's' : ''}${suffix}`);
    inspectCount = 0;
    inspectLastTarget = '';
    inspectFirstAt = 0;
  };

  const flushEdit = () => {
    if (!pendingEdit) return;
    const { file, count, added, removed } = pendingEdit;
    const delta = added || removed ? `+${added}/-${removed} lines` : '';
    if (count > 1) {
      emit(`edit ${file} (${count} edits${delta ? `, ${delta}` : ''})`);
    } else {
      emit(`edit ${file}${delta ? ` (${delta})` : ''}`);
    }
    pendingEdit = null;
  };

  return {
    recordTool({ tool, input = {}, status = 'completed' }) {
      const rec = normalizeToolEvent({ tool, input, status, cwd });

      if (rec.kind === 'edit') {
        touchedFiles.add(rec.file);
        totalEdits += 1;
      } else if (rec.isWrite) {
        touchedFiles.add(rec.file);
        totalWrites += 1;
      }

      if (verbose) {
        emit(rec.rawSummary);
        return;
      }

      const now = nowFn();

      if (rec.kind === 'inspect') {
        flushEdit();
        if (inspectCount === 0) inspectFirstAt = now;
        inspectCount += 1;
        inspectLastTarget = rec.target || rec.tool;
        if (inspectCount >= inspectBatchSize || now - inspectFirstAt >= flushIntervalMs) {
          flushInspect();
        }
        return;
      }

      if (rec.kind === 'edit') {
        flushInspect();
        if (pendingEdit && pendingEdit.file === rec.file) {
          pendingEdit.count += 1;
          pendingEdit.added += rec.added;
          pendingEdit.removed += rec.removed;
          if (now - pendingEdit.firstAt >= flushIntervalMs) {
            flushEdit();
          }
        } else {
          flushEdit();
          pendingEdit = {
            file: rec.file,
            count: 1,
            added: rec.added,
            removed: rec.removed,
            firstAt: now,
          };
        }
        return;
      }

      // Important action (write, test/build shell, error, etc.): flush buffers then print immediately
      flushInspect();
      flushEdit();
      emit(rec.rawSummary);
    },

    recordMessage(text) {
      const firstLine = String(text || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (!firstLine) return;
      // Skip raw JSON payloads (e.g. structured schema outputs) from cluttering terminal prose
      if (firstLine.startsWith('{') && firstLine.endsWith('}')) return;
      flushInspect();
      flushEdit();
      if (logger) logger.info(`  [${label} msg] ${truncateInline(firstLine, 140)}`);
    },

    flush({ includeSummary = false } = {}) {
      flushInspect();
      flushEdit();
      if (includeSummary && !verbose && (totalEdits > 0 || totalWrites > 0)) {
        const parts = [];
        if (totalEdits > 0) parts.push(`${totalEdits} edits`);
        if (totalWrites > 0) parts.push(`${totalWrites} writes`);
        emit(`summary: ${touchedFiles.size} file${touchedFiles.size > 1 ? 's' : ''} (${parts.join(', ')})`);
      }
    },

    getStats() {
      return {
        touchedFiles: [...touchedFiles],
        totalEdits,
        totalWrites,
      };
    },
  };
}
