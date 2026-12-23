import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from '../paths.mjs';
import {
  addCount,
  addUsage,
  zeroUsage,
} from './format.mjs';
import {
  computeLiveVerifyMetrics,
  computeRunStats,
  summarizeLivePromoteState,
} from './compute-run.mjs';

export function computeReviewMetrics(state = {}) {
  const rounds = Array.isArray(state.auditRounds) && state.auditRounds.length > 0
    ? state.auditRounds
    : [];
  const audit1 = state.steps?.audit_1;
  const audit2 = state.steps?.audit_2;
  const audit3 = state.steps?.audit_3;
  const fallbackRounds = [];
  if (rounds.length === 0) {
    if (audit1 && !audit1.skipped) {
      fallbackRounds.push({
        round: 1,
        verdict: audit1.verdict || state.audit1Verdict || null,
        blockingCount: Number(audit1.blockingCount ?? state.audit1BlockingCount ?? 0),
        actionItemsCount: Number(audit1.actionItemsCount || 0),
      });
    }
    if (audit2 && !audit2.skipped) {
      fallbackRounds.push({
        round: 2,
        verdict: audit2.verdict || state.audit2Verdict || null,
        blockingCount: Number(audit2.blockingCount || 0),
        actionItemsCount: Number(audit2.actionItemsCount || 0),
      });
    }
    if (audit3 && !audit3.skipped) {
      fallbackRounds.push({
        round: 3,
        verdict: audit3.verdict || null,
        blockingCount: Number(audit3.blockingCount || 0),
        actionItemsCount: Number(audit3.actionItemsCount || 0),
      });
    }
  }
  const effectiveRounds = rounds.length > 0 ? rounds : fallbackRounds;
  const firstRound = effectiveRounds[0] || null;
  const lastRound = effectiveRounds.at(-1) || null;
  const rm = state.reviewMetrics || {};

  let protectedAiRestoredCount = Number(rm.protectedAiRestoredCount || 0);
  if (protectedAiRestoredCount === 0 && state.steps) {
    for (const info of Object.values(state.steps)) {
      if (Array.isArray(info?.protectedAiRestored)) {
        protectedAiRestoredCount += info.protectedAiRestored.length;
      }
    }
  }

  return {
    auditRoundsRun: effectiveRounds.length,
    audit1Verdict: firstRound?.verdict || state.audit1Verdict || null,
    audit1BlockingCount: Number(firstRound?.blockingCount ?? state.audit1BlockingCount ?? 0),
    finalAuditVerdict: lastRound?.verdict || state.finalAuditVerdict || state.audit2Verdict || state.audit1Verdict || null,
    finalAuditBlockingCount: Number(lastRound?.blockingCount ?? state.finalAuditBlockingCount ?? 0),
    unresolved: Boolean(state.reviewUnresolvedWarning),
    selfReviewChangedFiles:
      typeof rm.selfReviewChangedFiles === 'boolean' ? rm.selfReviewChangedFiles : null,
    selfReviewVerifySkipped: Boolean(rm.selfReviewVerifySkipped || state.steps?.self_review?.verifySkipped),
    diffTruncatedCount: Number(rm.diffTruncatedCount || 0),
    sourceGuardTriggered: Number(rm.sourceGuardTriggered || 0),
    protectedAiRestoredCount,
  };
}

export function collectArchiveStats(cwd) {
  const archiveRoot = getRuntimePath(cwd, 'archive');
  const runs = [];
  let dirs = [];
  if (fs.existsSync(archiveRoot)) {
    try {
      dirs = fs
        .readdirSync(archiveRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      dirs = [];
    }
  }

  for (const name of dirs) {
    const statePath = path.join(archiveRoot, name, 'state.json');
    if (!fs.existsSync(statePath)) continue;
    try {
      const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
      const state = JSON.parse(raw);
      const stats = computeRunStats(state);
      const reviewMetrics = computeReviewMetrics(state);
      let liveVerifyMetrics = computeLiveVerifyMetrics(state);
      if (state.liveVerifyMetrics && typeof state.liveVerifyMetrics === 'object') {
        liveVerifyMetrics = {
          ...liveVerifyMetrics,
          ...state.liveVerifyMetrics,
          usage: state.liveVerifyMetrics.usage || liveVerifyMetrics.usage,
        };
      }
      runs.push({
        name,
        status: state.status || 'unknown',
        startedAt: state.startedAt || null,
        finishedAt: state.finishedAt || null,
        stats,
        reviewMetrics,
        liveVerifyMetrics,
        livePromoteSummary: state.livePromoteSummary || null,
      });
    } catch {
      // Skip malformed archive entries
    }
  }

  const modelMap = new Map();
  let totalCallCount = 0;
  const totalCounts = { requestCount: null, toolCount: null };
  let totalDurationSec = 0;
  let verifyCallCount = 0;
  let verifyDurationSec = 0;
  const totalUsage = zeroUsage();

  let auditedRuns = 0;
  let audit1Approved = 0;
  let multiRoundRuns = 0;
  let multiRoundStartBlocking = 0;
  let multiRoundEndBlocking = 0;
  let selfReviewMeasured = 0;
  let selfReviewChanged = 0;
  let sourceGuardTotal = 0;
  let protectedAiRestoredTotal = 0;
  let diffTruncatedTotal = 0;
  const liveVerifySummary = {
    measuredRuns: 0,
    skippedRuns: 0,
    executedRuns: 0,
    passedRuns: 0,
    failedRuns: 0,
    envBlockedRuns: 0,
    totalAttempts: 0,
    totalFixRounds: 0,
    totalTriageCount: 0,
    totalInputGatePauses: 0,
    totalLiveVerifyWaits: 0,
    postLiveAuditRuns: 0,
    postLiveAuditApproved: 0,
    fixPostLiveRuns: 0,
    fallbackRuns: 0,
    totalPassedCases: 0,
    totalFailedCases: 0,
    totalPendingCases: 0,
    callCount: 0,
    requestCount: null,
    toolCount: null,
    durationSec: 0,
    usage: zeroUsage(),
    promotionRuns: 0,
    promotedCases: 0,
    promotedCoreAdditions: 0,
    promotedFixtures: 0,
    promotedSkippedSecrets: 0,
  };

  for (const run of runs) {
    for (const row of run.stats.modelRows) {
      const key = row.isVerify ? '__local_verify__' : row.modelKey;
      if (!modelMap.has(key)) {
        modelMap.set(key, {
          modelKey: key,
          shortModel: row.shortModel,
          isVerify: Boolean(row.isVerify),
          callCount: 0,
          requestCount: null,
          toolCount: null,
          durationSec: 0,
          usage: zeroUsage(),
        });
      }
      const agg = modelMap.get(key);
      agg.callCount += row.callCount;
      agg.durationSec += row.durationSec;
      if (!row.isVerify) {
        addCount(agg, 'requestCount', row.requestCount);
        addCount(agg, 'toolCount', row.toolCount);
        addUsage(agg.usage, row.usage);
      }
    }
    totalCallCount += run.stats.totals.callCount;
    addCount(totalCounts, 'requestCount', run.stats.totals.requestCount);
    addCount(totalCounts, 'toolCount', run.stats.totals.toolCount);
    totalDurationSec += run.stats.totals.durationSec;
    addUsage(totalUsage, run.stats.totals.usage);
    verifyCallCount += run.stats.verify.callCount;
    verifyDurationSec += run.stats.verify.durationSec;

    const rm = run.reviewMetrics;
    if (rm && rm.auditRoundsRun > 0) {
      auditedRuns += 1;
      if (rm.audit1Verdict === 'APPROVE') audit1Approved += 1;
      if (rm.auditRoundsRun >= 2) {
        multiRoundRuns += 1;
        multiRoundStartBlocking += rm.audit1BlockingCount;
        multiRoundEndBlocking += rm.finalAuditBlockingCount;
      }
    }
    if (rm && typeof rm.selfReviewChangedFiles === 'boolean') {
      selfReviewMeasured += 1;
      if (rm.selfReviewChangedFiles) selfReviewChanged += 1;
    }
    if (rm) {
      sourceGuardTotal += rm.sourceGuardTriggered;
      protectedAiRestoredTotal += rm.protectedAiRestoredCount;
      diffTruncatedTotal += rm.diffTruncatedCount;
    }

    const lvm = run.liveVerifyMetrics || {};
    const lvStatus = lvm.status || null;
    const lvCallCount = Number(lvm.callCount || 0);
    const lvAttempts = Number(lvm.attemptCount ?? lvm.attempts ?? 0) || 0;
    const hasStage7 = Boolean(lvStatus || lvCallCount > 0 || lvAttempts > 0);
    if (hasStage7) {
      liveVerifySummary.measuredRuns += 1;
      if (lvStatus === 'skipped' || lvm.skipped === true) {
        liveVerifySummary.skippedRuns += 1;
      } else {
        liveVerifySummary.executedRuns += 1;
        if (lvStatus === 'passed') liveVerifySummary.passedRuns += 1;
        else if (lvStatus === 'failed') liveVerifySummary.failedRuns += 1;
        else if (lvStatus === 'env_blocked') liveVerifySummary.envBlockedRuns += 1;
      }
      liveVerifySummary.totalAttempts += lvAttempts;
      liveVerifySummary.totalFixRounds += Number(
        lvm.totalFixRoundsRun ?? lvm.fixRoundsRun ?? 0,
      ) || 0;
      liveVerifySummary.totalTriageCount += Number(lvm.triageCount || 0) || 0;
      liveVerifySummary.totalInputGatePauses += Number(lvm.inputGatePauseCount || 0) || 0;
      liveVerifySummary.totalLiveVerifyWaits += Number(lvm.liveVerifyWaitCount || 0) || 0;
      if (lvm.postLiveAuditRan) {
        liveVerifySummary.postLiveAuditRuns += 1;
        if (String(lvm.postLiveAuditVerdict || '').toUpperCase() === 'APPROVE') {
          liveVerifySummary.postLiveAuditApproved += 1;
        }
      }
      if (lvm.fixPostLiveRan) liveVerifySummary.fixPostLiveRuns += 1;
      if (lvm.fallbackToDeskdive) liveVerifySummary.fallbackRuns += 1;
      liveVerifySummary.totalPassedCases += Number(
        lvm.passedCaseCount ?? lvm.passedCount ?? 0,
      ) || 0;
      liveVerifySummary.totalFailedCases += Number(
        lvm.failedCaseCount ?? lvm.failedCount ?? 0,
      ) || 0;
      liveVerifySummary.totalPendingCases += Number(
        lvm.pendingCaseCount ?? lvm.pendingCount ?? 0,
      ) || 0;
      liveVerifySummary.callCount += lvCallCount;
      addCount(liveVerifySummary, 'requestCount', lvm.requestCount);
      addCount(liveVerifySummary, 'toolCount', lvm.toolCount);
      liveVerifySummary.durationSec += Number(lvm.durationSec || 0) || 0;
      addUsage(liveVerifySummary.usage, lvm.usage || zeroUsage());
    }
    const promote = summarizeLivePromoteState({ livePromoteSummary: run.livePromoteSummary });
    if (promote.ran) {
      liveVerifySummary.promotionRuns += 1;
      liveVerifySummary.promotedCases += promote.promotedCases;
      liveVerifySummary.promotedCoreAdditions += promote.coreAdditions;
      liveVerifySummary.promotedFixtures += promote.promotedFixtures;
      liveVerifySummary.promotedSkippedSecrets += promote.skippedSecrets;
    }
  }

  const modelRows = [...modelMap.values()].sort(
    (a, b) => b.durationSec - a.durationSec || a.shortModel.localeCompare(b.shortModel),
  );
  const shareBase = totalDurationSec > 0 ? totalDurationSec : 1;
  for (const row of modelRows) {
    row.share = totalDurationSec > 0 ? row.durationSec / shareBase : 0;
    if (row.isVerify) row.usage = null;
  }

  return {
    runs,
    modelRows,
    verify: { callCount: verifyCallCount, durationSec: verifyDurationSec },
    reviewSummary: {
      auditedRuns,
      audit1Approved,
      audit1ApproveRate: auditedRuns > 0 ? audit1Approved / auditedRuns : null,
      multiRoundRuns,
      multiRoundStartBlocking,
      multiRoundEndBlocking,
      blockingReductionRate:
        multiRoundStartBlocking > 0
          ? (multiRoundStartBlocking - multiRoundEndBlocking) / multiRoundStartBlocking
          : null,
      selfReviewMeasured,
      selfReviewChanged,
      selfReviewEffectiveRate: selfReviewMeasured > 0 ? selfReviewChanged / selfReviewMeasured : null,
      sourceGuardTotal,
      protectedAiRestoredTotal,
      diffTruncatedTotal,
    },
    liveVerifySummary,
    liveVerify: liveVerifySummary,
    totals: {
      runCount: runs.length,
      callCount: totalCallCount,
      requestCount: totalCounts.requestCount,
      toolCount: totalCounts.toolCount,
      durationSec: totalDurationSec,
      usage: totalUsage,
    },
  };
}


