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

test('config/live cases: liveCasesFile defaults/explicit snapshot and liveHumanWaitTimeoutMs validation', () => {
  const dir = makeTempGitRepo();
  try {
    const defaults = resolveConfig(dir);
    assert.equal(defaults.liveCasesFile, '.super-orch/runtime/live-verify-cases.md');
    assert.equal(defaults.liveCasesFileExplicit, false);
    assert.equal(defaults.liveHumanWaitTimeoutMs, 600_000);
    const savedDefault = pickSavedConfig(defaults);
    assert.equal(savedDefault.liveCasesFile, '.super-orch/runtime/live-verify-cases.md');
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
    assert.equal(loadLiveInputsEnv(path.join(dir, '.super-orch', 'runtime', 'live-inputs.local.env')).USER_CUSTOM_NOTE, 'keep-me');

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
    const logText = fs.readFileSync(path.join(dir, '.super-orch', 'runtime', 'run.log'), 'utf8');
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
    const scaffoldPlan = fs.readFileSync(path.join(dir2, '.super-orch', 'runtime', 'plan.md'), 'utf8');
    assert.match(scaffoldPlan, /## Live Verification Plan/);
    assert.match(scaffoldPlan, /Test Cases File/);
    const scaffoldCases = fs.readFileSync(path.join(dir2, '.super-orch', 'runtime', 'live-verify-cases.md'), 'utf8');
    assert.match(scaffoldCases, /## Required Human Inputs/);
    assert.match(scaffoldCases, /## Test Cases/);
    assert.match(scaffoldCases, /Surface: web/);
    assert.match(LIVE_CASES_TEMPLATE, /ACK_/);

    fs.writeFileSync(path.join(dir2, '.super-orch', 'runtime', 'plan.md'), '# CUSTOM PLAN MARKER\n', 'utf8');
    fs.writeFileSync(path.join(dir2, '.super-orch', 'runtime', 'live-verify-cases.md'), '# CUSTOM CASES MARKER\n', 'utf8');
    execFileSync(process.execPath, [cli, '--init-plan'], { cwd: dir2, encoding: 'utf8' });
    assert.equal(fs.readFileSync(path.join(dir2, '.super-orch', 'runtime', 'plan.md'), 'utf8'), '# CUSTOM PLAN MARKER\n');
    assert.equal(fs.readFileSync(path.join(dir2, '.super-orch', 'runtime', 'live-verify-cases.md'), 'utf8'), '# CUSTOM CASES MARKER\n');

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
        fs.mkdirSync(path.join(dir1, '.super-orch', 'runtime'), { recursive: true });
        fs.writeFileSync(
          path.join(dir1, '.super-orch', 'runtime', 'plan.md'),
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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during report generation/,
    );
    const state = loadState(dir);
    assert.equal(state.reviewMetrics.sourceGuardTriggered, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

