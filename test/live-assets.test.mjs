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

import {
  liveFence,
  liveResult,
  makeApproveAgyResult,
  makeLiveDeps,
  makeLivePlan,
  makeLiveReply,
  makeNewCasesFile,
  makeNewLivePlan,
  writeLiveReport,
} from './helpers/live-helpers.mjs';

test('live-assets: --init-live scaffolds idempotent .live-tests skeleton, git exclude, and --status fields', () => {
  const dir = makeTempGitRepo();
  try {
    const cli = path.resolve('bin/super-orch.mjs');
    const out1 = execFileSync(process.execPath, [cli, '--init-live'], { cwd: dir, encoding: 'utf8' });
    assert.match(out1, /Live tests scaffold ready/);
    for (const rel of [
      '.super-orch/live-tests/.gitignore',
      '.super-orch/live-tests/config.json',
      '.super-orch/live-tests/accounts.json',
      '.super-orch/live-tests/profiles.example.env',
      '.super-orch/live-tests/fixtures/manifest.json',
      '.super-orch/live-tests/fixtures/reference/.gitkeep',
      '.super-orch/live-tests/fixtures/generated/.gitkeep',
      '.super-orch/live-tests/suites/smoke.md',
      '.super-orch/live-tests/suites/core-flows.md',
      '.super-orch/live-tests/suites/branches/.gitkeep',
      '.super-orch/live-tests/suites/regressions/.gitkeep',
      '.super-orch/live-tests/local/.gitkeep',
    ]) {
      assert.equal(fs.existsSync(path.join(dir, rel)), true, `${rel} should exist`);
    }
    assert.match(fs.readFileSync(path.join(dir, '.super-orch/live-tests', '.gitignore'), 'utf8'), /^local\/$/m);
    assert.match(fs.readFileSync(path.join(dir, '.super-orch/live-tests', '.gitignore'), 'utf8'), /\*\.local\.env/);
    const configJson = JSON.parse(fs.readFileSync(path.join(dir, '.super-orch/live-tests', 'config.json'), 'utf8'));
    assert.equal(configJson.fixtureMaxBytes, 1048576);
    const accountsJson = JSON.parse(fs.readFileSync(path.join(dir, '.super-orch/live-tests', 'accounts.json'), 'utf8'));
    assert.ok(accountsJson.accounts.some((a) => a.id === 'readonly-user' && a.dataMode === 'readonly'));
    const excludePath = path.join(dir, '.git', 'info', 'exclude');
    const exclude1 = fs.readFileSync(excludePath, 'utf8');
    assert.match(exclude1, /^\.super-orch\/runtime\/$/m);
    assert.match(exclude1, /^\.super-orch\/live-tests\/local\/$/m);

    fs.writeFileSync(path.join(dir, '.super-orch/live-tests', 'config.json'), '# CUSTOM CONFIG MARKER\n', 'utf8');
    const out2 = execFileSync(process.execPath, [cli, '--init-live'], { cwd: dir, encoding: 'utf8' });
    assert.match(out2, /Kept existing/);
    assert.equal(fs.readFileSync(path.join(dir, '.super-orch/live-tests', 'config.json'), 'utf8'), '# CUSTOM CONFIG MARKER\n');
    const exclude2 = fs.readFileSync(excludePath, 'utf8');
    assert.equal((exclude2.match(/^\.super-orch\/live-tests\/local\/$/gm) || []).length, 1, 'exclude entries must be idempotent');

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
    fs.mkdirSync(path.join(dir, '.super-orch', 'runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.super-orch', 'runtime', 'state.json'),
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
          pathsFile: '.super-orch/live-tests/local/paths.local.json',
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
    assert.equal(statusJson.liveTestsDir, '.super-orch/live-tests');
    assert.equal(statusJson.liveAutoPromote, true);
    assert.equal(statusJson.livePromoteSummary.promotedCases.length, 1);
    assert.deepEqual(statusJson.inputGateNeedsHuman.missingAssetRoots, ['external_assets']);
    assert.deepEqual(statusJson.inputGateNeedsHuman.missingFixtures, ['login-sample']);
    assert.equal(statusJson.inputGateNeedsHuman.pathsFile, '.super-orch/live-tests/local/paths.local.json');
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
    assert.equal(defaults.liveTestsDir, '.super-orch/live-tests');
    assert.equal(defaults.liveAutoInit, 'on-live');
    assert.equal(defaults.liveAutoPromote, true);
    assert.deepEqual(defaults.liveAssetRoots, {});
    assert.equal(defaults.liveFixtureMaxBytes, 1024 * 1024);
    const savedDefaults = pickSavedConfig(defaults);
    assert.equal(savedDefaults.liveTestsDir, '.super-orch/live-tests');
    assert.equal(savedDefaults.liveAutoInit, 'on-live');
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
        '- **E2E-12**: Core flow smoke',
        '  - Surface: web',
        '  - Driver: orca-browser',
        '  - Steps: open core page',
        '  - Assert: core ready',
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

    // Final auto-commit includes promoted assets on the current worktree branch (local only).
    assert.ok(state.finalCommit);
    const committed = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ok(committed.includes('.live-tests/suites/core-flows.md'));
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
    const staging = path.join(dir, '.super-orch', 'runtime', 'live-fixtures-staging');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'candidate.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(localDir, 'fixtures'), { recursive: true });
    const localBig = path.join(localDir, 'fixtures', 'big.bin');
    fs.writeFileSync(localBig, Buffer.from('large local private'), 'utf8');
    fs.writeFileSync(path.join(dir, '.super-orch', 'runtime', 'live-inputs.local.env'), 'SECRET=never-archive\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.super-orch', 'runtime', 'profiles.local.env'), 'SECRET2=never-archive-2\n', 'utf8');
    cleanStaleRunArtifacts(dir);
    assert.equal(fs.existsSync(staging), false);
    assert.equal(fs.existsSync(localBig), true);
    assert.equal(fs.existsSync(privateFile), true);
    assert.equal(fs.existsSync(path.join(dir, '.super-orch', 'runtime', 'live-inputs.local.env')), true);
    const archived = archiveRunArtifacts(dir, {
      slug: 'local-guard',
      now: new Date(2026, 11, 23, 10, 0, 0),
      liveCasesFile: '.super-orch/runtime/profiles.local.env',
    });
    assert.ok(!archived.copied.includes('live-inputs.local.env'));
    assert.ok(!archived.copied.includes('profiles.local.env'));
    assert.ok(!JSON.stringify(archived).includes('.live-tests/local'));
    assert.equal(
      fs.existsSync(path.join(dir, archived.relativeArchiveDir, '.live-tests', 'local', 'private.json')),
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

