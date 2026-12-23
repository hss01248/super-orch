import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateLiveCoverage,
  inspectLiveVerificationPlan,
} from '../live-verify.mjs';
import {
  readTextIfExists,
} from './shared.mjs';
import {
  getRuntimePath,
  isInsideRuntimeDir,
  resolveDefaultLiveTestsDirRel,
} from '../paths.mjs';

export function buildBtwCheckpointExcludes(cwd, state, config) {
  const excludes = [];
  try {
    const liveTestsDir = config?.liveTestsDir || resolveDefaultLiveTestsDirRel(cwd);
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
    const planText = readTextIfExists(getRuntimePath(cwd, 'plan.md')) || '';
    const info = inspectLiveVerificationPlan(planText, { cwd, config });
    if (info.casesFileRelPath && !isInsideRuntimeDir(info.casesFileRelPath)) {
      addRelIfInside(info.casesFileRelPath);
    }
  } catch {
    // ignore
  }
  return [...new Set(excludes)];
}

export function resetAuditState(state) {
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

export function resetLiveVerifyProgressState(state, { preserveLiveFixTracking = false } = {}) {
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

export function deleteOldReviewArtifacts(aiDir, clearedSet, resetAll = false, resetLiveArtifacts = false) {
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

export function refreshBtwLiveCoverageState(cwd, state, config) {
  try {
    const planText = readTextIfExists(getRuntimePath(cwd, 'plan.md')) || '';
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

export function normalizeApplyArgs(cwdOrOpts, stateOrBundle, bundleOrCtx, maybeCtx) {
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

