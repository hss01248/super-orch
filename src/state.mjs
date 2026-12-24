import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pickSavedConfig } from './config.mjs';
import { getWorkflowBuildInfo } from './introspect/paths.mjs';
import {
  DEFAULT_LIVE_CASES_FILE,
  DEFAULT_LIVE_TESTS_DIR,
  getGitInfoExcludeEntries,
  getRuntimeDir,
  getRuntimeDirRel,
  getRuntimePath,
} from './paths.mjs';

export function getAiDir(cwd) {
  return getRuntimeDir(cwd);
}

export function getStatePath(cwd) {
  return getRuntimePath(cwd, 'state.json');
}

export function getLogPath(cwd) {
  return getRuntimePath(cwd, 'run.log');
}

export function ensureAiDir(cwd, { liveTestsDir = DEFAULT_LIVE_TESTS_DIR } = {}) {
  const aiDir = getAiDir(cwd);
  fs.mkdirSync(aiDir, { recursive: true });
  ensureGitInfoExclude(cwd, { liveTestsDir });
  return aiDir;
}

/**
 * Add the runtime directory (`.super-orch/runtime/` or legacy `.ai/`) and
 * `<liveTestsDir>/local/` to the repo's local .git/info/exclude (supports worktrees
 * via git rev-parse --git-common-dir) so workflow artifacts and local-only test
 * profiles/paths/fixtures never pollute `git status` or the tracked `.gitignore`.
 */
const gitExcludeEnsured = new Set();

export function ensureGitInfoExclude(cwd, { liveTestsDir = DEFAULT_LIVE_TESTS_DIR } = {}) {
  const cacheKey = `${path.resolve(cwd || process.cwd())}\0${liveTestsDir}`;
  if (gitExcludeEnsured.has(cacheKey)) return;
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!commonDir) return;
    const resolvedCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(cwd, commonDir);
    const excludePath = path.join(resolvedCommon, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const entries = getGitInfoExcludeEntries(cwd, { liveTestsDir });
    const toAppend = [];
    for (const entry of entries) {
      if (!lines.includes(entry) && !lines.includes(entry.slice(0, -1))) {
        toAppend.push(entry);
      }
    }
    if (toAppend.length === 0) {
      gitExcludeEnsured.add(cacheKey);
      return;
    }
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}${toAppend.join('\n')}\n`, 'utf8');
    gitExcludeEnsured.add(cacheKey);
  } catch {
    // Not a git repo or git unavailable; ignore safely.
  }
}

export function generateRunId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${stamp}-${suffix}`;
}

export function createInitialState(
  config,
  { task = '', mode = 'from-plan', baseCommit = null, startedDirty = false } = {},
) {
  const now = new Date().toISOString();
  const buildInfo = getWorkflowBuildInfo();
  return {
    version: 1,
    runId: generateRunId(),
    workflowVersion: buildInfo.workflowVersion,
    workflowCommit: buildInfo.workflowCommit,
    status: 'running',
    mode,
    task,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    pausedAt: null,
    humanWaitSec: 0,
    introspect: null,
    baseCommit,
    startedDirty,
    checkpoints: {
      cp0: null,
      cp1: null,
      cp2: null,
      cp3: null,
      cp4: null,
      cp5: null,
      cp6: null,
    },
    // Full effective config snapshot so --resume restores the original run's flags (verify, models,
    // audit rounds, strict/force flags, timeouts, report/archive options, ...).
    config: pickSavedConfig({
      ...config,
      maxAuditRounds: config.maxAuditRounds ?? 3,
      strictAudit: Boolean(config.strictAudit),
      neoEffort: config.neoEffort ?? null,
      coderEffort: config.coderEffort ?? null,
    }),
    completedSteps: [],
    currentStep: null,
    refineLocked: false,
    refineUnresolvedWarning: null,
    refineNeedsHuman: null,
    prdEnabled: false,
    prdSourcePath: null,
    prdSourceInsidePrdDir: false,
    prdGateNeedsHuman: null,
    prdGateApproved: false,
    publishedPrd: null,
    inputGateNeedsHuman: null,
    inputGatePauseCount: 0,
    liveVerifyCasesFile: config?.liveCasesFile || DEFAULT_LIVE_CASES_FILE,
    liveVerifyCoverage: null,
    liveVerifyWait: null,
    replanCount: 0,
    replans: [],
    steeringCount: 0,
    steeringHistory: [],
    steeringNotes: [],
    activeSteering: null,
    deltaCycle: 0,
    audit1Verdict: null,
    audit1BlockingCount: 0,
    audit1HasActionItems: true,
    audit2Verdict: null,
    auditRounds: [],
    finalAuditVerdict: null,
    finalAuditBlockingCount: 0,
    auditNeedsHuman: null,
    reviewUnresolvedWarning: null,
    reviewMetrics: {
      selfReviewChangedFiles: null,
      selfReviewVerifySkipped: false,
      diffTruncatedCount: 0,
      sourceGuardTriggered: 0,
      protectedAiRestoredCount: 0,
    },
    sessions: {
      coderRefine: null,
      coderImpl: null,
      coderSelfReview: null,
      coderFix1: null,
      coderFix2: null,
      coderFix3: null,
      coderLiveVerify: null,
      coderLiveFix: null,
      coderFixPostLive: null,
    },
    liveVerifyStatus: null,
    liveVerifyNeedsHuman: null,
    liveVerifyGateApproved: false,
    liveVerifyProgress: {
      phase: 'verify',
      preLiveCp: null,
      latestLiveCp: null,
      attempts: 0,
      passedCases: [],
      pendingCases: [],
      failedCases: [],
      fixRoundsRun: 0,
      totalFixRoundsRun: 0,
      triageCount: 0,
      liveFixMadeChanges: false,
      fallbackToDeskdive: false,
      lastStatus: null,
      driversUsed: [],
      waitCount: 0,
    },
    liveVerifyMetrics: null,
    livePromoteSummary: null,
    deployEnabled: false,
    deployStatus: null,
    deployTarget: null,
    deployCommit: null,
    deployRollbackRef: null,
    deployGateApproved: false,
    deployGateApprovalFingerprint: null,
    deployNeedsHuman: null,
    deploySummary: null,
    deployCancelledByBtw: false,
    finalizeSoftResetDone: false,
    steps: {},
    calls: [],
    error: null,
    errorHistory: [],
  };
}

export function getRunLockPath(cwd) {
  return path.join(getAiDir(cwd), 'run.lock');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const heldRunLockNonces = new Map();

/**
 * Acquire a per-workspace run lock so two Super-Orch processes cannot mutate the same worktree concurrently.
 * Uses exclusive creation (`wx`) and atomic stale-lock rename so dead PID locks are safely taken over.
 */
export function acquireRunLock(cwd, { mode = null, liveTestsDir = DEFAULT_LIVE_TESTS_DIR } = {}) {
  ensureAiDir(cwd, { liveTestsDir });
  const lockPath = getRunLockPath(cwd);
  const nonce = crypto.randomBytes(8).toString('hex');
  const record = { pid: process.pid, nonce, mode: mode || null, startedAt: new Date().toISOString() };
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  let stale = null;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      heldRunLockNonces.set(lockPath, nonce);
      return { lockPath, stale: stale ? { pid: stale.pid, startedAt: stale.startedAt } : null };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      info = null;
    }
    if (info && Number.isInteger(info.pid) && info.pid !== process.pid && isPidAlive(info.pid)) {
      const err = new Error(
        `Another Super-Orch run is already active in this workspace (pid ${info.pid}${info.mode ? `, mode ${info.mode}` : ''}). Wait for it to finish, or remove ${path.relative(cwd, lockPath) || `${getRuntimeDirRel(cwd)}/run.lock`} if it is stale.`,
      );
      err.code = 'ERUNLOCKED';
      throw err;
    }
    if (info && info.pid === process.pid) {
      // Same-process re-acquire (sequential tests / single-process takeover).
      fs.writeFileSync(lockPath, payload, 'utf8');
      heldRunLockNonces.set(lockPath, nonce);
      return { lockPath, stale: null };
    }

    // Dead PID or unreadable/corrupt lock: atomically rename before unlinking so we cannot delete a fresh lock.
    const claimPath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(lockPath, claimPath);
    } catch (renameErr) {
      if (renameErr?.code === 'ENOENT') continue;
      const err = new Error(
        `Failed to reclaim stale lock ${path.relative(cwd, lockPath) || `${getRuntimeDirRel(cwd)}/run.lock`}: ${renameErr.message}`,
      );
      err.code = 'ERUNLOCKED';
      throw err;
    }
    try {
      const claimed = JSON.parse(fs.readFileSync(claimPath, 'utf8').replace(/^\uFEFF/, ''));
      if (claimed && Number.isInteger(claimed.pid) && claimed.pid !== process.pid && isPidAlive(claimed.pid)) {
        // Restore live owner's lock if it raced between read and rename.
        try {
          fs.renameSync(claimPath, lockPath);
        } catch {
          // ignore restore conflict
        }
        const err = new Error(
          `Another Super-Orch run is already active in this workspace (pid ${claimed.pid}${claimed.mode ? `, mode ${claimed.mode}` : ''}). Wait for it to finish, or remove ${path.relative(cwd, lockPath) || `${getRuntimeDirRel(cwd)}/run.lock`} if it is stale.`,
        );
        err.code = 'ERUNLOCKED';
        throw err;
      }
      if (claimed) stale = claimed;
    } catch (readErr) {
      if (readErr?.code === 'ERUNLOCKED') throw readErr;
    } finally {
      try {
        if (fs.existsSync(claimPath)) fs.unlinkSync(claimPath);
      } catch {
        // ignore stale claim cleanup failure
      }
    }
  }

  const err = new Error(
    `Could not acquire run lock ${path.relative(cwd, lockPath) || `${getRuntimeDirRel(cwd)}/run.lock`} after contention retries.`,
  );
  err.code = 'ERUNLOCKED';
  throw err;
}

export function releaseRunLock(cwd) {
  const lockPath = getRunLockPath(cwd);
  const ownedNonce = heldRunLockNonces.get(lockPath);
  try {
    if (!fs.existsSync(lockPath)) {
      heldRunLockNonces.delete(lockPath);
      return false;
    }
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
    if (info?.pid && info.pid !== process.pid) return false;
    if (ownedNonce && info?.nonce && info.nonce !== ownedNonce) return false;
    fs.unlinkSync(lockPath);
    heldRunLockNonces.delete(lockPath);
    return true;
  } catch {
    return false;
  }
}

export function loadState(cwd) {
  const statePath = getStatePath(cwd);
  if (!fs.existsSync(statePath)) return null;
  const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

export function saveState(cwd, state) {
  ensureAiDir(cwd, { liveTestsDir: state?.config?.liveTestsDir || DEFAULT_LIVE_TESTS_DIR });
  state.updatedAt = new Date().toISOString();
  const statePath = getStatePath(cwd);
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tmpPath, statePath);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) break;
      try {
        const view = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(view, 0, 0, 10 * (attempt + 1));
      } catch {
        // best-effort backoff
      }
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore temp cleanup
  }
  throw lastErr;
}

export function recordStepResult(state, stepName, info = {}) {
  if (!state.completedSteps.includes(stepName)) {
    state.completedSteps.push(stepName);
  }
  state.steps[stepName] = {
    finishedAt: new Date().toISOString(),
    ...info,
  };
}

export function formatLocalTime(input = new Date(), { withOffset = false } = {}) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return String(input || '');
  const pad = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (!withOffset) return base;
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);
  return `${base} (${sign}${offH}:${offM})`;
}

export function rotateRunLog(cwd, { liveTestsDir = DEFAULT_LIVE_TESTS_DIR } = {}) {
  const aiDir = getAiDir(cwd);
  const logFile = getLogPath(cwd);
  if (!fs.existsSync(logFile)) return { rotated: false, prevPath: null };
  try {
    const stat = fs.statSync(logFile);
    if (!stat.isFile() || stat.size === 0) return { rotated: false, prevPath: null };
    ensureAiDir(cwd, { liveTestsDir });
    const prevPath = path.join(aiDir, 'run.log.prev');
    if (fs.existsSync(prevPath)) {
      try {
        fs.unlinkSync(prevPath);
      } catch {
        // ignore stale prev cleanup errors
      }
    }
    fs.renameSync(logFile, prevPath);
    return { rotated: true, prevPath, previousBytes: stat.size };
  } catch {
    return { rotated: false, prevPath: null };
  }
}

export function createLogger(cwd, { silent = false, liveTestsDir = DEFAULT_LIVE_TESTS_DIR } = {}) {
  ensureAiDir(cwd, { liveTestsDir });
  const logFile = getLogPath(cwd);

  const writeLine = (level, msg) => {
    const ts = formatLocalTime(new Date());
    const plain = `[${ts}] [${level}] ${msg}`;
    try {
      fs.appendFileSync(logFile, `${plain}\n`, 'utf8');
    } catch {
      // ignore log write errors
    }
    if (!silent) {
      const color =
        level === 'STEP'
          ? '\x1b[36m'
          : level === 'OK'
            ? '\x1b[32m'
            : level === 'WARN'
              ? '\x1b[33m'
              : level === 'ERR'
                ? '\x1b[31m'
                : '\x1b[90m';
      process.stdout.write(`${color}${plain}\x1b[0m\n`);
    }
  };

  return {
    silent: Boolean(silent),
    step: (msg) => writeLine('STEP', msg),
    info: (msg) => writeLine('INFO', msg),
    ok: (msg) => writeLine('OK', msg),
    warn: (msg) => writeLine('WARN', msg),
    err: (msg) => writeLine('ERR', msg),
    bell: () => {
      if (silent) return false;
      try {
        process.stdout.write('\x07');
        return true;
      } catch {
        return false;
      }
    },
    raw: (chunk) => {
      try {
        fs.appendFileSync(logFile, chunk, 'utf8');
      } catch {
        // ignore
      }
    },
    block: (text) => {
      const rendered = String(text ?? '').replace(/\r?\n$/, '');
      try {
        fs.appendFileSync(logFile, `${rendered}\n`, 'utf8');
      } catch {
        // ignore
      }
      if (!silent) {
        process.stdout.write(`${rendered}\n`);
      }
    },
  };
}
