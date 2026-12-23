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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during refine-ask/,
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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during refine-ask/,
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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during refine-answer/,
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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during audit_1/,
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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during replan/,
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
  assert.ok(fix1.includes('Do NOT edit `.super-orch/runtime/review-1.md`, `.super-orch/runtime/review-1.diff`, or `.super-orch/runtime/plan.md`'));

  const fix2 = PROMPTS.coderFixAudit2();
  assert.ok(fix2.includes('fix-2-response.md'));
  assert.ok(fix2.includes('NEED_REPLAN'));

  const selfReview = PROMPTS.coderSelfReviewFresh();
  assert.ok(selfReview.includes('self-review.md'));
  assert.ok(selfReview.includes('Do NOT edit `.super-orch/runtime/plan.md`'));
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
          sawReview1InReplan = opts.prompt.includes('.super-orch/runtime/review-1.md');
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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during report generation/,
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
      /modified repository files outside (?:\.super-orch\/runtime|\.ai)\/ during replan/,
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

