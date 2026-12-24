import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';

import { diffConfigs, mergeResumeConfig, pickSavedConfig, resolveConfig } from '../src/config.mjs';
import {
  buildLiveStageAssetEnv,
  detectSecretWarnings,
  initLiveTestsScaffold,
  loadLayeredLiveInputsEnv,
  loadLiveAssetsContext,
  matchGlobPath,
  parseSuiteExemptionsField,
  parseSuiteFrontmatter,
  promoteLiveAssets,
  resolveFixtureReference,
  resolveLiveAssetRoots,
  resolveLiveFixtures,
  resolveMainWorktreeRoot,
  selectLiveSuitesForScope,
  validateAccountDataModes,
  validateLiveTestsDir,
} from '../src/live-assets.mjs';
import {
  acquireRunLock,
  createLogger,
  ensureGitInfoExclude,
  formatLocalTime,
  getRunLockPath,
  loadState,
  releaseRunLock,
} from '../src/state.mjs';
import { extractAgyStreamStats, parseAgyJsonOutput, parseAgyStreamJson } from '../src/runners/agy.mjs';
import {
  formatOpencodeModel,
  formatTextSnippet,
  formatToolUseSummary,
  parseOpencodeNdjson,
  runOpencode,
} from '../src/runners/opencode.mjs';
import { createActivityReporter, isReadOnlyShellCommand } from '../src/activity-reporter.mjs';
import { createGitGuard, extractAddedLineHints, getChangedFiles } from '../src/git-guard.mjs';
import {
  detectProjectVerifyCommands,
  extractVerifyCommandsFromPlan,
  resolveVerifyCommands,
  runVerifySuite,
} from '../src/verify.mjs';
import {
  archiveRunArtifacts,
  cleanStaleRunArtifacts,
  deriveTaskSlug,
  publishFormalReport,
  sanitizeSlug,
} from '../src/archive.mjs';
import {
  LIVE_VERIFY_DRIVERS,
  LIVE_VERIFY_SURFACES,
  LIVE_VERIFY_STEP_NAMES,
  acquireResourceLocks,
  detectSurfacesFromScope,
  enforceLiveCasesOnlyEdit,
  enforceLiveVerifyPlanOnlyEdit,
  evaluateLiveCoverage,
  evaluateLiveInputReadiness,
  evaluateLiveVerifyCoverage,
  formatLiveVerifyPreflightNotes,
  generateLiveInputsTemplate,
  getLiveInputsFilePath,
  inspectLiveCasesFile,
  inspectLiveVerificationPlan,
  isLiveVerifyPlanReady,
  loadLiveInputsEnv,
  mergeLiveEnv,
  parseCasesFromText,
  parseLiveVerifyResult,
  parseRequiredHumanInputs,
  probeLiveVerifyEnvironment,
  redactSecretValues,
  releaseAllActiveResourceLocks,
  releaseResourceLocks,
  resolveLiveCasesFile,
  resolveResourceLockKeys,
  waitForHumanAction,
} from '../src/live-verify.mjs';
import { classifyError, createTypedError, isInvalidSessionError } from '../src/retry.mjs';
import {
  areOrcaAgentHooksEnabled,
  buildOrcaAgentHookPayload,
  createOrcaClient,
  resolveOrcaHookContext,
  stripStatusPrefix,
} from '../src/runners/orca.mjs';
import {
  appendQuestionsToPlan,
  buildPlanDiffText,
  buildPreAuditContext,
  checkFixResponseCoverage,
  countOpenQuestions,
  countReviewFindings,
  detectBlockerEscalation,
  detectNoQuestions,
  enforceOpenQuestionsOnlyEdit,
  hasRealLockedPlan,
  hasVerifyCommandsSection,
  isVerifyReady,
  parseAuditVerdict,
  parseRefineAskResult,
  preflightPlan,
  restoreProtectedAiFiles,
  reviewRequestsCasesUpdate,
  runPipeline,
  snapshotProtectedAiFiles,
} from '../src/pipeline.mjs';
import {
  AUDIT_VERDICT_SCHEMA,
  LIVE_CASES_TEMPLATE,
  LIVE_TRIAGE_SCHEMA,
  LIVE_VERIFY_SCHEMA,
  PLAN_TEMPLATE,
  PRD_TEMPLATE,
  PROMPTS,
  REFINE_ANSWER_SCHEMA,
  REFINE_ASK_SCHEMA,
} from '../src/prompts.mjs';
import {
  DEFAULT_PRD_DIR,
  DEFAULT_PRD_FILE,
  DEFAULT_PRD_INITIAL_FILE,
  PRD_REPORT_LINK_MARKER,
  inspectPrdDocument,
  isPrdReady,
  loadAndStageFromPrd,
  prependPrdLinkToReport,
  publishFormalPrd,
  resolvePrdSourcePath,
  shouldTriggerPrdGate,
  snapshotInitialPrdIfMissing,
} from '../src/prd.mjs';
import { extractMarkdownSection, inspectVerifyCommandsSection } from '../src/verify.mjs';
import {
  STATS_APPENDIX_MARKER,
  appendCall,
  collectArchiveStats,
  computeLiveVerifyMetrics,
  computeReviewMetrics,
  computeRunStats,
  displayWidth,
  formatCallSummary,
  formatDuration,
  formatTokens,
  padDisplay,
  renderHistoricalStats,
  renderStatsMarkdown,
  renderStatsTables,
} from '../src/stats.mjs';
import { makeFakeOrca, makeTempGitRepo, writeMinimalLockedPlan } from './helpers/core-helpers.mjs';

test('orca hook client reports working, needs-input, and done to the managed terminal hook endpoint', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        token: req.headers['x-orca-agent-hook-token'],
        body: JSON.parse(body || '{}'),
      });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const port = server.address().port;
    const env = {
      SUPER_ORCH_ORCA_AGENT_HOOK: '1',
      ORCA_AGENT_HOOK_PORT: String(port),
      ORCA_AGENT_HOOK_TOKEN: 'hook-token',
      ORCA_AGENT_HOOK_ENV: 'production',
      ORCA_AGENT_HOOK_VERSION: '1',
      ORCA_PANE_KEY: 'tab-1:leaf-1',
      ORCA_TAB_ID: 'tab-1',
      ORCA_WORKTREE_ID: 'worktree-1',
      ORCA_OPENCODE_AGENT: 'opencode2',
    };
    const orca = createOrcaClient({ cwd: process.cwd(), env });
    assert.equal(orca.agentHooksEnabled, true);
    assert.equal(resolveOrcaHookContext(env)?.route, '/hook/opencode2');

    const working = await orca.reportAgentStatus({ state: 'working' });
    const attention = await orca.reportAgentStatus({
      state: 'needs_input',
      header: 'Super-Orch',
      question: '请扫码登录后运行 super-orch --resume',
    });
    const done = await orca.reportAgentStatus({ state: 'done' });
    assert.equal(working.ok, true);
    assert.equal(attention.ok, true);
    assert.equal(done.ok, true);
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/hook/opencode2');
      assert.equal(request.token, 'hook-token');
      assert.equal(request.body.paneKey, 'tab-1:leaf-1');
      assert.equal(request.body.tabId, 'tab-1');
      assert.equal(request.body.worktreeId, 'worktree-1');
      assert.equal(request.body.env, 'production');
      assert.equal(request.body.version, '1');
    }
    assert.equal(requests[0].body.payload.hook_event_name, 'SessionBusy');
    assert.equal(requests[1].body.payload.hook_event_name, 'AskUserQuestion');
    assert.equal(requests[1].body.payload.tool_input.questions[0].header, 'Super-Orch');
    assert.equal(
      requests[1].body.payload.tool_input.questions[0].question,
      '请扫码登录后运行 super-orch --resume',
    );
    assert.equal(requests[2].body.payload.hook_event_name, 'SessionIdle');

    const payload = buildOrcaAgentHookPayload(resolveOrcaHookContext(env), {
      state: 'needs_input',
      question: 'line one\nline two',
    });
    assert.equal(payload.payload.tool_input.questions[0].question, 'line one line two');

    const repostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-repost-'));
    try {
      const statePath = path.join(repostDir, 'state.json');
      fs.writeFileSync(statePath, JSON.stringify({ status: 'needs_human', error: { at: 'paused-at' } }), 'utf8');
      const beforeRepost = requests.length;
      const scheduled = orca.repostAgentStatusLater({
        state: 'needs_input',
        question: 'delayed repost',
        delayMs: 30,
        statePath,
        expectedStatus: 'needs_human',
        expectedErrorAt: 'paused-at',
      });
      assert.equal(scheduled.ok, true);
      await new Promise((resolve) => setTimeout(resolve, 900));
      assert.equal(requests.length, beforeRepost + 1);
      assert.equal(requests.at(-1).body.payload.hook_event_name, 'AskUserQuestion');
      assert.equal(requests.at(-1).body.payload.tool_input.questions[0].question, 'delayed repost');

      fs.writeFileSync(statePath, JSON.stringify({ status: 'running' }), 'utf8');
      const skipBefore = requests.length;
      orca.repostAgentStatusLater({
        state: 'needs_input',
        question: 'should be skipped',
        delayMs: 20,
        statePath,
        expectedStatus: 'needs_human',
        expectedErrorAt: 'paused-at',
      });
      await new Promise((resolve) => setTimeout(resolve, 450));
      assert.equal(requests.length, skipBefore);
    } finally {
      fs.rmSync(repostDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('orca hook client refreshes endpoint coordinates from endpoint file and degrades without hook context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-hook-'));
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        url: req.url,
        token: req.headers['x-orca-agent-hook-token'],
        body: JSON.parse(body || '{}'),
      });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const endpointFile = path.join(dir, 'endpoint.cmd');
    const port = server.address().port;
    fs.writeFileSync(
      endpointFile,
      [
        `set ORCA_AGENT_HOOK_PORT=${port}`,
        'set ORCA_AGENT_HOOK_TOKEN=file-token',
        'set ORCA_AGENT_HOOK_ENV=production',
        'set ORCA_AGENT_HOOK_VERSION=1',
        'set "ORCA_AGENT_HOOK_CURL_CONFIG=%~dp0endpoint.curl"',
      ].join('\r\n'),
      'utf8',
    );
    const env = {
      SUPER_ORCH_ORCA_AGENT_HOOK: '1',
      ORCA_AGENT_HOOK_ENDPOINT: endpointFile,
      ORCA_AGENT_HOOK_PORT: '1',
      ORCA_AGENT_HOOK_TOKEN: 'stale-token',
      ORCA_PANE_KEY: 'tab-2:leaf-2',
      ORCA_OPENCODE_AGENT: 'opencode',
    };
    const disabled = createOrcaClient({
      cwd: dir,
      env: {
        ORCA_AGENT_HOOK_ENDPOINT: endpointFile,
        ORCA_PANE_KEY: 'tab-2:leaf-2',
        ORCA_OPENCODE_AGENT: 'opencode',
      },
    });
    assert.equal(areOrcaAgentHooksEnabled({}), false);
    assert.equal(disabled.agentHooksEnabled, false);
    assert.equal(disabled.getAgentHookTarget(), null);
    assert.deepEqual(await disabled.reportAgentStatus({ state: 'done' }), {
      ok: false,
      reason: 'orca_agent_hook_disabled',
    });
    assert.deepEqual(disabled.repostAgentStatusLater({ state: 'done' }), {
      ok: false,
      reason: 'orca_agent_hook_disabled',
    });
    assert.equal(requests.length, 0);

    const orca = createOrcaClient({ cwd: dir, env });
    const result = await orca.reportAgentStatus({ state: 'done' });
    assert.equal(result.ok, true);
    assert.equal(result.route, '/hook/opencode');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/hook/opencode');
    assert.equal(requests[0].token, 'file-token');
    assert.equal(requests[0].body.paneKey, 'tab-2:leaf-2');

    const noContext = await createOrcaClient({
      cwd: dir,
      env: { SUPER_ORCH_ORCA_AGENT_HOOK: '1' },
    }).reportAgentStatus({
      state: 'working',
    });
    assert.deepEqual(noContext, { ok: false, reason: 'no_orca_hook_context' });
    assert.equal(buildOrcaAgentHookPayload(null, { state: 'working' }), null);

    const target = {
      paneKey: 'old-pane:leaf',
      tabId: 'old-tab',
      worktreeId: 'old-wt',
      route: '/hook/opencode2',
    };
    const targetContext = resolveOrcaHookContext({ ORCA_AGENT_HOOK_ENDPOINT: endpointFile }, target);
    assert.equal(targetContext?.paneKey, 'old-pane:leaf');
    assert.equal(targetContext?.tabId, 'old-tab');
    await createOrcaClient({
      cwd: dir,
      env: { SUPER_ORCH_ORCA_AGENT_HOOK: '1', ORCA_AGENT_HOOK_ENDPOINT: endpointFile },
    }).reportAgentStatus({
      state: 'working',
      target,
    });
    assert.equal(requests.at(-1)?.body.paneKey, 'old-pane:leaf');

    const userDataDir = path.join(dir, 'profile');
    fs.mkdirSync(path.join(userDataDir, 'agent-hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, 'agent-hooks', 'endpoint.cmd'),
      fs.readFileSync(endpointFile, 'utf8'),
      'utf8',
    );
    const discovered = resolveOrcaHookContext({ ORCA_USER_DATA_PATH: userDataDir }, target);
    assert.equal(discovered?.port, port);
    assert.equal(discovered?.token, 'file-token');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseAgyJsonOutput handles clean JSON and prefixed warnings', () => {
  const clean = parseAgyJsonOutput('{"status":"SUCCESS","structured_output":{"verdict":"APPROVE"},"response":"ok"}');
  assert.equal(clean.structured_output.verdict, 'APPROVE');

  const noisy = parseAgyJsonOutput(
    'warn: something\n{"status":"SUCCESS","structured_output":{"verdict":"RE_REVIEW"},"response":"fix"}',
  );
  assert.equal(noisy.structured_output.verdict, 'RE_REVIEW');
});

test('parseOpencodeNdjson extracts sessionID, text, requestCount, toolCount, retryCount, and token usage', () => {
  const ndjson = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc123', part: {} }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_abc123', part: { tool: 'edit' } }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_abc123', part: { tool: 'read' } }),
    JSON.stringify({ type: 'retry', sessionID: 'ses_abc123', part: {} }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc123', part: { text: 'Hello ' } }),
    JSON.stringify({
      type: 'step_finish',
      sessionID: 'ses_abc123',
      part: { tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 5 } } },
    }),
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc123', part: {} }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc123', part: { text: 'World' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc123', part: { reason: 'stop' } }),
  ].join('\n');

  const parsed = parseOpencodeNdjson(ndjson);
  assert.equal(parsed.sessionId, 'ses_abc123');
  assert.equal(parsed.text, 'Hello World');
  assert.equal(parsed.requestCount, 2);
  assert.equal(parsed.toolCount, 2);
  assert.equal(parsed.retryCount, 1);
  assert.equal(parsed.usage.total_tokens, 130);
});

test('runOpencode attaches partial requestCount and toolCount on non-zero exit and keeps null when no JSON events arrive', async () => {
  const makeSpawn = (chunks, exitCode) => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 0;
    queueMicrotask(() => {
      for (const chunk of chunks) child.stdout.emit('data', Buffer.from(chunk, 'utf8'));
      child.emit('close', exitCode);
    });
    return child;
  };

  const partialStream = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_partial', part: {} }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_partial', part: { tool: 'read' } }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_partial', part: { tool: 'grep' } }),
    JSON.stringify({
      type: 'step_finish',
      sessionID: 'ses_partial',
      part: { reason: 'tool-calls', tokens: { input: 50, output: 10 } },
    }),
    JSON.stringify({ type: 'step_start', sessionID: 'ses_partial', part: {} }),
    '',
  ].join('\n');

  await assert.rejects(
    () =>
      runOpencode({
        cwd: process.cwd(),
        prompt: 'hello',
        timeoutMs: 0,
        idleTimeoutMs: 0,
        spawnFn: makeSpawn([partialStream], 1),
      }),
    (err) => {
      assert.equal(err.sessionId, 'ses_partial');
      assert.equal(err.requestCount, 1);
      assert.equal(err.toolCount, 2);
      assert.equal(err.retryCount, 0);
      return true;
    },
  );

  await assert.rejects(
    () =>
      runOpencode({
        cwd: process.cwd(),
        prompt: 'hello',
        timeoutMs: 0,
        idleTimeoutMs: 0,
        spawnFn: makeSpawn(['plain text failure\n'], 1),
      }),
    (err) => {
      assert.equal(err.requestCount, null);
      assert.equal(err.toolCount, null);
      assert.equal(err.retryCount, null);
      return true;
    },
  );

  const zeroEventSuccess = await runOpencode({
    cwd: process.cwd(),
    prompt: 'hello',
    timeoutMs: 0,
    idleTimeoutMs: 0,
    spawnFn: makeSpawn([''], 0),
  });
  assert.equal(zeroEventSuccess.requestCount, null);
  assert.equal(zeroEventSuccess.toolCount, null);
  assert.equal(zeroEventSuccess.retryCount, null);
});

test('formatLocalTime and formatToolUseSummary render local timezone and rich tool details', () => {
  const sampleDate = new Date(2026, 11, 17, 17, 48, 16);
  assert.equal(formatLocalTime(sampleDate), '2026-12-17 17:48:16');
  assert.match(formatLocalTime(sampleDate, { withOffset: true }), /^2026-12-17 17:48:16 \([+-]\d{2}:\d{2}\)$/);

  const cwd = path.resolve('D:/repo/demo');
  assert.equal(
    formatToolUseSummary(
      {
        tool: 'edit',
        state: {
          status: 'completed',
          input: {
            path: path.join(cwd, 'src', 'NoteEditor.tsx'),
            oldString: 'a\nb',
            newString: 'a\nb\nc\nd',
          },
        },
      },
      cwd,
    ),
    'edit src/NoteEditor.tsx (+4/-2 lines)',
  );
  assert.equal(
    formatToolUseSummary(
      {
        tool: 'write',
        state: {
          status: 'completed',
          input: { path: path.join(cwd, 'src', 'parser.ts'), content: 'line1\nline2\nline3' },
        },
      },
      cwd,
    ),
    'write src/parser.ts (3 lines)',
  );
  assert.equal(
    formatToolUseSummary(
      {
        tool: 'shell',
        state: { status: 'error', input: { command: 'npm test -- gallery.test.ts' } },
      },
      cwd,
    ),
    'shell: npm test -- gallery.test.ts [ERROR]',
  );
  assert.equal(formatTextSnippet('\n\n已完成编辑器接入\n细节略'), '已完成编辑器接入');
});

test('extractVerifyCommandsFromPlan and detectProjectVerifyCommands work by priority', () => {
  const plan = [
    '# Plan',
    '## Verify Commands',
    '```sh',
    '# comment',
    'npm run typecheck',
    'npm test',
    '```',
    '## Locked Plan',
    '- step 1',
  ].join('\n');

  assert.deepEqual(extractVerifyCommandsFromPlan(plan), ['npm run typecheck', 'npm test']);

  const skipPlan = '## Verify Commands\n```sh\nnone\n```\n';
  assert.deepEqual(extractVerifyCommandsFromPlan(skipPlan), []);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-detect-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc', test: 'node --test' } }),
      'utf8',
    );
    assert.deepEqual(detectProjectVerifyCommands(dir), ['npm run build', 'npm run test']);

    const resolvedCli = resolveVerifyCommands({
      cwd: dir,
      config: resolveConfig(dir, { verify: 'custom-check' }),
      planText: plan,
    });
    assert.equal(resolvedCli.source, 'config/cli');
    assert.deepEqual(resolvedCli.commands, ['custom-check']);

    const resolvedPlan = resolveVerifyCommands({
      cwd: dir,
      config: resolveConfig(dir),
      planText: plan,
    });
    assert.equal(resolvedPlan.source, 'plan.md');
    assert.deepEqual(resolvedPlan.commands, ['npm run typecheck', 'npm test']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: early-stop refine + fresh self-review + APPROVE skips fix_1 and audit_2', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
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
    const baseHead = git.getHeadCommit(dir);
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const opencodeCalls = [];
    const agyCalls = [];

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
          assert.equal(opts.sessionId, null, 'self-review MUST use a fresh session');
          return { sessionId: 'ses_self', text: 'looks clean', durationSec: 1, usage: { total_tokens: 150 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# 开发报告\n\n## 1. 背景与目标\nAdd multiply\n', 'utf8');
          return { sessionId: 'ses_report', text: 'report written', durationSec: 1, usage: { total_tokens: 90 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        agyCalls.push(opts);
        if (opts.schemaName === 'audit-1-verdict') {
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nAll good.\n', 'utf8');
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

    const config = resolveConfig(dir);
    const { state, summaryPath } = await runPipeline({
      cwd: dir,
      config,
      mode: 'from-plan',
      deps,
    });

    assert.equal(state.status, 'completed');
    assert.equal(state.refineLocked, true);
    assert.equal(state.audit1Verdict, 'APPROVE');
    assert.equal(state.steps.fix_1.skipped, true);
    assert.equal(state.steps.audit_2.skipped, true);
    assert.equal(agyCalls.length, 1);
    assert.equal(opencodeCalls.length, 4);
    assert.ok(fs.existsSync(summaryPath));
    assert.ok(state.formalReportPath && state.formalReportPath.startsWith('docs/dev-reports/'));
    assert.ok(fs.existsSync(path.join(dir, state.formalReportPath)));
    assert.ok(state.archiveDir && fs.existsSync(path.join(dir, state.archiveDir, 'report.md')));
    assert.ok(fs.existsSync(path.join(dir, state.archiveDir, 'plan.md')));
    assert.ok(!fs.existsSync(path.join(dir, state.archiveDir, 'self.diff')), 'large diffs must not bloat archive');

    // WIP checkpoints were squashed to baseHead and finalized into a single local commit on the current branch.
    assert.ok(state.finalCommit && state.finalCommit !== baseHead);
    assert.equal(git.getHeadCommit(dir), state.finalCommit);
    assert.equal(
      execFileSync('git', ['rev-list', '--count', `${baseHead}..HEAD`], { cwd: dir, encoding: 'utf8' }).trim(),
      '1',
    );
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('export const mul'));

    // Orca received visible sidebar displayName badges and final in-review + unread notification
    assert.equal(stripStatusPrefix('⏳ [3/6] gallery-notes'), 'gallery-notes');
    assert.equal(stripStatusPrefix('✅ ⏳ [5/6] gallery-notes'), 'gallery-notes');
    assert.ok(orca.calls.some((c) => c.displayName === '⏳ [3/6] demo-wt'));
    assert.ok(orca.calls.some((c) => c.displayName === '🔍 [5/6] demo-wt'));
    assert.ok(orca.renames.some((t) => t === '⏳ [3/6] Super-Orch'));
    const lastOrca = orca.calls.at(-1);
    assert.equal(lastOrca.displayName, '✅ demo-wt');
    assert.equal(lastOrca.workspaceStatus, 'in-review');
    assert.equal(lastOrca.unread, true);
    assert.equal(orca.agentReports[0]?.state, 'working');
    assert.equal(orca.agentReports.at(-1)?.state, 'done');
    assert.ok(!orca.agentReports.some((r) => r.state === 'needs_input'));
    assert.equal(orca.reposts.at(-1)?.state, 'done');
    assert.equal(orca.reposts.at(-1)?.expectedStatus, 'completed');
    assert.equal(orca.reposts.at(-1)?.expectedFinishedAt, state.finishedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: verify retry + RE_REVIEW triggers incremental Audit 2 and Fix 2', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let verifyCount = 0;
    const seenSessionIds = [];
    let audit2DiffContent = '';

    const deps = {
      git,
      orca,
      logger,
      verify: async () => {
        verifyCount += 1;
        // Fail once right after implement, pass every time after
        if (verifyCount === 1) {
          fs.writeFileSync(path.join(dir, '.ai', 'verify-error.log'), 'SyntaxError: mock\n', 'utf8');
          return { ok: false, skipped: false, failedCommand: 'npm test', exitCode: 1, results: [] };
        }
        return { ok: true, skipped: false, results: [] };
      },
      agy: async (opts) => {
        if (!opts.schemaName) {
          fs.writeFileSync(
            path.join(dir, '.ai', 'plan.md'),
            '# Plan\n## Verify Commands\n```sh\nnpm test\n```\n## Open Questions (Q&A)\n## Locked Plan\n',
            'utf8',
          );
          return { text: 'planned', structuredOutput: null, conversationId: 'c_plan', durationSec: 1, usage: { total_tokens: 300 } };
        }
        if (opts.schemaName === 'refine-answer-r1') {
          return {
            text: 'r1',
            structuredOutput: { locked: false, open_count: 1, summary: 'need round 2' },
            conversationId: 'c_r1',
            durationSec: 1,
            usage: { total_tokens: 200 },
          };
        }
        if (opts.schemaName === 'refine-answer-r2') {
          return {
            text: 'r2',
            structuredOutput: { locked: true, open_count: 0, summary: 'locked' },
            conversationId: 'c_r2',
            durationSec: 1,
            usage: { total_tokens: 200 },
          };
        }
        if (opts.schemaName === 'audit-1-verdict') {
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\nFix edge case\n', 'utf8');
          return {
            text: 'a1',
            structuredOutput: {
              verdict: 'RE_REVIEW',
              blocking_count: 1,
              action_items_count: 1,
              summary: 'Fix edge case',
              key_issues: ['Handle zero'],
            },
            conversationId: 'c_a1',
            durationSec: 2,
            usage: { total_tokens: 400 },
          };
        }
        if (opts.schemaName === 'audit-2-verdict') {
          audit2DiffContent = fs.readFileSync(path.join(dir, '.ai', 'review-2.diff'), 'utf8');
          fs.writeFileSync(path.join(dir, '.ai', 'review-2.md'), '# Audit 2\nMinor polish\n', 'utf8');
          return {
            text: 'a2',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 1,
              summary: 'One minor polish',
              key_issues: ['Add comment'],
            },
            conversationId: 'c_a2',
            durationSec: 1,
            usage: { total_tokens: 250 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
      opencode: async (opts) => {
        seenSessionIds.push({ title: opts.title, sessionId: opts.sessionId });
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const div = (a, b) => a / b;\n', 'utf8');
          return { sessionId: 'ses_impl_1', text: 'impl', durationSec: 1, usage: { total_tokens: 100 } };
        }
        if (opts.title.startsWith('Super-Orch verify-fix')) {
          assert.equal(opts.sessionId, 'ses_impl_1', 'verify-fix should reuse implementation session');
          return { sessionId: 'ses_impl_1', text: 'fixed verify', durationSec: 1, usage: { total_tokens: 80 } };
        }
        if (opts.title === 'Super-Orch fix-1') {
          fs.appendFileSync(path.join(dir, 'app.js'), '// guard zero\n', 'utf8');
          return { sessionId: 'ses_fix1', text: 'fixed audit 1', durationSec: 1, usage: { total_tokens: 120 } };
        }
        if (opts.title === 'Super-Orch fix-2 (final)') {
          fs.appendFileSync(path.join(dir, 'app.js'), '// final polish\n', 'utf8');
          return { sessionId: 'ses_fix2', text: 'polished', durationSec: 1, usage: { total_tokens: 90 } };
        }
        return { sessionId: 'ses_other', text: 'questions added', durationSec: 1, usage: { total_tokens: 100 } };
      },
    };

    const config = resolveConfig(dir, { prd: false });
    const { state } = await runPipeline({
      cwd: dir,
      config,
      mode: 'task',
      task: 'Add safe div function',
      deps,
    });

    assert.equal(state.status, 'completed');
    assert.equal(state.steps.implement.verifyRetries, 1);
    assert.equal(state.audit1Verdict, 'RE_REVIEW');
    assert.equal(state.audit2Verdict, 'APPROVE');
    assert.equal(state.steps.fix_2.skipped, undefined);
    // Audit 2 diff should contain only the incremental fix-1 change, not the earlier implement line as newly added
    assert.ok(audit2DiffContent.includes('// guard zero'));
    assert.ok(!audit2DiffContent.includes('+export const div'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: circuit breaker pauses cleanly and --resume skips completed steps', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Verify Commands\n```sh\nnpm test\n```\n## Locked Plan\n1. Update app.js with exported sub(a, b).\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let allowVerifyPass = false;
    let refineCalls = 0;

    const deps = {
      git,
      orca,
      logger,
      verify: async () =>
        allowVerifyPass
          ? { ok: true, skipped: false, results: [] }
          : { ok: false, skipped: false, failedCommand: 'npm test', exitCode: 1, results: [] },
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          refineCalls += 1;
          return { sessionId: 'ses_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 50 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# Report\n', 'utf8');
          return { sessionId: 'ses_rep', text: 'report done', durationSec: 1, usage: { total_tokens: 50 } };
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

    const config = resolveConfig(dir, { maxVerifyRetries: 1, maxReplans: 0 });

    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Circuit breaker tripped/,
    );

    const brokenState = loadState(dir);
    assert.equal(brokenState.status, 'circuit_broken');
    assert.equal(brokenState.currentStep, 'implement');
    assert.equal(orca.calls.at(-1).unread, true);
    assert.equal(refineCalls, 1);
    assert.ok(Array.isArray(brokenState.errorHistory) && brokenState.errorHistory.length === 1);
    const circuitReport = orca.agentReports.at(-1);
    assert.equal(circuitReport?.state, 'needs_input');
    assert.match(circuitReport?.question || '', /校验熔断/);
    assert.match(circuitReport?.question || '', /super-orch --resume/);
    assert.equal(brokenState.orcaAttentionTarget?.paneKey, 'pane-1:leaf-1');
    assert.equal(orca.reposts.at(-1)?.state, 'needs_input');
    assert.equal(orca.reposts.at(-1)?.expectedStatus, 'circuit_broken');
    assert.equal(orca.reposts.at(-1)?.expectedErrorAt, brokenState.error.at);

    // Now simulate user fixing the broken environment and running --resume
    allowVerifyPass = true;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(orca.agentReports.at(-1)?.state, 'done');
    assert.ok(
      orca.agentReports.slice(-3).some((r) => r.state === 'working'),
      '--resume must clear the previous needs-input state with a working report',
    );
    assert.equal(loadState(dir).orcaAttentionTarget, undefined);
    assert.equal(refineCalls, 1, 'Completed refine step must NOT re-run on --resume');
    assert.ok(state.completedSteps.includes('publish'));
    assert.ok(state.completedSteps.includes('archive'));
    assert.equal(state.errorHistory.length, 1, 'Error history should survive a successful resume');
    assert.equal(state.error, null);

    const reportDir = path.join(dir, 'docs', 'dev-reports');
    const archiveRoot = path.join(dir, '.ai', 'archive');
    const reportsAfterFirst = fs.readdirSync(reportDir).sort();
    const archivesAfterFirst = fs.readdirSync(archiveRoot).sort();
    assert.equal(reportsAfterFirst.length, 1);
    assert.equal(archivesAfterFirst.length, 1);

    // Completed runs refuse a plain --resume; --force re-runs finalize idempotently without duplicate publish/archive
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, resume: true, deps }),
      /already completed/i,
    );
    const forced = await runPipeline({ cwd: dir, config, resume: true, force: true, deps });
    assert.equal(forced.state.status, 'completed');
    assert.deepEqual(fs.readdirSync(reportDir).sort(), reportsAfterFirst, 'forced finalize must not duplicate formal report');
    assert.deepEqual(fs.readdirSync(archiveRoot).sort(), archivesAfterFirst, 'forced finalize must not duplicate archive');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Orca native agent hook reporting is opt-in and disabled by default (terminal bell fallback restored)', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Verify Commands\n```sh\nnpm test\n```\n## Locked Plan\n1. Update app.js with exported sub(a, b).\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca('demo-wt', { agentHooksEnabled: false });
    const logger = createLogger(dir, { silent: true });
    let bellCount = 0;
    logger.bell = () => {
      bellCount += 1;
    };
    let allowVerifyPass = false;

    const deps = {
      git,
      orca,
      logger,
      verify: async () =>
        allowVerifyPass
          ? { ok: true, skipped: false, results: [] }
          : { ok: false, skipped: false, failedCommand: 'npm test', exitCode: 1, results: [] },
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 'ses_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 50 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# Report\n', 'utf8');
          return { sessionId: 'ses_rep', text: 'report done', durationSec: 1, usage: { total_tokens: 50 } };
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

    const config = resolveConfig(dir, { maxVerifyRetries: 1, maxReplans: 0 });

    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Circuit breaker tripped/,
    );

    const brokenState = loadState(dir);
    assert.equal(brokenState.status, 'circuit_broken');
    assert.equal(orca.calls.at(-1).unread, true, 'Orca CLI unread/comment notification still fires');
    assert.equal(orca.agentReports.length, 0, 'native agent hook must not be called by default');
    assert.equal(orca.reposts.length, 0, 'detached hook repost helper must not be scheduled by default');
    assert.equal(brokenState.orcaAttentionTarget, undefined);
    assert.equal(bellCount, 1, 'terminal BEL fallback rings when hook reporting is disabled');

    allowVerifyPass = true;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(orca.agentReports.length, 0);
    assert.equal(orca.reposts.length, 0);
    assert.equal(loadState(dir).orcaAttentionTarget, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive helpers: sanitizeSlug, deriveTaskSlug, unique archive dir, and formal report publish', () => {
  const dir = makeTempGitRepo();
  try {
    assert.equal(sanitizeSlug('Fix: 图片列表 内存抖动 / OOM!'), 'fix-图片列表-内存抖动-oom');
    assert.equal(
      deriveTaskSlug({ cwd: dir, planText: '# Plan\n## Goal\nOptimize image scroll memory\n' }),
      'optimize-image-scroll-memory',
    );
    assert.equal(deriveTaskSlug({ cwd: dir, explicitSlug: 'My Feature' }), 'my-feature');

    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), '# plan\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# formal report\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'self.diff'), 'huge diff\n', 'utf8');

    const fixedTime = new Date(2026, 11, 17, 16, 45, 0);
    const first = archiveRunArtifacts(dir, { slug: 'scroll-opt', now: fixedTime });
    const second = archiveRunArtifacts(dir, { slug: 'scroll-opt', now: fixedTime });
    assert.equal(first.relativeArchiveDir, '.ai/archive/20261217-1645-scroll-opt');
    assert.equal(second.relativeArchiveDir, '.ai/archive/20261217-1645-scroll-opt-2');
    assert.ok(first.copied.includes('plan.md'));
    assert.ok(first.copied.includes('report.md'));
    assert.ok(!first.copied.includes('self.diff'));

    const pub1 = publishFormalReport(dir, {
      reportDir: 'docs/dev-reports',
      slug: 'scroll-opt',
      reportPath: path.join(dir, '.ai', 'report.md'),
      now: fixedTime,
    });
    const pub2 = publishFormalReport(dir, {
      reportDir: 'docs/dev-reports',
      slug: 'scroll-opt',
      reportPath: path.join(dir, '.ai', 'report.md'),
      now: fixedTime,
    });
    assert.equal(pub1.displayPath, 'docs/dev-reports/2026-12-17-scroll-opt.md');
    assert.equal(pub2.displayPath, 'docs/dev-reports/2026-12-17-scroll-opt-2.md');
    assert.ok(fs.existsSync(pub1.fullPath));
    assert.ok(fs.existsSync(pub2.fullPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: reportDir publishes formal report and non-fatal report error falls back cleanly', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Goal\n支持图文笔记\n## Verify Commands\n```sh\nnone\n```\n## Locked Plan\n1. Add note helper.\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });

    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: true, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's1', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch report')) {
          throw new Error('simulated transient network error during report');
        }
        fs.appendFileSync(path.join(dir, 'app.js'), `// ${opts.title}\n`, 'utf8');
        return { sessionId: 's2', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async () => ({
        text: 'ok',
        structuredOutput: {
          verdict: 'APPROVE',
          blocking_count: 0,
          action_items_count: 0,
          summary: 'clean',
          key_issues: [],
        },
        conversationId: 'c1',
        durationSec: 1,
        usage: { total_tokens: 10 },
      }),
    };

    const config = resolveConfig(dir, {
      reportDir: 'docs/dev-reports',
      slug: 'image-note',
      retryBackoffMs: 0,
    });
    const { state, formalReportPath, archiveDir } = await runPipeline({
      cwd: dir,
      config,
      mode: 'from-plan',
      deps,
    });

    assert.equal(state.status, 'completed');
    assert.equal(state.steps.report.fallback, true);
    assert.ok(formalReportPath && formalReportPath.startsWith('docs/dev-reports/'));
    assert.ok(fs.existsSync(path.join(dir, formalReportPath)));
    assert.ok(archiveDir && fs.existsSync(path.join(dir, archiveDir, 'report.md')));
    assert.ok(orca.calls.at(-1).comment.includes(formalReportPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: passive verify exhaustion escalates to Neo PATCH_PLAN and resumes in fresh coder session', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Goal\nFix parser\n## Verify Commands\n```sh\nnpm test\n```\n## Locked Plan\n1. Update app.js.\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let replanned = false;
    let resumeSessionPassed = 'NOT_CALLED';

    const deps = {
      git,
      orca,
      logger,
      verify: async () =>
        replanned
          ? { ok: true, skipped: false, results: [] }
          : { ok: false, skipped: false, failedCommand: 'npm test', exitCode: 1, results: [] },
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 'ses_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), '// initial attempt\n', 'utf8');
          return { sessionId: 'ses_stuck', text: 'implemented', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch verify-fix')) {
          assert.equal(opts.sessionId, 'ses_stuck');
          return { sessionId: 'ses_stuck', text: 'still failing', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch replan-resume')) {
          resumeSessionPassed = opts.sessionId;
          fs.appendFileSync(path.join(dir, 'app.js'), '// fixed after replan\n', 'utf8');
          return { sessionId: 'ses_fresh_after_replan', text: 'fixed cleanly', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 'ses_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async (opts) => {
        if (opts.schemaName === 'replan-decision-1') {
          replanned = true;
          return {
            text: 'patched',
            structuredOutput: {
              decision: 'PATCH_PLAN',
              root_cause: 'Wrong API signature assumed in Locked Plan',
              scope_changed: false,
              handoff_note: 'Use the v2 signature instead.',
            },
            conversationId: 'c_replan',
            durationSec: 1,
            usage: { total_tokens: 50 },
          };
        }
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'ok',
            key_issues: [],
          },
          conversationId: 'c_audit',
          durationSec: 1,
          usage: { total_tokens: 50 },
        };
      },
    };

    const config = resolveConfig(dir, { maxVerifyRetries: 1, maxReplans: 1 });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });

    assert.equal(state.status, 'completed');
    assert.equal(state.replanCount, 1);
    assert.equal(state.replans[0].decision, 'PATCH_PLAN');
    assert.equal(resumeSessionPassed, null, 'replan-resume MUST start a fresh DeepSeek session');
    const appContent = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    assert.ok(appContent.includes('// initial attempt'), 'PATCH_PLAN keeps prior code changes');
    assert.ok(appContent.includes('// fixed after replan'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: active NEED_REPLAN + ROLLBACK_AND_REPLAN cleanly resets broken edits while preserving .ai/', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Goal\nRefactor engine\n## Verify Commands\n```sh\nnpm test\n```\n## Locked Plan\n1. Update app.js.\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });

    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch implement') {
          // Simulate DeepSeek writing broken code + stray untracked file, then realizing assumption is wrong
          fs.appendFileSync(path.join(dir, 'app.js'), '// BROKEN_ARCHITECTURE\n', 'utf8');
          fs.writeFileSync(path.join(dir, 'stray-bad-file.js'), 'broken\n', 'utf8');
          fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'Target interface is immutable.\n', 'utf8');
          return { sessionId: 's_bad', text: 'Hit conflict\nNEED_REPLAN', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch replan-resume')) {
          // Verify rollback happened BEFORE fresh coder ran, while .ai/plan.md survived!
          assert.ok(!fs.existsSync(path.join(dir, 'stray-bad-file.js')), 'stray file must be removed by rollback');
          assert.ok(
            !fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('BROKEN_ARCHITECTURE'),
            'tracked broken edit must be reverted by rollback',
          );
          assert.ok(fs.existsSync(path.join(dir, '.ai', 'plan.md')), '.ai/plan.md MUST survive rollback');
          assert.ok(fs.existsSync(path.join(dir, '.ai', 'replan-handoff.md')));
          fs.appendFileSync(path.join(dir, 'app.js'), '// CLEAN_NEW_APPROACH\n', 'utf8');
          return { sessionId: 's_good', text: 'implemented clean approach', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 's_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async (opts) => {
        if (opts.schemaName === 'replan-decision-1') {
          return {
            text: 'rollback',
            structuredOutput: {
              decision: 'ROLLBACK_AND_REPLAN',
              root_cause: 'Adapter pattern required instead of mutating immutable class',
              scope_changed: true,
              handoff_note: 'Wrap via adapter in app.js.',
            },
            conversationId: 'c_rb',
            durationSec: 1,
            usage: { total_tokens: 50 },
          };
        }
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'ok',
            key_issues: [],
          },
          conversationId: 'c_a',
          durationSec: 1,
          usage: { total_tokens: 50 },
        };
      },
    };

    const config = resolveConfig(dir, { maxReplans: 1 });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });

    assert.equal(state.status, 'completed');
    assert.equal(state.replanCount, 1);
    assert.equal(state.replans[0].decision, 'ROLLBACK_AND_REPLAN');
    const finalApp = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    assert.ok(finalApp.includes('// CLEAN_NEW_APPROACH'));
    assert.ok(!finalApp.includes('BROKEN_ARCHITECTURE'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Neo ABORT_TO_HUMAN immediately stops with root cause and unread badge', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Goal\nCall payment API\n## Verify Commands\n```sh\nnpm test\n```\n## Locked Plan\n1. Integrate Stripe payment API client and unit tests.\n',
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
          return { sessionId: 's_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'Missing STRIPE_TEST_KEY\n', 'utf8');
        return { sessionId: 's_impl', text: 'Missing STRIPE_KEY\nNEED_REPLAN: missing key', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async (opts) => {
        if (opts.schemaName === 'replan-decision-1') {
          return {
            text: 'abort',
            structuredOutput: {
              decision: 'ABORT_TO_HUMAN',
              root_cause: 'Missing required STRIPE_TEST_KEY environment variable',
              scope_changed: false,
              handoff_note: 'Configure STRIPE_TEST_KEY and run super-orch --resume',
            },
            conversationId: 'c_abort',
            durationSec: 1,
            usage: { total_tokens: 40 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    };

    const config = resolveConfig(dir, { maxReplans: 1 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /STRIPE_TEST_KEY/,
    );

    const failedState = loadState(dir);
    assert.equal(failedState.status, 'needs_human');
    assert.equal(failedState.replanCount, 1);
    assert.equal(failedState.replans[0].decision, 'ABORT_TO_HUMAN');
    assert.equal(failedState.errorHistory.length, 1);
    assert.equal(failedState.errorHistory[0].status, 'needs_human');
    assert.ok(
      fs.existsSync(path.join(dir, '.ai', 'blocker.md')),
      'blocker.md must be preserved for human inspection on ABORT_TO_HUMAN',
    );
    assert.equal(orca.calls.at(-1).unread, true);
    const abortReport = orca.agentReports.at(-1);
    assert.equal(abortReport?.state, 'needs_input');
    assert.match(abortReport?.question || '', /STRIPE_TEST_KEY/);
    assert.match(abortReport?.question || '', /super-orch --resume/);
    assert.equal(orca.reposts.at(-1)?.state, 'needs_input');
    assert.equal(orca.reposts.at(-1)?.expectedStatus, 'needs_human');
    assert.equal(orca.reposts.at(-1)?.expectedErrorAt, failedState.error.at);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyError distinguishes fail-fast errors from retryable transient and timeout errors', () => {
  // Non-retryable (fail-fast)
  assert.equal(classifyError(new Error('HTTP 401 Unauthorized: invalid api key')).retryable, false);
  assert.equal(classifyError(new Error('403 Forbidden: quota exceeded')).retryable, false);
  assert.equal(classifyError(new Error('spawn opencode.exe ENOENT')).retryable, false);
  assert.equal(classifyError(new Error('invalid --model foo')).retryable, false);
  assert.equal(classifyError(new Error('some unexpected logic error')).retryable, false);

  // Retryable
  const net = classifyError(new Error('HTTP 503 Service Unavailable: overloaded'));
  assert.equal(net.retryable, true);
  assert.equal(net.category, 'transient_network');

  const rate = classifyError(new Error('429 Too Many Requests (rate limit)'));
  assert.equal(rate.retryable, true);
  assert.equal(rate.category, 'transient_network');

  const hard = classifyError(createTypedError('hard timeout', { kind: 'timeout_hard', retryable: true }));
  assert.equal(hard.retryable, true);
  assert.equal(hard.category, 'timeout_hard');

  const idle = classifyError(createTypedError('idle timeout', { kind: 'timeout_idle', retryable: true }));
  assert.equal(idle.retryable, true);
  assert.equal(idle.category, 'timeout_idle');

  const staleSession = classifyError(new Error('opencode exited with code 1: Session not found: ses_x'));
  assert.equal(staleSession.retryable, true);
  assert.equal(staleSession.category, 'invalid_session');
  assert.equal(isInvalidSessionError(new Error('session has expired')), true);
  assert.equal(isInvalidSessionError(new Error('some unrelated error')), false);
});

test('pipeline: hard timeout resumes same opencode session instead of aborting or redoing work', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Goal\nLarge multi-file feature\n## Verify Commands\n```sh\nnone\n```\n## Locked Plan\n1. Implement all gallery note changes cleanly.\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let implCalls = 0;
    let secondCallSessionId = null;

    const deps = {
      git,
      orca,
      logger,
      sleep: async () => {},
      verify: async () => ({ ok: true, skipped: true, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch implement')) {
          implCalls += 1;
          if (implCalls === 1) {
            if (opts.onSessionId) opts.onSessionId('ses_big_gallery');
            fs.appendFileSync(path.join(dir, 'app.js'), '// partial work\n', 'utf8');
            throw createTypedError('opencode reached max step timeout after 2700s', {
              kind: 'timeout_hard',
              retryable: true,
              sessionId: 'ses_big_gallery',
            });
          }
          secondCallSessionId = opts.sessionId;
          fs.appendFileSync(path.join(dir, 'app.js'), '// finished remaining work\n', 'utf8');
          return { sessionId: 'ses_big_gallery', text: 'done', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 's_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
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
        usage: { total_tokens: 10 },
      }),
    };

    const config = resolveConfig(dir, { maxTransientRetries: 2, retryBackoffMs: 0 });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });

    assert.equal(state.status, 'completed');
    assert.equal(implCalls, 2);
    assert.equal(secondCallSessionId, 'ses_big_gallery', 'hard timeout retry MUST resume the captured session');
    assert.equal(state.sessions.coderImpl, 'ses_big_gallery');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: repeated idle stall retries same session first, then switches to fresh session on 2nd retry', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Goal\nRecover from idle stall\n## Verify Commands\n```sh\nnone\n```\n## Locked Plan\n1. Update app.js safely with tests.\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const seenSessions = [];

    const deps = {
      git,
      orca,
      logger,
      sleep: async () => {},
      verify: async () => ({ ok: true, skipped: true, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch implement')) {
          seenSessions.push(opts.sessionId);
          if (seenSessions.length === 1) {
            if (opts.onSessionId) opts.onSessionId('ses_stalled');
            throw createTypedError('opencode stalled with no output for 300s', {
              kind: 'timeout_idle',
              retryable: true,
              sessionId: 'ses_stalled',
            });
          }
          if (seenSessions.length === 2) {
            throw createTypedError('opencode stalled with no output for 300s', {
              kind: 'timeout_idle',
              retryable: true,
              sessionId: 'ses_stalled',
            });
          }
          fs.appendFileSync(path.join(dir, 'app.js'), '// recovered in fresh session\n', 'utf8');
          return { sessionId: 'ses_fresh_ok', text: 'done', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 's_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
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
        usage: { total_tokens: 10 },
      }),
    };

    const config = resolveConfig(dir, { maxTransientRetries: 2, retryBackoffMs: 0 });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });

    assert.equal(state.status, 'completed');
    assert.deepEqual(seenSessions, [null, 'ses_stalled', null]);
    assert.equal(state.sessions.coderImpl, 'ses_fresh_ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: non-retryable auth/quota error fails fast with zero retries', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Goal\nAuth fail fast\n## Verify Commands\n```sh\nnone\n```\n## Locked Plan\n1. Update app.js cleanly.\n',
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let implCalls = 0;

    const deps = {
      git,
      orca,
      logger,
      sleep: async () => {},
      verify: async () => ({ ok: true, skipped: true, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch implement')) {
          implCalls += 1;
          throw new Error('opencode exited with code 1: 401 Unauthorized - invalid api key');
        }
        return { sessionId: 's_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async () => ({ text: 'ok', structuredOutput: null, conversationId: 'c1', durationSec: 1, usage: { total_tokens: 10 } }),
    };

    const config = resolveConfig(dir, { maxTransientRetries: 2, retryBackoffMs: 0 });
    await assert.rejects(() => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }), /401 Unauthorized/);

    assert.equal(implCalls, 1, 'non-retryable error MUST NOT retry');
    assert.equal(orca.calls.at(-1).unread, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectBlockerEscalation and detectNoQuestions ignore negated inline prose (no false positives)', () => {
  const dir = makeTempGitRepo();
  try {
    // False-positive traps from real runs: negated inline prose must NOT trigger
    assert.equal(
      detectBlockerEscalation(dir, '已完成全部 18 项实现，未写入 blocker（无 `NEED_REPLAN`）。').triggered,
      false,
    );
    assert.equal(
      detectBlockerEscalation(dir, 'All checks passed; no NEED_REPLAN required.').triggered,
      false,
    );
    assert.equal(
      detectNoQuestions('', 'I still have open questions, so not NO_QUESTIONS yet.').valueOf(),
      false,
    );

    // True positives: standalone directive line or non-empty .ai/blocker.md
    assert.equal(detectBlockerEscalation(dir, 'Hit immutable API\nNEED_REPLAN').triggered, true);
    assert.equal(detectBlockerEscalation(dir, 'NEED_REPLAN: interface mismatch').triggered, true);
    assert.equal(detectNoQuestions('', 'Looks clear.\nNO_QUESTIONS\n'), true);

    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'Real blocker details\n', 'utf8');
    assert.equal(detectBlockerEscalation(dir, 'Stopped due to blocker').triggered, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseAgyStreamJson extracts result and structured_output from stream-json NDJSON', () => {
  const ndjson = [
    JSON.stringify({ event: 'init', conversation_id: 'conv_stream_1', init: { model: 'gemini-4-neon-high' } }),
    JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'DONE', tool_name: 'read_file' },
    }),
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: '{"verdict":"APPROVE"}',
        structured_output: { verdict: 'APPROVE', blocking_count: 0 },
        duration_seconds: 12.5,
      },
    }),
  ].join('\n');

  const parsed = parseAgyStreamJson(ndjson);
  assert.equal(parsed.conversation_id, 'conv_stream_1');
  assert.equal(parsed.structured_output.verdict, 'APPROVE');
  assert.equal(parsed.duration_seconds, 12.5);
});

test('extractAgyStreamStats counts completed agent_response turns and tool executions, including partial streams', () => {
  const stream = [
    JSON.stringify({ event: 'init', conversation_id: 'conv_1', init: { model: 'gemini-4-neon-high' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'read_file' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'run_command' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE' } }),
    // Interrupted before final result event
  ].join('\n');
  assert.deepEqual(extractAgyStreamStats(stream), {
    hasStreamEvents: true,
    requestCount: 2,
    toolCount: 2,
    usage: null,
  });

  const plainJson = JSON.stringify({ status: 'SUCCESS', response: 'ok' });
  assert.deepEqual(extractAgyStreamStats(plainJson), {
    hasStreamEvents: false,
    requestCount: null,
    toolCount: null,
    usage: null,
  });
});

test('createActivityReporter collapses consecutive same-file edits and readonly inspections while highlighting key actions', () => {
  const lines = [];
  const fakeLogger = { info: (m) => lines.push(m) };
  const cwd = path.resolve('D:/repo/app');

  assert.equal(isReadOnlyShellCommand("sed -n '1,100p' frontend/app.js"), true);
  assert.equal(isReadOnlyShellCommand('grep -rn "foo" backend/app'), true);
  assert.equal(isReadOnlyShellCommand('cat >> frontend/style.css << EOF'), false);
  assert.equal(isReadOnlyShellCommand('pytest test/test_gallery.py -q'), false);

  const reporter = createActivityReporter({
    label: 'DeepSeek',
    cwd,
    logger: fakeLogger,
    verbose: false,
    inspectBatchSize: 6,
    nowFn: () => 1000,
  });

  // 4 consecutive readonly calls should collapse into a single inspecting line once an edit starts
  reporter.recordTool({ tool: 'read', input: { path: path.join(cwd, 'frontend/app.js') } });
  reporter.recordTool({ tool: 'shell', input: { command: "sed -n '1,120p' frontend/app.js" } });
  reporter.recordTool({ tool: 'shell', input: { command: 'grep -n "render" frontend/app.js' } });
  reporter.recordTool({ tool: 'read', input: { path: path.join(cwd, 'frontend/share.js') } });
  assert.equal(lines.length, 0, 'readonly burst stays buffered until threshold or action switch');

  // 3 consecutive edits to the same file should merge into ONE line
  reporter.recordTool({
    tool: 'edit',
    input: { path: path.join(cwd, 'frontend/app.js'), oldString: 'a', newString: 'a\nb' },
  });
  reporter.recordTool({
    tool: 'edit',
    input: { path: path.join(cwd, 'frontend/app.js'), oldString: 'c\nd', newString: 'c\nd\ne\nf' },
  });
  reporter.recordTool({
    tool: 'edit',
    input: { path: path.join(cwd, 'frontend/app.js'), oldString: 'x', newString: 'y' },
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /inspecting 4 items \(last: frontend\/share\.js\)/);

  // Test command flushes merged edit and prints immediately
  reporter.recordTool({ tool: 'shell', input: { command: 'pytest test/test_gallery.py -q' } });
  assert.equal(lines.length, 3);
  assert.match(lines[1], /edit frontend\/app\.js \(3 edits, \+7\/-4 lines\)/);
  assert.match(lines[2], /shell: pytest test\/test_gallery\.py -q/);

  // Write prints immediately, and raw JSON message is suppressed
  reporter.recordTool({ tool: 'write', input: { path: path.join(cwd, '.ai/review-1.md'), content: 'a\nb' } });
  reporter.recordMessage('{"verdict":"APPROVE"}');
  assert.equal(lines.length, 4);
  assert.match(lines[3], /write \.ai\/review-1\.md \(2 lines\)/);

  reporter.flush({ includeSummary: true });
  assert.match(lines.at(-1), /summary: 2 files \(3 edits, 1 writes\)/);
});

test('stats: CJK display-width alignment, compact formatting, and step/model aggregation', () => {
  assert.equal(displayWidth('步骤'), 4);
  assert.equal(displayWidth('deepseek-v4.1-flash'), 19);
  assert.equal(padDisplay('步骤', 8), '步骤    ');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(18), '18s');
  assert.equal(formatDuration(446.482), '7m26s');
  assert.equal(formatDuration(3721), '1h02m');
  assert.equal(formatTokens(796), '796');
  assert.equal(formatTokens(79189), '79.2k');
  assert.equal(formatTokens(1172855), '1.17M');

  const state = {
    status: 'completed',
    startedAt: '2026-12-17T09:00:00.000Z',
    finishedAt: '2026-12-17T09:30:00.000Z',
    config: { neoModel: 'gemini-4-neon-high', coderModel: 'opencode-go/deepseek-v4.1-flash' },
    calls: [
      {
        step: 'refine_1_coder',
        stage: 'refine_1_coder',
        runner: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        kind: 'model',
        durationSec: 120,
        requestCount: 17,
        toolCount: 41,
        usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 5000 },
      },
      {
        step: 'audit_1',
        stage: 'audit_1',
        runner: 'agy',
        model: 'gemini-4-neon-high',
        kind: 'model',
        durationSec: 300,
        requestCount: 16,
        toolCount: 35,
        usage: { input_tokens: 2000, output_tokens: 400, thinking_tokens: 100, cache_read_tokens: 9000 },
      },
      {
        step: 'report',
        stage: 'report',
        runner: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        kind: 'model',
        durationSec: 20,
        requestCount: null,
        toolCount: null,
        usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50 },
      },
      {
        step: 'implement',
        stage: 'implement_verify',
        runner: 'verify',
        model: 'local-verify',
        kind: 'verify',
        durationSec: 30,
        usage: null,
      },
    ],
  };

  const stats = computeRunStats(state);
  assert.equal(stats.totals.callCount, 4);
  assert.equal(stats.totals.requestCount, 33);
  assert.equal(stats.totals.toolCount, 76);
  assert.equal(stats.totals.durationSec, 470);
  assert.equal(stats.verify.durationSec, 30);
  assert.equal(stats.modelRows[0].shortModel, 'gemini-4-neon-high');
  assert.equal(stats.modelRows[0].requestCount, 16);
  assert.equal(stats.modelRows[0].toolCount, 35);
  assert.equal(stats.modelRows[1].requestCount, 17);
  assert.equal(stats.modelRows[1].toolCount, 41);
  assert.equal(stats.modelRows.at(-1).isVerify, true);
  assert.equal(stats.modelRows.at(-1).requestCount, null);
  assert.equal(stats.modelRows.at(-1).toolCount, null);
  assert.equal(stats.stepRows.find((r) => r.step === 'report').requestCount, null);
  assert.equal(stats.stepRows.find((r) => r.step === 'report').toolCount, null);
  assert.equal(stats.wallTimeSec, 1800);

  const callSummary = formatCallSummary(stats.calls[0]);
  assert.match(callSummary, /req 17 · tool 41/);

  const block = renderStatsTables(stats, { title: '测试统计' });
  const tables = block.split('\n\n');
  assert.equal(tables.length, 2);
  for (const table of tables) {
    const widths = new Set(table.split('\n').map((line) => displayWidth(line)));
    assert.equal(widths.size, 1, 'all box-table lines must share identical display width even with CJK text');
  }
  assert.match(block, /本地校验/);
  assert.match(block, /gemini-4-neon-high/);
  assert.match(block, /请求/);
  assert.match(block, /工具/);

  const md = renderStatsMarkdown(stats);
  assert.match(md, /\| 步骤 \| 模型 \| 调用 \| 请求 \| 工具 \| 耗时 \|/);
  assert.match(md, /\| 模型 \| 调用 \| 请求 \| 工具 \| 耗时 \| 占比 \|/);
  assert.match(md, /\*\*模型请求轮次\*\*：33 ｜ \*\*工具调用次数\*\*：76/);
  assert.match(md, /端到端耗时/);
});

test('stats: legacy state without calls[] migrates cleanly and never double-counts', () => {
  const state = {
    config: { neoModel: 'gemini-4-neon-high', coderModel: 'opencode-go/deepseek-v4.1-flash' },
    steps: {
      refine_1_coder: {
        runner: 'opencode',
        durationSec: 10,
        usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50, total_tokens: 125 },
      },
      audit_1: {
        runner: 'agy',
        durationSec: 20,
        usage: { total_tokens: 300 },
      },
      fix_1: { skipped: true },
    },
  };

  const stats = computeRunStats(state);
  assert.equal(stats.calls.length, 2);
  assert.equal(stats.totals.usage.input_tokens, 400, 'minimal total_tokens-only legacy usage maps to fresh input');

  appendCall(state, {
    step: 'report',
    stage: 'report',
    runner: 'opencode',
    model: 'opencode-go/deepseek-v4.1-flash',
    durationSec: 5,
    usage: { input_tokens: 10, output_tokens: 2 },
  });
  appendCall(state, {
    step: 'report',
    stage: 'report',
    runner: 'opencode',
    model: 'opencode-go/deepseek-v4.1-flash',
    durationSec: 5,
    usage: { input_tokens: 10, output_tokens: 2 },
  });
  assert.equal(state.calls.length, 4);
  const after = computeRunStats(state);
  assert.equal(after.totals.callCount, 4);
  assert.equal(after.modelRows.find((r) => r.shortModel === 'deepseek-v4.1-flash').callCount, 3);
});

test('stats: collectArchiveStats aggregates per-model totals across archived runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-archivestats-'));
  try {
    const writeState = (name, state) => {
      const archiveDir = path.join(dir, '.ai', 'archive', name);
      fs.mkdirSync(archiveDir, { recursive: true });
      fs.writeFileSync(path.join(archiveDir, 'state.json'), JSON.stringify(state), 'utf8');
    };
    writeState('20261217-1000-alpha', {
      status: 'completed',
      startedAt: '2026-12-17T02:00:00.000Z',
      finishedAt: '2026-12-17T02:10:00.000Z',
      config: { neoModel: 'gemini-4-neon-high', coderModel: 'opencode-go/deepseek-v4.1-flash' },
      calls: [
        {
          step: 'implement',
          stage: 'implement',
          runner: 'opencode',
          model: 'opencode-go/deepseek-v4.1-flash',
          kind: 'model',
          durationSec: 600,
          usage: { input_tokens: 1000, output_tokens: 100, thinking_tokens: 20, cache_read_tokens: 500 },
        },
        {
          step: 'audit_1',
          stage: 'audit_1',
          runner: 'agy',
          model: 'gemini-4-neon-high',
          kind: 'model',
          durationSec: 300,
          usage: { input_tokens: 500, output_tokens: 50, thinking_tokens: 10, cache_read_tokens: 200 },
        },
      ],
    });
    writeState('20261217-1100-beta', {
      status: 'completed',
      startedAt: '2026-12-17T03:00:00.000Z',
      finishedAt: '2026-12-17T03:20:00.000Z',
      config: { neoModel: 'gemini-4-neon-high', coderModel: 'opencode-go/deepseek-v4.1-flash' },
      steps: {
        implement: {
          runner: 'opencode',
          durationSec: 120,
          usage: { input_tokens: 400, output_tokens: 40, thinking_tokens: 5, cache_read_tokens: 100 },
        },
        audit_1: { runner: 'agy', durationSec: 60, usage: { total_tokens: 200 } },
      },
    });
    fs.mkdirSync(path.join(dir, '.ai', 'archive', 'broken-dir'), { recursive: true });

    const hist = collectArchiveStats(dir);
    assert.equal(hist.runs.length, 2);
    assert.equal(hist.totals.callCount, 4);
    assert.equal(hist.totals.durationSec, 1080);
    const deepseek = hist.modelRows.find((r) => r.shortModel === 'deepseek-v4.1-flash');
    assert.equal(deepseek.callCount, 2);
    assert.equal(deepseek.durationSec, 720);
    assert.equal(deepseek.usage.input_tokens, 1400);
    const neon = hist.modelRows.find((r) => r.shortModel === 'gemini-4-neon-high');
    assert.equal(neon.callCount, 2);
    assert.equal(neon.usage.input_tokens, 700);
    const rendered = renderHistoricalStats(hist);
    assert.match(rendered, /2 Archived Runs/);
    assert.match(rendered, /20261217-1000-alpha/);
    assert.equal(collectArchiveStats(path.join(dir, 'missing')).runs.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: records per-call ledger, summary tables, and deterministic formal report appendix', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'Stats demo',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Open Questions (Q&A)',
        '',
        '## Locked Plan',
        '1. Update app.js cleanly with stats.',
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
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return {
            sessionId: 's_ref',
            text: 'NO_QUESTIONS',
            durationSec: 12,
            usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 300 },
          };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const mul = (a, b) => a * b;\n', 'utf8');
          return {
            sessionId: 's_impl',
            text: 'done',
            durationSec: 123,
            usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 4000 },
          };
        }
        if (opts.title.startsWith('Super-Orch self-review')) {
          return {
            sessionId: 's_self',
            text: 'clean',
            durationSec: 45,
            usage: { input_tokens: 300, output_tokens: 60, thinking_tokens: 10, cache_read_tokens: 900 },
          };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(
            path.join(dir, '.ai', 'report.md'),
            '# 开发报告\n\n## 摘要\n完成统计功能。\n',
            'utf8',
          );
          return {
            sessionId: 's_report',
            text: 'written',
            durationSec: 8,
            usage: { input_tokens: 120, output_tokens: 30, thinking_tokens: 2, cache_read_tokens: 200 },
          };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async () => {
        fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\nLGTM\n', 'utf8');
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'clean',
            key_issues: [],
          },
          conversationId: 'c_a1',
          durationSec: 66,
          usage: { input_tokens: 500, output_tokens: 100, thinking_tokens: 30, cache_read_tokens: 1500 },
        };
      },
    };

    const { state, summaryPath, formalReportPath } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'stats-demo' }),
      mode: 'from-plan',
      deps,
    });

    assert.equal(state.status, 'completed');
    assert.equal(state.calls.filter((c) => c.kind === 'model').length, 5);
    assert.equal(state.calls.filter((c) => c.kind === 'verify').length, 1);
    assert.equal(state.steps.self_review.verifySkipped, true);
    assert.equal(state.reviewMetrics.selfReviewChangedFiles, false);
    const stats = computeRunStats(state);
    const deepseek = stats.modelRows.find((r) => r.shortModel === 'deepseek-v4.1-flash');
    const neon = stats.modelRows.find((r) => r.shortModel === 'gemini-4-neon-high');
    assert.equal(deepseek.callCount, 4);
    assert.equal(deepseek.durationSec, 12 + 123 + 45 + 8);
    assert.equal(deepseek.usage.input_tokens, 100 + 1000 + 300 + 120);
    assert.equal(neon.callCount, 1);
    assert.equal(neon.durationSec, 66);

    const summary = fs.readFileSync(summaryPath, 'utf8');
    assert.match(summary, /## 执行耗时与 Token 统计/);
    assert.match(summary, /\| 模型 \| 调用 \| 请求 \| 工具 \| 耗时 \| 占比 \|/);
    assert.match(summary, /deepseek-v4\.1-flash/);

    const formal = fs.readFileSync(path.join(dir, formalReportPath), 'utf8');
    assert.ok(formal.includes(STATS_APPENDIX_MARKER));
    assert.match(formal, /## 附录：执行耗时与 Token 统计（分模型）/);
    assert.match(formal, /1,520/);
    const archivedReport = fs.readFileSync(path.join(dir, state.archiveDir, 'report.md'), 'utf8');
    assert.ok(archivedReport.includes(STATS_APPENDIX_MARKER));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

