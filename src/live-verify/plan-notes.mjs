import path from 'node:path';
import {
  inspectLiveVerificationPlan,
} from './plan-inspect.mjs';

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
      (info.unknownAccountRefs || []).length === 0 &&
      (info.isolatedWriteMissingTeardown || []).length === 0 &&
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
      `Live Verification Plan Test Cases File missing or unreadable: ${info.casesFileRelPath || info.testCasesFileRaw || '.super-orch/runtime/live-verify-cases.md'}`,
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

