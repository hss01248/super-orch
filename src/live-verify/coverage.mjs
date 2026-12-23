import fs from 'node:fs';
import path from 'node:path';
import {
  extractMarkdownSection,
} from '../verify.mjs';
import {
  LIVE_VERIFY_SECTION_RE,
  LIVE_VERIFY_SURFACES,
  SURFACE_DRIVER_COMPAT,
  joinH2,
  splitH2,
} from './constants.mjs';
import {
  collectPlanCasesForCoverage,
  splitListTokens,
} from './cases-parse.mjs';

export function caseDriversForCoverage(caseObj, planDrivers = []) {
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

export function extractPathTokensFromText(text) {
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

export function directoryHasAndroidProject(cwd, token) {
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

export function normalizePlanTextForCompare(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trimEnd();
}

export function isAllowedLiveEditSection(section) {
  const title = section.heading.replace(/^##\s+/, '').trim();
  return /^replan\s+log$/i.test(title);
}

export function planWithoutAllowedLiveSections(planText) {
  const parsed = splitH2(planText);
  return normalizePlanTextForCompare(
    joinH2({
      eol: parsed.eol,
      preamble: parsed.preamble,
      sections: parsed.sections.filter((section) => !isAllowedLiveEditSection(section)),
    }),
  );
}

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

