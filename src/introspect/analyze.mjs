import crypto from 'node:crypto';
import path from 'node:path';
import { computeRunStats } from '../stats.mjs';
import { redactSecretValues } from '../live-verify.mjs';
import { normalizeIntrospectMode } from '../config.mjs';

const INTROSPECT_SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted-secret]'],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[redacted-secret]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[redacted-secret]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-secret]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, '[redacted-secret]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '[redacted-secret]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted-secret]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[redacted-secret]'],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, '[redacted-secret]'],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, '[redacted-secret]'],
  [/\bpypi-[A-Za-z0-9_-]{16,}\b/g, '[redacted-secret]'],
  [/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1[redacted-secret]'],
  [/((?:Basic|Token)\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1[redacted-secret]'],
  [/(\/\/)[^/\s:@]*:[^/\s@]+@/g, '$1[redacted-secret]@'],
  [
    /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|密码|口令)(["']?\s*[:=：]\s*")[^"]{4,}"/gi,
    '$1$2[redacted-secret]"',
  ],
  [
    /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|密码|口令)(["']?\s*[:=：]\s*')[^']{4,}'/gi,
    "$1$2[redacted-secret]'",
  ],
  [
    /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|密码|口令)(["']?\s*[:=：]\s*["']?)[^\s"',;]{4,}/gi,
    '$1$2[redacted-secret]',
  ],
];

function redactIntrospectText(text, redactValues = []) {
  let out = String(text ?? '');
  if (Array.isArray(redactValues) && redactValues.length > 0) {
    try {
      out = redactSecretValues(out, redactValues);
    } catch {
      // ignore best-effort redaction failures
    }
  }
  for (const [pattern, replacement] of INTROSPECT_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function redactIntrospectStrings(value, redactValues = [], seen = new WeakSet()) {
  if (typeof value === 'string') return redactIntrospectText(value, redactValues);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactIntrospectStrings(item, redactValues, seen));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = redactIntrospectStrings(item, redactValues, seen);
  }
  return out;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nonNeg(value) {
  const n = num(value, 0);
  return n > 0 ? n : 0;
}

function ratio(numerator, denominator, fallback = 0) {
  const n = num(numerator, 0);
  const d = num(denominator, 0);
  if (!(d > 0)) return fallback;
  const value = n / d;
  return Number.isFinite(value) ? value : fallback;
}

function round4(value) {
  return Math.round(num(value, 0) * 10_000) / 10_000;
}

function normalizeMode(config, state) {
  const raw = config?.introspect ?? state?.config?.introspect ?? 'local';
  return normalizeIntrospectMode(raw);
}

function detectAuditRounds(state, stats) {
  const fromRounds = Array.isArray(state.auditRounds)
    ? new Set(state.auditRounds.map((r) => r?.round ?? r)).size
    : 0;
  const auditSteps = Object.keys(state.steps || {}).filter((key) => /^audit_(?:1|2|3)$/.test(key)).length;
  const auditCalls = new Set(
    stats.calls.filter((call) => /^audit_(?:1|2|3)$/.test(call.step)).map((call) => call.step),
  ).size;
  return Math.max(fromRounds, auditSteps, auditCalls);
}

export function analyzeRunIntrospection(
  state = {},
  { cwd = process.cwd(), config = null, redactValues = [] } = {},
) {
  const safeState = state && typeof state === 'object' ? state : {};
  const effectiveConfig = {
    ...(safeState.config && typeof safeState.config === 'object' ? safeState.config : {}),
    ...(config && typeof config === 'object' ? config : {}),
  };
  const stats = computeRunStats(safeState);
  const calls = stats.calls || [];

  let neoTokens = 0;
  let coderTokens = 0;
  let wastedTokensSum = 0;
  let retryTokens = 0;
  let retryDurationSec = 0;
  let retryCount = 0;
  const stageMap = new Map();

  for (const call of calls) {
    const tokens = nonNeg(call.usage?.total_tokens);
    const isModel = call.kind !== 'verify';
    if (isModel) {
      if (call.runner === 'agy') neoTokens += tokens;
      else if (call.runner === 'opencode') coderTokens += tokens;
    }
    if (call.ok === false || Number(call.attempt || 0) > 0) wastedTokensSum += tokens;
    if (call.attempt > 0) {
      retryCount += 1;
      retryTokens += tokens;
      retryDurationSec += nonNeg(call.durationSec);
    }
    if (!stageMap.has(call.step)) {
      stageMap.set(call.step, {
        step: call.step,
        calls: 0,
        durationSec: 0,
        tokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        requestCount: 0,
        toolCount: 0,
        efforts: new Set(),
      });
    }
    const row = stageMap.get(call.step);
    row.calls += 1;
    row.durationSec += nonNeg(call.durationSec);
    row.tokens += tokens;
    row.inputTokens += nonNeg(call.usage?.input_tokens);
    row.outputTokens += nonNeg(call.usage?.output_tokens);
    row.thinkingTokens += nonNeg(call.usage?.thinking_tokens);
    row.cacheReadTokens += nonNeg(call.usage?.cache_read_tokens);
    if (call.requestCount != null) row.requestCount += nonNeg(call.requestCount);
    if (call.toolCount != null) row.toolCount += nonNeg(call.toolCount);
    if (call.effort) row.efforts.add(String(call.effort));
  }

  const stages = [...stageMap.values()]
    .map((row) => {
      const efforts = [...row.efforts];
      const totalInputTokens = row.inputTokens + row.cacheReadTokens;
      return {
        step: row.step,
        calls: row.calls,
        durationSec: round4(row.durationSec),
        tokens: Math.round(row.tokens),
        effort: efforts.length === 1 ? efforts[0] : efforts.length > 1 ? efforts.join('+') : null,
        thinkingRatio: round4(ratio(row.thinkingTokens, row.outputTokens)),
        cacheHitRate: round4(ratio(row.cacheReadTokens, totalInputTokens)),
        toolPerReq: round4(ratio(row.toolCount, row.requestCount)),
      };
    })
    .sort((a, b) => b.durationSec - a.durationSec || a.step.localeCompare(b.step));

  const usage = stats.totals?.usage || {};
  const totalTokens = nonNeg(usage.total_tokens);
  const totalInputTokens = nonNeg(usage.input_tokens) + nonNeg(usage.cache_read_tokens);
  const thinkingTokens = nonNeg(usage.thinking_tokens);
  const outputTokens = nonNeg(usage.output_tokens);
  const cacheReadTokens = nonNeg(usage.cache_read_tokens);
  const activeDurationSec = nonNeg(stats.totals?.durationSec);
  const wallTimeSec = nonNeg(stats.wallTimeSec);
  const humanWaitSec = nonNeg(safeState.humanWaitSec);
  const verifyDurationSec = nonNeg(stats.verify?.durationSec);
  const totalToolCount = nonNeg(stats.totals?.toolCount);
  const totalRequestCount = nonNeg(stats.totals?.requestCount);
  const wastedTokens = Math.round(Math.min(wastedTokensSum, totalTokens));
  const replanCount = Math.max(
    Math.trunc(nonNeg(safeState.replanCount)),
    Array.isArray(safeState.replans) ? safeState.replans.length : 0,
  );
  const auditRounds = detectAuditRounds(safeState, stats);
  const audit1Blocking = Math.max(
    Math.trunc(nonNeg(safeState.audit1BlockingCount)),
    Math.trunc(nonNeg(safeState.steps?.audit_1?.blockingCount)),
  );
  const liveFixRounds = Math.trunc(
    nonNeg(
      safeState.liveVerifyProgress?.totalFixRoundsRun ??
        safeState.liveVerifyProgress?.fixRoundsRun ??
        safeState.liveVerifyMetrics?.totalFixRoundsRun,
    ),
  );
  const liveTriageCount = Math.trunc(
    nonNeg(safeState.liveVerifyProgress?.triageCount ?? safeState.liveVerifyMetrics?.triageCount),
  );
  const guardViolations = Math.trunc(nonNeg(safeState.reviewMetrics?.sourceGuardTriggered));
  const protectedAiRestored = Math.trunc(nonNeg(safeState.reviewMetrics?.protectedAiRestoredCount));
  const steeringCount = Math.max(
    Math.trunc(nonNeg(safeState.steeringCount)),
    Array.isArray(safeState.steeringHistory) ? safeState.steeringHistory.length : 0,
  );
  const avgToolsPerRequest = ratio(totalToolCount, totalRequestCount);
  const thinkingToOutputRatio = ratio(thinkingTokens, outputTokens, thinkingTokens > 0 ? 99 : 0);
  const cacheHitRate = ratio(cacheReadTokens, totalInputTokens);
  const neoTokenShare = ratio(neoTokens, totalTokens);
  const verifyShare = ratio(verifyDurationSec, activeDurationSec);

  const metrics = {
    wallTimeSec: round4(wallTimeSec),
    activeDurationSec: round4(activeDurationSec),
    humanWaitSec: round4(humanWaitSec),
    verifyDurationSec: round4(verifyDurationSec),
    verifyShare: round4(verifyShare),
    totalTokens: Math.round(totalTokens),
    neoTokens: Math.round(neoTokens),
    coderTokens: Math.round(coderTokens),
    neoTokenShare: round4(neoTokenShare),
    cacheHitRate: round4(cacheHitRate),
    thinkingToOutputRatio: round4(thinkingToOutputRatio),
    avgToolsPerRequest: round4(avgToolsPerRequest),
    wastedTokens,
    wastedTokenRatio: round4(ratio(wastedTokens, totalTokens)),
    retryCount,
    replanCount,
    auditRounds,
    audit1Blocking,
    liveFixRounds,
    liveTriageCount,
    guardViolations,
    steeringCount,
    stages,
  };

  const anomalies = [];
  const addAnomaly = (code, dimension, severity, stage, message, evidence = {}) => {
    anomalies.push({ code, dimension, severity, stage: stage || null, message, evidence });
  };

  // ---- Time dimension ----
  const gapSec = Math.max(0, wallTimeSec - activeDurationSec - humanWaitSec);
  if (
    wallTimeSec > 60 &&
    gapSec > 30 &&
    (gapSec > activeDurationSec * 0.5 || gapSec > wallTimeSec * 0.35)
  ) {
    addAnomaly(
      'wall_vs_active_gap',
      'time',
      gapSec > 180 || gapSec > activeDurationSec ? 'high' : 'medium',
      null,
      `墙钟时间 ${round4(wallTimeSec)}s 与有效执行 ${round4(activeDurationSec)}s 存在 ${round4(gapSec)}s 未解释空档`,
      { wallTimeSec: round4(wallTimeSec), activeDurationSec: round4(activeDurationSec), humanWaitSec: round4(humanWaitSec), gapSec: round4(gapSec) },
    );
  }
  if (verifyDurationSec > 0 && verifyShare > 0.35 && verifyDurationSec >= 5) {
    addAnomaly(
      'verify_bottleneck',
      'time',
      verifyShare > 0.6 ? 'high' : 'medium',
      'verify',
      `本地校验占用有效执行时间 ${Math.round(verifyShare * 100)}% (${round4(verifyDurationSec)}s)`,
      { verifyDurationSec: round4(verifyDurationSec), activeDurationSec: round4(activeDurationSec), verifyShare: round4(verifyShare) },
    );
  }
  const nonVerifyStages = stages.filter((s) => s.durationSec > 0 && s.step !== 'verify');
  if (nonVerifyStages.length >= 2 && activeDurationSec > 0) {
    const longest = nonVerifyStages[0];
    const share = ratio(longest.durationSec, activeDurationSec);
    const avgOther = nonVerifyStages.slice(1).reduce((sum, s) => sum + s.durationSec, 0) / (nonVerifyStages.length - 1);
    if (longest.durationSec > 30 && share > 0.5 && longest.durationSec > avgOther * 1.8) {
      addAnomaly(
        'stage_outlier',
        'time',
        share > 0.75 ? 'high' : 'medium',
        longest.step,
        `阶段 ${longest.step} 耗时 ${longest.durationSec}s 占总有效执行 ${Math.round(share * 100)}%，显著高于其他阶段均值 ${round4(avgOther)}s`,
        { step: longest.step, durationSec: longest.durationSec, share: round4(share), avgOtherDurationSec: round4(avgOther) },
      );
    }
  }
  const retryOverheadShare = Math.max(
    ratio(retryDurationSec, activeDurationSec),
    ratio(retryTokens, totalTokens),
  );
  if (retryCount > 0 && (retryCount >= 2 || retryOverheadShare >= 0.1)) {
    addAnomaly(
      'retry_overhead',
      'time',
      retryOverheadShare >= 0.35 || retryCount >= 3 ? 'high' : 'medium',
      null,
      `发生 ${retryCount} 次重试，额外开销占比 ${Math.round(retryOverheadShare * 100)}% (${Math.round(retryTokens)} tokens / ${round4(retryDurationSec)}s)`,
      { retryCount, retryDurationSec: round4(retryDurationSec), retryTokens: Math.round(retryTokens), overheadShare: round4(retryOverheadShare) },
    );
  }

  // ---- Token dimension ----
  if (thinkingTokens >= 50 && thinkingToOutputRatio > 1.2) {
    addAnomaly(
      'thinking_bloat',
      'token',
      thinkingToOutputRatio > 3 ? 'high' : 'medium',
      null,
      `思考 token (${Math.round(thinkingTokens)}) 为输出 token (${Math.round(outputTokens)}) 的 ${round4(thinkingToOutputRatio)} 倍`,
      { thinkingTokens: Math.round(thinkingTokens), outputTokens: Math.round(outputTokens), thinkingToOutputRatio: round4(thinkingToOutputRatio) },
    );
  }
  if (totalInputTokens >= 500 && cacheHitRate < 0.15) {
    addAnomaly(
      'cache_miss_heavy',
      'token',
      totalInputTokens >= 2_000 && cacheHitRate < 0.05 ? 'high' : 'medium',
      null,
      `缓存命中率仅 ${Math.round(cacheHitRate * 100)}%（总输入 ${Math.round(totalInputTokens)} tokens）`,
      { cacheReadTokens: Math.round(cacheReadTokens), totalInputTokens: Math.round(totalInputTokens), cacheHitRate: round4(cacheHitRate) },
    );
  }
  if (totalToolCount >= 20 && (avgToolsPerRequest >= 8 || totalToolCount >= 40)) {
    addAnomaly(
      'tool_chatter',
      'token',
      totalToolCount >= 50 || avgToolsPerRequest >= 15 ? 'high' : 'medium',
      null,
      `工具调用 ${Math.round(totalToolCount)} 次，平均每请求 ${round4(avgToolsPerRequest)} 次`,
      { toolCount: Math.round(totalToolCount), requestCount: Math.round(totalRequestCount), avgToolsPerRequest: round4(avgToolsPerRequest) },
    );
  }
  if (neoTokens + coderTokens >= 500 && neoTokenShare > 0.6) {
    addAnomaly(
      'neo_quota_skew',
      'token',
      neoTokenShare > 0.8 ? 'high' : 'medium',
      null,
      `Neo token 占比 ${Math.round(neoTokenShare * 100)}%（Neo=${Math.round(neoTokens)}, Coder=${Math.round(coderTokens)}）`,
      { neoTokens: Math.round(neoTokens), coderTokens: Math.round(coderTokens), neoTokenShare: round4(neoTokenShare) },
    );
  }
  if (wastedTokens > 0 && ratio(wastedTokens, totalTokens) > 0.15) {
    const wastedRatio = ratio(wastedTokens, totalTokens);
    addAnomaly(
      'wasted_token_ratio',
      'token',
      wastedRatio > 0.4 ? 'high' : 'medium',
      null,
      `失败/重试消耗 ${Math.round(wastedTokens)} tokens，占总消耗 ${Math.round(wastedRatio * 100)}%`,
      { wastedTokens: Math.round(wastedTokens), totalTokens: Math.round(totalTokens), wastedTokenRatio: round4(wastedRatio) },
    );
  }

  // ---- Quality / Guards ----
  {
    const selfReviewStep = safeState.steps?.self_review || null;
    const rawChanged = safeState.reviewMetrics?.selfReviewChangedFiles;
    const changedIsBool = typeof rawChanged === 'boolean';
    const selfReviewChanged = changedIsBool ? (rawChanged ? 1 : 0) : Math.trunc(nonNeg(rawChanged));
    const hasChangedMetric = rawChanged !== undefined && rawChanged !== null;
    const selfReviewVerifySkipped = Boolean(
      safeState.reviewMetrics?.selfReviewVerifySkipped ||
        selfReviewStep?.verifySkipped ||
        selfReviewStep?.skippedVerify,
    );
    const selfReviewRan =
      Boolean(selfReviewStep) || hasChangedMetric || selfReviewVerifySkipped || selfReviewChanged > 0;
    const missedBlocking = selfReviewRan && audit1Blocking > 0;
    const skippedWithChanges = selfReviewChanged > 0 && selfReviewVerifySkipped;
    if (missedBlocking || skippedWithChanges) {
      const changedDesc = changedIsBool
        ? '自审修改了代码'
        : `自审修改 ${selfReviewChanged} 个文件`;
      const message = missedBlocking
        ? `自审漏检：自审后首轮审计仍发现 ${audit1Blocking} 个阻塞项${selfReviewChanged > 0 ? `（${changedDesc}${selfReviewVerifySkipped ? '并跳过验证' : ''}）` : ''}`
        : `${changedDesc}但跳过验证`;
      addAnomaly(
        'self_review_miss',
        'quality',
        'medium',
        'self_review',
        message,
        {
          audit1Blocking,
          selfReviewChangedFiles: changedIsBool ? rawChanged : selfReviewChanged,
          selfReviewVerifySkipped,
        },
      );
    }
  }
  {
    const verdict = safeState.audit1Verdict || null;
    const slowByRounds = auditRounds >= 3;
    const slowByReaudit = auditRounds >= 2 && verdict && verdict !== 'APPROVE';
    const slowByFindings = audit1Blocking >= 5;
    const unresolvedFinal = safeState.finalAuditVerdict === 'RE_REVIEW' || Boolean(safeState.reviewUnresolvedWarning);
    if (slowByRounds || slowByReaudit || slowByFindings || unresolvedFinal) {
      addAnomaly(
        'audit_slow_converge',
        'quality',
        slowByRounds || unresolvedFinal ? 'high' : 'medium',
        'audit',
        `审计收敛缓慢：rounds=${auditRounds}, audit1=${verdict || 'n/a'}, blocking=${audit1Blocking}${unresolvedFinal ? ', final unresolved' : ''}`,
        { auditRounds, audit1Verdict: verdict, audit1Blocking, finalAuditVerdict: safeState.finalAuditVerdict || null },
      );
    }
  }
  if (replanCount > 0) {
    const maxReplans = Math.max(0, Math.trunc(num(effectiveConfig.maxReplans ?? safeState.config?.maxReplans ?? 1, 1)));
    addAnomaly(
      'plan_escape',
      'quality',
      replanCount > maxReplans ? 'high' : 'medium',
      'replan',
      `触发 ${replanCount} 次计划外重规划（预算 ${maxReplans}）`,
      { replanCount, maxReplans },
    );
  }
  if (guardViolations > 0 || protectedAiRestored > 0) {
    addAnomaly(
      'guard_violation',
      'quality',
      guardViolations > 0 ? 'high' : 'medium',
      safeState.currentStep || null,
      `护栏触发：sourceGuard=${guardViolations}, protectedAiRestored=${protectedAiRestored}`,
      { sourceGuardTriggered: guardViolations, protectedAiRestoredCount: protectedAiRestored },
    );
  }
  {
    const attempts = Math.trunc(nonNeg(safeState.liveVerifyProgress?.attempts));
    const churn =
      liveFixRounds >= 2 ||
      liveTriageCount >= 2 ||
      (liveFixRounds >= 1 && attempts >= 2) ||
      (liveFixRounds >= 1 && liveTriageCount >= 1);
    if (churn) {
      addAnomaly(
        'live_verify_churn',
        'quality',
        liveFixRounds >= 3 || liveTriageCount >= 3 ? 'high' : 'medium',
        'live_verify',
        `Live Verify 反复修复：fixRounds=${liveFixRounds}, triage=${liveTriageCount}, attempts=${attempts}`,
        { liveFixRounds, liveTriageCount, attempts },
      );
    }
  }
  {
    const history = Array.isArray(safeState.steeringHistory) ? safeState.steeringHistory : [];
    const clearedCount = history.reduce(
      (sum, item) => sum + (Array.isArray(item?.clearedSteps) ? item.clearedSteps.length : 0),
      0,
    );
    const deltaCycle = Math.trunc(nonNeg(safeState.deltaCycle));
    if (steeringCount > 0 && (clearedCount > 0 || deltaCycle > 0 || steeringCount >= 2)) {
      addAnomaly(
        'steering_rework',
        'quality',
        clearedCount >= 3 || deltaCycle >= 2 ? 'high' : 'medium',
        null,
        `中途 Steering ${steeringCount} 次，重跑 ${clearedCount} 个步骤，deltaCycle=${deltaCycle}`,
        { steeringCount, clearedSteps: clearedCount, deltaCycle },
      );
    }
  }

  const status = safeState.status || null;
  let healthScore = 100;
  for (const anomaly of anomalies) {
    if (anomaly.severity === 'high') healthScore -= 18;
    else if (anomaly.severity === 'medium') healthScore -= 9;
    else healthScore -= 4;
  }
  if (status === 'circuit_broken') healthScore -= 15;
  else if (status === 'failed') healthScore -= 20;
  healthScore = Math.max(0, Math.min(100, Math.round(healthScore)));

  const mode = normalizeMode(config, safeState);
  const deepTrigger =
    mode === 'auto'
      ? computeAutoDeepTrigger({ healthScore, anomalies, status, metrics })
      : mode === 'always'
        ? { shouldRun: true, reasons: ['mode_always'] }
        : { shouldRun: false, reasons: [] };
  const reasons = deepTrigger.reasons;
  const shouldRun = deepTrigger.shouldRun;

  const result = {
    version: 1,
    runId: safeState.runId || null,
    status,
    mode,
    recordedAt: new Date().toISOString(),
    workflowVersion: safeState.workflowVersion || null,
    workflowCommit: safeState.workflowCommit || null,
    configSummary: {
      neoModel: effectiveConfig.neoModel || null,
      coderModel: effectiveConfig.coderModel || null,
      neoEffort: effectiveConfig.neoEffort ?? null,
      coderEffort: effectiveConfig.coderEffort ?? null,
      introspect: mode,
      maxAuditRounds: effectiveConfig.maxAuditRounds ?? null,
      liveVerify: effectiveConfig.liveVerify !== false,
    },
    metrics,
    anomalies,
    healthScore,
    deepTrigger: { shouldRun, reasons },
  };
  return redactIntrospectStrings(result, redactValues);
}

export function renderIntrospectDigest(analysis, { jobId = null, mode = null } = {}) {
  const a = analysis || {};
  const m = a.metrics || {};
  const anomalies = Array.isArray(a.anomalies) ? a.anomalies : [];
  const counts = { high: 0, medium: 0, low: 0 };
  for (const item of anomalies) {
    if (counts[item.severity] != null) counts[item.severity] += 1;
  }
  const effectiveMode = mode || a.mode || 'local';
  const anomalyText =
    anomalies.length > 0
      ? anomalies
          .slice(0, 5)
          .map((item) => `${item.code}(${item.severity})`)
          .join(' · ')
      : 'none';
  const lines = [
    `🔎 自省评分: ${a.healthScore ?? 100}/100 · status=${a.status || 'unknown'} · 异常 ${anomalies.length} (high=${counts.high}, medium=${counts.medium}, low=${counts.low}) · mode=${effectiveMode}`,
    `⏱️ 时间: wall=${round4(m.wallTimeSec)}s · active=${round4(m.activeDurationSec)}s · verify=${round4(m.verifyDurationSec)}s (${Math.round(num(m.verifyShare) * 100)}%) · humanWait=${round4(m.humanWaitSec)}s`,
    `🪙 Token: total=${Math.round(num(m.totalTokens))} (Neo ${Math.round(num(m.neoTokenShare) * 100)}% / Coder ${Math.round((1 - num(m.neoTokenShare)) * 100)}%) · cacheHit=${Math.round(num(m.cacheHitRate) * 100)}% · think/out=${round4(m.thinkingToOutputRatio)} · wasted=${Math.round(num(m.wastedTokenRatio) * 100)}%`,
    `⚠️ 异常: ${anomalyText}`,
    `🧠 Layer 2: ${
      jobId
        ? `已排队 jobId=${jobId} · 查看: super-orch retro status (current mode=${effectiveMode})`
        : effectiveMode === 'local' || effectiveMode === 'off'
          ? `skipped (mode=${effectiveMode})`
          : a.deepTrigger?.shouldRun
            ? `triggered (${(a.deepTrigger.reasons || []).join(', ') || 'strong_signal'})`
            : `skipped (no strong signal)`
    }`,
  ];
  return lines.slice(0, 5).join('\n');
}

export function renderIntrospectSummaryMarkdown(analysis) {
  const a = analysis || {};
  const m = a.metrics || {};
  const anomalies = Array.isArray(a.anomalies) ? a.anomalies : [];
  const lines = [
    '## Workflow Introspection',
    '',
    `- **Health Score**: ${a.healthScore ?? 100}/100 (status=\`${a.status || 'unknown'}\`, mode=\`${a.mode || 'local'}\`)`,
    `- **Run ID**: \`${a.runId || 'n/a'}\` · Workflow \`${a.workflowVersion || 'n/a'}\`${a.workflowCommit ? ` (${a.workflowCommit})` : ''}`,
    `- **Time**: wall=${round4(m.wallTimeSec)}s, active=${round4(m.activeDurationSec)}s, verify=${round4(m.verifyDurationSec)}s (${Math.round(num(m.verifyShare) * 100)}%), humanWait=${round4(m.humanWaitSec)}s`,
    `- **Tokens**: total=${Math.round(num(m.totalTokens))}, Neo=${Math.round(num(m.neoTokens))} (${Math.round(num(m.neoTokenShare) * 100)}%), Coder=${Math.round(num(m.coderTokens))}, cacheHit=${Math.round(num(m.cacheHitRate) * 100)}%, think/out=${round4(m.thinkingToOutputRatio)}, wasted=${Math.round(num(m.wastedTokenRatio) * 100)}%`,
    `- **Efficiency**: retries=${m.retryCount ?? 0}, replans=${m.replanCount ?? 0}, auditRounds=${m.auditRounds ?? 0}, liveFixRounds=${m.liveFixRounds ?? 0}, guardViolations=${m.guardViolations ?? 0}, steering=${m.steeringCount ?? 0}`,
    `- **Deep Trigger**: shouldRun=${Boolean(a.deepTrigger?.shouldRun)}${(a.deepTrigger?.reasons || []).length ? ` (${a.deepTrigger.reasons.join(', ')})` : ''}`,
    '',
  ];
  if (anomalies.length > 0) {
    lines.push('### Introspection Anomalies', '');
    for (const item of anomalies) {
      lines.push(
        `- \`${item.code}\` [${item.dimension}/${item.severity}${item.stage ? `/${item.stage}` : ''}]: ${item.message}`,
      );
    }
  } else {
    lines.push('### Introspection Anomalies', '', '- None');
  }
  return lines.join('\n');
}

export function buildIntrospectRecord(
  state = {},
  analysis = {},
  { cwd = process.cwd(), config = null, archivePath = null, slug = null, repoName = null, repoHash = null, redactValues = [] } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const effectiveConfig = {
    ...(state.config && typeof state.config === 'object' ? state.config : {}),
    ...(config && typeof config === 'object' ? config : {}),
  };
  const effectiveRepoName = repoName || path.basename(resolvedCwd);
  const effectiveRepoHash =
    repoHash || crypto.createHash('sha256').update(resolvedCwd).digest('hex').slice(0, 12);
  const record = {
    runId: state.runId || null,
    deltaCycle: Math.trunc(nonNeg(state.deltaCycle)),
    status: state.status || analysis.status || null,
    repoName: effectiveRepoName,
    repoHash: effectiveRepoHash,
    archivePath: archivePath || null,
    slug: slug || state.slug || null,
    workflowVersion: state.workflowVersion || analysis.workflowVersion || null,
    workflowCommit: state.workflowCommit || analysis.workflowCommit || null,
    models: {
      neo: effectiveConfig.neoModel || null,
      coder: effectiveConfig.coderModel || null,
    },
    configSummary: analysis.configSummary || null,
    metrics: analysis.metrics || {},
    healthScore: analysis.healthScore ?? 100,
    anomalies: Array.isArray(analysis.anomalies) ? analysis.anomalies : [],
    deepTrigger: analysis.deepTrigger || { shouldRun: false, reasons: [] },
    recordedAt: new Date().toISOString(),
  };
  return redactIntrospectStrings(record, redactValues);
}

function computeAutoDeepTrigger(analysis = {}) {
  const reasons = [];
  const metrics =
    analysis.metrics && typeof analysis.metrics === 'object' ? analysis.metrics : {};
  const healthScore = Number(analysis.healthScore ?? 100);
  const anomalies = Array.isArray(analysis.anomalies) ? analysis.anomalies : [];
  if (Number.isFinite(healthScore) && healthScore < 75) {
    reasons.push(`health_score_below_75:${healthScore}`);
  }
  for (const anomaly of anomalies) {
    if (anomaly?.severity === 'high') reasons.push(`high_anomaly:${anomaly.code}`);
  }
  const mediumTimeTokenCount = anomalies.filter(
    (anomaly) =>
      anomaly?.severity === 'medium' &&
      (anomaly.dimension === 'time' || anomaly.dimension === 'token'),
  ).length;
  if (mediumTimeTokenCount >= 2) {
    reasons.push(`multiple_medium_time_token_anomalies:${mediumTimeTokenCount}`);
  }
  const status = analysis.status || null;
  if (status === 'failed' || status === 'circuit_broken') reasons.push(`terminal_failure:${status}`);
  const nonNegInt = (value) => Math.max(0, Math.trunc(Number(value) || 0));
  const replanCount = nonNegInt(metrics.replanCount);
  if (replanCount > 0) reasons.push(`dynamic_replan:${replanCount}`);
  const auditRounds = nonNegInt(metrics.auditRounds);
  if (auditRounds >= 2) reasons.push(`audit_multiple_rounds:${auditRounds}`);
  const audit1Blocking = nonNegInt(metrics.audit1Blocking);
  if (audit1Blocking > 0) reasons.push(`audit1_blocking:${audit1Blocking}`);
  if (anomalies.some((anomaly) => anomaly?.code === 'audit_slow_converge')) {
    reasons.push('audit_slow_converge');
  }
  const liveFixRounds = nonNegInt(metrics.liveFixRounds);
  const liveTriageCount = nonNegInt(metrics.liveTriageCount);
  if (liveFixRounds > 0 || liveTriageCount > 0) {
    reasons.push(`live_verify_churn:fix=${liveFixRounds},triage=${liveTriageCount}`);
  }
  const guardViolations = nonNegInt(metrics.guardViolations);
  if (
    guardViolations > 0 ||
    anomalies.some((anomaly) => anomaly?.code === 'guard_violation')
  ) {
    reasons.push('guard_violation');
  }
  const retryCount = nonNegInt(metrics.retryCount);
  if (retryCount > 0) reasons.push(`transient_retry_loss:${retryCount}`);
  const wastedTokenRatio = Number(metrics.wastedTokenRatio);
  if (Number.isFinite(wastedTokenRatio) && wastedTokenRatio >= 0.2) {
    reasons.push(`wasted_token_ratio:${round4(wastedTokenRatio)}`);
  }
  return { shouldRun: reasons.length > 0, reasons };
}

export function shouldTriggerDeepIntrospect(analysis = {}, configOrMode = null) {
  let a = analysis && typeof analysis === 'object' ? analysis : {};
  let mode;
  if (typeof configOrMode === 'string') {
    mode = normalizeMode({ introspect: configOrMode }, null);
  } else if (configOrMode && typeof configOrMode === 'object') {
    mode = normalizeMode(
      { introspect: configOrMode.introspect ?? configOrMode.mode },
      null,
    );
  } else {
    mode = normalizeMode({ introspect: a.mode || 'local' }, null);
  }
  if (mode === 'always') return true;
  if (mode !== 'auto') return false;
  if (
    a.healthScore === undefined &&
    a.metrics === undefined &&
    (a.calls !== undefined || a.steps !== undefined || a.status !== undefined)
  ) {
    a = analyzeRunIntrospection(
      a,
      { cwd: process.cwd(), config: { ...(a.config || {}), introspect: 'auto' } },
    );
  }
  return Boolean(a.deepTrigger?.shouldRun) || computeAutoDeepTrigger(a).shouldRun;
}

export function shouldTriggerLayer2(config, analysis) {
  const mode = normalizeMode(config, { config });
  if (mode === 'always') return true;
  if (mode === 'auto') {
    return Boolean(analysis?.deepTrigger?.shouldRun) || computeAutoDeepTrigger(analysis).shouldRun;
  }
  return false;
}
