import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_LIVE_FIXTURE_MAX_BYTES, validateLiveTestsDir } from './live-assets.mjs';
import {
  DEFAULT_INTROSPECT_REPO_URL,
  readUserConfig,
} from './introspect/paths.mjs';
import {
  DEFAULT_DEPLOY_PLAN_FILE,
  DEFAULT_LIVE_CASES_FILE,
  DEFAULT_RUNTIME_DIR,
  LEGACY_RUNTIME_DIR,
  getRuntimePath,
  resolveDefaultLiveTestsDirRel,
} from './paths.mjs';

export const DEFAULT_CONFIG = {
  neoModel: 'gemini-4-neon-high',
  neoEffort: 'high',
  neoTiered: true,
  neoByStage: null,
  coderModel: 'opencode-go/deepseek-v4.1-flash',
  coderEffort: 'max',
  coderEffortTiered: true,
  coderEffortByStage: null,
  maxRefineRounds: 2,
  maxVerifyRetries: 2,
  maxReplans: 1,
  maxTransientRetries: 2,
  retryBackoffMs: 5000,
  keepWip: false,
  autoCommit: true,
  standalone: true,
  stepTimeoutMs: 45 * 60 * 1000,
  idleTimeoutMs: 5 * 60 * 1000,
  verifyTimeoutMs: 5 * 60 * 1000,
  maxDiffChars: 120_000,
  diffExcludes: [],
  verify: null,
  noVerify: false,
  maxAuditRounds: 3,
  strictAudit: false,
  forceAudit2: false,
  liveVerify: true,
  maxLiveFixRounds: 3,
  liveVerifyGate: 'auto',
  postLiveAudit: true,
  liveVerifyTimeoutMs: 15 * 60 * 1000,
  liveCasesFile: DEFAULT_LIVE_CASES_FILE,
  liveCasesFileExplicit: false,
  liveHumanWaitTimeoutMs: 600_000,
  liveTestsDir: null,
  liveAutoInit: 'on-live',
  liveAutoPromote: true,
  liveAssetRoots: {},
  liveAssetRootsCli: [],
  liveFixtureMaxBytes: DEFAULT_LIVE_FIXTURE_MAX_BYTES,
  report: true,
  archive: true,
  reportDir: 'docs/dev-reports',
  prd: true,
  prdDir: 'docs/prd',
  prdGate: 'auto',
  deploy: false,
  deployGate: 'gated',
  deployPlanFile: DEFAULT_DEPLOY_PLAN_FILE,
  deployPlanFileExplicit: false,
  deployTimeoutMs: 15 * 60 * 1000,
  deployRequireCleanTree: true,
  deployAiDiagnose: false,
  slug: null,
  verbose: false,
  introspect: 'local',
  introspectEffort: 'high',
  introspectTimeoutMs: 300_000,
  introspectSync: false,
  introspectRepoUrl: DEFAULT_INTROSPECT_REPO_URL,
};

export function readFlowConfig(cwd) {
  const candidates = [
    getRuntimePath(cwd, 'flow.json'),
    path.join(cwd, DEFAULT_RUNTIME_DIR, 'flow.json'),
    path.join(cwd, LEGACY_RUNTIME_DIR, 'flow.json'),
  ];
  const filePath = candidates.find((p) => fs.existsSync(p));
  if (!filePath) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    throw new Error(`Invalid ${path.relative(cwd, filePath).replace(/\\/g, '/')}: ${err.message}`);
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
  const userCfg = readUserConfig();
  const explicitNeoModel =
    cliOverrides.neoModel !== undefined || Object.prototype.hasOwnProperty.call(fileCfg, 'neoModel');
  const explicitNeoEffort =
    cliOverrides.neoEffort !== undefined || Object.prototype.hasOwnProperty.call(fileCfg, 'neoEffort');
  const explicitNeoTiered =
    cliOverrides.neoTiered !== undefined || Object.prototype.hasOwnProperty.call(fileCfg, 'neoTiered');
  const explicitCoderEffort =
    cliOverrides.coderEffort !== undefined || Object.prototype.hasOwnProperty.call(fileCfg, 'coderEffort');
  const explicitCoderEffortTiered =
    cliOverrides.coderEffortTiered !== undefined || Object.prototype.hasOwnProperty.call(fileCfg, 'coderEffortTiered');
  const hasCliCasesFile =
    Object.prototype.hasOwnProperty.call(cliOverrides || {}, 'liveCasesFile') &&
    cliOverrides.liveCasesFile !== undefined;
  const hasFileCasesFile = Object.prototype.hasOwnProperty.call(fileCfg, 'liveCasesFile');
  const hasExplicitCasesFlag =
    Object.prototype.hasOwnProperty.call(cliOverrides || {}, 'liveCasesFileExplicit') &&
    typeof cliOverrides.liveCasesFileExplicit === 'boolean';
  const hasCliDeployPlanFile =
    Object.prototype.hasOwnProperty.call(cliOverrides || {}, 'deployPlanFile') &&
    cliOverrides.deployPlanFile !== undefined;
  const hasFileDeployPlanFile =
    Object.prototype.hasOwnProperty.call(fileCfg, 'deployPlanFile') &&
    fileCfg.deployPlanFile !== undefined;
  const hasExplicitDeployPlanFlag =
    Object.prototype.hasOwnProperty.call(cliOverrides || {}, 'deployPlanFileExplicit') &&
    typeof cliOverrides.deployPlanFileExplicit === 'boolean';
  const merged = {
    ...DEFAULT_CONFIG,
    ...userCfg,
    ...fileCfg,
  };

  for (const [key, value] of Object.entries(cliOverrides || {})) {
    if (key.startsWith('_')) continue;
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  const fileAssetRoots = normalizeLiveAssetRoots(fileCfg.liveAssetRoots);
  const savedAssetRoots = normalizeLiveAssetRoots(cliOverrides && cliOverrides._savedLiveAssetRoots);
  const savedCliNames = Array.isArray(cliOverrides && cliOverrides._savedLiveAssetRootsCli)
    ? cliOverrides._savedLiveAssetRootsCli.map((n) => String(n))
    : [];
  const cliAssetRoots =
    cliOverrides && cliOverrides.liveAssetRoots !== undefined
      ? normalizeLiveAssetRoots(cliOverrides.liveAssetRoots)
      : {};
  merged.liveAssetRoots = { ...fileAssetRoots, ...savedAssetRoots, ...cliAssetRoots };
  const effectiveCliNames = new Set();
  for (const name of [...savedCliNames, ...Object.keys(cliAssetRoots)]) {
    if (
      (Object.prototype.hasOwnProperty.call(cliAssetRoots, name) ||
        Object.prototype.hasOwnProperty.call(savedAssetRoots, name)) &&
      Object.prototype.hasOwnProperty.call(merged.liveAssetRoots, name)
    ) {
      effectiveCliNames.add(name);
    }
  }
  merged.liveAssetRootsCli = [...effectiveCliNames];

  const requestedLiveTestsDir =
    merged.liveTestsDir === undefined || merged.liveTestsDir === null
      ? resolveDefaultLiveTestsDirRel(cwd)
      : merged.liveTestsDir;
  const liveTestsDirCheck = validateLiveTestsDir(cwd, requestedLiveTestsDir);
  if (!liveTestsDirCheck.valid) {
    throw new Error(`Invalid liveTestsDir "${requestedLiveTestsDir}": ${liveTestsDirCheck.invalidReason}`);
  }
  merged.liveTestsDir = liveTestsDirCheck.relPath;
  merged.liveAutoInit = normalizeLiveAutoInit(merged.liveAutoInit);
  merged.liveAutoPromote = normalizeDefaultTrueBool(merged.liveAutoPromote);
  merged.liveFixtureMaxBytes = clampInt(
    merged.liveFixtureMaxBytes,
    1024,
    50 * 1024 * 1024,
    DEFAULT_LIVE_FIXTURE_MAX_BYTES,
  );

  merged.neoEffort = explicitNeoEffort
    ? normalizeEffort(merged.neoEffort)
    : inferEffortFromModelSuffix(merged.neoModel) || DEFAULT_CONFIG.neoEffort;
  merged.neoTiered = explicitNeoTiered
    ? Boolean(merged.neoTiered)
    : explicitNeoModel || explicitNeoEffort
      ? false
      : merged.neoTiered !== false;
  merged.neoByStage = normalizeStageNeoMap(merged.neoByStage);
  merged.coderEffort =
    typeof merged.coderModel === 'string' && merged.coderModel.includes('#')
      ? null
      : normalizeEffort(merged.coderEffort);
  merged.coderEffortTiered = explicitCoderEffortTiered
    ? Boolean(merged.coderEffortTiered)
    : explicitCoderEffort
      ? false
      : merged.coderEffortTiered !== false;
  merged.coderEffortByStage = normalizeStageEffortMap(merged.coderEffortByStage);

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
  merged.liveVerify = merged.liveVerify !== false;
  merged.maxLiveFixRounds = clampInt(merged.maxLiveFixRounds, 0, 3, DEFAULT_CONFIG.maxLiveFixRounds);
  merged.liveVerifyGate =
    String(merged.liveVerifyGate ?? DEFAULT_CONFIG.liveVerifyGate).trim().toLowerCase() === 'gated'
      ? 'gated'
      : 'auto';
  merged.postLiveAudit = merged.postLiveAudit !== false;
  merged.liveVerifyTimeoutMs = clampInt(
    merged.liveVerifyTimeoutMs,
    30_000,
    120 * 60 * 1000,
    DEFAULT_CONFIG.liveVerifyTimeoutMs,
  );
  merged.liveCasesFile =
    typeof merged.liveCasesFile === 'string'
      ? merged.liveCasesFile.trim()
      : merged.liveCasesFile === null || merged.liveCasesFile === undefined
        ? DEFAULT_CONFIG.liveCasesFile
        : String(merged.liveCasesFile);
  merged.liveCasesFileExplicit = hasExplicitCasesFlag
    ? Boolean(cliOverrides.liveCasesFileExplicit)
    : Boolean(hasCliCasesFile || hasFileCasesFile);
  const waitTimeoutNumber =
    merged.liveHumanWaitTimeoutMs === null ||
    merged.liveHumanWaitTimeoutMs === undefined ||
    typeof merged.liveHumanWaitTimeoutMs === 'boolean' ||
    (typeof merged.liveHumanWaitTimeoutMs === 'string' && !merged.liveHumanWaitTimeoutMs.trim())
      ? NaN
      : Number(merged.liveHumanWaitTimeoutMs);
  merged.liveHumanWaitTimeoutMs =
    Number.isFinite(waitTimeoutNumber) && waitTimeoutNumber >= 0
      ? Math.trunc(waitTimeoutNumber)
      : DEFAULT_CONFIG.liveHumanWaitTimeoutMs;

  merged.deploy = normalizeDefaultFalseBool(merged.deploy);
  const normalizedDeployGate = String(merged.deployGate ?? DEFAULT_CONFIG.deployGate).trim().toLowerCase();
  merged.deployGate = normalizedDeployGate === 'auto' ? 'auto' : 'gated';
  if (typeof merged.deployPlanFile === 'string') {
    const trimmedDeployPlanFile = merged.deployPlanFile.trim();
    merged.deployPlanFile = trimmedDeployPlanFile || DEFAULT_CONFIG.deployPlanFile;
  } else {
    merged.deployPlanFile = DEFAULT_CONFIG.deployPlanFile;
  }
  merged.deployPlanFileExplicit = hasExplicitDeployPlanFlag
    ? Boolean(cliOverrides.deployPlanFileExplicit)
    : Boolean(hasCliDeployPlanFile || hasFileDeployPlanFile);
  merged.deployTimeoutMs = clampInt(
    merged.deployTimeoutMs,
    10_000,
    2 * 60 * 60 * 1000,
    DEFAULT_CONFIG.deployTimeoutMs,
  );
  merged.deployRequireCleanTree = normalizeDefaultTrueBool(merged.deployRequireCleanTree);
  merged.deployAiDiagnose = normalizeDefaultFalseBool(merged.deployAiDiagnose);

  merged.prd = normalizeDefaultTrueBool(merged.prd);
  const normalizedPrdGate = String(merged.prdGate ?? DEFAULT_CONFIG.prdGate).trim().toLowerCase();
  merged.prdGate = ['auto', 'always', 'never'].includes(normalizedPrdGate)
    ? normalizedPrdGate
    : DEFAULT_CONFIG.prdGate;
  if (merged.prdDir === null) {
    merged.prdDir = null;
  } else if (typeof merged.prdDir === 'string') {
    const trimmedPrdDir = merged.prdDir.trim();
    merged.prdDir = trimmedPrdDir || null;
  } else {
    merged.prdDir = DEFAULT_CONFIG.prdDir;
  }

  merged.introspect = normalizeIntrospectMode(merged.introspect);
  merged.introspectEffort = normalizeIntrospectEffort(merged.introspectEffort);
  merged.introspectTimeoutMs = clampInt(
    merged.introspectTimeoutMs,
    100,
    60 * 60 * 1000,
    DEFAULT_CONFIG.introspectTimeoutMs,
  );
  merged.introspectSync = normalizeIntrospectSync(merged.introspectSync);
  merged.introspectRepoUrl =
    typeof merged.introspectRepoUrl === 'string' && merged.introspectRepoUrl.trim()
      ? merged.introspectRepoUrl.trim().replace(/\/+$/, '')
      : DEFAULT_CONFIG.introspectRepoUrl;

  return merged;
}

export function normalizeIntrospectMode(value) {
  if (value === false) return 'off';
  if (value === true) return 'auto';
  const cleaned = String(value ?? '').trim().toLowerCase();
  if (!cleaned) return DEFAULT_CONFIG.introspect;
  if (cleaned === 'none' || cleaned === 'disabled' || cleaned === 'false' || cleaned === '0') return 'off';
  if (['local', 'auto', 'always', 'off'].includes(cleaned)) return cleaned;
  return DEFAULT_CONFIG.introspect;
}

export function normalizeIntrospectEffort(value) {
  const cleaned = normalizeEffort(value ?? '');
  if (!cleaned) return DEFAULT_CONFIG.introspectEffort || 'high';
  // DeepSeek only supports low/high/max variants; map legacy/unsupported inputs to safe high.
  if (cleaned === 'low' || cleaned === 'high' || cleaned === 'max') return cleaned;
  return 'high';
}

function normalizeIntrospectSync(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const cleaned = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(cleaned)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(cleaned)) return false;
  }
  return Boolean(value);
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function normalizeLiveAutoInit(value) {
  if (value === false) return 'never';
  if (value === true) return 'on-live';
  const cleaned = String(value ?? 'on-live').trim().toLowerCase();
  if (cleaned === 'on-promote' || cleaned === 'promote') return 'on-promote';
  if (cleaned === 'never' || cleaned === 'off' || cleaned === 'none' || cleaned === 'false' || cleaned === '0') {
    return 'never';
  }
  return 'on-live';
}

function normalizeDefaultTrueBool(value) {
  if (value === false) return false;
  if (typeof value === 'string') {
    const cleaned = value.trim().toLowerCase();
    if (['false', '0', 'no', 'off'].includes(cleaned)) return false;
  }
  return true;
}

function normalizeDefaultFalseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const cleaned = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(cleaned)) return true;
  }
  return false;
}

function normalizeLiveAssetRoots(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [rawName, rawPath] of Object.entries(raw)) {
    const name = String(rawName || '').trim();
    if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) continue;
    if (typeof rawPath !== 'string') continue;
    const value = rawPath.trim();
    if (!value || value.includes('\0')) continue;
    out[name] = value;
  }
  return out;
}

function normalizeStageEffortMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!key) continue;
    const eff = normalizeEffort(v);
    if (eff) out[key] = eff;
  }
  return Object.keys(out).length > 0 ? out : null;
}

const VALID_EFFORT_VALUES = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

function applyEffortSuffixToModel(baseModel, effort) {
  const model = String(baseModel || '').trim();
  const eff = normalizeEffort(effort);
  if (!model || !eff) return model;
  if (/-(none|low|medium|high|xhigh|max)$/i.test(model)) {
    return model.replace(/-(none|low|medium|high|xhigh|max)$/i, `-${eff}`);
  }
  return model;
}

function normalizeStageNeoEntry(value) {
  if (typeof value === 'string') {
    const cleaned = value.trim();
    if (!cleaned) return null;
    if (VALID_EFFORT_VALUES.has(cleaned.toLowerCase())) {
      return { model: null, effort: cleaned.toLowerCase() };
    }
    return { model: cleaned, effort: inferEffortFromModelSuffix(cleaned) };
  }
  if (value && typeof value === 'object') {
    const model = typeof value.model === 'string' && value.model.trim() ? value.model.trim() : null;
    const hasEffort = Object.prototype.hasOwnProperty.call(value, 'effort') && value.effort !== undefined;
    const effort = hasEffort ? normalizeEffort(value.effort) : model ? inferEffortFromModelSuffix(model) : null;
    if (!model && !effort) return null;
    return { model, effort };
  }
  return null;
}

function normalizeStageNeoMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const key = String(k || '').trim();
    if (!key) continue;
    const entry = normalizeStageNeoEntry(v);
    if (entry) out[key] = entry;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export const DEFAULT_STAGE_NEO = {
  refine: { model: 'gemini-4-neon-medium', effort: 'medium' },
  btw_refine: { model: 'gemini-4-neon-medium', effort: 'medium' },
  audit_2: { model: 'gemini-4-neon-medium', effort: 'medium' },
  audit_3: { model: 'gemini-4-neon-medium', effort: 'medium' },
  audit_post_live: { model: 'gemini-4-neon-medium', effort: 'medium' },
};

function resolveNeoEntry(entry, baseModel, baseEffort) {
  if (!entry) return { model: baseModel, effort: baseEffort };
  if (entry.model) {
    const eff = entry.effort ?? inferEffortFromModelSuffix(entry.model) ?? baseEffort;
    return { model: entry.model, effort: eff };
  }
  if (entry.effort) {
    return {
      model: applyEffortSuffixToModel(baseModel, entry.effort),
      effort: entry.effort,
    };
  }
  return { model: baseModel, effort: baseEffort };
}

/**
 * Resolve the effective Neo model and effort for a pipeline stage.
 * - Explicit `neoByStage` overrides take precedence (exact key, then longest prefix match).
 * - When `neoTiered` is disabled (e.g. explicit `--neo-model` / `--neo-effort`), returns `{ model: config.neoModel, effort: config.neoEffort }`.
 * - Keeps `audit_1`, `replan`, `live_triage`, `plan`, and `prd` on the base Neo model/effort while routing
 *   `refine`, `btw_refine`, `audit_2`, `audit_3`, and `audit_post_live` to `gemini-4-neon-medium`.
 */
export function resolveStageNeo(config, stageLabel = '') {
  if (!config || typeof config !== 'object') {
    return { model: DEFAULT_CONFIG.neoModel, effort: DEFAULT_CONFIG.neoEffort };
  }
  const baseModel = config.neoModel || DEFAULT_CONFIG.neoModel;
  const baseEffort = config.neoEffort ?? null;
  const stage = String(stageLabel || '').trim();
  const customMatch = matchStageEffort(config.neoByStage, stage);
  if (customMatch) {
    return resolveNeoEntry(customMatch, baseModel, baseEffort);
  }
  if (!config.neoTiered) {
    return { model: baseModel, effort: baseEffort };
  }
  const defaultMatch = matchStageEffort(DEFAULT_STAGE_NEO, stage);
  if (defaultMatch) {
    return resolveNeoEntry(defaultMatch, baseModel, baseEffort);
  }
  return { model: baseModel, effort: baseEffort };
}

export const DEFAULT_STAGE_CODER_EFFORT = {
  sync_prd: 'low',
  report: 'low',
  introspect: 'high',
  live_verify: 'high',
  fix_2: 'high',
  fix_3: 'high',
  fix_post_live: 'high',
  live_fix: 'high',
  fix_1: 'high',
  implement_verify_fix: 'high',
  refine: 'high',
  btw_refine: 'high',
  self_review: 'high',
};

function matchStageEffort(map, stage) {
  if (!map || typeof map !== 'object' || !stage) return null;
  if (Object.prototype.hasOwnProperty.call(map, stage)) return map[stage];
  const sortedPrefixes = Object.keys(map).sort((a, b) => b.length - a.length);
  for (const prefix of sortedPrefixes) {
    if (stage.startsWith(`${prefix}_`)) return map[prefix];
  }
  return null;
}

/**
 * Resolve the effective coder effort for a pipeline stage.
 * - Explicit `coderEffortByStage` overrides take precedence (exact key, then longest prefix match).
 * - When `coderEffortTiered` is disabled (e.g. explicit `--coder-effort`), returns `config.coderEffort`.
 * - Preset model variants (`model#effort`, where `coderEffort === null`) return `null`.
 */
export function resolveStageCoderEffort(config, stageLabel = '') {
  if (!config || typeof config !== 'object') return null;
  if (typeof config.coderModel === 'string' && config.coderModel.includes('#')) return null;
  const stage = String(stageLabel || '').trim();
  const customMatch = matchStageEffort(config.coderEffortByStage, stage);
  if (customMatch) return customMatch;
  if (!config.coderEffortTiered || !config.coderEffort) {
    return config.coderEffort ?? null;
  }
  const defaultMatch = matchStageEffort(DEFAULT_STAGE_CODER_EFFORT, stage);
  if (defaultMatch) return defaultMatch;
  return config.coderEffort;
}

export const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);

/**
 * Extract the known, defined config fields from a persisted state.config snapshot
 * so `--resume` can restore the original run's effective configuration.
 */
export function pickSavedConfig(config) {
  const out = {};
  if (!config || typeof config !== 'object') return out;
  for (const key of CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(config, key) && config[key] !== undefined) {
      out[key] = config[key];
    }
  }
  return out;
}

/**
 * Resolve effective config for `--resume`: saved run snapshot < explicit CLI overrides.
 * (.ai/flow.json and built-in defaults only fill fields absent from the snapshot.)
 */
export function mergeResumeConfig(cwd, savedConfig, cliOverrides = {}) {
  const definedCli = {};
  for (const [key, value] of Object.entries(cliOverrides || {})) {
    if (value !== undefined) definedCli[key] = value;
  }
  const saved = pickSavedConfig(savedConfig);
  const mergedOverrides = { ...saved, ...definedCli };
  const hasSavedRoots = Object.prototype.hasOwnProperty.call(saved, 'liveAssetRoots');
  const hasCliRoots = Object.prototype.hasOwnProperty.call(definedCli, 'liveAssetRoots');
  const savedRoots = normalizeLiveAssetRoots(saved.liveAssetRoots);
  const cliRoots = normalizeLiveAssetRoots(definedCli.liveAssetRoots);
  delete mergedOverrides.liveAssetRoots;
  delete mergedOverrides.liveAssetRootsCli;
  if (hasSavedRoots || hasCliRoots) {
    mergedOverrides._savedLiveAssetRoots = savedRoots;
    mergedOverrides._savedLiveAssetRootsCli = Array.isArray(saved.liveAssetRootsCli)
      ? saved.liveAssetRootsCli.map((n) => String(n))
      : [];
  }
  if (hasCliRoots) {
    mergedOverrides.liveAssetRoots = cliRoots;
  }
  if (Object.prototype.hasOwnProperty.call(definedCli, 'liveCasesFile')) {
    mergedOverrides.liveCasesFileExplicit = true;
  } else if (
    !Object.prototype.hasOwnProperty.call(saved, 'liveCasesFileExplicit') &&
    Object.prototype.hasOwnProperty.call(saved, 'liveCasesFile')
  ) {
    mergedOverrides.liveCasesFileExplicit = true;
  }
  if (Object.prototype.hasOwnProperty.call(definedCli, 'deployPlanFile')) {
    mergedOverrides.deployPlanFileExplicit = true;
  } else if (
    !Object.prototype.hasOwnProperty.call(saved, 'deployPlanFileExplicit') &&
    Object.prototype.hasOwnProperty.call(saved, 'deployPlanFile')
  ) {
    mergedOverrides.deployPlanFileExplicit = saved.deployPlanFile !== DEFAULT_CONFIG.deployPlanFile;
  }
  return resolveConfig(cwd, mergedOverrides);
}

/**
 * Diff saved vs current effective config (only keys present in the saved snapshot).
 */
export function diffConfigs(savedConfig, currentConfig) {
  if (!savedConfig || typeof savedConfig !== 'object') return [];
  const changes = [];
  for (const key of CONFIG_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(savedConfig, key)) continue;
    const before = savedConfig[key];
    const after = currentConfig ? currentConfig[key] : undefined;
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({ key, from: before, to: after });
    }
  }
  return changes;
}
