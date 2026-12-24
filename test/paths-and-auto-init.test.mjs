import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_LIVE_CASES_FILE,
  DEFAULT_LIVE_TESTS_DIR,
  DEFAULT_PRD_FILE,
  DEFAULT_RUNTIME_DIR,
  getGitInfoExcludeEntries,
  getRuntimeDirRel,
  getRuntimePath,
  resolveDefaultLiveTestsDirRel,
  resolveRuntimeDirInfo,
} from '../src/paths.mjs';
import { resolveConfig, pickSavedConfig, mergeResumeConfig } from '../src/config.mjs';
import { initLiveTestsScaffold, validateLiveTestsDir } from '../src/live-assets.mjs';
import { createLogger, ensureGitInfoExclude, loadState } from '../src/state.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { makeFakeOrca, makeTempGitRepo } from './helpers/core-helpers.mjs';
import { makeApproveAgyResult, makeLiveDeps, makeLivePlan, makeLiveReply, liveResult, writeLiveReport } from './helpers/live-helpers.mjs';

test('paths: unified .super-orch layout defaults and legacy .ai / .live-tests backward compatibility', () => {
  const fresh = makeTempGitRepo();
  const legacy = makeTempGitRepo();
  const both = makeTempGitRepo();
  try {
    assert.equal(DEFAULT_RUNTIME_DIR, '.super-orch/runtime');
    assert.equal(DEFAULT_LIVE_TESTS_DIR, '.super-orch/live-tests');
    assert.equal(DEFAULT_LIVE_CASES_FILE, '.super-orch/runtime/live-verify-cases.md');
    assert.equal(DEFAULT_PRD_FILE, '.super-orch/runtime/prd.md');

    // Fresh workspace selects unified layout.
    const freshRt = resolveRuntimeDirInfo(fresh);
    assert.equal(freshRt.relPath, '.super-orch/runtime');
    assert.equal(freshRt.legacy, false);
    assert.equal(resolveDefaultLiveTestsDirRel(fresh), '.super-orch/live-tests');
    assert.deepEqual(getGitInfoExcludeEntries(fresh), [
      '.super-orch/runtime/',
      '.super-orch/live-tests/local/',
      '.super-orch/deploy/local/',
    ]);

    // Legacy workspace with .ai/ and .live-tests/ stays compatible without moving user files.
    fs.mkdirSync(path.join(legacy, '.ai'), { recursive: true });
    fs.mkdirSync(path.join(legacy, '.live-tests'), { recursive: true });
    const legacyRt = resolveRuntimeDirInfo(legacy);
    assert.equal(legacyRt.relPath, '.ai');
    assert.equal(legacyRt.legacy, true);
    assert.equal(resolveDefaultLiveTestsDirRel(legacy), '.live-tests');
    assert.deepEqual(getGitInfoExcludeEntries(legacy), [
      '.ai/',
      '.live-tests/local/',
      '.super-orch/deploy/local/',
    ]);
    ensureGitInfoExclude(legacy, { liveTestsDir: '.live-tests' });
    const legacyExclude = fs.readFileSync(path.join(legacy, '.git', 'info', 'exclude'), 'utf8');
    assert.match(legacyExclude, /^\.ai\/$/m);
    assert.match(legacyExclude, /^\.live-tests\/local\/$/m);

    // When both exist, unified .super-orch layout wins.
    fs.mkdirSync(path.join(both, '.ai'), { recursive: true });
    fs.mkdirSync(path.join(both, '.live-tests'), { recursive: true });
    fs.mkdirSync(path.join(both, '.super-orch', 'runtime'), { recursive: true });
    fs.mkdirSync(path.join(both, '.super-orch', 'live-tests'), { recursive: true });
    assert.equal(getRuntimeDirRel(both), '.super-orch/runtime');
    assert.equal(resolveDefaultLiveTestsDirRel(both), '.super-orch/live-tests');

    // Reserved path validation allows .super-orch/live-tests and rejects runtime / root collisions.
    assert.equal(validateLiveTestsDir(fresh, '.super-orch/live-tests').valid, true);
    assert.equal(validateLiveTestsDir(fresh, '.super-orch/custom-live').valid, true);
    assert.equal(validateLiveTestsDir(fresh, '.super-orch').valid, false);
    assert.equal(validateLiveTestsDir(fresh, '.super-orch/runtime').valid, false);
    assert.equal(validateLiveTestsDir(fresh, '.super-orch/runtime/nested').valid, false);
    assert.equal(validateLiveTestsDir(fresh, '.ai').valid, false);
    assert.equal(validateLiveTestsDir(fresh, '.git').valid, false);
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
    fs.rmSync(legacy, { recursive: true, force: true });
    fs.rmSync(both, { recursive: true, force: true });
  }
});

test('config: liveAutoInit defaults to on-live, validates modes, and persists across resume', () => {
  const dir = makeTempGitRepo();
  try {
    const defaults = resolveConfig(dir);
    assert.equal(defaults.liveAutoInit, 'on-live');
    assert.equal(resolveConfig(dir, { liveAutoInit: 'on-promote' }).liveAutoInit, 'on-promote');
    assert.equal(resolveConfig(dir, { liveAutoInit: 'never' }).liveAutoInit, 'never');
    assert.equal(resolveConfig(dir, { liveAutoInit: false }).liveAutoInit, 'never');
    assert.equal(resolveConfig(dir, { liveAutoInit: 'unknown' }).liveAutoInit, 'on-live');
    const saved = pickSavedConfig(resolveConfig(dir, { liveAutoInit: 'on-promote' }));
    assert.equal(saved.liveAutoInit, 'on-promote');
    assert.equal(mergeResumeConfig(dir, saved, {}).liveAutoInit, 'on-promote');
    assert.equal(mergeResumeConfig(dir, saved, { liveAutoInit: 'never' }).liveAutoInit, 'never');

    const cli = path.resolve('bin/super-orch.mjs');
    const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.ok(help.includes('--live-auto-init'));
    assert.ok(help.includes('--no-live-auto-init'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline on-live auto-init: scaffolds .super-orch/live-tests on live cross-surface run without blocking empty core-flows, skips on none/never', async () => {
  // 1) Cross-surface Live Verification plan with default liveAutoInit='on-live' auto-creates scaffold and passes input_gate.
  const dirLive = makeTempGitRepo();
  try {
    const rtDir = path.join(dirLive, '.super-orch', 'runtime');
    fs.mkdirSync(rtDir, { recursive: true });
    fs.writeFileSync(
      path.join(rtDir, 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'Cross-surface auto-init test',
        '## Scope & Files',
        '- `app.js`',
        '## Locked Plan',
        '- Update `app.js`',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Live Verification Plan',
        '- **Drivers**: orca-browser',
        '- **Affected Surfaces**: web, android',
        '- **Surface Exemptions**:',
        '  - android: unit test only for auto-init verification',
        '- **Test Cases File**: `.super-orch/runtime/live-verify-cases.md`',
        '- **Target and Preconditions**: target_url: http://127.0.0.1:3000',
        '- **Test Data Scope and Forbidden Actions**: readonly',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(rtDir, 'live-verify-cases.md'),
      [
        '# Live Cases',
        '## Required Human Inputs',
        'none',
        '## Test Cases',
        '- **E2E-1**: Web smoke',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dirLive, { silent: true });
    const { deps } = makeLiveDeps({
      dir: dirLive,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        fs.writeFileSync(
          getRuntimePath(dirLive, 'e2e-report.md'),
          `# E2E Report\n\n\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`,
          'utf8',
        );
        return { sessionId: 'ses_auto_init', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 15 } };
      },
      onAuditPostLive: async () => makeApproveAgyResult(),
    });
    const config = resolveConfig(dirLive, { slug: 'auto-init-live', maxRefineRounds: 0 });
    const { state } = await runPipeline({ cwd: dirLive, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(fs.existsSync(path.join(dirLive, '.super-orch', 'live-tests', 'config.json')), true);
    assert.equal(fs.existsSync(path.join(dirLive, '.super-orch', 'live-tests', 'suites', 'core-flows.md')), true);
    assert.equal(state.liveAutoInitSummary?.trigger, 'on-live');
    assert.equal(state.liveAutoInitSummary?.liveTestsDir, '.super-orch/live-tests');
    const excludeText = fs.readFileSync(path.join(dirLive, '.git', 'info', 'exclude'), 'utf8');
    assert.match(excludeText, /^\.super-orch\/runtime\/$/m);
    assert.match(excludeText, /^\.super-orch\/live-tests\/local\/$/m);
  } finally {
    fs.rmSync(dirLive, { recursive: true, force: true });
  }

  // 2) Live Verification Plan: none must NOT auto-create .super-orch/live-tests.
  const dirNone = makeTempGitRepo();
  try {
    const rtDir = path.join(dirNone, '.super-orch', 'runtime');
    fs.mkdirSync(rtDir, { recursive: true });
    fs.writeFileSync(
      path.join(rtDir, 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'No live verification',
        '## Scope & Files',
        '- `app.js`',
        '## Locked Plan',
        '- Update `app.js`',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Live Verification Plan',
        'none',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dirNone, { silent: true });
    const { deps } = makeLiveDeps({ dir: dirNone, git, orca, logger });
    const config = resolveConfig(dirNone, { slug: 'auto-init-none', maxRefineRounds: 0 });
    const { state } = await runPipeline({ cwd: dirNone, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(fs.existsSync(path.join(dirNone, '.super-orch', 'live-tests')), false);
  } finally {
    fs.rmSync(dirNone, { recursive: true, force: true });
  }

  // 3) liveAutoInit='never' skips scaffold creation even when live verification runs.
  const dirNever = makeTempGitRepo();
  try {
    const rtDir = path.join(dirNever, '.super-orch', 'runtime');
    fs.mkdirSync(rtDir, { recursive: true });
    fs.writeFileSync(
      path.join(rtDir, 'plan.md'),
      [
        '# Plan',
        '## Goal',
        'Never auto-init test',
        '## Scope & Files',
        '- `app.js`',
        '## Locked Plan',
        '- Update `app.js`',
        '## Verify Commands',
        '```sh',
        'node -e "process.exit(0)"',
        '```',
        '## Live Verification Plan',
        '- **Drivers**: orca-browser',
        '- **Affected Surfaces**: web',
        '- **Test Cases File**: `.super-orch/runtime/live-verify-cases.md`',
        '- **Target and Preconditions**: target_url: http://127.0.0.1:3000',
        '- **Test Data Scope and Forbidden Actions**: readonly',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(rtDir, 'live-verify-cases.md'),
      [
        '# Live Cases',
        '## Required Human Inputs',
        'none',
        '## Test Cases',
        '- **E2E-1**: Web smoke',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open page',
        '  - Assert: visible',
      ].join('\n'),
      'utf8',
    );
    const git = createGitGuard();
    const orca = makeFakeOrca();
    const logger = createLogger(dirNever, { silent: true });
    const { deps } = makeLiveDeps({
      dir: dirNever,
      git,
      orca,
      logger,
      onLiveVerify: async () => {
        const obj = liveResult({ passed_cases: ['E2E-1'], drivers_used: ['orca-browser'] });
        fs.writeFileSync(
          getRuntimePath(dirNever, 'e2e-report.md'),
          `# E2E Report\n\n\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`,
          'utf8',
        );
        return { sessionId: 'ses_never', text: makeLiveReply(obj), durationSec: 1, usage: { total_tokens: 15 } };
      },
    });
    const config = resolveConfig(dirNever, { slug: 'auto-init-never', maxRefineRounds: 0, liveAutoInit: 'never' });
    const { state } = await runPipeline({ cwd: dirNever, config, mode: 'from-plan', deps });
    assert.equal(state.status, 'completed');
    assert.equal(fs.existsSync(path.join(dirNever, '.super-orch', 'live-tests')), false);
    assert.equal(state.liveAutoInitSummary || null, null);
  } finally {
    fs.rmSync(dirNever, { recursive: true, force: true });
  }
});
