import {
  LIVE_VERIFY_STEP_NAMES,
} from '../live-verify.mjs';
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
    effort: call.effort != null && String(call.effort).trim() ? String(call.effort).trim() : null,
    sessionReused: Boolean(call.sessionReused),
    errorCategory:
      call.errorCategory != null && String(call.errorCategory).trim()
        ? String(call.errorCategory).trim()
        : null,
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
    effort: call.effort != null && String(call.effort).trim() ? String(call.effort).trim() : null,
    sessionReused: Boolean(call.sessionReused),
    errorCategory:
      call.errorCategory != null && String(call.errorCategory).trim()
        ? String(call.errorCategory).trim()
        : null,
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

  const livePromote = summarizeLivePromoteState(state);
  return {
    calls,
    modelCalls,
    verifyCalls,
    stepRows,
    modelRows,
    verify: verifySummary,
    liveVerify,
    livePromote,
    livePromoteSummary: livePromote,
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

