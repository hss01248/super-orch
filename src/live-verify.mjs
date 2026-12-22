import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { extractMarkdownSection } from './verify.mjs';
import { resolveOrcaBin } from './runners/orca.mjs';

export const LIVE_VERIFY_DRIVERS = ['orca-browser', 'playwright', 'orca-computer', 'adb', 'deskdive'];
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

const KNOWN_FIELD_NAMES = new Map([
  ['driver', 'driver'],
  ['drivers', 'driver'],
  ['fallback', 'fallback'],
  ['gate', 'gate'],
  ['base suite', 'base_suite'],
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
    cases: [],
    validCaseCount: 0,
    baseSuiteCasesCount: 0,
    hasPlaceholder: false,
    secretWarnings: [],
    targetApp: null,
    adbSerial: null,
    androidPackage: null,
    targetUrl: null,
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

function parseCasesFromText(text) {
  const cases = [];
  const lines = String(text || '').split(/\r?\n/);
  let current = null;
  let fence = null;
  const caseStartRe =
    /^\s*(?:[-*+]\s+)?(?:#{1,6}\s+)?(?:\*\*)?E2E-([A-Za-z0-9_-]+)(?:\*\*)?\s*(?:[:：–—-]\s*)?(.*)$/i;
  const stepsRe = /\bsteps?\b|步骤/i;
  const assertRe = /(?:assert(?:ion)?|expected(?:\s+result)?|断言|期望)\*{0,2}\s*[:：]/i;

  const finalize = () => {
    if (!current) return;
    current.valid = Boolean(current.hasSteps && current.hasAssert);
    cases.push(current);
    current = null;
  };

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = { ch: marker[0], len: marker.length };
      else if (fence.ch === marker[0] && marker.length >= fence.len && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(rawLine)) {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    const line = rawLine.trim();
    if (!line) continue;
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
        valid: false,
      };
      continue;
    }
    if (!current) continue;
    if (stepsRe.test(line)) current.hasSteps = true;
    if (assertRe.test(line)) current.hasAssert = true;
  }
  finalize();
  return cases;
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

function isExcludedSecretValue(value) {
  const v = String(value || '').trim().replace(/^["'`]|["'`]$/g, '');
  if (!v) return true;
  if (/^\$|^%[A-Za-z_][A-Za-z0-9_]*%$|^<[^>]+>$/.test(v)) return true;
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*/.test(v)) return true;
  if (/^(?:env|environment|process\.env|os\.environ)[:./]/i.test(v)) return true;
  if (/^(?:your|example|sample|placeholder|redacted|token|tokens|credential|credentials|auth|authorization|header|secret|password|xxx+|\*+)/i.test(v)) {
    return true;
  }
  if (/(?:环境变量|仅|请|禁止|严禁|不得|说明|示例|占位|脱敏)/.test(v)) return true;
  return false;
}

function detectSecretWarnings(text) {
  const warnings = [];
  const scan = String(text || '').replace(/\*\*/g, '');
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(scan)) {
    warnings.push('private key block detected in Live Verification Plan (plaintext secrets are forbidden)');
  }

  const bearerRe = /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi;
  for (const match of scan.matchAll(bearerRe)) {
    if (isExcludedSecretValue(match[1])) continue;
    warnings.push('possible plaintext Bearer token detected in Live Verification Plan');
    break;
  }

  if (/\bsk-[A-Za-z0-9_-]{16,}\b/.test(scan)) {
    warnings.push('possible plaintext API key (sk-...) detected in Live Verification Plan');
  }
  if (/\bghp_[A-Za-z0-9]{20,}\b/.test(scan)) {
    warnings.push('possible plaintext GitHub token (ghp_...) detected in Live Verification Plan');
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
    warnings.push('possible plaintext password detected in Live Verification Plan');
  }

  return [...new Set(warnings)];
}

/**
 * Parse and validate the optional `## Live Verification Plan` section of `.ai/plan.md`.
 * Missing section or an explicit `none`/`n/a`/`skip`/`无` body yields `enabled: false`.
 */
export function inspectLiveVerificationPlan(planText, { cwd = null } = {}) {
  const rawSection = extractMarkdownSection(planText, LIVE_VERIFY_SECTION_RE);
  if (!rawSection) return createEmptyInfo({ hasSection: false });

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
  let baseSuiteCasesCount = 0;
  for (const rel of extractBaseSuitePaths(getFieldText(fields, 'base_suite'))) {
    const trimmed = rel.trim();
    const unsafe =
      !trimmed ||
      path.isAbsolute(trimmed) ||
      /^[A-Za-z]:/.test(trimmed) ||
      /^[\\/]/.test(trimmed) ||
      trimmed.includes('\0');
    if (unsafe) {
      invalidBaseSuites.push(trimmed);
      continue;
    }
    const resolved = path.resolve(resolvedCwd, trimmed);
    const relToCwd = path.relative(resolvedCwd, resolved);
    if (!relToCwd || relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
      invalidBaseSuites.push(trimmed);
      continue;
    }
    baseSuites.push(trimmed);
    let content = null;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) {
        missingBaseSuites.push(trimmed);
        continue;
      }
      content = fs.readFileSync(resolved, 'utf8');
    } catch {
      missingBaseSuites.push(trimmed);
      continue;
    }
    const baseCases = parseCasesFromText(content);
    baseSuiteCasesCount += baseCases.filter((c) => c.valid).length;
  }

  const targetInfo = parseTargetPreconditions(getFieldText(fields, 'target_preconditions'));
  const cases = parseCasesFromText(getFieldText(fields, 'test_cases'));
  const sectionValidCaseCount = cases.filter((c) => c.valid).length;
  const validCaseCount = sectionValidCaseCount + baseSuiteCasesCount;
  const hasPlaceholder = LIVE_VERIFY_PLACEHOLDER_RE.test(cleaned);
  const secretWarnings = detectSecretWarnings(cleaned);

  return createEmptyInfo({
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
    cases,
    validCaseCount,
    baseSuiteCasesCount,
    sectionValidCaseCount,
    hasPlaceholder,
    secretWarnings,
    ...targetInfo,
  });
}

export function isLiveVerifyPlanReady(planText, { cwd = null, config = null } = {}) {
  if (config && config.liveVerify === false) return true;
  const info = inspectLiveVerificationPlan(planText, { cwd });
  if (!info.enabled) return true;
  return Boolean(
    info.drivers.length > 0 &&
      info.invalidDrivers.length === 0 &&
      info.missingBaseSuites.length === 0 &&
      info.invalidBaseSuites.length === 0 &&
      !info.hasPlaceholder &&
      info.validCaseCount >= 1 &&
      info.secretWarnings.length === 0,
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
  if (info.hasPlaceholder) {
    notes.push('Live Verification Plan still contains TODO/TBD/OPEN placeholder(s)');
  }
  if (info.validCaseCount < 1) {
    notes.push('Live Verification Plan has no valid E2E case with Steps and Assert/Expected description');
  }
  if (info.secretWarnings.length > 0) {
    notes.push(`Live Verification Plan credential leak risk: ${info.secretWarnings.join('; ')}`);
  }
  return notes;
}

function normalizePlanTextForCompare(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trimEnd();
}

function isAllowedLiveEditSection(section) {
  const title = section.heading.replace(/^##\s+/, '').trim();
  return LIVE_VERIFY_SECTION_RE.test(title) || /^replan\s+log$/i.test(title);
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
 * keep only edits to `## Live Verification Plan` and `## Replan Log`; restore every other section.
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
  if (!afterLive && beforeLive) outOfScope = true;
  if (!afterLog && beforeLog) outOfScope = true;

  const liveVerifyChanged =
    afterLive && beforeLive
      ? normalizePlanTextForCompare(beforeLive.lines.join('\n')) !== normalizePlanTextForCompare(afterLive.lines.join('\n'))
      : Boolean(afterLive && !beforeLive);
  const replanLogChanged =
    afterLog && beforeLog
      ? normalizePlanTextForCompare(beforeLog.lines.join('\n')) !== normalizePlanTextForCompare(afterLog.lines.join('\n'))
      : Boolean(afterLog && !beforeLog);

  let sections = beforeParsed.sections.map((section) => {
    const title = section.heading.replace(/^##\s+/, '').trim();
    if (LIVE_VERIFY_SECTION_RE.test(title)) {
      return afterLive ? { heading: section.heading, lines: afterLive.lines } : section;
    }
    if (/^replan\s+log$/i.test(title)) {
      return afterLog ? { heading: section.heading, lines: afterLog.lines } : section;
    }
    return section;
  });

  if (afterLive && !beforeLive) {
    const insertAt = sections.findIndex((s) => /^open\s+questions\b/i.test(s.heading.replace(/^##\s+/, '').trim()));
    const liveSection = { heading: '## Live Verification Plan', lines: afterLive.lines };
    if (insertAt >= 0) sections.splice(insertAt, 0, liveSection);
    else {
      const lockedAt = sections.findIndex((s) => /^locked\s+plan$/i.test(s.heading.replace(/^##\s+/, '').trim()));
      if (lockedAt >= 0) sections.splice(lockedAt, 0, liveSection);
      else sections.push(liveSection);
    }
  } else if (afterLive && beforeLive && !sections.some((s) => LIVE_VERIFY_SECTION_RE.test(s.heading.replace(/^##\s+/, '').trim()))) {
    sections.push({ heading: '## Live Verification Plan', lines: afterLive.lines });
  }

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
  const details = { baseSuites: [], orca: null, adb: null };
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

  if (drivers.includes('adb')) {
    let output = '';
    try {
      const out = exec('adb devices', {
        cwd: resolvedCwd,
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
