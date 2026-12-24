import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG,
  DEFAULT_STAGE_CODER_EFFORT,
  mergeResumeConfig,
  resolveConfig,
} from '../src/config.mjs';
import {
  appendCall,
  computeRunStats,
} from '../src/stats.mjs';
import { normalizeCallRecord } from '../src/stats/compute-run.mjs';
import {
  createInitialState,
  generateRunId,
  loadState,
} from '../src/state.mjs';
import { initializePipelineState } from '../src/pipeline/runtime/state-init.mjs';
import {
  analyzeRunIntrospection,
  appendTelemetryRecord,
  backfillArchives,
  runLayer1Introspection,
  capTextBytes,
  computeRetroSummary,
  exportAnonymousIssue,
  getIntrospectJobsDir,
  getRetroStatus,
  getTelemetryLedgerPath,
  getWorkflowBuildInfo,
  isWhitelistedSelfPath,
  listProposals,
  parseIntrospectModelOutput,
  prepareIntrospectJobSnapshot,
  readProposals,
  readTelemetryRecords,
  readUserConfig,
  renderIntrospectDigest,
  renderIntrospectSummaryMarkdown,
  renderRetroSummary,
  runIntrospectJob,
  sanitizeArtifactForIntrospect,
  setUserConfigValue,
  shouldTriggerLayer2,
  spawnIntrospectWorker,
  unsetUserConfigValue,
  updateProposalStatus,
  upsertProposals,
  writeUserConfig,
} from '../src/introspect.mjs';
import { handleRetroCli } from '../src/cli/retro-cli.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { createLogger } from '../src/state.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import { getRuntimePath } from '../src/paths.mjs';
import { makeFakeOrca, makeTempGitRepo } from './helpers/core-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const binPath = path.join(repoRoot, 'bin', 'super-orch.mjs');

function makeTempDir(prefix = 'super-orch-introspect-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRemoveDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows best-effort cleanup
  }
}

function makeFakeLogger(dir) {
  const entries = [];
  const record = (level) => (msg) => {
    entries.push({ level, msg: String(msg ?? '') });
  };
  return {
    entries,
    logger: {
      info: record('INFO'),
      warn: record('WARN'),
      err: record('ERR'),
      ok: record('OK'),
      step: record('STEP'),
      block: record('BLOCK'),
      raw: record('RAW'),
      bell: () => true,
    },
  };
}

function makeWorkspaceWithRuntime(prefix = 'super-orch-ws-') {
  const dir = makeTempDir(prefix);
  const runtimeDir = path.join(dir, '.super-orch', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  return { dir, runtimeDir };
}

function makeRichFailedState(overrides = {}) {
  const now = Date.now();
  const startedAt = new Date(now - 1200_000).toISOString();
  const finishedAt = new Date(now).toISOString();
  return {
    runId: '20260101-010203-abcdef',
    deltaCycle: 1,
    status: 'failed',
    mode: 'from-plan',
    slug: 'secret-feature-slug',
    startedAt,
    finishedAt,
    workflowVersion: '0.1.0',
    workflowCommit: 'abc1234',
    config: {
      neoModel: 'gemini-4-neon-high',
      neoEffort: 'high',
      coderModel: 'opencode-go/deepseek-v4.1-flash',
      coderEffort: 'max',
      maxReplans: 1,
      maxAuditRounds: 3,
      liveVerify: true,
    },
    humanWaitSec: 0,
    steps: {
      implement: { runner: 'opencode', durationSec: 60, usage: { total_tokens: 4000 } },
      audit_1: { runner: 'agy', durationSec: 20, verdict: 'RE_REVIEW', blockingCount: 5 },
      audit_2: { runner: 'agy', durationSec: 15, verdict: 'APPROVE' },
      audit_3: { runner: 'agy', durationSec: 15, verdict: 'RE_REVIEW' },
    },
    calls: [
      {
        step: 'implement',
        stage: 'implement',
        runner: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        effort: 'max',
        sessionReused: false,
        errorCategory: null,
        kind: 'model',
        attempt: 0,
        durationSec: 60,
        ok: true,
        usage: {
          input_tokens: 1500,
          output_tokens: 100,
          thinking_tokens: 700,
          cache_read_tokens: 0,
          total_tokens: 2300,
        },
        requestCount: 1,
        toolCount: 25,
      },
      {
        step: 'implement',
        stage: 'implement',
        runner: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        effort: 'max',
        sessionReused: true,
        errorCategory: 'timeout_hard',
        kind: 'model',
        attempt: 1,
        durationSec: 60,
        ok: false,
        usage: {
          input_tokens: 2600,
          output_tokens: 100,
          thinking_tokens: 300,
          cache_read_tokens: 0,
          total_tokens: 3000,
        },
        requestCount: 1,
        toolCount: 25,
      },
      {
        step: 'audit_1',
        stage: 'audit_1',
        runner: 'agy',
        model: 'gemini-4-neon-high',
        effort: 'high',
        sessionReused: false,
        errorCategory: null,
        kind: 'model',
        attempt: 0,
        durationSec: 20,
        ok: true,
        usage: {
          input_tokens: 8400,
          output_tokens: 100,
          thinking_tokens: 500,
          cache_read_tokens: 0,
          total_tokens: 9000,
        },
        requestCount: 1,
        toolCount: 0,
      },
      {
        step: 'verify',
        stage: 'verify',
        runner: 'verify',
        model: 'local-verify',
        kind: 'verify',
        attempt: 0,
        durationSec: 90,
        ok: true,
      },
    ],
    replanCount: 1,
    replans: [{ stage: 'implement', decision: 'PATCH_PLAN', rootCause: 'plan missed edge case' }],
    auditRounds: [{ round: 1 }, { round: 2 }, { round: 3 }],
    audit1Verdict: 'RE_REVIEW',
    audit1BlockingCount: 5,
    reviewMetrics: {
      selfReviewChangedFiles: 2,
      selfReviewVerifySkipped: true,
      sourceGuardTriggered: 1,
      protectedAiRestoredCount: 0,
    },
    liveVerifyProgress: { attempts: 3, fixRoundsRun: 3, totalFixRoundsRun: 3, triageCount: 3 },
    liveVerifyStatus: 'failed',
    steeringCount: 2,
    steeringHistory: [{ changeType: 'delta_implement', clearedSteps: ['implement', 'self_review'] }],
    errorHistory: [{ message: 'failed see src/business/orders.ts' }],
    archiveDir: '.super-orch/runtime/archive/20260101-010203-secret-feature-slug',
    ...overrides,
  };
}

test('package metadata & test preload isolation are wired', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.repository?.url, 'https://github.com/hss01248/super-orch.git');
  assert.equal(
    pkg.scripts?.test,
    'node --import ./test/helpers/test-env-setup.mjs --test test/*.test.mjs',
  );
  const home = process.env.SUPER_ORCH_HOME;
  assert.ok(home && home.startsWith(os.tmpdir()), 'expected preloaded temp SUPER_ORCH_HOME');
  assert.ok(fs.existsSync(home), 'preloaded temp SUPER_ORCH_HOME must exist');

  const isolated = spawnSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(path.join(repoRoot, 'test', 'helpers', 'test-env-setup.mjs')).href,
      '--input-type=module',
      '-e',
      "import fs from 'node:fs'; console.log(JSON.stringify({ home: process.env.SUPER_ORCH_HOME, exists: fs.existsSync(process.env.SUPER_ORCH_HOME) }));",
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, SUPER_ORCH_HOME: '' } },
  );
  assert.equal(isolated.status, 0, isolated.stderr);
  const parsed = JSON.parse(isolated.stdout.trim());
  assert.ok(parsed.home.startsWith(os.tmpdir()));
  assert.ok(parsed.home.includes('super-orch-home-test-'));
  assert.equal(parsed.exists, true);
  assert.equal(fs.existsSync(parsed.home), false, 'temp home should be cleaned on exit');
});

test('user config whitelist, atomic writes, workflow build info, and config precedence', async () => {
  const dir = makeTempDir('super-orch-config-test-');
  const home = makeTempDir('super-orch-home-config-');
  const prevHome = process.env.SUPER_ORCH_HOME;
  process.env.SUPER_ORCH_HOME = home;
  try {
    assert.equal(DEFAULT_CONFIG.introspect, 'local');
    assert.equal(DEFAULT_STAGE_CODER_EFFORT.introspect, 'high');
    const defaultCfg = resolveConfig(dir);
    assert.equal(defaultCfg.introspect, 'local');

    assert.equal(writeUserConfig({ introspect: 'auto', evil: 'x' }).evil, undefined);
    assert.deepEqual(readUserConfig(), { introspect: 'auto' });
    assert.throws(() => setUserConfigValue('evil', 1), /Unknown user config key/);
    setUserConfigValue('introspectTimeoutMs', 12345);
    setUserConfigValue('introspectEffort', 'high');
    assert.deepEqual(readUserConfig(), {
      introspect: 'auto',
      introspectTimeoutMs: 12345,
      introspectEffort: 'high',
    });
    unsetUserConfigValue('introspectEffort');
    assert.equal(readUserConfig().introspectEffort, undefined);

    assert.equal(resolveConfig(dir).introspect, 'auto');
    assert.equal(resolveConfig(dir, { introspect: 'off' }).introspect, 'off');
    assert.equal(resolveConfig(dir, { introspect: 'invalid-mode' }).introspect, 'local');
    assert.throws(() => setUserConfigValue('introspect', 'autoo'), /Invalid introspect mode/);
    assert.throws(() => setUserConfigValue('introspectEffort', 'turbo'), /Invalid introspectEffort/);
    assert.throws(() => setUserConfigValue('introspectTimeoutMs', 50), /Invalid introspectTimeoutMs/);
    assert.throws(() => setUserConfigValue('introspectRepoUrl', 'ftp://example.com'), /Invalid introspectRepoUrl/);

    fs.mkdirSync(path.join(dir, '.super-orch', 'runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.super-orch', 'runtime', 'flow.json'),
      JSON.stringify({ introspect: 'always', introspectEffort: 'low' }),
      'utf8',
    );
    const fromFlow = resolveConfig(dir);
    assert.equal(fromFlow.introspect, 'always', 'flow.json must override user config');
    assert.equal(fromFlow.introspectEffort, 'low');
    assert.equal(resolveConfig(dir, { introspect: 'off' }).introspect, 'off', 'CLI overrides flow.json');

    // Resume snapshot restores saved introspect config above user config.
    const resumed = mergeResumeConfig(dir, { ...defaultCfg, introspect: 'always', introspectEffort: 'high' }, {});
    assert.equal(resumed.introspect, 'always');
    assert.equal(resumed.introspectEffort, 'high');

    const build = getWorkflowBuildInfo();
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(build.workflowVersion, pkg.version);
    assert.ok(build.workflowCommit === null || /^[0-9a-f]{4,40}$/i.test(build.workflowCommit));
  } finally {
    process.env.SUPER_ORCH_HOME = prevHome;
    safeRemoveDir(dir);
    safeRemoveDir(home);
  }
});

test('state metadata enrichment, resume runId/wait accumulation, and call metadata preservation', () => {
  const dir = makeTempDir('super-orch-state-test-');
  const { dir: ws, runtimeDir } = makeWorkspaceWithRuntime('super-orch-state-ws-');
  try {
    const id1 = generateRunId();
    const id2 = generateRunId();
    assert.match(id1, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.notEqual(id1, id2);

    const cfg = resolveConfig(ws, { introspect: 'auto' });
    const state = createInitialState(cfg, { task: 't', mode: 'from-plan' });
    assert.match(state.runId, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.ok(state.workflowVersion);
    assert.ok(state.workflowCommit === null || typeof state.workflowCommit === 'string');
    assert.equal(state.humanWaitSec, 0);
    assert.equal(state.pausedAt, null);
    assert.equal(state.introspect, null);

    const withCall = { calls: [] };
    const record = appendCall(withCall, {
      step: 'implement',
      stage: 'implement',
      runner: 'opencode',
      model: 'm',
      effort: 'high',
      sessionReused: true,
      errorCategory: 'timeout_hard',
      kind: 'model',
      attempt: 0,
      durationSec: 10,
      ok: false,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    });
    assert.equal(record.effort, 'high');
    assert.equal(record.sessionReused, true);
    assert.equal(record.errorCategory, 'timeout_hard');
    const normalizedLegacy = normalizeCallRecord(
      { step: 'legacy', runner: 'opencode', kind: 'model', ok: true },
      0,
    );
    assert.equal(normalizedLegacy.effort, null);
    assert.equal(normalizedLegacy.sessionReused, false);
    assert.equal(normalizedLegacy.errorCategory, null);
    const stats = computeRunStats(withCall);
    assert.equal(stats.calls[0].effort, 'high');
    assert.equal(stats.calls[0].sessionReused, true);
    assert.equal(stats.calls[0].errorCategory, 'timeout_hard');

    // Legacy state without runId/workflow metadata accumulates paused wait on --resume.
    const pausedAt = new Date(Date.now() - 5000).toISOString();
    const legacyState = {
      version: 1,
      status: 'running',
      mode: 'from-plan',
      task: 'legacy',
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
      finishedAt: null,
      pausedAt,
      humanWaitSec: 2,
      deltaCycle: 2,
      completedSteps: [],
      steps: {},
      calls: [],
      errorHistory: [],
      config: { ...DEFAULT_CONFIG },
    };
    fs.writeFileSync(path.join(runtimeDir, 'state.json'), JSON.stringify(legacyState, null, 2), 'utf8');
    const { logger } = makeFakeLogger(dir);
    const ctx = {
      cwd: ws,
      config: resolveConfig(ws),
      mode: 'resume',
      task: '',
      prdSourcePath: null,
      resume: true,
      force: false,
      git: { isGitRepo: () => false },
      orca: makeFakeOrca(),
      logger,
      planPath: path.join(runtimeDir, 'plan.md'),
      taskPath: path.join(runtimeDir, 'task.md'),
      prdPath: path.join(runtimeDir, 'prd.md'),
      prdFileExists: () => false,
      getLocalLiveExcludes: () => [],
      clearStaleLiveVerifyBlocker: () => false,
    };
    initializePipelineState(ctx);
    const resumed = ctx.state;
    assert.match(resumed.runId, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.equal(resumed.workflowVersion, getWorkflowBuildInfo().workflowVersion);
    assert.ok(resumed.humanWaitSec >= 5.5, `expected accumulated wait, got ${resumed.humanWaitSec}`);
    assert.equal(resumed.pausedAt, null);
    assert.equal(resumed.deltaCycle, 2);
    const firstRunId = resumed.runId;

    // Saving and resuming again preserves runId.
    fs.writeFileSync(path.join(runtimeDir, 'state.json'), JSON.stringify(resumed, null, 2), 'utf8');
    const ctx2 = { ...ctx, config: resolveConfig(ws) };
    initializePipelineState(ctx2);
    assert.equal(ctx2.state.runId, firstRunId);
  } finally {
    safeRemoveDir(dir);
    safeRemoveDir(ws);
  }
});

test('Layer 1 deterministic analysis covers anomaly codes, health score, trigger modes, and renderers', () => {
  const state = makeRichFailedState();
  const analysis = analyzeRunIntrospection(state, {
    cwd: path.join(os.tmpdir(), 'acme-repo'),
    config: { ...state.config, introspect: 'auto' },
  });
  const codes = new Set(analysis.anomalies.map((a) => a.code));
  const expectedCodes = [
    'wall_vs_active_gap',
    'verify_bottleneck',
    'stage_outlier',
    'retry_overhead',
    'thinking_bloat',
    'cache_miss_heavy',
    'tool_chatter',
    'neo_quota_skew',
    'wasted_token_ratio',
    'self_review_miss',
    'audit_slow_converge',
    'plan_escape',
    'guard_violation',
    'live_verify_churn',
    'steering_rework',
  ];
  for (const code of expectedCodes) {
    assert.ok(codes.has(code), `missing anomaly ${code}; got ${[...codes].join(',')}`);
  }
  for (const anomaly of analysis.anomalies) {
    assert.ok(['time', 'token', 'quality'].includes(anomaly.dimension));
    assert.ok(['high', 'medium', 'low'].includes(anomaly.severity));
    assert.ok(typeof anomaly.code === 'string' && typeof anomaly.message === 'string');
    assert.ok(anomaly.evidence && typeof anomaly.evidence === 'object');
  }
  assert.ok(analysis.healthScore >= 0 && analysis.healthScore <= 100);
  assert.ok(analysis.healthScore < 100);
  assert.equal(analysis.metrics.retryCount, 1);
  assert.equal(analysis.metrics.replanCount, 1);
  assert.equal(analysis.metrics.auditRounds, 3);
  assert.equal(analysis.metrics.guardViolations, 1);
  assert.equal(analysis.metrics.humanWaitSec, 0);
  assert.ok(Array.isArray(analysis.metrics.stages) && analysis.metrics.stages.length > 0);
  assert.equal(analysis.deepTrigger.shouldRun, true);
  assert.ok(analysis.deepTrigger.reasons.length > 0);
  assert.equal(shouldTriggerLayer2({ introspect: 'auto' }, analysis), true);
  assert.equal(shouldTriggerLayer2({ introspect: 'local' }, analysis), false);
  assert.equal(shouldTriggerLayer2({ introspect: 'off' }, analysis), false);
  assert.equal(shouldTriggerLayer2({ introspect: 'always' }, analysis), true);

  const digest = renderIntrospectDigest(analysis, { jobId: 'job-1', mode: 'auto' });
  const digestLines = digest.split('\n');
  assert.ok(digestLines.length >= 3 && digestLines.length <= 5);
  assert.match(digest, /jobId=job-1/);
  const md = renderIntrospectSummaryMarkdown(analysis);
  assert.match(md, /^## Workflow Introspection/m);
  assert.match(md, /Health Score/);

  const cleanState = {
    runId: '20260101-000000-111111',
    status: 'completed',
    startedAt: new Date(Date.now() - 5000).toISOString(),
    finishedAt: new Date().toISOString(),
    humanWaitSec: 0,
    config: { ...DEFAULT_CONFIG },
    steps: {},
    calls: [
      {
        step: 'implement',
        stage: 'implement',
        runner: 'opencode',
        model: 'm',
        kind: 'model',
        attempt: 0,
        durationSec: 1,
        ok: true,
        usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 10, cache_read_tokens: 70, total_tokens: 160 },
        requestCount: 1,
        toolCount: 2,
      },
    ],
    replans: [],
    steeringHistory: [],
  };
  const clean = analyzeRunIntrospection(cleanState, { cwd: process.cwd(), config: { introspect: 'auto' } });
  assert.equal(clean.anomalies.length, 0, JSON.stringify(clean.anomalies));
  assert.equal(clean.healthScore, 100);
  assert.equal(clean.deepTrigger.shouldRun, false);
  assert.equal(shouldTriggerLayer2({ introspect: 'auto' }, clean), false);
  assert.equal(
    analyzeRunIntrospection(cleanState, { cwd: process.cwd(), config: { introspect: 'always' } }).deepTrigger
      .shouldRun,
    true,
  );
    assert.equal(
      analyzeRunIntrospection(cleanState, { cwd: process.cwd(), config: { introspect: 'local' } }).deepTrigger
        .shouldRun,
      false,
    );

  // Real pipeline shape: self-review ran (boolean changed flag, verify not skipped) yet Audit 1 found blockers.
  const realSelfReviewState = makeRichFailedState({
    reviewMetrics: {
      selfReviewChangedFiles: true,
      selfReviewVerifySkipped: false,
      sourceGuardTriggered: 0,
      protectedAiRestoredCount: 0,
    },
    audit1BlockingCount: 2,
  });
  const realSelfReview = analyzeRunIntrospection(realSelfReviewState, {
    cwd: process.cwd(),
    config: { ...realSelfReviewState.config, introspect: 'auto' },
  });
  assert.ok(
    realSelfReview.anomalies.some((item) => item.code === 'self_review_miss'),
    'self_review_miss must fire when self-review ran and Audit 1 still found blockers',
  );
});

test('Layer 1 wastedTokens counts failed retries once and stays bounded by totalTokens', () => {
  const state = {
    runId: '20260101-070809-cccccc',
    status: 'completed',
    startedAt: new Date(Date.now() - 3000).toISOString(),
    finishedAt: new Date().toISOString(),
    humanWaitSec: 0,
    config: { ...DEFAULT_CONFIG },
    steps: {},
    calls: [
      {
        step: 'implement',
        stage: 'implement',
        runner: 'opencode',
        model: 'm',
        kind: 'model',
        attempt: 0,
        durationSec: 1,
        ok: true,
        usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 0, cache_read_tokens: 50, total_tokens: 200 },
      },
      {
        step: 'implement',
        stage: 'implement',
        runner: 'opencode',
        model: 'm',
        kind: 'model',
        attempt: 1,
        durationSec: 1,
        ok: false,
        usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 0, cache_read_tokens: 50, total_tokens: 200 },
      },
    ],
    replans: [],
    steeringHistory: [],
    errorHistory: [],
  };
  const analysis = analyzeRunIntrospection(state, {
    cwd: process.cwd(),
    config: { ...DEFAULT_CONFIG, introspect: 'local' },
  });
  assert.equal(analysis.metrics.totalTokens, 400);
  assert.equal(analysis.metrics.wastedTokens, 200, 'failed retry call must be counted once');
  assert.equal(analysis.metrics.wastedTokenRatio, 0.5);
  assert.ok(analysis.metrics.wastedTokenRatio <= 1);

  const allFailedRetries = analyzeRunIntrospection(
    {
      ...state,
      calls: state.calls.map((call) => ({ ...call, ok: false, attempt: 1 })),
    },
    { cwd: process.cwd(), config: { ...DEFAULT_CONFIG, introspect: 'local' } },
  );
  assert.equal(allFailedRetries.metrics.wastedTokens, 400);
  assert.equal(allFailedRetries.metrics.wastedTokenRatio, 1);
  assert.ok(allFailedRetries.metrics.wastedTokenRatio <= 1);
});

test('global telemetry ledger dedupes by runId/deltaCycle and proposals lifecycle hides dismissed by default', () => {
  const home = makeTempDir('super-orch-home-store-');
  try {
    const base = {
      runId: 'run-1',
      deltaCycle: 0,
      status: 'completed',
      repoName: 'repo-a',
      healthScore: 90,
      metrics: { totalTokens: 10 },
      anomalies: [],
      recordedAt: '2026-01-01T00:00:00.000Z',
    };
    const first = appendTelemetryRecord(base, { homeDir: home });
    assert.equal(first.appended, true);
    const dup = appendTelemetryRecord(
      { ...base, recordedAt: '2026-01-01T00:01:00.000Z' },
      { homeDir: home },
    );
    assert.equal(dup.appended, false);
    assert.equal(dup.duplicate, true);
    const updated = appendTelemetryRecord(
      { ...base, healthScore: 80, recordedAt: '2026-01-01T00:02:00.000Z' },
      { homeDir: home },
    );
    assert.equal(updated.appended, true);
    appendTelemetryRecord(
      { ...base, deltaCycle: 1, healthScore: 75, recordedAt: '2026-01-01T00:03:00.000Z' },
      { homeDir: home },
    );
    const deduped = readTelemetryRecords({ homeDir: home });
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].deltaCycle, 1);
    assert.equal(deduped[0].healthScore, 75);
    const allEvents = readTelemetryRecords({ homeDir: home, allEvents: true });
    assert.equal(allEvents.length, 3);
    assert.ok(fs.existsSync(getTelemetryLedgerPath({ homeDir: home })));

    const res1 = upsertProposals(
      [
        {
          fingerprint: '  FIX-Verify-Bottleneck ',
          title: 'Fix verify bottleneck',
          category: 'preflight_gate',
          targetModule: 'src/pipeline/stages/stage7-live-verify.mjs',
          impact: 'time',
          priority: 'P1',
          confidence: 'high',
          rationale: 'verify takes too long',
          suggestedChange: 'parallelize verify',
        },
        {
          fingerprint: 'second',
          title: 'Second',
          category: 'prompt_gap',
          targetModule: 'src/prompts/core.mjs',
          impact: 'token',
          priority: 'P2',
          confidence: 'medium',
        },
      ],
      { homeDir: home, runId: 'run-1' },
    );
    assert.equal(res1.addedCount, 2);
    const res2 = upsertProposals(
      [{ fingerprint: 'fix-verify-bottleneck', title: 'Fix verify bottleneck v2' }],
      { homeDir: home, runId: 'run-2' },
    );
    assert.equal(res2.updatedCount, 1);
    const updatedProp = res2.proposals.find((p) => p.fingerprint === 'fix-verify-bottleneck');
    assert.equal(updatedProp.occurrences, 2);
    assert.deepEqual(updatedProp.runIds, ['run-1', 'run-2']);

    const second = res2.proposals.find((p) => p.title === 'Second');
    updateProposalStatus(updatedProp.id, 'dismissed', { homeDir: home });
    updateProposalStatus(second.id, 'dismissed', { homeDir: home });
    assert.equal(listProposals({ homeDir: home }).length, 0);
    assert.equal(listProposals({ homeDir: home, includeDismissed: true }).length, 2);
    assert.equal(listProposals({ homeDir: home, status: 'dismissed' }).length, 2);

    const kept = upsertProposals(
      [{ fingerprint: 'fix-verify-bottleneck', title: 'Repeated' }],
      { homeDir: home, runId: 'run-3' },
    );
    const afterRepeat = kept.proposals.find((p) => p.fingerprint === 'fix-verify-bottleneck');
    assert.equal(afterRepeat.status, 'dismissed', 'non-open status must be preserved');
    assert.equal(afterRepeat.occurrences, 3);
    const reopened = upsertProposals(
      [{ fingerprint: 'fix-verify-bottleneck', title: 'Reopened', reopen: true }],
      { homeDir: home, runId: 'run-4' },
    );
    assert.equal(
      reopened.proposals.find((p) => p.fingerprint === 'fix-verify-bottleneck').status,
      'open',
    );
    assert.throws(() => updateProposalStatus('missing', 'accepted', { homeDir: home }), /not found/i);
    assert.throws(() => updateProposalStatus(second.id, 'bogus', { homeDir: home }), /Invalid proposal status/);
    assert.ok(Array.isArray(readProposals({ homeDir: home })));
  } finally {
    safeRemoveDir(home);
  }
});

test('archive backfill is idempotent and synthesizes legacy-<archiveName> runIds', () => {
  const home = makeTempDir('super-orch-home-backfill-');
  const dir = makeTempDir('super-orch-backfill-');
  try {
    const archA = path.join(dir, '.super-orch', 'runtime', 'archive', '20260101-0101-alpha');
    const archB = path.join(dir, '.ai', 'archive', '20250101-0202-beta');
    fs.mkdirSync(archA, { recursive: true });
    fs.mkdirSync(archB, { recursive: true });
    const baseState = {
      status: 'completed',
      slug: 'alpha',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
      config: { ...DEFAULT_CONFIG },
      steps: {},
      calls: [],
      replans: [],
      steeringHistory: [],
      errorHistory: [],
    };
    fs.writeFileSync(
      path.join(archA, 'state.json'),
      JSON.stringify({ ...baseState, runId: 'run-alpha', status: 'failed' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(archB, 'state.json'),
      JSON.stringify({ ...baseState, slug: 'beta', status: 'completed' }),
      'utf8',
    );
    const first = backfillArchives(dir, { homeDir: home });
    assert.equal(first.scanned, 2);
    assert.equal(first.appended, 2);
    assert.equal(first.skipped, 0);
    const records = readTelemetryRecords({ homeDir: home });
    const runIds = records.map((r) => r.runId).sort();
    assert.deepEqual(runIds, ['legacy-20250101-0202-beta', 'run-alpha']);
    assert.ok(records.some((r) => r.archivePath && path.isAbsolute(r.archivePath) && r.archivePath.includes('20250101-0202-beta')));
    const second = backfillArchives(dir, { homeDir: home });
    assert.equal(second.scanned, 2);
    assert.equal(second.appended, 0);
    assert.equal(second.skipped, 2);
    assert.equal(readTelemetryRecords({ homeDir: home }).length, 2);
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(dir);
  }
});

test('artifact sanitizer removes code, diffs, paths, slugs, secrets and preserves self whitelist', () => {
  const cwd = path.join(os.tmpdir(), 'acme-private-repo');
  const raw = [
    '# Self Review',
    '```js',
    'const BUSINESS_SOURCE_SENTINEL = 42;',
    '```',
    '~~~',
    'another fence secret',
    '~~~',
    '@@ -1,2 +1,2 @@',
    '-old diff sentinel',
    '+new diff sentinel',
    'inline `const x = () => 1` and `PASS`',
    'business paths src/business/orders.ts and apps/web/src/Cart.tsx and app.js',
    'private paths /home/alice/secret/repo.ts and C:\\Users\\alice\\secret\\repo.ts and ' + cwd + '/app.js',
    'secrets sk-secret1234567890 and Bearer abcdefghijk123 and password=supersecret and 密码：supersecret',
    'repo acme-private-repo slug secret-feature-slug',
    'allowed src/pipeline/stages/finalize.mjs and src/introspect.mjs and skill/super-orch-retro/SKILL.md and bin/super-orch.mjs',
  ].join('\n');
  const clean = sanitizeArtifactForIntrospect(raw, {
    cwd,
    repoName: 'acme-private-repo',
    slug: 'secret-feature-slug',
    redactValues: ['additional-secret-value'],
  });
  for (const bad of [
    'BUSINESS_SOURCE_SENTINEL',
    'old diff sentinel',
    'new diff sentinel',
    'const x = () => 1',
    'src/business/orders.ts',
    'apps/web/src/Cart.tsx',
    'app.js',
    '/home/alice',
    'C:\\Users\\alice',
    cwd,
    'sk-secret1234567890',
    'abcdefghijk123',
    'supersecret',
    'acme-private-repo',
    'secret-feature-slug',
  ]) {
    assert.equal(clean.includes(bad), false, `sanitizer leaked: ${bad}`);
  }
  assert.ok(clean.includes('[code-block-omitted]'));
  assert.ok(clean.includes('[diff-omitted]'));
  assert.ok(clean.includes('[code-snippet-omitted]'));
  assert.ok(clean.includes('[business-file]'));
  assert.ok(clean.includes('[local-path]'));
  assert.ok(clean.includes('[redacted-secret]'));
  assert.ok(clean.includes('[repo]'));
  assert.ok(clean.includes('[slug]'));
  assert.ok(clean.includes('password=[redacted-secret]'));
  assert.ok(clean.includes('密码：[redacted-secret]'));
  assert.equal(clean.includes('$2'), false, 'secret redaction must never leak $2 placeholders');
  assert.ok(clean.includes('src/pipeline/stages/finalize.mjs'));
  assert.ok(clean.includes('src/introspect.mjs'));
  assert.ok(clean.includes('skill/super-orch-retro/SKILL.md'));
  assert.ok(clean.includes('bin/super-orch.mjs'));
  assert.ok(clean.includes('`PASS`'));
  assert.equal(isWhitelistedSelfPath('src/pipeline/stages/finalize.mjs'), true);
  assert.equal(isWhitelistedSelfPath('src/business/orders.ts'), false);
  assert.equal(capTextBytes('a'.repeat(200), 50).length <= 50, true);
});

test('Layer 2 snapshot bundles sanitized metadata/artifacts with strict size caps', () => {
  const home = makeTempDir('super-orch-home-snap-');
  const { dir: cwd, runtimeDir } = makeWorkspaceWithRuntime('acme-private-repo-');
  try {
    const slug = 'secret-feature-slug';
    const state = makeRichFailedState({ slug });
    const secret = 'sk-snapshotsecret123456';
    const sentinel = 'BUSINESS_SOURCE_SENTINEL_XYZ';
    const fixture = [
      '```ts',
      `const x = '${sentinel}';`,
      '```',
      '@@ -1,2 +1,2 @@',
      '-oldline',
      '+newline',
      `src/business/orders.ts /home/alice/private.ts ${cwd}/app.js ${cwd}`,
      `secret ${secret} password=supersecret123`,
      `repo ${path.basename(cwd)} slug ${slug}`,
    ].join('\n');
    for (const name of [
      'self-review.md',
      'review-1.md',
      'review-2.md',
      'review-3.md',
      'review-post-live.md',
      'replan-handoff.md',
      'e2e-report.md',
    ]) {
      fs.writeFileSync(path.join(runtimeDir, name), `${fixture}\n${'x'.repeat(12000)}\n`, 'utf8');
    }
    fs.writeFileSync(
      path.join(runtimeDir, 'run.log'),
      `[2026-01-01 00:00:00] [INFO] start ${cwd}\n${fixture}\n${'log filler '.repeat(4000)}\n[2026-01-01 00:01:00] [ERR] failed ${secret}\n`,
      'utf8',
    );
    const analysis = analyzeRunIntrospection(state, { cwd, config: state.config });
    const snapshot = prepareIntrospectJobSnapshot({
      cwd,
      state,
      analysis,
      archiveAbsPath: path.join(runtimeDir, 'archive', 'run'),
      config: { ...state.config, introspectEffort: 'medium', introspectTimeoutMs: 300_000 },
      redactValues: [secret],
      homeDir: home,
    });
    assert.equal(
      snapshot.jobDir,
      path.join(getIntrospectJobsDir({ homeDir: home }), `${state.runId}__d${state.deltaCycle}`),
    );
    const job = JSON.parse(fs.readFileSync(path.join(snapshot.jobDir, 'job.json'), 'utf8'));
    assert.equal(job.status, 'pending');
    assert.equal(job.runId, state.runId);
    assert.equal(job.slug, slug);
    assert.equal(job.repoName, path.basename(cwd));
    assert.equal(job.effort, 'high');
    assert.equal(job.timeoutMs, 300_000);
    assert.equal(job.standalone, true);
    assert.ok(job.archiveAbsPath && job.archiveAbsPath.endsWith(path.join('archive', 'run')));
    assert.equal(job.jobId, snapshot.jobId);

    const bundlePath = path.join(snapshot.jobDir, 'bundle.json');
    const bundleText = fs.readFileSync(bundlePath, 'utf8');
    const bundle = JSON.parse(bundleText);
    assert.ok(bundle.introspect && typeof bundle.introspect.healthScore === 'number');
    assert.ok(Array.isArray(bundle.calls) && bundle.calls.length === 4);
    assert.equal(bundle.calls[0].effort, 'max');
    assert.equal(bundle.calls[1].sessionReused, true);
    assert.equal(bundle.calls[1].errorCategory, 'timeout_hard');
    assert.ok(Array.isArray(bundle.replans));
    assert.ok(Array.isArray(bundle.errorHistory));

    const artifactFiles = fs.readdirSync(snapshot.artifactsDir).sort();
    assert.equal(artifactFiles.length, 8, `expected all artifacts, got ${artifactFiles.join(',')}`);
    let totalBytes = Buffer.byteLength(fs.readFileSync(jobPathSafe(snapshot), 'utf8'), 'utf8');
    totalBytes += Buffer.byteLength(bundleText, 'utf8');
    for (const file of artifactFiles) {
      const full = path.join(snapshot.artifactsDir, file);
      const text = fs.readFileSync(full, 'utf8');
      const bytes = Buffer.byteLength(text, 'utf8');
      assert.ok(bytes <= 8 * 1024, `${file} exceeds 8KB cap: ${bytes}`);
      totalBytes += bytes;
      for (const bad of [sentinel, 'src/business/orders.ts', '/home/alice', cwd, secret, 'supersecret123', slug, path.basename(cwd), '@@ -1', '+newline']) {
        assert.equal(text.includes(bad), false, `${file} leaked ${bad}`);
      }
    }
    assert.ok(totalBytes <= 60 * 1024, `total snapshot ${totalBytes} exceeds 60KB`);
    for (const bad of [sentinel, 'src/business/orders.ts', '/home/alice', cwd, secret, 'supersecret123', slug, path.basename(cwd), '@@ -1', '+newline']) {
      assert.equal(bundleText.includes(bad), false, `bundle leaked ${bad}`);
    }
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(cwd);
  }
});

function jobPathSafe(snapshot) {
  return path.join(snapshot.jobDir, 'job.json');
}

function makeSnapshotFixture({ homeDir, runId = '20260101-020304-abc123', status = 'failed' }) {
  const { dir: cwd, runtimeDir } = makeWorkspaceWithRuntime('acme-private-repo-');
  const state = makeRichFailedState({ runId, slug: 'secret-feature-slug', status });
  const archiveAbs = path.join(runtimeDir, 'archive', '20260101-020304-secret');
  fs.mkdirSync(archiveAbs, { recursive: true });
  fs.writeFileSync(
    path.join(runtimeDir, 'self-review.md'),
    '```js\nconst BUSINESS_SOURCE_SENTINEL = 1;\n```\n@@ -1 +1 @@\n-old\n+new\nsrc/business/orders.ts /home/alice/x sk-testsecret123456\n',
    'utf8',
  );
  const analysis = analyzeRunIntrospection(state, { cwd, config: state.config });
  const snapshot = prepareIntrospectJobSnapshot({
    cwd,
    state,
    analysis,
    archiveAbsPath: archiveAbs,
    config: { ...state.config, introspectEffort: 'medium', introspectTimeoutMs: 300_000 },
    redactValues: ['sk-testsecret123456'],
    homeDir,
  });
  return { cwd, runtimeDir, state, archiveAbs, snapshot };
}

test('runIntrospectJob success parses JSON, sanitizes reports, copies archive, and upserts proposals', async () => {
  const home = makeTempDir('super-orch-home-job-');
  const fixture = makeSnapshotFixture({ homeDir: home });
  try {
    let captured = null;
    const mockRunner = async (opts) => {
      captured = opts;
      return {
        text: [
          '已完成分析。',
          '```json',
          JSON.stringify({
            summary: `总结 ${path.basename(fixture.cwd)} /home/alice/x src/business/orders.ts`,
            root_causes: [
              {
                title: `根因 ${path.basename(fixture.cwd)}`,
                category: 'effort_routing',
                evidence: ['verify 占比较高 src/business/orders.ts'],
                confidence: 'high',
              },
            ],
            proposals: [
              {
                fingerprint: '  Fix-Verify-Bottleneck ',
                title: `优化 verify ${path.basename(fixture.cwd)}`,
                category: 'effort_routing',
                targetModule: 'src/pipeline/stages/stage7-live-verify.mjs',
                impact: 'time',
                priority: 'P0',
                confidence: 'high',
                rationale: 'evidence /home/alice/private.ts sk-testsecret123456',
                suggestedChange: '调整 src/pipeline/stages/stage7-live-verify.mjs 并避免 src/business/orders.ts',
              },
              {
                fingerprint: 'business-path-proposal',
                title: 'Business path proposal',
                category: 'preflight_gate',
                targetModule: 'src/business/orders.ts',
                impact: 'quality',
                priority: 'P2',
                confidence: 'low',
                rationale: 'see apps/web/src/Cart.tsx',
                suggestedChange: 'touch src/business/orders.ts',
              },
            ],
          }),
          '```',
          '## 总结',
          '原始输出含 `const SECRET = 1` 与 /home/alice/x 和 sk-testsecret123456',
        ].join('\n'),
        usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
        durationSec: 1.5,
      };
    };
    const result = await runIntrospectJob(fixture.snapshot.jobDir, {
      opencodeRunner: mockRunner,
      homeDir: home,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.status, 'done');
    assert.equal(captured.cwd, fixture.snapshot.jobDir);
    assert.equal(captured.effort, 'high');
    assert.equal(captured.timeoutMs, 300_000);
    assert.equal(captured.standalone, true);
    assert.equal(captured.model, fixture.state.config.coderModel);
    assert.ok(captured.prompt.includes('bundle.json'));
    assert.ok(captured.prompt.includes('artifacts/'));
    assert.equal(captured.prompt.includes(fixture.state.runId), false, 'job metadata must not be injected');
    assert.equal(captured.prompt.includes(path.basename(fixture.cwd)), false);

    const job = JSON.parse(fs.readFileSync(path.join(fixture.snapshot.jobDir, 'job.json'), 'utf8'));
    assert.equal(job.status, 'done');
    assert.ok(job.finishedAt);
    assert.ok(fs.existsSync(result.reportPath));
    assert.ok(fs.existsSync(result.reportJsonPath));
    assert.match(path.basename(result.reportPath), /^\d{4}-\d{2}-\d{2}-secret-feature-slug-20260101-020304-abc123__d1\.md$/);
    const reportMd = fs.readFileSync(result.reportPath, 'utf8');
    const reportJsonText = fs.readFileSync(result.reportJsonPath, 'utf8');
    const reportJson = JSON.parse(reportJsonText);
    assert.ok(reportMd.includes('src/pipeline/stages/stage7-live-verify.mjs'));
    assert.ok(reportMd.includes('opencode-go/deepseek-v4.1-flash'));
    assert.equal(reportMd.includes('$2'), false);
    assert.equal(reportJson.parseOk, true);
    assert.ok(reportJson.rootCauses.length === 1);
    assert.ok(reportJson.proposals.length === 2);
    assert.ok(fs.existsSync(path.join(fixture.archiveAbs, 'introspect-ai.md')));
    assert.equal(fs.readFileSync(path.join(fixture.archiveAbs, 'introspect-ai.md'), 'utf8'), reportMd);

    for (const [name, text] of [
      ['report.md', reportMd],
      ['report.json', reportJsonText],
      ['archive copy', fs.readFileSync(path.join(fixture.archiveAbs, 'introspect-ai.md'), 'utf8')],
      ['proposals', fs.readFileSync(path.join(home, 'proposals', 'proposals.json'), 'utf8')],
    ]) {
      for (const bad of [
        'BUSINESS_SOURCE_SENTINEL',
        'src/business/orders.ts',
        'apps/web/src/Cart.tsx',
        '/home/alice',
        'sk-testsecret123456',
        path.basename(fixture.cwd),
        'secret-feature-slug',
      ]) {
        assert.equal(text.includes(bad), false, `${name} leaked ${bad}`);
      }
    }
    const proposals = listProposals({ homeDir: home });
    assert.equal(proposals.length, 2);
    const verifyProp = proposals.find((p) => p.fingerprint === 'fix-verify-bottleneck');
    assert.ok(verifyProp);
    assert.equal(verifyProp.targetModule, 'src/pipeline/stages/stage7-live-verify.mjs');
    assert.deepEqual(verifyProp.runIds, [fixture.state.runId]);
    assert.equal(verifyProp.occurrences, 1);
    assert.ok(verifyProp.suggestedChange.includes('src/pipeline/stages/stage7-live-verify.mjs'));
    const businessProp = proposals.find((p) => p.fingerprint === 'business-path-proposal');
    assert.ok(businessProp);
    assert.equal(businessProp.targetModule.includes('src/business'), false);
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(fixture.cwd);
  }
});

test('runIntrospectJob failure and timeout silently write job.json failed + sanitized error.log', async () => {
  const home = makeTempDir('super-orch-home-job-fail-');
  const fixture = makeSnapshotFixture({ homeDir: home, runId: '20260101-030405-def456' });
  try {
    const failingRunner = async () => {
      throw new Error(`runner exploded at ${path.join(fixture.cwd, 'src', 'business', 'orders.ts')} password=supersecret999 sk-testsecret123456`);
    };
    const failed = await runIntrospectJob(fixture.snapshot.jobDir, {
      opencodeRunner: failingRunner,
      homeDir: home,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 'failed');
    const job = JSON.parse(fs.readFileSync(path.join(fixture.snapshot.jobDir, 'job.json'), 'utf8'));
    assert.equal(job.status, 'failed');
    assert.ok(job.error);
    const errorLog = fs.readFileSync(path.join(fixture.snapshot.jobDir, 'error.log'), 'utf8');
    assert.ok(errorLog.length > 0);
    for (const bad of ['supersecret999', 'sk-testsecret123456', 'src/business/orders.ts', '/home/alice']) {
      assert.equal(errorLog.includes(bad), false, `error.log leaked ${bad}`);
      assert.equal(String(job.error).includes(bad), false, `job.error leaked ${bad}`);
    }
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(fixture.cwd);
  }

  const timeoutHome = makeTempDir('super-orch-home-job-timeout-');
  const timeoutFixture = makeSnapshotFixture({ homeDir: timeoutHome, runId: '20260101-040506-789abc' });
  try {
    const jobPath = path.join(timeoutFixture.snapshot.jobDir, 'job.json');
    const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
    job.timeoutMs = 40;
    fs.writeFileSync(jobPath, JSON.stringify(job, null, 2), 'utf8');
    const hangingRunner = () => new Promise(() => {});
    const started = Date.now();
    const timedOut = await runIntrospectJob(timeoutFixture.snapshot.jobDir, {
      opencodeRunner: hangingRunner,
      homeDir: timeoutHome,
    });
    assert.ok(Date.now() - started < 2000);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, 'failed');
    assert.match(timedOut.error, /timed out/i);
    const after = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
    assert.equal(after.status, 'failed');
    assert.ok(fs.readFileSync(path.join(timeoutFixture.snapshot.jobDir, 'error.log'), 'utf8').includes('timed out'));
  } finally {
    safeRemoveDir(timeoutHome);
    safeRemoveDir(timeoutFixture.cwd);
  }
});

test('exportAnonymousIssue strictly sanitizes all fields and whitelists only super-orch self modules', () => {
  const home = makeTempDir('super-orch-home-export-');
  const cwd = path.join(os.tmpdir(), 'acme-private-repo');
  const slug = 'secret-feature-slug';
  const archivePath = path.join(os.tmpdir(), 'acme-private-repo', '.super-orch', 'runtime', 'archive', slug);
  try {
    upsertProposals(
      [
        {
          fingerprint: 'export-business',
          title: 'Fix acme-private-repo secret-feature-slug src/business/orders.ts',
          category: 'effort_routing',
          targetModule: 'src/business/orders.ts',
          impact: 'time',
          priority: 'P0',
          confidence: 'high',
          rationale: `repo acme-private-repo slug ${slug} archive ${archivePath} cwd ${cwd} user alice /home/alice/private.ts sk-exportsecret123456 password=supersecret777 non-allow https://evil.example.com/leak sibling https://github.com/hss01248/super-orch-private/leak allow https://github.com/hss01248/super-orch`,
          suggestedChange: 'Update src/pipeline/stages/finalize.mjs, src/introspect.mjs, skill/super-orch-retro/SKILL.md and src/business/orders.ts, apps/web/src/Cart.tsx',
          evidence: ['src/business/orders.ts at /home/alice/private.ts token Bearer abcdefghijk123', 'src/pipeline/stages/finalize.mjs timing'],
          anomalies: [
            {
              code: 'verify_bottleneck',
              dimension: 'time',
              severity: 'high',
              stage: 'verify',
              message: 'verify slow for acme-private-repo at src/business/orders.ts',
              evidence: { path: 'apps/web/src/Cart.tsx', sha: 'static' },
            },
          ],
        },
        {
          fingerprint: 'export-self-module',
          title: 'Safe self module proposal',
          category: 'prompt_gap',
          targetModule: 'src/pipeline/stages/finalize.mjs',
          impact: 'token',
          priority: 'P1',
          confidence: 'medium',
          rationale: 'Keep src/introspect.mjs',
          suggestedChange: 'Modify skill/super-orch-retro/SKILL.md',
        },
      ],
      { homeDir: home, runId: 'run-export-1' },
    );
    const [businessProp, selfProp] = ['export-business', 'export-self-module'].map(
      (fp) => readProposals({ homeDir: home }).find((p) => p.fingerprint === fp),
    );
    const exported = exportAnonymousIssue(businessProp.id, {
      homeDir: home,
      cwd,
      repoName: 'acme-private-repo',
      slug,
      archivePath,
      username: 'alice',
    });
    assert.equal(exported.ok, true);
    assert.ok(exported.url.startsWith('https://github.com/hss01248/super-orch/issues/new?title='));
    assert.ok(exported.url.length <= 8000);
    assert.equal(exported.truncated, false);
    assert.equal(exported.markdown.includes('## 建议改动'), true);
    assert.ok(exported.reminder.includes('人工审阅'));
    const combined = `${exported.title}\n${exported.body}\n${exported.markdown}\n${decodeURIComponent(exported.url)}`;
    for (const bad of [
      'acme-private-repo',
      slug,
      archivePath,
      cwd,
      'alice',
      '/home/alice/private.ts',
      'src/business/orders.ts',
      'apps/web/src/Cart.tsx',
      'sk-exportsecret123456',
      'supersecret777',
      'abcdefghijk123',
      'evil.example.com',
      'super-orch-private',
    ]) {
      assert.equal(combined.includes(bad), false, `export leaked ${bad}`);
    }
    assert.ok(exported.body.includes('password=[redacted-secret]'));
    assert.equal(combined.includes('$2'), false, 'export must never leak $2 placeholders');
    assert.ok(exported.body.includes('src/pipeline/stages/finalize.mjs'));
    assert.ok(exported.body.includes('src/introspect.mjs'));
    assert.ok(exported.body.includes('skill/super-orch-retro/SKILL.md'));
    assert.ok(combined.includes('https://github.com/hss01248/super-orch'));
    assert.ok(exported.body.includes('workflow/general'));

    const selfExported = exportAnonymousIssue(selfProp, { homeDir: home, cwd });
    assert.ok(selfExported.markdown.includes('`src/pipeline/stages/finalize.mjs`'));
    assert.ok(selfExported.markdown.includes('skill/super-orch-retro/SKILL.md'));

    // Long bodies truncate only the prefilled URL query body while keeping the full Markdown.
    upsertProposals(
      [
        {
          fingerprint: 'long-proposal',
          title: 'Long export proposal',
          category: 'prompt_gap',
          targetModule: 'workflow/general',
          impact: 'quality',
          priority: 'P2',
          confidence: 'low',
          rationale: 'long rationale',
          suggestedChange: '很长很长的建议内容 '.repeat(3000),
        },
      ],
      { homeDir: home, runId: 'run-export-2' },
    );
    const longProp = readProposals({ homeDir: home }).find((p) => p.fingerprint === 'long-proposal');
    const longExport = exportAnonymousIssue(longProp, { homeDir: home, cwd });
    assert.equal(longExport.truncated, true);
    assert.ok(longExport.url.length <= 8000);
    assert.ok(longExport.markdown.length > 20000, 'full markdown must not be truncated');
    assert.ok(decodeURIComponent(longExport.url).includes('truncated'));

    // Run-record export also sanitizes repo/slug/archive pointers.
    appendTelemetryRecord(
      {
        runId: '20260101-050607-aaaaaa',
        deltaCycle: 0,
        status: 'failed',
        repoName: 'acme-private-repo',
        slug,
        archivePath,
        workflowVersion: '0.1.0',
        workflowCommit: 'abc1234',
        healthScore: 52,
        metrics: { totalTokens: 1000 },
        anomalies: [
          {
            code: 'thinking_bloat',
            dimension: 'token',
            severity: 'high',
            stage: 'implement',
            message: 'bloat at src/business/orders.ts',
            evidence: { path: '/home/alice/private.ts' },
          },
        ],
        recordedAt: new Date().toISOString(),
      },
      { homeDir: home },
    );
    const recordExport = exportAnonymousIssue('20260101-050607-aaaaaa', { homeDir: home, cwd });
    const recordCombined = `${recordExport.markdown}\n${decodeURIComponent(recordExport.url)}`;
    for (const bad of ['acme-private-repo', slug, archivePath, 'src/business/orders.ts', '/home/alice/private.ts']) {
      assert.equal(recordCombined.includes(bad), false, `record export leaked ${bad}`);
    }
    assert.ok(recordCombined.includes('thinking_bloat'));
  } finally {
    safeRemoveDir(home);
  }
});

test('exportAnonymousIssue keeps metrics, anomaly codes and whitelisted paths, and redacts linked proposal telemetry', () => {
  const home = makeTempDir('super-orch-home-export-b1-');
  const hotCwd = path.join(os.tmpdir(), 'unrelated-hot-workspace');
  const repoName = 'acme-linked-private-repo';
  const slug = 'linked-secret-slug';
  const archivePath = path.join(os.tmpdir(), repoName, '.super-orch', 'runtime', 'archive', slug);
  try {
    appendTelemetryRecord(
      {
        runId: 'run-linked-1',
        deltaCycle: 0,
        status: 'failed',
        repoName,
        slug,
        archivePath,
        workflowVersion: '9.8.7',
        workflowCommit: 'deadbee',
        healthScore: 72,
        metrics: { totalTokens: 100 },
        anomalies: [],
        recordedAt: '2026-01-01T00:00:00.000Z',
      },
      { homeDir: home },
    );
    appendTelemetryRecord(
      {
        runId: 'run-b1-record',
        deltaCycle: 0,
        status: 'failed',
        repoName,
        slug,
        archivePath,
        workflowVersion: '0.1.0',
        workflowCommit: 'abc1234',
        healthScore: 72,
        metrics: { totalTokens: 1000 },
        anomalies: [
          {
            code: 'verify_bottleneck',
            dimension: 'time',
            severity: 'high',
            stage: 'verify',
            message: 'slow verify',
            evidence: {},
          },
        ],
        recordedAt: '2026-01-02T00:00:00.000Z',
      },
      { homeDir: home },
    );
    upsertProposals(
      [
        {
          fingerprint: 'linked-proposal',
          title: `Improve ${repoName} ${slug}`,
          category: 'effort_routing',
          targetModule: 'src/pipeline/stages/finalize.mjs',
          impact: 'time',
          priority: 'P1',
          confidence: 'high',
          rationale: `Observed in ${repoName} (${slug}) password=linksecret999 verify_bottleneck at \`src/pipeline/stages/finalize.mjs\``,
          suggestedChange: 'Keep `src/pipeline/stages/finalize.mjs` and `verify_bottleneck`',
          evidence: [`${repoName} ${slug} timeout`],
        },
      ],
      { homeDir: home, runId: 'run-linked-1' },
    );
    const prop = readProposals({ homeDir: home }).find((p) => p.fingerprint === 'linked-proposal');
    const proposalExport = exportAnonymousIssue(prop.id, { homeDir: home, cwd: hotCwd });
    const proposalCombined = `${proposalExport.title}\n${proposalExport.body}\n${proposalExport.markdown}\n${decodeURIComponent(proposalExport.url)}`;
    for (const bad of [repoName, slug, archivePath, 'linksecret999']) {
      assert.equal(proposalCombined.includes(bad), false, `linked export leaked ${bad}`);
    }
    assert.ok(proposalExport.body.includes('- Target Module: `src/pipeline/stages/finalize.mjs`'));
    assert.ok(proposalExport.body.includes('`verify_bottleneck`'));
    assert.ok(proposalExport.body.includes('password=[redacted-secret]'));
    assert.equal(proposalCombined.includes('$2'), false);
    assert.ok(proposalExport.body.includes('- Workflow Version: `9.8.7`'));
    assert.ok(proposalExport.body.includes('- Workflow Commit: `deadbee`'));

    const recordExport = exportAnonymousIssue('run-b1-record', { homeDir: home, cwd: hotCwd });
    const recordCombined = `${recordExport.body}\n${recordExport.markdown}`;
    for (const bad of [repoName, slug, archivePath]) {
      assert.equal(recordCombined.includes(bad), false, `record export leaked ${bad}`);
    }
    assert.ok(recordExport.body.includes('- Health Score: 72/100'));
    assert.ok(recordExport.body.includes('- `verify_bottleneck` [time/high/verify]: slow verify'));
  } finally {
    safeRemoveDir(home);
  }
});

test('sanitization uses boundary matching for identifiers and preserves controlled enum values', () => {
  const home = makeTempDir('super-orch-home-b7-');
  const { dir: ws } = makeWorkspaceWithRuntime('b7-workspace-');
  const hotCwd = path.join(os.tmpdir(), 'b7-hot-workspace');
  try {
    const state = makeRichFailedState({ runId: '20260101-080910-dddddd' });
    const snapshot = prepareIntrospectJobSnapshot({
      cwd: ws,
      state,
      analysis: analyzeRunIntrospection(state, { cwd: ws, config: state.config }),
      config: { ...state.config, introspectEffort: 'medium', introspectTimeoutMs: 300_000 },
      homeDir: home,
      repoName: 'plan',
    });
    const bundle = JSON.parse(fs.readFileSync(path.join(snapshot.jobDir, 'bundle.json'), 'utf8'));
    assert.equal(bundle.status, 'failed');
    assert.equal(bundle.mode, 'from-plan');
    assert.equal(bundle.calls[0].runner, 'opencode');
    assert.ok(bundle.introspect.anomalies.some((item) => item.code === 'verify_bottleneck'));
    assert.equal(snapshot.job.repoName, 'plan');

    const exported = exportAnonymousIssue(
      {
        fingerprint: 'b7-proposal',
        title: 'run task for max',
        rationale: 'runner=opencode maxAuditRounds automatic run max',
        suggestedChange: 'Keep maxAuditRounds and automatic runner behavior',
        targetModule: 'workflow/general',
      },
      { cwd: hotCwd, repoName: 'run', username: 'max', slug: 'b7-slug' },
    );
    const combined = `${exported.title}\n${exported.body}`;
    assert.ok(combined.includes('runner=opencode'));
    assert.ok(combined.includes('maxAuditRounds'));
    assert.ok(combined.includes('automatic'));
    assert.equal(combined.includes('run task for max'), false);
    assert.ok(combined.startsWith('[redacted-path] task for [redacted-path]'));
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(ws);
  }
});

test('Layer 1 persistence redacts redactValues and secret patterns from introspect.json and runs.jsonl', () => {
  const home = makeTempDir('super-orch-home-redact-');
  const { dir: cwd, runtimeDir } = makeWorkspaceWithRuntime('redact-layer1-');
  const secret = 'sk-layer1secret123456';
  try {
    const base = makeRichFailedState({
      slug: `slug-${secret}`,
      currentStep: 'stage password=topsecret99',
    });
    const state = {
      ...base,
      config: { ...base.config, coderModel: `model-${secret}` },
      reviewMetrics: { ...base.reviewMetrics, sourceGuardTriggered: 1 },
    };
    const res = runLayer1Introspection({
      cwd,
      state,
      config: { ...state.config, introspect: 'local' },
      redactValues: [secret],
      homeDir: home,
    });
    assert.equal(res.introspectWrite.ok, true);
    assert.ok(fs.existsSync(path.join(runtimeDir, 'introspect.json')));
    const introspectText = fs.readFileSync(path.join(runtimeDir, 'introspect.json'), 'utf8');
    const ledgerText = fs.readFileSync(getTelemetryLedgerPath({ homeDir: home }), 'utf8');
    for (const [name, text] of [
      ['introspect.json', introspectText],
      ['runs.jsonl', ledgerText],
    ]) {
      for (const bad of [secret, 'topsecret99']) {
        assert.equal(text.includes(bad), false, `${name} leaked ${bad}`);
      }
    }
    assert.ok(ledgerText.includes('[REDACTED]') || ledgerText.includes('[redacted-secret]'));
    assert.ok(ledgerText.includes('[redacted-secret]'));
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(cwd);
  }
});

test('retro summary aggregation, dismissed hiding, and status jobs work across repos/versions', () => {
  const home = makeTempDir('super-orch-home-retro-');
  try {
    const now = Date.now();
    const mk = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString();
    const records = [
      {
        runId: 'r1',
        deltaCycle: 0,
        status: 'completed',
        repoName: 'repo-a',
        slug: 'one',
        workflowVersion: '1.0.0',
        workflowCommit: 'aaa1111',
        healthScore: 95,
        metrics: { wallTimeSec: 100, activeDurationSec: 80, totalTokens: 1000, humanWaitSec: 0, wastedTokens: 0 },
        anomalies: [],
        recordedAt: mk(10),
      },
      {
        runId: 'r2',
        deltaCycle: 0,
        status: 'failed',
        repoName: 'repo-a',
        slug: 'two',
        workflowVersion: '1.0.0',
        workflowCommit: 'aaa1111',
        healthScore: 40,
        metrics: { wallTimeSec: 200, activeDurationSec: 150, totalTokens: 5000, humanWaitSec: 10, wastedTokens: 500 },
        anomalies: [{ code: 'thinking_bloat', dimension: 'token', severity: 'high' }],
        recordedAt: mk(2),
      },
      {
        runId: 'r3',
        deltaCycle: 0,
        status: 'completed',
        repoName: 'repo-b',
        slug: 'three',
        workflowVersion: '2.0.0',
        workflowCommit: 'bbb2222',
        healthScore: 80,
        metrics: { wallTimeSec: 50, activeDurationSec: 40, totalTokens: 500, humanWaitSec: 0, wastedTokens: 0 },
        anomalies: [{ code: 'tool_chatter', dimension: 'token', severity: 'medium' }],
        recordedAt: mk(1),
      },
      {
        runId: 'r4',
        deltaCycle: 1,
        status: 'circuit_broken',
        repoName: 'repo-a',
        slug: 'four',
        workflowVersion: '1.1.0',
        workflowCommit: 'ccc3333',
        healthScore: 30,
        metrics: { wallTimeSec: 300, activeDurationSec: 200, totalTokens: 8000, humanWaitSec: 20, wastedTokens: 2000 },
        anomalies: [{ code: 'thinking_bloat', dimension: 'token', severity: 'high' }],
        recordedAt: mk(0),
      },
    ];
    for (const r of records) appendTelemetryRecord(r, { homeDir: home });
    upsertProposals(
      [
        { fingerprint: 'open-one', title: 'Open proposal', priority: 'P0', targetModule: 'src/introspect.mjs' },
        { fingerprint: 'dismissed-one', title: 'Dismissed proposal secret title', priority: 'P1', targetModule: 'src/introspect.mjs' },
        { fingerprint: 'accepted-one', title: 'Accepted proposal', priority: 'P2', targetModule: 'src/introspect.mjs' },
      ],
      { homeDir: home, runId: 'r1' },
    );
    const dismissed = readProposals({ homeDir: home }).find((p) => p.fingerprint === 'dismissed-one');
    const accepted = readProposals({ homeDir: home }).find((p) => p.fingerprint === 'accepted-one');
    updateProposalStatus(dismissed.id, 'dismissed', { homeDir: home });
    updateProposalStatus(accepted.id, 'accepted', { homeDir: home });

    const currentRepo = computeRetroSummary({ homeDir: home, cwd: path.join(os.tmpdir(), 'repo-a') });
    assert.equal(currentRepo.totalRuns, 3);
    assert.equal(currentRepo.completed, 1);
    assert.equal(currentRepo.failed, 1);
    assert.equal(currentRepo.circuitBroken, 1);
    assert.equal(Object.keys(currentRepo.byVersion).sort().join(','), '1.0.0,1.1.0');
    assert.equal(currentRepo.byVersion['1.0.0'].runs, 2);
    assert.equal(currentRepo.byVersion['1.0.0'].avgHealthScore, 67.5);
    assert.equal(currentRepo.proposals.visible, 2);
    assert.equal(currentRepo.proposals.hiddenDismissed, 1);
    assert.equal(currentRepo.proposals.items.some((p) => p.status === 'dismissed'), false);
    assert.equal(currentRepo.proposals.openByPriority.P0, 1);

    const allRepos = computeRetroSummary({ homeDir: home, cwd: path.join(os.tmpdir(), 'repo-a'), allRepos: true });
    assert.equal(allRepos.totalRuns, 4);
    assert.equal(allRepos.repos.sort().join(','), 'repo-a,repo-b');
    const repoB = computeRetroSummary({ homeDir: home, repo: 'repo-b' });
    assert.equal(repoB.totalRuns, 1);
    const recent = computeRetroSummary({ homeDir: home, cwd: path.join(os.tmpdir(), 'repo-a'), last: '5d' });
    assert.equal(recent.totalRuns, 2);
    const since = computeRetroSummary({
      homeDir: home,
      cwd: path.join(os.tmpdir(), 'repo-a'),
      since: new Date(now - 3 * 86_400_000).toISOString(),
    });
    assert.equal(since.totalRuns, 2);

    const text = renderRetroSummary(currentRepo);
    assert.match(text, /repo-a/);
    assert.match(text, /1\.0\.0/);
    assert.equal(text.includes('Dismissed proposal secret title'), false);
    assert.match(text, /thinking_bloat/);
    const withAll = computeRetroSummary({ homeDir: home, cwd: path.join(os.tmpdir(), 'repo-a'), all: true });
    assert.ok(renderRetroSummary(withAll).includes('Dismissed proposal secret title'));

    const jobsRoot = getIntrospectJobsDir({ homeDir: home });
    fs.mkdirSync(path.join(jobsRoot, 'job-done'), { recursive: true });
    fs.writeFileSync(
      path.join(jobsRoot, 'job-done', 'job.json'),
      JSON.stringify({ jobId: 'job-done', status: 'done', updatedAt: new Date().toISOString() }),
      'utf8',
    );
    fs.mkdirSync(path.join(jobsRoot, 'job-pending'), { recursive: true });
    fs.writeFileSync(
      path.join(jobsRoot, 'job-pending', 'job.json'),
      JSON.stringify({ jobId: 'job-pending', status: 'pending', updatedAt: new Date().toISOString() }),
      'utf8',
    );
    const status = getRetroStatus({ homeDir: home });
    assert.equal(status.totalRuns, 4);
    assert.equal(status.jobs.total, 2);
    assert.equal(status.jobs.done, 1);
    assert.equal(status.jobs.pending, 1);
    assert.equal(status.proposals.some((p) => p.status === 'dismissed'), false);
    assert.equal(status.proposalCounts.hiddenDismissed, 1);
    const statusAll = getRetroStatus({ homeDir: home, all: true });
    assert.equal(statusAll.proposals.some((p) => p.status === 'dismissed'), true);
    assert.equal(statusAll.effectiveIntrospect, 'local');
  } finally {
    safeRemoveDir(home);
  }
});

test('retro CLI subcommands are lock-free, idempotent, and hide dismissed proposals by default', () => {
  const home = makeTempDir('super-orch-home-cli-');
  const { dir: cwd, runtimeDir } = makeWorkspaceWithRuntime('retro-cli-repo-');
  const env = { ...process.env, SUPER_ORCH_HOME: home };
  const runCli = (args) =>
    spawnSync(process.execPath, [binPath, 'retro', ...args], { cwd, env, encoding: 'utf8' });
  try {
    let res = runCli(['config', 'set', 'introspect', 'auto']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readUserConfig({ homeDir: home }).introspect, 'auto');
    res = runCli(['config', 'get', 'introspect']);
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), 'auto');
    res = runCli(['config', 'set', 'introspectTimeoutMs', '600000', '--json']);
    assert.equal(res.status, 0);
    assert.equal(JSON.parse(res.stdout).introspectTimeoutMs, 600000);
    res = runCli(['config', 'list', '--json']);
    assert.deepEqual(JSON.parse(res.stdout), { introspect: 'auto', introspectTimeoutMs: 600000 });
    res = runCli(['config', 'unset', 'introspectTimeoutMs']);
    assert.equal(res.status, 0);
    assert.equal(readUserConfig({ homeDir: home }).introspectTimeoutMs, undefined);
    res = runCli(['config', 'set', 'notAllowed', '1']);
    assert.notEqual(res.status, 0);

    const state = makeRichFailedState({ status: 'failed', slug: 'cli-slug' });
    fs.writeFileSync(path.join(runtimeDir, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
    res = runCli(['run', '--json']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const firstRun = JSON.parse(res.stdout);
    assert.equal(firstRun.appended, true);
    assert.equal(firstRun.duplicate, false);
    assert.ok(fs.existsSync(path.join(runtimeDir, 'introspect.json')));
    res = runCli(['run', '--json']);
    assert.equal(res.status, 0);
    const secondRun = JSON.parse(res.stdout);
    assert.equal(secondRun.appended, false);
    assert.equal(secondRun.duplicate, true);
    const ledgerLines = fs
      .readFileSync(getTelemetryLedgerPath({ homeDir: home }), 'utf8')
      .trim()
      .split('\n');
    assert.equal(ledgerLines.length, 1);
    const ledgerRecord = JSON.parse(ledgerLines[0]);
    assert.equal(ledgerRecord.runId, state.runId);
    for (const bad of ['BUSINESS_SOURCE_SENTINEL', 'sk-', 'const ']) {
      assert.equal(ledgerLines[0].includes(bad), false);
    }

    // Missing runId returns non-zero.
    res = runCli(['run', 'definitely-missing-run', '--json']);
    assert.notEqual(res.status, 0);
    assert.equal(JSON.parse(res.stdout).ok, false);

    // Legacy backfill via CLI is idempotent.
    const legacyArchive = path.join(cwd, '.ai', 'archive', '20240101-0101-legacy');
    fs.mkdirSync(legacyArchive, { recursive: true });
    fs.writeFileSync(
      path.join(legacyArchive, 'state.json'),
      JSON.stringify({
        status: 'completed',
        slug: 'legacy',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        config: { ...DEFAULT_CONFIG },
        steps: {},
        calls: [],
        replans: [],
        steeringHistory: [],
        errorHistory: [],
      }),
      'utf8',
    );
    res = runCli(['backfill', '--json']);
    assert.equal(res.status, 0);
    assert.equal(JSON.parse(res.stdout).appended, 1);
    res = runCli(['backfill', '--json']);
    assert.equal(JSON.parse(res.stdout).appended, 0);
    res = runCli(['run', 'legacy-20240101-0101-legacy', '--layer', '1', '--json']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(JSON.parse(res.stdout).runId, 'legacy-20240101-0101-legacy');
    assert.ok(fs.existsSync(path.join(legacyArchive, 'introspect.json')));

    res = runCli(['summary', '--by-version', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.totalRuns, 2);
    assert.ok(summary.byVersion['0.1.0'] || summary.byVersion.unknown);
    res = runCli(['summary']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Super-Orch Retro Summary/);

    upsertProposals(
      [
        { fingerprint: 'cli-open', title: 'CLI Open Proposal', priority: 'P0', targetModule: 'src/introspect.mjs' },
        { fingerprint: 'cli-dismissed', title: 'CLI Dismissed Secret Proposal', priority: 'P1', targetModule: 'src/introspect.mjs' },
      ],
      { homeDir: home, runId: state.runId },
    );
    const dismissed = readProposals({ homeDir: home }).find((p) => p.fingerprint === 'cli-dismissed');
    res = runCli(['proposals', 'set', dismissed.id, 'dismissed', '--json']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(JSON.parse(res.stdout).status, 'dismissed');

    res = runCli(['proposals', 'list', '--json']);
    let listed = JSON.parse(res.stdout);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].fingerprint, 'cli-open');
    res = runCli(['proposals', 'list', '--all', '--json']);
    listed = JSON.parse(res.stdout);
    assert.equal(listed.length, 2);
    res = runCli(['proposals', 'list', '--status', 'dismissed', '--json']);
    listed = JSON.parse(res.stdout);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].fingerprint, 'cli-dismissed');

    res = runCli(['status', '--json']);
    assert.equal(res.status, 0);
    const status = JSON.parse(res.stdout);
    assert.equal(status.proposals.some((p) => p.status === 'dismissed'), false);
    assert.equal(status.proposalCounts.hiddenDismissed, 1);

    const outFile = path.join(cwd, 'anonymous-issue.md');
    res = runCli(['export-issue', dismissed.id, '--out', outFile]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(fs.existsSync(outFile));
    assert.match(fs.readFileSync(outFile, 'utf8'), /^# /);
    assert.match(res.stdout, /issues\/new\?title=/);
    assert.match(res.stdout, /人工审阅/);
    const exportedText = fs.readFileSync(outFile, 'utf8');
    assert.equal(exportedText.includes(path.basename(cwd)), false);
    assert.equal(exportedText.includes('cli-slug'), false);

    res = runCli(['--help']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /super-orch retro run/);
    res = runCli(['export-issue', 'missing-id', '--json']);
    assert.notEqual(res.status, 0);
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(cwd);
  }
});

test('retro run --layer 2 stages snapshot explicitly, supports --sync/--force and async launcher injection', async () => {
  const home = makeTempDir('super-orch-home-layer2cli-');
  const { dir: cwd, runtimeDir } = makeWorkspaceWithRuntime('retro-layer2-repo-');
  try {
    const state = makeRichFailedState({ runId: '20260101-060708-bbbbbb', slug: 'layer-two-slug' });
    fs.writeFileSync(path.join(runtimeDir, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
    let runnerCalls = 0;
    const mockRunner = async () => {
      runnerCalls += 1;
      return {
        text: '```json\n' + JSON.stringify({ summary: '层级二总结', root_causes: [], proposals: [{ fingerprint: 'fp-layer2', title: 'Layer 2 Proposal', category: 'runner_stability', targetModule: 'src/introspect/worker.mjs', impact: 'quality', priority: 'P1', confidence: 'high', rationale: 'r', suggestedChange: 's' }] }) + '\n```',
        usage: { total_tokens: 10 },
        durationSec: 0.1,
      };
    };
    const syncRes = await handleRetroCli(
      ['run', '--layer', '2', '--sync', '--json'],
      cwd,
      { homeDir: home, opencodeRunner: mockRunner },
    );
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.layer, 2);
    assert.equal(syncRes.mode, 'sync');
    assert.equal(syncRes.status, 'done');
    assert.equal(runnerCalls, 1);
    assert.ok(fs.existsSync(syncRes.reportPath));
    assert.ok(listProposals({ homeDir: home }).some((p) => p.fingerprint === 'fp-layer2'));

    const skipped = await handleRetroCli(
      ['run', '--layer', '2', '--sync', '--json'],
      cwd,
      { homeDir: home, opencodeRunner: mockRunner },
    );
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'already_done');
    assert.equal(runnerCalls, 1);

    const forced = await handleRetroCli(
      ['run', '--layer', '2', '--sync', '--force', '--json'],
      cwd,
      { homeDir: home, opencodeRunner: mockRunner },
    );
    assert.equal(forced.mode, 'sync');
    assert.equal(forced.status, 'done');
    assert.equal(runnerCalls, 2);

    // Async path uses spawnIntrospectWorker without blocking; force restages a pending job snapshot.
    const spawnCalls = [];
    const asyncRes = await handleRetroCli(
      ['run', '--layer', '2', '--force', '--json'],
      cwd,
      {
        homeDir: home,
        spawnIntrospectWorker: (jobDir) => {
          spawnCalls.push(jobDir);
          return { pid: 123 };
        },
      },
    );
    assert.equal(asyncRes.ok, true);
    assert.equal(asyncRes.mode, 'async');
    assert.equal(asyncRes.status, 'pending');
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0], asyncRes.jobDir);
    const pendingJob = JSON.parse(fs.readFileSync(path.join(asyncRes.jobDir, 'job.json'), 'utf8'));
    assert.equal(pendingJob.status, 'pending');
    assert.equal(asyncRes.jobDir.includes(state.runId), true);
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(cwd);
  }
});

test('retro run <archivedRunId> --layer 2 reads artifacts from the archive instead of hot workspace runtime', async () => {
  const home = makeTempDir('super-orch-home-archive-l2-');
  const { dir: hotCwd, runtimeDir: hotRuntime } = makeWorkspaceWithRuntime('hot-workspace-');
  const { dir: sourceDir } = makeWorkspaceWithRuntime('source-repo-');
  const archivedRunId = '20260101-090000-eeeeee';
  const archiveAbs = path.join(sourceDir, '.super-orch', 'runtime', 'archive', '20260101-090000-archived');
  try {
    fs.mkdirSync(archiveAbs, { recursive: true });
    fs.writeFileSync(
      path.join(archiveAbs, 'state.json'),
      JSON.stringify(makeRichFailedState({ runId: archivedRunId, slug: 'archived-slug' }), null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(archiveAbs, 'self-review.md'),
      '# Archived review\n\narchived-review-marker\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(hotRuntime, 'self-review.md'),
      '# Hot review\n\nhot-review-marker\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(hotRuntime, 'review-1.md'),
      '# Hot audit\n\nHOT_REVIEW_SENTINEL\n',
      'utf8',
    );
    appendTelemetryRecord(
      {
        runId: archivedRunId,
        deltaCycle: 0,
        status: 'failed',
        repoName: 'source-repo-name',
        slug: 'archived-slug',
        archivePath: archiveAbs,
        workflowVersion: '0.1.0',
        workflowCommit: 'abc1234',
        healthScore: 60,
        metrics: { totalTokens: 100 },
        anomalies: [],
        recordedAt: new Date().toISOString(),
      },
      { homeDir: home },
    );
    let stagedJobDir = null;
    const res = await handleRetroCli(
      ['run', archivedRunId, '--layer', '2', '--json'],
      hotCwd,
      {
        homeDir: home,
        spawnIntrospectWorker: (jobDir) => {
          stagedJobDir = jobDir;
          return { pid: 123 };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.ok(stagedJobDir);
    const job = JSON.parse(fs.readFileSync(path.join(stagedJobDir, 'job.json'), 'utf8'));
    assert.equal(job.repoName, 'source-repo-name');
    const artifactDir = path.join(stagedJobDir, 'artifacts');
    const artifactFiles = fs.readdirSync(artifactDir).sort();
    assert.deepEqual(artifactFiles, ['self-review.md']);
    const archivedArtifact = fs.readFileSync(path.join(artifactDir, 'self-review.md'), 'utf8');
    assert.ok(archivedArtifact.includes('archived-review-marker'));
    assert.equal(archivedArtifact.includes('hot-review-marker'), false);
    assert.equal(fs.existsSync(path.join(artifactDir, 'review-1.md')), false);
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(hotCwd);
    safeRemoveDir(sourceDir);
  }
});

test('install-skill installs super-orch-retro alongside super-orch and super-orch-btw', () => {
  const home = makeTempDir('super-orch-home-skill-');
  try {
    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'install-skill.mjs'), '--home', home],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, SUPER_ORCH_HOME: home },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    for (const root of ['.agents', path.join('.gemini', 'config')]) {
      for (const name of ['super-orch', 'super-orch-btw', 'super-orch-retro']) {
        const dest = path.join(home, root, 'skills', name, 'SKILL.md');
        assert.ok(fs.existsSync(dest), `missing installed skill ${dest}`);
      }
    }
    const retroSkill = fs.readFileSync(
      path.join(home, '.agents', 'skills', 'super-orch-retro', 'SKILL.md'),
      'utf8',
    );
    assert.match(retroSkill, /super-orch retro summary/);
    assert.match(retroSkill, /proposals list/);
    assert.match(retroSkill, /plan\.md/);
  } finally {
    safeRemoveDir(home);
  }
});

test('install-skill ignores SUPER_ORCH_HOME and installs under --home or os.homedir()', () => {
  const home = makeTempDir('super-orch-skill-home-');
  const decoy = makeTempDir('super-orch-home-decoy-');
  const fakeHome = makeTempDir('super-orch-fake-home-');
  try {
    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'install-skill.mjs')],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          SUPER_ORCH_HOME: decoy,
          SUPER_ORCH_SKILL_HOME: '',
          HOME: fakeHome,
          USERPROFILE: fakeHome,
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    for (const root of ['.agents', path.join('.gemini', 'config')]) {
      for (const name of ['super-orch', 'super-orch-btw', 'super-orch-retro']) {
        assert.ok(
          fs.existsSync(path.join(fakeHome, root, 'skills', name, 'SKILL.md')),
          `expected skill under os.homedir() mirror ${root}/${name}`,
        );
        assert.equal(
          fs.existsSync(path.join(decoy, root, 'skills', name, 'SKILL.md')),
          false,
          'SUPER_ORCH_HOME must not redirect skill installation',
        );
      }
    }
    assert.equal(fs.existsSync(path.join(home, '.agents')), false);
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(decoy);
    safeRemoveDir(fakeHome);
  }
});

test('pipeline completion runs Layer 1, archives introspect.json, keeps formal report clean, and stages Layer 2', async () => {
  const dir = makeTempGitRepo();
  const home = makeTempDir('super-orch-home-pipeline-');
  const prevHome = process.env.SUPER_ORCH_HOME;
  process.env.SUPER_ORCH_HOME = home;
  try {
    fs.mkdirSync(path.join(dir, '.super-orch', 'runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.super-orch', 'runtime', 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'Add multiply function',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Open Questions (Q&A)',
        '',
        '## Locked Plan',
        '1. Export multiply(a, b) in app.js with full validation and tests.',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const opencodeCalls = [];
    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        opencodeCalls.push(opts);
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 'ses_ref1', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 100 } };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const mul = (a, b) => a * b;\n', 'utf8');
          return { sessionId: 'ses_impl', text: 'implemented', durationSec: 2, usage: { total_tokens: 200 } };
        }
        if (opts.title.startsWith('Super-Orch self-review')) {
          return { sessionId: 'ses_self', text: 'looks clean', durationSec: 1, usage: { total_tokens: 150 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(
            getRuntimePath(dir, 'report.md'),
            '# 开发报告\n\n## 1. 背景与目标\nAdd multiply\n',
            'utf8',
          );
          return { sessionId: 'ses_report', text: 'report written', durationSec: 1, usage: { total_tokens: 90 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        if (opts.schemaName === 'audit-1-verdict') {
          fs.writeFileSync(getRuntimePath(dir, 'review-1.md'), '# Audit 1\n\nAll good.\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 0,
              summary: 'Clean implementation',
              key_issues: [],
            },
            conversationId: 'conv_a1',
            durationSec: 2,
            usage: { total_tokens: 500 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    };
    const config = resolveConfig(dir, { prd: false, introspect: 'always' });
    assert.equal(config.prd, false);
    const result = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    const { state, summaryPath, reportPath, archiveDir, formalReportPath, introspectJobDir } = result;
    assert.equal(state.status, 'completed');
    assert.ok(state.introspect && typeof state.introspect.healthScore === 'number');
    assert.equal(state.finishedAt, state.updatedAt ? state.finishedAt : state.finishedAt);
    assert.ok(state.finishedAt);
    assert.equal(state.pausedAt, null);
    assert.ok(introspectJobDir && fs.existsSync(path.join(introspectJobDir, 'job.json')));
    const jobJson = JSON.parse(fs.readFileSync(path.join(introspectJobDir, 'job.json'), 'utf8'));
    assert.equal(jobJson.status, 'pending');
    assert.equal(jobJson.runId, state.runId);
    assert.equal(jobJson.archiveAbsPath, path.resolve(dir, archiveDir));

    // Runtime artifacts
    const introspectPath = path.join(dir, '.super-orch', 'runtime', 'introspect.json');
    assert.ok(fs.existsSync(introspectPath));
    const summaryText = fs.readFileSync(summaryPath, 'utf8');
    assert.ok(summaryText.includes('## Workflow Introspection'));
    assert.ok(reportPath && fs.existsSync(reportPath));
    const reportText = fs.readFileSync(reportPath, 'utf8');
    assert.equal(reportText.includes('## Workflow Introspection'), false);
    assert.ok(formalReportPath);
    const formalText = fs.readFileSync(path.join(dir, formalReportPath), 'utf8');
    assert.equal(formalText.includes('## Workflow Introspection'), false);

    // Archive contains introspect.json + updated summary/state
    assert.ok(archiveDir);
    assert.ok(fs.existsSync(path.join(dir, archiveDir, 'introspect.json')));
    assert.ok(fs.readFileSync(path.join(dir, archiveDir, 'summary.md'), 'utf8').includes('## Workflow Introspection'));
    const archivedState = JSON.parse(fs.readFileSync(path.join(dir, archiveDir, 'state.json'), 'utf8'));
    assert.equal(archivedState.status, 'completed');
    assert.ok(archivedState.introspect);

    // Call metadata enriched in real pipeline
    assert.ok(state.calls.length > 0);
    assert.ok(state.calls.every((call) => 'effort' in call && 'sessionReused' in call && 'errorCategory' in call));
    assert.ok(state.calls.some((call) => call.runner === 'opencode' && call.effort));

    // Global ledger record
    const records = readTelemetryRecords({ homeDir: home });
    assert.equal(records.length, 1);
    assert.equal(records[0].runId, state.runId);
    assert.equal(records[0].status, 'completed');
    assert.equal(records[0].archivePath, path.resolve(dir, archiveDir));
    assert.equal(records[0].repoName, path.basename(dir));

    // Digest printed after the stats table in run.log
    const runLog = fs.readFileSync(getRuntimePath(dir, 'run.log'), 'utf8');
    const statsIndex = runLog.lastIndexOf('Super-Orch 执行统计');
    const digestIndex = runLog.lastIndexOf('自省评分');
    assert.ok(statsIndex >= 0 && digestIndex > statsIndex, 'digest must appear after stats table');
  } finally {
    process.env.SUPER_ORCH_HOME = prevHome;
    safeRemoveDir(home);
    safeRemoveDir(dir);
  }
});

test('pipeline circuit_broken failure attaches introspectJobDir, writes introspect artifacts, and prints digest', async () => {
  const dir = makeTempGitRepo();
  const home = makeTempDir('super-orch-home-pipeline-fail-');
  const prevHome = process.env.SUPER_ORCH_HOME;
  process.env.SUPER_ORCH_HOME = home;
  try {
    fs.mkdirSync(path.join(dir, '.super-orch', 'runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.super-orch', 'runtime', 'plan.md'),
      [
        '# Plan',
        '## Verify Commands',
        '```sh',
        'npm test',
        '```',
        '## Locked Plan',
        '1. Update app.js with exported sub(a, b).',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: false, skipped: false, failedCommand: 'npm test', exitCode: 1, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 'ses_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 50 } };
        }
        fs.appendFileSync(path.join(dir, 'app.js'), `// ${opts.title}\n`, 'utf8');
        return { sessionId: 'ses_code', text: 'done', durationSec: 1, usage: { total_tokens: 50 } };
      },
      agy: async () => ({
        text: 'ok',
        structuredOutput: {
          verdict: 'APPROVE',
          blocking_count: 0,
          action_items_count: 0,
          summary: 'ok',
          key_issues: [],
        },
        conversationId: 'c1',
        durationSec: 1,
        usage: { total_tokens: 50 },
      }),
    };
    const config = resolveConfig(dir, { prd: false, maxVerifyRetries: 1, maxReplans: 0, introspect: 'auto' });
    let caught = null;
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      (err) => {
        caught = err;
        return /Circuit breaker tripped/.test(err.message);
      },
    );
    assert.ok(caught);
    assert.ok(caught.introspectJobDir && fs.existsSync(path.join(caught.introspectJobDir, 'job.json')));
    assert.equal(caught.introspectSync, false);
    const state = loadState(dir);
    assert.equal(state.status, 'circuit_broken');
    assert.equal(state.finishedAt, state.error.at);
    assert.ok(state.introspect && state.introspect.status === 'circuit_broken');
    assert.ok(fs.existsSync(path.join(dir, '.super-orch', 'runtime', 'introspect.json')));
    const records = readTelemetryRecords({ homeDir: home });
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'circuit_broken');
    assert.equal(records[0].runId, state.runId);
    const runLog = fs.readFileSync(getRuntimePath(dir, 'run.log'), 'utf8');
    const statsIndex = runLog.lastIndexOf('未完成');
    const digestIndex = runLog.lastIndexOf('自省评分');
    assert.ok(statsIndex >= 0 && digestIndex > statsIndex);
    const jobJson = JSON.parse(fs.readFileSync(path.join(caught.introspectJobDir, 'job.json'), 'utf8'));
    assert.equal(jobJson.status, 'pending');
    assert.equal(jobJson.runId, state.runId);
  } finally {
    process.env.SUPER_ORCH_HOME = prevHome;
    safeRemoveDir(home);
    safeRemoveDir(dir);
  }
});

test('bin releases run.lock strictly before spawning the detached Layer 2 worker', () => {
  const tmpRepo = makeTempDir('super-orch-order-repo-');
  const ws = makeTempDir('super-orch-order-ws-');
  const home = makeTempDir('super-orch-order-home-');
  try {
    fs.cpSync(path.join(repoRoot, 'bin'), path.join(tmpRepo, 'bin'), { recursive: true });
    fs.cpSync(path.join(repoRoot, 'src'), path.join(tmpRepo, 'src'), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(tmpRepo, 'package.json'));

    // Stub pipeline to return a staged job dir without running real stages.
    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'pipeline.mjs'),
      `import fs from 'node:fs';
import path from 'node:path';
export async function runPipeline({ cwd }) {
  fs.appendFileSync(path.join(cwd, 'order.log'), 'pipeline\\n', 'utf8');
  const jobDir = path.join(cwd, 'fake-job');
  fs.mkdirSync(jobDir, { recursive: true });
  return { introspectJobDir: jobDir };
}
`,
      'utf8',
    );
    // Stub worker launcher to record lock existence at spawn time.
    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'introspect', 'worker.mjs'),
      `import fs from 'node:fs';
import path from 'node:path';
export function spawnIntrospectWorker(jobDir) {
  const lockPath = path.join(process.cwd(), '.super-orch', 'runtime', 'run.lock');
  fs.appendFileSync(
    path.join(process.cwd(), 'order.log'),
    'spawn:lockExists=' + fs.existsSync(lockPath) + ':job=' + path.basename(jobDir) + '\\n',
    'utf8',
  );
  return { pid: 1, unref() {} };
}
export async function runIntrospectJob() {
  return { ok: true, status: 'done' };
}
`,
      'utf8',
    );
    // Instrument copied releaseRunLock to log before removal.
    const statePath = path.join(tmpRepo, 'src', 'state.mjs');
    const stateSrc = fs.readFileSync(statePath, 'utf8');
    const releaseRe =
      /export function releaseRunLock\(cwd\) \{\r?\n  const lockPath = getRunLockPath\(cwd\);/;
    assert.match(stateSrc, releaseRe);
    fs.writeFileSync(
      statePath,
      stateSrc.replace(
        releaseRe,
        "export function releaseRunLock(cwd) {\n  try { fs.appendFileSync(path.join(cwd, 'order.log'), 'releaseRunLock\\n', 'utf8'); } catch {}\n  const lockPath = getRunLockPath(cwd);",
      ),
      'utf8',
    );

    const runtimeDir = path.join(ws, '.super-orch', 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(
      path.join(runtimeDir, 'plan.md'),
      '# Plan\n## Verify Commands\n```sh\nnode -e "process.exit(0)"\n```\n## Locked Plan\n1. Test ordering.\n',
      'utf8',
    );
    const res = spawnSync(
      process.execPath,
      [path.join(tmpRepo, 'bin', 'super-orch.mjs'), '--from-plan'],
      {
        cwd: ws,
        encoding: 'utf8',
        env: { ...process.env, SUPER_ORCH_HOME: home },
        timeout: 20000,
      },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const order = fs
      .readFileSync(path.join(ws, 'order.log'), 'utf8')
      .trim()
      .split('\n');
    const releaseIdx = order.indexOf('releaseRunLock');
    const spawnIdx = order.findIndex((line) => line.startsWith('spawn:lockExists=false:job=fake-job'));
    const pipelineIdx = order.indexOf('pipeline');
    assert.ok(pipelineIdx >= 0, order.join(' | '));
    assert.ok(releaseIdx > pipelineIdx, order.join(' | '));
    assert.ok(spawnIdx > releaseIdx, `expected releaseRunLock before spawn: ${order.join(' | ')}`);
    assert.equal(fs.existsSync(path.join(runtimeDir, 'run.lock')), false);
  } finally {
    safeRemoveDir(tmpRepo);
    safeRemoveDir(ws);
    safeRemoveDir(home);
  }
});

test('spawnIntrospectWorker detaches with isolated cwd/env and unrefs child', async () => {
  const home = makeTempDir('super-orch-home-spawn-');
  const jobDir = path.join(getIntrospectJobsDir({ homeDir: home }), 'spawn-test');
  const fakeBin = path.join(home, 'fake-bin.mjs');
  const marker = path.join(home, 'marker.json');
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    fakeBin,
    `import fs from 'node:fs';
fs.writeFileSync(process.env.MARKER_PATH, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), home: process.env.SUPER_ORCH_HOME }), 'utf8');
`,
    'utf8',
  );
  const prevMarker = process.env.MARKER_PATH;
  process.env.MARKER_PATH = marker;
  try {
    const child = spawnIntrospectWorker(jobDir, { binPath: fakeBin, homeDir: home });
    assert.ok(child && typeof child.unref === 'function');
    assert.equal(child.spawnargs.slice(-4).join('|'), `retro|_worker|--job|${path.resolve(jobDir)}`);
    assert.equal(child.spawnfile, process.execPath);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(marker), 'detached worker did not write marker');
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(path.resolve(parsed.cwd), path.resolve(jobDir));
    assert.deepEqual(parsed.args, ['retro', '_worker', '--job', path.resolve(jobDir)]);
    assert.equal(parsed.home, path.resolve(home));
  } finally {
    if (prevMarker === undefined) delete process.env.MARKER_PATH;
    else process.env.MARKER_PATH = prevMarker;
    safeRemoveDir(home);
  }
});

test('parseIntrospectModelOutput accepts fenced/camelCase JSON fail-safely', () => {
  const ok = parseIntrospectModelOutput(
    'prefix\n```json\n' +
      JSON.stringify({
        summary: 's',
        rootCauses: [{ title: 'c', category: 'prompt_gap', evidence: ['e'], confidence: 'high' }],
        proposals: [
          {
            fingerprint: 'fp',
            title: 't',
            category: 'state_machine',
            target_module: 'src/pipeline.mjs',
            impact: 'quality',
            priority: 'p1',
            confidence: 'medium',
            rationale: 'r',
            suggested_change: 'sc',
          },
        ],
      }) +
      '\n```\npost',
  );
  assert.equal(ok.parseOk, true);
  assert.equal(ok.diagnosis.rootCauses.length, 1);
  assert.equal(ok.diagnosis.proposals[0].targetModule, 'src/pipeline.mjs');
  assert.equal(ok.diagnosis.proposals[0].suggestedChange, 'sc');
  assert.equal(ok.diagnosis.proposals[0].priority, 'P1');
  const bad = parseIntrospectModelOutput('just prose without json');
  assert.equal(bad.parseOk, false);
  assert.equal(bad.diagnosis, null);
});

test('introspect defaults: effort high, legacy medium normalized, unsupported user values rejected', () => {
  assert.equal(DEFAULT_CONFIG.introspectEffort, 'high');
  assert.equal(DEFAULT_STAGE_CODER_EFFORT.introspect, 'high');
  const dir = makeTempDir('super-orch-effort-');
  const home = makeTempDir('super-orch-effort-home-');
  const prevHome = process.env.SUPER_ORCH_HOME;
  try {
    assert.equal(resolveConfig(dir).introspectEffort, 'high');
    assert.equal(resolveConfig(dir, { introspectEffort: 'medium' }).introspectEffort, 'high');
    assert.equal(resolveConfig(dir, { introspectEffort: 'low' }).introspectEffort, 'low');
    process.env.SUPER_ORCH_HOME = home;
    assert.throws(() => setUserConfigValue('introspectEffort', 'medium'), /Invalid introspectEffort/);
    assert.equal(setUserConfigValue('introspectEffort', 'max').introspectEffort, 'max');
  } finally {
    process.env.SUPER_ORCH_HOME = prevHome;
    safeRemoveDir(dir);
    safeRemoveDir(home);
  }
});

test('introspection job ids are path-safe, deltaCycle-scoped, and JSON/quoted secrets are redacted', () => {
  const home = makeTempDir('super-orch-home-safe-id-');
  const { dir: cwd, runtimeDir } = makeWorkspaceWithRuntime('safe-id-repo-');
  try {
    const jobsDir = getIntrospectJobsDir({ homeDir: home });
    fs.mkdirSync(jobsDir, { recursive: true });
    const sibling = path.join(jobsDir, 'keep-me.txt');
    fs.writeFileSync(sibling, 'keep', 'utf8');
    const state = makeRichFailedState({ runId: '..', slug: 'dots' });
    const snapshot = prepareIntrospectJobSnapshot({
      cwd,
      state,
      archiveAbsPath: null,
      config: { ...state.config, introspectEffort: 'medium' },
      homeDir: home,
    });
    assert.equal(path.dirname(path.resolve(snapshot.jobDir)), path.resolve(jobsDir));
    assert.equal(fs.existsSync(sibling), true, 'sibling files must not be deleted');
    const job = JSON.parse(fs.readFileSync(path.join(snapshot.jobDir, 'job.json'), 'utf8'));
    assert.equal(job.effort, 'high');
    assert.equal(path.dirname(path.resolve(snapshot.jobDir)), path.resolve(jobsDir));

    const stateX = { ...state, runId: 'run-x', deltaCycle: 0 };
    const s0 = prepareIntrospectJobSnapshot({
      cwd,
      state: stateX,
      archiveAbsPath: null,
      config: state.config,
      homeDir: home,
    });
    const s1 = prepareIntrospectJobSnapshot({
      cwd,
      state: { ...stateX, deltaCycle: 1 },
      archiveAbsPath: null,
      config: state.config,
      homeDir: home,
    });
    assert.notEqual(s0.jobDir, s1.jobDir);

    fs.writeFileSync(
      path.join(runtimeDir, 'self-review.md'),
      '{"password": "jsonsecret12345", "api_key":"abc12345"} AIzaSyA1234567890abcdefghijklmno\n',
      'utf8',
    );
    const snap2 = prepareIntrospectJobSnapshot({
      cwd,
      state: { ...state, runId: 'redact-run', deltaCycle: 0 },
      archiveAbsPath: null,
      config: state.config,
      redactValues: ['jsonsecret12345'],
      homeDir: home,
    });
    const artifact = fs.readFileSync(path.join(snap2.artifactsDir, 'self-review.md'), 'utf8');
    assert.equal(artifact.includes('jsonsecret12345'), false);
    assert.equal(artifact.includes('abc12345'), false);
    assert.equal(artifact.includes('AIzaSy'), false);
    assert.match(artifact, /\[redacted-secret\]/);
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(cwd);
  }
});

test('telemetry ledger ignores volatile wait metrics and proposal occurrences are idempotent per runId', () => {
  const home = makeTempDir('super-orch-home-idem-');
  try {
    const base = {
      runId: 'run-idem',
      deltaCycle: 0,
      status: 'completed',
      repoName: 'repo-a',
      healthScore: 88,
      metrics: { wallTimeSec: 10, humanWaitSec: 0, totalTokens: 20 },
      anomalies: [],
    };
    const first = appendTelemetryRecord(base, { homeDir: home });
    assert.equal(first.appended, true);
    const resumed = appendTelemetryRecord(
      { ...base, metrics: { wallTimeSec: 99, humanWaitSec: 12, totalTokens: 20 } },
      { homeDir: home },
    );
    assert.equal(resumed.appended, false);
    assert.equal(resumed.duplicate, true);
    const changed = appendTelemetryRecord({ ...base, healthScore: 80 }, { homeDir: home });
    assert.equal(changed.appended, true);

    const firstUpsert = upsertProposals(
      [{ fingerprint: 'idem-fp', title: 'Idem', priority: 'P1', confidence: 'high' }],
      { homeDir: home, runId: 'run-a' },
    );
    assert.equal(firstUpsert.addedCount, 1);
    const repeat = upsertProposals(
      [{ fingerprint: 'idem-fp', title: 'Idem again' }],
      { homeDir: home, runId: 'run-a' },
    );
    assert.equal(repeat.updatedCount, 1);
    assert.equal(
      repeat.proposals.find((p) => p.fingerprint === 'idem-fp').occurrences,
      1,
      'same runId rerun must not inflate occurrences',
    );
    const otherRun = upsertProposals(
      [{ fingerprint: 'idem-fp', title: 'Idem from another run' }],
      { homeDir: home, runId: 'run-b' },
    );
    assert.equal(
      otherRun.proposals.find((p) => p.fingerprint === 'idem-fp').occurrences,
      2,
    );
  } finally {
    safeRemoveDir(home);
  }
});

test('corrupt user config and proposals are backed up and never overwritten', () => {
  const home = makeTempDir('super-orch-home-corrupt-');
  const prevHome = process.env.SUPER_ORCH_HOME;
  try {
    process.env.SUPER_ORCH_HOME = home;
    const configPath = path.join(home, 'config.json');
    const badConfig = '{"introspect": "auto", ';
    fs.writeFileSync(configPath, badConfig, 'utf8');
    assert.throws(() => setUserConfigValue('introspect', 'off'), /not valid JSON/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), badConfig);
    assert.ok(
      fs.readdirSync(home).some((name) => name.startsWith('config.json.corrupt-')),
      'corrupt config must be backed up',
    );

    const proposalsDir = path.join(home, 'proposals');
    fs.mkdirSync(proposalsDir, { recursive: true });
    const proposalsPath = path.join(proposalsDir, 'proposals.json');
    const badProposals = '{"version": 1, "proposals": [';
    fs.writeFileSync(proposalsPath, badProposals, 'utf8');
    assert.throws(
      () => upsertProposals([{ fingerprint: 'fp-x', title: 'X' }], { homeDir: home }),
      /not valid JSON/,
    );
    assert.equal(fs.readFileSync(proposalsPath, 'utf8'), badProposals);
    assert.ok(
      fs.readdirSync(proposalsDir).some((name) => name.startsWith('proposals.json.corrupt-')),
      'corrupt proposals must be backed up',
    );
  } finally {
    process.env.SUPER_ORCH_HOME = prevHome;
    safeRemoveDir(home);
  }
});

test('retro run --layer 1 does not overwrite state.json while run.lock is active', async () => {
  const home = makeTempDir('super-orch-home-lockrun-');
  const { dir: cwd, runtimeDir } = makeWorkspaceWithRuntime('retro-lock-repo-');
  try {
    const state = makeRichFailedState({ runId: 'lock-run-1', status: 'running' });
    const statePath = path.join(runtimeDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(runtimeDir, 'run.lock'),
      `${JSON.stringify({ pid: process.pid, mode: 'pipeline', startedAt: new Date().toISOString() })}\n`,
      'utf8',
    );
    const before = fs.readFileSync(statePath, 'utf8');
    const res = await handleRetroCli(['run', '--layer', '1', '--json'], cwd, { homeDir: home });
    assert.equal(res.layer, 1);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before, 'active run state.json must not be overwritten');
  } finally {
    safeRemoveDir(home);
    safeRemoveDir(cwd);
  }
});
