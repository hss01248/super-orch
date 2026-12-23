import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIVE_VERIFY_DRIVERS, LIVE_VERIFY_SURFACES, SURFACE_DRIVER_COMPAT } from './constants.mjs';

function lockSlug(raw) {
  return (
    String(raw ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '') || 'default'
  );
}

export function resolveResourceLockKeys(planInfo, { forceDeskdive = false } = {}) {
  const info = planInfo || {};
  let drivers = Array.isArray(info.drivers) ? [...info.drivers] : [];
  if (forceDeskdive) {
    drivers = drivers.map((d) => (d === 'orca-computer' ? 'deskdive' : d));
    if (!drivers.includes('deskdive')) drivers.push('deskdive');
  }
  const keys = [];
  if (drivers.includes('deskdive')) keys.push('desktop.lock');
  if (drivers.includes('orca-computer')) {
    keys.push(`app-${lockSlug(info.targetApp || 'default')}.lock`);
  }
  if (drivers.includes('adb')) {
    keys.push(`adb-${lockSlug(info.adbSerial || 'default')}.lock`);
  }
  return [...new Set(keys)];
}

const activeResourceLockHandles = new Set();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.trunc(ms));
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // busy wait fallback
    }
  }
}

function tryAcquireResourceLock(lockPath, key) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const record = { pid: process.pid, key, acquiredAt: new Date().toISOString() };
      fs.writeFileSync(lockPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'wx' });
      return {
        acquired: true,
        handle: { key, lockPath, pid: process.pid },
        staleTakenOver: attempt > 0,
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return { acquired: false, busy: false, error: err };
      let info = null;
      try {
        info = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        info = null;
      }
      if (info && Number.isInteger(info.pid) && info.pid > 0 && isPidAlive(info.pid)) {
        return { acquired: false, busy: true };
      }
      if (!info) {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs < 2000) {
            return { acquired: false, busy: true };
          }
        } catch (statErr) {
          if (statErr?.code === 'ENOENT') continue;
        }
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') return { acquired: false, busy: true };
      }
    }
  }
  return { acquired: false, busy: true };
}

/**
 * Acquire cross-worktree resource locks (desktop/app/adb) with short wait + stale PID takeover.
 */
export function acquireResourceLocks(
  keys = [],
  {
    lockDir = path.join(os.tmpdir(), 'super-orch-locks'),
    waitMs = 2000,
    pollMs = 100,
  } = {},
) {
  const uniqueKeys = [
    ...new Set((Array.isArray(keys) ? keys : [keys]).map((k) => String(k || '').trim()).filter(Boolean)),
  ].sort();
  if (uniqueKeys.length === 0) {
    return { ok: true, handles: [], acquired: [], busyKey: null, staleTakenOver: [] };
  }
  const dir = lockDir || path.join(os.tmpdir(), 'super-orch-locks');
  fs.mkdirSync(dir, { recursive: true });
  const handles = [];
  const acquired = [];
  const staleTakenOver = [];
  const remaining = new Set(uniqueKeys);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  const pollDelay = Math.max(1, Number(pollMs) || 100);

  while (remaining.size > 0) {
    let progressed = false;
    for (const key of [...remaining].sort()) {
      const lockPath = path.join(dir, key);
      const attempt = tryAcquireResourceLock(lockPath, key);
      if (attempt.acquired) {
        handles.push(attempt.handle);
        activeResourceLockHandles.add(attempt.handle);
        acquired.push(key);
        if (attempt.staleTakenOver) staleTakenOver.push(key);
        remaining.delete(key);
        progressed = true;
      } else if (!attempt.busy && attempt.error) {
        releaseResourceLocks(handles);
        return {
          ok: false,
          handles: [],
          acquired: [],
          busyKey: key,
          error: attempt.error.message,
          staleTakenOver,
        };
      }
    }
    if (remaining.size === 0) break;
    if (Date.now() >= deadline) {
      releaseResourceLocks(handles);
      return {
        ok: false,
        handles: [],
        acquired: [],
        busyKey: [...remaining].sort()[0] || null,
        staleTakenOver,
      };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) sleepSync(Math.min(pollDelay, remainingMs));
  }

  return { ok: true, handles, acquired, busyKey: null, staleTakenOver };
}

export function releaseResourceLocks(handles) {
  const list = Array.isArray(handles)
    ? handles
    : handles && Array.isArray(handles.handles)
      ? handles.handles
      : handles && handles.lockPath
        ? [handles]
        : [];
  let released = 0;
  for (const handle of list) {
    if (!handle || !handle.lockPath) continue;
    activeResourceLockHandles.delete(handle);
    try {
      if (!fs.existsSync(handle.lockPath)) continue;
      const info = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8').replace(/^\uFEFF/, ''));
      if (info && info.pid && info.pid !== process.pid) continue;
      fs.unlinkSync(handle.lockPath);
      released += 1;
    } catch {
      // ignore cleanup failures
    }
  }
  return released;
}

export function releaseAllActiveResourceLocks() {
  return releaseResourceLocks([...activeResourceLockHandles]);
}
