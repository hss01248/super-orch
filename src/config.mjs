import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  neoModel: 'gemini-4-neon-high',
  neoEffort: 'high',
  coderModel: 'opencode-go/deepseek-v4.1-flash',
  coderEffort: 'high',
  maxRefineRounds: 2,
  maxVerifyRetries: 2,
  maxReplans: 1,
  maxTransientRetries: 2,
  retryBackoffMs: 5000,
  keepWip: false,
  standalone: true,
  stepTimeoutMs: 45 * 60 * 1000,
  idleTimeoutMs: 5 * 60 * 1000,
  verifyTimeoutMs: 5 * 60 * 1000,
  maxDiffChars: 120_000,
  diffExcludes: [],
  verify: null,
  noVerify: false,
  maxAuditRounds: 2,
  strictAudit: false,
  forceAudit2: false,
  report: true,
  archive: true,
  reportDir: 'docs/dev-reports',
  slug: null,
  verbose: false,
};

export function readFlowConfig(cwd) {
  const filePath = path.join(cwd, '.ai', 'flow.json');
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    throw new Error(`Invalid .ai/flow.json: ${err.message}`);
  }
  return {};
}

function normalizeEffort(value) {
  if (value === null || value === undefined) return null;
  const cleaned = String(value).trim().toLowerCase();
  if (!cleaned || cleaned === 'auto' || cleaned === 'default') return null;
  return cleaned;
}

function inferEffortFromModelSuffix(model) {
  const match = String(model || '').trim().match(/-(none|low|medium|high|xhigh|max)$/i);
  return match ? match[1].toLowerCase() : null;
}

export function resolveConfig(cwd, cliOverrides = {}) {
  const fileCfg = readFlowConfig(cwd);
  const explicitNeoEffort =
    cliOverrides.neoEffort !== undefined || Object.prototype.hasOwnProperty.call(fileCfg, 'neoEffort');
  const merged = {
    ...DEFAULT_CONFIG,
    ...fileCfg,
  };

  for (const [key, value] of Object.entries(cliOverrides)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  merged.neoEffort = explicitNeoEffort
    ? normalizeEffort(merged.neoEffort)
    : inferEffortFromModelSuffix(merged.neoModel) || DEFAULT_CONFIG.neoEffort;
  merged.coderEffort =
    typeof merged.coderModel === 'string' && merged.coderModel.includes('#')
      ? null
      : normalizeEffort(merged.coderEffort);

  if (typeof merged.verify === 'string') {
    merged.verify = merged.verify.trim() ? [merged.verify.trim()] : null;
  }

  merged.maxRefineRounds = clampInt(merged.maxRefineRounds, 0, 5, DEFAULT_CONFIG.maxRefineRounds);
  merged.maxVerifyRetries = clampInt(merged.maxVerifyRetries, 0, 5, DEFAULT_CONFIG.maxVerifyRetries);
  merged.maxReplans = clampInt(merged.maxReplans, 0, 3, DEFAULT_CONFIG.maxReplans);
  merged.maxAuditRounds = clampInt(merged.maxAuditRounds, 1, 3, DEFAULT_CONFIG.maxAuditRounds);
  merged.strictAudit = Boolean(merged.strictAudit);
  merged.diffExcludes = Array.isArray(merged.diffExcludes)
    ? merged.diffExcludes.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  merged.maxTransientRetries = clampInt(
    merged.maxTransientRetries,
    0,
    5,
    DEFAULT_CONFIG.maxTransientRetries,
  );
  merged.retryBackoffMs = clampInt(merged.retryBackoffMs, 0, 60_000, DEFAULT_CONFIG.retryBackoffMs);
  merged.stepTimeoutMs = clampInt(merged.stepTimeoutMs, 10_000, 180 * 60 * 1000, DEFAULT_CONFIG.stepTimeoutMs);
  merged.idleTimeoutMs = clampInt(merged.idleTimeoutMs, 10_000, 60 * 60 * 1000, DEFAULT_CONFIG.idleTimeoutMs);
  merged.verifyTimeoutMs = clampInt(merged.verifyTimeoutMs, 5_000, 30 * 60 * 1000, DEFAULT_CONFIG.verifyTimeoutMs);

  return merged;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}
