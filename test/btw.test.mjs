import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveConfig } from '../src/config.mjs';
import {
  appendSteeringSectionToPlan,
  applyBtwToState,
  buildBtwRoutingPlan,
  cancelBtwBundle,
  drainBtwInbox,
  getBtwStatus,
  hasPendingBtwInbox,
  listBtwBundles,
  submitBtwBundle,
  validateBtwBundle,
} from '../src/btw.mjs';
import { createInitialState, createLogger, saveState } from '../src/state.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import { inspectLiveVerificationPlan, isLiveVerifyPlanReady } from '../src/live-verify.mjs';
import {
  archiveRunArtifacts,
  cleanStaleRunArtifacts,
  publishFormalReport,
} from '../src/archive.mjs';
import { PROMPTS } from '../src/prompts.mjs';
import { runPipeline } from '../src/pipeline.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const binPath = path.join(repoRoot, 'bin', 'super-orch.mjs');

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-btw-test-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function safeRemoveDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows occasional transient EPERM on temp dirs; best-effort cleanup.
  }
}

function makeFakeOrca(displayName = 'btw-wt') {
  const calls = [];
  const renames = [];
  const openedFiles = [];
  const agentReports = [];
  const reposts = [];
  return {
    available: true,
    agentHooksEnabled: false,
    calls,
    renames,
    openedFiles,
    agentReports,
    reposts,
    getCurrentWorktree() {
      return { displayName };
    },
    getAgentHookTarget() {
      return null;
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
  };
}

function makePlanText({
  goal = 'BTW test task',
  verify = 'node -e "process.exit(0)"',
  live = false,
  lockedExtra = '',
  scope = 'Update app.js',
} = {}) {
  const lines = [
    '# Plan',
    '## Goal',
    goal,
    '## Scope & Files',
    scope,
    '## Approach',
    'Use deterministic helpers.',
    '## Replan Triggers',
    'Escalate if API mismatches.',
    '## Verify Commands',
    '```sh',
    verify,
    '```',
    '## Live Verification Plan',
  ];
  if (live) {
    lines.push(
      '- **Test Cases File**: .ai/live-verify-cases.md',
      '- **Drivers**: orca-browser',
      '- **Affected Surfaces**: web',
      '- **Test Data Scope & Forbidden Actions**: local mock data only',
    );
  } else {
    lines.push('none');
  }
  lines.push(
    '## Open Questions (Q&A)',
    '',
    '## Locked Plan',
    '1. Update app.js with clean helper implementation and tests.',
    ...(lockedExtra ? [lockedExtra] : []),
  );
  return lines.join('\n');
}

function makeCasesText({ cases } = {}) {
  const caseLines = cases
    ? cases
    : [
        '- **E2E-1**: Verify core web flow renders and succeeds',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open the target page and submit valid local test data',
        '  - Assert: success state is visible',
        '  - Teardown: remove temporary test data and restore initial state',
      ];
  return [
    '# Live Verification Cases',
    '',
    '## Required Human Inputs',
    '- env: TEST_URL (required, plain) — target page URL',
    '',
    '## Test Cases',
    ...caseLines,
    '',
  ].join('\n');
}

function makePrdText(extra = '') {
  return [
    '# 产品需求文档 (PRD)',
    '',
    '## 1. 需求背景与目标',
    '支持中途掌舵与增量二期。',
    '',
    '## 2. 业务核心改动',
    '新增 /super-orch-btw 入口。',
    '',
    '## 3. 核心业务逻辑与规则',
    '安全点消费变更包并保持原有流程兼容。',
    '',
    '## 4. 关键交互与 UI 设计',
    '对话窗口返回已排队反馈。',
    '',
    '## 5. 业务验收标准',
    '四类路由准确生效且既有流程兼容。',
    '',
    '## 6. 变更记录',
    '- 2026-12-23: 初版定稿。',
    ...(extra ? [extra] : []),
    '',
  ].join('\n');
}

function writeBundle(dir, files = {}) {
  const bundleDir = path.join(dir, '.ai', 'btw', 'staging', `draft-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(bundleDir, { recursive: true });
  const { manifest, ...contentFiles } = files;
  fs.writeFileSync(
    path.join(bundleDir, 'manifest.json'),
    `${JSON.stringify(
      {
        version: 1,
        createdAt: new Date().toISOString(),
        source: 'chat',
        summary: 'test change',
        steeringNotes: [],
        ...(manifest || {}),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  for (const [name, content] of Object.entries(contentFiles)) {
    const filePath = path.join(bundleDir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
  }
  return bundleDir;
}

function seedRepoWithLivePlan(dir, { verify = 'node -e "process.exit(0)"', cases } = {}) {
  fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: true, verify }), 'utf8');
  fs.writeFileSync(path.join(dir, '.ai', 'live-verify-cases.md'), makeCasesText({ cases }), 'utf8');
  fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), makePrdText(), 'utf8');
}

function seedState(dir, overrides = {}) {
  const config = resolveConfig(dir);
  const state = {
    ...createInitialState(config, { task: 'btw', mode: 'from-plan', baseCommit: null, startedDirty: false }),
    config,
    ...overrides,
  };
  saveState(dir, state);
  return state;
}

test('btw: live-verify casesContentOverride performs in-memory Plan+Cases coverage preflight', () => {
  const dir = makeTempGitRepo();
  try {
    const plan = makePlanText({ live: true });
    const casesPath = path.join(dir, '.ai', 'live-verify-cases.md');
    fs.mkdirSync(path.dirname(casesPath), { recursive: true });
    // Deliberately do NOT write cases file to disk.
    const config = resolveConfig(dir);
    const before = inspectLiveVerificationPlan(plan, { cwd: dir, config });
    assert.equal(before.casesFileExists, false);
    assert.equal(before.casesFileMissing, true);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir, config }), false);

    const override = makeCasesText();
    const after = inspectLiveVerificationPlan(plan, {
      cwd: dir,
      config,
      casesContentOverride: override,
    });
    assert.equal(after.casesFileExists, true);
    assert.equal(after.casesFileMissing, false);
    assert.equal(after.casesFileUsed, true);
    assert.equal(after.validCaseCount, 1);
    assert.equal(after.casesFileCases.length, 1);
    assert.equal(after.duplicateCaseIds.length, 0);
    assert.equal(after.coverage.ok, true);
    assert.equal(after.scopeAndroidUncovered, false);
    assert.equal(isLiveVerifyPlanReady(plan, { cwd: dir, config, casesContentOverride: override }), true);
    assert.equal(after.requiredHumanInputs.env.length, 1);

    // Duplicate E2E IDs and coverage gap are recomputed from override content.
    const dup = makeCasesText({
      cases: [
        '- **E2E-1**: Web case one',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: ok',
        '- **E2E-1**: Web case duplicate',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open again',
        '  - Assert: ok',
      ],
    });
    const dupInfo = inspectLiveVerificationPlan(plan, {
      cwd: dir,
      config,
      casesContentOverride: dup,
    });
    assert.deepEqual(dupInfo.duplicateCaseIds, ['E2E-1']);

    const missingSurface = inspectLiveVerificationPlan(plan, {
      cwd: dir,
      config,
      casesContentOverride: makeCasesText({
        cases: [
          '- **E2E-1**: Desktop only',
          '  - Surface: desktop',
          '  - Driver: deskdive',
          '  - Steps: click',
          '  - Assert: ok',
        ],
      }),
    });
    assert.equal(missingSurface.coverage.ok, false);
    assert.ok(missingSurface.coverage.missingSurfaces.includes('web'));
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: 0ms validation catches secrets/PRD/placeholder/coverage and never echoes secrets', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    seedState(dir, { status: 'running', currentStep: 'implement' });

    // Valid patch_tests bundle using on-disk cases and new in-memory cases override.
    const validCases = makeCasesText({
      cases: [
        '- **E2E-1**: Verify core web flow renders and succeeds',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open the target page and submit valid local test data',
        '  - Assert: success state is visible',
        '- **E2E-2**: Verify updated web flow',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page and click updated button',
        '  - Assert: updated label visible',
      ],
    });
    const validBundle = writeBundle(dir, {
      manifest: {
        summary: 'update live cases',
        changeType: 'patch_tests',
        files: {
          cases: 'cases.md',
          casesRelPath: '.ai/live-verify-cases.md',
        },
      },
      'cases.md': validCases,
    });
    const validRes = validateBtwBundle(dir, validBundle);
    assert.equal(validRes.ok, true, JSON.stringify(validRes.errors));
    assert.equal(validRes.changeType, 'patch_tests');
    assert.equal(validRes.casesRelPath, '.ai/live-verify-cases.md');

    // Coverage gap in cases override is rejected without writing to disk.
    const gapBundle = writeBundle(dir, {
      manifest: {
        summary: 'bad coverage',
        changeType: 'patch_tests',
        files: { cases: 'cases.md', casesRelPath: '.ai/live-verify-cases.md' },
      },
      'cases.md': makeCasesText({
        cases: [
          '- **E2E-1**: Desktop only case',
          '  - Surface: desktop',
          '  - Driver: deskdive',
          '  - Steps: click',
          '  - Assert: ok',
        ],
      }),
    });
    const gapRes = validateBtwBundle(dir, gapBundle);
    assert.equal(gapRes.ok, false);
    assert.match(gapRes.errors.join(' '), /coverage|missingSurfaces|surface/i);
    assert.match(fs.readFileSync(path.join(dir, '.ai', 'live-verify-cases.md'), 'utf8'), /E2E-1/);

    // Duplicate E2E ID rejected.
    const dupBundle = writeBundle(dir, {
      manifest: {
        summary: 'dup cases',
        changeType: 'patch_tests',
        files: { cases: 'cases.md', casesRelPath: '.ai/live-verify-cases.md' },
      },
      'cases.md': makeCasesText({
        cases: [
          '- **E2E-1**: One',
          '  - Surface: web',
          '  - Driver: orca-browser',
          '  - Steps: a',
          '  - Assert: b',
          '- **E2E-1**: Two',
          '  - Surface: web',
          '  - Driver: orca-browser',
          '  - Steps: a',
          '  - Assert: b',
        ],
      }),
    });
    const dupRes = validateBtwBundle(dir, dupBundle);
    assert.equal(dupRes.ok, false);
    assert.match(dupRes.errors.join(' '), /Duplicate E2E/i);

    // casesRelPath escape / reserved path / mismatch rejected.
    for (const badCasesRel of ['../outside.md', '.ai/plan.md', '.ai/live-inputs.local.env']) {
      const badPathBundle = writeBundle(dir, {
        manifest: {
          summary: 'bad path',
          changeType: 'patch_tests',
          files: { cases: 'cases.md', casesRelPath: badCasesRel },
        },
        'cases.md': validCases,
      });
      const res = validateBtwBundle(dir, badPathBundle);
      assert.equal(res.ok, false, `expected invalid path ${badCasesRel}`);
    }
    const mismatchBundle = writeBundle(dir, {
      manifest: {
        summary: 'mismatch path',
        changeType: 'patch_tests',
        files: { cases: 'cases.md', casesRelPath: 'docs/other-cases.md' },
      },
      'cases.md': validCases,
    });
    const mismatchRes = validateBtwBundle(dir, mismatchBundle);
    assert.equal(mismatchRes.ok, false);
    assert.match(mismatchRes.errors.join(' '), /does not match/i);

    // Placeholder rejected.
    const placeholderBundle = writeBundle(dir, {
      manifest: {
        summary: 'placeholder plan',
        changeType: 'patch_tests',
        files: { plan: 'plan.md' },
      },
      'plan.md': `${makePlanText({ lockedExtra: '2. [TODO] fill this' })}`,
    });
    assert.equal(validateBtwBundle(dir, placeholderBundle).ok, false);

    const placeholderDeltaBundle = writeBundle(dir, {
      manifest: {
        summary: 'placeholder delta',
        changeType: 'delta_implement',
      },
      'delta.md': 'Implement the new feature with [TODO] remaining details.\n',
    });
    const placeholderDeltaRes = validateBtwBundle(dir, placeholderDeltaBundle);
    assert.equal(placeholderDeltaRes.ok, false);
    assert.match(placeholderDeltaRes.errors.join(' '), /delta\.md.*placeholder/i);

    // PRD missing section + placeholder rejected.
    const badPrdBundle = writeBundle(dir, {
      manifest: {
        summary: 'bad prd',
        changeType: 'delta_implement',
        files: { prd: 'prd.md' },
      },
      'prd.md': '# PRD\n## 1. 需求背景与目标\n[TBD]\n',
      'delta.md': 'Add new requirement',
    });
    const badPrdRes = validateBtwBundle(dir, badPrdBundle);
    assert.equal(badPrdRes.ok, false);
    assert.match(badPrdRes.errors.join(' '), /PRD.*missing|placeholder/i);

    // Plaintext credential in manifest.summary / steeringNotes / delta is blocked and NEVER echoed.
    const secret = 'sk-ThisIsASecretValue1234567890';
    const password = 'supersecretpass123';
    const secretBundle = writeBundle(dir, {
      manifest: {
        summary: `please use password: ${password} and token ${secret}`,
        changeType: 'note_only',
        steeringNotes: [`api key: ${secret}`],
      },
    });
    const secretRes = validateBtwBundle(dir, secretBundle);
    assert.equal(secretRes.ok, false);
    assert.match(secretRes.errors.join(' '), /Secret scan blocked/i);
    const serialized = JSON.stringify(secretRes);
    assert.ok(!serialized.includes(secret), 'secret token must not be echoed');
    assert.ok(!serialized.includes(password), 'secret password must not be echoed');
    assert.ok(serialized.includes('Secret scan blocked'));

    const deltaSecretBundle = writeBundle(dir, {
      manifest: {
        summary: 'secret delta',
        changeType: 'delta_implement',
        files: {},
      },
      'delta.md': `Add endpoint with password: ${password}`,
    });
    const deltaSecretRes = validateBtwBundle(dir, deltaSecretBundle);
    assert.equal(deltaSecretRes.ok, false);
    assert.ok(!JSON.stringify(deltaSecretRes).includes(password));

    // note_only requires steeringNotes or delta.md; delta_implement requires non-empty delta.md.
    const emptyNote = writeBundle(dir, {
      manifest: { summary: 'empty note', changeType: 'note_only' },
    });
    assert.equal(validateBtwBundle(dir, emptyNote).ok, false);
    const emptyDelta = writeBundle(dir, {
      manifest: { summary: 'empty delta', changeType: 'delta_implement' },
      'delta.md': '   ',
    });
    assert.equal(validateBtwBundle(dir, emptyDelta).ok, false);

    // rollbackTarget must exist and startedDirty + base produces a clear warning.
    const rollbackMissing = writeBundle(dir, {
      manifest: { summary: 'rollback missing', changeType: 'rollback_and_redo', rollbackTarget: 'cp2' },
      'delta.md': 'Re-do from cp2',
    });
    assert.equal(validateBtwBundle(dir, rollbackMissing).ok, false);

    seedState(dir, {
      status: 'running',
      startedDirty: true,
      baseCommit: 'abc123abc123abc123abc123abc123abc123abcd',
      checkpoints: { cp0: null, cp1: null, cp2: null, cp3: null, cp4: null, cp5: null, cp6: null },
    });
    const dirtyBase = writeBundle(dir, {
      manifest: { summary: 'rollback base', changeType: 'rollback_and_redo', rollbackTarget: 'base' },
      'delta.md': 'Re-do from base',
    });
    const dirtyRes = validateBtwBundle(dir, dirtyBase);
    assert.equal(dirtyRes.ok, true, dirtyRes.errors.join('; '));
    assert.equal(dirtyRes.rollbackBlocked, true);
    assert.match(dirtyRes.warnings.join(' '), /startedDirty|forbidden|degrade/i);
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: chained validation uses queued baseline plan+cases for follow-up bundles', () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: false }), 'utf8');
    seedState(dir, { status: 'running', currentStep: 'implement' });
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-verify-cases.md')), false);

    // Bundle #1 queued in inbox enables Live Verification Plan and carries cases.md (not yet on disk).
    const bundle1 = writeBundle(dir, {
      manifest: {
        summary: 'enable live plan with cases',
        changeType: 'patch_tests',
        files: { plan: 'plan.md', cases: 'cases.md', casesRelPath: '.ai/live-verify-cases.md' },
      },
      'plan.md': makePlanText({ live: true }),
      'cases.md': makeCasesText(),
    });
    const submit1 = submitBtwBundle(dir, bundle1);
    assert.equal(submit1.ok, true, JSON.stringify(submit1));

    // Cases-only follow-up validated against queued plan (live enabled), not hot live:false plan.
    const validCases2 = makeCasesText({
      cases: [
        '- **E2E-1**: Verify updated web flow renders',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open the page and submit local data',
        '  - Assert: updated success state is visible',
      ],
    });
    const bundle2 = writeBundle(dir, {
      manifest: {
        summary: 'update cases only',
        changeType: 'patch_tests',
        files: { cases: 'cases.md', casesRelPath: '.ai/live-verify-cases.md' },
      },
      'cases.md': validCases2,
    });
    const res2 = validateBtwBundle(dir, bundle2);
    assert.equal(res2.ok, true, JSON.stringify(res2.errors));

    const invalidBundle2 = writeBundle(dir, {
      manifest: {
        summary: 'invalid coverage cases only',
        changeType: 'patch_tests',
        files: { cases: 'cases.md', casesRelPath: '.ai/live-verify-cases.md' },
      },
      'cases.md': makeCasesText({
        cases: [
          '- **E2E-1**: Desktop only flow',
          '  - Surface: desktop',
          '  - Driver: deskdive',
          '  - Steps: click through',
          '  - Assert: ok',
        ],
      }),
    });
    const invalidRes2 = validateBtwBundle(dir, invalidBundle2);
    assert.equal(invalidRes2.ok, false);
    assert.match(invalidRes2.errors.join(' '), /coverage|missingSurfaces|surface/i);

    const submit2 = submitBtwBundle(dir, bundle2);
    assert.equal(submit2.ok, true, JSON.stringify(submit2));

    // Plan-only follow-up validated against queued cases.md content in inbox (no hot cases file on disk).
    const bundle3 = writeBundle(dir, {
      manifest: {
        summary: 'plan-only follow-up',
        changeType: 'patch_tests',
        files: { plan: 'plan.md' },
      },
      'plan.md': makePlanText({ live: true, lockedExtra: '2. Chained plan update.' }),
    });
    const res3 = validateBtwBundle(dir, bundle3);
    assert.equal(res3.ok, true, JSON.stringify(res3.errors));
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-verify-cases.md')), false);
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: chained plan-only validation rejects Test Cases File path change to a missing target', () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: false }), 'utf8');
    seedState(dir, { status: 'running', currentStep: 'implement' });
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'e2e', 'other.md')), false);

    // Bundle #1 queued in inbox enables live verification and supplies cases.md.
    const bundle1 = writeBundle(dir, {
      manifest: {
        summary: 'enable live plan with cases',
        changeType: 'patch_tests',
        files: { plan: 'plan.md', cases: 'cases.md', casesRelPath: '.ai/live-verify-cases.md' },
      },
      'plan.md': makePlanText({ live: true }),
      'cases.md': makeCasesText(),
    });
    const submit1 = submitBtwBundle(dir, bundle1);
    assert.equal(submit1.ok, true, JSON.stringify(submit1));
    const baselineStatus = getBtwStatus(dir);
    assert.equal(baselineStatus.effectiveBaselinePaths.casesRelPath, '.ai/live-verify-cases.md');

    // Plan-only follow-up changes Test Cases File to a different non-existent path:
    // the queued cases.md belongs to .ai/live-verify-cases.md and must not satisfy it.
    const changedTargetPlan = makePlanText({ live: true }).replace(
      '- **Test Cases File**: .ai/live-verify-cases.md',
      '- **Test Cases File**: docs/e2e/other.md',
    );
    const bundle2 = writeBundle(dir, {
      manifest: {
        summary: 'plan-only with different cases target',
        changeType: 'patch_tests',
        files: { plan: 'plan.md' },
      },
      'plan.md': changedTargetPlan,
    });
    const res2 = validateBtwBundle(dir, bundle2);
    assert.equal(res2.ok, false);
    assert.match(res2.errors.join(' '), /Live cases file is missing|docs\/e2e\/other\.md/i);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-verify-cases.md')), false);
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: submit/list/cancel/status, chained baseline, FIFO drain merge, and lock-free CLI', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const config = resolveConfig(dir);
    const state = createInitialState(config, { mode: 'from-plan' });
    state.currentStep = 'implement';
    state.status = 'running';
    saveState(dir, state);

    // Alive run.lock from current test process simulates a running backend; btw CLI must stay lock-free.
    fs.writeFileSync(
      path.join(dir, '.ai', 'run.lock'),
      `${JSON.stringify({ pid: process.pid, mode: 'from-plan', startedAt: new Date().toISOString() })}\n`,
      'utf8',
    );

    const bundle1 = writeBundle(dir, {
      manifest: {
        summary: 'first delta',
        changeType: 'delta_implement',
        needRefine: false,
        files: { plan: 'plan.md' },
      },
      'plan.md': makePlanText({ goal: 'Phase two v1' }),
      'delta.md': 'delta-one-content',
    });
    const submit1 = submitBtwBundle(dir, bundle1);
    assert.equal(submit1.ok, true, JSON.stringify(submit1));
    assert.equal(submit1.changeType, 'delta_implement');
    assert.equal(submit1.summary, 'first delta');
    assert.equal(submit1.backendRunning, true);
    assert.equal(submit1.currentStep, 'implement');
    assert.equal(submit1.effectiveAfterStep, 'after_implement');
    assert.equal(submit1.queuedCount, 1);
    assert.equal(submit1.cancelCommand, `super-orch btw cancel ${submit1.id}`);
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'btw', 'inbox', submit1.id, 'manifest.json')));
    assert.equal(hasPendingBtwInbox(dir), true);

    // Chained follow-up: effectiveBaselinePaths points at last queued bundle carrying each file.
    const bundle2 = writeBundle(dir, {
      manifest: {
        summary: 'second delta',
        changeType: 'delta_implement',
        needRefine: true,
        files: { plan: 'plan.md' },
        steeringNotes: ['second-note'],
      },
      'plan.md': makePlanText({ goal: 'Phase two v2' }),
      'delta.md': 'delta-two-content',
    });
    const submit2 = submitBtwBundle(dir, bundle2);
    assert.equal(submit2.ok, true, JSON.stringify(submit2));
    assert.equal(submit2.queuedCount, 2);
    const status = getBtwStatus(dir);
    assert.equal(status.backendRunning, true);
    assert.equal(status.pendingCount, 2);
    assert.equal(
      status.effectiveBaselinePaths.plan,
      path.join(dir, '.ai', 'btw', 'inbox', submit2.id, 'plan.md'),
    );
    assert.equal(status.effectiveBaselinePaths.prd, path.join(dir, '.ai', 'prd.md'));
    assert.equal(status.effectiveBaselinePaths.cases, path.join(dir, '.ai', 'live-verify-cases.md'));

    const listed = listBtwBundles(dir);
    assert.equal(listed.pending.length, 2);
    assert.equal(listed.pending[0].id, submit1.id);
    assert.equal(listed.pending[1].id, submit2.id);

    // FIFO merge: file latest, delta/notes concatenated, changeType highest, needRefine OR.
    const merged = drainBtwInbox(dir);
    assert.equal(merged.changeType, 'delta_implement');
    assert.equal(merged.needRefine, true);
    assert.deepEqual(merged.mergedIds, [submit1.id, submit2.id]);
    assert.match(merged.planText, /Phase two v2/);
    assert.ok(merged.deltaText.indexOf('delta-one-content') < merged.deltaText.indexOf('delta-two-content'));
    assert.ok(merged.steeringNotes.includes('second-note'));
    assert.equal(hasPendingBtwInbox(dir), false);
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'btw', 'processed', submit1.id, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'btw', 'processed', submit2.id, 'manifest.json')));

    // CLI subcommands work while alive run.lock exists (never acquire .ai/run.lock) and return fields.
    const cliStatus = spawnSync(process.execPath, [binPath, 'btw', 'status', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(cliStatus.status, 0, cliStatus.stderr);
    const statusJson = JSON.parse(cliStatus.stdout);
    assert.equal(statusJson.backendRunning, true);
    assert.equal(statusJson.pendingCount, 0);
    assert.ok(statusJson.effectiveBaselinePaths.plan);

    const cliBundle = writeBundle(dir, {
      manifest: {
        summary: 'cli note',
        changeType: 'note_only',
        steeringNotes: ['cli note body'],
      },
    });
    const cliValidate = spawnSync(
      process.execPath,
      [binPath, 'btw', 'validate', '--dir', cliBundle, '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(cliValidate.status, 0, cliValidate.stderr);
    assert.equal(JSON.parse(cliValidate.stdout).valid, true);

    const cliSubmit = spawnSync(
      process.execPath,
      [binPath, 'btw', 'submit', '--dir', cliBundle, '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(cliSubmit.status, 0, cliSubmit.stderr);
    const submitJson = JSON.parse(cliSubmit.stdout);
    for (const key of [
      'id',
      'changeType',
      'summary',
      'backendRunning',
      'currentStep',
      'effectiveAfterStep',
      'queuedCount',
      'cancelCommand',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(submitJson, key), `missing submit field ${key}`);
    }
    assert.equal(submitJson.changeType, 'note_only');
    assert.equal(submitJson.cancelCommand, `super-orch btw cancel ${submitJson.id}`);

    const cliList = spawnSync(process.execPath, [binPath, 'btw', 'list', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(cliList.status, 0, cliList.stderr);
    assert.equal(JSON.parse(cliList.stdout).pending.length, 1);

    const cliCancel = spawnSync(
      process.execPath,
      [binPath, 'btw', 'cancel', submitJson.id, '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(cliCancel.status, 0, cliCancel.stderr);
    assert.equal(JSON.parse(cliCancel.stdout).cancelled, true);
    const cancelAgain = spawnSync(
      process.execPath,
      [binPath, 'btw', 'cancel', submitJson.id, '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.notEqual(cancelAgain.status, 0);
    const cancelConsumed = cancelBtwBundle(dir, submit1.id);
    assert.equal(cancelConsumed.ok, false);
    assert.equal(cancelConsumed.code, 'ALREADY_CONSUMED');

    // --status includes steeringCount / deltaCycle / pendingBtwCount / steeringHistory.
    const cliFullStatus = spawnSync(process.execPath, [binPath, '--status'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(cliFullStatus.status, 0, cliFullStatus.stderr);
    const fullStatusJson = JSON.parse(cliFullStatus.stdout.trim());
    for (const key of ['steeringCount', 'deltaCycle', 'pendingBtwCount', 'steeringHistory']) {
      assert.ok(Object.prototype.hasOwnProperty.call(fullStatusJson, key), `missing --status field ${key}`);
    }
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: deterministic routing matrix handles note_only/patch_tests/delta/rollback + audit merge', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const baseOldPlan = makePlanText({ live: true, verify: 'node -e "process.exit(0)"' });
    const newPlanVerify = makePlanText({
      live: true,
      verify: 'node -e "console.log(\'new verify\')"',
      lockedExtra: '2. Extra validation requirement.',
    });
    const completedSteps = [
      'prd',
      'prd_gate',
      'plan',
      'input_gate',
      'implement',
      'self_review',
      'audit_1',
      'fix_1',
      'audit_2',
      'fix_2',
      'live_verify',
      'live_promote',
      'sync_prd',
      'report',
      'publish_prd',
      'publish',
      'archive',
    ];
    const state = {
      status: 'completed',
      completedSteps: [...completedSteps],
      steps: {
        audit_1: { verdict: 'RE_REVIEW', blockingCount: 2, actionItemsCount: 3 },
      },
      checkpoints: { cp0: 'aaa', cp1: 'bbb', cp2: 'ccc' },
      baseCommit: 'base000',
      startedDirty: false,
      replanCount: 7,
      liveVerifyProgress: { totalFixRoundsRun: 4, fixRoundsRun: 2 },
    };

    // note_only: no steps cleared.
    const noteRouting = buildBtwRoutingPlan(dir, state, {
      changeType: 'note_only',
      summary: 'note',
      steeringNotes: ['prefer smaller helpers'],
    });
    assert.equal(noteRouting.action, 'note_only');
    assert.deepEqual(noteRouting.completedSteps, []);
    assert.equal(noteRouting.forceVerifyOnSelfReview, false);

    // patch_tests changing Verify Commands: keep implement, clear self_review + downstream, force verify.
    const patchVerifyRouting = buildBtwRoutingPlan(dir, state, {
      changeType: 'patch_tests',
      planText: newPlanVerify,
    }, {
      oldPlanText: baseOldPlan,
      newPlanText: newPlanVerify,
      oldCasesText: makeCasesText(),
      newCasesText: makeCasesText(),
    });
    assert.equal(patchVerifyRouting.action, 'patch_tests');
    assert.equal(patchVerifyRouting.verifyCommandsChanged, true);
    assert.equal(patchVerifyRouting.forceVerifyOnSelfReview, true);
    assert.ok(patchVerifyRouting.completedSteps.includes('self_review'));
    assert.ok(patchVerifyRouting.completedSteps.includes('audit_1'));
    assert.ok(patchVerifyRouting.completedSteps.includes('report'));
    assert.ok(patchVerifyRouting.completedSteps.includes('archive'));
    assert.equal(patchVerifyRouting.completedSteps.includes('implement'), false);

    // patch_tests only changing cases + new inputs/surface: no self_review clear, clear input_gate + live/tail.
    const newCasesWithExtra = makeCasesText({
      cases: [
        '- **E2E-1**: Verify core web flow renders and succeeds',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open',
        '  - Assert: ok',
        '- **E2E-2**: Android flow',
        '  - Surface: android',
        '  - Driver: adb',
        '  - Steps: launch app',
        '  - Assert: ok',
      ],
    }).replace('- env: TEST_URL (required, plain) — target page URL', '- env: TEST_URL (required, plain) — target page URL\n- env: EXTRA_KEY (required, plain) — extra');
    const patchCasesRouting = buildBtwRoutingPlan(dir, state, {
      changeType: 'patch_tests',
      casesText: newCasesWithExtra,
      casesRelPath: '.ai/live-verify-cases.md',
    }, {
      oldPlanText: baseOldPlan,
      newPlanText: baseOldPlan,
      oldCasesText: makeCasesText(),
      newCasesText: newCasesWithExtra,
    });
    assert.equal(patchCasesRouting.verifyCommandsChanged, false);
    assert.equal(patchCasesRouting.forceVerifyOnSelfReview, false);
    assert.equal(patchCasesRouting.completedSteps.includes('self_review'), false);
    assert.ok(patchCasesRouting.completedSteps.includes('input_gate'));
    assert.equal(patchCasesRouting.clearInputGate, true);
    assert.ok(patchCasesRouting.completedSteps.includes('live_verify'));
    assert.ok(patchCasesRouting.completedSteps.includes('archive'));

    // delta_implement with needRefine + audit merge snapshot (audit finished, fix not yet run).
    const deltaPlan = makePlanText({ live: true, lockedExtra: '2. Add subtract helper.' });
    const auditMidState = {
      ...state,
      completedSteps: completedSteps.filter((s) => s !== 'fix_1'),
      steps: { audit_1: { verdict: 'RE_REVIEW', blockingCount: 2, actionItemsCount: 3 } },
    };
    const deltaRouting = buildBtwRoutingPlan(dir, auditMidState, {
      changeType: 'delta_implement',
      needRefine: true,
      planText: deltaPlan,
      casesText: makeCasesText(),
      casesRelPath: '.ai/live-verify-cases.md',
    }, {
      justFinishedStep: 'audit_1',
      oldPlanText: baseOldPlan,
      newPlanText: deltaPlan,
      oldCasesText: makeCasesText(),
      newCasesText: makeCasesText(),
      processedId: 'merged-id',
    });
    assert.equal(deltaRouting.action, 'delta_implement');
    assert.equal(deltaRouting.requireBtwRefine, true);
    assert.ok(deltaRouting.completedSteps.includes('implement'));
    assert.ok(deltaRouting.completedSteps.includes('self_review'));
    assert.ok(deltaRouting.completedSteps.includes('report'));
    assert.equal(deltaRouting.mergedAuditReview.enabled, true);
    assert.equal(deltaRouting.mergedAuditReview.round, 1);
    assert.ok(deltaRouting.mergedAuditReview.targetRelative.endsWith('merged-review.md'));
    assert.ok(deltaRouting.mergedAuditReview.targetRelative.includes('merged-id'));

    // mergedAuditReview is restricted to delta_implement (not rollback_and_redo) and extends to audit_post_live.
    const rollbackAuditRouting = buildBtwRoutingPlan(
      dir,
      { ...state, completedSteps: ['implement', 'audit_1'] },
      { changeType: 'rollback_and_redo', rollbackTarget: 'cp1', deltaText: 'redo from cp1' },
      {
        justFinishedStep: 'audit_1',
        oldPlanText: baseOldPlan,
        newPlanText: baseOldPlan,
      },
    );
    assert.equal(rollbackAuditRouting.action, 'rollback_and_redo');
    assert.equal(rollbackAuditRouting.mergedAuditReview, null);

    const postLiveRouting = buildBtwRoutingPlan(
      dir,
      {
        ...state,
        status: 'running',
        completedSteps: ['implement', 'self_review', 'audit_1', 'live_verify', 'live_promote', 'audit_post_live'],
        steps: { audit_post_live: { blockingCount: 1, actionItemsCount: 2 } },
      },
      { changeType: 'delta_implement', planText: deltaPlan, deltaText: 'delta after post-live audit' },
      {
        justFinishedStep: 'audit_post_live',
        oldPlanText: baseOldPlan,
        newPlanText: deltaPlan,
        oldCasesText: makeCasesText(),
        newCasesText: makeCasesText(),
        processedId: 'post-live-id',
      },
    );
    assert.equal(postLiveRouting.mergedAuditReview.enabled, true);
    assert.equal(postLiveRouting.mergedAuditReview.sourceFile, '.ai/review-post-live.md');
    assert.ok(postLiveRouting.mergedAuditReview.targetRelative.includes('post-live-id'));

    // rollback_and_redo + startedDirty + base safely degrades to delta_implement.
    const dirtyState = { ...state, startedDirty: true, baseCommit: 'base000' };
    const rbRouting = buildBtwRoutingPlan(dir, dirtyState, {
      changeType: 'rollback_and_redo',
      rollbackTarget: 'base',
      deltaText: 'redo',
    }, { oldPlanText: baseOldPlan, newPlanText: baseOldPlan });
    assert.equal(rbRouting.action, 'delta_implement');
    assert.equal(rbRouting.degradedFromRollback, true);
    assert.match(rbRouting.warning, /startedDirty|forbidden|degrade/i);

    // rollback to internal checkpoint allowed when startedDirty.
    const rbInternal = buildBtwRoutingPlan(dir, dirtyState, {
      changeType: 'rollback_and_redo',
      rollbackTarget: 'cp1',
      deltaText: 'redo from cp1',
    }, { oldPlanText: baseOldPlan, newPlanText: baseOldPlan });
    assert.equal(rbInternal.action, 'rollback_and_redo');
    assert.equal(rbInternal.rollbackAllowed, true);
    assert.equal(rbInternal.rollbackTargetInfo.ref, 'bbb');
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: applyBtwToState executes deterministic routes, checkpoints, audit merge, resets, replan isolation', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const add = (a, b) => a + b;\nexport const phase1 = true;\n', 'utf8');
    const git = createGitGuard();

    // note_only apply.
    const state = {
      status: 'running',
      completedSteps: ['implement', 'self_review', 'audit_1'],
      steps: { audit_1: { blockingCount: 1, actionItemsCount: 2 } },
      checkpoints: {},
      baseCommit: git.getHeadCommit(dir),
      startedDirty: false,
      replanCount: 2,
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      deltaCycle: 0,
      sessions: { coderImpl: 'ses_impl' },
      audit1Verdict: 'RE_REVIEW',
      audit1BlockingCount: 1,
      audit2Verdict: null,
      auditRounds: [{ round: 1, verdict: 'RE_REVIEW' }],
      finalAuditVerdict: 'RE_REVIEW',
      finalAuditBlockingCount: 1,
      liveVerifyStatus: 'passed',
      liveVerifyProgress: { phase: 'done', fixRoundsRun: 2, totalFixRoundsRun: 5, passedCases: ['E2E-1'] },
      liveVerifyCoverage: null,
    };
    const oldPlan = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    const noteResult = applyBtwToState(dir, state, {
      id: 'note-1',
      mergedIds: ['note-1'],
      changeType: 'note_only',
      summary: 'keep helper pure',
      steeringNotes: ['prefer pure helpers'],
    });
    assert.equal(noteResult.ok, true);
    assert.equal(noteResult.action, 'note_only');
    assert.equal(state.replanCount, 2);
    assert.equal(state.steeringCount, 1);
    assert.deepEqual(state.steeringNotes, ['prefer pure helpers']);
    assert.deepEqual(state.completedSteps, ['implement', 'self_review', 'audit_1']);
    const notePlan = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    assert.ok(notePlan.startsWith(oldPlan.trimEnd().slice(0, 20)));
    assert.match(notePlan, /## Steering Notes[\s\S]*prefer pure helpers/);
    assert.match(notePlan, /## Steering Log/);

    // patch_tests changing Verify Commands -> forceVerifyOnSelfReview, keep implement, clear downstream.
    const patchPlan = makePlanText({ live: true, verify: 'node -e "console.log(\'patched\')"' });
    state.status = 'completed';
    state.completedSteps = [
      'input_gate',
      'implement',
      'self_review',
      'audit_1',
      'fix_1',
      'audit_2',
      'fix_2',
      'audit_3',
      'fix_3',
      'live_verify',
      'report',
      'publish_prd',
      'publish',
      'archive',
    ];
    state.steps = { audit_1: { blockingCount: 1, actionItemsCount: 1 }, fix_1: { skipped: false }, report: {}, archive: {} };
    state.checkpoints = {
      cp0: 'stale-cp0-sha',
      cp1: 'stale-cp1-sha',
      cp2: 'stale-cp2-sha',
      cp3: 'stale-cp3-sha',
      cp4: 'stale-cp4-sha',
      cp5: 'stale-cp5-sha',
      cp6: 'stale-cp6-sha',
    };
    state.archiveDir = '.ai/archive/old-run';
    fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), 'old review\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'fix-1-response.md'), 'old fix\n', 'utf8');
    const patchResult = applyBtwToState(dir, state, {
      id: 'patch-1',
      mergedIds: ['patch-1'],
      changeType: 'patch_tests',
      summary: 'change verify command',
      planText: patchPlan,
      casesText: makeCasesText(),
      casesRelPath: '.ai/live-verify-cases.md',
    }, { config: resolveConfig(dir), git });
    assert.equal(patchResult.ok, true);
    assert.equal(patchResult.action, 'patch_tests');
    assert.equal(patchResult.forceVerifyOnSelfReview, true);
    assert.equal(state.activeSteering.forceVerifyOnSelfReview, true);
    assert.ok(!state.completedSteps.includes('self_review'));
    assert.ok(!state.completedSteps.includes('audit_1'));
    assert.ok(!state.completedSteps.includes('live_verify'));
    assert.ok(!state.completedSteps.includes('report'));
    assert.ok(!state.completedSteps.includes('archive'));
    assert.ok(state.completedSteps.includes('implement'));
    assert.ok(state.completedSteps.includes('input_gate'));
    assert.equal(state.archiveDir, null);
    assert.equal(state.status, 'running');
    assert.equal(state.replanCount, 2);
    assert.equal(state.steeringCount, 2);
    // patch_tests re-verification captures a fresh cp0 so self_review rollback cannot wipe prior fixes,
    // and clears stale downstream checkpoints.
    assert.ok(patchResult.steeringBaseCp === null || patchResult.steeringBaseCp === undefined);
    assert.ok(state.checkpoints.cp0);
    assert.notEqual(state.checkpoints.cp0, 'stale-cp0-sha');
    assert.equal(state.checkpoints[`cp_steering_${patchResult.seq}`], state.checkpoints.cp0);
    for (const key of ['cp1', 'cp2', 'cp3', 'cp4', 'cp5', 'cp6']) {
      assert.equal(state.checkpoints[key], null, `${key} should be cleared`);
    }
    assert.ok(!fs.existsSync(path.join(dir, '.ai', 'review-1.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.ai', 'fix-1-response.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.ai', 'review-1.md')));

    // Delta after audit_1 with pending findings: cp_steering_<seq>, merged-review.md snapshot, reset counters.
    state.activeSteering = null;
    state.completedSteps = [
      'implement',
      'self_review',
      'audit_1',
      'audit_2',
      'fix_2',
      'audit_3',
      'fix_3',
      'live_verify',
      'report',
      'archive',
    ];
    state.steps = {
      audit_1: { verdict: 'RE_REVIEW', blockingCount: 2, actionItemsCount: 3 },
      report: {},
      archive: {},
    };
    state.status = 'running';
    state.checkpoints = {
      cp0: 'old0',
      cp1: 'old1',
      cp2: 'old2',
      cp3: 'old3',
      cp4: 'old4',
      cp5: 'old5',
      cp6: 'old6',
    };
    state.audit1Verdict = 'RE_REVIEW';
    state.audit1BlockingCount = 2;
    state.finalAuditVerdict = 'RE_REVIEW';
    state.liveVerifyProgress = {
      phase: 'done',
      attempts: 3,
      passedCases: ['E2E-1'],
      pendingCases: [],
      failedCases: [],
      fixRoundsRun: 2,
      totalFixRoundsRun: 7,
      triageCount: 1,
      driversUsed: ['orca-browser'],
    };
    state.liveVerifyStatus = 'passed';
    state.liveVerifyMetrics = { attemptCount: 3 };
    fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit1\nB1 issue\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.ai', 'btw', 'processed', 'delta-1'), { recursive: true });
    const deltaResult = applyBtwToState(dir, state, {
      id: 'delta-1',
      primaryId: 'delta-1',
      mergedIds: ['delta-1'],
      changeType: 'delta_implement',
      summary: 'add phase2 requirement',
      needRefine: false,
      planText: makePlanText({ live: true, lockedExtra: '2. Implement phase 2.' }),
      casesText: makeCasesText(),
      casesRelPath: '.ai/live-verify-cases.md',
      deltaText: 'Implement phase 2 with a new exported helper',
      steeringNotes: ['phase2 note'],
    }, {
      config: resolveConfig(dir),
      git,
      justFinishedStep: 'audit_1',
      nextPlannedStep: 'implement',
    });
    assert.equal(deltaResult.ok, true, JSON.stringify(deltaResult));
    assert.equal(deltaResult.action, 'delta_implement');
    assert.equal(deltaResult.seq, 3);
    assert.ok(deltaResult.steeringBaseCp);
    assert.equal(state.checkpoints[`cp_steering_${deltaResult.seq}`], deltaResult.steeringBaseCp);
    for (const key of ['cp0', 'cp1', 'cp2', 'cp3', 'cp4', 'cp5', 'cp6']) {
      assert.equal(state.checkpoints[key], null, `${key} should be cleared on delta_implement`);
    }
    assert.equal(state.activeSteering.deltaFile, '.ai/btw-delta-3.md');
    assert.equal(state.activeSteering.incrementalImplement, true);
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'btw-delta-3.md')));
    assert.match(fs.readFileSync(path.join(dir, '.ai', 'btw-delta-3.md'), 'utf8'), /Implement phase 2/);
    assert.equal(state.activeSteering.mergedAuditReview, '.ai/btw/processed/delta-1/merged-review.md');
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'btw', 'processed', 'delta-1', 'merged-review.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.ai', 'review-1.md')));
    assert.ok(!state.completedSteps.includes('implement'));
    assert.ok(!state.completedSteps.includes('self_review'));
    assert.ok(!state.completedSteps.includes('report'));
    assert.equal(state.sessions.coderImpl, null);
    assert.equal(state.audit1Verdict, null);
    assert.equal(state.finalAuditVerdict, null);
    assert.equal(state.liveVerifyStatus, null);
    assert.equal(state.liveVerifyMetrics, null);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 7);
    assert.equal(state.liveVerifyProgress.passedCases.length, 0);
    assert.equal(state.replanCount, 2, 'steering must never consume replanCount');
    assert.equal(state.steeringCount, 3);
    assert.equal(state.steeringHistory.length, 3);
    assert.equal(state.steeringHistory.at(-1).changeType, 'delta_implement');
    assert.deepEqual(state.steeringHistory.at(-1).mergedAuditReview, state.activeSteering.mergedAuditReview);

    // rollback_and_redo with startedDirty + base degrades without calling rollback, and records warning.
    let rollbackCalled = false;
    const mockGit = {
      isGitRepo: () => true,
      createCheckpoint: () => 'cp-from-mock',
      rollbackWorkingTreeTo: () => {
        rollbackCalled = true;
        return true;
      },
    };
    const dirtyState = {
      ...state,
      completedSteps: ['implement', 'self_review'],
      steps: {},
      status: 'running',
      startedDirty: true,
      baseCommit: 'base000',
      checkpoints: { cp0: null, cp1: null },
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      replanCount: 0,
    };
    const degraded = applyBtwToState(dir, dirtyState, {
      id: 'rb-1',
      mergedIds: ['rb-1'],
      changeType: 'rollback_and_redo',
      rollbackTarget: 'base',
      summary: 'rollback base',
      deltaText: 'redo from base',
    }, { config: resolveConfig(dir), git: mockGit });
    assert.equal(degraded.ok, true);
    assert.equal(degraded.action, 'delta_implement');
    assert.equal(degraded.degradedFromRollback, true);
    assert.equal(rollbackCalled, false);
    assert.ok(degraded.warnings.some((w) => /startedDirty|forbidden|degrade/i.test(w)));

    // rollback to internal checkpoint executes git.rollbackWorkingTreeTo with target ref.
    const allowedState = {
      ...dirtyState,
      startedDirty: false,
      checkpoints: { cp0: 'cp0-sha', cp1: 'cp1-sha' },
      baseCommit: 'base000',
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      completedSteps: ['implement', 'self_review'],
      steps: {},
    };
    let rollbackTargetArg = null;
    const mockGit2 = {
      isGitRepo: () => true,
      createCheckpoint: () => 'ignored',
      rollbackWorkingTreeTo: (cwd, targetRef, opts) => {
        rollbackTargetArg = { cwd, targetRef, opts };
        return true;
      },
    };
    const rbAllowed = applyBtwToState(dir, allowedState, {
      id: 'rb-2',
      mergedIds: ['rb-2'],
      changeType: 'rollback_and_redo',
      rollbackTarget: 'cp1',
      summary: 'rollback cp1',
      deltaText: 'redo from cp1',
    }, { config: resolveConfig(dir), git: mockGit2 });
    assert.equal(rbAllowed.ok, true);
    assert.equal(rbAllowed.action, 'rollback_and_redo');
    assert.equal(rollbackTargetArg.targetRef, 'cp1-sha');
    assert.equal(rbAllowed.steeringBaseCp, 'cp1-sha');
    assert.ok(rbAllowed.clearedSteps.includes('implement'));
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: patch_tests only preserves pending incremental delta before implement and clears stale fields after implement', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const git = createGitGuard();
    const makeSteering = () => ({
      seq: 1,
      id: 'pending-delta',
      changeType: 'delta_implement',
      requestedChangeType: 'delta_implement',
      action: 'delta_implement',
      incrementalImplement: true,
      deltaFile: '.ai/btw-delta-1.md',
      steeringBaseCp: 'basecp123',
      needRefine: true,
      mergedAuditReview: '.ai/btw/processed/pending-delta/merged-review.md',
      mergedAuditReviewRound: 1,
      mergedAuditReviewBlockingCount: 2,
    });
    const makeState = (completedSteps = []) => ({
      status: 'running',
      completedSteps,
      steps: {},
      checkpoints: {},
      baseCommit: git.getHeadCommit(dir),
      startedDirty: false,
      steeringCount: 1,
      steeringHistory: [],
      steeringNotes: [],
      deltaCycle: 0,
      activeSteering: makeSteering(),
      liveVerifyProgress: { phase: 'verify', totalFixRoundsRun: 2 },
    });
    const cases1 = makeCasesText({
      cases: [
        '- **E2E-1**: Pending delta cases update',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: ok',
      ],
    });
    const pendingState = makeState([]);
    const resPending = applyBtwToState(
      dir,
      pendingState,
      {
        id: 'patch-pending',
        mergedIds: ['patch-pending'],
        changeType: 'patch_tests',
        summary: 'cases update while delta pending',
        casesText: cases1,
        casesRelPath: '.ai/live-verify-cases.md',
      },
      { config: resolveConfig(dir), git },
    );
    assert.equal(resPending.ok, true, JSON.stringify(resPending.errors));
    assert.equal(pendingState.activeSteering.incrementalImplement, true);
    assert.equal(pendingState.activeSteering.deltaFile, '.ai/btw-delta-1.md');
    assert.equal(pendingState.activeSteering.steeringBaseCp, 'basecp123');
    assert.equal(pendingState.activeSteering.needRefine, true);
    assert.equal(
      pendingState.activeSteering.mergedAuditReview,
      '.ai/btw/processed/pending-delta/merged-review.md',
    );

    const cases2 = makeCasesText({
      cases: [
        '- **E2E-1**: Cases update after implement completed',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page again',
        '  - Assert: ok',
      ],
    });
    const completedState = makeState(['implement']);
    const resCompleted = applyBtwToState(
      dir,
      completedState,
      {
        id: 'patch-completed',
        mergedIds: ['patch-completed'],
        changeType: 'patch_tests',
        summary: 'cases update after implement completed',
        casesText: cases2,
        casesRelPath: '.ai/live-verify-cases.md',
      },
      { config: resolveConfig(dir), git },
    );
    assert.equal(resCompleted.ok, true, JSON.stringify(resCompleted.errors));
    assert.equal(completedState.activeSteering.incrementalImplement, false);
    assert.equal(completedState.activeSteering.deltaFile, null);
    assert.equal(completedState.activeSteering.steeringBaseCp, null);
    assert.equal(completedState.activeSteering.needRefine, false);
    assert.equal(completedState.activeSteering.mergedAuditReview, null);
    assert.equal(completedState.activeSteering.mergedAuditReviewRound, undefined);
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: archive in-place report update, sanitized btw metadata archive, cleanup, prompts, and refine flag', () => {
  const dir = makeTempGitRepo();
  try {
    // publishFormalReport existingTargetPath overwrites same report without -2.md.
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'report.md'), 'report v1\n', 'utf8');
    const first = publishFormalReport(dir, {
      reportDir: 'docs/dev-reports',
      slug: 'demo',
      reportPath: path.join(dir, '.ai', 'report.md'),
      now: new Date('2026-12-23T10:00:00'),
    });
    assert.ok(first.fullPath.endsWith('.md'));
    fs.writeFileSync(path.join(dir, '.ai', 'report.md'), 'report v2 updated\n', 'utf8');
    const second = publishFormalReport(dir, {
      reportDir: 'docs/dev-reports',
      slug: 'demo',
      reportPath: path.join(dir, '.ai', 'report.md'),
      now: new Date('2026-12-24T10:00:00'),
      existingTargetPath: first.fullPath,
    });
    assert.equal(second.fullPath, first.fullPath);
    assert.equal(fs.readFileSync(first.fullPath, 'utf8'), 'report v2 updated\n');
    const reportFiles = fs.readdirSync(path.join(dir, 'docs', 'dev-reports'));
    assert.equal(reportFiles.length, 1);
    assert.ok(!reportFiles.some((f) => /-2\.md$/.test(f)));

    // existingTargetPath outside reportDir is refused (never overwrite outside targetDir).
    const outsideReport = path.join(dir, 'outside-report.md');
    fs.writeFileSync(outsideReport, 'must not be overwritten\n', 'utf8');
    const third = publishFormalReport(dir, {
      reportDir: 'docs/dev-reports',
      slug: 'demo',
      reportPath: path.join(dir, '.ai', 'report.md'),
      now: new Date('2026-12-25T10:00:00'),
      existingTargetPath: outsideReport,
    });
    assert.notEqual(third.fullPath, outsideReport);
    assert.equal(path.dirname(third.fullPath), path.join(dir, 'docs', 'dev-reports'));
    assert.equal(fs.readFileSync(outsideReport, 'utf8'), 'must not be overwritten\n');

    // archiveRunArtifacts includes btw delta and processed metadata, strictly excludes local env files.
    fs.mkdirSync(path.join(dir, '.ai', 'btw', 'processed', 'bundle-1'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'btw', 'processed', 'bundle-1', 'manifest.json'), '{"summary":"ok"}\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'btw', 'processed', 'bundle-1', 'merged-review.md'), 'review\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'btw', 'processed', 'bundle-1', '.local.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'btw', 'processed', 'bundle-1', 'live-inputs.local.env'), 'SECRET=2\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'btw-delta-2.md'), 'delta two\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'live-inputs.local.env'), 'TEST=1\n', 'utf8');
    const archived = archiveRunArtifacts(dir, { slug: 'demo-archive', liveCasesFile: null });
    const archiveAbs = path.join(dir, archived.relativeArchiveDir);
    assert.ok(fs.existsSync(path.join(archiveAbs, 'btw-delta-2.md')));
    assert.ok(fs.existsSync(path.join(archiveAbs, 'btw', 'processed', 'bundle-1', 'manifest.json')));
    assert.ok(fs.existsSync(path.join(archiveAbs, 'btw', 'processed', 'bundle-1', 'merged-review.md')));
    assert.ok(!fs.existsSync(path.join(archiveAbs, 'btw', 'processed', 'bundle-1', '.local.env')));
    assert.ok(!fs.existsSync(path.join(archiveAbs, 'btw', 'processed', 'bundle-1', 'live-inputs.local.env')));
    assert.ok(!fs.existsSync(path.join(archiveAbs, 'live-inputs.local.env')));

    // cleanStaleRunArtifacts removes old .ai/btw and btw-delta-* but keeps local input env.
    fs.mkdirSync(path.join(dir, '.ai', 'btw', 'processed', 'old'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ai', 'btw', 'processed', 'old', 'x'), 'x', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'btw-delta-1.md'), 'old\n', 'utf8');
    cleanStaleRunArtifacts(dir);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'btw')), false);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'btw-delta-1.md')), false);
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'live-inputs.local.env')));

    // Prompt steering injection: backward compatible without steering, enriched when present.
    assert.ok(!PROMPTS.coderImplement().includes('/super-orch-btw steering context'));
    assert.ok(
      PROMPTS.coderImplement({ steeringNotes: ['keep API stable'], activeSteering: { changeType: 'delta_implement', deltaFile: '.ai/btw-delta-1.md' } })
        .includes('keep API stable'),
    );
    const deltaPrompt = PROMPTS.coderDeltaImplement({
      deltaFile: '.ai/btw-delta-2.md',
      steeringBaseCp: 'abcdef1234567890',
      mergedReviewFile: '.ai/btw/processed/x/merged-review.md',
    });
    assert.match(deltaPrompt, /btw-delta-2\.md/);
    assert.match(deltaPrompt, /PRESERVE|preserve/i);
    assert.match(deltaPrompt, /merged-review\.md/);
    assert.match(deltaPrompt, /B\*/);
    assert.ok(PROMPTS.neoAudit1({ steeringNotes: ['note1'] }).includes('note1'));
    assert.ok(PROMPTS.coderSelfReviewFresh({ steeringNotes: ['note2'] }).includes('note2'));
    assert.ok(PROMPTS.coderGenerateReport({ steeringNotes: ['note3'] }).includes('note3'));
    assert.ok(PROMPTS.coderSyncPrd({ steeringNotes: ['note4'] }).includes('note4'));
    assert.ok(PROMPTS.coderLiveVerify({ steeringNotes: ['note5'] }).includes('note5'));
    assert.ok(PROMPTS.coderFixAudit1({ steeringNotes: ['note6'] }).includes('note6'));
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: patch_tests mid-Stage-7 resets live verify progress and deletes stale reports', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const git = createGitGuard();
    const state = {
      status: 'running',
      completedSteps: ['implement', 'self_review', 'audit_1', 'fix_1'],
      steps: {
        live_verify: { status: 'FAIL', attempt: 2, passedCases: ['E2E-1'] },
      },
      checkpoints: { cp0: 'cp0-sha', cp1: 'cp1-sha', cp2: 'cp2-sha' },
      baseCommit: git.getHeadCommit(dir),
      startedDirty: false,
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      deltaCycle: 0,
      sessions: {},
      liveVerifyStatus: 'failed',
      liveVerifyNeedsHuman: { kind: 'live_verify_failed' },
      liveVerifyProgress: {
        phase: 'verify',
        attempts: 2,
        passedCases: ['E2E-1'],
        pendingCases: ['E2E-2'],
        failedCases: ['E2E-3'],
        fixRoundsRun: 1,
        totalFixRoundsRun: 4,
        triageCount: 1,
        driversUsed: ['orca-browser'],
      },
    };
    fs.writeFileSync(path.join(dir, '.ai', 'e2e-report.md'), '# stale report\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'live-fix-response.md'), 'stale live fix\n', 'utf8');
    const newCases = makeCasesText({
      cases: [
        '- **E2E-1**: Verify updated web flow renders after case patch',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open updated page and submit valid local data',
        '  - Assert: updated success state is visible',
      ],
    });
    const res = applyBtwToState(
      dir,
      state,
      {
        id: 'patch-mid-live',
        mergedIds: ['patch-mid-live'],
        changeType: 'patch_tests',
        summary: 'update live cases mid Stage 7',
        casesText: newCases,
        casesRelPath: '.ai/live-verify-cases.md',
      },
      { config: resolveConfig(dir), git, justFinishedStep: 'live_verify', nextPlannedStep: 'live_fix' },
    );
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.action, 'patch_tests');
    assert.equal(res.restart, true);
    assert.equal(state.completedSteps.includes('self_review'), true);
    assert.equal(state.completedSteps.includes('implement'), true);
    assert.equal(state.liveVerifyStatus, null);
    assert.equal(state.liveVerifyNeedsHuman, null);
    assert.equal(state.liveVerifyProgress.phase, 'verify');
    assert.equal(state.liveVerifyProgress.attempts, 0);
    assert.deepEqual(state.liveVerifyProgress.passedCases, []);
    assert.deepEqual(state.liveVerifyProgress.pendingCases, []);
    assert.deepEqual(state.liveVerifyProgress.failedCases, []);
    assert.deepEqual(state.liveVerifyProgress.driversUsed, []);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 4);
    assert.equal(state.steps.live_verify, undefined);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'e2e-report.md')), false);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-fix-response.md')), false);
    assert.match(fs.readFileSync(path.join(dir, '.ai', 'live-verify-cases.md'), 'utf8'), /updated web flow/);
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: mid-Stage-7 patch_tests after live_fix preserves liveFixMadeChanges/preLiveCp/latestLiveCp/cp5', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const git = createGitGuard();
    const state = {
      status: 'running',
      completedSteps: ['implement', 'self_review', 'audit_1', 'fix_1'],
      steps: {
        live_verify: { status: 'FAIL', attempt: 2, passedCases: ['E2E-1'] },
        live_fix: { attempt: 1, changedFiles: ['app.js'] },
        audit_post_live: { verdict: 'RE_REVIEW', blockingCount: 1, actionItemsCount: 1 },
      },
      checkpoints: {
        cp0: 'cp0-sha',
        cp1: 'cp1-sha',
        cp2: 'cp2-sha',
        cp3: 'cp3-sha',
        cp4: 'cp4-sha',
        cp5: 'cp5-sha',
        cp6: 'cp6-sha',
      },
      baseCommit: git.getHeadCommit(dir),
      startedDirty: false,
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      deltaCycle: 0,
      sessions: {},
      liveVerifyStatus: 'failed',
      liveVerifyNeedsHuman: { kind: 'live_verify_failed' },
      liveVerifyWait: { active: false, action: 'continue' },
      liveVerifyProgress: {
        phase: 'audit_post_live',
        preLiveCp: 'pre-live-sha',
        latestLiveCp: 'cp5-sha',
        attempts: 2,
        passedCases: ['E2E-1'],
        pendingCases: ['E2E-2'],
        failedCases: ['E2E-3'],
        fixRoundsRun: 1,
        totalFixRoundsRun: 4,
        triageCount: 1,
        liveFixMadeChanges: true,
        driversUsed: ['orca-browser'],
      },
    };
    fs.writeFileSync(path.join(dir, '.ai', 'e2e-report.md'), '# stale report\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'live-fix-response.md'), 'stale live fix\n', 'utf8');
    const newCases = makeCasesText({
      cases: [
        '- **E2E-1**: Verify updated mid-live cases flow renders',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open updated page and submit valid local data',
        '  - Assert: updated success state is visible',
      ],
    });
    const res = applyBtwToState(
      dir,
      state,
      {
        id: 'patch-mid-live-fix',
        mergedIds: ['patch-mid-live-fix'],
        changeType: 'patch_tests',
        summary: 'update cases after live_fix before audit_post_live',
        casesText: newCases,
        casesRelPath: '.ai/live-verify-cases.md',
      },
      { config: resolveConfig(dir), git, justFinishedStep: 'live_fix', nextPlannedStep: 'live_verify' },
    );
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.action, 'patch_tests');
    assert.equal(res.restart, true);
    assert.equal(state.liveVerifyProgress.phase, 'verify');
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, true);
    assert.equal(state.liveVerifyProgress.preLiveCp, 'pre-live-sha');
    assert.equal(state.liveVerifyProgress.latestLiveCp, 'cp5-sha');
    assert.equal(state.liveVerifyProgress.attempts, 0);
    assert.deepEqual(state.liveVerifyProgress.passedCases, []);
    assert.deepEqual(state.liveVerifyProgress.pendingCases, []);
    assert.deepEqual(state.liveVerifyProgress.failedCases, []);
    assert.deepEqual(state.liveVerifyProgress.driversUsed, []);
    assert.equal(state.liveVerifyProgress.lastStatus, null);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 4);
    assert.equal(state.checkpoints.cp5, 'cp5-sha');
    assert.equal(state.checkpoints.cp6, 'cp6-sha');
    assert.equal(state.liveVerifyStatus, null);
    assert.equal(state.liveVerifyNeedsHuman, null);
    assert.equal(state.liveVerifyWait, null);
    assert.equal(state.steps.live_verify, undefined);
    assert.equal(state.steps.live_fix, undefined);
    assert.equal(state.steps.audit_post_live, undefined);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'e2e-report.md')), false);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-fix-response.md')), false);
    assert.match(fs.readFileSync(path.join(dir, '.ai', 'live-verify-cases.md'), 'utf8'), /updated mid-live cases/);
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: completed-state cases-only patch_tests captures fresh preLiveCp and clears stale cp5/cp6', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const git = createGitGuard();
    fs.appendFileSync(path.join(dir, 'app.js'), 'export const phase1 = true;\n', 'utf8');
    const state = {
      status: 'completed',
      completedSteps: [
        'prd',
        'prd_gate',
        'plan',
        'input_gate',
        'implement',
        'self_review',
        'audit_1',
        'fix_1',
        'live_verify',
        'live_promote',
        'sync_prd',
        'report',
        'publish_prd',
        'publish',
        'archive',
      ],
      steps: {
        live_verify: { status: 'PASS' },
      },
      checkpoints: {
        cp0: 'stale-cp0',
        cp1: 'stale-cp1',
        cp2: 'stale-cp2',
        cp3: null,
        cp4: null,
        cp5: 'stale-cp5',
        cp6: 'stale-cp6',
      },
      baseCommit: git.getHeadCommit(dir),
      startedDirty: false,
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      deltaCycle: 0,
      sessions: {},
      liveVerifyStatus: 'passed',
      liveVerifyProgress: {
        phase: 'done',
        preLiveCp: 'stale-pre-live-sha',
        latestLiveCp: 'stale-latest-live-sha',
        attempts: 2,
        passedCases: ['E2E-1'],
        fixRoundsRun: 1,
        totalFixRoundsRun: 3,
        triageCount: 1,
        liveFixMadeChanges: true,
        driversUsed: ['orca-browser'],
      },
    };
    const newCases = makeCasesText({
      cases: [
        '- **E2E-1**: Verify phase-two live cases flow renders',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open phase two page and submit valid local data',
        '  - Assert: phase two success state is visible',
      ],
    });
    const res = applyBtwToState(
      dir,
      state,
      {
        id: 'patch-completed-cases',
        mergedIds: ['patch-completed-cases'],
        changeType: 'patch_tests',
        summary: 'cases-only patch on completed run reruns Stage 7',
        casesText: newCases,
        casesRelPath: '.ai/live-verify-cases.md',
      },
      { config: resolveConfig(dir), git, wasCompleted: true },
    );
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.action, 'patch_tests');
    assert.equal(state.status, 'running');
    assert.equal(state.deltaCycle, 1);
    assert.equal(state.checkpoints.cp5, null);
    assert.equal(state.checkpoints.cp6, null);
    const steeringCpKey = `cp_steering_${res.seq}`;
    const freshCp = state.checkpoints[steeringCpKey];
    assert.ok(freshCp, 'fresh cp_steering checkpoint should be captured');
    assert.notEqual(freshCp, 'stale-pre-live-sha');
    assert.notEqual(freshCp, 'stale-cp0');
    assert.notEqual(freshCp, state.baseCommit);
    assert.equal(state.liveVerifyProgress.preLiveCp, freshCp);
    assert.equal(state.liveVerifyProgress.latestLiveCp, null);
    assert.equal(state.liveVerifyProgress.phase, 'verify');
    assert.equal(state.liveVerifyProgress.attempts, 0);
    assert.deepEqual(state.liveVerifyProgress.passedCases, []);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 3);
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, false);
    assert.ok(!state.completedSteps.includes('live_verify'));
    assert.ok(!state.completedSteps.includes('report'));
    assert.ok(state.completedSteps.includes('implement'));
    assert.ok(state.completedSteps.includes('self_review'));
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: mid-Stage-7 rollback_and_redo resets live verify progress, Stage 7 steps, audit state, and coderImpl session', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const rollbackCalls = [];
    const git = {
      isGitRepo: () => true,
      createCheckpoint: () => 'unexpected-cp',
      rollbackWorkingTreeTo: (cwd, targetRef, opts) => {
        rollbackCalls.push({ cwd, targetRef, opts });
        return true;
      },
    };
    const state = {
      status: 'running',
      completedSteps: ['implement', 'self_review', 'audit_1', 'fix_1', 'audit_2', 'fix_2'],
      steps: {
        live_verify: { status: 'FAIL', attempt: 2, passedCases: ['E2E-1'] },
        live_fix: { attempt: 1, changedFiles: ['app.js'] },
        live_triage: { round: 1 },
        audit_post_live: { verdict: 'RE_REVIEW', blockingCount: 1, actionItemsCount: 1 },
        fix_post_live: { attempt: 1 },
        live_promote: { attempt: 1 },
        audit_2: { blockingCount: 1 },
        fix_2: { attempt: 1 },
      },
      checkpoints: {
        cp0: 'cp0-sha',
        cp1: 'cp1-sha',
        cp2: 'cp2-sha',
        cp3: 'cp3-sha',
        cp4: 'cp4-sha',
        cp5: 'cp5-sha',
        cp6: 'cp6-sha',
      },
      baseCommit: 'base-sha',
      startedDirty: false,
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      deltaCycle: 0,
      sessions: { coderImpl: 'ses_impl' },
      liveVerifyStatus: 'failed',
      liveVerifyNeedsHuman: { kind: 'live_verify_failed' },
      liveVerifyGateApproved: true,
      liveVerifyMetrics: { attempts: 2 },
      liveVerifyWait: { active: true, action: 'continue' },
      liveVerifyProgress: {
        phase: 'audit_post_live',
        preLiveCp: 'pre-live-sha',
        latestLiveCp: 'cp5-sha',
        attempts: 2,
        passedCases: ['E2E-1'],
        pendingCases: ['E2E-2'],
        failedCases: ['E2E-3'],
        fixRoundsRun: 1,
        totalFixRoundsRun: 4,
        triageCount: 1,
        liveFixMadeChanges: true,
        fallbackToDeskdive: true,
        lastStatus: 'FAIL',
        waitCount: 2,
        driversUsed: ['orca-browser'],
      },
      livePromoteSummary: { status: 'done' },
      audit1Verdict: 'RE_REVIEW',
      audit1BlockingCount: 1,
      audit1HasActionItems: false,
      finalAuditVerdict: 'RE_REVIEW',
      finalAuditBlockingCount: 1,
      auditRounds: [{ round: 1 }],
    };
    fs.writeFileSync(path.join(dir, '.ai', 'e2e-report.md'), '# stale report\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'live-fix-response.md'), 'stale live fix\n', 'utf8');
    const res = applyBtwToState(
      dir,
      state,
      {
        id: 'rollback-mid-live',
        mergedIds: ['rollback-mid-live'],
        changeType: 'rollback_and_redo',
        rollbackTarget: 'cp1',
        summary: 'rollback mid Stage 7 to cp1',
        deltaText: 'redo from cp1 after mid Stage 7 rollback',
      },
      { config: resolveConfig(dir), git, justFinishedStep: 'live_verify', nextPlannedStep: 'live_fix' },
    );
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.action, 'rollback_and_redo');
    assert.equal(res.steeringBaseCp, 'cp1-sha');
    assert.equal(rollbackCalls.length, 1);
    assert.equal(rollbackCalls[0].targetRef, 'cp1-sha');
    assert.equal(res.restart, true);
    for (const key of ['cp0', 'cp1', 'cp2', 'cp3', 'cp4', 'cp5', 'cp6']) {
      assert.equal(state.checkpoints[key], null, `${key} should be cleared on rollback_and_redo`);
    }
    assert.equal(state.liveVerifyProgress.phase, 'verify');
    assert.equal(state.liveVerifyProgress.preLiveCp, null);
    assert.equal(state.liveVerifyProgress.latestLiveCp, null);
    assert.equal(state.liveVerifyProgress.attempts, 0);
    assert.deepEqual(state.liveVerifyProgress.passedCases, []);
    assert.deepEqual(state.liveVerifyProgress.pendingCases, []);
    assert.deepEqual(state.liveVerifyProgress.failedCases, []);
    assert.deepEqual(state.liveVerifyProgress.driversUsed, []);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.triageCount, 0);
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, false);
    assert.equal(state.liveVerifyProgress.fallbackToDeskdive, false);
    assert.equal(state.liveVerifyProgress.lastStatus, null);
    assert.equal(state.liveVerifyProgress.waitCount, 0);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 4);
    assert.equal(state.liveVerifyStatus, null);
    assert.equal(state.liveVerifyNeedsHuman, null);
    assert.equal(state.liveVerifyGateApproved, false);
    assert.equal(state.liveVerifyMetrics, null);
    assert.equal(state.liveVerifyWait, null);
    for (const stepName of ['live_verify', 'live_fix', 'live_triage', 'audit_post_live', 'fix_post_live', 'live_promote']) {
      assert.equal(state.steps[stepName], undefined, `Stage 7 step ${stepName} should be cleared`);
    }
    assert.equal(state.steps.audit_2, undefined);
    assert.equal(state.steps.fix_2, undefined);
    assert.equal(state.livePromoteSummary, null);
    assert.equal(state.sessions.coderImpl, null);
    assert.equal(state.audit1Verdict, null);
    assert.equal(state.audit1BlockingCount, 0);
    assert.equal(state.finalAuditVerdict, null);
    assert.equal(state.finalAuditBlockingCount, 0);
    assert.deepEqual(state.auditRounds, []);
    assert.ok(!state.completedSteps.includes('implement'));
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'e2e-report.md')), false);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-fix-response.md')), false);
  } finally {
    safeRemoveDir(dir);
  }
});

test('btw: mid-Stage-7 Verify Commands-only patch_tests resets live verify progress and Stage 7 steps alongside cp1..cp6', () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir);
    const git = createGitGuard();
    const state = {
      status: 'running',
      completedSteps: ['implement', 'self_review', 'audit_1', 'fix_1', 'audit_2', 'fix_2'],
      steps: {
        self_review: { skipped: false },
        audit_1: { blockingCount: 0 },
        live_verify: { status: 'FAIL', attempt: 2, passedCases: ['E2E-1'] },
        live_fix: { attempt: 1, changedFiles: ['app.js'] },
        live_triage: { round: 1 },
        audit_post_live: { verdict: 'RE_REVIEW', blockingCount: 1, actionItemsCount: 1 },
        fix_post_live: { attempt: 1 },
        live_promote: { attempt: 1 },
      },
      checkpoints: {
        cp0: 'cp0-sha',
        cp1: 'cp1-sha',
        cp2: 'cp2-sha',
        cp3: 'cp3-sha',
        cp4: 'cp4-sha',
        cp5: 'cp5-sha',
        cp6: 'cp6-sha',
      },
      baseCommit: git.getHeadCommit(dir),
      startedDirty: false,
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      activeSteering: null,
      deltaCycle: 0,
      sessions: { coderImpl: 'ses_impl' },
      liveVerifyStatus: 'failed',
      liveVerifyNeedsHuman: { kind: 'live_verify_failed' },
      liveVerifyGateApproved: true,
      liveVerifyMetrics: { attempts: 2 },
      liveVerifyWait: { active: true, action: 'continue' },
      liveVerifyProgress: {
        phase: 'audit_post_live',
        preLiveCp: 'pre-live-sha',
        latestLiveCp: 'cp5-sha',
        attempts: 2,
        passedCases: ['E2E-1'],
        pendingCases: ['E2E-2'],
        failedCases: ['E2E-3'],
        fixRoundsRun: 1,
        totalFixRoundsRun: 4,
        triageCount: 1,
        liveFixMadeChanges: true,
        fallbackToDeskdive: true,
        lastStatus: 'FAIL',
        waitCount: 2,
        driversUsed: ['orca-browser'],
      },
      livePromoteSummary: { status: 'done' },
      audit1Verdict: 'RE_REVIEW',
      audit1BlockingCount: 1,
      audit1HasActionItems: false,
      finalAuditVerdict: 'RE_REVIEW',
      finalAuditBlockingCount: 1,
      auditRounds: [{ round: 1 }],
    };
    fs.writeFileSync(path.join(dir, '.ai', 'e2e-report.md'), '# stale report\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'live-fix-response.md'), 'stale live fix\n', 'utf8');
    const oldCasesText = fs.readFileSync(path.join(dir, '.ai', 'live-verify-cases.md'), 'utf8');
    const newPlan = makePlanText({ live: true, verify: 'node -e "process.exit(1)"' });
    const res = applyBtwToState(
      dir,
      state,
      {
        id: 'patch-verify-only-mid-live',
        mergedIds: ['patch-verify-only-mid-live'],
        changeType: 'patch_tests',
        summary: 'change Verify Commands only mid Stage 7',
        planText: newPlan,
      },
      { config: resolveConfig(dir), git, justFinishedStep: 'live_verify', nextPlannedStep: 'live_fix' },
    );
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.action, 'patch_tests');
    assert.equal(res.forceVerifyOnSelfReview, true);
    assert.equal(res.restart, true);
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'live-verify-cases.md'), 'utf8'), oldCasesText);
    assert.ok(state.completedSteps.includes('implement'));
    assert.ok(!state.completedSteps.includes('self_review'));
    assert.ok(!state.completedSteps.includes('audit_1'));
    assert.ok(!state.completedSteps.includes('fix_1'));
    assert.equal(state.checkpoints.cp1, null);
    assert.equal(state.checkpoints.cp2, null);
    assert.equal(state.checkpoints.cp3, null);
    assert.equal(state.checkpoints.cp4, null);
    assert.equal(state.checkpoints.cp5, null);
    assert.equal(state.checkpoints.cp6, null);
    const freshCp = state.checkpoints[`cp_steering_${res.seq}`];
    assert.ok(freshCp, 'fresh cp_steering checkpoint should be captured');
    assert.equal(state.checkpoints.cp0, freshCp);
    assert.notEqual(freshCp, 'cp0-sha');
    assert.equal(state.liveVerifyProgress.phase, 'verify');
    assert.equal(state.liveVerifyProgress.preLiveCp, null);
    assert.equal(state.liveVerifyProgress.latestLiveCp, null);
    assert.equal(state.liveVerifyProgress.attempts, 0);
    assert.deepEqual(state.liveVerifyProgress.passedCases, []);
    assert.deepEqual(state.liveVerifyProgress.pendingCases, []);
    assert.deepEqual(state.liveVerifyProgress.failedCases, []);
    assert.deepEqual(state.liveVerifyProgress.driversUsed, []);
    assert.equal(state.liveVerifyProgress.fixRoundsRun, 0);
    assert.equal(state.liveVerifyProgress.triageCount, 0);
    assert.equal(state.liveVerifyProgress.liveFixMadeChanges, false);
    assert.equal(state.liveVerifyProgress.fallbackToDeskdive, false);
    assert.equal(state.liveVerifyProgress.lastStatus, null);
    assert.equal(state.liveVerifyProgress.waitCount, 0);
    assert.equal(state.liveVerifyProgress.totalFixRoundsRun, 4);
    assert.equal(state.liveVerifyStatus, null);
    assert.equal(state.liveVerifyNeedsHuman, null);
    assert.equal(state.liveVerifyGateApproved, false);
    assert.equal(state.liveVerifyMetrics, null);
    assert.equal(state.liveVerifyWait, null);
    for (const stepName of ['live_verify', 'live_fix', 'live_triage', 'audit_post_live', 'fix_post_live', 'live_promote']) {
      assert.equal(state.steps[stepName], undefined, `Stage 7 step ${stepName} should be cleared`);
    }
    assert.equal(state.steps.self_review, undefined);
    assert.equal(state.steps.audit_1, undefined);
    assert.equal(state.livePromoteSummary, null);
    assert.equal(state.audit1Verdict, null);
    assert.equal(state.audit1BlockingCount, 0);
    assert.equal(state.finalAuditVerdict, null);
    assert.equal(state.finalAuditBlockingCount, 0);
    assert.deepEqual(state.auditRounds, []);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'e2e-report.md')), false);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'live-fix-response.md')), false);
  } finally {
    safeRemoveDir(dir);
  }
});

function makePipelineDeps(
  dir,
  { verifyCommands = [], log = [], btwRefineAsk = null, btwRefineAnswer = null } = {},
) {
  const git = createGitGuard();
  const orca = makeFakeOrca();
  const logger = createLogger(dir, { silent: true });
  const deps = {
    git,
    orca,
    logger,
    verify: async (cwd, commands) => {
      verifyCommands.push([...commands]);
      return { ok: true, skipped: false, results: [] };
    },
    opencode: async (opts) => {
      log.push({ runner: 'opencode', title: opts.title, prompt: opts.prompt, sessionId: opts.sessionId });
      if (opts.title === 'Super-Orch implement') {
        fs.appendFileSync(path.join(dir, 'app.js'), 'export const mul = (a, b) => a * b;\n', 'utf8');
        return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 100 } };
      }
      if (opts.title === 'Super-Orch incremental implement') {
        fs.appendFileSync(path.join(dir, 'app.js'), 'export const sub = (a, b) => a - b;\n', 'utf8');
        return { sessionId: 'ses_impl2', text: 'incremental implemented', durationSec: 1, usage: { total_tokens: 120 } };
      }
      if (opts.title === 'Super-Orch self-review (fresh)') {
        return { sessionId: 'ses_self', text: 'looks clean', durationSec: 1, usage: { total_tokens: 60 } };
      }
      if (opts.title === 'Super-Orch report') {
        fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# 开发报告\n\n## 1. 背景与目标\nBTW test\n', 'utf8');
        return { sessionId: 'ses_report', text: 'report written', durationSec: 1, usage: { total_tokens: 50 } };
      }
      if (opts.title === 'Super-Orch sync-prd') {
        return { sessionId: 'ses_sync', text: 'prd calibrated', durationSec: 1, usage: { total_tokens: 40 } };
      }
      if (opts.title.startsWith('Super-Orch btw_refine')) {
        return {
          sessionId: 'ses_btwref',
          text:
            btwRefineAsk ||
            '{"no_questions": true, "question_count": 0, "blocking_count": 0, "questions": []}',
          durationSec: 1,
          usage: { total_tokens: 30 },
        };
      }
      throw new Error(`Unexpected opencode call: ${opts.title}`);
    },
    agy: async (opts) => {
      log.push({ runner: 'agy', schemaName: opts.schemaName, prompt: opts.prompt, stageLabel: opts.stageLabel });
      if (opts.schemaName === 'audit-1-verdict') {
        fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nAll good.\n', 'utf8');
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            needs_human: false,
            summary: 'Clean implementation',
            key_issues: [],
          },
          conversationId: 'conv_a1',
          durationSec: 1,
          usage: { total_tokens: 200 },
        };
      }
      if (opts.schemaName === 'btw-refine-answer') {
        if (typeof btwRefineAnswer === 'function') {
          return btwRefineAnswer(opts);
        }
        return {
          text: 'answer',
          structuredOutput: { locked: true, open_count: 0, needs_human: false, summary: 'locked after btw refine' },
          conversationId: 'conv_btwref',
          durationSec: 1,
          usage: { total_tokens: 100 },
        };
      }
      throw new Error(`Unexpected agy call: ${opts.schemaName}`);
    },
  };
  return { deps, git, orca, logger };
}

test('pipeline btw: completed run delta wakes incremental phase #1 with in-place PRD/report updates', async () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir, {});
    // No live verification for this fast pipeline E2E; keep PRD enabled and valid.
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: false }), 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), makePrdText(), 'utf8');
    const config = resolveConfig(dir, { maxRefineRounds: 0 });
    const verifyCommands = [];
    const log = [];
    const first = makePipelineDeps(dir, { verifyCommands, log });
    const firstRun = await runPipeline({
      cwd: dir,
      config,
      mode: 'from-plan',
      deps: first.deps,
    });
    assert.equal(firstRun.state.status, 'completed');
    const originalPrdPath = firstRun.state.publishedPrd.fullPath;
    const originalReportPath = firstRun.state.formalReportPath;
    const originalArchive = firstRun.state.archiveDir;
    const originalCalls = firstRun.state.calls.length;
    const originalBase = firstRun.state.baseCommit;
    assert.ok(originalPrdPath && fs.existsSync(originalPrdPath));
    assert.ok(originalReportPath && fs.existsSync(path.join(dir, originalReportPath)));
    assert.ok(originalArchive && fs.existsSync(path.join(dir, originalArchive)));
    const originalPrdText = fs.readFileSync(originalPrdPath, 'utf8');

    // Submit delta_implement while completed (no --force needed on resume).
    const updatedPlan = makePlanText({
      live: false,
      lockedExtra: '2. Add subtract helper in the incremental second phase.',
    });
    const updatedPrd = makePrdText('- 2026-12-23: 增量二期补充 subtract 业务能力。');
    const bundle = writeBundle(dir, {
      manifest: {
        summary: 'phase 2 subtract helper',
        changeType: 'delta_implement',
        needRefine: false,
        files: { plan: 'plan.md', prd: 'prd.md' },
        steeringNotes: ['keep add unchanged'],
      },
      'plan.md': updatedPlan,
      'prd.md': updatedPrd,
      'delta.md': 'Add subtract(a, b) helper while preserving existing add helper.',
    });
    const submitted = submitBtwBundle(dir, bundle);
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    assert.equal(submitted.backendRunning, false);

    const second = makePipelineDeps(dir, { verifyCommands, log });
    const secondRun = await runPipeline({
      cwd: dir,
      config,
      mode: 'resume',
      resume: true,
      force: false,
      deps: second.deps,
    });
    const state = secondRun.state;
    assert.equal(state.status, 'completed');
    assert.equal(state.deltaCycle, 1);
    assert.equal(state.steeringCount, 1);
    assert.equal(state.replanCount, 0);
    assert.equal(state.baseCommit, originalBase);
    assert.equal(state.steeringHistory.length, 1);
    assert.equal(state.steeringHistory[0].changeType, 'delta_implement');
    assert.equal(state.publishedPrd.fullPath, originalPrdPath, 'PRD must update in place');
    assert.equal(state.formalReportPath, originalReportPath, 'formal report must update in place');
    assert.notEqual(fs.readFileSync(originalPrdPath, 'utf8'), originalPrdText);
    assert.equal(fs.readFileSync(originalPrdPath, 'utf8'), updatedPrd);
    const updatedReportText = fs.readFileSync(path.join(dir, originalReportPath), 'utf8');
    assert.ok(updatedReportText.includes('# 开发报告\n\n## 1. 背景与目标\nBTW test\n'));
    assert.ok(updatedReportText.includes('<!-- super-orch-prd-link -->'));
    assert.equal(updatedReportText.split('<!-- super-orch-prd-link -->').length - 1, 1);
    const reportFiles = fs.readdirSync(path.join(dir, 'docs', 'dev-reports'));
    assert.equal(reportFiles.length, 1);
    assert.ok(!reportFiles.some((f) => /-2\.md$/.test(f)));
    const prdFiles = fs.readdirSync(path.join(dir, 'docs', 'prd'));
    assert.equal(prdFiles.length, 1);
    assert.ok(!prdFiles.some((f) => /-2\.md$/.test(f)));
    assert.ok(state.archiveDir && state.archiveDir !== originalArchive);
    assert.ok(fs.existsSync(path.join(dir, originalArchive)), 'phase 1 archive must be preserved');
    assert.ok(fs.existsSync(path.join(dir, state.archiveDir, 'btw-delta-1.md')));
    assert.ok(fs.existsSync(path.join(dir, state.archiveDir, 'btw', 'processed', submitted.id, 'manifest.json')));
    assert.ok(state.calls.length > originalCalls, 'calls ledger must be cumulative');
    const implCall = log.find((c) => c.runner === 'opencode' && c.title === 'Super-Orch incremental implement');
    assert.ok(implCall, 'incremental implement prompt should run');
    assert.match(implCall.prompt, /btw-delta-1\.md/);
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('export const sub'));
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('export const add'));
    const summaryText = fs.readFileSync(secondRun.summaryPath, 'utf8');
    assert.match(summaryText, /Steering Adjustments/);
    assert.match(summaryText, /Steering History/);
    assert.match(summaryText, /phase 2 subtract helper/);
    assert.ok(fs.existsSync(path.join(dir, '.ai', 'btw', 'results', `${submitted.id}.json`)));
    const resultJson = JSON.parse(fs.readFileSync(path.join(dir, '.ai', 'btw', 'results', `${submitted.id}.json`), 'utf8'));
    assert.deepEqual(resultJson.mergedIds, [submitted.id]);
    assert.equal(resultJson.action, 'delta_implement');
    assert.equal(state.replanCount, 0);
  } finally {
    safeRemoveDir(dir);
  }
});

test('pipeline btw: patch_tests Verify Commands change forces self_review verify rerun without re-implementing', async () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir, {});
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: false, verify: 'node -e "process.exit(0)"' }), 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), 'none\n', 'utf8');
    const config = resolveConfig(dir, { maxRefineRounds: 0 });
    const verifyCommands = [];
    const log = [];
    await runPipeline({
      cwd: dir,
      config,
      mode: 'from-plan',
      deps: makePipelineDeps(dir, { verifyCommands, log }).deps,
    });
    verifyCommands.length = 0;
    log.length = 0;

    const newVerify = 'node -e "console.log(\'new verify command\')"';
    const bundle = writeBundle(dir, {
      manifest: {
        summary: 'tighten verify command',
        changeType: 'patch_tests',
        files: { plan: 'plan.md' },
      },
      'plan.md': makePlanText({ live: false, verify: newVerify, lockedExtra: '2. Verify new behavior.' }),
    });
    const submitted = submitBtwBundle(dir, bundle);
    assert.equal(submitted.ok, true, JSON.stringify(submitted));

    const second = makePipelineDeps(dir, { verifyCommands, log });
    // The self-review coder makes no code changes; forceVerifyOnSelfReview must still execute the new verify command.
    const res = await runPipeline({
      cwd: dir,
      config,
      mode: 'resume',
      resume: true,
      force: false,
      deps: second.deps,
    });
    assert.equal(res.state.status, 'completed');
    assert.equal(res.state.steeringCount, 1);
    assert.equal(res.state.replanCount, 0);
    assert.ok(!log.some((c) => c.runner === 'opencode' && c.title === 'Super-Orch implement'), 'implement must not be rerun');
    assert.ok(log.some((c) => c.runner === 'opencode' && c.title === 'Super-Orch self-review (fresh)'), 'self_review must rerun');
    assert.ok(
      verifyCommands.some((cmds) => cmds.includes(newVerify)),
      `new verify command must actually run; got ${JSON.stringify(verifyCommands)}`,
    );
    assert.ok(!res.state.activeSteering?.forceVerifyOnSelfReview);
  } finally {
    safeRemoveDir(dir);
  }
});

test('pipeline btw: delta submitted during audit_1 is merged with review findings and reruns full loop', async () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir, {});
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: false }), 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), 'none\n', 'utf8');
    const config = resolveConfig(dir, { maxRefineRounds: 0 });
    const verifyCommands = [];
    const log = [];
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let auditCalls = 0;
    let submittedId = null;
    const deps = {
      git,
      orca,
      logger,
      verify: async (cwd, commands) => {
        verifyCommands.push([...commands]);
        return { ok: true, skipped: false, results: [] };
      },
      opencode: async (opts) => {
        log.push({ runner: 'opencode', title: opts.title, prompt: opts.prompt });
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const mul = (a, b) => a * b;\n', 'utf8');
          return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 60 } };
        }
        if (opts.title === 'Super-Orch incremental implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const sub = (a, b) => a - b;\n', 'utf8');
          return { sessionId: 'ses_impl2', text: 'delta implemented', durationSec: 1, usage: { total_tokens: 70 } };
        }
        if (opts.title === 'Super-Orch self-review (fresh)') {
          return { sessionId: `ses_self_${log.length}`, text: 'looks clean', durationSec: 1, usage: { total_tokens: 30 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# 开发报告\n', 'utf8');
          return { sessionId: `ses_rep_${log.length}`, text: 'report written', durationSec: 1, usage: { total_tokens: 20 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        log.push({ runner: 'agy', schemaName: opts.schemaName, prompt: opts.prompt });
        if (opts.schemaName === 'audit-1-verdict') {
          auditCalls += 1;
          if (auditCalls === 1) {
            fs.writeFileSync(
              path.join(dir, '.ai', 'review-1.md'),
              '# Audit 1\n\n## Blocking Issues\n- **B1** [blocking] `app.js:1` missing negative handling\n\n## Recommended Improvements\n- **R1** [recommended] `app.js:1` add doc comment\n',
              'utf8',
            );
            const bundle = writeBundle(dir, {
              manifest: {
                summary: 'delta arrives during audit',
                changeType: 'delta_implement',
                files: { plan: 'plan.md' },
              },
              'plan.md': makePlanText({ live: false, lockedExtra: '2. Add subtract helper from audit-time delta.' }),
              'delta.md': 'Add subtract helper and fix valid audit findings.',
            });
            const submitted = submitBtwBundle(dir, bundle);
            assert.equal(submitted.ok, true, JSON.stringify(submitted));
            submittedId = submitted.id;
            return {
              text: 'issues',
              structuredOutput: {
                verdict: 'RE_REVIEW',
                blocking_count: 1,
                action_items_count: 2,
                needs_human: false,
                summary: 'Need fixes',
                key_issues: ['B1 app.js:1'],
              },
              conversationId: 'conv_a1',
              durationSec: 1,
              usage: { total_tokens: 100 },
            };
          }
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nAll good.\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 0,
              needs_human: false,
              summary: 'Clean after delta',
              key_issues: [],
            },
            conversationId: 'conv_a2',
            durationSec: 1,
            usage: { total_tokens: 80 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    };
    const res = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    assert.equal(res.state.status, 'completed');
    assert.equal(auditCalls, 2);
    assert.equal(res.state.replanCount, 0);
    assert.equal(res.state.steeringCount, 1);
    assert.ok(submittedId);
    const mergedReviewPath = `.ai/btw/processed/${submittedId}/merged-review.md`;
    assert.ok(fs.existsSync(path.join(dir, mergedReviewPath)));
    assert.match(fs.readFileSync(path.join(dir, mergedReviewPath), 'utf8'), /B1/);
    const implCall = log.find((c) => c.runner === 'opencode' && c.title === 'Super-Orch incremental implement');
    assert.ok(implCall);
    assert.match(implCall.prompt, /merged-review\.md/);
    assert.match(implCall.prompt, /B\*/);
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('export const sub'));
    assert.ok(!res.state.completedSteps.includes('fix_1') || res.state.steps.fix_1?.skipped);
  } finally {
    safeRemoveDir(dir);
  }
});

test('pipeline btw: delta_implement with needRefine=true runs one read-only btw_refine round before incremental implement', async () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir, {});
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: false }), 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), 'none\n', 'utf8');
    const config = resolveConfig(dir, { maxRefineRounds: 0 });
    const verifyCommands = [];
    const log = [];
    await runPipeline({
      cwd: dir,
      config,
      mode: 'from-plan',
      deps: makePipelineDeps(dir, { verifyCommands, log }).deps,
    });
    log.length = 0;

    const bundle = writeBundle(dir, {
      manifest: {
        summary: 'larger module delta needs refine',
        changeType: 'delta_implement',
        needRefine: true,
        files: { plan: 'plan.md' },
      },
      'plan.md': makePlanText({ live: false, lockedExtra: '2. Add a new subtract module.' }),
      'delta.md': 'Design and add subtract module.',
    });
    const submitted = submitBtwBundle(dir, bundle);
    assert.equal(submitted.ok, true, JSON.stringify(submitted));

    const second = makePipelineDeps(dir, { verifyCommands, log });
    const res = await runPipeline({
      cwd: dir,
      config,
      mode: 'resume',
      resume: true,
      force: false,
      deps: second.deps,
    });
    assert.equal(res.state.status, 'completed');
    assert.equal(res.state.steeringCount, 1);
    assert.equal(res.state.replanCount, 0);
    assert.equal(res.state.deltaCycle, 1);
    assert.ok(res.state.completedSteps.includes('btw_refine'));
    assert.ok(res.state.steps.btw_refine);
    assert.equal(res.state.steps.btw_refine.skipped, true);
    assert.equal(res.state.steps.btw_refine.reason, 'no_questions_early_lock');
    assert.ok(log.some((c) => c.runner === 'opencode' && c.title === 'Super-Orch btw_refine (read-only)'));
    // no_questions + ready plan must early-lock without an unnecessary Neo refine-answer call.
    assert.ok(!log.some((c) => c.runner === 'agy' && c.schemaName === 'btw-refine-answer'));
    assert.ok(log.some((c) => c.runner === 'opencode' && c.title === 'Super-Orch incremental implement'));
  } finally {
    safeRemoveDir(dir);
  }
});

test('pipeline btw: btw_refine_answer allows custom non-.ai cases update without source guard', async () => {
  const dir = makeTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs', 'e2e'), { recursive: true });
    const customPlan = makePlanText({ live: true }).replace(
      '- **Test Cases File**: .ai/live-verify-cases.md',
      '- **Test Cases File**: docs/e2e/cases.md',
    );
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), customPlan, 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), 'none\n', 'utf8');
    const customCasesPath = path.join(dir, 'docs', 'e2e', 'cases.md');
    fs.writeFileSync(customCasesPath, makeCasesText(), 'utf8');
    const updatedCases = makeCasesText({
      cases: [
        '- **E2E-1**: Verify updated custom cases flow renders',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open custom cases page and submit local data',
        '  - Assert: updated state is visible',
      ],
    });
    const config = resolveConfig(dir, { maxRefineRounds: 0, liveVerify: false });
    const git = createGitGuard();
    seedState(dir, {
      status: 'running',
      mode: 'from-plan',
      baseCommit: git.getHeadCommit(dir),
      startedDirty: false,
      completedSteps: ['prd', 'prd_gate', 'plan'],
      refineLocked: true,
      prdEnabled: false,
      steeringCount: 1,
      activeSteering: {
        seq: 1,
        id: 'delta-custom',
        requestedChangeType: 'delta_implement',
        changeType: 'delta_implement',
        action: 'delta_implement',
        summary: 'need refine with custom cases',
        needRefine: true,
        deltaFile: '.ai/btw-delta-1.md',
        steeringBaseCp: null,
        incrementalImplement: false,
      },
      currentStep: 'btw_refine',
    });
    fs.writeFileSync(path.join(dir, '.ai', 'btw-delta-1.md'), '# Delta\n\nUpdate helper.\n', 'utf8');
    const log = [];
    let updatedPlanText = null;
    const deps = makePipelineDeps(dir, {
      log,
      btwRefineAsk:
        '{"no_questions": false, "question_count": 1, "blocking_count": 1, "questions": [{"id": "Q1", "title": "Should custom cases file remain docs/e2e/cases.md?", "blocking": true}]}',
      btwRefineAnswer: async () => {
        const planFile = path.join(dir, '.ai', 'plan.md');
        const beforePlan = fs.readFileSync(planFile, 'utf8');
        updatedPlanText = beforePlan
          .replace(
            '- Q1 [OPEN] (blocking): Should custom cases file remain docs/e2e/cases.md?',
            '- Q1 [RESOLVED] Should custom cases file remain docs/e2e/cases.md?\n  - Resolution: Keep docs/e2e/cases.md as the single source of truth.',
          )
          .replace(
            '1. Update app.js with clean helper implementation and tests.',
            '1. Update app.js with clean helper implementation and tests.\n2. Apply Neo refine-answer Q&A resolution to the locked plan.',
          );
        fs.writeFileSync(planFile, updatedPlanText, 'utf8');
        fs.writeFileSync(customCasesPath, updatedCases, 'utf8');
        return {
          text: 'answer',
          structuredOutput: {
            locked: true,
            open_count: 0,
            needs_human: false,
            summary: 'updated custom cases file and plan resolution',
          },
          conversationId: 'conv_custom_cases',
          durationSec: 1,
          usage: { total_tokens: 10 },
        };
      },
    }).deps;
    const res = await runPipeline({
      cwd: dir,
      config,
      mode: 'resume',
      resume: true,
      force: false,
      deps,
    });
    assert.equal(res.state.status, 'completed');
    assert.equal(fs.readFileSync(customCasesPath, 'utf8'), updatedCases);
    assert.ok(updatedPlanText);
    assert.match(updatedPlanText, /Q1 \[RESOLVED\]/);
    assert.match(updatedPlanText, /Apply Neo refine-answer Q&A resolution to the locked plan\./);
    const persistedPlan = fs.readFileSync(path.join(dir, '.ai', 'plan.md'), 'utf8');
    assert.equal(persistedPlan, updatedPlanText, 'Neo plan edits must persist after btw_refine_answer');
    assert.equal(res.state.reviewMetrics.sourceGuardTriggered, 0);
    assert.equal(res.state.reviewMetrics.protectedAiRestoredCount, 0);
    assert.ok(log.some((c) => c.runner === 'agy' && c.schemaName === 'btw-refine-answer'));
    assert.ok(res.state.completedSteps.includes('btw_refine'));
    assert.notEqual(res.state.steps.btw_refine?.skipped, true);
  } finally {
    safeRemoveDir(dir);
  }
});

test('pipeline btw: phase-2 ROLLBACK_AND_REPLAN preserves published PRD and formal report', async () => {
  const dir = makeTempGitRepo();
  try {
    seedRepoWithLivePlan(dir, {});
    fs.writeFileSync(path.join(dir, '.ai', 'plan.md'), makePlanText({ live: false }), 'utf8');
    fs.writeFileSync(path.join(dir, '.ai', 'prd.md'), makePrdText(), 'utf8');
    const config = resolveConfig(dir, { maxRefineRounds: 0 });
    const first = await runPipeline({
      cwd: dir,
      config,
      mode: 'from-plan',
      deps: makePipelineDeps(dir).deps,
    });
    assert.equal(first.state.status, 'completed');
    const originalPrdPath = first.state.publishedPrd.fullPath;
    const originalReportRel = first.state.formalReportPath;
    const originalReportPath = path.join(dir, originalReportRel);
    assert.ok(originalPrdPath && fs.existsSync(originalPrdPath));
    assert.ok(originalReportRel && fs.existsSync(originalReportPath));

    const bundle = writeBundle(dir, {
      manifest: {
        summary: 'phase 2 needing replan',
        changeType: 'delta_implement',
        files: { plan: 'plan.md', prd: 'prd.md' },
      },
      'plan.md': makePlanText({ live: false, lockedExtra: '2. Add subtract helper via replan.' }),
      'prd.md': makePrdText('- 2026-12-23: 增量二期通过 replan 添加 subtract。'),
      'delta.md': 'Add subtract helper; replan if current approach conflicts.',
    });
    const submitted = submitBtwBundle(dir, bundle);
    assert.equal(submitted.ok, true, JSON.stringify(submitted));

    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dir, { silent: true });
    let replanCalls = 0;
    const deps = {
      git,
      orca,
      logger,
      verify: async () => ({ ok: true, skipped: false, results: [] }),
      opencode: async (opts) => {
        if (opts.title === 'Super-Orch incremental implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const partialBad = true;\n', 'utf8');
          fs.writeFileSync(path.join(dir, '.ai', 'blocker.md'), '# Blocker\nNeed replan\n', 'utf8');
          return { sessionId: 'ses_delta', text: 'NEED_REPLAN', durationSec: 1, usage: { total_tokens: 50 } };
        }
        if (opts.title.startsWith('Super-Orch replan-resume #1')) {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const sub = (a, b) => a - b;\n', 'utf8');
          return { sessionId: 'ses_delta2', text: 'implemented after replan', durationSec: 1, usage: { total_tokens: 60 } };
        }
        if (opts.title === 'Super-Orch self-review (fresh)') {
          return { sessionId: 'ses_self2', text: 'clean', durationSec: 1, usage: { total_tokens: 20 } };
        }
        if (opts.title === 'Super-Orch sync-prd') {
          return { sessionId: 'ses_sync2', text: 'synced', durationSec: 1, usage: { total_tokens: 20 } };
        }
        if (opts.title === 'Super-Orch report') {
          fs.writeFileSync(path.join(dir, '.ai', 'report.md'), '# 开发报告\n\nphase 2\n', 'utf8');
          return { sessionId: 'ses_rep2', text: 'report', durationSec: 1, usage: { total_tokens: 20 } };
        }
        throw new Error(`Unexpected opencode call: ${opts.title}`);
      },
      agy: async (opts) => {
        if (opts.schemaName === 'replan-decision-1') {
          replanCalls += 1;
          return {
            text: 'rollback',
            structuredOutput: {
              decision: 'ROLLBACK_AND_REPLAN',
              root_cause: 'delta approach needs rollback',
              scope_changed: false,
              handoff_note: 'Implement subtract helper instead',
            },
            durationSec: 1,
            usage: { total_tokens: 30 },
          };
        }
        if (opts.schemaName === 'audit-1-verdict') {
          fs.writeFileSync(path.join(dir, '.ai', 'review-1.md'), '# Audit 1\n\nAll good.\n', 'utf8');
          return {
            text: 'ok',
            structuredOutput: {
              verdict: 'APPROVE',
              blocking_count: 0,
              action_items_count: 0,
              needs_human: false,
              summary: 'Clean',
              key_issues: [],
            },
            conversationId: 'conv_a1_phase2',
            durationSec: 1,
            usage: { total_tokens: 40 },
          };
        }
        throw new Error(`Unexpected agy call: ${opts.schemaName}`);
      },
    };
    const res = await runPipeline({
      cwd: dir,
      config,
      mode: 'resume',
      resume: true,
      force: false,
      deps,
    });
    assert.equal(res.state.status, 'completed');
    assert.equal(replanCalls, 1);
    assert.equal(res.state.replanCount, 1);
    assert.equal(fs.existsSync(originalPrdPath), true, 'published PRD must survive phase-2 rollback');
    assert.equal(fs.existsSync(originalReportPath), true, 'formal report must survive phase-2 rollback');
    assert.equal(res.state.publishedPrd.fullPath, originalPrdPath);
    assert.equal(res.state.formalReportPath, originalReportRel);
    const appText = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    assert.ok(!appText.includes('partialBad'), 'partial phase-2 code should be rolled back');
    assert.ok(appText.includes('export const sub'));
    const reportFiles = fs.readdirSync(path.join(dir, 'docs', 'dev-reports'));
    const prdFiles = fs.readdirSync(path.join(dir, 'docs', 'prd'));
    assert.equal(reportFiles.length, 1);
    assert.equal(prdFiles.length, 1);
    assert.ok(!reportFiles.some((f) => /-2\.md$/.test(f)));
    assert.ok(!prdFiles.some((f) => /-2\.md$/.test(f)));
  } finally {
    safeRemoveDir(dir);
  }
});
