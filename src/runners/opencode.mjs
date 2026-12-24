import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createTypedError, killProcessTree, registerActiveChild, unregisterActiveChild } from '../retry.mjs';
import { createActivityReporter } from '../activity-reporter.mjs';
import { mergeLiveEnv, redactSecretValues } from '../live-verify.mjs';

/**
 * Resolve the native opencode.exe binary directly on Windows so we bypass
 * npm's opencode.ps1 / opencode.cmd shims (which can hang on piped stdin
 * and mangle Windows quoting).
 */
export function resolveOpencodeBin() {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN;
  }

  if (process.platform === 'win32') {
    const candidates = [];
    const appData = process.env.APPDATA;
    if (appData) {
      candidates.push(path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
    }
    try {
      const found = execFileSync('where.exe', ['opencode.exe'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      candidates.push(...found);
    } catch {
      // ignore
    }
    try {
      const ps1Found = execFileSync('where.exe', ['opencode.ps1'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const ps1 of ps1Found) {
        candidates.push(path.join(path.dirname(ps1), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
      }
    } catch {
      // ignore
    }

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'opencode.exe';
  }

  return 'opencode';
}

function toDisplayPath(rawPath, cwd) {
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

function truncateInline(str, maxLen = 100) {
  const single = String(str || '').replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

function countLines(text) {
  if (!text || typeof text !== 'string') return 0;
  return text.split(/\r?\n/).length;
}

/**
 * Format an opencode `tool_use` event into a concise human-readable line with target path/command.
 */
export function formatToolUseSummary(part, cwd = null) {
  if (!part) return '';
  const tool = part.tool || 'tool';
  const input = part.state?.input || {};
  const statusSuffix = part.state?.status === 'error' ? ' [ERROR]' : '';

  const rawFile = input.path || input.filePath || input.file_path || input.target_file || '';
  const displayFile = rawFile ? toDisplayPath(rawFile, cwd) : '';

  if (tool === 'edit') {
    const oldLines = countLines(input.oldString ?? input.old_string ?? '');
    const newLines = countLines(input.newString ?? input.new_string ?? '');
    const delta = oldLines || newLines ? ` (+${newLines}/-${oldLines} lines)` : '';
    return `edit ${displayFile || '(file)'}${delta}${statusSuffix}`;
  }

  if (tool === 'write') {
    const lines = countLines(input.content ?? input.text ?? '');
    const sizeNote = lines ? ` (${lines} lines)` : '';
    return `write ${displayFile || '(file)'}${sizeNote}${statusSuffix}`;
  }

  if (tool === 'read') {
    const range =
      input.offset != null || input.limit != null
        ? ` (offset=${input.offset ?? 0}, limit=${input.limit ?? 'all'})`
        : '';
    return `read ${displayFile || '.'}${range}${statusSuffix}`;
  }

  if (tool === 'shell' || tool === 'bash' || tool === 'run_command') {
    const cmd = truncateInline(input.command || input.cmd || '', 110);
    return `shell: ${cmd || '(command)'}${statusSuffix}`;
  }

  if (tool === 'grep' || tool === 'glob' || tool === 'search' || tool === 'find') {
    const pat = truncateInline(input.pattern || input.query || '', 60);
    const scope = displayFile ? ` in ${displayFile}` : '';
    return `${tool}: "${pat}"${scope}${statusSuffix}`;
  }

  const detail =
    displayFile ||
    truncateInline(
      input.command || input.query || input.pattern || input.url || input.description || '',
      90,
    );
  return `${tool}${detail ? `: ${detail}` : ''}${statusSuffix}`;
}

export function formatTextSnippet(text, maxLen = 140) {
  const firstMeaningful = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstMeaningful) return '';
  return truncateInline(firstMeaningful, maxLen);
}

export function parseOpencodeNdjson(stdout) {
  let sessionId = null;
  const textParts = [];
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let requestCount = 0;
  let toolCount = 0;
  let retryCount = 0;
  let eventCount = 0;
  const errors = [];

  for (const rawLine of (stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    eventCount += 1;
    if (evt.sessionID && !sessionId) {
      sessionId = evt.sessionID;
    }
    if (evt.type === 'text' && evt.part && typeof evt.part.text === 'string') {
      textParts.push(evt.part.text);
    } else if (evt.type === 'tool_use' || (evt.part && evt.part.type === 'tool')) {
      toolCount += 1;
    } else if (evt.type === 'step_finish') {
      requestCount += 1;
      if (evt.part && evt.part.tokens) {
        const t = evt.part.tokens;
        totalInput += Number(t.input || 0);
        totalOutput += Number(t.output || 0);
        totalReasoning += Number(t.reasoning || 0);
        totalCacheRead += Number(t.cache?.read || 0);
      }
    } else if (evt.type === 'retry') {
      retryCount += 1;
    } else if (evt.type === 'error') {
      errors.push(evt.error?.message || evt.message || JSON.stringify(evt));
    }
  }

  return {
    sessionId,
    text: textParts.join('').trim(),
    requestCount,
    toolCount,
    retryCount,
    eventCount,
    errors,
    usage: {
      input_tokens: totalInput,
      output_tokens: totalOutput,
      thinking_tokens: totalReasoning,
      cache_read_tokens: totalCacheRead,
      total_tokens: totalInput + totalOutput + totalReasoning,
    },
  };
}

export function formatOpencodeModel(model, effort = null) {
  const base = String(model || '').trim();
  if (!base || base.includes('#')) return base;
  const eff = effort ? String(effort).trim().toLowerCase() : '';
  if (!eff || eff === 'auto' || eff === 'default') return base;
  return `${base}#${eff}`;
}

function redactDeepValue(value, values) {
  if (!Array.isArray(values) || values.length === 0) return value;
  if (typeof value === 'string') return redactSecretValues(value, values);
  if (Array.isArray(value)) return value.map((item) => redactDeepValue(item, values));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = redactDeepValue(item, values);
    }
    return out;
  }
  return value;
}

function redactErrorMessage(err, values) {
  if (!err || typeof err !== 'object') return err;
  if (!Array.isArray(values) || values.length === 0) return err;
  if (typeof err.message !== 'string') return err;
  const redactedMessage = redactSecretValues(err.message, values);
  if (redactedMessage === err.message) return err;
  try {
    err.message = redactedMessage;
    return err;
  } catch {
    return new Error(redactedMessage);
  }
}

const LOG_TRUNCATE_DEFAULT_MAX = 1500;

function truncateLogString(value, maxChars = LOG_TRUNCATE_DEFAULT_MAX) {
  if (typeof value !== 'string' || value.length <= maxChars) return value;
  const head = Math.max(0, Math.min(1000, Math.floor(maxChars * 0.7)));
  const tail = Math.max(0, Math.min(200, maxChars - head));
  const omitted = Math.max(0, value.length - head - tail);
  return `${value.slice(0, head)}\n... [truncated ${omitted} chars in run.log] ...\n${tail > 0 ? value.slice(value.length - tail) : ''}`;
}

export function formatOpencodeLogEvent(evt, { maxChars = LOG_TRUNCATE_DEFAULT_MAX } = {}) {
  if (!evt || typeof evt !== 'object' || evt.type !== 'tool_use' || !evt.part?.state) {
    return evt;
  }
  const state = evt.part.state;
  const nextState = { ...state };
  if (typeof nextState.output === 'string') {
    nextState.output = truncateLogString(nextState.output, maxChars);
  }
  const hasStructuredInput = Boolean(nextState.input && typeof nextState.input === 'object');
  if (typeof nextState.rawInput === 'string') {
    if (hasStructuredInput) {
      delete nextState.rawInput;
    } else {
      nextState.rawInput = truncateLogString(nextState.rawInput, maxChars);
    }
  }
  if (nextState.input && typeof nextState.input === 'object') {
    const nextInput = { ...nextState.input };
    for (const key of ['content', 'text', 'oldString', 'old_string', 'newString', 'new_string']) {
      if (typeof nextInput[key] === 'string') {
        nextInput[key] = truncateLogString(nextInput[key], maxChars);
      }
    }
    nextState.input = nextInput;
  }
  if (nextState.metadata && typeof nextState.metadata === 'object') {
    const nextMeta = { ...nextState.metadata };
    if (Array.isArray(nextMeta.content)) {
      if (typeof nextState.output === 'string' && nextState.output.length > 0) {
        delete nextMeta.content;
      } else {
        nextMeta.content = nextMeta.content.map((item) =>
          item && typeof item === 'object' && typeof item.text === 'string'
            ? { ...item, text: truncateLogString(item.text, Math.min(maxChars, 400)) }
            : item,
        );
      }
    }
    nextState.metadata = nextMeta;
  }
  return {
    ...evt,
    part: {
      ...evt.part,
      state: nextState,
    },
  };
}

export async function runOpencode({
  cwd,
  prompt,
  model = 'opencode-go/deepseek-v4.1-flash',
  effort = null,
  sessionId = null,
  standalone = true,
  title = null,
  timeoutMs = 45 * 60 * 1000,
  idleTimeoutMs = 5 * 60 * 1000,
  verbose = false,
  onSessionId = null,
  logger = null,
  extraEnv = null,
  redactValues = [],
  spawnFn = null,
}) {
  const bin = resolveOpencodeBin();
  const effectiveModel = formatOpencodeModel(model, effort);
  const args = ['run'];
  const secretValues = Array.isArray(redactValues)
    ? redactValues
    : redactValues && typeof redactValues === 'object'
      ? Object.values(redactValues)
      : redactValues
        ? [redactValues]
        : [];
  const redact = (value) => redactDeepValue(value, secretValues);
  const spawnImpl = typeof spawnFn === 'function' ? spawnFn : spawn;

  if (standalone) args.push('--standalone');
  args.push('--model', effectiveModel, '--auto', '--archived', '--format', 'json');

  if (sessionId) {
    args.push('--session', sessionId);
  }
  if (title) {
    args.push('--title', title);
  }
  args.push(prompt);

  const startedAt = Date.now();
  if (logger) {
    logger.info(
      `Running opencode (${effectiveModel})${sessionId ? ` [session:${sessionId.slice(0, 12)}...]` : ' [fresh session]'}...`,
    );
  }

  const reporter = createActivityReporter({
    label: 'DeepSeek',
    cwd,
    logger,
    verbose,
  });

  return new Promise((resolve, reject) => {
    const spawnOptions = {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    };
    if (extraEnv && typeof extraEnv === 'object') {
      spawnOptions.env = mergeLiveEnv(process.env, extraEnv);
    }
    let child;
    try {
      child = spawnImpl(bin, args, spawnOptions);
    } catch (spawnErr) {
      reject(redactErrorMessage(spawnErr, secretValues));
      return;
    }
    registerActiveChild(child);

    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let stderrBuf = '';
    let hardTimedOut = false;
    let idleTimedOut = false;
    let detectedSessionId = sessionId || null;

    let idleTimer = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          idleTimedOut = true;
          killProcessTree(child);
        }, idleTimeoutMs);
      }
    };

    const hardTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            hardTimedOut = true;
            killProcessTree(child);
          }, timeoutMs)
        : null;

    resetIdleTimer();

    const clearTimers = () => {
      if (hardTimer) clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
    };

    child.stdout.on('data', (chunk) => {
      resetIdleTimer();
      const s = chunk.toString('utf8');
      stdout += s;
      lineBuf += s;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const evt = JSON.parse(trimmed);
          if (logger) {
            const logEvt = evt.type === 'tool_use' ? formatOpencodeLogEvent(evt) : evt;
            logger.raw(redact(`[opencode:out] ${JSON.stringify(logEvt)}\n`));
          }
          if (evt.sessionID && evt.sessionID !== detectedSessionId) {
            detectedSessionId = evt.sessionID;
            if (onSessionId) {
              try {
                onSessionId(detectedSessionId);
              } catch {
                // ignore callback errors
              }
            }
          }
          if (logger && evt.type === 'tool_use' && evt.part?.tool) {
            reporter.recordTool({
              tool: evt.part.tool,
              input: redact(evt.part.state?.input || {}),
              status: evt.part.state?.status || 'completed',
            });
          } else if (logger && evt.type === 'text' && evt.part?.text) {
            reporter.recordMessage(redact(evt.part.text));
          }
        } catch {
          if (logger) logger.raw(redact(`[opencode:out] ${truncateLogString(trimmed, 4000)}\n`));
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      resetIdleTimer();
      const s = chunk.toString('utf8');
      stderr += s;
      stderrBuf += s;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        if (logger) logger.raw(redact(`[opencode:err] ${line}\n`));
      }
    });

    child.on('error', (err) => {
      clearTimers();
      unregisterActiveChild(child);
      reject(redactErrorMessage(err, secretValues));
    });

    child.on('close', (code) => {
      clearTimers();
      unregisterActiveChild(child);
      if (lineBuf.trim()) {
        const trimmed = lineBuf.trim();
        lineBuf = '';
        try {
          const evt = JSON.parse(trimmed);
          if (logger) {
            const logEvt = evt.type === 'tool_use' ? formatOpencodeLogEvent(evt) : evt;
            logger.raw(redact(`[opencode:out] ${JSON.stringify(logEvt)}\n`));
          }
          if (evt.sessionID && evt.sessionID !== detectedSessionId) {
            detectedSessionId = evt.sessionID;
            if (onSessionId) {
              try {
                onSessionId(detectedSessionId);
              } catch {
                // ignore callback errors
              }
            }
          }
        } catch {
          if (logger) logger.raw(redact(`[opencode:out] ${truncateLogString(trimmed, 4000)}\n`));
        }
      }
      if (stderrBuf) {
        if (logger) logger.raw(redact(`[opencode:err] ${stderrBuf}`));
        stderrBuf = '';
      }
      reporter.flush({ includeSummary: code === 0 && !idleTimedOut && !hardTimedOut });
      const durationSec = (Date.now() - startedAt) / 1000;
      const parsed = parseOpencodeNdjson(stdout);
      parsed.text = redact(parsed.text);
      parsed.errors = (parsed.errors || []).map((msg) => redact(msg));
      const finalSessionId = parsed.sessionId || detectedSessionId;
      const attachCounts = (err) => {
        if (parsed.eventCount > 0) {
          err.requestCount = parsed.requestCount;
          err.toolCount = parsed.toolCount;
          err.retryCount = parsed.retryCount;
          err.usage = parsed.usage || null;
        } else {
          err.requestCount = null;
          err.toolCount = null;
          err.retryCount = null;
          err.usage = null;
        }
        return err;
      };

      if (idleTimedOut) {
        reject(
          attachCounts(
            createTypedError(
              `opencode stalled with no output for ${Math.round(idleTimeoutMs / 1000)}s`,
              { kind: 'timeout_idle', retryable: true, sessionId: finalSessionId },
            ),
          ),
        );
        return;
      }
      if (hardTimedOut) {
        reject(
          attachCounts(
            createTypedError(
              `opencode reached max step timeout after ${Math.round(timeoutMs / 1000)}s`,
              { kind: 'timeout_hard', retryable: true, sessionId: finalSessionId },
            ),
          ),
        );
        return;
      }
      if (code !== 0) {
        reject(
          attachCounts(
            createTypedError(
              redact(
                `opencode exited with code ${code}: ${(parsed.errors.join('; ') || stderr || stdout).trim().slice(0, 800)}`,
              ),
              { sessionId: finalSessionId },
            ),
          ),
        );
        return;
      }
      if (parsed.errors.length > 0 && !parsed.text) {
        reject(
          attachCounts(
            createTypedError(redact(`opencode error event: ${parsed.errors.join('; ')}`), {
              sessionId: finalSessionId,
            }),
          ),
        );
        return;
      }
      const zeroEventCounts =
        parsed.eventCount > 0
          ? {}
          : { requestCount: null, toolCount: null, retryCount: null };
      resolve({
        ...parsed,
        ...zeroEventCounts,
        sessionId: finalSessionId,
        durationSec,
      });
    });
  });
}
