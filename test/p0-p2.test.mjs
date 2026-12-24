import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyError } from '../src/retry.mjs';
import {
  groupVerifyCommands,
  rewritePosixAndForPowerShell,
  runSingleCommand,
  runVerifySuite,
} from '../src/verify.mjs';
import { formatOpencodeLogEvent } from '../src/runners/opencode.mjs';
import { extractAgyStreamStats } from '../src/runners/agy.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../src/pipeline/guards.mjs';
import { localizePromptPaths } from '../src/pipeline/runtime/runners-bridge.mjs';
import { resolveEffectiveLiveVerifyTimeoutMs } from '../src/pipeline/stages/stage7-live-verify.mjs';
import { classifyDiffFileTier } from '../src/git-guard/diff.mjs';
import { createFinalCommit } from '../src/git-guard.mjs';
import { execFileSync } from 'node:child_process';
import { findMissingScopePaths } from '../src/pipeline/plan-preflight.mjs';
import { inspectLiveVerificationPlan } from '../src/live-verify/plan-inspect.mjs';
import { renderStatsMarkdown } from '../src/stats/render.mjs';
import { createLogger, rotateRunLog } from '../src/state.mjs';
import { PROMPTS } from '../src/prompts.mjs';

test('P0 retry: Go net/http EOF, TLS, proxy, and websocket 1006 are retryable', () => {
  const samples = [
    'agy exited with code 1: error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    'Get "https://example.com": unexpected EOF',
    'net/http: TLS handshake timeout',
    'dial tcp 1.2.3.4:443: i/o timeout',
    'context deadline exceeded',
    'proxyconnect tcp: connection refused',
    'http2: client connection lost',
    'wsarecv: An existing connection was forcibly closed by the remote host.',
    'WebSocket closed with code 1006',
  ];
  for (const msg of samples) {
    const info = classifyError(new Error(msg));
    assert.equal(info.retryable, true, `expected retryable for: ${msg}`);
    assert.equal(info.category, 'transient_network');
  }
});

test('P0 verify: runSingleCommand resolves promptly after shell exit even if grandchild holds stdio pipes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-pipe-'));
  try {
    const script =
      process.platform === 'win32'
        ? 'node -e "const { spawn } = require(\'node:child_process\'); const c = spawn(process.execPath, [\'-e\', \'setTimeout(()=>{}, 15000)\'], { stdio: \'inherit\' }); c.unref(); console.log(\'parent-done\');"'
        : 'node -e "const { spawn } = require(\'node:child_process\'); const c = spawn(process.execPath, [\'-e\', \'setTimeout(()=>{}, 15000)\'], { stdio: \'inherit\' }); c.unref(); console.log(\'parent-done\');"';
    const started = Date.now();
    const res = await runSingleCommand(dir, script, { timeoutMs: 20_000, closeGraceMs: 400 });
    const elapsedMs = Date.now() - started;
    assert.equal(res.ok, true);
    assert.match(res.output, /parent-done/);
    assert.ok(elapsedMs < 6000, `expected prompt resolution via closeGraceMs, got ${elapsedMs}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 prompts: coder prompts delegate full Verify Commands suite to harness', () => {
  const checked = [
    PROMPTS.coderImplement(),
    PROMPTS.coderDeltaImplement(),
    PROMPTS.coderSelfReviewFresh(),
    PROMPTS.coderFixAudit1(),
    PROMPTS.coderFixAudit2({ round: 2 }),
  ];
  for (const prompt of checked) {
    assert.match(prompt, /Do NOT run the full `## Verify Commands`/i);
  }
});

test('P2 log hygiene: formatOpencodeLogEvent truncates huge tool_use payloads without mutating source', () => {
  const huge = 'X'.repeat(5000);
  const evt = {
    type: 'tool_use',
    part: {
      tool: 'read',
      state: {
        status: 'completed',
        input: { path: 'src/pipeline.mjs', content: huge },
        output: huge,
        rawInput: huge,
        metadata: { content: [{ type: 'text', text: huge }] },
      },
    },
  };
  const formatted = formatOpencodeLogEvent(evt, { maxChars: 1500 });
  assert.equal(evt.part.state.output.length, 5000, 'original event must not be mutated');
  assert.ok(formatted.part.state.output.length < 1600);
  assert.match(formatted.part.state.output, /truncated .* chars in run\.log/);
  assert.ok(formatted.part.state.input.content.length < 1600);
  assert.equal('rawInput' in formatted.part.state, false, 'duplicate rawInput dropped when structured input exists');
  assert.equal('content' in formatted.part.state.metadata, false, 'duplicate metadata.content dropped when output exists');

  const rawOnly = formatOpencodeLogEvent(
    {
      type: 'tool_use',
      part: {
        tool: 'read',
        state: { status: 'completed', rawInput: huge, metadata: { content: [{ type: 'text', text: huge }] } },
      },
    },
    { maxChars: 1500 },
  );
  assert.ok(rawOnly.part.state.rawInput.length < 1600);
  assert.ok(rawOnly.part.state.metadata.content[0].text.length < 500);
});

test('P2 log rotation: rotateRunLog moves existing run.log to run.log.prev', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-logrot-'));
  try {
    const logger = createLogger(dir, { silent: true });
    logger.info('old-run-entry');
    const logPath = path.join(dir, '.super-orch', 'runtime', 'run.log');
    const prevPath = path.join(dir, '.super-orch', 'runtime', 'run.log.prev');
    assert.equal(fs.existsSync(logPath), true);

    const res = rotateRunLog(dir);
    assert.equal(res.rotated, true);
    assert.equal(fs.existsSync(logPath), false);
    assert.match(fs.readFileSync(prevPath, 'utf8'), /old-run-entry/);

    const logger2 = createLogger(dir, { silent: true });
    logger2.info('new-run-entry');
    assert.match(fs.readFileSync(logPath, 'utf8'), /new-run-entry/);
    assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /old-run-entry/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 guards: untouched protected directory files are NOT spuriously restored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-guard-dir-'));
  try {
    const refDir = path.join(dir, '.live-tests', 'fixtures', 'reference');
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, '.gitkeep'), '', 'utf8');
    fs.writeFileSync(path.join(dir, '.live-tests', 'config.json'), '{}', 'utf8');

    const snap = snapshotProtectedAiFiles(dir, [
      { name: '.live-tests', full: path.join(dir, '.live-tests'), directory: true },
    ]);
    assert.deepEqual(restoreProtectedAiFiles(dir, snap, { stageLabel: 'unit' }), []);

    fs.writeFileSync(path.join(dir, '.live-tests', 'config.json'), '{"changed":true}', 'utf8');
    assert.deepEqual(restoreProtectedAiFiles(dir, snap, { stageLabel: 'unit' }), [
      '.live-tests/config.json',
    ]);
    assert.equal(fs.readFileSync(path.join(dir, '.live-tests', 'config.json'), 'utf8'), '{}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 paths: localizePromptPaths rewrites legacy .ai/ and .live-tests/ only on legacy workspaces', () => {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-legacy-'));
  const modernDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-modern-'));
  try {
    fs.mkdirSync(path.join(legacyDir, '.ai'), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, '.live-tests'), { recursive: true });
    fs.mkdirSync(path.join(modernDir, '.super-orch', 'runtime'), { recursive: true });

    const sample =
      'Read .super-orch/runtime/plan.md and .super-orch/live-tests/suites/smoke.md';
    assert.equal(
      localizePromptPaths(sample, legacyDir),
      'Read .ai/plan.md and .live-tests/suites/smoke.md',
    );
    assert.equal(localizePromptPaths(sample, modernDir), sample);

    const livePrompt = PROMPTS.coderLiveVerify({ workspaceDir: 'C:\\ws\\feature' });
    assert.match(livePrompt, /Current workspace root .*`C:\\ws\\feature`/);
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
    fs.rmSync(modernDir, { recursive: true, force: true });
  }
});

test('P0 verify: rewritePosixAndForPowerShell handles top-level && and preserves quoted &&', async () => {
  assert.equal(rewritePosixAndForPowerShell('echo "a && b"'), 'echo "a && b"');
  assert.equal(rewritePosixAndForPowerShell("Write-Output 'x && y'"), "Write-Output 'x && y'");
  const rewritten = rewritePosixAndForPowerShell('node -e "process.exit(0)" && node -e "console.log(123)"');
  assert.match(rewritten, /\$global:LASTEXITCODE = 0;/);
  assert.doesNotMatch(rewritten, /&&/);

  if (process.platform === 'win32') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-pwsh-and-'));
    try {
      const okRes = await runSingleCommand(
        dir,
        'node -e "console.log(\'step1\')" && node -e "console.log(\'step2\')"',
      );
      assert.equal(okRes.ok, true);
      assert.match(okRes.output, /step1/);
      assert.match(okRes.output, /step2/);

      const failRes = await runSingleCommand(
        dir,
        'node -e "console.log(\'before\'); process.exit(3)" && node -e "console.log(\'after\')"',
      );
      assert.equal(failRes.ok, false);
      assert.equal(failRes.exitCode, 3);
      assert.match(failRes.output, /before/);
      assert.doesNotMatch(failRes.output, /after/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('P0 stats: extractAgyStreamStats collects usage and renderStatsMarkdown separates output/thinking', () => {
  const stdout = [
    JSON.stringify({ event: 'init' }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 50, cache_read_tokens: 300 },
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        usage: { input_tokens: 40, output_tokens: 10, thinking_tokens: 15, cache_read_tokens: 200 },
      },
    }),
  ].join('\n');
  const stats = extractAgyStreamStats(stdout);
  assert.equal(stats.requestCount, 2);
  assert.deepEqual(stats.usage, {
    input_tokens: 140,
    output_tokens: 30,
    thinking_tokens: 65,
    cache_read_tokens: 500,
    total_tokens: 170,
  });

  const md = renderStatsMarkdown({
    calls: [{ step: 'implement', runner: 'opencode', kind: 'model' }],
    wallTimeSec: 10,
    verify: { callCount: 0, durationSec: 0 },
    stepRows: [
      {
        step: 'implement',
        models: ['deepseek-v4.1-flash'],
        callCount: 1,
        requestCount: 2,
        toolCount: 0,
        durationSec: 10,
        usage: stats.usage,
      },
    ],
    modelRows: [
      {
        shortModel: 'deepseek-v4.1-flash',
        callCount: 1,
        requestCount: 2,
        toolCount: 0,
        durationSec: 10,
        share: 1,
        isVerify: false,
        usage: stats.usage,
      },
    ],
    totals: {
      callCount: 1,
      modelCallCount: 1,
      durationSec: 10,
      requestCount: 2,
      toolCount: 0,
      usage: stats.usage,
    },
    liveVerify: {
      callCount: 1,
      modelCallCount: 1,
      verifyCallCount: 0,
      durationSec: 10,
      requestCount: 2,
      toolCount: 0,
      usage: stats.usage,
    },
  });
  assert.doesNotMatch(md, /含思考/);
  assert.match(md, /输出\*\*：30 ｜ \*\*思考\*\*：65/);
});

test('P1 verify: groupVerifyCommands separates SDK pre-batch and runs independent domains in parallel', async () => {
  const grouped = groupVerifyCommands([
    'pnpm --filter immich run build',
    'pnpm --filter immich run sync:sql',
    'pnpm --filter @immich/sdk run build',
    'pnpm --filter immich-web run build',
    'Set-Location -Path mobile -ErrorAction Stop; flutter test',
  ]);
  assert.deepEqual(grouped.pre, ['pnpm --filter @immich/sdk run build']);
  assert.deepEqual(
    grouped.groups.map((g) => g.name),
    ['pkg:immich', 'pkg:immich-web', 'dir:mobile'],
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-par-verify-'));
  try {
    const rawLogs = [];
    const infoLogs = [];
    const fakeLogger = {
      raw: (s) => rawLogs.push(s),
      info: (s) => infoLogs.push(s),
    };
    const started = Date.now();
    const res = await runVerifySuite(
      dir,
      [
        'pnpm --filter web-a -v && node -e "setTimeout(()=>console.log(\'noisy-a\'), 600)"',
        'pnpm --filter mob-b -v && node -e "setTimeout(()=>console.log(\'noisy-b\'), 600)"',
      ],
      { logger: fakeLogger, timeoutMs: 15_000 },
    );
    const elapsed = Date.now() - started;
    assert.equal(res.ok, true);
    assert.deepEqual(res.parallelGroups, ['pkg:web-a', 'pkg:mob-b']);
    assert.ok(elapsed < 10_000, `expected parallel completion, got ${elapsed}ms`);
    assert.equal(rawLogs.join(''), '', 'passing verify output must not spam run.log');
    assert.ok(infoLogs.some((l) => l.includes('Verify ok')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 live_verify: dynamic timeout scales for multi-surface/android while respecting explicit overrides', () => {
  const min = 60 * 1000;
  assert.equal(resolveEffectiveLiveVerifyTimeoutMs(15 * min, { affectedSurfaces: ['web'], drivers: ['orca-browser'] }), 15 * min);
  assert.equal(
    resolveEffectiveLiveVerifyTimeoutMs(15 * min, { affectedSurfaces: ['backend', 'web', 'android'], drivers: ['orca-browser', 'adb'] }),
    30 * min,
  );
  assert.equal(
    resolveEffectiveLiveVerifyTimeoutMs(10 * min, { affectedSurfaces: ['backend', 'web', 'android'], drivers: ['adb'] }),
    10 * min,
  );
  assert.match(PROMPTS.coderLiveVerify(), /parallel when possible/i);
  assert.match(PROMPTS.coderImplement(), /Efficiency:/);
});

test('P2 polish: diff tier demotes generated files, log formatter drops duplicate copies, preflight ignores properties & exempted heuristics', () => {
  assert.equal(classifyDiffFileTier('server/src/services/auth.service.ts'), 0);
  assert.equal(classifyDiffFileTier('server/src/services/auth.service.spec.ts'), 1);
  assert.equal(classifyDiffFileTier('docs/guide.md'), 2);
  assert.equal(classifyDiffFileTier('open-api/immich-openapi-specs.json'), 3);
  assert.equal(classifyDiffFileTier('mobile/lib/routing/router.gr.dart'), 3);
  assert.equal(classifyDiffFileTier('server/src/queries/session.repository.sql'), 3);
  assert.equal(classifyDiffFileTier('i18n/zh_Hans.json'), 3);

  const evt = formatOpencodeLogEvent({
    type: 'tool_use',
    part: {
      tool: 'read',
      state: {
        status: 'completed',
        input: { path: 'a.ts' },
        rawInput: '{"path":"a.ts"}',
        output: 'file contents',
        metadata: { content: [{ type: 'text', text: 'file contents' }], truncated: false },
      },
    },
  });
  assert.equal('rawInput' in evt.part.state, false);
  assert.equal('content' in evt.part.state.metadata, false);
  assert.equal(evt.part.state.output, 'file contents');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-p2-preflight-'));
  try {
    fs.mkdirSync(path.join(dir, 'desktop'), { recursive: true });
    const plan = [
      '## Scope & Files',
      '- Update `request.ip` handling and `desktop/` is excluded',
      '',
      '## Live Verification Plan',
      '- **Test Cases File**: .super-orch/runtime/live-verify-cases.md',
      '- **Drivers**: orca-browser',
      '- **Affected Surfaces**: backend',
      '- **Surface Exemptions**: desktop — Non-Goals excludes desktop launcher',
      '',
    ].join('\n');
    assert.deepEqual(findMissingScopePaths(dir, plan), []);
    const liveInfo = inspectLiveVerificationPlan(plan, { cwd: dir });
    assert.equal(
      liveInfo.scopeNotes.some((n) => /suggests desktop changes/.test(n)),
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('finalize auto-commit: commits worktree changes locally excluding runtime/local dirs without empty commits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-final-commit-'));
  try {
    const gitExec = (args) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    gitExec(['init', '-b', 'feat-demo']);
    gitExec(['config', 'user.email', 'test@example.com']);
    gitExec(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n', 'utf8');
    gitExec(['add', '-A']);
    gitExec(['commit', '-m', 'chore: base']);
    const baseHead = gitExec(['rev-parse', 'HEAD']);

    // Modify business file + write runtime & local files that must NEVER be committed
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(2);\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.super-orch', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.super-orch', 'runtime', 'state.json'), '{}', 'utf8');
    fs.mkdirSync(path.join(dir, '.super-orch', 'live-tests', 'local'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.super-orch', 'live-tests', 'local', 'profiles.local.env'), 'SECRET=1', 'utf8');

    const res = createFinalCommit(dir, 'feat(demo): complete super-orch task', {
      body: 'Audit: APPROVE',
    });
    assert.equal(res.committed, true);
    assert.equal(res.filesCount, 1);
    assert.notEqual(res.commit, baseHead);
    assert.equal(gitExec(['rev-parse', '--abbrev-ref', 'HEAD']), 'feat-demo');
    const committedFiles = gitExec(['show', '--pretty=', '--name-only', 'HEAD']);
    assert.equal(committedFiles, 'app.js');

    // Second run with no changes must skip cleanly (no empty commit)
    const noop = createFinalCommit(dir, 'feat(demo): complete super-orch task');
    assert.equal(noop.committed, false);
    assert.equal(noop.skippedReason, 'no_changes');
    assert.equal(noop.commit, res.commit);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
