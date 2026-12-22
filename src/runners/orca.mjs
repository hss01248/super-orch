import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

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

export function createOrcaClient({ cwd, logger } = {}) {
  const bin = resolveOrcaBin();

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

  return {
    available: Boolean(bin),
    bin,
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
