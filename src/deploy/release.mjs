import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_DEPLOY_DIR,
  DEFAULT_DEPLOY_RELEASES_DIR,
  DEFAULT_RUNTIME_RELEASES_DIR,
  getRuntimePath,
} from '../paths.mjs';
import { resolveConfig } from '../config.mjs';
import {
  acquireRunLock,
  ensureGitInfoExclude,
  releaseRunLock,
} from '../state.mjs';
import { redactSecretValues } from '../live-verify.mjs';
import { createGitGuard } from '../git-guard.mjs';
import { snapshotProtectedAiFiles, restoreProtectedAiFiles } from '../pipeline/guards.mjs';
import { PROMPTS } from '../prompts.mjs';
import { runOpencode, formatOpencodeModel } from '../runners/opencode.mjs';
import {
  DEFAULT_DEPLOY_TAG_PATTERN,
  collectExistingReleaseIds,
  composeDeployPlanFromAssets,
  generateReleaseId,
  loadDeployConfig,
  renderDeployTemplateVariables,
  resolveDeployEnvironmentConfig,
  resolveDeployGitInfo,
  validateDeployAssetRelPath,
} from './assets.mjs';
import { inspectDeployPlan, validateDeployPlanRelPath } from './plan.mjs';
import {
  computeDeployApprovalFingerprint,
  runDeployEngine,
  runDeployRollback,
} from './engine.mjs';
import { resolveDeployCommandEnv } from './preflight.mjs';
import { sanitizeSlug } from '../archive.mjs';

export const RELEASE_TERMINAL_STATUSES = [
  'passed',
  'failed',
  'rolled_back',
  'blocked_prior_env',
  'blocked_gate',
  'cancelled',
];

const RELEASE_STATUS_LABELS = {
  passed: '发布通过 (passed)',
  failed: '发布失败待处理 (failed)',
  rolled_back: '已回滚 (rolled_back)',
  blocked_prior_env: '前置环境阻断 (blocked_prior_env)',
  blocked_gate: '发布门控阻断/待人工确认 (blocked_gate)',
  cancelled: '已取消 (cancelled)',
};

const SENSITIVE_OUTPUT_KEYS = new Set([
  'redactValues',
  'extraEnv',
  'mergedEnv',
  'fileEnv',
  'layered',
  'layers',
  'envContext',
  'processEnv',
  'envCheckContext',
]);

function normalizeNow(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  if (typeof now === 'string' || typeof now === 'number') {
    const parsed = new Date(now);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function normalizeEnvName(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  return value;
}

function assertSafeEnvName(name) {
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    return `Invalid environment name "${name}" (expected [A-Za-z0-9._-]+)`;
  }
  return null;
}

function assertSafeReleaseId(releaseId) {
  const value = String(releaseId ?? '').trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    return `Invalid release id "${value}" (expected [A-Za-z0-9][A-Za-z0-9._-]*)`;
  }
  return null;
}

function toPosix(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

function relativeToCwd(cwd, absPath) {
  if (!absPath) return null;
  const abs = path.isAbsolute(String(absPath)) ? path.resolve(String(absPath)) : path.resolve(cwd, String(absPath));
  const rel = path.relative(cwd, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return toPosix(String(absPath));
  return toPosix(rel);
}

function getLedgerPath(cwd) {
  return path.resolve(cwd, ...DEFAULT_DEPLOY_RELEASES_DIR.split('/'), 'ledger.jsonl');
}

function getLedgerRel() {
  return `${DEFAULT_DEPLOY_RELEASES_DIR}/ledger.jsonl`;
}

function getReleaseSummaryRel(releaseId) {
  return `${DEFAULT_DEPLOY_RELEASES_DIR}/${releaseId}.md`;
}

function getReleaseRuntimeRelDir(releaseId) {
  return `${DEFAULT_RUNTIME_RELEASES_DIR}/${releaseId}`;
}

function getLatestPointerRel(envName) {
  return `${DEFAULT_RUNTIME_RELEASES_DIR}/latest-${envName}.json`;
}

function getReleaseDirAbs(cwd, releaseId) {
  return path.resolve(cwd, ...DEFAULT_RUNTIME_RELEASES_DIR.split('/'), releaseId);
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { exists: false, data: null, error: null };
    }
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return { exists: true, data: JSON.parse(raw), error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || String(err) };
  }
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeTextFile(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = String(text ?? '');
  fs.writeFileSync(filePath, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
}

function readLedger(cwd) {
  const ledgerPath = getLedgerPath(cwd);
  const records = [];
  const errors = [];
  try {
    if (fs.existsSync(ledgerPath) && fs.statSync(ledgerPath).isFile()) {
      const raw = fs.readFileSync(ledgerPath, 'utf8').replace(/^\uFEFF/, '');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object') records.push(parsed);
        } catch (err) {
          errors.push(`Ignored malformed ledger line: ${err?.message || err}`);
        }
      }
    }
  } catch (err) {
    errors.push(`Unable to read ${getLedgerRel()}: ${err?.message || err}`);
  }
  return {
    ledgerPath,
    ledgerRel: getLedgerRel(),
    exists: fs.existsSync(ledgerPath),
    records,
    errors,
  };
}

function appendLedgerRecord(cwd, record, redactValues = []) {
  const ledgerPath = getLedgerPath(cwd);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const clean = {
    releaseId: record.releaseId || null,
    env: record.env || null,
    status: record.status || null,
    blockedKind: record.blockedKind ?? null,
    failedStage: record.failedStage ?? null,
    commit: record.commit ?? null,
    previousAnchor: record.previousAnchor ?? null,
    anchorSource: record.anchorSource ?? null,
    fallbackUsed: record.fallbackUsed === true,
    branch: record.branch ?? null,
    requirementCount: Number.isFinite(Number(record.requirementCount))
      ? Number(record.requirementCount)
      : 0,
    requirementSlugs: Array.isArray(record.requirementSlugs)
      ? record.requirementSlugs.map((s) => String(s))
      : [],
    tag: record.tag ?? null,
    planFingerprint: record.planFingerprint ?? null,
    engineApprovalFingerprint: record.engineApprovalFingerprint ?? null,
    reportRelPath: record.reportRelPath ?? null,
    startedAt: record.startedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    envCheckSkipped: record.envCheckSkipped === true,
    summary: redactSecretValues(String(record.summary ?? ''), redactValues),
  };
  fs.appendFileSync(ledgerPath, `${JSON.stringify(clean)}\n`, 'utf8');
  return clean;
}

function renderReleaseSummaryMarkdown({
  releaseId,
  env,
  status,
  commit,
  branch,
  target,
  anchor = null,
  requirements = [],
  unmatchedCommits = [],
  priorEnvCheck = null,
  planFingerprint = null,
  engineApprovalFingerprint = null,
  reportRelPath = null,
  tag = null,
  envCheckSkipped = false,
  aiSummary = null,
  errors = [],
  warnings = [],
  redactValues = [],
}) {
  const safe = (value) => redactSecretValues(String(value ?? ''), redactValues);
  const lines = [
    `# Release ${releaseId || 'unknown'}`,
    '',
    `- **Release ID**: ${safe(releaseId || 'n/a')}`,
    `- **Environment**: ${safe(env || 'n/a')}`,
    `- **Target**: ${safe(target || 'n/a')}`,
    `- **Status**: ${RELEASE_STATUS_LABELS[status] || safe(status || 'n/a')}`,
    `- **Commit**: ${safe(commit || 'n/a')}`,
    `- **Branch**: ${safe(branch || 'n/a')}`,
    `- **Env Check Skipped**: ${envCheckSkipped === true ? 'true' : 'false'}`,
    `- **Plan Fingerprint**: ${safe(planFingerprint || 'n/a')}`,
    `- **Engine Approval Fingerprint**: ${safe(engineApprovalFingerprint || 'n/a')}`,
    `- **Tag**: ${safe(tag || 'none (push never automatic)')}`,
    `- **Report**: ${safe(reportRelPath || 'n/a')}`,
  ];
  if (anchor) {
    lines.push(
      `- **Anchor Commit**: ${safe(anchor.anchorCommit || anchor.previousAnchor || 'n/a')}`,
      `- **Anchor Source**: ${safe(anchor.anchorSource || 'n/a')}${anchor.fallbackUsed ? ' (首次发布兜底区间 fallback_recent_20)' : ''}`,
    );
  }
  if (priorEnvCheck && priorEnvCheck.priorEnv) {
    lines.push(
      `- **Prior Env Check**: ${safe(priorEnvCheck.priorEnv)} — ${priorEnvCheck.satisfied ? 'passed' : priorEnvCheck.required ? 'blocked (requirePriorEnv=true)' : 'warning only'}`,
    );
  }
  if (errors.length > 0) {
    lines.push('', '## Errors', '');
    for (const item of errors) lines.push(`- ${safe(item)}`);
  }
  if (warnings.length > 0) {
    lines.push('', '## Warnings', '');
    for (const item of warnings) lines.push(`- ${safe(item)}`);
  }
  if (requirements.length > 0) {
    lines.push('', '## Requirements', '');
    for (const req of requirements) {
      lines.push(`- **${safe(req.slug || req.task || 'task')}**${req.task ? ` — ${safe(req.task)}` : ''}`);
      const docs = [
        ...(req.prdFiles || []).map((p) => `PRD: ${p}`),
        ...(req.devReports || []).map((p) => `Report: ${p}`),
      ];
      if (docs.length > 0) lines.push(`  - Docs: ${docs.map(safe).join(' · ')}`);
      if (Array.isArray(req.matchedCommits) && req.matchedCommits.length > 0) {
        lines.push(`  - Commits: ${req.matchedCommits.map((h) => String(h).slice(0, 12)).join(', ')}`);
      }
    }
  }
  if (unmatchedCommits.length > 0) {
    lines.push('', '## Unmatched Commits', '');
    for (const commit of unmatchedCommits) {
      lines.push(`- \`${String(commit.hash || commit.shortHash || '').slice(0, 12)}\` ${safe(commit.subject || '')}`);
    }
  }
  if (aiSummary) {
    lines.push('', '## AI Summary (read-only)', '', safe(aiSummary));
  }
  lines.push('');
  return lines.join('\n');
}

function writeReleaseSummary(cwd, releaseId, data) {
  if (!releaseId) return null;
  const rel = getReleaseSummaryRel(releaseId);
  const abs = path.resolve(cwd, ...rel.split('/'));
  writeTextFile(abs, renderReleaseSummaryMarkdown({ releaseId, ...data }));
  return abs;
}

function sanitizeForRelease(value, redactValues = [], seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSecretValues(value, redactValues);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'function') return undefined;
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out = value.map((item) => sanitizeForRelease(item, redactValues, seen));
    seen.delete(value);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_OUTPUT_KEYS.has(key)) continue;
      if (item === undefined) continue;
      out[key] = sanitizeForRelease(item, redactValues, seen);
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

function gitExec(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 25 * 1024 * 1024,
    });
  } catch (err) {
    if (allowFail) return null;
    const msg = String(err?.stderr || err?.stdout || err?.message || err).trim();
    throw new Error(`git ${args.join(' ')} failed: ${msg}`);
  }
}

function resolveCommitRef(cwd, ref) {
  if (!ref) return null;
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

function listLocalTags(cwd) {
  try {
    const out = execFileSync(
      'git',
      ['for-each-ref', '--sort=-creatordate', '--format=%(refname:short)', 'refs/tags'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tagMatchesPattern(tag, pattern, envName) {
  if (!pattern) return false;
  const parts = String(pattern).split(/(\{\{[^}]+\}\})/);
  const source = parts
    .map((part) => {
      const m = part.match(/^\{\{\s*([A-Za-z_]+)\s*\}\}$/);
      if (!m) return escapeRegExp(part);
      const key = m[1].toUpperCase();
      if (key === 'ENV') return escapeRegExp(envName);
      if (key === 'RELEASE_ID') return '.+';
      if (key === 'COMMIT') return '[0-9a-fA-F]+';
      return '.+';
    })
    .join('');
  try {
    return new RegExp(`^${source}$`).test(tag);
  } catch {
    return false;
  }
}

function renderTagPattern(pattern, variables) {
  const source = String(pattern || DEFAULT_DEPLOY_TAG_PATTERN);
  return source.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, name) => {
    const key = String(name).toUpperCase();
    if (Object.prototype.hasOwnProperty.call(variables, key)) return String(variables[key] ?? '');
    return match;
  });
}

function getCommitInfo(cwd, hash) {
  try {
    const out = execFileSync(
      'git',
      ['show', '-s', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI', hash],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const parts = out.split('\x1f');
    if (parts.length < 5) return null;
    return {
      hash: parts[0].trim(),
      shortHash: parts[1].trim(),
      short: parts[1].trim(),
      subject: parts[2].trim(),
      message: parts[2].trim(),
      author: parts[3].trim(),
      date: parts[4].trim(),
    };
  } catch {
    return null;
  }
}

function resolveAnchor({
  cwd,
  envName,
  envConfig,
  ledger,
  since = null,
}) {
  if (since) {
    const resolved = resolveCommitRef(cwd, since);
    if (!resolved) {
      return {
        ok: false,
        error: `Invalid --since ref "${since}": cannot resolve to a commit in current git repository`,
      };
    }
    return {
      ok: true,
      anchorCommit: resolved,
      anchorRef: since,
      anchorSource: 'explicit',
      anchorTag: null,
      fallbackUsed: false,
      range: `${resolved}..HEAD`,
      commitsNewestFirst: null,
    };
  }
  const passed = ledger.records.filter((record) => record.env === envName && record.status === 'passed');
  for (let i = passed.length - 1; i >= 0; i -= 1) {
    const record = passed[i];
    if (!record?.commit) continue;
    const resolved = resolveCommitRef(cwd, record.commit);
    if (resolved) {
      return {
        ok: true,
        anchorCommit: resolved,
        anchorRef: record.releaseId || resolved,
        anchorReleaseId: record.releaseId || null,
        anchorSource: 'ledger',
        anchorTag: null,
        fallbackUsed: false,
        range: `${resolved}..HEAD`,
      };
    }
  }
  const tags = listLocalTags(cwd);
  const pattern = envConfig.tagPattern || DEFAULT_DEPLOY_TAG_PATTERN;
  const matchedTags = tags.filter(
    (tag) =>
      tagMatchesPattern(tag, pattern, envName) ||
      tag.startsWith(`deploy/${envName}/`) ||
      tag.startsWith(`release/${envName}/`),
  );
  for (const tag of matchedTags) {
    const resolved = resolveCommitRef(cwd, tag);
    if (resolved) {
      return {
        ok: true,
        anchorCommit: resolved,
        anchorRef: tag,
        anchorTag: tag,
        anchorSource: 'tag',
        fallbackUsed: false,
        range: `${resolved}..HEAD`,
      };
    }
  }
  const hashesRaw = gitExec(cwd, ['rev-list', '--max-count=21', 'HEAD'], { allowFail: true }) || '';
  const hashes = hashesRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (hashes.length === 0) {
    return { ok: false, error: 'Unable to resolve release anchor: repository has no commits' };
  }
  const commitsNewestFirst = hashes.length > 20 ? hashes.slice(0, 20) : hashes;
  const anchorCommit = hashes.length > 20 ? hashes[20] : hashes[hashes.length - 1];
  return {
    ok: true,
    anchorCommit,
    anchorRef: anchorCommit,
    anchorSource: 'fallback_recent_20',
    anchorTag: null,
    fallbackUsed: true,
    range: `fallback_recent_20:${commitsNewestFirst.length} commits -> HEAD`,
    commitsNewestFirst,
  };
}

function collectCommitsForAnchor(cwd, anchor) {
  let hashes = [];
  if (Array.isArray(anchor.commitsNewestFirst)) {
    hashes = [...anchor.commitsNewestFirst];
  } else if (anchor.anchorCommit) {
    const raw =
      gitExec(cwd, ['rev-list', `${anchor.anchorCommit}..HEAD`], { allowFail: true }) || '';
    hashes = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const commits = [];
  const seen = new Set();
  for (const hash of hashes) {
    if (!hash || seen.has(hash)) continue;
    const info = getCommitInfo(cwd, hash);
    if (!info) continue;
    seen.add(hash);
    commits.push(info);
  }
  return commits;
}

function walkStateHashes(value, out, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[0-9a-f]{7,40}$/i.test(trimmed)) out.add(trimmed.toLowerCase());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkStateHashes(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (['runId', 'slug', 'task', 'mode', 'status', 'updatedAt', 'createdAt', 'startedAt', 'finishedAt', 'archiveDir', 'cwd', 'worktreeRoot', 'repoRoot', 'branch', 'neoModel', 'coderModel', 'baseCommit', 'previousAnchor'].includes(key)) {
        continue;
      }
      walkStateHashes(item, out, depth + 1);
    }
  }
}

function listMarkdownFiles(dirAbs, cwd) {
  const out = [];
  if (!fs.existsSync(dirAbs)) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
    const abs = path.join(dirAbs, entry.name);
    out.push({ abs, rel: relativeToCwd(cwd, abs), fileName: entry.name });
  }
  return out;
}

function extractSlugFromDocName(fileName) {
  let base = String(fileName || '').replace(/\.md$/i, '').trim();
  base = base.replace(/^\d{4}-\d{2}-\d{2}-/, '');
  base = base.replace(/^\d{8}-\d{4}-/, '');
  base = base.replace(/-/g, ' ').trim();
  return sanitizeSlug(base);
}

function normalizeSlugToken(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

function correlateRequirements({ cwd, commits }) {
  const candidates = new Map();
  const ensureCandidate = (slug, seed = {}) => {
    const key = String(slug || seed.task || 'task').trim().toLowerCase() || 'task';
    if (!candidates.has(key)) {
      candidates.set(key, {
        slug: seed.slug || slug || 'task',
        task: seed.task || '',
        runId: seed.runId || null,
        archiveDir: seed.archiveDir || null,
        statePath: seed.statePath || null,
        status: seed.status || null,
        baseCommit: seed.baseCommit || null,
        finalCommit: seed.finalCommit || null,
        deployCommit: seed.deployCommit || null,
        knownHashes: new Set(),
        prdFiles: [],
        devReports: [],
        matchedCommits: [],
      });
    }
    const entry = candidates.get(key);
    for (const [k, v] of Object.entries(seed)) {
      if (v && (entry[k] === null || entry[k] === undefined || entry[k] === '')) entry[k] = v;
    }
    return entry;
  };

  const archiveRoots = [
    getRuntimePath(cwd, 'archive'),
    path.resolve(cwd, '.ai', 'archive'),
  ];
  for (const rootAbs of [...new Set(archiveRoots)]) {
    if (!fs.existsSync(rootAbs)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(rootAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const archiveAbs = path.join(rootAbs, entry.name);
      const stateAbs = path.join(archiveAbs, 'state.json');
      if (!fs.existsSync(stateAbs)) continue;
      let state = null;
      try {
        state = JSON.parse(fs.readFileSync(stateAbs, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        state = null;
      }
      if (!state || typeof state !== 'object') continue;
      const dirSlug = sanitizeSlug(entry.name.replace(/^\d{8}-\d{4}-/, ''));
      const slug = sanitizeSlug(state.slug || dirSlug || state.task || 'task');
      const candidate = ensureCandidate(slug, {
        slug,
        task: state.task || '',
        runId: state.runId || null,
        archiveDir: relativeToCwd(cwd, archiveAbs),
        statePath: relativeToCwd(cwd, stateAbs),
        status: state.status || state.deployStatus || null,
        baseCommit: typeof state.baseCommit === 'string' ? state.baseCommit : null,
        finalCommit: typeof state.finalCommit === 'string' ? state.finalCommit : null,
        deployCommit: typeof state.deployCommit === 'string' ? state.deployCommit : null,
      });
      const hashSet = new Set();
      walkStateHashes(state, hashSet);
      for (const h of hashSet) candidate.knownHashes.add(h.toLowerCase());
      const formalReportAbs = state.formalReportPath
        ? path.isAbsolute(String(state.formalReportPath))
          ? path.resolve(String(state.formalReportPath))
          : path.resolve(cwd, String(state.formalReportPath))
        : null;
      const prdAbs = state.publishedPrd?.fullPath
        ? path.isAbsolute(String(state.publishedPrd.fullPath))
          ? path.resolve(String(state.publishedPrd.fullPath))
          : path.resolve(cwd, String(state.publishedPrd.fullPath))
        : state.publishedPrd?.displayPath
          ? path.resolve(cwd, String(state.publishedPrd.displayPath))
          : null;
      if (formalReportAbs && fs.existsSync(formalReportAbs) && fs.statSync(formalReportAbs).isFile()) {
        const rel = relativeToCwd(cwd, formalReportAbs);
        if (rel && !candidate.devReports.includes(rel)) candidate.devReports.push(rel);
      }
      if (prdAbs && fs.existsSync(prdAbs) && fs.statSync(prdAbs).isFile()) {
        const rel = relativeToCwd(cwd, prdAbs);
        if (rel && !candidate.prdFiles.includes(rel)) candidate.prdFiles.push(rel);
      }
    }
  }

  const prdDirAbs = path.resolve(cwd, 'docs', 'prd');
  for (const file of listMarkdownFiles(prdDirAbs, cwd)) {
    const slug = extractSlugFromDocName(file.fileName);
    const candidate = ensureCandidate(slug, { slug });
    if (!candidate.prdFiles.includes(file.rel)) candidate.prdFiles.push(file.rel);
  }
  const reportsDirAbs = path.resolve(cwd, 'docs', 'dev-reports');
  for (const file of listMarkdownFiles(reportsDirAbs, cwd)) {
    const slug = extractSlugFromDocName(file.fileName);
    const candidate = ensureCandidate(slug, { slug });
    if (!candidate.devReports.includes(file.rel)) candidate.devReports.push(file.rel);
  }

  const docContentCache = new Map();
  const getContent = (rel) => {
    if (docContentCache.has(rel)) return docContentCache.get(rel);
    let content = '';
    try {
      const abs = path.resolve(cwd, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) content = fs.readFileSync(abs, 'utf8');
    } catch {
      content = '';
    }
    docContentCache.set(rel, content);
    return content;
  };

  for (const candidate of candidates.values()) {
    const slugNorm = normalizeSlugToken(candidate.slug);
    const docs = [...candidate.prdFiles, ...candidate.devReports];
    const docTexts = docs.map(getContent);
    for (const commit of commits) {
      let matched = false;
      if (candidate.knownHashes.has(commit.hash.toLowerCase())) matched = true;
      if (!matched && candidate.knownHashes.has(commit.shortHash.toLowerCase())) matched = true;
      for (const h of candidate.knownHashes) {
        if (h.length >= 7 && (commit.hash.toLowerCase().startsWith(h) || h.startsWith(commit.hash.toLowerCase()))) {
          matched = true;
          break;
        }
      }
      if (!matched && slugNorm && slugNorm.length >= 3) {
        const subjectNorm = normalizeSlugToken(commit.subject);
        if (subjectNorm.includes(slugNorm)) matched = true;
      }
      if (!matched && docs.length > 0) {
        for (const text of docTexts) {
          if (!text) continue;
          if (text.includes(commit.hash) || (commit.shortHash.length >= 7 && text.includes(commit.shortHash))) {
            matched = true;
            break;
          }
        }
      }
      if (matched) candidate.matchedCommits.push(commit.hash);
    }
  }

  const matchedSet = new Set();
  const requirements = [];
  for (const candidate of candidates.values()) {
    const uniqueCommits = [...new Set(candidate.matchedCommits)];
    if (uniqueCommits.length === 0) continue;
    for (const h of uniqueCommits) matchedSet.add(h);
    requirements.push({
      slug: candidate.slug,
      task: candidate.task || '',
      runId: candidate.runId || null,
      archiveDir: candidate.archiveDir || null,
      statePath: candidate.statePath || null,
      status: candidate.status || null,
      baseCommit: candidate.baseCommit || null,
      finalCommit: candidate.finalCommit || null,
      deployCommit: candidate.deployCommit || null,
      commits: uniqueCommits,
      matchedCommits: uniqueCommits,
      prdFiles: [...new Set(candidate.prdFiles)],
      devReports: [...new Set(candidate.devReports)],
      reports: [...new Set(candidate.devReports)],
      docs: {
        prd: [...new Set(candidate.prdFiles)],
        devReports: [...new Set(candidate.devReports)],
      },
    });
  }
  const order = new Map(commits.map((commit, idx) => [commit.hash, idx]));
  requirements.sort((a, b) => {
    const aMin = Math.min(...a.matchedCommits.map((h) => order.get(h) ?? 1e9));
    const bMin = Math.min(...b.matchedCommits.map((h) => order.get(h) ?? 1e9));
    return aMin - bMin;
  });
  const unmatchedCommits = commits.filter((commit) => !matchedSet.has(commit.hash));
  return { requirements, unmatchedCommits };
}

function commitsEqual(a, b) {
  const left = String(a ?? '').trim().toLowerCase();
  const right = String(b ?? '').trim().toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 7 && right.length >= 7) {
    return left.startsWith(right) || right.startsWith(left);
  }
  return false;
}

function checkPriorEnv({ envConfig, commit, ledger, envName }) {
  const priorEnv = envConfig.priorEnv || null;
  const required = Boolean(envConfig.requirePriorEnv);
  if (!priorEnv) {
    return {
      env: envName,
      priorEnv: null,
      required,
      applicable: false,
      satisfied: true,
      warning: null,
      matchedReleaseId: null,
    };
  }
  const match = [...ledger.records]
    .reverse()
    .find((record) => record.env === priorEnv && record.status === 'passed' && commitsEqual(record.commit, commit));
  const satisfied = Boolean(match);
  const warning = satisfied
    ? null
    : `Prior environment "${priorEnv}" has no passed release record for commit ${commit ? String(commit).slice(0, 12) : 'n/a'}${required ? ' (requirePriorEnv=true: hard block)' : ' (warning only)'}`;
  return {
    env: envName,
    priorEnv,
    required,
    applicable: true,
    satisfied,
    warning,
    matchedReleaseId: match?.releaseId || null,
  };
}

export function normalizeReleasePlanText(text) {
  return String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function computeReleasePlanFingerprint({ commit, env, planText }) {
  const payload = `${commit || ''}\n${env || ''}\n${normalizeReleasePlanText(planText)}`;
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function ensureReleaseExcludes(cwd, runtimeConfig) {
  try {
    ensureGitInfoExclude(cwd, {
      liveTestsDir: runtimeConfig?.liveTestsDir || '.super-orch/live-tests',
    });
  } catch {
    // best-effort git info exclude refresh
  }
}

function resolveRuntimeConfig(cwd, options = {}) {
  if (options.config && typeof options.config === 'object') {
    const cloned = { ...options.config };
    if (Number.isFinite(Number(options.deployTimeoutMs)) && Number(options.deployTimeoutMs) > 0) {
      cloned.deployTimeoutMs = Math.trunc(Number(options.deployTimeoutMs));
    }
    return cloned;
  }
  const overrides = {};
  if (Number.isFinite(Number(options.deployTimeoutMs)) && Number(options.deployTimeoutMs) > 0) {
    overrides.deployTimeoutMs = Math.trunc(Number(options.deployTimeoutMs));
  }
  try {
    return resolveConfig(cwd, overrides);
  } catch {
    return {
      coderModel: 'opencode-go/deepseek-v4.1-flash',
      coderEffort: 'max',
      liveTestsDir: '.super-orch/live-tests',
      deployTimeoutMs: overrides.deployTimeoutMs || 15 * 60 * 1000,
    };
  }
}

function readTaskDeployPlanOverride(cwd, deployPlanRel, errors) {
  if (!deployPlanRel) return { text: null, relPath: null };
  const checked = validateDeployPlanRelPath(cwd, deployPlanRel);
  if (!checked.valid) {
    errors.push(`Invalid deploy plan path "${deployPlanRel}": ${checked.reason}`);
    return { text: null, relPath: null };
  }
  if (!fs.existsSync(checked.absPath) || !fs.statSync(checked.absPath).isFile()) {
    errors.push(`Deploy plan file not found: ${checked.relPath}`);
    return { text: null, relPath: checked.relPath };
  }
  try {
    return {
      text: fs.readFileSync(checked.absPath, 'utf8').replace(/^\uFEFF/, ''),
      relPath: checked.relPath,
    };
  } catch (err) {
    errors.push(`Unable to read deploy plan ${checked.relPath}: ${err?.message || err}`);
    return { text: null, relPath: checked.relPath };
  }
}

function renderUnifiedReleasePlan({
  cwd,
  envName,
  envConfig,
  runtimeConfig,
  now,
  releaseId,
  commit,
  branch,
  deployPlanRel = null,
  taskPlanText = null,
  renderedPlanRelPath = null,
} = {}) {
  const errors = [];
  let effectiveTaskPlanText = taskPlanText;
  let effectiveDeployPlanRel = null;
  if (deployPlanRel) {
    const override = readTaskDeployPlanOverride(cwd, deployPlanRel, errors);
    effectiveDeployPlanRel = override.relPath;
    if (override.text !== null) effectiveTaskPlanText = override.text;
  }
  if (errors.length > 0) {
    return { ok: false, errors, planInfo: null, renderedText: '', releaseId };
  }
  const composed = composeDeployPlanFromAssets({
    cwd,
    envName,
    profile: envConfig.profile,
    taskPlanText: effectiveTaskPlanText,
    commit,
    branch,
    releaseId,
    branchConstraint: envConfig.branchConstraint || null,
    now,
    errors,
  });
  if (!composed.ok || composed.errors.length > 0) {
    return {
      ok: false,
      errors: [...new Set([...errors, ...composed.errors])],
      planInfo: null,
      renderedText: composed.text || '',
      composed,
      releaseId,
    };
  }
  const expectedPlanPath =
    renderedPlanRelPath || `${getReleaseRuntimeRelDir(releaseId)}/rendered-deploy-plan.md`;
  const planInfo = inspectDeployPlan(cwd, '', runtimeConfig, {
    planFileRel: expectedPlanPath,
    planTextOverride: composed.text,
    skipProfileCompose: true,
    releaseId,
    commit,
    branch,
    now,
    envName,
  });
  if (!planInfo.ready) {
    return {
      ok: false,
      errors: [...new Set([...errors, ...(planInfo.errors || [])])],
      planInfo,
      renderedText: composed.text,
      composed,
      renderedPlanRelPath: expectedPlanPath,
      releaseId,
    };
  }
  return {
    ok: true,
    errors: [],
    planInfo,
    renderedText: composed.text,
    composed,
    renderedPlanRelPath: planInfo.planFileRel || expectedPlanPath,
    releaseId,
    effectiveDeployPlanRel,
  };
}

function getAiRunner(options = {}) {
  const deps = options.deps && typeof options.deps === 'object' ? options.deps : {};
  return (
    options.runOpencode ||
    options.opencode ||
    options.aiSummaryRunner ||
    options.callOpencode ||
    deps.runOpencode ||
    deps.opencode ||
    deps.callOpencode ||
    runOpencode
  );
}

function normalizeRunnerResult(result) {
  if (typeof result === 'string') return result.trim();
  if (result && typeof result === 'object') {
    if (typeof result.text === 'string' && result.text.trim()) return result.text.trim();
    if (typeof result.summary === 'string' && result.summary.trim()) return result.summary.trim();
    if (typeof result.content === 'string' && result.content.trim()) return result.content.trim();
  }
  return '';
}

async function runReleaseAiCallback(runner, args) {
  const res = await runner(args);
  return typeof res === 'string' ? res : res?.text ?? res;
}

function buildAiSummaryPrompt({
  envName,
  target,
  commit,
  branch,
  anchor,
  requirements,
  unmatchedCommits,
  planInfo,
  priorEnvCheck,
}) {
  const reqLines = requirements.length
    ? requirements
        .map((req) => `- ${req.slug}${req.task ? `: ${req.task}` : ''}${req.prdFiles?.length ? ` (PRD ${req.prdFiles.join(', ')})` : ''}${req.devReports?.length ? ` (report ${req.devReports.join(', ')})` : ''}`)
        .join('\n')
    : '- (none matched archive/docs)';
  const commitLines = unmatchedCommits.length
    ? unmatchedCommits
        .slice(0, 30)
        .map((c) => `- ${c.shortHash || String(c.hash).slice(0, 7)} ${c.subject}`)
        .join('\n')
    : '- (none)';
  return [
    'Produce a concise release summary and risk notes in Simplified Chinese for the following deterministic release plan.',
    'STRICTLY READ-ONLY: do not modify, create, or delete ANY repository file, do not run deploy/rollback commands, and do not touch .super-orch/runtime/ or .super-orch/deploy/ artifacts.',
    'Never include secrets, credentials, tokens, or private env values. Only summarize sanitized metadata below.',
    `Environment: ${envName} (target=${target || 'unspecified'}); commit=${commit || 'n/a'}; branch=${branch || 'n/a'}.`,
    `Anchor: ${anchor?.anchorSource || 'n/a'} ${anchor?.anchorCommit || 'n/a'}${anchor?.fallbackUsed ? ' (首次发布兜底区间)' : ''}.`,
    `Prior env check: ${priorEnvCheck?.priorEnv ? `${priorEnvCheck.priorEnv} satisfied=${priorEnvCheck.satisfied} required=${priorEnvCheck.required}` : 'not configured'}.`,
    `Plan: environment=${planInfo?.metadata?.environment || 'unspecified'}; gate=${planInfo?.effectiveGate || 'gated'}; risk=${planInfo?.metadata?.riskLevel || 'low'}; deployCommands=${planInfo?.deployCommands?.length || 0}; healthCommands=${planInfo?.healthCommands?.length || 0}; rollbackCommands=${planInfo?.rollbackCommands?.length || 0}.`,
    'Matched requirements:\n' + reqLines,
    'Other commits in range:\n' + commitLines,
    'Return short Markdown bullet points: summary + risk hints (no JSON required).',
  ].join('\n');
}

async function callReadonlyAiWithGuard({
  cwd,
  git,
  stageLabel,
  redactValues,
  releaseId,
  envName,
  deployPlanRel,
  logger,
  callback,
}) {
  const { buildDeployProtectedSnapshotEntries } = await import(
    '../pipeline/stages/stage8-deploy.mjs'
  );
  const protectedEntries = buildDeployProtectedSnapshotEntries({
    cwd,
    deployPlanRel,
    release: { releaseId, env: envName },
  });
  const beforeFingerprint =
    git && typeof git.getWorkingTreeFingerprint === 'function'
      ? git.getWorkingTreeFingerprint(cwd, {
          extraExcludes: ['.super-orch/deploy/local', '.super-orch/deploy/releases'],
        })
      : null;
  const protectedSnapshot = snapshotProtectedAiFiles(cwd, protectedEntries);
  let callResult = null;
  let callError = null;
  try {
    callResult = await callback();
  } catch (err) {
    callError = err;
  }
  const restored = restoreProtectedAiFiles(cwd, protectedSnapshot, { logger, stageLabel });
  const afterFingerprint =
    git && typeof git.getWorkingTreeFingerprint === 'function'
      ? git.getWorkingTreeFingerprint(cwd, {
          extraExcludes: ['.super-orch/deploy/local', '.super-orch/deploy/releases'],
        })
      : null;
  const fingerprintChanged = Boolean(
    beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint,
  );
  if (fingerprintChanged || restored.length > 0) {
    const err = new Error(
      `DeepSeek modified repository files or protected release artifacts during ${stageLabel} (readonly release guard); restored protected files and refusing to continue release.`,
    );
    err.errorKind = 'non_retryable';
    err.kind = 'non_retryable';
    err.retryable = false;
    err.guardTriggered = true;
    err.restored = restored;
    throw err;
  }
  if (callError) throw callError;
  return callResult;
}

function makeReleaseFailureResult({
  status = 'failed',
  releaseId = null,
  env = null,
  target = null,
  commit = null,
  branch = null,
  planFingerprint = null,
  engineApprovalFingerprint = null,
  blockedKind = null,
  failedStage = null,
  errors = [],
  warnings = [],
  extra = {},
} = {}) {
  return {
    ok: status === 'passed' || status === 'rolled_back',
    status,
    terminalStatus: status,
    releaseId,
    env,
    target,
    commit,
    branch,
    planFingerprint,
    engineApprovalFingerprint,
    blockedKind,
    failedStage,
    errors: errors.map(String),
    warnings: warnings.map(String),
    ...extra,
  };
}

/**
 * Unified release plan: deterministic anchor/requirement aggregation, current template
 * rendering, dual fingerprints, preview/approval artifacts, and optional readonly AI summary.
 */
export async function runReleasePlan(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const now = normalizeNow(options.now);
  const startedAt = now.toISOString();
  const inputRedact = Array.isArray(options.redactValues) ? options.redactValues : [];
  const deployConfig = loadDeployConfig(cwd);
  const errors = [...(deployConfig.errors || [])];
  const warnings = [];
  const explicitReleaseId =
    typeof options.releaseId === 'string' && options.releaseId.trim()
      ? options.releaseId.trim()
      : null;
  const explicitReleaseIdError = explicitReleaseId ? assertSafeReleaseId(explicitReleaseId) : null;
  if (explicitReleaseIdError) errors.push(explicitReleaseIdError);
  const envName = normalizeEnvName(options.env ?? options.envName) || deployConfig.defaultEnv;
  const envNameError = assertSafeEnvName(envName);
  if (envNameError) errors.push(envNameError);
  const envConfig = resolveDeployEnvironmentConfig(deployConfig, envName);
  const runtimeConfig = resolveRuntimeConfig(cwd, options);
  const git = options.git || createGitGuard();
  ensureReleaseExcludes(cwd, runtimeConfig);
  const gitInfo = resolveDeployGitInfo(cwd);
  if (!gitInfo.commit) {
    errors.push('Unable to resolve current git HEAD commit for unified release plan');
  }
  const ledger = readLedger(cwd);
  const errorsCombined = [...errors];
  const existingIds = collectExistingReleaseIds(cwd);
  const releaseId =
    explicitReleaseId && !explicitReleaseIdError
      ? explicitReleaseId
      : generateReleaseId({ cwd, commit: gitInfo.commit, now, existingIds });
  if (errorsCombined.length === 0) {
    const rendered = renderUnifiedReleasePlan({
      cwd,
      envName,
      envConfig,
      runtimeConfig,
      now,
      releaseId,
      commit: gitInfo.commit,
      branch: gitInfo.branch,
      deployPlanRel: options.deployPlan || null,
    });
    if (!rendered.ok) {
      errorsCombined.push(...rendered.errors);
    } else {
      const anchor = resolveAnchor({
        cwd,
        envName,
        envConfig,
        ledger,
        since: options.since || null,
      });
      if (!anchor.ok) {
        errorsCombined.push(anchor.error);
      } else {
        const commits = collectCommitsForAnchor(cwd, anchor);
        const { requirements, unmatchedCommits } = correlateRequirements({ cwd, commits });
        const priorEnvCheck = checkPriorEnv({
          envConfig,
          commit: gitInfo.commit,
          ledger,
          envName,
        });
        if (priorEnvCheck.warning) warnings.push(priorEnvCheck.warning);
        const envCtx = resolveDeployCommandEnv(cwd, rendered.planInfo, runtimeConfig, {
          processEnv: {
            ...(options.processEnv || process.env || {}),
            ...(options.extraEnv && typeof options.extraEnv === 'object' ? options.extraEnv : {}),
          },
          mainRepoRoot: options.mainRepoRoot || null,
          envName,
        });
        const redactValues = [
          ...new Set([
            ...inputRedact,
            ...(Array.isArray(envCtx.redactValues) ? envCtx.redactValues : []),
          ]),
        ];
        const target = rendered.planInfo.metadata?.environment || 'unspecified';
        const planFingerprint = computeReleasePlanFingerprint({
          commit: gitInfo.commit,
          env: envName,
          planText: rendered.renderedText,
        });
        const engineApprovalFingerprint = computeDeployApprovalFingerprint({
          commit: gitInfo.commit,
          target,
          gate: rendered.planInfo.effectiveGate,
          planInfo: { ...rendered.planInfo, planFileRel: rendered.renderedPlanRelPath },
        });
        const runtimeOutDirRel = getReleaseRuntimeRelDir(releaseId);
        const releaseDirAbs = getReleaseDirAbs(cwd, releaseId);
        const renderedPlanRelPath = rendered.renderedPlanRelPath;
        const renderedPlanAbs = path.resolve(cwd, ...renderedPlanRelPath.split('/'));
        const previewRelPath = `${runtimeOutDirRel}/deploy-preview.md`;
        const approvalRelPath = `${runtimeOutDirRel}/approval.json`;
        const latestPointerRel = getLatestPointerRel(envName);
        const latestPointerAbs = path.resolve(cwd, ...latestPointerRel.split('/'));
        fs.mkdirSync(releaseDirAbs, { recursive: true });
        writeTextFile(renderedPlanAbs, rendered.renderedText);
        const previewPath = (
          await import('./runner.mjs')
        ).writeDeployPreview(
          cwd,
          {
            planInfo: rendered.planInfo,
            commit: gitInfo.commit,
            branch: gitInfo.branch,
            target,
            now,
            planFileRel: renderedPlanRelPath,
            redactValues,
          },
          { outDir: runtimeOutDirRel },
        );
        const generatedAt = now.toISOString();
        const pointerData = {
          releaseId,
          env: envName,
          commit: gitInfo.commit,
          planFingerprint,
          engineApprovalFingerprint,
          renderedPlanRelPath,
          deployPlanRel: rendered.effectiveDeployPlanRel || null,
          generatedAt,
        };
        const approvalData = {
          releaseId,
          env: envName,
          commit: gitInfo.commit,
          planFingerprint,
          engineApprovalFingerprint,
          renderedPlanRelPath,
          deployPlanRel: rendered.effectiveDeployPlanRel || null,
          target,
          generatedAt,
          approvedAt: null,
          consumed: false,
          anchor,
          requirements,
          unmatchedCommits,
          priorEnvCheck,
        };
        writeJsonFile(latestPointerAbs, pointerData);
        writeJsonFile(path.resolve(cwd, ...approvalRelPath.split('/')), approvalData);
        let aiSummary = null;
        if (options.aiSummary === true) {
          const model =
            envConfig.aiSummary?.model ||
            deployConfig.aiSummary?.model ||
            runtimeConfig.coderModel ||
            'opencode-go/deepseek-v4.1-flash';
          const effort =
            envConfig.aiSummary?.effort ||
            deployConfig.aiSummary?.effort ||
            runtimeConfig.coderEffort ||
            null;
          const prompt = buildAiSummaryPrompt({
            envName,
            target,
            commit: gitInfo.commit,
            branch: gitInfo.branch,
            anchor,
            requirements,
            unmatchedCommits,
            planInfo: rendered.planInfo,
            priorEnvCheck,
          });
          const runner = getAiRunner(options);
          const timeoutMs = Math.min(
            Number(runtimeConfig.stepTimeoutMs) || 5 * 60 * 1000,
            5 * 60 * 1000,
          );
          try {
            const rawResult = await callReadonlyAiWithGuard({
              cwd,
              git,
              stageLabel: 'release_ai_summary',
              redactValues,
              releaseId,
              envName,
              deployPlanRel: renderedPlanRelPath,
              logger: options.logger || null,
              callback: () =>
                runner({
                  cwd,
                  prompt,
                  title: 'Super-Orch release_ai_summary',
                  model,
                  effort,
                  timeoutMs,
                  redactValues,
                  logger: options.logger || null,
                }),
            });
            const normalized = normalizeRunnerResult(rawResult);
            aiSummary = normalized ? redactSecretValues(normalized, redactValues) : null;
          } catch (err) {
            const guardMessage = redactSecretValues(
              err?.message || String(err),
              redactValues,
            );
            const failed = makeReleaseFailureResult({
              status: 'failed',
              releaseId,
              env: envName,
              target,
              commit: gitInfo.commit,
              branch: gitInfo.branch,
              planFingerprint,
              engineApprovalFingerprint,
              blockedKind: err?.guardTriggered ? 'ai_guard_violation' : 'ai_summary_failed',
              failedStage: 'ai_summary',
              errors: [guardMessage],
              warnings,
              extra: {
                env: envName,
                renderedPlanRelPath,
                runtimeOutDir: runtimeOutDirRel,
                previewPath,
                previewRelPath,
                latestPointerPath: latestPointerAbs,
                latestPointerRel,
                approvalPath: path.resolve(cwd, ...approvalRelPath.split('/')),
                guardTriggered: Boolean(err?.guardTriggered),
                repaired: Array.isArray(err?.restored) ? err.restored : [],
              },
            });
            failed.planInfo = rendered.planInfo;
            return sanitizeForRelease(failed, redactValues);
          }
        }
        const envCheck = {
          ok: envCtx.missingEnvKeys.length === 0,
          envName,
          requiredEnvKeys: envCtx.requiredEnvKeys || [],
          missingEnvKeys: [...envCtx.missingEnvKeys],
          envLayersEnabled: Boolean(envCtx.enabledDeployLayers),
        };
        if (aiSummary) {
          try {
            writeJsonFile(path.resolve(cwd, ...approvalRelPath.split('/')), {
              ...approvalData,
              aiSummary,
            });
          } catch {
            // best-effort approval metadata enrichment
          }
        }
        const result = {
          ok: true,
          status: 'planned',
          plannedAt: generatedAt,
          releaseId,
          env: envName,
          target,
          commit: gitInfo.commit,
          branch: gitInfo.branch,
          anchor,
          anchorSource: anchor.anchorSource,
          anchorTag: anchor.anchorTag || null,
          previousAnchor: anchor.anchorCommit || null,
          fallbackUsed: anchor.fallbackUsed === true,
          commits,
          requirements,
          unmatchedCommits,
          requirementCount: requirements.length,
          requirementSlugs: requirements.map((req) => req.slug),
          priorEnvCheck,
          envCheck,
          planFingerprint,
          engineApprovalFingerprint,
          renderedPlanRelPath,
          deployPlanRel: rendered.effectiveDeployPlanRel || null,
          runtimeOutDir: runtimeOutDirRel,
          previewPath,
          previewRelPath,
          approvalPath: path.resolve(cwd, ...approvalRelPath.split('/')),
          approvalRelPath,
          latestPointerPath: latestPointerAbs,
          latestPointerRel,
          planInfo: rendered.planInfo,
          deployInfo: rendered.planInfo,
          aiSummary,
          warnings,
          errors: [],
        };
        return sanitizeForRelease(result, redactValues);
      }
    }
  }
  const failed = makeReleaseFailureResult({
    status: 'blocked',
    releaseId,
    env: envName,
    commit: gitInfo.commit,
    branch: gitInfo.branch,
    blockedKind: 'release_plan_invalid',
    errors: [...new Set(errorsCombined)],
    warnings,
  });
  return sanitizeForRelease(failed, inputRedact);
}

function readLatestPointer(cwd, envName) {
  const rel = getLatestPointerRel(envName);
  const abs = path.resolve(cwd, ...rel.split('/'));
  const res = readJsonFileSafe(abs);
  return { ...res, rel, abs };
}

function resolveApprovalBinding({
  pointer,
  approval,
  currentCommit,
  currentPlanFingerprint,
  currentEngineApprovalFingerprint,
}) {
  const reasons = [];
  if (!pointer || typeof pointer !== 'object') {
    reasons.push('release plan pointer missing');
    return { ok: false, reasons, blockedKind: 'release_plan_missing' };
  }
  if (!approval || typeof approval !== 'object') {
    reasons.push('approval.json missing or invalid');
    return { ok: false, reasons, blockedKind: 'release_approval_missing' };
  }
  if (approval.consumed === true) {
    reasons.push('single-use approval already consumed; run `super-orch release plan` again');
    return { ok: false, reasons, blockedKind: 'release_approval_consumed' };
  }
  if (pointer.env && pointer.env !== approval.env) {
    reasons.push('latest pointer env mismatch');
  }
  if (pointer.commit !== currentCommit) {
    reasons.push(`commit changed: planned=${String(pointer.commit || '').slice(0, 12)} current=${String(currentCommit || '').slice(0, 12)}`);
  }
  if (pointer.planFingerprint !== currentPlanFingerprint) {
    reasons.push('planFingerprint drift');
  }
  if (pointer.engineApprovalFingerprint !== currentEngineApprovalFingerprint) {
    reasons.push('engineApprovalFingerprint drift');
  }
  if (
    approval.releaseId !== pointer.releaseId ||
    approval.commit !== pointer.commit ||
    approval.planFingerprint !== pointer.planFingerprint ||
    approval.engineApprovalFingerprint !== pointer.engineApprovalFingerprint
  ) {
    reasons.push('approval binding does not match latest pointer');
  }
  if (
    approval.renderedPlanRelPath &&
    pointer.renderedPlanRelPath &&
    approval.renderedPlanRelPath !== pointer.renderedPlanRelPath
  ) {
    reasons.push('renderedPlanRelPath mismatch');
  }
  return {
    ok: reasons.length === 0,
    reasons,
    blockedKind: reasons.length > 0 ? 'release_fingerprint_drift' : null,
  };
}

function buildTagAndCommitResult({
  cwd,
  envName,
  envConfig,
  releaseId,
  commit,
  branch,
  autoTag,
  shouldCommit,
}) {
  const warnings = [];
  let tag = null;
  if (autoTag) {
    const pattern = envConfig.tagPattern || DEFAULT_DEPLOY_TAG_PATTERN;
    const tagName = renderTagPattern(pattern, {
      ENV: envName,
      COMMIT: commit || '',
      BRANCH: branch || '',
      RELEASE_ID: releaseId,
    }).trim();
    const formatCheck = gitExec(cwd, ['check-ref-format', `refs/tags/${tagName}`], {
      allowFail: true,
    });
    if (!tagName || formatCheck === null) {
      warnings.push(`autoTag skipped: invalid local tag name "${tagName}"`);
    } else {
      const existing = resolveCommitRef(cwd, `refs/tags/${tagName}`);
      if (existing) {
        warnings.push(`autoTag skipped: local tag already exists: ${tagName}`);
        tag = tagName;
      } else {
        try {
          gitExec(cwd, ['tag', tagName, commit || 'HEAD']);
          tag = tagName;
        } catch (err) {
          warnings.push(`autoTag failed for ${tagName}: ${err?.message || err}`);
        }
      }
    }
  }
  let commitResult = { committed: false, hash: null, subject: null };
  if (shouldCommit) {
    try {
      gitExec(cwd, ['add', '-A', '--', DEFAULT_DEPLOY_RELEASES_DIR]);
      const staged = gitExec(cwd, ['diff', '--cached', '--name-only', '--', DEFAULT_DEPLOY_RELEASES_DIR], {
        allowFail: true,
      });
      if (staged && staged.trim()) {
        const subject = `chore(release): record ${releaseId}`;
        gitExec(cwd, [
          'commit',
          '--no-verify',
          '-m',
          subject,
          '--',
          DEFAULT_DEPLOY_RELEASES_DIR,
        ]);
        const hash = gitExec(cwd, ['rev-parse', '--verify', 'HEAD'], { allowFail: true });
        commitResult = { committed: true, hash: hash ? hash.trim() : null, subject };
      } else {
        commitResult = {
          committed: false,
          hash: null,
          subject: null,
          skippedReason: 'no_changes',
        };
      }
    } catch (err) {
      warnings.push(`--commit failed: ${err?.message || err}`);
    }
  }
  return { tag, commitResult, warnings };
}

async function buildReleaseAiCallbacks({
  cwd,
  options,
  runtimeConfig,
  planInfo,
  releaseId,
  envName,
  renderedPlanRelPath,
  commit,
  branch,
  redactValues,
  git,
}) {
  const runner = getAiRunner(options);
  const model = options.coderModel || runtimeConfig.coderModel || 'opencode-go/deepseek-v4.1-flash';
  const effort = options.coderEffort ?? runtimeConfig.coderEffort ?? null;
  const timeoutMs = Math.min(Number(runtimeConfig.stepTimeoutMs) || 5 * 60 * 1000, 5 * 60 * 1000);
  const wrap = (stageLabel, callback) => async (context = {}) => {
    return callReadonlyAiWithGuard({
      cwd,
      git,
      stageLabel,
      redactValues,
      releaseId,
      envName,
      deployPlanRel: renderedPlanRelPath,
      logger: options.logger || null,
      callback: () =>
        callback(context),
    });
  };
  let onAiCheck = options.onAiCheck || null;
  let onDiagnose = options.onDiagnose || null;
  if (typeof onAiCheck === 'function') {
    onAiCheck = wrap('release_ai_check', onAiCheck);
  } else if (planInfo?.aiCheck && planInfo?.aiDiagnose) {
    onAiCheck = wrap('release_ai_check', (context = {}) =>
      runReleaseAiCallback(runner, {
        cwd,
        prompt: PROMPTS.coderDeployAiCheck({
          aiCheck: context.aiCheck || planInfo.aiCheck,
          metadata: context.metadata || planInfo.metadata || {},
          target: context.target || planInfo.metadata?.environment || 'unspecified',
          commit: context.commit || commit,
          branch: context.branch || branch,
          planFileRel: context.planFileRel || renderedPlanRelPath,
          deploySteps: context.deploySteps || [],
          healthSteps: context.healthSteps || [],
        }),
        title: 'Super-Orch release_ai_check',
        model,
        effort,
        timeoutMs,
        redactValues,
        logger: options.logger || null,
      }),
    );
  }
  if (typeof onDiagnose === 'function') {
    onDiagnose = wrap('release_diagnose', onDiagnose);
  } else if (planInfo?.aiDiagnose) {
    onDiagnose = wrap('release_diagnose', (context = {}) =>
      runReleaseAiCallback(runner, {
        cwd,
        prompt: PROMPTS.coderDeployDiagnose({
          failedStage: context.failedStage,
          failedCommand: context.failedCommand,
          exitCode: context.exitCode,
          timedOut: context.timedOut,
          errors: context.errors || [],
          metadata: context.metadata || planInfo.metadata || {},
          target: context.target || planInfo.metadata?.environment || 'unspecified',
          commit: context.commit || commit,
          branch: context.branch || branch,
          planFileRel: context.planFileRel || renderedPlanRelPath,
          deploySteps: context.deploySteps || [],
          healthSteps: context.healthSteps || [],
        }),
        title: 'Super-Orch release_diagnose',
        model,
        effort,
        timeoutMs,
        redactValues,
        logger: options.logger || null,
      }),
    );
  }
  return { onAiCheck, onDiagnose };
}

/**
 * Unified release execution: uses run.lock, reuses latest pointer releaseId/renderedPlan path,
 * verifies dual fingerprints + single-use approval, enforces prior-env progression check,
 * writes ledger/summary, optional local tag and explicit local ledger commit.
 */
export async function runReleaseExecute(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const now = normalizeNow(options.now);
  const startedAt = now.toISOString();
  const inputRedact = Array.isArray(options.redactValues) ? options.redactValues : [];
  const deployConfig = loadDeployConfig(cwd);
  const envName = normalizeEnvName(options.env ?? options.envName) || deployConfig.defaultEnv;
  const envNameError = assertSafeEnvName(envName);
  if (envNameError || (deployConfig.errors || []).length > 0) {
    return sanitizeForRelease(
      makeReleaseFailureResult({
        status: 'failed',
        env: envName,
        blockedKind: envNameError ? 'invalid_env_name' : 'deploy_config_invalid',
        failedStage: 'preflight',
        errors: [...(envNameError ? [envNameError] : []), ...(deployConfig.errors || [])],
      }),
      inputRedact,
    );
  }
  const envConfig = resolveDeployEnvironmentConfig(deployConfig, envName);
  const runtimeConfig = resolveRuntimeConfig(cwd, options);
  const git = options.git || createGitGuard();
  ensureReleaseExcludes(cwd, runtimeConfig);
  const logger = options.logger || null;
  const liveTestsDir = runtimeConfig.liveTestsDir || '.super-orch/live-tests';
  acquireRunLock(cwd, { mode: 'release', liveTestsDir });
  try {
    const gitInfo = resolveDeployGitInfo(cwd);
    const currentCommit = gitInfo.commit;
    const branch = gitInfo.branch;
    const ledger = readLedger(cwd);
    const pointerInfo = readLatestPointer(cwd, envName);
    if (!pointerInfo.exists || !pointerInfo.data || typeof pointerInfo.data !== 'object') {
      const releaseId = generateReleaseId({ cwd, commit: currentCommit, now });
      const prior = checkPriorEnv({ envConfig, commit: currentCommit, ledger, envName });
      const record = appendLedgerRecord(
        cwd,
        {
          releaseId,
          env: envName,
          status: 'blocked_gate',
          blockedKind: 'release_plan_missing',
          failedStage: 'plan_lookup',
          commit: currentCommit,
          branch,
          previousAnchor: null,
          anchorSource: null,
          fallbackUsed: false,
          requirementCount: 0,
          requirementSlugs: [],
          tag: null,
          planFingerprint: null,
          engineApprovalFingerprint: null,
          reportRelPath: null,
          startedAt,
          finishedAt: new Date().toISOString(),
          envCheckSkipped: false,
          summary: `blocked_gate: missing release plan pointer ${pointerInfo.rel}; run super-orch release plan --env ${envName}`,
        },
        inputRedact,
      );
      const failed = makeReleaseFailureResult({
        status: 'blocked_gate',
        releaseId,
        env: envName,
        commit: currentCommit,
        branch,
        blockedKind: 'release_plan_missing',
        failedStage: 'plan_lookup',
        errors: [
          `Release plan pointer not found: ${pointerInfo.rel}. Run \`super-orch release plan --env ${envName}\` and review the preview before running release.`,
        ],
        extra: {
          priorEnvCheck: prior,
          ledgerRecord: record,
          ledgerPath: getLedgerPath(cwd),
          ledgerRel: getLedgerRel(),
        },
      });
      return sanitizeForRelease(failed, inputRedact);
    }
    const pointer = pointerInfo.data;
    const releaseId = String(pointer.releaseId || '').trim();
    const pointerErrors = [];
    const releaseIdError = assertSafeReleaseId(releaseId);
    if (releaseIdError) {
      pointerErrors.push(releaseIdError);
    }
    const safeReleaseId = releaseIdError ? null : releaseId;
    const pointerRenderedPath = String(pointer.renderedPlanRelPath || '').trim();
    if (!pointerRenderedPath) {
      pointerErrors.push('latest pointer missing renderedPlanRelPath');
    } else {
      const checkedPointerPath = validateDeployPlanRelPath(cwd, pointerRenderedPath);
      if (!checkedPointerPath.valid) {
        pointerErrors.push(`invalid renderedPlanRelPath: ${checkedPointerPath.reason}`);
      } else if (
        safeReleaseId &&
        checkedPointerPath.relPath !== `${getReleaseRuntimeRelDir(safeReleaseId)}/rendered-deploy-plan.md`
      ) {
        pointerErrors.push('latest pointer renderedPlanRelPath does not match releaseId runtime directory');
      }
    }
    if (pointer.env && pointer.env !== envName) pointerErrors.push('latest pointer env mismatch');
    const releaseDirAbs = getReleaseDirAbs(cwd, safeReleaseId || '__invalid_release_id__');
    const approvalAbs = path.join(releaseDirAbs, 'approval.json');
    const approvalInfo = readJsonFileSafe(approvalAbs);
    const approval = approvalInfo.data && typeof approvalInfo.data === 'object' ? approvalInfo.data : null;
    const runtimeOutDirRel = getReleaseRuntimeRelDir(safeReleaseId || '__invalid_release_id__');
    const plannedDeployPlanRel = pointer.deployPlanRel ?? approval?.deployPlanRel ?? null;
    const effectiveDeployPlanRel = options.deployPlan ?? plannedDeployPlanRel;
    let rendered = null;
    let driftReasons = [...pointerErrors];
    if (
      options.deployPlan &&
      plannedDeployPlanRel &&
      toPosix(String(options.deployPlan).trim()).replace(/^\.\/+/, '') !==
        toPosix(String(plannedDeployPlanRel).trim()).replace(/^\.\/+/, '')
    ) {
      driftReasons.push(
        `deployPlan differs from planned release: planned=${plannedDeployPlanRel} explicit=${options.deployPlan}`,
      );
    }
    if (driftReasons.length === 0) {
      rendered = renderUnifiedReleasePlan({
        cwd,
        envName,
        envConfig,
        runtimeConfig,
        now,
        releaseId,
        commit: currentCommit,
        branch,
        deployPlanRel: effectiveDeployPlanRel,
        renderedPlanRelPath: pointerRenderedPath,
      });
      if (!rendered.ok) {
        driftReasons.push(...rendered.errors);
      }
    }
    let currentPlanFingerprint = null;
    let currentEngineFingerprint = null;
    if (driftReasons.length === 0 && rendered?.ok) {
      const renderedAbs = path.resolve(cwd, ...pointerRenderedPath.split('/'));
      if (fs.existsSync(renderedAbs) && fs.statSync(renderedAbs).isFile()) {
        try {
          const diskText = fs.readFileSync(renderedAbs, 'utf8');
          if (normalizeReleasePlanText(diskText) !== normalizeReleasePlanText(rendered.renderedText)) {
            driftReasons.push('rendered-deploy-plan.md on disk differs from current template render');
          }
        } catch (err) {
          driftReasons.push(`unable to read rendered-deploy-plan.md: ${err?.message || err}`);
        }
      }
      currentPlanFingerprint = computeReleasePlanFingerprint({
        commit: currentCommit,
        env: envName,
        planText: rendered.renderedText,
      });
      const target = rendered.planInfo.metadata?.environment || 'unspecified';
      currentEngineFingerprint = computeDeployApprovalFingerprint({
        commit: currentCommit,
        target,
        gate: rendered.planInfo.effectiveGate,
        planInfo: { ...rendered.planInfo, planFileRel: pointerRenderedPath },
      });
      const binding = resolveApprovalBinding({
        pointer,
        approval,
        currentCommit,
        currentPlanFingerprint,
        currentEngineApprovalFingerprint: currentEngineFingerprint,
      });
      if (!binding.ok) {
        driftReasons.push(...binding.reasons);
      }
    }
    const metaAnchor = approval?.anchor || null;
    const metaRequirements = Array.isArray(approval?.requirements) ? approval.requirements : [];
    const metaUnmatched = Array.isArray(approval?.unmatchedCommits) ? approval.unmatchedCommits : [];
    const metaPrior = approval?.priorEnvCheck || null;
    const baseRecordFields = {
      releaseId: safeReleaseId,
      env: envName,
      commit: currentCommit,
      branch,
      previousAnchor: metaAnchor?.anchorCommit || null,
      anchorSource: metaAnchor?.anchorSource || null,
      fallbackUsed: metaAnchor?.fallbackUsed === true,
      requirementCount: metaRequirements.length,
      requirementSlugs: metaRequirements.map((req) => req.slug),
      planFingerprint: pointer.planFingerprint || currentPlanFingerprint || null,
      engineApprovalFingerprint: pointer.engineApprovalFingerprint || currentEngineFingerprint || null,
      startedAt,
      envCheckSkipped: false,
    };
    if (driftReasons.length > 0) {
      const blockedKind =
        approval?.consumed === true
          ? 'release_approval_consumed'
          : pointerErrors.length > 0
            ? 'release_plan_invalid'
            : 'release_fingerprint_drift';
      const finishedAt = new Date().toISOString();
      const record = appendLedgerRecord(
        cwd,
        {
          ...baseRecordFields,
          status: 'blocked_gate',
          blockedKind,
          failedStage: 'gate',
          reportRelPath: null,
          tag: null,
          finishedAt,
          summary: `blocked_gate: ${driftReasons.join('; ')}`,
        },
        inputRedact,
      );
      const summaryAbs = releaseIdError
        ? null
        : path.resolve(cwd, ...getReleaseSummaryRel(releaseId).split('/'));
      const summaryExists = summaryAbs ? fs.existsSync(summaryAbs) : false;
      if (!releaseIdError && approval?.consumed !== true && !summaryExists) {
        writeReleaseSummary(cwd, releaseId, {
          env: envName,
          status: 'blocked_gate',
          commit: currentCommit,
          branch,
          target: rendered?.planInfo?.metadata?.environment || pointer?.target || null,
          anchor: metaAnchor,
          requirements: metaRequirements,
          unmatchedCommits: metaUnmatched,
          priorEnvCheck: metaPrior,
          planFingerprint: baseRecordFields.planFingerprint,
          engineApprovalFingerprint: baseRecordFields.engineApprovalFingerprint,
          errors: driftReasons,
          warnings: [
            approval?.consumed === true
              ? 'Single-use approval was consumed; run `super-orch release plan` again.'
              : `Run \`super-orch release plan --env ${envName}\` to generate a fresh preview and approval binding.`,
          ],
          redactValues: inputRedact,
        });
      }
      const failed = makeReleaseFailureResult({
        status: 'blocked_gate',
        releaseId: safeReleaseId,
        env: envName,
        target: rendered?.planInfo?.metadata?.environment || null,
        commit: currentCommit,
        branch,
        planFingerprint: baseRecordFields.planFingerprint,
        engineApprovalFingerprint: baseRecordFields.engineApprovalFingerprint,
        blockedKind,
        failedStage: 'gate',
        errors: [
          `Release gate blocked (${blockedKind}): ${driftReasons.join('; ')}. Run \`super-orch release plan --env ${envName}\` to review a fresh preview before approving.`,
        ],
        extra: {
          driftReasons,
          renderedPlanRelPath: pointerRenderedPath,
          runtimeOutDir: runtimeOutDirRel,
          ledgerRecord: record,
          ledgerPath: getLedgerPath(cwd),
          ledgerRel: getLedgerRel(),
        },
      });
      return sanitizeForRelease(failed, inputRedact);
    }
    const planInfo = rendered.planInfo;
    const target = planInfo.metadata?.environment || 'unspecified';
    const previewRelPath = `${runtimeOutDirRel}/deploy-preview.md`;
    const reportRelPath = `${runtimeOutDirRel}/deploy-report.md`;
    const priorEnvCheck = checkPriorEnv({ envConfig, commit: currentCommit, ledger, envName });
    const warnings = [];
    if (priorEnvCheck.warning) warnings.push(priorEnvCheck.warning);
    if (options.dryRun === true) {
      return sanitizeForRelease(
        {
          ok: true,
          status: 'dry_run',
          terminalStatus: 'dry_run',
          releaseId,
          env: envName,
          target,
          commit: currentCommit,
          branch,
          planFingerprint: currentPlanFingerprint,
          engineApprovalFingerprint: currentEngineFingerprint,
          renderedPlanRelPath: pointerRenderedPath,
          runtimeOutDir: runtimeOutDirRel,
          previewRelPath,
          priorEnvCheck,
          wouldBlockPriorEnv:
            priorEnvCheck.applicable && !priorEnvCheck.satisfied && priorEnvCheck.required,
          wouldRequireApproval: planInfo.effectiveGate === 'gated' || planInfo.isProductionOrHighRisk,
          requirements: metaRequirements,
          errors: [],
          warnings,
        },
        inputRedact,
      );
    }
    if (priorEnvCheck.applicable && !priorEnvCheck.satisfied && priorEnvCheck.required) {
      const finishedAt = new Date().toISOString();
      const error = `Release blocked by prior environment requirement: priorEnv=${priorEnvCheck.priorEnv} requirePriorEnv=true has no passed release for commit ${currentCommit ? currentCommit.slice(0, 12) : 'n/a'}. Publish ${priorEnvCheck.priorEnv} first.`;
      const record = appendLedgerRecord(
        cwd,
        {
          ...baseRecordFields,
          status: 'blocked_prior_env',
          blockedKind: 'prior_env_not_passed',
          failedStage: 'prior_env',
          reportRelPath: null,
          tag: null,
          finishedAt,
          summary: `blocked_prior_env: ${error}`,
        },
        inputRedact,
      );
      writeReleaseSummary(cwd, releaseId, {
        env: envName,
        status: 'blocked_prior_env',
        commit: currentCommit,
        branch,
        target,
        anchor: metaAnchor,
        requirements: metaRequirements,
        unmatchedCommits: metaUnmatched,
        priorEnvCheck,
        planFingerprint: currentPlanFingerprint,
        engineApprovalFingerprint: currentEngineFingerprint,
        errors: [error],
        warnings,
        redactValues: inputRedact,
      });
      const blocked = makeReleaseFailureResult({
        status: 'blocked_prior_env',
        releaseId,
        env: envName,
        target,
        commit: currentCommit,
        branch,
        planFingerprint: currentPlanFingerprint,
        engineApprovalFingerprint: currentEngineFingerprint,
        blockedKind: 'prior_env_not_passed',
        failedStage: 'prior_env',
        errors: [error],
        warnings,
        extra: {
          priorEnvCheck,
          renderedPlanRelPath: pointerRenderedPath,
          runtimeOutDir: runtimeOutDirRel,
          previewRelPath,
          approvalConsumed: false,
          ledgerRecord: record,
          ledgerPath: getLedgerPath(cwd),
          ledgerRel: getLedgerRel(),
        },
      });
      return sanitizeForRelease(blocked, inputRedact);
    }
    const needsGate = planInfo.effectiveGate === 'gated' || planInfo.isProductionOrHighRisk;
    if (needsGate && options.approve !== true) {
      const finishedAt = new Date().toISOString();
      const error = `Release gate requires explicit approval: review ${previewRelPath} (and rendered plan ${pointerRenderedPath}) then run \`super-orch release run --env ${envName} --approve\`.`;
      const record = appendLedgerRecord(
        cwd,
        {
          ...baseRecordFields,
          status: 'blocked_gate',
          blockedKind: 'approval_required',
          failedStage: 'gate',
          reportRelPath: null,
          tag: null,
          finishedAt,
          summary: `blocked_gate: ${error}`,
        },
        inputRedact,
      );
      writeReleaseSummary(cwd, releaseId, {
        env: envName,
        status: 'blocked_gate',
        commit: currentCommit,
        branch,
        target,
        anchor: metaAnchor,
        requirements: metaRequirements,
        unmatchedCommits: metaUnmatched,
        priorEnvCheck,
        planFingerprint: currentPlanFingerprint,
        engineApprovalFingerprint: currentEngineFingerprint,
        errors: [error],
        warnings,
        redactValues: inputRedact,
      });
      const blocked = makeReleaseFailureResult({
        status: 'blocked_gate',
        releaseId,
        env: envName,
        target,
        commit: currentCommit,
        branch,
        planFingerprint: currentPlanFingerprint,
        engineApprovalFingerprint: currentEngineFingerprint,
        blockedKind: 'approval_required',
        failedStage: 'gate',
        errors: [error],
        warnings,
        extra: {
          priorEnvCheck,
          renderedPlanRelPath: pointerRenderedPath,
          runtimeOutDir: runtimeOutDirRel,
          previewPath: path.resolve(cwd, ...previewRelPath.split('/')),
          previewRelPath,
          approvalConsumed: false,
          ledgerRecord: record,
          ledgerPath: getLedgerPath(cwd),
          ledgerRel: getLedgerRel(),
        },
      });
      return sanitizeForRelease(blocked, inputRedact);
    }
    const envCtx = resolveDeployCommandEnv(cwd, planInfo, runtimeConfig, {
      processEnv: {
        ...(options.processEnv || process.env || {}),
        ...(options.extraEnv && typeof options.extraEnv === 'object' ? options.extraEnv : {}),
      },
      mainRepoRoot: options.mainRepoRoot || null,
      envName,
    });
    const redactValues = [
      ...new Set([...inputRedact, ...(Array.isArray(envCtx.redactValues) ? envCtx.redactValues : [])]),
    ];
    const callbacks = await buildReleaseAiCallbacks({
      cwd,
      options,
      runtimeConfig,
      planInfo,
      releaseId,
      envName,
      renderedPlanRelPath: pointerRenderedPath,
      commit: currentCommit,
      branch,
      redactValues,
      git,
    });
    let engineResult;
    try {
      engineResult = await runDeployEngine({
        cwd,
        config: runtimeConfig,
        planTextOverride: rendered.renderedText,
        planFileRelOverride: pointerRenderedPath,
        skipPlanIndexCheck: true,
        envName,
        runtimeOutDir: runtimeOutDirRel,
        approved: needsGate ? true : options.approve === true,
        approvedFingerprint: needsGate || options.approve === true ? currentEngineFingerprint : null,
        redactValues,
        git,
        logger,
        onAiCheck: callbacks.onAiCheck,
        onDiagnose: callbacks.onDiagnose,
        now,
        processEnv: options.processEnv || process.env,
        extraEnv: options.extraEnv || null,
        mainRepoRoot: options.mainRepoRoot || null,
      });
    } catch (err) {
      const attached = err && typeof err === 'object' ? err.deployResult : null;
      const guardMessage = redactSecretValues(err?.message || String(err), redactValues);
      engineResult =
        attached && typeof attached === 'object'
          ? { ...attached }
          : {
              ok: false,
              status: 'failed',
              blockedKind: err?.guardTriggered ? 'ai_guard_violation' : null,
              needsHuman: true,
              errors: [guardMessage],
              failedStage: err?.guardTriggered ? 'ai_check' : 'ai_check',
              failedCommand: err?.guardTriggered ? 'Readonly AI guard' : 'AI Check',
              exitCode: 1,
              timedOut: false,
              commit: currentCommit,
              branch,
              target,
              previewPath: path.resolve(cwd, ...previewRelPath.split('/')),
              reportPath: path.resolve(cwd, ...reportRelPath.split('/')),
              planInfo,
              deploySteps: [],
              healthSteps: [],
              aiCheckResult: { ok: false, summary: guardMessage, issues: [guardMessage] },
              diagnose: null,
            };
      if (!engineResult.errors?.some((e) => String(e).includes(guardMessage))) {
        engineResult.errors = [...(engineResult.errors || []), guardMessage];
      }
      if (err?.guardTriggered) engineResult.blockedKind = engineResult.blockedKind || 'ai_guard_violation';
    }
    let terminalStatus = 'failed';
    if (engineResult.status === 'passed') terminalStatus = 'passed';
    else if (engineResult.status === 'gate' || engineResult.status === 'blocked') terminalStatus = 'blocked_gate';
    else terminalStatus = 'failed';
    const ok = terminalStatus === 'passed';
    const approvalConsume = terminalStatus === 'passed' || terminalStatus === 'failed';
    const finishedAt = new Date().toISOString();
    if (approvalConsume && approval) {
      try {
        writeJsonFile(approvalAbs, {
          ...approval,
          approvedAt: approval.approvedAt || (needsGate || options.approve === true ? finishedAt : null),
          consumed: true,
          consumedAt: finishedAt,
          lastStatus: terminalStatus,
        });
      } catch (err) {
        warnings.push(`Failed to mark approval consumed: ${err?.message || err}`);
      }
    }
    const tagCommit = buildTagAndCommitResult({
      cwd,
      envName,
      envConfig,
      releaseId,
      commit: currentCommit,
      branch,
      autoTag: ok && envConfig.autoTag === true,
      shouldCommit: false,
    });
    warnings.push(...tagCommit.warnings);
    const reportRelPathFinal = engineResult.reportPath
      ? relativeToCwd(cwd, engineResult.reportPath)
      : fs.existsSync(path.resolve(cwd, ...reportRelPath.split('/')))
        ? reportRelPath
        : null;
    const resultWarnings = [
      ...warnings,
      ...(Array.isArray(engineResult.warnings) ? engineResult.warnings : []),
    ];
    const ledgerFields = {
      ...baseRecordFields,
      envCheckSkipped: engineResult.envCheckSkipped === true,
      status: terminalStatus,
      blockedKind: engineResult.blockedKind || (terminalStatus === 'blocked_gate' ? 'deploy_gate' : null),
      failedStage: engineResult.failedStage || null,
      tag: tagCommit.tag || null,
      reportRelPath: reportRelPathFinal,
      planFingerprint: currentPlanFingerprint,
      engineApprovalFingerprint: currentEngineFingerprint,
      finishedAt,
      summary:
        terminalStatus === 'passed'
          ? `passed: deploy commands=${engineResult.deploySteps?.length || 0}, health=${engineResult.healthSteps?.length || 0}`
          : `${terminalStatus}: ${engineResult.errors?.[0] || engineResult.blockedKind || 'release did not pass'}`,
    };
    const record = appendLedgerRecord(cwd, ledgerFields, redactValues);
    writeReleaseSummary(cwd, releaseId, {
      env: envName,
      status: terminalStatus,
      commit: currentCommit,
      branch,
      target,
      anchor: metaAnchor,
      requirements: metaRequirements,
      unmatchedCommits: metaUnmatched,
      priorEnvCheck,
      planFingerprint: currentPlanFingerprint,
      engineApprovalFingerprint: currentEngineFingerprint,
      reportRelPath: reportRelPathFinal,
      tag: tagCommit.tag || null,
      envCheckSkipped: engineResult.envCheckSkipped === true,
      aiSummary: approval?.aiSummary || null,
      errors: engineResult.errors || [],
      warnings: resultWarnings,
      redactValues,
    });
    const commitResult = options.commit === true
      ? buildTagAndCommitResult({
          cwd,
          envName,
          envConfig,
          releaseId,
          commit: currentCommit,
          branch,
          autoTag: false,
          shouldCommit: true,
        })
      : { tag: null, commitResult: { committed: false, hash: null, subject: null }, warnings: [] };
    if (commitResult.warnings.length > 0) {
      resultWarnings.push(...commitResult.warnings);
      record.summary = redactSecretValues(
        `${record.summary}; ${commitResult.warnings.join('; ')}`,
        redactValues,
      );
    }
    const result = {
      ok,
      status: terminalStatus,
      terminalStatus,
      statusLabel: RELEASE_STATUS_LABELS[terminalStatus] || terminalStatus,
      releaseId,
      env: envName,
      target,
      commit: currentCommit,
      branch,
      planFingerprint: currentPlanFingerprint,
      engineApprovalFingerprint: currentEngineFingerprint,
      renderedPlanRelPath: pointerRenderedPath,
      runtimeOutDir: runtimeOutDirRel,
      previewPath: path.resolve(cwd, ...previewRelPath.split('/')),
      previewRelPath,
      reportPath: engineResult.reportPath || null,
      reportRelPath: reportRelPathFinal,
      ledgerPath: getLedgerPath(cwd),
      ledgerRel: getLedgerRel(),
      ledgerRecord: record,
      summaryPath: path.resolve(cwd, ...getReleaseSummaryRel(releaseId).split('/')),
      summaryRelPath: getReleaseSummaryRel(releaseId),
      approvalConsumed: approvalConsume,
      envCheckSkipped: engineResult.envCheckSkipped === true,
      missingEnvKeys: engineResult.missingEnvKeys || [],
      blockedKind: engineResult.blockedKind || (terminalStatus === 'blocked_gate' ? 'deploy_gate' : null),
      failedStage: engineResult.failedStage || null,
      errors: engineResult.errors || [],
      warnings: resultWarnings,
      priorEnvCheck,
      requirements: metaRequirements,
      anchor: metaAnchor,
      tag: tagCommit.tag || null,
      commitResult: commitResult.commitResult,
      deployResult: engineResult,
      planInfo,
    };
    return sanitizeForRelease(result, redactValues);
  } finally {
    try {
      releaseRunLock(cwd);
    } catch {
      // ignore lock release failure
    }
  }
}

/**
 * Unified release rollback: acquires run.lock, locates target release (or explicit releaseId /
 * deploy plan), enforces rollback env preflight unless skipEnvCheck, updates ledger/summary.
 */
export async function runReleaseRollback(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const now = normalizeNow(options.now);
  const startedAt = now.toISOString();
  const inputRedact = Array.isArray(options.redactValues) ? options.redactValues : [];
  const deployConfig = loadDeployConfig(cwd);
  const explicitEnvInput = normalizeEnvName(options.env ?? options.envName);
  let envName = explicitEnvInput || deployConfig.defaultEnv;
  let envConfig = resolveDeployEnvironmentConfig(deployConfig, envName);
  const envNameError = assertSafeEnvName(envName);
  const explicitReleaseIdInput =
    typeof options.releaseId === 'string' && options.releaseId.trim()
      ? options.releaseId.trim()
      : null;
  const explicitReleaseIdError = explicitReleaseIdInput
    ? assertSafeReleaseId(explicitReleaseIdInput)
    : null;
  if (
    envNameError ||
    explicitReleaseIdError ||
    (deployConfig.errors || []).length > 0
  ) {
    const invalidErrors = [
      ...(envNameError ? [envNameError] : []),
      ...(explicitReleaseIdError ? [explicitReleaseIdError] : []),
      ...(deployConfig.errors || []),
    ];
    return sanitizeForRelease(
      makeReleaseFailureResult({
        status: 'failed',
        env: envName,
        blockedKind: envNameError
          ? 'invalid_env_name'
          : explicitReleaseIdError
            ? 'invalid_release_id'
            : 'deploy_config_invalid',
        failedStage: 'preflight',
        errors: invalidErrors,
      }),
      inputRedact,
    );
  }
  const runtimeConfig = resolveRuntimeConfig(cwd, options);
  const git = options.git || createGitGuard();
  ensureReleaseExcludes(cwd, runtimeConfig);
  const logger = options.logger || null;
  const liveTestsDir = runtimeConfig.liveTestsDir || '.super-orch/live-tests';
  acquireRunLock(cwd, { mode: 'release-rollback', liveTestsDir });
  try {
    const gitInfo = resolveDeployGitInfo(cwd);
    const ledger = readLedger(cwd);
    const explicitReleaseId = explicitReleaseIdInput;
    let targetRecord = null;
    if (explicitReleaseId) {
      targetRecord =
        [...ledger.records].reverse().find((record) => record.releaseId === explicitReleaseId) ||
        null;
    } else {
      targetRecord =
        [...ledger.records]
          .reverse()
          .find(
            (record) =>
              record.env === envName &&
              (record.status === 'passed' || record.status === 'failed'),
          ) || null;
    }
    if (!targetRecord) {
      const releaseId = explicitReleaseId || generateReleaseId({ cwd, commit: gitInfo.commit, now });
      const finishedAt = new Date().toISOString();
      const error = explicitReleaseId
        ? `Release record not found in ${getLedgerRel()}: releaseId=${explicitReleaseId}`
        : `No deploy release record found for env "${envName}" in ${getLedgerRel()} (require a passed/failed release before rollback)`;
      const record = appendLedgerRecord(
        cwd,
        {
          releaseId,
          env: envName,
          status: 'failed',
          blockedKind: 'release_not_found',
          failedStage: 'rollback',
          commit: gitInfo.commit,
          branch: gitInfo.branch,
          previousAnchor: null,
          anchorSource: null,
          fallbackUsed: false,
          requirementCount: 0,
          requirementSlugs: [],
          tag: null,
          planFingerprint: null,
          engineApprovalFingerprint: null,
          reportRelPath: null,
          startedAt,
          finishedAt,
          envCheckSkipped: false,
          summary: `failed: ${error}`,
        },
        inputRedact,
      );
      const failed = makeReleaseFailureResult({
        status: 'failed',
        releaseId,
        env: envName,
        commit: gitInfo.commit,
        branch: gitInfo.branch,
        blockedKind: 'release_not_found',
        failedStage: 'rollback',
        errors: [error],
        extra: {
          ledgerRecord: record,
          ledgerPath: getLedgerPath(cwd),
          ledgerRel: getLedgerRel(),
        },
      });
      return sanitizeForRelease(failed, inputRedact);
    }
    if (!explicitEnvInput && targetRecord.env && normalizeEnvName(targetRecord.env) !== envName) {
      const recordEnvName = normalizeEnvName(targetRecord.env);
      const recordEnvError = assertSafeEnvName(recordEnvName);
      if (recordEnvError) {
        return sanitizeForRelease(
          makeReleaseFailureResult({
            status: 'failed',
            releaseId: targetRecord.releaseId || null,
            env: recordEnvName,
            commit: targetRecord.commit || gitInfo.commit,
            branch: targetRecord.branch || gitInfo.branch,
            blockedKind: 'invalid_env_name',
            failedStage: 'preflight',
            errors: [recordEnvError],
          }),
          inputRedact,
        );
      }
      envName = recordEnvName;
      envConfig = resolveDeployEnvironmentConfig(deployConfig, envName);
    } else if (
      explicitReleaseId &&
      explicitEnvInput &&
      targetRecord.env &&
      normalizeEnvName(targetRecord.env) !== envName
    ) {
      const mismatch = `Release record ${explicitReleaseId} belongs to env "${targetRecord.env}", not "${envName}"`;
      return sanitizeForRelease(
        makeReleaseFailureResult({
          status: 'failed',
          releaseId: targetRecord.releaseId || null,
          env: envName,
          commit: targetRecord.commit || gitInfo.commit,
          branch: targetRecord.branch || gitInfo.branch,
          blockedKind: 'release_env_mismatch',
          failedStage: 'rollback',
          errors: [mismatch],
        }),
        inputRedact,
      );
    }
    const releaseId = String(targetRecord.releaseId || explicitReleaseId || '').trim();
    const releaseIdError = assertSafeReleaseId(releaseId);
    if (releaseIdError) {
      return sanitizeForRelease(
        makeReleaseFailureResult({
          status: 'failed',
          releaseId: null,
          env: envName,
          commit: targetRecord.commit || gitInfo.commit,
          branch: targetRecord.branch || gitInfo.branch,
          blockedKind: 'invalid_release_id',
          failedStage: 'rollback',
          errors: [releaseIdError],
        }),
        inputRedact,
      );
    }
    const runtimeOutDirRel = getReleaseRuntimeRelDir(releaseId);
    const renderedPlanRelPath = `${runtimeOutDirRel}/rendered-deploy-plan.md`;
    const renderedPlanAbs = path.resolve(cwd, ...renderedPlanRelPath.split('/'));
    let planTextOverride = null;
    let planFileRelOverride = renderedPlanRelPath;
    if (options.deployPlan) {
      const overrideErrors = [];
      const override = readTaskDeployPlanOverride(cwd, options.deployPlan, overrideErrors);
      if (overrideErrors.length > 0 || !override.relPath || override.text === null) {
        const errorList =
          overrideErrors.length > 0 ? overrideErrors : [`Deploy plan file not found: ${options.deployPlan}`];
        const finishedAt = new Date().toISOString();
        const record = appendLedgerRecord(
          cwd,
          {
            releaseId,
            env: envName,
            status: 'failed',
            blockedKind: 'deploy_plan_blocked',
            failedStage: 'rollback',
            commit: targetRecord.commit || gitInfo.commit,
            branch: targetRecord.branch || gitInfo.branch,
            previousAnchor: targetRecord.previousAnchor || null,
            anchorSource: targetRecord.anchorSource || null,
            fallbackUsed: targetRecord.fallbackUsed === true,
            requirementCount: targetRecord.requirementCount || 0,
            requirementSlugs: Array.isArray(targetRecord.requirementSlugs)
              ? targetRecord.requirementSlugs
              : [],
            tag: null,
            planFingerprint: targetRecord.planFingerprint || null,
            engineApprovalFingerprint: targetRecord.engineApprovalFingerprint || null,
            reportRelPath: null,
            startedAt,
            finishedAt,
            envCheckSkipped: false,
            summary: `failed: ${errorList[0] || 'deploy plan blocked'}`,
          },
          inputRedact,
        );
        const failed = makeReleaseFailureResult({
          status: 'failed',
          releaseId,
          env: envName,
          commit: targetRecord.commit || gitInfo.commit,
          branch: targetRecord.branch || gitInfo.branch,
          blockedKind: 'deploy_plan_blocked',
          failedStage: 'rollback',
          errors: errorList,
          extra: {
            ledgerRecord: record,
            ledgerPath: getLedgerPath(cwd),
            ledgerRel: getLedgerRel(),
          },
        });
        return sanitizeForRelease(failed, inputRedact);
      }
      planFileRelOverride = override.relPath;
      planTextOverride = override.text;
    }
    if (!planTextOverride) {
      if (fs.existsSync(renderedPlanAbs) && fs.statSync(renderedPlanAbs).isFile()) {
        try {
          planTextOverride = fs.readFileSync(renderedPlanAbs, 'utf8').replace(/^\uFEFF/, '');
          planFileRelOverride = renderedPlanRelPath;
        } catch {
          planTextOverride = null;
        }
      }
    }
    if (!planTextOverride) {
      const composed = composeDeployPlanFromAssets({
        cwd,
        envName,
        profile: envConfig.profile,
        commit: targetRecord.commit || gitInfo.commit,
        branch: targetRecord.branch || gitInfo.branch,
        releaseId,
        branchConstraint: envConfig.branchConstraint || null,
        now,
      });
      if (!composed.ok || (Array.isArray(composed.errors) && composed.errors.length > 0)) {
        const errorList =
          Array.isArray(composed.errors) && composed.errors.length > 0
            ? [...new Set(composed.errors)]
            : ['Deploy plan template composition failed'];
        const finishedAt = new Date().toISOString();
        const record = appendLedgerRecord(
          cwd,
          {
            releaseId,
            env: envName,
            status: 'failed',
            blockedKind: 'deploy_plan_blocked',
            failedStage: 'rollback',
            commit: targetRecord.commit || gitInfo.commit,
            branch: targetRecord.branch || gitInfo.branch,
            previousAnchor: targetRecord.previousAnchor || null,
            anchorSource: targetRecord.anchorSource || null,
            fallbackUsed: targetRecord.fallbackUsed === true,
            requirementCount: targetRecord.requirementCount || 0,
            requirementSlugs: Array.isArray(targetRecord.requirementSlugs)
              ? targetRecord.requirementSlugs
              : [],
            tag: null,
            planFingerprint: targetRecord.planFingerprint || null,
            engineApprovalFingerprint: targetRecord.engineApprovalFingerprint || null,
            reportRelPath: null,
            startedAt,
            finishedAt,
            envCheckSkipped: false,
            summary: `failed: ${errorList[0] || 'deploy plan composition failed'}`,
          },
          inputRedact,
        );
        const failed = makeReleaseFailureResult({
          status: 'failed',
          releaseId,
          env: envName,
          commit: targetRecord.commit || gitInfo.commit,
          branch: targetRecord.branch || gitInfo.branch,
          blockedKind: 'deploy_plan_blocked',
          failedStage: 'rollback',
          errors: errorList,
          extra: {
            ledgerRecord: record,
            ledgerPath: getLedgerPath(cwd),
            ledgerRel: getLedgerRel(),
          },
        });
        return sanitizeForRelease(failed, inputRedact);
      }
      if (composed.text) {
        planTextOverride = composed.text;
        planFileRelOverride = renderedPlanRelPath;
        try {
          writeTextFile(renderedPlanAbs, composed.text);
        } catch {
          // report path persistence failure is non-fatal for rollback attempt
        }
      }
    }
    const envCtx = resolveDeployCommandEnv(cwd, null, runtimeConfig, {
      processEnv: {
        ...(options.processEnv || process.env || {}),
        ...(options.extraEnv && typeof options.extraEnv === 'object' ? options.extraEnv : {}),
      },
      mainRepoRoot: options.mainRepoRoot || null,
      envName,
    });
    let rollbackResult;
    try {
      rollbackResult = await runDeployRollback({
        cwd,
        planTextOverride,
        planFileRelOverride,
        skipPlanIndexCheck: true,
        envName,
        runtimeOutDir: runtimeOutDirRel,
        skipEnvCheck: options.skipEnvCheck === true,
        config: runtimeConfig,
        extraEnv: options.extraEnv || null,
        redactValues: [
          ...new Set([...inputRedact, ...(Array.isArray(envCtx.redactValues) ? envCtx.redactValues : [])]),
        ],
        git,
        logger,
        now,
        processEnv: options.processEnv || process.env,
        mainRepoRoot: options.mainRepoRoot || null,
      });
    } catch (err) {
      rollbackResult = makeFailureResultLike(err, gitInfo, targetRecord);
    }
    const terminalStatus =
      rollbackResult.ok === true && rollbackResult.status === 'rolled_back'
        ? 'rolled_back'
        : 'failed';
    const mergedRedact = [
      ...new Set([
        ...inputRedact,
        ...(Array.isArray(rollbackResult.redactValues) ? rollbackResult.redactValues : []),
        ...(Array.isArray(envCtx.redactValues) ? envCtx.redactValues : []),
      ]),
    ];
    const finishedAt = new Date().toISOString();
    const reportRelPath = rollbackResult.reportPath
      ? relativeToCwd(cwd, rollbackResult.reportPath)
      : null;
    const record = appendLedgerRecord(
      cwd,
      {
        releaseId,
        env: envName,
        status: terminalStatus,
        blockedKind: rollbackResult.blockedKind || null,
        failedStage: rollbackResult.failedStage || null,
        commit: targetRecord.commit || rollbackResult.commit || gitInfo.commit || null,
        branch: targetRecord.branch || rollbackResult.branch || gitInfo.branch || null,
        previousAnchor: targetRecord.previousAnchor || null,
        anchorSource: targetRecord.anchorSource || null,
        fallbackUsed: targetRecord.fallbackUsed === true,
        requirementCount: targetRecord.requirementCount || 0,
        requirementSlugs: Array.isArray(targetRecord.requirementSlugs)
          ? targetRecord.requirementSlugs
          : [],
        tag: null,
        planFingerprint: targetRecord.planFingerprint || null,
        engineApprovalFingerprint: targetRecord.engineApprovalFingerprint || null,
        reportRelPath,
        startedAt,
        finishedAt,
        envCheckSkipped: rollbackResult.envCheckSkipped === true,
        summary:
          terminalStatus === 'rolled_back'
            ? `rolled_back: ${rollbackResult.rollbackSteps?.length || 0} rollback command(s)` +
              (rollbackResult.envCheckSkipped === true ? ' (envCheckSkipped=true)' : '')
            : `failed: ${rollbackResult.errors?.[0] || rollbackResult.failedStage || 'rollback failed'}`,
      },
      mergedRedact,
    );
    writeReleaseSummary(cwd, releaseId, {
      env: envName,
      status: terminalStatus,
      commit: targetRecord.commit || rollbackResult.commit || null,
      branch: targetRecord.branch || rollbackResult.branch || null,
      target: rollbackResult.target || targetRecord.env || envName,
      anchor: {
        anchorCommit: targetRecord.previousAnchor || null,
        anchorSource: targetRecord.anchorSource || null,
        fallbackUsed: targetRecord.fallbackUsed === true,
      },
      requirements: Array.isArray(targetRecord.requirementSlugs)
        ? targetRecord.requirementSlugs.map((slug) => ({ slug }))
        : [],
      planFingerprint: targetRecord.planFingerprint || null,
      engineApprovalFingerprint: targetRecord.engineApprovalFingerprint || null,
      reportRelPath,
      envCheckSkipped: rollbackResult.envCheckSkipped === true,
      errors: rollbackResult.errors || [],
      warnings: rollbackResult.warnings || [],
      redactValues: mergedRedact,
    });
    let commitResult = null;
    let rollbackWarnings = Array.isArray(rollbackResult.warnings) ? [...rollbackResult.warnings] : [];
    if (options.commit === true) {
      const built = buildTagAndCommitResult({
        cwd,
        envName,
        envConfig,
        releaseId,
        commit: record.commit,
        branch: record.branch,
        autoTag: false,
        shouldCommit: true,
      });
      commitResult = built.commitResult;
      rollbackWarnings = [...rollbackWarnings, ...(built.warnings || [])];
    }
    const result = {
      ok: terminalStatus === 'rolled_back',
      status: terminalStatus,
      terminalStatus,
      statusLabel: RELEASE_STATUS_LABELS[terminalStatus] || terminalStatus,
      releaseId,
      env: envName,
      target: rollbackResult.target || null,
      commit: targetRecord.commit || rollbackResult.commit || null,
      branch: targetRecord.branch || rollbackResult.branch || null,
      renderedPlanRelPath: planFileRelOverride,
      runtimeOutDir: runtimeOutDirRel,
      reportPath: rollbackResult.reportPath || null,
      reportRelPath,
      ledgerPath: getLedgerPath(cwd),
      ledgerRel: getLedgerRel(),
      ledgerRecord: record,
      summaryPath: path.resolve(cwd, ...getReleaseSummaryRel(releaseId).split('/')),
      summaryRelPath: getReleaseSummaryRel(releaseId),
      envCheckSkipped: rollbackResult.envCheckSkipped === true,
      missingEnvKeys: rollbackResult.missingEnvKeys || [],
      blockedKind: rollbackResult.blockedKind || null,
      failedStage: rollbackResult.failedStage || null,
      errors: rollbackResult.errors || [],
      warnings: rollbackWarnings,
      rollbackResult,
      commitResult,
    };
    if (options.commit === true && commitResult?.committed) {
      result.commitHash = commitResult.hash;
    }
    return sanitizeForRelease(result, mergedRedact);
  } finally {
    try {
      releaseRunLock(cwd);
    } catch {
      // ignore lock release failure
    }
  }
}

function makeFailureResultLike(err, gitInfo, targetRecord) {
  return {
    ok: false,
    status: 'failed',
    blockedKind: err?.code === 'ERUNLOCKED' ? 'release_lock_conflict' : null,
    failedStage: 'rollback',
    errors: [err?.message || String(err)],
    failedCommand: null,
    exitCode: 1,
    timedOut: false,
    commit: gitInfo?.commit || targetRecord?.commit || null,
    branch: gitInfo?.branch || targetRecord?.branch || null,
    target: targetRecord?.env || null,
    rollbackSteps: [],
    rolledBack: false,
    envCheckSkipped: false,
    redactValues: [],
  };
}

function normalizeQueryArgs(first, second) {
  if (typeof first === 'string') return { cwd: first, ...(second && typeof second === 'object' ? second : {}) };
  if (first && typeof first === 'object') return { ...first, ...(second && typeof second === 'object' ? second : {}) };
  return second && typeof second === 'object' ? { ...second } : {};
}

/**
 * Read current release status from ledger + latest pointer.
 */
export function getReleaseStatus(first = {}, second = {}) {
  const opts = normalizeQueryArgs(first, second);
  const cwd = path.resolve(opts.cwd || process.cwd());
  const deployConfig = loadDeployConfig(cwd);
  const envInput = normalizeEnvName(opts.env ?? opts.envName);
  const envName = envInput || deployConfig.defaultEnv;
  const envNameError = assertSafeEnvName(envName);
  if (envNameError) throw new Error(envNameError);
  const ledger = readLedger(cwd);
  const latestByEnv = {};
  for (const record of ledger.records) {
    if (!record.env) continue;
    latestByEnv[record.env] = record;
  }
  const latestRecord = latestByEnv[envName] || null;
  const pointerInfo = readLatestPointer(cwd, envName);
  const history = envInput
    ? ledger.records.filter((record) => record.env === envName)
    : [...ledger.records];
  return {
    ok: true,
    cwd,
    env: envName,
    ledgerPath: getLedgerPath(cwd),
    ledgerRel: getLedgerRel(),
    ledgerExists: ledger.exists,
    totalRecords: ledger.records.length,
    latest: latestRecord,
    lastRelease: latestRecord,
    latestByEnv,
    pointer: pointerInfo.exists ? pointerInfo.data : null,
    pointerRel: pointerInfo.rel,
    status: latestRecord?.status || null,
    releaseId: latestRecord?.releaseId || pointerInfo.data?.releaseId || null,
    envCheckSkipped: latestRecord?.envCheckSkipped === true,
    history,
    records: history,
    errors: [...(deployConfig.errors || []), ...(ledger.errors || [])],
  };
}

/**
 * List release history records, optionally filtered by environment.
 */
export function getReleaseHistory(first = {}, second = {}) {
  const opts = normalizeQueryArgs(first, second);
  const cwd = path.resolve(opts.cwd || process.cwd());
  const deployConfig = loadDeployConfig(cwd);
  const envInput = normalizeEnvName(opts.env ?? opts.envName);
  const envName = envInput || deployConfig.defaultEnv;
  const envNameError = assertSafeEnvName(envName);
  if (envNameError) throw new Error(envNameError);
  const ledger = readLedger(cwd);
  const records = envInput
    ? ledger.records.filter((record) => record.env === envName)
    : [...ledger.records];
  return {
    ok: true,
    cwd,
    env: envName,
    envFilter: envInput,
    ledgerPath: getLedgerPath(cwd),
    ledgerRel: getLedgerRel(),
    ledgerExists: ledger.exists,
    records,
    history: records,
    releases: records,
    total: records.length,
    errors: [...(deployConfig.errors || []), ...(ledger.errors || [])],
  };
}

export function getReleaseStatusLabel(status) {
  return RELEASE_STATUS_LABELS[status] || String(status || '');
}
