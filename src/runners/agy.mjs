import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from '../paths.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createTypedError, killProcessTree, registerActiveChild, unregisterActiveChild } from '../retry.mjs';
import { createActivityReporter } from '../activity-reporter.mjs';

export function resolveAgyBin() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    const direct = localAppData ? path.join(localAppData, 'agy', 'bin', 'agy.exe') : null;
    if (direct && fs.existsSync(direct)) return direct;
    try {
      const found = execFileSync('where.exe', ['agy.exe'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((p) => p && fs.existsSync(p));
      if (found) return found;
    } catch {
      // ignore
    }
    return 'agy.exe';
  }
  return 'agy';
}

export function parseAgyJsonOutput(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) {
    throw createTypedError('agy returned empty stdout', { kind: 'parse_error', retryable: true });
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fallback: locate the last valid JSON object line or block in case warnings were printed before it
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith('{') && candidate.endsWith('}')) {
        try {
          return JSON.parse(candidate);
        } catch {
          // continue
        }
      }
    }
    throw createTypedError(`Failed to parse agy JSON output: ${trimmed.slice(0, 400)}`, {
      kind: 'parse_error',
      retryable: true,
    });
  }
}

export function extractAgyStreamStats(stdout) {
  let hasStreamEvents = false;
  let requestCount = 0;
  let toolCount = 0;
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let cacheReadTokens = 0;

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt.event === 'init' || evt.event === 'step_update') {
      hasStreamEvents = true;
    }
    if (evt.event === 'step_update' && evt.step_update) {
      const step = evt.step_update;
      if (step.step_type === 'agent_response' && step.state === 'DONE') {
        requestCount += 1;
        const u = step.usage;
        if (u && typeof u === 'object') {
          hasUsage = true;
          inputTokens += Number(u.input_tokens || 0);
          outputTokens += Number(u.output_tokens || 0);
          thinkingTokens += Number(u.thinking_tokens || u.reasoning_tokens || 0);
          cacheReadTokens += Number(u.cache_read_tokens || 0);
        }
      } else if (step.step_type === 'tool' && (step.state === 'DONE' || step.state === 'ERROR')) {
        toolCount += 1;
      }
    }
  }

  return {
    hasStreamEvents,
    requestCount: hasStreamEvents ? requestCount : null,
    toolCount: hasStreamEvents ? toolCount : null,
    usage: hasUsage
      ? {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          thinking_tokens: thinkingTokens,
          cache_read_tokens: cacheReadTokens,
          total_tokens: inputTokens + outputTokens,
        }
      : null,
  };
}

export function parseAgyStreamJson(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) {
    throw createTypedError('agy returned empty stdout', { kind: 'parse_error', retryable: true });
  }

  let resultObj = null;
  let lastConversationId = null;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.conversation_id) lastConversationId = evt.conversation_id;
      if (evt.event === 'result' && evt.result && typeof evt.result === 'object') {
        resultObj = evt.result;
      } else if (!evt.event && (evt.status || evt.response !== undefined || evt.structured_output !== undefined)) {
        // Backward-compatible with plain `--output-format json`
        resultObj = evt;
      }
    } catch {
      // ignore non-json noise line
    }
  }

  if (resultObj) {
    if (!resultObj.conversation_id && lastConversationId) {
      resultObj.conversation_id = lastConversationId;
    }
    return resultObj;
  }

  return parseAgyJsonOutput(stdout);
}

export async function runAgyPrint({
  cwd,
  prompt,
  model = 'gemini-4-neon-high',
  effort = null,
  mode = null,
  schemaName = null,
  schemaObj = null,
  conversationId = null,
  timeoutMs = 45 * 60 * 1000,
  idleTimeoutMs = 5 * 60 * 1000,
  verbose = false,
  logger = null,
}) {
  const bin = resolveAgyBin();
  const args = [
    '-p',
    prompt,
    '--model',
    model,
    '--dangerously-skip-permissions',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
  ];

  if (effort) {
    args.push('--effort', String(effort));
  }
  if (mode) {
    args.push('--mode', mode);
  }
  if (conversationId) {
    args.push('--conversation', conversationId);
  }

  if (schemaObj) {
    const schemaDir = getRuntimePath(cwd, 'schemas');
    fs.mkdirSync(schemaDir, { recursive: true });
    const schemaPath = path.join(schemaDir, `${schemaName || 'schema'}.json`);
    // Write UTF-8 without BOM; agy strictly rejects UTF-8 BOM in schema files.
    fs.writeFileSync(schemaPath, JSON.stringify(schemaObj), 'utf8');
    args.push('--json-schema', schemaPath);
  }

  const startedAt = Date.now();
  if (logger) {
    logger.info(
      `Running agy (${model}${effort ? `, effort=${effort}` : ''})${schemaName ? ` [schema:${schemaName}]` : ''}...`,
    );
  }

  const reporter = createActivityReporter({
    label: 'Neo',
    cwd,
    logger,
    verbose,
  });

  // With stream-json, agy emits live step_update events during tool calls and thinking turns
  const effectiveIdleMs = idleTimeoutMs > 0 ? Math.max(idleTimeoutMs, 5 * 60 * 1000) : 0;
  const { code, stdout, stderr, hardTimedOut, idleTimedOut } = await spawnStreamAgy(bin, args, {
    cwd,
    timeoutMs,
    idleTimeoutMs: effectiveIdleMs,
    reporter,
    logger,
  });

  reporter.flush({ includeSummary: false });

  const durationSec = (Date.now() - startedAt) / 1000;
  const streamStats = extractAgyStreamStats(stdout);
  const attachCounts = (err) => {
    err.requestCount = streamStats.requestCount;
    err.toolCount = streamStats.toolCount;
    err.usage = streamStats.usage || null;
    return err;
  };
  if (idleTimedOut) {
    throw attachCounts(
      createTypedError(`agy stalled with no output for ${Math.round(effectiveIdleMs / 1000)}s`, {
        kind: 'timeout_idle',
        retryable: true,
      }),
    );
  }
  if (hardTimedOut) {
    throw attachCounts(
      createTypedError(`agy timed out after ${Math.round(timeoutMs / 1000)}s`, {
        kind: 'timeout_hard',
        retryable: true,
      }),
    );
  }
  if (code !== 0) {
    throw attachCounts(
      new Error(`agy exited with code ${code}: ${(stderr || stdout).trim().slice(0, 800)}`),
    );
  }

  let parsed;
  try {
    parsed = parseAgyStreamJson(stdout);
  } catch (err) {
    throw attachCounts(err);
  }
  if (parsed.status && parsed.status !== 'SUCCESS') {
    throw attachCounts(
      new Error(`agy status=${parsed.status}: ${parsed.error || parsed.response || ''}`),
    );
  }

  let structuredOutput = parsed.structured_output ?? null;
  if (!structuredOutput && schemaObj && typeof parsed.response === 'string') {
    try {
      structuredOutput = JSON.parse(parsed.response.trim());
    } catch {
      // leave null
    }
  }

  return {
    text: (parsed.response || '').trim(),
    structuredOutput,
    conversationId: parsed.conversation_id || null,
    usage: parsed.usage || null,
    requestCount: streamStats.requestCount,
    toolCount: streamStats.toolCount,
    durationSec: parsed.duration_seconds || durationSec,
    raw: parsed,
  };
}

export async function runAgyInteractive({ cwd, initialPrompt, model = 'gemini-4-neon-high' }) {
  const bin = resolveAgyBin();
  const args = ['--model', model];
  if (initialPrompt) {
    args.push('-i', initialPrompt);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: 'inherit',
    });
    registerActiveChild(child);
    child.on('error', (err) => {
      unregisterActiveChild(child);
      reject(err);
    });
    child.on('close', (code) => {
      unregisterActiveChild(child);
      resolve({ code: code ?? 0 });
    });
  });
}

function spawnStreamAgy(bin, args, { cwd, timeoutMs, idleTimeoutMs = 0, reporter, logger }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    registerActiveChild(child);

    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let hardTimedOut = false;
    let idleTimedOut = false;
    const startedAt = Date.now();
    let lastEventAt = startedAt;

    // Only print a quiet heartbeat when Neo has been thinking silently for >= 45s without emitting a step event
    const heartbeatTimer = logger
      ? setInterval(() => {
          const now = Date.now();
          if (now - lastEventAt >= 42_000) {
            const elapsed = Math.round((now - startedAt) / 1000);
            logger.info(`  [Neo thinking... ${elapsed}s]`);
            lastEventAt = now;
          }
        }, 15_000)
      : null;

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
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    };

    const handleLine = (trimmed) => {
      if (!trimmed) return;
      if (logger) logger.raw(`[agy:out] ${trimmed}\n`);
      if (!trimmed.startsWith('{')) return;
      try {
        const evt = JSON.parse(trimmed);
        lastEventAt = Date.now();
        if (evt.event === 'step_update' && evt.step_update) {
          const step = evt.step_update;
          if (step.step_type === 'tool' && step.state === 'DONE') {
            reporter.recordTool({
              tool: step.tool_name || step.tool_info?.name || 'tool',
              input: step.tool_info?.parameters || {},
              status: step.tool_info?.error ? 'error' : 'completed',
            });
          } else if (step.step_type === 'agent_response' && step.state === 'DONE' && step.text_delta) {
            reporter.recordMessage(step.text_delta);
          }
        }
      } catch {
        // ignore non-json line
      }
    };

    child.stdout.on('data', (chunk) => {
      resetIdleTimer();
      const s = chunk.toString('utf8');
      stdout += s;
      lineBuf += s;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';
      for (const line of lines) {
        handleLine(line.trim());
      }
    });

    child.stderr.on('data', (chunk) => {
      resetIdleTimer();
      const s = chunk.toString('utf8');
      stderr += s;
      if (logger) logger.raw(`[agy:err] ${s}`);
    });

    child.on('error', (err) => {
      clearTimers();
      unregisterActiveChild(child);
      reject(err);
    });

    child.on('close', (code) => {
      if (lineBuf.trim()) handleLine(lineBuf.trim());
      clearTimers();
      unregisterActiveChild(child);
      resolve({ code: code ?? 1, stdout, stderr, hardTimedOut, idleTimedOut });
    });
  });
}
