import fs from 'node:fs';
import path from 'node:path';
import { LIVE_VERIFY_STEP_NAMES } from '../live-verify.mjs';
import {
  addCount,
  addUsage,
  formatDuration,
  formatTokens,
  normalizeCount,
  normalizeUsage,
  shortModelName,
  zeroUsage,
} from './format.mjs';

export function normalizeCallRecord(call, index) {
  const runner = call.runner || 'unknown';
  const kind = call.kind || (runner === 'verify' ? 'verify' : 'model');
  const usage = kind === 'verify' ? zeroUsage() : normalizeUsage(call.usage);
  const requestCount = kind === 'verify' ? null : normalizeCount(call.requestCount);
  const toolCount = kind === 'verify' ? null : normalizeCount(call.toolCount);
  return {
    index,
    step: call.step || call.stage || 'unknown',
    stage: call.stage || call.step || 'unknown',
    runner,
    model: call.model || (kind === 'verify' ? 'local-verify' : 'unknown'),
    kind,
    attempt: Number(call.attempt || 0),
    durationSec: Math.max(0, Number(call.durationSec || 0)),
    ok: call.ok !== false,
    usage,
    requestCount,
    toolCount,
    finishedAt: call.finishedAt || null,
  };
}

export function legacyStepsToCalls(state = {}) {
  const calls = [];
  for (const [step, info] of Object.entries(state.steps || {})) {
    if (!info || info.skipped || info.fallback) continue;
    if (info.runner !== 'agy' && info.runner !== 'opencode') continue;
    const model =
      info.model ||
      (info.runner === 'agy'
        ? state.config?.neoModel || 'gemini-4-neon-high'
        : state.config?.coderModel || 'opencode-go/deepseek-v4.1-flash');
    calls.push({
      step,
      stage: step,
      runner: info.runner,
      model,
      kind: 'model',
      attempt: 0,
      durationSec: Math.max(0, Number(info.durationSec || 0)),
      ok: true,
      usage: normalizeUsage(info.usage),
      requestCount: normalizeCount(info.requestCount),
      toolCount: normalizeCount(info.toolCount),
      finishedAt: info.finishedAt || null,
    });
  }
  return calls;
}

/**
 * Append one call record to the run-wide ledger `state.calls[]`.
 * If resuming a pre-ledger state, legacy `state.steps` entries are migrated first
 * so historical usage is never lost or double-counted.
 */
export function appendCall(state, call = {}) {
  if (!Array.isArray(state.calls)) {
    state.calls = legacyStepsToCalls(state);
  }
  const kind = call.kind || (call.runner === 'verify' ? 'verify' : 'model');
  const record = {
    step: call.step || call.stage || 'unknown',
    stage: call.stage || call.step || 'unknown',
    runner: call.runner || 'unknown',
    model: call.model || (kind === 'verify' ? 'local-verify' : 'unknown'),
    kind,
    attempt: Number(call.attempt || 0),
    durationSec: Math.max(0, Number(call.durationSec || 0)),
    ok: call.ok !== false,
    usage: kind === 'verify' ? zeroUsage() : normalizeUsage(call.usage),
    requestCount: kind === 'verify' ? null : normalizeCount(call.requestCount),
    toolCount: kind === 'verify' ? null : normalizeCount(call.toolCount),
    finishedAt: call.finishedAt || new Date().toISOString(),
  };
  if (call.error) record.error = String(call.error).slice(0, 300);
  state.calls.push(record);
  return record;
}

export function summarizeLivePromoteState(state = {}) {
  const s =
    state && state.livePromoteSummary && typeof state.livePromoteSummary === 'object'
      ? state.livePromoteSummary
      : null;
  if (!s) {
    return {
      hasSummary: false,
      skipped: false,
      ran: false,
      promotedCases: 0,
      coreAdditions: 0,
      promotedFixtures: 0,
      routedLocalFixtures: 0,
      routedExternalFixtures: 0,
      dedupedFixtures: 0,
      skippedSecrets: 0,
      skippedDuplicates: 0,
      warnings: 0,
    };
  }
  const len = (v) => (Array.isArray(v) ? v.length : 0);
  return {
    hasSummary: true,
    skipped: Boolean(s.skipped),
    ran: !s.skipped,
    reason: s.reason || null,
    promotedCases: len(s.promotedCases),
    coreAdditions: len(s.coreAdditions),
    promotedFixtures: len(s.promotedFixtures),
    routedLocalFixtures: len(s.routedLocalFixtures),
    routedExternalFixtures: len(s.routedExternalFixtures),
    dedupedFixtures: len(s.dedupedFixtures),
    skippedSecrets: len(s.skippedSecrets),
    skippedDuplicates: len(s.skippedDuplicates),
    warnings: len(s.warnings),
  };
}

export function computeLivePromoteMetrics(state = {}) {
  return summarizeLivePromoteState(state);
}

export function computeRunStats(state = {}) {
  const rawCalls = Array.isArray(state.calls) ? state.calls : legacyStepsToCalls(state);
  const calls = rawCalls.map((call, idx) => normalizeCallRecord(call, idx));
  const modelCalls = calls.filter((c) => c.kind !== 'verify');
  const verifyCalls = calls.filter((c) => c.kind === 'verify');

  const stepMap = new Map();
  for (const call of modelCalls) {
    if (!stepMap.has(call.step)) {
      stepMap.set(call.step, {
        step: call.step,
        models: [],
        modelSet: new Set(),
        stages: [],
        callCount: 0,
        requestCount: null,
        toolCount: null,
        durationSec: 0,
        usage: zeroUsage(),
      });
    }
    const group = stepMap.get(call.step);
    group.callCount += 1;
    addCount(group, 'requestCount', call.requestCount);
    addCount(group, 'toolCount', call.toolCount);
    group.durationSec += call.durationSec;
    addUsage(group.usage, call.usage);
    if (!group.modelSet.has(call.model)) {
      group.modelSet.add(call.model);
      group.models.push(shortModelName(call.model));
    }
    if (call.stage && !group.stages.includes(call.stage)) {
      group.stages.push(call.stage);
    }
  }
  const stepRows = [...stepMap.values()].map(({ modelSet, ...rest }) => rest);

  const modelMap = new Map();
  for (const call of modelCalls) {
    if (!modelMap.has(call.model)) {
      modelMap.set(call.model, {
        modelKey: call.model,
        model: call.model,
        shortModel: shortModelName(call.model),
        isVerify: false,
        callCount: 0,
        requestCount: null,
        toolCount: null,
        durationSec: 0,
        usage: zeroUsage(),
      });
    }
    const group = modelMap.get(call.model);
    group.callCount += 1;
    addCount(group, 'requestCount', call.requestCount);
    addCount(group, 'toolCount', call.toolCount);
    group.durationSec += call.durationSec;
    addUsage(group.usage, call.usage);
  }

  const totalsUsage = zeroUsage();
  const totalCounts = { requestCount: null, toolCount: null };
  let totalDurationSec = 0;
  for (const call of calls) {
    totalDurationSec += call.durationSec;
    if (call.kind !== 'verify') {
      addUsage(totalsUsage, call.usage);
      addCount(totalCounts, 'requestCount', call.requestCount);
      addCount(totalCounts, 'toolCount', call.toolCount);
    }
  }

  const verifyDurationSec = verifyCalls.reduce((sum, c) => sum + c.durationSec, 0);
  const verifySummary = {
    callCount: verifyCalls.length,
    durationSec: verifyDurationSec,
  };

  const liveVerifySteps = new Set(LIVE_VERIFY_STEP_NAMES);
  const liveVerify = {
    callCount: 0,
    modelCallCount: 0,
    verifyCallCount: 0,
    requestCount: null,
    toolCount: null,
    durationSec: 0,
    usage: zeroUsage(),
  };
  for (const call of calls) {
    if (!liveVerifySteps.has(call.step)) continue;
    liveVerify.callCount += 1;
    liveVerify.durationSec += call.durationSec;
    if (call.kind === 'verify') {
      liveVerify.verifyCallCount += 1;
    } else {
      liveVerify.modelCallCount += 1;
      addCount(liveVerify, 'requestCount', call.requestCount);
      addCount(liveVerify, 'toolCount', call.toolCount);
      addUsage(liveVerify.usage, call.usage);
    }
  }
  liveVerify.input_tokens = liveVerify.usage.input_tokens;
  liveVerify.output_tokens = liveVerify.usage.output_tokens;
  liveVerify.thinking_tokens = liveVerify.usage.thinking_tokens;
  liveVerify.cache_read_tokens = liveVerify.usage.cache_read_tokens;
  liveVerify.total_tokens = liveVerify.usage.total_tokens;

  const modelRows = [...modelMap.values()].sort(
    (a, b) => b.durationSec - a.durationSec || a.shortModel.localeCompare(b.shortModel),
  );
  if (verifyCalls.length > 0) {
    modelRows.push({
      modelKey: '__local_verify__',
      model: 'local-verify',
      shortModel: '(本地校验)',
      isVerify: true,
      callCount: verifyCalls.length,
      requestCount: null,
      toolCount: null,
      durationSec: verifyDurationSec,
      usage: null,
    });
  }
  const shareBase = totalDurationSec > 0 ? totalDurationSec : 1;
  for (const row of modelRows) {
    row.share = totalDurationSec > 0 ? row.durationSec / shareBase : 0;
  }

  let wallTimeSec = 0;
  if (state.startedAt) {
    const start = new Date(state.startedAt).getTime();
    const endSource = state.finishedAt || state.updatedAt || new Date().toISOString();
    const end = new Date(endSource).getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      wallTimeSec = (end - start) / 1000;
    }
  }

  return {
    calls,
    modelCalls,
    verifyCalls,
    stepRows,
    modelRows,
    verify: verifySummary,
    liveVerify,
    livePromote: summarizeLivePromoteState(state),
    livePromoteSummary: summarizeLivePromoteState(state),
    totals: {
      callCount: calls.length,
      modelCallCount: modelCalls.length,
      requestCount: totalCounts.requestCount,
      toolCount: totalCounts.toolCount,
      durationSec: totalDurationSec,
      usage: totalsUsage,
    },
    wallTimeSec,
    status: state.status || null,
  };
}

export function formatCallSummary(call) {
  const usage = normalizeUsage(call.usage);
  const model = shortModelName(call.model);
  const counts = [];
  if (normalizeCount(call.requestCount) !== null) counts.push(`req ${normalizeCount(call.requestCount)}`);
  if (normalizeCount(call.toolCount) !== null) counts.push(`tool ${normalizeCount(call.toolCount)}`);
  const countsPart = counts.length > 0 ? ` | ${counts.join(' · ')}` : '';
  return `[${call.stage || call.step}] ${formatDuration(call.durationSec)} | ${model}${countsPart} | in ${formatTokens(usage.input_tokens)} (cache ${formatTokens(usage.cache_read_tokens)}) · out ${formatTokens(usage.output_tokens)} (think ${formatTokens(usage.thinking_tokens)})`;
}

/**
 * Deterministically derive Stage 7 Live Verify efficiency metrics from
 * `state.calls`, `state.liveVerifyProgress`, `state.liveVerifyStatus`, and `state.steps`.
 */

export function computeLiveVerifyMetrics(state = {}) {
  const safeState = state && typeof state === 'object' ? state : {};
  const stats = computeRunStats(safeState);
  const lv = stats.liveVerify || {
    callCount: 0,
    modelCallCount: 0,
    verifyCallCount: 0,
    durationSec: 0,
    usage: zeroUsage(),
  };
  const rawProgress =
    safeState.liveVerifyProgress && typeof safeState.liveVerifyProgress === 'object'
      ? safeState.liveVerifyProgress
      : {};
  const steps = safeState.steps && typeof safeState.steps === 'object' ? safeState.steps : {};
  const liveStep = steps.live_verify && typeof steps.live_verify === 'object' ? steps.live_verify : {};
  const postAuditStep =
    steps.audit_post_live && typeof steps.audit_post_live === 'object' ? steps.audit_post_live : null;
  const fixPostStep =
    steps.fix_post_live && typeof steps.fix_post_live === 'object' ? steps.fix_post_live : null;

  const passedCasesRaw = Array.isArray(rawProgress.passedCases)
    ? rawProgress.passedCases
    : Array.isArray(liveStep.passedCases)
      ? liveStep.passedCases
      : [];
  const failedCasesRaw = Array.isArray(rawProgress.failedCases)
    ? rawProgress.failedCases
    : Array.isArray(liveStep.failedCases)
      ? liveStep.failedCases
      : [];
  const pendingCasesRaw = Array.isArray(rawProgress.pendingCases)
    ? rawProgress.pendingCases
    : Array.isArray(liveStep.pendingCases)
      ? liveStep.pendingCases
      : [];
  const passedCases = passedCasesRaw.map((item) => String(item ?? '').trim()).filter(Boolean);
  const failedCases = failedCasesRaw.map((item) => String(item ?? '').trim()).filter(Boolean);
  const pendingCases = pendingCasesRaw.map((item) => String(item ?? '').trim()).filter(Boolean);

  const rawStatus =
    typeof safeState.liveVerifyStatus === 'string' && safeState.liveVerifyStatus.trim()
      ? safeState.liveVerifyStatus.trim().toLowerCase()
      : null;
  let status = rawStatus;
  if (!status) {
    if (liveStep.skipped === true) status = 'skipped';
    else if (
      rawProgress.lastStatus === 'PASS' ||
      liveStep.lastStatus === 'PASS' ||
      liveStep.status === 'PASS'
    ) {
      status = 'passed';
    } else if (
      rawProgress.lastStatus === 'FAIL' ||
      liveStep.lastStatus === 'FAIL' ||
      liveStep.status === 'FAIL'
    ) {
      status = 'failed';
    } else if (
      rawProgress.lastStatus === 'ENV_BLOCKED' ||
      liveStep.lastStatus === 'ENV_BLOCKED' ||
      liveStep.status === 'ENV_BLOCKED'
    ) {
      status = 'env_blocked';
    } else if (lv.callCount > 0 || Number(rawProgress.attempts || 0) > 0) {
      status = 'pending';
    } else if (postAuditStep && !postAuditStep.skipped) {
      status = 'passed';
    }
  }

  const liveVerifyModelAttempts = Array.isArray(safeState.calls)
    ? safeState.calls.filter(
        (call) =>
          (call?.step || call?.stage) === 'live_verify' &&
          (call?.kind || (call?.runner === 'verify' ? 'verify' : 'model')) !== 'verify',
      ).length
    : 0;
  const attemptCount =
    Number(rawProgress.attempts || 0) > 0 ? Number(rawProgress.attempts) : liveVerifyModelAttempts;
  const fixRoundsRun = Math.max(0, Number(rawProgress.fixRoundsRun || 0) || 0);
  const totalFixRoundsRun = Math.max(
    0,
    Number(rawProgress.totalFixRoundsRun ?? fixRoundsRun) || 0,
  );
  const triageCount = Math.max(0, Number(rawProgress.triageCount || 0) || 0);
  const liveVerifyWaitCount = Math.max(0, Number(rawProgress.waitCount || 0) || 0);
  const inputGatePauseCount = Math.max(
    0,
    Number(
      safeState.inputGatePauseCount ??
        (safeState.steps?.input_gate?.status === 'needs_human' ? 1 : 0),
    ) || 0,
  );
  const liveFixMadeChanges = Boolean(rawProgress.liveFixMadeChanges);
  const fallbackToDeskdive = Boolean(rawProgress.fallbackToDeskdive);
  const driversUsed = Array.isArray(rawProgress.driversUsed)
    ? [...new Set(rawProgress.driversUsed.map((d) => String(d ?? '').trim()).filter(Boolean))]
    : Array.isArray(liveStep.driversUsed)
      ? [...new Set(liveStep.driversUsed.map((d) => String(d ?? '').trim()).filter(Boolean))]
      : [];

  const hasCallStep = (name) => stats.calls.some((call) => call.step === name);
  const postLiveAuditRan =
    Boolean(postAuditStep && !postAuditStep.skipped) || hasCallStep('audit_post_live');
  const fixPostLiveRan =
    Boolean(fixPostStep && !fixPostStep.skipped) || hasCallStep('fix_post_live');
  const postLiveAuditVerdict = postAuditStep?.verdict || null;
  const postLiveAuditBlockingCount = Math.max(0, Number(postAuditStep?.blockingCount || 0) || 0);
  const postLiveAuditActionItemsCount = Math.max(
    0,
    Number(postAuditStep?.actionItemsCount || 0) || 0,
  );

  const passedCaseCount = passedCases.length;
  const failedCaseCount = failedCases.length;
  const pendingCaseCount = pendingCases.length;
  const caseCount = passedCaseCount + failedCaseCount + pendingCaseCount;
  const passRate = caseCount > 0 ? passedCaseCount / caseCount : null;

  const usage = zeroUsage();
  addUsage(usage, lv.usage);

  return {
    status,
    liveVerifyStatus: status,
    skipped: status === 'skipped' || Boolean(liveStep.skipped),
    passed: status === 'passed',
    attemptCount,
    attempts: attemptCount,
    callCount: lv.callCount,
    modelCallCount: lv.modelCallCount,
    verifyCallCount: lv.verifyCallCount,
    requestCount: lv.requestCount ?? null,
    toolCount: lv.toolCount ?? null,
    durationSec: lv.durationSec,
    usage,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    thinking_tokens: usage.thinking_tokens,
    cache_read_tokens: usage.cache_read_tokens,
    passedCases,
    failedCases,
    pendingCases,
    passedCaseCount,
    failedCaseCount,
    pendingCaseCount,
    passedCount: passedCaseCount,
    failedCount: failedCaseCount,
    pendingCount: pendingCaseCount,
    caseCount,
    passRate,
    fixRoundsRun,
    totalFixRoundsRun,
    triageCount,
    inputGatePauseCount,
    liveVerifyWaitCount,
    liveFixMadeChanges,
    fallbackToDeskdive,
    driversUsed,
    postLiveAuditRan,
    auditPostLiveRan: postLiveAuditRan,
    postLiveAuditVerdict,
    auditPostLiveVerdict: postLiveAuditVerdict,
    postLiveAuditBlockingCount,
    postLiveAuditActionItemsCount,
    fixPostLiveRan,
    finalVerifyPassed: Boolean(fixPostLiveRan && status === 'passed'),
  };
}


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
  const archiveRoot = path.join(cwd, '.ai', 'archive');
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

