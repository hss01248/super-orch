import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function getAiDir(cwd) {
  return path.join(cwd, '.ai');
}

export function getStatePath(cwd) {
  return path.join(getAiDir(cwd), 'state.json');
}

export function getLogPath(cwd) {
  return path.join(getAiDir(cwd), 'run.log');
}

export function ensureAiDir(cwd) {
  const aiDir = getAiDir(cwd);
  fs.mkdirSync(aiDir, { recursive: true });
  ensureGitInfoExclude(cwd);
  return aiDir;
}

/**
 * Add .ai/ to the repo's local .git/info/exclude (supports worktrees via git rev-parse --git-common-dir)
 * so workflow artifacts never pollute `git status` or the project's tracked `.gitignore`.
 */
export function ensureGitInfoExclude(cwd) {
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
    if (!lines.includes('.ai/') && !lines.includes('.ai')) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}.ai/\n`, 'utf8');
    }
  } catch {
    // Not a git repo or git unavailable; ignore safely.
  }
}

export function createInitialState(
  config,
  { task = '', mode = 'from-plan', baseCommit = null, startedDirty = false } = {},
) {
  const now = new Date().toISOString();
  return {
    version: 1,
    status: 'running',
    mode,
    task,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    baseCommit,
    startedDirty,
    checkpoints: {
      cp0: null,
      cp1: null,
      cp2: null,
      cp3: null,
      cp4: null,
    },
    config: {
      neoModel: config.neoModel,
      neoEffort: config.neoEffort ?? null,
      coderModel: config.coderModel,
      coderEffort: config.coderEffort ?? null,
      maxRefineRounds: config.maxRefineRounds,
      maxVerifyRetries: config.maxVerifyRetries,
      maxReplans: config.maxReplans,
      maxAuditRounds: config.maxAuditRounds ?? 2,
      strictAudit: Boolean(config.strictAudit),
      keepWip: config.keepWip,
    },
    completedSteps: [],
    currentStep: null,
    refineLocked: false,
    refineUnresolvedWarning: null,
    refineNeedsHuman: null,
    replanCount: 0,
    replans: [],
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
    },
    steps: {},
    calls: [],
    error: null,
  };
}

export function loadState(cwd) {
  const statePath = getStatePath(cwd);
  if (!fs.existsSync(statePath)) return null;
  const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

export function saveState(cwd, state) {
  ensureAiDir(cwd);
  state.updatedAt = new Date().toISOString();
  const statePath = getStatePath(cwd);
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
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

export function createLogger(cwd, { silent = false } = {}) {
  ensureAiDir(cwd);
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
    step: (msg) => writeLine('STEP', msg),
    info: (msg) => writeLine('INFO', msg),
    ok: (msg) => writeLine('OK', msg),
    warn: (msg) => writeLine('WARN', msg),
    err: (msg) => writeLine('ERR', msg),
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
