import fs from 'node:fs';
import path from 'node:path';
import {
  getIntrospectJobsDir,
  getIntrospectReportsDir,
  getProposalsPath,
  getTelemetryLedgerPath,
  getUserConfigPath,
  readUserConfig,
  resolveSuperOrchHome,
} from './paths.mjs';
import {
  listProposals,
  readProposals,
  readTelemetryRecords,
  PROPOSAL_STATUSES,
} from './store.mjs';

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function round2(value) {
  return Math.round(num(value) * 100) / 100;
}

function parseTimeFilter(value, now, label = 'filter') {
  if (value === null || value === undefined || value === '') return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const rel = raw.toLowerCase().match(/^(\d+(?:\.\d+)?)([smhd]?)$/);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2] || 'd';
    const ms =
      unit === 's'
        ? amount * 1000
        : unit === 'm'
          ? amount * 60_000
          : unit === 'h'
            ? amount * 3_600_000
            : amount * 86_400_000;
    return new Date(now.getTime() - ms);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid --${label} value "${value}". Expected duration like 7d/24h or ISO date.`);
  }
  return parsed;
}

function aggregateGroup(groupRuns) {
  const runs = groupRuns.length;
  const completed = groupRuns.filter((r) => r.status === 'completed').length;
  const failed = groupRuns.filter((r) => r.status === 'failed').length;
  const circuitBroken = groupRuns.filter((r) => r.status === 'circuit_broken').length;
  const healthSum = groupRuns.reduce((sum, r) => sum + num(r.healthScore), 0);
  const wallSum = groupRuns.reduce((sum, r) => sum + num(r.metrics?.wallTimeSec), 0);
  const activeSum = groupRuns.reduce((sum, r) => sum + num(r.metrics?.activeDurationSec), 0);
  const tokensSum = groupRuns.reduce((sum, r) => sum + num(r.metrics?.totalTokens), 0);
  const anomalyCounts = {};
  for (const record of groupRuns) {
    for (const anomaly of Array.isArray(record.anomalies) ? record.anomalies : []) {
      if (!anomaly?.code) continue;
      anomalyCounts[anomaly.code] = (anomalyCounts[anomaly.code] || 0) + 1;
    }
  }
  return {
    runs,
    completed,
    failed,
    circuitBroken,
    avgHealthScore: runs > 0 ? round2(healthSum / runs) : 0,
    avgWallTimeSec: runs > 0 ? round2(wallSum / runs) : 0,
    avgActiveDurationSec: runs > 0 ? round2(activeSum / runs) : 0,
    totalTokens: Math.round(tokensSum),
    avgTokens: runs > 0 ? round2(tokensSum / runs) : 0,
    failureRate: runs > 0 ? round2((failed + circuitBroken) / runs) : 0,
    anomalyCounts,
  };
}

export function computeRetroSummary(opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const homeDir = opts.homeDir;
  const allRecords = Array.isArray(opts.records)
    ? opts.records
    : readTelemetryRecords({ homeDir, allEvents: Boolean(opts.allEvents) });

  const lastCutoff = parseTimeFilter(opts.last, now, 'last');
  const sinceCutoff = parseTimeFilter(opts.since, now, 'since');
  if (opts.status && !PROPOSAL_STATUSES.includes(String(opts.status))) {
    throw new Error(`Invalid --status value "${opts.status}". Allowed: ${PROPOSAL_STATUSES.join(', ')}`);
  }
  const cutoff =
    lastCutoff && sinceCutoff
      ? new Date(Math.max(lastCutoff.getTime(), sinceCutoff.getTime()))
      : lastCutoff || sinceCutoff;

  let effectiveRepo = opts.repo ? String(opts.repo) : null;
  if (!opts.allRepos && !effectiveRepo && opts.cwd) {
    effectiveRepo = path.basename(path.resolve(opts.cwd));
  }

  const records = allRecords.filter((record) => {
    if (!record || typeof record !== 'object') return false;
    if (effectiveRepo) {
      if (String(record.repoName || '').toLowerCase() !== effectiveRepo.toLowerCase()) {
        return false;
      }
    }
    if (cutoff) {
      const at = new Date(record.recordedAt || 0).getTime();
      if (!Number.isFinite(at) || at < cutoff.getTime()) return false;
    }
    return true;
  });

  const totalRuns = records.length;
  const completed = records.filter((r) => r.status === 'completed').length;
  const failed = records.filter((r) => r.status === 'failed').length;
  const circuitBroken = records.filter((r) => r.status === 'circuit_broken').length;
  const other = totalRuns - completed - failed - circuitBroken;
  const healthScores = records.map((r) => num(r.healthScore));
  const avgHealthScore =
    healthScores.length > 0 ? round2(healthScores.reduce((a, b) => a + b, 0) / healthScores.length) : 0;
  const totalWallTimeSec = round2(
    records.reduce((sum, r) => sum + num(r.metrics?.wallTimeSec), 0),
  );
  const totalActiveDurationSec = round2(
    records.reduce((sum, r) => sum + num(r.metrics?.activeDurationSec), 0),
  );
  const totalHumanWaitSec = round2(
    records.reduce((sum, r) => sum + num(r.metrics?.humanWaitSec), 0),
  );
  const totalTokens = Math.round(
    records.reduce((sum, r) => sum + num(r.metrics?.totalTokens), 0),
  );
  const totalWastedTokens = Math.round(
    records.reduce((sum, r) => sum + num(r.metrics?.wastedTokens), 0),
  );

  const anomalyMap = new Map();
  for (const record of records) {
    for (const anomaly of Array.isArray(record.anomalies) ? record.anomalies : []) {
      if (!anomaly?.code) continue;
      const entry = anomalyMap.get(anomaly.code) || {
        code: anomaly.code,
        count: 0,
        high: 0,
        medium: 0,
        low: 0,
        dimension: anomaly.dimension || null,
      };
      entry.count += 1;
      if (anomaly.severity === 'high' || anomaly.severity === 'medium' || anomaly.severity === 'low') {
        entry[anomaly.severity] += 1;
      }
      if (!entry.dimension && anomaly.dimension) entry.dimension = anomaly.dimension;
      anomalyMap.set(anomaly.code, entry);
    }
  }
  const topAnomalies = [...anomalyMap.values()].sort(
    (a, b) => b.count - a.count || b.high - a.high || a.code.localeCompare(b.code),
  );

  const versionGroups = new Map();
  const repoGroups = new Map();
  for (const record of records) {
    const versionKey = record.workflowVersion ? String(record.workflowVersion) : 'unknown';
    if (!versionGroups.has(versionKey)) versionGroups.set(versionKey, []);
    versionGroups.get(versionKey).push(record);
    const repoKey = record.repoName ? String(record.repoName) : 'unknown';
    if (!repoGroups.has(repoKey)) repoGroups.set(repoKey, []);
    repoGroups.get(repoKey).push(record);
  }
  const byVersion = {};
  for (const [version, group] of versionGroups.entries()) {
    byVersion[version] = {
      workflowVersion: version === 'unknown' ? null : version,
      workflowCommits: [
        ...new Set(group.map((r) => r.workflowCommit).filter(Boolean).map(String)),
      ],
      ...aggregateGroup(group),
    };
  }
  const byRepo = {};
  for (const [repoName, group] of repoGroups.entries()) {
    byRepo[repoName] = {
      repoName,
      ...aggregateGroup(group),
    };
  }

  const allProposals = readProposals({ homeDir });
  const statusCounts = { open: 0, accepted: 0, dismissed: 0, implemented: 0 };
  const openByPriority = { P0: 0, P1: 0, P2: 0 };
  for (const proposal of allProposals) {
    if (statusCounts[proposal.status] != null) statusCounts[proposal.status] += 1;
    if (proposal.status === 'open' && openByPriority[proposal.priority] != null) {
      openByPriority[proposal.priority] += 1;
    }
  }
  const visibleProposals = listProposals({
    homeDir,
    includeDismissed: Boolean(opts.all || opts.includeDismissed),
    status: opts.status || null,
  });

  const recentRuns = records.slice(-10).map((record) => ({
    runId: record.runId || null,
    status: record.status || null,
    repoName: record.repoName || null,
    slug: record.slug || null,
    workflowVersion: record.workflowVersion || null,
    workflowCommit: record.workflowCommit || null,
    healthScore: record.healthScore ?? null,
    deltaCycle: record.deltaCycle ?? 0,
    recordedAt: record.recordedAt || null,
    archivePath: record.archivePath || null,
  }));

  return {
    generatedAt: now.toISOString(),
    filters: {
      last: opts.last ?? null,
      since: opts.since ?? null,
      repo: effectiveRepo,
      allRepos: Boolean(opts.allRepos),
      byVersion: Boolean(opts.byVersion),
      all: Boolean(opts.all),
      cutoff: cutoff ? cutoff.toISOString() : null,
    },
    totalRuns,
    completed,
    failed,
    circuitBroken,
    other,
    avgHealthScore,
    totalWallTimeSec,
    totalActiveDurationSec,
    totalHumanWaitSec,
    totalTokens,
    totalWastedTokens,
    avgTokens: totalRuns > 0 ? round2(totalTokens / totalRuns) : 0,
    failureRate: totalRuns > 0 ? round2((failed + circuitBroken) / totalRuns) : 0,
    anomalyCounts: Object.fromEntries(topAnomalies.map((a) => [a.code, a.count])),
    topAnomalies,
    byVersion,
    byRepo,
    repos: [...repoGroups.keys()],
    versions: [...versionGroups.keys()],
    recentRuns,
    proposals: {
      total: allProposals.length,
      visible: visibleProposals.length,
      hiddenDismissed: allProposals.filter((p) => p.status === 'dismissed').length,
      open: statusCounts.open,
      accepted: statusCounts.accepted,
      dismissed: statusCounts.dismissed,
      implemented: statusCounts.implemented,
      openByPriority,
      items: visibleProposals,
    },
  };
}

export function renderRetroSummary(summary) {
  const s = summary || {};
  const lines = [];
  lines.push('Super-Orch Retro Summary');
  const scopeBits = [`runs=${s.totalRuns ?? 0}`];
  if (s.filters?.repo) scopeBits.push(`repo=${s.filters.repo}`);
  if (s.filters?.allRepos) scopeBits.push('allRepos=true');
  if (s.filters?.last) scopeBits.push(`last=${s.filters.last}`);
  if (s.filters?.since) scopeBits.push(`since=${s.filters.since}`);
  lines.push(`范围: ${scopeBits.join(' · ')}`);
  lines.push(
    `状态: completed=${s.completed ?? 0} · failed=${s.failed ?? 0} · circuit_broken=${s.circuitBroken ?? 0} · other=${s.other ?? 0} · failureRate=${Math.round(num(s.failureRate) * 100)}%`,
  );
  lines.push(
    `健康分: avg=${s.avgHealthScore ?? 0}/100 · 耗时: wall=${s.totalWallTimeSec ?? 0}s · active=${s.totalActiveDurationSec ?? 0}s · humanWait=${s.totalHumanWaitSec ?? 0}s`,
  );
  lines.push(
    `Token: total=${s.totalTokens ?? 0} · avg=${s.avgTokens ?? 0} · wasted=${s.totalWastedTokens ?? 0}`,
  );
  const top = Array.isArray(s.topAnomalies) ? s.topAnomalies.slice(0, 6) : [];
  lines.push(
    `异常 Top: ${
      top.length > 0
        ? top.map((a) => `${a.code}×${a.count} (high=${a.high}, medium=${a.medium}, low=${a.low})`).join(' · ')
        : 'none'
    }`,
  );
  const versionEntries = Object.values(s.byVersion || {});
  if (versionEntries.length > 0) {
    lines.push(
      `版本分布 (${versionEntries.length}): ${
        s.filters?.byVersion
          ? ''
          : versionEntries
              .map((v) => `${v.workflowVersion || 'unknown'}×${v.runs} (avgHealth=${v.avgHealthScore})`)
              .join(' · ')
      }`,
    );
    if (s.filters?.byVersion) {
      for (const v of versionEntries) {
        lines.push(
          `  - version=${v.workflowVersion || 'unknown'}${v.workflowCommits?.length ? ` commit=${v.workflowCommits.join(',')}` : ''}: runs=${v.runs}, ok=${v.completed}, failed=${v.failed}, broken=${v.circuitBroken}, avgHealth=${v.avgHealthScore}, failureRate=${Math.round(num(v.failureRate) * 100)}%, avgWall=${v.avgWallTimeSec}s, avgTokens=${v.avgTokens}`,
        );
      }
    }
  }
  const repoEntries = Object.values(s.byRepo || {});
  if (repoEntries.length > 1 || s.filters?.allRepos) {
    lines.push(
      `仓库分布 (${repoEntries.length}): ${repoEntries
        .map((r) => `${r.repoName}×${r.runs} (avgHealth=${r.avgHealthScore})`)
        .join(' · ')}`,
    );
  }
  const p = s.proposals || {};
  lines.push(
    `提案: total=${p.total ?? 0} · visible=${p.visible ?? 0} · open=${p.open ?? 0} (P0=${p.openByPriority?.P0 ?? 0}, P1=${p.openByPriority?.P1 ?? 0}, P2=${p.openByPriority?.P2 ?? 0}) · accepted=${p.accepted ?? 0} · implemented=${p.implemented ?? 0} · dismissed=${p.dismissed ?? 0}${p.hiddenDismissed ? ` (hiddenDismissed=${p.hiddenDismissed})` : ''}`,
  );
  const items = Array.isArray(p.items) ? p.items.slice(0, 8) : [];
  for (const item of items) {
    lines.push(
      `  - [${item.priority || 'P2'}/${item.status || 'open'}×${item.occurrences ?? 1}] ${item.id || 'n/a'} ${item.title || '(untitled)'} (target=${item.targetModule || 'workflow/general'})`,
    );
  }
  if (s.recentRuns?.length > 0) {
    lines.push('最近运行:');
    for (const r of s.recentRuns.slice(-5)) {
      lines.push(
        `  - ${r.runId || 'n/a'} status=${r.status || 'n/a'} health=${r.healthScore ?? 'n/a'} version=${r.workflowVersion || 'n/a'}${r.workflowCommit ? `@${r.workflowCommit}` : ''} repo=${r.repoName || 'n/a'} at=${r.recordedAt || 'n/a'}`,
      );
    }
  }
  return lines.join('\n');
}

export function getRetroStatus(opts = {}) {
  const homeDir = resolveSuperOrchHome({ homeDir: opts.homeDir });
  const ledgerPath = getTelemetryLedgerPath({ homeDir });
  const proposalsPath = getProposalsPath({ homeDir });
  const jobsDir = getIntrospectJobsDir({ homeDir });
  const reportsDir = getIntrospectReportsDir({ homeDir });
  const configPath = getUserConfigPath({ homeDir });
  const records = readTelemetryRecords({ homeDir });
  const allProposals = readProposals({ homeDir });
  const visibleProposals = listProposals({
    homeDir,
    includeDismissed: Boolean(opts.all),
    status: opts.status || null,
  });
  if (opts.status && !PROPOSAL_STATUSES.includes(String(opts.status))) {
    throw new Error(`Invalid --status value "${opts.status}". Allowed: ${PROPOSAL_STATUSES.join(', ')}`);
  }
  const jobs = [];
  try {
    if (fs.existsSync(jobsDir)) {
      for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const jobPath = path.join(jobsDir, entry.name, 'job.json');
        if (!fs.existsSync(jobPath)) continue;
        try {
          const job = JSON.parse(fs.readFileSync(jobPath, 'utf8').replace(/^\uFEFF/, ''));
          if (job && typeof job === 'object') {
            jobs.push({
              jobId: job.jobId || entry.name,
              runId: job.runId || null,
              slug: job.slug || null,
              status: job.status || 'unknown',
              createdAt: job.createdAt || null,
              updatedAt: job.updatedAt || null,
              finishedAt: job.finishedAt || null,
              reportPath: job.reportPath || null,
              error: job.error || null,
            });
          }
        } catch {
          // ignore unreadable job metadata
        }
      }
    }
  } catch {
    // ignore jobs scan failure
  }
  jobs.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  const jobCounts = { pending: 0, running: 0, done: 0, failed: 0, other: 0 };
  for (const job of jobs) {
    if (job.status === 'pending') jobCounts.pending += 1;
    else if (job.status === 'running') jobCounts.running += 1;
    else if (job.status === 'done') jobCounts.done += 1;
    else if (job.status === 'failed') jobCounts.failed += 1;
    else jobCounts.other += 1;
  }
  let reportFiles = [];
  try {
    if (fs.existsSync(reportsDir)) {
      reportFiles = fs.readdirSync(reportsDir).filter((name) => name.endsWith('.md'));
    }
  } catch {
    reportFiles = [];
  }
  const userConfig = readUserConfig({ homeDir });
  return {
    home: homeDir,
    paths: {
      config: configPath,
      ledger: ledgerPath,
      proposals: proposalsPath,
      jobsDir,
      reportsDir,
    },
    ledgerExists: fs.existsSync(ledgerPath),
    totalRuns: records.length,
    latestRun: records.length > 0 ? records[records.length - 1] : null,
    jobs: {
      total: jobs.length,
      ...jobCounts,
      recent: jobs.slice(0, 10),
      list: jobs,
    },
    jobCounts: { total: jobs.length, ...jobCounts },
    reports: {
      count: reportFiles.length,
      recent: reportFiles.sort().slice(-5).reverse(),
    },
    proposals: visibleProposals,
    proposalCounts: {
      total: allProposals.length,
      visible: visibleProposals.length,
      hiddenDismissed:
        Boolean(opts.all) || opts.status === 'dismissed'
          ? 0
          : allProposals.filter((p) => p.status === 'dismissed').length,
      open: allProposals.filter((p) => p.status === 'open').length,
      accepted: allProposals.filter((p) => p.status === 'accepted').length,
      dismissed: allProposals.filter((p) => p.status === 'dismissed').length,
      implemented: allProposals.filter((p) => p.status === 'implemented').length,
    },
    userConfig,
    effectiveIntrospect: userConfig.introspect || 'local',
  };
}
