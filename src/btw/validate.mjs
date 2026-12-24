import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../paths.mjs';
import {
  detectSecretWarnings,
  evaluateLiveCoverage,
  inspectLiveVerificationPlan,
  isLiveVerifyPlanReady,
  resolveLiveCasesFile,
} from '../live-verify.mjs';
import { inspectPrdDocument } from '../prd.mjs';
import { extractMarkdownSection, extractVerifyCommandsFromPlan } from '../verify.mjs';
import { hasRealLockedPlan, isVerifyReady } from '../pipeline/plan-utils.mjs';
import { BTW_CHANGE_TYPES, BTW_ID_RE, BTW_PLACEHOLDER_RE } from './constants.mjs';
import {
  computeEffectiveBaselinePaths,
  getBtwInboxDir,
  listPendingBundles,
  normalizeRepoRelPath,
  parseBundleFileEntry,
  readJsonFile,
  readManifestFromDir,
  readTextIfExists,
  resolveCurrentCasesTarget,
  resolveStateAndConfig,
} from './shared.mjs';

export function collectManifestSecretWarnings(value, label, out, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const warning of detectSecretWarnings(value, label)) out.push(warning);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectManifestSecretWarnings(item, `${label}[${idx}]`, out, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      collectManifestSecretWarnings(child, `${label}.${key}`, out, depth + 1);
    }
  }
}

export function resolveRollbackTargetInfo(state, rawTarget) {
  const raw = String(rawTarget ?? '').trim();
  if (!raw) return { raw, ref: null, kind: null, error: 'rollbackTarget is required for rollback_and_redo' };
  if (raw === 'base') {
    return {
      raw,
      kind: 'base',
      ref: state?.baseCommit || null,
      error: state?.baseCommit ? null : 'state.baseCommit is not available',
    };
  }
  if (/^cp[0-9]+$/.test(raw)) {
    const ref = state?.checkpoints && Object.prototype.hasOwnProperty.call(state.checkpoints, raw)
      ? state.checkpoints[raw]
      : null;
    return {
      raw,
      kind: raw,
      ref: ref || null,
      error: ref ? null : `rollbackTarget ${raw} is not recorded in current state`,
    };
  }
  const candidates = [];
  if (state?.baseCommit) candidates.push(state.baseCommit);
  for (const value of Object.values(state?.checkpoints || {})) {
    if (typeof value === 'string' && value && !candidates.includes(value)) candidates.push(value);
  }
  if (state?.activeSteering?.steeringBaseCp && typeof state.activeSteering.steeringBaseCp === 'string') {
    if (!candidates.includes(state.activeSteering.steeringBaseCp)) {
      candidates.push(state.activeSteering.steeringBaseCp);
    }
  }
  const lower = raw.toLowerCase();
  const match = candidates.find(
    (ref) =>
      String(ref).toLowerCase() === lower ||
      (lower.length >= 7 && String(ref).toLowerCase().startsWith(lower)),
  );
  return {
    raw,
    kind: 'sha',
    ref: match || null,
    error: match ? null : 'rollbackTarget is not a recorded checkpoint SHA in current state',
  };
}

export function validateCasesRelPath(cwd, config, rawCasesRelPath) {
  const normalized = normalizeRepoRelPath(rawCasesRelPath);
  if (!normalized) return { ok: false, error: 'files.casesRelPath is empty' };
  const resolved = resolveLiveCasesFile(cwd, {
    config,
    planCasesFile: normalized,
    planUsesNewFormat: true,
  });
  if (resolved.invalid) {
    return {
      ok: false,
      error: 'files.casesRelPath is invalid, unsafe, or reserved',
      resolved,
    };
  }
  if (resolved.conflict) {
    return {
      ok: false,
      error: 'files.casesRelPath conflicts with configured liveCasesFile',
      resolved,
    };
  }
  if (!resolved.relPath) {
    return { ok: false, error: 'files.casesRelPath could not be resolved safely', resolved };
  }
  return { ok: true, relPath: resolved.relPath, absPath: path.resolve(cwd, resolved.relPath), resolved };
}

/**
 * 0ms Shift-Left validation for a /super-orch-btw bundle directory.
 * Never echoes plaintext credentials (only generic secret-detection warnings are returned).
 */
export function validateBtwBundle(cwd, bundleDir, { state, config, source: defaultSource = 'cli' } = {}) {
  const errors = [];
  const warnings = [];
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const resolvedBundleDir = path.resolve(resolvedCwd, String(bundleDir || ''));
  const { state: resolvedState, config: resolvedConfig } = resolveStateAndConfig(resolvedCwd, {
    state,
    config,
  });
  if (!bundleDir || !fs.existsSync(resolvedBundleDir) || !fs.statSync(resolvedBundleDir).isDirectory()) {
    return {
      ok: false,
      valid: false,
      errors: [`Bundle directory not found: ${String(bundleDir || '')}`],
      warnings,
      bundleDir: resolvedBundleDir,
      manifest: null,
      changeType: null,
    };
  }
  const manifestPath = path.join(resolvedBundleDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      valid: false,
      errors: ['manifest.json not found in bundle directory'],
      warnings,
      bundleDir: resolvedBundleDir,
      manifest: null,
      changeType: null,
    };
  }
  const rawManifest = readJsonFile(manifestPath, null);
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    return {
      ok: false,
      valid: false,
      errors: ['manifest.json is not valid JSON object'],
      warnings,
      bundleDir: resolvedBundleDir,
      manifest: null,
      changeType: null,
    };
  }

  if (rawManifest.version !== 1) {
    errors.push('manifest.version must be 1');
  }
  if (rawManifest.id !== undefined && rawManifest.id !== null) {
    if (typeof rawManifest.id !== 'string' || !BTW_ID_RE.test(rawManifest.id.trim())) {
      errors.push('manifest.id must be a safe identifier string');
    }
  }
  if (rawManifest.createdAt !== undefined && typeof rawManifest.createdAt !== 'string') {
    errors.push('manifest.createdAt must be a string');
  }
  const source = rawManifest.source === undefined ? defaultSource || 'cli' : rawManifest.source;
  if (source !== 'chat' && source !== 'cli') {
    errors.push('manifest.source must be "chat" or "cli"');
  }
  if (typeof rawManifest.summary !== 'string' || !rawManifest.summary.trim()) {
    errors.push('manifest.summary is required and must be a non-empty string');
  }
  const changeType = rawManifest.changeType;
  if (!BTW_CHANGE_TYPES.includes(changeType)) {
    errors.push('manifest.changeType must be one of note_only, patch_tests, delta_implement, rollback_and_redo');
  }
  let needRefine = false;
  if (rawManifest.needRefine !== undefined) {
    if (typeof rawManifest.needRefine !== 'boolean') {
      errors.push('manifest.needRefine must be a boolean');
    } else {
      needRefine = rawManifest.needRefine;
    }
  }
  let cancelDeploy = false;
  if (rawManifest.cancelDeploy !== undefined) {
    if (typeof rawManifest.cancelDeploy !== 'boolean') {
      errors.push('manifest.cancelDeploy must be a boolean');
    } else {
      cancelDeploy = rawManifest.cancelDeploy;
    }
  }
  let steeringNotes = [];
  if (rawManifest.steeringNotes !== undefined) {
    if (!Array.isArray(rawManifest.steeringNotes)) {
      errors.push('manifest.steeringNotes must be an array of strings');
    } else if (rawManifest.steeringNotes.some((note) => typeof note !== 'string')) {
      errors.push('manifest.steeringNotes entries must be strings');
    } else {
      steeringNotes = rawManifest.steeringNotes.map((note) => note.trim()).filter(Boolean);
    }
  }
  const filesRaw = rawManifest.files;
  if (filesRaw !== undefined && (filesRaw === null || typeof filesRaw !== 'object' || Array.isArray(filesRaw))) {
    errors.push('manifest.files must be an object');
  }
  const filesObj = filesRaw && typeof filesRaw === 'object' && !Array.isArray(filesRaw) ? filesRaw : {};

  const fileEntries = {};
  for (const key of ['plan', 'prd', 'cases', 'delta']) {
    if (filesObj[key] === undefined) {
      fileEntries[key] = { present: false };
      continue;
    }
    const entry = parseBundleFileEntry(resolvedBundleDir, filesObj[key], key);
    fileEntries[key] = entry;
    if (entry.invalid) {
      errors.push(entry.invalidReason);
      continue;
    }
    if (!entry.present) continue;
    if (!fs.existsSync(entry.absPath) || !fs.statSync(entry.absPath).isFile()) {
      errors.push(`files.${key} file not found in bundle`);
      entry.missing = true;
      continue;
    }
    try {
      entry.content = fs.readFileSync(entry.absPath, 'utf8');
    } catch {
      errors.push(`files.${key} file is unreadable`);
      entry.missing = true;
    }
  }

  // Implicit delta.md at bundle root when manifest.files.delta is not declared.
  let deltaEntry = fileEntries.delta;
  if (!deltaEntry || !deltaEntry.present) {
    const implicitDelta = path.join(resolvedBundleDir, 'delta.md');
    if (fs.existsSync(implicitDelta) && fs.statSync(implicitDelta).isFile()) {
      deltaEntry = {
        present: true,
        relPath: 'delta.md',
        absPath: implicitDelta,
        content: fs.readFileSync(implicitDelta, 'utf8'),
        implicit: true,
      };
      fileEntries.delta = deltaEntry;
    } else {
      deltaEntry = { present: false };
    }
  }
  const deltaText = deltaEntry?.content ?? null;
  const hasDelta = Boolean(deltaText && deltaText.trim());
  if (deltaText !== null) {
    const deltaWithoutComments = deltaText.replace(/<!--[\s\S]*?-->/g, '');
    if (BTW_PLACEHOLDER_RE.test(deltaWithoutComments)) {
      errors.push('delta.md contains unresolved placeholder markers');
    }
  }

  if (changeType === 'note_only') {
    if (steeringNotes.length === 0 && !hasDelta && !cancelDeploy) {
      errors.push(
        'note_only requires at least one non-empty steeringNotes entry, a non-empty delta.md, or cancelDeploy: true',
      );
    }
  } else if (changeType === 'patch_tests') {
    if (!fileEntries.plan?.present && !fileEntries.cases?.present) {
      errors.push('patch_tests requires plan.md and/or cases.md in the bundle');
    }
  } else if (changeType === 'delta_implement' || changeType === 'rollback_and_redo') {
    if (!hasDelta) {
      errors.push(`${changeType} requires a non-empty delta.md in the bundle`);
    }
  }

  // casesRelPath safety + consistency with merged effective plan/config target.
  const planText = fileEntries.plan?.present ? fileEntries.plan.content : null;
  const prdText = fileEntries.prd?.present ? fileEntries.prd.content : null;
  const casesText = fileEntries.cases?.present ? fileEntries.cases.content : null;
  const queuedBaselinePaths = (() => {
    try {
      return computeEffectiveBaselinePaths(resolvedCwd, resolvedState, resolvedConfig) || null;
    } catch {
      return null;
    }
  })();
  const effectivePlanText =
    planText !== null
      ? planText
      : readTextIfExists(queuedBaselinePaths?.plan || getRuntimePath(resolvedCwd, 'plan.md')) || '';
  let casesRelPath = null;
  if (filesObj.casesRelPath !== undefined && filesObj.casesRelPath !== null && filesObj.casesRelPath !== '') {
    if (typeof filesObj.casesRelPath !== 'string') {
      errors.push('manifest.files.casesRelPath must be a string');
    } else {
      const casesRelCheck = validateCasesRelPath(resolvedCwd, resolvedConfig, filesObj.casesRelPath);
      if (!casesRelCheck.ok) {
        errors.push(casesRelCheck.error);
      } else {
        casesRelPath = casesRelCheck.relPath;
      }
    }
  }

  // Secret scan across ALL manifest free-text fields + bundle documents (never echo matched values).
  const secretWarnings = [];
  collectManifestSecretWarnings(rawManifest, 'manifest', secretWarnings);
  if (deltaText !== null) secretWarnings.push(...detectSecretWarnings(deltaText, 'delta.md'));
  if (planText !== null) secretWarnings.push(...detectSecretWarnings(planText, 'plan.md'));
  if (prdText !== null) secretWarnings.push(...detectSecretWarnings(prdText, 'prd.md'));
  if (casesText !== null) secretWarnings.push(...detectSecretWarnings(casesText, 'cases.md'));
  const dedupedSecretWarnings = [...new Set(secretWarnings)];
  for (const warning of dedupedSecretWarnings) {
    errors.push(`Secret scan blocked bundle: ${warning}`);
    if (!warnings.includes(warning)) warnings.push(warning);
  }

  // PRD completeness/placeholder validation when carried.
  if (prdText !== null) {
    const prdInfo = inspectPrdDocument(prdText);
    if (prdInfo.missingSections.length > 0) {
      errors.push(`PRD is missing required section(s): ${prdInfo.missingSections.join(', ')}`);
    }
    if (prdInfo.hasPlaceholder) {
      errors.push('PRD contains unresolved placeholder markers');
    }
    if (!prdInfo.ready && prdInfo.missingSections.length === 0 && !prdInfo.hasPlaceholder) {
      errors.push('PRD is not ready');
    }
  }

  // Merged state 0ms preflight for plan/cases/Live Verification coverage.
  const carriesPlanOrCases = Boolean(fileEntries.plan?.present || fileEntries.cases?.present);
  let liveInfo = null;
  if (carriesPlanOrCases) {
    if (!effectivePlanText.trim()) {
      errors.push(`${getRuntimeRelPath(resolvedCwd, 'plan.md')} is missing`);
    } else {
      if (!hasRealLockedPlan(effectivePlanText)) {
        errors.push('Effective plan Locked Plan is missing, incomplete, or contains placeholders');
      }
      if (!isVerifyReady(effectivePlanText, resolvedConfig)) {
        errors.push('Effective plan Verify Commands are missing, empty, or contain placeholders');
      }
    }
    let casesOverride = casesText !== null ? casesText : null;
    if (casesOverride === null && queuedBaselinePaths?.cases) {
      const baselineCasesAbs = path.resolve(queuedBaselinePaths.cases);
      const inboxRoot = getRuntimePath(resolvedCwd, 'btw', 'inbox');
      const relToInbox = path.relative(inboxRoot, baselineCasesAbs);
      if (relToInbox && !relToInbox.startsWith('..') && !path.isAbsolute(relToInbox)) {
        let targetCasesRelPath = null;
        try {
          targetCasesRelPath =
            inspectLiveVerificationPlan(effectivePlanText, { cwd: resolvedCwd, config: resolvedConfig })
              .casesFileRelPath || null;
        } catch {
          targetCasesRelPath = null;
        }
        const queuedCasesRelPath = queuedBaselinePaths.casesRelPath || null;
        const targetMatchesQueuedCases =
          !queuedCasesRelPath || (targetCasesRelPath && targetCasesRelPath === queuedCasesRelPath);
        if (targetMatchesQueuedCases) {
          const baselineCasesContent = readTextIfExists(baselineCasesAbs);
          if (baselineCasesContent !== null) casesOverride = baselineCasesContent;
        }
      }
    }
    liveInfo = inspectLiveVerificationPlan(effectivePlanText, {
      cwd: resolvedCwd,
      config: resolvedConfig,
      casesContentOverride: casesOverride,
    });
    if (liveInfo.hasPlaceholder) {
      errors.push('Plan or live cases contain unresolved placeholder markers');
    }
    for (const warning of liveInfo.secretWarnings || []) {
      const msg = `Secret scan blocked bundle: ${warning}`;
      if (!errors.includes(msg)) errors.push(msg);
    }
    if (casesRelPath && (!liveInfo.casesFileRelPath || casesRelPath !== liveInfo.casesFileRelPath)) {
      errors.push('files.casesRelPath does not match the resolved Test Cases File target');
    }
    if (fileEntries.cases?.present && !casesRelPath) {
      errors.push('files.casesRelPath is required when files.cases is supplied');
    }
    if (liveInfo.enabled) {
      const ready = isLiveVerifyPlanReady(effectivePlanText, {
        cwd: resolvedCwd,
        config: resolvedConfig,
        casesContentOverride: casesOverride,
      });
      const errorsBefore = errors.length;
      if (!ready) {
        if (liveInfo.casesFileInvalid) {
          errors.push(`Live cases file path is invalid: ${liveInfo.casesFileInvalidReason || 'invalid path'}`);
        }
        if (liveInfo.casesFileConflict) {
          errors.push('Live cases file path conflicts with configured liveCasesFile');
        }
        if (liveInfo.casesFileMissing) {
          errors.push(`Live cases file is missing: ${liveInfo.casesFileRelPath || '(unknown)'}`);
        }
        if (liveInfo.casesFileUnreadable) {
          errors.push(`Live cases file is unreadable: ${liveInfo.casesFileRelPath || '(unknown)'}`);
        }
        if ((liveInfo.drivers || []).length === 0) {
          errors.push('Live Verification Plan has no valid Driver');
        }
        if ((liveInfo.invalidDrivers || []).length > 0) {
          errors.push(`Live Verification Plan lists unsupported driver(s): ${liveInfo.invalidDrivers.join(', ')}`);
        }
        if ((liveInfo.unknownAccountRefs || []).length > 0) {
          errors.push(`Live cases reference unknown account(s): ${liveInfo.unknownAccountRefs.map((u) => (typeof u === 'string' ? u : u.account || u.id)).join(', ')}`);
        }
        if ((liveInfo.isolatedWriteMissingTeardown || []).length > 0) {
          errors.push(`Isolated-write live cases missing Teardown: ${liveInfo.isolatedWriteMissingTeardown.map((c) => (typeof c === 'string' ? c : c.id)).join(', ')}`);
        }
        if ((liveInfo.missingBaseSuites || []).length > 0) {
          errors.push(`Live Verification Plan Base Suite file(s) missing: ${liveInfo.missingBaseSuites.join(', ')}`);
        }
        if ((liveInfo.invalidBaseSuites || []).length > 0) {
          errors.push(`Live Verification Plan Base Suite path(s) invalid: ${liveInfo.invalidBaseSuites.join(', ')}`);
        }
        if ((liveInfo.missingSelectedSuites || []).length > 0) {
          errors.push(`Live Verification Plan Selected Suites missing: ${liveInfo.missingSelectedSuites.join(', ')}`);
        }
        if ((liveInfo.invalidSelectedSuites || []).length > 0) {
          errors.push(`Live Verification Plan Selected Suites invalid: ${liveInfo.invalidSelectedSuites.join(', ')}`);
        }
        if ((liveInfo.invalidSuiteExemptions || []).length > 0) {
          errors.push('Live Verification Plan has invalid Suite Exemptions');
        }
        if (liveInfo.suiteSelection && liveInfo.suiteSelection.ok === false) {
          errors.push(
            `Live suite selection incomplete: ${(liveInfo.suiteSelection.missingSelectedSuites || []).join(', ') || 'missing required suites'}`,
          );
        }
        if ((liveInfo.dataModeViolations || []).length > 0) {
          errors.push(`Account DataMode violations: ${liveInfo.dataModeViolations.length} violation(s)`);
        }
        if ((liveInfo.invalidFixtureRefs || []).length > 0) {
          errors.push(`Invalid Fixture reference(s): ${liveInfo.invalidFixtureRefs.join(', ')}`);
        }
        if ((liveInfo.liveAssets?.errors || []).length > 0) {
          errors.push(`Live asset repository errors: ${(liveInfo.liveAssets.errors || []).join('; ')}`);
        }
        if (liveInfo.validCaseCount < 1) {
          errors.push('Live Verification Plan has no valid E2E case');
        }
        if ((liveInfo.duplicateCaseIds || []).length > 0) {
          errors.push(`Duplicate E2E case IDs: ${liveInfo.duplicateCaseIds.join(', ')}`);
        }
        if ((liveInfo.requiredInputsErrors || []).length > 0) {
          errors.push(`Required Human Inputs errors: ${liveInfo.requiredInputsErrors.join('; ')}`);
        }
        if ((liveInfo.invalidSurfaces || []).length > 0) {
          errors.push(`Unsupported Affected Surface(s): ${liveInfo.invalidSurfaces.join(', ')}`);
        }
        if ((liveInfo.casesFileMissingSurface || []).length > 0) {
          errors.push(`Cases missing required Surface metadata: ${liveInfo.casesFileMissingSurface.join(', ')}`);
        }
        if ((liveInfo.invalidCaseSurfaces || []).length > 0) {
          errors.push(`Invalid or driver-incompatible case Surface(s): ${liveInfo.invalidCaseSurfaces.join(', ')}`);
        }
        if (liveInfo.scopeAndroidUncovered) {
          errors.push('Scope references Android files but Live Verification Plan has no android coverage or exemption');
        }
        if (liveInfo.coverage?.ok === false) {
          const parts = [];
          if ((liveInfo.coverage.missingSurfaces || []).length > 0) {
            parts.push(`missingSurfaces=${liveInfo.coverage.missingSurfaces.join(',')}`);
          }
          if ((liveInfo.coverage.uncoveredCases || []).length > 0) {
            parts.push(`uncoveredCases=${liveInfo.coverage.uncoveredCases.join(',')}`);
          }
          if ((liveInfo.coverage.invalidCaseSurfaces || []).length > 0) {
            parts.push(`invalidCases=${liveInfo.coverage.invalidCaseSurfaces.join(',')}`);
          }
          if ((liveInfo.coverage.missingAffectedSurfaces)) parts.push('missingAffectedSurfaces');
          errors.push(`Live verification coverage check failed${parts.length ? `: ${parts.join('; ')}` : ''}`);
        }
        if (errors.length === errorsBefore) {
          errors.push('Live Verification Plan is not ready');
        }
      }
    }
  }

  // rollbackTarget validation + startedDirty safety warning.
  let rollbackTarget = null;
  let rollbackTargetInfo = null;
  let rollbackBlocked = false;
  if (changeType === 'rollback_and_redo') {
    if (typeof rawManifest.rollbackTarget !== 'string' || !rawManifest.rollbackTarget.trim()) {
      errors.push('rollback_and_redo requires manifest.rollbackTarget');
    } else {
      rollbackTarget = rawManifest.rollbackTarget.trim();
      rollbackTargetInfo = resolveRollbackTargetInfo(resolvedState, rollbackTarget);
      if (rollbackTargetInfo.error) {
        errors.push(rollbackTargetInfo.error);
      } else if (
        resolvedState?.startedDirty === true &&
        (rollbackTarget === 'base' || rollbackTargetInfo.ref === resolvedState?.baseCommit)
      ) {
        rollbackBlocked = true;
        warnings.push(
          'rollbackTarget resolves to base commit while state.startedDirty=true: rollback to base is forbidden and will safely degrade to delta_implement',
        );
      }
    }
  } else if (rawManifest.rollbackTarget !== undefined && rawManifest.rollbackTarget !== null && rawManifest.rollbackTarget !== '') {
    errors.push('manifest.rollbackTarget is only allowed for rollback_and_redo');
  }

  const normalizedFiles = {};
  for (const key of ['plan', 'prd', 'cases', 'delta']) {
    const entry = fileEntries[key];
    if (entry?.present && !entry.invalid && entry.relPath) normalizedFiles[key] = entry.relPath;
  }
  if (casesRelPath) normalizedFiles.casesRelPath = casesRelPath;
  const normalizedManifest = {
    version: 1,
    id: typeof rawManifest.id === 'string' && rawManifest.id.trim() ? rawManifest.id.trim() : null,
    createdAt: rawManifest.createdAt || null,
    source,
    summary: typeof rawManifest.summary === 'string' ? rawManifest.summary.trim() : '',
    changeType,
    needRefine,
    cancelDeploy: Boolean(cancelDeploy),
    ...(rollbackTarget ? { rollbackTarget } : {}),
    files: normalizedFiles,
    steeringNotes,
  };

  const valid = errors.length === 0;
  const hasSecretHits = dedupedSecretWarnings.length > 0;
  const sanitizeFileEntry = (entry) => {
    if (!entry?.present) return null;
    const { content, ...safe } = entry;
    void content;
    return safe;
  };
  return {
    ok: valid,
    valid,
    errors,
    warnings,
    bundleDir: resolvedBundleDir,
    manifest: hasSecretHits
      ? {
          version: 1,
          id: null,
          createdAt: null,
          source: 'cli',
          summary: '[REDACTED]',
          changeType: BTW_CHANGE_TYPES.includes(changeType) ? changeType : null,
          needRefine: false,
          files: {},
          steeringNotes: [],
        }
      : normalizedManifest,
    changeType: hasSecretHits ? null : changeType,
    summary: hasSecretHits ? '' : normalizedManifest.summary,
    needRefine,
    rollbackTarget: hasSecretHits ? null : rollbackTarget,
    rollbackTargetInfo: hasSecretHits ? null : rollbackTargetInfo,
    rollbackBlocked,
    cancelDeploy: hasSecretHits ? false : cancelDeploy,
    steeringNotes: hasSecretHits ? [] : steeringNotes,
    files: hasSecretHits
      ? { plan: null, prd: null, cases: null, delta: null }
      : {
          plan: sanitizeFileEntry(fileEntries.plan),
          prd: sanitizeFileEntry(fileEntries.prd),
          cases: sanitizeFileEntry(fileEntries.cases),
          delta: sanitizeFileEntry(deltaEntry),
        },
    casesRelPath: hasSecretHits ? null : casesRelPath,
    secretWarnings: dedupedSecretWarnings,
    liveInfo: hasSecretHits ? null : liveInfo,
  };
}
