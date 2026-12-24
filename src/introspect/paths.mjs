import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const USER_CONFIG_WHITELIST = Object.freeze([
  'introspect',
  'introspectEffort',
  'introspectTimeoutMs',
  'introspectRepoUrl',
]);

const INTROSPECT_MODES = Object.freeze(['local', 'auto', 'always', 'off']);
const INTROSPECT_EFFORTS = Object.freeze(['low', 'high', 'max']);
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export const DEFAULT_INTROSPECT_REPO_URL = 'https://github.com/hss01248/super-orch';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Resolve the user-level Super-Orch home directory (`~/.super-orch`).
 * Explicit `opts.homeDir` > `SUPER_ORCH_HOME` env > `~/.super-orch`.
 */
export function resolveSuperOrchHome(opts = {}) {
  const raw =
    opts?.homeDir || process.env.SUPER_ORCH_HOME || path.join(os.homedir(), '.super-orch');
  return path.resolve(String(raw));
}

export function getUserConfigPath(opts = {}) {
  return path.join(resolveSuperOrchHome(opts), 'config.json');
}

export function getTelemetryLedgerPath(opts = {}) {
  return path.join(resolveSuperOrchHome(opts), 'telemetry', 'runs.jsonl');
}

export function getIntrospectJobsDir(opts = {}) {
  return path.join(resolveSuperOrchHome(opts), 'introspect', 'jobs');
}

export function getIntrospectReportsDir(opts = {}) {
  return path.join(resolveSuperOrchHome(opts), 'introspect', 'reports');
}

export function getProposalsPath(opts = {}) {
  return path.join(resolveSuperOrchHome(opts), 'proposals', 'proposals.json');
}

function sleepSync(ms) {
  const duration = Math.max(0, Math.trunc(ms));
  if (duration <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, duration);
  } catch {
    const end = Date.now() + duration;
    while (Date.now() < end) {
      // busy-wait fallback when Atomics.wait is unavailable
    }
  }
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return filePath;
    } catch (err) {
      lastErr = err;
      if (!RENAME_RETRY_CODES.has(err?.code)) break;
      sleepSync(10 * (attempt + 1));
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore temp cleanup failure
  }
  throw lastErr;
}

/**
 * Convert an untrusted runId / job label into a single safe path segment.
 * Preserves ordinary IDs unchanged while rejecting '.'/'..', separators,
 * Windows reserved names, control chars and trailing dots/spaces.
 */
export function sanitizeJobId(raw, fallback = 'legacy-job') {
  let id = String(raw ?? '').trim();
  id = id.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  if (id.length > 120) id = id.slice(0, 120);
  id = id.replace(/^\.+/, '_').replace(/[. ]+$/g, '_');
  if (!id) id = String(fallback || 'legacy-job');
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)) id = `_${id}`;
  return id;
}

export function buildIntrospectJobId(runId, deltaCycle = 0) {
  const base = sanitizeJobId(runId, `legacy-${Date.now()}`);
  const cycle = Number(deltaCycle || 0);
  return Number.isFinite(cycle) && cycle > 0 ? `${base}__d${Math.trunc(cycle)}` : base;
}

export function atomicWriteJson(filePath, value) {
  return atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function validateUserConfigValue(key, value) {
  if (key === 'introspect') {
    const cleaned = String(value ?? '').trim().toLowerCase();
    if (!INTROSPECT_MODES.includes(cleaned)) {
      throw new Error(
        `Invalid introspect mode "${value}". Allowed: ${INTROSPECT_MODES.join(', ')}`,
      );
    }
    return cleaned;
  }
  if (key === 'introspectEffort') {
    const cleaned = String(value ?? '').trim().toLowerCase();
    if (!INTROSPECT_EFFORTS.includes(cleaned)) {
      throw new Error(
        `Invalid introspectEffort "${value}". Allowed: ${INTROSPECT_EFFORTS.join(', ')}`,
      );
    }
    return cleaned;
  }
  if (key === 'introspectTimeoutMs') {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 100 || n > 3_600_000) {
      throw new Error(`Invalid introspectTimeoutMs "${value}": expected integer between 100 and 3600000`);
    }
    return n;
  }
  if (key === 'introspectRepoUrl') {
    const cleaned = String(value ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(cleaned)) {
      throw new Error(`Invalid introspectRepoUrl "${value}": expected http(s):// URL`);
    }
    return cleaned;
  }
  return value;
}

function filterUserConfig(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of USER_CONFIG_WHITELIST) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  return out;
}

function readUserConfigRawStrict(opts = {}) {
  const filePath = getUserConfigPath(opts);
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object at top level');
  }
  return parsed;
}

function readUserConfigStrict(opts = {}) {
  return filterUserConfig(readUserConfigRawStrict(opts));
}

export function readUserConfig(opts = {}) {
  try {
    return readUserConfigStrict(opts);
  } catch {
    return {};
  }
}

function readUserConfigForUpdate(opts = {}) {
  const filePath = getUserConfigPath(opts);
  if (!fs.existsSync(filePath)) return {};
  try {
    return readUserConfigRawStrict(opts);
  } catch (err) {
    try {
      fs.copyFileSync(
        filePath,
        `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`,
      );
    } catch {
      // best-effort backup; never silently overwrite a corrupt config
    }
    throw new Error(
      `User config is not valid JSON and will not be overwritten (${filePath}): ${err?.message || err}`,
    );
  }
}

function assertExistingConfigWritable(opts = {}) {
  readUserConfigForUpdate(opts);
}

export function writeUserConfig(config, opts = {}) {
  assertExistingConfigWritable(opts);
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('User config must be a JSON object');
  }
  const next = { ...config };
  for (const key of USER_CONFIG_WHITELIST) {
    if (Object.prototype.hasOwnProperty.call(next, key) && next[key] !== undefined) {
      next[key] = validateUserConfigValue(key, next[key]);
    }
  }
  const filePath = getUserConfigPath(opts);
  atomicWriteJson(filePath, next);
  return filterUserConfig(next);
}

export function setUserConfigValue(key, value, opts = {}) {
  if (!USER_CONFIG_WHITELIST.includes(key)) {
    throw new Error(
      `Unknown user config key "${key}". Allowed: ${USER_CONFIG_WHITELIST.join(', ')}`,
    );
  }
  const current = readUserConfigForUpdate(opts);
  current[key] = validateUserConfigValue(key, value);
  return writeUserConfig(current, opts);
}

export function unsetUserConfigValue(key, opts = {}) {
  if (!USER_CONFIG_WHITELIST.includes(key)) {
    throw new Error(
      `Unknown user config key "${key}". Allowed: ${USER_CONFIG_WHITELIST.join(', ')}`,
    );
  }
  const current = readUserConfigForUpdate(opts);
  delete current[key];
  return writeUserConfig(current, opts);
}

let cachedBuildInfo = null;

/**
 * Detect the Super-Orch workflow package version and short git commit.
 * Cached for the process lifetime; safe `null` fallbacks when installed from a tarball.
 */
export function getWorkflowBuildInfo() {
  if (cachedBuildInfo) return { ...cachedBuildInfo };
  let workflowVersion = null;
  let workflowCommit = null;
  try {
    const pkgRaw = fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw.replace(/^\uFEFF/, ''));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      workflowVersion = pkg.version.trim();
    }
  } catch {
    workflowVersion = null;
  }
  try {
    // Only trust git when the package itself carries a `.git` entry; otherwise an npm-installed
    // package inside a business repo would incorrectly report the business repo's HEAD commit.
    if (fs.existsSync(path.join(PACKAGE_ROOT, '.git'))) {
      const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: PACKAGE_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out) workflowCommit = out;
    }
  } catch {
    workflowCommit = null;
  }
  cachedBuildInfo = { workflowVersion, workflowCommit };
  return { ...cachedBuildInfo };
}

export function resetWorkflowBuildInfoCache() {
  cachedBuildInfo = null;
}
