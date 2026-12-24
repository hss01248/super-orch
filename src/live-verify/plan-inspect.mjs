import fs from 'node:fs';
import path from 'node:path';
import {
  extractMarkdownSection,
} from '../verify.mjs';
import {
  collectIsolatedWriteMissingTeardown,
  collectReferencedAccountIds,
  collectReferencedFixtureIds,
  detectSecretWarnings,
  loadLiveAssetsContext,
  mergeRequiredHumanInputsWithAccounts,
  parseCasesFromText,
  parseSuiteExemptionsField,
  parseSuiteFrontmatter,
  resolveLiveFixtures,
  selectLiveSuitesForScope,
  validateAccountDataModes,
} from '../live-assets.mjs';
import {
  LIVE_VERIFY_DRIVERS,
  LIVE_VERIFY_PLACEHOLDER_RE,
  LIVE_VERIFY_SECTION_RE,
  SURFACE_DRIVER_COMPAT,
  isPlainNone,
} from './constants.mjs';
import {
  caseDriversForCoverage,
  collectFields,
  detectSurfacesFromScope,
  evaluateLiveCoverage,
  extractBaseSuitePaths,
  extractCasesFilePathField,
  getFieldText,
  inspectLiveCasesFile,
  parseAffectedSurfacesField,
  parseListField,
  parseSurfaceExemptionsField,
  parseTargetPreconditions,
  resolveLiveCasesFile,
  surfaceListFromExemptions,
} from './cases.mjs';

export function createEmptyInfo(overrides = {}) {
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
  const liveAssetsCtx = loadLiveAssetsContext(resolvedCwd, { config: config || null });
  const baseSuites = [];
  const missingBaseSuites = [];
  const invalidBaseSuites = [];
  const selectedSuites = [];
  const missingSelectedSuites = [];
  const invalidSelectedSuites = [];
  const baseSuiteCases = [];
  let baseSuiteCasesCount = 0;
  const loadedSuiteKeys = new Set();
  const resolveSuiteShorthand = (rel) => {
    if (!liveAssetsCtx?.exists || !Array.isArray(liveAssetsCtx.suites)) return null;
    const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const matches = liveAssetsCtx.suites.filter((s) => {
      const sRel = String(s.relPath || '').replace(/\\/g, '/').toLowerCase();
      if (sRel === norm) return true;
      if (norm.includes('/') && sRel.endsWith(`/${norm}`)) return true;
      if (!norm.includes('/') && path.posix.basename(sRel) === norm) return true;
      return false;
    });
    return matches.length === 1 ? matches[0].relPath : null;
  };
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
      let candidateRel = trimmed;
      let resolved = path.resolve(resolvedCwd, candidateRel);
      if (!fs.existsSync(resolved) && kind === 'selected_suites') {
        const mapped = resolveSuiteShorthand(trimmed);
        if (mapped) {
          candidateRel = mapped;
          resolved = path.resolve(resolvedCwd, candidateRel);
        }
      }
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
      errors: [
        ...new Set([
          ...(liveAssetsCtx.errors || []),
          ...(liveAssetsResolvedRoots?.errors || []),
        ]),
      ],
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
  const exemptSurfaces = surfaceListFromExemptions(exemptionsParsed.items);
  if (detectedSurfaces.includes('web') && !affectedParsed.surfaces.includes('web') && !exemptSurfaces.has('web') && usesNewFormat) {
    scopeNotes.push('Scope heuristic suggests web/frontend changes; consider adding web to Affected Surfaces or a Surface Exemption');
  }
  if (detectedSurfaces.includes('desktop') && !affectedParsed.surfaces.includes('desktop') && !exemptSurfaces.has('desktop') && usesNewFormat) {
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

