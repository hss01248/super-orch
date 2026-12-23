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
    const reportPath = path.join(dir, '.super-orch', 'runtime', 'e2e-report.md');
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
    assert.match(auditDiff, /\.super-orch\/runtime\/e2e-report\.md/);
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
    assert.match(orca.calls.at(-1).comment, /^🙋 \[E2E失败\] 达修复上限，请查看 \.super-orch\/runtime\/e2e-report\.md/);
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

