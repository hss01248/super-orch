import fs from 'node:fs';
import path from 'node:path';
import { createGitGuard } from '../git-guard.mjs';
import {
  evaluateLiveCoverage,
  inspectLiveVerificationPlan,
  isLiveVerifyPlanReady,
} from '../live-verify.mjs';
import { inspectPrdDocument } from '../prd.mjs';
import {
  atomicWriteFileSync,
  ensureBtwDirs,
  getBtwProcessedDir,
  normalizeRepoRelPath,
  readTextIfExists,
  resolveStateAndConfig,
} from './shared.mjs';
import { resolveRollbackTargetInfo } from './validate.mjs';
import { drainBtwInbox, writeBtwResult } from './mailbox.mjs';
import {
  DOWNSTREAM_FROM_IMPLEMENT,
  DOWNSTREAM_FROM_LIVE_VERIFY,
  DOWNSTREAM_FROM_SELF_REVIEW,
  appendSteeringSectionToPlan,
  computeBtwRoutingPlan,
} from './routing-plan.mjs';

function buildBtwCheckpointExcludes(cwd, state, config) {
  const excludes = [];
  try {
    const liveTestsDir = config?.liveTestsDir || '.live-tests';
    excludes.push(`${liveTestsDir}/local`);
  } catch {
    // ignore
  }
  const addRelIfInside = (rawPath) => {
    if (!rawPath || typeof rawPath !== 'string') return;
    const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
    const rel = path.relative(cwd, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const norm = rel.replace(/\\/g, '/');
      if (norm && !excludes.includes(norm)) excludes.push(norm);
    }
  };
  addRelIfInside(state?.formalReportPath || null);
  addRelIfInside(state?.publishedPrd?.fullPath || null);
  try {
    const planText = readTextIfExists(path.join(cwd, '.ai', 'plan.md')) || '';
    const info = inspectLiveVerificationPlan(planText, { cwd, config });
    if (info.casesFileRelPath && !info.casesFileRelPath.startsWith('.ai/')) {
      addRelIfInside(info.casesFileRelPath);
    }
  } catch {
    // ignore
  }
  return [...new Set(excludes)];
}

function resetAuditState(state) {
  state.audit1Verdict = null;
  state.audit1BlockingCount = 0;
  state.audit1HasActionItems = true;
  state.audit2Verdict = null;
  state.auditRounds = [];
  state.finalAuditVerdict = null;
  state.finalAuditBlockingCount = 0;
  state.auditNeedsHuman = null;
  state.reviewUnresolvedWarning = null;
}

function resetLiveVerifyProgressState(state, { preserveLiveFixTracking = false } = {}) {
  const prev = state.liveVerifyProgress && typeof state.liveVerifyProgress === 'object' ? state.liveVerifyProgress : {};
  const totalFixRoundsRun = Number(prev.totalFixRoundsRun ?? prev.fixRoundsRun ?? 0) || 0;
  state.liveVerifyProgress = {
    phase: 'verify',
    preLiveCp: preserveLiveFixTracking ? prev.preLiveCp ?? null : null,
    latestLiveCp: preserveLiveFixTracking ? prev.latestLiveCp ?? null : null,
    attempts: 0,
    passedCases: [],
    pendingCases: [],
    failedCases: [],
    fixRoundsRun: 0,
    totalFixRoundsRun,
    triageCount: 0,
    liveFixMadeChanges: preserveLiveFixTracking ? true : false,
    fallbackToDeskdive: false,
    lastStatus: null,
    driversUsed: [],
    waitCount: 0,
  };
  state.liveVerifyStatus = null;
  state.liveVerifyNeedsHuman = null;
  state.liveVerifyGateApproved = false;
  state.liveVerifyMetrics = null;
  state.liveVerifyWait = null;
}

function deleteOldReviewArtifacts(aiDir, clearedSet, resetAll = false, resetLiveArtifacts = false) {
  const remove = (name) => {
    try {
      const full = path.join(aiDir, name);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) fs.unlinkSync(full);
    } catch {
      // ignore
    }
  };
  if (resetAll) {
    remove('self-review.md');
    for (const round of [1, 2, 3]) {
      remove(`review-${round}.md`);
      remove(`review-${round}.diff`);
      remove(`fix-${round}-response.md`);
    }
    remove('review-post-live.md');
    remove('review-post-live.diff');
    remove('fix-post-live-response.md');
    remove('e2e-report.md');
    remove('live-fix-response.md');
    return;
  }
  if (clearedSet.has('self_review')) remove('self-review.md');
  for (const round of [1, 2, 3]) {
    if (clearedSet.has(`audit_${round}`) || clearedSet.has(`fix_${round}`)) {
      remove(`review-${round}.md`);
      remove(`review-${round}.diff`);
      remove(`fix-${round}-response.md`);
    }
  }
  if (clearedSet.has('audit_post_live') || clearedSet.has('fix_post_live')) {
    remove('review-post-live.md');
    remove('review-post-live.diff');
    remove('fix-post-live-response.md');
  }
  if (resetLiveArtifacts || clearedSet.has('live_verify') || clearedSet.has('live_fix')) {
    remove('e2e-report.md');
    remove('live-fix-response.md');
  }
}

function refreshBtwLiveCoverageState(cwd, state, config) {
  try {
    const planText = readTextIfExists(path.join(cwd, '.ai', 'plan.md')) || '';
    const info = inspectLiveVerificationPlan(planText, { cwd, config });
    if (info.casesFileRelPath) state.liveVerifyCasesFile = info.casesFileRelPath;
    if (!info.enabled) return;
    const cov = evaluateLiveCoverage(info, null, { cwd, planText });
    const coverageOk = Boolean(
      cov.ok &&
        !info.scopeAndroidUncovered &&
        !info.casesFileConflict &&
        !info.casesFileInvalid &&
        !info.casesFileMissing &&
        !info.casesFileUnreadable &&
        (info.duplicateCaseIds || []).length === 0 &&
        (info.requiredInputsErrors || []).length === 0 &&
        (info.casesFileMissingSurface || []).length === 0 &&
        (info.invalidSurfaces || []).length === 0 &&
        (info.missingSelectedSuites || []).length === 0 &&
        (info.invalidSelectedSuites || []).length === 0 &&
        (info.invalidSuiteExemptions || []).length === 0 &&
        (info.dataModeViolations || []).length === 0 &&
        (info.invalidFixtureRefs || []).length === 0 &&
        (info.liveAssets?.errors || []).length === 0 &&
        info.suiteSelection?.ok !== false,
    );
    state.liveVerifyCoverage = {
      ok: coverageOk,
      affectedSurfaces: [...(info.affectedSurfaces || [])],
      missingSurfaces: [...(cov.missingSurfaces || [])],
      exemptions: (info.surfaceExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
      missingSurfaceCases: [...(cov.missingSurfaceCases || [])],
      duplicateCaseIds: [...(info.duplicateCaseIds || [])],
      selectedSuites: [...(info.selectedSuites || [])],
      dataModeViolations: (info.dataModeViolations || []).map((v) => ({ ...v })),
      invalidFixtureRefs: [...(info.invalidFixtureRefs || [])],
      updatedAt: new Date().toISOString(),
    };
  } catch {
    // coverage refresh is best-effort
  }
}

function normalizeApplyArgs(cwdOrOpts, stateOrBundle, bundleOrCtx, maybeCtx) {
  const looksLikeState = (v) =>
    Boolean(v && typeof v === 'object' && (Array.isArray(v.completedSteps) || v.checkpoints || v.status));
  if (cwdOrOpts && typeof cwdOrOpts === 'object' && !Array.isArray(cwdOrOpts)) {
    const opts = cwdOrOpts;
    return {
      cwd: path.resolve(opts.cwd || process.cwd()),
      state: opts.state || null,
      bundle: opts.bundle || opts.merged || null,
      ctx: opts,
    };
  }
  const cwd = path.resolve(cwdOrOpts || process.cwd());
  if (looksLikeState(stateOrBundle)) {
    return {
      cwd,
      state: stateOrBundle,
      bundle: bundleOrCtx || maybeCtx || null,
      ctx: maybeCtx || {},
    };
  }
  if (looksLikeState(bundleOrCtx)) {
    return {
      cwd,
      state: bundleOrCtx,
      bundle: stateOrBundle || null,
      ctx: maybeCtx || {},
    };
  }
  if (bundleOrCtx && typeof bundleOrCtx === 'object' && looksLikeState(bundleOrCtx.state)) {
    return {
      cwd,
      state: bundleOrCtx.state,
      bundle: stateOrBundle || null,
      ctx: bundleOrCtx,
    };
  }
  return {
    cwd,
    state: bundleOrCtx?.state || maybeCtx?.state || null,
    bundle: stateOrBundle || null,
    ctx: bundleOrCtx && typeof bundleOrCtx === 'object' ? bundleOrCtx : maybeCtx || {},
  };
}

export function applyBtwToState(cwdOrOpts, stateOrBundle, bundleOrCtx, maybeCtx) {
  const { cwd, state, bundle, ctx } = normalizeApplyArgs(cwdOrOpts, stateOrBundle, bundleOrCtx, maybeCtx);
  if (!state || !bundle) {
    return { ok: false, applied: false, errors: ['applyBtwToState requires state and bundle'] };
  }
  const { config } = resolveStateAndConfig(cwd, { state, config: ctx.config });
  state.completedSteps = Array.isArray(state.completedSteps) ? state.completedSteps : [];
  state.steps = state.steps && typeof state.steps === 'object' ? state.steps : {};
  state.steeringCount = Number.isFinite(Number(state.steeringCount)) ? Math.max(0, Math.trunc(Number(state.steeringCount))) : 0;
  state.steeringHistory = Array.isArray(state.steeringHistory) ? state.steeringHistory : [];
  state.steeringNotes = Array.isArray(state.steeringNotes) ? state.steeringNotes : [];
  state.deltaCycle = Number.isFinite(Number(state.deltaCycle)) ? Math.max(0, Math.trunc(Number(state.deltaCycle))) : 0;
  const wasCompleted = ctx.wasCompleted === true || state.status === 'completed';
  const planPath = path.join(cwd, '.ai', 'plan.md');
  const prdPath = path.join(cwd, '.ai', 'prd.md');
  const aiDir = path.join(cwd, '.ai');
  const oldPlanText = readTextIfExists(planPath) || '';
  const oldCasesRelCheck = (() => {
    try {
      return inspectLiveVerificationPlan(oldPlanText, { cwd, config }).casesFileRelPath || null;
    } catch {
      return null;
    }
  })();
  const oldCasesText = oldCasesRelCheck ? readTextIfExists(path.resolve(cwd, oldCasesRelCheck)) : null;
  const planFromBundle = bundle.planText !== undefined ? bundle.planText : bundle.fileContents?.plan?.content ?? null;
  const prdFromBundle = bundle.prdText !== undefined ? bundle.prdText : bundle.fileContents?.prd?.content ?? null;
  const casesFromBundle = bundle.casesText !== undefined ? bundle.casesText : bundle.fileContents?.cases?.content ?? null;
  const newPlanBase = planFromBundle !== null && planFromBundle !== undefined ? planFromBundle : oldPlanText;
  const newCasesText = casesFromBundle !== null && casesFromBundle !== undefined ? casesFromBundle : oldCasesText;
  const ids = Array.isArray(bundle.mergedIds)
    ? bundle.mergedIds
    : Array.isArray(bundle.ids)
      ? bundle.ids
      : bundle.id
        ? [bundle.id]
        : [];
  const primaryId = bundle.primaryId || bundle.id || ids[ids.length - 1] || null;
  const steeringNotes = Array.isArray(bundle.steeringNotes)
    ? bundle.steeringNotes.map((note) => String(note || '').trim()).filter(Boolean)
    : [];
  const deltaText = typeof bundle.deltaText === 'string' ? bundle.deltaText : '';
  const originalChangeType = bundle.changeType || bundle.manifest?.changeType || 'note_only';
  const routing = computeBtwRoutingPlan({
    cwd,
    state,
    bundle: {
      ...bundle,
      changeType: originalChangeType,
      needRefine: Boolean(bundle.needRefine || bundle.manifest?.needRefine),
      rollbackTarget: bundle.rollbackTarget || bundle.manifest?.rollbackTarget || null,
    },
    config,
    justFinishedStep: ctx.justFinishedStep || null,
    oldPlanText,
    newPlanText: newPlanBase,
    oldCasesText,
    newCasesText,
    processedId: primaryId,
    wasCompleted,
  });
  if (routing.error) {
    return { ok: false, applied: false, errors: [routing.error], routing };
  }
  const effectiveAction = routing.action;
  const warnings = Array.isArray(bundle.warnings) ? [...bundle.warnings] : [];
  if (routing.warning) warnings.push(routing.warning);
  const seq = state.steeringCount + 1;
  const now = new Date().toISOString();
  const git = ctx.git !== undefined ? ctx.git : createGitGuard();
  const extraExcludes = buildBtwCheckpointExcludes(cwd, state, config);
  let steeringBaseCp = null;
  let degradedFromRollback = Boolean(routing.degradedFromRollback);
  let effectiveActionFinal = effectiveAction;
  let rolledBack = false;

  if (effectiveAction === 'rollback_and_redo') {
    const targetRef = routing.rollbackTargetInfo?.ref || null;
    if (
      targetRef &&
      git &&
      typeof git.rollbackWorkingTreeTo === 'function' &&
      git.isGitRepo?.(cwd) !== false
    ) {
      try {
        rolledBack = Boolean(git.rollbackWorkingTreeTo(cwd, targetRef, { extraExcludes }));
      } catch {
        rolledBack = false;
      }
    }
    if (!rolledBack) {
      effectiveActionFinal = 'delta_implement';
      degradedFromRollback = true;
      warnings.push(
        'rollback_and_redo could not roll back the working tree safely; degraded to delta_implement',
      );
    } else {
      steeringBaseCp = targetRef;
    }
  }

  const implementDoneBefore = state.completedSteps.includes('implement');
  if (effectiveActionFinal === 'delta_implement') {
    if (implementDoneBefore || routing.requestedChangeType === 'rollback_and_redo') {
      if (!steeringBaseCp) {
        if (git && typeof git.createCheckpoint === 'function' && git.isGitRepo?.(cwd) !== false) {
          try {
            steeringBaseCp = git.createCheckpoint(cwd, `checkpoint-steering-${seq} before ${routing.requestedChangeType}`, {
              extraExcludes,
            });
          } catch {
            steeringBaseCp = null;
          }
        }
      }
      if (!steeringBaseCp) {
        steeringBaseCp =
          state.checkpoints?.cp6 ||
          state.checkpoints?.cp5 ||
          state.checkpoints?.cp0 ||
          state.baseCommit ||
          null;
      }
      if (steeringBaseCp) {
        state.checkpoints = state.checkpoints && typeof state.checkpoints === 'object' ? state.checkpoints : {};
        state.checkpoints[`cp_steering_${seq}`] = steeringBaseCp;
      }
    }
  }

  // Extra notes: note_only notes may come from steeringNotes and/or delta.md (merged bundles
  // concatenate both), so keep delta content even when steeringNotes are also present.
  const notesForState = [...steeringNotes];
  if (effectiveActionFinal === 'note_only' && deltaText.trim()) {
    const deltaNote = deltaText.trim();
    if (!notesForState.includes(deltaNote)) notesForState.push(deltaNote);
  }

  const logSummary =
    typeof bundle.summary === 'string' && bundle.summary.trim()
      ? bundle.summary.trim().replace(/\s+/g, ' ')
      : routing.requestedChangeType;
  const logLineParts = [
    `[${now}]`,
    `seq=${seq}`,
    `ids=${ids.join(',') || primaryId || 'n/a'}`,
    `type=${routing.requestedChangeType}`,
    `action=${effectiveActionFinal}`,
    `summary=${logSummary}`,
    `cleared=${routing.completedSteps.join(',') || 'none'}`,
    ...(routing.forceVerifyOnSelfReview ? ['forceVerifyOnSelfReview=true'] : []),
    ...(routing.requireBtwRefine ? ['needRefine=true'] : []),
    ...(degradedFromRollback ? ['degraded=rollback_to_base_blocked'] : []),
  ];
  const logLines = [`- ${logLineParts.join(' ')}`];
  if (notesForState.length > 0 && effectiveActionFinal !== 'note_only') {
    logLines.push(`  - steeringNotes: ${notesForState.join(' | ').replace(/\s+/g, ' ')}`);
  }
  const appendedPlan = appendSteeringSectionToPlan(newPlanBase, {
    notes: effectiveActionFinal === 'note_only' ? notesForState : [],
    includeNotes: effectiveActionFinal === 'note_only',
    logLines,
    includeLog: true,
  });
  atomicWriteFileSync(planPath, appendedPlan.endsWith('\n') ? appendedPlan : `${appendedPlan}\n`);

  if (prdFromBundle !== null && prdFromBundle !== undefined) {
    atomicWriteFileSync(prdPath, prdFromBundle.endsWith('\n') ? prdFromBundle : `${prdFromBundle}\n`);
    try {
      const prdInfo = inspectPrdDocument(prdFromBundle);
      state.prdEnabled = config?.prd !== false && prdInfo.enabled;
    } catch {
      // leave state.prdEnabled unchanged on inspection failure
    }
  }

  let targetCasesRel = bundle.casesRelPath || bundle.manifest?.files?.casesRelPath || null;
  if (casesFromBundle !== null && casesFromBundle !== undefined) {
    if (!targetCasesRel) {
      try {
        targetCasesRel = inspectLiveVerificationPlan(appendedPlan, { cwd, config }).casesFileRelPath || null;
      } catch {
        targetCasesRel = null;
      }
    }
    if (targetCasesRel) {
      const normalizedRel = normalizeRepoRelPath(targetCasesRel);
      const abs = path.resolve(cwd, normalizedRel);
      const relToCwd = path.relative(cwd, abs);
      if (normalizedRel && relToCwd && !relToCwd.startsWith('..') && !path.isAbsolute(relToCwd)) {
        atomicWriteFileSync(abs, casesFromBundle.endsWith('\n') ? casesFromBundle : `${casesFromBundle}\n`);
        state.liveVerifyCasesFile = normalizedRel;
      }
    }
  }

  let deltaFile = null;
  if (effectiveActionFinal === 'delta_implement' || effectiveActionFinal === 'rollback_and_redo') {
    deltaFile = `.ai/btw-delta-${seq}.md`;
    const deltaBody = [
      `# Super-Orch Incremental Delta #${seq}`,
      '',
      `- **Change IDs**: ${ids.join(', ') || primaryId || 'n/a'}`,
      `- **Requested Type**: ${routing.requestedChangeType}`,
      `- **Action**: ${effectiveActionFinal}`,
      `- **Applied At**: ${now}`,
      `- **Summary**: ${logSummary}`,
      `- **Need Refine**: ${Boolean(routing.requireBtwRefine)}`,
      `- **Steering Base Checkpoint**: ${steeringBaseCp || 'n/a'}`,
      '',
      '## Delta Instructions',
      '',
      deltaText.trim() || '(see steering notes below)',
      '',
      ...(notesForState.length > 0
        ? ['## Steering Notes', '', ...notesForState.map((note) => `- ${note}`), '']
        : []),
      ...(routing.mergedAuditReview?.enabled
        ? [
            '## Merged Audit Review',
            '',
            `Read \`${routing.mergedAuditReview.targetRelative}\` and fix all still-valid B*/R* findings together with this delta.`,
            '',
          ]
        : []),
    ].join('\n');
    atomicWriteFileSync(path.join(aiDir, `btw-delta-${seq}.md`), deltaBody);
  }

  // A1 audit: snapshot merged review before old review files are cleared.
  let mergedAuditReviewPath = null;
  let mergedAuditReviewRound = null;
  let mergedAuditReviewBlockingCount = null;
  if (routing.mergedAuditReview?.enabled) {
    const sourceReview = path.join(cwd, routing.mergedAuditReview.sourceFile);
    if (fs.existsSync(sourceReview) && fs.statSync(sourceReview).isFile()) {
      const processedIdForReview = routing.mergedAuditReview.processedId || primaryId || 'merged';
      const targetDir = path.join(getBtwProcessedDir(cwd), processedIdForReview);
      fs.mkdirSync(targetDir, { recursive: true });
      const dest = path.join(targetDir, 'merged-review.md');
      fs.copyFileSync(sourceReview, dest);
      mergedAuditReviewPath = `.ai/btw/processed/${processedIdForReview}/merged-review.md`;
      mergedAuditReviewRound = routing.mergedAuditReview.round;
      mergedAuditReviewBlockingCount = routing.mergedAuditReview.blockingCount;
    }
  }

  // Apply completedSteps cleanup and resets for the chosen route.
  const clearedSet = new Set(routing.completedSteps);
  const patchTestsLiveReset =
    effectiveActionFinal === 'patch_tests' && (routing.casesChanged || routing.livePlanChanged);
  const patchTestsStage7Only =
    effectiveActionFinal === 'patch_tests' &&
    !clearedSet.has('implement') &&
    !clearedSet.has('self_review') &&
    !clearedSet.has('audit_1') &&
    (patchTestsLiveReset ||
      [...clearedSet].some((step) => DOWNSTREAM_FROM_LIVE_VERIFY.includes(step)));
  const preserveLiveFixTracking = Boolean(
    patchTestsStage7Only &&
      !wasCompleted &&
      !routing.liveVerifyDone &&
      (state.liveVerifyProgress?.liveFixMadeChanges === true ||
        state.steps?.audit_post_live?.verdict === 'RE_REVIEW'),
  );
  const patchTestsCompletedStage7Rerun = Boolean(patchTestsStage7Only && wasCompleted);
  const patchTestsRerunsSelfReview =
    effectiveActionFinal === 'patch_tests' &&
    clearedSet.has('self_review') &&
    !clearedSet.has('implement') &&
    implementDoneBefore;
  let patchTestsFreshCp = null;
  if (
    patchTestsRerunsSelfReview &&
    git &&
    typeof git.createCheckpoint === 'function' &&
    git.isGitRepo?.(cwd) !== false
  ) {
    try {
      patchTestsFreshCp = git.createCheckpoint(
        cwd,
        `checkpoint-steering-${seq} before patch_tests self_review`,
        { extraExcludes },
      );
    } catch {
      patchTestsFreshCp = null;
    }
  }
  let patchTestsPreLiveCp = null;
  if (
    patchTestsCompletedStage7Rerun &&
    git &&
    typeof git.createCheckpoint === 'function' &&
    git.isGitRepo?.(cwd) !== false
  ) {
    try {
      patchTestsPreLiveCp = git.createCheckpoint(
        cwd,
        `checkpoint-steering-${seq} before patch_tests live_verify`,
        { extraExcludes },
      );
    } catch {
      patchTestsPreLiveCp = null;
    }
  }
  for (const stepName of clearedSet) {
    const idx = state.completedSteps.indexOf(stepName);
    if (idx >= 0) state.completedSteps.splice(idx, 1);
    if (state.steps) delete state.steps[stepName];
  }
  const clearCheckpointKeys = (keys) => {
    if (!state.checkpoints || typeof state.checkpoints !== 'object') return;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(state.checkpoints, key)) {
        state.checkpoints[key] = null;
      }
    }
  };
  if (effectiveActionFinal === 'delta_implement' || effectiveActionFinal === 'rollback_and_redo') {
    clearCheckpointKeys(['cp0', 'cp1', 'cp2', 'cp3', 'cp4', 'cp5', 'cp6']);
  } else if (effectiveActionFinal === 'patch_tests') {
    if (clearedSet.has('self_review')) {
      clearCheckpointKeys(['cp1', 'cp2', 'cp3', 'cp4', 'cp5', 'cp6']);
    } else if (
      !preserveLiveFixTracking &&
      (patchTestsLiveReset ||
        [...clearedSet].some((step) => DOWNSTREAM_FROM_LIVE_VERIFY.includes(step)))
    ) {
      clearCheckpointKeys(['cp5', 'cp6']);
    }
  }
  if (patchTestsFreshCp) {
    state.checkpoints = state.checkpoints && typeof state.checkpoints === 'object' ? state.checkpoints : {};
    state.checkpoints[`cp_steering_${seq}`] = patchTestsFreshCp;
    state.checkpoints.cp0 = patchTestsFreshCp;
  }
  if (clearedSet.has('archive')) state.archiveDir = null;
  const auditAffected =
    effectiveActionFinal === 'delta_implement' ||
    effectiveActionFinal === 'rollback_and_redo' ||
    ['self_review', 'audit_1', 'fix_1', 'audit_2', 'fix_2', 'audit_3', 'fix_3'].some((step) =>
      clearedSet.has(step),
    );
  const liveAffected =
    effectiveActionFinal === 'delta_implement' ||
    effectiveActionFinal === 'rollback_and_redo' ||
    clearedSet.has('self_review') ||
    patchTestsLiveReset ||
    [...clearedSet].some((step) => DOWNSTREAM_FROM_LIVE_VERIFY.includes(step));
  if (liveAffected && state.steps) {
    for (const stepName of ['live_verify', 'live_fix', 'live_triage', 'audit_post_live', 'fix_post_live', 'live_promote']) {
      if (!clearedSet.has(stepName)) delete state.steps[stepName];
    }
  }
  if (auditAffected) resetAuditState(state);
  if (liveAffected) {
    resetLiveVerifyProgressState(state, { preserveLiveFixTracking });
    if (patchTestsCompletedStage7Rerun && patchTestsPreLiveCp) {
      state.checkpoints = state.checkpoints && typeof state.checkpoints === 'object' ? state.checkpoints : {};
      state.checkpoints[`cp_steering_${seq}`] = patchTestsPreLiveCp;
      state.liveVerifyProgress.preLiveCp = patchTestsPreLiveCp;
    }
  }
  if (clearedSet.has('live_promote') || (liveAffected && !preserveLiveFixTracking)) {
    state.livePromoteSummary = null;
  }
  if (
    effectiveActionFinal === 'delta_implement' ||
    effectiveActionFinal === 'rollback_and_redo' ||
    clearedSet.has('implement')
  ) {
    state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
    state.sessions.coderImpl = null;
  }
  deleteOldReviewArtifacts(
    aiDir,
    clearedSet,
    effectiveActionFinal === 'delta_implement' || effectiveActionFinal === 'rollback_and_redo',
    liveAffected,
  );
  if (wasCompleted) {
    state.deltaCycle += 1;
    if (clearedSet.size > 0) {
      state.status = 'running';
      state.archiveDir = null;
    }
  } else if (clearedSet.size > 0 && state.status === 'completed') {
    state.status = 'running';
  }

  if (notesForState.length > 0) {
    for (const note of notesForState) {
      if (!state.steeringNotes.includes(note)) state.steeringNotes.push(note);
    }
  }

  // Active steering metadata used by prompt injection / incremental implement / self_review.
  const activeSteering = {
    seq,
    id: primaryId,
    ids: [...ids],
    requestedChangeType: routing.requestedChangeType,
    changeType: effectiveActionFinal,
    action: effectiveActionFinal,
    summary: logSummary,
    needRefine: Boolean(routing.requireBtwRefine),
    forceVerifyOnSelfReview: Boolean(routing.forceVerifyOnSelfReview),
    deltaFile,
    steeringBaseCp,
    mergedAuditReview: mergedAuditReviewPath,
    ...(mergedAuditReviewRound ? { mergedAuditReviewRound } : {}),
    ...(mergedAuditReviewBlockingCount !== null ? { mergedAuditReviewBlockingCount } : {}),
    incrementalImplement:
      effectiveActionFinal === 'rollback_and_redo' ||
      (effectiveActionFinal === 'delta_implement' &&
        (implementDoneBefore || routing.requestedChangeType === 'rollback_and_redo')),
    verifyCommandsChanged: Boolean(routing.verifyCommandsChanged),
    clearInputGate: Boolean(routing.clearInputGate),
    degradedFromRollback,
    ...(routing.warning ? { warning: routing.warning } : {}),
    appliedAt: now,
    justFinishedStep: ctx.justFinishedStep || null,
    nextPlannedStep: ctx.nextPlannedStep || null,
  };
  if (effectiveActionFinal === 'note_only') {
    // Keep any existing active steering; note_only only appends notes/log.
  } else if (effectiveActionFinal === 'patch_tests') {
    const previousActive =
      state.activeSteering && typeof state.activeSteering === 'object' ? state.activeSteering : {};
    // A patch_tests bundle may arrive after a delta was absorbed but before its incremental
    // implement ran; keep the pending delta baseline/delta file instead of clobbering it.
    const preservePendingIncremental = Boolean(
      !implementDoneBefore && previousActive.incrementalImplement && previousActive.deltaFile,
    );
    const preservedFields = preservePendingIncremental
      ? {
          deltaFile: previousActive.deltaFile,
          steeringBaseCp: previousActive.steeringBaseCp,
          needRefine: Boolean(previousActive.needRefine || activeSteering.needRefine),
          mergedAuditReview: activeSteering.mergedAuditReview || previousActive.mergedAuditReview || null,
          incrementalImplement: true,
          ...(previousActive.mergedAuditReviewRound
            ? { mergedAuditReviewRound: previousActive.mergedAuditReviewRound }
            : {}),
          ...(previousActive.mergedAuditReviewBlockingCount !== undefined
            ? { mergedAuditReviewBlockingCount: previousActive.mergedAuditReviewBlockingCount }
            : {}),
        }
      : {
          deltaFile: activeSteering.deltaFile,
          steeringBaseCp: activeSteering.steeringBaseCp,
          needRefine: Boolean(activeSteering.needRefine),
          mergedAuditReview: activeSteering.mergedAuditReview,
          incrementalImplement: Boolean(activeSteering.incrementalImplement),
        };
    state.activeSteering = {
      ...previousActive,
      ...activeSteering,
      ...preservedFields,
      forceVerifyOnSelfReview: Boolean(
        routing.forceVerifyOnSelfReview ||
          (preservePendingIncremental && previousActive.forceVerifyOnSelfReview),
      ),
    };
    if (!preservePendingIncremental) {
      delete state.activeSteering.mergedAuditReviewRound;
      delete state.activeSteering.mergedAuditReviewBlockingCount;
    }
  } else {
    state.activeSteering = activeSteering;
  }

  state.steeringCount = seq;
  const historyEntry = {
    seq,
    at: now,
    appliedAt: now,
    id: primaryId,
    ids: [...ids],
    changeType: routing.requestedChangeType,
    requestedChangeType: routing.requestedChangeType,
    effectiveChangeType: effectiveActionFinal,
    action: effectiveActionFinal,
    summary: logSummary,
    steeringNotes: [...notesForState],
    clearedSteps: [...routing.completedSteps],
    completedSteps: [...routing.completedSteps],
    forceVerifyOnSelfReview: Boolean(routing.forceVerifyOnSelfReview),
    needRefine: Boolean(routing.requireBtwRefine),
    steeringBaseCp,
    deltaFile,
    mergedAuditReview: mergedAuditReviewPath,
    degradedFromRollback,
    ...(routing.warning ? { warning: routing.warning } : {}),
    warnings: [...warnings],
    justFinishedStep: ctx.justFinishedStep || null,
    nextPlannedStep: ctx.nextPlannedStep || null,
  };
  state.steeringHistory.push(historyEntry);
  refreshBtwLiveCoverageState(cwd, state, config);
  const restart = Boolean(
    routing.restart ||
      clearedSet.size > 0 ||
      effectiveActionFinal === 'delta_implement' ||
      patchTestsLiveReset,
  );

  return {
    ok: true,
    applied: true,
    action: effectiveActionFinal,
    effectiveAction: effectiveActionFinal,
    requestedChangeType: routing.requestedChangeType,
    changeType: effectiveActionFinal,
    seq,
    id: primaryId,
    ids: [...ids],
    summary: logSummary,
    clearedSteps: [...routing.completedSteps],
    clearedCompletedSteps: [...routing.completedSteps],
    forceVerifyOnSelfReview: Boolean(routing.forceVerifyOnSelfReview),
    needRefine: Boolean(routing.requireBtwRefine),
    requireBtwRefine: Boolean(routing.requireBtwRefine),
    clearInputGate: Boolean(routing.clearInputGate),
    mergedAuditReview: mergedAuditReviewPath,
    steeringBaseCp,
    deltaFile,
    incrementalImplement: activeSteering.incrementalImplement,
    degradedFromRollback,
    warnings,
    restart,
    routing,
    state,
  };
}
