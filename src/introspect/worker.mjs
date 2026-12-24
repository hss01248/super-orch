import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactSecretValues } from '../live-verify.mjs';
import { getRuntimeDir } from '../paths.mjs';
import {
  atomicWriteFile,
  atomicWriteJson,
  buildIntrospectJobId,
  getIntrospectJobsDir,
  getIntrospectReportsDir,
  resolveSuperOrchHome,
  sanitizeJobId,
} from './paths.mjs';
import {
  analyzeRunIntrospection,
} from './analyze.mjs';
import { upsertProposals } from './store.mjs';
import { killActiveChildren } from '../retry.mjs';
import { runOpencode } from '../runners/opencode.mjs';
import { normalizeIntrospectEffort } from '../config.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAX_ARTIFACT_BYTES = 8 * 1024;
const MAX_BUNDLE_BYTES = 24 * 1024;
const MAX_SNAPSHOT_BYTES = 60 * 1024;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceLiteralCaseInsensitive(text, literal, replacement, { boundary = false } = {}) {
  if (!literal || typeof literal !== 'string') return text;
  const variants = boundary
    ? new Set([literal])
    : new Set([
        literal,
        literal.replace(/\\/g, '/'),
        literal.replace(/\//g, '\\'),
      ]);
  let out = text;
  for (const variant of variants) {
    if (!variant || variant.length < 2) continue;
    try {
      const pattern = boundary
        ? `(?<![A-Za-z0-9])${escapeRegExp(variant)}(?![A-Za-z0-9])`
        : escapeRegExp(variant);
      out = out.replace(new RegExp(pattern, 'gi'), replacement);
    } catch {
      // ignore regex variant failure
    }
  }
  return out;
}

const GENERIC_SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted-secret]'],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[redacted-secret]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[redacted-secret]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-secret]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, '[redacted-secret]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '[redacted-secret]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted-secret]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[redacted-secret]'],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, '[redacted-secret]'],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, '[redacted-secret]'],
  [/\bpypi-[A-Za-z0-9_-]{16,}\b/g, '[redacted-secret]'],
  [/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1[redacted-secret]'],
  [/((?:Basic|Token)\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1[redacted-secret]'],
  [/(\/\/)[^/\s:@]*:[^/\s@]+@/g, '$1[redacted-secret]@'],
  [
    /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|密码|口令)(["']?\s*[:=：]\s*")[^"]{4,}"/gi,
    '$1$2[redacted-secret]"',
  ],
  [
    /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|密码|口令)(["']?\s*[:=：]\s*')[^']{4,}'/gi,
    "$1$2[redacted-secret]'",
  ],
  [
    /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|密码|口令)(["']?\s*[:=：]\s*["']?)[^\s"',;]{4,}/gi,
    '$1$2[redacted-secret]',
  ],
];

const SOURCE_EXT_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|vue|svelte|py|rb|go|java|kt|swift|php|cs|cpp|cc|c|h|hpp|rs|scala|dart|sh|bash|ps1|sql|css|scss|less|html|htm|xml|yml|yaml|toml|json|lock)$/i;

function isModelOrVersionIdentifier(content) {
  if (!content || content.length > 80 || /\s/.test(content)) return false;
  if (SOURCE_EXT_RE.test(content)) return false;
  if (/^v?\d+(?:\.\d+){1,3}(?:[-+][A-Za-z0-9.-]+)?$/.test(content)) return true;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(content)) return false;
  if (/\d/.test(content) && /[A-Za-z]/.test(content)) return true;
  return /^[A-Za-z0-9][A-Za-z0-9._-]+\/[A-Za-z0-9][A-Za-z0-9._-]+$/.test(content);
}

function isSafeInlineBacktickToken(content) {
  if (!content) return false;
  if (content === 'workflow/general') return true;
  if (isWhitelistedSelfPath(content)) return true;
  if (/^[a-z][a-z0-9_]{1,40}$/.test(content)) return true;
  if (isModelOrVersionIdentifier(content)) return true;
  if (WORKFLOW_FILE_NAMES.has(content)) return true;
  return false;
}

const CONTROLLED_ENUM_KEYS = new Set([
  'status',
  'mode',
  'runner',
  'step',
  'stage',
  'effort',
  'errorCategory',
  'code',
  'dimension',
  'severity',
  'kind',
  'model',
  'workflowVersion',
  'workflowCommit',
]);

const SELF_PATH_WHITELIST = [
  /^bin\/super-orch\.mjs$/,
  /^scripts\/install-skill\.mjs$/,
  /^skill\/super-orch[^/]*\/SKILL\.md$/,
  /^src\/(?:btw|cli|git-guard|introspect|live-assets|live-verify|pipeline|prompts|runners|stats)\/.+/,
  /^src\/(?:activity-reporter|archive|btw|config|git-guard|introspect|live-assets|live-verify|paths|pipeline|prd|prompts|retry|state|stats|verify)\.mjs$/,
];

const WORKFLOW_FILE_NAMES = new Set([
  'job.json',
  'bundle.json',
  'state.json',
  'summary.md',
  'report.md',
  'plan.md',
  'prd.md',
  'prd-initial.md',
  'task.md',
  'self-review.md',
  'review-1.md',
  'review-2.md',
  'review-3.md',
  'review-post-live.md',
  'replan-handoff.md',
  'e2e-report.md',
  'blocker.md',
  'run.log',
  'run.log.prev',
  'run.lock',
  'package.json',
  'package-lock.json',
  'flow.json',
  'live-verify-cases.md',
  'live-inputs.local.env',
  'introspect.json',
  'introspect-ai.md',
  'fix-1-response.md',
  'fix-2-response.md',
  'fix-3-response.md',
  'live-fix-response.md',
  'fix-post-live-response.md',
  'final-stat.txt',
]);

export function isWhitelistedSelfPath(rawPath) {
  const norm = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
  if (!norm) return false;
  if (norm.split('/').some((segment) => segment === '..' || segment === '.')) return false;
  if (/^[A-Za-z]:/.test(norm)) return false;
  return SELF_PATH_WHITELIST.some((re) => re.test(norm));
}

const WORKFLOW_UPPER_TOKENS = new Set([
  'ENV_BLOCKED',
  'NO_QUESTIONS',
  'PATCH_PLAN',
  'NEED_REPLAN',
  'RE_ROLLBACK_AND_REPLAN',
  'ROLLBACK_AND_REPLAN',
  'AUTO_DEFAULT',
  'NEEDS_HUMAN',
  'CIRCUIT_BROKEN',
  'RE_REVIEW',
  'APPROVE',
  'REJECT',
  'PASS',
  'FAIL',
  'SKIPPED',
]);

function redactOpaqueTokens(text) {
  let out = String(text ?? '');
  out = out.replace(/\b[A-Z][A-Z0-9_]{11,}\b/g, (token) =>
    WORKFLOW_UPPER_TOKENS.has(token) ? token : '[code-snippet-omitted]',
  );
  out = out.replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, '[redacted-secret]');
  return out;
}

function redactSecrets(text, redactValues) {
  let out = text;
  if (Array.isArray(redactValues) && redactValues.length > 0) {
    try {
      out = redactSecretValues(out, redactValues);
    } catch {
      // ignore redaction failures
    }
  }
  for (const [pattern, replacement] of GENERIC_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = redactOpaqueTokens(out);
  return out;
}

export function sanitizeArtifactForIntrospect(
  text,
  { cwd = null, repoName = null, slug = null, redactValues = [] } = {},
) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  out = redactSecrets(out, redactValues);

  if (repoName && typeof repoName === 'string' && repoName.trim().length >= 2) {
    out = replaceLiteralCaseInsensitive(out, repoName.trim(), '[repo]', { boundary: true });
  }
  if (
    slug &&
    typeof slug === 'string' &&
    slug.trim().length >= 3 &&
    !['task', 'demo', 'test', 'app'].includes(slug.trim().toLowerCase())
  ) {
    out = replaceLiteralCaseInsensitive(out, slug.trim(), '[slug]', { boundary: true });
  }

  // 1. Strip fenced code blocks (including unclosed trailing fences).
  out = out.replace(/```[\s\S]*?(?:```|$)/g, '[code-block-omitted]');
  out = out.replace(/~~~[\s\S]*?(?:~~~|$)/g, '[code-block-omitted]');

  // 2. Strip unified diff headers / hunks.
  out = out.replace(
    /^diff --git[^\n]*(?:\r?\n(?:index |--- |\+\+\+ |old mode|new mode|similarity |rename |Binary files)[^\n]*)*/gm,
    '[diff-omitted]',
  );
  out = out.replace(/^@@[^\n]*@@[^\n]*(?:\r?\n(?=[ +\-\\])[^\n]*)*/gm, '[diff-omitted]');
  out = out.replace(/^(?:--- a\/|\+\+\+ b\/)[^\n]*/gm, '[diff-omitted]');

  // 3. Strip code-like lines that survived (e.g. un-fenced logs).
  out = out
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      const isCodeLike =
        /^(?:const|let|var|function|class)\s+[A-Za-z_$]/.test(trimmed) ||
        /^(?:export|import)\s+/.test(trimmed) ||
        /^(?:def|public|private|protected)\s+[\w$<>\[\], .]+\s*\(/.test(trimmed) ||
        /^(?:return|await)\s+[A-Za-z_$({['"`]/.test(trimmed) ||
        /^(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/.test(trimmed) ||
        /\bconsole\.(?:log|error|warn)\s*\(|\brequire\s*\(|\bmodule\.exports\b/.test(trimmed);
      return isCodeLike ? '[code-snippet-omitted]' : line;
    })
    .join('\n');

  // 4. Strip long or code-like inline backtick snippets, keep short plain tokens.
  out = out.replace(/`([^`\n]+)`/g, (full, inner) => {
    const content = String(inner || '').trim();
    if (isSafeInlineBacktickToken(content)) return full;
    const pathLike =
      /^(?:\.{0,2}[\\/])?(?:[A-Za-z0-9_.@+-]+[\\/])+[A-Za-z0-9_.@+-]+$/.test(content) ||
      /^(?:\/|[A-Za-z]:[\\/])/.test(content);
    if (pathLike) return full;
    const codeLike =
      content.length > 24 ||
      (content.length > 16 && /^[A-Za-z_$][\w$]*$/.test(content) && /[A-Z_$]/.test(content)) ||
      /[();{}=\[\]<>]|=>|\/|\\|::|\bfunction\b|\bconst\b|\bimport\b/.test(content);
    return codeLike ? '[code-snippet-omitted]' : full;
  });

  // 5. Strip local absolute paths (cwd, home, Windows/POSIX/UNC roots) before bare filename pass.
  if (cwd && typeof cwd === 'string') {
    out = replaceLiteralCaseInsensitive(out, `${cwd.replace(/[\\/]+$/, '')}`, '[local-path]');
    out = out.replace(/\[local-path\](?:[\\/][^\s"'`<>|)]*)*/g, '[local-path]');
  }
  try {
    const home = os.homedir();
    if (home) {
      out = replaceLiteralCaseInsensitive(out, home.replace(/[\\/]+$/, ''), '[local-path]');
      out = out.replace(/\[local-path\](?:[\\/][^\s"'`<>|)]*)*/g, '[local-path]');
    }
  } catch {
    // ignore homedir failure
  }
  out = out.replace(/\\\\[A-Za-z0-9_.-]+\\[^\s"'`<>|)]*/g, '[local-path]');
  out = out.replace(/\b[A-Za-z]:[\\/][^\s"'`<>|)]*/g, '[local-path]');
  out = out.replace(
    /(?<![\w:])\/(?:Users|home|root|tmp|var|opt|private|mnt|Volumes|workspace|srv|data|etc)\/[^\s"'`<>)]*/g,
    '[local-path]',
  );

  // 6. Strip non-whitelisted business relative file paths.
  out = out.replace(
    /(?:\.{0,2}[\\/])?(?:[A-Za-z0-9_.@+-]+[\\/])+[A-Za-z0-9_.@+-]+/g,
    (match, offset, full) => {
      const before = full.slice(Math.max(0, offset - 8), offset);
      if (before.includes('://') || before.endsWith(':')) return match;
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(match)) return match;
      const norm = match.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
      if (!norm) return match;
      if (norm.startsWith('.super-orch/') || norm.startsWith('.ai/')) return match;
      if (isWhitelistedSelfPath(norm)) return match;
      const first = norm.split('/')[0].toLowerCase();
      const finalSeg = norm.split('/').pop() || '';
      const likelyRoot = new Set([
        'src',
        'app',
        'apps',
        'packages',
        'lib',
        'libs',
        'test',
        'tests',
        'docs',
        'components',
        'server',
        'client',
        'web',
        'mobile',
        'api',
        'services',
        'internal',
        'cmd',
        'pkg',
        'config',
        'public',
        'assets',
        'database',
        'db',
        'migrations',
      ]).has(first);
      const hasExt = /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(finalSeg);
      if (!likelyRoot && !hasExt) return match;
      return '[business-file]';
    },
  );
  out = out.replace(
    /(?<![\w./\\-])[A-Za-z0-9_-]+\.(?:mjs|cjs|js|jsx|ts|tsx|vue|svelte|py|rb|go|java|kt|swift|php|cs|cpp|cc|c|h|hpp|rs|scala|dart|sh|bash|ps1|sql|css|scss|less|html|htm|xml|yml|yaml|toml|json|lock)\b/g,
    (match) => {
      if (WORKFLOW_FILE_NAMES.has(match)) return match;
      if (['package.json', 'package-lock.json'].includes(match)) return match;
      return '[business-file]';
    },
  );

  return out;
}

function avoidSplitSurrogate(str, idx) {
  if (idx <= 0 || idx >= str.length) return idx;
  const code = str.charCodeAt(idx - 1);
  if (code >= 0xd800 && code <= 0xdbff) return idx - 1;
  return idx;
}

export function capTextBytes(text, maxBytes) {
  const str = String(text ?? '');
  const max = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (Buffer.byteLength(str, 'utf8') <= max) return str;
  const suffix = '\n...[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (max <= suffixBytes) {
    let out = '';
    for (const ch of str) {
      if (Buffer.byteLength(out + ch, 'utf8') > max) break;
      out += ch;
    }
    return out;
  }
  const budget = max - suffixBytes;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(str.slice(0, avoidSplitSurrogate(str, mid)), 'utf8') <= budget) lo = mid;
    else hi = mid - 1;
  }
  return `${str.slice(0, avoidSplitSurrogate(str, lo))}${suffix}`;
}

export function capTextBytesTail(text, maxBytes) {
  const str = String(text ?? '');
  const max = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (Buffer.byteLength(str, 'utf8') <= max) return str;
  const prefix = '...[truncated]\n';
  const prefixBytes = Buffer.byteLength(prefix, 'utf8');
  if (max <= prefixBytes) return capTextBytes(str, max);
  const avoidLeadingLowSurrogate = (idx) => {
    if (idx > 0 && idx < str.length) {
      const code = str.charCodeAt(idx);
      if (code >= 0xdc00 && code <= 0xdfff) return idx + 1;
    }
    return idx;
  };
  const budget = max - prefixBytes;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (Buffer.byteLength(str.slice(avoidLeadingLowSurrogate(mid)), 'utf8') <= budget) hi = mid;
    else lo = mid + 1;
  }
  return `${prefix}${str.slice(avoidLeadingLowSurrogate(lo))}`;
}

function deepSanitizeValue(
  value,
  options,
  seen = new WeakSet(),
  preserveControlledEnums = false,
) {
  if (typeof value === 'string') return sanitizeArtifactForIntrospect(value, options);
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) =>
      deepSanitizeValue(item, options, seen, preserveControlledEnums),
    );
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (preserveControlledEnums && CONTROLLED_ENUM_KEYS.has(key) && typeof item === 'string') {
      out[key] = item;
    } else {
      out[key] = deepSanitizeValue(item, options, seen, preserveControlledEnums);
    }
  }
  return out;
}

function readTailFile(filePath, maxBytes = 256 * 1024) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return '';
    if (stat.size <= maxBytes) return fs.readFileSync(filePath, 'utf8');
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
      return buf.slice(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function extractRunLogExcerpt(logText) {
  const lines = String(logText || '')
    .split(/\r?\n/)
    .filter((line) => line.trim());
  if (lines.length === 0) return '';
  const tail = lines.slice(-120);
  const errorLines = lines
    .filter((line) => /\[(?:ERR|WARN)\]|\berror\b|timed?\s*out|failed|exception/i.test(line))
    .slice(-60);
  const seenIndex = new Map();
  const merged = [];
  const tailStart = Math.max(0, lines.length - tail.length);
  for (let i = 0; i < lines.length; i += 1) {
    const isTail = i >= tailStart;
    const isError = errorLines.includes(lines[i]);
    if (!isTail && !isError) continue;
    if (seenIndex.has(i)) continue;
    seenIndex.set(i, true);
    merged.push(lines[i]);
  }
  let out = merged.join('\n');
  if (Buffer.byteLength(out, 'utf8') > MAX_ARTIFACT_BYTES) {
    const clipped = out.slice(-MAX_ARTIFACT_BYTES * 2);
    out = clipped;
  }
  return out;
}

const ARTIFACT_FILES = [
  'self-review.md',
  'review-1.md',
  'review-2.md',
  'review-3.md',
  'review-post-live.md',
  'replan-handoff.md',
  'e2e-report.md',
];

function trimBundleToFit(bundle, maxBytes) {
  let json = JSON.stringify(bundle, null, 2);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return bundle;
  const candidate = { ...bundle };
  if (Array.isArray(candidate.calls) && candidate.calls.length > 0) {
    for (const limit of [200, 100, 50, 20]) {
      if (Array.isArray(candidate.calls) && candidate.calls.length > limit) {
        candidate.calls = candidate.calls.slice(-limit);
      }
      json = JSON.stringify(candidate, null, 2);
      if (Buffer.byteLength(json, 'utf8') <= maxBytes) return candidate;
    }
  }
  const compactStrings = (value) => {
    if (typeof value === 'string') return capTextBytes(value, 240);
    if (Array.isArray(value)) return value.map(compactStrings);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = compactStrings(item);
      return out;
    }
    return value;
  };
  const compacted = compactStrings(candidate);
  json = JSON.stringify(compacted);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return compacted;
  return {
    version: 1,
    truncated: true,
    preview: capTextBytes(json, Math.max(256, maxBytes - 128)),
  };
}

export function prepareIntrospectJobSnapshot({
  cwd = process.cwd(),
  state = {},
  analysis = {},
  archiveAbsPath = null,
  config = {},
  redactValues = [],
  homeDir,
  artifactsSourceDir = null,
  repoName = null,
} = {}) {
  const resolvedHome = resolveSuperOrchHome({ homeDir });
  const runId = String(state.runId || '').trim() || `legacy-${Date.now()}`;
  const deltaCycle = Number(state.deltaCycle || 0);
  const safeRunId = buildIntrospectJobId(runId, deltaCycle);
  const slug = state.slug || 'task';
  const effectiveRepoName =
    typeof repoName === 'string' && repoName.trim()
      ? repoName.trim()
      : path.basename(path.resolve(cwd));
  const effectiveAnalysis =
    analysis && typeof analysis === 'object'
      ? analysis
      : analyzeRunIntrospection(state, { cwd, config, redactValues });
  const effectiveArchiveAbsPath =
    archiveAbsPath ||
    (state.archiveDir
      ? path.isAbsolute(String(state.archiveDir))
        ? String(state.archiveDir)
        : path.resolve(cwd, String(state.archiveDir))
      : null);
  const jobsDirResolved = path.resolve(getIntrospectJobsDir({ homeDir: resolvedHome }));
  const jobDir = path.resolve(jobsDirResolved, safeRunId);
  if (path.dirname(jobDir) !== jobsDirResolved || !safeRunId || safeRunId === '.' || safeRunId === '..') {
    throw new Error(`Unsafe introspection job id: "${runId}"`);
  }
  const workspaceDir = path.join(jobDir, 'workspace');
  const artifactsDir = path.join(workspaceDir, 'artifacts');
  try {
    if (fs.existsSync(jobDir)) fs.rmSync(jobDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup of a previously staged job directory
  }
  fs.mkdirSync(artifactsDir, { recursive: true });
  const now = new Date().toISOString();
  const sanitizeOpts = { cwd, repoName: effectiveRepoName, slug, redactValues };

  const job = {
    version: 1,
    runId,
    deltaCycle: Number.isFinite(deltaCycle) ? Math.trunc(deltaCycle) : 0,
    jobId: safeRunId,
    slug,
    repoName: effectiveRepoName,
    archiveAbsPath: effectiveArchiveAbsPath ? path.resolve(effectiveArchiveAbsPath) : null,
    coderModel:
      config?.coderModel || state?.config?.coderModel || 'opencode-go/deepseek-v4.1-flash',
    effort: normalizeIntrospectEffort(config?.introspectEffort),
    timeoutMs:
      Number.isFinite(Number(config?.introspectTimeoutMs)) && Number(config.introspectTimeoutMs) > 0
        ? Math.trunc(Number(config.introspectTimeoutMs))
        : 300_000,
    standalone: config?.standalone !== false,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };
  const jobPath = path.join(jobDir, 'job.json');
  atomicWriteJson(jobPath, job);
  const jobBytes = Buffer.byteLength(`${JSON.stringify(job, null, 2)}\n`, 'utf8');

  const rawBundle = {
    version: 1,
    runId,
    generatedAt: now,
    status: state.status || null,
    mode: state.mode || null,
    workflowVersion: state.workflowVersion || effectiveAnalysis.workflowVersion || null,
    workflowCommit: state.workflowCommit || effectiveAnalysis.workflowCommit || null,
    config: {
      neoModel: config?.neoModel || state?.config?.neoModel || null,
      coderModel: config?.coderModel || state?.config?.coderModel || null,
      neoEffort: config?.neoEffort ?? state?.config?.neoEffort ?? null,
      coderEffort: config?.coderEffort ?? state?.config?.coderEffort ?? null,
      maxAuditRounds: config?.maxAuditRounds ?? state?.config?.maxAuditRounds ?? null,
      liveVerify: config?.liveVerify !== false,
      maxReplans: config?.maxReplans ?? state?.config?.maxReplans ?? null,
    },
    introspect: effectiveAnalysis,
    steps: state.steps && typeof state.steps === 'object' ? state.steps : {},
    calls: Array.isArray(state.calls)
      ? state.calls.map((call) => ({
          step: call.step,
          stage: call.stage,
          runner: call.runner,
          model: call.model,
          effort: call.effort ?? null,
          sessionReused: Boolean(call.sessionReused),
          errorCategory: call.errorCategory ?? null,
          kind: call.kind,
          attempt: call.attempt,
          durationSec: call.durationSec,
          ok: call.ok,
          usage: call.usage,
          requestCount: call.requestCount ?? null,
          toolCount: call.toolCount ?? null,
          finishedAt: call.finishedAt || null,
          ...(call.error ? { error: call.error } : {}),
        }))
      : [],
    replans: Array.isArray(state.replans) ? state.replans : [],
    steeringHistory: Array.isArray(state.steeringHistory) ? state.steeringHistory : [],
    errorHistory: Array.isArray(state.errorHistory) ? state.errorHistory : [],
  };
  const sanitizedBundle = deepSanitizeValue(
    rawBundle,
    sanitizeOpts,
    new WeakSet(),
    true,
  );
  const fittedBundle = trimBundleToFit(sanitizedBundle, MAX_BUNDLE_BYTES);
  const bundleJson = `${JSON.stringify(fittedBundle, null, 2)}\n`;
  const bundlePath = path.join(workspaceDir, 'bundle.json');
  atomicWriteFile(bundlePath, bundleJson);
  let usedBytes = jobBytes + Buffer.byteLength(bundleJson, 'utf8');

  const artifacts = [];
  const runtimeDir = artifactsSourceDir
    ? path.resolve(artifactsSourceDir)
    : getRuntimeDirForSnapshot(cwd);
  const allArtifactNames = [...ARTIFACT_FILES];
  if (fs.existsSync(path.join(runtimeDir, 'run.log'))) allArtifactNames.push('run.log');
  const drafts = [];
  for (const fileName of allArtifactNames) {
    const srcPath = path.join(runtimeDir, fileName);
    if (!fs.existsSync(srcPath)) continue;
    let rawText = '';
    try {
      rawText = fileName === 'run.log' ? readTailFile(srcPath) : fs.readFileSync(srcPath, 'utf8');
    } catch {
      continue;
    }
    const drafted = fileName === 'run.log' ? extractRunLogExcerpt(rawText) : rawText;
    const sanitized = sanitizeArtifactForIntrospect(drafted, sanitizeOpts);
    drafts.push({ fileName, sanitized });
  }
  for (let idx = 0; idx < drafts.length; idx += 1) {
    const { fileName, sanitized } = drafts[idx];
    const remaining = MAX_SNAPSHOT_BYTES - usedBytes;
    if (remaining <= 16) continue;
    const remainingCount = Math.max(1, drafts.length - idx);
    const fairShare = Math.floor(remaining / remainingCount);
    const allowed = Math.min(MAX_ARTIFACT_BYTES, Math.max(Math.min(128, remaining), fairShare));
    const finalText = fileName === 'run.log' ? capTextBytesTail(sanitized, allowed) : capTextBytes(sanitized, allowed);
    const destPath = path.join(artifactsDir, fileName);
    atomicWriteFile(destPath, finalText);
    usedBytes += Buffer.byteLength(finalText, 'utf8');
    artifacts.push(fileName);
  }

  return {
    ok: true,
    jobId: safeRunId,
    runId,
    jobDir,
    workspaceDir,
    jobPath,
    bundlePath,
    artifactsDir,
    artifacts,
    job,
  };
}

export const createIntrospectJobSnapshot = prepareIntrospectJobSnapshot;

function getRuntimeDirForSnapshot(cwd) {
  return getRuntimeDir(cwd);
}

export function spawnIntrospectWorker(jobDir, { binPath, homeDir } = {}) {
  const absJobDir = path.resolve(jobDir);
  const bin = binPath || path.join(PACKAGE_ROOT, 'bin', 'super-orch.mjs');
  const env = { ...process.env };
  if (homeDir) env.SUPER_ORCH_HOME = resolveSuperOrchHome({ homeDir });
  const child = spawn(process.execPath, [bin, 'retro', '_worker', '--job', absJobDir], {
    cwd: absJobDir,
    env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  // Never let a detached worker launch failure surface as an uncaught 'error' event in the main CLI.
  if (child && typeof child.on === 'function') {
    child.on('error', (err) => {
      try {
        const jobPath = path.join(absJobDir, 'job.json');
        if (fs.existsSync(jobPath)) {
          const current = JSON.parse(fs.readFileSync(jobPath, 'utf8').replace(/^\uFEFF/, ''));
          atomicWriteJson(jobPath, {
            ...current,
            status: 'failed',
            finishedAt: new Date().toISOString(),
            error: `Failed to spawn introspect worker: ${err?.message || err}`,
          });
        }
        fs.appendFileSync(
          path.join(absJobDir, 'error.log'),
          `[${new Date().toISOString()}] spawn failed: ${err?.message || err}\n`,
          'utf8',
        );
      } catch {
        // best-effort worker spawn failure recording
      }
    });
  }
  child.unref();
  return child;
}

export function buildIntrospectPrompt() {
  return [
    '你是 Super-Orch 工作流自省分析员。你当前所在目录是一个隔离的临时任务目录。',
    '请只读取当前目录下的 `bundle.json` 与 `artifacts/` 中的脱敏摘要，不要访问目录外的任何路径，不要执行 shell 命令，不要修改任何文件。',
    '你的职责是诊断 **workflow 层面** 的流程、编排、提示词、状态机、重试、资源/时间/token 效率问题；不要评价或分析业务逻辑，不要引用或还原任何业务源码、diff 或私有路径。',
    '请基于证据给出可复现、可落地的改进提案，避免泛泛而谈。',
    '',
    '严格只输出一个 ```json 代码块，结构如下：',
    '```json',
    '{',
    '  "summary": "中文简要总结",',
    '  "root_causes": [',
    '    {',
    '      "title": "根因标题",',
    '      "category": "prompt_gap|state_machine|effort_routing|preflight_gate|runner_stability|task_inherent",',
    '      "evidence": ["证据1", "证据2"],',
    '      "confidence": "high|medium|low"',
    '    }',
    '  ],',
    '  "proposals": [',
    '    {',
    '      "fingerprint": "稳定去重指纹，可使用 kebab-case 或 hash",',
    '      "title": "改进提案标题",',
    '      "category": "prompt_gap|state_machine|effort_routing|preflight_gate|runner_stability|task_inherent",',
    '      "targetModule": "优先填写 super-orch 自身模块路径（如 src/pipeline/stages/finalize.mjs），否则填 workflow/general",',
    '      "impact": "time|token|quality",',
    '      "priority": "P0|P1|P2",',
    '      "confidence": "high|medium|low",',
    '      "rationale": "为什么值得改（简洁证据支撑）",',
    '      "suggestedChange": "具体改动建议"',
    '    }',
    '  ]',
    '}',
    '```',
    '在 JSON 代码块之后，可附一段简洁的中文 Markdown 总结（不要包含任何源码、diff、密钥或本地绝对路径）。',
  ].join('\n');
}

function extractBalancedJsonObjects(text) {
  const objects = [];
  const str = String(text || '');
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < str.length; j += 1) {
      const ch = str[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          objects.push(str.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return objects;
}

export function parseIntrospectModelOutput(text) {
  const raw = String(text || '');
  const candidates = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRe.exec(raw)) !== null) {
    const inner = match[1].trim();
    if (inner) candidates.push(inner);
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) candidates.push(trimmed);
  candidates.push(...extractBalancedJsonObjects(raw));

  let parsed = null;
  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (
          obj.proposals !== undefined ||
          obj.root_causes !== undefined ||
          obj.rootCauses !== undefined ||
          obj.summary !== undefined ||
          obj.diagnosis !== undefined
        ) {
          parsed = obj;
          break;
        } else if (!parsed) {
          parsed = obj;
        }
      }
    } catch {
      // keep trying later candidates
    }
  }
  if (!parsed) return { parseOk: false, parsed: null, diagnosis: null };
  const base =
    parsed.diagnosis && typeof parsed.diagnosis === 'object' ? parsed.diagnosis : parsed;
  const rawRootCauses = base.root_causes ?? base.rootCauses ?? [];
  const rootCauses = (Array.isArray(rawRootCauses) ? rawRootCauses : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const evidence = Array.isArray(item.evidence)
        ? item.evidence.map((e) => String(e ?? '').trim()).filter(Boolean)
        : item.evidence
          ? [String(item.evidence).trim()]
          : [];
      return {
        title: String(item.title || item.summary || item.cause || '').trim(),
        category: String(item.category || item.type || 'task_inherent').trim(),
        evidence,
        confidence: String(item.confidence || 'medium').trim().toLowerCase(),
      };
    })
    .filter((item) => item && (item.title || item.evidence.length > 0));
  const rawProposals = base.proposals ?? parsed.proposals ?? [];
  const proposals = (Array.isArray(rawProposals) ? rawProposals : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title || item.name || '').trim();
      const suggestedChange = String(item.suggestedChange ?? item.suggested_change ?? '').trim();
      if (!title && !suggestedChange) return null;
      return {
        fingerprint: String(item.fingerprint || item.id || '').trim(),
        title: title || suggestedChange.slice(0, 80),
        category: String(item.category || item.type || 'task_inherent').trim(),
        targetModule: String(
          item.targetModule ?? item.target_module ?? item.module ?? 'workflow/general',
        ).trim(),
        impact: String(item.impact || 'quality').trim().toLowerCase(),
        priority: String(item.priority || 'P2').trim().toUpperCase(),
        confidence: String(item.confidence || 'medium').trim().toLowerCase(),
        rationale: String(item.rationale || item.reason || '').trim(),
        suggestedChange,
      };
    })
    .filter(Boolean);
  return {
    parseOk: true,
    parsed,
    diagnosis: {
      summary: String(base.summary || parsed.summary || '').trim(),
      rootCauses,
      proposals,
    },
  };
}

function withTimeout(promise, timeoutMs) {
  const ms = Math.max(100, Math.min(3_600_000, Math.trunc(Number(timeoutMs) || 300_000)));
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        killActiveChildren();
      } catch {
        // best-effort child tree cleanup
      }
      const err = new Error(`introspect worker timed out after ${ms}ms`);
      err.errorKind = 'timeout_hard';
      err.retryable = false;
      reject(err);
    }, ms + Math.min(5000, Math.max(250, ms)));
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function formatLocalDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function safeSlugForFile(raw) {
  const cleaned = String(raw || 'task')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return cleaned || 'task';
}

function buildReportMarkdown({ job, diagnosis, rawText, parsedOk, generatedAt }) {
  const lines = [
    '# Super-Orch AI Introspection Report',
    '',
    `- **Run ID**: \`${job.runId || job.jobId || 'n/a'}\``,
    `- **Slug**: \`${job.slug || 'n/a'}\``,
    `- **Generated At**: ${generatedAt}`,
    `- **Model**: \`${job.coderModel || 'n/a'}\` (effort=\`${job.effort || 'high'}\`)`,
    `- **Structured JSON Parsed**: ${parsedOk ? 'yes' : 'no'}`,
    '',
  ];
  if (diagnosis?.summary) {
    lines.push('## 摘要', '', diagnosis.summary, '');
  }
  const rootCauses = diagnosis?.rootCauses || [];
  lines.push('## 根因分析', '');
  if (rootCauses.length === 0) {
    lines.push('- 无');
  } else {
    for (const cause of rootCauses) {
      lines.push(
        `- [${cause.category}/${cause.confidence}] ${cause.title || '(untitled)'}${cause.evidence?.length ? ` — 证据: ${cause.evidence.join('; ')}` : ''}`,
      );
    }
  }
  lines.push('', '## 改进提案', '');
  const proposals = diagnosis?.proposals || [];
  if (proposals.length === 0) {
    lines.push('- 无');
  } else {
    for (const p of proposals) {
      lines.push(
        `- [${p.priority}/${p.impact}] ${p.title} (\`${p.category}\`, target=\`${p.targetModule}\`, confidence=${p.confidence})`,
      );
      if (p.rationale) lines.push(`  - 依据: ${p.rationale}`);
      if (p.suggestedChange) lines.push(`  - 建议: ${p.suggestedChange}`);
    }
  }
  if (rawText && rawText.trim()) {
    lines.push('', '## 模型原始输出摘要', '', capTextBytes(rawText.trim(), 4096));
  }
  return `${lines.join('\n')}\n`;
}

export async function runIntrospectJob(jobDir, { opencodeRunner, homeDir } = {}) {
  const absJobDir = path.resolve(jobDir);
  const jobPath = path.join(absJobDir, 'job.json');
  let job = null;
  const writeJobUpdate = (patch) => {
    if (!job) return;
    job = { ...job, ...patch, updatedAt: new Date().toISOString() };
    try {
      atomicWriteJson(jobPath, job);
    } catch {
      // ignore local job update failure
    }
  };
  const writeErrorLog = (message) => {
    try {
      fs.mkdirSync(absJobDir, { recursive: true });
      const errorLogPath = path.join(absJobDir, 'error.log');
      fs.appendFileSync(
        errorLogPath,
        `[${new Date().toISOString()}] ${sanitizeArtifactForIntrospect(String(message || 'Unknown error'), {
          cwd: absJobDir,
          repoName: job?.repoName || null,
          slug: job?.slug || null,
        })}\n`,
        'utf8',
      );
      return errorLogPath;
    } catch {
      return null;
    }
  };

  try {
    const rawJob = fs.readFileSync(jobPath, 'utf8').replace(/^\uFEFF/, '');
    job = JSON.parse(rawJob);
    if (!job || typeof job !== 'object') throw new Error('Invalid job.json');
    writeJobUpdate({ status: 'running', pid: process.pid, startedAt: new Date().toISOString() });
    const runner = typeof opencodeRunner === 'function' ? opencodeRunner : runOpencode;
    const timeoutMs =
      Number.isFinite(Number(job.timeoutMs)) && Number(job.timeoutMs) > 0
        ? Math.min(3_600_000, Math.trunc(Number(job.timeoutMs)))
        : 300_000;
    const workspaceDir = path.join(absJobDir, 'workspace');
    const runnerCwd = fs.existsSync(workspaceDir) ? workspaceDir : absJobDir;
    const prompt = buildIntrospectPrompt();
    const res = await withTimeout(
      runner({
        cwd: runnerCwd,
        prompt,
        model: job.coderModel || 'opencode-go/deepseek-v4.1-flash',
        effort: job.effort || 'high',
        standalone: job.standalone !== false,
        title: `Super-Orch introspect ${job.runId || path.basename(absJobDir)}`,
        timeoutMs,
        idleTimeoutMs: timeoutMs,
        logger: null,
      }),
      timeoutMs,
    );
    const rawText =
      typeof res === 'string'
        ? res
        : String(
            res?.text ||
              res?.markdown ||
              (res?.structuredOutput != null ? JSON.stringify(res.structuredOutput) : ''),
          );
    if (!rawText.trim()) {
      throw new Error('opencode introspection returned empty output');
    }
    const parsedRes = parseIntrospectModelOutput(rawText);
    const sanitizeOpts = {
      cwd: absJobDir,
      repoName: job.repoName || null,
      slug: job.slug || null,
      redactValues: [],
    };
    const diagnosis = parsedRes.diagnosis
      ? deepSanitizeValue(parsedRes.diagnosis, sanitizeOpts)
      : { summary: '', rootCauses: [], proposals: [] };
    const sanitizedRaw = sanitizeArtifactForIntrospect(rawText, sanitizeOpts);
    const generatedAt = new Date().toISOString();
    const markdownRaw = buildReportMarkdown({
      job,
      diagnosis,
      rawText: sanitizedRaw,
      parsedOk: parsedRes.parseOk,
      generatedAt,
    });
    const markdown = `${sanitizeArtifactForIntrospect(markdownRaw, sanitizeOpts).trimEnd()}\n`;
    const reportsDir = getIntrospectReportsDir({ homeDir });
    fs.mkdirSync(reportsDir, { recursive: true });
    const fileStem = `${formatLocalDate(new Date())}-${safeSlugForFile(job.slug)}-${safeSlugForFile(job.jobId || job.runId || path.basename(absJobDir))}`;
    const reportPath = path.join(reportsDir, `${fileStem}.md`);
    const reportJsonPath = path.join(reportsDir, `${fileStem}.json`);
    atomicWriteFile(reportPath, markdown);
    const reportJson = {
      version: 1,
      jobId: job.jobId || job.runId || path.basename(absJobDir),
      runId: job.runId || null,
      slug: sanitizeArtifactForIntrospect(job.slug || '', sanitizeOpts),
      repoName: sanitizeArtifactForIntrospect(job.repoName || '', sanitizeOpts),
      generatedAt,
      model: job.coderModel || null,
      effort: job.effort || 'high',
      parseOk: parsedRes.parseOk,
      summary: diagnosis.summary || '',
      rootCauses: diagnosis.rootCauses || [],
      root_causes: diagnosis.rootCauses || [],
      proposals: diagnosis.proposals || [],
      usage: res && typeof res === 'object' ? res.usage || null : null,
      durationSec: res && typeof res === 'object' ? res.durationSec ?? null : null,
    };
    atomicWriteJson(reportJsonPath, reportJson);

    if (job.archiveAbsPath) {
      try {
        if (fs.existsSync(job.archiveAbsPath) && fs.statSync(job.archiveAbsPath).isDirectory()) {
          fs.writeFileSync(path.join(job.archiveAbsPath, 'introspect-ai.md'), markdown, 'utf8');
        }
      } catch {
        // archive copy-back is best-effort only
      }
    }

    let upsertResult = null;
    if (Array.isArray(diagnosis.proposals) && diagnosis.proposals.length > 0) {
      upsertResult = upsertProposals(diagnosis.proposals, {
        homeDir,
        runId: job.runId || null,
      });
    }

    writeJobUpdate({
      status: 'done',
      finishedAt: generatedAt,
      reportPath,
      reportJsonPath,
      parseOk: parsedRes.parseOk,
      error: undefined,
    });
    return {
      ok: true,
      status: 'done',
      jobDir: absJobDir,
      job,
      reportPath,
      reportJsonPath,
      reportMarkdown: markdown,
      diagnosis,
      parseOk: parsedRes.parseOk,
      proposals: upsertResult?.proposals || [],
      upsert: upsertResult
        ? { addedCount: upsertResult.addedCount, updatedCount: upsertResult.updatedCount, total: upsertResult.total }
        : null,
    };
  } catch (err) {
    const safeMessage = sanitizeArtifactForIntrospect(
      String(err?.message || err || 'Unknown error'),
      { cwd: absJobDir, repoName: job?.repoName || null, slug: job?.slug || null },
    );
    const errorLogPath = writeErrorLog(err?.stack ? `${safeMessage}\n${err.stack}` : safeMessage);
    try {
      if (!job) {
        job = {
          version: 1,
          runId: path.basename(absJobDir),
          jobId: path.basename(absJobDir),
          status: 'failed',
          error: safeMessage,
          createdAt: new Date().toISOString(),
        };
      }
      writeJobUpdate({
        status: 'failed',
        finishedAt: new Date().toISOString(),
        error: safeMessage,
      });
    } catch {
      // ignore job failure recording
    }
    return {
      ok: false,
      status: 'failed',
      error: safeMessage,
      jobDir: absJobDir,
      job,
      errorLogPath,
    };
  }
}
