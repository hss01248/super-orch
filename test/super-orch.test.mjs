import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { diffConfigs, mergeResumeConfig, pickSavedConfig, resolveConfig } from '../src/config.mjs';
import {
  acquireRunLock,
  createLogger,
  formatLocalTime,
  getRunLockPath,
  loadState,
  releaseRunLock,
} from '../src/state.mjs';
import { parseAgyJsonOutput, parseAgyStreamJson } from '../src/runners/agy.mjs';
import { formatOpencodeModel, formatTextSnippet, formatToolUseSummary, parseOpencodeNdjson } from '../src/runners/opencode.mjs';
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
  deriveTaskSlug,
  publishFormalReport,
  sanitizeSlug,
} from '../src/archive.mjs';
import { classifyError, createTypedError, isInvalidSessionError } from '../src/retry.mjs';
import { stripStatusPrefix } from '../src/runners/orca.mjs';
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
  runPipeline,
} from '../src/pipeline.mjs';
import { AUDIT_VERDICT_SCHEMA, PROMPTS, REFINE_ANSWER_SCHEMA, REFINE_ASK_SCHEMA } from '../src/prompts.mjs';
import { extractMarkdownSection, inspectVerifyCommandsSection } from '../src/verify.mjs';
import {
  STATS_APPENDIX_MARKER,
  appendCall,
  collectArchiveStats,
  computeReviewMetrics,
  computeRunStats,
  displayWidth,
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

function makeFakeOrca(displayName = 'demo-wt') {
  const calls = [];
  const renames = [];
  return {
    available: true,
    calls,
    renames,
    getCurrentWorktree() {
      return { displayName };
    },
    setWorktreeStatus(payload) {
      calls.push(payload);
      return true;
    },
    renameCurrentTerminal(title) {
      renames.push(title);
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

test('parseAgyJsonOutput handles clean JSON and prefixed warnings', () => {
  const clean = parseAgyJsonOutput('{"status":"SUCCESS","structured_output":{"verdict":"APPROVE"},"response":"ok"}');
  assert.equal(clean.structured_output.verdict, 'APPROVE');

  const noisy = parseAgyJsonOutput(
    'warn: something\n{"status":"SUCCESS","structured_output":{"verdict":"RE_REVIEW"},"response":"fix"}',
  );
  assert.equal(noisy.structured_output.verdict, 'RE_REVIEW');
});

test('parseOpencodeNdjson extracts sessionID, text, and token usage', () => {
  const ndjson = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc123', part: {} }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_abc123', part: { tool: 'edit' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc123', part: { text: 'Hello ' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc123', part: { text: 'World' } }),
    JSON.stringify({
      type: 'step_finish',
      sessionID: 'ses_abc123',
      part: { tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 5 } } },
    }),
  ].join('\n');

  const parsed = parseOpencodeNdjson(ndjson);
  assert.equal(parsed.sessionId, 'ses_abc123');
  assert.equal(parsed.text, 'Hello World');
  assert.equal(parsed.toolCount, 1);
  assert.equal(parsed.usage.total_tokens, 130);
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

    const config = resolveConfig(dir);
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

    // Now simulate user fixing the broken environment and running --resume
    allowVerifyPass = true;
    const { state } = await runPipeline({ cwd: dir, config, resume: true, deps });
    assert.equal(state.status, 'completed');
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
        usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 5000 },
      },
      {
        step: 'audit_1',
        stage: 'audit_1',
        runner: 'agy',
        model: 'gemini-4-neon-high',
        kind: 'model',
        durationSec: 300,
        usage: { input_tokens: 2000, output_tokens: 400, thinking_tokens: 100, cache_read_tokens: 9000 },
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
  assert.equal(stats.totals.callCount, 3);
  assert.equal(stats.totals.durationSec, 450);
  assert.equal(stats.verify.durationSec, 30);
  assert.equal(stats.modelRows[0].shortModel, 'gemini-4-neon-high');
  assert.equal(stats.modelRows.at(-1).isVerify, true);
  assert.equal(stats.wallTimeSec, 1800);

  const block = renderStatsTables(stats, { title: '测试统计' });
  const tables = block.split('\n\n');
  assert.equal(tables.length, 2);
  for (const table of tables) {
    const widths = new Set(table.split('\n').map((line) => displayWidth(line)));
    assert.equal(widths.size, 1, 'all box-table lines must share identical display width even with CJK text');
  }
  assert.match(block, /本地校验/);
  assert.match(block, /gemini-4-neon-high/);

  const md = renderStatsMarkdown(stats);
  assert.match(md, /\| 模型 \| 调用 \| 耗时 \| 占比 \|/);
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
    assert.match(summary, /\| 模型 \| 调用 \| 耗时 \| 占比 \|/);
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

    humanResolved = true;
    const resumed = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, { slug: 'needs-human-test' }),
      resume: true,
      deps,
    });
    assert.equal(resumed.state.status, 'completed');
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
    assert.ok(orca.calls.at(-1).comment.includes('终审仍为 RE_REVIEW'));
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
