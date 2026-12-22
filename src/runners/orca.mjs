import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

export function resolveOrcaBin() {
  if (process.env.ORCA_CLI_COMMAND && fs.existsSync(process.env.ORCA_CLI_COMMAND)) {
    return process.env.ORCA_CLI_COMMAND;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
    }
    try {
      const found = execFileSync('where.exe', ['orca.exe'], {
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
  } else {
    candidates.push('orca');
  }

  for (const candidate of candidates) {
    if (candidate === 'orca' || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

const STATUS_PREFIX_RE = /^(?:(?:⏳|🔍|🔁|⚠️|✅|⛔|❌|⏸️|📝|🙋)\s*(?:\[[^\]]+\]\s*)?)+/u;

export function stripStatusPrefix(name) {
  return String(name || '').replace(STATUS_PREFIX_RE, '').trim();
}

/**
 * Orca's agent hook endpoint expects an agent identity (e.g. `opencode2`). Reporting
 * terminal status through it makes Orca treat the pane as a chat-capable agent, so
 * Orca Mobile/Desktop switches to an empty native chat view instead of the terminal
 * output. Keep native hook reporting opt-in; the default path uses Orca CLI comments,
 * unread badges and the terminal BEL fallback.
 */
export function areOrcaAgentHooksEnabled(env = process.env) {
  return /^(?:1|true|yes|on)$/i.test(String(env?.SUPER_ORCH_ORCA_AGENT_HOOK || '').trim());
}

function parseHookEndpointText(raw) {
  const parsed = {};
  for (const rawLine of String(raw || '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || /^rem\s/i.test(line)) continue;
    if (/^set\s+"/i.test(line) && line.endsWith('"')) {
      line = `set ${line.slice(5, -1)}`;
    }
    const match = line.match(/^(?:export\s+|set\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[match[1]] = value;
  }
  return parsed;
}

function candidateHookEndpointFiles(env) {
  const files = [];
  if (env?.ORCA_AGENT_HOOK_ENDPOINT) files.push(env.ORCA_AGENT_HOOK_ENDPOINT);
  const roots = [];
  if (env?.ORCA_USER_DATA_PATH) roots.push(env.ORCA_USER_DATA_PATH);
  if (process.platform === 'win32') {
    if (env?.APPDATA) roots.push(path.join(env.APPDATA, 'orca'));
  } else if (process.platform === 'darwin') {
    if (env?.HOME) roots.push(path.join(env.HOME, 'Library', 'Application Support', 'orca'));
  } else {
    if (env?.XDG_CONFIG_HOME) roots.push(path.join(env.XDG_CONFIG_HOME, 'orca'));
    if (env?.HOME) roots.push(path.join(env.HOME, '.config', 'orca'));
  }
  for (const root of roots) {
    files.push(path.join(root, 'agent-hooks', 'endpoint.cmd'));
    files.push(path.join(root, 'agent-hooks', 'endpoint.env'));
  }
  return [...new Set(files)];
}

/**
 * Resolve Orca's internal agent-hook endpoint for the current managed terminal.
 * Orca injects these variables into every managed PTY; the endpoint file is re-read on
 * every call so a restarted Orca (new port/token) keeps receiving status updates.
 * A saved `target` lets a resumed run (even from a chat or another terminal) clear the
 * previous pane's needs-input state.
 */
export function resolveOrcaHookContext(env = process.env, target = null) {
  const fileVars = {};
  for (const endpointFile of candidateHookEndpointFiles(env)) {
    try {
      if (!fs.existsSync(endpointFile)) continue;
      Object.assign(fileVars, parseHookEndpointText(fs.readFileSync(endpointFile, 'utf8')));
      if (fileVars.ORCA_AGENT_HOOK_PORT && fileVars.ORCA_AGENT_HOOK_TOKEN) break;
    } catch {
      // fall back to the next candidate or environment coordinates
    }
  }
  const pick = (key) => fileVars[key] || env?.[key] || '';
  const port = Number.parseInt(String(pick('ORCA_AGENT_HOOK_PORT')), 10);
  const token = String(pick('ORCA_AGENT_HOOK_TOKEN') || '').trim();
  const paneKey = String(target?.paneKey || env?.ORCA_PANE_KEY || env?.ORCA_AGENT_PANE || '').trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !paneKey) return null;
  const agent = String(env?.ORCA_OPENCODE_AGENT || '').trim();
  const route =
    String(target?.route || '').trim() || (agent === 'opencode' ? '/hook/opencode' : '/hook/opencode2');
  return {
    port,
    token,
    paneKey,
    tabId: String(target?.tabId ?? env?.ORCA_TAB_ID ?? '').trim(),
    worktreeId: String(
      target?.worktreeId ?? env?.ORCA_WORKTREE_ID ?? env?.ORCA_WORKSPACE_ID ?? '',
    ).trim(),
    env: String(pick('ORCA_AGENT_HOOK_ENV') || 'production').trim() || 'production',
    version: String(pick('ORCA_AGENT_HOOK_VERSION') || '1').trim() || '1',
    route,
  };
}

export function buildOrcaAgentHookPayload(
  context,
  { state = 'working', question = null, header = 'Super-Orch' } = {},
) {
  if (!context) return null;
  const sessionID = `super-orch:${context.paneKey}`;
  const base = {
    paneKey: context.paneKey,
    ...(context.tabId ? { tabId: context.tabId } : {}),
    ...(context.worktreeId ? { worktreeId: context.worktreeId } : {}),
    env: context.env,
    version: context.version,
  };
  if (state === 'working') {
    return { ...base, payload: { hook_event_name: 'SessionBusy', sessionID } };
  }
  if (state === 'done') {
    return { ...base, payload: { hook_event_name: 'SessionIdle', sessionID } };
  }
  if (state === 'needs_input') {
    const text =
      String(question || 'Super-Orch 需要人工介入，处理后运行 super-orch --resume 继续。')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 600) || 'Super-Orch 需要人工介入，处理后运行 super-orch --resume 继续。';
    const safeHeader =
      String(header || 'Super-Orch').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Super-Orch';
    return {
      ...base,
      payload: {
        hook_event_name: 'AskUserQuestion',
        sessionID,
        tool_input: {
          questions: [{ header: safeHeader, question: text, options: [] }],
        },
      },
    };
  }
  return null;
}

// Orca drops a terminal agent's hook row when the foreground command exits back to the
// shell prompt. A short-lived detached helper re-posts the waiting/done status once the
// shell is idle so the worktree/agent status (and the queued notification) persists.
const REPOST_HELPER_SOURCE = `
const fs = require('node:fs');
const http = require('node:http');
const cfg = JSON.parse(process.env.ORCA_SUPER_ORCH_REPOST_CFG || '{}');
function finish(code) { process.exit(code); }
function shouldPost() {
  if (!cfg.statePath) return true;
  try {
    const state = JSON.parse(fs.readFileSync(cfg.statePath, 'utf8'));
    if (cfg.expectedStatus && state.status !== cfg.expectedStatus) return false;
    if (cfg.expectedFinishedAt && state.finishedAt !== cfg.expectedFinishedAt) return false;
    if (cfg.expectedErrorAt && (!state.error || state.error.at !== cfg.expectedErrorAt)) return false;
    return true;
  } catch {
    return false;
  }
}
setTimeout(() => {
  if (!shouldPost()) finish(0);
  const body = JSON.stringify(cfg.payload);
  const req = http.request(
    {
      hostname: '127.0.0.1',
      port: cfg.port,
      path: cfg.route,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'X-Orca-Agent-Hook-Token': cfg.token,
      },
    },
    (res) => {
      res.resume();
      res.on('end', () => finish(0));
    },
  );
  req.setTimeout(1500, () => req.destroy());
  req.on('error', () => finish(0));
  req.end(body);
}, Math.max(0, Number(cfg.delayMs) || 0));
`;

export function createOrcaClient({ cwd, logger, env = process.env } = {}) {
  const bin = resolveOrcaBin();
  const agentHooksEnabled = areOrcaAgentHooksEnabled(env);

  const run = (args) => {
    if (!bin) return { ok: false, reason: 'orca_not_found' };
    try {
      const res = spawnSync(bin, args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
      });
      if (res.status !== 0) {
        return { ok: false, stderr: (res.stderr || '').trim(), stdout: (res.stdout || '').trim() };
      }
      const stdout = (res.stdout || '').trim();
      try {
        return { ok: true, data: JSON.parse(stdout) };
      } catch {
        return { ok: true, stdout };
      }
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };

  let hookQueue = Promise.resolve();
  let hookFailureUntil = 0;
  let hookFailureLogged = false;

  const postHook = (context, bodyObj) =>
    new Promise((resolve) => {
      const body = JSON.stringify(bodyObj);
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve({ route: context.route, ...result });
      };
      let req;
      try {
        req = http.request(
          {
            hostname: '127.0.0.1',
            port: context.port,
            path: context.route,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              'X-Orca-Agent-Hook-Token': context.token,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => {
              const status = res.statusCode || 0;
              finish({ ok: status >= 200 && status < 300, status });
            });
            res.on('error', (err) => finish({ ok: false, error: err.message }));
          },
        );
      } catch (err) {
        finish({ ok: false, error: err.message });
        return;
      }
      req.setTimeout(800, () => req.destroy(new Error('timeout')));
      req.on('error', (err) => finish({ ok: false, error: err.message }));
      req.end(body);
    });

  const getAgentHookTarget = () => {
    if (!agentHooksEnabled) return null;
    const context = resolveOrcaHookContext(env);
    if (!context) return null;
    return {
      paneKey: context.paneKey,
      tabId: context.tabId,
      worktreeId: context.worktreeId,
      route: context.route,
    };
  };

  const reportAgentStatus = ({
    state = 'working',
    question = null,
    header = 'Super-Orch',
    target = null,
  } = {}) => {
    if (!agentHooksEnabled) {
      return Promise.resolve({ ok: false, reason: 'orca_agent_hook_disabled' });
    }
    const task = async () => {
      const context = resolveOrcaHookContext(env, target);
      if (!context) return { ok: false, reason: 'no_orca_hook_context' };
      if (Date.now() < hookFailureUntil) return { ok: false, reason: 'orca_hook_cooldown' };
      const payload = buildOrcaAgentHookPayload(context, { state, question, header });
      if (!payload) return { ok: false, reason: 'invalid_agent_state' };
      const result = await postHook(context, payload);
      if (!result.ok) {
        if (result.error) hookFailureUntil = Date.now() + 10_000;
        if (logger && typeof logger.info === 'function' && !hookFailureLogged) {
          hookFailureLogged = true;
          logger.info(
            `Orca agent hook sync skipped: ${result.error || `HTTP ${result.status}`}`,
          );
        }
      } else {
        hookFailureLogged = false;
      }
      return result;
    };
    const queued = hookQueue.then(task, task);
    hookQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  };

  const repostAgentStatusLater = ({
    state = 'needs_input',
    question = null,
    header = 'Super-Orch',
    target = null,
    delayMs = 1500,
    statePath = null,
    expectedStatus = null,
    expectedErrorAt = null,
    expectedFinishedAt = null,
  } = {}) => {
    if (!agentHooksEnabled) return { ok: false, reason: 'orca_agent_hook_disabled' };
    const context = resolveOrcaHookContext(env, target);
    if (!context) return { ok: false, reason: 'no_orca_hook_context' };
    const payload = buildOrcaAgentHookPayload(context, { state, question, header });
    if (!payload) return { ok: false, reason: 'invalid_agent_state' };
    const cfg = {
      port: context.port,
      route: context.route,
      token: context.token,
      payload,
      delayMs: Number.isFinite(Number(delayMs)) ? Math.max(0, Math.trunc(Number(delayMs))) : 1500,
      statePath,
      expectedStatus,
      expectedErrorAt,
      expectedFinishedAt,
    };
    try {
      const child = spawn(process.execPath, ['-e', REPOST_HELPER_SOURCE], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, ORCA_SUPER_ORCH_REPOST_CFG: JSON.stringify(cfg) },
      });
      child.unref();
      return { ok: true, scheduled: true, pid: child.pid };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };

  return {
    available: Boolean(bin),
    bin,
    agentHooksEnabled,
    reportAgentStatus,
    repostAgentStatusLater,
    getAgentHookTarget,
    getCurrentWorktree() {
      if (!bin) return null;
      const res = run(['worktree', 'current', '--json']);
      if (!res.ok) return null;
      return res.data?.result?.worktree || null;
    },
    setWorktreeStatus({ comment, workspaceStatus, unread, displayName } = {}) {
      if (!bin) return false;
      const args = ['worktree', 'set', '--worktree', 'active'];
      if (typeof displayName === 'string' && displayName.trim()) {
        args.push('--display-name', displayName.trim().slice(0, 80));
      }
      if (typeof comment === 'string') {
        args.push('--comment', comment.slice(0, 180));
      }
      if (workspaceStatus) {
        args.push('--workspace-status', workspaceStatus);
      }
      if (unread === true) {
        args.push('--unread');
      } else if (unread === false) {
        args.push('--read');
      }
      args.push('--json');
      const res = run(args);
      if (!res.ok && logger) {
        logger.info(`Orca status sync skipped: ${res.stderr || res.error || res.reason || 'unknown'}`);
      }
      return res.ok;
    },
    renameCurrentTerminal(title) {
      if (!bin || !title) return false;
      const handle = process.env.ORCA_TERMINAL_HANDLE;
      if (!handle) return false;
      const res = run(['terminal', 'rename', '--terminal', handle, '--title', title.slice(0, 60), '--json']);
      return res.ok;
    },
    openFile(filePath, { focus = false } = {}) {
      if (!bin || !filePath) return false;
      const args = ['file', 'open', String(filePath), '--worktree', 'active'];
      if (focus === true) args.push('--focus');
      args.push('--json');
      const res = run(args);
      if (!res.ok && logger) {
        logger.info(`Orca open file skipped: ${res.stderr || res.error || res.reason || 'unknown'}`);
      }
      return res.ok;
    },
    spawnManagedTerminal({ title = 'Super-Orch', command }) {
      if (!bin) {
        throw new Error('Orca CLI not found. Cannot spawn managed Orca terminal.');
      }
      const args = [
        'terminal',
        'create',
        '--worktree',
        'active',
        '--title',
        title,
        '--command',
        command,
        '--json',
      ];
      const res = run(args);
      if (!res.ok) {
        throw new Error(`orca terminal create failed: ${res.stderr || res.stdout || res.error || 'unknown error'}`);
      }
      return res.data;
    },
  };
}
