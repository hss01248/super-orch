import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_LIVE_TESTS_DIR,
  getReservedLiveTestsReason,
} from '../paths.mjs';

export { DEFAULT_LIVE_TESTS_DIR };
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
export const LIVE_FIXTURE_BINARY_EXTS = new Set([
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
export const RESERVED_LIVE_TESTS_TOP_SEGMENTS = new Set(['.ai', '.git']);
export const LIVE_VERIFY_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;

export function toPosixPath(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

export function normalizeRepoRelInput(raw) {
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
export function invalidLiveTestsDirResult(invalidReason) {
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
  const reservedReason = getReservedLiveTestsReason(posixNorm);
  if (reservedReason) {
    return invalidLiveTestsDirResult(reservedReason);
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
  if (/^(?:your|example|sample|placeholder|redacted|dummy|fake|test|change[_-]?me)(?:[_\-:\s.]|$)/i.test(v)) {
    return true;
  }
  if (
    /^(?:token|tokens|credential|credentials|auth|authorization|header|secret|password)(?:[_-]?(?:xxx+|placeholder|redacted|example|sample|here|dummy|fake))?$/i.test(
      v,
    )
  ) {
    return true;
  }
  if (/^(?:xxx+|\*+)$/i.test(v)) {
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

