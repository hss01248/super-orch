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
const INTROSPECT_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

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

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
  return filePath;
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
    if (!Number.isInteger(n) || n < 100) {
      throw new Error(`Invalid introspectTimeoutMs "${value}": expected integer >= 100`);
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

export function readUserConfig(opts = {}) {
  const filePath = getUserConfigPath(opts);
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return filterUserConfig(parsed);
  } catch {
    return {};
  }
}

export function writeUserConfig(config, opts = {}) {
  const filtered = filterUserConfig(config);
  for (const key of Object.keys(filtered)) {
    filtered[key] = validateUserConfigValue(key, filtered[key]);
  }
  const filePath = getUserConfigPath(opts);
  atomicWriteJson(filePath, filtered);
  return filtered;
}

export function setUserConfigValue(key, value, opts = {}) {
  if (!USER_CONFIG_WHITELIST.includes(key)) {
    throw new Error(
      `Unknown user config key "${key}". Allowed: ${USER_CONFIG_WHITELIST.join(', ')}`,
    );
  }
  const current = readUserConfig(opts);
  current[key] = validateUserConfigValue(key, value);
  return writeUserConfig(current, opts);
}

export function unsetUserConfigValue(key, opts = {}) {
  if (!USER_CONFIG_WHITELIST.includes(key)) {
    throw new Error(
      `Unknown user config key "${key}". Allowed: ${USER_CONFIG_WHITELIST.join(', ')}`,
    );
  }
  const current = readUserConfig(opts);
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
