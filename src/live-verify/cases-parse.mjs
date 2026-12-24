import fs from 'node:fs';
import path from 'node:path';
import {
  extractMarkdownSection,
} from '../verify.mjs';
import {
  detectSecretWarnings,
  parseCasesFromText,
} from '../live-assets.mjs';
import {
  DEFAULT_LIVE_CASES_FILE,
  HARNESS_RESERVED_CASES_PATHS,
  KNOWN_FIELD_NAMES,
  LIVE_VERIFY_PLACEHOLDER_RE,
  LIVE_VERIFY_SURFACES,
  normalizeLabel,
  normalizeRepoRelPath,
} from './constants.mjs';
import {
  parseRequiredHumanInputs,
} from './inputs.mjs';

export function collectFields(sectionText) {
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

export function getFieldText(fields, key) {
  const lines = fields.get(key);
  if (!lines) return '';
  return lines.join('\n').trim();
}

export function splitListTokens(text) {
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

export function parseListField(text) {
  return [...new Set(splitListTokens(text))];
}

export function extractBaseSuitePaths(text) {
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

export function parseTargetPreconditions(text) {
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

export function isReservedHarnessCasesPath(relPath) {
  const p = String(relPath || '').toLowerCase();
  if (p === '.git' || p.startsWith('.git/')) return true;
  if (HARNESS_RESERVED_CASES_PATHS.has(p)) return true;
  for (const prefix of ['.super-orch/runtime', '.ai']) {
    if (p === prefix || p === `${prefix}/`) return true;
    const escaped = prefix.replace(/\./g, '\\.').replace(/\//g, '\\/');
    if (new RegExp(`^${escaped}\\/review-[^/]+\\.(?:md|diff)$`).test(p)) return true;
    if (new RegExp(`^${escaped}\\/fix-[^/]*-response\\.md$`).test(p)) return true;
    if (new RegExp(`^${escaped}\\/live-inputs[^/]*\\.env$`).test(p)) return true;
    if (new RegExp(`^${escaped}\\/deploy-[^/]+\\.md$`).test(p)) return true;
    if (new RegExp(`^${escaped}\\/btw-delta-[^/]+\\.md$`).test(p)) return true;
    if (new RegExp(`^${escaped}\\/(?:archive|e2e-artifacts|btw|live-fixtures-staging)(?:\\/|$)`).test(p)) return true;
  }
  return false;
}

export function validateLiveCasesPath(cwd, raw) {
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
  const legacyRel = '.ai/live-verify-cases.md';
  const legacyAbs = path.resolve(resolvedCwd, legacyRel);
  const defaultExists = fs.existsSync(defaultAbs);
  const legacyExists = !defaultExists && fs.existsSync(legacyAbs);
  if (defaultExists) {
    const defaultInfo = validateLiveCasesPath(resolvedCwd, DEFAULT_LIVE_CASES_FILE);
    return { ...defaultInfo, conflict: false, source: 'default' };
  }
  if (legacyExists) {
    const legacyInfo = validateLiveCasesPath(resolvedCwd, legacyRel);
    return { ...legacyInfo, conflict: false, source: 'default' };
  }
  if (allowDefault || planUsesNewFormat) {
    const fallbackRel = fs.existsSync(path.resolve(resolvedCwd, '.ai')) && !fs.existsSync(path.resolve(resolvedCwd, '.super-orch/runtime'))
      ? legacyRel
      : DEFAULT_LIVE_CASES_FILE;
    const defaultInfo = validateLiveCasesPath(resolvedCwd, fallbackRel);
    return { ...defaultInfo, conflict: false, source: 'default' };
  }
  return legacy();
}

export function extractCasesFilePathField(text) {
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

export function parseAffectedSurfacesField(text) {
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

export function parseSurfaceExemptionsField(text) {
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

export function collectPlanCasesForCoverage(planInfo, casesInfo = null) {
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

