import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';

// Fallback isolation for direct single-file runs that bypass the preload script.
if (!process.env.SUPER_ORCH_HOME) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-home-test-'));
  process.env.SUPER_ORCH_HOME = dir;
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup on exit
    }
  });
}

import { diffConfigs, mergeResumeConfig, pickSavedConfig, resolveConfig } from '../../src/config.mjs';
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
} from '../../src/live-assets.mjs';
import {
  acquireRunLock,
  createLogger,
  ensureGitInfoExclude,
  formatLocalTime,
  getRunLockPath,
  loadState,
  releaseRunLock,
} from '../../src/state.mjs';
import { extractAgyStreamStats, parseAgyJsonOutput, parseAgyStreamJson } from '../../src/runners/agy.mjs';
import {
  formatOpencodeModel,
  formatTextSnippet,
  formatToolUseSummary,
  parseOpencodeNdjson,
  runOpencode,
} from '../../src/runners/opencode.mjs';
import { createActivityReporter, isReadOnlyShellCommand } from '../../src/activity-reporter.mjs';
import { createGitGuard, extractAddedLineHints, getChangedFiles } from '../../src/git-guard.mjs';
import {
  detectProjectVerifyCommands,
  extractVerifyCommandsFromPlan,
  resolveVerifyCommands,
  runVerifySuite,
} from '../../src/verify.mjs';
import {
  archiveRunArtifacts,
  cleanStaleRunArtifacts,
  deriveTaskSlug,
  publishFormalReport,
  sanitizeSlug,
} from '../../src/archive.mjs';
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
} from '../../src/live-verify.mjs';
import { classifyError, createTypedError, isInvalidSessionError } from '../../src/retry.mjs';
import {
  areOrcaAgentHooksEnabled,
  buildOrcaAgentHookPayload,
  createOrcaClient,
  resolveOrcaHookContext,
  stripStatusPrefix,
} from '../../src/runners/orca.mjs';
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
} from '../../src/pipeline.mjs';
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
} from '../../src/prompts.mjs';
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
} from '../../src/prd.mjs';
import { extractMarkdownSection, inspectVerifyCommandsSection } from '../../src/verify.mjs';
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
} from '../../src/stats.mjs';
import { makeFakeOrca, makeTempGitRepo } from './core-helpers.mjs';

export function makeLivePlan({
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

export function liveFence(obj) {
  return ['```json LIVE_VERIFY_SCHEMA', JSON.stringify(obj), '```'].join('\n');
}

export function liveResult(overrides = {}) {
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

export function writeLiveReport(dir, obj, { topText = '' } = {}) {
  const content = `${topText ? `${topText}\n\n` : ''}# Live Verify Report\n\n${liveFence(obj)}\n`;
  const reportPath = getRuntimePath(dir, 'e2e-report.md');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, content, 'utf8');
  return content;
}

export function makeLiveReply(obj, text = 'Live verification complete.') {
  return `${text}\n\n${liveFence(obj)}`;
}

import { getRuntimePath } from '../../src/paths.mjs';
export function makeLiveDeps({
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
      fs.mkdirSync(path.dirname(getRuntimePath(dir, 'review-1.md')), { recursive: true });
      fs.writeFileSync(getRuntimePath(dir, 'review-1.md'), '# Audit 1\nLGTM\n', 'utf8');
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

export function makeApproveAgyResult(overrides = {}) {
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


export function makeNewCasesFile(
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

export function makeNewLivePlan({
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

