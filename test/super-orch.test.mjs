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

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-test-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeFakeOrca(
  displayName = 'demo-wt',
  {
    available = true,
    agentHooksEnabled = true,
    hookTarget = { paneKey: 'pane-1:leaf-1', tabId: 'tab-1', worktreeId: 'wt-1', route: '/hook/opencode2' },
  } = {},
) {
  const calls = [];
  const renames = [];
  const openedFiles = [];
  const agentReports = [];
  const reposts = [];
  return {
    available,
    agentHooksEnabled,
    calls,
    renames,
    openedFiles,
    agentReports,
    reposts,
    getCurrentWorktree() {
      return { displayName };
    },
    getAgentHookTarget() {
      return agentHooksEnabled ? hookTarget : null;
    },
    setWorktreeStatus(payload) {
      calls.push(payload);
      return true;
    },
    reportAgentStatus(payload) {
      agentReports.push(payload);
      return Promise.resolve({ ok: true });
    },
    repostAgentStatusLater(payload) {
      reposts.push(payload);
      return { ok: true, scheduled: true };
    },
    renameCurrentTerminal(title) {
      renames.push(title);
      return true;
    },
    openFile(filePath, options = {}) {
      openedFiles.push({ filePath, options });
      return true;
    },
    spawnManagedTerminal() {
      return { ok: true };
    },
  };
}

function writeMinimalLockedPlan(dir) {
  fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.ai', 'plan.md'),
    [
      '# Plan',
      '## Goal',
      'Review loop hardening test',
      '## Verify Commands',
      '```sh',
      'node -e "process.exit(0)"',
      '```',
      '## Open Questions (Q&A)',
      '',
      '## Locked Plan',
      '1. Update app.js with clean helper implementation and tests.',
    ].join('\n'),
    'utf8',
  );
}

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

    // WIP checkpoint was soft-reset back to baseHead, preserving changes in workspace
    assert.equal(git.getHeadCommit(dir), baseHead);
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
  });

  const plainJson = JSON.stringify({ status: 'SUCCESS', response: 'ok' });
  assert.deepEqual(extractAgyStreamStats(plainJson), {
    hasStreamEvents: false,
    requestCount: null,
    toolCount: null,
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

test('refine guards: structured ask parsing, strict locked-plan checks, and Q&A-only plan edits', () => {
  const askJson = parseRefineAskResult(
    'Reviewed.\n```json\n{"no_questions":false,"question_count":2,"blocking_count":1,"questions":[{"id":"Q1","title":"Which API?","blocking":true,"evidence":"src/a.js:12","proposed_default":"Keep v2"},{"id":"Q2","title":"Add cache?","blocking":false,"evidence":"src/b.js:3","proposed_default":"No"}]}\n```',
  );
  assert.equal(askJson.source, 'json');
  assert.equal(askJson.noQuestions, false);
  assert.equal(askJson.questionCount, 2);
  assert.equal(askJson.blockingCount, 1);
  assert.equal(askJson.questions[0].evidence, 'src/a.js:12');

  const askNone = parseRefineAskResult(
    '```json\n{"no_questions":true,"question_count":0,"blocking_count":0,"questions":[]}\n```',
  );
  assert.equal(askNone.noQuestions, true);

  const contradictory = parseRefineAskResult(
    '```json\n{"no_questions":true,"question_count":1,"blocking_count":1,"questions":[]}\n```',
  );
  assert.equal(contradictory.noQuestions, false);
  assert.ok(contradictory.warnings.length > 0);

  const legacy = parseRefineAskResult('NO_QUESTIONS');
  assert.equal(legacy.source, 'text');
  assert.equal(legacy.noQuestions, true);

  const goodPlan = [
    '# P',
    '## Verify Commands',
    '```sh',
    'npm test',
    '```',
    '## Open Questions (Q&A)',
    '- Q1: [RESOLVED] done',
    '- NO_QUESTIONS',
    '## Locked Plan',
    '1. Export multiply(a,b) in app.js with tests.',
  ].join('\n');
  assert.equal(hasRealLockedPlan(goodPlan), true);
  assert.equal(hasVerifyCommandsSection(goodPlan), true);
  assert.equal(countOpenQuestions(goodPlan), 0);
  assert.equal(hasRealLockedPlan('# P\n## Locked Plan\nTODO\n'), false);
  assert.equal(hasRealLockedPlan('# P\n## Locked Plan\n1. Fix [TBD] later in app.js\n'), false);
  assert.equal(hasVerifyCommandsSection('# P\n## Verify Commands\n<!-- fill me -->\n'), false);
  const openPlan = goodPlan.replace('- NO_QUESTIONS', '- Q2 [OPEN]: Which signature? evidence src/a.js:12');
  assert.equal(countOpenQuestions(openPlan), 1);

  const before = [
    '# P',
    '',
    '## Approach',
    'Original approach',
    '',
    '## Open Questions (Q&A)',
    '- Q1 [OPEN] old',
    '',
    '## Locked Plan',
    '1. Original locked step in app.js.',
    '',
  ].join('\n');
  const after = [
    '# P',
    '',
    '## Approach',
    'Hacked approach',
    '',
    '## Open Questions (Q&A)',
    '- Q1: [RESOLVED] keep v2',
    '',
    '## Locked Plan',
    '1. Hacked locked step in app.js.',
    '',
    '## Extra Section',
    'bad',
    '',
  ].join('\n');
  const guarded = enforceOpenQuestionsOnlyEdit(before, after);
  assert.equal(guarded.outOfScope, true);
  assert.equal(guarded.qaChanged, true);
  assert.match(guarded.plan, /Original approach/);
  assert.match(guarded.plan, /Q1: \[RESOLVED\] keep v2/);
  assert.match(guarded.plan, /Original locked step/);
  assert.ok(!guarded.plan.includes('Extra Section'));
  assert.ok(!guarded.plan.includes('Hacked'));
});

test('pipeline: refine early-lock is denied when Q&A still has open items and non-Q&A edits are restored', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'Refine guard',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Open Questions (Q&A)',
        '- Q1 [OPEN] Which helper signature? evidence app.js:1',
        '## Locked Plan',
        '1. Update app.js with a clean exported helper and tests.',
      ].join('\n'),
      'utf8',
    );

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let agyCalls = 0;
    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          const current = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir, '.ai', 'plan.md'),
            current.replace('# Plan\n', '# Plan\n\n## Approach\nHacked approach\n'),
            'utf8',
          );
          return {
            sessionId: 's_ref',
            text: '```json\n{"no_questions":true,"question_count":0,"blocking_count":0,"questions":[]}\n```',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const ok = 1;\n', 'utf8');
          return { sessionId: 's_i', text: 'done', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch self-review')) {
          return { sessionId: 's_sr', text: 'clean', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# R\n\n## 1. 背景与目标\nx\n', 'utf8');
          return { sessionId: 's_r', text: 'report', durationSec: 1, usage: { total_tokens: 10 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        if (opts.schemaName === 'refine-answer-r1') {
          agyCalls += 1;
          const current = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir, '.ai', 'plan.md'),
            current.replace(
              '- Q1 [OPEN] Which helper signature? evidence app.js:1',
              '- Q1: [RESOLVED] export ok = 1',
            ),
            'utf8',
          );
          return {
            text: 'resolved',
            structuredOutput: { locked: true, open_count: 0, summary: 'resolved Q1' },
            conversationId: 'c_ref',
            durationSec: 1,
            usage: { total_tokens: 20 },
          };
        }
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
          conversationId: 'c_a',
          durationSec: 1,
          usage: { total_tokens: 20 },
        };
      },
    };

    const { state } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'refine-guard', maxRefineRounds: 1 }),
      mode: 'from-plan',
      deps,
    });

    assert.equal(state.status, 'completed');
    assert.equal(agyCalls, 1, 'Neo must be called when Q&A still contains open items');
    assert.equal(state.steps.refine_1_coder.questionSource, 'json');
    assert.equal(state.steps.refine_1_coder.actualOpenQuestions, 1);
    assert.equal(state.steps.refine_1_coder.noQuestions, true);
    assert.equal(state.steps.refine_1_coder.outOfScopePlanEdits, true);
    assert.equal(state.steps.refine_1_neo.skipped, undefined);
    assert.equal(state.steps.refine_1_neo.locked, true);
    const plan = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    assert.ok(!plan.includes('Hacked approach'), 'non-Q&A plan edits must be reverted');
    assert.ok(plan.includes('Q1: [RESOLVED]'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: refine-ask fails fast if DeepSeek edits business files', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      '# Plan\n## Verify Commands\n```sh\nnode -e "process.exit(0)"\n```\n## Open Questions (Q&A)\n- NO_QUESTIONS\n## Locked Plan\n1. Update app.js cleanly.\n',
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
      opencode: async () => {
        fs.appendFileSync(path.join(dir, 'app.js'), '// HACKED_DURING_REFINE\n', 'utf8');
        return {
          sessionId: 's_ref',
          text: '```json\n{"no_questions":true,"question_count":0,"blocking_count":0,"questions":[]}\n```',
          durationSec: 1,
          usage: { total_tokens: 10 },
        };
      },
      agy: async () => {
        throw new Error('agy must not run after refine code-edit guard rejects');
      },
    };

    await assert.rejects(
      () => runPipeline({ cwd: dir, config: resolveConfig(dir), mode: 'from-plan', deps }),
      /modified repository files outside \.ai\/ during refine-ask/,
    );
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('HACKED_DURING_REFINE'));
    assert.equal(loadState(dir).status, 'failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refine bugfixes: indented Q&A sub-bullets, fenced headings, verify placeholders, JSON parsing, and staged/commit fingerprints', () => {
  // 1. Indented sub-bullets & fenced code blocks inside Q&A must not inflate open question counts
  const qaWithSubBullets = [
    '# Plan',
    '## Open Questions (Q&A)',
    '- Q1: [RESOLVED] Keep v2 response shape?',
    '  - Evidence: `src/api.js:42`',
    '  - Decision: Keep v2 compatibility fields',
    '- Q2 [AUTO-DEFAULT] (non-blocking): Reuse logger helper?',
    '  - Applied default: yes',
    '```diff',
    '- old line',
    '+ new line',
    '```',
    '## Locked Plan',
    '1. Implement safe helper in app.js with tests.',
  ].join('\n');
  assert.equal(countOpenQuestions(qaWithSubBullets), 0);

  // 2. Verify Commands placeholder vs real command vs explicit none vs CLI overrides
  const templateVerify = '# P\n## Verify Commands\n```sh\n# Replace with exact commands\n```\n';
  const tbdVerify = '# P\n## Verify Commands\n```sh\n[TBD] npm test\n```\n';
  const noneVerify = '# P\n## Verify Commands\n```sh\nnone\n```\n';
  assert.equal(inspectVerifyCommandsSection(templateVerify).commands.length, 0);
  assert.equal(hasVerifyCommandsSection(templateVerify), false);
  assert.equal(hasVerifyCommandsSection(tbdVerify), false);
  assert.equal(hasVerifyCommandsSection(noneVerify), true);
  assert.equal(isVerifyReady(templateVerify, { noVerify: true }), true);
  assert.equal(isVerifyReady(templateVerify, { verify: ['npm test'] }), true);
  assert.equal(isVerifyReady(templateVerify, { noVerify: false, verify: null }), false);

  // 3. Fenced code block containing `##` comment must not split markdown sections
  const planWithFenceHeading = [
    '# Plan',
    '## Approach',
    '```sh',
    '## not a heading',
    'echo hi',
    '```',
    'Real approach detail.',
    '## Locked Plan',
    '1. Update app.js cleanly with unit tests.',
  ].join('\n');
  const approach = extractMarkdownSection(planWithFenceHeading, /^approach$/i);
  assert.ok(approach.includes('Real approach detail.'));
  assert.ok(approach.includes('## not a heading'));

  // 4. enforceOpenQuestionsOnlyEdit preserves newly added Q&A section when missing before
  const noQaBefore = '# Plan\n\n## Approach\nSafe\n\n## Locked Plan\n1. Update app.js cleanly.\n';
  const addedQaAfter =
    '# Plan\n\n## Approach\nHacked\n\n## Open Questions (Q&A)\n- Q1 [OPEN]: Check edge case\n\n## Locked Plan\n1. Hacked.\n';
  const mergedMissing = enforceOpenQuestionsOnlyEdit(noQaBefore, addedQaAfter);
  assert.equal(mergedMissing.outOfScope, true);
  assert.equal(mergedMissing.qaChanged, true);
  assert.ok(mergedMissing.plan.includes('Safe'));
  assert.ok(mergedMissing.plan.includes('Q1 [OPEN]: Check edge case'));
  assert.ok(!mergedMissing.plan.includes('Hacked'));
  assert.ok(mergedMissing.plan.indexOf('## Open Questions (Q&A)') < mergedMissing.plan.indexOf('## Locked Plan'));

  // 5. parseRefineAskResult: no double-reverse, supports bare multiline JSON, rejects null counts
  const multiSingleLine = [
    '{"no_questions":true,"question_count":0,"blocking_count":0,"questions":[]}',
    '{"no_questions":false,"question_count":1,"blocking_count":1,"questions":[{"id":"Q1","title":"Check timeout","blocking":true,"evidence":"a.js:1","proposed_default":"30s"}]}',
  ].join('\n');
  const lastSingle = parseRefineAskResult(multiSingleLine);
  assert.equal(lastSingle.noQuestions, false);
  assert.equal(lastSingle.questionCount, 1);

  const bareMultiline = [
    'Summary follows:',
    '{',
    '  "no_questions": false,',
    '  "question_count": 1,',
    '  "blocking_count": 0,',
    '  "questions": [{ "id": "Q1", "title": "Rename helper?", "blocking": false, "evidence": "app.js:1", "proposed_default": "Keep name" }]',
    '}',
  ].join('\n');
  const parsedBare = parseRefineAskResult(bareMultiline);
  assert.equal(parsedBare.source, 'json');
  assert.equal(parsedBare.blockingCount, 0);
  assert.equal(parsedBare.questions[0].title, 'Rename helper?');

  const nullCounts = parseRefineAskResult('{"question_count":null,"blocking_count":null}');
  assert.equal(nullCounts.structured, false);
  assert.equal(nullCounts.source, 'text');

  // 6. Schema sanity check keeps REFINE_ASK_SCHEMA and REFINE_ANSWER_SCHEMA aligned
  assert.deepEqual(REFINE_ASK_SCHEMA.required, ['no_questions', 'question_count', 'blocking_count', 'questions']);
  assert.ok(REFINE_ANSWER_SCHEMA.required.includes('needs_human'));

  // 7. getWorkingTreeFingerprint catches staged (`git add`) and committed (`git commit`) changes
  const dir = makeTempGitRepo();
  try {
    const git = createGitGuard();
    const fp0 = git.getWorkingTreeFingerprint(dir);
    fs.appendFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
    const fpUnstaged = git.getWorkingTreeFingerprint(dir);
    assert.notEqual(fpUnstaged, fp0);
    execFileSync('git', ['add', 'app.js'], { cwd: dir, stdio: 'ignore' });
    const fpStaged = git.getWorkingTreeFingerprint(dir);
    assert.notEqual(fpStaged, fp0);
    execFileSync('git', ['commit', '-m', 'sneaky commit'], { cwd: dir, stdio: 'ignore' });
    const fpCommitted = git.getWorkingTreeFingerprint(dir);
    assert.notEqual(fpCommitted, fp0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refine helpers: preflightPlan, appendQuestionsToPlan, and buildPlanDiffText', () => {
  const dir = makeTempGitRepo();
  try {
    const rawPlan = [
      '# Plan',
      '## Scope & Files',
      '- Modify `app.js`',
      '- Modify `missing-file.js`',
      '- Create `brand-new.js`',
      '## Verify Commands',
      '```sh',
      '# Replace me',
      '```',
      '## Locked Plan',
      '1. Implement helper cleanly in app.js.',
    ].join('\n');

    const pre = preflightPlan(dir, rawPlan, { noVerify: false, verify: null });
    assert.equal(pre.changed, true);
    assert.deepEqual(pre.addedSections, ['## Open Questions (Q&A)', '## Replan Log']);
    assert.deepEqual(pre.missingFiles, ['missing-file.js']);
    assert.equal(pre.verifyReady, false);
    assert.equal(pre.lockedPlanReady, true);

    const appended1 = appendQuestionsToPlan(pre.plan, [
      {
        id: 'Q1',
        title: 'Should add() validate finite numbers?',
        blocking: true,
        evidence: 'app.js:1',
        proposedDefault: 'Yes',
      },
    ]);
    assert.equal(appended1.addedCount, 1);
    assert.equal(countOpenQuestions(appended1.plan), 1);

    // Duplicate title and conflicting ID are handled safely
    const appended2 = appendQuestionsToPlan(appended1.plan, [
      {
        id: 'Q1',
        title: 'Should add() validate finite numbers?',
        blocking: true,
        evidence: 'app.js:1',
        proposedDefault: 'Yes',
      },
      {
        id: 'Q1',
        title: 'Keep CommonJS export?',
        blocking: false,
        evidence: 'app.js:1',
        proposedDefault: 'No, stay ESM',
      },
    ], { autoDefault: true });
    assert.deepEqual(appended2.addedIds, ['Q2']);
    assert.equal(appended2.autoDefaultedCount, 1);
    assert.ok(appended2.plan.includes('Q2 [AUTO-DEFAULT] (non-blocking): Keep CommonJS export?'));
    assert.equal(countOpenQuestions(appended2.plan), 1);

    const diff = buildPlanDiffText(pre.plan, appended2.plan);
    assert.ok(diff.includes('+ - Q1 [OPEN] (blocking): Should add() validate finite numbers?'));
    assert.ok(diff.includes('+ - Q2 [AUTO-DEFAULT] (non-blocking): Keep CommonJS export?'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: non-blocking-only refine auto-defaults and locks early without calling Neo', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'Auto default non-blocking refine',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Locked Plan',
        '1. Update app.js with a safe helper and tests.',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let neoRefineCalls = 0;
    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return {
            sessionId: 'ses_ref_nb',
            text: '```json\n{"no_questions":false,"question_count":1,"blocking_count":0,"questions":[{"id":"Q1","title":"Add JSDoc comment to exported helper?","blocking":false,"evidence":"app.js:1","proposed_default":"Keep JSDoc concise"}]}\n```',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const ok = 1;\n', 'utf8');
          return { sessionId: 's_i', text: 'done', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch self-review')) {
          return { sessionId: 's_sr', text: 'clean', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# R\n', 'utf8');
          return { sessionId: 's_r', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        if (opts.schemaName?.startsWith('refine-answer')) {
          neoRefineCalls += 1;
        }
        fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# A1\n', 'utf8');
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'clean',
            key_issues: [],
          },
          conversationId: 'c_a',
          durationSec: 1,
          usage: { total_tokens: 10 },
        };
      },
    };

    const { state } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'auto-default-refine' }),
      mode: 'from-plan',
      deps,
    });
    assert.equal(state.status, 'completed');
    assert.equal(neoRefineCalls, 0);
    assert.equal(state.refineLocked, true);
    assert.equal(state.steps.refine_1_coder.autoDefaultedCount, 1);
    assert.equal(state.steps.refine_1_neo.skipped, true);
    assert.equal(state.steps.refine_1_neo.reason, 'non_blocking_auto_default_early_lock');
    const plan = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    assert.ok(plan.includes('[AUTO-DEFAULT]'));
    assert.ok(plan.includes('Applied default: Keep JSDoc concise'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: refine round 2 reuses coderRefine session, feeds plan diff, and enforces needs_human pause/resume', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'Refine session reuse and needs_human',
        '## Scope & Files',
        '- `app.js`',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Open Questions (Q&A)',
        '',
        '## Locked Plan',
        '1. Update app.js with validated export.',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const refineSeen = [];
    let humanResolved = false;

    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title === 'Super-Orch refine-ask #1') {
          refineSeen.push({ round: 1, sessionId: opts.sessionId, prompt: opts.prompt });
          return {
            sessionId: 'ses_refine_shared',
            text: '```json\n{"no_questions":false,"question_count":1,"blocking_count":1,"questions":[{"id":"Q1","title":"Should negative input throw?","blocking":true,"evidence":"app.js:1","proposed_default":"Throw RangeError"}]}\n```',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        if (opts.title === 'Super-Orch refine-ask #2') {
          refineSeen.push({ round: 2, sessionId: opts.sessionId, prompt: opts.prompt });
          return {
            sessionId: 'ses_refine_shared',
            text: '```json\n{"no_questions":false,"question_count":1,"blocking_count":1,"questions":[{"id":"Q2","title":"Pricing rule for negative balance?","blocking":true,"evidence":"app.js:1","proposed_default":"Reject"}]}\n```',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const done = true;\n', 'utf8');
          return { sessionId: 's_i', text: 'done', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title.startsWith('Super-Orch self-review')) {
          return { sessionId: 's_sr', text: 'clean', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# R\n', 'utf8');
          return { sessionId: 's_r', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        if (opts.schemaName === 'refine-answer-r1') {
          const p = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir, '.ai', 'plan.md'),
            p.replace('Q1 [OPEN]', 'Q1 [RESOLVED]'),
            'utf8',
          );
          return {
            text: 'need r2',
            structuredOutput: { locked: false, open_count: 0, needs_human: false, summary: 'Wait for follow-up' },
            conversationId: 'c_r1',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        if (opts.schemaName === 'refine-answer-r2') {
          if (!humanResolved) {
            return {
              text: 'ask human',
              structuredOutput: { locked: false, open_count: 1, needs_human: true, summary: 'Need product call on Q2' },
              conversationId: 'c_r2',
              durationSec: 1,
              usage: { total_tokens: 10 },
            };
          }
          const p = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir, '.ai', 'plan.md'),
            p.replace('Q2 [OPEN]', 'Q2 [RESOLVED]'),
            'utf8',
          );
          return {
            text: 'resolved',
            structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'Human resolved Q2' },
            conversationId: 'c_r2b',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# A1\n', 'utf8');
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'clean',
            key_issues: [],
          },
          conversationId: 'c_a',
          durationSec: 1,
          usage: { total_tokens: 10 },
        };
      },
    };

    await assert.rejects(
      () => runPipeline({ cwd: dir, config: resolveConfig(dir, { slug: 'needs-human-test' }), mode: 'from-plan', deps }),
      /Neo requested human input/,
    );
    assert.equal(refineSeen.length, 2);
    assert.equal(refineSeen[0].sessionId, null);
    assert.equal(refineSeen[1].sessionId, 'ses_refine_shared');
    assert.ok(refineSeen[1].prompt.includes('refine-plan.diff'));
    assert.equal(loadState(dir).status, 'needs_human');
    assert.equal(orca.calls.at(-1).unread, true);
    assert.ok(orca.calls.at(-1).comment.includes('等待人工确认'));
    const refineReport = orca.agentReports.at(-1);
    assert.equal(refineReport?.state, 'needs_input');
    assert.match(refineReport?.question || '', /Need product call on Q2/);
    assert.match(refineReport?.question || '', /super-orch --resume/);

    humanResolved = true;
    const resumed = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'needs-human-test' }),
      resume: true,
      deps,
    });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(orca.agentReports.at(-1)?.state, 'done');
    assert.equal(resumed.state.refineLocked, true);
    assert.equal(refineSeen.length, 2, 'Completed refine-ask steps must not re-run on --resume');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: refine-ask restores plan.md on code-edit fail-fast and refine-answer enforces symmetric guard', async () => {
  const dir = makeTempGitRepo();
  try {
    const initialPlan = [
      '# Plan',
      '## Verify Commands',
      '```sh',
      'node -e "process.exit(0)"',
      '```',
      '## Open Questions (Q&A)',
      '- Q1 [OPEN]: Check contract',
      '## Locked Plan',
      '1. Update app.js cleanly.',
    ].join('\n');
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), initialPlan, 'utf8');

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });

    // Case 1: DeepSeek edits both source file AND plan.md -> fail-fast restores plan.md
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: resolveConfig(dir),
          mode: 'from-plan',
          deps: {
            git,
            orca,
            logger,
            verify: async () => ({ ok: true, skipped: false, results: [] }),
            opencode: async () => {
              fs.appendFileSync(path.join(dir, 'app.js'), '// BAD\n', 'utf8');
              fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), '# CORRUPTED PLAN\n', 'utf8');
              return { sessionId: 's_bad', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
            },
            agy: async () => {
              throw new Error('must not run');
            },
          },
        }),
      /modified repository files outside \.ai\/ during refine-ask/,
    );
    const restoredPlan = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    assert.ok(!restoredPlan.includes('CORRUPTED PLAN'));
    assert.ok(restoredPlan.includes('- Q1 [OPEN]: Check contract'));
    assert.ok(restoredPlan.includes('1. Update app.js cleanly.'));

    // Restore source file and verify Neo also cannot edit source files during refine-answer
    execFileSync('git', ['checkout', '--', 'app.js'], { cwd: dir, stdio: 'ignore' });
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: resolveConfig(dir),
          mode: 'from-plan',
          deps: {
            git,
            orca,
            logger,
            verify: async () => ({ ok: true, skipped: false, results: [] }),
            opencode: async () => ({
              sessionId: 's_ok',
              text: '```json\n{"no_questions":false,"question_count":1,"blocking_count":1,"questions":[{"id":"Q1","title":"Check contract","blocking":true,"evidence":"app.js:1","proposed_default":"Keep"}]}\n```',
              durationSec: 1,
              usage: { total_tokens: 1 },
            }),
            agy: async () => {
              fs.appendFileSync(path.join(dir, 'app.js'), '// NEO_BAD\n', 'utf8');
              fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), '# NEO CORRUPTED PLAN\n', 'utf8');
              return {
                text: 'bad',
                structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'bad' },
                conversationId: 'c_bad',
                durationSec: 1,
                usage: { total_tokens: 1 },
              };
            },
          },
        }),
      /modified repository files outside \.ai\/ during refine-answer/,
    );
    assert.ok(!fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8').includes('NEO CORRUPTED PLAN'));

    // Also verify refine-answer refuses locked=true when Locked Plan is still a placeholder
    execFileSync('git', ['checkout', '--', 'app.js'], { cwd: dir, stdio: 'ignore' });
    const placeholderPlan = [
      '# Plan',
      '## Verify Commands',
      '```sh',
      'node -e "process.exit(0)"',
      '```',
      '## Open Questions (Q&A)',
      '',
      '## Locked Plan',
      'TODO',
    ].join('\n');
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), placeholderPlan, 'utf8');
    const res = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'neo-placeholder-lock', maxRefineRounds: 1 }),
      mode: 'from-plan',
      deps: {
        git,
        orca,
        logger,
        verify: async () => ({ ok: true, skipped: false, results: [] }),
        opencode: async (opts) => {
          if (opts.title.startsWith('Super-Orch refine-ask')) {
            return {
              sessionId: 's_r',
              text: '```json\n{"no_questions":true,"question_count":0,"blocking_count":0,"questions":[]}\n```',
              durationSec: 1,
              usage: { total_tokens: 1 },
            };
          }
          if (opts.title === 'Super-Orch implement') {
            fs.appendFileSync(path.join(dir, 'app.js'), 'export const z = 1;\n', 'utf8');
            return { sessionId: 's_i', text: 'done', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title.startsWith('Super-Orch self-review')) {
            return { sessionId: 's_sr', text: 'clean', durationSec: 1, usage: { total_tokens: 1 } };
          }
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# R\n', 'utf8');
          return { sessionId: 's_rp', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        },
        agy: async (opts) => {
          if (opts.schemaName === 'refine-answer-r1') {
            return {
              text: 'locked prematurely',
              structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'fake lock' },
              conversationId: 'c_r1',
              durationSec: 1,
              usage: { total_tokens: 1 },
            };
          }
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# A1\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 0,
              summary: 'clean',
              key_issues: [],
            },
            conversationId: 'c_a',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        },
      },
    });
    assert.equal(res.state.refineLocked, false);
    assert.equal(res.state.steps.refine_1_neo.locked, false);
    assert.equal(res.state.refineUnresolvedWarning.lockedPlanReady, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit verdict parser: strict counts, review-file fallback, mismatch warnings, and fail-closed default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-audit-parse-'));
  try {
    const reviewPath = path.join(dir, 'review-2.md');
    fs.writeFileSync(reviewPath, '# Audit 2\n\n## Verdict\n\nRE_REVIEW\n', 'utf8');
    const fromFile = parseAuditVerdict({ text: 'plain reply without json', structuredOutput: null }, { reviewPath });
    assert.equal(fromFile.verdict, 'RE_REVIEW');
    assert.equal(fromFile.verdictSource, 'review-file');
    assert.equal(fromFile.actionItemsCount, 1);

    const mismatch = parseAuditVerdict(
      {
        text: '',
        structuredOutput: {
          verdict: 'approve',
          blocking_count: 'not-a-number',
          action_items_count: 2.9,
          summary: 'ok',
          key_issues: ['x'],
        },
      },
      { reviewPath },
    );
    assert.equal(mismatch.verdict, 'APPROVE');
    assert.equal(mismatch.verdictSource, 'structured');
    assert.equal(mismatch.blockingCount, 0);
    assert.equal(mismatch.actionItemsCount, 2);
    assert.equal(mismatch.reviewVerdictMismatch, true);
    assert.ok(mismatch.warnings.some((w) => w.includes('Invalid blocking_count')));

    const fromText = parseAuditVerdict(
      {
        text: '```json\n{"verdict":"APPROVE","blocking_count":0,"action_items_count":0}\n```',
        structuredOutput: null,
      },
      {},
    );
    assert.equal(fromText.verdict, 'APPROVE');
    assert.equal(fromText.verdictSource, 'text-json');

    fs.writeFileSync(reviewPath, '# Audit 2\n\nStill reviewing, no verdict token.\n', 'utf8');
    const failClosed = parseAuditVerdict(
      { text: 'I did not produce structured output.', structuredOutput: null },
      { reviewPath },
    );
    assert.equal(failClosed.verdict, 'RE_REVIEW');
    assert.equal(failClosed.verdictSource, 'fallback');
    assert.equal(failClosed.actionItemsCount, 1);
    assert.ok(failClosed.warnings.some((w) => /failing closed/i.test(w)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: self-review fresh verify-fix resumes self-review session and keeps implement session intact', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const seen = [];
    let verifyCalls = 0;

    const { state } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'self-review-session' }),
      mode: 'from-plan',
      deps: {
        git,
        orca,
        logger,
        verify: async () => {
          verifyCalls += 1;
          // 1st verify passes after implement; 2nd verify fails once during self-review.
          if (verifyCalls === 2) {
            return { ok: false, skipped: false, failedCommand: 'npm test', exitCode: 1, results: [] };
          }
          return { ok: true, skipped: false, results: [] };
        },
        opencode: async (opts) => {
          seen.push({ title: opts.title, sessionId: opts.sessionId });
          if (opts.title.startsWith('Super-Orch refine-ask')) {
            return { sessionId: 'ses_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch implement') {
            fs.appendFileSync(path.join(dir, 'app.js'), 'export const sub = (a, b) => a - b;\n', 'utf8');
            return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch self-review (fresh)') {
            assert.equal(opts.sessionId, null);
            fs.appendFileSync(path.join(dir, 'app.js'), '// self-review tweak\n', 'utf8');
            return { sessionId: 'ses_self', text: 'reviewed', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title.startsWith('Super-Orch verify-fix (self_review')) {
            return { sessionId: opts.sessionId, text: 'fixed', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch report') {
            return { sessionId: 'ses_report', text: '# Report\n', durationSec: 1, usage: { total_tokens: 1 } };
          }
          throw new Error(`Unexpected opencode call: ${opts.title}`);
        },
        agy: async (opts) => {
          if (opts.schemaName === 'audit-1-verdict') {
            fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nVERDICT: APPROVE\n', 'utf8');
            return {
              text: 'ok',
              structuredOutput: {
                verdict: 'APPROVE',
                blocking_count: 0,
                action_items_count: 0,
                summary: 'ok',
                key_issues: [],
              },
              conversationId: 'c_a1',
              durationSec: 1,
              usage: { total_tokens: 1 },
            };
          }
          throw new Error(`Unexpected agy call: ${opts.schemaName}`);
        },
      },
    });

    const selfReviewFix = seen.find((c) => c.title.startsWith('Super-Orch verify-fix (self_review'));
    assert.ok(selfReviewFix, 'self-review verify-fix should run');
    assert.equal(selfReviewFix.sessionId, 'ses_self', 'verify-fix must resume the fresh self-review session');
    assert.equal(state.sessions.coderSelfReview, 'ses_self');
    assert.equal(state.sessions.coderImpl, 'ses_impl', 'implement session must not be overwritten or reused');
    assert.equal(state.status, 'completed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Neo audit source edits fail fast and restore workspace to checkpoint', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });

    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: resolveConfig(dir, { slug: 'audit-guard' }),
          mode: 'from-plan',
          deps: {
            git,
            orca,
            logger,
            verify: async () => ({ ok: true, skipped: false, results: [] }),
            opencode: async (opts) => {
              if (opts.title.startsWith('Super-Orch refine-ask')) {
                return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
              }
              if (opts.title === 'Super-Orch implement') {
                fs.appendFileSync(path.join(dir, 'app.js'), 'export const impl = 1;\n', 'utf8');
                return { sessionId: 's_impl', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
              }
              if (opts.title.startsWith('Super-Orch self-review')) {
                return { sessionId: 's_self', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
              }
              throw new Error(`Unexpected opencode call: ${opts.title}`);
            },
            agy: async (opts) => {
              if (opts.schemaName === 'audit-1-verdict') {
                fs.appendFileSync(path.join(dir, 'app.js'), '// NEO_AUDIT_TAMPER\n', 'utf8');
                fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nVERDICT: APPROVE\n', 'utf8');
                return {
                  text: 'ok',
                  structuredOutput: {
                    verdict: 'APPROVE',
                    blocking_count: 0,
                    action_items_count: 0,
                    summary: 'ok',
                    key_issues: [],
                  },
                  conversationId: 'c_a1',
                  durationSec: 1,
                  usage: { total_tokens: 1 },
                };
              }
              throw new Error(`Unexpected agy call: ${opts.schemaName}`);
            },
          },
        }),
      /modified repository files outside \.ai\/ during audit_1/,
    );

    const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    assert.ok(app.includes('export const impl = 1;'));
    assert.ok(!app.includes('NEO_AUDIT_TAMPER'), 'audit-time source tampering must be rolled back');
    assert.equal(loadState(dir).status, 'failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Neo replan source edits fail fast without auto-resetting coder workspace', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });

    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: resolveConfig(dir, { slug: 'replan-guard' }),
          mode: 'from-plan',
          deps: {
            git,
            orca,
            logger,
            verify: async () => ({ ok: false, skipped: false, failedCommand: 'npm test', exitCode: 1, results: [] }),
            opencode: async (opts) => {
              if (opts.title.startsWith('Super-Orch refine-ask')) {
                return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
              }
              if (opts.title === 'Super-Orch implement') {
                fs.appendFileSync(path.join(dir, 'app.js'), '// CODER_EDIT\n', 'utf8');
                return { sessionId: 's_impl', text: 'Hit blocker\nNEED_REPLAN', durationSec: 1, usage: { total_tokens: 1 } };
              }
              throw new Error(`Unexpected opencode call: ${opts.title}`);
            },
            agy: async (opts) => {
              if (opts.schemaName === 'replan-decision-1') {
                fs.appendFileSync(path.join(dir, 'app.js'), '// NEO_REPLAN_TAMPER\n', 'utf8');
                return {
                  text: 'patch',
                  structuredOutput: {
                    decision: 'PATCH_PLAN',
                    root_cause: 'x',
                    scope_changed: false,
                    handoff_note: 'y',
                  },
                  conversationId: 'c_replan',
                  durationSec: 1,
                  usage: { total_tokens: 1 },
                };
              }
              throw new Error(`Unexpected agy call: ${opts.schemaName}`);
            },
          },
        }),
      /modified repository files outside \.ai\/ during replan/,
    );

    const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    assert.ok(app.includes('// CODER_EDIT'), 'coder workspace changes must not be auto-discarded');
    assert.ok(app.includes('// NEO_REPLAN_TAMPER'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: audit fail-closed verdict, stale review cleanup, and protected .ai files for fix stages', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let verifyCalls = 0;
    let staleReviewDeletedBeforeAudit1 = false;
    let review1RestoredBeforeAudit2 = false;
    let planRestoredBeforeAudit2 = false;

    const { state } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'audit-fail-closed' }),
      mode: 'from-plan',
      deps: {
        git,
        orca,
        logger,
        verify: async () => ({ ok: true, skipped: false, results: [] }),
        opencode: async (opts) => {
          if (opts.title.startsWith('Super-Orch refine-ask')) {
            return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch implement') {
            fs.appendFileSync(path.join(dir, 'app.js'), 'export const impl = 1;\n', 'utf8');
            return { sessionId: 's_impl', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch self-review (fresh)') {
            // Leave a stale review file right before audit_1 starts.
            fs.writeFileSync(
              path.join(dir, '.ai', 'review-1.md'),
              '# STALE REVIEW\n\nVERDICT: APPROVE\n',
              'utf8',
            );
            return { sessionId: 's_self', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch fix-1') {
            fs.appendFileSync(path.join(dir, 'app.js'), '// fix1\n', 'utf8');
            fs.writeFileSync(
              path.join(dir, '.ai', 'review-1.md'),
              '# Audit 1\n\nVERDICT: APPROVE\nTAMPERED\n',
              'utf8',
            );
            fs.appendFileSync(path.join(dir, '.ai', 'plan.md'), '\nTAMPERED_PLAN\n', 'utf8');
            return { sessionId: 's_fix1', text: 'fixed', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch fix-2 (final)') {
            fs.appendFileSync(path.join(dir, 'app.js'), '// fix2\n', 'utf8');
            return { sessionId: 's_fix2', text: 'fixed final', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch report') {
            return { sessionId: 's_report', text: '# Report\n', durationSec: 1, usage: { total_tokens: 1 } };
          }
          throw new Error(`Unexpected opencode call: ${opts.title}`);
        },
        agy: async (opts) => {
          if (opts.schemaName === 'audit-1-verdict') {
            staleReviewDeletedBeforeAudit1 = !fs.existsSync(path.join(dir, '.ai', 'review-1.md'));
            fs.writeFileSync(
              path.join(dir, '.ai', 'review-1.md'),
              '# Audit 1\n\n## Verdict\n\nRE_REVIEW\n\n- Fix edge case\n',
              'utf8',
            );
            return { text: 'audit 1 details', structuredOutput: null, conversationId: 'c_a1', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.schemaName === 'audit-2-verdict') {
            const review1 = fs.readFileSync(path.join(dir, '.ai', 'review-1.md'), 'utf8');
            const plan = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
            review1RestoredBeforeAudit2 = !review1.includes('TAMPERED') && review1.includes('Fix edge case');
            planRestoredBeforeAudit2 = !plan.includes('TAMPERED_PLAN') && plan.includes('clean helper implementation');
            fs.writeFileSync(path.join(dir, '.ai', 'review-2.md'), '# Audit 2\n\nStill no verdict token.\n', 'utf8');
            return { text: 'audit 2 text without structured verdict', structuredOutput: null, conversationId: 'c_a2', durationSec: 1, usage: { total_tokens: 1 } };
          }
          throw new Error(`Unexpected agy call: ${opts.schemaName}`);
        },
      },
    });

    assert.equal(staleReviewDeletedBeforeAudit1, true, 'stale review-1.md must be removed before audit_1');
    assert.equal(review1RestoredBeforeAudit2, true, 'fix_1 tampering with review-1.md must be restored');
    assert.equal(planRestoredBeforeAudit2, true, 'fix_1 tampering with plan.md must be restored');
    assert.equal(state.audit1Verdict, 'RE_REVIEW');
    assert.equal(state.steps.audit_1.verdictSource, 'review-file');
    assert.equal(state.audit2Verdict, 'RE_REVIEW', 'missing audit_2 verdict must fail closed, never default APPROVE');
    assert.equal(state.steps.audit_2.verdictSource, 'fallback');
    assert.ok(state.steps.audit_2.parseWarnings.some((w) => /failing closed/i.test(w)));
    assert.equal(state.steps.fix_2.skipped, undefined, 'fail-closed RE_REVIEW must trigger fix_2');
    assert.deepEqual(
      [...state.steps.fix_1.protectedAiRestored].sort(),
      ['plan.md', 'review-1.md'],
    );
    const review2 = fs.readFileSync(path.join(dir, '.ai', 'review-2.md'), 'utf8');
    assert.ok(review2.includes('## Harness Verdict'));
    assert.ok(review2.includes('VERDICT: RE_REVIEW'));
    assert.equal(state.status, 'completed');
    assert.equal(state.reviewUnresolvedWarning.verdict, 'RE_REVIEW');
    assert.equal(state.reviewUnresolvedWarning.fixAttempted, true);
    const summary = fs.readFileSync(path.join(dir, '.ai', 'summary.md'), 'utf8');
    assert.ok(summary.includes('Review Unresolved Warning'));
    assert.ok(summary.includes('Audit 2 still RE_REVIEW'));
    assert.ok(summary.includes('fix_2'));
    assert.ok(orca.calls.at(-1).comment.includes('RE_REVIEW'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit/review prompts declare output contract, evidence format, and protected inputs', () => {
  assert.ok(AUDIT_VERDICT_SCHEMA.required.includes('needs_human'));
  assert.equal(AUDIT_VERDICT_SCHEMA.properties.needs_human.type, 'boolean');

  const audit1 = PROMPTS.neoAudit1();
  assert.ok(audit1.includes('needs_human'));
  assert.ok(audit1.includes('path:line'));
  assert.ok(audit1.includes('[TRUNCATED]'));
  assert.ok(audit1.includes('action_items_count'));

  const audit2 = PROMPTS.neoAudit2();
  assert.ok(audit2.includes('Replan Log'));
  assert.ok(audit2.includes('fix-1-response.md'));
  assert.ok(audit2.includes('full diff'));
  assert.ok(audit2.includes('needs_human'));

  const fix1 = PROMPTS.coderFixAudit1();
  assert.ok(fix1.includes('fix-1-response.md'));
  assert.ok(fix1.includes('Do NOT edit `.ai/review-1.md`, `.ai/review-1.diff`, or `.ai/plan.md`'));

  const fix2 = PROMPTS.coderFixAudit2();
  assert.ok(fix2.includes('fix-2-response.md'));
  assert.ok(fix2.includes('NEED_REPLAN'));

  const selfReview = PROMPTS.coderSelfReviewFresh();
  assert.ok(selfReview.includes('self-review.md'));
  assert.ok(selfReview.includes('Do NOT edit `.ai/plan.md`'));
});

test('verify suite clears stale verify-error.log on a passing run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-verify-'));
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const errLog = path.join(dir, '.ai', 'verify-error.log');
    fs.writeFileSync(errLog, 'STALE ERROR FROM PREVIOUS STAGE\n', 'utf8');
    const res = await runVerifySuite(dir, ['node -e "process.exit(0)"'], { timeoutMs: 15000 });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(errLog), false, 'stale verify-error.log must be removed before/after passing verify');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeDiffFile preserves full stat/context on truncation and emits unified diffs for untracked files', () => {
  const dir = makeTempGitRepo();
  try {
    const git = createGitGuard();
    fs.writeFileSync(path.join(dir, 'new-one.js'), 'const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'new-two.js'), 'x'.repeat(9000), 'utf8');

    const out1 = path.join(dir, '.ai', 'self.diff');
    git.writeDiffFile(dir, {
      fromRef: git.getHeadCommit(dir),
      toRef: null,
      outPath: out1,
      maxChars: 200_000,
      note: 'self review diff',
    });
    const text1 = fs.readFileSync(out1, 'utf8');
    assert.ok(text1.includes('# Diff Context'));
    assert.ok(text1.includes('- Range: '));
    assert.ok(text1.includes('- Note: self review diff'));
    assert.ok(text1.includes('Untracked files (2'));
    assert.ok(text1.includes('diff --git a/new-one.js b/new-one.js'));
    assert.ok(text1.includes('--- /dev/null'));
    assert.ok(text1.includes('+++ b/new-one.js'));
    assert.ok(text1.includes('+const a = 1;'));
    assert.ok(text1.includes('file truncated at 8000 chars'));

    const out2 = path.join(dir, '.ai', 'small.diff');
    const res = git.writeDiffFile(dir, {
      fromRef: null,
      toRef: null,
      outPath: out2,
      maxChars: 500,
      note: 'TRUNCATION_TEST',
    });
    const text2 = fs.readFileSync(out2, 'utf8');
    assert.equal(res.truncated, true);
    assert.ok(text2.includes('TRUNCATION_TEST'));
    assert.ok(text2.includes('# Diff Stat'));
    assert.ok(text2.includes('... [TRUNCATED'));
    assert.ok(text2.length <= 520, `truncated diff should stay near maxChars, got ${text2.length}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: audit needs_human pauses cleanly and --resume re-runs audit after human input', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let audit1Calls = 0;

    const makeDeps = () => ({
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const impl = 1;\n', 'utf8');
          return { sessionId: 's_impl', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch self-review (fresh)') {
          return { sessionId: 's_self', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch report') {
          return { sessionId: 's_report', text: '# Report\n', durationSec: 1, usage: { total_tokens: 1 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        if (opts.schemaName === 'audit-1-verdict') {
          audit1Calls += 1;
          if (audit1Calls === 1) {
            fs.writeFileSync(
              path.join(dir, '.ai', 'review-1.md'),
              '# Audit 1\n\nVERDICT: RE_REVIEW\n\n- [blocking] `app.js:1` Need product decision on API contract.\n',
              'utf8',
            );
            return {
              text: 'need human',
              structuredOutput: {
                verdict: 'RE_REVIEW',
                blocking_count: 1,
                action_items_count: 1,
                needs_human: true,
                summary: 'Need product decision on API contract',
                key_issues: ['app.js:1 Decide API contract'],
              },
              conversationId: 'c_a1',
              durationSec: 1,
              usage: { total_tokens: 1 },
            };
          }
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nVERDICT: APPROVE\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 0,
              needs_human: false,
              summary: 'Resolved after human input',
              key_issues: [],
            },
            conversationId: 'c_a1b',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    });

    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: resolveConfig(dir, { slug: 'audit-needs-human' }),
          mode: 'from-plan',
          deps: makeDeps(),
        }),
      /requested human input during audit_1/,
    );

    let state = loadState(dir);
    assert.equal(state.status, 'needs_human');
    assert.equal(state.auditNeedsHuman.stage, 'audit_1');
    assert.ok(!state.completedSteps.includes('audit_1'));
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'review-1.md')));
    assert.ok(orca.calls.at(-1).comment.includes('等待人工确认'));

    const resumed = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'audit-needs-human' }),
      mode: 'resume',
      resume: true,
      deps: makeDeps(),
    });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(resumed.state.audit1Verdict, 'APPROVE');
    assert.equal(resumed.state.auditNeedsHuman, null);
    assert.equal(audit1Calls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review loop P0/P1: contradictory APPROVE upgrades fail-closed, fenced VERDICT ignored, and finding IDs validated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-review-p0-'));
  try {
    const reviewPath = path.join(dir, 'review-1.md');
    const reviewMd = [
      '# Audit 1',
      '```markdown',
      'VERDICT: APPROVE',
      '- [blocking] FAKE_INSIDE_CODE_FENCE',
      '```',
      '## Blocking Issues',
      '- B1 [blocking] `src/a.js:12` Missing null check',
      '## Recommended Improvements',
      '- R1 [recommended] `src/a.js:30` Rename variable',
      '## Verdict',
      'VERDICT: RE_REVIEW',
    ].join('\n');
    fs.writeFileSync(reviewPath, reviewMd, 'utf8');

    const findings = countReviewFindings(reviewMd);
    assert.equal(findings.blockingCount, 1);
    assert.equal(findings.recommendedCount, 1);
    assert.deepEqual(findings.blockingIds, ['B1']);
    assert.deepEqual(findings.recommendedIds, ['R1']);

    // Structured output claims APPROVE + blocking_count=0, but review markdown lists B1 [blocking]
    const upgradedFromFile = parseAuditVerdict(
      {
        text: '',
        structuredOutput: {
          verdict: 'APPROVE',
          blocking_count: 0,
          action_items_count: 0,
          needs_human: false,
          summary: 'claims approve',
          key_issues: [],
        },
      },
      { reviewPath },
    );
    assert.equal(upgradedFromFile.verdict, 'RE_REVIEW');
    assert.equal(upgradedFromFile.blockingCount, 1);
    assert.equal(upgradedFromFile.actionItemsCount, 2);
    assert.ok(upgradedFromFile.warnings.some((w) => /Contradictory audit verdict/i.test(w)));

    // Fenced VERDICT: APPROVE must not be picked when real section says RE_REVIEW
    const fromFileOnly = parseAuditVerdict({ text: 'plain', structuredOutput: null }, { reviewPath });
    assert.equal(fromFileOnly.verdict, 'RE_REVIEW');
    assert.equal(fromFileOnly.blockingCount, 1);
    assert.equal(fromFileOnly.actionItemsCount, 2);

    // Fix response coverage check
    const respPath = path.join(dir, 'fix-1-response.md');
    fs.writeFileSync(respPath, '- [fixed] R1 — renamed variable\n', 'utf8');
    const cov = checkFixResponseCoverage(respPath, ['B1', 'R1']);
    assert.deepEqual(cov.missingIds, ['B1']);
    assert.deepEqual(cov.respondedIds, ['R1']);

    // Audit 2 verification section must not double-count Audit 1 findings
    const audit2Md = [
      '# Audit 2',
      '## Verification of Audit 1 Fixes',
      '- B1 [blocking] verified fixed',
      '## Remaining Issues',
      '- None',
      '## Verdict',
      'VERDICT: APPROVE',
    ].join('\n');
    assert.equal(countReviewFindings(audit2Md).blockingCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git-guard: binary untracked safe handling, prioritized diff keeps core source visible, staged diff, and hygiene hints', () => {
  const dir = makeTempGitRepo();
  try {
    const git = createGitGuard();
    fs.mkdirSync(path.join(dir, 'fixtures'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fixtures', 'big.txt'), 'LINE\n'.repeat(2000), 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'core.js'), 'export function run() {\n  // TODO: guard\n  return 1;\n}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const stagedPath = path.join(dir, 'staged.js');
    fs.writeFileSync(stagedPath, 'export const staged = true;\n', 'utf8');
    execFileSync('git', ['add', 'staged.js'], { cwd: dir, stdio: 'ignore' });

    const outPath = path.join(dir, '.ai', 'prio.diff');
    const res = git.writeDiffFile(dir, {
      fromRef: null,
      toRef: null,
      outPath,
      maxChars: 2600,
      extraContextLines: ['Verify status: passed (npm test)'],
    });
    const text = fs.readFileSync(outPath, 'utf8');
    assert.equal(res.truncated, true);
    assert.ok(text.includes('Verify status: passed (npm test)'));
    assert.ok(text.includes('Binary file (4 bytes): asset.bin'));
    assert.ok(text.includes('src/core.js'), 'core source file must stay visible ahead of fixtures/');
    assert.ok(text.includes('staged.js'), 'staged diff must be included when fromRef is null');
    assert.ok(text.includes('Added-line hygiene hints'));

    const hints = extractAddedLineHints(
      'diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n@@ -0,0 +1,2 @@\n+debugger;\n+console.log(1);\n',
    );
    assert.equal(hints.total, 2);
    assert.equal(hints.countsByKind.debugger, 1);
    assert.equal(hints.countsByKind['console.log'], 1);

    const changed = getChangedFiles(dir, { fromRef: null, toRef: null });
    assert.ok(changed.includes('src/core.js'));
    assert.ok(changed.includes('staged.js'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: audit needs_human captures manual user edits on --resume and preserves them against rollback', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let audit1Calls = 0;
    let sawHumanEditInDiff = false;

    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const v = 1;\n', 'utf8');
          return { sessionId: 's_impl', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch self-review (fresh)') {
          return { sessionId: 's_self', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        return { sessionId: 's_rep', text: '# Report\n', durationSec: 1, usage: { total_tokens: 1 } };
      },
      agy: async (opts) => {
        if (opts.schemaName === 'audit-1-verdict') {
          audit1Calls += 1;
          if (audit1Calls === 1) {
            return {
              text: 'need human edit',
              structuredOutput: {
                verdict: 'RE_REVIEW',
                blocking_count: 1,
                action_items_count: 1,
                needs_human: true,
                summary: 'Please adjust app.js manually',
                key_issues: ['B1 app.js:1 adjust manually'],
              },
              conversationId: 'c1',
              durationSec: 1,
              usage: { total_tokens: 1 },
            };
          }
          const diff = fs.readFileSync(path.join(dir, '.ai', 'review-1.diff'), 'utf8');
          sawHumanEditInDiff = diff.includes('HUMAN_FIX_LINE') && diff.includes('Includes human edits made after audit_1');
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nVERDICT: APPROVE\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 0,
              needs_human: false,
              summary: 'Looks good now',
              key_issues: [],
            },
            conversationId: 'c2',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    };

    await assert.rejects(
      () => runPipeline({ cwd: dir, config: resolveConfig(dir, { slug: 'human-edit-resume' }), mode: 'from-plan', deps }),
      /requested human input during audit_1/,
    );

    // Simulate user editing business code during needs_human pause
    fs.appendFileSync(path.join(dir, 'app.js'), '// HUMAN_FIX_LINE\n', 'utf8');
    const resumed = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'human-edit-resume' }),
      resume: true,
      deps,
    });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(sawHumanEditInDiff, true, 'Resumed audit must see manual edits made during needs_human pause');
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('HUMAN_FIX_LINE'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: fix_1 replan forces audit_2 and maxAuditRounds=3 + strictAudit gate unresolved blocking', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let sawReview1InReplan = false;
    let sawFix1ContractInResume = false;
    const auditsRun = [];

    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
          return { sessionId: 's_impl', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch self-review (fresh)') {
          return { sessionId: 's_self', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch fix-1') {
          fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'Conflict with plan\n', 'utf8');
          return { sessionId: 's_fix1', text: 'NEED_REPLAN', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title.startsWith('Super-Orch replan-resume #1 (fix_1)')) {
          sawFix1ContractInResume = opts.prompt.includes('fix-1-response.md') && opts.prompt.includes('review-1.md');
          fs.appendFileSync(path.join(dir, 'app.js'), '// fix1 after replan\n', 'utf8');
          return { sessionId: 's_fix1b', text: 'fixed', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch fix-2 (final)') {
          fs.appendFileSync(path.join(dir, 'app.js'), '// fix2\n', 'utf8');
          return { sessionId: 's_fix2', text: 'fixed', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch fix-3 (final)') {
          fs.appendFileSync(path.join(dir, 'app.js'), '// fix3\n', 'utf8');
          return { sessionId: 's_fix3', text: 'fixed', durationSec: 1, usage: { total_tokens: 1 } };
        }
        return { sessionId: 's_rep', text: '# Report\n', durationSec: 1, usage: { total_tokens: 1 } };
      },
      agy: async (opts) => {
        if (opts.schemaName === 'replan-decision-1') {
          sawReview1InReplan = opts.prompt.includes('.ai/review-1.md');
          return {
            text: 'patch',
            structuredOutput: { decision: 'PATCH_PLAN', root_cause: 'conflict', scope_changed: false, handoff_note: 'fix cleanly' },
            conversationId: 'c_rep',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        }
        if (opts.schemaName === 'audit-1-verdict') {
          auditsRun.push(1);
          // APPROVE with 1 recommended item triggers fix_1; fix_1 replan must still force audit_2!
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# A1\n- R1 [recommended] `app.js:1` polish\n## Verdict\nAPPROVE\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: { verdict: 'APPROVE', blocking_count: 0, action_items_count: 1, needs_human: false, summary: 'minor', key_issues: ['R1'] },
            conversationId: 'c_a1',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        }
        if (opts.schemaName === 'audit-2-verdict') {
          auditsRun.push(2);
          fs.writeFileSync(path.join(dir, '.ai', 'review-2.md'), '# A2\n## Remaining Issues\n- B2-1 [blocking] `app.js:1` bug\n## Verdict\nRE_REVIEW\n', 'utf8');
          return {
            text: 'still blocking',
            structuredOutput: { verdict: 'RE_REVIEW', blocking_count: 1, action_items_count: 1, needs_human: false, summary: 'bug remains', key_issues: ['B2-1'] },
            conversationId: 'c_a2',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        }
        if (opts.schemaName === 'audit-3-verdict') {
          auditsRun.push(3);
          fs.writeFileSync(path.join(dir, '.ai', 'review-3.md'), '# A3\n## Remaining Issues\n- B3-1 [blocking] `app.js:1` still bug\n## Verdict\nRE_REVIEW\n', 'utf8');
          return {
            text: 'still blocking',
            structuredOutput: { verdict: 'RE_REVIEW', blocking_count: 1, action_items_count: 1, needs_human: false, summary: 'still failing', key_issues: ['B3-1'] },
            conversationId: 'c_a3',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    };

    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: resolveConfig(dir, { slug: 'strict-r3', maxAuditRounds: 3, strictAudit: true }),
          mode: 'from-plan',
          deps,
        }),
      /Strict audit gate blocked completion: Audit 3/,
    );
    assert.equal(sawReview1InReplan, true);
    assert.equal(sawFix1ContractInResume, true);
    assert.deepEqual(auditsRun, [1, 2, 3]);
    const st = loadState(dir);
    assert.equal(st.status, 'needs_human');
    assert.equal(st.finalAuditVerdict, 'RE_REVIEW');
    assert.equal(st.finalAuditBlockingCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: report source-edit guard fails fast and replan does not burn budget on Neo source tamper', async () => {
  const dir1 = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir1);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir1, { silent: true });
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir1,
          config: resolveConfig(dir1, { slug: 'report-guard' }),
          mode: 'from-plan',
          deps: {
            git,
            orca,
            logger,
            verify: async () => ({ ok: true, skipped: false, results: [] }),
            opencode: async (opts) => {
              if (opts.title.startsWith('Super-Orch refine-ask')) return { sessionId: 's_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
              if (opts.title === 'Super-Orch implement') {
                fs.appendFileSync(path.join(dir1, 'app.js'), 'export const a = 1;\n', 'utf8');
                return { sessionId: 's_i', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
              }
              if (opts.title === 'Super-Orch self-review (fresh)') return { sessionId: 's_s', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
              fs.appendFileSync(path.join(dir1, 'app.js'), '// BAD REPORT EDIT\n', 'utf8');
              return { sessionId: 's_rp', text: '# R\n', durationSec: 1, usage: { total_tokens: 1 } };
            },
            agy: async () => ({
              text: 'ok',
              structuredOutput: { verdict: 'APPROVE', blocking_count: 0, action_items_count: 0, needs_human: false, summary: 'ok', key_issues: [] },
              conversationId: 'c1',
              durationSec: 1,
              usage: { total_tokens: 1 },
            }),
          },
        }),
      /modified repository files outside \.ai\/ during report generation/,
    );
    assert.equal(loadState(dir1).status, 'failed');
    assert.equal(loadState(dir1).reviewMetrics.sourceGuardTriggered, 1);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  const dir2 = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir2);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir2, { silent: true });
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir2,
          config: resolveConfig(dir2, { slug: 'replan-no-burn', maxReplans: 1 }),
          mode: 'from-plan',
          deps: {
            git,
            orca,
            logger,
            verify: async () => ({ ok: true, skipped: false, results: [] }),
            opencode: async (opts) => {
              if (opts.title.startsWith('Super-Orch refine-ask')) return { sessionId: 's_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
              return { sessionId: 's_i', text: 'NEED_REPLAN', durationSec: 1, usage: { total_tokens: 1 } };
            },
            agy: async () => {
              fs.appendFileSync(path.join(dir2, 'app.js'), '// NEO TAMPER\n', 'utf8');
              fs.writeFileSync(path.join(dir2, '.ai', 'plan.md'), '# CORRUPTED\n', 'utf8');
              return {
                text: 'patch',
                structuredOutput: { decision: 'PATCH_PLAN', root_cause: 'x', scope_changed: false, handoff_note: 'y' },
                conversationId: 'c1',
                durationSec: 1,
                usage: { total_tokens: 1 },
              };
            },
          },
        }),
      /modified repository files outside \.ai\/ during replan/,
    );
    assert.equal(loadState(dir2).replanCount, 0, 'failed/tampered replan must not burn replan budget');
    assert.ok(!fs.readFileSync(path.join(dir2, '.ai', 'plan.md'), 'utf8').includes('CORRUPTED'));
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('stats and pre-audit helpers: computeReviewMetrics, collectArchiveStats reviewSummary, and buildPreAuditContext', () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const archive1 = path.join(dir, '.ai', 'archive', '20261222-1000-r1');
    const archive2 = path.join(dir, '.ai', 'archive', '20261222-1100-r2');
    fs.mkdirSync(archive1, { recursive: true });
    fs.mkdirSync(archive2, { recursive: true });

    const s1 = {
      status: 'completed',
      auditRounds: [{ round: 1, verdict: 'APPROVE', blockingCount: 0, actionItemsCount: 0 }],
      reviewMetrics: { selfReviewChangedFiles: false, diffTruncatedCount: 0, sourceGuardTriggered: 0, protectedAiRestoredCount: 1 },
      calls: [],
    };
    const s2 = {
      status: 'completed',
      auditRounds: [
        { round: 1, verdict: 'RE_REVIEW', blockingCount: 2, actionItemsCount: 3 },
        { round: 2, verdict: 'APPROVE', blockingCount: 0, actionItemsCount: 0 },
      ],
      reviewMetrics: { selfReviewChangedFiles: true, diffTruncatedCount: 1, sourceGuardTriggered: 1, protectedAiRestoredCount: 0 },
      calls: [],
    };
    fs.writeFileSync(path.join(archive1, 'state.json'), JSON.stringify(s1), 'utf8');
    fs.writeFileSync(path.join(archive2, 'state.json'), JSON.stringify(s2), 'utf8');

    assert.equal(computeReviewMetrics(s2).auditRoundsRun, 2);
    const hist = collectArchiveStats(dir);
    assert.equal(hist.reviewSummary.auditedRuns, 2);
    assert.equal(hist.reviewSummary.audit1ApproveRate, 0.5);
    assert.equal(hist.reviewSummary.blockingReductionRate, 1);
    assert.equal(hist.reviewSummary.selfReviewEffectiveRate, 0.5);
    const rendered = renderHistoricalStats(hist);
    assert.ok(rendered.includes('Review 效能汇总'));

    const preLines = buildPreAuditContext({
      cwd: dir,
      state: { startedDirty: true },
      verifyInfo: { source: 'disabled', commands: [] },
      changedFiles: ['app.js', 'unexpected.js'],
      missingResponseIds: ['B1'],
      selfReviewExists: true,
    });
    assert.ok(preLines.some((l) => l.includes('SKIPPED')));
    assert.ok(preLines.some((l) => l.includes('Dirty Start Warning')));
    assert.ok(preLines.some((l) => l.includes('self-review.md')));
    assert.ok(preLines.some((l) => l.includes('B1')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('effort config and opencode variant formatting pass through to runners', async () => {
  const dir = makeTempGitRepo();
  try {
    const def = resolveConfig(dir);
    assert.equal(def.neoEffort, 'high');
    assert.equal(def.coderEffort, 'max');

    const inferred = resolveConfig(dir, { neoModel: 'gemini-4-neon-xhigh' });
    assert.equal(inferred.neoEffort, 'xhigh');

    const explicit = resolveConfig(dir, { neoModel: 'gemini-4-neon-xhigh', neoEffort: 'max', coderEffort: 'low' });
    assert.equal(explicit.neoEffort, 'max');
    assert.equal(explicit.coderEffort, 'low');

    const presetVariant = resolveConfig(dir, { coderModel: 'opencode-go/deepseek-v4.1-flash#max' });
    assert.equal(presetVariant.coderEffort, null);

    assert.equal(formatOpencodeModel('opencode-go/deepseek-v4.1-flash', 'high'), 'opencode-go/deepseek-v4.1-flash#high');
    assert.equal(formatOpencodeModel('opencode-go/deepseek-v4.1-flash#max', 'low'), 'opencode-go/deepseek-v4.1-flash#max');
    assert.equal(formatOpencodeModel('opencode-go/deepseek-v4.1-flash', 'default'), 'opencode-go/deepseek-v4.1-flash');

    writeMinimalLockedPlan(dir);
    const seen = { agy: [], opencode: [] };
    const { state } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { neoEffort: 'xhigh', coderEffort: 'max', slug: 'effort-pass' }),
      mode: 'from-plan',
      deps: {
        git: createGitGuard(),
        orca: makeFakeOrca(),
        logger: createLogger(dir, { silent: true }),
        verify: async () => ({ ok: true, skipped: false, results: [] }),
        opencode: async (opts) => {
          seen.opencode.push(opts.effort);
          if (opts.title === 'Super-Orch implement') {
            fs.appendFileSync(path.join(dir, 'app.js'), 'export const e = 1;\n', 'utf8');
          }
          return { sessionId: 's1', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
        },
        agy: async (opts) => {
          seen.agy.push(opts.effort);
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# A1\n\nVERDICT: APPROVE\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: { verdict: 'APPROVE', blocking_count: 0, action_items_count: 0, needs_human: false, summary: 'ok', key_issues: [] },
            conversationId: 'c1',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        },
      },
    });
    assert.equal(state.config.neoEffort, 'xhigh');
    assert.equal(state.config.coderEffort, 'max');
    assert.ok(seen.agy.length > 0 && seen.agy.every((e) => e === 'xhigh'));
    assert.ok(seen.opencode.length > 0 && seen.opencode.every((e) => e === 'max'));
    const summary = fs.readFileSync(path.join(dir, '.ai', 'summary.md'), 'utf8');
    assert.ok(summary.includes('(effort=`xhigh`)'));
    assert.ok(summary.includes('(effort=`max`)'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config helpers: resume restores saved config snapshot and lets explicit CLI override', () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'flow.json'),
      JSON.stringify({ neoModel: 'flow-model', maxAuditRounds: 3, noVerify: true }),
      'utf8',
    );
    const saved = {
      neoModel: 'saved-model',
      neoEffort: 'low',
      coderModel: 'saved-coder',
      coderEffort: 'max',
      maxRefineRounds: 1,
      maxVerifyRetries: 1,
      maxReplans: 2,
      maxTransientRetries: 4,
      retryBackoffMs: 0,
      keepWip: true,
      standalone: true,
      stepTimeoutMs: 60000,
      idleTimeoutMs: 20000,
      verifyTimeoutMs: 20000,
      maxDiffChars: 50000,
      diffExcludes: [':!dist'],
      verify: ['npm test'],
      noVerify: false,
      maxAuditRounds: 2,
      strictAudit: true,
      forceAudit2: true,
      report: true,
      archive: true,
      reportDir: 'custom-reports',
      slug: 'saved-slug',
      verbose: false,
    };
    assert.deepEqual(pickSavedConfig({ ...saved, unknownKey: 1 }), saved);

    const restored = mergeResumeConfig(dir, saved, {});
    assert.equal(restored.neoModel, 'saved-model');
    assert.deepEqual(restored.verify, ['npm test']);
    assert.equal(restored.noVerify, false);
    assert.equal(restored.strictAudit, true);
    assert.equal(restored.reportDir, 'custom-reports');
    assert.equal(restored.slug, 'saved-slug');
    assert.deepEqual(restored.diffExcludes, [':!dist']);
    assert.equal(diffConfigs(saved, restored).length, 0);

    const overridden = mergeResumeConfig(dir, saved, {
      maxAuditRounds: 1,
      strictAudit: false,
      forceAudit2: false,
      verify: ['cli cmd'],
      noVerify: false,
      maxReplans: undefined,
    });
    assert.equal(overridden.maxAuditRounds, 1);
    assert.equal(overridden.strictAudit, false);
    assert.equal(overridden.forceAudit2, false);
    assert.deepEqual(overridden.verify, ['cli cmd']);
    assert.equal(overridden.maxReplans, 2, 'undefined CLI override must not erase saved value');
    const changedKeys = diffConfigs(saved, overridden).map((c) => c.key).sort();
    assert.deepEqual(changedKeys, ['forceAudit2', 'maxAuditRounds', 'strictAudit', 'verify']);

    // Old/partial snapshots still fall back to .ai/flow.json / defaults for missing fields
    const legacy = mergeResumeConfig(dir, { neoModel: 'old-model' }, {});
    assert.equal(legacy.neoModel, 'old-model');
    assert.equal(legacy.maxAuditRounds, 3);
    assert.equal(legacy.noVerify, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run lock: blocks a live pid, takes over a dead-pid stale lock, and releases', () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const lockPath = getRunLockPath(dir);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, mode: 'other' }), 'utf8');
    assert.throws(() => acquireRunLock(dir, { mode: 'resume' }), /Another Super-Orch run is already active/);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999999, mode: 'task' }), 'utf8');
    const acquired = acquireRunLock(dir, { mode: 'resume' });
    assert.ok(acquired.stale);
    assert.equal(acquired.stale.pid, 999999999);
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(info.pid, process.pid);
    assert.equal(info.mode, 'resume');
    assert.equal(releaseRunLock(dir), true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: strict-audit gate resume re-opens the gated audit/fix round after human fix', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const auditCalls = [];
    let sawHumanEditInDiff = false;

    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const impl = 1;\n', 'utf8');
          return { sessionId: 's_impl', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch self-review (fresh)') {
          return { sessionId: 's_self', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch fix-1') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const fix1 = 1;\n', 'utf8');
          fs.writeFileSync(path.join(dir, '.ai', 'fix-1-response.md'), '- [fixed] B1 — fixed\n', 'utf8');
          return { sessionId: 's_fix1', text: 'fixed', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# Report\n', 'utf8');
          return { sessionId: 's_rep', text: 'report', durationSec: 1, usage: { total_tokens: 1 } };
        }
        return { sessionId: 's_other', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
      },
      agy: async (opts) => {
        if (opts.schemaName === 'audit-1-verdict') {
          auditCalls.push(opts);
          if (auditCalls.length === 1) {
            fs.writeFileSync(
              path.join(dir, '.ai', 'review-1.md'),
              '# A1\n## Blocking Issues\n- B1 [blocking] `app.js:1` broken\n## Verdict\nRE_REVIEW\n',
              'utf8',
            );
            return {
              text: 'blocking',
              structuredOutput: {
                verdict: 'RE_REVIEW',
                blocking_count: 1,
                action_items_count: 1,
                needs_human: false,
                summary: 'bug',
                key_issues: ['B1'],
              },
              conversationId: 'c1',
              durationSec: 1,
              usage: { total_tokens: 1 },
            };
          }
          const diffFile = path.join(dir, '.ai', 'review-1.diff');
          sawHumanEditInDiff =
            fs.existsSync(diffFile) && fs.readFileSync(diffFile, 'utf8').includes('human_fix');
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# A1\n## Verdict\nAPPROVE\n', 'utf8');
          return {
            text: 'approved',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 0,
              needs_human: false,
              summary: 'ok',
              key_issues: [],
            },
            conversationId: 'c2',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    };

    const config = resolveConfig(dir, { slug: 'strict-resume', maxAuditRounds: 1, strictAudit: true });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Strict audit gate blocked completion: Audit 1/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.auditNeedsHuman.kind, 'strict_audit_gate');
    assert.equal(paused.auditNeedsHuman.round, 1);
    assert.ok(paused.completedSteps.includes('audit_1'));
    assert.ok(paused.completedSteps.includes('fix_1'));
    assert.equal(auditCalls.length, 1);

    // Human fixes the blocking issue during the pause (uncommitted working-tree edit)
    fs.appendFileSync(path.join(dir, 'app.js'), 'export const human_fix = true;\n', 'utf8');
    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(auditCalls.length, 2);
    assert.equal(sawHumanEditInDiff, true, 're-opened audit must include human edits made during the pause');
    assert.equal(resumed.state.audit1Verdict, 'APPROVE');
    assert.equal(resumed.state.auditNeedsHuman, null);
    assert.equal(resumed.state.steps.fix_1?.skipped, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: resume falls back to a fresh opencode session when the saved session is invalid', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let phase = 1;
    const resumeImplementSessions = [];
    let freshPrompt = '';

    const deps = {
      git,
      orca,
      logger,
      sleep: async () => {},
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title.startsWith('Super-Orch implement')) {
          if (phase === 1) {
            if (opts.onSessionId) opts.onSessionId('ses_expired');
            throw createTypedError('quota exceeded: insufficient balance', { retryable: false });
          }
          resumeImplementSessions.push(opts.sessionId);
          if (opts.sessionId === 'ses_expired') {
            throw new Error('opencode exited with code 1: Session not found: ses_expired');
          }
          freshPrompt = opts.prompt;
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const resumed = 1;\n', 'utf8');
          return { sessionId: 'ses_fresh', text: 'done', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch self-review (fresh)') {
          return { sessionId: 's_self', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# Report\n', 'utf8');
          return { sessionId: 's_rep', text: 'report', durationSec: 1, usage: { total_tokens: 1 } };
        }
        return { sessionId: 's_other', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
      },
      agy: async () => ({
        text: 'ok',
        structuredOutput: {
          verdict: 'APPROVE',
          blocking_count: 0,
          action_items_count: 0,
          needs_human: false,
          summary: 'ok',
          key_issues: [],
        },
        conversationId: 'c1',
        durationSec: 1,
        usage: { total_tokens: 1 },
      }),
    };

    const config = resolveConfig(dir, { slug: 'stale-session', maxTransientRetries: 2, retryBackoffMs: 0 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /quota exceeded/i,
    );
    const failed = loadState(dir);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.sessions.coderImpl, 'ses_expired');
    assert.equal(failed.errorHistory.length, 1);

    phase = 2;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.deepEqual(resumeImplementSessions, ['ses_expired', null]);
    assert.equal(state.sessions.coderImpl, 'ses_fresh');
    assert.ok(freshPrompt.includes('FRESH session'), 'fresh fallback prompt should include continuation context');
    assert.equal(state.errorHistory.length, 1, 'previous error history must survive resume');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeLivePlan({
  drivers = 'orca-browser',
  fallback = 'none',
  gate = 'auto',
  baseSuite = '',
  targetLines = [],
  cases = null,
  body = null,
} = {}) {
  if (body !== null) {
    return [
      '# Plan',
      '## Goal',
      'Live verify plan fixture',
      '## Verify Commands',
      '```sh',
      'node -e "process.exit(0)"',
      '```',
      '## Live Verification Plan',
      body,
      '## Open Questions (Q&A)',
      '',
      '## Locked Plan',
      '1. Update app.js with clean helper implementation and tests.',
    ].join('\n');
  }
  const caseLines = cases || [
    '- **E2E-1**: Verify core flow renders and succeeds',
    '  - Steps: open page and submit valid input',
    '  - Assert: success state is visible',
  ];
  const liveLines = [
    `- **Driver**: ${drivers}`,
    `- **Fallback**: ${fallback}`,
    `- **Gate**: ${gate}`,
    ...(baseSuite ? [`- **Base Suite**: ${baseSuite}`] : []),
    ...(targetLines.length > 0
      ? ['- **Target & Preconditions**:', ...targetLines.map((line) => `  - ${line}`)]
      : []),
    '- **Test Data Scope & Forbidden Actions**: use local mock data only; never touch production accounts',
    '- **Test Cases**:',
    ...caseLines,
    '- **Teardown**: remove temporary test data and restore initial state',
  ];
  return [
    '# Plan',
    '## Goal',
    'Live verify plan fixture',
    '## Verify Commands',
    '```sh',
    'node -e "process.exit(0)"',
    '```',
    '## Live Verification Plan',
    ...liveLines,
    '## Open Questions (Q&A)',
    '',
    '## Locked Plan',
    '1. Update app.js with clean helper implementation and tests.',
  ].join('\n');
}

function liveFence(obj) {
  return ['```json LIVE_VERIFY_SCHEMA', JSON.stringify(obj), '```'].join('\n');
}

function liveResult(overrides = {}) {
  return {
    status: 'PASS',
    passed_count: 1,
    failed_count: 0,
    blocked_count: 0,
    passed_cases: ['E2E-1'],
    failed_cases: [],
    pending_cases: [],
    drivers_used: ['orca-browser'],
    fallback_requested: false,
    blocked_reason: null,
    human_action: null,
    summary: 'E2E verified',
    ...overrides,
  };
}

function writeLiveReport(dir, obj, { topText = '' } = {}) {
  const content = `${topText ? `${topText}\n\n` : ''}# Live Verify Report\n\n${liveFence(obj)}\n`;
  fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.ai', 'e2e-report.md'), content, 'utf8');
  return content;
}

function makeLiveReply(obj, text = 'Live verification complete.') {
  return `${text}\n\n${liveFence(obj)}`;
}

function makeLiveDeps({
  dir,
  git,
  orca,
  logger = createLogger(dir, { silent: true }),
  verify = async () => ({ ok: true, skipped: false, results: [] }),
  probeLiveEnv = () => ({ ok: true, blockedReason: null, humanAction: null, details: {} }),
  lockDir,
  lockWaitMs,
  lockPollMs,
  onLiveVerify,
  onLiveFix,
  onFixPostLive,
  onAuditPostLive,
  onTriage,
  onReport,
  extraOpenCode,
  extraAgy,
} = {}) {
  const opencodeCalls = [];
  const agyCalls = [];
  const opencode = async (opts) => {
    opencodeCalls.push(opts);
    if (opts.title.startsWith('Super-Orch refine-ask')) {
      return { sessionId: 'ses_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
    }
    if (opts.title === 'Super-Orch implement') {
      fs.appendFileSync(path.join(dir, 'app.js'), '// implement\n', 'utf8');
      return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 20 } };
    }
    if (opts.title.startsWith('Super-Orch self-review')) {
      return { sessionId: 'ses_self', text: 'clean', durationSec: 1, usage: { total_tokens: 10 } };
    }
    if (opts.title === 'Super-Orch report') {
      fs.writeFileSync(
        path.join(dir, '.ai', 'report.md'),
        '# 开发报告\n\n## 1. 背景与目标\nLive verify\n',
        'utf8',
      );
      return { sessionId: 'ses_report', text: 'report', durationSec: 1, usage: { total_tokens: 10 } };
    }
    if (opts.title.startsWith('Super-Orch live_verify')) {
      if (onLiveVerify) return onLiveVerify(opts, opencodeCalls);
      throw new Error(`Unexpected opencode live_verify call: ${opts.title}`);
    }
    if (opts.title.startsWith('Super-Orch live_fix')) {
      if (onLiveFix) return onLiveFix(opts, opencodeCalls);
      throw new Error(`Unexpected opencode live_fix call: ${opts.title}`);
    }
    if (opts.title.startsWith('Super-Orch fix-post-live')) {
      if (onFixPostLive) return onFixPostLive(opts, opencodeCalls);
      throw new Error(`Unexpected opencode fix-post-live call: ${opts.title}`);
    }
    if (opts.title.startsWith('Super-Orch verify-fix')) {
      return { sessionId: 'ses_vfix', text: 'fixed verify', durationSec: 1, usage: { total_tokens: 5 } };
    }
    if (onReport && opts.title.startsWith('Super-Orch report')) return onReport(opts, opencodeCalls);
    if (extraOpenCode) {
      const res = await extraOpenCode(opts, opencodeCalls);
      if (res) return res;
    }
    throw new Error(`Unexpected opencode call: ${opts.title}`);
  };
  const agy = async (opts) => {
    agyCalls.push(opts);
    if (opts.schemaName === 'audit-1-verdict') {
      fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\nLGTM\n', 'utf8');
      return {
        text: 'ok',
        structuredOutput: {
          verdict: 'APPROVE',
          blocking_count: 0,
          action_items_count: 0,
          needs_human: false,
          summary: 'clean',
          key_issues: [],
        },
        conversationId: 'c_a1',
        durationSec: 1,
        usage: { total_tokens: 50 },
      };
    }
    if (opts.schemaName?.startsWith('refine-answer')) {
      return {
        text: 'locked',
        structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked' },
        conversationId: 'c_ref',
        durationSec: 1,
        usage: { total_tokens: 20 },
      };
    }
    if (opts.schemaName === 'audit-post-live-verdict') {
      if (onAuditPostLive) return onAuditPostLive(opts, agyCalls);
      throw new Error('Unexpected audit-post-live call');
    }
    if (opts.schemaName?.startsWith('live-triage-')) {
      if (onTriage) return onTriage(opts, agyCalls);
      throw new Error('Unexpected live-triage call');
    }
    if (extraAgy) {
      const res = await extraAgy(opts, agyCalls);
      if (res) return res;
    }
    throw new Error(`Unexpected agy call: ${opts.schemaName}`);
  };
  const deps = {
    git,
    orca,
    logger,
    verify,
    probeLiveEnv,
    opencode,
    agy,
    ...(lockDir !== undefined ? { lockDir } : {}),
    ...(lockWaitMs !== undefined ? { lockWaitMs } : {}),
    ...(lockPollMs !== undefined ? { lockPollMs } : {}),
  };
  return { deps, opencodeCalls, agyCalls };
}

function makeApproveAgyResult(overrides = {}) {
  return {
    text: 'ok',
    structuredOutput: {
      verdict: 'APPROVE',
      blocking_count: 0,
      action_items_count: 0,
      needs_human: false,
      summary: 'approved',
      key_issues: [],
      ...overrides,
    },
    conversationId: 'c_ap',
    durationSec: 1,
    usage: { total_tokens: 30 },
  };
}

test('live-verify: plan inspection handles legacy/none/drivers/target/base-suite/placeholders/secrets', () => {
  assert.deepEqual(LIVE_VERIFY_STEP_NAMES, [
    'live_verify',
    'live_fix',
    'live_triage',
    'audit_post_live',
    'fix_post_live',
  ]);
  assert.ok(LIVE_VERIFY_DRIVERS.includes('deskdive'));

  const legacy = inspectLiveVerificationPlan('# Plan\n## Locked Plan\n1. Do work in app.js.\n', { cwd: process.cwd() });
  assert.equal(legacy.enabled, false);
  assert.equal(legacy.hasSection, false);
  assert.equal(isLiveVerifyPlanReady('# Plan\n## Locked Plan\n1. Do work in app.js.\n', { cwd: process.cwd() }), true);

  const nonePlan = makeLivePlan({ body: '<!-- skip -->\nnone\n' });
  const noneInfo = inspectLiveVerificationPlan(nonePlan, { cwd: process.cwd() });
  assert.equal(noneInfo.enabled, false);
  assert.equal(noneInfo.hasSection, true);
  assert.equal(noneInfo.hasExplicitNone, true);
  assert.equal(isLiveVerifyPlanReady(nonePlan, { cwd: process.cwd() }), true);

  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, 'docs', 'e2e'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs', 'e2e', 'smoke.md'),
      [
        '# Base Smoke',
        '### E2E-9 Smoke login flow',
        '- Steps: launch app and open login',
        '- Expected: home screen appears',
      ].join('\n'),
      'utf8',
    );
    const plan = makeLivePlan({
      drivers: 'orca-browser | playwright',
      baseSuite: '`docs/e2e/smoke.md`',
      targetLines: [
        'app: com.example.mobile',
        'adb-serial: emulator-5554',
        'package_name: com.example.mobile',
        'target-url: http://127.0.0.1:3000',
      ],
    });
    const info = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.equal(info.enabled, true);
    assert.deepEqual(info.drivers, ['orca-browser', 'playwright']);
    assert.deepEqual(info.invalidDrivers, []);
    assert.equal(info.fallback, 'none');
    assert.equal(info.gate, 'auto');
    assert.deepEqual(info.baseSuites, ['docs/e2e/smoke.md']);
    assert.equal(info.baseSuiteCasesCount, 1);
    assert.equal(info.validCaseCount, 2);
    assert.equal(info.cases.length, 1);
    assert.equal(info.cases[0].id, 'E2E-1');
    assert.equal(info.cases[0].valid, true);
    const nestedCases = inspectLiveVerificationPlan(
      makeLivePlan({
        cases: [
          '  - **E2E-1**: Nested case title',
          '    - Steps: open page',
          '    - Assert: page renders',
          '  ### E2E-2 Heading case',
          '    - Steps: click',
          '    - Expected: value updates',
        ],
      }),
      { cwd: dir },
    );
    assert.equal(nestedCases.validCaseCount, 2);
    assert.equal(nestedCases.cases[0].valid, true);
    assert.equal(nestedCases.cases[1].id, 'E2E-2');
    assert.equal(info.targetApp, 'com.example.mobile');
    assert.equal(info.adbSerial, 'emulator-5554');
    assert.equal(info.androidPackage, 'com.example.mobile');
    assert.equal(info.targetUrl, 'http://127.0.0.1:3000');
    const starCases = inspectLiveVerificationPlan(
      makeLivePlan({
        cases: [
          '* **E2E-1**: Star bullet case',
          '  - Steps: open page',
          '  - Assert: page renders',
          '+ **E2E-2**: Plus bullet case',
          '  - Steps: click button',
          '  - Expected: value updates',
        ],
      }),
      { cwd: dir },
    );
    assert.equal(starCases.validCaseCount, 2);
    const annotatedBase = inspectLiveVerificationPlan(
      makeLivePlan({ baseSuite: '`docs/e2e/smoke.md` (shared smoke suite)' }),
      { cwd: dir },
    );
    assert.deepEqual(annotatedBase.baseSuites, ['docs/e2e/smoke.md']);
    assert.deepEqual(annotatedBase.missingBaseSuites, []);
    const dashNoteBase = inspectLiveVerificationPlan(
      makeLivePlan({ baseSuite: '`docs/e2e/smoke.md` - core' }),
      { cwd: dir },
    );
    assert.deepEqual(dashNoteBase.baseSuites, ['docs/e2e/smoke.md']);
    assert.deepEqual(dashNoteBase.missingBaseSuites, []);
    const backtickedKeys = inspectLiveVerificationPlan(
      makeLivePlan({ targetLines: ['`app`: `MyApp`', '`adb_serial`: `emulator-5554`'] }),
      { cwd: dir },
    );
    assert.equal(backtickedKeys.targetApp, 'MyApp');
    assert.equal(backtickedKeys.adbSerial, 'emulator-5554');
    const driveRelativeBase = inspectLiveVerificationPlan(
      makeLivePlan({ baseSuite: '`C:secret.md`' }),
      { cwd: dir },
    );
    assert.deepEqual(driveRelativeBase.baseSuites, []);
    assert.deepEqual(driveRelativeBase.invalidBaseSuites, ['C:secret.md']);
    assert.equal(isLiveVerifyPlanReady(makeLivePlan({ baseSuite: '`C:secret.md`' }), { cwd: dir }), false);
    const noneWithNote = inspectLiveVerificationPlan(
      makeLivePlan({ baseSuite: 'none (no regression suite)' }),
      { cwd: dir },
    );
    assert.deepEqual(noneWithNote.baseSuites, []);
    assert.deepEqual(noneWithNote.missingBaseSuites, []);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir, config: { liveVerify: true } }), true);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir, config: { liveVerify: false } }), true);

    const baseSuiteOnly = makeLivePlan({
      drivers: 'orca-browser',
      baseSuite: '`docs/e2e/smoke.md`',
      cases: ['- **E2E-2**: Incremental check', '  - Steps: click button', '  - Assert: counter increments'],
    });
    assert.equal(inspectLiveVerificationPlan(baseSuiteOnly, { cwd: dir }).validCaseCount, 2);

    const desk = inspectLiveVerificationPlan(
      makeLivePlan({ drivers: 'deskdive', fallback: 'deskdive', gate: '' }),
      { cwd: dir },
    );
    assert.equal(desk.gate, 'gated');
    assert.equal(desk.fallback, 'deskdive');

    const invalidDriver = inspectLiveVerificationPlan(
      makeLivePlan({ drivers: 'orca-browser, selenium' }),
      { cwd: dir },
    );
    assert.deepEqual(invalidDriver.invalidDrivers, ['selenium']);
    assert.equal(isLiveVerifyPlanReady(makeLivePlan({ drivers: 'orca-browser, selenium' }), { cwd: dir }), false);
    assert.ok(formatLiveVerifyPreflightNotes(invalidDriver).some((n) => /unsupported driver/i.test(n)));

    const traversal = inspectLiveVerificationPlan(
      makeLivePlan({ baseSuite: '`../outside.md`, `/etc/passwd`' }),
      { cwd: dir },
    );
    assert.equal(traversal.invalidBaseSuites.length, 2);
    assert.equal(isLiveVerifyPlanReady(makeLivePlan({ baseSuite: '`../outside.md`' }), { cwd: dir }), false);

    const missingBase = inspectLiveVerificationPlan(
      makeLivePlan({ baseSuite: '`docs/e2e/missing.md`' }),
      { cwd: dir },
    );
    assert.deepEqual(missingBase.missingBaseSuites, ['docs/e2e/missing.md']);
    assert.equal(isLiveVerifyPlanReady(makeLivePlan({ baseSuite: '`docs/e2e/missing.md`' }), { cwd: dir }), false);

    const badCasePlan = makeLivePlan({
      cases: ['- **E2E-1**: Missing assertion case', '  - Steps: open page'],
    });
    const badCase = inspectLiveVerificationPlan(badCasePlan, { cwd: dir });
    assert.equal(badCase.validCaseCount, 0);
    assert.equal(isLiveVerifyPlanReady(badCasePlan, { cwd: dir }), false);

    const placeholderPlan = makeLivePlan({
      cases: ['- **E2E-1**: [TODO] fill case', '  - Steps: open page', '  - Assert: works'],
    });
    assert.equal(inspectLiveVerificationPlan(placeholderPlan, { cwd: dir }).hasPlaceholder, true);
    assert.equal(isLiveVerifyPlanReady(placeholderPlan, { cwd: dir }), false);

    const secretsPlan = makeLivePlan({
      body: [
        '- **Driver**: orca-browser',
        '- **Fallback**: none',
        '- **Gate**: auto',
        '- **Target & Preconditions**:',
        '  - password: hunter2',
        '  - Authorization: Bearer abcdef1234567890',
        '  - api key: sk-1234567890abcdef1234567890',
        '  - github: ghp_123456789012345678901234567890123456',
        '  - $API_TOKEN and ${DB_PASSWORD} are env references only',
        '  - -----BEGIN PRIVATE KEY-----',
        '- **Test Cases**:',
        '  - **E2E-1**: Login',
        '    - Steps: open page',
        '    - Assert: logged in',
      ].join('\n'),
    });
    const secretInfo = inspectLiveVerificationPlan(secretsPlan, { cwd: dir });
    assert.ok(secretInfo.secretWarnings.length >= 4);
    assert.equal(isLiveVerifyPlanReady(secretsPlan, { cwd: dir }), false);

    const safeEnvPlan = makeLivePlan({
      targetLines: ['password: ${APP_PASSWORD}', 'url: http://127.0.0.1:3000'],
    });
    assert.deepEqual(inspectLiveVerificationPlan(safeEnvPlan, { cwd: dir }).secretWarnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: enforceLiveVerifyPlanOnlyEdit keeps only Replan Log edits and enforces cases-only triage', () => {
  const before = [
    '# Plan',
    '',
    '## Approach',
    'Original approach',
    '',
    '## Live Verification Plan',
    '- **Driver**: orca-browser',
    '',
    '## Open Questions (Q&A)',
    '',
    '## Locked Plan',
    '1. Original locked step in app.js.',
    '',
    '## Replan Log',
    '- old entry',
    '',
  ].join('\n');
  const cleanAfter = before
    .replace('- **Driver**: orca-browser', '- **Driver**: orca-browser, playwright')
    .replace('- old entry', '- old entry\n- triage updated test case');
  const clean = enforceLiveVerifyPlanOnlyEdit(before, cleanAfter);
  assert.equal(clean.outOfScope, true);
  assert.equal(clean.changed, true);
  assert.equal(clean.liveVerifyChanged, true);
  assert.equal(clean.replanLogChanged, true);
  assert.match(clean.plan, /- \*\*Driver\*\*: orca-browser\n/);
  assert.ok(!clean.plan.includes('orca-browser, playwright'));
  assert.match(clean.plan, /triage updated test case/);

  const logOnlyAfter = before.replace('- old entry', '- old entry\n- triage updated cases file');
  const logOnly = enforceLiveVerifyPlanOnlyEdit(before, logOnlyAfter);
  assert.equal(logOnly.outOfScope, false);
  assert.equal(logOnly.liveVerifyChanged, false);
  assert.equal(logOnly.replanLogChanged, true);
  assert.match(logOnly.plan, /triage updated cases file/);

  const tamperedAfter = before
    .replace('Original approach', 'Hacked approach')
    .replace('- **Driver**: orca-browser', '- **Driver**: playwright')
    .replace('1. Original locked step in app.js.', '1. Hacked locked step.')
    .replace('- old entry', '- old entry\n- triage updated test case')
    .concat('\n## Extra Section\nbad\n');
  const guarded = enforceLiveCasesOnlyEdit(before, tamperedAfter);
  assert.equal(guarded.outOfScope, true);
  assert.equal(guarded.casesAllowed, true);
  assert.equal(guarded.changed, true);
  assert.match(guarded.plan, /Original approach/);
  assert.match(guarded.plan, /1\. Original locked step in app\.js\./);
  assert.match(guarded.plan, /- \*\*Driver\*\*: orca-browser\n/);
  assert.match(guarded.plan, /triage updated test case/);
  assert.ok(!guarded.plan.includes('Extra Section'));
});

test('live-verify: probeLiveVerifyEnvironment checks base suite, orca CLI, and adb devices', () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, 'docs', 'e2e'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'e2e', 'smoke.md'), '# smoke\n', 'utf8');
    const info = {
      drivers: ['orca-browser', 'adb'],
      baseSuites: ['docs/e2e/smoke.md'],
      missingBaseSuites: [],
      invalidBaseSuites: [],
      adbSerial: 'emulator-5554',
    };
    const ok = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: info,
      orca: { available: true },
      execSyncFn: () => 'List of devices attached\nemulator-5554\tdevice\n',
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.details.adb.ok, true);

    const missing = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: { ...info, baseSuites: ['docs/e2e/missing.md'] },
      orca: { available: true },
      execSyncFn: () => 'List of devices attached\nemulator-5554\tdevice\n',
    });
    assert.equal(missing.ok, false);
    assert.match(missing.blockedReason, /base_suite_missing/);
    assert.match(missing.humanAction, /super-orch --resume/);

    const noOrca = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: { ...info, drivers: ['orca-computer'] },
      orca: { available: false },
      execSyncFn: () => 'List of devices attached\n',
    });
    assert.equal(noOrca.ok, false);
    assert.equal(noOrca.blockedReason, 'orca_cli_unavailable');

    const wrongSerial = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: { ...info, adbSerial: 'emulator-9999' },
      orca: { available: true },
      execSyncFn: () => 'List of devices attached\nemulator-5554\tdevice\n',
    });
    assert.equal(wrongSerial.ok, false);
    assert.match(wrongSerial.blockedReason, /emulator-9999/);

    const noOnline = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: { ...info, adbSerial: null },
      orca: { available: true },
      execSyncFn: () => 'List of devices attached\nemulator-5554\toffline\n',
    });
    assert.equal(noOnline.ok, false);
    assert.equal(noOnline.blockedReason, 'adb_no_online_device');

    const adbMissing = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: { ...info, adbSerial: null },
      orca: { available: true },
      execSyncFn: () => {
        throw new Error('adb ENOENT');
      },
    });
    assert.equal(adbMissing.ok, false);
    assert.equal(adbMissing.blockedReason, 'adb_unavailable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: parseLiveVerifyResult enforces dual-block cross-check and fail-closed rules', () => {
  const dir = makeTempGitRepo();
  try {
    const reportPath = path.join(dir, '.ai', 'e2e-report.md');
    const passObj = liveResult();
    writeLiveReport(dir, passObj);
    const ok = parseLiveVerifyResult(makeLiveReply(passObj), { reportPath });
    assert.equal(ok.parsed, true);
    assert.equal(ok.status, 'PASS');
    assert.equal(ok.passedCount, 1);
    assert.deepEqual(ok.passedCases, ['E2E-1']);
    assert.deepEqual(ok.driversUsed, ['orca-browser']);

    // Normalized + sorted case arrays are considered equal.
    const sortedReport = liveResult({ passed_cases: ['E2E-2', 'E2E-1'], passed_count: 2 });
    writeLiveReport(dir, sortedReport);
    const sortedReply = liveResult({ passed_cases: ['E2E-1', 'E2E-2'], passed_count: 2 });
    assert.equal(parseLiveVerifyResult(makeLiveReply(sortedReply), { reportPath }).status, 'PASS');

    // Missing report or reply block -> FAIL.
    const missingReport = parseLiveVerifyResult(makeLiveReply(passObj), {
      reportPath: path.join(dir, '.ai', 'missing.md'),
    });
    assert.equal(missingReport.parsed, false);
    assert.equal(missingReport.status, 'FAIL');
    writeLiveReport(dir, passObj);
    const missingReply = parseLiveVerifyResult('NO JSON HERE', { reportPath });
    assert.equal(missingReply.status, 'FAIL');

    // Mismatched count/cases/status -> FAIL.
    writeLiveReport(dir, liveResult({ passed_count: 2, passed_cases: ['E2E-1', 'E2E-2'] }));
    assert.equal(parseLiveVerifyResult(makeLiveReply(liveResult()), { reportPath }).status, 'FAIL');
    writeLiveReport(dir, liveResult());
    assert.equal(
      parseLiveVerifyResult(makeLiveReply(liveResult({ status: 'FAIL', failed_count: 1, failed_cases: ['E2E-1'] })), {
        reportPath,
      }).status,
      'FAIL',
    );

    // Failed data or overlap -> FAIL.
    const failedObj = liveResult({ status: 'FAIL', failed_count: 1, failed_cases: ['E2E-1'] });
    writeLiveReport(dir, failedObj);
    assert.equal(parseLiveVerifyResult(makeLiveReply(failedObj), { reportPath }).status, 'FAIL');
    const overlapObj = liveResult({
      status: 'FAIL',
      passed_count: 1,
      failed_count: 0,
      passed_cases: ['E2E-1'],
      failed_cases: ['E2E-1'],
    });
    writeLiveReport(dir, overlapObj);
    assert.equal(parseLiveVerifyResult(makeLiveReply(overlapObj), { reportPath }).status, 'FAIL');

    // Self-reported PASS while pending/blocked/zero passed -> FAIL.
    for (const badPass of [
      liveResult({ pending_cases: ['E2E-2'] }),
      liveResult({ blocked_count: 1 }),
      liveResult({ passed_count: 0, passed_cases: [] }),
    ]) {
      writeLiveReport(dir, badPass);
      assert.equal(parseLiveVerifyResult(makeLiveReply(badPass), { reportPath }).status, 'FAIL');
    }

    // ENV_BLOCKED requires non-empty human_action in both blocks unless fallback_requested in both.
    const envBlocked = liveResult({
      status: 'ENV_BLOCKED',
      passed_count: 0,
      blocked_count: 1,
      passed_cases: [],
      pending_cases: ['E2E-1'],
      blocked_reason: 'QR login required',
      human_action: '请扫码登录测试账号',
    });
    writeLiveReport(dir, envBlocked);
    const blockedOk = parseLiveVerifyResult(makeLiveReply(envBlocked), { reportPath });
    assert.equal(blockedOk.status, 'ENV_BLOCKED');
    assert.equal(blockedOk.humanAction, '请扫码登录测试账号');

    const noHuman = { ...envBlocked, human_action: null };
    writeLiveReport(dir, noHuman);
    assert.equal(parseLiveVerifyResult(makeLiveReply(noHuman), { reportPath }).status, 'FAIL');

    const fallbackObj = liveResult({
      status: 'ENV_BLOCKED',
      passed_count: 0,
      blocked_count: 1,
      passed_cases: [],
      pending_cases: ['E2E-1'],
      fallback_requested: true,
      blocked_reason: 'treeText empty/flat',
      human_action: null,
    });
    writeLiveReport(dir, fallbackObj);
    const fallbackRes = parseLiveVerifyResult(makeLiveReply(fallbackObj), { reportPath });
    assert.equal(fallbackRes.status, 'ENV_BLOCKED');
    assert.equal(fallbackRes.fallbackRequested, true);

    // Marker before the fence is accepted too.
    writeLiveReport(dir, passObj);
    const markerBefore = `Result below:\nLIVE_VERIFY_SCHEMA:\n\`\`\`json\n${JSON.stringify(passObj)}\n\`\`\``;
    assert.equal(parseLiveVerifyResult(markerBefore, { reportPath }).status, 'PASS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: resource locks resolve, enforce mutual exclusion, take over stale PIDs, and release', () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-reslock-'));
  try {
    assert.deepEqual(
      resolveResourceLockKeys({ drivers: ['deskdive', 'adb', 'orca-computer'], targetApp: 'com.demo.app', adbSerial: 'emulator-5554' }),
      ['desktop.lock', 'app-com.demo.app.lock', 'adb-emulator-5554.lock'],
    );
    assert.deepEqual(
      resolveResourceLockKeys({ drivers: ['orca-computer'], targetApp: null }, { forceDeskdive: true }),
      ['desktop.lock'],
    );
    assert.deepEqual(
      resolveResourceLockKeys({ drivers: ['orca-computer'], targetApp: 'com.demo.app' }),
      ['app-com.demo.app.lock'],
    );

    const first = acquireResourceLocks(['desktop.lock', 'app-com.demo.app.lock'], {
      lockDir,
      waitMs: 10,
      pollMs: 5,
    });
    assert.equal(first.ok, true);
    assert.equal(first.handles.length, 2);
    assert.ok(fs.existsSync(path.join(lockDir, 'desktop.lock')));

    const blocked = acquireResourceLocks(['app-com.demo.app.lock'], { lockDir, waitMs: 0, pollMs: 5 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.busyKey, 'app-com.demo.app.lock');
    assert.ok(fs.existsSync(path.join(lockDir, 'app-com.demo.app.lock')));

    assert.equal(releaseResourceLocks(first.handles), 2);
    assert.equal(fs.existsSync(path.join(lockDir, 'desktop.lock')), false);
    const reacquired = acquireResourceLocks(['desktop.lock'], { lockDir, waitMs: 0 });
    assert.equal(reacquired.ok, true);
    assert.ok(releaseAllActiveResourceLocks() >= 1);

    // Dead PID stale lock is taken over.
    fs.writeFileSync(
      path.join(lockDir, 'adb-emulator-5554.lock'),
      JSON.stringify({ pid: 999999999, key: 'adb-emulator-5554.lock' }),
      'utf8',
    );
    const stale = acquireResourceLocks(['adb-emulator-5554.lock'], { lockDir, waitMs: 0 });
    assert.equal(stale.ok, true);
    assert.deepEqual(stale.staleTakenOver, ['adb-emulator-5554.lock']);
    releaseResourceLocks(stale.handles);

    // Live PID lock must not be stolen.
    fs.writeFileSync(
      path.join(lockDir, 'desktop.lock'),
      JSON.stringify({ pid: process.ppid, key: 'desktop.lock' }),
      'utf8',
    );
    const liveBusy = acquireResourceLocks(['desktop.lock'], { lockDir, waitMs: 0 });
    assert.equal(liveBusy.ok, false);
    assert.equal(liveBusy.busyKey, 'desktop.lock');
    assert.ok(fs.existsSync(path.join(lockDir, 'desktop.lock')));
  } finally {
    releaseAllActiveResourceLocks();
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('config/prompts/cli: Stage 7 defaults, template, schemas, and orca status prefix', () => {
  const dir = makeTempGitRepo();
  try {
    const defaults = resolveConfig(dir);
    assert.equal(defaults.liveVerify, true);
    assert.equal(defaults.maxLiveFixRounds, 3);
    assert.equal(defaults.liveVerifyGate, 'auto');
    assert.equal(defaults.postLiveAudit, true);
    assert.equal(defaults.liveVerifyTimeoutMs, 15 * 60 * 1000);
    assert.equal(resolveConfig(dir, { maxLiveFixRounds: 99 }).maxLiveFixRounds, 3);
    assert.equal(resolveConfig(dir, { maxLiveFixRounds: -2 }).maxLiveFixRounds, 0);
    assert.equal(resolveConfig(dir, { liveVerifyGate: 'gated' }).liveVerifyGate, 'gated');
    assert.equal(resolveConfig(dir, { liveVerifyGate: 'bogus' }).liveVerifyGate, 'auto');
    assert.equal(resolveConfig(dir, { liveVerifyTimeoutMs: 1000 }).liveVerifyTimeoutMs, 30_000);
    assert.equal(resolveConfig(dir, { liveVerify: false }).liveVerify, false);
    assert.equal(resolveConfig(dir, { postLiveAudit: false }).postLiveAudit, false);

    assert.match(PLAN_TEMPLATE, /## Live Verification Plan/);
    assert.match(PLAN_TEMPLATE, /Target & Preconditions/);
    assert.match(PLAN_TEMPLATE, /Base Suite/);
    assert.ok(LIVE_VERIFY_SCHEMA.properties.status);
    assert.deepEqual(LIVE_TRIAGE_SCHEMA.properties.decision.enum, [
      'PATCH_TEST_CASES',
      'PATCH_CODE_GUIDANCE',
      'ABORT_TO_HUMAN',
    ]);
    assert.match(PROMPTS.coderLiveVerify({}), /treeText/);
    assert.match(PROMPTS.coderLiveVerify({ fallbackToDeskdive: true }), /DeskDive fallback mode/);
    assert.match(PROMPTS.coderLiveFix({}), /NEED_REPLAN/);
    assert.match(PROMPTS.neoLiveTriage({}), /PATCH_TEST_CASES/);
    assert.match(PROMPTS.neoAuditPostLive({}), /review-post-live\.md/);
    assert.match(PROMPTS.coderFixPostLive(), /fix-post-live-response\.md/);
    assert.match(PROMPTS.coderGenerateReport(), /Stage 7|阶段 7|Live Verification/);
    assert.equal(stripStatusPrefix('🙋 [等待登录] gallery-notes'), 'gallery-notes');

    const help = execFileSync(process.execPath, [path.resolve('bin/super-orch.mjs'), '--help'], {
      encoding: 'utf8',
    });
    for (const flag of [
      '--live-verify',
      '--no-live-verify',
      '--max-live-fix-rounds',
      '--live-verify-gate',
      '--post-live-audit',
      '--no-post-live-audit',
      '--live-verify-timeout',
    ]) {
      assert.ok(help.includes(flag), `--help should mention ${flag}`);
    }

    const preflight = preflightPlan(dir, makeLivePlan({ baseSuite: '`docs/e2e/missing.md`' }), resolveConfig(dir));
    assert.equal(preflight.liveVerifyReady, false);
    assert.ok(preflight.notes.some((n) => /Live Verification Plan Base Suite/.test(n)));
    const disabledPreflight = preflightPlan(
      dir,
      makeLivePlan({ baseSuite: '`docs/e2e/missing.md`' }),
      resolveConfig(dir, { liveVerify: false }),
    );
    assert.equal(disabledPreflight.liveVerifyReady, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 2 refine blocks early lock until Live Verification Plan is valid and Neo fixes it', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeLivePlan({ drivers: 'orca-browser, selenium' }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({ drivers_used: ['orca-browser', 'playwright'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    let refineAnswerCalls = 0;
    const baseAgy = deps.agy;
    deps.agy = async (opts) => {
      if (opts.schemaName?.startsWith('refine-answer')) {
        refineAnswerCalls += 1;
        const planPath = path.join(dir, '.ai', 'plan.md');
        const current = fs.readFileSync(planPath, 'utf8');
        fs.writeFileSync(planPath, current.replace('orca-browser, selenium', 'orca-browser, playwright'), 'utf8');
        return {
          text: 'fixed live verify driver and locked',
          structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked' },
          conversationId: 'c_ref_fix',
          durationSec: 1,
          usage: { total_tokens: 20 },
        };
      }
      return baseAgy(opts);
    };
    const { state } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'refine-live-plan', maxRefineRounds: 1 }),
      mode: 'from-plan',
      deps,
    });
    assert.equal(state.status, 'completed');
    assert.equal(refineAnswerCalls, 1, 'Neo must be called when Live Verification Plan is not ready');
    assert.equal(state.steps.refine_1_coder.noQuestions, true);
    assert.equal(state.steps.refine_1_neo.liveVerifyReady, true);
    assert.equal(state.steps.refine_1_neo.locked, true);
    assert.match(fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8'), /orca-browser, playwright/);
    assert.equal(state.liveVerifyStatus, 'passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: --no-live-verify skips enabled plan with config_disabled and keeps 6-stage labels', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveCalls = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveCalls += 1;
        const obj = liveResult();
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_unused', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 10 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'disabled-live', liveVerify: false });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveCalls, 0);
    assert.equal(state.liveVerifyStatus, 'skipped');
    assert.equal(state.steps.live_verify.skipped, true);
    assert.equal(state.steps.live_verify.reason, 'config_disabled');
    assert.equal(state.liveVerifyMetrics.status, 'skipped');
    assert.equal(state.calls.filter((c) => c.step === 'live_verify').length, 0);
    assert.ok(orca.calls.some((c) => String(c.displayName || '').includes('[3/6]')));
    assert.ok(!orca.calls.some((c) => String(c.displayName || '').includes('[3/7]')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: --no-post-live-audit skips incremental audit after live_fix code changes', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    let auditCalled = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
              })
            : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
      onLiveFix: async () => {
        fs.appendFileSync(path.join(dir, 'app.js'), '// live fix without post audit\n', 'utf8');
        return { sessionId: 'ses_lf', text: 'fixed', durationSec: 1, usage: { total_tokens: 20 } };
      },
      onAuditPostLive: async () => {
        auditCalled += 1;
        return makeApproveAgyResult();
      },
    });
    const config = resolveConfig(dir, { slug: 'no-post-live-audit', postLiveAudit: false });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(auditCalled, 0);
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, true);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 1);
    assert.ok(state.checkpoints.cp5);
    assert.equal(state.steps.audit_post_live, undefined);
    assert.equal(state.liveVerifyMetrics.postLiveAuditRan, false);
    assert.equal(state.liveVerifyMetrics.status, 'passed');
    assert.ok(state.completedSteps.includes('live_verify'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: legacy plan without Live Verification Plan skips Stage 7 with reason none', async () => {
  const dir = makeTempGitRepo();
  try {
    writeMinimalLockedPlan(dir);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const { deps, agyCalls } = makeLiveDeps({ dir, git, orca, logger });
    const { state, summaryPath } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir),
      mode: 'from-plan',
      deps,
    });
    assert.equal(state.status, 'completed');
    assert.equal(state.liveVerifyStatus, 'skipped');
    assert.equal(state.steps.live_verify.skipped, true);
    assert.equal(state.steps.live_verify.reason, 'none');
    assert.equal(state.liveVerifyProgress.phase, 'done');
    assert.equal(state.liveVerifyMetrics.status, 'skipped');
    assert.equal(state.liveVerifyMetrics.skipped, true);
    assert.equal(state.calls.filter((c) => c.step === 'live_verify').length, 0);
    assert.equal(agyCalls.filter((c) => c.schemaName === 'audit-post-live-verdict').length, 0);
    assert.ok(state.completedSteps.includes('live_verify'));
    const summary = fs.readFileSync(summaryPath, 'utf8');
    assert.match(summary, /Live Verify Status\*\*: skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 PASS uses 7-stage labels, records calls, summary and formal report appendix', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const liveSessions = [];
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async (opts) => {
        liveSessions.push(opts.sessionId);
        const obj = liveResult({ drivers_used: ['orca-browser'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_live_1', text: makeLiveReply(obj), durationSec: 3, usage: { total_tokens: 120 } };
      },
    });
    const { state, summaryPath, formalReportPath } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'live-pass' }),
      mode: 'from-plan',
      deps,
    });
    assert.equal(state.status, 'completed');
    assert.deepEqual(liveSessions, [null], 'live_verify must use a fresh independent session');
    assert.equal(state.liveVerifyStatus, 'passed');
    assert.equal(state.liveVerifyProgress.phase, 'done');
    assert.equal(state.liveVerifyMetrics.status, 'passed');
    assert.equal(state.liveVerifyMetrics.passedCaseCount, 1);
    assert.equal(state.liveVerifyMetrics.passRate, 1);
    assert.ok(state.completedSteps.includes('live_verify'));
    assert.equal(state.calls.filter((c) => c.step === 'live_verify').length, 1);
    assert.ok(orca.calls.some((c) => String(c.displayName || '').includes('[7/7]')));
    assert.ok(orca.calls.some((c) => String(c.displayName || '').includes('[2/7]')));
    assert.ok(orca.renames.some((title) => title.includes('[7/7]')));

    const stats = computeRunStats(state);
    assert.equal(stats.liveVerify.callCount, 1);
    assert.equal(stats.liveVerify.durationSec, 3);
    assert.equal(stats.liveVerify.usage.total_tokens, 120);
    const summary = fs.readFileSync(summaryPath, 'utf8');
    assert.match(summary, /Live Verify Status\*\*: passed/);
    assert.match(summary, /阶段 7 Live Verify 小计/);
    assert.match(summary, /Live Verify Report: `\.ai\/e2e-report\.md`/);
    const formal = fs.readFileSync(path.join(dir, formalReportPath), 'utf8');
    assert.match(formal, /阶段 7 Live Verify 小计/);
    assert.ok(fs.existsSync(path.join(dir, state.archiveDir, 'e2e-report.md')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 0ms env probe failure pauses with guide report, Orca notification/bell, and resumes', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let bellCount = 0;
    logger.bell = () => {
      bellCount += 1;
    };
    let probeOk = false;
    let liveCalled = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      probeLiveEnv: () =>
        probeOk
          ? { ok: true, blockedReason: null, humanAction: null, details: {} }
          : {
              ok: false,
              blockedReason: 'orca_cli_unavailable',
              humanAction: '安装并启动 Orca CLI 后运行 super-orch --resume',
              details: {},
            },
      onLiveVerify: async () => {
        liveCalled += 1;
        const obj = liveResult();
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_live_ok', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'env-probe' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Live Verify paused for human action \(live_verify_env_blocked\)/,
    );
    assert.equal(liveCalled, 0);
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_env_blocked');
    assert.equal(paused.liveVerifyNeedsHuman.blockedReason, 'orca_cli_unavailable');
    assert.equal(paused.calls.filter((c) => c.step === 'live_verify').length, 0);
    const reportPath = path.join(dir, '.ai', 'e2e-report.md');
    assert.ok(fs.existsSync(reportPath));
    const report = fs.readFileSync(reportPath, 'utf8');
    assert.match(report, /ORCA_CLI_UNAVAILABLE/i);
    assert.match(report, /安装并启动 Orca CLI/);
    assert.match(report, /super-orch --resume/);
    const lastOrca = orca.calls.at(-1);
    assert.equal(lastOrca.unread, true);
    assert.match(lastOrca.comment, /\[环境未就绪\]/);
    assert.match(lastOrca.comment, /安装并启动 Orca CLI/);
    assert.ok(orca.renames.at(-1).includes('[环境未就绪]'));
    assert.ok(orca.openedFiles.some((f) => f.filePath === '.ai/e2e-report.md' && f.options?.focus === false));
    assert.equal(bellCount, 0, 'native needs-input report replaces the terminal-bell fallback');
    const pausedReport = orca.agentReports.at(-1);
    assert.equal(pausedReport?.state, 'needs_input');
    assert.match(pausedReport?.question || '', /安装并启动 Orca CLI/);
    assert.match(pausedReport?.question || '', /super-orch --resume/);
    assert.equal(orca.reposts.at(-1)?.state, 'needs_input');
    assert.equal(orca.reposts.at(-1)?.expectedStatus, 'needs_human');

    probeOk = true;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(orca.agentReports.at(-1)?.state, 'done');
    assert.equal(liveCalled, 1);
    assert.equal(state.liveVerifyStatus, 'passed');
    assert.equal(state.liveVerifyNeedsHuman, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 ENV_BLOCKED QR login persists cases, notifies, and --resume prioritizes pending cases', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeLivePlan({
        cases: [
          '- **E2E-1**: Existing smoke flow',
          '  - Steps: open home',
          '  - Assert: home renders',
          '- **E2E-2**: Login gated flow',
          '  - Steps: open account tab',
          '  - Assert: account page renders after login',
        ],
      }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    orca.reportAgentStatus = async () => ({ ok: false, reason: 'offline' });
    const logger = createLogger(dir, { silent: true });
    let bellCount = 0;
    logger.bell = () => {
      bellCount += 1;
    };
    let liveIndex = 0;
    let secondPrompt = '';
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async (opts) => {
        liveIndex += 1;
        if (liveIndex === 1) {
          const obj = liveResult({
            status: 'ENV_BLOCKED',
            passed_count: 1,
            blocked_count: 1,
            passed_cases: ['E2E-1'],
            pending_cases: ['E2E-2'],
            blocked_reason: 'QR login required',
            human_action: '请扫码登录测试账号',
          });
          writeLiveReport(dir, obj, { topText: 'Human Action: 请扫码登录测试账号' });
          return { sessionId: 'ses_live_1', text: makeLiveReply(obj), durationSec: 2, usage: { total_tokens: 40 } };
        }
        secondPrompt = opts.prompt;
        assert.equal(opts.sessionId, null);
        const obj = liveResult({
          passed_count: 2,
          passed_cases: ['E2E-1', 'E2E-2'],
          pending_cases: [],
          drivers_used: ['orca-browser'],
        });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_live_2', text: makeLiveReply(obj), durationSec: 2, usage: { total_tokens: 50 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'qr-login' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_env_blocked/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_env_blocked');
    assert.equal(paused.liveVerifyNeedsHuman.tag, '等待登录');
    assert.deepEqual(paused.liveVerifyProgress.passedCases, ['E2E-1']);
    assert.deepEqual(paused.liveVerifyProgress.pendingCases, ['E2E-2']);
    assert.equal(paused.liveVerifyProgress.attempts, 1);
    assert.ok(!paused.completedSteps.includes('live_verify'));
    assert.equal(paused.steps.live_verify.lastStatus, 'ENV_BLOCKED');
    assert.equal(orca.calls.at(-1).unread, true);
    assert.equal(
      orca.calls.at(-1).comment,
      '🙋 [等待登录] 请扫码登录测试账号 · 完成后运行 super-orch --resume',
    );
    assert.ok(orca.openedFiles.some((f) => f.filePath === '.ai/e2e-report.md' && f.options?.focus === false));
    assert.equal(bellCount, 1);
    const reportBefore = fs.readFileSync(path.join(dir, '.ai', 'e2e-report.md'), 'utf8');
    assert.match(reportBefore, /^Human Action: 请扫码登录测试账号/);

    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveIndex, 2);
    assert.match(secondPrompt, /E2E-1/);
    assert.match(secondPrompt, /E2E-2/);
    assert.match(secondPrompt, /ENV_BLOCKED/);
    assert.match(secondPrompt, /prioritize continuing from pending\/blocked cases/i);
    assert.equal(state.liveVerifyProgress.attempts, 2);
    assert.deepEqual(state.liveVerifyProgress.passedCases, ['E2E-1', 'E2E-2']);
    assert.deepEqual(state.liveVerifyProgress.pendingCases, []);
    assert.equal(state.liveVerifyStatus, 'passed');
    assert.equal(state.liveVerifyMetrics.passedCaseCount, 2);
    assert.ok(state.completedSteps.includes('live_verify'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: deskdive default gated pauses before attempt, resumes once, and releases lock', async () => {
  const dir = makeTempGitRepo();
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-desk-lock-'));
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan({ drivers: 'deskdive', gate: '' }), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const prompts = [];
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      lockDir,
      onLiveVerify: async (opts) => {
        prompts.push(opts.prompt);
        const obj = liveResult({ drivers_used: ['deskdive'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_desk', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'desk-gate' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_gate/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_gate');
    assert.equal(paused.liveVerifyNeedsHuman.tag, '切DeskDive');
    assert.match(orca.calls.at(-1).comment, /^🙋 \[切DeskDive\] 自绘界面需接管鼠标，请释放鼠标后运行 super-orch --resume$/);
    assert.equal(orca.calls.at(-1).unread, true);
    assert.equal(paused.liveVerifyProgress.attempts, 0);
    assert.equal(paused.calls.filter((c) => c.step === 'live_verify').length, 0);
    assert.equal(prompts.length, 0);
    assert.equal(fs.existsSync(path.join(lockDir, 'desktop.lock')), false);

    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /DeskDive fallback mode is approved\/active/);
    assert.equal(state.liveVerifyProgress.attempts, 1);
    assert.equal(state.liveVerifyGateApproved, false);
    assert.equal(fs.existsSync(path.join(lockDir, 'desktop.lock')), false);
  } finally {
    releaseAllActiveResourceLocks();
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: orca-computer treeText degradation requests DeskDive fallback, pauses gate, resumes in DeskDive mode', async () => {
  const dir = makeTempGitRepo();
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-fallback-lock-'));
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeLivePlan({
        drivers: 'orca-computer',
        fallback: 'deskdive',
        gate: 'auto',
        targetLines: ['app: com.demo.app'],
      }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const probeDrivers = [];
    const livePrompts = [];
    let liveIndex = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      lockDir,
      probeLiveEnv: ({ planInfo }) => {
        probeDrivers.push([...planInfo.drivers]);
        return { ok: true, blockedReason: null, humanAction: null, details: {} };
      },
      onLiveVerify: async (opts) => {
        liveIndex += 1;
        livePrompts.push(opts.prompt);
        if (liveIndex === 1) {
          const obj = liveResult({
            status: 'ENV_BLOCKED',
            passed_count: 0,
            blocked_count: 1,
            passed_cases: [],
            pending_cases: ['E2E-1'],
            fallback_requested: true,
            blocked_reason: 'treeText empty or single outer frame only',
            human_action: null,
          });
          writeLiveReport(dir, obj);
          return { sessionId: 'ses_fallback_1', text: makeLiveReply(obj), durationSec: 2, usage: { total_tokens: 30 } };
        }
        assert.match(opts.prompt, /DeskDive fallback mode is approved\/active/);
        const obj = liveResult({ drivers_used: ['deskdive'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_fallback_2', text: makeLiveReply(obj), durationSec: 2, usage: { total_tokens: 30 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'tree-fallback' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_gate/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_gate');
    assert.equal(paused.liveVerifyNeedsHuman.tag, '切DeskDive');
    assert.equal(paused.liveVerifyProgress.fallbackToDeskdive, true);
    assert.equal(paused.liveVerifyProgress.attempts, 1);
    assert.equal(paused.liveVerifyProgress.fixRoundsRun, 0);
    assert.match(orca.calls.at(-1).comment, /^🙋 \[切DeskDive\] 自绘界面需接管鼠标/);
    assert.deepEqual(probeDrivers[0], ['orca-computer']);
    assert.ok(probeDrivers.some((d) => d.includes('deskdive') && !d.includes('orca-computer')));
    assert.equal(fs.existsSync(path.join(lockDir, 'app-com.demo.app.lock')), false);

    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveIndex, 2);
    assert.match(livePrompts[1], /E2E-1/);
    assert.equal(state.liveVerifyProgress.fallbackToDeskdive, true);
    assert.ok(state.liveVerifyProgress.driversUsed.includes('deskdive'));
    assert.equal(fs.existsSync(path.join(lockDir, 'desktop.lock')), false);
    assert.ok(!state.completedSteps.includes('live_verify') === false);
  } finally {
    releaseAllActiveResourceLocks();
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 FAIL -> live_fix (no replan) -> static verify -> PASS -> audit_post_live APPROVE', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const planText = makeLivePlan();
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), planText, 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    let secondPrompt = '';
    let auditDiff = '';
    let auditPrompt = '';
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async (opts) => {
        liveIndex += 1;
        assert.equal(opts.sessionId, null);
        if (liveIndex === 1) {
          const obj = liveResult({
            status: 'FAIL',
            passed_count: 0,
            failed_count: 1,
            passed_cases: [],
            failed_cases: ['E2E-1'],
            summary: 'button not visible',
          });
          writeLiveReport(dir, obj);
          return { sessionId: 'ses_lv1', text: makeLiveReply(obj), durationSec: 2, usage: { total_tokens: 100 } };
        }
        secondPrompt = opts.prompt;
        const obj = liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv2', text: makeLiveReply(obj), durationSec: 2, usage: { total_tokens: 100 } };
      },
      onLiveFix: async (opts) => {
        assert.equal(opts.sessionId, null);
        assert.match(opts.prompt, /live_fix/);
        fs.appendFileSync(path.join(dir, 'app.js'), '// live fix\n', 'utf8');
        fs.writeFileSync(
          path.join(dir, '.ai', 'live-fix-response.md'),
          '# Live Fix Response\n- Fixed E2E-1 in app.js\n',
          'utf8',
        );
        return { sessionId: 'ses_lf1', text: 'fixed real bug', durationSec: 2, usage: { total_tokens: 80 } };
      },
      onAuditPostLive: async (opts) => {
        auditPrompt = opts.prompt;
        auditDiff = fs.readFileSync(path.join(dir, '.ai', 'review-post-live.diff'), 'utf8');
        fs.writeFileSync(path.join(dir, '.ai', 'review-post-live.md'), '# Post-Live Audit\n\n## Verdict\nAPPROVE\n', 'utf8');
        return makeApproveAgyResult();
      },
    });
    const config = resolveConfig(dir, { slug: 'live-fix-audit' });
    assert.equal(config.maxAuditRounds, 3);
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(state.replanCount, 0);
    assert.equal(state.replans.length, 0);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 1);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 1);
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, true);
    assert.ok(state.checkpoints.cp3);
    assert.equal(state.checkpoints.cp4, null);
    assert.equal(state.liveVerifyProgress.preLiveCp, state.checkpoints.cp3);
    assert.ok(state.checkpoints.cp5);
    assert.notEqual(state.checkpoints.cp5, state.liveVerifyProgress.preLiveCp);
    assert.match(secondPrompt, /previously failed cases: E2E-1/i);
    assert.match(auditPrompt, /review-post-live\.diff/);
    assert.match(auditDiff, /\+.*live fix/);
    assert.match(auditDiff, /Live verify status: PASS/);
    assert.match(auditDiff, /\.ai\/e2e-report\.md/);
    assert.equal(state.steps.live_fix.changedFiles, true);
    assert.equal(state.steps.audit_post_live.verdict, 'APPROVE');
    assert.equal(state.steps.fix_post_live, undefined);
    assert.ok(state.completedSteps.includes('live_verify'));
    assert.ok(state.completedSteps.includes('audit_post_live'));
    assert.ok(state.completedSteps.includes('live_fix'));

    const stats = computeRunStats(state);
    assert.equal(stats.liveVerify.modelCallCount, 4); // 2 live_verify + 1 live_fix + 1 audit_post_live
    assert.ok(stats.liveVerify.verifyCallCount >= 1);
    assert.equal(state.liveVerifyMetrics.status, 'passed');
    assert.equal(state.liveVerifyMetrics.postLiveAuditRan, true);
    assert.equal(state.liveVerifyMetrics.postLiveAuditVerdict, 'APPROVE');
    assert.equal(state.liveVerifyMetrics.fixPostLiveRan, false);
    assert.equal(state.liveVerifyMetrics.attemptCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 FAIL exhausts maxLiveFixRounds -> needs_human E2E失败, resume resets round and force-retests', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let bellCount = 0;
    logger.bell = () => {
      bellCount += 1;
    };
    let alwaysFail = true;
    let fixRounds = 0;
    let resumePrompt = '';
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async (opts) => {
        if (!alwaysFail) resumePrompt = opts.prompt;
        const obj = alwaysFail
          ? liveResult({
              status: 'FAIL',
              passed_count: 0,
              failed_count: 1,
              passed_cases: [],
              failed_cases: ['E2E-1'],
              summary: 'still broken',
            })
          : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${Math.random()}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 30 } };
      },
      onLiveFix: async () => {
        fixRounds += 1;
        fs.appendFileSync(path.join(dir, 'app.js'), `// live fix ${fixRounds}\n`, 'utf8');
        return { sessionId: `ses_lf_${fixRounds}`, text: 'attempted fix', durationSec: 1, usage: { total_tokens: 20 } };
      },
      onAuditPostLive: async () => {
        fs.writeFileSync(path.join(dir, '.ai', 'review-post-live.md'), '# Post-Live Audit\n\n## Verdict\nAPPROVE\n', 'utf8');
        return makeApproveAgyResult();
      },
    });
    const config = resolveConfig(dir, { slug: 'live-exhaust', maxLiveFixRounds: 1 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_failed/,
    );
    assert.equal(fixRounds, 1);
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_failed');
    assert.equal(paused.liveVerifyNeedsHuman.tag, 'E2E失败');
    assert.match(orca.calls.at(-1).comment, /^🙋 \[E2E失败\] 达修复上限，请查看 \.ai\/e2e-report\.md/);
    assert.equal(orca.calls.at(-1).unread, true);
    assert.equal(bellCount, 0, 'native needs-input report replaces the terminal-bell fallback');
    assert.ok(orca.openedFiles.some((f) => f.filePath === '.ai/e2e-report.md' && f.options?.focus === false));
    assert.equal(paused.liveVerifyProgress.fixRoundsRun, 1);
    assert.equal(paused.liveVerifyProgress.totalFixRoundsRun, 1);
    assert.deepEqual(paused.liveVerifyProgress.failedCases, ['E2E-1']);
    assert.ok(!paused.completedSteps.includes('live_verify'));
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'e2e-report.md')));
    assert.equal(paused.errorHistory.at(-1).status, 'needs_human');

    alwaysFail = false;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.match(resumePrompt, /previously failed cases: E2E-1/i);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 1);
    assert.deepEqual(state.liveVerifyProgress.passedCases, ['E2E-1']);
    assert.ok(state.completedSteps.includes('live_verify'));
    assert.equal(state.steps.audit_post_live.verdict, 'APPROVE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 live_fix blocker -> lightweight live_triage PATCH_TEST_CASES updates cases file only with zero code/fix-round consumption', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeLivePlan({
        body: [
          '- **Test Cases File**: `.ai/live-verify-cases.md`',
          '- **Drivers**: orca-browser',
          '- **Fallback**: none',
          '- **Gate**: auto',
          '- **Affected Surfaces**: web',
          '- **Surface Exemptions**: none',
          '- **Test Data Scope & Forbidden Actions**: use local mock data only; never touch production accounts',
        ].join('\n'),
      }),
      'utf8',
    );
    const casesPath = path.join(dir, '.ai', 'live-verify-cases.md');
    fs.writeFileSync(
      casesPath,
      [
        '# Live Verification Cases',
        '## Required Human Inputs',
        '- env: E2E_BASE_URL (optional, plain) — target local URL',
        '## Test Cases',
        '- **E2E-1**: Verify core flow renders and succeeds',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page and submit valid input',
        '  - Assert: success state is visible',
        '  - Teardown: remove temporary test data and restore initial state',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    let triagePrompt = '';
    let triageResult = null;
    let appBeforeTriage = '';
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveIndex += 1;
        if (liveIndex === 1) appBeforeTriage = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
                summary: 'assertion text mismatch',
              })
            : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 30 } };
      },
      onLiveFix: async () => {
        fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'Test case expects wrong copy.\n', 'utf8');
        return { sessionId: 'ses_lf_blk', text: 'Not a code bug\nNEED_REPLAN', durationSec: 1, usage: { total_tokens: 20 } };
      },
      onTriage: async (opts) => {
        triagePrompt = opts.prompt;
        const planPath = path.join(dir, '.ai', 'plan.md');
        let currentPlan = fs.readFileSync(planPath, 'utf8');
        currentPlan = currentPlan
          .replace('- **Drivers**: orca-browser', '- **Drivers**: orca-browser, adb')
          .replace('1. Update app.js with clean helper implementation and tests.', '1. HACKED locked step.');
        if (/## Replan Log/.test(currentPlan)) {
          currentPlan = currentPlan.replace(/## Replan Log\n?/, '## Replan Log\n- PATCH_TEST_CASES updated live assertion\n');
        } else {
          currentPlan = `${currentPlan}\n## Replan Log\n- PATCH_TEST_CASES updated live assertion\n`;
        }
        fs.writeFileSync(planPath, currentPlan, 'utf8');
        const currentCases = fs
          .readFileSync(casesPath, 'utf8')
          .replace('- Assert: success state is visible', '- Assert: success toast is visible');
        fs.writeFileSync(casesPath, currentCases, 'utf8');
        triageResult = { decision: 'PATCH_TEST_CASES', root_cause: 'wrong expected copy', scope_changed: true, handoff_note: 'update assertion' };
        return {
          text: 'patched test cases',
          structuredOutput: triageResult,
          conversationId: 'c_triage',
          durationSec: 2,
          usage: { total_tokens: 40 },
        };
      },
    });
    const config = resolveConfig(dir, { slug: 'triage-cases' });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveIndex, 2);
    assert.match(triagePrompt, /PATCH_TEST_CASES/);
    assert.equal(state.liveVerifyProgress.triageCount, 1);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, false);
    assert.equal(state.replanCount, 0);
    assert.equal(state.steps.live_triage.decision, 'PATCH_TEST_CASES');
    assert.equal(state.steps.live_fix, undefined);
    assert.equal(state.calls.filter((c) => c.step === 'live_triage').length, 1);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'blocker.md')), false);
    const planAfter = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    assert.match(planAfter, /- \*\*Drivers\*\*: orca-browser\n/);
    assert.ok(!planAfter.includes('orca-browser, adb'));
    assert.match(planAfter, /PATCH_TEST_CASES updated live assertion/);
    assert.match(planAfter, /1\. Update app\.js with clean helper implementation and tests\./);
    assert.ok(!planAfter.includes('HACKED'));
    const casesAfter = fs.readFileSync(casesPath, 'utf8');
    assert.match(casesAfter, /success toast is visible/);
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), appBeforeTriage);
    assert.equal(state.liveVerifyStatus, 'passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 live_fix blocker -> live_triage PATCH_CODE_GUIDANCE runs fresh localized fix then audit_post_live', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    let guidancePrompt = '';
    let handoffSeenAtGuidance = '';
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
                summary: 'needs localized guidance',
              })
            : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 30 } };
      },
      onLiveFix: async (opts) => {
        if (opts.prompt.includes('Neo\'s lightweight live-triage guidance')) {
          guidancePrompt = opts.prompt;
          handoffSeenAtGuidance = fs.readFileSync(path.join(dir, '.ai', 'replan-handoff.md'), 'utf8');
          fs.appendFileSync(path.join(dir, 'app.js'), '// guided localized fix\n', 'utf8');
          fs.writeFileSync(path.join(dir, '.ai', 'live-fix-response.md'), '- guided fix applied\n', 'utf8');
          return { sessionId: 'ses_guid', text: 'guided fix done', durationSec: 1, usage: { total_tokens: 25 } };
        }
        fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'Needs localized guidance.\n', 'utf8');
        return { sessionId: 'ses_lf_blk', text: 'NEED_REPLAN', durationSec: 1, usage: { total_tokens: 20 } };
      },
      onTriage: async () => {
        fs.writeFileSync(
          path.join(dir, '.ai', 'replan-handoff.md'),
          '# Live Triage Guidance\n\nApply localized guard in app.js.\n',
          'utf8',
        );
        return {
          text: 'guidance',
          structuredOutput: {
            decision: 'PATCH_CODE_GUIDANCE',
            root_cause: 'localized missing guard',
            scope_changed: false,
            handoff_note: 'Guard in app.js',
          },
          conversationId: 'c_triage',
          durationSec: 1,
          usage: { total_tokens: 25 },
        };
      },
      onAuditPostLive: async () => {
        assert.match(fs.readFileSync(path.join(dir, '.ai', 'review-post-live.diff'), 'utf8'), /guided localized fix/);
        fs.writeFileSync(path.join(dir, '.ai', 'review-post-live.md'), '# Post-Live Audit\n\n## Verdict\nAPPROVE\n', 'utf8');
        return makeApproveAgyResult();
      },
    });
    const config = resolveConfig(dir, { slug: 'triage-guidance' });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveIndex, 2);
    assert.match(guidancePrompt, /replan-handoff\.md/);
    assert.match(handoffSeenAtGuidance, /Apply localized guard/);
    assert.equal(state.liveVerifyProgress.triageCount, 1);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 1);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 1);
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, true);
    assert.equal(state.steps.live_triage.decision, 'PATCH_CODE_GUIDANCE');
    assert.equal(state.steps.audit_post_live.verdict, 'APPROVE');
    assert.equal(state.replanCount, 0);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'blocker.md')), false);
    assert.match(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), /guided localized fix/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 live_triage ABORT_TO_HUMAN pauses needs_human preserving blocker/handoff and resumes', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let failRemaining = 2;
    let fixCalls = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj =
          failRemaining > 0
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
                summary: 'architecture mismatch',
              })
            : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        if (failRemaining > 0) failRemaining -= 1;
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
      onLiveFix: async () => {
        fixCalls += 1;
        if (fixCalls === 1) {
          fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'Requires architecture rewrite.\n', 'utf8');
          return { sessionId: 'ses_lf', text: 'NEED_REPLAN', durationSec: 1, usage: { total_tokens: 20 } };
        }
        return { sessionId: 'ses_lf2', text: 'fixed after human decision', durationSec: 1, usage: { total_tokens: 20 } };
      },
      onTriage: async () => ({
        text: 'abort',
        structuredOutput: {
          decision: 'ABORT_TO_HUMAN',
          root_cause: 'Requires large architecture rewrite',
          scope_changed: true,
          handoff_note: 'Human decision required before rewriting architecture',
        },
        conversationId: 'c_triage',
        durationSec: 1,
        usage: { total_tokens: 20 },
      }),
    });
    const config = resolveConfig(dir, { slug: 'triage-abort' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_triage_abort/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_triage_abort');
    assert.equal(paused.liveVerifyProgress.triageCount, 1);
    assert.equal(paused.replanCount, 0);
    assert.ok(!paused.completedSteps.includes('live_verify'));
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'blocker.md'), 'utf8'), 'Requires architecture rewrite.\n');
    assert.match(fs.readFileSync(path.join(dir, '.ai', 'replan-handoff.md'), 'utf8'), /Human decision required/);
    assert.equal(paused.liveVerifyProgress.fixRoundsRun, 0);
    assert.equal(paused.liveVerifyProgress.totalFixRoundsRun, 0);

    failRemaining = 1;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(state.liveVerifyNeedsHuman, null);
    assert.equal(fixCalls, 2, 'stale blocker.md must be cleared on resume so live_fix can run normally');
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'blocker.md')), false);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 1);
    assert.ok(state.completedSteps.includes('live_verify'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 audit_post_live RE_REVIEW -> fix_post_live cp6 -> final_verify PASS', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    const livePrompts = [];
    let auditIndex = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async (opts) => {
        liveIndex += 1;
        livePrompts.push(opts.prompt);
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
              })
            : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 30 } };
      },
      onLiveFix: async () => {
        fs.appendFileSync(path.join(dir, 'app.js'), '// live fix\n', 'utf8');
        return { sessionId: 'ses_lf', text: 'fixed', durationSec: 1, usage: { total_tokens: 20 } };
      },
      onAuditPostLive: async () => {
        auditIndex += 1;
        fs.writeFileSync(
          path.join(dir, '.ai', 'review-post-live.md'),
          '# Post-Live Audit\n\n## Blocking Issues\n- B1 [blocking] `app.js:1` missing post-live guard\n',
          'utf8',
        );
        return {
          text: 'needs fix',
          structuredOutput: {
            verdict: 'RE_REVIEW',
            blocking_count: 1,
            action_items_count: 1,
            needs_human: false,
            summary: 'missing guard',
            key_issues: ['B1 app.js:1'],
          },
          conversationId: 'c_post_audit',
          durationSec: 1,
          usage: { total_tokens: 30 },
        };
      },
      onFixPostLive: async (opts) => {
        assert.equal(opts.sessionId, null);
        assert.match(opts.prompt, /review-post-live\.md/);
        fs.appendFileSync(path.join(dir, 'app.js'), '// post live fix\n', 'utf8');
        fs.writeFileSync(
          path.join(dir, '.ai', 'fix-post-live-response.md'),
          '- [fixed] B1 — added post-live guard\n',
          'utf8',
        );
        return { sessionId: 'ses_fpl', text: 'post live fixed', durationSec: 1, usage: { total_tokens: 25 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'post-live-fix' });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveIndex, 3);
    assert.equal(auditIndex, 1);
    assert.match(livePrompts[2], /final confirmation after post-live fixes/i);
    assert.equal(state.liveVerifyProgress.attempts, 3);
    assert.equal(state.steps.audit_post_live.verdict, 'RE_REVIEW');
    assert.equal(state.steps.fix_post_live.verdict, undefined);
    assert.ok(state.checkpoints.cp6);
    assert.equal(state.steps.fix_post_live.checkpoint, state.checkpoints.cp6);
    assert.equal(state.calls.filter((c) => c.step === 'live_verify').length, 3);
    assert.equal(state.calls.filter((c) => c.step === 'fix_post_live' && c.kind === 'model').length, 1);
    assert.ok(state.calls.filter((c) => c.step === 'fix_post_live' && c.kind === 'verify').length >= 1);
    assert.ok(state.completedSteps.includes('audit_post_live'));
    assert.ok(state.completedSteps.includes('fix_post_live'));
    assert.ok(state.completedSteps.includes('live_verify'));
    assert.equal(state.liveVerifyMetrics.fixPostLiveRan, true);
    assert.equal(state.liveVerifyMetrics.finalVerifyPassed, true);
    assert.equal(state.liveVerifyMetrics.postLiveAuditVerdict, 'RE_REVIEW');
    assert.match(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), /post live fix/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 strict-audit post-live gate pauses and --resume re-opens audit_post_live capturing human edits', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    let auditIndex = 0;
    let sawHumanEditInDiff = false;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
              })
            : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 30 } };
      },
      onLiveFix: async () => {
        fs.appendFileSync(path.join(dir, 'app.js'), '// live fix\n', 'utf8');
        return { sessionId: 'ses_lf', text: 'fixed', durationSec: 1, usage: { total_tokens: 20 } };
      },
      onAuditPostLive: async () => {
        auditIndex += 1;
        if (auditIndex === 1) {
          fs.writeFileSync(
            path.join(dir, '.ai', 'review-post-live.md'),
            '# Post-Live Audit\n\n## Blocking Issues\n- B1 [blocking] `app.js:1` missing guard\n',
            'utf8',
          );
          return {
            text: 'needs fix',
            structuredOutput: {
              verdict: 'RE_REVIEW',
              blocking_count: 1,
              action_items_count: 1,
              needs_human: false,
              summary: 'missing guard',
              key_issues: ['B1 app.js:1'],
            },
            conversationId: 'c_post_audit_1',
            durationSec: 1,
            usage: { total_tokens: 30 },
          };
        }
        const diff = fs.readFileSync(path.join(dir, '.ai', 'review-post-live.diff'), 'utf8');
        sawHumanEditInDiff = diff.includes('human edit after post_live pause');
        fs.writeFileSync(path.join(dir, '.ai', 'review-post-live.md'), '# Post-Live Audit\n\n## Verdict\nAPPROVE\n', 'utf8');
        return makeApproveAgyResult({ summary: 'human fix verified' });
      },
      onFixPostLive: async () => {
        fs.appendFileSync(path.join(dir, 'app.js'), '// post live fix\n', 'utf8');
        return { sessionId: 'ses_fpl', text: 'post live fixed', durationSec: 1, usage: { total_tokens: 25 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'strict-post-live', strictAudit: true });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /post_live_strict_audit_gate/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'post_live_strict_audit_gate');
    assert.ok(paused.completedSteps.includes('audit_post_live'));
    assert.ok(paused.completedSteps.includes('fix_post_live'));
    assert.ok(!paused.completedSteps.includes('live_verify'));
    assert.equal(auditIndex, 1);

    fs.appendFileSync(path.join(dir, 'app.js'), '// human edit after post_live pause\n', 'utf8');
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(auditIndex, 2);
    assert.equal(sawHumanEditInDiff, true);
    assert.equal(state.steps.audit_post_live.verdict, 'APPROVE');
    assert.equal(state.liveVerifyNeedsHuman, null);
    assert.ok(state.completedSteps.includes('audit_post_live'));
    assert.ok(!state.completedSteps.includes('fix_post_live'));
    assert.ok(state.completedSteps.includes('live_verify'));
    assert.equal(state.liveVerifyStatus, 'passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 resource lock busy pauses as needs_human and resumes after lock release', async () => {
  const dir = makeTempGitRepo();
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-busy-lock-'));
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeLivePlan({ drivers: 'deskdive', gate: 'auto' }),
      'utf8',
    );
    const lockPath = path.join(lockDir, 'desktop.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, key: 'desktop.lock' }), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveCalls = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      lockDir,
      lockWaitMs: 20,
      lockPollMs: 5,
      onLiveVerify: async () => {
        liveCalls += 1;
        const obj = liveResult({ drivers_used: ['deskdive'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'busy-lock' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_lock_busy/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_lock_busy');
    assert.equal(paused.liveVerifyNeedsHuman.busyKey, 'desktop.lock');
    assert.equal(liveCalls, 0);
    assert.equal(paused.liveVerifyProgress.attempts, 0);
    assert.ok(fs.existsSync(lockPath), 'external live lock must not be deleted');
    assert.match(orca.calls.at(-1).comment, /资源锁 desktop\.lock/);

    fs.unlinkSync(lockPath);
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveCalls, 1);
    assert.equal(state.liveVerifyProgress.attempts, 1);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    releaseAllActiveResourceLocks();
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 live_verify source guard fails fast and restores protected .ai files', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const planText = makeLivePlan();
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), planText, 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let tamperMode = 'source';
    let planBeforeLiveVerify = '';
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        if (!planBeforeLiveVerify) {
          planBeforeLiveVerify = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
        }
        if (tamperMode === 'source') fs.appendFileSync(path.join(dir, 'app.js'), '// illegal live edit\n', 'utf8');
        fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), `${planBeforeLiveVerify}\nHACKED\n`, 'utf8');
        const obj = liveResult();
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_bad', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 10 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'live-guard' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /modified business source files during live_verify/,
    );
    const failed = loadState(dir);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reviewMetrics.sourceGuardTriggered, 1);
    assert.ok(failed.reviewMetrics.protectedAiRestoredCount >= 1);
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8'), planBeforeLiveVerify);
    assert.ok(!failed.completedSteps.includes('live_verify'));

    // Restore clean repo state and verify Neo live_triage source edits also fail fast.
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
    const git2 = createGitGuard();
    const dir2 = makeTempGitRepo();
    try {
      fs.mkdirSync(path.join(dir2, '.ai'), { recursive: true });
      fs.writeFileSync(path.join(dir2, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
      const orca2 = makeFakeOrca();
      const logger2 = createLogger(dir2, { silent: true });
      let liveIndex = 0;
      const { deps: deps2 } = makeLiveDeps({
        dir: dir2,
        git: git2,
        orca: orca2,
        logger: logger2,
        onLiveVerify: async () => {
          liveIndex += 1;
          const obj =
            liveIndex === 1
              ? liveResult({
                  status: 'FAIL',
                  passed_count: 0,
                  failed_count: 1,
                  passed_cases: [],
                  failed_cases: ['E2E-1'],
                })
              : liveResult({ passed_count: 1, passed_cases: ['E2E-1'] });
          writeLiveReport(dir2, obj);
          return { sessionId: 'ses_lv', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 10 } };
        },
        onLiveFix: async () => {
          fs.writeFileSync(path.join(dir2, '.ai', 'blocker.md'), 'wrong test case\n', 'utf8');
          return { sessionId: 'ses_lf', text: 'NEED_REPLAN', durationSec: 1, usage: { total_tokens: 10 } };
        },
        onTriage: async () => {
          fs.appendFileSync(path.join(dir2, 'app.js'), '// illegal neo edit\n', 'utf8');
          fs.appendFileSync(path.join(dir2, '.ai', 'plan.md'), '\nHACKED_NEO\n', 'utf8');
          return {
            text: 'patched',
            structuredOutput: {
              decision: 'PATCH_TEST_CASES',
              root_cause: 'wrong test',
              scope_changed: false,
              handoff_note: 'fix test',
            },
            conversationId: 'c_t',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        },
      });
      const config2 = resolveConfig(dir2, { slug: 'triage-guard' });
      await assert.rejects(
        () => runPipeline({ cwd: dir2, config: config2, mode: 'from-plan', deps: deps2 }),
        /modified business source files during live_triage_r1/,
      );
      const failed2 = loadState(dir2);
      assert.equal(failed2.status, 'failed');
      assert.equal(failed2.reviewMetrics.sourceGuardTriggered, 1);
      assert.ok(!fs.readFileSync(path.join(dir2, '.ai', 'plan.md'), 'utf8').includes('HACKED_NEO'));
      assert.equal(failed2.replanCount, 0);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: old state.json resume migrates Stage 7 fields and completes', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let probeOk = false;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      probeLiveEnv: () =>
        probeOk
          ? { ok: true, blockedReason: null, humanAction: null, details: {} }
          : {
              ok: false,
              blockedReason: 'orca_cli_unavailable',
              humanAction: '安装 Orca CLI 后运行 super-orch --resume',
              details: {},
            },
      onLiveVerify: async () => {
        const obj = liveResult();
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_migrated', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 15 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'legacy-state' });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_env_blocked/,
    );
    const statePath = path.join(dir, '.ai', 'state.json');
    const legacy = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    delete legacy.liveVerifyStatus;
    delete legacy.liveVerifyNeedsHuman;
    delete legacy.liveVerifyGateApproved;
    delete legacy.liveVerifyProgress;
    delete legacy.liveVerifyMetrics;
    delete legacy.checkpoints.cp5;
    delete legacy.checkpoints.cp6;
    delete legacy.sessions.coderLiveVerify;
    delete legacy.sessions.coderLiveFix;
    delete legacy.sessions.coderFixPostLive;
    legacy.status = 'paused';
    legacy.error = { step: 'live_verify', message: 'legacy pause', at: new Date().toISOString() };
    fs.writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');

    probeOk = true;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
    assert.equal(state.liveVerifyStatus, 'passed');
    assert.ok(Object.prototype.hasOwnProperty.call(state.checkpoints, 'cp5'));
    assert.ok(Object.prototype.hasOwnProperty.call(state.checkpoints, 'cp6'));
    assert.ok(Object.prototype.hasOwnProperty.call(state.sessions, 'coderLiveVerify'));
    assert.ok(Object.prototype.hasOwnProperty.call(state.sessions, 'coderLiveFix'));
    assert.ok(Object.prototype.hasOwnProperty.call(state.sessions, 'coderFixPostLive'));
    assert.equal(state.liveVerifyProgress.phase, 'done');
    assert.equal(state.liveVerifyMetrics.status, 'passed');
    assert.ok(state.completedSteps.includes('live_verify'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stats/archive: Stage 7 stats subtotal, metrics, historical dashboard, archive exclusion and stale cleanup', () => {
  const dir = makeTempGitRepo();
  try {
    const lvState = {
      status: 'completed',
      startedAt: '2026-12-20T01:00:00.000Z',
      finishedAt: '2026-12-20T01:10:00.000Z',
      config: { neoModel: 'gemini-4-neon-high', coderModel: 'opencode-go/deepseek-v4.1-flash' },
      liveVerifyStatus: 'passed',
      liveVerifyProgress: {
        phase: 'done',
        attempts: 2,
        passedCases: ['E2E-1'],
        pendingCases: [],
        failedCases: [],
        fixRoundsRun: 1,
        totalFixRoundsRun: 1,
        triageCount: 1,
        liveFixMadeChanges: true,
        fallbackToDeskdive: false,
        lastStatus: 'PASS',
        driversUsed: ['orca-browser'],
      },
      steps: {
        audit_post_live: { verdict: 'APPROVE', blockingCount: 0, actionItemsCount: 0 },
        fix_post_live: { runner: 'opencode', verifyRetries: 0 },
      },
      calls: [
        {
          step: 'live_verify',
          stage: 'live_verify_r1',
          runner: 'opencode',
          model: 'opencode-go/deepseek-v4.1-flash',
          kind: 'model',
          durationSec: 10,
          usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50 },
        },
        {
          step: 'live_verify',
          stage: 'live_verify_r2',
          runner: 'opencode',
          model: 'opencode-go/deepseek-v4.1-flash',
          kind: 'model',
          durationSec: 12,
          usage: { input_tokens: 120, output_tokens: 30, thinking_tokens: 6, cache_read_tokens: 60 },
        },
        {
          step: 'live_fix',
          stage: 'live_fix_r1',
          runner: 'opencode',
          model: 'opencode-go/deepseek-v4.1-flash',
          kind: 'model',
          durationSec: 8,
          usage: { input_tokens: 80, output_tokens: 10, thinking_tokens: 2, cache_read_tokens: 20 },
        },
        {
          step: 'live_fix',
          stage: 'live_fix_r1_verify',
          runner: 'verify',
          model: 'local-verify',
          kind: 'verify',
          durationSec: 4,
          usage: null,
        },
        {
          step: 'live_triage',
          stage: 'live_triage_r1',
          runner: 'agy',
          model: 'gemini-4-neon-high',
          kind: 'model',
          durationSec: 3,
          usage: { input_tokens: 50, output_tokens: 10, thinking_tokens: 4, cache_read_tokens: 10 },
        },
        {
          step: 'audit_post_live',
          stage: 'audit_post_live',
          runner: 'agy',
          model: 'gemini-4-neon-high',
          kind: 'model',
          durationSec: 6,
          usage: { input_tokens: 60, output_tokens: 12, thinking_tokens: 3, cache_read_tokens: 15 },
        },
        {
          step: 'fix_post_live',
          stage: 'fix_post_live',
          runner: 'opencode',
          model: 'opencode-go/deepseek-v4.1-flash',
          kind: 'model',
          durationSec: 5,
          usage: { input_tokens: 40, output_tokens: 8, thinking_tokens: 1, cache_read_tokens: 5 },
        },
        {
          step: 'fix_post_live',
          stage: 'fix_post_live_verify',
          runner: 'verify',
          model: 'local-verify',
          kind: 'verify',
          durationSec: 3,
          usage: null,
        },
      ],
    };
    const stats = computeRunStats(lvState);
    assert.equal(stats.liveVerify.callCount, 8);
    assert.equal(stats.liveVerify.modelCallCount, 6);
    assert.equal(stats.liveVerify.verifyCallCount, 2);
    assert.equal(stats.liveVerify.durationSec, 51);
    assert.equal(stats.liveVerify.usage.input_tokens, 450);
    assert.equal(stats.liveVerify.usage.cache_read_tokens, 160);
    assert.equal(stats.liveVerify.usage.output_tokens, 90);
    assert.equal(stats.liveVerify.usage.thinking_tokens, 21);
    const md = renderStatsMarkdown(stats);
    assert.match(md, /阶段 7 Live Verify 小计/);
    assert.match(md, /调用 8 次（模型 6 \/ 本地校验 2）/);

    const metrics = computeLiveVerifyMetrics(lvState);
    assert.equal(metrics.status, 'passed');
    assert.equal(metrics.callCount, 8);
    assert.equal(metrics.durationSec, 51);
    assert.equal(metrics.attemptCount, 2);
    assert.equal(metrics.passedCaseCount, 1);
    assert.equal(metrics.failedCaseCount, 0);
    assert.equal(metrics.passRate, 1);
    assert.equal(metrics.totalFixRoundsRun, 1);
    assert.equal(metrics.triageCount, 1);
    assert.equal(metrics.liveFixMadeChanges, true);
    assert.equal(metrics.postLiveAuditRan, true);
    assert.equal(metrics.postLiveAuditVerdict, 'APPROVE');
    assert.equal(metrics.fixPostLiveRan, true);
    assert.equal(metrics.finalVerifyPassed, true);
    assert.deepEqual(metrics.driversUsed, ['orca-browser']);
    assert.deepEqual(computeLiveVerifyMetrics(lvState), metrics);

    const archiveRoot = path.join(dir, '.ai', 'archive');
    const writeArchive = (name, state) => {
      const d = path.join(archiveRoot, name);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify(state), 'utf8');
    };
    writeArchive('20261220-0100-live', lvState); // liveVerifyMetrics missing -> derived on archive scan
    writeArchive('20261220-0200-live-stored', {
      ...lvState,
      liveVerifyMetrics: { ...metrics, totalFixRoundsRun: 2 },
    });
    writeArchive('20261220-0300-old', {
      status: 'completed',
      calls: [],
    });
    const hist = collectArchiveStats(dir);
    assert.equal(hist.runs.length, 3);
    assert.equal(hist.liveVerifySummary.measuredRuns, 2);
    assert.equal(hist.liveVerifySummary.executedRuns, 2);
    assert.equal(hist.liveVerifySummary.passedRuns, 2);
    assert.equal(hist.liveVerifySummary.totalFixRounds, 3);
    assert.equal(hist.runs[0].liveVerifyMetrics.status, 'passed');
    const historical = renderHistoricalStats(hist);
    assert.match(historical, /Live Verify 效能汇总 \(Live Verify Metrics\)/);
    assert.match(historical, /2\/2 \(100%\)/);

    // Archive new text artifacts but never raw screenshots, and clean stale artifacts including e2e-artifacts/.
    fs.mkdirSync(path.join(dir, '.ai', 'e2e-artifacts'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'e2e-artifacts', 'shot.png'), 'png', 'utf8');
    for (const name of [
      'e2e-report.md',
      'live-fix-response.md',
      'review-post-live.md',
      'fix-post-live-response.md',
      'review-post-live.diff',
    ]) {
      fs.writeFileSync(path.join(dir, '.ai', name), `# ${name}\n`, 'utf8');
    }
    const archived = archiveRunArtifacts(dir, { slug: 'archive-live', now: new Date(2026, 11, 20, 3, 0, 0) });
    for (const file of ['e2e-report.md', 'live-fix-response.md', 'review-post-live.md', 'fix-post-live-response.md']) {
      assert.ok(archived.copied.includes(file), `archive should include ${file}`);
    }
    assert.ok(!archived.copied.includes('review-post-live.diff'));
    assert.equal(fs.existsSync(path.join(dir, archived.relativeArchiveDir, 'e2e-artifacts')), false);
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'e2e-artifacts', 'shot.png')));

    cleanStaleRunArtifacts(dir);
    for (const name of [
      'e2e-report.md',
      'live-fix-response.md',
      'review-post-live.md',
      'fix-post-live-response.md',
      'review-post-live.diff',
    ]) {
      assert.equal(fs.existsSync(path.join(dir, '.ai', name)), false, `${name} should be cleaned`);
    }
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'e2e-artifacts')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeNewCasesFile(
  dir,
  {
    relPath = '.ai/live-verify-cases.md',
    inputs = [],
    cases = null,
  } = {},
) {
  const abs = path.resolve(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const caseLines =
    cases ||
    [
      '- **E2E-1**: Verify core flow renders and succeeds',
      '  - Surface: web',
      '  - Driver: orca-browser',
      '  - Steps: open page and submit valid input',
      '  - Assert: success state is visible',
      '  - Teardown: remove temporary test data and restore initial state',
    ];
  fs.writeFileSync(
    abs,
    [
      '# Live Verification Cases',
      '## Required Human Inputs',
      ...(inputs.length > 0 ? inputs : ['- env: OPTIONAL_BASE_URL (optional, plain) — optional local URL']),
      '## Test Cases',
      ...caseLines,
    ].join('\n') + '\n',
    'utf8',
  );
  return abs;
}

function makeNewLivePlan({
  casesFile = '.ai/live-verify-cases.md',
  drivers = 'orca-browser',
  affected = 'web',
  exemptions = 'none',
  targetLines = [],
  baseSuite = '',
  scope = '',
  lockedPlan = '1. Update app.js with clean helper implementation and tests.',
  openQuestions = '',
} = {}) {
  const lines = [
    `- **Test Cases File**: \`${casesFile}\``,
    `- **Drivers**: ${drivers}`,
    '- **Fallback**: none',
    '- **Gate**: auto',
    `- **Affected Surfaces**: ${affected}`,
    `- **Surface Exemptions**: ${exemptions}`,
    '- **Test Data Scope & Forbidden Actions**: use local mock data only; never touch production accounts',
    ...(baseSuite ? [`- **Base Suite**: ${baseSuite}`] : []),
    ...(targetLines.length > 0
      ? ['- **Target & Preconditions**:', ...targetLines.map((line) => `  - ${line}`)]
      : []),
  ];
  return [
    '# Plan',
    '## Goal',
    'New-format live verify fixture',
    ...(scope ? ['## Scope & Files', scope] : []),
    '## Verify Commands',
    '```sh',
    'node -e "process.exit(0)"',
    '```',
    '## Live Verification Plan',
    ...lines,
    '## Open Questions (Q&A)',
    openQuestions,
    '## Locked Plan',
    lockedPlan,
  ].join('\n');
}

test('config/live cases: liveCasesFile defaults/explicit snapshot and liveHumanWaitTimeoutMs validation', () => {
  const dir = makeTempGitRepo();
  try {
    const defaults = resolveConfig(dir);
    assert.equal(defaults.liveCasesFile, '.ai/live-verify-cases.md');
    assert.equal(defaults.liveCasesFileExplicit, false);
    assert.equal(defaults.liveHumanWaitTimeoutMs, 600_000);
    const savedDefault = pickSavedConfig(defaults);
    assert.equal(savedDefault.liveCasesFile, '.ai/live-verify-cases.md');
    assert.equal(savedDefault.liveCasesFileExplicit, false);
    assert.equal(savedDefault.liveHumanWaitTimeoutMs, 600_000);
    const restored = mergeResumeConfig(dir, savedDefault, {});
    assert.equal(restored.liveCasesFileExplicit, false);
    const cliOverride = mergeResumeConfig(dir, savedDefault, { liveCasesFile: 'docs/e2e/cases.md' });
    assert.equal(cliOverride.liveCasesFile, 'docs/e2e/cases.md');
    assert.equal(cliOverride.liveCasesFileExplicit, true);

    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'flow.json'),
      JSON.stringify({ liveCasesFile: 'docs/e2e/custom-cases.md', liveHumanWaitTimeoutMs: 0 }),
      'utf8',
    );
    const fromFlow = resolveConfig(dir);
    assert.equal(fromFlow.liveCasesFile, 'docs/e2e/custom-cases.md');
    assert.equal(fromFlow.liveCasesFileExplicit, true);
    assert.equal(fromFlow.liveHumanWaitTimeoutMs, 0);
    const cli = resolveConfig(dir, { liveCasesFile: 'cases/alt.md', liveHumanWaitTimeoutMs: 1234 });
    assert.equal(cli.liveCasesFile, 'cases/alt.md');
    assert.equal(cli.liveCasesFileExplicit, true);
    assert.equal(cli.liveHumanWaitTimeoutMs, 1234);
    assert.equal(resolveConfig(dir, { liveHumanWaitTimeoutMs: -1 }).liveHumanWaitTimeoutMs, 600_000);
    assert.equal(resolveConfig(dir, { liveHumanWaitTimeoutMs: 'nope' }).liveHumanWaitTimeoutMs, 600_000);
    const savedFromFlow = pickSavedConfig(fromFlow);
    const resumedFlow = mergeResumeConfig(dir, savedFromFlow, {});
    assert.equal(resumedFlow.liveCasesFile, 'docs/e2e/custom-cases.md');
    assert.equal(resumedFlow.liveCasesFileExplicit, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: resolveLiveCasesFile enforces repo-relative path safety, reserved paths, and conflict rules', () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, 'docs', 'e2e'), { recursive: true });
    const legacy = resolveLiveCasesFile(dir, {});
    assert.equal(legacy.relPath, null);
    assert.equal(legacy.source, 'legacy');
    assert.equal(legacy.invalid, false);

    const planCases = path.join(dir, 'docs', 'e2e', 'cases.md');
    fs.writeFileSync(planCases, '# cases\n', 'utf8');
    const fromPlan = resolveLiveCasesFile(dir, { planCasesFile: '`./docs/e2e/cases.md`' });
    assert.equal(fromPlan.conflict, false);
    assert.equal(fromPlan.invalid, false);
    assert.equal(fromPlan.relPath, 'docs/e2e/cases.md');
    assert.equal(fromPlan.exists, true);
    assert.equal(fromPlan.source, 'plan');

    const sameConfig = resolveLiveCasesFile(dir, {
      config: { liveCasesFile: 'docs\\e2e\\cases.md', liveCasesFileExplicit: true },
      planCasesFile: './docs/e2e/cases.md',
    });
    assert.equal(sameConfig.conflict, false);
    assert.equal(sameConfig.relPath, 'docs/e2e/cases.md');

    const conflict = resolveLiveCasesFile(dir, {
      config: { liveCasesFile: 'docs/e2e/other.md', liveCasesFileExplicit: true },
      planCasesFile: 'docs/e2e/cases.md',
    });
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.invalid, false);

    const defaultFile = path.join(dir, '.ai', 'live-verify-cases.md');
    fs.mkdirSync(path.dirname(defaultFile), { recursive: true });
    fs.writeFileSync(defaultFile, '# default cases\n', 'utf8');
    const defaultResolved = resolveLiveCasesFile(dir, {});
    assert.equal(defaultResolved.relPath, '.ai/live-verify-cases.md');
    assert.equal(defaultResolved.source, 'default');
    assert.equal(defaultResolved.exists, true);

    for (const badPath of [
      '/etc/cases.md',
      'C:cases.md',
      'C:/cases.md',
      '../outside.md',
      'docs/../../outside.md',
      'docs/e2e',
      '.ai/plan.md',
      '.ai/state.json',
      '.ai/flow.json',
      '.ai/live-inputs.local.env',
      '.ai/live-inputs.other.local.env',
      '.ai/review-1.md',
      '.ai/review-post-live.md',
      '.ai/fix-1-response.md',
      '.ai/fix-post-live-response.md',
      'docs/e2e/cases\0.md',
    ]) {
      const res = resolveLiveCasesFile(dir, { planCasesFile: badPath });
      assert.equal(res.invalid, true, `${badPath} should be invalid`);
      assert.ok(res.invalidReason, `${badPath} should report an invalid reason`);
    }

    const conflictPlan = makeNewLivePlan({ casesFile: 'docs/e2e/cases.md' });
    const conflictConfig = resolveConfig(dir, { liveCasesFile: 'docs/e2e/other.md' });
    const info = inspectLiveVerificationPlan(conflictPlan, { cwd: dir, config: conflictConfig });
    assert.equal(info.casesFileConflict, true);
    assert.equal(isLiveVerifyPlanReady(conflictPlan, { cwd: dir, config: conflictConfig }), false);
    assert.ok(formatLiveVerifyPreflightNotes(info).some((n) => /conflicts with explicit configured liveCasesFile/.test(n)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git-guard: extraExcludes isolate non-.ai live cases file from status/fingerprint/checkpoints', () => {
  const dir = makeTempGitRepo();
  try {
    const git = createGitGuard();
    const casesRel = 'docs/e2e/cases.md';
    const casesAbs = path.join(dir, casesRel);
    fs.mkdirSync(path.dirname(casesAbs), { recursive: true });
    fs.writeFileSync(casesAbs, '# cases\n- E2E-1\n', 'utf8');

    assert.match(git.getStatusShort(dir), /docs\//);
    assert.ok(!git.getStatusShort(dir, { extraExcludes: [casesRel] }).includes('docs/'));
    assert.equal(git.hasWorkingChanges(dir, { extraExcludes: ['./docs\\e2e\\cases.md'] }), false);

    const baseFp = git.getWorkingTreeFingerprint(dir);
    const baseExFp = git.getWorkingTreeFingerprint(dir, { extraExcludes: [casesRel] });
    fs.appendFileSync(casesAbs, '- E2E-2\n', 'utf8');
    assert.notEqual(git.getWorkingTreeFingerprint(dir), baseFp);
    assert.equal(git.getWorkingTreeFingerprint(dir, { extraExcludes: [casesRel] }), baseExFp);

    fs.appendFileSync(path.join(dir, 'app.js'), '// implemented\n', 'utf8');
    const cp = git.createCheckpoint(dir, 'with business change', { extraExcludes: [casesRel] });
    assert.ok(cp);
    const committedFiles = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.match(committedFiles, /app\.js/);
    assert.ok(!committedFiles.includes('docs/e2e/cases.md'), 'custom cases file must stay out of WIP checkpoint');
    assert.match(fs.readFileSync(casesAbs, 'utf8'), /E2E-2/);

    // Only the excluded cases file is dirty now -> no new checkpoint is created.
    const headBefore = git.getHeadCommit(dir);
    const cp2 = git.createCheckpoint(dir, 'cases only should not commit', { extraExcludes: [casesRel] });
    assert.equal(cp2, headBefore);
    assert.equal(git.getHeadCommit(dir), headBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: parseRequiredHumanInputs/inspectLiveCasesFile parse metadata, ACK normalization, duplicates, missing Surface and secrets', () => {
  const parsed = parseRequiredHumanInputs(
    [
      '## Required Human Inputs',
      '- env: API_TOKEN (required, secret) — API token for local test',
      '  仅用于本地验证，不写入日志',
      '- env: OPTIONAL_FLAG (optional, plain) — optional flag',
      '- env: DEFAULT_KEY — default required plain key',
      '- manual: qr-login (required) — 请扫码登录测试账号',
      '- manual: seedData (optional) — seed local data',
    ].join('\n'),
  );
  assert.equal(parsed.env.length, 3);
  assert.equal(parsed.env[0].key, 'API_TOKEN');
  assert.equal(parsed.env[0].required, true);
  assert.equal(parsed.env[0].secret, true);
  assert.match(parsed.env[0].description, /仅用于本地验证/);
  assert.equal(parsed.env[1].required, false);
  assert.equal(parsed.env[1].secret, false);
  assert.equal(parsed.env[2].required, true);
  assert.equal(parsed.env[2].secret, false);
  assert.equal(parsed.manual.length, 2);
  assert.equal(parsed.manual[0].ackKey, 'ACK_QR_LOGIN');
  assert.equal(parsed.manual[1].ackKey, 'ACK_SEED_DATA');
  assert.match(parsed.manual[0].description, /请扫码登录/);
  assert.deepEqual(parsed.errors, []);

  const duplicates = parseRequiredHumanInputs(
    [
      '## Required Human Inputs',
      '- env: DUP_KEY — one',
      '- env: DUP_KEY — two',
      '- manual: same-task — one',
      '- manual: same-task — two',
      '- env: 1BAD — bad key',
    ].join('\n'),
  );
  assert.ok(duplicates.errors.some((e) => /Duplicate env key: DUP_KEY/.test(e)));
  assert.ok(duplicates.errors.some((e) => /Duplicate manual task id: same-task/.test(e)));
  assert.ok(duplicates.errors.some((e) => /Invalid env key/.test(e)));

  const casesText = [
    '# Cases',
    '## Required Human Inputs',
    '- manual: qr-login (required) — scan QR',
    '## Test Cases',
    '- **E2E-1**: Android login',
    '  - Surface: android',
    '  - Driver: adb',
    '  - Steps: install APK and open login',
    '  - Assert: home screen appears',
    '  - Teardown: clear app data',
    '- **E2E-2**: Missing surface case',
    '  - Steps: open page',
    '  - Expected: page renders',
    '- **E2E-3**: Plaintext secret leak',
    '  - Surface: web',
    '  - Steps: login',
    '  - Assert: works',
    '  - password: hunter2',
  ].join('\n');
  const inspected = inspectLiveCasesFile(casesText, { relPath: '.ai/live-verify-cases.md' });
  assert.equal(inspected.cases.length, 3);
  assert.equal(inspected.cases[0].surface, 'android');
  assert.equal(inspected.cases[0].hasSurface, true);
  assert.equal(inspected.cases[0].driver, 'adb');
  assert.equal(inspected.cases[1].hasSurface, false);
  assert.equal(inspected.cases[1].surface, null);
  assert.deepEqual(inspected.missingSurfaceCases, ['E2E-2']);
  assert.ok(inspected.secretWarnings.length > 0);
  assert.ok(!inspected.secretWarnings.join(' ').includes('hunter2'), 'secret warnings must not echo the matched value');

  const parsedCases = parseCasesFromText(
    ['E2E-10 Heading case', '  - Surface: desktop', '  - Driver: orca-computer', '  - Steps: click', '  - Expected: updates'].join('\n'),
  );
  assert.equal(parsedCases[0].surface, 'desktop');
  assert.equal(parsedCases[0].driver, 'orca-computer');
  assert.equal(parsedCases[0].valid, true);
});

test('live-verify: plan inspection supports new fields, Base Suite compat, duplicate E2E IDs, and coverage readiness', () => {
  const dir = makeTempGitRepo();
  try {
    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Backend health',
        '  - Surface: backend',
        '  - Driver: orca-browser',
        '  - Steps: call local health endpoint',
        '  - Assert: status 200',
        '- **E2E-2**: Web core flow',
        '  - Surface: web',
        '  - Driver: playwright',
        '  - Steps: open page',
        '  - Assert: success visible',
      ],
    });
    const plan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser | playwright',
      affected: 'backend, web, android',
      exemptions: 'none',
    });
    const info = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.equal(info.enabled, true);
    assert.equal(info.drivers.includes('orca-browser'), true);
    assert.equal(info.drivers.includes('playwright'), true);
    assert.equal(info.hasTestCasesFileField, true);
    assert.equal(info.casesFileRelPath, casesRel);
    assert.equal(info.casesFileExists, true);
    assert.deepEqual(info.affectedSurfaces, ['backend', 'web', 'android']);
    assert.equal(info.casesFileCasesCount, 2);
    assert.equal(info.validCaseCount, 2);
    assert.deepEqual(info.coverage.missingSurfaces, ['android']);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir }), false);
    assert.ok(formatLiveVerifyPreflightNotes(info).some((n) => /no valid E2E coverage for affected surface\(s\): android/.test(n)));

    const exemptPlan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser, playwright',
      affected: 'backend, web, android',
      exemptions: 'android — requires physical device unavailable in CI',
    });
    const exemptInfo = inspectLiveVerificationPlan(exemptPlan, { cwd: dir });
    assert.equal(exemptInfo.surfaceExemptions.length, 1);
    assert.equal(exemptInfo.surfaceExemptions[0].surface, 'android');
    assert.equal(exemptInfo.coverage.ok, true);
    assert.equal(isLiveVerifyPlanReady(exemptPlan, { cwd: dir }), true);

    const badExemptPlan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser, playwright',
      affected: 'backend, web, android',
      exemptions: 'android — ',
    });
    const badExemptInfo = inspectLiveVerificationPlan(badExemptPlan, { cwd: dir });
    assert.equal(badExemptInfo.coverage.ok, false);
    assert.equal(isLiveVerifyPlanReady(badExemptPlan, { cwd: dir }), false);

    const badDriverCases = makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: playwright',
        '  - Steps: open',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: orca-browser',
        '  - Steps: open app',
        '  - Assert: visible',
      ],
    });
    assert.ok(badDriverCases);
    const badDriverPlan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser, playwright, adb',
      affected: 'web, android',
    });
    const badDriverInfo = inspectLiveVerificationPlan(badDriverPlan, { cwd: dir });
    assert.ok(badDriverInfo.invalidCaseSurfaces.includes('E2E-2'));
    assert.equal(isLiveVerifyPlanReady(badDriverPlan, { cwd: dir }), false);

    // Android case with adb driver but plan Drivers lacking adb => compatibility failure.
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: open app',
        '  - Assert: visible',
      ],
    });
    const missingPlanDriver = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser',
      affected: 'web, android',
    });
    const missingPlanDriverInfo = inspectLiveVerificationPlan(missingPlanDriver, { cwd: dir });
    assert.equal(missingPlanDriverInfo.coverage.ok, false);
    assert.ok(missingPlanDriverInfo.coverage.driverMismatchSurfaces.includes('android'));
    assert.equal(isLiveVerifyPlanReady(missingPlanDriver, { cwd: dir }), false);

    const validAndroidPlan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser, adb',
      affected: 'web, android',
    });
    assert.equal(isLiveVerifyPlanReady(validAndroidPlan, { cwd: dir }), true);

    // Base Suite without Surface counts as valid regression case but does not satisfy Affected Surfaces.
    fs.mkdirSync(path.join(dir, 'docs', 'e2e'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs', 'e2e', 'base.md'),
      ['### E2E-9 Base smoke', '  - Steps: open page', '  - Expected: renders'].join('\n'),
      'utf8',
    );
    makeNewCasesFile(dir, { cases: [] });
    fs.writeFileSync(
      path.resolve(dir, casesRel),
      ['# Live Verification Cases', '## Required Human Inputs', '## Test Cases'].join('\n'),
      'utf8',
    );
    const basePlan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser',
      affected: 'web',
      baseSuite: '`docs/e2e/base.md`',
    });
    const baseInfoOnly = inspectLiveVerificationPlan(basePlan, { cwd: dir });
    assert.equal(baseInfoOnly.baseSuiteCasesCount, 1);
    assert.equal(baseInfoOnly.validCaseCount, 1);
    assert.equal(baseInfoOnly.coverage.ok, false);
    assert.equal(isLiveVerifyPlanReady(basePlan, { cwd: dir }), false);

    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
      ],
    });
    const baseInfoWithWeb = inspectLiveVerificationPlan(basePlan, { cwd: dir });
    assert.equal(baseInfoWithWeb.validCaseCount, 2);
    assert.equal(baseInfoWithWeb.coverage.ok, true);
    assert.equal(isLiveVerifyPlanReady(basePlan, { cwd: dir }), true);

    // Cross-source duplicate E2E ID blocks.
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-9**: Duplicate with Base Suite',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
      ],
    });
    const dupInfo = inspectLiveVerificationPlan(basePlan, { cwd: dir });
    assert.ok(dupInfo.duplicateCaseIds.some((id) => id.toUpperCase() === 'E2E-9'));
    assert.equal(isLiveVerifyPlanReady(basePlan, { cwd: dir }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: detectSurfacesFromScope detects Android changes and preflight/refinement gate blocks 0 coverage', () => {
  const dir = makeTempGitRepo();
  try {
    makeNewCasesFile(dir);
    const androidScope = '- `android/app/src/main/java/com/demo/MainActivity.java`\n- `android/app/build.gradle`';
    assert.ok(detectSurfacesFromScope(dir, androidScope).includes('android'));
    const plan = makeNewLivePlan({
      scope: androidScope,
      drivers: 'orca-browser',
      affected: 'web',
    });
    const info = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.equal(info.scopeAndroidUncovered, true);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir }), false);
    const preflight = preflightPlan(dir, plan, resolveConfig(dir), {
      probeLiveEnv: () => ({ ok: false, blockedReason: 'adb_no_online_device', humanAction: 'mock', details: {} }),
    });
    assert.equal(preflight.liveVerifyReady, false);
    assert.ok(
      preflight.notes.some((n) =>
        n.includes('Scope references Android files but Live Verification Plan has no android surface coverage or exemption'),
      ),
    );

    const exemptPlan = makeNewLivePlan({
      scope: androidScope,
      drivers: 'orca-browser',
      affected: 'web',
      exemptions: 'android — covered by manual QA this round',
    });
    assert.equal(inspectLiveVerificationPlan(exemptPlan, { cwd: dir }).scopeAndroidUncovered, false);
    assert.equal(isLiveVerifyPlanReady(exemptPlan, { cwd: dir }), true);

    const androidCasesPlan = makeNewLivePlan({
      scope: androidScope,
      drivers: 'orca-browser, adb',
      affected: 'web, android',
    });
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: install and launch',
        '  - Assert: visible',
      ],
    });
    assert.equal(isLiveVerifyPlanReady(androidCasesPlan, { cwd: dir }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: evaluateLiveCoverage and evaluateLiveVerifyCoverage enforce surfaces, drivers and fallback', () => {
  const dir = makeTempGitRepo();
  try {
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: install',
        '  - Assert: visible',
      ],
    });
    const plan = makeNewLivePlan({ drivers: 'orca-browser, adb', affected: 'web, android' });
    const info = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.equal(info.coverage.ok, true);
    assert.equal(evaluateLiveCoverage(info, null, { cwd: dir, planText: plan }).ok, true);

    const gap = evaluateLiveVerifyCoverage(
      info,
      { status: 'PASS', passedCases: ['E2E-1'], driversUsed: ['orca-browser'] },
      { plannedDrivers: info.drivers, cumulativePassedCases: [], cumulativeDriversUsed: [] },
    );
    assert.equal(gap.ok, false);
    assert.equal(gap.coverageGap, true);
    assert.deepEqual(gap.missingSurfaces, ['android']);
    assert.deepEqual(gap.missingDrivers, ['adb']);

    const full = evaluateLiveVerifyCoverage(
      info,
      { status: 'PASS', passedCases: ['E2E-2'], driversUsed: ['adb'] },
      {
        plannedDrivers: info.drivers,
        cumulativePassedCases: ['E2E-1'],
        cumulativeDriversUsed: ['orca-browser'],
      },
    );
    assert.equal(full.ok, true);
    assert.equal(full.coverageGap, false);
    assert.deepEqual(new Set(full.effectivePassedCases), new Set(['E2E-1', 'E2E-2']));
    assert.deepEqual(new Set(full.effectiveDriversUsed), new Set(['orca-browser', 'adb']));

    const fallbackPlan = makeLivePlan({
      drivers: 'orca-computer',
      fallback: 'deskdive',
      targetLines: ['app: com.demo.app'],
    });
    const fallbackInfo = inspectLiveVerificationPlan(fallbackPlan, { cwd: dir });
    const fallbackCoverage = evaluateLiveVerifyCoverage(
      fallbackInfo,
      { status: 'PASS', passedCases: ['E2E-1'], driversUsed: ['deskdive'] },
      { plannedDrivers: ['orca-computer'], cumulativeDriversUsed: [], cumulativePassedCases: [] },
    );
    assert.equal(fallbackCoverage.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live inputs: template creation never overwrites, env parsing/merge OS priority, readiness placeholders/ACK and redaction', () => {
  const dir = makeTempGitRepo();
  try {
    const inputs = parseRequiredHumanInputs(
      [
        '## Required Human Inputs',
        '- env: API_TOKEN (required, secret) — API token',
        '- env: OPTIONAL_FLAG (optional, plain) — optional',
        '- manual: qr-login (required) — scan QR',
      ].join('\n'),
    );
    const tpl = generateLiveInputsTemplate(dir, inputs);
    assert.equal(tpl.created, true);
    const inputsPath = getLiveInputsFilePath(dir);
    assert.equal(fs.existsSync(inputsPath), true);
    const tplContent = fs.readFileSync(inputsPath, 'utf8');
    assert.match(tplContent, /^API_TOKEN=$/m);
    assert.match(tplContent, /^OPTIONAL_FLAG=$/m);
    assert.match(tplContent, /^ACK_QR_LOGIN=$/m);
    assert.match(tplContent, /set ACK_QR_LOGIN=1/);

    fs.appendFileSync(inputsPath, 'USER_CUSTOM_NOTE=keep-me\n', 'utf8');
    const before = fs.readFileSync(inputsPath, 'utf8');
    const again = generateLiveInputsTemplate(dir, inputs);
    assert.equal(again.created, false);
    assert.equal(again.skipped, true);
    assert.equal(fs.readFileSync(inputsPath, 'utf8'), before, 'existing user values must never be overwritten');

    const envPath = path.join(dir, 'sample.env');
    fs.writeFileSync(
      envPath,
      [
        '# comment',
        'export API_TOKEN="quoted-secret-value"',
        "SINGLE='single-secret-value'",
        'PLAIN=$API_TOKEN',
        'EMPTY=',
        'NOT_VALID_LINE',
      ].join('\n'),
      'utf8',
    );
    const fileEnv = loadLiveInputsEnv(envPath);
    assert.equal(fileEnv.API_TOKEN, 'quoted-secret-value');
    assert.equal(fileEnv.SINGLE, 'single-secret-value');
    assert.equal(fileEnv.PLAIN, '$API_TOKEN');
    assert.equal(fileEnv.EMPTY, '');
    assert.equal(loadLiveInputsEnv(path.join(dir, '.ai', 'live-inputs.local.env')).USER_CUSTOM_NOTE, 'keep-me');

    const merged = mergeLiveEnv(
      { API_TOKEN: 'os-secret-value', EMPTY: '', MISSING: undefined },
      { API_TOKEN: 'file-secret-value', EMPTY: 'from-file', MISSING: 'filled-from-file', EXTRA: 'extra-file' },
    );
    assert.equal(merged.API_TOKEN, 'os-secret-value');
    assert.equal(merged.EMPTY, 'from-file');
    assert.equal(merged.MISSING, 'filled-from-file');
    assert.equal(merged.EXTRA, 'extra-file');

    const notReady = evaluateLiveInputReadiness(inputs, {});
    assert.equal(notReady.ready, false);
    assert.deepEqual(notReady.missingEnvKeys, ['API_TOKEN']);
    assert.deepEqual(notReady.missingManualTasks, ['qr-login']);
    assert.ok(!JSON.stringify(notReady).includes('quoted-secret-value'));

    for (const placeholder of ['<token>', 'TODO', 'TBD', 'CHANGEME', 'xxx', 'xxxxxxxx']) {
      const res = evaluateLiveInputReadiness(inputs, { API_TOKEN: placeholder, ACK_QR_LOGIN: '1' });
      assert.equal(res.ready, false, `${placeholder} should be treated as placeholder`);
      assert.ok(res.missingEnvKeys.includes('API_TOKEN'));
    }
    const ackFalse = evaluateLiveInputReadiness(inputs, { API_TOKEN: 'real-secret-value', ACK_QR_LOGIN: '0' });
    assert.equal(ackFalse.ready, false);
    const ready = evaluateLiveInputReadiness(inputs, { API_TOKEN: 'real-secret-value', ACK_QR_LOGIN: 'yes' });
    assert.equal(ready.ready, true);
    assert.deepEqual(ready.missingEnvKeys, []);
    assert.deepEqual(ready.missingManualTasks, []);
    assert.ok(!JSON.stringify(ready).includes('real-secret-value'));

    assert.equal(
      redactSecretValues('token=real-secret-value ack=1 short=abc', ['real-secret-value', '1', 'abc']),
      'token=[REDACTED] ack=1 short=abc',
    );
    assert.equal(redactSecretValues('x file-secret-value y', { KEY: 'file-secret-value' }), 'x [REDACTED] y');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runOpencode: extraEnv merges with OS precedence, redacts stdout/stderr/reporter/errors/returned text, and redacts spawn errors', async () => {
  const dir = makeTempGitRepo();
  const prevOs = process.env.TEST_OS_SECRET;
  const prevFile = process.env.TEST_FILE_SECRET;
  try {
    process.env.TEST_OS_SECRET = 'os-secret-value-123';
    delete process.env.TEST_FILE_SECRET;
    const fileSecret = 'file-secret-value-456';
    const logger = createLogger(dir, { silent: true });
    let captured = null;
    const makeFakeChild = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      return child;
    };
    const child = makeFakeChild();
    const spawnFn = (bin, args, opts) => {
      captured = { bin, args, opts };
      setTimeout(() => {
        child.stdout.emit(
          'data',
          Buffer.from(
            `${JSON.stringify({
              type: 'text',
              part: { text: `secret ${fileSecret} and os-secret-value-123` },
            })}\n${JSON.stringify({
              type: 'tool_use',
              part: { tool: 'shell', state: { input: { command: `echo ${fileSecret}` }, status: 'completed' } },
            })}\n${JSON.stringify({ type: 'error', error: { message: `error ${fileSecret}` } })}\n`,
          ),
        );
        child.stderr.emit('data', Buffer.from(`stderr ${fileSecret.slice(0, 8)}`));
        child.stderr.emit('data', Buffer.from(`${fileSecret.slice(8)}\n`));
        child.emit('close', 0);
      }, 0);
      return child;
    };
    const res = await runOpencode({
      cwd: dir,
      prompt: 'test',
      model: 'openai/test',
      effort: null,
      timeoutMs: 5000,
      idleTimeoutMs: 5000,
      logger,
      extraEnv: { TEST_OS_SECRET: 'file-should-not-win', TEST_FILE_SECRET: fileSecret },
      redactValues: [fileSecret, 'os-secret-value-123'],
      spawnFn,
    });
    assert.ok(captured.opts.env, 'extraEnv must be passed to child spawn');
    assert.equal(captured.opts.env.TEST_OS_SECRET, 'os-secret-value-123');
    assert.equal(captured.opts.env.TEST_FILE_SECRET, fileSecret);
    assert.ok(captured.opts.env.PATH, 'merged child env preserves OS environment');
    assert.match(res.text, /\[REDACTED\]/);
    assert.ok(!res.text.includes(fileSecret));
    assert.ok(!res.text.includes('os-secret-value-123'));
    assert.ok(res.errors.length > 0 && res.errors.every((e) => !e.includes(fileSecret)));
    assert.ok(res.errors.every((e) => e.includes('[REDACTED]')));
    const logText = fs.readFileSync(path.join(dir, '.ai', 'run.log'), 'utf8');
    assert.ok(!logText.includes(fileSecret), 'raw stdout/stderr logs must be redacted');
    assert.ok(!logText.includes('file-sec'), 'secret split across stderr chunks must not leak fragments');
    assert.ok(!logText.includes('os-secret-value-123'));
    assert.match(logText, /\[opencode:err\] stderr \[REDACTED\]/);
    assert.match(logText, /\[REDACTED\]/);

    // Spawn error path is redacted too.
    const errChild = makeFakeChild();
    await assert.rejects(
      () =>
        runOpencode({
          cwd: dir,
          prompt: 'test',
          model: 'openai/test',
          timeoutMs: 1000,
          idleTimeoutMs: 1000,
          logger: createLogger(dir, { silent: true }),
          redactValues: [fileSecret],
          spawnFn: () => {
            setTimeout(() => errChild.emit('error', new Error(`spawn failed ${fileSecret}`)), 0);
            return errChild;
          },
        }),
      (err) => !err.message.includes(fileSecret) && err.message.includes('[REDACTED]'),
    );
  } finally {
    if (prevOs === undefined) delete process.env.TEST_OS_SECRET;
    else process.env.TEST_OS_SECRET = prevOs;
    if (prevFile === undefined) delete process.env.TEST_FILE_SECRET;
    else process.env.TEST_FILE_SECRET = prevFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: pre-implement input gate creates template, pauses needs_human with Orca comment/unread + BEL, and --resume skips refine after inputs are filled', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const plan = makeNewLivePlan({ drivers: 'orca-browser', affected: 'web' });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), plan, 'utf8');
    makeNewCasesFile(dir, {
      inputs: [
        '- env: SUPER_ORCH_GATE_TOKEN (required, secret) — local API token',
        '- manual: qr-login (required) — scan QR and login',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca('demo-wt', { agentHooksEnabled: false });
    const logger = createLogger(dir, { silent: true });
    let bellCount = 0;
    logger.bell = () => {
      bellCount += 1;
    };
    const { deps, opencodeCalls } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async (opts) => {
        const obj = liveResult({
          drivers_used: ['orca-browser'],
          summary: 'E2E verified with super-secret-token-123',
        });
        writeLiveReport(dir, obj, { topText: 'evidence includes super-secret-token-123' });
        return { sessionId: 'ses_lv', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'input-gate', maxRefineRounds: 1 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Pre-implement human input gate not ready/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.currentStep, 'input_gate');
    assert.deepEqual(paused.inputGateNeedsHuman.missingEnvKeys, ['SUPER_ORCH_GATE_TOKEN']);
    assert.deepEqual(paused.inputGateNeedsHuman.missingManualTasks, ['qr-login']);
    assert.equal(paused.inputGateNeedsHuman.inputsFile, '.ai/live-inputs.local.env');
    assert.equal(paused.inputGateNeedsHuman.casesFile, '.ai/live-verify-cases.md');
    assert.equal(paused.inputGateNeedsHuman.missingEnvProbe, null);
    assert.equal(paused.inputGatePauseCount, 1);
    const inputsPath = path.join(dir, '.ai', 'live-inputs.local.env');
    assert.equal(fs.existsSync(inputsPath), true);
    const template = fs.readFileSync(inputsPath, 'utf8');
    assert.match(template, /^SUPER_ORCH_GATE_TOKEN=$/m);
    assert.match(template, /^ACK_QR_LOGIN=$/m);
    const gateComment = orca.calls.at(-1);
    assert.equal(gateComment.unread, true);
    assert.match(gateComment.comment, /^🙋 \[等待输入\]/);
    assert.match(gateComment.comment, /SUPER_ORCH_GATE_TOKEN/);
    assert.match(gateComment.comment, /qr-login/);
    assert.match(gateComment.comment, /\.ai\/live-inputs\.local\.env/);
    assert.equal(bellCount, 1);
    assert.ok(!opencodeCalls.some((c) => c.title === 'Super-Orch implement'));
    const refineAskCount = opencodeCalls.filter((c) => c.title.startsWith('Super-Orch refine-ask')).length;

    // User fills local inputs (with a custom note that must be preserved); resume skips refine and implements.
    fs.writeFileSync(
      inputsPath,
      'SUPER_ORCH_GATE_TOKEN=super-secret-token-123\nACK_QR_LOGIN=1\nUSER_NOTE=keep-this-line\n',
      'utf8',
    );
    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(resumed.state.inputGateNeedsHuman, null);
    assert.ok(resumed.state.completedSteps.includes('input_gate'));
    assert.equal(
      opencodeCalls.filter((c) => c.title.startsWith('Super-Orch refine-ask')).length,
      refineAskCount,
      'resume after input gate must not rerun completed refine',
    );
    const implementCall = opencodeCalls.find((c) => c.title === 'Super-Orch implement');
    assert.ok(implementCall);
    assert.equal(implementCall.extraEnv, undefined, 'Stage 3 implement must not receive Stage 7 local env');
    const liveCall = opencodeCalls.find((c) => c.title.startsWith('Super-Orch live_verify'));
    assert.ok(liveCall);
    assert.equal(liveCall.extraEnv.SUPER_ORCH_GATE_TOKEN, 'super-secret-token-123');
    assert.ok(liveCall.redactValues.includes('super-secret-token-123'));
    assert.ok(fs.readFileSync(inputsPath, 'utf8').includes('USER_NOTE=keep-this-line'));
    const stateText = fs.readFileSync(path.join(dir, '.ai', 'state.json'), 'utf8');
    assert.ok(!stateText.includes('super-secret-token-123'), 'state must not leak secret values');
    const summaryText = fs.readFileSync(resumed.summaryPath, 'utf8');
    assert.ok(!summaryText.includes('super-secret-token-123'), 'summary must not leak secret values');
    assert.ok(!fs.readFileSync(path.join(dir, '.ai', 'e2e-report.md'), 'utf8').includes('super-secret-token-123'));
    assert.ok(orca.calls.every((c) => !String(c.comment || '').includes('super-secret-token-123')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: pre-implement gate probes Android serial/device readiness and resumes directly to implement', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const plan = makeNewLivePlan({
      drivers: 'adb',
      affected: 'android',
      targetLines: ['app: com.demo.app', 'adb_serial: emulator-5554', 'package: com.demo.app'],
    });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), plan, 'utf8');
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Android real UI flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: build APK, install on emulator-5554, launch app',
        '  - Assert: home screen renders',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca('demo-wt', { agentHooksEnabled: false });
    const logger = createLogger(dir, { silent: true });
    let bellCount = 0;
    logger.bell = () => {
      bellCount += 1;
    };
    let probeOk = false;
    const probePlans = [];
    const { deps, opencodeCalls } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      probeLiveEnv: ({ planInfo }) => {
        probePlans.push([...planInfo.drivers]);
        return probeOk
          ? { ok: true, blockedReason: null, humanAction: null, details: {} }
          : {
              ok: false,
              blockedReason: 'adb_serial_not_online:emulator-5554',
              humanAction: '启动模拟器 emulator-5554 后运行 super-orch --resume',
              details: {},
            };
      },
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['adb'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_adb', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'android-gate', maxRefineRounds: 1 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Pre-implement human input gate not ready/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.inputGateNeedsHuman.missingEnvProbe.blockedReason, 'adb_serial_not_online:emulator-5554');
    assert.match(orca.calls.at(-1).comment, /adb_serial_not_online:emulator-5554/);
    assert.equal(bellCount, 1);
    assert.ok(probePlans.length >= 1);
    assert.ok(!opencodeCalls.some((c) => c.title === 'Super-Orch implement'));

    probeOk = true;
    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(resumed.state.inputGateNeedsHuman, null);
    assert.ok(resumed.state.completedSteps.includes('input_gate'));
    assert.equal(resumed.state.liveVerifyStatus, 'passed');
    assert.ok(opencodeCalls.some((c) => c.title.startsWith('Super-Orch live_verify')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('protected files: snapshots support arbitrary repo paths and custom non-.ai cases edits in refine-answer are allowed while coder edits are restored', async () => {
  const dir = makeTempGitRepo();
  try {
    const casesRel = 'docs/e2e/cases.md';
    const casesAbs = path.join(dir, casesRel);
    makeNewCasesFile(dir, {
      relPath: casesRel,
      cases: [
        '- **E2E-1**: Verify core web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: success state is visible',
      ],
    });

    // Direct snapshot/restore helper supports arbitrary repo-relative paths.
    const snap = snapshotProtectedAiFiles(dir, [casesRel]);
    fs.writeFileSync(casesAbs, '# hacked\n', 'utf8');
    const restored = restoreProtectedAiFiles(dir, snap, { stageLabel: 'unit' });
    assert.ok(restored.includes(casesRel));
    assert.match(fs.readFileSync(casesAbs, 'utf8'), /success state is visible/);
    const missingSnap = snapshotProtectedAiFiles(dir, ['docs/e2e/new-cases.md']);
    fs.mkdirSync(path.join(dir, 'docs', 'e2e'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'e2e', 'new-cases.md'), '# created\n', 'utf8');
    const removed = restoreProtectedAiFiles(dir, missingSnap, { stageLabel: 'unit' });
    assert.ok(removed.includes('docs/e2e/new-cases.md'));
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'e2e', 'new-cases.md')), false);

    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const plan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser',
      affected: 'web',
      openQuestions: '- Q1 [OPEN] (blocking): Verify exact assertion copy',
    });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), plan, 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let refineAnswerPrompt = '';
    const { deps, opencodeCalls } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const baseAgy = deps.agy;
    deps.agy = async (opts) => {
      if (opts.schemaName?.startsWith('refine-answer')) {
        refineAnswerPrompt = opts.prompt;
        const planPath = path.join(dir, '.ai', 'plan.md');
        const currentPlan = fs
          .readFileSync(planPath, 'utf8')
          .replace(/Q1 \[OPEN\][^\n]*/, 'Q1: [RESOLVED] assertion copy fixed');
        fs.writeFileSync(planPath, currentPlan, 'utf8');
        fs.writeFileSync(
          casesAbs,
          fs.readFileSync(casesAbs, 'utf8').replace('success state is visible', 'success toast is visible'),
          'utf8',
        );
        return {
          text: 'locked',
          structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked' },
          conversationId: 'c_ref_custom',
          durationSec: 1,
          usage: { total_tokens: 20 },
        };
      }
      return baseAgy(opts);
    };
    const baseOpenCode = deps.opencode;
    deps.opencode = async (opts) => {
      if (opts.title === 'Super-Orch implement') {
        opencodeCalls.push(opts);
        fs.appendFileSync(path.join(dir, 'app.js'), '// implemented\n', 'utf8');
        fs.writeFileSync(casesAbs, '# HACKED BY CODER\n', 'utf8');
        return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 20 } };
      }
      return baseOpenCode(opts);
    };
    const config = resolveConfig(dir, {
      slug: 'custom-cases',
      liveCasesFile: casesRel,
      maxRefineRounds: 1,
    });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.match(refineAnswerPrompt, /docs\/e2e\/cases\.md/);
    assert.equal(state.reviewMetrics.sourceGuardTriggered, 0, 'legal custom cases edit must not trip source guard');
    assert.equal(state.steps.refine_1_neo.liveCasesReady, true);
    assert.equal(state.steps.refine_1_neo.liveCoverageReady, true);
    const finalCases = fs.readFileSync(casesAbs, 'utf8');
    assert.match(finalCases, /success toast is visible/);
    assert.ok(!finalCases.includes('HACKED BY CODER'));
    assert.ok(state.steps.implement.protectedAiRestored.includes(casesRel));
    assert.ok(state.reviewMetrics.protectedAiRestoredCount >= 1);
    // Custom cases file must not be committed into the base history.
    const tracked = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' });
    assert.ok(!tracked.includes('docs/e2e/cases.md'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit/fixer whitelist: reviewRequestsCasesUpdate gates cases updates and records cases-updated in fix responses', async () => {
  assert.equal(
    reviewRequestsCasesUpdate(
      '### B1 [blocking] docs/e2e/cases.md:12 — missing android assertion\nUpdate docs/e2e/cases.md to cover it.',
      'docs/e2e/cases.md',
    ),
    true,
  );
  assert.equal(
    reviewRequestsCasesUpdate('R1 [recommended] Test Cases File should update the stale android assertion.', '.ai/live-verify-cases.md'),
    true,
  );
  assert.equal(
    reviewRequestsCasesUpdate('B1 [blocking] app.js:1 — bug. Do not edit .ai/live-verify-cases.md.', '.ai/live-verify-cases.md'),
    false,
  );
  assert.equal(
    reviewRequestsCasesUpdate('No changes needed to .ai/live-verify-cases.md', '.ai/live-verify-cases.md'),
    false,
  );
  assert.equal(reviewRequestsCasesUpdate('B1 [blocking] app.js:1 — bug', '.ai/live-verify-cases.md'), false);
  assert.equal(
    reviewRequestsCasesUpdate(
      [
        '# Audit 2',
        '## Verification of Audit 1 Fixes',
        '- B1 (.ai/live-verify-cases.md:12): Fixed — added E2E-2',
        '',
        '## Remaining Issues',
        '- B2-1 [blocking] app.js:2 — unrelated bug',
        '',
        '## Verdict',
        'Test Cases File coverage looks good; RE_REVIEW',
      ].join('\n'),
      '.ai/live-verify-cases.md',
    ),
    false,
    'verification/verdict sections must not unlock cases editing',
  );
  assert.equal(
    reviewRequestsCasesUpdate(
      [
        '# Audit 1',
        '## Blocking Issues',
        '- B1 [blocking] app.js:1 — bug',
        '```md',
        '- B1 [blocking] .ai/live-verify-cases.md:12 — Update .ai/live-verify-cases.md',
        '```',
        '## Verdict',
        'RE_REVIEW',
      ].join('\n'),
      '.ai/live-verify-cases.md',
    ),
    false,
    'fenced code block mentions must be ignored',
  );
  assert.equal(
    reviewRequestsCasesUpdate(
      '## Blocking Issues\n- B1 [blocking] .ai/live-verify-cases.md:12 — Do not hardcode stale URL; update E2E-1 steps\n\n## Verdict\nRE_REVIEW',
      '.ai/live-verify-cases.md',
    ),
    true,
    'general negation prose must not block a legitimate cases finding',
  );
  assert.equal(
    reviewRequestsCasesUpdate(
      '## Remaining Issues\n- R2-1 [recommended] .ai/live-verify-cases.md:3 — Update stale assertion',
      '.ai/live-verify-cases.md',
    ),
    true,
    'open finding section mentioning cases path should unlock cases edit',
  );

  const runFixerScenario = async ({ allowCases, corruptCases = false }) => {
    const dir = makeTempGitRepo();
    try {
      fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
      const casesRel = '.ai/live-verify-cases.md';
      const casesAbs = path.join(dir, casesRel);
      fs.writeFileSync(
        path.join(dir, '.ai', 'plan.md'),
        makeNewLivePlan({ casesFile: casesRel, drivers: 'orca-browser', affected: 'web' }),
        'utf8',
      );
      makeNewCasesFile(dir, {
        relPath: casesRel,
        cases: [
          '- **E2E-1**: Verify core flow',
          '  - Surface: web',
          '  - Driver: orca-browser',
          '  - Steps: open page',
          '  - Assert: success state is visible',
        ],
      });
      const git = createGitGuard();
      const orca = makeFakeOrca();
      const logger = createLogger(dir, { silent: true });
      let audit2Prompt = '';
      const { deps } = makeLiveDeps({
        dir,
        git,
        orca,
        logger,
        onLiveVerify: async () => {
          const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
          writeLiveReport(dir, obj);
          return { sessionId: 'ses_lv', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
        },
      });
      const baseOpenCode = deps.opencode;
      deps.opencode = async (opts) => {
        if (opts.title === 'Super-Orch fix-1') {
          fs.appendFileSync(path.join(dir, 'app.js'), '// fix1\n', 'utf8');
          fs.writeFileSync(
            casesAbs,
            corruptCases
              ? '# corrupted cases without Test Cases\n'
              : fs.readFileSync(casesAbs, 'utf8').replace('success state is visible', 'success toast is visible'),
            'utf8',
          );
          fs.writeFileSync(
            path.join(dir, '.ai', 'fix-1-response.md'),
            '- [fixed] B1 — updated in app.js\n',
            'utf8',
          );
          return { sessionId: 'ses_fix1', text: 'fixed', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return baseOpenCode(opts);
      };
      const baseAgy = deps.agy;
      deps.agy = async (opts) => {
        if (opts.schemaName === 'audit-1-verdict') {
          fs.writeFileSync(
            path.join(dir, '.ai', 'review-1.md'),
            allowCases
              ? '# Audit 1\n\n## Blocking Issues\n- B1 [blocking] .ai/live-verify-cases.md:4 — Update .ai/live-verify-cases.md missing toast assertion.\n\n## Verdict\nRE_REVIEW\n'
              : '# Audit 1\n\n## Blocking Issues\n- B1 [blocking] app.js:2 — fix logic.\n\n## Verdict\nRE_REVIEW\n',
            'utf8',
          );
          return {
            text: 're_review',
            structuredOutput: {
              verdict: 'RE_REVIEW',
              blocking_count: 1,
              action_items_count: 1,
              needs_human: false,
              summary: 'needs fix',
              key_issues: ['B1 app.js:2'],
            },
            conversationId: 'c_a1',
            durationSec: 1,
            usage: { total_tokens: 20 },
          };
        }
        if (opts.schemaName === 'audit-2-verdict') {
          audit2Prompt = opts.prompt;
          fs.writeFileSync(path.join(dir, '.ai', 'review-2.md'), '# Audit 2\n\n## Verdict\nAPPROVE\n', 'utf8');
          return makeApproveAgyResult({ verdict: 'APPROVE' });
        }
        return baseAgy(opts);
      };
      const config = resolveConfig(dir, {
        slug: allowCases ? (corruptCases ? 'fixer-cases-corrupt' : 'fixer-cases-allowed') : 'fixer-cases-denied',
        maxRefineRounds: 0,
      });
      const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
      assert.equal(state.status, 'completed');
      assert.match(audit2Prompt, /\.ai\/live-verify-cases\.md/);
      const casesAfter = fs.readFileSync(casesAbs, 'utf8');
      const responseAfter = fs.readFileSync(path.join(dir, '.ai', 'fix-1-response.md'), 'utf8');
      return {
        casesAfter,
        responseAfter,
        fix1Info: state.steps.fix_1 || {},
        protectedAiRestoredCount: state.reviewMetrics.protectedAiRestoredCount,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const allowed = await runFixerScenario({ allowCases: true });
  assert.match(allowed.casesAfter, /success toast is visible/);
  assert.match(allowed.responseAfter, /cases-updated/);
  assert.ok(!(allowed.fix1Info.protectedAiRestored || []).includes('.ai/live-verify-cases.md'));

  const corrupt = await runFixerScenario({ allowCases: true, corruptCases: true });
  assert.match(corrupt.casesAfter, /success state is visible/, 'invalid whitelisted cases edit must be restored');
  assert.ok(!corrupt.casesAfter.includes('corrupted cases without Test Cases'));
  assert.ok(!corrupt.responseAfter.includes('cases-updated'), 'invalid cases edit must not record cases-updated');
  assert.ok(corrupt.protectedAiRestoredCount >= 1);

  const denied = await runFixerScenario({ allowCases: false });
  assert.match(denied.casesAfter, /success state is visible/);
  assert.ok(!denied.casesAfter.includes('success toast is visible'), 'non-whitelisted fixer cases edit must be restored');
  assert.ok(!denied.responseAfter.includes('cases-updated'));
  assert.ok((denied.fix1Info.protectedAiRestored || []).includes('.ai/live-verify-cases.md'));
});

test('live_triage: PATCH_TEST_CASES allows legal edits to non-.ai cases file, restores plan metadata, and rejects coverage-reducing deletions', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const casesRel = 'docs/e2e/cases.md';
    const casesAbs = path.join(dir, casesRel);
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({ casesFile: casesRel, drivers: 'orca-browser', affected: 'web' }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      relPath: casesRel,
      cases: [
        '- **E2E-1**: Verify core flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: success state is visible',
      ],
    });
    const originalCases = fs.readFileSync(casesAbs, 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
                summary: 'assertion mismatch',
              })
            : liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
      onLiveFix: async () => {
        fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), 'wrong test case\n', 'utf8');
        return { sessionId: 'ses_lf', text: 'NEED_REPLAN', durationSec: 1, usage: { total_tokens: 10 } };
      },
      onTriage: async () => {
        const planPath = path.join(dir, '.ai', 'plan.md');
        const currentPlan = fs
          .readFileSync(planPath, 'utf8')
          .replace('- **Drivers**: orca-browser', '- **Drivers**: orca-browser, adb')
          .concat('\n## Replan Log\n- triage attempt\n');
        fs.writeFileSync(planPath, currentPlan, 'utf8');
        // Attempt to delete the only web case: coverage guard must reject & restore.
        fs.writeFileSync(
          casesAbs,
          ['# Live Verification Cases', '## Required Human Inputs', '## Test Cases'].join('\n'),
          'utf8',
        );
        return {
          text: 'patched test cases',
          structuredOutput: {
            decision: 'PATCH_TEST_CASES',
            root_cause: 'assertion mismatch',
            scope_changed: false,
            handoff_note: 'update cases',
          },
          conversationId: 'c_triage_custom',
          durationSec: 1,
          usage: { total_tokens: 20 },
        };
      },
    });
    const config = resolveConfig(dir, {
      slug: 'triage-custom-cases',
      liveCasesFile: casesRel,
      maxRefineRounds: 0,
    });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(state.reviewMetrics.sourceGuardTriggered, 0);
    assert.equal(state.steps.live_triage.decision, 'PATCH_TEST_CASES');
    assert.equal(state.steps.live_triage.casesUpdateRejected, true);
    const planAfter = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    assert.match(planAfter, /- \*\*Drivers\*\*: orca-browser\n/);
    assert.ok(!planAfter.includes('orca-browser, adb'));
    assert.match(planAfter, /triage attempt/);
    assert.equal(fs.readFileSync(casesAbs, 'utf8'), originalCases, 'coverage-reducing deletion must be restored');
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 closure fails closed on missing surface/driver, then --resume succeeds with cumulative evidence', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({
        drivers: 'orca-browser, adb',
        affected: 'web, android',
        targetLines: ['app: com.demo.app', 'adb_serial: emulator-5554', 'package: com.demo.app'],
      }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: install and launch',
        '  - Assert: visible',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      probeLiveEnv: () => ({ ok: true, blockedReason: null, humanAction: null, details: {} }),
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'PASS',
                passed_cases: ['E2E-1'],
                passed_count: 1,
                drivers_used: ['orca-browser'],
              })
            : liveResult({
                status: 'PASS',
                passed_cases: ['E2E-1', 'E2E-2'],
                passed_count: 2,
                drivers_used: ['orca-browser', 'adb'],
              });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'closure-gap', maxRefineRounds: 0 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_coverage_gap/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.notEqual(paused.liveVerifyStatus, 'passed');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_coverage_gap');
    assert.deepEqual(paused.liveVerifyNeedsHuman.missingSurfaces, ['android']);
    assert.deepEqual(paused.liveVerifyNeedsHuman.missingDrivers, ['adb']);
    assert.equal(orca.calls.at(-1).unread, true);
    assert.match(orca.calls.at(-1).comment, /\[覆盖缺口\]/);

    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(resumed.state.liveVerifyStatus, 'passed');
    assert.equal(resumed.state.liveVerifyNeedsHuman, null);
    assert.deepEqual(new Set(resumed.state.liveVerifyProgress.passedCases), new Set(['E2E-1', 'E2E-2']));
    assert.deepEqual(new Set(resumed.state.liveVerifyProgress.driversUsed), new Set(['orca-browser', 'adb']));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 ENV_BLOCKED resume accumulates passedCases/driversUsed across multi-driver attempts', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({
        drivers: 'orca-browser, adb',
        affected: 'web, android',
        targetLines: ['app: com.demo.app', 'adb_serial: emulator-5554', 'package: com.demo.app'],
      }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: install and launch',
        '  - Assert: visible',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    let secondPrompt = '';
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      probeLiveEnv: () => ({ ok: true, blockedReason: null, humanAction: null, details: {} }),
      onLiveVerify: async (opts) => {
        liveIndex += 1;
        if (liveIndex === 1) {
          const obj = liveResult({
            status: 'ENV_BLOCKED',
            passed_count: 1,
            blocked_count: 1,
            passed_cases: ['E2E-1'],
            pending_cases: ['E2E-2'],
            drivers_used: ['orca-browser'],
            blocked_reason: 'QR login required',
            human_action: '请扫码登录测试账号',
          });
          writeLiveReport(dir, obj);
          return { sessionId: 'ses_lv_1', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
        }
        secondPrompt = opts.prompt;
        const obj = liveResult({
          status: 'PASS',
          passed_count: 1,
          passed_cases: ['E2E-2'],
          pending_cases: [],
          drivers_used: ['adb'],
        });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_2', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'multi-driver-env', maxRefineRounds: 0 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_env_blocked/,
    );
    const paused = loadState(dir);
    assert.deepEqual(paused.liveVerifyProgress.passedCases, ['E2E-1']);
    assert.deepEqual(paused.liveVerifyProgress.driversUsed, ['orca-browser']);
    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(resumed.state.status, 'completed');
    assert.match(secondPrompt, /E2E-1/);
    assert.match(secondPrompt, /E2E-2/);
    assert.match(secondPrompt, /Previously used drivers_used: orca-browser/);
    assert.deepEqual(new Set(resumed.state.liveVerifyProgress.passedCases), new Set(['E2E-1', 'E2E-2']));
    assert.deepEqual(new Set(resumed.state.liveVerifyProgress.driversUsed), new Set(['orca-browser', 'adb']));
    assert.equal(resumed.state.liveVerifyStatus, 'passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: live_fix code changes reset driversUsed so stale driver evidence cannot close coverage', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({
        drivers: 'orca-browser, adb',
        affected: 'web, android',
        targetLines: ['app: com.demo.app', 'adb_serial: emulator-5554', 'package: com.demo.app'],
      }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: install and launch',
        '  - Assert: visible',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      probeLiveEnv: () => ({ ok: true, blockedReason: null, humanAction: null, details: {} }),
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
                drivers_used: ['orca-browser', 'adb'],
              })
            : liveResult({
                status: 'PASS',
                passed_count: 2,
                passed_cases: ['E2E-1', 'E2E-2'],
                drivers_used: ['orca-browser'],
              });
        writeLiveReport(dir, obj);
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
      onLiveFix: async () => {
        fs.appendFileSync(path.join(dir, 'app.js'), '// live fix changes code\n', 'utf8');
        fs.writeFileSync(path.join(dir, '.ai', 'live-fix-response.md'), '- fixed\n', 'utf8');
        return { sessionId: 'ses_lf', text: 'fixed', durationSec: 1, usage: { total_tokens: 10 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'live-fix-reset-drivers', maxRefineRounds: 0 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_coverage_gap/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_coverage_gap');
    assert.deepEqual(paused.liveVerifyNeedsHuman.missingDrivers, ['adb']);
    assert.deepEqual(paused.liveVerifyProgress.driversUsed, ['orca-browser']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-verify: waitForHumanAction handles Enter/q/EOF/timeout/non-TTY/abort and cleans listeners/timers', async () => {
  const makeFakeStreams = ({ tty = true } = {}) => {
    const stdin = new EventEmitter();
    stdin.isTTY = tty;
    stdin.resume = () => {};
    stdin.pause = () => {};
    const writes = [];
    const stdout = {
      isTTY: tty,
      write: (chunk) => {
        writes.push(String(chunk));
        return true;
      },
    };
    return { stdin, stdout, writes };
  };
  const missingItems = [{ kind: 'env', key: 'API_TOKEN', description: 'local API token' }];

  const nonTty = makeFakeStreams({ tty: false });
  assert.deepEqual(
    await waitForHumanAction({
      humanAction: 'do something',
      inputsFile: '.ai/live-inputs.local.env',
      missingItems,
      timeoutMs: 100,
      stdin: nonTty.stdin,
      stdout: nonTty.stdout,
    }),
    { action: 'non_tty' },
  );
  assert.equal(nonTty.writes.length, 0);

  const enter = makeFakeStreams();
  const enterPromise = waitForHumanAction({
    humanAction: '请扫码登录',
    inputsFile: '.ai/live-inputs.local.env',
    missingItems,
    timeoutMs: 0,
    stdin: enter.stdin,
    stdout: enter.stdout,
  });
  const prompt = enter.writes.join('');
  assert.match(prompt, /请扫码登录/);
  assert.match(prompt, /\.ai\/live-inputs\.local\.env/);
  assert.match(prompt, /API_TOKEN/);
  assert.equal(enter.stdin.listenerCount('data'), 1);
  enter.stdin.emit('data', '\r');
  assert.deepEqual(await enterPromise, { action: 'continue' });
  assert.equal(enter.stdin.listenerCount('data'), 0);
  assert.equal(enter.stdin.listenerCount('end'), 0);

  const q = makeFakeStreams();
  const qPromise = waitForHumanAction({ humanAction: 'x', timeoutMs: 0, stdin: q.stdin, stdout: q.stdout });
  q.stdin.emit('data', 'q\n');
  assert.deepEqual(await qPromise, { action: 'quit' });

  const eof = makeFakeStreams();
  const eofPromise = waitForHumanAction({ humanAction: 'x', timeoutMs: 0, stdin: eof.stdin, stdout: eof.stdout });
  eof.stdin.emit('end');
  assert.deepEqual(await eofPromise, { action: 'quit' });

  const timeout = makeFakeStreams();
  assert.deepEqual(
    await waitForHumanAction({
      humanAction: 'x',
      timeoutMs: 15,
      stdin: timeout.stdin,
      stdout: timeout.stdout,
    }),
    { action: 'timeout' },
  );
  assert.equal(timeout.stdin.listenerCount('data'), 0);

  const abortController = new AbortController();
  const abort = makeFakeStreams();
  const abortPromise = waitForHumanAction({
    humanAction: 'x',
    timeoutMs: 1000,
    stdin: abort.stdin,
    stdout: abort.stdout,
    signal: abortController.signal,
  });
  abortController.abort();
  assert.deepEqual(await abortPromise, { action: 'quit' });
  assert.equal(abort.stdin.listenerCount('data'), 0);

  const ctrlC = makeFakeStreams();
  const ctrlCPromise = waitForHumanAction({ humanAction: 'x', timeoutMs: 0, stdin: ctrlC.stdin, stdout: ctrlC.stdout });
  ctrlC.stdin.emit('data', '\x03');
  assert.deepEqual(await ctrlCPromise, { action: 'quit' });

  // Explicit isTTY=false disables waiting even if fake streams claim TTY.
  const disabled = makeFakeStreams({ tty: true });
  assert.deepEqual(
    await waitForHumanAction({
      humanAction: 'x',
      isTTY: false,
      stdin: disabled.stdin,
      stdout: disabled.stdout,
    }),
    { action: 'non_tty' },
  );
});

test('pipeline: Stage 7 TTY ENV_BLOCKED releases resource lock, waits for Enter, reloads inputs and resumes without consuming live_fix rounds', async () => {
  const dir = makeTempGitRepo();
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-wait-lock-'));
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({
        drivers: 'adb',
        affected: 'android',
        targetLines: ['app: com.demo.app', 'adb_serial: emulator-5554', 'package: com.demo.app'],
      }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Android real UI flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: build APK, install and launch on emulator-5554',
        '  - Assert: home screen renders',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveIndex = 0;
    const stdin = new EventEmitter();
    stdin.isTTY = true;
    stdin.resume = () => {};
    stdin.pause = () => {};
    const outChunks = [];
    let lockAbsentDuringWait = false;
    let stateDuringWait = null;
    let emittedEnter = false;
    const stdout = {
      isTTY: true,
      write: (chunk) => {
        const text = String(chunk);
        outChunks.push(text);
        if (!emittedEnter && text.includes('需要人工操作')) {
          emittedEnter = true;
          setTimeout(() => {
            const lockPath = path.join(lockDir, 'adb-emulator-5554.lock');
            lockAbsentDuringWait = !fs.existsSync(lockPath);
            stateDuringWait = loadState(dir);
            stdin.emit('data', '\r');
          }, 0);
        }
        return true;
      },
    };
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      lockDir,
      lockWaitMs: 20,
      lockPollMs: 5,
      probeLiveEnv: () => ({ ok: true, blockedReason: null, humanAction: null, details: {} }),
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'ENV_BLOCKED',
                passed_count: 0,
                blocked_count: 1,
                passed_cases: [],
                pending_cases: ['E2E-1'],
                drivers_used: ['adb'],
                blocked_reason: 'QR login required',
                human_action: '请扫码登录测试账号',
              })
            : liveResult({
                status: 'PASS',
                passed_count: 1,
                passed_cases: ['E2E-1'],
                pending_cases: [],
                drivers_used: ['adb'],
              });
        writeLiveReport(dir, obj, { topText: liveIndex === 1 ? 'Human Action: 请扫码登录测试账号' : '' });
        return { sessionId: `ses_lv_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    deps.stdin = stdin;
    deps.stdout = stdout;
    deps.isTTY = true;
    const config = resolveConfig(dir, {
      slug: 'stage7-wait-enter',
      maxRefineRounds: 0,
      liveHumanWaitTimeoutMs: 5000,
    });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(liveIndex, 2);
    assert.equal(lockAbsentDuringWait, true, 'resource lock must be released while waiting for human input');
    assert.ok(stateDuringWait);
    assert.equal(stateDuringWait.status, 'needs_human');
    assert.equal(stateDuringWait.liveVerifyWait.active, true);
    assert.equal(stateDuringWait.liveVerifyNeedsHuman.kind, 'live_verify_env_blocked');
    assert.equal(stateDuringWait.currentStep, 'live_verify');
    const promptText = outChunks.join('');
    assert.match(promptText, /请扫码登录测试账号/);
    assert.match(promptText, /\.ai\/live-inputs\.local\.env/);
    assert.match(promptText, /按 Enter 继续重试/);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.attempts, 2);
    assert.deepEqual(state.liveVerifyProgress.passedCases, ['E2E-1']);
    assert.equal(state.liveVerifyWait.action, 'continue');
    assert.equal(state.liveVerifyNeedsHuman, null);
    assert.equal(state.liveVerifyStatus, 'passed');
    assert.equal(fs.existsSync(path.join(lockDir, 'adb-emulator-5554.lock')), false);
  } finally {
    releaseAllActiveResourceLocks();
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 wait timeout honors config.liveHumanWaitTimeoutMs and exits needs_human for later --resume', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let waitParams = null;
    const { deps, opencodeCalls } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({
          status: 'ENV_BLOCKED',
          passed_count: 0,
          blocked_count: 1,
          passed_cases: [],
          pending_cases: ['E2E-1'],
          drivers_used: ['orca-browser'],
          blocked_reason: 'login required',
          human_action: '请完成登录',
        });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_blocked', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    deps.waitForHumanInput = async (params) => {
      waitParams = params;
      return { action: 'timeout' };
    };
    const config = resolveConfig(dir, {
      slug: 'stage7-wait-timeout',
      maxRefineRounds: 0,
      liveHumanWaitTimeoutMs: 12345,
    });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /live_verify_env_blocked/,
    );
    assert.equal(waitParams.timeoutMs, 12345);
    assert.equal(waitParams.humanAction, '请完成登录');
    assert.equal(waitParams.inputsFile, '.ai/live-inputs.local.env');
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyWait.active, false);
    assert.equal(paused.liveVerifyWait.action, 'timeout');
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_env_blocked');
    assert.deepEqual(paused.liveVerifyProgress.pendingCases, ['E2E-1']);
    assert.equal(paused.liveVerifyProgress.fixRoundsRun, 0);
    assert.ok(!paused.completedSteps.includes('live_verify'));
    assert.equal(opencodeCalls.filter((c) => c.title.startsWith('Super-Orch live_verify')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive/CLI: local inputs never archived or cleaned; --init-plan scaffolds cases template, rejects reserved paths, and --status exposes coverage/gate/wait fields', () => {
  const dir = makeTempGitRepo();
  const dir2 = makeTempGitRepo();
  const dir3 = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'live-verify-cases.md'), '# cases\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'live-inputs.local.env'), 'API_TOKEN=secret-never-archive\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'e2e-report.md'), '# report\n', 'utf8');
    const archived = archiveRunArtifacts(dir, {
      slug: 'archive-local',
      now: new Date(2026, 11, 22, 10, 0, 0),
      liveCasesFile: '.ai/live-verify-cases.md',
    });
    assert.ok(archived.copied.includes('live-verify-cases.md'));
    assert.ok(!archived.copied.includes('live-inputs.local.env'));
    assert.equal(fs.existsSync(path.join(dir, '.ai', archived.relativeArchiveDir, 'live-inputs.local.env')), false);
    cleanStaleRunArtifacts(dir);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-inputs.local.env')), true);
    assert.match(fs.readFileSync(path.join(dir, '.ai', 'live-inputs.local.env'), 'utf8'), /secret-never-archive/);

    const cli = path.resolve('bin/super-orch.mjs');
    const initOutput = execFileSync(process.execPath, [cli, '--init-plan'], { cwd: dir2, encoding: 'utf8' });
    assert.match(initOutput, /Created/);
    const scaffoldPlan = fs.readFileSync(path.join(dir2, '.ai', 'plan.md'), 'utf8');
    assert.match(scaffoldPlan, /## Live Verification Plan/);
    assert.match(scaffoldPlan, /Test Cases File/);
    const scaffoldCases = fs.readFileSync(path.join(dir2, '.ai', 'live-verify-cases.md'), 'utf8');
    assert.match(scaffoldCases, /## Required Human Inputs/);
    assert.match(scaffoldCases, /## Test Cases/);
    assert.match(scaffoldCases, /Surface: web/);
    assert.match(LIVE_CASES_TEMPLATE, /ACK_/);

    fs.writeFileSync(path.join(dir2, '.ai', 'plan.md'), '# CUSTOM PLAN MARKER\n', 'utf8');
    fs.writeFileSync(path.join(dir2, '.ai', 'live-verify-cases.md'), '# CUSTOM CASES MARKER\n', 'utf8');
    execFileSync(process.execPath, [cli, '--init-plan'], { cwd: dir2, encoding: 'utf8' });
    assert.equal(fs.readFileSync(path.join(dir2, '.ai', 'plan.md'), 'utf8'), '# CUSTOM PLAN MARKER\n');
    assert.equal(fs.readFileSync(path.join(dir2, '.ai', 'live-verify-cases.md'), 'utf8'), '# CUSTOM CASES MARKER\n');

    assert.throws(
      () =>
        execFileSync(process.execPath, [cli, '--init-plan', '--live-cases-file', '.ai/plan.md'], {
          cwd: dir3,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      (err) => err.status !== 0 && /Invalid live cases file path/.test(String(err.stderr || '')),
    );
    assert.equal(fs.existsSync(path.join(dir3, '.ai', 'plan.md')), false);

    const statusDir = makeTempGitRepo();
    try {
      fs.mkdirSync(path.join(statusDir, '.ai'), { recursive: true });
      const plan = makeNewLivePlan({ drivers: 'orca-browser, adb', affected: 'web, android' });
      fs.writeFileSync(path.join(statusDir, '.ai', 'plan.md'), plan, 'utf8');
      makeNewCasesFile(statusDir, {
        cases: [
          '- **E2E-1**: Web flow',
          '  - Surface: web',
          '  - Driver: orca-browser',
          '  - Steps: open',
          '  - Assert: visible',
        ],
      });
      fs.writeFileSync(
        path.join(statusDir, '.ai', 'state.json'),
        JSON.stringify({
          status: 'needs_human',
          currentStep: 'live_verify',
          completedSteps: ['plan'],
          config: resolveConfig(statusDir, { liveCasesFile: '.ai/live-verify-cases.md' }),
          inputGateNeedsHuman: {
            at: new Date().toISOString(),
            missingEnvKeys: ['API_TOKEN'],
            missingManualTasks: ['qr-login'],
            inputsFile: '.ai/live-inputs.local.env',
            casesFile: '.ai/live-verify-cases.md',
          },
          liveVerifyWait: { active: false, action: 'timeout', timeoutMs: 600000 },
          liveVerifyNeedsHuman: { kind: 'live_verify_env_blocked', humanAction: 'login' },
          liveVerifyProgress: { passedCases: ['E2E-1'], pendingCases: [], driversUsed: ['orca-browser'] },
          calls: [],
          updatedAt: new Date().toISOString(),
        }),
        'utf8',
      );
      const statusOut = execFileSync(process.execPath, [cli, '--status'], {
        cwd: statusDir,
        encoding: 'utf8',
      });
      const statusJson = JSON.parse(statusOut.trim());
      assert.equal(statusJson.liveCasesFile, '.ai/live-verify-cases.md');
      assert.equal(statusJson.liveVerifyCoverage.ok, false);
      assert.deepEqual(statusJson.liveVerifyCoverage.missingSurfaces, ['android']);
      assert.deepEqual(statusJson.inputGateNeedsHuman.missingEnvKeys, ['API_TOKEN']);
      assert.equal(statusJson.liveVerifyWait.action, 'timeout');
      assert.ok(!statusOut.includes('API_TOKEN='));
    } finally {
      fs.rmSync(statusDir, { recursive: true, force: true });
    }

    const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.ok(help.includes('--live-cases-file'));
    assert.ok(help.includes('--live-human-wait-timeout'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

test('stats: input gate pause and Stage 7 wait counts are derived compatibly without leaking values', () => {
  const state = {
    status: 'completed',
    inputGatePauseCount: 2,
    liveVerifyStatus: 'passed',
    liveVerifyProgress: { phase: 'done', attempts: 2, passedCases: ['E2E-1'], waitCount: 3, driversUsed: ['orca-browser'] },
    calls: [],
    steps: {},
  };
  const metrics = computeLiveVerifyMetrics(state);
  assert.equal(metrics.inputGatePauseCount, 2);
  assert.equal(metrics.liveVerifyWaitCount, 3);
  const derived = computeLiveVerifyMetrics({
    status: 'needs_human',
    steps: { input_gate: { status: 'needs_human' } },
    liveVerifyProgress: { waitCount: 1 },
    calls: [],
  });
  assert.equal(derived.inputGatePauseCount, 1);
  assert.equal(derived.liveVerifyWaitCount, 1);
});

test('review fix B1: Android-exempt plans bypass adb probing in preflight, input_gate, and Stage 7 probe', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const plan = makeNewLivePlan({
      casesFile: '.ai/live-verify-cases.md',
      drivers: 'orca-browser',
      affected: 'web, android',
      exemptions: 'android — no emulator available this round',
    });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), plan, 'utf8');
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
      ],
    });

    const direct = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: {
        drivers: ['orca-browser'],
        affectedSurfaces: ['web', 'android'],
        surfaceExemptions: [{ surface: 'android', reason: 'no emulator available this round', valid: true }],
      },
      orca: { available: true },
      execSyncFn: () => {
        throw new Error('adb must not be invoked for exempted android surface');
      },
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.details.adb, null);

    const preflight = preflightPlan(dir, plan, resolveConfig(dir), {
      probeLiveEnv: () => {
        throw new Error('android probe must not run for exempted android surface');
      },
    });
    assert.equal(preflight.liveVerifyReady, true);
    assert.equal(preflight.androidProbe, null);

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const probeDrivers = [];
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      probeLiveEnv: ({ planInfo }) => {
        probeDrivers.push([...(planInfo.drivers || [])]);
        return { ok: true, blockedReason: null, humanAction: null, details: {} };
      },
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_exempt', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'android-exempt', maxRefineRounds: 0 });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(state.liveVerifyStatus, 'passed');
    assert.ok(probeDrivers.length >= 1);
    assert.ok(probeDrivers.every((drivers) => !drivers.includes('adb')), 'adb must not be probed for exempted android');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix B2: resume after failure and PATCH_TEST_CASES reset stale driversUsed/passedCases', async () => {
  const makePlanAndCases = (dir) => {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({
        casesFile: '.ai/live-verify-cases.md',
        drivers: 'orca-browser, adb',
        affected: 'web, android',
      }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: build install launch',
        '  - Assert: visible',
      ],
    });
  };

  const dir1 = makeTempGitRepo();
  try {
    makePlanAndCases(dir1);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir1, { silent: true });
    let liveIndex = 0;
    const { deps } = makeLiveDeps({
      dir: dir1,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 0,
                failed_count: 1,
                passed_cases: [],
                failed_cases: ['E2E-1'],
                drivers_used: ['adb'],
              })
            : liveResult({
                status: 'PASS',
                passed_count: 2,
                passed_cases: ['E2E-1', 'E2E-2'],
                drivers_used: ['orca-browser'],
              });
        writeLiveReport(dir1, obj);
        return { sessionId: `ses_b2_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir1, { slug: 'b2-resume-reset', maxRefineRounds: 0, maxLiveFixRounds: 0 });
    await assert.rejects(() => runPipeline({ cwd: dir1, config, mode: 'from-plan', deps }), /live_verify_failed/);
    const paused1 = loadState(dir1);
    assert.deepEqual(paused1.liveVerifyProgress.driversUsed, ['adb']);
    await assert.rejects(
      () => runPipeline({ cwd: dir1, config, resume: true, deps }),
      /live_verify_coverage_gap|coverage_gap/,
    );
    const pausedAfterResume = loadState(dir1);
    assert.equal(pausedAfterResume.liveVerifyNeedsHuman.kind, 'live_verify_coverage_gap');
    assert.ok(!pausedAfterResume.liveVerifyProgress.driversUsed.includes('adb'), 'stale adb driver must not survive resume');
    assert.deepEqual(pausedAfterResume.liveVerifyProgress.driversUsed, ['orca-browser']);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  const dir2 = makeTempGitRepo();
  try {
    makePlanAndCases(dir2);
    const casesAbs = path.join(dir2, '.ai', 'live-verify-cases.md');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir2, { silent: true });
    let liveIndex = 0;
    const { deps } = makeLiveDeps({
      dir: dir2,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        liveIndex += 1;
        const obj =
          liveIndex === 1
            ? liveResult({
                status: 'FAIL',
                passed_count: 1,
                failed_count: 1,
                passed_cases: ['E2E-1'],
                failed_cases: ['E2E-2'],
                drivers_used: ['orca-browser', 'adb'],
              })
            : liveResult({
                status: 'PASS',
                passed_count: 2,
                passed_cases: ['E2E-1', 'E2E-2'],
                drivers_used: ['orca-browser'],
              });
        writeLiveReport(dir2, obj);
        return { sessionId: `ses_b2_triage_${liveIndex}`, text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
      onLiveFix: async () => {
        fs.writeFileSync(path.join(dir2, '.ai', 'blocker.md'), 'Test case expects wrong copy.\n', 'utf8');
        return { sessionId: 'ses_lf_b2', text: 'Not a code bug\nNEED_REPLAN', durationSec: 1, usage: { total_tokens: 10 } };
      },
      onTriage: async () => {
        fs.writeFileSync(
          casesAbs,
          fs.readFileSync(casesAbs, 'utf8').replace('- Assert: visible', '- Assert: visible after patch'),
          'utf8',
        );
        return {
          text: 'patched test cases',
          structuredOutput: { decision: 'PATCH_TEST_CASES', root_cause: 'wrong copy', scope_changed: true, handoff_note: 'update' },
          conversationId: 'c_triage_b2',
          durationSec: 1,
          usage: { total_tokens: 20 },
        };
      },
    });
    const config = resolveConfig(dir2, { slug: 'b2-triage-reset', maxRefineRounds: 0, maxLiveFixRounds: 1 });
    await assert.rejects(() => runPipeline({ cwd: dir2, config, mode: 'from-plan', deps }), /coverage_gap|Live Verify paused/);
    const paused = loadState(dir2);
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_coverage_gap');
    assert.deepEqual(paused.liveVerifyProgress.driversUsed, ['orca-browser']);
    assert.ok((paused.liveVerifyNeedsHuman.missingDrivers || []).includes('adb'));
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('review fix B4: pre-implement input_gate blocks missing cases file, path conflict, and uncovered surfaces', async () => {
  const setPlan = (dir, plan) => {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), plan, 'utf8');
  };
  const scenarios = [
    {
      name: 'missing cases file',
      setup: (dir) => {
        setPlan(dir, makeNewLivePlan({ casesFile: '.ai/live-verify-cases.md', drivers: 'orca-browser', affected: 'web' }));
      },
      overrides: {},
    },
    {
      name: 'path conflict',
      setup: (dir) => {
        setPlan(dir, makeNewLivePlan({ casesFile: '.ai/live-verify-cases.md', drivers: 'orca-browser', affected: 'web' }));
        makeNewCasesFile(dir, { relPath: '.ai/live-verify-cases.md' });
      },
      overrides: { liveCasesFile: 'docs/e2e/cases.md' },
    },
    {
      name: 'uncovered android surface',
      setup: (dir) => {
        setPlan(
          dir,
          makeNewLivePlan({
            casesFile: '.ai/live-verify-cases.md',
            drivers: 'orca-browser, adb',
            affected: 'web, android',
          }),
        );
        makeNewCasesFile(dir);
      },
      overrides: {},
    },
  ];
  for (const scenario of scenarios) {
    const dir = makeTempGitRepo();
    try {
      scenario.setup(dir);
      const git = createGitGuard();
      const orca = makeFakeOrca();
      const logger = createLogger(dir, { silent: true });
      let bellCount = 0;
      logger.bell = () => {
        bellCount += 1;
      };
      const { deps, opencodeCalls } = makeLiveDeps({
        dir,
        git,
        orca,
        logger,
        onLiveVerify: async () => {
          throw new Error('live_verify must not run when input_gate blocks');
        },
      });
      const config = resolveConfig(dir, {
        slug: `gate-block-${scenario.name.replace(/\W+/g, '-')}`,
        maxRefineRounds: 0,
        ...scenario.overrides,
      });
      await assert.rejects(
        () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
        /Pre-implement human input gate not ready/,
        scenario.name,
      );
      const paused = loadState(dir);
      assert.equal(paused.status, 'needs_human', scenario.name);
      assert.equal(paused.currentStep, 'input_gate', scenario.name);
      assert.ok(
        Array.isArray(paused.inputGateNeedsHuman.missingCoverageNotes) &&
          paused.inputGateNeedsHuman.missingCoverageNotes.length > 0,
        scenario.name,
      );
      assert.ok(!opencodeCalls.some((c) => c.title === 'Super-Orch implement'), scenario.name);
      assert.equal(bellCount, 0, `${scenario.name}: successful native Orca hook must suppress redundant BEL`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('review fix R1: Stage 7 still-missing inputs refresh notification and non-TTY wait does not count', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({ casesFile: '.ai/live-verify-cases.md', drivers: 'orca-browser', affected: 'web' }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      inputs: ['- env: E2E_WAIT_TOKEN (required, secret) — wait token'],
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        fs.rmSync(path.join(dir, '.ai', 'live-inputs.local.env'), { force: true });
        const obj = liveResult({
          status: 'ENV_BLOCKED',
          passed_count: 0,
          blocked_count: 1,
          passed_cases: [],
          pending_cases: ['E2E-1'],
          drivers_used: ['orca-browser'],
          blocked_reason: 'login required',
          human_action: '请扫码登录测试账号',
        });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_r1_missing', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    deps.isTTY = true;
    deps.waitForHumanInput = async () => ({ action: 'continue' });
    fs.writeFileSync(path.join(dir, '.ai', 'live-inputs.local.env'), 'E2E_WAIT_TOKEN=initial-secret-token\n', 'utf8');
    const config = resolveConfig(dir, { slug: 'r1-missing', maxRefineRounds: 0, liveHumanWaitTimeoutMs: 1000 });
    await assert.rejects(() => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }), /live_verify_env_blocked/);
    const paused = loadState(dir);
    assert.equal(paused.liveVerifyNeedsHuman.kind, 'live_verify_env_blocked');
    assert.match(paused.liveVerifyNeedsHuman.comment, /E2E_WAIT_TOKEN/);
    assert.match(paused.liveVerifyNeedsHuman.comment, /仍缺少输入/);
    assert.match(orca.calls.at(-1).comment || '', /E2E_WAIT_TOKEN/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const dir2 = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir2, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir2, '.ai', 'plan.md'), makeLivePlan(), 'utf8');
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir2, { silent: true });
    const { deps } = makeLiveDeps({
      dir: dir2,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({
          status: 'ENV_BLOCKED',
          passed_count: 0,
          blocked_count: 1,
          passed_cases: [],
          pending_cases: ['E2E-1'],
          drivers_used: ['orca-browser'],
          blocked_reason: 'login required',
          human_action: '请完成登录',
        });
        writeLiveReport(dir2, obj);
        return { sessionId: 'ses_r1_nontty', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    deps.isTTY = false;
    const config = resolveConfig(dir2, { slug: 'r1-nontty', maxRefineRounds: 0 });
    await assert.rejects(() => runPipeline({ cwd: dir2, config, mode: 'from-plan', deps }), /live_verify_env_blocked/);
    const paused = loadState(dir2);
    assert.equal(paused.liveVerifyWait.action, 'non_tty');
    assert.equal(paused.liveVerifyProgress.waitCount, 0);
    const logText = fs.readFileSync(path.join(dir2, '.ai', 'run.log'), 'utf8');
    assert.ok(!logText.includes('正在终端等待人工操作'), 'non-TTY must not emit interactive wait instructions');
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('review fix R2: newly declared non-.ai cases files do not trip source guard in Stage 1 or refine-answer', async () => {
  const dir1 = makeTempGitRepo();
  try {
    const casesRel = 'docs/e2e/cases.md';
    makeNewCasesFile(dir1, {
      relPath: casesRel,
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
      ],
    });
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir1, { silent: true });
    const { deps } = makeLiveDeps({
      dir: dir1,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        writeLiveReport(dir1, obj);
        return { sessionId: 'ses_r2_plan', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const baseAgy = deps.agy;
    deps.agy = async (opts) => {
      if (!opts.schemaName) {
        fs.mkdirSync(path.join(dir1, '.ai'), { recursive: true });
        fs.writeFileSync(
          path.join(dir1, '.ai', 'plan.md'),
          makeNewLivePlan({ casesFile: casesRel, drivers: 'orca-browser', affected: 'web' }),
          'utf8',
        );
        return { text: 'planned', structuredOutput: null, conversationId: 'c_plan', durationSec: 1, usage: { total_tokens: 10 } };
      }
      return baseAgy(opts);
    };
    const config = resolveConfig(dir1, { slug: 'r2-stage1', maxRefineRounds: 0, prd: false });
    const { state } = await runPipeline({ cwd: dir1, config, mode: 'task', task: 'Implement feature', deps });
    assert.equal(state.status, 'completed');
    assert.equal(state.reviewMetrics.sourceGuardTriggered, 0, 'dirty pre-existing custom cases file must not trip Stage 1 guard');
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  const dir2 = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir2, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir2, '.ai', 'plan.md'),
      makeNewLivePlan({
        casesFile: '.ai/live-verify-cases.md',
        drivers: 'orca-browser',
        affected: 'web',
        openQuestions: '- Q1 [OPEN] (blocking): Pick final cases file path',
      }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir2, { silent: true });
    const { deps } = makeLiveDeps({
      dir: dir2,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        writeLiveReport(dir2, obj);
        return { sessionId: 'ses_r2_ans', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const baseAgy = deps.agy;
    deps.agy = async (opts) => {
      if (opts.schemaName?.startsWith('refine-answer')) {
        const planPath = path.join(dir2, '.ai', 'plan.md');
        const nextPlan = fs
          .readFileSync(planPath, 'utf8')
          .replace('**Test Cases File**: `.ai/live-verify-cases.md`', '**Test Cases File**: `docs/e2e/cases.md`')
          .replace(/Q1 \[OPEN\][^\n]*/, 'Q1: [RESOLVED] use docs/e2e/cases.md');
        fs.writeFileSync(planPath, nextPlan, 'utf8');
        makeNewCasesFile(dir2, {
          relPath: 'docs/e2e/cases.md',
          cases: [
            '- **E2E-1**: Web flow',
            '  - Surface: web',
            '  - Driver: orca-browser',
            '  - Steps: open',
            '  - Assert: visible',
          ],
        });
        return {
          text: 'locked',
          structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked' },
          conversationId: 'c_r2_ans',
          durationSec: 1,
          usage: { total_tokens: 20 },
        };
      }
      return baseAgy(opts);
    };
    const config = resolveConfig(dir2, { slug: 'r2-refine-answer', maxRefineRounds: 1 });
    const { state } = await runPipeline({ cwd: dir2, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(state.reviewMetrics.sourceGuardTriggered, 0, 'newly declared non-.ai cases file must not trip refine-answer guard');
    assert.equal(fs.existsSync(path.join(dir2, 'docs', 'e2e', 'cases.md')), true);
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('review fix R4: probe checks cases-file readability and parseRequiredHumanInputs accepts Markdown formatting', () => {
  const dir = makeTempGitRepo();
  try {
    const missingCases = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: {
        drivers: ['orca-browser'],
        casesFileRelPath: '.ai/live-verify-cases.md',
        casesFileAbsPath: path.join(dir, '.ai', 'live-verify-cases.md'),
        casesFileMissing: true,
      },
      orca: { available: true },
      execSyncFn: () => {
        throw new Error('should not run adb');
      },
    });
    assert.equal(missingCases.ok, false);
    assert.equal(missingCases.blockedReason, 'cases_file_missing');

    const unreadableCases = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: {
        drivers: ['orca-browser'],
        casesFileRelPath: 'docs/e2e/missing-cases.md',
        casesFileAbsPath: path.join(dir, 'docs', 'e2e', 'missing-cases.md'),
      },
      orca: { available: true },
      execSyncFn: () => {
        throw new Error('should not run adb');
      },
    });
    assert.equal(unreadableCases.ok, false);
    assert.equal(unreadableCases.blockedReason, 'cases_file_missing');

    const invalidCases = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: { drivers: ['orca-browser'], casesFileInvalid: true, casesFileRelPath: '../escape.md' },
      orca: { available: true },
      execSyncFn: () => {
        throw new Error('should not run adb');
      },
    });
    assert.equal(invalidCases.ok, false);
    assert.equal(invalidCases.blockedReason, 'cases_file_invalid');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const parsed = parseRequiredHumanInputs(
    [
      '## Required Human Inputs',
      '- env: `API_TOKEN` (required, secret) — backticked key',
      '- **env**: `OPTIONAL_FLAG` (optional, plain) — bold label and backticked key',
      '- **manual**: `qr-login` (required) — bold manual with backticked id',
    ].join('\n'),
  );
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.env.map((e) => e.key), ['API_TOKEN', 'OPTIONAL_FLAG']);
  assert.equal(parsed.env[0].required, true);
  assert.equal(parsed.env[0].secret, true);
  assert.equal(parsed.env[1].required, false);
  assert.equal(parsed.manual.length, 1);
  assert.equal(parsed.manual[0].id, 'qr-login');
  assert.equal(parsed.manual[0].ackKey, 'ACK_QR_LOGIN');
});

test('review fix R5: report source guard runs before protected cases-file restore', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const casesRel = 'docs/e2e/cases.md';
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({ casesFile: casesRel, drivers: 'orca-browser', affected: 'web' }),
      'utf8',
    );
    makeNewCasesFile(dir, {
      relPath: casesRel,
      cases: [
        '- **E2E-1**: Web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: visible',
      ],
    });
    const casesAbs = path.join(dir, casesRel);
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_r5', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const baseOpenCode = deps.opencode;
    deps.opencode = async (opts) => {
      if (opts.title === 'Super-Orch report') {
        fs.writeFileSync(casesAbs, '# report tampered cases\n', 'utf8');
        return baseOpenCode(opts);
      }
      return baseOpenCode(opts);
    };
    const config = resolveConfig(dir, { slug: 'r5-report-guard', liveCasesFile: casesRel, maxRefineRounds: 0 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /modified repository files outside \.ai\/ during report generation/,
    );
    const state = loadState(dir);
    assert.equal(state.reviewMetrics.sourceGuardTriggered, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-assets: --init-live scaffolds idempotent .live-tests skeleton, git exclude, and --status fields', () => {
  const dir = makeTempGitRepo();
  try {
    const cli = path.resolve('bin/super-orch.mjs');
    const out1 = execFileSync(process.execPath, [cli, '--init-live'], { cwd: dir, encoding: 'utf8' });
    assert.match(out1, /Live tests scaffold ready/);
    for (const rel of [
      '.live-tests/.gitignore',
      '.live-tests/config.json',
      '.live-tests/accounts.json',
      '.live-tests/profiles.example.env',
      '.live-tests/fixtures/manifest.json',
      '.live-tests/fixtures/reference/.gitkeep',
      '.live-tests/fixtures/generated/.gitkeep',
      '.live-tests/suites/smoke.md',
      '.live-tests/suites/core-flows.md',
      '.live-tests/suites/branches/.gitkeep',
      '.live-tests/suites/regressions/.gitkeep',
      '.live-tests/local/.gitkeep',
    ]) {
      assert.equal(fs.existsSync(path.join(dir, rel)), true, `${rel} should exist`);
    }
    assert.match(fs.readFileSync(path.join(dir, '.live-tests', '.gitignore'), 'utf8'), /^local\/$/m);
    assert.match(fs.readFileSync(path.join(dir, '.live-tests', '.gitignore'), 'utf8'), /\*\.local\.env/);
    const configJson = JSON.parse(fs.readFileSync(path.join(dir, '.live-tests', 'config.json'), 'utf8'));
    assert.equal(configJson.fixtureMaxBytes, 1048576);
    const accountsJson = JSON.parse(fs.readFileSync(path.join(dir, '.live-tests', 'accounts.json'), 'utf8'));
    assert.ok(accountsJson.accounts.some((a) => a.id === 'readonly-user' && a.dataMode === 'readonly'));
    const excludePath = path.join(dir, '.git', 'info', 'exclude');
    const exclude1 = fs.readFileSync(excludePath, 'utf8');
    assert.match(exclude1, /^\.ai\/$/m);
    assert.match(exclude1, /^\.live-tests\/local\/$/m);

    fs.writeFileSync(path.join(dir, '.live-tests', 'config.json'), '# CUSTOM CONFIG MARKER\n', 'utf8');
    const out2 = execFileSync(process.execPath, [cli, '--init-live'], { cwd: dir, encoding: 'utf8' });
    assert.match(out2, /Kept existing/);
    assert.equal(fs.readFileSync(path.join(dir, '.live-tests', 'config.json'), 'utf8'), '# CUSTOM CONFIG MARKER\n');
    const exclude2 = fs.readFileSync(excludePath, 'utf8');
    assert.equal((exclude2.match(/^\.live-tests\/local\/$/gm) || []).length, 1, 'exclude entries must be idempotent');

    assert.throws(
      () =>
        execFileSync(process.execPath, [cli, '--init-live', '--live-tests-dir', '../outside'], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      (err) => err.status !== 0 && /Invalid liveTestsDir/.test(String(err.stderr || '')),
    );
    assert.equal(fs.existsSync(path.resolve(dir, '..', 'outside')), false);

    const customDir = makeTempGitRepo();
    try {
      execFileSync(process.execPath, [cli, '--init-live', '--live-tests-dir', 'qa/live'], {
        cwd: customDir,
        encoding: 'utf8',
      });
      assert.equal(fs.existsSync(path.join(customDir, 'qa', 'live', 'config.json')), true);
      assert.match(
        fs.readFileSync(path.join(customDir, '.git', 'info', 'exclude'), 'utf8'),
        /^qa\/live\/local\/$/m,
      );
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }

    // --status exposes new config/state fields and input gate missing asset/fixture names without values.
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'state.json'),
      JSON.stringify({
        status: 'needs_human',
        currentStep: 'input_gate',
        completedSteps: ['plan'],
        config: resolveConfig(dir),
        inputGateNeedsHuman: {
          missingEnvKeys: ['GATE_KEY'],
          missingManualTasks: ['qr-login'],
          missingAssetRoots: ['external_assets'],
          missingFixtures: ['login-sample'],
          pathsFile: '.live-tests/local/paths.local.json',
        },
        livePromoteSummary: {
          skipped: false,
          promotedCases: [{ id: 'E2E-1', promotedId: 'E2E-CORE-1' }],
          coreAdditions: [{ id: 'E2E-1', promotedId: 'E2E-CORE-1' }],
          promotedFixtures: [],
          routedLocalFixtures: [],
          dedupedFixtures: [],
          skippedSecrets: [],
          skippedDuplicates: [],
          warnings: [],
        },
      }),
      'utf8',
    );
    const statusOut = execFileSync(process.execPath, [cli, '--status'], { cwd: dir, encoding: 'utf8' });
    const statusJson = JSON.parse(statusOut.trim());
    assert.equal(statusJson.liveTestsDir, '.live-tests');
    assert.equal(statusJson.liveAutoPromote, true);
    assert.equal(statusJson.livePromoteSummary.promotedCases.length, 1);
    assert.deepEqual(statusJson.inputGateNeedsHuman.missingAssetRoots, ['external_assets']);
    assert.deepEqual(statusJson.inputGateNeedsHuman.missingFixtures, ['login-sample']);
    assert.equal(statusJson.inputGateNeedsHuman.pathsFile, '.live-tests/local/paths.local.json');
    assert.ok(!statusOut.includes('GATE_KEY='));

    const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    for (const flag of [
      '--init-live',
      '--live-tests-dir',
      '--live-promote',
      '--no-live-promote',
      '--live-asset-root',
      '--live-fixture-max-bytes',
    ]) {
      assert.ok(help.includes(flag), `--help should include ${flag}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-assets config: liveTestsDir/liveAssetRoots/liveAutoPromote/liveFixtureMaxBytes validation and resume snapshots', () => {
  const dir = makeTempGitRepo();
  try {
    const defaults = resolveConfig(dir);
    assert.equal(defaults.liveTestsDir, '.live-tests');
    assert.equal(defaults.liveAutoPromote, true);
    assert.deepEqual(defaults.liveAssetRoots, {});
    assert.equal(defaults.liveFixtureMaxBytes, 1024 * 1024);
    const savedDefaults = pickSavedConfig(defaults);
    assert.equal(savedDefaults.liveTestsDir, '.live-tests');
    assert.equal(savedDefaults.liveAutoPromote, true);
    assert.deepEqual(savedDefaults.liveAssetRoots, {});
    assert.equal(savedDefaults.liveFixtureMaxBytes, 1024 * 1024);

    const cli = resolveConfig(dir, {
      liveTestsDir: ' qa/live ',
      liveAutoPromote: 'false',
      liveAssetRoots: { extA: 'C:/assets/a' },
      liveFixtureMaxBytes: 2048,
    });
    assert.equal(cli.liveTestsDir, 'qa/live');
    assert.equal(cli.liveAutoPromote, false);
    assert.deepEqual(cli.liveAssetRoots, { extA: 'C:/assets/a' });
    assert.equal(cli.liveFixtureMaxBytes, 2048);
    assert.equal(resolveConfig(dir, { liveFixtureMaxBytes: 10 }).liveFixtureMaxBytes, 1024);
    assert.equal(resolveConfig(dir, { liveFixtureMaxBytes: 999999999 }).liveFixtureMaxBytes, 50 * 1024 * 1024);
    assert.equal(resolveConfig(dir, { liveAutoPromote: true }).liveAutoPromote, true);
    assert.equal(resolveConfig(dir, { liveAutoPromote: 'no' }).liveAutoPromote, false);

    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'flow.json'),
      JSON.stringify({
        liveTestsDir: 'flow-live',
        liveAutoPromote: false,
        liveAssetRoots: { extA: '/flow/a', extB: '/flow/b' },
        liveFixtureMaxBytes: 4096,
      }),
      'utf8',
    );
    const fromFlow = resolveConfig(dir, { liveAssetRoots: { extB: '/cli/b', extC: '/cli/c' } });
    assert.equal(fromFlow.liveTestsDir, 'flow-live');
    assert.equal(fromFlow.liveAutoPromote, false);
    assert.deepEqual(fromFlow.liveAssetRoots, {
      extA: '/flow/a',
      extB: '/cli/b',
      extC: '/cli/c',
    });
    assert.equal(fromFlow.liveFixtureMaxBytes, 4096);

    const savedFlow = pickSavedConfig(fromFlow);
    const resumed = mergeResumeConfig(dir, savedFlow, { liveAssetRoots: { extA: '/resume/a' } });
    assert.equal(resumed.liveTestsDir, 'flow-live');
    assert.equal(resumed.liveAssetRoots.extA, '/resume/a');
    assert.equal(resumed.liveAssetRoots.extB, '/cli/b');
    assert.equal(resumed.liveAssetRoots.extC, '/cli/c');
    const resumedDefault = mergeResumeConfig(dir, savedFlow, {});
    assert.equal(resumedDefault.liveAssetRoots.extA, '/flow/a');

    for (const bad of [
      '',
      '../evil',
      'qa/../evil',
      'foo/bar\\..\\x',
      '/abs/path',
      'C:/absolute',
      'C:relative',
      '.ai',
      '.ai/live',
      '.git',
      '.live-tests\0evil',
    ]) {
      assert.throws(
        () => resolveConfig(dir, { liveTestsDir: bad }),
        /Invalid liveTestsDir/,
        `${JSON.stringify(bad)} should be rejected`,
      );
      const check = validateLiveTestsDir(dir, bad);
      assert.equal(check.valid, false, `${JSON.stringify(bad)} should be invalid`);
      assert.ok(check.invalidReason);
    }
    assert.equal(validateLiveTestsDir(dir, '.live-tests').valid, true);
    assert.equal(validateLiveTestsDir(dir, 'qa/live-tests').relPath, 'qa/live-tests');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-assets: 4-level local inputs and external asset roots respect worktree/main repo inheritance and fixture validation', async () => {
  const mainDir = makeTempGitRepo();
  const wtDir = path.join(path.dirname(mainDir), `${path.basename(mainDir)}-wt`);
  try {
    execFileSync('git', ['worktree', 'add', '-b', 'test-live-wt', wtDir], {
      cwd: mainDir,
      stdio: 'ignore',
    });
    initLiveTestsScaffold(mainDir, { liveTestsDir: '.live-tests' });
    initLiveTestsScaffold(wtDir, { liveTestsDir: '.live-tests' });
    assert.equal(
      path.resolve(resolveMainWorktreeRoot(wtDir)).toLowerCase(),
      path.resolve(mainDir).toLowerCase(),
    );
    assert.equal(
      path.resolve(resolveMainWorktreeRoot(wtDir, { execFileSyncFn: () => '../../../repo/.git' })).toLowerCase(),
      path.resolve(wtDir, '../../../repo').toLowerCase(),
    );
    assert.equal(
      resolveMainWorktreeRoot(wtDir, { execFileSyncFn: () => { throw new Error('no git'); } }),
      path.resolve(wtDir),
    );

    fs.mkdirSync(path.join(mainDir, '.live-tests', 'local'), { recursive: true });
    fs.mkdirSync(path.join(wtDir, '.live-tests', 'local'), { recursive: true });
    fs.mkdirSync(path.join(wtDir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, '.live-tests', 'local', 'profiles.local.env'),
      'SHARED_KEY=main-value\nMAIN_ONLY=main-only\nOVERRIDE=main-override\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(wtDir, '.live-tests', 'local', 'profiles.local.env'),
      'SHARED_KEY=wt-value\nWT_ONLY=wt-only\nOVERRIDE=wt-override\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(wtDir, '.ai', 'live-inputs.local.env'),
      'AI_ONLY=ai-only\nOVERRIDE=ai-override\n',
      'utf8',
    );
    const testEnv = { ...process.env, OVERRIDE: 'os-override', OS_ONLY: 'os-only' };
    const layered = loadLayeredLiveInputsEnv(wtDir, {
      config: { liveTestsDir: '.live-tests' },
      processEnv: testEnv,
    });
    assert.equal(layered.OVERRIDE, 'os-override');
    assert.equal(layered.OS_ONLY, 'os-only');
    assert.equal(layered.AI_ONLY, 'ai-only');
    assert.equal(layered.SHARED_KEY, 'wt-value');
    assert.equal(layered.WT_ONLY, 'wt-only');
    assert.equal(layered.MAIN_ONLY, 'main-only');

    const merged = mergeLiveEnv(
      { A: 'os', B: '', C: undefined },
      { A: 'ai', B: 'ai-b', C: 'ai-c' },
      { B: 'wt-b', D: 'wt-d' },
      { C: 'main-c', D: 'main-d', E: 'main-e' },
    );
    assert.equal(merged.A, 'os');
    assert.equal(merged.B, 'ai-b');
    assert.equal(merged.C, 'ai-c');
    assert.equal(merged.D, 'wt-d');
    assert.equal(merged.E, 'main-e');

    const mainExt = path.join(mainDir, 'main-ext');
    const wtExt = path.join(wtDir, 'wt-ext');
    const cliExt = path.join(wtDir, 'cli-ext');
    fs.mkdirSync(mainExt, { recursive: true });
    fs.mkdirSync(wtExt, { recursive: true });
    fs.mkdirSync(cliExt, { recursive: true });
    fs.writeFileSync(
      path.join(wtDir, '.live-tests', 'fixtures', 'manifest.json'),
      JSON.stringify(
        {
          version: 1,
          roots: {
            reference: { type: 'repo', path: 'fixtures/reference', readonly: true },
            external_assets: { type: 'external', path: 'unused', env: 'CUSTOM_EXT_ROOT', readonly: true },
          },
          fixtures: [],
        },
        null,
        2,
      ),
      'utf8',
    );
    fs.mkdirSync(path.join(mainDir, '.live-tests', 'local'), { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, '.live-tests', 'local', 'paths.local.json'),
      JSON.stringify({ external_assets: mainExt }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(wtDir, '.live-tests', 'local', 'paths.local.json'),
      JSON.stringify({ external_assets: wtExt }),
      'utf8',
    );
    let roots = resolveLiveAssetRoots(wtDir, {
      config: { liveTestsDir: '.live-tests' },
      processEnv: {},
    });
    assert.equal(roots.roots.external_assets.absPath, path.resolve(wtExt));
    assert.equal(roots.roots.external_assets.readonly, true);
    assert.deepEqual(roots.missingAssetRoots, []);
    // Remove worktree path -> inherit main repo paths.local.json.
    fs.unlinkSync(path.join(wtDir, '.live-tests', 'local', 'paths.local.json'));
    roots = resolveLiveAssetRoots(wtDir, {
      config: { liveTestsDir: '.live-tests' },
      processEnv: {},
    });
    assert.equal(roots.roots.external_assets.absPath, path.resolve(mainExt));
    // OS env beats flow/paths.
    roots = resolveLiveAssetRoots(wtDir, {
      config: { liveTestsDir: '.live-tests' },
      processEnv: { CUSTOM_EXT_ROOT: wtExt },
    });
    assert.equal(roots.roots.external_assets.absPath, path.resolve(wtExt));
    assert.equal(roots.roots.external_assets.source, 'env');
    // Flow config root is level 2 (OS env still wins) and CLI overrides both.
    fs.mkdirSync(path.join(wtDir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(wtDir, '.ai', 'flow.json'),
      JSON.stringify({ liveAssetRoots: { external_assets: mainExt } }),
      'utf8',
    );
    roots = resolveLiveAssetRoots(wtDir, {
      config: { liveTestsDir: '.live-tests', liveAssetRoots: { external_assets: mainExt } },
      processEnv: {},
    });
    assert.equal(roots.roots.external_assets.absPath, path.resolve(mainExt));
    roots = resolveLiveAssetRoots(wtDir, {
      config: { liveTestsDir: '.live-tests', liveAssetRoots: { external_assets: cliExt } },
      processEnv: { CUSTOM_EXT_ROOT: wtExt },
    });
    assert.equal(roots.roots.external_assets.absPath, path.resolve(cliExt));
    assert.equal(roots.roots.external_assets.source, 'cli');

    // Fixture resolution rejects path traversal, missing files, sha mismatch, and provides stage env.
    const refDir = path.join(wtDir, '.live-tests', 'fixtures', 'reference');
    const sampleBuf = Buffer.from('sample fixture content\n', 'utf8');
    fs.writeFileSync(path.join(refDir, 'sample.txt'), sampleBuf);
    const crypto = await import('node:crypto');
    const sampleSha = crypto.createHash('sha256').update(sampleBuf).digest('hex');
    const manifestPath = path.join(wtDir, '.live-tests', 'fixtures', 'manifest.json');
    const manifestData = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifestData.fixtures = [
      { id: 'sample-one', root: 'reference', path: 'sample.txt', purpose: 'sample', tags: ['t'], required: true, sha256: sampleSha },
      { id: 'sample-badsha', root: 'reference', path: 'sample.txt', purpose: 'bad sha', required: false, sha256: '0'.repeat(64) },
      { id: 'sample-missing', root: 'reference', path: 'missing.txt', purpose: 'missing', required: false },
      { id: 'sample-escape', root: 'reference', path: '../outside.txt', purpose: 'escape', required: false },
    ];
    fs.writeFileSync(manifestPath, JSON.stringify(manifestData, null, 2), 'utf8');
    const ctx = loadLiveAssetsContext(wtDir, { config: { liveTestsDir: '.live-tests' } });
    const resolved = resolveLiveAssetRoots(wtDir, {
      config: { liveTestsDir: '.live-tests' },
      processEnv: {},
      manifest: ctx.manifest,
    });
    const okFixture = resolveFixtureReference('sample-one', {
      manifest: ctx.manifest,
      resolvedRoots: resolved,
      cwd: wtDir,
    });
    assert.equal(okFixture.ok, true);
    assert.equal(okFixture.absPath, path.join(refDir, 'sample.txt'));
    assert.equal(okFixture.readonly, true);
    assert.equal(resolveFixtureReference('sample-badsha', { manifest: ctx.manifest, resolvedRoots: resolved, cwd: wtDir }).reason, 'fixture_sha256_mismatch');
    assert.equal(resolveFixtureReference('sample-missing', { manifest: ctx.manifest, resolvedRoots: resolved, cwd: wtDir }).reason, 'fixture_missing_file');
    assert.equal(resolveFixtureReference('sample-escape', { manifest: ctx.manifest, resolvedRoots: resolved, cwd: wtDir }).reason, 'fixture_path_invalid');
    assert.equal(resolveFixtureReference('not-registered', { manifest: ctx.manifest, resolvedRoots: resolved, cwd: wtDir }).reason, 'fixture_not_registered');
    const stageEnv = buildLiveStageAssetEnv({
      resolvedRoots: resolved,
      manifest: ctx.manifest,
      cwd: wtDir,
    });
    assert.equal(stageEnv.LIVE_ASSET_ROOT_REFERENCE, path.resolve(refDir));
    assert.equal(stageEnv.LIVE_FIXTURE_SAMPLE_ONE, path.resolve(path.join(refDir, 'sample.txt')));
    assert.equal(stageEnv.LIVE_FIXTURE_SAMPLE_BADSHA, undefined);
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: mainDir, stdio: 'ignore' });
    } catch {
      // ignore cleanup failure
    }
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(mainDir, { recursive: true, force: true });
  }
});

test('live-assets: suite frontmatter/glob parsing and Scope-driven L0-L3 selection with Suite Exemptions', () => {
  const dir = makeTempGitRepo();
  try {
    const fm = parseSuiteFrontmatter([
      '---',
      'tier: branch',
      'module: payments',
      'surfaces: [web, backend]',
      'paths: [src/pay/**, "docs/*.md"]',
      'tags:',
      '  - p1',
      '  - p2',
      'default_account: readonly-user',
      'data_mode: isolated-write',
      'requires_accounts: [readonly-user]',
      'requires_fixtures: [pay-seed]',
      '---',
      '# Payments suite',
      'body line',
    ].join('\n'));
    assert.equal(fm.hasFrontmatter, true);
    assert.equal(fm.tier, 'branch');
    assert.equal(fm.module, 'payments');
    assert.deepEqual(fm.surfaces, ['web', 'backend']);
    assert.deepEqual(fm.paths, ['src/pay/**', 'docs/*.md']);
    assert.deepEqual(fm.tags, ['p1', 'p2']);
    assert.equal(fm.default_account, 'readonly-user');
    assert.equal(fm.data_mode, 'isolated-write');
    assert.deepEqual(fm.requires_accounts, ['readonly-user']);
    assert.deepEqual(fm.requires_fixtures, ['pay-seed']);
    assert.match(fm.body, /# Payments suite/);
    assert.equal(parseSuiteFrontmatter('# no frontmatter').hasFrontmatter, false);

    assert.equal(matchGlobPath('src/pay/index.js', 'src/pay/**'), true);
    assert.equal(matchGlobPath('src/pay/sub/a.js', 'src/pay/**/*.js'), true);
    assert.equal(matchGlobPath('src/pay/a.js', 'src/pay/*.js'), true);
    assert.equal(matchGlobPath('src/pay/sub/a.js', 'src/pay/*.js'), false);
    assert.equal(matchGlobPath('docs/a.md', 'docs/?.md'), true);
    assert.equal(matchGlobPath('docs/ab.md', 'docs/?.md'), false);
    assert.equal(matchGlobPath('src/a.js', '**/*.js'), true);

    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const branchDir = path.join(dir, '.live-tests', 'suites', 'branches');
    const regDir = path.join(dir, '.live-tests', 'suites', 'regressions');
    fs.mkdirSync(branchDir, { recursive: true });
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(
      path.join(branchDir, 'payments.md'),
      [
        '---',
        'tier: branch',
        'module: payments',
        'paths: [src/pay/**]',
        'surfaces: [web]',
        '---',
        '',
        '- **E2E-10**: Payments branch',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open pay page',
        '  - Assert: pay succeeds',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(regDir, 'search.md'),
      [
        '---',
        'tier: regression',
        'module: search',
        'paths: [src/search/**]',
        'surfaces: [web]',
        '---',
        '',
        '- **E2E-11**: Search regression',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open search',
        '  - Assert: results appear',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, '.live-tests', 'suites', 'core-flows.md'),
      [
        '---',
        'tier: core',
        'module: core',
        'paths: [src/core/**]',
        'surfaces: [web, backend]',
        '---',
        '',
      ].join('\n'),
      'utf8',
    );
    const ctx = loadLiveAssetsContext(dir, { config: { liveTestsDir: '.live-tests' } });
    const scope = '## Scope & Files\n- `src/pay/index.js`\n- `src/other.js`';
    const selection = selectLiveSuitesForScope(ctx, {
      scopeText: scope,
      affectedSurfaces: ['web'],
      selectedSuites: [],
      suiteExemptions: [],
    });
    assert.equal(selection.ok, false);
    assert.ok(selection.recommendedSuites.some((s) => s.tier === 'smoke'));
    assert.ok(selection.recommendedSuites.some((s) => s.path === '.live-tests/suites/branches/payments.md'));
    assert.ok(selection.missingSelectedSuites.includes('.live-tests/suites/branches/payments.md'));
    assert.ok(!selection.missingSelectedSuites.includes('.live-tests/suites/regressions/search.md'));

    const selected = selectLiveSuitesForScope(ctx, {
      scopeText: scope,
      affectedSurfaces: ['web'],
      selectedSuites: ['.live-tests/suites/branches/payments.md'],
      suiteExemptions: [],
    });
    assert.equal(selected.ok, true);
    assert.deepEqual(selected.missingSelectedSuites, []);

    const exempted = selectLiveSuitesForScope(ctx, {
      scopeText: scope,
      affectedSurfaces: ['web'],
      selectedSuites: [],
      suiteExemptions: [{ surface: 'branches/payments', reason: 'payment feature flag disabled', valid: true }],
    });
    assert.equal(exempted.ok, true);
    const badExempt = selectLiveSuitesForScope(ctx, {
      scopeText: scope,
      affectedSurfaces: ['web'],
      selectedSuites: [],
      suiteExemptions: [{ surface: 'branches/payments', reason: '', valid: false }],
    });
    assert.equal(badExempt.ok, false);
    assert.ok(badExempt.invalidSuiteExemptions.length > 0);
    const parsedExempt = parseSuiteExemptionsField('- branches/payments — disabled for now\n- branches/payments — ');
    assert.equal(parsedExempt.items.length, 1);
    assert.equal(parsedExempt.invalid.length, 1);

    const crossSurface = selectLiveSuitesForScope(ctx, {
      scopeText: '## Scope & Files\n- `src/other.js`',
      affectedSurfaces: ['web', 'android'],
      selectedSuites: [],
      suiteExemptions: [],
    });
    assert.equal(crossSurface.ok, false);
    assert.ok(crossSurface.missingSelectedSuites.includes('.live-tests/suites/core-flows.md'));
    const coreSelected = selectLiveSuitesForScope(ctx, {
      scopeText: '## Scope & Files\n- `src/core/engine.js`',
      affectedSurfaces: ['web'],
      selectedSuites: ['.live-tests/suites/core-flows.md'],
      suiteExemptions: [],
    });
    assert.equal(coreSelected.ok, true);
    assert.ok(coreSelected.requiredSuites.some((s) => s.tier === 'core'));

    // Plan inspection integrates Selected Suites cases + Suite Exemptions validity.
    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Verify web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
      ],
    });
    const planRequiresSuite = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser',
      affected: 'web',
      scope: '- `src/pay/index.js`',
    });
    const infoMissing = inspectLiveVerificationPlan(planRequiresSuite, { cwd: dir });
    assert.equal(isLiveVerifyPlanReady(planRequiresSuite, { cwd: dir }), false);
    assert.ok(
      infoMissing.suiteSelection.missingSelectedSuites.includes('.live-tests/suites/branches/payments.md'),
    );
    assert.ok(
      formatLiveVerifyPreflightNotes(infoMissing).some((n) => /Live suite selection requires selecting/.test(n)),
    );
    const planSelected = `${planRequiresSuite.replace(
      '- **Test Data Scope',
      '- **Selected Suites**: `.live-tests/suites/branches/payments.md`\n- **Test Data Scope',
    )}`;
    const infoSelected = inspectLiveVerificationPlan(planSelected, { cwd: dir });
    assert.equal(infoSelected.selectedSuites[0], '.live-tests/suites/branches/payments.md');
    assert.equal(infoSelected.missingSelectedSuites.length, 0);
    assert.ok(infoSelected.allCases.some((c) => c.id === 'E2E-10'), 'selected suite cases must load');
    assert.equal(isLiveVerifyPlanReady(planSelected, { cwd: dir }), true);
    const planExempt = `${planRequiresSuite.replace(
      '- **Test Data Scope',
      '- **Suite Exemptions**: branches/payments — disabled for this round\n- **Test Data Scope',
    )}`;
    assert.equal(isLiveVerifyPlanReady(planExempt, { cwd: dir }), true);
    const planBadExempt = `${planRequiresSuite.replace(
      '- **Test Data Scope',
      '- **Suite Exemptions**: branches/payments — \n- **Test Data Scope',
    )}`;
    const infoBadExempt = inspectLiveVerificationPlan(planBadExempt, { cwd: dir });
    assert.equal(isLiveVerifyPlanReady(planBadExempt, { cwd: dir }), false);
    assert.ok(formatLiveVerifyPreflightNotes(infoBadExempt).some((n) => /Suite Exemption for branches\/payments is invalid/.test(n)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-assets: account readonly DataMode redline, merged account envKeys, and fixture registration validation', () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const manifestPath = path.join(dir, '.live-tests', 'fixtures', 'manifest.json');
    fs.mkdirSync(path.join(dir, '.live-tests', 'fixtures', 'reference'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.live-tests', 'fixtures', 'reference', 'sample.json'), '{"ok":true}\n', 'utf8');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.fixtures = [
      {
        id: 'login-sample',
        root: 'reference',
        path: 'sample.json',
        purpose: 'login fixture',
        tags: ['login'],
        required: true,
      },
    ];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const casesRel = '.ai/live-verify-cases.md';
    const casesAbs = makeNewCasesFile(dir, {
      inputs: ['- manual: pre-login (required) — complete login'],
      cases: [
        '- **E2E-1**: Readonly account attempts write',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Account: readonly-user',
        '  - DataMode: isolated-write',
        '  - Fixtures: [login-sample]',
        '  - Steps: open page',
        '  - Assert: visible',
      ],
    });
    const plan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser',
      affected: 'web',
    });
    const infoViolation = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.equal(infoViolation.dataModeViolations.length, 1);
    assert.equal(infoViolation.dataModeViolations[0].accountId, 'readonly-user');
    assert.equal(infoViolation.dataModeViolations[0].dataMode, 'isolated-write');
    assert.equal(infoViolation.isolatedWriteMissingTeardown.length, 1);
    assert.equal(infoViolation.invalidFixtureRefs.length, 0);
    const envKeys = infoViolation.requiredHumanInputs.env.map((e) => e.key);
    assert.ok(envKeys.includes('LIVE_READONLY_EMAIL'));
    assert.ok(envKeys.includes('LIVE_READONLY_PASSWORD'));
    assert.equal(infoViolation.requiredHumanInputs.env.find((e) => e.key === 'LIVE_READONLY_PASSWORD').secret, true);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir }), false);
    const notes = formatLiveVerifyPreflightNotes(infoViolation);
    assert.ok(notes.some((n) => /Account dataMode violation/.test(n)));
    assert.ok(notes.some((n) => /isolated-write but has no non-empty Teardown/.test(n)));

    const direct = validateAccountDataModes(
      [{ id: 'E2E-1', account: 'readonly-user', dataMode: 'destructive' }],
      { 'readonly-user': { id: 'readonly-user', dataMode: 'readonly' } },
    );
    assert.equal(direct.length, 1);
    assert.equal(direct.ok, false);
    assert.equal(direct.violations.length, 1);
    assert.doesNotThrow(() => JSON.stringify(direct));

    const validCasesText = [
      '# Live Verification Cases',
      '## Required Human Inputs',
      '- manual: pre-login (required) — complete login',
      '## Test Cases',
      '- **E2E-1**: Readonly account read flow',
      '  - Surface: web',
      '  - Driver: orca-browser',
      '  - Account: readonly-user',
      '  - DataMode: readonly',
      '  - Fixtures: [login-sample]',
      '  - Steps: open page',
      '  - Assert: visible',
      '  - Teardown: cleanup',
    ].join('\n');
    fs.writeFileSync(casesAbs, validCasesText, 'utf8');
    const infoValid = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.equal(infoValid.dataModeViolations.length, 0);
    assert.equal(infoValid.isolatedWriteMissingTeardown.length, 0);
    assert.equal(infoValid.invalidFixtureRefs.length, 0);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir }), true);

    fs.writeFileSync(
      casesAbs,
      validCasesText.replace('Fixtures: [login-sample]', 'Fixtures: [missing-fixture]'),
      'utf8',
    );
    const infoUnregistered = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.ok(infoUnregistered.invalidFixtureRefs.includes('missing-fixture'));
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir }), false);
    assert.ok(formatLiveVerifyPreflightNotes(infoUnregistered).some((n) => /unregistered Fixtures: missing-fixture/.test(n)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: pre-implement gate reports missing external roots/fixtures and account env keys, then uses layered profiles + Stage 7 asset env', async () => {
  const dir = makeTempGitRepo();
  const extDir = path.join(dir, 'external-assets-dir');
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const accountsPath = path.join(dir, '.live-tests', 'accounts.json');
    const accounts = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    accounts.accounts = [
      {
        id: 'readonly-user',
        role: 'readonly',
        dataMode: 'readonly',
        surfaces: ['web'],
        envKeys: [
          { key: 'GATE_ACCOUNT_EMAIL', secret: false },
          { key: 'GATE_ACCOUNT_PASSWORD', secret: true },
        ],
        namespacePrefix: 'gate_ro_',
        forbidden: ['isolated-write', 'destructive'],
      },
    ];
    fs.writeFileSync(accountsPath, JSON.stringify(accounts, null, 2), 'utf8');
    fs.mkdirSync(path.join(dir, '.live-tests', 'fixtures', 'reference'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.live-tests', 'fixtures', 'reference', 'sample.json'), '{"ref":true}\n', 'utf8');
    const manifestPath = path.join(dir, '.live-tests', 'fixtures', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.roots.external_assets = {
      type: 'external',
      env: 'LIVE_ASSET_ROOT_EXTERNAL_ASSETS',
      readonly: true,
    };
    manifest.fixtures = [
      { id: 'reference-sample', root: 'reference', path: 'sample.json', purpose: 'ref', required: true },
      { id: 'external-sample', root: 'external_assets', path: 'data.json', purpose: 'ext', required: true },
    ];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir, {
      inputs: ['- manual: pre-login (required) — complete login flow'],
      cases: [
        '- **E2E-1**: Web flow using registered fixtures',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Account: readonly-user',
        '  - DataMode: readonly',
        '  - Fixtures: [reference-sample, external-sample]',
        '  - Steps: open page with fixture data',
        '  - Assert: page renders',
        '  - Teardown: cleanup temp files',
      ],
    });
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({ casesFile: casesRel, drivers: 'orca-browser', affected: 'web' }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let liveVerifyOpts = null;
    const { deps, opencodeCalls } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async (opts) => {
        liveVerifyOpts = opts;
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_gate_assets', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'gate-assets', maxRefineRounds: 0 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Pre-implement human input gate not ready/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.currentStep, 'input_gate');
    assert.deepEqual(paused.inputGateNeedsHuman.missingEnvKeys.sort(), [
      'GATE_ACCOUNT_EMAIL',
      'GATE_ACCOUNT_PASSWORD',
    ]);
    assert.deepEqual(paused.inputGateNeedsHuman.missingManualTasks, ['pre-login']);
    assert.ok(paused.inputGateNeedsHuman.missingAssetRoots.includes('external_assets'));
    assert.ok(paused.inputGateNeedsHuman.missingFixtures.includes('external-sample'));
    assert.equal(paused.inputGateNeedsHuman.pathsFile, '.live-tests/local/paths.local.json');
    assert.match(paused.inputGateNeedsHuman.hint, /\.live-tests\/local\/profiles\.local\.env/);
    const template = fs.readFileSync(path.join(dir, '.ai', 'live-inputs.local.env'), 'utf8');
    assert.match(template, /^GATE_ACCOUNT_EMAIL=$/m);
    assert.match(template, /^GATE_ACCOUNT_PASSWORD=$/m);
    assert.match(template, /^ACK_PRE_LOGIN=$/m);
    assert.ok(!opencodeCalls.some((c) => c.title === 'Super-Orch implement'));

    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'data.json'), '{"external":true}\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.live-tests', 'local'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.live-tests', 'local', 'profiles.local.env'),
      'GATE_ACCOUNT_EMAIL=gate@example.test\nGATE_ACCOUNT_PASSWORD=gate-secret-pw-9876\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, '.live-tests', 'local', 'paths.local.json'),
      JSON.stringify({ external_assets: extDir }),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.ai', 'live-inputs.local.env'), 'ACK_PRE_LOGIN=1\n', 'utf8');

    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(resumed.state.status, 'completed');
    assert.equal(resumed.state.liveVerifyStatus, 'passed');
    const implementCall = opencodeCalls.find((c) => c.title === 'Super-Orch implement');
    assert.ok(implementCall);
    assert.equal(implementCall.extraEnv, undefined);
    assert.ok(liveVerifyOpts);
    assert.equal(liveVerifyOpts.extraEnv.GATE_ACCOUNT_EMAIL, 'gate@example.test');
    assert.equal(liveVerifyOpts.extraEnv.GATE_ACCOUNT_PASSWORD, 'gate-secret-pw-9876');
    assert.equal(liveVerifyOpts.extraEnv.LIVE_ASSET_ROOT_EXTERNAL_ASSETS, path.resolve(extDir));
    assert.equal(liveVerifyOpts.extraEnv.LIVE_ASSET_ROOT_EXTERNAL_ASSETS, path.resolve(extDir));
    assert.equal(liveVerifyOpts.extraEnv.LIVE_FIXTURE_EXTERNAL_SAMPLE, path.resolve(extDir, 'data.json'));
    assert.equal(
      liveVerifyOpts.extraEnv.LIVE_FIXTURE_REFERENCE_SAMPLE,
      path.resolve(dir, '.live-tests', 'fixtures', 'reference', 'sample.json'),
    );
    assert.ok(liveVerifyOpts.redactValues.includes('gate-secret-pw-9876'));
    const stateText = fs.readFileSync(path.join(dir, '.ai', 'state.json'), 'utf8');
    assert.ok(!stateText.includes('gate-secret-pw-9876'));
    const summaryText = fs.readFileSync(resumed.summaryPath, 'utf8');
    assert.ok(!summaryText.includes('gate-secret-pw-9876'));
    assert.ok(!fs.readFileSync(path.join(dir, '.ai', 'e2e-report.md'), 'utf8').includes('gate-secret-pw-9876'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('promoteLiveAssets: enforces all 5 gates (reference/L0/L1 append-only, ID dedupe + idempotency, secrets, size routing, sha dedupe rewrite)', async () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const liveRoot = path.join(dir, '.live-tests');
    const smokePath = path.join(liveRoot, 'suites', 'smoke.md');
    const corePath = path.join(liveRoot, 'suites', 'core-flows.md');
    const referenceDir = path.join(liveRoot, 'fixtures', 'reference');
    const referenceFile = path.join(referenceDir, 'seed.json');
    const seedContent = '{"seed":1}\n';
    fs.mkdirSync(referenceDir, { recursive: true });
    fs.writeFileSync(referenceFile, seedContent, 'utf8');
    // Existing L0/L1 cases must never be deleted or overwritten.
    fs.appendFileSync(
      smokePath,
      '\n- **E2E-90**: Existing smoke flow\n  - Surface: web\n  - Steps: open\n  - Assert: ok\n',
      'utf8',
    );
    fs.appendFileSync(
      corePath,
      '\n- **E2E-CORE-1**: Existing core flow\n  - Surface: web\n  - Driver: orca-browser\n  - Steps: open\n  - Assert: ok\n',
      'utf8',
    );
    const smokeBefore = fs.readFileSync(smokePath, 'utf8');
    const coreBefore = fs.readFileSync(corePath, 'utf8');
    const refBefore = fs.readFileSync(referenceFile);
    const cryptoMod = await import('node:crypto');
    const seedSha = cryptoMod.createHash('sha256').update(seedContent).digest('hex');
    const manifestPath = path.join(liveRoot, 'fixtures', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.fixtures = [
      {
        id: 'existing-sample',
        root: 'reference',
        path: 'seed.json',
        purpose: 'seed sample',
        tags: ['seed'],
        required: true,
        sha256: seedSha,
        addedBy: 'human',
      },
    ];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const stagingDir = path.join(dir, '.ai', 'live-fixtures-staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'fresh-small.json'), '{"fresh":true}\n', 'utf8');
    fs.writeFileSync(path.join(stagingDir, 'dedupe-candidate.json'), seedContent, 'utf8');
    fs.writeFileSync(path.join(stagingDir, 'large.bin'), Buffer.alloc(2048, 1));
    fs.writeFileSync(path.join(stagingDir, 'oversized.txt'), 'L'.repeat(2048), 'utf8');
    fs.writeFileSync(path.join(stagingDir, 'secret-fixture.txt'), 'password: hunter2\n', 'utf8');

    const casesPath = path.join(dir, '.ai', 'live-verify-cases.md');
    fs.mkdirSync(path.dirname(casesPath), { recursive: true });
    fs.writeFileSync(
      casesPath,
      [
        '# Live Verification Cases',
        '## Required Human Inputs',
        '- manual: pre-login (optional) — optional local login',
        '## Test Cases',
        '- **E2E-1**: Core flow promoted',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open core page',
        '  - Assert: core succeeds',
        '  - Teardown: clean core data',
        '  - Promote: core',
        '- **E2E-2**: Branch flow promoted',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: pay with card',
        '  - Assert: payment done',
        '  - Promote: branch:payments',
        '- **E2E-3**: Regression flow promoted',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: search query',
        '  - Assert: results found',
        '  - Promote: regression',
        '- **E2E-4**: None promote stays in .ai',
        '  - Surface: web',
        '  - Steps: local check',
        '  - Assert: local ok',
        '  - Promote: none',
        '- **E2E-5**: Secret case rejected',
        '  - Surface: web',
        '  - Steps: login',
        '  - Assert: ok',
        '  - Promote: branch:payments',
        '  - password: hunter2',
        '- **E2E-6**: Dedupe fixture reference',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open with fixture',
        '  - Assert: ok',
        '  - Fixtures: [dedupe-candidate]',
        '  - Promote: regression:search',
        '- **E2E-7**: Fresh fixture reference',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open with fresh fixture',
        '  - Assert: ok',
        '  - Fixtures: [fresh-small]',
        '  - Promote: branch:payments',
        '- **E2E-8**: Local loaded secret value rejected',
        '  - Surface: web',
        '  - Steps: use local-secret-value-xyz in flow',
        '  - Assert: ok',
        '  - Promote: branch:payments',
      ].join('\n'),
      'utf8',
    );

    const passedCases = ['E2E-1', 'E2E-2', 'E2E-3', 'E2E-6', 'E2E-7'];
    const summary = promoteLiveAssets(dir, {
      config: { liveTestsDir: '.live-tests', liveFixtureMaxBytes: 1024 },
      slug: 'checkout',
      casesFilePath: casesPath,
      passedCases: [...passedCases, 'E2E-5', 'E2E-8'],
      stagingDir,
      secretValues: ['local-secret-value-xyz'],
      now: new Date(2026, 11, 23, 9, 0, 0),
    });
    assert.equal(summary.skipped, false);
    assert.equal(summary.promotedCases.length, 5);
    assert.equal(summary.coreAdditions.length, 1);
    assert.equal(summary.coreAdditions[0].id, 'E2E-1');
    assert.equal(summary.coreAdditions[0].promotedId, 'E2E-CORE-2');
    assert.ok(summary.skippedSecrets.some((s) => s.kind === 'case' && s.id === 'E2E-5'));
    assert.ok(summary.skippedSecrets.some((s) => s.kind === 'case' && s.id === 'E2E-8'));
    assert.ok(summary.skippedSecrets.some((s) => s.kind === 'fixture' && s.path === 'secret-fixture.txt'));
    const summaryJson = JSON.stringify(summary);
    assert.ok(!summaryJson.includes('hunter2'));
    assert.ok(!summaryJson.includes('local-secret-value-xyz'));

    // Gate 1: reference and existing L0/L1 preserved, only append to core (with review marker).
    assert.equal(fs.readFileSync(smokePath, 'utf8'), smokeBefore);
    assert.deepEqual(fs.readFileSync(referenceFile), refBefore);
    assert.deepEqual(
      fs.readdirSync(referenceDir).sort(),
      ['.gitkeep', 'seed.json'],
      'reference directory must stay untouched/read-only',
    );
    const coreAfter = fs.readFileSync(corePath, 'utf8');
    assert.ok(coreAfter.startsWith(coreBefore.trimEnd()));
    assert.match(coreAfter, /E2E-CORE-1/);
    assert.match(coreAfter, /<!-- promoted-by: checkout \| core-addition-review -->/);
    assert.match(coreAfter, /<!-- promoted-from: checkout:E2E-1 -->/);
    assert.match(coreAfter, /E2E-CORE-2/);

    // Gate 2: numeric IDs normalized; regression file uses date + idempotent marker.
    const branchFile = path.join(liveRoot, 'suites', 'branches', 'payments.md');
    const branchText = fs.readFileSync(branchFile, 'utf8');
    assert.match(branchText, /E2E-PAYMENTS-1/);
    assert.match(branchText, /E2E-PAYMENTS-2/);
    assert.ok(!branchText.includes('E2E-5'));
    assert.ok(!branchText.includes('E2E-8'));
    const regressionFile = path.join(liveRoot, 'suites', 'regressions', 'checkout.md');
    const regressionText = fs.readFileSync(regressionFile, 'utf8');
    assert.match(regressionText, /E2E-REG-20261223-1/);
    const searchFile = path.join(liveRoot, 'suites', 'regressions', 'search.md');
    const searchText = fs.readFileSync(searchFile, 'utf8');
    assert.match(searchText, /E2E-REG-20261223-2/);

    // Gate 4: small whitelisted goes to generated repo; large/binary goes local_big.
    assert.equal(fs.existsSync(path.join(liveRoot, 'fixtures', 'generated', 'fresh-small.json')), true);
    assert.equal(fs.existsSync(path.join(liveRoot, 'fixtures', 'generated', 'large.bin')), false);
    assert.equal(fs.existsSync(path.join(liveRoot, 'fixtures', 'generated', 'oversized.txt')), false);
    assert.equal(fs.existsSync(path.join(liveRoot, 'local', 'fixtures', 'large.bin')), true);
    assert.equal(fs.existsSync(path.join(liveRoot, 'local', 'fixtures', 'oversized.txt')), true);
    assert.equal(fs.existsSync(path.join(liveRoot, 'local', 'fixtures', 'secret-fixture.txt')), false);
    assert.ok(summary.routedLocalFixtures.some((f) => f.path === 'large.bin' && f.root === 'local_big'));
    assert.ok(summary.routedLocalFixtures.some((f) => f.path === 'oversized.txt' && f.root === 'local_big'));
    assert.ok(summary.promotedFixtures.some((f) => f.id === 'fresh-small' && f.root === 'repo_gen'));

    // Gate 5: sha dedupe reuses existing fixture id and rewrites Fixtures: reference.
    assert.equal(summary.dedupedFixtures.length, 1);
    assert.equal(summary.dedupedFixtures[0].fixtureId, 'existing-sample');
    assert.match(searchText, /Fixtures: \[existing-sample\]/);
    assert.ok(!searchText.includes('dedupe-candidate'));
    const manifestAfter = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const ids = manifestAfter.fixtures.map((f) => f.id).sort();
    assert.deepEqual(ids, ['existing-sample', 'fresh-small', 'large', 'oversized']);
    const freshEntry = manifestAfter.fixtures.find((f) => f.id === 'fresh-small');
    assert.equal(freshEntry.root, 'repo_gen');
    assert.equal(freshEntry.addedBy, 'checkout');
    assert.ok(freshEntry.sha256);
    const largeEntry = manifestAfter.fixtures.find((f) => f.path === 'large.bin');
    assert.equal(largeEntry.root, 'local_big');
    assert.equal(manifestAfter.fixtures.filter((f) => f.sha256 === seedSha).length, 1);
    // E2E-4 Promote: none never written.
    for (const file of [corePath, branchFile, regressionFile, searchFile]) {
      assert.ok(!fs.readFileSync(file, 'utf8').includes('E2E-4'));
    }

    // Idempotent rerun: no file change, markers skip cases, sha dedupes fixtures.
    const beforeRerun = {
      core: fs.readFileSync(corePath, 'utf8'),
      branch: fs.readFileSync(branchFile, 'utf8'),
      regression: fs.readFileSync(regressionFile, 'utf8'),
      search: fs.readFileSync(searchFile, 'utf8'),
      manifest: fs.readFileSync(manifestPath, 'utf8'),
    };
    const rerun = promoteLiveAssets(dir, {
      config: { liveTestsDir: '.live-tests', liveFixtureMaxBytes: 1024 },
      slug: 'checkout',
      casesFilePath: casesPath,
      passedCases: [...passedCases, 'E2E-5', 'E2E-8'],
      stagingDir,
      secretValues: ['local-secret-value-xyz'],
      now: new Date(2026, 11, 23, 9, 0, 0),
    });
    assert.equal(rerun.promotedCases.length, 0);
    assert.equal(rerun.coreAdditions.length, 0);
    assert.equal(rerun.promotedFixtures.length, 0);
    assert.ok(rerun.skippedDuplicates.length >= 5);
    assert.ok(rerun.dedupedFixtures.length >= 3);
    assert.equal(fs.readFileSync(corePath, 'utf8'), beforeRerun.core);
    assert.equal(fs.readFileSync(branchFile, 'utf8'), beforeRerun.branch);
    assert.equal(fs.readFileSync(regressionFile, 'utf8'), beforeRerun.regression);
    assert.equal(fs.readFileSync(searchFile, 'utf8'), beforeRerun.search);
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), beforeRerun.manifest);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('promoteLiveAssets: routes oversized fixtures to explicit writable external root, never to readonly roots, else local_big', () => {
  const dir = makeTempGitRepo();
  const dir2 = makeTempGitRepo();
  try {
    // Scenario A: explicit writable external root receives large fixture; readonly root stays untouched.
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const roDir = path.join(dir, 'ro-ext');
    const rwDir = path.join(dir, 'rw-ext');
    fs.mkdirSync(roDir, { recursive: true });
    fs.mkdirSync(rwDir, { recursive: true });
    const manifestPath = path.join(dir, '.live-tests', 'fixtures', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.roots.ro_ext = { type: 'external', env: 'RO_EXT', readonly: true };
    manifest.roots.rw_ext = { type: 'external', env: 'RW_EXT', readonly: false };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    const stagingDir = path.join(dir, '.ai', 'live-fixtures-staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'big.bin'), Buffer.alloc(2048, 7));
    const summary = promoteLiveAssets(dir, {
      config: { liveTestsDir: '.live-tests', liveFixtureMaxBytes: 1024, liveAssetRoots: { ro_ext: roDir, rw_ext: rwDir } },
      slug: 'external-route',
      stagingDir,
    });
    assert.equal(summary.skipped, false);
    assert.equal(fs.existsSync(path.join(rwDir, 'big.bin')), true);
    assert.deepEqual(fs.readdirSync(roDir), [], 'must never write to readonly external root');
    assert.equal(fs.existsSync(path.join(dir, '.live-tests', 'local', 'fixtures', 'big.bin')), false);
    const manifestAfter = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifestAfter.fixtures.length, 1);
    assert.equal(manifestAfter.fixtures[0].root, 'rw_ext');
    assert.equal(manifestAfter.fixtures[0].path, 'big.bin');
    assert.equal(summary.routedExternalFixtures.length, 1);
    assert.equal(summary.routedLocalFixtures.length, 0);

    // Scenario B: only readonly external roots -> route to local_big, never readonly.
    initLiveTestsScaffold(dir2, { liveTestsDir: '.live-tests' });
    const roOnlyDir = path.join(dir2, 'ro-only');
    fs.mkdirSync(roOnlyDir, { recursive: true });
    const manifestPath2 = path.join(dir2, '.live-tests', 'fixtures', 'manifest.json');
    const manifest2 = JSON.parse(fs.readFileSync(manifestPath2, 'utf8'));
    manifest2.roots.ro_only = { type: 'external', env: 'RO_ONLY', readonly: true };
    fs.writeFileSync(manifestPath2, JSON.stringify(manifest2, null, 2), 'utf8');
    const stagingDir2 = path.join(dir2, '.ai', 'live-fixtures-staging');
    fs.mkdirSync(stagingDir2, { recursive: true });
    fs.writeFileSync(path.join(stagingDir2, 'big.bin'), Buffer.alloc(2048, 5));
    const summary2 = promoteLiveAssets(dir2, {
      config: { liveTestsDir: '.live-tests', liveFixtureMaxBytes: 1024, liveAssetRoots: { ro_only: roOnlyDir } },
      slug: 'local-route',
      stagingDir: stagingDir2,
    });
    assert.equal(fs.existsSync(path.join(roOnlyDir, 'big.bin')), false);
    assert.deepEqual(fs.readdirSync(roOnlyDir), []);
    assert.equal(fs.existsSync(path.join(dir2, '.live-tests', 'local', 'fixtures', 'big.bin')), true);
    assert.equal(summary2.routedLocalFixtures.length, 1);
    assert.equal(summary2.routedLocalFixtures[0].root, 'local_big');
    assert.equal(summary2.routedExternalFixtures.length, 0);
    const manifestAfter2 = JSON.parse(fs.readFileSync(manifestPath2, 'utf8'));
    assert.equal(manifestAfter2.fixtures[0].root, 'local_big');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('pipeline: Stage 7 PASS auto-promotes assets, writes summary/report context, and keeps changes uncommitted for git diff review', async () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Promoted core flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open core flow',
        '  - Assert: core works',
        '  - Teardown: clean core data',
        '  - Promote: core',
        '- **E2E-2**: Promoted branch flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open payment flow',
        '  - Assert: payment works',
        '  - Teardown: clean payment data',
        '  - Promote: branch:payments',
      ],
    });
    const stagingDir = path.join(dir, '.ai', 'live-fixtures-staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'promoted-sample.json'), '{"promoted":true}\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({
        casesFile: casesRel,
        drivers: 'orca-browser',
        affected: 'web',
        scope: '- `app.js`',
      }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let reportPrompt = '';
    const { deps, opencodeCalls } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const liveStagingDir = path.join(dir, '.ai', 'live-fixtures-staging');
        fs.mkdirSync(liveStagingDir, { recursive: true });
        fs.writeFileSync(path.join(liveStagingDir, 'promoted-sample.json'), '{"promoted":true}\n', 'utf8');
        const obj = liveResult({
          passed_count: 2,
          passed_cases: ['E2E-1', 'E2E-2'],
          drivers_used: ['orca-browser'],
        });
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_promote', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const baseOpenCode = deps.opencode;
    deps.opencode = async (opts) => {
      if (opts.title === 'Super-Orch report') {
        reportPrompt = opts.prompt;
      }
      return baseOpenCode(opts);
    };
    const config = resolveConfig(dir, { slug: 'auto-promote', maxRefineRounds: 0 });
    const { state, summaryPath, reportPath } = await runPipeline({
      cwd: dir,
      config,
      mode: 'from-plan',
      deps,
    });
    assert.equal(state.status, 'completed');
    assert.equal(state.liveVerifyStatus, 'passed');
    assert.ok(state.completedSteps.includes('live_promote'));
    assert.equal(state.livePromoteSummary.skipped, false);
    assert.equal(state.livePromoteSummary.promotedCases.length, 2);
    assert.equal(state.livePromoteSummary.coreAdditions.length, 1);
    assert.equal(state.livePromoteSummary.promotedFixtures.length, 1);
    assert.equal(state.steps.live_promote.promotedCases, 2);
    assert.equal(state.steps.live_promote.coreAdditions, 1);

    const corePath = path.join(dir, '.live-tests', 'suites', 'core-flows.md');
    const branchPath = path.join(dir, '.live-tests', 'suites', 'branches', 'payments.md');
    assert.equal(fs.existsSync(corePath), true);
    assert.equal(fs.existsSync(branchPath), true);
    const coreText = fs.readFileSync(corePath, 'utf8');
    assert.match(coreText, /E2E-CORE-1/);
    assert.match(coreText, /<!-- promoted-by: auto-promote \| core-addition-review -->/);
    assert.match(fs.readFileSync(branchPath, 'utf8'), /E2E-PAYMENTS-1/);
    assert.equal(fs.existsSync(path.join(dir, '.live-tests', 'fixtures', 'generated', 'promoted-sample.json')), true);

    const summary = fs.readFileSync(summaryPath, 'utf8');
    assert.match(summary, /Live Promote Summary\*\*: promotedCases=2/);
    assert.match(summary, /coreAdditions=1/);
    assert.match(summary, /E2E-CORE-1/);
    assert.match(summary, /CORE ADDITIONS|core-addition-review/i);
    assert.match(summary, /Live Suite Selection\*\*:/);
    assert.match(reportPrompt, /测试资产沉淀清单/);
    assert.match(reportPrompt, /E2E-CORE-1/);
    assert.match(reportPrompt, /core-addition-review/);
    assert.match(reportPrompt, /Live asset promotion:/);
    assert.ok(fs.existsSync(reportPath));
    const reportText = fs.readFileSync(reportPath, 'utf8');
    assert.match(reportText, /测试资产|\| ?模型|Live/);

    // Changes remain in the working tree (not committed into HEAD/base history).
    const committed = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ok(!committed.includes('.live-tests/suites/core-flows.md'));
    assert.equal(fs.existsSync(corePath), true);
    assert.ok(fs.existsSync(path.join(dir, '.live-tests', 'fixtures', 'manifest.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: locked stages restore .live-tests/fixtures/reference and existing L0/L1 suites modified by coder', async () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const liveRoot = path.join(dir, '.live-tests');
    const refFile = path.join(liveRoot, 'fixtures', 'reference', 'ref.txt');
    const smokePath = path.join(liveRoot, 'suites', 'smoke.md');
    const corePath = path.join(liveRoot, 'suites', 'core-flows.md');
    fs.writeFileSync(refFile, 'ORIGINAL REFERENCE\n', 'utf8');
    fs.appendFileSync(
      smokePath,
      '\n- **E2E-90**: Existing smoke\n  - Surface: web\n  - Steps: open\n  - Assert: ok\n',
      'utf8',
    );
    fs.appendFileSync(
      corePath,
      '\n- **E2E-CORE-9**: Existing core\n  - Surface: web\n  - Steps: open\n  - Assert: ok\n',
      'utf8',
    );
    const smokeBefore = fs.readFileSync(smokePath, 'utf8');
    const coreBefore = fs.readFileSync(corePath, 'utf8');
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir);
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({ casesFile: casesRel, drivers: 'orca-browser', affected: 'web' }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult();
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_ref', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const baseOpenCode = deps.opencode;
    deps.opencode = async (opts) => {
      if (opts.title === 'Super-Orch implement') {
        fs.writeFileSync(refFile, 'TAMPERED\n', 'utf8');
        fs.writeFileSync(path.join(liveRoot, 'fixtures', 'reference', 'injected.txt'), 'NEW FILE\n', 'utf8');
        fs.writeFileSync(smokePath, '# HACKED SMOKE\n', 'utf8');
        fs.writeFileSync(corePath, '# HACKED CORE\n', 'utf8');
        fs.appendFileSync(path.join(dir, 'app.js'), '// implement locked\n', 'utf8');
        return { sessionId: 'ses_impl_tamper', text: 'implemented', durationSec: 1, usage: { total_tokens: 20 } };
      }
      return baseOpenCode(opts);
    };
    const config = resolveConfig(dir, { slug: 'locked-ref-guard', maxRefineRounds: 0 });
    const { state } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(fs.readFileSync(refFile, 'utf8'), 'ORIGINAL REFERENCE\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'fixtures', 'reference', 'injected.txt')), false);
    assert.equal(fs.readFileSync(smokePath, 'utf8'), smokeBefore);
    assert.equal(fs.readFileSync(corePath, 'utf8'), coreBefore);
    assert.ok(state.reviewMetrics.protectedAiRestoredCount >= 1);
    assert.ok(Array.isArray(state.steps.implement.protectedAiRestored));
    assert.ok(state.steps.implement.protectedAiRestored.some((n) => n.includes('.live-tests/fixtures/reference')));
    assert.ok(state.steps.implement.protectedAiRestored.includes('.live-tests/suites/smoke.md'));
    assert.ok(state.steps.implement.protectedAiRestored.includes('.live-tests/suites/core-flows.md'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: --no-live-promote skips promotion while recording live_promote summary', async () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Core flow would be promoted',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: ok',
        '  - Promote: core',
      ],
    });
    const corePath = path.join(dir, '.live-tests', 'suites', 'core-flows.md');
    const coreBefore = fs.readFileSync(corePath, 'utf8');
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({ casesFile: casesRel, drivers: 'orca-browser', affected: 'web' }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult();
        writeLiveReport(dir, obj);
        return { sessionId: 'ses_lv_no_promote', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 20 } };
      },
    });
    const config = resolveConfig(dir, { slug: 'no-auto-promote', maxRefineRounds: 0, liveAutoPromote: false });
    const { state, summaryPath } = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.ok(state.completedSteps.includes('live_promote'));
    assert.equal(state.livePromoteSummary.skipped, true);
    assert.equal(state.livePromoteSummary.reason, 'config_disabled');
    assert.equal(state.steps.live_promote.skipped, true);
    assert.equal(fs.readFileSync(corePath, 'utf8'), coreBefore);
    assert.match(fs.readFileSync(summaryPath, 'utf8'), /Live Promote Summary\*\*: skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git-guard/archive: .live-tests/local private data never enters checkpoints/diffs/fingerprints, rollback, cleanup, or archive', () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    ensureGitInfoExclude(dir, { liveTestsDir: '.live-tests' });
    const localDir = path.join(dir, '.live-tests', 'local');
    const privateFile = path.join(localDir, 'private.json');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(privateFile, '{"private":"do-not-commit"}\n', 'utf8');
    const git = createGitGuard();
    const base = git.getHeadCommit(dir);
    fs.appendFileSync(path.join(dir, 'app.js'), '// wip change\n', 'utf8');
    const cp = git.createCheckpoint(dir, 'wip with local private data');
    assert.ok(cp);
    assert.notEqual(cp, base);
    const committed = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ok(!committed.includes('.live-tests/local/private.json'));
    assert.equal(fs.readFileSync(privateFile, 'utf8'), '{"private":"do-not-commit"}\n');

    // Fingerprint ignores local private writes and status excludes them.
    const fp1 = git.getWorkingTreeFingerprint(dir);
    fs.writeFileSync(path.join(localDir, 'another.local.json'), '{"x":1}\n', 'utf8');
    assert.equal(git.getWorkingTreeFingerprint(dir), fp1);
    assert.ok(!git.getStatusShort(dir).includes('.live-tests/local'));

    // Rollback restores business source changes but preserves local private files.
    assert.equal(git.rollbackWorkingTreeTo(dir, base, { extraExcludes: [] }), true);
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('wip change'), false);
    assert.equal(fs.readFileSync(privateFile, 'utf8'), '{"private":"do-not-commit"}\n');
    assert.equal(fs.existsSync(path.join(localDir, 'another.local.json')), true);

    // Cleanup removes task-hot staging only; archive never copies private live-tests/local files.
    const staging = path.join(dir, '.ai', 'live-fixtures-staging');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'candidate.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(localDir, 'fixtures'), { recursive: true });
    const localBig = path.join(localDir, 'fixtures', 'big.bin');
    fs.writeFileSync(localBig, Buffer.from('large local private'), 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'live-inputs.local.env'), 'SECRET=never-archive\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'profiles.local.env'), 'SECRET2=never-archive-2\n', 'utf8');
    cleanStaleRunArtifacts(dir);
    assert.equal(fs.existsSync(staging), false);
    assert.equal(fs.existsSync(localBig), true);
    assert.equal(fs.existsSync(privateFile), true);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-inputs.local.env')), true);
    const archived = archiveRunArtifacts(dir, {
      slug: 'local-guard',
      now: new Date(2026, 11, 23, 10, 0, 0),
      liveCasesFile: '.ai/profiles.local.env',
    });
    assert.ok(!archived.copied.includes('live-inputs.local.env'));
    assert.ok(!archived.copied.includes('profiles.local.env'));
    assert.ok(!JSON.stringify(archived).includes('.live-tests/local'));
    assert.equal(
      fs.existsSync(path.join(dir, '.ai', archived.relativeArchiveDir, '.live-tests', 'local', 'private.json')),
      false,
    );
    assert.equal(fs.existsSync(localBig), true);
    assert.equal(fs.readFileSync(privateFile, 'utf8'), '{"private":"do-not-commit"}\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('self-review regressions: manifest default roots, optional external roots, unknown fixture root, Base Suite selection, and probe selected suites', () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const liveRoot = path.join(dir, '.live-tests');
    fs.mkdirSync(path.join(liveRoot, 'fixtures', 'reference'), { recursive: true });
    fs.writeFileSync(path.join(liveRoot, 'fixtures', 'reference', 'ref.json'), '{"ref":1}\n', 'utf8');
    fs.writeFileSync(
      path.join(liveRoot, 'fixtures', 'manifest.json'),
      JSON.stringify(
        {
          version: 1,
          roots: {
            external_samples: { type: 'external', env: 'LIVE_ASSET_ROOT_EXTERNAL_SAMPLES', required: false },
          },
          fixtures: [
            { id: 'ref', root: 'reference', path: 'ref.json', required: true },
            { id: 'ghost', root: 'unknown_root', path: 'x.txt', required: false },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    const ctx = loadLiveAssetsContext(dir, { config: { liveTestsDir: '.live-tests' } });
    assert.ok(ctx.manifest.roots.repo_gen, 'default repo_gen root must survive custom manifest roots');
    assert.ok(ctx.manifest.roots.local_big, 'default local_big root must survive custom manifest roots');
    assert.ok(ctx.manifest.roots.reference, 'default reference root must survive custom manifest roots');
    const roots = resolveLiveAssetRoots(dir, {
      config: { liveTestsDir: '.live-tests' },
      processEnv: {},
      manifest: ctx.manifest,
    });
    assert.deepEqual(roots.missingAssetRoots, [], 'optional external root must not block readiness');
    const fx = resolveLiveFixtures(dir, {
      config: { liveTestsDir: '.live-tests' },
      assetsCtx: ctx,
      processEnv: {},
      referencedFixtureIds: ['ref'],
      includeManifestRequired: true,
    });
    assert.deepEqual(fx.missingFixtures, []);
    assert.deepEqual(fx.missingAssetRoots, []);
    const ref = resolveFixtureReference('ref', { manifest: ctx.manifest, resolvedRoots: roots, cwd: dir });
    assert.equal(ref.ok, true);
    assert.equal(ref.readonly, true);
    assert.equal(
      resolveFixtureReference('ghost', { manifest: ctx.manifest, resolvedRoots: roots, cwd: dir }).reason,
      'root_not_resolved',
    );

    // Legacy Base Suite pointing at a .live-tests suite counts as selecting it.
    fs.mkdirSync(path.join(liveRoot, 'suites', 'branches'), { recursive: true });
    fs.writeFileSync(
      path.join(liveRoot, 'suites', 'branches', 'payments.md'),
      ['---', 'tier: branch', 'module: payments', 'paths: [src/pay/**]', '---', ''].join('\n'),
      'utf8',
    );
    const ctx2 = loadLiveAssetsContext(dir, { config: { liveTestsDir: '.live-tests' } });
    const selection = selectLiveSuitesForScope(ctx2, {
      scopeText: '- `src/pay/index.js`',
      affectedSurfaces: ['web'],
      baseSuites: ['.live-tests/suites/branches/payments.md'],
    });
    assert.equal(selection.ok, true);
    assert.ok(selection.selectedSuiteObjects.some((s) => s.relPath === '.live-tests/suites/branches/payments.md'));

    const probeOk = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: {
        drivers: ['orca-browser'],
        selectedSuites: ['.live-tests/suites/branches/payments.md'],
        missingSelectedSuites: [],
        invalidSelectedSuites: [],
      },
      orca: { available: true },
    });
    assert.equal(probeOk.ok, true);
    const probeGone = probeLiveVerifyEnvironment({
      cwd: dir,
      planInfo: {
        drivers: ['orca-browser'],
        selectedSuites: ['.live-tests/suites/branches/gone.md'],
        missingSelectedSuites: [],
        invalidSelectedSuites: [],
      },
      orca: { available: true },
    });
    assert.equal(probeGone.ok, false);
    assert.match(probeGone.blockedReason, /selected_suite_missing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('review fix B1: selectLiveSuitesForScope keeps same-basename suites distinct across tiers', () => {
  const dir = makeTempGitRepo();
  try {
    const suitesRoot = path.join(dir, '.live-tests', 'suites');
    fs.mkdirSync(path.join(suitesRoot, 'branches'), { recursive: true });
    fs.mkdirSync(path.join(suitesRoot, 'regressions'), { recursive: true });
    fs.writeFileSync(
      path.join(suitesRoot, 'branches', 'auth.md'),
      ['---', 'tier: branch', 'module: auth', 'paths: [src/auth/**]', 'requires_accounts: [branch-account]', '---', ''].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(suitesRoot, 'regressions', 'auth.md'),
      ['---', 'tier: regression', 'module: auth', 'paths: [src/auth/**]', 'requires_accounts: [reg-account]', '---', ''].join('\n'),
      'utf8',
    );
    const ctx = loadLiveAssetsContext(dir, { config: { liveTestsDir: '.live-tests' } });
    const scope = '## Scope & Files\n- `src/auth/login.js`';
    const selectedBranch = selectLiveSuitesForScope(ctx, {
      scopeText: scope,
      affectedSurfaces: ['web'],
      selectedSuites: ['.live-tests/suites/branches/auth.md'],
    });
    assert.equal(selectedBranch.ok, false);
    assert.ok(selectedBranch.missingSelectedSuites.includes('.live-tests/suites/regressions/auth.md'));
    assert.ok(!selectedBranch.missingSelectedSuites.includes('.live-tests/suites/branches/auth.md'));
    assert.deepEqual(
      selectedBranch.selectedSuiteObjects.map((s) => s.relPath),
      ['.live-tests/suites/branches/auth.md'],
    );
    assert.ok(!selectedBranch.recommendedNotSelected.includes('.live-tests/suites/branches/auth.md'));
    const selectedRegression = selectLiveSuitesForScope(ctx, {
      scopeText: scope,
      affectedSurfaces: ['web'],
      selectedSuites: ['.live-tests/suites/regressions/auth.md'],
    });
    assert.equal(selectedRegression.ok, false);
    assert.ok(selectedRegression.missingSelectedSuites.includes('.live-tests/suites/branches/auth.md'));
    assert.deepEqual(
      selectedRegression.selectedSuiteObjects.map((s) => s.relPath),
      ['.live-tests/suites/regressions/auth.md'],
    );
    const bothSelected = selectLiveSuitesForScope(ctx, {
      scopeText: scope,
      affectedSurfaces: ['web'],
      selectedSuites: ['.live-tests/suites/branches/auth.md', '.live-tests/suites/regressions/auth.md'],
    });
    assert.equal(bothSelected.ok, true);
    assert.deepEqual(bothSelected.missingSelectedSuites, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix B2/R2: promoteLiveAssets preserves pre-existing fixture refs on ID collision and lists generated files', () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const liveRoot = path.join(dir, '.live-tests');
    const manifestPath = path.join(liveRoot, 'fixtures', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.fixtures = [
      {
        id: 'login-sample',
        root: 'reference',
        path: 'login-sample.json',
        purpose: 'pre-existing reference fixture',
        required: true,
        sha256: 'a'.repeat(64),
        addedBy: 'human',
      },
    ];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    const stagingDir = path.join(dir, '.ai', 'live-fixtures-staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'login-sample.json'), '{"new":true}\n', 'utf8');
    const casesPath = path.join(dir, '.ai', 'live-verify-cases.md');
    fs.mkdirSync(path.dirname(casesPath), { recursive: true });
    fs.writeFileSync(
      casesPath,
      [
        '# Live Verification Cases',
        '## Test Cases',
        '- **E2E-1**: Uses pre-existing fixture',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Fixtures: [login-sample]',
        '  - Steps: open page with fixture',
        '  - Assert: visible',
        '  - Promote: branch:payments',
      ].join('\n'),
      'utf8',
    );
    const summary = promoteLiveAssets(dir, {
      config: { liveTestsDir: '.live-tests', liveFixtureMaxBytes: 1024 * 1024 },
      slug: 'collision',
      casesFilePath: casesPath,
      passedCases: ['E2E-1'],
      stagingDir,
    });
    assert.equal(summary.skipped, false);
    assert.ok(summary.promotedFixtures.some((f) => f.id === 'login-sample-2'));
    assert.ok(!summary.promotedFixtures.some((f) => f.id === 'login-sample'));
    const branchText = fs.readFileSync(path.join(liveRoot, 'suites', 'branches', 'payments.md'), 'utf8');
    assert.match(branchText, /Fixtures: \[login-sample\]/);
    assert.ok(!branchText.includes('login-sample-2'));
    const manifestAfter = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(manifestAfter.fixtures.map((f) => f.id).sort(), ['login-sample', 'login-sample-2']);
    const generatedRel = '.live-tests/fixtures/generated/login-sample.json';
    assert.equal(fs.existsSync(path.join(dir, generatedRel)), true);
    assert.ok(summary.updatedFiles.includes(generatedRel));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix R2: promoteLiveAssets defers .live-tests scaffold when every candidate is rejected', () => {
  const dir = makeTempGitRepo();
  try {
    const stagingDir = path.join(dir, '.ai', 'live-fixtures-staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'secret-fixture.txt'), 'password: hunter2\n', 'utf8');
    const summary = promoteLiveAssets(dir, {
      config: { liveTestsDir: '.live-tests' },
      slug: 'reject-all',
      stagingDir,
    });
    assert.equal(summary.skipped, false);
    assert.ok(summary.skippedSecrets.some((s) => s.kind === 'fixture'));
    assert.equal(fs.existsSync(path.join(dir, '.live-tests')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix B3: rollback preserves local tree via relocation and keeps tracked .gitkeep when local was absent', () => {
  const dir = makeTempGitRepo();
  try {
    const localDir = path.join(dir, '.live-tests', 'local');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, '.gitkeep'), '', 'utf8');
    execFileSync('git', ['add', '-f', '.live-tests/local/.gitkeep'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'track local gitkeep'], { cwd: dir, stdio: 'ignore' });
    const git = createGitGuard();
    const base = git.getHeadCommit(dir);
    fs.rmSync(localDir, { recursive: true, force: true });
    assert.equal(git.rollbackWorkingTreeTo(dir, base, { extraExcludes: [] }), true);
    assert.equal(fs.existsSync(path.join(localDir, '.gitkeep')), true);
    assert.equal(git.getStatusShort(dir), '');
    fs.mkdirSync(path.join(localDir, 'fixtures'), { recursive: true });
    const bigFile = path.join(localDir, 'fixtures', 'big.bin');
    fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024, 7));
    fs.appendFileSync(path.join(dir, 'app.js'), '// wip change\n', 'utf8');
    assert.equal(git.rollbackWorkingTreeTo(dir, base, { extraExcludes: [] }), true);
    assert.equal(fs.existsSync(bigFile), true);
    assert.equal(fs.statSync(bigFile).size, 2 * 1024 * 1024);
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('wip change'), false);
    const aiDir = path.join(dir, '.ai');
    const leftovers = fs.existsSync(aiDir)
      ? fs.readdirSync(aiDir).filter((name) => name.startsWith('.rollback-preserve-'))
      : [];
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix B4: pipeline records matched required suite selection missing in state.liveVerifyCoverage', async () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const suitePath = path.join(dir, '.live-tests', 'suites', 'branches', 'payments.md');
    fs.mkdirSync(path.dirname(suitePath), { recursive: true });
    fs.writeFileSync(
      suitePath,
      ['---', 'tier: branch', 'module: payments', 'paths: [src/pay/**]', '---', ''].join('\n'),
      'utf8',
    );
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir);
    fs.writeFileSync(
      path.join(dir, '.ai', 'plan.md'),
      makeNewLivePlan({
        casesFile: casesRel,
        drivers: 'orca-browser',
        affected: 'web',
        scope: '- `src/pay/index.js`',
      }),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    const { deps } = makeLiveDeps({
      dir,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        throw new Error('pipeline should pause before live_verify');
      },
    });
    const config = resolveConfig(dir, { slug: 'suite-missing', maxRefineRounds: 0 });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Pre-implement human input gate not ready/,
    );
    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.liveVerifyCoverage.suiteSelection.ok, false);
    assert.ok(
      paused.liveVerifyCoverage.suiteSelection.missing.includes('.live-tests/suites/branches/payments.md'),
    );
    assert.deepEqual(paused.liveVerifyCoverage.missingSelectedSuites, []);
    assert.ok(
      paused.liveVerifyCoverage.missingRequiredSuites.includes('.live-tests/suites/branches/payments.md'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix R1: explicit CLI asset root provenance survives resume and external roots must be directories', () => {
  const dir = makeTempGitRepo();
  try {
    const flowDir = path.join(dir, 'flow-assets');
    const envDir = path.join(dir, 'env-assets');
    fs.mkdirSync(flowDir, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.ai', 'flow.json'),
      JSON.stringify({ liveAssetRoots: { media: flowDir } }),
      'utf8',
    );
    fs.mkdirSync(path.join(dir, '.live-tests', 'fixtures'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.live-tests', 'fixtures', 'manifest.json'),
      JSON.stringify(
        {
          version: 1,
          roots: { media: { type: 'external', env: 'MEDIA_ROOT', readonly: true } },
          fixtures: [],
        },
        null,
        2,
      ),
      'utf8',
    );
    const cliCfg = resolveConfig(dir, { liveAssetRoots: { media: flowDir } });
    assert.deepEqual(cliCfg.liveAssetRootsCli, ['media']);
    let roots = resolveLiveAssetRoots(dir, { config: cliCfg, processEnv: { MEDIA_ROOT: envDir } });
    assert.equal(roots.roots.media.absPath, path.resolve(flowDir));
    assert.equal(roots.roots.media.source, 'cli');

    const flowCfg = resolveConfig(dir);
    assert.deepEqual(flowCfg.liveAssetRootsCli, []);
    roots = resolveLiveAssetRoots(dir, { config: flowCfg, processEnv: { MEDIA_ROOT: envDir } });
    assert.equal(roots.roots.media.source, 'env');

    const savedFlow = pickSavedConfig(flowCfg);
    fs.writeFileSync(path.join(dir, '.ai', 'flow.json'), JSON.stringify({ liveAssetRoots: {} }), 'utf8');
    const resumed = mergeResumeConfig(dir, savedFlow, {});
    assert.equal(resumed.liveAssetRoots.media, flowDir);
    roots = resolveLiveAssetRoots(dir, { config: resumed, processEnv: { MEDIA_ROOT: envDir } });
    assert.equal(roots.roots.media.source, 'env');

    const notADir = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(notADir, 'x', 'utf8');
    const fileCfg = resolveConfig(dir, { liveAssetRoots: { media: notADir } });
    roots = resolveLiveAssetRoots(dir, { config: fileCfg, processEnv: {} });
    assert.equal(roots.roots.media.exists, false);
    assert.ok(roots.missingAssetRoots.includes('media'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix R4: unknown Account IDs warn in preflight and Base Suite counts as L0 selection', () => {
  const dir = makeTempGitRepo();
  try {
    initLiveTestsScaffold(dir, { liveTestsDir: '.live-tests' });
    const smokePath = path.join(dir, '.live-tests', 'suites', 'smoke.md');
    fs.appendFileSync(
      smokePath,
      '\n- **E2E-99**: Smoke flow\n  - Surface: web\n  - Steps: open\n  - Assert: ok\n',
      'utf8',
    );
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const casesRel = '.ai/live-verify-cases.md';
    makeNewCasesFile(dir, {
      cases: [
        '- **E2E-1**: Typo account',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Account: readonly-uesr',
        '  - DataMode: destructive',
        '  - Steps: open page',
        '  - Assert: visible',
      ],
    });
    const plan = makeNewLivePlan({
      casesFile: casesRel,
      drivers: 'orca-browser',
      affected: 'web',
      baseSuite: '.live-tests/suites/smoke.md',
    });
    const info = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.ok(info.unknownAccountRefs.some((x) => x.accountId === 'readonly-uesr'));
    const notes = formatLiveVerifyPreflightNotes(info);
    assert.ok(notes.some((n) => /unknown Account ID/.test(n)));
    assert.ok(!notes.some((n) => /recommends running L0 Smoke/.test(n)));
    const direct = validateAccountDataModes(
      [{ id: 'E2E-1', account: 'readonly-uesr', dataMode: 'destructive' }],
      { 'readonly-user': { id: 'readonly-user', dataMode: 'readonly' } },
    );
    assert.ok(direct.unknownAccounts.some((x) => x.accountId === 'readonly-uesr'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePrdDoc({
  changelog = '- 2026-12-23: 初始版本',
  placeholder = false,
  secret = false,
  section3 = null,
} = {}) {
  return [
    '# 产品需求文档 (PRD)',
    '',
    '## 1. 需求背景与目标',
    '为产品提供清晰、可验证的核心业务能力。',
    '',
    '## 2. 业务核心改动',
    '新增面向用户的核心业务能力与边界规则。',
    '',
    '## 3. 核心业务逻辑与规则',
    section3 || (secret ? 'password: supersecret123' : placeholder ? '业务规则待定 [TODO]' : '输入有效数据时返回明确的业务结果。'),
    '',
    '## 4. 关键交互与 UI 设计',
    '无界面交互改动',
    '',
    '## 5. 业务验收标准',
    '用户可完成核心业务流程并看到正确反馈。',
    '',
    '## 6. 变更记录',
    changelog,
  ].join('\n');
}

function makePrdPipelinePlan({
  openQuestions = '',
  lockedPlan = '1. Update app.js with clean helper implementation and tests.',
} = {}) {
  return [
    '# Super-Orch Task Plan',
    '',
    '## Goal',
    'Implement safe arithmetic helper for the confirmed product requirement.',
    '',
    '## Scope & Files',
    '- `app.js`',
    '',
    '## Approach',
    'Add a helper in app.js following the PRD business rules.',
    '',
    '## Replan Triggers',
    '- Missing API or incompatible environment constraint.',
    '',
    '## Verify Commands',
    '```sh',
    'node -e "process.exit(0)"',
    '```',
    '',
    '## Live Verification Plan',
    'none',
    '',
    '## Open Questions (Q&A)',
    openQuestions,
    '',
    '## Locked Plan',
    lockedPlan,
  ].join('\n');
}

function createPrdPipelineDeps({
  dir,
  git = createGitGuard(),
  orca = makeFakeOrca(),
  logger = createLogger(dir, { silent: true }),
  onAgy = null,
  onOpencode = null,
  verify = async () => ({ ok: true, skipped: false, results: [] }),
} = {}) {
  const agyCalls = [];
  const opencodeCalls = [];
  const approve = (reviewName, conversationId) => {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', reviewName), '# Audit\nLGTM\n', 'utf8');
    return {
      text: 'ok',
      structuredOutput: {
        verdict: 'APPROVE',
        blocking_count: 0,
        action_items_count: 0,
        needs_human: false,
        summary: 'clean',
        key_issues: [],
      },
      conversationId,
      durationSec: 1,
      usage: { total_tokens: 10 },
    };
  };
  const agy = async (opts) => {
    agyCalls.push(opts);
    if (onAgy) {
      const custom = await onAgy(opts, { agyCalls });
      if (custom) return custom;
    }
    if (opts.schemaName === 'audit-1-verdict') return approve('review-1.md', 'c_a1');
    if (opts.schemaName?.startsWith('audit-2-verdict')) {
      return approve(`review-${opts.schemaName.match(/audit-(\d+)/)?.[1] || 2}.md`, 'c_a2');
    }
    if (opts.schemaName?.startsWith('audit-3-verdict')) return approve('review-3.md', 'c_a3');
    if (opts.schemaName?.startsWith('refine-answer')) {
      return {
        text: 'locked',
        structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked' },
        conversationId: 'c_ref',
        durationSec: 1,
        usage: { total_tokens: 10 },
      };
    }
    if (!opts.schemaName) {
      fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
      if (/pure-business Product Requirements Document/i.test(opts.prompt)) {
        fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), makePrdDoc(), 'utf8');
        return { text: 'prd', structuredOutput: null, conversationId: 'c_prd', durationSec: 1, usage: { total_tokens: 10 } };
      }
      if (/confirmed product documentation/i.test(opts.prompt)) {
        fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
        return { text: 'plan', structuredOutput: null, conversationId: 'c_plan', durationSec: 1, usage: { total_tokens: 10 } };
      }
      if (/Read `\.ai\/task\.md`/.test(opts.prompt)) {
        fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
        return { text: 'plan', structuredOutput: null, conversationId: 'c_plan2', durationSec: 1, usage: { total_tokens: 10 } };
      }
    }
    throw new Error(`Unexpected agy call: ${opts.schemaName || opts.prompt?.slice(0, 40)}`);
  };
  const opencode = async (opts) => {
    opencodeCalls.push(opts);
    if (onOpencode) {
      const custom = await onOpencode(opts, { opencodeCalls });
      if (custom) return custom;
    }
    if (opts.title.startsWith('Super-Orch refine-ask')) {
      return { sessionId: 'ses_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 5 } };
    }
    if (opts.title === 'Super-Orch implement') {
      fs.appendFileSync(path.join(dir, 'app.js'), '// implement prd\n', 'utf8');
      return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 10 } };
    }
    if (opts.title.startsWith('Super-Orch self-review')) {
      return { sessionId: 'ses_self', text: 'clean', durationSec: 1, usage: { total_tokens: 5 } };
    }
    if (opts.title === 'Super-Orch sync-prd') {
      return { sessionId: 'ses_sync', text: 'no drift', durationSec: 1, usage: { total_tokens: 5 } };
    }
    if (opts.title === 'Super-Orch report') {
      fs.writeFileSync(
        path.join(dir, '.ai', 'report.md'),
        '# 开发报告\n\n## 1. 背景与目标\nPRD integration.\n',
        'utf8',
      );
      return { sessionId: 'ses_report', text: 'report', durationSec: 1, usage: { total_tokens: 5 } };
    }
    throw new Error(`Unexpected opencode call: ${opts.title}`);
  };
  return {
    deps: { git, orca, logger, verify, opencode, agy },
    agyCalls,
    opencodeCalls,
    orca,
    git,
    logger,
    config: (overrides = {}) =>
      resolveConfig(dir, { maxRefineRounds: 0, maxAuditRounds: 1, ...overrides }),
  };
}

function extractReportLinkTarget(text) {
  const line = text.split(/\r?\n/).find((l) => l.includes(PRD_REPORT_LINK_MARKER));
  if (!line) return null;
  const match = line.match(/\]\(([^)]+)\)/);
  return match ? match[1] : null;
}

test('prd module: pure-business inspection, source resolution, formal publish, and idempotent report linking', () => {
  assert.equal(DEFAULT_PRD_DIR, 'docs/prd');
  assert.equal(DEFAULT_PRD_FILE, '.ai/prd.md');
  assert.equal(DEFAULT_PRD_INITIAL_FILE, '.ai/prd-initial.md');
  for (const heading of [
    '## 1. 需求背景与目标',
    '## 2. 业务核心改动',
    '## 3. 核心业务逻辑与规则',
    '## 4. 关键交互与 UI 设计',
    '## 5. 业务验收标准',
    '## 6. 变更记录',
  ]) {
    assert.ok(PRD_TEMPLATE.includes(heading), `PRD_TEMPLATE should include ${heading}`);
  }
  assert.ok(!PRD_TEMPLATE.includes('src/'), 'PRD template must stay pure business');

  const empty = inspectPrdDocument('  \n<!-- comment -->\n');
  assert.equal(empty.enabled, false);
  assert.equal(empty.hasExplicitNone, true);
  assert.equal(empty.ready, true);
  const none = inspectPrdDocument('none');
  assert.equal(none.enabled, false);
  assert.equal(none.ready, true);
  assert.equal(inspectPrdDocument('无').enabled, false);

  const templateInfo = inspectPrdDocument(PRD_TEMPLATE);
  assert.equal(templateInfo.enabled, true);
  assert.equal(templateInfo.ready, false);
  assert.ok(templateInfo.missingSections.length >= 4);

  const validText = makePrdDoc();
  const valid = inspectPrdDocument(validText);
  assert.equal(valid.enabled, true);
  assert.equal(valid.ready, true);
  assert.deepEqual(valid.missingSections, []);
  assert.equal(isPrdReady(validText), true);

  const missingSection2 = validText.replace(
    '新增面向用户的核心业务能力与边界规则。',
    '',
  );
  const missingInfo = inspectPrdDocument(missingSection2);
  assert.equal(missingInfo.ready, false);
  assert.ok(missingInfo.missingSections.some((s) => s.startsWith('2.')));

  const noUiSection = validText.replace('## 4. 关键交互与 UI 设计\n无界面交互改动\n', '');
  const noUiInfo = inspectPrdDocument(noUiSection);
  assert.equal(noUiInfo.ready, false);
  assert.ok(noUiInfo.missingSections.some((s) => s.startsWith('4.')));

  const placeholderInfo = inspectPrdDocument(makePrdDoc({ placeholder: true }));
  assert.equal(placeholderInfo.ready, false);
  assert.equal(placeholderInfo.hasPlaceholder, true);

  const secretInfo = inspectPrdDocument(makePrdDoc({ secret: true }));
  assert.equal(secretInfo.ready, false);
  assert.ok(secretInfo.secretWarnings.length > 0);

  const commentSecretInfo = inspectPrdDocument(
    makePrdDoc({
      section3: '<!-- password: supersecret123 -->\n输入有效数据时返回明确的业务结果。',
    }),
  );
  assert.equal(commentSecretInfo.ready, false);
  assert.ok(commentSecretInfo.secretWarnings.length > 0);

  assert.equal(
    shouldTriggerPrdGate({ config: { prdGate: 'auto' }, mode: 'task', prdEnabled: true }),
    true,
  );
  assert.equal(
    shouldTriggerPrdGate({ config: { prdGate: 'auto' }, mode: 'from-plan', prdEnabled: true }),
    false,
  );
  assert.equal(
    shouldTriggerPrdGate({ config: { prdGate: 'auto' }, mode: 'from-prd', prdEnabled: true }),
    false,
  );
  assert.equal(
    shouldTriggerPrdGate({ config: { prdGate: 'always' }, mode: 'from-plan', prdEnabled: true }),
    true,
  );
  assert.equal(
    shouldTriggerPrdGate({ config: { prdGate: 'never' }, mode: 'task', prdEnabled: true }),
    false,
  );
  assert.equal(
    shouldTriggerPrdGate({
      config: { prdGate: 'always' },
      mode: 'task',
      prdEnabled: true,
      prdGateApproved: true,
    }),
    false,
  );
  assert.equal(
    shouldTriggerPrdGate({ config: { prdGate: 'always' }, mode: 'task', prdEnabled: false }),
    false,
  );

  const dir = makeTempGitRepo();
  try {
    const outside = path.join(dir, 'notes', 'product.md');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, validText, 'utf8');
    const resolvedOutside = resolvePrdSourcePath(dir, 'notes/product.md', { prdDir: 'docs/prd' });
    assert.equal(resolvedOutside.insidePrdDir, false);
    assert.equal(resolvedOutside.sourcePath, 'notes/product.md');

    const inside = path.join(dir, 'docs', 'prd', 'existing.md');
    fs.mkdirSync(path.dirname(inside), { recursive: true });
    fs.writeFileSync(inside, validText, 'utf8');
    const resolvedInside = resolvePrdSourcePath(dir, 'docs/prd/existing.md', { prdDir: 'docs/prd' });
    assert.equal(resolvedInside.insidePrdDir, true);
    assert.equal(resolvedInside.sourcePath, 'docs/prd/existing.md');

    assert.throws(() => resolvePrdSourcePath(dir, 'notes/missing.md', { prdDir: 'docs/prd' }), /not found/);
    assert.throws(() => resolvePrdSourcePath(dir, 'notes', { prdDir: 'docs/prd' }), /not a regular file/);

    const staged = loadAndStageFromPrd(dir, 'notes/product.md', { prdDir: 'docs/prd' });
    assert.equal(staged.insidePrdDir, false);
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), validText);
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd-initial.md'), 'utf8'), validText);
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), `${validText}\n<!-- edited -->\n`, 'utf8');
    assert.equal(snapshotInitialPrdIfMissing(dir), false, 'existing prd-initial.md must not be overwritten');
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd-initial.md'), 'utf8'), validText);

    const fixedNow = new Date(2026, 11, 23, 10, 0, 0);
    const published = publishFormalPrd(dir, {
      prdDir: 'docs/prd',
      slug: 'My Feature',
      prdPath: '.ai/prd.md',
      now: fixedNow,
    });
    assert.equal(published.inPlace, false);
    assert.equal(published.displayPath, 'docs/prd/2026-12-23-my-feature.md');
    assert.ok(fs.existsSync(published.fullPath));

    const firstPublishedText = fs.readFileSync(published.fullPath, 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), `${validText}\n<!-- second publish -->\n`, 'utf8');
    const secondPublished = publishFormalPrd(dir, {
      prdDir: 'docs/prd',
      slug: 'My Feature',
      prdPath: '.ai/prd.md',
      now: fixedNow,
    });
    assert.equal(secondPublished.inPlace, false);
    assert.equal(secondPublished.displayPath, 'docs/prd/2026-12-23-my-feature-2.md');
    assert.equal(fs.readFileSync(published.fullPath, 'utf8'), firstPublishedText);
    assert.equal(
      fs.readFileSync(secondPublished.fullPath, 'utf8'),
      `${validText}\n<!-- second publish -->\n`,
      'colliding same-day PRD publishes must create a new file instead of overwriting',
    );

    const inPlace = publishFormalPrd(dir, {
      prdDir: 'docs/prd',
      slug: 'ignored',
      prdPath: '.ai/prd.md',
      sourcePath: 'docs/prd/existing.md',
      sourceInsidePrdDir: true,
      now: fixedNow,
    });
    assert.equal(inPlace.inPlace, true);
    assert.equal(inPlace.displayPath, 'docs/prd/existing.md');
    assert.equal(fs.readFileSync(inside, 'utf8'), fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'));

    const traversal = publishFormalPrd(dir, {
      prdDir: 'docs/prd',
      slug: 'safe-fallback',
      prdPath: '.ai/prd.md',
      sourcePath: '../escape.md',
      sourceInsidePrdDir: true,
      now: fixedNow,
    });
    assert.equal(traversal.inPlace, false);
    assert.equal(traversal.displayPath, 'docs/prd/2026-12-23-safe-fallback.md');
    assert.equal(fs.existsSync(path.join(dir, '..', 'escape.md')), false);

    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), makePrdDoc({ secret: true }), 'utf8');
    assert.equal(
      publishFormalPrd(dir, {
        prdDir: 'docs/prd',
        slug: 'secret-blocked',
        prdPath: '.ai/prd.md',
        now: fixedNow,
      }),
      null,
      'publishFormalPrd must refuse plaintext credential PRDs',
    );
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'prd', '2026-12-23-secret-blocked.md')), false);

    assert.equal(
      publishFormalPrd(dir, {
        prdDir: null,
        slug: 'disabled',
        prdPath: '.ai/prd.md',
        now: fixedNow,
      }),
      null,
    );

    const reportFull = path.join(dir, '.ai', 'report.md');
    const prdFull = published.fullPath;
    const prdDisplay = published.displayPath;
    const linked = prependPrdLinkToReport('# Report\n\nBody\n', {
      reportFullPath: reportFull,
      prdFullPath: prdFull,
      prdDisplayPath: prdDisplay,
    });
    assert.equal(linked.split(PRD_REPORT_LINK_MARKER).length - 1, 1);
    const target = extractReportLinkTarget(linked);
    assert.equal(target, '../docs/prd/2026-12-23-my-feature.md');
    assert.equal(path.resolve(path.dirname(reportFull), target), prdFull);

    const formalFull = path.join(dir, 'docs', 'dev-reports', '2026-12-23-my-feature.md');
    const relinked = prependPrdLinkToReport(linked, {
      reportFullPath: formalFull,
      prdFullPath: prdFull,
      prdDisplayPath: prdDisplay,
    });
    assert.equal(relinked.split(PRD_REPORT_LINK_MARKER).length - 1, 1);
    assert.equal(relinked.split(/\r?\n/).length, linked.split(/\r?\n/).length);
    const formalTarget = extractReportLinkTarget(relinked);
    assert.equal(formalTarget, '../prd/2026-12-23-my-feature.md');
    assert.equal(path.resolve(path.dirname(formalFull), formalTarget), prdFull);
    const idempotent = prependPrdLinkToReport(relinked, {
      reportFullPath: formalFull,
      prdFullPath: prdFull,
      prdDisplayPath: prdDisplay,
    });
    assert.equal(idempotent, relinked);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config/CLI: PRD defaults, validation, resume snapshot, --init-prd, flags, and --status fields', () => {
  const dir = makeTempGitRepo();
  try {
    const defaults = resolveConfig(dir);
    assert.equal(defaults.prd, true);
    assert.equal(defaults.prdDir, 'docs/prd');
    assert.equal(defaults.prdGate, 'auto');
    assert.equal(resolveConfig(dir, { prd: false }).prd, false);
    assert.equal(resolveConfig(dir, { prd: 'false' }).prd, false);
    assert.equal(resolveConfig(dir, { prdGate: 'always' }).prdGate, 'always');
    assert.equal(resolveConfig(dir, { prdGate: 'never' }).prdGate, 'never');
    assert.equal(resolveConfig(dir, { prdGate: 'bogus' }).prdGate, 'auto');
    assert.equal(resolveConfig(dir, { prdDir: 'qa/prd' }).prdDir, 'qa/prd');
    assert.equal(resolveConfig(dir, { prdDir: null }).prdDir, null);
    assert.equal(resolveConfig(dir, { prdDir: '   ' }).prdDir, null);

    const saved = resolveConfig(dir, { prd: false, prdDir: 'qa/prd', prdGate: 'always' });
    const picked = pickSavedConfig(saved);
    assert.equal(picked.prd, false);
    assert.equal(picked.prdDir, 'qa/prd');
    assert.equal(picked.prdGate, 'always');
    const restored = mergeResumeConfig(dir, saved, {});
    assert.equal(restored.prd, false);
    assert.equal(restored.prdDir, 'qa/prd');
    assert.equal(restored.prdGate, 'always');
    const overridden = mergeResumeConfig(dir, saved, {
      prd: true,
      prdDir: 'docs/prd',
      prdGate: 'never',
    });
    assert.equal(overridden.prd, true);
    assert.equal(overridden.prdDir, 'docs/prd');
    assert.equal(overridden.prdGate, 'never');

    const cli = path.resolve('bin/super-orch.mjs');
    const initOut = execFileSync(process.execPath, [cli, '--init-prd'], { cwd: dir, encoding: 'utf8' });
    assert.match(initOut, /Created/);
    const prdPath = path.join(dir, '.ai', 'prd.md');
    assert.equal(fs.readFileSync(prdPath, 'utf8'), PRD_TEMPLATE);
    fs.writeFileSync(prdPath, '# CUSTOM PRD MARKER\n', 'utf8');
    const initAgain = execFileSync(process.execPath, [cli, '--init-prd'], { cwd: dir, encoding: 'utf8' });
    assert.match(initAgain, /already exists/);
    assert.equal(fs.readFileSync(prdPath, 'utf8'), '# CUSTOM PRD MARKER\n');

    const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    for (const flag of [
      '--from-prd',
      '--prd-dir',
      '--no-prd-dir',
      '--no-prd',
      '--prd-gate',
      '--no-prd-gate',
      '--init-prd',
    ]) {
      assert.ok(help.includes(flag), `--help should mention ${flag}`);
    }

    assert.throws(
      () =>
        execFileSync(process.execPath, [cli, '--from-prd', 'notes/p.md', '--from-plan'], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      (err) => err.status !== 0 && /--from-prd cannot be combined/.test(String(err.stderr || '')),
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [cli, '--from-prd', 'notes/p.md', '--task', 'do it'], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      (err) => err.status !== 0 && /--from-prd cannot be combined/.test(String(err.stderr || '')),
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [cli, '--from-prd', 'notes/p.md', '--no-prd'], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      (err) =>
        err.status !== 0 &&
        /--from-prd cannot be combined with --no-prd/.test(String(err.stderr || '')),
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            cli,
            '--from-prd',
            'notes/missing.md',
            '--prd-dir',
            'qa/prd',
            '--no-prd',
            '--prd-gate',
            '--no-prd-gate',
            '--no-prd-dir',
          ],
          { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      (err) => err.status !== 0 && /Cannot run --from-prd/.test(String(err.stderr || '')),
    );

    const statusState = {
      status: 'needs_human',
      currentStep: 'prd_gate',
      completedSteps: ['prd'],
      config: saved,
      prdEnabled: true,
      prdSourcePath: 'docs/prd/existing.md',
      prdSourceInsidePrdDir: true,
      prdGateNeedsHuman: {
        prdFile: '.ai/prd.md',
        mode: 'from-prd',
        reason: '请审阅 .ai/prd.md',
      },
      prdGateApproved: false,
      publishedPrd: {
        fullPath: path.join(dir, 'docs', 'prd', 'existing.md'),
        displayPath: 'docs/prd/existing.md',
        inPlace: true,
      },
      calls: [],
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dir, '.ai', 'state.json'), JSON.stringify(statusState), 'utf8');
    const statusOut = execFileSync(process.execPath, [cli, '--status'], { cwd: dir, encoding: 'utf8' });
    const statusJson = JSON.parse(statusOut.trim());
    assert.equal(statusJson.prdEnabled, true);
    assert.equal(statusJson.prdSourcePath, 'docs/prd/existing.md');
    assert.equal(statusJson.prdGateNeedsHuman.prdFile, '.ai/prd.md');
    assert.equal(statusJson.prdGateApproved, false);
    assert.equal(statusJson.publishedPrd.displayPath, 'docs/prd/existing.md');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: --task generates PRD, pauses at prd_gate, resumes from human-edited PRD, publishes linked docs and archives PRD files', async () => {
  const dir = makeTempGitRepo();
  try {
    const harness = createPrdPipelineDeps({
      dir,
      onOpencode: async (opts) => {
        if (opts.title === 'Super-Orch sync-prd') {
          const current = fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir, '.ai', 'prd.md'),
            current.replace(
              '## 6. 变更记录\n',
              '## 6. 变更记录\n- 2026-12-23: 终版反漂移校准，验收标准与最终交付对齐\n',
            ),
            'utf8',
          );
          return { sessionId: 'ses_sync_custom', text: 'calibrated', durationSec: 1, usage: { total_tokens: 5 } };
        }
        return null;
      },
    });
    const config = harness.config({ slug: 'prd-task' });
    const initialPrd = makePrdDoc();

    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config,
          mode: 'task',
          task: '实现安全的算术辅助能力',
          deps: harness.deps,
        }),
      (err) => err.needsHuman === true && /Product documentation confirmation required/.test(err.message),
    );

    const paused = loadState(dir);
    assert.equal(paused.status, 'needs_human');
    assert.equal(paused.currentStep, 'prd_gate');
    assert.equal(paused.prdEnabled, true);
    assert.equal(paused.prdGateApproved, false);
    assert.ok(paused.prdGateNeedsHuman);
    assert.equal(paused.prdGateNeedsHuman.prdFile, '.ai/prd.md');
    assert.equal(paused.prdGateNeedsHuman.mode, 'task');
    assert.match(paused.prdGateNeedsHuman.reason, /\.ai\/prd\.md/);
    assert.ok(paused.completedSteps.includes('prd'));
    assert.ok(!paused.completedSteps.includes('prd_gate'));
    assert.ok(!paused.completedSteps.includes('plan'));
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'plan.md')), false, 'gate pause must not generate plan.md');
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), initialPrd);
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd-initial.md'), 'utf8'), initialPrd);
    assert.equal(harness.agyCalls.length, 1);
    assert.match(harness.agyCalls[0].prompt, /pure-business Product Requirements Document/);
    assert.ok(harness.orca.openedFiles.some((f) => f.filePath === '.ai/prd.md' && f.options?.focus === false));
    const gateCall = harness.orca.calls.find((c) => c.unread === true && /请确认产品文档/.test(c.comment || ''));
    assert.ok(gateCall, 'prd_gate should set Orca unread badge comment');
    assert.match(gateCall.comment, /🙋 \[请确认产品文档\]/);
    assert.ok(fs.readFileSync(path.join(dir, '.ai', 'run.log'), 'utf8').includes('请确认产品文档'));

    // Human edits PRD before resuming.
    const humanEditedPrd = initialPrd
      .replace(
        '用户可完成核心业务流程并看到正确反馈。',
        '用户可完成核心业务流程并看到正确反馈（人工确认补充）。',
      )
      .replace(
        '## 6. 变更记录\n',
        '## 6. 变更记录\n- 2026-12-23: 人工审阅补充验收反馈说明\n',
      );
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), humanEditedPrd, 'utf8');

    const { state } = await runPipeline({
      cwd: dir,
      config,
      mode: 'task',
      resume: true,
      deps: harness.deps,
    });

    assert.equal(state.status, 'completed');
    assert.equal(state.prdEnabled, true);
    assert.equal(state.prdGateApproved, true);
    assert.equal(state.prdGateNeedsHuman, null);
    assert.equal(state.prdSourcePath, null);
    assert.ok(state.completedSteps.includes('prd_gate'));
    assert.ok(state.completedSteps.includes('plan'));
    assert.ok(state.completedSteps.includes('sync_prd'));
    assert.ok(state.completedSteps.includes('publish_prd'));
    assert.ok(state.steps.sync_prd.changed === true);
    assert.equal(harness.agyCalls.filter((c) => /pure-business Product Requirements Document/.test(c.prompt || '')).length, 1);
    const planPromptCall = harness.agyCalls.find((c) => /confirmed product documentation/.test(c.prompt || ''));
    assert.ok(planPromptCall, 'resumed plan step should call neoPlanFromPrd');
    assert.equal(planPromptCall.prompt.includes('`.ai/prd.md`'), true);

    const finalPrd = fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8');
    assert.ok(finalPrd.includes('人工确认补充'));
    assert.ok(finalPrd.includes('终版反漂移校准，验收标准与最终交付对齐'));
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd-initial.md'), 'utf8'), initialPrd);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'prd-sync.diff')), false);
    const syncPromptCall = harness.opencodeCalls.find((c) => c.title === 'Super-Orch sync-prd');
    assert.ok(syncPromptCall.prompt.includes('.ai/prd-sync.diff'));
    assert.ok(syncPromptCall.prompt.includes('.ai/prd.md'));

    assert.ok(state.publishedPrd);
    assert.equal(state.publishedPrd.inPlace, false);
    assert.match(state.publishedPrd.displayPath, /^docs\/prd\/\d{4}-\d{2}-\d{2}-prd-task\.md$/);
    assert.ok(fs.existsSync(state.publishedPrd.fullPath));
    assert.equal(fs.readFileSync(state.publishedPrd.fullPath, 'utf8'), finalPrd);
    assert.equal(state.steps.publish_prd.path, state.publishedPrd.displayPath);

    assert.match(state.formalReportPath, /^docs\/dev-reports\/\d{4}-\d{2}-\d{2}-prd-task\.md$/);
    assert.equal(
      path.basename(state.formalReportPath),
      path.basename(state.publishedPrd.displayPath),
      'PRD and dev report must share finalizeNow date and slug',
    );

    const reportPath = path.join(dir, '.ai', 'report.md');
    const reportText = fs.readFileSync(reportPath, 'utf8');
    assert.ok(reportText.startsWith(PRD_REPORT_LINK_MARKER));
    assert.equal(reportText.split(PRD_REPORT_LINK_MARKER).length - 1, 1);
    const reportTarget = extractReportLinkTarget(reportText);
    assert.equal(path.resolve(path.dirname(reportPath), reportTarget), state.publishedPrd.fullPath);
    assert.equal(reportTarget, `../docs/prd/${path.basename(state.publishedPrd.fullPath)}`);
    assert.ok(reportText.includes(STATS_APPENDIX_MARKER) || reportText.includes('superorch-stats-appendix') || reportText.includes('duoflow-stats-appendix'));

    const formalFullPath = path.resolve(dir, state.formalReportPath);
    const formalText = fs.readFileSync(formalFullPath, 'utf8');
    assert.ok(formalText.startsWith(PRD_REPORT_LINK_MARKER));
    assert.equal(formalText.split(PRD_REPORT_LINK_MARKER).length - 1, 1);
    const formalTarget = extractReportLinkTarget(formalText);
    assert.equal(formalTarget, `../prd/${path.basename(state.publishedPrd.fullPath)}`);
    assert.equal(path.resolve(path.dirname(formalFullPath), formalTarget), state.publishedPrd.fullPath);

    const summaryText = fs.readFileSync(path.join(dir, '.ai', 'summary.md'), 'utf8');
    assert.match(summaryText, /- \*\*PRD\*\*: enabled=true/);
    assert.match(summaryText, /source=none/);
    assert.match(summaryText, /gate=approved/);
    assert.ok(summaryText.includes(state.publishedPrd.displayPath));
    const finalLogText = fs.readFileSync(path.join(dir, '.ai', 'run.log'), 'utf8');
    assert.match(
      finalLogText,
      /\[prd\] enabled=true, source=none, gate=approved \(auto\), published=docs\/prd\//,
    );
    const archiveDir = path.join(dir, state.archiveDir);
    assert.ok(fs.existsSync(path.join(archiveDir, 'prd.md')));
    assert.ok(fs.existsSync(path.join(archiveDir, 'prd-initial.md')));

    // --resume --force is idempotent: no new model calls, no duplicate files/links/appendix.
    const beforeOpenCodeCount = harness.opencodeCalls.length;
    const beforeAgyCount = harness.agyCalls.length;
    const prdFilesBefore = fs.readdirSync(path.join(dir, 'docs', 'prd')).sort();
    const reportFilesBefore = fs.readdirSync(path.join(dir, 'docs', 'dev-reports')).sort();
    const archiveDirsBefore = fs.readdirSync(path.join(dir, '.ai', 'archive')).sort();
    const forced = await runPipeline({
      cwd: dir,
      config,
      mode: 'task',
      resume: true,
      force: true,
      deps: harness.deps,
    });
    assert.equal(forced.state.status, 'completed');
    assert.equal(harness.opencodeCalls.length, beforeOpenCodeCount);
    assert.equal(harness.agyCalls.length, beforeAgyCount);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'docs', 'prd')).sort(), prdFilesBefore);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'docs', 'dev-reports')).sort(), reportFilesBefore);
    assert.deepEqual(fs.readdirSync(path.join(dir, '.ai', 'archive')).sort(), archiveDirsBefore);
    assert.equal(fs.readFileSync(reportPath, 'utf8'), reportText);
    assert.equal(fs.readFileSync(formalFullPath, 'utf8'), formalText);
    assert.equal(fs.readFileSync(reportPath, 'utf8').split(PRD_REPORT_LINK_MARKER).length - 1, 1);
    assert.equal(fs.readFileSync(formalFullPath, 'utf8').split(PRD_REPORT_LINK_MARKER).length - 1, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: --from-prd updates in place when source lives in prdDir and publishes outside sources into docs/prd', async () => {
  const dir1 = makeTempGitRepo();
  const dir2 = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir1, 'docs', 'prd'), { recursive: true });
    const inPlaceSource = path.join(dir1, 'docs', 'prd', 'existing-prd.md');
    fs.writeFileSync(inPlaceSource, makePrdDoc(), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir1, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add prd source'], { cwd: dir1, stdio: 'ignore' });
    const h1 = createPrdPipelineDeps({
      dir: dir1,
      onOpencode: async (opts) => {
        if (opts.title === 'Super-Orch sync-prd') {
          const current = fs.readFileSync(path.join(dir1, '.ai', 'prd.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir1, '.ai', 'prd.md'),
            current.replace('## 6. 变更记录\n', '## 6. 变更记录\n- 2026-12-23: 终版校准回写原位 PRD\n'),
            'utf8',
          );
          return { sessionId: 'ses_sync1', text: 'calibrated', durationSec: 1, usage: { total_tokens: 5 } };
        }
        return null;
      },
    });
    const res1 = await runPipeline({
      cwd: dir1,
      config: h1.config({ slug: 'from-prd-inplace' }),
      mode: 'from-prd',
      prdSourcePath: 'docs/prd/existing-prd.md',
      deps: h1.deps,
    });
    assert.equal(res1.state.status, 'completed');
    assert.equal(res1.state.prdEnabled, true);
    assert.equal(res1.state.prdSourceInsidePrdDir, true);
    assert.equal(res1.state.prdSourcePath, 'docs/prd/existing-prd.md');
    assert.ok(res1.state.completedSteps.includes('prd'));
    assert.ok(!res1.state.steps.prd_gate.status);
    assert.ok(res1.state.publishedPrd);
    assert.equal(res1.state.publishedPrd.inPlace, true);
    assert.equal(res1.state.publishedPrd.displayPath, 'docs/prd/existing-prd.md');
    assert.deepEqual(fs.readdirSync(path.join(dir1, 'docs', 'prd')), ['existing-prd.md']);
    assert.equal(fs.readFileSync(inPlaceSource, 'utf8'), fs.readFileSync(path.join(dir1, '.ai', 'prd.md'), 'utf8'));
    assert.ok(fs.readFileSync(inPlaceSource, 'utf8').includes('终版校准回写原位 PRD'));
    const planPrompt1 = h1.agyCalls.find((c) => /confirmed product documentation/.test(c.prompt || ''));
    assert.ok(planPrompt1, '--from-prd should call neoPlanFromPrd');
    const formal1 = path.resolve(dir1, res1.state.formalReportPath);
    assert.equal(
      extractReportLinkTarget(fs.readFileSync(formal1, 'utf8')),
      '../prd/existing-prd.md',
    );

    const outSourceRel = 'external/product-spec.md';
    const outSourceAbs = path.join(dir2, ...outSourceRel.split('/'));
    fs.mkdirSync(path.dirname(outSourceAbs), { recursive: true });
    const outSourceInitial = makePrdDoc();
    fs.writeFileSync(outSourceAbs, outSourceInitial, 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir2, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add external prd source'], { cwd: dir2, stdio: 'ignore' });
    const h2 = createPrdPipelineDeps({
      dir: dir2,
      onOpencode: async (opts) => {
        if (opts.title === 'Super-Orch sync-prd') {
          const current = fs.readFileSync(path.join(dir2, '.ai', 'prd.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir2, '.ai', 'prd.md'),
            current.replace('## 6. 变更记录\n', '## 6. 变更记录\n- 2026-12-23: 终版校准发布到 docs/prd\n'),
            'utf8',
          );
          return { sessionId: 'ses_sync2', text: 'calibrated', durationSec: 1, usage: { total_tokens: 5 } };
        }
        return null;
      },
    });
    const res2 = await runPipeline({
      cwd: dir2,
      config: h2.config({ slug: 'from-prd-outside' }),
      mode: 'from-prd',
      prdSourcePath: outSourceRel,
      deps: h2.deps,
    });
    assert.equal(res2.state.status, 'completed');
    assert.equal(res2.state.prdSourceInsidePrdDir, false);
    assert.equal(res2.state.prdSourcePath, outSourceRel);
    assert.equal(res2.state.publishedPrd.inPlace, false);
    assert.match(res2.state.publishedPrd.displayPath, /^docs\/prd\/\d{4}-\d{2}-\d{2}-from-prd-outside\.md$/);
    assert.ok(fs.existsSync(res2.state.publishedPrd.fullPath));
    assert.equal(fs.readFileSync(outSourceAbs, 'utf8'), outSourceInitial, 'external source file must not be overwritten');
    assert.deepEqual(
      fs.readdirSync(path.join(dir2, 'docs', 'prd')),
      [path.basename(res2.state.publishedPrd.fullPath)],
    );
    assert.ok(fs.readFileSync(res2.state.publishedPrd.fullPath, 'utf8').includes('终版校准发布到 docs/prd'));
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('pipeline: PRD protection in refine-ask/coder stages, refine-answer update and source-guard restore, preflight notes, and none compatibility', async () => {
  const dir1 = makeTempGitRepo();
  const dir2 = makeTempGitRepo();
  const dir3 = makeTempGitRepo();
  const dir4 = makeTempGitRepo();
  try {
    // dir1: refine-ask read-only + locked coder tamper restore + prompt injection
    fs.mkdirSync(path.join(dir1, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir1, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
    const originalPrd = makePrdDoc();
    fs.writeFileSync(path.join(dir1, '.ai', 'prd.md'), originalPrd, 'utf8');
    const h1 = createPrdPipelineDeps({
      dir: dir1,
      onOpencode: async (opts) => {
        if (opts.title.startsWith('Super-Orch refine-ask')) {
          fs.appendFileSync(path.join(dir1, '.ai', 'prd.md'), '\nREFINE_ASK_TAMPER\n', 'utf8');
          return { sessionId: 'ses_ref', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 5 } };
        }
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir1, 'app.js'), '// implement prd\n', 'utf8');
          fs.appendFileSync(path.join(dir1, '.ai', 'prd.md'), '\nIMPLEMENT_TAMPER\n', 'utf8');
          return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 5 } };
        }
        return null;
      },
    });
    const res1 = await runPipeline({
      cwd: dir1,
      config: h1.config({ slug: 'prd-guards', maxRefineRounds: 1 }),
      mode: 'from-plan',
      deps: h1.deps,
    });
    assert.equal(res1.state.status, 'completed');
    assert.equal(res1.state.prdEnabled, true);
    const prd1 = fs.readFileSync(path.join(dir1, '.ai', 'prd.md'), 'utf8');
    assert.ok(!prd1.includes('REFINE_ASK_TAMPER'));
    assert.ok(!prd1.includes('IMPLEMENT_TAMPER'));
    assert.ok(res1.state.reviewMetrics.protectedAiRestoredCount >= 2);
    assert.ok((res1.state.steps.implement.protectedAiRestored || []).includes('prd.md'));
    const refineAskPrompt = h1.opencodeCalls.find((c) => c.title.startsWith('Super-Orch refine-ask')).prompt;
    assert.match(refineAskPrompt, /\.ai\/prd\.md/);
    assert.match(refineAskPrompt, /READ-ONLY/);
    const selfReviewPrompt = h1.opencodeCalls.find((c) => c.title.startsWith('Super-Orch self-review')).prompt;
    assert.match(selfReviewPrompt, /Requirement compliance audit/);
    assert.match(selfReviewPrompt, /\.ai\/prd\.md/);
    const auditPrompt = h1.agyCalls.find((c) => c.schemaName === 'audit-1-verdict').prompt;
    assert.match(auditPrompt, /Requirement compliance audit/);
    assert.match(auditPrompt, /\.ai\/prd\.md/);
    const reportPrompt = h1.opencodeCalls.find((c) => c.title === 'Super-Orch report').prompt;
    assert.match(reportPrompt, /published PRD link/);
    const summary1 = fs.readFileSync(path.join(dir1, '.ai', 'summary.md'), 'utf8');
    assert.match(summary1, /gate=not_required/);

    // dir2: refine-answer may update PRD (fixing placeholder) and unlock only when PRD is ready
    fs.mkdirSync(path.join(dir2, '.ai'), { recursive: true });
    const plan2 = makePrdPipelinePlan({
      openQuestions: '- Q1 [OPEN] (blocking): 需要确认业务边界',
    });
    fs.writeFileSync(path.join(dir2, '.ai', 'plan.md'), plan2, 'utf8');
    const initialInvalidPrd = makePrdDoc({ placeholder: true });
    fs.writeFileSync(path.join(dir2, '.ai', 'prd.md'), initialInvalidPrd, 'utf8');
    const h2 = createPrdPipelineDeps({
      dir: dir2,
      onAgy: async (opts) => {
        if (opts.schemaName === 'refine-answer-r1') {
          const planPath = path.join(dir2, '.ai', 'plan.md');
          fs.writeFileSync(
            planPath,
            fs
              .readFileSync(planPath, 'utf8')
              .replace(/Q1 \[OPEN\][^\n]*/, 'Q1: [RESOLVED] 已明确业务边界'),
            'utf8',
          );
          const prdPath = path.join(dir2, '.ai', 'prd.md');
          fs.writeFileSync(
            prdPath,
            fs
              .readFileSync(prdPath, 'utf8')
              .replace('业务规则待定 [TODO]', '输入有效数据时返回明确的业务结果。')
              .replace('## 6. 变更记录\n', '## 6. 变更记录\n- 2026-12-23: Neo refine-answer 修订业务规则\n'),
            'utf8',
          );
          return {
            text: 'locked',
            structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked with prd sync' },
            conversationId: 'c_ref2',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        return null;
      },
    });
    const res2 = await runPipeline({
      cwd: dir2,
      config: h2.config({ slug: 'prd-refine-update', maxRefineRounds: 1 }),
      mode: 'from-plan',
      deps: h2.deps,
    });
    assert.equal(res2.state.status, 'completed');
    assert.equal(res2.state.steps.refine_1_neo.locked, true);
    assert.equal(res2.state.steps.refine_1_neo.prdReady, true);
    assert.equal(res2.state.steps.refine_1_neo.prdUpdated, true);
    const prd2 = fs.readFileSync(path.join(dir2, '.ai', 'prd.md'), 'utf8');
    assert.ok(prd2.includes('Neo refine-answer 修订业务规则'));
    assert.ok(!prd2.includes('[TODO]'));
    assert.match(fs.readFileSync(path.join(dir2, '.ai', 'run.log'), 'utf8'), /PRD contains unresolved placeholders/);

    // dir3: refine-answer out-of-bounds business source edit restores plan + PRD before fail-fast
    fs.mkdirSync(path.join(dir3, '.ai'), { recursive: true });
    const plan3 = makePrdPipelinePlan({
      openQuestions: '- Q1 [OPEN] (blocking): 待确认',
    });
    fs.writeFileSync(path.join(dir3, '.ai', 'plan.md'), plan3, 'utf8');
    const prd3Before = makePrdDoc();
    fs.writeFileSync(path.join(dir3, '.ai', 'prd.md'), prd3Before, 'utf8');
    const h3 = createPrdPipelineDeps({
      dir: dir3,
      onAgy: async (opts) => {
        if (opts.schemaName === 'refine-answer-r1') {
          fs.writeFileSync(
            path.join(dir3, '.ai', 'plan.md'),
            plan3.replace(/Q1 \[OPEN\][^\n]*/, 'Q1: [RESOLVED] 越界修改'),
            'utf8',
          );
          fs.appendFileSync(path.join(dir3, '.ai', 'prd.md'), '\n- 2026-12-23: 越界尝试修订 PRD\n', 'utf8');
          fs.appendFileSync(path.join(dir3, 'app.js'), '// neo out of bounds\n', 'utf8');
          return {
            text: 'locked',
            structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'tampered' },
            conversationId: 'c_ref3',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        return null;
      },
    });
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir3,
          config: h3.config({ slug: 'prd-refine-guard', maxRefineRounds: 1 }),
          mode: 'from-plan',
          deps: h3.deps,
        }),
      /outside \.ai\/ during refine-answer/,
    );
    const failed3 = loadState(dir3);
    assert.equal(failed3.status, 'failed');
    assert.equal(failed3.reviewMetrics.sourceGuardTriggered, 1);
    assert.equal(fs.readFileSync(path.join(dir3, '.ai', 'prd.md'), 'utf8'), prd3Before);
    const plan3After = fs.readFileSync(path.join(dir3, '.ai', 'plan.md'), 'utf8');
    assert.ok(plan3After.includes('- Q1 [OPEN] (blocking): 待确认'));
    assert.ok(!plan3After.includes('越界修改'));
    assert.equal(fs.readFileSync(path.join(dir3, '.ai', 'prd.md'), 'utf8').includes('越界尝试修订'), false);

    // dir4: explicit `none` PRD is fully backward compatible
    fs.mkdirSync(path.join(dir4, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir4, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
    fs.writeFileSync(path.join(dir4, '.ai', 'prd.md'), 'none\n', 'utf8');
    const h4 = createPrdPipelineDeps({ dir: dir4 });
    const res4 = await runPipeline({
      cwd: dir4,
      config: h4.config({ slug: 'prd-none' }),
      mode: 'from-plan',
      deps: h4.deps,
    });
    assert.equal(res4.state.status, 'completed');
    assert.equal(res4.state.prdEnabled, false);
    assert.equal(res4.state.publishedPrd, null);
    assert.ok(!res4.state.completedSteps.includes('sync_prd'));
    assert.ok(!res4.state.completedSteps.includes('publish_prd'));
    assert.equal(fs.existsSync(path.join(dir4, 'docs', 'prd')), false);
    const report4 = fs.readFileSync(path.join(dir4, '.ai', 'report.md'), 'utf8');
    assert.ok(!report4.includes(PRD_REPORT_LINK_MARKER));
    assert.ok(!/Requirement compliance audit/.test(h4.agyCalls.find((c) => c.schemaName === 'audit-1-verdict').prompt));
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
    fs.rmSync(dir4, { recursive: true, force: true });
  }
});

test('pipeline: sync_prd guards secret/invalid/runner failures and source-guard rollback or fail-fast non_retryable', async () => {
  const dirs = [];
  try {
    const setup = (name) => {
      const dir = makeTempGitRepo();
      dirs.push(dir);
      fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
      const prdBefore = makePrdDoc();
      fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), prdBefore, 'utf8');
      return { dir, prdBefore };
    };

    // 1) secret guard restores pre-sync PRD and continues finalize
    {
      const { dir, prdBefore } = setup('secret');
      const h = createPrdPipelineDeps({
        dir,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            const current = fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8');
            fs.writeFileSync(
              path.join(dir, '.ai', 'prd.md'),
              current.replace('## 3. 核心业务逻辑与规则\n', '## 3. 核心业务逻辑与规则\npassword: supersecret123\n'),
              'utf8',
            );
            return { sessionId: 'ses_sync_secret', text: 'secret drift', durationSec: 1, usage: { total_tokens: 5 } };
          }
          return null;
        },
      });
      const res = await runPipeline({
        cwd: dir,
        config: h.config({ slug: 'prd-sync-secret' }),
        mode: 'from-plan',
        deps: h.deps,
      });
      assert.equal(res.state.status, 'completed');
      assert.deepEqual(res.state.steps.sync_prd.skippedReason, 'secret_guard');
      assert.equal(res.state.steps.sync_prd.changed, false);
      assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), prdBefore);
      assert.ok(fs.existsSync(res.state.publishedPrd.fullPath));
      assert.equal(fs.existsSync(path.join(dir, '.ai', 'prd-sync.diff')), false);
    }

    // 2) invalid_prd guard restores pre-sync PRD
    {
      const { dir, prdBefore } = setup('invalid');
      const h = createPrdPipelineDeps({
        dir,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), makePrdDoc({ placeholder: true }), 'utf8');
            return { sessionId: 'ses_sync_invalid', text: 'invalid drift', durationSec: 1, usage: { total_tokens: 5 } };
          }
          return null;
        },
      });
      const res = await runPipeline({
        cwd: dir,
        config: h.config({ slug: 'prd-sync-invalid' }),
        mode: 'from-plan',
        deps: h.deps,
      });
      assert.equal(res.state.status, 'completed');
      assert.equal(res.state.steps.sync_prd.skippedReason, 'invalid_prd');
      assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), prdBefore);
    }

    // 3) ordinary runner error restores PRD and continues finalize
    {
      const { dir, prdBefore } = setup('runner');
      const h = createPrdPipelineDeps({
        dir,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            fs.appendFileSync(path.join(dir, '.ai', 'prd.md'), '\nPARTIAL_SYNC_WRITE\n', 'utf8');
            const err = createTypedError('simulated runner network failure ECONNRESET', { retryable: true });
            throw err;
          }
          return null;
        },
      });
      const res = await runPipeline({
        cwd: dir,
        config: h.config({ slug: 'prd-sync-runner', maxTransientRetries: 0, retryBackoffMs: 0 }),
        mode: 'from-plan',
        deps: h.deps,
      });
      assert.equal(res.state.status, 'completed');
      assert.equal(res.state.steps.sync_prd.skippedReason, 'runner_error');
      assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), prdBefore);
    }

    // 4) source guard with safe rollback restores PRD/plan, cleans out-of-bounds source, and continues
    {
      const { dir, prdBefore } = setup('rollback');
      fs.writeFileSync(path.join(dir, '.ai', 'note-protected.txt'), 'protected-v1\n', 'utf8');
      const h = createPrdPipelineDeps({
        dir,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            fs.appendFileSync(path.join(dir, 'app.js'), '// sync out of bounds\n', 'utf8');
            fs.appendFileSync(path.join(dir, '.ai', 'prd.md'), '\nSHOULD_RESTORE_PRD\n', 'utf8');
            fs.appendFileSync(path.join(dir, '.ai', 'plan.md'), '\nSHOULD_RESTORE_PLAN\n', 'utf8');
            return { sessionId: 'ses_sync_guard', text: 'source drift', durationSec: 1, usage: { total_tokens: 5 } };
          }
          return null;
        },
      });
      const res = await runPipeline({
        cwd: dir,
        config: h.config({ slug: 'prd-sync-rollback' }),
        mode: 'from-plan',
        deps: h.deps,
      });
      assert.equal(res.state.status, 'completed');
      assert.equal(res.state.steps.sync_prd.skippedReason, 'source_guard');
      assert.equal(res.state.steps.sync_prd.sourceGuardRestored, true);
      assert.equal(res.state.steps.sync_prd.changed, false);
      assert.equal(res.state.reviewMetrics.sourceGuardTriggered, 1);
      assert.ok(res.state.reviewMetrics.protectedAiRestoredCount >= 1);
      assert.ok(!fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('sync out of bounds'));
      assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('// implement prd'));
      assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), prdBefore);
      assert.ok(!fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8').includes('SHOULD_RESTORE_PLAN'));
      assert.equal(fs.existsSync(path.join(dir, '.ai', 'prd-sync.diff')), false);
    }

    // 5) source guard without safe rollback (startedDirty) fails fast non_retryable
    {
      const dir = makeTempGitRepo();
      dirs.push(dir);
      fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
      const prdBefore = makePrdDoc();
      fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), prdBefore, 'utf8');
      // Dirty initial working tree disables safe git rollback.
      fs.writeFileSync(path.join(dir, 'preexisting-dirty.txt'), 'dirty before run\n', 'utf8');
      const h = createPrdPipelineDeps({
        dir,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            fs.appendFileSync(path.join(dir, 'app.js'), '// sync out of bounds dirty\n', 'utf8');
            fs.appendFileSync(path.join(dir, '.ai', 'prd.md'), '\nSHOULD_RESTORE_DIRTY\n', 'utf8');
            return { sessionId: 'ses_sync_dirty', text: 'source drift', durationSec: 1, usage: { total_tokens: 5 } };
          }
          return null;
        },
      });
      await assert.rejects(
        () =>
          runPipeline({
            cwd: dir,
            config: h.config({ slug: 'prd-sync-dirty' }),
            mode: 'from-plan',
            deps: h.deps,
          }),
        (err) =>
          err.errorKind === 'non_retryable' &&
          /sync_prd/.test(err.message) &&
          /safe git rollback is unavailable/.test(err.message),
      );
      const failed = loadState(dir);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.currentStep, 'sync_prd');
      assert.ok(!failed.completedSteps.includes('sync_prd'));
      assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), prdBefore);
      assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('sync out of bounds dirty'));
    }

    // 6) rollback failure (clean repo but rollback returns false) also fails fast non_retryable
    {
      const { dir } = setup('rollback-fail');
      const baseGit = createGitGuard();
      const failingRollbackGit = { ...baseGit, rollbackWorkingTreeTo: () => false };
      const h = createPrdPipelineDeps({
        dir,
        git: failingRollbackGit,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            fs.appendFileSync(path.join(dir, 'app.js'), '// sync out of bounds rollback fail\n', 'utf8');
            return { sessionId: 'ses_sync_fail', text: 'source drift', durationSec: 1, usage: { total_tokens: 5 } };
          }
          return null;
        },
      });
      await assert.rejects(
        () =>
          runPipeline({
            cwd: dir,
            config: h.config({ slug: 'prd-sync-rollback-fail' }),
            mode: 'from-plan',
            deps: h.deps,
          }),
        (err) => err.errorKind === 'non_retryable' && /sync_prd/.test(err.message),
      );
      assert.equal(loadState(dir).status, 'failed');
    }

    // 7) runner error after out-of-bounds source edits still triggers source-guard rollback
    {
      const { dir, prdBefore } = setup('runner-source-rollback');
      const h = createPrdPipelineDeps({
        dir,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            fs.appendFileSync(path.join(dir, 'app.js'), '// runner error out of bounds\n', 'utf8');
            fs.appendFileSync(path.join(dir, '.ai', 'prd.md'), '\nSHOULD_RESTORE_BEFORE_THROW\n', 'utf8');
            throw createTypedError('simulated runner timeout after source edit', { retryable: true });
          }
          return null;
        },
      });
      const res = await runPipeline({
        cwd: dir,
        config: h.config({ slug: 'prd-sync-runner-guard', maxTransientRetries: 0, retryBackoffMs: 0 }),
        mode: 'from-plan',
        deps: h.deps,
      });
      assert.equal(res.state.status, 'completed');
      assert.equal(res.state.steps.sync_prd.skippedReason, 'source_guard');
      assert.equal(res.state.steps.sync_prd.sourceGuardRestored, true);
      assert.equal(res.state.steps.sync_prd.changed, false);
      assert.equal(res.state.reviewMetrics.sourceGuardTriggered, 1);
      assert.ok(!fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('runner error out of bounds'));
      assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('// implement prd'));
      assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), prdBefore);
      assert.equal(fs.existsSync(path.join(dir, '.ai', 'prd-sync.diff')), false);
    }

    // 8) runner error after out-of-bounds source edits without safe rollback (startedDirty) fails fast
    {
      const dir = makeTempGitRepo();
      dirs.push(dir);
      fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
      const prdBefore = makePrdDoc();
      fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), prdBefore, 'utf8');
      fs.writeFileSync(path.join(dir, 'preexisting-dirty.txt'), 'dirty before run\n', 'utf8');
      const h = createPrdPipelineDeps({
        dir,
        onOpencode: async (opts) => {
          if (opts.title === 'Super-Orch sync-prd') {
            fs.appendFileSync(path.join(dir, 'app.js'), '// runner error dirty out of bounds\n', 'utf8');
            fs.appendFileSync(path.join(dir, '.ai', 'prd.md'), '\nSHOULD_RESTORE_DIRTY_THROW\n', 'utf8');
            throw createTypedError('simulated runner crash after source edit', { retryable: true });
          }
          return null;
        },
      });
      await assert.rejects(
        () =>
          runPipeline({
            cwd: dir,
            config: h.config({ slug: 'prd-sync-runner-dirty', maxTransientRetries: 0, retryBackoffMs: 0 }),
            mode: 'from-plan',
            deps: h.deps,
          }),
        (err) =>
          err.errorKind === 'non_retryable' &&
          /sync_prd/.test(err.message) &&
          /safe git rollback is unavailable/.test(err.message),
      );
      const failed = loadState(dir);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.currentStep, 'sync_prd');
      assert.ok(!failed.completedSteps.includes('sync_prd'));
      assert.equal(failed.reviewMetrics.sourceGuardTriggered, 1);
      assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8'), prdBefore);
      assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('runner error dirty out of bounds'));
    }
  } finally {
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('pipeline: --from-prd accepts .ai/prd.md without cleanup data loss and sync_prd rejects a deleted PRD', async () => {
  const dir1 = makeTempGitRepo();
  const dir2 = makeTempGitRepo();
  try {
    // 1) `.ai/prd.md` as --from-prd source must be read before stale cleanup can delete it.
    fs.mkdirSync(path.join(dir1, '.ai'), { recursive: true });
    const sourcePrd = makePrdDoc();
    fs.writeFileSync(path.join(dir1, '.ai', 'prd.md'), sourcePrd, 'utf8');
    const h1 = createPrdPipelineDeps({ dir: dir1 });
    const res1 = await runPipeline({
      cwd: dir1,
      config: h1.config({ slug: 'prd-hot-source' }),
      mode: 'from-prd',
      prdSourcePath: '.ai/prd.md',
      deps: h1.deps,
    });
    assert.equal(res1.state.status, 'completed');
    assert.equal(res1.state.prdEnabled, true);
    assert.equal(fs.readFileSync(path.join(dir1, '.ai', 'prd-initial.md'), 'utf8'), sourcePrd);
    assert.ok(res1.state.publishedPrd);
    assert.equal(fs.readFileSync(res1.state.publishedPrd.fullPath, 'utf8'), sourcePrd);

    // 2) A rogue sync_prd that deletes `.ai/prd.md` must be treated as invalid_prd and restore the PRD.
    fs.mkdirSync(path.join(dir2, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir2, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
    const originalPrd = makePrdDoc();
    fs.writeFileSync(path.join(dir2, '.ai', 'prd.md'), originalPrd, 'utf8');
    const h2 = createPrdPipelineDeps({
      dir: dir2,
      onOpencode: async (opts) => {
        if (opts.title === 'Super-Orch sync-prd') {
          fs.unlinkSync(path.join(dir2, '.ai', 'prd.md'));
          return { sessionId: 'ses_sync_deleted', text: 'deleted prd', durationSec: 1, usage: { total_tokens: 5 } };
        }
        return null;
      },
    });
    const res2 = await runPipeline({
      cwd: dir2,
      config: h2.config({ slug: 'prd-sync-deleted' }),
      mode: 'from-plan',
      deps: h2.deps,
    });
    assert.equal(res2.state.status, 'completed');
    assert.equal(res2.state.steps.sync_prd.skippedReason, 'invalid_prd');
    assert.equal(res2.state.steps.sync_prd.changed, false);
    assert.equal(fs.readFileSync(path.join(dir2, '.ai', 'prd.md'), 'utf8'), originalPrd);
    assert.ok(res2.state.publishedPrd);
    assert.equal(fs.readFileSync(res2.state.publishedPrd.fullPath, 'utf8'), originalPrd);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('pipeline: --task PRD generation source guard protects plan.md and removes partial .ai/prd.md', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const preexistingPlan = '# Existing Stage A Plan\n\n## Goal\nDo not lose me.\n';
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), preexistingPlan, 'utf8');
    const h = createPrdPipelineDeps({
      dir,
      onAgy: async (opts) => {
        if (/pure-business Product Requirements Document/i.test(opts.prompt || '')) {
          fs.appendFileSync(path.join(dir, '.ai', 'plan.md'), '\nTAMPERED_PLAN\n', 'utf8');
          fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), makePrdDoc(), 'utf8');
          fs.appendFileSync(path.join(dir, 'app.js'), '// prd out of bounds\n', 'utf8');
          return {
            text: 'prd',
            structuredOutput: null,
            conversationId: 'c_prd_bad',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        return null;
      },
    });
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: h.config({ slug: 'task-prd-guard', prdGate: 'never' }),
          mode: 'task',
          task: '实现业务能力',
          deps: h.deps,
        }),
      /outside \.ai\/ during PRD generation/,
    );
    const failed = loadState(dir);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reviewMetrics.sourceGuardTriggered, 1);
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8'), preexistingPlan);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'prd.md')), false);
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('prd out of bounds'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: publish_prd refuses plaintext credentials in initial PRD (including HTML comments)', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePrdPipelinePlan(), 'utf8');
    const secretPrd = makePrdDoc({
      section3: '<!-- password: supersecret123 -->\n输入有效数据时返回明确的业务结果。',
    });
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), secretPrd, 'utf8');
    const h = createPrdPipelineDeps({ dir });
    const preflightInfo = preflightPlan(dir, makePrdPipelinePlan(), h.config(), { prdEnabled: true });
    assert.equal(preflightInfo.prdReady, false);
    assert.ok(preflightInfo.notes.some((note) => /PRD secret warnings/.test(note)));
    const res = await runPipeline({
      cwd: dir,
      config: h.config({ slug: 'prd-secret-publish', maxRefineRounds: 0 }),
      mode: 'from-plan',
      deps: h.deps,
    });
    assert.equal(res.state.status, 'completed');
    assert.equal(res.state.prdEnabled, true);
    assert.equal(res.state.steps.sync_prd.skippedReason, 'secret_guard');
    assert.equal(res.state.steps.publish_prd.skipped, true);
    assert.equal(res.state.steps.publish_prd.reason, 'secret_guard');
    assert.equal(res.state.publishedPrd, null);
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'prd')), false);
    const report = fs.readFileSync(path.join(dir, '.ai', 'report.md'), 'utf8');
    assert.ok(!report.includes(PRD_REPORT_LINK_MARKER));
    const log = fs.readFileSync(path.join(dir, '.ai', 'run.log'), 'utf8');
    assert.match(log, /\[publish_prd\] Refusing to publish formal PRD/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: --from-prd fails fast for none/empty PRD sources or --no-prd without .ai/task.md', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'none-prd.md'), 'none\n', 'utf8');
    const h = createPrdPipelineDeps({ dir });
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: h.config({ slug: 'from-prd-none' }),
          mode: 'from-prd',
          prdSourcePath: 'none-prd.md',
          deps: h.deps,
        }),
      (err) =>
        /--from-prd requires a non-empty enabled \.ai\/prd\.md/.test(err.message) &&
        /cannot be combined with --no-prd/.test(err.message),
    );
    assert.equal(h.agyCalls.length, 0);
    assert.equal(loadState(dir).prdEnabled, false);

    fs.writeFileSync(path.join(dir, 'valid-prd.md'), makePrdDoc(), 'utf8');
    const h2 = createPrdPipelineDeps({ dir });
    await assert.rejects(
      () =>
        runPipeline({
          cwd: dir,
          config: h2.config({ slug: 'from-prd-noprd', prd: false }),
          mode: 'from-prd',
          prdSourcePath: 'valid-prd.md',
          deps: h2.deps,
        }),
      /--from-prd requires a non-empty enabled/,
    );
    assert.equal(h2.agyCalls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: refine-answer cannot silently disable a confirmed PRD', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    const sourcePath = path.join(dir, 'notes', 'confirmed-prd.md');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    const confirmedPrd = makePrdDoc();
    fs.writeFileSync(sourcePath, confirmedPrd, 'utf8');
    const h = createPrdPipelineDeps({
      dir,
      onAgy: async (opts) => {
        if (/confirmed product documentation/i.test(opts.prompt || '')) {
          fs.writeFileSync(
            path.join(dir, '.ai', 'plan.md'),
            makePrdPipelinePlan({ openQuestions: '- Q1 [OPEN] (blocking): 需要确认业务边界' }),
            'utf8',
          );
          return {
            text: 'plan',
            structuredOutput: null,
            conversationId: 'c_plan_r3',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        if (opts.schemaName === 'refine-answer-r1') {
          fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), 'none\n', 'utf8');
          const planPath = path.join(dir, '.ai', 'plan.md');
          fs.writeFileSync(
            planPath,
            fs
              .readFileSync(planPath, 'utf8')
              .replace(/Q1 \[OPEN\][^\n]*/, 'Q1: [RESOLVED] 已明确业务边界'),
            'utf8',
          );
          return {
            text: 'locked',
            structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked' },
            conversationId: 'c_ref_r3',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        return null;
      },
    });
    const res = await runPipeline({
      cwd: dir,
      config: h.config({ slug: 'prd-confirmed-disable', maxRefineRounds: 1 }),
      mode: 'from-prd',
      prdSourcePath: 'notes/confirmed-prd.md',
      deps: h.deps,
    });
    assert.equal(res.state.status, 'completed');
    assert.equal(res.state.prdEnabled, true);
    assert.ok(res.state.completedSteps.includes('publish_prd'));
    assert.equal(res.state.steps.refine_1_neo.locked, true);
    assert.ok(!res.state.steps.refine_1_neo.prdUpdated);
    assert.ok(fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8').includes('## 1. 需求背景与目标'));
    assert.ok(res.state.publishedPrd && fs.existsSync(res.state.publishedPrd.fullPath));
    assert.match(
      fs.readFileSync(path.join(dir, '.ai', 'run.log'), 'utf8'),
      /attempted to disable confirmed \.ai\/prd\.md during refine-answer; restored pre-answer snapshot/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

