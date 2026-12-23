import fs from 'node:fs';
import path from 'node:path';
import { extractMarkdownSection } from '../verify.mjs';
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
  resolveFixtureReference,
  resolveLiveAssetRoots,
  resolveLiveFixtures,
  selectLiveSuitesForScope,
  validateAccountDataModes,
} from '../live-assets.mjs';
import {
  DEFAULT_LIVE_CASES_FILE,
  LIVE_VERIFY_DRIVERS,
  LIVE_VERIFY_PLACEHOLDER_RE,
  LIVE_VERIFY_SECTION_RE,
  LIVE_VERIFY_SURFACES,
  SURFACE_DRIVER_COMPAT,
  isPlainNone,
  normalizeLabel,
} from './constants.mjs';
import { parseRequiredHumanInputs } from './inputs.mjs';
import {
  caseDriversForCoverage,
  collectFields,
  collectPlanCasesForCoverage,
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
  validateLiveCasesPath,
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
