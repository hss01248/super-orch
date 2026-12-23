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

import { getRuntimePath } from '../src/paths.mjs';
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
        fs.writeFileSync(getRuntimePath(dir, 'prd.md'), makePrdDoc(), 'utf8');
        return { text: 'prd', structuredOutput: null, conversationId: 'c_prd', durationSec: 1, usage: { total_tokens: 10 } };
      }
      if (/confirmed product documentation/i.test(opts.prompt)) {
        fs.writeFileSync(getRuntimePath(dir, 'plan.md'), makePrdPipelinePlan(), 'utf8');
        return { text: 'plan', structuredOutput: null, conversationId: 'c_plan', durationSec: 1, usage: { total_tokens: 10 } };
      }
      if (/Read `(?:\.super-orch\/runtime|\.ai)\/task\.md`/.test(opts.prompt)) {
        fs.writeFileSync(getRuntimePath(dir, 'plan.md'), makePrdPipelinePlan(), 'utf8');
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
  assert.equal(DEFAULT_PRD_FILE, '.super-orch/runtime/prd.md');
  assert.equal(DEFAULT_PRD_INITIAL_FILE, '.super-orch/runtime/prd-initial.md');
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
    assert.equal(fs.readFileSync(path.join(dir, '.super-orch', 'runtime', 'prd.md'), 'utf8'), validText);
    assert.equal(fs.readFileSync(path.join(dir, '.super-orch', 'runtime', 'prd-initial.md'), 'utf8'), validText);
    fs.writeFileSync(path.join(dir, '.super-orch', 'runtime', 'prd.md'), `${validText}\n<!-- edited -->\n`, 'utf8');
    assert.equal(snapshotInitialPrdIfMissing(dir), false, 'existing prd-initial.md must not be overwritten');
    assert.equal(fs.readFileSync(path.join(dir, '.super-orch', 'runtime', 'prd-initial.md'), 'utf8'), validText);

    const fixedNow = new Date(2026, 11, 23, 10, 0, 0);
    const published = publishFormalPrd(dir, {
      prdDir: 'docs/prd',
      slug: 'My Feature',
      prdPath: '.super-orch/runtime/prd.md',
      now: fixedNow,
    });
    assert.equal(published.inPlace, false);
    assert.equal(published.displayPath, 'docs/prd/2026-12-23-my-feature.md');
    assert.ok(fs.existsSync(published.fullPath));

    const firstPublishedText = fs.readFileSync(published.fullPath, 'utf8');
    fs.writeFileSync(path.join(dir, '.super-orch', 'runtime', 'prd.md'), `${validText}\n<!-- second publish -->\n`, 'utf8');
    const secondPublished = publishFormalPrd(dir, {
      prdDir: 'docs/prd',
      slug: 'My Feature',
      prdPath: '.super-orch/runtime/prd.md',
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
      prdPath: '.super-orch/runtime/prd.md',
      sourcePath: 'docs/prd/existing.md',
      sourceInsidePrdDir: true,
      now: fixedNow,
    });
    assert.equal(inPlace.inPlace, true);
    assert.equal(inPlace.displayPath, 'docs/prd/existing.md');
    assert.equal(fs.readFileSync(inside, 'utf8'), fs.readFileSync(path.join(dir, '.super-orch', 'runtime', 'prd.md'), 'utf8'));

    const traversal = publishFormalPrd(dir, {
      prdDir: 'docs/prd',
      slug: 'safe-fallback',
      prdPath: '.super-orch/runtime/prd.md',
      sourcePath: '../escape.md',
      sourceInsidePrdDir: true,
      now: fixedNow,
    });
    assert.equal(traversal.inPlace, false);
    assert.equal(traversal.displayPath, 'docs/prd/2026-12-23-safe-fallback.md');
    assert.equal(fs.existsSync(path.join(dir, '..', 'escape.md')), false);

    fs.writeFileSync(path.join(dir, '.super-orch', 'runtime', 'prd.md'), makePrdDoc({ secret: true }), 'utf8');
    assert.equal(
      publishFormalPrd(dir, {
        prdDir: 'docs/prd',
        slug: 'secret-blocked',
        prdPath: '.super-orch/runtime/prd.md',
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
        prdPath: '.super-orch/runtime/prd.md',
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
    const prdPath = path.join(dir, '.super-orch', 'runtime', 'prd.md');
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
    fs.writeFileSync(path.join(dir, '.super-orch', 'runtime', 'state.json'), JSON.stringify(statusState), 'utf8');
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
  fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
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
    assert.match(paused.prdGateNeedsHuman.reason, /(?:\.super-orch\/runtime|\.ai)\/prd\.md/);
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
    assert.equal(planPromptCall.prompt.includes('`.super-orch/runtime/prd.md`'), true);

    const finalPrd = fs.readFileSync(path.join(dir, '.ai', 'prd.md'), 'utf8');
    assert.ok(finalPrd.includes('人工确认补充'));
    assert.ok(finalPrd.includes('终版反漂移校准，验收标准与最终交付对齐'));
    assert.equal(fs.readFileSync(path.join(dir, '.ai', 'prd-initial.md'), 'utf8'), initialPrd);
    assert.equal(fs.existsSync(path.join(dir, '.ai', 'prd-sync.diff')), false);
    const syncPromptCall = harness.opencodeCalls.find((c) => c.title === 'Super-Orch sync-prd');
    assert.ok(syncPromptCall.prompt.includes('.super-orch/runtime/prd-sync.diff'));
    assert.ok(syncPromptCall.prompt.includes('.super-orch/runtime/prd.md'));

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
  fs.mkdirSync(path.join(dir1, '.ai'), { recursive: true });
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
          const current = fs.readFileSync(path.join(dir2, '.super-orch', 'runtime', 'prd.md'), 'utf8');
          fs.writeFileSync(
            path.join(dir2, '.super-orch', 'runtime', 'prd.md'),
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
    assert.match(refineAskPrompt, /\.super-orch\/runtime\/prd\.md/);
    assert.match(refineAskPrompt, /READ-ONLY/);
    const selfReviewPrompt = h1.opencodeCalls.find((c) => c.title.startsWith('Super-Orch self-review')).prompt;
    assert.match(selfReviewPrompt, /Requirement compliance audit/);
    assert.match(selfReviewPrompt, /\.super-orch\/runtime\/prd\.md/);
    const auditPrompt = h1.agyCalls.find((c) => c.schemaName === 'audit-1-verdict').prompt;
    assert.match(auditPrompt, /Requirement compliance audit/);
    assert.match(auditPrompt, /\.super-orch\/runtime\/prd\.md/);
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
      /outside (?:\.super-orch\/runtime|\.ai)\/ during refine-answer/,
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
      /outside (?:\.super-orch\/runtime|\.ai)\/ during PRD generation/,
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
        /--from-prd requires a non-empty enabled (?:\.super-orch\/runtime|\.ai)\/prd\.md/.test(err.message) &&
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


