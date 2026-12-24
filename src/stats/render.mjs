import {
  STATS_APPENDIX_MARKER,
  formatCount,
  formatDuration,
  formatExactCount,
  formatExactNumber,
  formatTokens,
  mdRow,
  normalizeCount,
  renderBoxTable,
  renderShareBar,
  truncateDisplay,
  zeroUsage,
} from './format.mjs';

export function renderStatsTables(stats, { title = '' } = {}) {
  if (!stats || !stats.calls || stats.calls.length === 0) return '';
  const u = stats.totals.usage;
  const stepHeaders = ['步骤', '模型', '调用', '请求', '工具', '耗时', '输入(新)', '缓存命中', '输出', '思考'];
  const stepRows = stats.stepRows.map((row) => [
    row.step,
    row.models.join(' + ') || '-',
    String(row.callCount),
    formatCount(row.requestCount),
    formatCount(row.toolCount),
    formatDuration(row.durationSec),
    formatTokens(row.usage.input_tokens),
    formatTokens(row.usage.cache_read_tokens),
    formatTokens(row.usage.output_tokens),
    formatTokens(row.usage.thinking_tokens),
  ]);
  if (stats.verify.callCount > 0) {
    stepRows.push([
      '(本地校验)',
      '-',
      String(stats.verify.callCount),
      '-',
      '-',
      formatDuration(stats.verify.durationSec),
      '-',
      '-',
      '-',
      '-',
    ]);
  }
  stepRows.push({
    cells: [
      '合计',
      '-',
      String(stats.totals.callCount),
      formatCount(stats.totals.requestCount),
      formatCount(stats.totals.toolCount),
      formatDuration(stats.totals.durationSec),
      formatTokens(u.input_tokens),
      formatTokens(u.cache_read_tokens),
      formatTokens(u.output_tokens),
      formatTokens(u.thinking_tokens),
    ],
    total: true,
  });

  const stepTable = renderBoxTable({
    title: title ? `${title} · 步骤明细 (Step Breakdown)` : '步骤明细 (Step Breakdown)',
    headers: stepHeaders,
    rows: stepRows,
    aligns: ['left', 'left', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
  });

  const modelHeaders = ['模型', '调用', '请求', '工具', '耗时 & 占比', '输入(新)', '缓存命中', '输出', '思考'];
  const modelRows = stats.modelRows.map((row) => {
    const tokens = row.isVerify
      ? ['-', '-', '-', '-']
      : [
          formatTokens(row.usage.input_tokens),
          formatTokens(row.usage.cache_read_tokens),
          formatTokens(row.usage.output_tokens),
          formatTokens(row.usage.thinking_tokens),
        ];
    return [
      row.shortModel,
      String(row.callCount),
      row.isVerify ? '-' : formatCount(row.requestCount),
      row.isVerify ? '-' : formatCount(row.toolCount),
      `${formatDuration(row.durationSec)} ${renderShareBar(row.share)}`,
      ...tokens,
    ];
  });
  modelRows.push({
    cells: [
      '合计',
      String(stats.totals.callCount),
      formatCount(stats.totals.requestCount),
      formatCount(stats.totals.toolCount),
      `${formatDuration(stats.totals.durationSec)} ${renderShareBar(1)}`,
      formatTokens(u.input_tokens),
      formatTokens(u.cache_read_tokens),
      formatTokens(u.output_tokens),
      formatTokens(u.thinking_tokens),
    ],
    total: true,
  });

  const modelTable = renderBoxTable({
    title: '分模型汇总 (By Model)',
    headers: modelHeaders,
    rows: modelRows,
    aligns: ['left', 'right', 'right', 'right', 'left', 'right', 'right', 'right', 'right'],
  });

  return `${stepTable}\n\n${modelTable}`;
}


export function renderStatsMarkdown(stats, { includeSteps = true } = {}) {
  if (!stats || !stats.calls || stats.calls.length === 0) return '_No model calls recorded._';
  const lines = [];
  const totalUsage = stats.totals.usage;

  if (includeSteps) {
    lines.push('### 分步骤统计', '');
    lines.push(mdRow(['步骤', '模型', '调用', '请求', '工具', '耗时', '输入(新)', '缓存命中', '输出', '思考']));
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of stats.stepRows) {
      lines.push(
        mdRow([
          row.step,
          row.models.join(' + ') || '-',
          row.callCount,
          formatExactCount(row.requestCount),
          formatExactCount(row.toolCount),
          formatDuration(row.durationSec),
          formatExactNumber(row.usage.input_tokens),
          formatExactNumber(row.usage.cache_read_tokens),
          formatExactNumber(row.usage.output_tokens),
          formatExactNumber(row.usage.thinking_tokens),
        ]),
      );
    }
    if (stats.verify.callCount > 0) {
      lines.push(
        mdRow([
          '(本地校验)',
          '-',
          stats.verify.callCount,
          '-',
          '-',
          formatDuration(stats.verify.durationSec),
          '-',
          '-',
          '-',
          '-',
        ]),
      );
    }
    lines.push(
      mdRow([
        '**合计**',
        '-',
        stats.totals.callCount,
        formatExactCount(stats.totals.requestCount),
        formatExactCount(stats.totals.toolCount),
        formatDuration(stats.totals.durationSec),
        formatExactNumber(totalUsage.input_tokens),
        formatExactNumber(totalUsage.cache_read_tokens),
        formatExactNumber(totalUsage.output_tokens),
        formatExactNumber(totalUsage.thinking_tokens),
      ]),
    );
    lines.push('');
  }

  lines.push('### 分模型统计', '');
  lines.push(mdRow(['模型', '调用', '请求', '工具', '耗时', '占比', '输入(新)', '缓存命中', '输出', '思考']));
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of stats.modelRows) {
    const pct = `${Math.round((row.share || 0) * 100)}%`;
    const tokens = row.isVerify
      ? ['-', '-', '-', '-']
      : [
          formatExactNumber(row.usage.input_tokens),
          formatExactNumber(row.usage.cache_read_tokens),
          formatExactNumber(row.usage.output_tokens),
          formatExactNumber(row.usage.thinking_tokens),
        ];
    lines.push(
      mdRow([
        row.shortModel,
        row.callCount,
        row.isVerify ? '-' : formatExactCount(row.requestCount),
        row.isVerify ? '-' : formatExactCount(row.toolCount),
        formatDuration(row.durationSec),
        pct,
        ...tokens,
      ]),
    );
  }
  lines.push(
    mdRow([
      '**合计**',
      stats.totals.callCount,
      formatExactCount(stats.totals.requestCount),
      formatExactCount(stats.totals.toolCount),
      formatDuration(stats.totals.durationSec),
      stats.totals.durationSec > 0 ? '100%' : '0%',
      formatExactNumber(totalUsage.input_tokens),
      formatExactNumber(totalUsage.cache_read_tokens),
      formatExactNumber(totalUsage.output_tokens),
      formatExactNumber(totalUsage.thinking_tokens),
    ]),
  );
  lines.push('');
  lines.push(
    `- **端到端耗时（Wall Time）**：${formatDuration(stats.wallTimeSec)} ｜ **模型+校验调用合计耗时**：${formatDuration(stats.totals.durationSec)} ｜ **本地校验耗时**：${formatDuration(stats.verify.durationSec)}`,
  );
  const reqToolSuffix =
    normalizeCount(stats.totals.requestCount) !== null || normalizeCount(stats.totals.toolCount) !== null
      ? ` ｜ **模型请求轮次**：${formatExactCount(stats.totals.requestCount)} ｜ **工具调用次数**：${formatExactCount(stats.totals.toolCount)}`
      : '';
  lines.push(
    `- **模型调用次数**：${stats.totals.modelCallCount} ｜ **本地校验次数**：${stats.verify.callCount}${reqToolSuffix} ｜ **Token 合计（新输入）**：${formatExactNumber(totalUsage.input_tokens)} ｜ **缓存命中**：${formatExactNumber(totalUsage.cache_read_tokens)} ｜ **输出**：${formatExactNumber(totalUsage.output_tokens)} ｜ **思考**：${formatExactNumber(totalUsage.thinking_tokens)}`,
  );
  if (stats.liveVerify && stats.liveVerify.callCount > 0) {
    const lvUsage = stats.liveVerify.usage;
    const lvReqToolSuffix =
      normalizeCount(stats.liveVerify.requestCount) !== null ||
      normalizeCount(stats.liveVerify.toolCount) !== null
        ? ` ｜ **请求/工具**：${formatExactCount(stats.liveVerify.requestCount)} / ${formatExactCount(stats.liveVerify.toolCount)}`
        : '';
    lines.push(
      `- **阶段 7 Live Verify 小计**：调用 ${stats.liveVerify.callCount} 次（模型 ${stats.liveVerify.modelCallCount} / 本地校验 ${stats.liveVerify.verifyCallCount}）${lvReqToolSuffix} ｜ **耗时**：${formatDuration(stats.liveVerify.durationSec)} ｜ **输入(新)**：${formatExactNumber(lvUsage.input_tokens)} ｜ **缓存命中**：${formatExactNumber(lvUsage.cache_read_tokens)} ｜ **输出**：${formatExactNumber(lvUsage.output_tokens)} ｜ **思考**：${formatExactNumber(lvUsage.thinking_tokens)}`,
    );
  }
  if (stats.livePromote && stats.livePromote.ran) {
    const p = stats.livePromote;
    lines.push(
      `- **测试资产自动晋升（Live Promote）**：promotedCases=${p.promotedCases} ｜ coreAdditions=${p.coreAdditions} ｜ promotedFixtures=${p.promotedFixtures} ｜ routedLocalFixtures=${p.routedLocalFixtures} ｜ dedupedFixtures=${p.dedupedFixtures} ｜ skippedSecrets=${p.skippedSecrets} ｜ skippedDuplicates=${p.skippedDuplicates} ｜ warnings=${p.warnings}`,
    );
  }
  return lines.join('\n');
}

export function renderStatsAppendix(stats) {
  return [
    '---',
    '',
    '## 附录：执行耗时与 Token 统计（分模型）',
    '',
    STATS_APPENDIX_MARKER,
    '',
    renderStatsMarkdown(stats),
    '',
  ].join('\n');
}


export function renderHistoricalStats(hist) {
  if (!hist || !hist.runs || hist.runs.length === 0) {
    return 'No archived Super-Orch runs found under .super-orch/runtime/archive/.';
  }
  const u = hist.totals.usage;
  const modelHeaders = ['模型', '调用', '请求', '工具', '总耗时 & 占比', '输入(新)', '缓存命中', '输出', '思考'];
  const modelRows = hist.modelRows.map((row) => {
    const tokens = row.isVerify
      ? ['-', '-', '-', '-']
      : [
          formatTokens(row.usage.input_tokens),
          formatTokens(row.usage.cache_read_tokens),
          formatTokens(row.usage.output_tokens),
          formatTokens(row.usage.thinking_tokens),
        ];
    return [
      row.shortModel,
      String(row.callCount),
      row.isVerify ? '-' : formatCount(row.requestCount),
      row.isVerify ? '-' : formatCount(row.toolCount),
      `${formatDuration(row.durationSec)} ${renderShareBar(row.share)}`,
      ...tokens,
    ];
  });
  modelRows.push({
    cells: [
      '合计',
      String(hist.totals.callCount),
      formatCount(hist.totals.requestCount),
      formatCount(hist.totals.toolCount),
      `${formatDuration(hist.totals.durationSec)} ${renderShareBar(1)}`,
      formatTokens(u.input_tokens),
      formatTokens(u.cache_read_tokens),
      formatTokens(u.output_tokens),
      formatTokens(u.thinking_tokens),
    ],
    total: true,
  });
  const runLabel = hist.runs.length === 1 ? '1 Archived Run' : `${hist.runs.length} Archived Runs`;
  const modelTable = renderBoxTable({
    title: `分模型汇总 (${runLabel})`,
    headers: modelHeaders,
    rows: modelRows,
    aligns: ['left', 'right', 'right', 'right', 'left', 'right', 'right', 'right', 'right'],
  });

  const runHeaders = ['任务', '状态', '端到端', '调用耗时', '调用', '请求', '工具', '输入(新)', '缓存命中', '输出', '思考'];
  const runRows = hist.runs.map((run) => {
    const ru = run.stats.totals.usage;
    return [
      truncateDisplay(run.name, 36),
      run.status,
      formatDuration(run.stats.wallTimeSec),
      formatDuration(run.stats.totals.durationSec),
      String(run.stats.totals.callCount),
      formatCount(run.stats.totals.requestCount),
      formatCount(run.stats.totals.toolCount),
      formatTokens(ru.input_tokens),
      formatTokens(ru.cache_read_tokens),
      formatTokens(ru.output_tokens),
      formatTokens(ru.thinking_tokens),
    ];
  });
  const runTable = renderBoxTable({
    title: '历次任务 (Runs)',
    headers: runHeaders,
    rows: runRows,
    aligns: ['left', 'left', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
  });

  const pct = (v) => (v == null ? '-' : `${Math.round(v * 100)}%`);
  const parts = [modelTable, runTable];
  const rs = hist.reviewSummary;
  if (
    rs &&
    !(
      rs.auditedRuns === 0 &&
      rs.selfReviewMeasured === 0 &&
      rs.sourceGuardTotal === 0 &&
      rs.protectedAiRestoredTotal === 0 &&
      rs.diffTruncatedTotal === 0
    )
  ) {
    const reviewTable = renderBoxTable({
      title: 'Review 效能汇总 (Review Metrics)',
      headers: ['指标', '数值'],
      rows: [
        ['一审通过率 (Audit 1 APPROVE)', `${rs.audit1Approved}/${rs.auditedRuns} (${pct(rs.audit1ApproveRate)})`],
        ['多轮 Blocking 收敛', rs.multiRoundRuns > 0 ? `${rs.multiRoundStartBlocking} -> ${rs.multiRoundEndBlocking} (${pct(rs.blockingReductionRate)})` : '-'],
        ['Self-Review 实际改动率', rs.selfReviewMeasured > 0 ? `${rs.selfReviewChanged}/${rs.selfReviewMeasured} (${pct(rs.selfReviewEffectiveRate)})` : '-'],
        ['护栏触发 (越界 / 还原 / Diff截断)', `${rs.sourceGuardTotal} / ${rs.protectedAiRestoredTotal} / ${rs.diffTruncatedTotal}`],
      ],
      aligns: ['left', 'right'],
    });
    parts.push(reviewTable);
  }

  const lvs = hist.liveVerifySummary;
  if (lvs && lvs.measuredRuns > 0) {
    const lvUsage = lvs.usage || zeroUsage();
    const passRate = lvs.executedRuns > 0 ? lvs.passedRuns / lvs.executedRuns : null;
    const avgAttempts = lvs.executedRuns > 0 ? (lvs.totalAttempts / lvs.executedRuns).toFixed(1) : '-';
    const liveVerifyTable = renderBoxTable({
      title: 'Live Verify 效能汇总 (Live Verify Metrics)',
      headers: ['指标', '数值'],
      rows: [
        ['阶段 7 运行 (执行 / 跳过)', `${lvs.measuredRuns} (${lvs.executedRuns} / ${lvs.skippedRuns})`],
        ['Live Verify 通过率', `${lvs.passedRuns}/${lvs.executedRuns} (${pct(passRate)})`],
        ['平均尝试 / 修复轮次 / Triage', `${avgAttempts} / ${lvs.totalFixRounds} / ${lvs.totalTriageCount}`],
        ['输入门控暂停 / 原地等待次数', `${lvs.totalInputGatePauses || 0} / ${lvs.totalLiveVerifyWaits || 0}`],
        ['用例通过 / 失败 / 待处理', `${lvs.totalPassedCases} / ${lvs.totalFailedCases} / ${lvs.totalPendingCases}`],
        ['修复后增量审计 (APPROVE)', `${lvs.postLiveAuditRuns} (${lvs.postLiveAuditApproved})`],
        ['fix_post_live / DeskDive 降级', `${lvs.fixPostLiveRuns} / ${lvs.fallbackRuns}`],
        ['阶段 7 耗时 / 调用', `${formatDuration(lvs.durationSec)} / ${lvs.callCount}`],
        ...(normalizeCount(lvs.requestCount) !== null || normalizeCount(lvs.toolCount) !== null
          ? [['阶段 7 请求 / 工具', `${formatCount(lvs.requestCount)} / ${formatCount(lvs.toolCount)}`]]
          : []),
        ['阶段 7 Token (新输入/缓存/输出/思考)', `${formatTokens(lvUsage.input_tokens)} / ${formatTokens(lvUsage.cache_read_tokens)} / ${formatTokens(lvUsage.output_tokens)} / ${formatTokens(lvUsage.thinking_tokens)}`],
        ...(lvs.promotionRuns > 0
          ? [['自动晋升 (运行 / 用例 / Core / 夹具 / 敏感拦截)', `${lvs.promotionRuns} / ${lvs.promotedCases} / ${lvs.promotedCoreAdditions} / ${lvs.promotedFixtures} / ${lvs.promotedSkippedSecrets}`]]
          : []),
      ],
      aligns: ['left', 'right'],
    });
    parts.push(liveVerifyTable);
  }

  return parts.join('\n\n');
}

