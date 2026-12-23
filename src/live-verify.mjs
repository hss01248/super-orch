import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { extractMarkdownSection } from './verify.mjs';
import { resolveOrcaBin } from './runners/orca.mjs';
import {
  buildLiveStageAssetEnv,
  collectIsolatedWriteMissingTeardown,
  collectReferencedAccountIds,
  collectReferencedFixtureIds,
  detectSecretWarnings,
  isExcludedSecretValue,
  loadLayeredLiveInputsEnv,
  loadLayeredLiveInputSources,
  loadLiveAssetsContext,
  mergeRequiredHumanInputsWithAccounts,
  parseCasesFromText,
  parseSuiteExemptionsField,
  parseSuiteFrontmatter,
  resolveFixtureReference,
  resolveLiveAssetRoots,
  resolveLiveFixtures,
  resolveMainWorktreeRoot,
  selectLiveSuitesForScope,
  validateAccountDataModes,
} from './live-assets.mjs';

export {
  buildLiveStageAssetEnv,
  detectSecretWarnings,
  isExcludedSecretValue,
  loadLayeredLiveInputsEnv,
  loadLiveAssetsContext,
  parseCasesFromText,
  parseSuiteFrontmatter,
  resolveFixtureReference,
  resolveLiveAssetRoots,
  resolveMainWorktreeRoot,
  selectLiveSuitesForScope,
  validateAccountDataModes,
} from './live-assets.mjs';

export const LIVE_VERIFY_DRIVERS = ['orca-browser', 'playwright', 'orca-computer', 'adb', 'deskdive'];
export const LIVE_VERIFY_SURFACES = ['backend', 'web', 'desktop', 'android'];
export const SURFACE_DRIVER_COMPAT = {
  backend: ['orca-browser', 'playwright'],
  web: ['orca-browser', 'playwright'],
  desktop: ['orca-computer', 'deskdive'],
  android: ['adb'],
};
export const DEFAULT_LIVE_CASES_FILE = '.ai/live-verify-cases.md';
export const LIVE_VERIFY_STEP_NAMES = [
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
];

const LIVE_VERIFY_SECTION_RE = /^live\s+verification\s+plan$/i;
const LIVE_VERIFY_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;
const LIVE_VERIFY_NONE_RE = /^(?:[-*]\s+)?`?(?:none|n\/a|skip|无)`?[.!。]?$/i;
const HARNESS_RESERVED_CASES_PATHS = new Set([
  '.ai/live-inputs.local.env',
  '.ai/plan.md',
  '.ai/state.json',
  '.ai/run.lock',
  '.ai/run.log',
  '.ai/task.md',
  '.ai/summary.md',
  '.ai/blocker.md',
  '.ai/replan-handoff.md',
  '.ai/e2e-report.md',
  '.ai/flow.json',
  '.ai/self-review.md',
  '.ai/self.diff',
  '.ai/live-fix-response.md',
  '.ai/fix-post-live-response.md',
  '.ai/final-stat.txt',
  '.ai/refine-prev-plan.md',
  '.ai/refine-plan.diff',
  '.ai/replan-context.diff',
  '.ai/verify-error.log',
  '.ai/report.md',
]);

const KNOWN_FIELD_NAMES = new Map([
  ['driver', 'driver'],
  ['drivers', 'driver'],
  ['fallback', 'fallback'],
  ['gate', 'gate'],
  ['base suite', 'base_suite'],
  ['base suites', 'base_suite'],
  ['selected suite', 'selected_suites'],
  ['selected suites', 'selected_suites'],
  ['test cases file', 'test_cases_file'],
  ['test_cases_file', 'test_cases_file'],
  ['affected surfaces', 'affected_surfaces'],
  ['surface exemptions', 'surface_exemptions'],
  ['suite exemptions', 'suite_exemptions'],
  ['suite exemption', 'suite_exemptions'],
  ['target and preconditions', 'target_preconditions'],
  ['test data scope and forbidden actions', 'data_scope'],
  ['test cases', 'test_cases'],
  ['teardown', 'teardown'],
]);

function normalizeLabel(raw) {
  return String(raw || '')
    .replace(/&/g, ' and ')
    .replace(/[-_/]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function createEmptyInfo(overrides = {}) {
  return {
    enabled: false,
    hasSection: false,
    hasExplicitNone: false,
    drivers: [],
    invalidDrivers: [],
    fallback: 'none',
    gate: 'auto',
    baseSuites: [],
    missingBaseSuites: [],
    invalidBaseSuites: [],
    selectedSuites: [],
    missingSelectedSuites: [],
    invalidSelectedSuites: [],
    suiteExemptions: [],
    invalidSuiteExemptions: [],
    suiteSelection: null,
    dataModeViolations: [],
    accountDataModeViolations: [],
    isolatedWriteMissingTeardown: [],
    referencedAccounts: [],
    unknownAccountRefs: [],
    invalidFixtureRefs: [],
    missingAssetRoots: [],
    missingFixtures: [],
    fixtureErrors: [],
    liveAssets: null,
    baseSuiteCases: [],
    cases: [],
    inlineCases: [],
    casesFileCases: [],
    allCases: [],
    validCaseCount: 0,
    sectionValidCaseCount: 0,
    baseSuiteCasesCount: 0,
    casesFileCasesCount: 0,
    hasPlaceholder: false,
    secretWarnings: [],
    casesFileSecretWarnings: [],
    targetApp: null,
    adbSerial: null,
    androidPackage: null,
    targetUrl: null,
    hasTestCasesFileField: false,
    testCasesFileRaw: null,
    testCasesFile: null,
    casesFile: null,
    casesFileRelPath: null,
    casesFileAbsPath: null,
    casesFileExists: false,
    casesFileInvalid: false,
    casesFileInvalidReason: null,
    casesFileConflict: false,
    casesFileMissing: false,
    casesFileUsed: false,
    usesNewFormat: false,
    affectedSurfaces: [],
    invalidSurfaces: [],
    hasAffectedSurfacesField: false,
    surfaceExemptions: [],
    invalidSurfaceExemptions: [],
    requiredHumanInputs: { env: [], manual: [], errors: [], duplicates: { env: [], manual: [] } },
    requiredInputsErrors: [],
    duplicateCaseIds: [],
    casesFileMissingSurface: [],
    invalidCaseSurfaces: [],
    invalidCaseDrivers: [],
    coverage: { ok: true, missingSurfaces: [], uncoveredCases: [], invalidCaseSurfaces: [], warnings: [], notes: [] },
    detectedSurfaces: [],
    scopeAndroidUncovered: false,
    scopeNotes: [],
    ...overrides,
  };
}

function collectFields(sectionText) {
  const fields = new Map();
  let currentKey = null;
  for (const rawLine of String(sectionText || '').split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(?:[-*+]\s+)?\*\*([^*]+?)\*\*\s*[:：]?\s*(.*)$/);
    if (match) {
      const key = KNOWN_FIELD_NAMES.get(normalizeLabel(match[1]));
      if (key) {
        currentKey = key;
        if (!fields.has(key)) fields.set(key, []);
        fields.get(key).push(match[2]);
        continue;
      }
    }
    if (currentKey) fields.get(currentKey).push(rawLine);
  }
  return fields;
}

function getFieldText(fields, key) {
  const lines = fields.get(key);
  if (!lines) return '';
  return lines.join('\n').trim();
}

function splitListTokens(text) {
  return String(text || '')
    .replace(/`/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .split(/[,|，、;；\n]+/)
    .flatMap((part) => part.split(/\s+(?:or|and|\/)\s+/i))
    .map((part) =>
      part
        .replace(/^[\s\-*+•\d.)]+/, '')
        .replace(/[\s.\u3002]+$/, '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

function parseListField(text) {
  return [...new Set(splitListTokens(text))];
}

function extractBaseSuitePaths(text) {
  const raw = String(text || '');
  const tokens = [];
  for (const match of raw.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1].trim();
    if (token) tokens.push(token);
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine
      .replace(/`[^`\r\n]+`/g, ' __TICK__ ')
      .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, ' ')
      .replace(/(\S)\s+[-–—]{1,2}\s+.*$/, '$1')
      .replace(/__TICK__/g, ' ');
    for (const part of line.split(/[,|，、;；]+/)) {
      const token = part
        .replace(/^[\s\-*+•\d.)]+/, '')
        .trim()
        .replace(/^["']|["']$/g, '');
      if (!token || /^[—–]/.test(token)) continue;
      if (/^(?:and|or|&|和|与)$/i.test(token)) continue;
      if (/^(?:none|n\/a|skip|无)(?:\s|$)/i.test(token)) continue;
      tokens.push(token);
    }
  }
  const out = [];
  for (const token of tokens) {
    if (/^(?:none|n\/a|skip|无)$/i.test(token)) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

function parseTargetPreconditions(text) {
  const out = { targetApp: null, adbSerial: null, androidPackage: null, targetUrl: null };
  const scan = String(text || '')
    .replace(/\*\*/g, '')
    .replace(/^\s*[-*+]\s+/gm, '');
  const keyRe =
    /(?<![A-Za-z0-9_])`?(target[\s_-]*app|app|process|adb[\s_-]*serial|serial|package[\s_-]*name|package|target[\s_-]*url|url)`?\s*[:：]\s*([^\s,;，；\n]+)/gi;
  for (const match of scan.matchAll(keyRe)) {
    const key = match[1].trim().toLowerCase().replace(/[\s-]+/g, '_');
    const value = match[2]
      .trim()
      .replace(/^`+|`+$/g, '')
      .replace(/^["']|["']$/g, '');
    if (!value) continue;
    if (['app', 'target_app', 'process'].includes(key) && !out.targetApp) out.targetApp = value;
    else if (['adb_serial', 'serial'].includes(key) && !out.adbSerial) out.adbSerial = value;
    else if (['package', 'package_name'].includes(key) && !out.androidPackage) out.androidPackage = value;
    else if (['url', 'target_url'].includes(key) && !out.targetUrl) out.targetUrl = value;
  }
  return out;
}

function isPlainNone(text) {
  const cleaned = String(text || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  if (!cleaned) return false;
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length !== 1) return false;
  return LIVE_VERIFY_NONE_RE.test(lines[0]);
}

function normalizeRepoRelPath(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (
    (s.startsWith('`') && s.endsWith('`')) ||
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/+/g, '/');
  return s;
}

function isReservedHarnessCasesPath(relPath) {
  const p = String(relPath || '').toLowerCase();
  if (HARNESS_RESERVED_CASES_PATHS.has(p)) return true;
  if (p === '.ai' || p === '.ai/') return true;
  if (/^\.ai\/review-[^/]+\.(?:md|diff)$/.test(p)) return true;
  if (/^\.ai\/fix-[^/]*-response\.md$/.test(p)) return true;
  if (/^\.ai\/live-inputs[^/]*\.env$/.test(p)) return true;
  if (/^\.ai\/(?:archive|e2e-artifacts)(?:\/|$)/.test(p)) return true;
  return false;
}

function validateLiveCasesPath(cwd, raw) {
  const rawStr = String(raw ?? '');
  if (rawStr.includes('\0')) {
    return { invalid: true, invalidReason: 'path contains NUL byte' };
  }
  const trimmed = rawStr.trim();
  if (!trimmed) return { invalid: true, invalidReason: 'path is empty' };
  if (/[\\/]$/.test(trimmed)) {
    return { invalid: true, invalidReason: 'path points to a directory' };
  }
  const normalized = normalizeRepoRelPath(trimmed);
  if (!normalized) return { invalid: true, invalidReason: 'path is empty' };
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    path.isAbsolute(normalized) ||
    /^\/\//.test(normalized)
  ) {
    return { invalid: true, invalidReason: 'path must be repository-relative (absolute paths are forbidden)' };
  }
  const posixNorm = path.posix.normalize(normalized);
  if (posixNorm === '.' || posixNorm === '..' || posixNorm.startsWith('../')) {
    return { invalid: true, invalidReason: 'path escapes repository root' };
  }
  const absPath = path.resolve(cwd, normalized);
  const relToCwd = path.relative(cwd, absPath);
  if (!relToCwd || relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
    return { invalid: true, invalidReason: 'path escapes repository root' };
  }
  const relPath = relToCwd.replace(/\\/g, '/');
  if (isReservedHarnessCasesPath(relPath)) {
    return { invalid: true, invalidReason: `path is reserved for harness artifacts: ${relPath}` };
  }
  let exists = false;
  try {
    if (fs.existsSync(absPath)) {
      const stat = fs.statSync(absPath);
      if (stat.isDirectory()) {
        return { invalid: true, invalidReason: 'path points to a directory' };
      }
      if (!stat.isFile()) {
        return { invalid: true, invalidReason: 'path is not a regular file' };
      }
      exists = true;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      return { invalid: true, invalidReason: `path cannot be accessed: ${err?.message || 'unknown error'}` };
    }
  }
  return { invalid: false, invalidReason: null, relPath, absPath, exists };
}

export function resolveLiveCasesFile(
  cwd,
  { config = null, planCasesFile = null, planUsesNewFormat = false, allowDefault = false } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const configExplicit = config?.liveCasesFileExplicit === true;
  const configRaw =
    config && config.liveCasesFile !== undefined && config.liveCasesFile !== null
      ? config.liveCasesFile
      : DEFAULT_LIVE_CASES_FILE;
  const planDeclared = planCasesFile !== null && planCasesFile !== undefined;
  const legacy = () => ({
    relPath: null,
    absPath: null,
    exists: false,
    invalid: false,
    invalidReason: null,
    conflict: false,
    source: 'legacy',
  });

  let configInfo = null;
  if (configExplicit) {
    configInfo = validateLiveCasesPath(resolvedCwd, configRaw);
    if (configInfo.invalid) {
      return {
        relPath: null,
        absPath: null,
        exists: false,
        invalid: true,
        invalidReason: `configured liveCasesFile invalid: ${configInfo.invalidReason}`,
        conflict: false,
        source: 'config',
      };
    }
  }

  let planInfo = null;
  if (planDeclared) {
    planInfo = validateLiveCasesPath(resolvedCwd, planCasesFile);
    if (planInfo.invalid) {
      return {
        relPath: null,
        absPath: null,
        exists: false,
        invalid: true,
        invalidReason: `Test Cases File invalid: ${planInfo.invalidReason}`,
        conflict: false,
        source: 'plan',
      };
    }
  }

  if (configExplicit && planDeclared) {
    if (configInfo.relPath !== planInfo.relPath) {
      return {
        relPath: configInfo.relPath,
        absPath: configInfo.absPath,
        exists: configInfo.exists,
        invalid: false,
        invalidReason: null,
        conflict: true,
        source: 'conflict',
      };
    }
    return { ...configInfo, conflict: false, source: 'config' };
  }

  if (configExplicit) {
    return { ...configInfo, conflict: false, source: 'config' };
  }
  if (planDeclared) {
    return { ...planInfo, conflict: false, source: 'plan' };
  }

  const defaultAbs = path.resolve(resolvedCwd, DEFAULT_LIVE_CASES_FILE);
  const defaultExists = fs.existsSync(defaultAbs);
  if (allowDefault || planUsesNewFormat || defaultExists) {
    const defaultInfo = validateLiveCasesPath(resolvedCwd, DEFAULT_LIVE_CASES_FILE);
    return { ...defaultInfo, conflict: false, source: 'default' };
  }
  return legacy();
}

function extractCasesFilePathField(text) {
  const raw = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^[-*+]\s+/, '').trim();
    if (!line) continue;
    const tick = line.match(/`([^`\r\n]+)`/);
    if (tick) return tick[1].trim();
    let value = line.replace(/\*\*/g, '').trim();
    value = value.split(/\s+(?:—|–|--|-)\s+/)[0];
    value = value.split(/\s*[(（]/)[0].trim();
    const token = value.split(/\s+/)[0] || value;
    return token.replace(/^["']|["']$/g, '').replace(/[;,，；。]+$/g, '').trim();
  }
  return '';
}

function parseAffectedSurfacesField(text) {
  const tokens = parseListField(text);
  const surfaces = [];
  const invalid = [];
  for (const token of tokens) {
    if (['none', 'n/a', 'skip', '无'].includes(token)) continue;
    const cleaned = token.split(/[:：]/)[0].trim();
    if (LIVE_VERIFY_SURFACES.includes(cleaned)) {
      if (!surfaces.includes(cleaned)) surfaces.push(cleaned);
    } else if (!invalid.includes(cleaned)) {
      invalid.push(cleaned);
    }
  }
  return { surfaces, invalid };
}

function parseSurfaceExemptionsField(text) {
  const items = [];
  const invalid = [];
  const raw = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '').trim();
    if (!line) continue;
    if (/^(?:none|n\/a|skip|无)(?:\s|[.!。]|$)/i.test(line)) continue;
    const bare = line.replace(/\*\*/g, '').replace(/`/g, '').trim();
    let surface = '';
    let reason = '';
    const prefixed = bare.match(/^surface\s*[:：]\s*([A-Za-z_-]+)\s*(?:[:：—–]|\s+-\s+)\s*(.*)$/i);
    if (prefixed) {
      surface = prefixed[1].trim().toLowerCase();
      reason = prefixed[2].trim();
    } else {
      const sepMatch = bare.match(/^(.*?)(?:\s*[:：]\s*|\s*—\s*|\s*–\s*|\s+-\s+)(.*)$/);
      if (sepMatch) {
        surface = sepMatch[1].trim().toLowerCase().split(/\s+/)[0];
        reason = sepMatch[2].trim();
      } else {
        surface = bare.split(/\s+/)[0].trim().toLowerCase();
        reason = '';
      }
    }
    const validSurface = LIVE_VERIFY_SURFACES.includes(surface);
    const reasonCleaned = String(reason || '').trim();
    const placeholderReason =
      !reasonCleaned ||
      LIVE_VERIFY_PLACEHOLDER_RE.test(reasonCleaned) ||
      /^(?:todo|tbd|changeme|placeholder|n\/a|none|待补充|待定)[.!。]?$/i.test(reasonCleaned);
    const validReason = Boolean(reasonCleaned && !placeholderReason);
    const item = { surface, reason: reasonCleaned, valid: Boolean(validSurface && validReason) };
    if (!validSurface || !validReason) {
      invalid.push(item);
      continue;
    }
    if (!items.some((x) => x.surface === surface)) items.push(item);
  }
  return { items, invalid };
}

export function normalizeManualTaskId(taskId) {
  return String(taskId || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

export function getManualAckKey(taskId) {
  const norm = normalizeManualTaskId(taskId);
  return norm ? `ACK_${norm}` : null;
}

function parseInputFlags(rawFlags, label, errors) {
  let required = true;
  let secret = false;
  const tokens = String(rawFlags || '')
    .split(/[,，;；\s]+/)
    .map((t) => t.replace(/[`*]/g, '').trim().toLowerCase())
    .filter(Boolean);
  let sawRequired = false;
  let sawOptional = false;
  for (const token of tokens) {
    if (token === 'required') {
      sawRequired = true;
      required = true;
    } else if (token === 'optional') {
      sawOptional = true;
      required = false;
    } else if (token === 'secret') {
      secret = true;
    } else if (token === 'plain') {
      secret = false;
    } else {
      errors.push(`Invalid Required Human Inputs flag "${token}" for ${label}`);
    }
  }
  if (sawRequired && sawOptional) {
    errors.push(`Conflicting required/optional flags for ${label}`);
  }
  return { required, secret };
}

/**
 * Parse the machine-readable `## Required Human Inputs` section of live verification cases.
 * Returns only key/task metadata and descriptions (never input values).
 */
export function parseRequiredHumanInputs(text) {
  const source = String(text ?? '');
  const hasSection = /^\s*##\s+required\s+human\s+inputs\b/im.test(source);
  const section = hasSection
    ? extractMarkdownSection(source, /^required\s+human\s+inputs$/i)
    : source;
  const env = [];
  const manual = [];
  const errors = [];
  const duplicates = { env: [], manual: [] };
  const seenEnv = new Map();
  const seenManual = new Map();
  let current = null;
  let inFence = null;

  for (const rawLine of section.split(/\r?\n/)) {
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) inFence = { ch: marker[0], len: marker.length };
      else if (inFence.ch === marker[0] && marker.length >= inFence.len) inFence = null;
      continue;
    }
    if (inFence) continue;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (hasSection && current) current = null;
      continue;
    }
    if (trimmed.startsWith('<!--') || trimmed.startsWith('#')) continue;

    const envMatch = rawLine.match(/^\s*(?:[-*+]\s+)?(?:\*\*)?env(?:\*\*)?\s*[:：]\s*(.+)$/i);
    const manualMatch = rawLine.match(/^\s*(?:[-*+]\s+)?(?:\*\*)?manual(?:\*\*)?\s*[:：]\s*(.+)$/i);
    if (!envMatch && !manualMatch) {
      if (
        current &&
        /^\s+/.test(rawLine) &&
        !/^\s*(?:[-*+]\s+)?(?:\*\*)?(?:env|manual)(?:\*\*)?\s*[:：]/i.test(rawLine)
      ) {
        current.description = `${current.description ? `${current.description} ` : ''}${trimmed}`.trim();
      }
      continue;
    }

    const isEnv = Boolean(envMatch);
    const restRaw = (isEnv ? envMatch[1] : manualMatch[1]).trim();
    let rest = restRaw;
    let head = rest;
    let description = '';
    const dashMatch = head.match(/\s*(?:—|–|--|\s-\s)\s*(.*)$/);
    if (dashMatch) {
      description = dashMatch[1].trim();
      head = head.slice(0, dashMatch.index).trim();
    }
    const flagsMatch = head.match(/\(([^)]*)\)|（([^）]*)）/);
    const flagText = flagsMatch ? (flagsMatch[1] ?? flagsMatch[2] ?? '') : '';
    if (flagsMatch) {
      const idx = flagsMatch.index;
      head = `${head.slice(0, idx)} ${head.slice(idx + flagsMatch[0].length)}`.trim();
    }
    const identifier = (head.split(/\s+/)[0] || '').replace(/^[`*\s]+|[`*\s]+$/g, '').trim();
    if (isEnv) {
      const key = identifier;
      const flags = parseInputFlags(flagText, `env:${key || '(missing)'}`, errors);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        errors.push(`Invalid env key "${key}" (must match ^[A-Za-z_][A-Za-z0-9_]*$)`);
        current = null;
        continue;
      }
      const keyUpper = key.toUpperCase();
      if (seenEnv.has(keyUpper)) {
        duplicates.env.push(key);
        errors.push(`Duplicate env key: ${key}`);
      } else {
        seenEnv.set(keyUpper, key);
      }
      current = {
        kind: 'env',
        key,
        required: flags.required,
        secret: flags.secret,
        description,
      };
      env.push(current);
    } else {
      const id = identifier;
      const ackKey = getManualAckKey(id);
      const flags = parseInputFlags(flagText, `manual:${id || '(missing)'}`, errors);
      if (!id || !ackKey) {
        errors.push(`Invalid manual task id "${id}" (must contain ASCII letters or digits)`);
        current = null;
        continue;
      }
      const ackUpper = ackKey.toUpperCase();
      if (seenManual.has(ackUpper)) {
        duplicates.manual.push(id);
        errors.push(`Duplicate manual task id: ${id}`);
      } else {
        seenManual.set(ackUpper, id);
      }
      current = {
        kind: 'manual',
        id,
        taskId: id,
        ackKey,
        ackEntry: `${ackKey}=1`,
        required: flags.required,
        description,
      };
      manual.push(current);
    }
  }

  return {
    hasSection,
    env,
    manual,
    items: [...env, ...manual],
    errors,
    duplicates,
  };
}

export function inspectLiveCasesFile(content, { cwd = null, relPath = null } = {}) {
  const text = String(content ?? '');
  const hasTestCasesSection = /^\s*##\s+test\s+cases\b/im.test(text);
  const casesBody = hasTestCasesSection
    ? extractMarkdownSection(text, /^test\s+cases$/i)
    : text;
  const cases = parseCasesFromText(casesBody).map((c) => ({ ...c, _source: relPath || 'cases-file' }));
  const requiredHumanInputs = parseRequiredHumanInputs(text);
  const secretWarnings = detectSecretWarnings(
    text,
    relPath ? `Live Verification cases file (${relPath})` : 'Live Verification cases file',
  );
  return {
    exists: true,
    relPath,
    hasTestCasesSection,
    requiredHumanInputs,
    cases,
    validCaseCount: cases.filter((c) => c.valid).length,
    missingSurfaceCases: cases.filter((c) => !c.hasSurface || !LIVE_VERIFY_SURFACES.includes(c.surface)).map((c) => c.id),
    secretWarnings,
    errors: requiredHumanInputs.errors,
  };
}

function collectPlanCasesForCoverage(planInfo, casesInfo = null) {
  const info = planInfo || {};
  const ci = casesInfo && typeof casesInfo === 'object' ? casesInfo : null;
  const collected = [];
  const seen = new Set();
  const add = (cases, source) => {
    for (const c of Array.isArray(cases) ? cases : []) {
      if (!c || !c.id) continue;
      const caseSource = String(c._source || source);
      const key = `${caseSource}:${String(c.id).toUpperCase()}:${String(c.surface || '').toLowerCase()}:${String(c.driver || '').toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push({ ...c, _source: caseSource });
    }
  };
  if (Array.isArray(info.allCases) && info.allCases.length > 0) add(info.allCases, 'plan');
  add(info.casesFileCases, 'cases-file');
  add(ci?.cases, 'cases-file');
  add(info.inlineCases, 'inline');
  add(info.baseSuiteCases, 'base-suite');
  if (collected.length === 0) add(info.cases, 'inline');
  return collected;
}

function caseDriversForCoverage(caseObj, planDrivers = []) {
  const list = Array.isArray(caseObj?.drivers) && caseObj.drivers.length > 0
    ? caseObj.drivers
    : caseObj?.driver
      ? splitListTokens(caseObj.driver)
      : [];
  const normalized = list.map((d) => String(d || '').trim().toLowerCase()).filter(Boolean);
  return normalized.length > 0 ? normalized : planDrivers;
}

export function surfaceListFromExemptions(exemptions = []) {
  const out = new Set();
  for (const item of Array.isArray(exemptions) ? exemptions : []) {
    if (!item) continue;
    if (typeof item === 'string') {
      const m = String(item).match(/^([A-Za-z_-]+)/);
      if (m && LIVE_VERIFY_SURFACES.includes(m[1].toLowerCase())) out.add(m[1].toLowerCase());
      continue;
    }
    if (item.valid !== false && item.reason && String(item.reason).trim()) {
      const s = String(item.surface || '').toLowerCase();
      if (LIVE_VERIFY_SURFACES.includes(s)) out.add(s);
    }
  }
  return out;
}

/**
 * Deterministic coverage matrix: Affected Surfaces -> valid E2E case + compatible driver,
 * with explicit non-empty exemptions accepted.
 */
export function evaluateLiveCoverage(planInfo, casesInfo = null, { cwd = null, planText = '' } = {}) {
  const info = planInfo || {};
  const ci = casesInfo && typeof casesInfo === 'object' ? casesInfo : null;
  const allCases = collectPlanCasesForCoverage(info, ci);
  const planDrivers = (Array.isArray(info.drivers) ? info.drivers : []).map((d) => String(d).toLowerCase());
  const affected = (Array.isArray(info.affectedSurfaces) ? info.affectedSurfaces : []).filter((s) =>
    LIVE_VERIFY_SURFACES.includes(s),
  );
  const hasCasesFileField = Boolean(
    info.hasTestCasesFileField ||
      info.testCasesFileRaw ||
      (info.casesFile && info.casesFile.source && info.casesFile.source !== 'legacy') ||
      (info.casesFileCases && info.casesFileCases.length > 0),
  );
  const casesFilePath = info.casesFileRelPath || info.casesFile?.relPath || null;
  const newFormat = Boolean(
    info.usesNewFormat ||
      hasCasesFileField ||
      info.hasAffectedSurfacesField ||
      affected.length > 0,
  );

  const missingSurfaces = [];
  const driverMismatchSurfaces = [];
  const uncoveredCases = [];
  const invalidCaseSurfaces = [];
  const invalidCaseDrivers = [];
  const warnings = [];
  const notes = [];
  const exemptions = Array.isArray(info.surfaceExemptions) ? info.surfaceExemptions : [];
  const validExemptSurfaces = surfaceListFromExemptions(exemptions);
  const planCaseIdsMissingSurface = [];
  const checkMissingSurface = (caseObj, required) => {
    if (!required) return false;
    if (caseObj.hasSurface && LIVE_VERIFY_SURFACES.includes(caseObj.surface)) return false;
    if (!uncoveredCases.includes(caseObj.id)) uncoveredCases.push(caseObj.id);
    planCaseIdsMissingSurface.push(caseObj.id);
    return true;
  };

  const casesFileCaseIds = new Set();
  if (Array.isArray(info.casesFileCases)) {
    for (const c of info.casesFileCases) if (c?.id) casesFileCaseIds.add(String(c.id).toUpperCase());
  }
  if (ci?.cases) {
    for (const c of ci.cases) if (c?.id) casesFileCaseIds.add(String(c.id).toUpperCase());
  }

  for (const c of allCases) {
    const fromCasesFile = casesFileCaseIds.has(String(c.id).toUpperCase()) || c._source === 'cases-file';
    if (fromCasesFile && hasCasesFileField) {
      checkMissingSurface(c, true);
    } else if (newFormat && affected.length > 0 && info.hasAffectedSurfacesField && !c.hasSurface) {
      // Inline/base cases without Surface do not auto-satisfy Affected Surfaces,
      // but remain valid regression cases (so only mark if they claim a surface).
    }
    if (!c.surface) continue;
    const surface = String(c.surface).toLowerCase();
    if (!LIVE_VERIFY_SURFACES.includes(surface)) {
      if (!invalidCaseSurfaces.includes(c.id)) invalidCaseSurfaces.push(c.id);
      notes.push(`Case ${c.id} declares unsupported Surface: ${c.surface}`);
      continue;
    }
    if (Array.isArray(c.drivers) && c.drivers.length > 0) {
      const compat = SURFACE_DRIVER_COMPAT[surface] || [];
      if (!c.drivers.some((d) => compat.includes(String(d).toLowerCase()))) {
        if (!invalidCaseDrivers.includes(c.id)) invalidCaseDrivers.push(c.id);
        if (!invalidCaseSurfaces.includes(c.id)) invalidCaseSurfaces.push(c.id);
        notes.push(
          `Case ${c.id} Driver (${c.drivers.join(', ')}) is incompatible with Surface ${surface}; expected one of: ${compat.join(', ')}`,
        );
      }
    }
  }

  if (newFormat && affected.length === 0) {
    notes.push('New-format Live Verification Plan must declare a non-empty Affected Surfaces list');
  }

  for (const surface of affected) {
    if (validExemptSurfaces.has(surface)) continue;
    const compat = SURFACE_DRIVER_COMPAT[surface] || [];
    if (compat.length > 0 && !planDrivers.some((d) => compat.includes(d))) {
      driverMismatchSurfaces.push(surface);
      notes.push(
        `Live Verification Plan Drivers (${planDrivers.join(', ') || 'none'}) have no compatible driver for ${surface} (expected one of: ${compat.join(', ')})`,
      );
    }
    const covered = allCases.some((c) => {
      if (c.valid === false || String(c.surface || '').toLowerCase() !== surface) return false;
      const drivers = caseDriversForCoverage(c, planDrivers);
      if (!drivers.some((d) => compat.includes(d))) return false;
      return true;
    });
    if (!covered) {
      missingSurfaces.push(surface);
      const exemptionInvalid = Array.isArray(info.invalidSurfaceExemptions)
        ? info.invalidSurfaceExemptions.some((e) => (typeof e === 'string' ? e.includes(surface) : e?.surface === surface))
        : false;
      notes.push(
        exemptionInvalid
          ? `Affected surface ${surface} has an invalid Surface Exemption (reason is empty/placeholder) and no valid E2E case`
          : `Affected surface ${surface} has no valid E2E case with compatible driver and no Surface Exemption`,
      );
    }
  }

  // Web/desktop scope heuristics are warning-only and never block coverage.
  if (Array.isArray(info.detectedSurfaces)) {
    for (const s of info.detectedSurfaces) {
      if (s !== 'android' && s !== 'backend' && affected.length > 0 && !affected.includes(s)) {
        warnings.push(`Scope heuristic suggests ${s} changes; consider adding ${s} to Affected Surfaces or a Surface Exemption`);
      }
    }
  }

  const invalidSurfaces = (Array.isArray(info.invalidSurfaces) ? info.invalidSurfaces : []).filter(Boolean);
  if (invalidSurfaces.length > 0) {
    notes.push(`Live Verification Plan lists unsupported Affected Surface(s): ${invalidSurfaces.join(', ')}`);
  }
  if (Array.isArray(info.invalidSurfaceExemptions)) {
    for (const bad of info.invalidSurfaceExemptions) {
      const s = typeof bad === 'string' ? bad : bad?.surface || '(unknown)';
      notes.push(`Surface Exemption for ${s} is invalid (surface unsupported or reason missing/placeholder)`);
    }
  }

  const invalidExemptions = Array.isArray(info.invalidSurfaceExemptions) ? info.invalidSurfaceExemptions : [];
  const missingAffectedSurfaces = Boolean(newFormat && affected.length === 0);
  const ok =
    !missingAffectedSurfaces &&
    missingSurfaces.length === 0 &&
    driverMismatchSurfaces.length === 0 &&
    uncoveredCases.length === 0 &&
    invalidCaseSurfaces.length === 0 &&
    invalidCaseDrivers.length === 0 &&
    invalidSurfaces.length === 0 &&
    invalidExemptions.length === 0;

  return {
    ok,
    missingSurfaces,
    driverMismatchSurfaces,
    uncoveredCases,
    invalidCaseSurfaces,
    invalidCaseDrivers,
    invalidSurfaces,
    invalidSurfaceExemptions: Array.isArray(info.invalidSurfaceExemptions) ? info.invalidSurfaceExemptions : [],
    missingAffectedSurfaces,
    missingSurfaceCases: [...new Set(planCaseIdsMissingSurface)],
    affectedSurfaces: affected,
    exemptions,
    warnings,
    notes,
  };
}

function extractPathTokensFromText(text) {
  const tokens = new Set();
  const source = String(text ?? '');
  for (const match of source.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1].trim();
    if (token) tokens.add(token);
  }
  for (const rawLine of source.split(/\r?\n/)) {
    for (const match of rawLine.matchAll(/(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+|\b[A-Za-z0-9_-]+\.(?:java|kt|kts|gradle|xml|md|tsx?|jsx?|vue)\b/g)) {
      const token = match[0].trim();
      if (token) tokens.add(token);
    }
  }
  return [...tokens].map((t) => t.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, ''));
}

function directoryHasAndroidProject(cwd, token) {
  const clean = String(token || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = clean.split('/').filter(Boolean);
  const dirs = [];
  for (let i = 0; i < parts.length; i += 1) {
    const prefix = parts.slice(0, i).join('/');
    dirs.push(prefix ? path.resolve(cwd, prefix) : path.resolve(cwd));
  }
  const markers = [
    'build.gradle',
    'build.gradle.kts',
    'settings.gradle',
    'settings.gradle.kts',
    'AndroidManifest.xml',
    'gradlew',
    'app/build.gradle',
    'app/build.gradle.kts',
    'app/src/main/AndroidManifest.xml',
  ];
  for (const dir of dirs.slice(0, 6)) {
    for (const marker of markers) {
      try {
        if (fs.existsSync(path.join(dir, marker))) return true;
      } catch {
        // ignore
      }
    }
  }
  return false;
}

/**
 * Conservative deterministic surface detection from `## Scope & Files` paths.
 * Android signals are enforced by preflight; web/desktop heuristics are warning-only.
 */
export function detectSurfacesFromScope(cwd, scopeText = '', planText = '') {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const explicitScope = String(scopeText || '');
  let scopeSource = explicitScope;
  if (!scopeSource && planText) {
    scopeSource = extractMarkdownSection(planText, /^scope\b/i);
  } else if (explicitScope && /^\s*##\s+/.test(explicitScope)) {
    scopeSource = extractMarkdownSection(explicitScope, /^scope\b/i) || explicitScope;
  }
  if (!scopeSource && planText) {
    const fromPlan = extractMarkdownSection(planText, /^scope\b/i);
    if (fromPlan) scopeSource = fromPlan;
  }
  const tokens = extractPathTokensFromText(scopeSource);
  const detected = new Set();
  const rootMarkers = [
    'build.gradle',
    'build.gradle.kts',
    'settings.gradle',
    'settings.gradle.kts',
    'AndroidManifest.xml',
    'gradlew',
    'gradlew.bat',
    'app/build.gradle',
    'app/build.gradle.kts',
    'app/src/main/AndroidManifest.xml',
  ];
  let repoLooksAndroid = false;
  for (const marker of rootMarkers) {
    try {
      if (fs.existsSync(path.join(resolvedCwd, marker))) {
        repoLooksAndroid = true;
        break;
      }
    } catch {
      // ignore
    }
  }

  for (const rawToken of tokens) {
    const token = String(rawToken || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!token || /^https?:/i.test(token)) continue;
    const lower = token.toLowerCase();
    const hasAndroidContext =
      /(^|\/)android([/-]|$)/i.test(lower) ||
      /(^|\/)android-[^/]+\//i.test(lower) ||
      /(^|\/)[^/]*-android\//i.test(lower) ||
      /(^|\/)app\/src\/main\/(?:java|kotlin)\//i.test(lower) ||
      /(^|\/)src\/main\/AndroidManifest\.xml$/i.test(lower);
    const isManifest = /(^|\/)androidmanifest\.xml$/i.test(lower);
    const isResPath = /(^|\/)res\/(?:layout|values|drawable|mipmap|xml|raw|anim|menu)\//i.test(lower) ||
      /(^|\/)src\/main\/res\//i.test(lower);
    const isAndroidCode = /\.(java|kt|kts)$/i.test(lower) || /(^|\/)build\.gradle(?:\.kts)?$/i.test(lower);
    const isGradleFile = /\.gradle(?:\.kts)?$/i.test(lower) || /(^|\/)gradlew(?:\.bat)?$/i.test(lower) || /(^|\/)gradle\.properties$/i.test(lower);
    const hasAndroidProject = repoLooksAndroid || directoryHasAndroidProject(resolvedCwd, token);
    if (
      isManifest ||
      ((isAndroidCode || isGradleFile || isResPath) && (hasAndroidContext || hasAndroidProject || (isResPath && /(^|\/)src\/main\//i.test(lower))))
    ) {
      detected.add('android');
    }
    if (
      /(^|\/)(web-client|frontend|src\/pages)(\/|$)/i.test(lower) ||
      /(^|\/)(web-client|frontend)(\/|$)/i.test(lower)
    ) {
      detected.add('web');
    }
    if (/(^|\/)(desktop|electron)(\/|$)/i.test(lower) || /\.(?:swift|xcworkspace|xcodeproj)(?:\/|$)/i.test(lower)) {
      detected.add('desktop');
    }
  }
  return LIVE_VERIFY_SURFACES.filter((s) => detected.has(s));
}

/**
 * Parse and validate the optional `## Live Verification Plan` section of `.ai/plan.md`.
 * Missing section or an explicit `none`/`n/a`/`skip`/`无` body yields `enabled: false`.
 */
export function inspectLiveVerificationPlan(
  planText,
  { cwd = null, config = null, casesContentOverride = null } = {},
) {
  const rawSection = extractMarkdownSection(planText, LIVE_VERIFY_SECTION_RE);
  if (!rawSection) {
    if (!cwd) return createEmptyInfo({ hasSection: false });
    return createEmptyInfo({ hasSection: false });
  }

  if (isPlainNone(rawSection)) {
    return createEmptyInfo({ enabled: false, hasSection: true, hasExplicitNone: true });
  }

  const cleaned = rawSection.replace(/<!--[\s\S]*?-->/g, '');
  if (isPlainNone(cleaned)) {
    return createEmptyInfo({ enabled: false, hasSection: true, hasExplicitNone: true });
  }

  const fields = collectFields(cleaned);
  const driverTokens = parseListField(getFieldText(fields, 'driver'));
  const drivers = [];
  const invalidDrivers = [];
  const ignoredTokens = new Set(['none', 'n/a', 'skip', '无']);
  for (const token of driverTokens) {
    if (ignoredTokens.has(token)) continue;
    if (LIVE_VERIFY_DRIVERS.includes(token)) {
      if (!drivers.includes(token)) drivers.push(token);
    } else if (!invalidDrivers.includes(token)) {
      invalidDrivers.push(token);
    }
  }

  const fallbackText = getFieldText(fields, 'fallback').toLowerCase();
  const fallback = /\bdeskdive\b/.test(fallbackText) ? 'deskdive' : 'none';

  const gateText = getFieldText(fields, 'gate').toLowerCase();
  let gate = null;
  if (/\bgated\b/.test(gateText)) gate = 'gated';
  else if (/\bauto\b/.test(gateText)) gate = 'auto';
  else if (/\bdeskdive\b/.test(gateText)) gate = 'gated';
  if (!gate) gate = drivers.includes('deskdive') ? 'gated' : 'auto';

  const resolvedCwd = path.resolve(cwd || process.cwd());
  const baseSuites = [];
  const missingBaseSuites = [];
  const invalidBaseSuites = [];
  const selectedSuites = [];
  const missingSelectedSuites = [];
  const invalidSelectedSuites = [];
  const baseSuiteCases = [];
  let baseSuiteCasesCount = 0;
  const loadedSuiteKeys = new Set();
  const loadSuitePathList = (rawPaths, { kind, validList, missingList, invalidList }) => {
    for (const rel of rawPaths) {
      const trimmed = rel.trim();
      const unsafe =
        !trimmed ||
        path.isAbsolute(trimmed) ||
        /^[A-Za-z]:/.test(trimmed) ||
        /^[\\/]/.test(trimmed) ||
        trimmed.includes('\0');
      if (unsafe) {
        invalidList.push(trimmed);
        continue;
      }
      const resolved = path.resolve(resolvedCwd, trimmed);
      const relToCwd = path.relative(resolvedCwd, resolved);
      if (!relToCwd || relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
        invalidList.push(trimmed);
        continue;
      }
      validList.push(trimmed);
      const normRel = relToCwd.replace(/\\/g, '/');
      let content = null;
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          missingList.push(trimmed);
          continue;
        }
        content = fs.readFileSync(resolved, 'utf8');
      } catch {
        missingList.push(trimmed);
        continue;
      }
      if (loadedSuiteKeys.has(normRel)) continue;
      loadedSuiteKeys.add(normRel);
      const suiteSource = kind === 'selected_suites' ? 'selected-suite' : 'base-suite';
      const fm = parseSuiteFrontmatter(content);
      const loadedCases = parseCasesFromText(fm.body || content).map((c) => ({
        ...c,
        account: c.account || fm.default_account || null,
        dataMode: c.dataMode || fm.data_mode || null,
        tier: c.tier || fm.tier || null,
        _suite: normRel,
        _source: `${suiteSource}:${trimmed}`,
      }));
      baseSuiteCases.push(...loadedCases);
      baseSuiteCasesCount += loadedCases.filter((c) => c.valid).length;
    }
  };
  loadSuitePathList(extractBaseSuitePaths(getFieldText(fields, 'base_suite')), {
    kind: 'base_suite',
    validList: baseSuites,
    missingList: missingBaseSuites,
    invalidList: invalidBaseSuites,
  });
  loadSuitePathList(extractBaseSuitePaths(getFieldText(fields, 'selected_suites')), {
    kind: 'selected_suites',
    validList: selectedSuites,
    missingList: missingSelectedSuites,
    invalidList: invalidSelectedSuites,
  });

  const targetInfo = parseTargetPreconditions(getFieldText(fields, 'target_preconditions'));

  const hasTestCasesFileField = fields.has('test_cases_file');
  const testCasesFileRaw = hasTestCasesFileField
    ? extractCasesFilePathField(getFieldText(fields, 'test_cases_file'))
    : null;
  const hasAffectedSurfacesField = fields.has('affected_surfaces');
  const affectedParsed = hasAffectedSurfacesField
    ? parseAffectedSurfacesField(getFieldText(fields, 'affected_surfaces'))
    : { surfaces: [], invalid: [] };
  const exemptionsParsed = fields.has('surface_exemptions')
    ? parseSurfaceExemptionsField(getFieldText(fields, 'surface_exemptions'))
    : { items: [], invalid: [] };
  const suiteExemptionsParsed = fields.has('suite_exemptions')
    ? parseSuiteExemptionsField(getFieldText(fields, 'suite_exemptions'))
    : { items: [], invalid: [] };

  const usesNewFormat = Boolean(hasTestCasesFileField || hasAffectedSurfacesField);
  const casesFile = resolveLiveCasesFile(resolvedCwd, {
    config: config || null,
    planCasesFile: hasTestCasesFileField ? testCasesFileRaw : null,
    planUsesNewFormat: usesNewFormat,
  });

  let casesFileCases = [];
  let casesFileValidCount = 0;
  let casesFileSecretWarnings = [];
  let requiredHumanInputs = { env: [], manual: [], items: [], errors: [], duplicates: { env: [], manual: [] } };
  let casesFileMissingSurface = [];
  let casesFileUnreadable = false;
  let casesContent = null;
  let casesFileHasPlaceholder = false;
  let casesFileHasTestCasesSection = false;
  const hasCasesContentOverride = typeof casesContentOverride === 'string';
  let effectiveCasesFile = casesFile;
  if (hasCasesContentOverride && !casesFile.invalid && !casesFile.conflict) {
    // In-memory cases content (e.g. 0ms /super-orch-btw validation) replaces the disk read and
    // is treated as an existing cases file so Plan + Cases + Live Coverage can be checked without
    // writing to the hot workspace path first.
    casesContent = casesContentOverride;
    effectiveCasesFile = { ...casesFile, exists: true };
  } else if (!casesFile.invalid && !casesFile.conflict && casesFile.exists && casesFile.absPath) {
    try {
      const stat = fs.statSync(casesFile.absPath);
      if (!stat.isFile()) {
        casesFileUnreadable = true;
      } else {
        casesContent = fs.readFileSync(casesFile.absPath, 'utf8');
      }
    } catch {
      casesFileUnreadable = true;
    }
  }
  const casesFileMissing = Boolean(
    !effectiveCasesFile.invalid &&
      !effectiveCasesFile.conflict &&
      !casesFileUnreadable &&
      !effectiveCasesFile.exists &&
      effectiveCasesFile.source !== 'legacy' &&
      (hasTestCasesFileField || config?.liveCasesFileExplicit === true),
  );
  if (casesContent !== null) {
    const inspected = inspectLiveCasesFile(casesContent, { cwd: resolvedCwd, relPath: casesFile.relPath });
    casesFileCases = inspected.cases;
    casesFileValidCount = inspected.validCaseCount;
    casesFileSecretWarnings = inspected.secretWarnings;
    requiredHumanInputs = inspected.requiredHumanInputs;
    casesFileMissingSurface = inspected.missingSurfaceCases;
    casesFileHasPlaceholder = LIVE_VERIFY_PLACEHOLDER_RE.test(
      casesContent.replace(/<!--[\s\S]*?-->/g, ''),
    );
    casesFileHasTestCasesSection = Boolean(inspected.hasTestCasesSection);
  }

  const inlineCases = parseCasesFromText(getFieldText(fields, 'test_cases')).map((c) => ({
    ...c,
    _source: 'inline',
  }));
  const cases = [...casesFileCases, ...inlineCases];
  const allCases = [...casesFileCases, ...inlineCases, ...baseSuiteCases];
  const sectionValidCaseCount = inlineCases.filter((c) => c.valid).length;
  const validCaseCount =
    sectionValidCaseCount +
    baseSuiteCasesCount +
    casesFileValidCount;

  // Cross-source duplicate E2E-<n> IDs (case-insensitive).
  const idCounts = new Map();
  const idDisplay = new Map();
  for (const c of allCases) {
    if (!c?.id) continue;
    const upper = String(c.id).toUpperCase();
    idCounts.set(upper, (idCounts.get(upper) || 0) + 1);
    if (!idDisplay.has(upper)) idDisplay.set(upper, c.id);
  }
  const duplicateCaseIds = [...idCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([upper]) => idDisplay.get(upper) || upper);

  const hasPlaceholder =
    LIVE_VERIFY_PLACEHOLDER_RE.test(cleaned) || casesFileHasPlaceholder;
  const secretWarnings = [
    ...new Set([...detectSecretWarnings(cleaned), ...casesFileSecretWarnings]),
  ];

  const scopeSection = extractMarkdownSection(planText, /^scope\b/i);
  const detectedSurfaces = detectSurfacesFromScope(resolvedCwd, scopeSection, planText);
  const scopeNotes = [];
  let scopeAndroidUncovered = false;

  const liveAssetsCtx = loadLiveAssetsContext(resolvedCwd, { config: config || null });
  const liveAssetsPresent = Boolean(liveAssetsCtx.exists);
  let suiteSelection = null;
  let referencedAccounts = [];
  let unknownAccountRefs = [];
  let dataModeViolations = [];
  let isolatedWriteMissingTeardown = [];
  let invalidFixtureRefs = [];
  let missingAssetRoots = [];
  let missingFixtures = [];
  let fixtureErrors = [];
  let liveAssetsResolvedRoots = null;
  if (liveAssetsPresent) {
    suiteSelection = selectLiveSuitesForScope(liveAssetsCtx, {
      scopeText: scopeSection,
      affectedSurfaces: affectedParsed.surfaces,
      selectedSuites,
      baseSuites,
      suiteExemptions: suiteExemptionsParsed.items,
    });
    const selectedSuiteObjects = Array.isArray(suiteSelection.selectedSuiteObjects)
      ? suiteSelection.selectedSuiteObjects
      : [];
    referencedAccounts = collectReferencedAccountIds({
      cases: allCases,
      suites: selectedSuiteObjects,
    });
    requiredHumanInputs = mergeRequiredHumanInputsWithAccounts(
      requiredHumanInputs,
      liveAssetsCtx.accounts,
      referencedAccounts,
    );
    const dataModeResult = validateAccountDataModes(allCases, liveAssetsCtx.accounts);
    dataModeViolations = [...dataModeResult];
    unknownAccountRefs = Array.isArray(dataModeResult.unknownAccounts)
      ? [...dataModeResult.unknownAccounts]
      : [];
    isolatedWriteMissingTeardown = collectIsolatedWriteMissingTeardown(allCases);
    const referencedFixtureIds = collectReferencedFixtureIds(allCases, selectedSuiteObjects);
    const fixtureCheck = resolveLiveFixtures(resolvedCwd, {
      config: config || null,
      assetsCtx: liveAssetsCtx,
      referencedFixtureIds,
      includeManifestRequired: true,
    });
    invalidFixtureRefs = fixtureCheck.invalidFixtureRefs || [];
    missingAssetRoots = fixtureCheck.missingAssetRoots || [];
    missingFixtures = fixtureCheck.missingFixtures || [];
    fixtureErrors = fixtureCheck.fixtureErrors || [];
    liveAssetsResolvedRoots = fixtureCheck.resolvedRoots || null;
  }

  const baseInfo = {
    enabled: true,
    hasSection: true,
    hasExplicitNone: false,
    drivers,
    invalidDrivers,
    fallback,
    gate,
    baseSuites,
    missingBaseSuites,
    invalidBaseSuites,
    selectedSuites,
    missingSelectedSuites,
    invalidSelectedSuites,
    missingRequiredSuites: suiteSelection?.missingSelectedSuites || [],
    suiteExemptions: suiteExemptionsParsed.items,
    invalidSuiteExemptions: suiteExemptionsParsed.invalid,
    suiteSelection,
    dataModeViolations,
    accountDataModeViolations: dataModeViolations,
    isolatedWriteMissingTeardown,
    referencedAccounts,
    unknownAccountRefs,
    invalidFixtureRefs,
    missingAssetRoots,
    missingFixtures,
    fixtureErrors,
    liveAssets: {
      exists: liveAssetsPresent,
      liveTestsDir: liveAssetsCtx.liveTestsDir,
      errors: [...(liveAssetsCtx.errors || [])],
      resolvedRoots: liveAssetsResolvedRoots,
    },
    baseSuiteCases,
    cases,
    inlineCases,
    casesFileCases,
    allCases,
    validCaseCount,
    sectionValidCaseCount,
    baseSuiteCasesCount,
    casesFileCasesCount: casesFileValidCount,
    hasPlaceholder,
    secretWarnings,
    casesFileSecretWarnings,
    ...targetInfo,
    hasTestCasesFileField,
    testCasesFileRaw,
    testCasesFile: testCasesFileRaw,
    casesFile: effectiveCasesFile,
    casesFileRelPath: effectiveCasesFile.relPath,
    casesFileAbsPath: effectiveCasesFile.absPath,
    casesFileExists: Boolean(effectiveCasesFile.exists),
    casesFileInvalid: Boolean(effectiveCasesFile.invalid),
    casesFileInvalidReason: effectiveCasesFile.invalidReason || null,
    casesFileConflict: Boolean(effectiveCasesFile.conflict),
    casesFileMissing,
    casesFileUnreadable,
    casesFileUsed: Boolean(casesContent !== null),
    casesFileHasPlaceholder,
    casesFileHasTestCasesSection,
    usesNewFormat,
    affectedSurfaces: affectedParsed.surfaces,
    invalidSurfaces: affectedParsed.invalid,
    hasAffectedSurfacesField,
    surfaceExemptions: exemptionsParsed.items,
    invalidSurfaceExemptions: exemptionsParsed.invalid,
    requiredHumanInputs,
    requiredInputsErrors: Array.isArray(requiredHumanInputs.errors) ? requiredHumanInputs.errors : [],
    duplicateCaseIds,
    casesFileMissingSurface,
    detectedSurfaces,
    scopeNotes,
  };

  const coverage = evaluateLiveCoverage(baseInfo, null, { cwd: resolvedCwd, planText });
  // Scope -> Android coverage gate (new and legacy plans alike).
  if (detectedSurfaces.includes('android')) {
    const androidExempt = surfaceListFromExemptions(exemptionsParsed.items).has('android');
    const androidCaseCovered = allCases.some((c) => {
      if (!c.valid) return false;
      if (String(c.surface || '').toLowerCase() !== 'android') return false;
      const driversForCase = caseDriversForCoverage(c, drivers);
      return driversForCase.some((d) => (SURFACE_DRIVER_COMPAT.android || []).includes(d));
    });
    const newFormatAndroidListed = !usesNewFormat || affectedParsed.surfaces.includes('android');
    if (!androidExempt && (!androidCaseCovered || !newFormatAndroidListed)) {
      scopeAndroidUncovered = true;
      scopeNotes.push('Scope references Android files but Live Verification Plan has no android surface coverage or exemption');
    }
  }
  if (detectedSurfaces.includes('web') && !affectedParsed.surfaces.includes('web') && usesNewFormat) {
    scopeNotes.push('Scope heuristic suggests web/frontend changes; consider adding web to Affected Surfaces or a Surface Exemption');
  }
  if (detectedSurfaces.includes('desktop') && !affectedParsed.surfaces.includes('desktop') && usesNewFormat) {
    scopeNotes.push('Scope heuristic suggests desktop changes; consider adding desktop to Affected Surfaces or a Surface Exemption');
  }

  const coverageWithScope = {
    ...coverage,
    scopeAndroidUncovered,
  };
  const invalidCaseSurfacesFromCoverage = coverage.invalidCaseSurfaces || [];
  const invalidCaseDriversFromCoverage = coverage.invalidCaseDrivers || [];

  return createEmptyInfo({
    ...baseInfo,
    coverage: coverageWithScope,
    scopeAndroidUncovered,
    scopeNotes,
    invalidCaseSurfaces: invalidCaseSurfacesFromCoverage,
    invalidCaseDrivers: invalidCaseDriversFromCoverage,
    casesFileMissingSurface,
  });
}

export function isLiveVerifyPlanReady(
  planText,
  { cwd = null, config = null, casesContentOverride = null } = {},
) {
  if (config && config.liveVerify === false) return true;
  const info = inspectLiveVerificationPlan(planText, { cwd, config, casesContentOverride });
  if (!info.enabled) return true;
  return Boolean(
    info.drivers.length > 0 &&
      info.invalidDrivers.length === 0 &&
      info.missingBaseSuites.length === 0 &&
      info.invalidBaseSuites.length === 0 &&
      (info.missingSelectedSuites || []).length === 0 &&
      (info.invalidSelectedSuites || []).length === 0 &&
      (info.invalidSuiteExemptions || []).length === 0 &&
      info.suiteSelection?.ok !== false &&
      (info.dataModeViolations || []).length === 0 &&
      (info.invalidFixtureRefs || []).length === 0 &&
      (info.liveAssets?.errors || []).length === 0 &&
      !info.hasPlaceholder &&
      info.validCaseCount >= 1 &&
      info.secretWarnings.length === 0 &&
      !info.casesFileInvalid &&
      !info.casesFileConflict &&
      !info.casesFileMissing &&
      !info.casesFileUnreadable &&
      (info.duplicateCaseIds || []).length === 0 &&
      (info.requiredInputsErrors || []).length === 0 &&
      (info.invalidSurfaces || []).length === 0 &&
      (info.casesFileMissingSurface || []).length === 0 &&
      info.coverage?.ok !== false &&
      !info.scopeAndroidUncovered,
  );
}

export function formatLiveVerifyPreflightNotes(info) {
  if (!info || !info.enabled) return [];
  const notes = [];
  if (info.drivers.length === 0) notes.push('Live Verification Plan has no valid Driver');
  if (info.invalidDrivers.length > 0) {
    notes.push(`Live Verification Plan lists unsupported driver(s): ${info.invalidDrivers.join(', ')}`);
  }
  if (info.missingBaseSuites.length > 0) {
    notes.push(`Live Verification Plan Base Suite file(s) missing: ${info.missingBaseSuites.join(', ')}`);
  }
  if (info.invalidBaseSuites.length > 0) {
    notes.push(
      `Live Verification Plan Base Suite path(s) must stay inside repository: ${info.invalidBaseSuites.join(', ')}`,
    );
  }
  if ((info.missingSelectedSuites || []).length > 0) {
    notes.push(`Live Verification Plan Selected Suites file(s) missing: ${info.missingSelectedSuites.join(', ')}`);
  }
  if ((info.invalidSelectedSuites || []).length > 0) {
    notes.push(
      `Live Verification Plan Selected Suites path(s) must stay inside repository: ${info.invalidSelectedSuites.join(', ')}`,
    );
  }
  if ((info.invalidSuiteExemptions || []).length > 0) {
    for (const bad of info.invalidSuiteExemptions) {
      const target = typeof bad === 'string' ? bad : bad?.surface || bad?.key || '(unknown)';
      notes.push(`Suite Exemption for ${target} is invalid (suite/target or non-empty reason missing/placeholder)`);
    }
  }
  if (info.suiteSelection && typeof info.suiteSelection === 'object') {
    const sel = info.suiteSelection;
    if ((sel.missingSelectedSuites || []).length > 0) {
      notes.push(
        `Live suite selection requires selecting matched L1/L2/L3 suite(s) via Selected Suites or a valid Suite Exemption: ${sel.missingSelectedSuites.join(', ')}`,
      );
    }
    if (sel.recommendedNotSelected && sel.recommendedNotSelected.length > 0) {
      notes.push(
        `Live suite selection recommends adding affected suite(s): ${sel.recommendedNotSelected.join(', ')}`,
      );
    }
    if ((sel.recommendedSuites || []).length > 0) {
      const explicitSelections = [
        ...(Array.isArray(sel.selectedSuites) ? sel.selectedSuites : []),
        ...(Array.isArray(sel.baseSuites) ? sel.baseSuites : []),
      ];
      const missingTierNotes = sel.recommendedSuites
        .filter((s) => s.tier === 'smoke')
        .map((s) => s.path)
        .filter(
          (p) =>
            p &&
            !explicitSelections.some((x) =>
              String(x).toLowerCase().endsWith(path.posix.basename(String(p)).toLowerCase()),
            ),
        );
      if (missingTierNotes.length > 0) {
        notes.push(`Live suite selection recommends running L0 Smoke suite(s): ${missingTierNotes.join(', ')}`);
      }
    }
  }
  if ((info.dataModeViolations || []).length > 0) {
    for (const v of info.dataModeViolations) {
      notes.push(
        `Account dataMode violation: ${v.message || `case ${v.caseId} (${v.dataMode}) cannot use readonly account ${v.accountId}`}`,
      );
    }
  }
  if ((info.unknownAccountRefs || []).length > 0) {
    const unknownIds = [
      ...new Set(
        info.unknownAccountRefs
          .map((item) => (typeof item === 'string' ? item : item?.accountId))
          .filter(Boolean)
          .map((id) => String(id)),
      ),
    ];
    if (unknownIds.length > 0) {
      notes.push(
        `Live Verification Plan references unknown Account ID(s) not declared in accounts.json: ${unknownIds.join(', ')}`,
      );
    }
  }
  for (const missingTd of info.isolatedWriteMissingTeardown || []) {
    notes.push(
      `Case ${missingTd.caseId || '(unknown)'} uses DataMode isolated-write but has no non-empty Teardown`,
    );
  }
  if ((info.invalidFixtureRefs || []).length > 0) {
    notes.push(`Live Verification Plan references unregistered Fixtures: ${info.invalidFixtureRefs.join(', ')}`);
  }
  if ((info.missingAssetRoots || []).length > 0) {
    notes.push(`External live asset root(s) unresolved: ${info.missingAssetRoots.join(', ')}`);
  }
  if ((info.missingFixtures || []).length > 0) {
    notes.push(`Live fixture(s) missing or invalid: ${info.missingFixtures.join(', ')}`);
  }
  for (const err of info.liveAssets?.errors || []) notes.push(`Live assets config error: ${err}`);
  if (info.casesFileInvalid) {
    notes.push(`Live Verification Plan Test Cases File invalid: ${info.casesFileInvalidReason || 'invalid path'}`);
  }
  if (info.casesFileConflict) {
    notes.push(
      `Live Verification Plan Test Cases File conflicts with explicit configured liveCasesFile (plan=${info.testCasesFileRaw || '(empty)'})`,
    );
  }
  if (info.casesFileMissing || info.casesFileUnreadable) {
    notes.push(
      `Live Verification Plan Test Cases File missing or unreadable: ${info.casesFileRelPath || info.testCasesFileRaw || '.ai/live-verify-cases.md'}`,
    );
  }
  if ((info.duplicateCaseIds || []).length > 0) {
    notes.push(`Live Verification Plan has duplicate E2E case ID(s): ${info.duplicateCaseIds.join(', ')}`);
  }
  if ((info.invalidSurfaces || []).length > 0) {
    notes.push(`Live Verification Plan lists unsupported Affected Surface(s): ${info.invalidSurfaces.join(', ')}`);
  }
  if (info.hasAffectedSurfacesField && (info.affectedSurfaces || []).length === 0) {
    notes.push('Live Verification Plan Affected Surfaces must be non-empty when declared');
  }
  if (info.usesNewFormat && (info.affectedSurfaces || []).length === 0) {
    notes.push('Live Verification Plan must declare a non-empty Affected Surfaces list in the new cases-file format');
  }
  if ((info.casesFileMissingSurface || []).length > 0) {
    notes.push(
      `Live Verification Plan Test Cases File case(s) missing required Surface: ${info.casesFileMissingSurface.join(', ')}`,
    );
  }
  if ((info.requiredInputsErrors || []).length > 0) {
    notes.push(`Live Verification Plan Required Human Inputs error(s): ${info.requiredInputsErrors.join('; ')}`);
  }
  if (info.hasPlaceholder) {
    notes.push('Live Verification Plan still contains TODO/TBD/OPEN placeholder(s)');
  }
  if (info.validCaseCount < 1) {
    notes.push('Live Verification Plan has no valid E2E case with Steps and Assert/Expected description');
  }
  if (info.secretWarnings.length > 0) {
    notes.push(`Live Verification Plan credential leak risk: ${info.secretWarnings.join('; ')}`);
  }
  const coverage = info.coverage || {};
  if (coverage.missingSurfaces?.length > 0) {
    notes.push(
      `Live Verification Plan has no valid E2E coverage for affected surface(s): ${coverage.missingSurfaces.join(', ')} (add a valid case with Surface:/compatible Driver or a Surface Exemption with reason)`,
    );
  }
  if (coverage.uncoveredCases?.length > 0) {
    notes.push(`Live Verification Plan Test Cases File has case(s) without valid Surface: ${coverage.uncoveredCases.join(', ')}`);
  }
  if (coverage.invalidCaseSurfaces?.length > 0) {
    notes.push(`Live Verification Plan has invalid Surface/Driver case(s): ${coverage.invalidCaseSurfaces.join(', ')}`);
  }
  if (info.scopeAndroidUncovered) {
    notes.push('Scope references Android files but Live Verification Plan has no android surface coverage or exemption');
  }
  for (const note of info.scopeNotes || []) {
    if (/^Scope heuristic suggests/.test(note)) notes.push(note);
  }
  for (const note of info.coverage?.warnings || []) notes.push(note);
  // Surface driver mismatches, malformed exemptions, and other coverage-matrix
  // diagnostics must surface as blocking preflight notes instead of being silent.
  for (const note of coverage.notes || []) notes.push(note);
  return [...new Set(notes)];
}

function normalizePlanTextForCompare(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trimEnd();
}

function isAllowedLiveEditSection(section) {
  const title = section.heading.replace(/^##\s+/, '').trim();
  return /^replan\s+log$/i.test(title);
}

function planWithoutAllowedLiveSections(planText) {
  const parsed = splitH2(planText);
  return normalizePlanTextForCompare(
    joinH2({
      eol: parsed.eol,
      preamble: parsed.preamble,
      sections: parsed.sections.filter((section) => !isAllowedLiveEditSection(section)),
    }),
  );
}

function splitH2(markdown) {
  const source = String(markdown ?? '');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const preamble = [];
  const sections = [];
  let current = null;
  let fence = null;
  for (const line of lines) {
    const nextFence = stepFence(line, fence);
    const toggled = nextFence !== fence;
    if (!fence && !toggled && /^##\s+/.test(line)) {
      current = { heading: line, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
    fence = nextFence;
  }
  return { eol, preamble, sections };
}

function joinH2(parsed) {
  const lines = [...parsed.preamble];
  for (const section of parsed.sections) lines.push(section.heading, ...section.lines);
  return lines.join(parsed.eol);
}

function stepFence(line, activeFence) {
  const match = String(line ?? '').match(/^\s{0,3}(`{3,}|~{3,})/);
  if (!match) return activeFence;
  const marker = match[1];
  const ch = marker[0];
  if (!activeFence) return { ch, len: marker.length };
  if (activeFence.ch === ch && marker.length >= activeFence.len && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
    return null;
  }
  return activeFence;
}

/**
 * Deterministic guard for lightweight `PATCH_TEST_CASES` triage:
 * plan.md may only append/update `## Replan Log`; every other section (including
 * `## Live Verification Plan` metadata) is restored. Test case edits belong in
 * the independent cases file and are validated by `enforceLiveCasesOnlyEdit` / coverage checks.
 */
export function enforceLiveVerifyPlanOnlyEdit(beforePlan, afterPlan) {
  const before = String(beforePlan ?? '');
  const after = String(afterPlan ?? '');
  if (normalizePlanTextForCompare(before) === normalizePlanTextForCompare(after)) {
    return { plan: before, changed: false, liveVerifyChanged: false, replanLogChanged: false, outOfScope: false };
  }

  const beforeParsed = splitH2(before);
  const afterParsed = splitH2(after);
  const beforeLive = beforeParsed.sections.find((s) => LIVE_VERIFY_SECTION_RE.test(s.heading.replace(/^##\s+/, '').trim()));
  const afterLive = afterParsed.sections.find((s) => LIVE_VERIFY_SECTION_RE.test(s.heading.replace(/^##\s+/, '').trim()));
  const beforeLog = beforeParsed.sections.find((s) => /^replan\s+log$/i.test(s.heading.replace(/^##\s+/, '').trim()));
  const afterLog = afterParsed.sections.find((s) => /^replan\s+log$/i.test(s.heading.replace(/^##\s+/, '').trim()));

  let outOfScope = planWithoutAllowedLiveSections(before) !== planWithoutAllowedLiveSections(after);
  if (normalizePlanTextForCompare(beforeParsed.preamble.join('\n')) !== normalizePlanTextForCompare(afterParsed.preamble.join('\n'))) {
    outOfScope = true;
  }
  if (!afterLog && beforeLog) outOfScope = true;

  const liveVerifyChanged =
    afterLive && beforeLive
      ? normalizePlanTextForCompare(beforeLive.lines.join('\n')) !== normalizePlanTextForCompare(afterLive.lines.join('\n'))
      : Boolean(afterLive && !beforeLive) || Boolean(beforeLive && !afterLive);
  const replanLogChanged =
    afterLog && beforeLog
      ? normalizePlanTextForCompare(beforeLog.lines.join('\n')) !== normalizePlanTextForCompare(afterLog.lines.join('\n'))
      : Boolean(afterLog && !beforeLog);

  const sections = beforeParsed.sections.map((section) => {
    const title = section.heading.replace(/^##\s+/, '').trim();
    if (/^replan\s+log$/i.test(title)) {
      return afterLog ? { heading: section.heading, lines: afterLog.lines } : section;
    }
    return section;
  });

  if (afterLog && !beforeLog) {
    sections.push({ heading: '## Replan Log', lines: afterLog.lines });
  }

  const merged = { eol: beforeParsed.eol, preamble: beforeParsed.preamble, sections };
  const plan = joinH2(merged);
  return {
    plan,
    changed: normalizePlanTextForCompare(plan) !== normalizePlanTextForCompare(before),
    liveVerifyChanged,
    replanLogChanged,
    outOfScope,
  };
}

/**
 * Strict guard for `PATCH_TEST_CASES`: independent cases file is the only place test
 * changes may live; plan.md only allows appending to `## Replan Log`.
 */
export function enforceLiveCasesOnlyEdit(beforePlan, afterPlan) {
  const guard = enforceLiveVerifyPlanOnlyEdit(beforePlan, afterPlan);
  return {
    ...guard,
    casesAllowed: true,
  };
}

export function getLiveInputsFilePath(cwd) {
  return path.join(path.resolve(cwd || process.cwd()), '.ai', 'live-inputs.local.env');
}

/**
 * Create `.ai/live-inputs.local.env` once. Never overwrites or rewrites an existing file.
 */
export function generateLiveInputsTemplate(cwdOrInputs, maybeInputs = null, options = {}) {
  let cwd = null;
  let inputs = null;
  let filePath = options?.filePath || null;
  if (typeof cwdOrInputs === 'string') {
    const first = cwdOrInputs;
    if (/\.env$/i.test(first) || path.basename(first).includes('.env')) {
      filePath = first;
      inputs = maybeInputs || {};
    } else {
      cwd = first;
      inputs = maybeInputs || {};
    }
  } else if (cwdOrInputs && typeof cwdOrInputs === 'object') {
    if (
      'cwd' in cwdOrInputs ||
      'inputs' in cwdOrInputs ||
      'requiredHumanInputs' in cwdOrInputs ||
      'filePath' in cwdOrInputs
    ) {
      cwd = cwdOrInputs.cwd || null;
      inputs = cwdOrInputs.inputs || cwdOrInputs.requiredHumanInputs || {};
      filePath = cwdOrInputs.filePath || filePath;
    } else {
      inputs = cwdOrInputs;
      if (typeof maybeInputs === 'string') {
        if (/\.env$/i.test(maybeInputs)) filePath = maybeInputs;
        else cwd = maybeInputs;
      }
    }
  }
  if (!inputs || typeof inputs !== 'object') inputs = {};
  const resolvedCwd = cwd ? path.resolve(cwd) : null;
  const resolvedFile = filePath
    ? path.resolve(filePath)
    : path.join(resolvedCwd || process.cwd(), '.ai', 'live-inputs.local.env');
  const relPath =
    resolvedCwd && !path.relative(resolvedCwd, resolvedFile).startsWith('..')
      ? path.relative(resolvedCwd, resolvedFile).replace(/\\/g, '/')
      : '.ai/live-inputs.local.env';
  if (fs.existsSync(resolvedFile)) {
    return { created: false, skipped: true, exists: true, path: resolvedFile, relPath };
  }
  const envItems = Array.isArray(inputs.env)
    ? inputs.env
    : Array.isArray(inputs.envItems)
      ? inputs.envItems
      : [];
  const manualItems = Array.isArray(inputs.manual)
    ? inputs.manual
    : Array.isArray(inputs.manualItems)
      ? inputs.manualItems
      : [];
  const lines = [
    '# Super-Orch Live Verify local human inputs (PRIVATE — do not commit)',
    '# This file is local-only and lives under .ai/ (excluded from git).',
    '# OS environment variables take precedence over values in this file.',
    '# Fill required entries below; secret values are redacted from logs/summary/notifications.',
    '',
  ];
  for (const item of envItems) {
    const key = typeof item === 'string' ? item : String(item?.key || '').trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const required = typeof item === 'object' && item ? item.required !== false : true;
    const secret = typeof item === 'object' && item ? Boolean(item.secret) : false;
    const description = String(typeof item === 'object' && item ? item.description || '' : '')
      .replace(/\s+/g, ' ')
      .trim();
    lines.push(
      `# env: ${key} (${required ? 'required' : 'optional'}, ${secret ? 'secret' : 'plain'})${description ? ` — ${description}` : ''}`,
    );
    if (secret) lines.push('# secret: do not echo or share this value');
    lines.push(`${key}=`);
    lines.push('');
  }
  for (const item of manualItems) {
    const id = typeof item === 'string' ? item : String(item?.id || item?.taskId || '').trim();
    const ackKey = (typeof item === 'object' && item?.ackKey) || getManualAckKey(id);
    if (!id || !ackKey) continue;
    const required = typeof item === 'object' && item ? item.required !== false : true;
    const description = String(typeof item === 'object' && item ? item.description || '' : '')
      .replace(/\s+/g, ' ')
      .trim();
    lines.push(
      `# manual: ${id} (${required ? 'required' : 'optional'})${description ? ` — ${description}` : ''}`,
    );
    lines.push(`# After completing this manual task, set ${ackKey}=1 (1/true/yes/on).`);
    lines.push(`${ackKey}=`);
    lines.push('');
  }
  fs.mkdirSync(path.dirname(resolvedFile), { recursive: true });
  try {
    fs.writeFileSync(resolvedFile, `${lines.join('\n')}\n`, { encoding: 'utf8', flag: 'wx' });
    return { created: true, skipped: false, exists: true, path: resolvedFile, relPath };
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { created: false, skipped: true, exists: true, path: resolvedFile, relPath };
    }
    throw err;
  }
}

/**
 * Parse simple KEY=VALUE lines (# comments, export prefix, optional single/double quotes).
 * No shell variable expansion is performed.
 */
export function loadLiveInputsEnv(input = null) {
  let filePath = input ? String(input) : getLiveInputsFilePath(process.cwd());
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = getLiveInputsFilePath(filePath);
    } else if (!fs.existsSync(filePath) && !/\.env$/i.test(filePath)) {
      filePath = getLiveInputsFilePath(filePath);
    }
  } catch {
    // treat as file path below
  }
  if (!fs.existsSync(filePath)) return {};
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return {};
  }
  const env = {};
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

/**
 * Merge OS environment and local file env with strict OS precedence:
 * keep all processEnv keys; only undefined/empty-string OS values are filled from fileEnv.
 */
export function mergeLiveEnv(processEnv = {}, ...fileEnvs) {
  const layers = [];
  const addLayer = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) addLayer(entry);
    } else {
      layers.push(value);
    }
  };
  addLayer(processEnv);
  for (const env of fileEnvs) addLayer(env);
  const out = {};
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue;
      if (out[key] === undefined || out[key] === null || String(out[key]).trim() === '') {
        out[key] = value;
      }
    }
  }
  return out;
}

const REDACTED_PLACEHOLDER = '[REDACTED]';

function isRedactableSecretValue(value) {
  const s = String(value ?? '');
  if (!s || s.trim().length < 4) return false;
  if (/^(?:1|true|false|yes|no|on|off)$/i.test(s.trim())) return false;
  return true;
}

/**
 * Deterministically replace secret values with `[REDACTED]` (longest values first).
 */
export function redactSecretValues(text, values = []) {
  const rawList =
    values && !Array.isArray(values) && typeof values === 'object' ? Object.values(values) : values;
  const secrets = [...new Set(
    (Array.isArray(rawList) ? rawList : []).map((v) => String(v ?? '')).filter(isRedactableSecretValue),
  )].sort((a, b) => b.length - a.length);
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (!secret || !out.includes(secret)) continue;
    out = out.split(secret).join(REDACTED_PLACEHOLDER);
  }
  return out;
}

function isPlaceholderInputValue(value) {
  const v = String(value ?? '').trim().replace(/^["']|["']$/g, '');
  if (!v) return true;
  if (/^<[^>]*>$/.test(v)) return true;
  if (/^(?:todo|tbd|changeme|change_me|change-me|placeholder|replace_me|replace-me|example|sample)$/i.test(v)) return true;
  if (/\b(?:TODO|TBD|CHANGEME|CHANGE_ME|PLACEHOLDER)\b/i.test(v)) return true;
  if (/^x{3,}$/i.test(v)) return true;
  if (/^(?:xxx+|your[_-].*|your\s+.*)/i.test(v)) return true;
  return false;
}

function isTruthyAck(value) {
  return /^(?:1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/**
 * Evaluate required human input readiness from a merged env.
 * Returned missing entries contain only key/task metadata and descriptions (never values).
 */
export function evaluateLiveInputReadiness(requiredOrOptions, envArg = null, extraOptions = {}) {
  const looksLikeInputs = (obj) =>
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    (Array.isArray(obj.env) || Array.isArray(obj.manual) || Array.isArray(obj.envItems) || Array.isArray(obj.manualItems)) &&
    !('requiredInputs' in obj) &&
    !('inputs' in obj) &&
    !('processEnv' in obj) &&
    !('fileEnv' in obj) &&
    !('mergedEnv' in obj);

  let requiredInputs = null;
  let mergedEnv = null;
  let missingAssetRootsRaw = [];
  let missingFixturesRaw = [];
  if (looksLikeInputs(requiredOrOptions)) {
    requiredInputs = requiredOrOptions;
    if (envArg && typeof envArg === 'object' && ('processEnv' in envArg || 'fileEnv' in envArg)) {
      mergedEnv = mergeLiveEnv(envArg.processEnv || {}, envArg.fileEnv || {});
    } else {
      mergedEnv = envArg && typeof envArg === 'object' ? envArg : {};
    }
    if (Array.isArray(requiredInputs.missingAssetRoots)) missingAssetRootsRaw.push(...requiredInputs.missingAssetRoots);
    if (Array.isArray(requiredInputs.missingFixtures)) missingFixturesRaw.push(...requiredInputs.missingFixtures);
    if (envArg && typeof envArg === 'object' && !Array.isArray(envArg)) {
      if (Array.isArray(envArg.missingAssetRoots)) missingAssetRootsRaw.push(...envArg.missingAssetRoots);
      if (Array.isArray(envArg.missingFixtures)) missingFixturesRaw.push(...envArg.missingFixtures);
    }
  } else if (requiredOrOptions && typeof requiredOrOptions === 'object' && !Array.isArray(requiredOrOptions)) {
    const options = requiredOrOptions;
    requiredInputs = options.requiredInputs || options.inputs || options.requiredHumanInputs || {};
    if (options.mergedEnv && typeof options.mergedEnv === 'object') mergedEnv = options.mergedEnv;
    else if ('env' in options && options.env && typeof options.env === 'object' && !Array.isArray(options.env)) mergedEnv = options.env;
    else if (options.processEnv || options.fileEnv) mergedEnv = mergeLiveEnv(options.processEnv || {}, options.fileEnv || {});
    else mergedEnv = {};
    if (Array.isArray(options.missingAssetRoots)) missingAssetRootsRaw.push(...options.missingAssetRoots);
    if (Array.isArray(options.missingFixtures)) missingFixturesRaw.push(...options.missingFixtures);
  } else {
    requiredInputs = requiredOrOptions || {};
    mergedEnv = envArg && typeof envArg === 'object' ? envArg : {};
    if (Array.isArray(requiredInputs.missingAssetRoots)) missingAssetRootsRaw.push(...requiredInputs.missingAssetRoots);
    if (Array.isArray(requiredInputs.missingFixtures)) missingFixturesRaw.push(...requiredInputs.missingFixtures);
  }
  if (extraOptions && typeof extraOptions === 'object') {
    if (Array.isArray(extraOptions.missingAssetRoots)) missingAssetRootsRaw.push(...extraOptions.missingAssetRoots);
    if (Array.isArray(extraOptions.missingFixtures)) missingFixturesRaw.push(...extraOptions.missingFixtures);
  }
  const normalizeMissingNames = (list) => {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const name =
        typeof item === 'string'
          ? item.trim()
          : String(item?.root ?? item?.name ?? item?.id ?? item?.fixtureId ?? item?.caseId ?? '').trim();
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  };
  const missingAssetRoots = normalizeMissingNames(missingAssetRootsRaw);
  const missingFixtures = normalizeMissingNames(missingFixturesRaw);

  const envItems = Array.isArray(requiredInputs.env)
    ? requiredInputs.env
    : Array.isArray(requiredInputs.envItems)
      ? requiredInputs.envItems
      : [];
  const manualItems = Array.isArray(requiredInputs.manual)
    ? requiredInputs.manual
    : Array.isArray(requiredInputs.manualItems)
      ? requiredInputs.manualItems
      : [];
  const errors = Array.isArray(requiredInputs.errors) ? [...requiredInputs.errors] : [];
  const missingEnv = [];
  const missingEnvKeys = [];
  const missingManual = [];
  const missingManualTasks = [];
  const missingManualAckKeys = [];
  const missingItems = [];

  for (const rawItem of envItems) {
    const item = typeof rawItem === 'string' ? { key: rawItem, required: true } : rawItem;
    if (!item || typeof item !== 'object') continue;
    const key = String(item.key || '').trim();
    if (!key) continue;
    const required = item.required !== false;
    if (!required) continue;
    const rawVal = mergedEnv ? mergedEnv[key] : undefined;
    const strVal = rawVal === undefined || rawVal === null ? '' : String(rawVal);
    const empty = !strVal.trim();
    const placeholder = !empty && isPlaceholderInputValue(strVal);
    if (empty || placeholder) {
      const reason = empty ? 'missing_or_empty' : 'placeholder';
      const entry = {
        kind: 'env',
        category: 'env',
        key,
        description: String(item.description || ''),
        secret: Boolean(item.secret),
        required: true,
        reason,
      };
      missingEnv.push(entry);
      missingEnvKeys.push(key);
      missingItems.push(entry);
    }
  }

  for (const rawItem of manualItems) {
    const item =
      typeof rawItem === 'string' ? { id: rawItem, taskId: rawItem, required: true } : rawItem;
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || item.taskId || '').trim();
    if (!id) continue;
    const required = item.required !== false;
    if (!required) continue;
    const ackKey = item.ackKey || getManualAckKey(id);
    if (!ackKey) continue;
    const val = mergedEnv ? mergedEnv[ackKey] : undefined;
    if (!isTruthyAck(val)) {
      const hasVal = val !== undefined && val !== null && String(val).trim() !== '';
      const entry = {
        kind: 'manual',
        category: 'manual',
        id,
        taskId: id,
        ackKey,
        description: String(item.description || ''),
        required: true,
        reason: hasVal ? 'ack_not_truthy' : 'ack_missing',
      };
      missingManual.push(entry);
      missingManualTasks.push(id);
      missingManualAckKeys.push(ackKey);
      missingItems.push(entry);
    }
  }

  const ready =
    errors.length === 0 &&
    missingEnvKeys.length === 0 &&
    missingManualTasks.length === 0 &&
    missingAssetRoots.length === 0 &&
    missingFixtures.length === 0;
  return {
    ready,
    ok: ready,
    missingEnvKeys,
    missingManualTasks,
    missingManualAckKeys,
    missingAssetRoots,
    missingFixtures,
    missingEnv,
    missingManual,
    missingItems,
    errors,
  };
}

/**
 * Deterministic Stage 7 closure check over cumulative drivers/passed cases.
 * Required surfaces/drivers missing => coverageGap true (fail-closed).
 */
export function evaluateLiveVerifyCoverage(
  planInfo,
  parsedRes = {},
  {
    plannedDrivers = null,
    cumulativeDriversUsed = [],
    cumulativePassedCases = [],
    fallbackToDeskdive = null,
  } = {},
) {
  const info = planInfo || {};
  const parsed = parsedRes || {};
  const allCases = collectPlanCasesForCoverage(info);
  const planned = [
    ...new Set(
      (Array.isArray(plannedDrivers) ? plannedDrivers : Array.isArray(info.drivers) ? info.drivers : [])
        .map((d) => String(d || '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const cumulativeDrivers = Array.isArray(cumulativeDriversUsed) ? cumulativeDriversUsed : [];
  const parsedDrivers = Array.isArray(parsed.driversUsed) ? parsed.driversUsed : [];
  const effectiveDriversUsed = [
    ...new Set(
      [...cumulativeDrivers, ...parsedDrivers]
        .map((d) => String(d || '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const cumulativePassed = Array.isArray(cumulativePassedCases) ? cumulativePassedCases : [];
  const parsedPassed = Array.isArray(parsed.passedCases) ? parsed.passedCases : [];
  const effectivePassedCases = [
    ...new Map(
      [...cumulativePassed, ...parsedPassed]
        .map((id) => String(id ?? '').trim())
        .filter(Boolean)
        .map((id) => [id.toUpperCase(), id]),
    ).values(),
  ];

  const missingDrivers = [];
  for (const driver of planned) {
    if (effectiveDriversUsed.includes(driver)) continue;
    const fallbackAllow =
      driver === 'orca-computer' &&
      info.fallback === 'deskdive' &&
      effectiveDriversUsed.includes('deskdive') &&
      fallbackToDeskdive !== false;
    if (fallbackAllow) continue;
    missingDrivers.push(driver);
  }

  const exemptions = surfaceListFromExemptions(info.surfaceExemptions || []);
  const affected = (Array.isArray(info.affectedSurfaces) ? info.affectedSurfaces : []).filter((s) =>
    LIVE_VERIFY_SURFACES.includes(String(s).toLowerCase()),
  );
  const passedUpper = new Set(effectivePassedCases.map((id) => id.toUpperCase()));
  const missingSurfaces = [];
  const surfaceCoverage = {};
  for (const surface of affected) {
    if (exemptions.has(surface)) {
      surfaceCoverage[surface] = { required: false, exempt: true, covered: true };
      continue;
    }
    const matching = allCases.filter((c) => {
      if (!passedUpper.has(String(c.id || '').toUpperCase())) return false;
      if (String(c.surface || '').toLowerCase() !== surface) return false;
      if (c.valid === false) return false;
      const drivers = caseDriversForCoverage(c, planned);
      return drivers.some((d) => (SURFACE_DRIVER_COMPAT[surface] || []).includes(d));
    });
    const covered = matching.length > 0;
    surfaceCoverage[surface] = { required: true, exempt: false, covered };
    if (!covered) missingSurfaces.push(surface);
  }

  const coverageGap = missingSurfaces.length > 0 || missingDrivers.length > 0;
  const notes = [];
  if (missingSurfaces.length > 0) {
    notes.push(`Missing passing E2E case(s) for affected surface(s): ${missingSurfaces.join(', ')}`);
  }
  if (missingDrivers.length > 0) {
    notes.push(`Required driver(s) not present in effective drivers_used: ${missingDrivers.join(', ')}`);
  }
  return {
    ok: !coverageGap,
    coverageGap,
    missingSurfaces,
    missingDrivers,
    effectiveDriversUsed,
    effectivePassedCases,
    surfaceCoverage,
    notes,
  };
}

/**
 * Stage 7 on-site human wait helper. In TTY mode waits for Enter (continue), q/EOF (quit),
 * timeout (timeout) or abort/Ctrl+C (quit); non-TTY returns immediately with non_tty.
 */
export function waitForHumanAction({
  humanAction = '',
  inputsFile = '',
  missingItems = [],
  timeoutMs = 600000,
  stdin = process.stdin,
  stdout = process.stdout,
  isTTY = undefined,
  signal = null,
} = {}) {
  const output = (line) => {
    try {
      if (stdout && typeof stdout.write === 'function') stdout.write(`${line}\n`);
    } catch {
      // ignore prompt write failures
    }
  };
  const tty =
    isTTY === false
      ? false
      : isTTY === true
        ? true
        : Boolean(stdin && stdout && stdin.isTTY && stdout.isTTY);
  const stdinUsable = Boolean(stdin && typeof stdin.on === 'function');
  if (!tty || !stdinUsable) {
    return Promise.resolve({ action: 'non_tty' });
  }
  const missingLines = (Array.isArray(missingItems) ? missingItems : [])
    .map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      if (item.kind === 'manual' || item.category === 'manual') {
        const id = item.id || item.taskId || '';
        const ack = item.ackKey ? ` (${item.ackKey}=1)` : '';
        return `manual ${id}${ack}${item.description ? ` — ${item.description}` : ''}`;
      }
      const key = item.key || '';
      return `env ${key}${item.description ? ` — ${item.description}` : ''}`;
    })
    .filter(Boolean);
  output(`[Super-Orch] Stage 7 需要人工操作: ${humanAction || '请完成现场操作'}`);
  if (inputsFile) output(`[Super-Orch] 本地输入文件: ${inputsFile}`);
  if (missingLines.length > 0) {
    output('[Super-Orch] 缺失项:');
    for (const line of missingLines) output(`  - ${line}`);
  }
  const timeoutConfig = timeoutMs === undefined || timeoutMs === null ? 600000 : Number(timeoutMs);
  const noTimeout = !Number.isFinite(timeoutConfig) || timeoutConfig <= 0;
  const timeoutLabel = noTimeout ? '不自动超时' : `${Math.round(timeoutConfig / 1000)}s`;
  output(
    `[Super-Orch] 完成后按 Enter 继续重试；输入 q 退出（之后可运行 super-orch --resume）；超时: ${timeoutLabel}`,
  );

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    let timer = null;
    const onData = (chunk) => {
      if (settled) return;
      const text = (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''))
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
      if (text.includes('\x03')) {
        finish('quit');
        return;
      }
      if (!buffer && /^\s*[qQ]\s*$/.test(text)) {
        finish('quit');
        return;
      }
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (/^(?:q|quit)$/i.test(line)) {
          finish('quit');
          return;
        }
        if (line === '') {
          finish('continue');
          return;
        }
        // Any non-empty line other than q acts like Enter continue for simple shells/pastes.
        finish('continue');
        return;
      }
    };
    const onEnd = () => finish('quit');
    const onClose = () => finish('quit');
    const onError = () => finish('quit');
    const onAbort = () => finish('quit');
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        if (typeof stdin.removeListener === 'function') {
          stdin.removeListener('data', onData);
          stdin.removeListener('end', onEnd);
          stdin.removeListener('close', onClose);
          stdin.removeListener('error', onError);
        } else if (typeof stdin.off === 'function') {
          stdin.off('data', onData);
          stdin.off('end', onEnd);
          stdin.off('close', onClose);
          stdin.off('error', onError);
        }
      } catch {
        // ignore listener cleanup failure
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // ignore
        }
      }
      try {
        if (typeof stdin.pause === 'function') stdin.pause();
      } catch {
        // ignore pause failure
      }
    };
    function finish(action) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ action });
    }
    stdin.on('data', onData);
    if (typeof stdin.on === 'function') {
      stdin.on('end', onEnd);
      stdin.on('close', onClose);
      stdin.on('error', onError);
    }
    if (typeof stdin.resume === 'function') {
      try {
        stdin.resume();
      } catch {
        // ignore
      }
    }
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        finish('quit');
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (!noTimeout) {
      timer = setTimeout(() => finish('timeout'), Math.max(1, Math.trunc(timeoutConfig)));
      // Intentionally keep the timer ref'd: the interactive prompt is the process's active work.
    }
  });
}

function parseAdbDevicesOutput(output) {
  const devices = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^list of devices/i.test(line) || line.startsWith('*')) continue;
    const match = line.match(/^(\S+)\s+(\S+)/);
    if (match) devices.push({ serial: match[1], state: match[2] });
  }
  return devices;
}

/**
 * 0ms runtime environment pre-flight (no model tokens consumed).
 * Supports injected `execSyncFn` for deterministic unit tests.
 */
export function probeLiveVerifyEnvironment({ cwd = null, planInfo = null, orca = null, execSyncFn = null } = {}) {
  const info = planInfo || {};
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const details = { baseSuites: [], selectedSuites: [], casesFile: null, orca: null, adb: null };
  const exec =
    typeof execSyncFn === 'function'
      ? execSyncFn
      : (command, options) => execSync(command, options);

  if (Array.isArray(info.invalidBaseSuites) && info.invalidBaseSuites.length > 0) {
    const bad = info.invalidBaseSuites.join(', ');
    details.baseSuites = info.invalidBaseSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `base_suite_invalid:${bad}`,
      humanAction: `Base Suite 路径非法或越界（必须在仓库内）：${bad}；修正 .ai/plan.md 后运行 super-orch --resume`,
      details,
    };
  }
  if (Array.isArray(info.missingBaseSuites) && info.missingBaseSuites.length > 0) {
    const missing = info.missingBaseSuites.join(', ');
    details.baseSuites = info.missingBaseSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `base_suite_missing:${missing}`,
      humanAction: `恢复可读的 Base Suite 文件 ${missing} 后运行 super-orch --resume`,
      details,
    };
  }
  const baseSuites = Array.isArray(info.baseSuites) ? info.baseSuites : [];
  for (const rel of baseSuites) {
    const trimmed = String(rel || '').trim();
    const unsafe =
      !trimmed ||
      path.isAbsolute(trimmed) ||
      /^[A-Za-z]:/.test(trimmed) ||
      /^[\\/]/.test(trimmed);
    if (unsafe) {
      details.baseSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `base_suite_invalid:${trimmed}`,
        humanAction: `Base Suite 路径非法（必须在仓库内）：${trimmed}；修正 .ai/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    const resolved = path.resolve(resolvedCwd, trimmed);
    const relToCwd = path.relative(resolvedCwd, resolved);
    if (!relToCwd || relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
      details.baseSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `base_suite_invalid:${trimmed}`,
        humanAction: `Base Suite 路径越界（必须在仓库内）：${trimmed}；修正 .ai/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    try {
      fs.accessSync(resolved, fs.constants.R_OK);
      fs.readFileSync(resolved);
      details.baseSuites.push({ path: trimmed, ok: true });
    } catch {
      details.baseSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `base_suite_missing:${trimmed}`,
        humanAction: `恢复可读的 Base Suite 文件 ${trimmed} 后运行 super-orch --resume`,
        details,
      };
    }
  }

  if (Array.isArray(info.invalidSelectedSuites) && info.invalidSelectedSuites.length > 0) {
    const bad = info.invalidSelectedSuites.join(', ');
    details.selectedSuites = info.invalidSelectedSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `selected_suite_invalid:${bad}`,
      humanAction: `Selected Suites 路径非法或越界（必须在仓库内）：${bad}；修正 .ai/plan.md 后运行 super-orch --resume`,
      details,
    };
  }
  if (Array.isArray(info.missingSelectedSuites) && info.missingSelectedSuites.length > 0) {
    const missing = info.missingSelectedSuites.join(', ');
    details.selectedSuites = info.missingSelectedSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `selected_suite_missing:${missing}`,
      humanAction: `恢复可读的 Selected Suites 文件 ${missing} 后运行 super-orch --resume`,
      details,
    };
  }
  const selectedSuites = Array.isArray(info.selectedSuites) ? info.selectedSuites : [];
  for (const rel of selectedSuites) {
    const trimmed = String(rel || '').trim();
    const unsafe =
      !trimmed ||
      path.isAbsolute(trimmed) ||
      /^[A-Za-z]:/.test(trimmed) ||
      /^[\\/]/.test(trimmed) ||
      trimmed.includes('\0');
    if (unsafe) {
      details.selectedSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `selected_suite_invalid:${trimmed}`,
        humanAction: `Selected Suites 路径非法（必须在仓库内）：${trimmed}；修正 .ai/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    const resolved = path.resolve(resolvedCwd, trimmed);
    const relToCwd = path.relative(resolvedCwd, resolved);
    if (!relToCwd || relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
      details.selectedSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `selected_suite_invalid:${trimmed}`,
        humanAction: `Selected Suites 路径越界（必须在仓库内）：${trimmed}；修正 .ai/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    try {
      fs.accessSync(resolved, fs.constants.R_OK);
      fs.readFileSync(resolved);
      details.selectedSuites.push({ path: trimmed, ok: true });
    } catch {
      details.selectedSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `selected_suite_missing:${trimmed}`,
        humanAction: `恢复可读的 Selected Suites 文件 ${trimmed} 后运行 super-orch --resume`,
        details,
      };
    }
  }

  if (info.casesFileInvalid || info.casesFileConflict) {
    const label = info.casesFileRelPath || info.testCasesFileRaw || '.ai/live-verify-cases.md';
    details.casesFile = { path: label, ok: false };
    return {
      ok: false,
      blockedReason: 'cases_file_invalid',
      humanAction: `Live Verification Test Cases File 路径非法或与配置冲突：${label}；修正 .ai/plan.md 或 flow.json 后运行 super-orch --resume`,
      details,
    };
  }
  const casesRel = info.casesFileRelPath || info.testCasesFileRaw || null;
  const casesAbs = info.casesFileAbsPath || (casesRel ? path.resolve(resolvedCwd, casesRel) : null);
  if (info.casesFileMissing || info.casesFileUnreadable) {
    const label = casesRel || '.ai/live-verify-cases.md';
    details.casesFile = { path: label, ok: false };
    return {
      ok: false,
      blockedReason: 'cases_file_missing',
      humanAction: `恢复可读的 Test Cases File ${label} 后运行 super-orch --resume`,
      details,
    };
  }
  if (casesAbs) {
    try {
      const stat = fs.statSync(casesAbs);
      if (!stat.isFile()) throw new Error('not a regular file');
      fs.accessSync(casesAbs, fs.constants.R_OK);
      details.casesFile = { path: casesRel || casesAbs, ok: true };
    } catch {
      const label = casesRel || casesAbs;
      details.casesFile = { path: label, ok: false };
      return {
        ok: false,
        blockedReason: 'cases_file_missing',
        humanAction: `恢复可读的 Test Cases File ${label} 后运行 super-orch --resume`,
        details,
      };
    }
  }

  const drivers = Array.isArray(info.drivers) ? info.drivers : [];
  if (drivers.includes('orca-browser') || drivers.includes('orca-computer')) {
    let available;
    if (orca && typeof orca === 'object') {
      if (typeof orca.available === 'boolean') available = orca.available;
      else if (Object.prototype.hasOwnProperty.call(orca, 'bin')) available = Boolean(orca.bin);
      else if (
        typeof orca.setWorktreeStatus === 'function' ||
        typeof orca.openFile === 'function' ||
        typeof orca.getCurrentWorktree === 'function'
      ) {
        available = true;
      } else {
        available = false;
      }
    } else {
      available = Boolean(resolveOrcaBin());
    }
    details.orca = { available };
    if (!available) {
      return {
        ok: false,
        blockedReason: 'orca_cli_unavailable',
        humanAction: '安装并启动 Orca CLI（确保 orca 命令可用）后运行 super-orch --resume',
        details,
      };
    }
  }

  const androidExempt = surfaceListFromExemptions(info.surfaceExemptions).has('android');
  const needsAdb =
    drivers.includes('adb') ||
    (!androidExempt && Array.isArray(info.affectedSurfaces) && info.affectedSurfaces.includes('android'));
  if (needsAdb) {
    let output = '';
    try {
      const out = exec('adb devices', {
        cwd: os.tmpdir(),
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      output = typeof out === 'string' ? out : String(out?.stdout ?? '');
    } catch (err) {
      details.adb = { ok: false, devices: [], error: err?.message || 'adb failed' };
      return {
        ok: false,
        blockedReason: 'adb_unavailable',
        humanAction: '安装并配置 adb（确保 `adb devices` 可用）后运行 super-orch --resume',
        details,
      };
    }
    const devices = parseAdbDevicesOutput(output);
    details.adb = { ok: false, devices };
    const online = devices.filter((d) => d.state === 'device');
    const targetSerial = info.adbSerial ? String(info.adbSerial).trim() : null;
    if (targetSerial) {
      if (!online.some((d) => d.serial === targetSerial)) {
        return {
          ok: false,
          blockedReason: `adb_serial_not_online:${targetSerial}`,
          humanAction: `启动 Android 设备/模拟器 ${targetSerial} 并通过 adb 连接后运行 super-orch --resume`,
          details,
        };
      }
    } else if (online.length === 0) {
      return {
        ok: false,
        blockedReason: 'adb_no_online_device',
        humanAction: '启动 Android 模拟器并通过 adb 连接（至少一台 device 在线）后运行 super-orch --resume',
        details,
      };
    }
    details.adb.ok = true;
  }

  return { ok: true, blockedReason: null, humanAction: null, details };
}

function lockSlug(raw) {
  return (
    String(raw ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '') || 'default'
  );
}

export function resolveResourceLockKeys(planInfo, { forceDeskdive = false } = {}) {
  const info = planInfo || {};
  let drivers = Array.isArray(info.drivers) ? [...info.drivers] : [];
  if (forceDeskdive) {
    drivers = drivers.map((d) => (d === 'orca-computer' ? 'deskdive' : d));
    if (!drivers.includes('deskdive')) drivers.push('deskdive');
  }
  const keys = [];
  if (drivers.includes('deskdive')) keys.push('desktop.lock');
  if (drivers.includes('orca-computer')) {
    keys.push(`app-${lockSlug(info.targetApp || 'default')}.lock`);
  }
  if (drivers.includes('adb')) {
    keys.push(`adb-${lockSlug(info.adbSerial || 'default')}.lock`);
  }
  return [...new Set(keys)];
}

const activeResourceLockHandles = new Set();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.trunc(ms));
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // busy wait fallback
    }
  }
}

function tryAcquireResourceLock(lockPath, key) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const record = { pid: process.pid, key, acquiredAt: new Date().toISOString() };
      fs.writeFileSync(lockPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'wx' });
      return {
        acquired: true,
        handle: { key, lockPath, pid: process.pid },
        staleTakenOver: attempt > 0,
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return { acquired: false, busy: false, error: err };
      let info = null;
      try {
        info = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        info = null;
      }
      if (info && Number.isInteger(info.pid) && info.pid > 0 && isPidAlive(info.pid)) {
        return { acquired: false, busy: true };
      }
      if (!info) {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs < 2000) {
            return { acquired: false, busy: true };
          }
        } catch (statErr) {
          if (statErr?.code === 'ENOENT') continue;
        }
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') return { acquired: false, busy: true };
      }
    }
  }
  return { acquired: false, busy: true };
}

/**
 * Acquire cross-worktree resource locks (desktop/app/adb) with short wait + stale PID takeover.
 */
export function acquireResourceLocks(
  keys = [],
  {
    lockDir = path.join(os.tmpdir(), 'super-orch-locks'),
    waitMs = 2000,
    pollMs = 100,
  } = {},
) {
  const uniqueKeys = [
    ...new Set((Array.isArray(keys) ? keys : [keys]).map((k) => String(k || '').trim()).filter(Boolean)),
  ].sort();
  if (uniqueKeys.length === 0) {
    return { ok: true, handles: [], acquired: [], busyKey: null, staleTakenOver: [] };
  }
  const dir = lockDir || path.join(os.tmpdir(), 'super-orch-locks');
  fs.mkdirSync(dir, { recursive: true });
  const handles = [];
  const acquired = [];
  const staleTakenOver = [];
  const remaining = new Set(uniqueKeys);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  const pollDelay = Math.max(1, Number(pollMs) || 100);

  while (remaining.size > 0) {
    let progressed = false;
    for (const key of [...remaining].sort()) {
      const lockPath = path.join(dir, key);
      const attempt = tryAcquireResourceLock(lockPath, key);
      if (attempt.acquired) {
        handles.push(attempt.handle);
        activeResourceLockHandles.add(attempt.handle);
        acquired.push(key);
        if (attempt.staleTakenOver) staleTakenOver.push(key);
        remaining.delete(key);
        progressed = true;
      } else if (!attempt.busy && attempt.error) {
        releaseResourceLocks(handles);
        return {
          ok: false,
          handles: [],
          acquired: [],
          busyKey: key,
          error: attempt.error.message,
          staleTakenOver,
        };
      }
    }
    if (remaining.size === 0) break;
    if (Date.now() >= deadline) {
      releaseResourceLocks(handles);
      return {
        ok: false,
        handles: [],
        acquired: [],
        busyKey: [...remaining].sort()[0] || null,
        staleTakenOver,
      };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) sleepSync(Math.min(pollDelay, remainingMs));
  }

  return { ok: true, handles, acquired, busyKey: null, staleTakenOver };
}

export function releaseResourceLocks(handles) {
  const list = Array.isArray(handles)
    ? handles
    : handles && Array.isArray(handles.handles)
      ? handles.handles
      : handles && handles.lockPath
        ? [handles]
        : [];
  let released = 0;
  for (const handle of list) {
    if (!handle || !handle.lockPath) continue;
    activeResourceLockHandles.delete(handle);
    try {
      if (!fs.existsSync(handle.lockPath)) continue;
      const info = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8').replace(/^\uFEFF/, ''));
      if (info && info.pid && info.pid !== process.pid) continue;
      fs.unlinkSync(handle.lockPath);
      released += 1;
    } catch {
      // ignore cleanup failures
    }
  }
  return released;
}

export function releaseAllActiveResourceLocks() {
  return releaseResourceLocks([...activeResourceLockHandles]);
}

const LIVE_VERIFY_STATUSES = ['PASS', 'FAIL', 'ENV_BLOCKED'];
const FENCED_BLOCK_RE = /```([^\r\n]*)\r?\n([\s\S]*?)```/g;

function parseCountValue(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function parseCaseArray(value) {
  if (!Array.isArray(value)) return null;
  return value
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
}

function normalizeCaseListForCompare(list) {
  return (Array.isArray(list) ? list : [])
    .map((item) => String(item ?? '').trim().toUpperCase())
    .sort();
}

function normalizeLiveVerifyObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const warnings = [];
  const rawStatus = typeof obj.status === 'string' ? obj.status.trim().toUpperCase() : '';
  const hasSchemaKey = [
    'passed_count',
    'failed_count',
    'blocked_count',
    'passed_cases',
    'failed_cases',
    'pending_cases',
    'human_action',
    'blocked_reason',
    'summary',
    'drivers_used',
    'fallback_requested',
  ].some((key) => Object.prototype.hasOwnProperty.call(obj, key) || Object.prototype.hasOwnProperty.call(obj, camelCaseKey(key)));
  if (!rawStatus || !hasSchemaKey) return null;

  const readCount = (camel, snake) => {
    const raw = obj[snake] ?? obj[camel];
    const parsed = parseCountValue(raw);
    if (parsed === null) {
      if (raw !== undefined) warnings.push(`Invalid ${snake} (${JSON.stringify(raw)}); using 0`);
      else warnings.push(`Missing ${snake}; using 0`);
      return 0;
    }
    return parsed;
  };
  const readCases = (camel, snake) => {
    const raw = obj[snake] ?? obj[camel];
    const parsed = parseCaseArray(raw);
    if (parsed === null) {
      if (raw !== undefined) warnings.push(`Invalid ${snake} (expected array); using []`);
      else warnings.push(`Missing ${snake}; using []`);
      return [];
    }
    return parsed;
  };

  const passedCount = readCount('passedCount', 'passed_count');
  const failedCount = readCount('failedCount', 'failed_count');
  const blockedCount = readCount('blockedCount', 'blocked_count');
  const passedCases = readCases('passedCases', 'passed_cases');
  const failedCases = readCases('failedCases', 'failed_cases');
  const pendingCases = readCases('pendingCases', 'pending_cases');
  const driversRaw = obj.drivers_used ?? obj.driversUsed;
  const driversUsed = Array.isArray(driversRaw)
    ? driversRaw.map((d) => String(d ?? '').trim().toLowerCase()).filter(Boolean)
    : [];
  const fallbackRequested = obj.fallback_requested === true || obj.fallbackRequested === true;
  const blockedReasonRaw = obj.blocked_reason ?? obj.blockedReason;
  const blockedReason =
    typeof blockedReasonRaw === 'string' && blockedReasonRaw.trim() ? blockedReasonRaw.trim() : null;
  const humanActionRaw = obj.human_action ?? obj.humanAction;
  const humanAction =
    typeof humanActionRaw === 'string' && humanActionRaw.trim() ? humanActionRaw.trim() : null;
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';

  return {
    status: rawStatus,
    passedCount,
    failedCount,
    blockedCount,
    passedCases,
    failedCases,
    pendingCases,
    driversUsed,
    fallbackRequested,
    blockedReason,
    humanAction,
    summary,
    warnings,
  };
}

function camelCaseKey(snake) {
  return snake.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

function tryParseJsonObject(body) {
  const raw = String(body ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // try extracting braces below
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function extractLiveVerifyBlock(text) {
  const raw = String(text ?? '');
  const blocks = [];
  for (const match of raw.matchAll(FENCED_BLOCK_RE)) {
    const info = String(match[1] || '').trim();
    const body = String(match[2] || '').trim();
    const before = raw.slice(0, match.index);
    const prevLines = before
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const prevLine = prevLines.at(-1) || '';
    const marked =
      /live[_\s-]*verify[_\s-]*schema/i.test(info) || /live[_\s-]*verify[_\s-]*schema/i.test(prevLine);
    blocks.push({ marked, body });
  }
  const markedFirst = [
    ...blocks.filter((b) => b.marked).reverse(),
    ...blocks.filter((b) => !b.marked).reverse(),
  ];
  for (const block of markedFirst) {
    const obj = tryParseJsonObject(block.body);
    if (!obj) continue;
    const normalized = normalizeLiveVerifyObject(obj);
    if (normalized) return normalized;
  }
  return null;
}

function createEmptyNormalizedLiveBlock() {
  return {
    status: '',
    passedCount: 0,
    failedCount: 0,
    blockedCount: 0,
    passedCases: [],
    failedCases: [],
    pendingCases: [],
    driversUsed: [],
    fallbackRequested: false,
    blockedReason: null,
    humanAction: null,
    summary: '',
    warnings: [],
  };
}

/**
 * Fail-closed parser + cross-validator for `.ai/e2e-report.md` and the final reply.
 * Both must carry a valid fenced `LIVE_VERIFY_SCHEMA` JSON block with identical core fields.
 */
export function parseLiveVerifyResult(replyText, { reportPath = null } = {}) {
  const warnings = [];
  const replyBlock = extractLiveVerifyBlock(replyText);
  let reportBlock = null;
  let reportReadable = false;
  let reportContent = '';
  if (reportPath && fs.existsSync(reportPath)) {
    try {
      reportContent = fs.readFileSync(reportPath, 'utf8');
      reportReadable = true;
    } catch {
      reportReadable = false;
    }
  }
  if (reportReadable) reportBlock = extractLiveVerifyBlock(reportContent);

  if (!replyBlock) {
    warnings.push('Missing or invalid fenced LIVE_VERIFY_SCHEMA JSON block in reply text');
  } else {
    warnings.push(...replyBlock.warnings);
  }
  if (!reportPath) {
    warnings.push('Report path was not provided for LIVE_VERIFY_SCHEMA cross-check');
  } else if (!reportReadable) {
    warnings.push(`Required report file is missing or unreadable: ${reportPath}`);
  } else if (!reportBlock) {
    warnings.push('Report file is missing or invalid fenced LIVE_VERIFY_SCHEMA JSON block');
  } else {
    warnings.push(...reportBlock.warnings);
  }

  const base = replyBlock || reportBlock || createEmptyNormalizedLiveBlock();
  const buildResult = ({
    parsed = false,
    status = 'FAIL',
    fallbackBlock = base,
    fallbackRequested = false,
    extraWarnings = [],
  } = {}) => ({
    parsed: Boolean(parsed),
    status,
    driversUsed: Array.isArray(fallbackBlock.driversUsed) ? fallbackBlock.driversUsed : [],
    fallbackRequested: Boolean(fallbackRequested),
    passedCount: fallbackBlock.passedCount || 0,
    failedCount: fallbackBlock.failedCount || 0,
    blockedCount: fallbackBlock.blockedCount || 0,
    passedCases: Array.isArray(fallbackBlock.passedCases) ? [...fallbackBlock.passedCases] : [],
    pendingCases: Array.isArray(fallbackBlock.pendingCases) ? [...fallbackBlock.pendingCases] : [],
    failedCases: Array.isArray(fallbackBlock.failedCases) ? [...fallbackBlock.failedCases] : [],
    blockedReason: fallbackBlock.blockedReason || null,
    humanAction: fallbackBlock.humanAction || null,
    summary: fallbackBlock.summary || '',
    warnings: [...new Set([...warnings, ...extraWarnings])],
  });

  if (!replyBlock || !reportBlock) {
    return buildResult({ parsed: false, status: 'FAIL' });
  }

  const mismatches = [];
  if (replyBlock.status !== reportBlock.status) mismatches.push('status');
  if (replyBlock.passedCount !== reportBlock.passedCount) mismatches.push('passed_count');
  if (replyBlock.failedCount !== reportBlock.failedCount) mismatches.push('failed_count');
  if (replyBlock.blockedCount !== reportBlock.blockedCount) mismatches.push('blocked_count');
  if (
    JSON.stringify(normalizeCaseListForCompare(replyBlock.passedCases)) !==
    JSON.stringify(normalizeCaseListForCompare(reportBlock.passedCases))
  ) {
    mismatches.push('passed_cases');
  }
  if (
    JSON.stringify(normalizeCaseListForCompare(replyBlock.failedCases)) !==
    JSON.stringify(normalizeCaseListForCompare(reportBlock.failedCases))
  ) {
    mismatches.push('failed_cases');
  }
  if (
    JSON.stringify(normalizeCaseListForCompare(replyBlock.pendingCases)) !==
    JSON.stringify(normalizeCaseListForCompare(reportBlock.pendingCases))
  ) {
    mismatches.push('pending_cases');
  }
  if (mismatches.length > 0) {
    warnings.push(`LIVE_VERIFY_SCHEMA mismatch between reply and report on: ${mismatches.join(', ')}`);
  }

  const validStatus = LIVE_VERIFY_STATUSES.includes(replyBlock.status);
  if (!validStatus) {
    warnings.push(`Invalid LIVE_VERIFY_SCHEMA status: ${replyBlock.status || '(empty)'}`);
  }

  const passedUpper = new Set(normalizeCaseListForCompare(replyBlock.passedCases));
  const failedUpper = new Set(normalizeCaseListForCompare(replyBlock.failedCases));
  const overlap = [...passedUpper].filter((id) => failedUpper.has(id));
  const hasFailure =
    replyBlock.failedCount > 0 || replyBlock.failedCases.length > 0 || overlap.length > 0;
  if (overlap.length > 0) {
    warnings.push(`passed_cases and failed_cases overlap: ${overlap.join(', ')}`);
  }

  let status;
  if (!validStatus || mismatches.length > 0 || hasFailure) {
    status = 'FAIL';
    if (hasFailure && validStatus && mismatches.length === 0) {
      warnings.push('FAIL forced because failed_count/failed_cases/overlap indicates failures');
    }
  } else if (replyBlock.status === 'PASS') {
    if (
      replyBlock.pendingCases.length > 0 ||
      replyBlock.blockedCount > 0 ||
      replyBlock.passedCount <= 0 ||
      replyBlock.passedCases.length <= 0
    ) {
      status = 'FAIL';
      warnings.push(
        'PASS rejected fail-closed: pending_cases non-empty, blocked_count > 0, or no effective passed case',
      );
    } else {
      status = 'PASS';
    }
  } else if (replyBlock.blockedCount > 0) {
    status = 'ENV_BLOCKED';
  } else if (replyBlock.status === 'ENV_BLOCKED') {
    status = 'ENV_BLOCKED';
  } else {
    status = 'FAIL';
  }

  const bothFallbackRequested =
    replyBlock.fallbackRequested === true && reportBlock.fallbackRequested === true;
  if (status === 'ENV_BLOCKED') {
    const replyHumanOk = Boolean(replyBlock.humanAction && replyBlock.humanAction.trim());
    const reportHumanOk = Boolean(reportBlock.humanAction && reportBlock.humanAction.trim());
    if (!bothFallbackRequested && (!replyHumanOk || !reportHumanOk)) {
      status = 'FAIL';
      warnings.push(
        'ENV_BLOCKED rejected fail-closed: non-empty human_action is required in both reply and report JSON blocks',
      );
    }
  }

  const parsed = Boolean(validStatus && mismatches.length === 0);
  return buildResult({
    parsed,
    status,
    fallbackBlock: replyBlock,
    fallbackRequested: status === 'ENV_BLOCKED' ? bothFallbackRequested : false,
  });
}
