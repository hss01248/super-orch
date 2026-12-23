import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DEFAULT_LIVE_TESTS_DIR = '.live-tests';
export const DEFAULT_LIVE_FIXTURE_MAX_BYTES = 1024 * 1024;
export const LIVE_SUITE_TIERS = ['smoke', 'core', 'branch', 'regression'];
export const LIVE_TIER_LABELS = {
  smoke: 'L0 Smoke',
  core: 'L1 Core',
  branch: 'L2 Branch',
  regression: 'L3 Regression',
};
export const LIVE_FIXTURE_ALLOWED_EXTS = new Set([
  '.json',
  '.txt',
  '.csv',
  '.md',
  '.xml',
  '.yaml',
  '.yml',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);
const LIVE_FIXTURE_BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.7z',
  '.rar',
]);
const RESERVED_LIVE_TESTS_TOP_SEGMENTS = new Set(['.ai', '.git']);
const LIVE_VERIFY_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;

export function toPosixPath(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

function normalizeRepoRelInput(raw) {
  let s = String(raw ?? '').trim();
  if (
    (s.startsWith('`') && s.endsWith('`')) ||
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  s = toPosixPath(s);
  while (s.startsWith('./')) s = s.slice(2);
  return s.replace(/\/+/g, '/');
}

/**
 * Validate the project-level `.live-tests/` directory configuration.
 * Only repo-relative paths outside harness-reserved directories are allowed.
 */
function invalidLiveTestsDirResult(invalidReason) {
  return {
    valid: false,
    ok: false,
    invalid: true,
    relPath: null,
    absPath: null,
    invalidReason,
    reason: invalidReason,
  };
}

export function validateLiveTestsDir(cwd, rawDir) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const rawStr = rawDir === undefined || rawDir === null ? DEFAULT_LIVE_TESTS_DIR : String(rawDir);
  if (rawStr.includes('\0')) {
    return invalidLiveTestsDirResult('path contains NUL byte');
  }
  const trimmed = rawStr.trim();
  if (!trimmed) {
    return invalidLiveTestsDirResult('path is empty');
  }
  if (/[\\/]$/.test(trimmed)) {
    return invalidLiveTestsDirResult('path must not end with a trailing separator');
  }
  const normalized = normalizeRepoRelInput(trimmed);
  if (!normalized) {
    return invalidLiveTestsDirResult('path is empty');
  }
  if (normalized.split('/').includes('..')) {
    return invalidLiveTestsDirResult('path escapes repository root');
  }
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    path.isAbsolute(normalized) ||
    /^\/\//.test(normalized)
  ) {
    return invalidLiveTestsDirResult(
      'path must be repository-relative (absolute paths/drive letters are forbidden)',
    );
  }
  const posixNorm = path.posix.normalize(normalized);
  if (posixNorm === '.' || posixNorm === '..' || posixNorm.startsWith('../') || posixNorm.split('/').includes('..')) {
    return invalidLiveTestsDirResult('path escapes repository root');
  }
  const segments = posixNorm.split('/').filter(Boolean);
  if (segments.length === 0) {
    return invalidLiveTestsDirResult('path is empty');
  }
  if (RESERVED_LIVE_TESTS_TOP_SEGMENTS.has(segments[0].toLowerCase())) {
    return invalidLiveTestsDirResult(`path is reserved for harness artifacts: ${posixNorm}`);
  }
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    return invalidLiveTestsDirResult('path contains invalid segment');
  }
  const absPath = path.resolve(resolvedCwd, posixNorm);
  const rel = path.relative(resolvedCwd, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return invalidLiveTestsDirResult('path escapes repository root');
  }
  return {
    valid: true,
    ok: true,
    invalid: false,
    relPath: rel.replace(/\\/g, '/'),
    absPath,
    invalidReason: null,
    reason: null,
  };
}

export function resolveMainWorktreeRoot(cwd, { execFileSyncFn } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const run = typeof execFileSyncFn === 'function' ? execFileSyncFn : execFileSync;
  try {
    const out = run('git', ['rev-parse', '--git-common-dir'], {
      cwd: resolvedCwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const commonDir = String(out || '').trim();
    if (!commonDir) return resolvedCwd;
    const resolvedCommon = path.isAbsolute(commonDir) ? path.resolve(commonDir) : path.resolve(resolvedCwd, commonDir);
    if (/\.git$/i.test(path.basename(resolvedCommon))) {
      return path.dirname(resolvedCommon);
    }
    return resolvedCommon || resolvedCwd;
  } catch {
    return resolvedCwd;
  }
}

export function isExcludedSecretValue(value) {
  const v = String(value || '').trim().replace(/^["'`]|["'`]$/g, '');
  if (!v) return true;
  if (/^\$|^%[A-Za-z_][A-Za-z0-9_]*%$|^<[^>]+>$/.test(v)) return true;
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*/.test(v)) return true;
  if (/^(?:env|environment|process\.env|os\.environ)[:./]/i.test(v)) return true;
  if (/^(?:your|example|sample|placeholder|redacted|token|tokens|credential|credentials|auth|authorization|header|secret|password|xxx+|\*+)/i.test(v)) {
    return true;
  }
  // Bare UPPER_SNAKE env variable names (e.g. DB_PASSWORD) are key references, not literals.
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v)) return true;
  if (/(?:环境变量|仅|请|禁止|严禁|不得|说明|示例|占位|脱敏)/.test(v)) return true;
  return false;
}

export function detectSecretWarnings(text, sourceLabel = 'Live Verification Plan') {
  const warnings = [];
  const scan = String(text || '').replace(/\*\*/g, '');
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(scan)) {
    warnings.push(`private key block detected in ${sourceLabel} (plaintext secrets are forbidden)`);
  }

  const bearerRe = /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi;
  for (const match of scan.matchAll(bearerRe)) {
    if (isExcludedSecretValue(match[1])) continue;
    warnings.push(`possible plaintext Bearer token detected in ${sourceLabel}`);
    break;
  }

  if (/\bsk-[A-Za-z0-9_-]{16,}\b/.test(scan)) {
    warnings.push(`possible plaintext API key (sk-...) detected in ${sourceLabel}`);
  }
  if (/\bghp_[A-Za-z0-9]{20,}\b/.test(scan)) {
    warnings.push(`possible plaintext GitHub token (ghp_...) detected in ${sourceLabel}`);
  }

  const passwordLineRe = /(?:^|[^A-Za-z0-9_])(?:password|passwd|pwd|密码|口令)\s*[:：=]\s*(.+)$/i;
  for (const rawLine of scan.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(passwordLineRe);
    if (!match) continue;
    const fullValue = match[1].trim();
    if (
      /\$\{?[A-Za-z_][A-Za-z0-9_]*/.test(fullValue) ||
      /(?:环境变量|environment variable|env var|from env|process\.env|os\.environ|仅引用|只引用)/i.test(fullValue)
    ) {
      continue;
    }
    const value = fullValue.split(/[\s,;，；]+/)[0].replace(/^["'`]|["'`.,;，；)]+$/g, '');
    if (isExcludedSecretValue(value)) continue;
    warnings.push(`possible plaintext password detected in ${sourceLabel}`);
  }

  return [...new Set(warnings)];
}

function normalizeDataModeValue(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw)
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  const token = cleaned.split(/[\s,，;；:：/|]+/)[0].trim();
  if (!token || ['none', 'n/a', 'na', '无'].includes(token)) return null;
  if (token === 'readonly' || token === 'read-only' || token === 'read_only') return 'readonly';
  if (token === 'isolated-write' || token === 'isolated_write' || token === 'isolatedwrite' || token === 'write') {
    return 'isolated-write';
  }
  if (token === 'destructive') return 'destructive';
  return token;
}

function normalizeTierValue(raw) {
  if (raw === undefined || raw === null) return null;
  const token = String(raw).replace(/`/g, '').replace(/\*\*/g, '').trim().toLowerCase();
  if (!token) return null;
  if (['l0', 'smoke', 'l0-smoke', 'l0_smoke'].includes(token)) return 'smoke';
  if (['l1', 'core', 'l1-core', 'l1_core', 'core-flows'].includes(token)) return 'core';
  if (['l2', 'branch', 'l2-branch', 'l2_branch', 'branches'].includes(token)) return 'branch';
  if (['l3', 'regression', 'l3-regression', 'l3_regression', 'regressions'].includes(token)) return 'regression';
  return token;
}

function normalizePromoteValue(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw)
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  const [headPart, ...rest] = cleaned.split(/[:：]/);
  const head = headPart.trim();
  const tail = rest.join(':').trim();
  if (head === 'none' || head === 'no' || head === 'skip' || head === '无') return 'none';
  if (head === 'core' || head === 'l1' || head === 'l1-core') return 'core';
  if (head === 'branch' || head === 'l2') {
    const mod = tail.split(/\s+/)[0].trim();
    return mod ? `branch:${mod}` : 'branch';
  }
  if (head === 'regression' || head === 'regressions' || head === 'l3') {
    const mod = tail.split(/\s+/)[0].trim();
    return mod ? `regression:${mod}` : 'regression';
  }
  const alt = cleaned.match(/^(branch|regression)\s*[:：\/-]?\s+(.+)$/);
  if (alt) {
    const mod = alt[2].trim().split(/\s+/)[0];
    return mod ? `${alt[1]}:${mod}` : alt[1];
  }
  return cleaned;
}

function parseCaseListTokens(rawValue) {
  let text = String(rawValue ?? '')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const out = [];
  for (const part of text.split(/[,，;；\s]+/)) {
    const token = part.trim().replace(/^["'\[]+|["'\]]+$/g, '');
    if (!token) continue;
    if (/^(?:none|n\/a|na|无|skip)$/i.test(token)) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

export function parseCasesFromText(text) {
  const cases = [];
  const lines = String(text || '').split(/\r?\n/);
  let current = null;
  let rawLines = [];
  let fence = null;
  const caseStartRe =
    /^\s*(?:[-*+]\s+)?(?:#{1,6}\s+)?(?:\*\*)?E2E-([A-Za-z0-9_-]+)(?:\*\*)?\s*(?:[:：–—-]\s*)?(.*)$/i;
  const stepsRe = /\bsteps?\b|步骤/i;
  const assertRe = /(?:assert(?:ion)?|expected(?:\s+result)?|断言|期望)\*{0,2}\s*[:：]/i;
  const surfaceRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?surface(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const driverRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?drivers?(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const accountRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?account(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const fixturesRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?fixtures?(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const dataModeRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?data[\s_-]*mode(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const promoteRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?promote(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const tierRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?tier(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const teardownRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?teardown(?:\*\*)?\s*[:：]\s*(.*)$/i;

  const finalize = () => {
    if (!current) return;
    current.valid = Boolean(current.hasSteps && current.hasAssert);
    current.rawText = rawLines.join('\n').trimEnd();
    current.raw = current.rawText;
    cases.push(current);
    current = null;
    rawLines = [];
  };

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = { ch: marker[0], len: marker.length };
      else if (fence.ch === marker[0] && marker.length >= fence.len && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(rawLine)) {
        fence = null;
      }
      if (current) rawLines.push(rawLine);
      continue;
    }
    if (fence) {
      if (current) rawLines.push(rawLine);
      continue;
    }
    const line = rawLine.trim();
    if (!line) {
      if (current) rawLines.push(rawLine);
      continue;
    }
    if (/^##\s+/.test(line) && !/^##\s+E2E-/i.test(line)) {
      finalize();
      continue;
    }
    const start = rawLine.match(caseStartRe);
    if (start) {
      finalize();
      current = {
        id: `E2E-${start[1]}`,
        title: (start[2] || '').trim(),
        hasSteps: stepsRe.test(line),
        hasAssert: assertRe.test(line),
        hasSurface: false,
        surface: null,
        driver: null,
        drivers: [],
        account: null,
        fixtures: [],
        dataMode: null,
        promote: null,
        tier: null,
        tierLabel: null,
        teardown: null,
        hasTeardown: false,
        valid: false,
        rawText: '',
        raw: '',
      };
      rawLines = [rawLine];
      continue;
    }
    if (!current) continue;
    rawLines.push(rawLine);
    const surfaceMatch = rawLine.match(surfaceRe);
    if (surfaceMatch) {
      const rawSurface = String(surfaceMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .trim();
      const surface = rawSurface.split(/[\s,，;；/|]+/)[0].trim().toLowerCase();
      current.surface = surface || null;
      current.hasSurface = Boolean(surface);
      continue;
    }
    const driverMatch = rawLine.match(driverRe);
    if (driverMatch) {
      const rawDriver = String(driverMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .replace(/\([^)]*\)/g, ' ')
        .trim();
      const tokens = [...new Set(parseCaseListTokens(rawDriver).map((t) => t.toLowerCase()))];
      current.drivers = tokens;
      current.driver = tokens.length > 1 ? tokens.join(', ') : tokens[0] || null;
      continue;
    }
    const accountMatch = rawLine.match(accountRe);
    if (accountMatch) {
      const rawAccount = String(accountMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .replace(/^["']|["']$/g, '')
        .trim();
      const token = rawAccount.split(/\s+(?:—|–|--|-)\s+|[\s,，;；]+/)[0].replace(/^["']|["']$/g, '');
      current.account = token || null;
      continue;
    }
    const fixturesMatch = rawLine.match(fixturesRe);
    if (fixturesMatch) {
      current.fixtures = parseCaseListTokens(fixturesMatch[1]);
      continue;
    }
    const dataModeMatch = rawLine.match(dataModeRe);
    if (dataModeMatch) {
      current.dataMode = normalizeDataModeValue(dataModeMatch[1]);
      continue;
    }
    const promoteMatch = rawLine.match(promoteRe);
    if (promoteMatch) {
      current.promote = normalizePromoteValue(promoteMatch[1]);
      continue;
    }
    const tierMatch = rawLine.match(tierRe);
    if (tierMatch) {
      current.tier = normalizeTierValue(tierMatch[1]);
      current.tierLabel = String(tierMatch[1] || '').replace(/[`*]/g, '').trim();
      continue;
    }
    const teardownMatch = rawLine.match(teardownRe);
    if (teardownMatch) {
      const cleaned = String(teardownMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .trim();
      current.teardown = cleaned;
      current.hasTeardown = Boolean(cleaned);
      continue;
    }
    if (stepsRe.test(line)) current.hasSteps = true;
    if (assertRe.test(line)) current.hasAssert = true;
  }
  finalize();
  return cases;
}

function unquoteScalar(value) {
  let s = String(value ?? '').trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('`') && s.endsWith('`')) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseInlineFrontmatterList(value) {
  let text = String(value ?? '').trim();
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  text = text.slice(1, -1).trim();
  if (!text) return [];
  const out = [];
  for (const part of text.split(',')) {
    const token = unquoteScalar(part);
    if (!token) continue;
    if (/^(?:none|n\/a|na|无)$/i.test(token)) continue;
    out.push(token);
  }
  return out;
}

/**
 * Zero-dependency lightweight YAML-style frontmatter parser for `.live-tests` suites.
 * Supports scalar key: value, inline lists `[a, b]` and multi-line `- item` lists.
 */
export function parseSuiteFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  const raw = {};
  let hasFrontmatter = false;
  let bodyStart = 0;
  if (lines.length > 0 && lines[0].trim() === '---') {
    let endIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') {
        endIdx = i;
        break;
      }
    }
    if (endIdx > 0) {
      hasFrontmatter = true;
      bodyStart = endIdx + 1;
      let currentKey = null;
      for (let i = 1; i < endIdx; i += 1) {
        const rawLine = lines[i];
        if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
        const listMatch = rawLine.match(/^\s*[-*+]\s+(.*)$/);
        if (listMatch && currentKey) {
          if (!Array.isArray(raw[currentKey])) raw[currentKey] = [];
          const item = unquoteScalar(listMatch[1]);
          if (item) raw[currentKey].push(item);
          continue;
        }
        const kv = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!kv) continue;
        const key = kv[1].trim();
        const rawVal = kv[2].trim();
        currentKey = key;
        if (!rawVal) {
          raw[key] = [];
          continue;
        }
        const inlineList = parseInlineFrontmatterList(rawVal);
        if (inlineList) {
          raw[key] = inlineList;
        } else if (/^(?:true|false)$/i.test(rawVal)) {
          raw[key] = /^true$/i.test(rawVal);
        } else {
          raw[key] = unquoteScalar(rawVal);
        }
      }
    }
  }
  const body = hasFrontmatter ? lines.slice(bodyStart).join('\n') : source;
  const toList = (value) => {
    if (Array.isArray(value)) return value.map((v) => unquoteScalar(v)).filter(Boolean);
    if (typeof value === 'string' && value.trim()) {
      return value
        .split(/[,，]+/)
        .map((v) => unquoteScalar(v))
        .filter(Boolean);
    }
    return [];
  };
  const paths = toList(raw.paths).map((p) => toPosixPath(p).replace(/^\.\/+/, ''));
  const surfaces = toList(raw.surfaces).map((s) => s.toLowerCase());
  const tags = toList(raw.tags);
  const requiresAccounts = toList(raw.requires_accounts ?? raw.requiresAccounts);
  const requiresFixtures = toList(raw.requires_fixtures ?? raw.requiresFixtures);
  const tier = normalizeTierValue(raw.tier);
  const moduleName = raw.module !== undefined ? String(unquoteScalar(raw.module)) : '';
  const defaultAccount = raw.default_account ?? raw.defaultAccount;
  const dataMode = normalizeDataModeValue(raw.data_mode ?? raw.dataMode);
  const normalized = {
    tier,
    module: moduleName,
    surfaces,
    paths,
    tags,
    default_account: defaultAccount ? unquoteScalar(defaultAccount) : null,
    data_mode: dataMode,
    requires_accounts: requiresAccounts,
    requires_fixtures: requiresFixtures,
  };
  return {
    hasFrontmatter,
    fields: raw,
    data: normalized,
    body,
    ...normalized,
  };
}

function escapeRegExpChar(ch) {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegExp(pattern) {
  const src = toPosixPath(pattern || '').trim().replace(/^\.\/+/, '');
  let out = '^';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '*') {
      let j = i;
      while (j < src.length && src[j] === '*') j += 1;
      const count = j - i;
      if (count >= 2) {
        if (src[j] === '/') {
          out += '(?:.*/)?';
          i = j;
        } else {
          out += '.*';
          i = j - 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExpChar(ch);
    }
  }
  out += '$';
  return new RegExp(out);
}

/**
 * Deterministic POSIX-normalized glob matcher supporting `*`, `**` and `?`.
 */
export function matchGlobPath(filePath, globPattern) {
  const file = toPosixPath(filePath).trim().replace(/^\.\/+/, '').replace(/\/+/g, '/');
  const pattern = toPosixPath(globPattern).trim().replace(/^\.\/+/, '').replace(/\/+/g, '/');
  if (!file || !pattern) return false;
  if (pattern === '**' || pattern === '**/*') return true;
  try {
    return globToRegExp(pattern).test(file);
  } catch {
    return false;
  }
}

function parseEnvText(rawText) {
  const env = {};
  const raw = String(rawText ?? '').replace(/^\uFEFF/, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/^export\s+/i, '').trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function readEnvFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return {};
    return parseEnvText(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

export function mergeLiveEnvLayers(...layers) {
  const out = {};
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue;
      if (out[key] === undefined || out[key] === null || String(out[key]).trim() === '') {
        out[key] = value;
      }
    }
  }
  return out;
}

function readJsonFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { exists: false, data: null, error: null };
    }
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return { exists: true, data: JSON.parse(raw), error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || String(err) };
  }
}

function normalizeAccountEnvKeys(rawEnvKeys) {
  const out = [];
  const seen = new Set();
  const add = (key, { secret = false, required = true, description = '' } = {}) => {
    const cleaned = String(key || '').trim();
    if (!cleaned || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleaned)) return;
    const upper = cleaned.toUpperCase();
    if (seen.has(upper)) return;
    seen.add(upper);
    out.push({ key: cleaned, secret: Boolean(secret), required: required !== false, description });
  };
  if (Array.isArray(rawEnvKeys)) {
    for (const item of rawEnvKeys) {
      if (typeof item === 'string') add(item);
      else if (item && typeof item === 'object') {
        add(item.key ?? item.name ?? item.env ?? item.envKey, {
          secret: item.secret,
          required: item.required !== false,
          description: item.description || '',
        });
      }
    }
    return out;
  }
  if (rawEnvKeys && typeof rawEnvKeys === 'object') {
    if (
      typeof rawEnvKeys.key === 'string' &&
      Object.keys(rawEnvKeys).some((k) => ['secret', 'required', 'description'].includes(k))
    ) {
      add(rawEnvKeys.key, {
        secret: rawEnvKeys.secret,
        required: rawEnvKeys.required !== false,
        description: rawEnvKeys.description || '',
      });
      return out;
    }
    for (const [mapKey, val] of Object.entries(rawEnvKeys)) {
      if (typeof val === 'string') {
        // Mapping form `{ role: ENV_KEY }` or `{ ENV_KEY: "description" }`.
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(val.trim())) {
          add(val, { description: '' });
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(mapKey)) {
          add(mapKey, { description: '' });
        }
      } else if (typeof val === 'boolean') {
        add(mapKey, { secret: val });
      } else if (val && typeof val === 'object') {
        add(val.key ?? val.env ?? val.name ?? mapKey, {
          secret: val.secret,
          required: val.required !== false,
          description: val.description || '',
        });
      } else if (val === null || val === undefined) {
        add(mapKey);
      }
    }
    return out;
  }
  return out;
}

function normalizeAccountRecord(raw, fallbackId = null) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.accountId ?? fallbackId ?? '').trim();
  if (!id) return null;
  const envKeys = normalizeAccountEnvKeys(raw.envKeys ?? raw.env_keys ?? raw.env ?? []);
  return {
    id,
    role: raw.role ? String(raw.role) : '',
    dataMode: normalizeDataModeValue(raw.dataMode ?? raw.data_mode) || 'readonly',
    surfaces: Array.isArray(raw.surfaces)
      ? raw.surfaces.map((s) => String(s).toLowerCase()).filter(Boolean)
      : raw.surfaces
        ? String(raw.surfaces).split(/[,，\s]+/).filter(Boolean)
        : [],
    envKeys,
    env_keys: envKeys,
    namespacePrefix: raw.namespacePrefix ?? raw.namespace_prefix ?? null,
    forbidden: Array.isArray(raw.forbidden) ? raw.forbidden.map(String) : [],
    raw,
  };
}

export function normalizeAccounts(rawAccounts) {
  const list = [];
  const add = (raw, key) => {
    const rec = normalizeAccountRecord(raw, key);
    if (!rec) return;
    if (!list.some((x) => x.id.toLowerCase() === rec.id.toLowerCase())) list.push(rec);
  };
  if (Array.isArray(rawAccounts)) {
    for (const item of rawAccounts) add(item);
  } else if (rawAccounts && typeof rawAccounts === 'object') {
    const source = Array.isArray(rawAccounts.accounts) ? rawAccounts.accounts : rawAccounts;
    if (Array.isArray(source)) {
      for (const item of source) add(item);
    } else {
      for (const [key, val] of Object.entries(source)) {
        if (key === 'version' || key === 'defaultAccount') continue;
        add(val, key);
      }
    }
  }
  const map = {};
  for (const acc of list) map[acc.id] = acc;
  return { list, map };
}

function defaultManifest() {
  return {
    version: 1,
    roots: {
      reference: { type: 'repo', path: 'fixtures/reference', readonly: true },
      repo_gen: { type: 'repo', path: 'fixtures/generated', readonly: false },
      local_big: { type: 'local', path: 'local/fixtures', readonly: false },
    },
    fixtures: [],
  };
}

function normalizeManifest(raw) {
  const base = defaultManifest();
  if (!raw || typeof raw !== 'object') return base;
  const manifest = { ...base, ...raw };
  manifest.version = Number.isFinite(Number(raw.version)) ? Number(raw.version) : base.version;
  const rawRoots = raw.roots && typeof raw.roots === 'object' && !Array.isArray(raw.roots) ? raw.roots : null;
  manifest.roots = rawRoots ? { ...base.roots, ...rawRoots } : { ...base.roots };
  manifest.fixtures = Array.isArray(raw.fixtures)
    ? raw.fixtures.filter((f) => f && typeof f === 'object').map((f) => ({ ...f }))
    : raw.fixtures && typeof raw.fixtures === 'object'
      ? Object.entries(raw.fixtures)
          .filter(([, f]) => f && typeof f === 'object')
          .map(([id, f]) => ({ id, ...f }))
      : [];
  return manifest;
}

function listMdFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function inferTierFromSuitePath(relPath) {
  const p = toPosixPath(relPath).toLowerCase();
  if (p.endsWith('/smoke.md') || p === 'suites/smoke.md') return 'smoke';
  if (p.endsWith('/core-flows.md') || p === 'suites/core-flows.md') return 'core';
  if (/(^|\/)branches\//.test(p)) return 'branch';
  if (/(^|\/)regressions\//.test(p)) return 'regression';
  return null;
}

function buildLiveAssetsContext(cwd, config = null) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? DEFAULT_LIVE_TESTS_DIR);
  const liveTestsDir = dirCheck.valid ? dirCheck.relPath : DEFAULT_LIVE_TESTS_DIR;
  const liveTestsDirAbs = path.resolve(resolvedCwd, liveTestsDir);
  const errors = [];
  const warnings = [];
  const exists = fs.existsSync(liveTestsDirAbs);

  const configJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'config.json'));
  if (configJson.error) errors.push(`Invalid ${liveTestsDir}/config.json: ${configJson.error}`);
  const liveConfig = configJson.data && typeof configJson.data === 'object' ? configJson.data : {};

  const accountsJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'accounts.json'));
  if (accountsJson.error) errors.push(`Invalid ${liveTestsDir}/accounts.json: ${accountsJson.error}`);
  const normalizedAccounts = normalizeAccounts(accountsJson.data || []);

  const manifestJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'fixtures', 'manifest.json'));
  if (manifestJson.error) errors.push(`Invalid ${liveTestsDir}/fixtures/manifest.json: ${manifestJson.error}`);
  const manifest = normalizeManifest(manifestJson.data || null);
  const manifestExists = manifestJson.exists;

  const suites = [];
  const suitesRoot = path.join(liveTestsDirAbs, 'suites');
  for (const absFile of listMdFilesRecursive(suitesRoot)) {
    const relPath = path.relative(resolvedCwd, absFile).replace(/\\/g, '/');
    let text = '';
    try {
      text = fs.readFileSync(absFile, 'utf8');
    } catch (err) {
      errors.push(`Unable to read suite ${relPath}: ${err?.message || err}`);
      continue;
    }
    const fm = parseSuiteFrontmatter(text);
    const tier = fm.tier || inferTierFromSuitePath(relPath) || 'branch';
    const mod = fm.module || '';
    const cases = parseCasesFromText(fm.body).map((c) => ({
      ...c,
      account: c.account || fm.default_account || null,
      dataMode: c.dataMode || fm.data_mode || null,
      tier: c.tier || tier,
      _source: `suite:${relPath}`,
      _suite: relPath,
      _suiteTier: tier,
    }));
    suites.push({
      relPath,
      absPath: absFile,
      tier,
      module: mod,
      surfaces: fm.surfaces || [],
      paths: fm.paths || [],
      tags: fm.tags || [],
      default_account: fm.default_account || null,
      defaultAccount: fm.default_account || null,
      data_mode: fm.data_mode || null,
      dataMode: fm.data_mode || null,
      requires_accounts: fm.requires_accounts || [],
      requiresAccounts: fm.requires_accounts || [],
      requires_fixtures: fm.requires_fixtures || [],
      requiresFixtures: fm.requires_fixtures || [],
      fields: fm.fields,
      hasFrontmatter: fm.hasFrontmatter,
      text,
      body: fm.body,
      cases,
      validCaseCount: cases.filter((c) => c.valid).length,
    });
  }

  return {
    cwd: resolvedCwd,
    liveTestsDir,
    liveTestsDirAbs,
    exists,
    config: liveConfig,
    liveConfig,
    manifest,
    manifestExists,
    accounts: normalizedAccounts.map,
    accountsById: normalizedAccounts.map,
    accountList: normalizedAccounts.list,
    suites,
    suitesByPath: Object.fromEntries(suites.map((s) => [s.relPath, s])),
    errors,
    warnings,
  };
}

/**
 * Load `.live-tests/` config/accounts/manifest and all suites (L0-L3) into a context.
 */
export function loadLiveAssetsContext(cwd, { config = null } = {}) {
  return buildLiveAssetsContext(cwd, config);
}

export function loadLayeredLiveInputSources(
  cwd,
  { config = null, processEnv = process.env, mainRepoRoot = null } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? DEFAULT_LIVE_TESTS_DIR);
  const liveTestsDir = dirCheck.valid ? dirCheck.relPath : DEFAULT_LIVE_TESTS_DIR;
  const mainRoot = path.resolve(resolvedCwd, mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd));
  const files = [];
  const addFile = (role, filePath) => {
    const abs = path.resolve(filePath);
    if (files.some((f) => f.absPath === abs)) return;
    const env = readEnvFileSafe(abs);
    files.push({
      role,
      relPath: path.relative(resolvedCwd, abs).replace(/\\/g, '/'),
      absPath: abs,
      exists: fs.existsSync(abs),
      env,
    });
  };
  addFile('ai-inputs', path.join(resolvedCwd, '.ai', 'live-inputs.local.env'));
  addFile('worktree-profile', path.join(resolvedCwd, liveTestsDir, 'local', 'profiles.local.env'));
  addFile('main-profile', path.join(mainRoot, liveTestsDir, 'local', 'profiles.local.env'));
  const fileEnv = mergeLiveEnvLayers(...files.map((f) => f.env));
  const env = mergeLiveEnvLayers(processEnv || {}, fileEnv);
  return {
    env,
    fileEnv,
    files,
    liveTestsDir,
    mainRepoRoot: mainRoot,
  };
}

/**
 * Merge 4 levels of local inputs (non-empty wins):
 * OS env > .ai/live-inputs.local.env > current worktree profile env > main repo profile env.
 */
export function loadLayeredLiveInputsEnv(cwd, { config = null, processEnv = process.env, mainRepoRoot = null } = {}) {
  return loadLayeredLiveInputSources(cwd, { config, processEnv, mainRepoRoot }).env;
}

function normalizeRootType(name, def) {
  if (def && typeof def === 'object' && def.type) return String(def.type).trim().toLowerCase();
  if (def && typeof def === 'object' && def.env) return 'external';
  if (def && typeof def === 'object' && typeof def.path === 'string' && path.isAbsolute(def.path)) return 'external';
  const lower = String(name || '').toLowerCase();
  if (lower === 'reference' || lower === 'repo_gen' || lower === 'generated') return 'repo';
  if (lower === 'local_big' || lower.includes('local')) return 'local';
  if (lower.includes('external')) return 'external';
  return 'repo';
}

function envVarNameForRoot(name, def) {
  if (def && typeof def === 'object' && typeof def.env === 'string' && def.env.trim()) return def.env.trim();
  const upper = String(name || '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return `LIVE_ASSET_ROOT_${upper || 'ROOT'}`;
}

function readPathMapFile(filePath) {
  const res = readJsonFileSafe(filePath);
  if (!res.exists || !res.data || typeof res.data !== 'object') return {};
  const source = res.data.roots && typeof res.data.roots === 'object' ? res.data.roots : res.data;
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    else if (value && typeof value === 'object' && typeof value.path === 'string' && value.path.trim()) {
      out[key] = value.path.trim();
    }
  }
  return out;
}

/**
 * Resolve manifest roots with the 4-level asset-root chain.
 * External roots are read-only unless manifest.json explicitly declares `readonly: false`.
 */
export function resolveLiveAssetRoots(
  cwd,
  { config = null, processEnv = process.env, layeredEnv = null, manifest = null, mainRepoRoot = null } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const assetsCtx = manifest ? null : buildLiveAssetsContext(resolvedCwd, config);
  const manifestObj = normalizeManifest(manifest || assetsCtx?.manifest || null);
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? DEFAULT_LIVE_TESTS_DIR);
  const liveTestsDir = dirCheck.valid ? dirCheck.relPath : DEFAULT_LIVE_TESTS_DIR;
  const liveTestsDirAbs = path.resolve(resolvedCwd, liveTestsDir);
  const mainRoot = path.resolve(resolvedCwd, mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd));
  const envObj = processEnv && typeof processEnv === 'object' ? processEnv : {};

  const flowJson = readJsonFileSafe(path.join(resolvedCwd, '.ai', 'flow.json'));
  const flowRoots =
    flowJson.data && typeof flowJson.data === 'object' && flowJson.data.liveAssetRoots && typeof flowJson.data.liveAssetRoots === 'object'
      ? flowJson.data.liveAssetRoots
      : {};
  const configRoots =
    config && config.liveAssetRoots && typeof config.liveAssetRoots === 'object' ? config.liveAssetRoots : {};
  const aiInputsEnv = readEnvFileSafe(path.join(resolvedCwd, '.ai', 'live-inputs.local.env'));
  const worktreePaths = readPathMapFile(path.join(resolvedCwd, liveTestsDir, 'local', 'paths.local.json'));
  const worktreeProfileEnv = readEnvFileSafe(path.join(resolvedCwd, liveTestsDir, 'local', 'profiles.local.env'));
  const mainPaths = readPathMapFile(path.join(mainRoot, liveTestsDir, 'local', 'paths.local.json'));
  const mainProfileEnv = readEnvFileSafe(path.join(mainRoot, liveTestsDir, 'local', 'profiles.local.env'));
  const layered = layeredEnv && typeof layeredEnv === 'object' ? layeredEnv : {};

  const roots = {};
  const missingAssetRoots = [];
  const errors = [];
  const configCliNames = Array.isArray(config?.liveAssetRootsCli)
    ? new Set(config.liveAssetRootsCli.map((n) => String(n)))
    : null;
  const rootDefs = manifestObj.roots && typeof manifestObj.roots === 'object' ? manifestObj.roots : {};
  for (const [name, rawDef] of Object.entries(rootDefs)) {
    const def = rawDef && typeof rawDef === 'object' ? rawDef : {};
    const type = normalizeRootType(name, def);
    const envName = envVarNameForRoot(name, def);
    if (type === 'external') {
      const flowVal = typeof flowRoots[name] === 'string' && flowRoots[name].trim() ? flowRoots[name].trim() : null;
      const configVal = typeof configRoots[name] === 'string' && configRoots[name].trim() ? configRoots[name].trim() : null;
      const isCliOverride = configCliNames
        ? configCliNames.has(name) && Boolean(configVal)
        : Boolean(configVal && configVal !== flowVal);
      const candidates = [
        isCliOverride ? { source: 'cli', value: configVal } : null,
        { source: 'env', value: envObj[envName] },
        flowVal ? { source: 'flow', value: flowVal } : null,
        configVal && !flowVal ? { source: 'flow', value: configVal } : null,
        { source: 'ai-inputs', value: aiInputsEnv[envName] },
        { source: 'worktree-paths', value: worktreePaths[name] },
        { source: 'worktree-profile', value: worktreeProfileEnv[envName] },
        { source: 'main-paths', value: mainPaths[name] },
        { source: 'main-profile', value: mainProfileEnv[envName] },
        { source: 'layered', value: layered[envName] },
      ].filter(Boolean);
      const chosen = candidates.find(
        (c) => c.value !== undefined && c.value !== null && String(c.value).trim() !== '' && !String(c.value).includes('\0'),
      );
      const readonly = def.readonly === false ? false : true;
      if (!chosen) {
        roots[name] = {
          name,
          type,
          env: envName,
          path: null,
          basePath: null,
          absPath: null,
          relPath: null,
          readonly,
          exists: false,
          missing: true,
          source: null,
          configured: null,
        };
        if (def.required !== false && def.optional !== true) missingAssetRoots.push(name);
        continue;
      }
      const configured = String(chosen.value).trim();
      const baseAbs = path.resolve(resolvedCwd, configured);
      let exists = false;
      try {
        exists = fs.existsSync(baseAbs) && fs.statSync(baseAbs).isDirectory();
      } catch {
        exists = false;
      }
      roots[name] = {
        name,
        type,
        env: envName,
        path: baseAbs,
        basePath: baseAbs,
        absPath: baseAbs,
        relPath: null,
        readonly,
        exists,
        missing: !exists,
        source: chosen.source,
        configured,
      };
      if (!exists && def.required !== false && def.optional !== true) missingAssetRoots.push(name);
    } else {
      const defaultPath =
        name === 'reference'
          ? 'fixtures/reference'
          : name === 'repo_gen' || name === 'generated'
            ? 'fixtures/generated'
            : name === 'local_big'
              ? 'local/fixtures'
              : type === 'local'
                ? 'local/fixtures'
                : 'fixtures/reference';
      const relRaw = def.path ? String(def.path) : defaultPath;
      const relNorm = toPosixPath(relRaw).trim().replace(/^\.\/+/, '');
      const unsafe =
        !relNorm ||
        relNorm.startsWith('/') ||
        /^[A-Za-z]:/.test(relNorm) ||
        relNorm.includes('\0') ||
        relNorm.split('/').includes('..');
      if (unsafe) {
        errors.push(`Invalid root path for "${name}" in fixtures/manifest.json`);
        roots[name] = {
          name,
          type,
          path: null,
          basePath: null,
          absPath: null,
          relPath: null,
          readonly: def.readonly !== false,
          exists: false,
          missing: true,
          source: 'manifest',
          configured: null,
        };
        missingAssetRoots.push(name);
        continue;
      }
      const baseAbs = path.resolve(liveTestsDirAbs, relNorm);
      const relToLive = path.relative(liveTestsDirAbs, baseAbs);
      if (relToLive.startsWith('..') || path.isAbsolute(relToLive)) {
        errors.push(`Root path for "${name}" escapes ${liveTestsDir}`);
        roots[name] = {
          name,
          type,
          path: null,
          basePath: null,
          absPath: null,
          relPath: null,
          readonly: def.readonly !== false,
          exists: false,
          missing: true,
          source: 'manifest',
          configured: null,
        };
        missingAssetRoots.push(name);
        continue;
      }
      const isReference = name === 'reference' || relNorm === 'fixtures/reference';
      // fixtures/reference is always AI read-only (golden samples); other roots follow the manifest.
      const readonly = isReference ? true : def.readonly !== undefined ? Boolean(def.readonly) : false;
      roots[name] = {
        name,
        type,
        path: baseAbs,
        basePath: baseAbs,
        absPath: baseAbs,
        relPath: relNorm,
        readonly,
        exists: fs.existsSync(baseAbs),
        missing: false,
        source: 'repo',
        configured: null,
      };
    }
  }

  const result = {
    ok: missingAssetRoots.length === 0 && errors.length === 0,
    roots,
    resolvedRoots: roots,
    missingAssetRoots: [...new Set(missingAssetRoots)],
    missing: [...new Set(missingAssetRoots)],
    errors,
    liveTestsDir,
    liveTestsDirAbs,
    mainRepoRoot: mainRoot,
  };
  for (const [name, entry] of Object.entries(roots)) {
    if (Object.prototype.hasOwnProperty.call(result, name)) continue;
    Object.defineProperty(result, name, { value: entry, enumerable: false, configurable: true });
  }
  return result;
}

function extractRootMap(resolvedRoots) {
  if (!resolvedRoots || typeof resolvedRoots !== 'object') return {};
  if (resolvedRoots.roots && typeof resolvedRoots.roots === 'object') return resolvedRoots.roots;
  if (resolvedRoots.resolvedRoots && typeof resolvedRoots.resolvedRoots === 'object') return resolvedRoots.resolvedRoots;
  return resolvedRoots;
}

/**
 * Resolve and validate a fixture registration (relative path must stay within its root;
 * optional sha256 is verified; absolute path is returned for env injection).
 */
export function resolveFixtureReference(
  fixtureId,
  { manifest = null, resolvedRoots = null, cwd = null, assetsCtx = null } = {},
) {
  const id = String(fixtureId ?? '').trim();
  const manifestObj = normalizeManifest(manifest || assetsCtx?.manifest || null);
  if (!id) {
    return { ok: false, id, fixtureId: id, reason: 'fixture_id_empty', error: 'fixture_id_empty' };
  }
  const fixture = manifestObj.fixtures.find((f) => String(f.id) === id) ||
    manifestObj.fixtures.find((f) => String(f.id).toLowerCase() === id.toLowerCase());
  if (!fixture) {
    return { ok: false, id, fixtureId: id, reason: 'fixture_not_registered', error: 'fixture_not_registered' };
  }
  const rootName = String(fixture.root || 'repo_gen');
  let rootMap = extractRootMap(resolvedRoots);
  if (Object.keys(rootMap).length === 0 && cwd) {
    try {
      rootMap = extractRootMap(
        resolveLiveAssetRoots(cwd, {
          manifest: manifestObj,
          processEnv: process.env,
        }),
      );
    } catch {
      rootMap = {};
    }
  }
  let rootEntry = rootMap[rootName] || null;
  if (typeof rootEntry === 'string') {
    rootEntry = { name: rootName, basePath: rootEntry, path: rootEntry, readonly: true, type: 'unknown' };
  }
  if (!rootEntry || !(rootEntry.basePath || rootEntry.path || rootEntry.absPath)) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      reason: 'root_not_resolved',
      error: 'root_not_resolved',
    };
  }
  const rawBasePath = rootEntry.basePath || rootEntry.path || rootEntry.absPath;
  const basePath = path.isAbsolute(String(rawBasePath))
    ? path.resolve(String(rawBasePath))
    : path.resolve(cwd || process.cwd(), String(rawBasePath));
  const rawRel = toPosixPath(fixture.path ?? '');
  if (
    !rawRel ||
    rawRel.startsWith('/') ||
    /^[A-Za-z]:/.test(rawRel) ||
    rawRel.includes('\0') ||
    rawRel.split('/').includes('..')
  ) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      reason: 'fixture_path_invalid',
      error: 'fixture_path_invalid',
    };
  }
  const absPath = path.resolve(basePath, rawRel);
  const relInside = path.relative(basePath, absPath);
  if (!relInside || relInside.startsWith('..') || path.isAbsolute(relInside)) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      reason: 'fixture_path_escape',
      error: 'fixture_path_escape',
      path: rawRel,
    };
  }
  let exists = false;
  let isFile = false;
  try {
    if (fs.existsSync(absPath)) {
      exists = true;
      isFile = fs.statSync(absPath).isFile();
    }
  } catch {
    exists = false;
  }
  if (!exists || !isFile) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      rootType: rootEntry.type || null,
      path: rawRel,
      absPath,
      exists: false,
      readonly: Boolean(rootEntry.readonly),
      reason: 'fixture_missing_file',
      error: 'fixture_missing_file',
    };
  }
  let actualSha = null;
  try {
    actualSha = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    actualSha = null;
  }
  const expectedSha = fixture.sha256 ? String(fixture.sha256).trim().toLowerCase() : null;
  if (expectedSha && actualSha && expectedSha !== actualSha) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      rootType: rootEntry.type || null,
      path: rawRel,
      absPath,
      exists: true,
      readonly: Boolean(rootEntry.readonly),
      sha256: actualSha,
      expectedSha256: expectedSha,
      reason: 'fixture_sha256_mismatch',
      error: 'fixture_sha256_mismatch',
    };
  }
  return {
    ok: true,
    valid: true,
    id: String(fixture.id),
    fixtureId: String(fixture.id),
    root: rootName,
    rootType: rootEntry.type || null,
    type: rootEntry.type || null,
    path: rawRel,
    absPath,
    resolvedPath: absPath,
    exists: true,
    readonly: Boolean(rootEntry.readonly),
    sha256: actualSha,
    sha256Verified: Boolean(expectedSha && actualSha && expectedSha === actualSha),
    fixture,
  };
}

export function collectReferencedFixtureIds(cases = [], suites = []) {
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ids.push(id);
  };
  for (const c of Array.isArray(cases) ? cases : []) {
    for (const id of Array.isArray(c?.fixtures) ? c.fixtures : []) add(id);
  }
  for (const suite of Array.isArray(suites) ? suites : []) {
    for (const id of Array.isArray(suite?.requires_fixtures) ? suite.requires_fixtures : []) add(id);
    for (const c of Array.isArray(suite?.cases) ? suite.cases : []) {
      for (const id of Array.isArray(c?.fixtures) ? c.fixtures : []) add(id);
    }
  }
  return ids;
}

export function resolveLiveFixtures(
  cwd,
  {
    config = null,
    assetsCtx = null,
    manifest = null,
    resolvedRoots = null,
    processEnv = process.env,
    mainRepoRoot = null,
    referencedFixtureIds = [],
    includeManifestRequired = true,
  } = {},
) {
  const ctx = assetsCtx || buildLiveAssetsContext(cwd, config);
  const rootsResolved =
    resolvedRoots ||
    resolveLiveAssetRoots(cwd, {
      config,
      processEnv,
      manifest: manifest || ctx.manifest,
      mainRepoRoot,
    });
  const manifestObj = normalizeManifest(manifest || ctx.manifest || null);
  const rootMap = extractRootMap(rootsResolved);
  const requiredRoots = new Set();
  const isOptionalRootDef = (name) => {
    const def = manifestObj.roots && typeof manifestObj.roots === 'object' ? manifestObj.roots[name] : null;
    return Boolean(def && typeof def === 'object' && (def.required === false || def.optional === true));
  };
  for (const [name, root] of Object.entries(rootMap)) {
    if (!(root?.missing && root?.type === 'external')) continue;
    if (isOptionalRootDef(name)) continue;
    requiredRoots.add(name);
  }
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ids.push(id);
  };
  for (const id of referencedFixtureIds || []) add(id);
  if (includeManifestRequired) {
    for (const f of manifestObj.fixtures) {
      if (f.required !== false) add(f.id);
    }
  }
  const fixtureIdsSet = new Set(manifestObj.fixtures.map((f) => String(f.id).toLowerCase()));
  const invalidFixtureRefs = [];
  const missingFixtures = [];
  const fixtureErrors = [];
  const resolvedFixtures = {};
  const missingAssetRoots = new Set(rootsResolved?.missingAssetRoots || []);
  for (const id of ids) {
    if (!fixtureIdsSet.has(id.toLowerCase())) {
      invalidFixtureRefs.push(id);
      missingFixtures.push(id);
      fixtureErrors.push({ id, reason: 'fixture_not_registered' });
      continue;
    }
    const res = resolveFixtureReference(id, {
      manifest: manifestObj,
      resolvedRoots: rootMap,
      cwd,
    });
    resolvedFixtures[id] = res;
    if (!res.ok) {
      missingFixtures.push(id);
      fixtureErrors.push({ id, reason: res.reason || res.error || 'fixture_error', root: res.root || null });
      if (res.root) {
        const rootEntry = rootMap[res.root];
        if (
          res.reason === 'root_not_resolved' ||
          rootEntry?.missing ||
          (rootEntry?.type === 'external' && rootEntry?.exists === false)
        ) {
          requiredRoots.add(res.root);
        }
      }
    } else if (res.root) {
      const rootEntry = rootMap[res.root];
      if (rootEntry?.type === 'external') requiredRoots.add(res.root);
    }
  }
  if (includeManifestRequired) {
    for (const f of manifestObj.fixtures) {
      const rootEntry = rootMap[f.root];
      if (rootEntry?.type === 'external' && f.required !== false) requiredRoots.add(f.root);
    }
  }
  for (const name of requiredRoots) {
    const rootEntry = rootMap[name];
    if (!rootEntry || rootEntry.missing || !rootEntry.exists) missingAssetRoots.add(name);
  }
  return {
    resolvedRoots: rootsResolved,
    resolvedFixtures,
    invalidFixtureRefs,
    missingFixtures: [...new Set(missingFixtures)],
    missingAssetRoots: [...missingAssetRoots],
    fixtureErrors,
    referencedFixtureIds: ids,
  };
}

export function buildLiveStageAssetEnv(arg1 = {}, arg2 = {}) {
  const opts = typeof arg1 === 'string' ? { ...arg2, cwd: arg1 } : arg1 && typeof arg1 === 'object' ? arg1 : {};
  const { resolvedRoots = null, roots = null, manifest = null, assetsCtx = null, cwd = null, fixtureIds = null } = opts;
  let rootMap = extractRootMap(resolvedRoots || roots || {});
  if (Object.keys(rootMap).length === 0 && cwd && (manifest || assetsCtx)) {
    try {
      rootMap = extractRootMap(
        resolveLiveAssetRoots(cwd, {
          manifest: manifest || assetsCtx?.manifest || null,
          processEnv: process.env,
        }),
      );
    } catch {
      rootMap = {};
    }
  }
  const manifestObj = normalizeManifest(manifest || assetsCtx?.manifest || null);
  const env = {};
  for (const [name, root] of Object.entries(rootMap)) {
    if (!root) continue;
    const abs = root.absPath || root.basePath || root.path;
    if (!abs) continue;
    const upper = String(name)
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase();
    if (upper) env[`LIVE_ASSET_ROOT_${upper}`] = abs;
    if (root.env) env[root.env] = abs;
  }
  const ids = Array.isArray(fixtureIds) && fixtureIds.length > 0
    ? fixtureIds
    : manifestObj.fixtures.map((f) => f.id);
  for (const id of ids) {
    const res = resolveFixtureReference(id, {
      manifest: manifestObj,
      resolvedRoots: rootMap,
      cwd,
    });
    if (!res.ok) continue;
    const upper = String(id)
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase();
    if (upper) env[`LIVE_FIXTURE_${upper}`] = res.absPath;
  }
  return env;
}

function extractScopePaths(scopeText) {
  const tokens = new Set();
  const source = String(scopeText ?? '');
  for (const match of source.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1].trim();
    if (token) tokens.add(token);
  }
  for (const rawLine of source.split(/\r?\n/)) {
    for (const match of rawLine.matchAll(
      /(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.@-]+|\b[A-Za-z0-9_-]+\.(?:java|kt|kts|gradle|xml|md|tsx?|jsx?|vue|mjs|cjs|json|ya?ml|toml|css|scss|html)\b/g,
    )) {
      const token = match[0].trim();
      if (token) tokens.add(token);
    }
  }
  const out = [];
  for (const raw of tokens) {
    let token = toPosixPath(raw).replace(/^\.\/+/, '').trim();
    if (!token || /^https?:/i.test(token) || token.includes(' ')) continue;
    token = token.replace(/:\d+(?:-\d+)?$/, '');
    if (!token) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

function parseExemptionItem(line) {
  let cleaned = String(line || '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .trim();
  if (!cleaned) return null;
  if (/^(?:none|n\/a|skip|无)(?:\s|[.!。]|$)/i.test(cleaned)) return null;
  const prefixed = cleaned.match(/^(?:suite|surface)\s*[:：]\s*([^\s:：—–-]+)\s*(?:[:：—–]|\s+-\s+)\s*(.*)$/i);
  let key = '';
  let reason = '';
  if (prefixed) {
    key = prefixed[1].trim();
    reason = prefixed[2].trim();
  } else {
    const sep = cleaned.match(/^(.*?)(?:\s*[:：]\s*|\s*—\s*|\s*–\s*|\s+-\s+)(.*)$/);
    if (sep) {
      key = sep[1].trim().split(/\s+/)[0] || '';
      reason = sep[2].trim();
    } else {
      key = cleaned.split(/\s+/)[0] || '';
      reason = '';
    }
  }
  key = toPosixPath(key).replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase();
  const placeholder =
    !reason ||
    LIVE_VERIFY_PLACEHOLDER_RE.test(reason) ||
    /^(?:todo|tbd|changeme|placeholder|n\/a|none|待补充|待定)[.!。]?$/i.test(reason);
  return { surface: key, key, reason, valid: Boolean(key && reason && !placeholder) };
}

export function parseSuiteExemptionsField(text) {
  const items = [];
  const invalid = [];
  const raw = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    const item = parseExemptionItem(rawLine);
    if (!item) continue;
    if (!item.valid) {
      invalid.push(item);
      continue;
    }
    if (!items.some((x) => x.surface === item.surface)) items.push(item);
  }
  return { items, invalid };
}

function normalizeSuiteExemptions(suiteExemptions) {
  const items = [];
  const invalid = [];
  const add = (raw) => {
    if (!raw) return;
    if (typeof raw === 'string') {
      for (const line of raw.split(/\r?\n/)) {
        const item = parseExemptionItem(line);
        if (!item) continue;
        if (!item.valid) invalid.push(item);
        else if (!items.some((x) => x.surface === item.surface)) items.push(item);
      }
      return;
    }
    if (Array.isArray(raw)) {
      for (const entry of raw) add(entry);
      return;
    }
    if (typeof raw === 'object') {
      const key = toPosixPath(raw.surface ?? raw.suite ?? raw.target ?? raw.key ?? '').replace(/^\.\/+/, '').toLowerCase();
      const reason = String(raw.reason ?? '').trim();
      const placeholder =
        !reason ||
        LIVE_VERIFY_PLACEHOLDER_RE.test(reason) ||
        /^(?:todo|tbd|changeme|placeholder|n\/a|none|待补充|待定)[.!。]?$/i.test(reason);
      const valid = Boolean(key && reason && !placeholder && raw.valid !== false);
      const item = { ...raw, surface: key, key, reason, valid };
      if (valid) {
        if (!items.some((x) => x.surface === item.surface)) items.push(item);
      } else {
        invalid.push(item);
      }
    }
  };
  add(suiteExemptions);
  return { items, invalid };
}

function suiteExemptedBy(suite, exemptions) {
  const rel = String(suite.relPath || '').toLowerCase();
  const basename = path.posix.basename(rel);
  const basenameNoExt = basename.replace(/\.md$/i, '');
  const mod = String(suite.module || '').toLowerCase();
  const tier = String(suite.tier || '').toLowerCase();
  const tierLabel = LIVE_TIER_LABELS[tier]?.toLowerCase();
  for (const ex of exemptions) {
    if (!ex || ex.valid === false) continue;
    const key = String(ex.surface ?? ex.key ?? ex.suite ?? ex.target ?? '')
      .replace(/`/g, '')
      .replace(/^\.\/+/, '')
      .replace(/\\/g, '/')
      .toLowerCase()
      .replace(/\/+$/, '');
    if (!key) continue;
    const stripped = key.replace(/^suite\s*[:：]\s*/, '');
    if (
      stripped === rel ||
      stripped === basename ||
      stripped === basenameNoExt ||
      (mod && (stripped === mod || stripped === `${tier}:${mod}` || stripped === `${tier}/${mod}`)) ||
      (tierLabel && stripped === tierLabel) ||
      rel.endsWith(`/${stripped}`) ||
      rel.endsWith(`/${stripped}.md`)
    ) {
      return true;
    }
  }
  return false;
}

function scopeMatchesSuitePaths(scopePaths, suitePaths) {
  const paths = Array.isArray(suitePaths) ? suitePaths.filter(Boolean) : [];
  if (paths.length === 0) return [];
  const matched = [];
  for (const sp of scopePaths) {
    const candidates = [sp];
    if (sp.endsWith('/')) candidates.push(`${sp}__probe__`);
    else if (!path.posix.extname(sp) && !/[.*?]/.test(sp)) candidates.push(`${sp}/__probe__`, `${sp}/index`);
    for (const pattern of paths) {
      const hit = candidates.some((cand) => matchGlobPath(cand, pattern));
      if (hit && !matched.includes(pattern)) matched.push(pattern);
    }
  }
  return matched;
}

export function selectLiveSuitesForScope(
  assetsCtx,
  { scopeText = '', affectedSurfaces = [], selectedSuites = [], baseSuites = [], suiteExemptions = [] } = {},
) {
  const ctx = assetsCtx || {};
  const suites = Array.isArray(ctx.suites) ? ctx.suites : [];
  const scopePaths = extractScopePaths(scopeText);
  const affected = (Array.isArray(affectedSurfaces) ? affectedSurfaces : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  const normalizeSelectionList = (rawList, out) => {
    const add = (raw) => {
      if (raw && typeof raw === 'object') {
        const p = normalizeRepoRelInput(raw.relPath ?? raw.path ?? '');
        if (p && !out.includes(p)) out.push(p);
      } else {
        const p = normalizeRepoRelInput(raw);
        if (p && !out.includes(p)) out.push(p);
      }
    };
    for (const entry of Array.isArray(rawList) ? rawList : rawList ? [rawList] : []) add(entry);
    return out;
  };
  const normalizedSelected = normalizeSelectionList(selectedSuites, []);
  // Legacy `Base Suite` paths that point at `.live-tests/suites/...` count as explicit suite selection.
  const normalizedBaseSuites = normalizeSelectionList(baseSuites, []);
  const exParsed = normalizeSuiteExemptions(suiteExemptions);
  const exemptions = exParsed.items;
  const invalidSuiteExemptions = exParsed.invalid;

  const suiteBasenameCounts = new Map();
  for (const suite of suites) {
    const base = path.posix.basename(String(suite.relPath || '').toLowerCase());
    suiteBasenameCounts.set(base, (suiteBasenameCounts.get(base) || 0) + 1);
  }
  const matchesSelected = (suite, sel, allowBasename) => {
    const rel = String(suite.relPath || '').toLowerCase();
    const s = String(sel || '').toLowerCase();
    if (!rel || !s) return false;
    if (rel === s) return true;
    if (s.includes('/')) return rel.endsWith(`/${s}`);
    const base = path.posix.basename(rel);
    if (base !== s) return false;
    if (!allowBasename && !rel.endsWith(`/${s}`)) return false;
    return suiteBasenameCounts.get(base) === 1;
  };
  const selectedSuiteObjects = [];
  for (const sel of normalizedSelected) {
    const hit = suites.find((s) => matchesSelected(s, sel, true));
    if (hit && !selectedSuiteObjects.some((x) => x.relPath === hit.relPath)) selectedSuiteObjects.push(hit);
  }
  for (const sel of normalizedBaseSuites) {
    const hit = suites.find((s) => matchesSelected(s, sel, false));
    if (hit && !selectedSuiteObjects.some((x) => x.relPath === hit.relPath)) selectedSuiteObjects.push(hit);
  }
  const isSelected = (suite) => {
    if (normalizedSelected.some((sel) => matchesSelected(suite, sel, true))) return true;
    return normalizedBaseSuites.some((sel) => matchesSelected(suite, sel, false));
  };

  const recommendedSuites = [];
  const requiredSuites = [];
  const matchedSuites = [];
  const addRec = (suite, reason) => {
    if (recommendedSuites.some((x) => x.path === suite.relPath)) return;
    recommendedSuites.push({
      path: suite.relPath,
      tier: suite.tier,
      label: LIVE_TIER_LABELS[suite.tier] || suite.tier,
      module: suite.module || '',
      reason,
    });
  };
  const addReq = (suite, reason) => {
    if (requiredSuites.some((x) => x.path === suite.relPath)) return;
    requiredSuites.push({
      path: suite.relPath,
      tier: suite.tier,
      label: LIVE_TIER_LABELS[suite.tier] || suite.tier,
      module: suite.module || '',
      reason,
    });
  };

  for (const suite of suites) {
    const matchedPathPatterns = scopeMatchesSuitePaths(scopePaths, suite.paths);
    const tier = suite.tier;
    if (tier === 'smoke') {
      addRec(suite, 'L0 smoke baseline');
      continue;
    }
    if (tier === 'branch' || tier === 'regression') {
      if (matchedPathPatterns.length > 0) {
        matchedSuites.push({ path: suite.relPath, tier, matchedPaths: matchedPathPatterns });
        addRec(suite, `paths matched: ${matchedPathPatterns.join(', ')}`);
        addReq(suite, `paths matched: ${matchedPathPatterns.join(', ')}`);
      }
      continue;
    }
    if (tier === 'core') {
      const crossSurface = affected.length > 1;
      if (matchedPathPatterns.length > 0 || crossSurface) {
        const reason = matchedPathPatterns.length > 0
          ? `core paths matched: ${matchedPathPatterns.join(', ')}`
          : `cross-surface change (${affected.join(', ')})`;
        if (matchedPathPatterns.length > 0) {
          matchedSuites.push({ path: suite.relPath, tier, matchedPaths: matchedPathPatterns });
        }
        addRec(suite, reason);
        addReq(suite, reason);
      }
    }
  }

  const missingSelectedSuites = [];
  for (const req of requiredSuites) {
    const suite = suites.find((s) => s.relPath === req.path);
    if (!suite) continue;
    if (isSelected(suite)) continue;
    if (suiteExemptedBy(suite, exemptions)) continue;
    missingSelectedSuites.push(req.path);
  }
  const recommendedNotSelected = recommendedSuites
    .filter((r) => !r.path || r.tier !== 'smoke')
    .map((r) => r.path)
    .filter((p) => {
      if (!p) return false;
      const suite = suites.find((s) => s.relPath === p);
      return !(suite && isSelected(suite));
    });
  const ok = missingSelectedSuites.length === 0 && invalidSuiteExemptions.length === 0;
  return {
    ok,
    scopePaths,
    affectedSurfaces: affected,
    selectedSuites: normalizedSelected,
    baseSuites: normalizedBaseSuites,
    selectedSuiteObjects,
    recommendedSuites,
    recommendedSuitePaths: recommendedSuites.map((s) => s.path),
    requiredSuites,
    requiredSuitePaths: requiredSuites.map((s) => s.path),
    matchedSuites,
    missingSelectedSuites,
    missingRequiredSuites: missingSelectedSuites,
    recommendedNotSelected,
    suiteExemptions: exemptions,
    invalidSuiteExemptions,
    suitesByTier: {
      smoke: suites.filter((s) => s.tier === 'smoke').map((s) => s.relPath),
      core: suites.filter((s) => s.tier === 'core').map((s) => s.relPath),
      branch: suites.filter((s) => s.tier === 'branch').map((s) => s.relPath),
      regression: suites.filter((s) => s.tier === 'regression').map((s) => s.relPath),
    },
  };
}

function findAccount(accounts, accountId) {
  if (!accountId) return null;
  const map = accounts && typeof accounts === 'object' && accounts.map ? accounts.map : accounts;
  if (Array.isArray(map)) {
    return (
      map.find((a) => String(a.id) === String(accountId)) ||
      map.find((a) => String(a.id).toLowerCase() === String(accountId).toLowerCase()) ||
      null
    );
  }
  if (map && typeof map === 'object') {
    if (map[accountId]) return map[accountId];
    const lower = String(accountId).toLowerCase();
    for (const [key, val] of Object.entries(map)) {
      if (key.toLowerCase() === lower || String(val?.id || '').toLowerCase() === lower) return val;
    }
  }
  return null;
}

export function validateAccountDataModes(cases = [], accounts = []) {
  const violations = [];
  const unknownAccounts = [];
  const accountSource = accounts && typeof accounts === 'object' && accounts.map ? accounts.map : accounts;
  const accountsEmpty = Array.isArray(accountSource)
    ? accountSource.length === 0
    : !accountSource ||
      typeof accountSource !== 'object' ||
      Object.keys(accountSource).filter((k) => k !== 'version' && k !== 'defaultAccount').length === 0;
  for (const c of Array.isArray(cases) ? cases : []) {
    if (!c) continue;
    const accountId = c.account || c.default_account || c._defaultAccount || null;
    if (!accountId) continue;
    const account = findAccount(accounts, accountId);
    if (!account) {
      if (!accountsEmpty) {
        unknownAccounts.push({ caseId: c.id || null, accountId: String(accountId) });
      }
      continue;
    }
    const accountMode = normalizeDataModeValue(account.dataMode ?? account.data_mode) || 'readonly';
    const caseMode = normalizeDataModeValue(c.dataMode ?? c.data_mode);
    if (accountMode === 'readonly' && (caseMode === 'isolated-write' || caseMode === 'destructive')) {
      violations.push({
        type: 'data_mode_violation',
        caseId: c.id || null,
        accountId: account.id || accountId,
        accountDataMode: accountMode,
        dataMode: caseMode,
        message: `Case ${c.id || '(unknown)'} requests DataMode ${caseMode} but account ${account.id || accountId} is readonly`,
      });
    }
  }
  Object.defineProperty(violations, 'ok', { value: violations.length === 0, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'valid', { value: violations.length === 0, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'violations', { value: violations, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'unknownAccounts', { value: unknownAccounts, enumerable: false, configurable: true });
  return violations;
}

export function collectIsolatedWriteMissingTeardown(cases = []) {
  const out = [];
  for (const c of Array.isArray(cases) ? cases : []) {
    if (!c) continue;
    const mode = normalizeDataModeValue(c.dataMode ?? c.data_mode);
    if (mode !== 'isolated-write') continue;
    const rawTd = String(c.teardown ?? '').trim();
    const missing = !rawTd || /^(?:none|n\/a|na|skip|无|tbd|todo|待补充|待定)[.!。]?$/i.test(rawTd);
    if (missing) {
      out.push({ caseId: c.id || null, accountId: c.account || null, dataMode: mode });
    }
  }
  return out;
}

export function collectReferencedAccountIds({ cases = [], suites = [] } = {}) {
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    const lower = id.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    ids.push(id);
  };
  for (const c of Array.isArray(cases) ? cases : []) {
    if (c?.account) add(c.account);
  }
  for (const suite of Array.isArray(suites) ? suites : []) {
    if (!suite) continue;
    if (suite.default_account) add(suite.default_account);
    for (const id of Array.isArray(suite.requires_accounts) ? suite.requires_accounts : []) add(id);
    for (const c of Array.isArray(suite.cases) ? suite.cases : []) {
      if (c?.account) add(c.account);
    }
  }
  return ids;
}

export function collectAccountEnvInputs(accounts = [], accountIds = []) {
  const out = [];
  const seen = new Set();
  const add = (item, accountId, accountRole) => {
    const key = String(item?.key || '').trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return;
    const upper = key.toUpperCase();
    if (seen.has(upper)) return;
    seen.add(upper);
    out.push({
      kind: 'env',
      key,
      required: item.required !== false,
      secret: Boolean(item.secret),
      description: `account ${accountId}${accountRole ? ` (${accountRole})` : ''} required env`,
      source: `account:${accountId}`,
    });
  };
  for (const id of Array.isArray(accountIds) ? accountIds : []) {
    const acc = findAccount(accounts, id);
    if (!acc) continue;
    const envKeys = Array.isArray(acc.envKeys) ? acc.envKeys : [];
    for (const item of envKeys) add(item, acc.id || id, acc.role || '');
  }
  return out;
}

export function mergeRequiredHumanInputsWithAccounts(requiredInputs = {}, accounts = [], accountIds = []) {
  const base = {
    env: Array.isArray(requiredInputs?.env) ? requiredInputs.env.map((x) => ({ ...x })) : [],
    manual: Array.isArray(requiredInputs?.manual) ? requiredInputs.manual.map((x) => ({ ...x })) : [],
    errors: Array.isArray(requiredInputs?.errors) ? [...requiredInputs.errors] : [],
    duplicates: requiredInputs?.duplicates || { env: [], manual: [] },
  };
  base.items = [...base.env, ...base.manual];
  const existingEnv = new Set(base.env.map((item) => String(item?.key || '').toUpperCase()).filter(Boolean));
  for (const item of collectAccountEnvInputs(accounts, accountIds)) {
    if (existingEnv.has(item.key.toUpperCase())) continue;
    existingEnv.add(item.key.toUpperCase());
    base.env.push(item);
    base.items.push(item);
  }
  return base;
}

const SCAFFOLD_FILES = {
  '.gitignore': [
    '# Local machine profiles, paths and large private fixtures are never committed.',
    'local/',
    '*.local.env',
    '*.local.json',
    '',
  ].join('\n'),
  'config.json': `${JSON.stringify(
    {
      version: 1,
      fixtureMaxBytes: DEFAULT_LIVE_FIXTURE_MAX_BYTES,
      fixtureAllowedExts: [...LIVE_FIXTURE_ALLOWED_EXTS],
      corePromoteHighlight: true,
      locale: 'zh-CN',
    },
    null,
    2,
  )}\n`,
  'accounts.json': `${JSON.stringify(
    {
      version: 1,
      accounts: [
        {
          id: 'readonly-user',
          role: 'readonly',
          dataMode: 'readonly',
          surfaces: ['backend', 'web'],
          envKeys: [{ key: 'LIVE_READONLY_EMAIL', secret: false }, { key: 'LIVE_READONLY_PASSWORD', secret: true }],
          namespacePrefix: 'live_ro_',
          forbidden: ['isolated-write', 'destructive'],
        },
        {
          id: 'isolated-user',
          role: 'isolated-writer',
          dataMode: 'isolated-write',
          surfaces: ['backend', 'web', 'desktop', 'android'],
          envKeys: [{ key: 'LIVE_ISOLATED_EMAIL', secret: false }, { key: 'LIVE_ISOLATED_PASSWORD', secret: true }],
          namespacePrefix: 'live_iso_',
          forbidden: ['destroy-production-data'],
        },
      ],
    },
    null,
    2,
  )}\n`,
  'profiles.example.env': [
    '# Copy to local/profiles.local.env (git-ignored) and fill real local values.',
    '# Never commit real credentials; OS environment variables take precedence.',
    'LIVE_READONLY_EMAIL=',
    'LIVE_READONLY_PASSWORD=',
    'LIVE_ISOLATED_EMAIL=',
    'LIVE_ISOLATED_PASSWORD=',
    'LIVE_ASSET_ROOT_EXTERNAL_SAMPLES=',
    '',
  ].join('\n'),
  'fixtures/manifest.json': `${JSON.stringify(defaultManifest(), null, 2)}\n`,
  'fixtures/reference/.gitkeep': '',
  'fixtures/generated/.gitkeep': '',
  'suites/smoke.md': [
    '---',
    'tier: smoke',
    'module: smoke',
    'surfaces: [backend, web, desktop, android]',
    'paths: []',
    'tags: [L0, baseline]',
    '---',
    '',
    '# L0 Smoke Live Cases',
    '',
    '<!-- Fast, non-destructive baseline cases run first on every live verification. -->',
    '',
  ].join('\n'),
  'suites/core-flows.md': [
    '---',
    'tier: core',
    'module: core',
    'surfaces: [backend, web, desktop, android]',
    'paths: []',
    'tags: [L1, core]',
    '---',
    '',
    '# L1 Core Live Cases',
    '',
    '<!-- Core end-to-end business flows; additions require human git diff review. -->',
    '',
  ].join('\n'),
  'suites/branches/.gitkeep': '',
  'suites/regressions/.gitkeep': '',
  'local/.gitkeep': '',
};

/**
 * Idempotently create the `.live-tests/` project-level asset skeleton.
 * Existing files are never overwritten.
 */
function appendGitInfoExcludeEntries(cwd, entries = []) {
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
    const toAdd = [];
    for (const raw of entries) {
      const entry = String(raw || '').trim();
      if (!entry || lines.includes(entry) || lines.includes(entry.replace(/\/$/, ''))) continue;
      if (!toAdd.includes(entry)) toAdd.push(entry);
    }
    if (toAdd.length === 0) return;
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}${toAdd.join('\n')}\n`, 'utf8');
  } catch {
    // not a git repo or git unavailable; ignore safely
  }
}

export function initLiveTestsScaffold(cwd, { liveTestsDir = DEFAULT_LIVE_TESTS_DIR } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, liveTestsDir);
  if (!dirCheck.valid) {
    const err = new Error(`Invalid liveTestsDir "${liveTestsDir}": ${dirCheck.invalidReason}`);
    err.code = 'EINVALIDLIVETESTSDIR';
    throw err;
  }
  const rootAbs = dirCheck.absPath;
  const created = [];
  const skipped = [];
  const writeIfMissing = (rel, content) => {
    const full = path.join(rootAbs, rel);
    const display = `${dirCheck.relPath}/${rel}`;
    if (fs.existsSync(full)) {
      skipped.push(display);
      return;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    created.push(display);
  };
  fs.mkdirSync(rootAbs, { recursive: true });
  for (const [rel, content] of Object.entries(SCAFFOLD_FILES)) {
    writeIfMissing(rel, content);
  }
  appendGitInfoExcludeEntries(resolvedCwd, ['.ai/', `${dirCheck.relPath}/local/`]);
  return {
    ok: true,
    liveTestsDir: dirCheck.relPath,
    liveTestsDirAbs: rootAbs,
    created,
    skipped,
    createdCount: created.length,
    skippedCount: skipped.length,
  };
}

function listAllFilesRecursive(dir, { ignoreDotKeep = true } = {}) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      if (ignoreDotKeep && entry.name === '.gitkeep') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isPathInside(parent, child) {
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(normalize(parent), normalize(child));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel) ? true : rel === '';
}

function sanitizeModuleSlug(raw, fallback = 'general') {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === 'general' && !String(raw ?? '').trim()) {
    return fallback;
  }
  return cleaned;
}

function sanitizeFixtureRelPath(relRaw) {
  const posix = toPosixPath(relRaw).replace(/^\.\/+/, '').replace(/^\/+/, '');
  const parts = [];
  for (const seg of posix.split('/')) {
    if (!seg || seg === '.' || seg === '..') continue;
    const cleaned = seg.replace(/[\0:*?"<>|]+/g, '-').replace(/\s+/g, '-').trim();
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('/') || 'fixture.bin';
}

function deriveFixtureIdFromRel(rel) {
  const withoutExt = toPosixPath(rel).replace(/\.[^/.]+$/, '');
  const cleaned = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  return cleaned || 'fixture';
}

function hasBinaryNull(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function isProbablyTextFixture(buf, ext) {
  if (LIVE_FIXTURE_BINARY_EXTS.has(String(ext || '').toLowerCase())) return false;
  // Any NUL-free non-binary candidate fixture is treated as text and scanned for secrets.
  return !hasBinaryNull(buf);
}

function buildSecretValueList(secretValues) {
  const raw = secretValues && !Array.isArray(secretValues) && typeof secretValues === 'object'
    ? Object.values(secretValues)
    : secretValues;
  const list = [];
  for (const val of Array.isArray(raw) ? raw : []) {
    if (val === null || val === undefined) continue;
    const s = String(val);
    if (s.trim().length < 4) continue;
    if (/^(?:1|true|false|yes|no|on|off)$/i.test(s.trim())) continue;
    if (!list.includes(s)) list.push(s);
  }
  return list;
}

function findSecretValueMatch(text, secretValues) {
  for (const secret of secretValues) {
    if (secret && String(text).includes(secret)) return true;
  }
  return false;
}

function readStagingMetadata(stagingAbs) {
  const byRel = new Map();
  const byId = new Map();
  const metadataFiles = new Set();
  const candidates = ['manifest.json', 'fixtures.json', 'staging-manifest.json', 'metadata.json'];
  for (const name of candidates) {
    const full = path.join(stagingAbs, name);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    metadataFiles.add(full);
    const parsed = readJsonFileSafe(full);
    if (!parsed.exists || !parsed.data) continue;
    const rawList = Array.isArray(parsed.data)
      ? parsed.data
      : Array.isArray(parsed.data.fixtures)
        ? parsed.data.fixtures
        : parsed.data.fixtures && typeof parsed.data.fixtures === 'object'
          ? Object.entries(parsed.data.fixtures).map(([id, val]) => ({ id, ...(val || {}) }))
          : [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const rel = toPosixPath(item.path || item.file || '').replace(/^\.\/+/, '');
      const id = String(item.id || item.fixtureId || deriveFixtureIdFromRel(rel)).trim();
      if (!rel || !id) continue;
      const meta = { ...item, id, path: rel };
      byRel.set(rel, meta);
      byId.set(id.toLowerCase(), meta);
    }
  }
  return { byRel, byId, metadataFiles };
}

function ensureManifestRoot(manifest, name, def) {
  if (!manifest.roots || typeof manifest.roots !== 'object') manifest.roots = {};
  if (!manifest.roots[name]) {
    manifest.roots[name] = def;
    return true;
  }
  return false;
}

function getRootBaseForPromotion(name, manifest, resolvedRootMap, liveDirAbs, fallbackRel) {
  const entry = resolvedRootMap?.[name];
  if (entry && (entry.basePath || entry.absPath || entry.path)) {
    return path.resolve(entry.absPath || entry.basePath || entry.path);
  }
  const def = manifest.roots?.[name];
  if (def && typeof def.path === 'string' && !path.isAbsolute(def.path) && !toPosixPath(def.path).split('/').includes('..')) {
    return path.resolve(liveDirAbs, toPosixPath(def.path));
  }
  return path.resolve(liveDirAbs, fallbackRel);
}

function chooseUniqueTargetPath(targetDir, relPath, buffer) {
  const safeRel = sanitizeFixtureRelPath(relPath);
  const ext = path.extname(safeRel);
  const stem = ext ? safeRel.slice(0, -ext.length) : safeRel;
  let candidate = safeRel;
  for (let i = 2; i < 1000; i += 1) {
    const full = path.resolve(targetDir, candidate);
    if (!isPathInside(targetDir, full)) throw new Error(`Fixture target escapes root: ${safeRel}`);
    if (!fs.existsSync(full)) return { rel: candidate, abs: full };
    try {
      const existing = fs.readFileSync(full);
      if (existing.equals(buffer)) return { rel: candidate, abs: full };
    } catch {
      // choose next candidate
    }
    candidate = `${stem}-${i}${ext}`;
  }
  const fallbackRelName = `${stem}-${Date.now()}${ext}`;
  return { rel: fallbackRelName, abs: path.resolve(targetDir, fallbackRelName) };
}

function buildSuiteTemplate(tier, moduleName) {
  const surfaces =
    tier === 'smoke' || tier === 'core' ? 'backend, web, desktop, android' : '';
  const tags = tier === 'smoke' ? 'L0, baseline' : tier === 'core' ? 'L1, core' : tier === 'branch' ? 'L2, branch' : 'L3, regression';
  return [
    '---',
    `tier: ${tier}`,
    `module: ${moduleName || 'core'}`,
    ...(surfaces ? [`surfaces: [${surfaces}]`] : ['surfaces: []']),
    'paths: []',
    `tags: [${tags}]`,
    '---',
    '',
    `# ${LIVE_TIER_LABELS[tier] || tier} Live Cases`,
    '',
  ].join('\n');
}

function generateStableCaseId({ tier, moduleName, reservedIds, now = new Date() }) {
  const reservedUpper = reservedIds instanceof Set
    ? new Set([...reservedIds].map((x) => String(x).toUpperCase()))
    : new Set();
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  let prefix;
  if (tier === 'regression') {
    prefix = `E2E-REG-${dateStr}`;
  } else {
    const mod = String(moduleName || (tier === 'core' ? 'core' : 'case'))
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toUpperCase() || (tier === 'core' ? 'CORE' : 'CASE');
    prefix = `E2E-${mod}`;
  }
  let maxNum = 0;
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`, 'i');
  for (const id of reservedUpper) {
    const m = id.match(re);
    if (m) maxNum = Math.max(maxNum, Number(m[1]) || 0);
  }
  let next = maxNum + 1;
  let candidate = `${prefix}-${next}`;
  while (reservedUpper.has(candidate.toUpperCase())) {
    next += 1;
    candidate = `${prefix}-${next}`;
  }
  return candidate;
}

function replaceFirstCaseId(rawText, oldId, newId) {
  const text = String(rawText || '');
  if (!oldId || oldId === newId) return text;
  const re = new RegExp(oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return text.replace(re, newId);
}

function rewriteFixtureRefsInRawCase(rawText, aliasMap) {
  const source = String(rawText || '');
  if (!aliasMap || aliasMap.size === 0) return source;
  const keys = [...aliasMap.entries()]
    .filter(([oldId, newId]) => oldId && newId && String(oldId).toLowerCase() !== String(newId).toLowerCase())
    .sort((a, b) => String(b[0]).length - String(a[0]).length);
  if (keys.length === 0) return source;
  return source
    .split(/\r?\n/)
    .map((line) => {
      if (!/^\s*(?:[-*+]\s+)?(?:\*\*)?fixtures?(?:\*\*)?\s*[:：]/i.test(line)) return line;
      let out = line;
      for (const [oldId, newId] of keys) {
        const escaped = String(oldId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])`, 'gi');
        out = out.replace(re, newId);
      }
      return out;
    })
    .join('\n');
}

function emptyPromoteSummary(overrides = {}) {
  return {
    skipped: false,
    executed: true,
    reason: null,
    promotedCases: [],
    coreAdditions: [],
    promotedFixtures: [],
    routedLocalFixtures: [],
    routedExternalFixtures: [],
    dedupedFixtures: [],
    skippedSecrets: [],
    skippedDuplicates: [],
    warnings: [],
    updatedFiles: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * Deterministic Stage 7 PASS post-live asset promotion with 5 mandatory gates:
 * 1) fixtures/reference stay read-only, existing L0/L1 cases are never deleted/overwritten;
 * 2) global E2E ID dedupe + stable ID normalization + idempotent promoted-from marker;
 * 3) plaintext secret / local secret value interception;
 * 4) size + extension routing (repo generated vs local_big vs explicit writable external root);
 * 5) SHA-256 content dedupe with Fixtures: reference rewrite.
 */
export function promoteLiveAssets(
  cwd,
  {
    config = null,
    slug = null,
    casesFilePath = null,
    passedCases = undefined,
    stagingDir = null,
    secretValues = [],
    assetsCtx = null,
    resolvedRoots = null,
    now = new Date(),
  } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? DEFAULT_LIVE_TESTS_DIR);
  if (!dirCheck.valid) {
    return emptyPromoteSummary({
      skipped: true,
      executed: false,
      reason: 'invalid_live_tests_dir',
      warnings: [`Invalid liveTestsDir: ${dirCheck.invalidReason}`],
    });
  }
  const liveTestsDir = dirCheck.relPath;
  let liveTestsDirAbs = dirCheck.absPath;
  const slugInput = slug === null || slug === undefined ? '' : String(slug).trim();
  const safeSlug = slugInput ? sanitizeModuleSlug(slugInput, 'task') : 'super-orch';
  const casesPath = casesFilePath
    ? path.isAbsolute(String(casesFilePath))
      ? path.resolve(String(casesFilePath))
      : path.resolve(resolvedCwd, String(casesFilePath))
    : path.join(resolvedCwd, '.ai', 'live-verify-cases.md');
  let casesText = '';
  try {
    if (fs.existsSync(casesPath) && fs.statSync(casesPath).isFile()) {
      casesText = fs.readFileSync(casesPath, 'utf8');
    }
  } catch {
    casesText = '';
  }
  const parsedCases = parseCasesFromText(casesText);
  const passedSet = Array.isArray(passedCases)
    ? new Set(passedCases.map((item) => String(item?.id ?? item ?? '').trim().toUpperCase()).filter(Boolean))
    : null;
  const hasPassedCase = (id) => (passedSet ? passedSet.has(String(id).toUpperCase()) : true);
  const hasCaseCandidates = parsedCases.some(
    (c) => c.promote && c.promote !== 'none' && hasPassedCase(c.id),
  );
  const stagingAbs = stagingDir
    ? path.isAbsolute(String(stagingDir))
      ? path.resolve(String(stagingDir))
      : path.resolve(resolvedCwd, String(stagingDir))
    : path.join(resolvedCwd, '.ai', 'live-fixtures-staging');
  const stagingMetadata = readStagingMetadata(stagingAbs);
  const stagingFilePaths = listAllFilesRecursive(stagingAbs).filter(
    (full) => !(stagingMetadata.metadataFiles.has(full) && !stagingMetadata.byRel.has(path.relative(stagingAbs, full).replace(/\\/g, '/'))),
  );
  const hasStagingCandidates = stagingFilePaths.length > 0 || stagingMetadata.byRel.size > 0;

  const rootExists = fs.existsSync(liveTestsDirAbs);
  if (!hasCaseCandidates && !hasStagingCandidates) {
    return emptyPromoteSummary({
      skipped: true,
      executed: false,
      reason: rootExists ? 'no_promote_candidates' : 'no_live_tests_assets',
    });
  }
  let scaffoldReady = rootExists;
  const ensureScaffold = () => {
    if (scaffoldReady) return;
    // Defer scaffold creation until at least one candidate passes all gates and is about to be written.
    const scaffolded = initLiveTestsScaffold(resolvedCwd, { liveTestsDir });
    liveTestsDirAbs = scaffolded.liveTestsDirAbs;
    scaffoldReady = true;
  };

  const warnings = [];
  const updatedFiles = new Set();
  const manifestPath = path.join(liveTestsDirAbs, 'fixtures', 'manifest.json');
  const manifestJson = readJsonFileSafe(manifestPath);
  const manifestWasMissing = !manifestJson.exists;
  let manifestDirty = false;
  const manifest = normalizeManifest(manifestJson.data || null);
  const rootMap = extractRootMap(
    resolvedRoots ||
      resolveLiveAssetRoots(resolvedCwd, {
        config,
        processEnv: process.env,
        manifest,
        mainRepoRoot: resolveMainWorktreeRoot(resolvedCwd),
      }),
  );
  const referenceRootAbs = path.resolve(
    liveTestsDirAbs,
    toPosixPath(manifest.roots?.reference?.path || 'fixtures/reference'),
  );
  const defaultReferenceRootAbs = path.resolve(liveTestsDirAbs, 'fixtures', 'reference');
  // Always protect the conventional fixtures/reference location too, even if manifest roots were customized.
  const protectedReferenceRoots = [...new Set([referenceRootAbs, defaultReferenceRootAbs].map((p) => path.resolve(p)))];
  const isInsideProtectedReference = (target) =>
    protectedReferenceRoots.some((root) => isPathInside(root, target));
  if ((rootMap.reference?.basePath || rootMap.reference?.absPath)) {
    // Reference root is always read-only regardless of configured resolved path.
    rootMap.reference = { ...rootMap.reference, readonly: true };
  }

  const liveConfigJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'config.json'));
  const liveConfig = liveConfigJson.data && typeof liveConfigJson.data === 'object' ? liveConfigJson.data : {};
  const runMax = Number(config?.liveFixtureMaxBytes);
  const fileMax = Number(liveConfig.fixtureMaxBytes);
  let maxBytes = DEFAULT_LIVE_FIXTURE_MAX_BYTES;
  if (Number.isFinite(runMax) && runMax > 0 && Number.isFinite(fileMax) && fileMax > 0) {
    maxBytes = Math.min(runMax, fileMax);
  } else if (Number.isFinite(runMax) && runMax > 0) {
    maxBytes = runMax;
  } else if (Number.isFinite(fileMax) && fileMax > 0) {
    maxBytes = fileMax;
  }
  const cumulativeLimit = 5 * maxBytes;
  const allowedExts =
    Array.isArray(liveConfig.fixtureAllowedExts) && liveConfig.fixtureAllowedExts.length > 0
      ? new Set(
          liveConfig.fixtureAllowedExts
            .map((e) => String(e || '').trim().toLowerCase())
            .filter(Boolean)
            .map((e) => (e.startsWith('.') ? e : `.${e}`)),
        )
      : LIVE_FIXTURE_ALLOWED_EXTS;

  const secretList = buildSecretValueList(secretValues);
  const suiteTexts = new Map();
  const suiteFiles = listMdFilesRecursive(path.join(liveTestsDirAbs, 'suites'));
  const reservedIds = new Set();
  for (const abs of suiteFiles) {
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    suiteTexts.set(abs, text);
    for (const c of parseCasesFromText(text)) {
      if (c.id) reservedIds.add(c.id.toUpperCase());
    }
  }

  const manifestFixtureIdsLower = new Set(manifest.fixtures.map((f) => String(f.id).toLowerCase()));
  const preExistingFixtureIdsLower = new Set(manifestFixtureIdsLower);
  const manifestShaMap = new Map();
  for (const f of manifest.fixtures) {
    const sha = f.sha256 ? String(f.sha256).trim().toLowerCase() : null;
    if (sha) manifestShaMap.set(sha, f);
  }
  if (manifestShaMap.size < manifest.fixtures.length) {
    // Attempt lazy sha lookup for existing entries lacking sha256 metadata.
    for (const f of manifest.fixtures) {
      if (f.sha256) continue;
      const res = resolveFixtureReference(f.id, { manifest, resolvedRoots: rootMap, cwd: resolvedCwd });
      if (res.ok && res.sha256) manifestShaMap.set(String(res.sha256).toLowerCase(), f);
    }
  }

  // Map requested new fixture IDs from case `Fixtures:` metadata to staging files.
  const requestedIdByRel = new Map();
  const findStagingRelForId = (id) => {
    const idLower = String(id).toLowerCase();
    const idPosix = toPosixPath(id).replace(/^\.\/+/, '');
    if (stagingMetadata.byId.has(idLower)) {
      const meta = stagingMetadata.byId.get(idLower);
      if (meta.path) return toPosixPath(meta.path).replace(/^\.\/+/, '');
    }
    for (const full of stagingFilePaths) {
      const rel = path.relative(stagingAbs, full).replace(/\\/g, '/');
      const base = path.posix.basename(rel);
      const baseNoExt = base.replace(/\.[^/.]+$/, '');
      if (
        rel.toLowerCase() === idLower ||
        rel.replace(/\.[^/.]+$/, '').toLowerCase() === idLower ||
        base.toLowerCase() === idLower ||
        baseNoExt.toLowerCase() === idLower ||
        deriveFixtureIdFromRel(rel) === idLower ||
        rel.toLowerCase() === idPosix.toLowerCase()
      ) {
        return rel;
      }
    }
    return null;
  };
  for (const c of parsedCases) {
    for (const id of c.fixtures || []) {
      if (manifestFixtureIdsLower.has(String(id).toLowerCase())) continue;
      const rel = findStagingRelForId(id);
      if (rel && !requestedIdByRel.has(rel)) requestedIdByRel.set(rel, id);
    }
  }

  const summary = emptyPromoteSummary();
  summary.warnings = warnings;
  const aliasMap = new Map();
  const mapAlias = (key, value) => {
    const cleaned = String(key ?? '').trim();
    if (!cleaned || !value) return;
    const lower = cleaned.toLowerCase();
    const valueLower = String(value).toLowerCase();
    // Never hijack references to already-registered manifest fixtures on ID collision.
    if (preExistingFixtureIdsLower.has(lower) && lower !== valueLower) return;
    if (!aliasMap.has(lower)) aliasMap.set(lower, value);
  };
  const skippedFixtureKeys = new Set();
  const markSkippedFixture = (candidateId, rel) => {
    for (const key of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, '')]) {
      if (key) skippedFixtureKeys.add(String(key).toLowerCase());
    }
  };

  // Compute current repo_gen bytes already registered so cumulative budget is deterministic across runs.
  let generatedTotalBytes = 0;
  const generatedRootAbs = getRootBaseForPromotion('repo_gen', manifest, rootMap, liveTestsDirAbs, 'fixtures/generated');
  for (const f of manifest.fixtures) {
    if (String(f.root || '') !== 'repo_gen') continue;
    try {
      const p = path.resolve(generatedRootAbs, toPosixPath(f.path || ''));
      if (isPathInside(generatedRootAbs, p) && fs.existsSync(p) && fs.statSync(p).isFile()) {
        generatedTotalBytes += fs.statSync(p).size;
      }
    } catch {
      // ignore unreadable existing generated fixture
    }
  }

  const findWritableExternalRoot = () => {
    const roots = manifest.roots && typeof manifest.roots === 'object' ? manifest.roots : {};
    for (const [name, def] of Object.entries(roots)) {
      if (!def || typeof def !== 'object') continue;
      if (normalizeRootType(name, def) !== 'external') continue;
      if (def.readonly !== false) continue;
      const entry = rootMap[name];
      const basePath = entry?.basePath || entry?.absPath || entry?.path;
      if (!basePath) {
        warnings.push(`Writable external asset root "${name}" is configured without a resolved local path; falling back to local_big`);
        continue;
      }
      const abs = path.resolve(basePath);
      if (isInsideProtectedReference(abs)) {
        warnings.push(`Writable external asset root "${name}" points at the read-only reference root; refusing to write`);
        continue;
      }
      return { name, def, basePath: abs };
    }
    return null;
  };

  // ---- Gate 3/4/5 for staging candidate fixtures ----
  const handleStagingFile = (full, metaForPath = null) => {
    const rel = path.relative(stagingAbs, full).replace(/\\/g, '/');
    let buffer;
    try {
      buffer = fs.readFileSync(full);
    } catch (err) {
      warnings.push(`Unable to read staging fixture ${rel}: ${err?.message || err}`);
      return;
    }
    const bytes = buffer.length;
    const sha256 = sha256Buffer(buffer);
    const meta = metaForPath || stagingMetadata.byRel.get(rel) || null;
    const requestedId = requestedIdByRel.get(rel) || null;
    const candidateId = String(meta?.id || requestedId || deriveFixtureIdFromRel(rel)).trim() || deriveFixtureIdFromRel(rel);
    const ext = path.extname(rel).toLowerCase();
    if (isProbablyTextFixture(buffer, ext)) {
      const text = buffer.toString('utf8');
      const sourceLabel = `Live fixture (${rel})`;
      const secretWarnings = detectSecretWarnings(text, sourceLabel);
      const valueMatch = findSecretValueMatch(text, secretList);
      if (secretWarnings.length > 0 || valueMatch) {
        summary.skippedSecrets.push({
          kind: 'fixture',
          id: candidateId,
          path: rel,
          reason: secretWarnings.length > 0 ? 'secret_detected' : 'secret_value_match',
          ...(secretWarnings.length > 0 ? { warnings: secretWarnings } : {}),
        });
        markSkippedFixture(candidateId, rel);
        if (requestedId) markSkippedFixture(requestedId, rel);
        return;
      }
    }
    const existingBySha = manifestShaMap.get(sha256.toLowerCase());
    if (existingBySha) {
      summary.dedupedFixtures.push({
        kind: 'fixture',
        sourcePath: rel,
        sourceId: candidateId,
        fixtureId: existingBySha.id,
        id: existingBySha.id,
        sha256,
        bytes,
      });
      const aliases = [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean);
      for (const alias of aliases) mapAlias(alias, existingBySha.id);
      return;
    }

    let finalId = candidateId;
    if (manifestFixtureIdsLower.has(finalId.toLowerCase())) {
      let n = 2;
      while (manifestFixtureIdsLower.has(`${candidateId}-${n}`.toLowerCase())) n += 1;
      finalId = `${candidateId}-${n}`;
    }

    const safeRel = sanitizeFixtureRelPath(rel);
    const allowedByExt = allowedExts.has(ext);
    const repoGenReadonly = manifest.roots?.repo_gen?.readonly === true;
    const fitsGenerated =
      bytes <= maxBytes &&
      allowedByExt &&
      generatedTotalBytes + bytes <= cumulativeLimit &&
      !repoGenReadonly &&
      !isInsideProtectedReference(generatedRootAbs);
    const registered = {
      id: finalId,
      root: 'repo_gen',
      path: safeRel,
      purpose: String(meta?.purpose || `promoted candidate fixture from ${rel}`),
      tags: Array.isArray(meta?.tags) ? meta.tags.map(String) : [],
      required: meta?.required !== false,
      sha256,
      addedBy: safeSlug,
    };
    if (fitsGenerated) {
      const targetDir = generatedRootAbs;
      const chosen = chooseUniqueTargetPath(targetDir, safeRel, buffer);
      if (isInsideProtectedReference(chosen.abs)) {
        warnings.push(`Refusing to write generated fixture inside fixtures/reference: ${rel}`);
        markSkippedFixture(candidateId, rel);
        return;
      }
      ensureScaffold();
      if (ensureManifestRoot(manifest, 'repo_gen', { type: 'repo', path: 'fixtures/generated', readonly: false })) {
        manifestDirty = true;
      }
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(path.dirname(chosen.abs), { recursive: true });
      if (!fs.existsSync(chosen.abs)) fs.writeFileSync(chosen.abs, buffer);
      registered.root = 'repo_gen';
      registered.path = chosen.rel;
      manifest.fixtures.push(registered);
      manifestShaMap.set(sha256.toLowerCase(), registered);
      manifestFixtureIdsLower.add(finalId.toLowerCase());
      generatedTotalBytes += bytes;
      manifestDirty = true;
      updatedFiles.add(path.relative(resolvedCwd, chosen.abs).replace(/\\/g, '/'));
      updatedFiles.add(path.relative(resolvedCwd, path.join(liveTestsDirAbs, 'fixtures', 'manifest.json')).replace(/\\/g, '/'));
      summary.promotedFixtures.push({
        kind: 'fixture',
        id: finalId,
        root: 'repo_gen',
        routed: 'repo_gen',
        path: chosen.rel,
        sourcePath: rel,
        sha256,
        bytes,
      });
      for (const alias of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean)) {
        mapAlias(alias, finalId);
      }
      return;
    }

    // Oversized / disallowed extension / cumulative overflow: route to explicit writable
    // external root when configured, otherwise always to `<liveTestsDir>/local/fixtures/` (local_big).
    const writableExternal = findWritableExternalRoot();
    if (writableExternal) {
      const targetDir = writableExternal.basePath;
      try {
        const chosen = chooseUniqueTargetPath(targetDir, safeRel, buffer);
        if (isInsideProtectedReference(chosen.abs)) {
          throw new Error('target inside reference root');
        }
        ensureScaffold();
        fs.mkdirSync(targetDir, { recursive: true });
        fs.mkdirSync(path.dirname(chosen.abs), { recursive: true });
        if (!fs.existsSync(chosen.abs)) fs.writeFileSync(chosen.abs, buffer);
        registered.root = writableExternal.name;
        registered.path = chosen.rel;
        manifest.fixtures.push(registered);
        manifestShaMap.set(sha256.toLowerCase(), registered);
        manifestFixtureIdsLower.add(finalId.toLowerCase());
        manifestDirty = true;
        updatedFiles.add(path.relative(resolvedCwd, manifestPath).replace(/\\/g, '/'));
        summary.promotedFixtures.push({
          kind: 'fixture',
          id: finalId,
          root: writableExternal.name,
          routed: 'external',
          path: chosen.rel,
          sourcePath: rel,
          sha256,
          bytes,
        });
        summary.routedExternalFixtures.push({
          id: finalId,
          root: writableExternal.name,
          path: chosen.rel,
          sha256,
          bytes,
          sourcePath: rel,
        });
      } catch (err) {
        warnings.push(
          `Failed to route large fixture ${rel} to writable external root "${writableExternal.name}": ${err?.message || err}; falling back to local_big`,
        );
      }
      if (summary.promotedFixtures.some((f) => f.sourcePath === rel)) {
        for (const alias of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean)) {
          mapAlias(alias, finalId);
        }
        return;
      }
    }
    const localDir = getRootBaseForPromotion('local_big', manifest, rootMap, liveTestsDirAbs, 'local/fixtures');
    const chosen = chooseUniqueTargetPath(localDir, safeRel, buffer);
    if (isInsideProtectedReference(chosen.abs)) {
      warnings.push(`Refusing to write local fixture inside fixtures/reference: ${rel}`);
      markSkippedFixture(candidateId, rel);
      return;
    }
    ensureScaffold();
    if (ensureManifestRoot(manifest, 'local_big', { type: 'local', path: 'local/fixtures', readonly: false })) {
      manifestDirty = true;
    }
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(path.dirname(chosen.abs), { recursive: true });
    if (!fs.existsSync(chosen.abs)) fs.writeFileSync(chosen.abs, buffer);
    registered.root = 'local_big';
    registered.path = chosen.rel;
    manifest.fixtures.push(registered);
    manifestShaMap.set(sha256.toLowerCase(), registered);
    manifestFixtureIdsLower.add(finalId.toLowerCase());
    manifestDirty = true;
    updatedFiles.add(path.relative(resolvedCwd, manifestPath).replace(/\\/g, '/'));
    const routedEntry = {
      id: finalId,
      root: 'local_big',
      routed: 'local_big',
      path: chosen.rel,
      sourcePath: rel,
      sha256,
      bytes,
    };
    summary.promotedFixtures.push({ kind: 'fixture', ...routedEntry });
    summary.routedLocalFixtures.push(routedEntry);
    for (const alias of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean)) {
      mapAlias(alias, finalId);
    }
  };

  for (const full of stagingFilePaths) {
    const rel = path.relative(stagingAbs, full).replace(/\\/g, '/');
    handleStagingFile(full, stagingMetadata.byRel.get(rel) || null);
  }
  // Metadata entries referencing files that may not be found by plain recursion (e.g. nested paths).
  for (const [rel, meta] of stagingMetadata.byRel.entries()) {
    const full = path.resolve(stagingAbs, rel);
    if (!isPathInside(stagingAbs, full)) continue;
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      if (!stagingFilePaths.includes(full)) handleStagingFile(full, meta);
    } else {
      warnings.push(`Staging fixture metadata references missing file: ${rel}`);
    }
  }

  // ---- Cases promotion (gates 1/2/3) ----
  const ensureSuiteFile = (absFile, tier, moduleName) => {
    if (fs.existsSync(absFile)) return fs.readFileSync(absFile, 'utf8');
    ensureScaffold();
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    const template = buildSuiteTemplate(tier, moduleName);
    fs.writeFileSync(absFile, `${template}\n`, 'utf8');
    updatedFiles.add(path.relative(resolvedCwd, absFile).replace(/\\/g, '/'));
    return `${template}\n`;
  };

  for (const c of parsedCases) {
    const origId = String(c.id || '').trim();
    if (!origId) continue;
    if (!hasPassedCase(origId)) continue;
    const promote = c.promote;
    if (!promote || promote === 'none') continue;
    const rawBefore = c.rawText || `${origId} ${c.title || ''}`;

    let tier = null;
    let moduleName = '';
    let targetRel = '';
    if (promote === 'core') {
      tier = 'core';
      const corePath = path.join(liveTestsDirAbs, 'suites', 'core-flows.md');
      let coreModule = 'core';
      if (fs.existsSync(corePath)) {
        try {
          const fm = parseSuiteFrontmatter(fs.readFileSync(corePath, 'utf8'));
          if (fm.module) coreModule = fm.module;
        } catch {
          // ignore malformed existing core suite frontmatter
        }
      }
      moduleName = sanitizeModuleSlug(coreModule || 'core', 'core');
      targetRel = 'suites/core-flows.md';
    } else if (promote === 'branch' || promote.startsWith('branch:')) {
      tier = 'branch';
      const modRaw = promote.includes(':') ? promote.split(':').slice(1).join(':') : safeSlug;
      moduleName = sanitizeModuleSlug(modRaw || safeSlug, 'general');
      targetRel = `suites/branches/${moduleName}.md`;
    } else if (promote === 'regression' || promote.startsWith('regression:')) {
      tier = 'regression';
      const modRaw = promote.includes(':') ? promote.split(':').slice(1).join(':') : slugInput || 'general';
      moduleName = sanitizeModuleSlug(modRaw || slugInput || 'general', 'general');
      targetRel = `suites/regressions/${moduleName}.md`;
    } else {
      warnings.push(`Ignoring unsupported Promote value "${promote}" on ${origId}`);
      continue;
    }

    const targetAbs = path.resolve(liveTestsDirAbs, targetRel);
    if (
      !isPathInside(path.join(liveTestsDirAbs, 'suites'), targetAbs) ||
      isInsideProtectedReference(targetAbs)
    ) {
      warnings.push(`Refusing to promote case ${origId} outside suites directory`);
      continue;
    }

    const sourceLabel = `Case ${origId}`;
    const secretWarnings = detectSecretWarnings(rawBefore, sourceLabel);
    const valueMatch = findSecretValueMatch(rawBefore, secretList);
    if (secretWarnings.length > 0 || valueMatch) {
      summary.skippedSecrets.push({
        kind: 'case',
        id: origId,
        reason: secretWarnings.length > 0 ? 'secret_detected' : 'secret_value_match',
        ...(secretWarnings.length > 0 ? { warnings: secretWarnings } : {}),
      });
      continue;
    }
    const rejectedRef = (c.fixtures || []).find((fid) => skippedFixtureKeys.has(String(fid).toLowerCase()));
    if (rejectedRef) {
      summary.skippedSecrets.push({
        kind: 'case',
        id: origId,
        reason: 'referenced_fixture_rejected',
        fixtureId: rejectedRef,
      });
      continue;
    }

    const marker = `<!-- promoted-from: ${safeSlug}:${origId} -->`;
    const alreadyPromoted = [...suiteTexts.values()].some((text) => text.includes(marker));
    if (alreadyPromoted) {
      summary.skippedDuplicates.push({ kind: 'case', id: origId, reason: 'already_promoted', marker });
      continue;
    }

    let finalId = origId;
    const origUpper = origId.toUpperCase();
    const numericGeneric = /^E2E-\d+$/i.test(origId);
    if (numericGeneric || reservedIds.has(origUpper)) {
      finalId = generateStableCaseId({ tier, moduleName, reservedIds, now });
    }
    reservedIds.add(finalId.toUpperCase());

    let rewritten = replaceFirstCaseId(rawBefore.trim(), origId, finalId);
    rewritten = rewriteFixtureRefsInRawCase(rewritten, aliasMap);

    let existingSuiteText = suiteTexts.get(targetAbs);
    if (existingSuiteText === undefined) {
      existingSuiteText = ensureSuiteFile(targetAbs, tier, moduleName);
    }
    const separator = existingSuiteText.endsWith('\n\n')
      ? ''
      : existingSuiteText.endsWith('\n')
        ? '\n'
        : '\n\n';
    const blockLines = [];
    if (tier === 'core') {
      blockLines.push(`<!-- promoted-by: ${safeSlug} | core-addition-review -->`);
    }
    blockLines.push(marker);
    blockLines.push(rewritten);
    const blockText = `${blockLines.join('\n')}\n`;
    const nextSuiteText = `${existingSuiteText}${separator}${blockText}`;
    fs.writeFileSync(targetAbs, nextSuiteText, 'utf8');
    suiteTexts.set(targetAbs, nextSuiteText);
    reservedIds.add(finalId.toUpperCase());
    const repoRelTarget = path.relative(resolvedCwd, targetAbs).replace(/\\/g, '/');
    updatedFiles.add(repoRelTarget);
    const promotedEntry = {
      kind: 'case',
      id: origId,
      sourceId: origId,
      promotedId: finalId,
      tier,
      module: moduleName,
      promote,
      targetFile: repoRelTarget,
      marker,
      ...(tier === 'core'
        ? {
            coreAddition: true,
            reviewComment: `<!-- promoted-by: ${safeSlug} | core-addition-review -->`,
          }
        : {}),
    };
    summary.promotedCases.push(promotedEntry);
    if (tier === 'core') summary.coreAdditions.push(promotedEntry);
  }

  if (manifestWasMissing && summary.promotedCases.length > 0) manifestDirty = true;
  if (manifestDirty) {
    ensureScaffold();
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    updatedFiles.add(path.relative(resolvedCwd, manifestPath).replace(/\\/g, '/'));
  }
  summary.updatedFiles = [...updatedFiles];
  if (summary.promotedCases.length === 0 &&
      summary.promotedFixtures.length === 0 &&
      summary.dedupedFixtures.length === 0 &&
      summary.skippedSecrets.length === 0 &&
      summary.skippedDuplicates.length === 0 &&
      summary.warnings.length === 0 &&
      !manifestDirty) {
    // Scaffold may have created `.live-tests/` before finding nothing promotable; still report executed cleanly.
  }
  return summary;
}

