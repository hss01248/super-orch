import os from 'node:os';
import path from 'node:path';
import { DEFAULT_INTROSPECT_REPO_URL, getWorkflowBuildInfo } from './paths.mjs';
import { isWhitelistedSelfPath } from './worker.mjs';
import {
  findProposalById,
  findTelemetryRecordByRunId,
  readTelemetryRecords,
} from './store.mjs';

const MAX_ISSUE_URL_LENGTH = 8000;
const MAX_TITLE_LENGTH = 140;

const EXPORT_SECRET_PATTERNS = [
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

const LIKELY_PATH_ROOTS = new Set([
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
  'bin',
  'scripts',
  'skill',
  'config',
  'public',
  'assets',
  'database',
  'db',
  'migrations',
  '.super-orch',
  '.ai',
]);

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceLiteral(text, literal, replacement, { boundary = false } = {}) {
  if (!literal || typeof literal !== 'string') return text;
  const variants = boundary
    ? new Set([literal])
    : new Set([
        literal,
        literal.replace(/\\/g, '/'),
        literal.replace(/\//g, '\\'),
      ]);
  const escaped = (value) => (boundary ? `(?<![A-Za-z0-9])${escapeRegExp(value)}(?![A-Za-z0-9])` : escapeRegExp(value));
  let out = text;
  for (const variant of variants) {
    if (!variant || variant.length < 2) continue;
    try {
      out = out.replace(new RegExp(escaped(variant), 'gi'), replacement);
    } catch {
      // ignore invalid variants
    }
  }
  return out;
}

function normalizeRepoUrl(raw) {
  const value = String(raw || DEFAULT_INTROSPECT_REPO_URL)
    .trim()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  return value || DEFAULT_INTROSPECT_REPO_URL;
}

function isAllowedIssueUrl(url, repoUrl) {
  const lower = String(url || '').toLowerCase();
  const allowedPrefix = normalizeRepoUrl(repoUrl).toLowerCase();
  const defaultPrefix = 'https://github.com/hss01248/super-orch';
  const matchesPrefix = (prefix) => lower === prefix || lower.startsWith(`${prefix}/`);
  return matchesPrefix(allowedPrefix) || matchesPrefix(defaultPrefix);
}

const GENERIC_REPO_NAMES = new Set(['super-orch', 'superorch', 'app']);
const GENERIC_SLUGS = new Set(['task', 'test', 'demo', 'app']);
const GENERIC_USERNAMES = new Set(['user', 'root', 'admin']);

function collectSensitiveLiterals(opts = {}, source = {}) {
  const pathLiterals = [];
  const identifierLiterals = [];
  const addPath = (value, minLength = 2) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length < minLength) return;
    pathLiterals.push(trimmed);
  };
  const addIdentifier = (value, minLength, excluded = null) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length < minLength) return;
    if (excluded && excluded.has(trimmed.toLowerCase())) return;
    identifierLiterals.push(trimmed);
  };
  const linkedRecords = Array.isArray(source.linkedRecords)
    ? source.linkedRecords
    : Array.isArray(opts.linkedRecords)
      ? opts.linkedRecords
      : [];
  const repoName =
    opts.repoName || source.repoName || (opts.cwd ? path.basename(path.resolve(opts.cwd)) : null);
  for (const value of [
    repoName,
    ...linkedRecords.map((item) => item?.repoName),
  ]) {
    addIdentifier(value, 2, GENERIC_REPO_NAMES);
  }
  for (const value of [
    opts.slug || source.slug || null,
    ...linkedRecords.map((item) => item?.slug),
  ]) {
    addIdentifier(value, 3, GENERIC_SLUGS);
  }
  for (const value of [
    opts.archivePath || source.archivePath || null,
    ...linkedRecords.map((item) => item?.archivePath),
  ]) {
    addPath(value);
  }
  addPath(opts.cwd || null);
  try {
    const home = os.homedir();
    addPath(home);
    const username = String(opts.username || os.userInfo().username || '').trim();
    if (username) addIdentifier(username, 3, GENERIC_USERNAMES);
  } catch {
    // ignore user lookup failures
  }
  for (const envKey of ['USER', 'USERNAME', 'USERPROFILE', 'HOME']) {
    const value = process.env[envKey];
    if (!value) continue;
    if (envKey === 'USERPROFILE' || envKey === 'HOME') addPath(value);
    else addIdentifier(value, 3, GENERIC_USERNAMES);
  }
  const entries = [
    ...[...new Set(pathLiterals)].map((literal) => ({ literal, boundary: false })),
    ...[...new Set(identifierLiterals)].map((literal) => ({ literal, boundary: true })),
  ];
  // Longest first so nested paths are fully replaced before shorter tokens.
  return entries.sort((a, b) => b.literal.length - a.literal.length);
}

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
  return false;
}

const EXPORT_SAFE_UPPER_TOKENS = new Set([
  'ENV_BLOCKED',
  'NO_QUESTIONS',
  'PATCH_PLAN',
  'NEED_REPLAN',
  'ROLLBACK_AND_REPLAN',
  'AUTO_DEFAULT',
  'NEEDS_HUMAN',
  'CIRCUIT_BROKEN',
  'RE_REVIEW',
  'APPROVE',
  'REJECT',
  'PASS',
  'FAIL',
]);

function redactOpaqueExportTokens(text) {
  let out = String(text ?? '');
  out = out.replace(/\b[A-Z][A-Z0-9_]{11,}\b/g, (token) =>
    EXPORT_SAFE_UPPER_TOKENS.has(token) ? token : '[redacted-secret]',
  );
  out = out.replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, '[redacted-secret]');
  return out;
}

function redactSecretsInText(text, redactValues = []) {
  let out = String(text ?? '');
  if (Array.isArray(redactValues)) {
    const sorted = redactValues
      .filter((s) => typeof s === 'string' && s.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      out = out.split(secret).join('[redacted-secret]');
    }
  }
  for (const [pattern, replacement] of EXPORT_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = redactOpaqueExportTokens(out);
  return out;
}

function sanitizeRelativePathsInText(text) {
  let out = String(text ?? '');
  out = out.replace(
    /(?:\.{0,2}[\\/])?(?:[A-Za-z0-9_.@+-]+[\\/])+[A-Za-z0-9_.@+-]+/g,
    (match, offset, full) => {
      const before = full.slice(Math.max(0, offset - 8), offset);
      if (before.includes('://') || before.endsWith(':')) return match;
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(match)) return match;
      const norm = match.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
      if (!norm) return match;
      if (norm === 'workflow/general') return norm;
      if (isWhitelistedSelfPath(norm)) return norm;
      const first = norm.split('/')[0].toLowerCase();
      const finalSeg = norm.split('/').pop() || '';
      const hasExt = /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(finalSeg);
      const explicitPathPrefix = /^(?:\.{1,2}[\\/]|[\\/])/.test(match);
      if (LIKELY_PATH_ROOTS.has(first) || hasExt || explicitPathPrefix) {
        return '[redacted-path]';
      }
      return match;
    },
  );
  out = out.replace(
    /(?<![\w./\\-])[A-Za-z0-9_-]+\.(?:mjs|cjs|js|jsx|ts|tsx|vue|svelte|py|rb|go|java|kt|swift|php|cs|cpp|cc|c|h|hpp|rs|scala|dart|sh|bash|ps1|sql|css|scss|less|html|htm|xml|yml|yaml|toml|json|lock)\b/g,
    (match) => {
      if (isWhitelistedSelfPath(match)) return match;
      return '[redacted-path]';
    },
  );
  return out;
}

export function sanitizeExportText(rawText, opts = {}, source = {}) {
  if (rawText === null || rawText === undefined) return '';
  let out = String(rawText);
  const repoUrl = normalizeRepoUrl(opts.repoUrl || source.repoUrl);

  // Protect whitelisted super-orch repository URLs before opaque token redaction runs.
  const allowedUrls = [];
  out = out.replace(/\bhttps?:\/\/[^\s)\]"'`<>]+/gi, (url) => {
    const cleaned = url.replace(/[.,;:]+$/, '');
    const trailing = url.slice(cleaned.length);
    if (isAllowedIssueUrl(cleaned, repoUrl)) {
      const token = `__SUPERORCH_ALLOWED_URL_${allowedUrls.length}__`;
      allowedUrls.push(cleaned);
      return `${token}${trailing}`;
    }
    return `[redacted-url]${trailing}`;
  });
  out = out.replace(/\bgit@[A-Za-z0-9_.-]+:[^\s]+/g, '[redacted-url]');
  out = redactSecretsInText(out, opts.redactValues || []);

  // Strip fenced code blocks (including unclosed trailing fences), unified diff hunks and code-like lines/snippets.
  out = out.replace(/```[\s\S]*?(?:```|$)/g, '[code-block-omitted]');
  out = out.replace(/~~~[\s\S]*?(?:~~~|$)/g, '[code-block-omitted]');
  out = out.replace(
    /^diff --git[^\n]*(?:\r?\n(?:index |--- |\+\+\+ |old mode|new mode|similarity |rename |Binary files)[^\n]*)*/gm,
    '[diff-omitted]',
  );
  out = out.replace(/^@@[^\n]*@@[^\n]*(?:\r?\n(?=[ +\-\\])[^\n]*)*/gm, '[diff-omitted]');
  out = out.replace(/^(?:--- a\/|\+\+\+ b\/)[^\n]*/gm, '[diff-omitted]');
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
        /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/.test(trimmed) ||
        /\bconsole\.(?:log|error|warn)\s*\(|\brequire\s*\(|\bmodule\.exports\b/.test(trimmed);
      return isCodeLike ? '[code-snippet-omitted]' : line;
    })
    .join('\n');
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

  // Strip local absolute path shapes before relative path filtering.
  out = out.replace(/\b[A-Za-z]:[\\/][^\s"'`<>|]*/g, '[redacted-path]');
  out = out.replace(
    /(?<![\w:])\/(?:Users|home|root|tmp|var|opt|private|mnt|Volumes|workspace|srv|data|etc)\/[^\s"'`<>)]*/g,
    '[redacted-path]',
  );

  // Replace all sensitive literals (repoName, slug, archivePath, cwd, home, username).
  for (const { literal, boundary } of collectSensitiveLiterals(opts, source)) {
    out = replaceLiteral(out, literal, '[redacted-path]', { boundary });
  }

  out = sanitizeRelativePathsInText(out);
  out = out.replace(/__SUPERORCH_ALLOWED_URL_(\d+)__/g, (match, idx) => {
    const url = allowedUrls[Number(idx)];
    return url !== undefined ? url : match;
  });
  return out;
}

export function sanitizeTargetModule(rawModule, opts = {}, source = {}) {
  let value = String(rawModule ?? '').trim();
  if (!value) return 'workflow/general';
  value = sanitizeExportText(value, opts, source).trim();
  if (value === 'workflow/general') return value;
  const norm = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (isWhitelistedSelfPath(norm)) return norm;
  // If the field contained a path embedded in prose, try to find a whitelisted token.
  const match = value.match(/[A-Za-z0-9_./-]+/g) || [];
  for (const token of match) {
    const tokenNorm = token.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (isWhitelistedSelfPath(tokenNorm)) return tokenNorm;
  }
  return 'workflow/general';
}

function sanitizeStringList(list, opts, source, maxItems = 20) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => sanitizeExportText(typeof item === 'string' ? item : JSON.stringify(item ?? ''), opts, source).trim())
    .filter(Boolean)
    .slice(0, maxItems);
}

function sanitizeAnyExportValue(value, opts, source, depth = 0) {
  if (typeof value === 'string') return sanitizeExportText(value, opts, source);
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAnyExportValue(item, opts, source, depth + 1));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = sanitizeAnyExportValue(item, opts, source, depth + 1);
  }
  return out;
}

function findLinkedTelemetryRecords(proposal, opts = {}) {
  if (!proposal || !Array.isArray(proposal.runIds) || proposal.runIds.length === 0) return [];
  const wanted = new Set(
    proposal.runIds.map((id) => String(id ?? '').trim()).filter(Boolean),
  );
  if (wanted.size === 0) return [];
  const all = readTelemetryRecords({ homeDir: opts.homeDir, allEvents: true });
  const latestByRun = new Map();
  for (const rec of all) {
    const id = rec && rec.runId != null ? String(rec.runId).trim() : '';
    if (!id || !wanted.has(id)) continue;
    const prev = latestByRun.get(id);
    if (!prev) {
      latestByRun.set(id, rec);
      continue;
    }
    const prevCycle = Number(prev.deltaCycle || 0);
    const nextCycle = Number(rec.deltaCycle || 0);
    if (
      nextCycle > prevCycle ||
      (nextCycle === prevCycle && String(rec.recordedAt || '') >= String(prev.recordedAt || ''))
    ) {
      latestByRun.set(id, rec);
    }
  }
  return [...latestByRun.values()].sort((a, b) =>
    String(a.recordedAt || '').localeCompare(String(b.recordedAt || '')),
  );
}

function resolveTarget(target, opts = {}) {
  let proposal = opts.proposal || null;
  let record = opts.record || null;
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (!trimmed) throw new Error('Missing proposal id or run id');
    const foundProposal = findProposalById(trimmed, { homeDir: opts.homeDir });
    if (foundProposal) {
      proposal = foundProposal;
    } else {
      const foundRecord = findTelemetryRecordByRunId(trimmed, { homeDir: opts.homeDir });
      if (!foundRecord) throw new Error(`No proposal or run found for id: ${trimmed}`);
      record = foundRecord;
    }
  } else if (target && typeof target === 'object') {
    if (target.proposal && typeof target.proposal === 'object') {
      proposal = target.proposal;
      record = record || target.record || null;
    } else if (
      target.runId &&
      (target.healthScore !== undefined || target.metrics || target.anomalies || target.repoHash)
    ) {
      record = target;
    } else {
      proposal = target;
      record = record || target.record || null;
    }
  }
  if (!proposal && !record) {
    throw new Error('exportAnonymousIssue requires a proposal, run record, proposal id, or run id');
  }
  const linkedRecords = findLinkedTelemetryRecords(proposal, opts);
  return { proposal, record, linkedRecords };
}

function avoidSplitSurrogate(str, idx) {
  if (idx <= 0 || idx >= str.length) return idx;
  const code = str.charCodeAt(idx - 1);
  if (code >= 0xd800 && code <= 0xdbff) return idx - 1;
  return idx;
}

function truncateText(text, max) {
  const str = String(text ?? '');
  if (str.length <= max) return str;
  const end = avoidSplitSurrogate(str, Math.max(0, max - 1));
  return `${str.slice(0, end)}…`;
}

function buildIssueUrl(repoUrl, title, body) {
  const base = `${normalizeRepoUrl(repoUrl)}/issues/new`;
  const encodedTitle = encodeURIComponent(truncateText(title, MAX_TITLE_LENGTH));
  const makeUrl = (bodyText) => `${base}?title=${encodedTitle}&body=${encodeURIComponent(bodyText)}`;
  let url = makeUrl(body);
  if (url.length <= MAX_ISSUE_URL_LENGTH) {
    return { url, truncated: false, bodyUsed: body };
  }
  const suffix = '\n\n[...truncated for GitHub URL limit]';
  let lo = 0;
  let hi = body.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${body.slice(0, avoidSplitSurrogate(body, mid))}${suffix}`;
    if (makeUrl(candidate).length <= MAX_ISSUE_URL_LENGTH) lo = mid;
    else hi = mid - 1;
  }
  const bodyUsed = `${body.slice(0, avoidSplitSurrogate(body, lo))}${suffix}`;
  url = makeUrl(bodyUsed);
  return { url, truncated: true, bodyUsed };
}

export function exportAnonymousIssue(target, opts = {}) {
  if (
    target &&
    typeof target === 'object' &&
    !Array.isArray(target) &&
    (target.proposal || target.record) &&
    !Object.prototype.hasOwnProperty.call(opts || {}, 'homeDir') &&
    !Object.prototype.hasOwnProperty.call(opts || {}, 'cwd')
  ) {
    opts = { ...target, ...(opts || {}) };
  }
  const { proposal, record, linkedRecords } = resolveTarget(target, opts);
  const source = {
    repoName: proposal?.repoName || record?.repoName || opts.repoName || null,
    slug: proposal?.slug || record?.slug || opts.slug || null,
    archivePath: record?.archivePath || opts.archivePath || null,
    repoUrl: opts.repoUrl || record?.repoUrl || null,
    linkedRecords,
  };
  const sanitizeOpts = { ...opts, ...source };
  const repoUrl = normalizeRepoUrl(opts.repoUrl || source.repoUrl || DEFAULT_INTROSPECT_REPO_URL);

  let rawTitle = '';
  let rawRationale = '';
  let rawSuggested = '';
  let rawEvidence = [];
  let rawAnomalies = [];
  let rawTargetModule = '';
  let impact = '';
  let priority = '';
  let category = '';
  let confidence = '';

  if (proposal) {
    rawTitle = proposal.title || 'Workflow improvement proposal';
    rawRationale = proposal.rationale || proposal.summary || '';
    rawSuggested = proposal.suggestedChange || proposal.suggestion || '';
    rawEvidence = Array.isArray(proposal.evidence) ? proposal.evidence : [];
    rawTargetModule = proposal.targetModule || proposal.target_module || 'workflow/general';
    impact = proposal.impact || '';
    priority = proposal.priority || '';
    category = proposal.category || '';
    confidence = proposal.confidence || '';
    if (Array.isArray(proposal.anomalies)) rawAnomalies = proposal.anomalies;
    else if (proposal.anomaly) rawAnomalies = [proposal.anomaly];
    if (record && Array.isArray(record.anomalies)) rawAnomalies = record.anomalies;
  } else if (record) {
    const topAnomaly = Array.isArray(record.anomalies) ? record.anomalies[0] : null;
    rawTitle = record.title || (topAnomaly
      ? `Workflow anomaly: ${topAnomaly.code}`
      : `Workflow introspection: ${record.status || 'unknown'}`);
    rawRationale =
      record.rationale ||
      record.summary ||
      `Run status=${record.status || 'unknown'}, healthScore=${record.healthScore ?? 'n/a'}/100.`;
    rawSuggested =
      record.suggestedChange ||
      'Review the introspection anomalies and adopt the recommended workflow-level improvements.';
    rawEvidence = Array.isArray(record.evidence) ? record.evidence : [];
    rawAnomalies = Array.isArray(record.anomalies) ? record.anomalies : [];
    rawTargetModule = record.targetModule || 'workflow/general';
    rawAnomalies = rawAnomalies.map((item) => ({
      code: item.code,
      dimension: item.dimension,
      severity: item.severity,
      stage: item.stage,
      message: item.message,
      evidence: item.evidence,
    }));
  }

  const title = truncateText(
    sanitizeExportText(rawTitle, sanitizeOpts, source).replace(/\s+/g, ' ').trim() ||
      'Workflow introspection report',
    MAX_TITLE_LENGTH,
  );
  const rationale = sanitizeExportText(rawRationale, sanitizeOpts, source).trim();
  const suggestedChange = sanitizeExportText(rawSuggested, sanitizeOpts, source).trim();
  const evidence = sanitizeStringList(rawEvidence, sanitizeOpts, source);
  const targetModule = sanitizeTargetModule(rawTargetModule, sanitizeOpts, source);
  const anomalies = (Array.isArray(rawAnomalies) ? rawAnomalies : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      code: sanitizeExportText(String(item.code || ''), sanitizeOpts, source),
      dimension: sanitizeExportText(String(item.dimension || ''), sanitizeOpts, source),
      severity: sanitizeExportText(String(item.severity || ''), sanitizeOpts, source),
      stage: item.stage ? sanitizeExportText(String(item.stage), sanitizeOpts, source) : null,
      message: sanitizeExportText(String(item.message || ''), sanitizeOpts, source),
      evidence:
        item.evidence && typeof item.evidence === 'object'
          ? sanitizeAnyExportValue(item.evidence, sanitizeOpts, source)
          : sanitizeExportText(
              typeof item.evidence === 'string' ? item.evidence : JSON.stringify(item.evidence || {}),
              sanitizeOpts,
              source,
            ),
    }));

  const latestLinked = linkedRecords.length > 0 ? linkedRecords[linkedRecords.length - 1] : null;
  const runContext = record || latestLinked || {};
  const metaContext = record || proposal || {};
  const workflowVersion = metaContext.workflowVersion || latestLinked?.workflowVersion || null;
  const workflowCommit = metaContext.workflowCommit || latestLinked?.workflowCommit || null;
  const buildInfo =
    !workflowVersion || !workflowCommit ? getWorkflowBuildInfo() : null;
  const resolvedWorkflowVersion = workflowVersion || buildInfo?.workflowVersion || null;
  const resolvedWorkflowCommit = workflowCommit || buildInfo?.workflowCommit || null;
  const lines = [
    '## 背景与问题',
    '',
    rationale || '(none)',
    '',
    '## 建议改动',
    '',
    suggestedChange || '(none)',
    '',
    '## 目标模块与分类',
    '',
    `- Target Module: \`${targetModule}\``,
    ...(category ? [`- Category: \`${sanitizeExportText(category, sanitizeOpts, source)}\``] : []),
    ...(impact ? [`- Impact: \`${sanitizeExportText(impact, sanitizeOpts, source)}\``] : []),
    ...(priority ? [`- Priority: \`${sanitizeExportText(priority, sanitizeOpts, source)}\``] : []),
    ...(confidence ? [`- Confidence: \`${sanitizeExportText(confidence, sanitizeOpts, source)}\``] : []),
  ];
  if (evidence.length > 0) {
    lines.push('', '## 证据', '', ...evidence.map((item) => `- ${item}`));
  }
  if (anomalies.length > 0) {
    lines.push(
      '',
      '## 自省异常摘要',
      '',
      ...anomalies.map(
        (item) =>
          `- \`${item.code}\` [${item.dimension}/${item.severity}${item.stage ? `/${item.stage}` : ''}]: ${item.message}`,
      ),
    );
  }
  lines.push(
    '',
    '## 运行上下文（已匿名化）',
    '',
    `- Workflow Version: \`${sanitizeExportText(String(resolvedWorkflowVersion || 'unknown'), sanitizeOpts, source)}\``,
    ...(resolvedWorkflowCommit
      ? [`- Workflow Commit: \`${sanitizeExportText(String(resolvedWorkflowCommit), sanitizeOpts, source)}\``]
      : []),
    ...(runContext.status
      ? [`- Run Status: \`${sanitizeExportText(String(runContext.status), sanitizeOpts, source)}\``]
      : []),
    ...(runContext.healthScore != null ? [`- Health Score: ${runContext.healthScore}/100`] : []),
    ...(runContext.deltaCycle != null ? [`- Delta Cycle: ${runContext.deltaCycle}`] : []),
  );
  const body = `${sanitizeExportText(lines.join('\n'), sanitizeOpts, source)}\n`;
  const markdown = `# ${title}\n\n${body}`;
  const { url, truncated } = buildIssueUrl(repoUrl, title, body);
  return {
    ok: true,
    sourceType: proposal ? 'proposal' : 'run',
    id: proposal?.id || null,
    runId: record?.runId || proposal?.runId || null,
    title,
    issueTitle: title,
    body,
    issueBody: body,
    bodyMarkdown: body,
    markdown,
    issueMarkdown: markdown,
    url,
    issueUrl: url,
    githubIssueUrl: url,
    repoUrl,
    truncated,
    reminder: '请人工审阅以上匿名化 Markdown 内容后再手动提交到 GitHub Issue。',
  };
}
