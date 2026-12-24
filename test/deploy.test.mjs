import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  mergeResumeConfig,
  resolveConfig,
} from '../src/config.mjs';
import { parseArgs, buildSpawnCommand, printHelp } from '../src/cli/args.mjs';
import { createInitialState, createLogger, loadState, saveState, getRunLockPath } from '../src/state.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import {
  DEPLOY_PLAN_TEMPLATE,
  PLAN_TEMPLATE,
  PROMPTS,
} from '../src/prompts.mjs';
import {
  DEPLOY_SECTION_MARKER,
  buildShellInvocation,
  detectDeploySecretWarnings,
  inspectDeployPlan,
  inspectDeployPlanIndex,
  isProductionOrHighRisk,
  refreshDeployArchiveCopies,
  runCommandSteps,
  runDeployEngine,
  runDeployRollback,
  syncDeploySectionToFiles,
  upsertDeployReportSection,
  validateDeployPlanRelPath,
} from '../src/deploy.mjs';
import { preflightPlan } from '../src/pipeline/plan-preflight.mjs';
import {
  PROTECTED_CODER_AI_FILES,
  getDeployPlanProtectionEntries,
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../src/pipeline/guards.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { runStage2RefineMain } from '../src/pipeline/stages/stage2-refine-main.mjs';
import { runStage2Refine } from '../src/pipeline/stages/stage2-refine.mjs';
import { runStage8Deploy } from '../src/pipeline/stages/stage8-deploy.mjs';
import {
  applyBtwToState,
  drainBtwInbox,
  submitBtwBundle,
  validateBtwBundle,
} from '../src/btw.mjs';
import { makeFakeOrca, makeTempGitRepo } from './helpers/core-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const binPath = path.join(repoRoot, 'bin', 'super-orch.mjs');

function runtimeDir(dir) {
  return path.join(dir, '.super-orch', 'runtime');
}

function ensureRuntime(dir) {
  const rt = runtimeDir(dir);
  fs.mkdirSync(rt, { recursive: true });
  return rt;
}

function writeRuntimePlan(dir, text) {
  ensureRuntime(dir);
  const target = path.join(runtimeDir(dir), 'plan.md');
  fs.writeFileSync(target, text, 'utf8');
  return target;
}

function writeDeployPlan(dir, text, rel = path.join('.super-orch', 'runtime', 'deploy-plan.md')) {
  const target = path.isAbsolute(rel) ? rel : path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, 'utf8');
  return target;
}

function makeDeployPlanText({
  environment = 'staging',
  gate = 'auto',
  requireCleanTree = true,
  branchConstraint = 'none',
  riskLevel = 'low',
  aiDiagnose = false,
  envLines = [],
  deployCommands = ['node -e "console.log(\'deploy-ok\')"'],
  healthCommands = ['node -e "console.log(\'health-ok\')"'],
  aiCheck = null,
  rollbackCommands = ['node -e "console.log(\'rollback-ok\')"'],
  notes = 'Monitor logs after deploy.',
  extraSections = '',
} = {}) {
  const metadata = [
    '# Deploy Plan',
    '',
    `- **Environment**: ${environment}`,
    `- **Gate**: ${gate}`,
    `- **RequireCleanTree**: ${String(Boolean(requireCleanTree))}`,
    `- **BranchConstraint**: ${branchConstraint}`,
    `- **RiskLevel**: ${riskLevel}`,
    `- **AiDiagnose**: ${String(Boolean(aiDiagnose))}`,
    '',
  ];
  const section1 = ['## 1. Targets & Preconditions', ...(envLines.length > 0 ? envLines : ['- target staging mock']), ''];
  const section2 = ['## 2. Release & Data Changes', '- mock release artifact only', ''];
  const section3 = ['## 3. Deploy Commands'];
  for (const cmd of deployCommands) {
    section3.push('```sh', cmd, '```', '');
  }
  if (deployCommands.length === 0) section3.push('');
  const section4 = ['## 4. Health Check / Smoke'];
  for (const cmd of healthCommands) {
    section4.push('```sh', cmd, '```', '');
  }
  if (aiCheck) section4.push(`AI Check: ${aiCheck}`);
  section4.push('');
  const section5 = ['## 5. Rollback Commands'];
  for (const cmd of rollbackCommands) {
    section5.push('```sh', cmd, '```', '');
  }
  if (rollbackCommands.length === 0) section5.push('');
  const section6 = ['## 6. Post-Deploy Notes', notes, ''];
  return [...metadata, ...section1, ...section2, ...section3, ...section4, ...section5, ...section6, extraSections]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

function makePlanText({
  deployEnabled = true,
  deployPlanFile = null,
  deploySection = undefined,
  goal = 'Deploy test goal',
} = {}) {
  const deployBody =
    deploySection !== undefined
      ? deploySection
      : deployEnabled
        ? `- **Enabled**: true${deployPlanFile ? `\n- **Deploy Plan File**: ${deployPlanFile}` : ''}`
        : 'none';
  return [
    '# Super-Orch Task Plan',
    '## Goal',
    goal,
    '## Scope & Files',
    '- Update `app.js` with a clean helper implementation and tests.',
    '## Approach',
    'Deterministic implementation with verification and cleanup.',
    '## Replan Triggers',
    'Stop and escalate if an API signature is incompatible.',
    '## Verify Commands',
    '```sh',
    'node -e "process.exit(0)"',
    '```',
    '## Live Verification Plan',
    'none',
    '## Deploy Plan',
    deployBody,
    '## Open Questions (Q&A)',
    '',
    '## Locked Plan',
    '1. Update app.js with a clean helper implementation and deterministic tests.',
    '',
  ].join('\n');
}

function makeFakePipelineDeps(dir, { opencode, agy, bell } = {}) {
  const git = createGitGuard();
  const orca = makeFakeOrca();
  const logger = createLogger(dir, { silent: true });
  let bellCount = 0;
  logger.bell = () => {
    bellCount += 1;
    if (typeof bell === 'function') bell();
    return true;
  };
  const calls = { opencode: [], agy: [] };
  const defaultOpencode = async (opts) => {
    calls.opencode.push(opts);
    if (opts.title?.startsWith('Super-Orch refine-ask')) {
      return { sessionId: 'ses_refine', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
    }
    if (opts.title === 'Super-Orch implement') {
      return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 10 } };
    }
    if (opts.title?.startsWith('Super-Orch self-review')) {
      return { sessionId: 'ses_self', text: 'clean', durationSec: 1, usage: { total_tokens: 10 } };
    }
    if (opts.title === 'Super-Orch report') {
      const reportPath = path.join(runtimeDir(dir), 'report.md');
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, '# 开发报告\n\n## 1. 背景与目标\nDeploy test\n', 'utf8');
      return { sessionId: 'ses_report', text: 'report written', durationSec: 1, usage: { total_tokens: 10 } };
    }
    return { sessionId: 'ses_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
  };
  const defaultAgy = async (opts) => {
    calls.agy.push(opts);
    if (opts.schemaName && String(opts.schemaName).startsWith('audit-')) {
      fs.writeFileSync(path.join(runtimeDir(dir), 'review-1.md'), '# Audit 1\n\nAll good.\n', 'utf8');
    }
    return {
      text: 'ok',
      structuredOutput: {
        verdict: 'APPROVE',
        blocking_count: 0,
        action_items_count: 0,
        summary: 'clean',
        key_issues: [],
      },
      conversationId: 'conv_audit',
      durationSec: 1,
      usage: { total_tokens: 10 },
    };
  };
  const deps = {
    git,
    orca,
    logger,
    verify: async () => ({ ok: true, skipped: false, results: [] }),
    opencode: opencode || defaultOpencode,
    agy: agy || defaultAgy,
  };
  return { deps, git, orca, logger, calls, getBellCount: () => bellCount };
}

test('deploy: paths, config defaults, CLI args, --no-deploy resume override, and non-TTY/--spawn defaults', () => {
  const dir = makeTempGitRepo();
  try {
    const defaults = resolveConfig(dir);
    assert.equal(defaults.deploy, false);
    assert.equal(defaults.deployGate, 'gated');
    assert.equal(defaults.deployPlanFile, '.super-orch/runtime/deploy-plan.md');
    assert.equal(defaults.deployTimeoutMs, 15 * 60 * 1000);
    assert.equal(defaults.deployRequireCleanTree, true);
    assert.equal(defaults.deployAiDiagnose, false);

    const enabled = resolveConfig(dir, {
      deploy: true,
      deployGate: 'auto',
      deployPlanFile: 'docs/deploy.md',
      deployTimeoutMs: 45000,
      deployAiDiagnose: true,
    });
    assert.equal(enabled.deploy, true);
    assert.equal(enabled.deployGate, 'auto');
    assert.equal(enabled.deployPlanFile, 'docs/deploy.md');
    assert.equal(enabled.deployTimeoutMs, 45000);
    assert.equal(enabled.deployAiDiagnose, true);

    const cliDefault = parseArgs(['--from-plan', '--spawn']);
    assert.equal(cliDefault.deploy, undefined);
    assert.equal(cliDefault.rollback, false);
    assert.equal(buildSpawnCommand(['--from-plan', '--spawn']), 'super-orch --from-plan');

    const cliDeploy = parseArgs(['--from-plan', '--deploy', '--deploy-gate', 'auto', '--deploy-plan', 'docs/d.md', '--deploy-timeout', '30', '--rollback']);
    assert.equal(cliDeploy.deploy, true);
    assert.equal(cliDeploy.deployGate, 'auto');
    assert.equal(cliDeploy.deployPlan, 'docs/d.md');
    assert.equal(cliDeploy.deployTimeoutMs, 30000);
    assert.equal(cliDeploy.rollback, true);
    assert.throws(() => parseArgs(['--deploy-gate', 'never']), /Invalid --deploy-gate/);
    assert.throws(() => parseArgs(['--deploy-timeout', '0']), /Invalid --deploy-timeout/);

    const savedConfig = resolveConfig(dir, { deploy: true });
    const noDeploy = parseArgs(['--resume', '--no-deploy']);
    assert.equal(noDeploy.deploy, false);
    const resumed = mergeResumeConfig(dir, savedConfig, { deploy: noDeploy.deploy });
    assert.equal(resumed.deploy, false);
    assert.equal(mergeResumeConfig(dir, savedConfig, {}).deploy, true);

    const legacyDefaultSaved = { ...savedConfig };
    delete legacyDefaultSaved.deployPlanFileExplicit;
    assert.equal(mergeResumeConfig(dir, legacyDefaultSaved, {}).deployPlanFileExplicit, false);
    const legacyCustomSaved = { ...legacyDefaultSaved, deployPlanFile: 'docs/custom-deploy.md' };
    const resumedCustom = mergeResumeConfig(dir, legacyCustomSaved, {});
    assert.equal(resumedCustom.deployPlanFile, 'docs/custom-deploy.md');
    assert.equal(resumedCustom.deployPlanFileExplicit, true);
    assert.equal(
      mergeResumeConfig(dir, savedConfig, { deployPlanFile: 'docs/cli-override.md' }).deployPlanFileExplicit,
      true,
    );

    let helpText = '';
    const origLog = console.log;
    console.log = (msg) => {
      helpText += `${msg}\n`;
    };
    try {
      printHelp();
    } finally {
      console.log = origLog;
    }
    assert.match(helpText, /--deploy/);
    assert.match(helpText, /--no-deploy/);
    assert.match(helpText, /--deploy-gate/);
    assert.match(helpText, /--rollback/);

    assert.match(PROMPTS.interactiveGrill(), /本次是否需要直接部署/);
    assert.match(PROMPTS.interactiveGrill(), /不需要直接部署（合并到主干\/发布分支后统一发版）/);
    assert.match(PROMPTS.interactiveGrill(), /需要直接部署（同步制定部署计划）/);
    assert.match(PROMPTS.interactiveGrill(), /deploy-plan\.md/);
    assert.match(
      PROMPTS.neoRefineAnswer(1, 2, { deployEnabled: true, deployPlanFile: 'docs/deploy-plan.md' }),
      /MAY revise the deploy plan file `docs\/deploy-plan\.md`/,
    );
    assert.match(PROMPTS.coderRefine(1, 2, { preflightNotes: ['x'] }), /deploy-plan\.md/);
    assert.match(PROMPTS.coderDeployAiCheck({ aiCheck: 'verify' }), /STRICTLY READ-ONLY/);
    assert.match(PROMPTS.coderDeployDiagnose({ failedStage: 'deploy' }), /STRICTLY READ-ONLY/);
    assert.match(PLAN_TEMPLATE, /## Deploy Plan/);
    assert.match(DEPLOY_PLAN_TEMPLATE, /## 1\. Targets & Preconditions/);
    assert.match(DEPLOY_PLAN_TEMPLATE, /## 6\. Post-Deploy Notes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy plan: index parsing, path safety, placeholders, extended credential scan, and production double hard-lock', () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    const customRel = 'docs/custom/deploy-plan.md';
    const customPlanText = makePlanText({ deployEnabled: true, deployPlanFile: customRel });
    const index = inspectDeployPlanIndex(customPlanText, { cwd: dir, config: resolveConfig(dir) });
    assert.equal(index.enabled, true);
    assert.equal(index.hasSection, true);
    assert.equal(index.planFileRel, customRel);

    const missingIndex = inspectDeployPlanIndex(makePlanText({ deployEnabled: false }), { cwd: dir });
    assert.equal(missingIndex.enabled, false);
    assert.equal(missingIndex.isNone, true);
    assert.equal(inspectDeployPlanIndex('# P\n## Scope\nx\n', { cwd: dir }).hasSection, false);

    assert.equal(validateDeployPlanRelPath(dir, '../escape.md').valid, false);
    assert.equal(validateDeployPlanRelPath(dir, '/abs/deploy.md').valid, false);
    assert.equal(validateDeployPlanRelPath(dir, '.super-orch/runtime/profiles.local.env').valid, false);
    assert.equal(validateDeployPlanRelPath(dir, 'docs/paths.local.json').valid, false);
    assert.equal(validateDeployPlanRelPath(dir, '.env').valid, false);
    assert.equal(validateDeployPlanRelPath(dir, 'docs/ok-deploy.md').valid, true);

    const badIndex = inspectDeployPlanIndex(
      makePlanText({ deployEnabled: true, deployPlanFile: '../outside.md' }),
      { cwd: dir, config: resolveConfig(dir) },
    );
    assert.ok(badIndex.errors.some((e) => /Invalid Deploy Plan File/.test(e)));

    // Valid plan.
    const validText = makeDeployPlanText({ envLines: ['- env: DEPLOY_TOKEN (required, secret) — deploy token'] });
    writeDeployPlan(dir, validText);
    const planText = makePlanText({ deployEnabled: true });
    const validInfo = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(validInfo.ready, true, JSON.stringify(validInfo.errors));
    assert.equal(validInfo.metadata.environment, 'staging');
    assert.equal(validInfo.metadata.aiDiagnose, false);
    assert.equal(validInfo.envRequirements.length, 1);
    assert.equal(validInfo.envRequirements[0].key, 'DEPLOY_TOKEN');
    assert.equal(validInfo.envRequirements[0].secret, true);
    assert.equal(validInfo.deployCommands.length, 1);
    assert.equal(validInfo.healthCommands.length, 1);
    assert.equal(validInfo.rollbackCommands.length, 1);
    assert.match(validInfo.releaseChanges, /mock release artifact only/);

    // Explicit config/CLI deployPlanFile overrides plan.md declared path.
    const declaredPlanText = makePlanText({ deployEnabled: true, deployPlanFile: 'docs/from-plan.md' });
    const defaultIndex = inspectDeployPlanIndex(declaredPlanText, { cwd: dir, config: resolveConfig(dir) });
    assert.equal(defaultIndex.planFileRel, 'docs/from-plan.md');
    const explicitConfig = resolveConfig(dir, { deploy: true, deployPlanFile: 'docs/from-cli.md' });
    assert.equal(explicitConfig.deployPlanFileExplicit, true);
    assert.equal(
      inspectDeployPlanIndex(declaredPlanText, { cwd: dir, config: explicitConfig }).planFileRel,
      'docs/from-cli.md',
    );
    assert.equal(resolveConfig(dir).deployPlanFileExplicit, false);

    // Placeholder blocked.
    const placeholderInfo = inspectDeployPlan(
      dir,
      planText,
      resolveConfig(dir, { deploy: true }),
      {},
    );
    writeDeployPlan(dir, makeDeployPlanText({ notes: 'TODO finish this later' }));
    const placeholderResult = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(placeholderResult.ready, false);
    assert.ok(placeholderResult.errors.some((e) => /placeholder/i.test(e)));
    void placeholderInfo;
    writeDeployPlan(dir, makeDeployPlanText({ notes: 'Contains [TODO] marker' }));
    assert.equal(inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true })).hasPlaceholder, true);

    // Extended secret scan.
    const uriWarnings = detectDeploySecretWarnings('postgres://app:Pa55word@db.internal:5432/app', 'Plan');
    assert.ok(uriWarnings.some((w) => /URI/.test(w)));
    assert.equal(
      detectDeploySecretWarnings('postgres://app:${DB_PASSWORD}@db.internal:5432/app', 'Plan').length,
      0,
    );
    assert.equal(
      detectDeploySecretWarnings('postgres://app:UPPER_SNAKE_PASS@db.internal:5432/app', 'Plan').length,
      0,
    );
    const assignWarnings = detectDeploySecretWarnings('api_key = "AbCdEf123456"', 'Plan');
    assert.ok(assignWarnings.some((w) => /secret assignment/i.test(w)));
    assert.ok(detectDeploySecretWarnings('token: super-token-value-123', 'Plan').length > 0);
    assert.ok(detectDeploySecretWarnings('password=password123!', 'Plan').length > 0);
    assert.ok(detectDeploySecretWarnings('TOKEN: token_9f8a7b6c5d4e3f2a', 'Plan').length > 0);
    assert.ok(detectDeploySecretWarnings('secret: <your-secret-here>', 'Plan').length === 0);
    assert.ok(detectDeploySecretWarnings('password: your_password_here', 'Plan').length === 0);
    assert.ok(detectDeploySecretWarnings('api_key: ${API_KEY}', 'Plan').length === 0);
    assert.ok(detectDeploySecretWarnings('密钥: 明文密钥值', 'Plan').length > 0);
    assert.ok(
      detectDeploySecretWarnings('TOKEN=$DEPLOY_TOKEN API_KEY=real_secret_12345', 'Plan').some((w) =>
        /secret assignment/i.test(w),
      ),
      'later assignment on same line must be scanned after excluded reference',
    );
    for (const suffixed of [
      'JWT_SECRET_KEY=literal',
      'API_KEY_PROD=literal',
      'TOKEN_LIVE=literal',
      'DB_PASS=literal',
      'REDIS_AUTH=literal',
    ]) {
      assert.ok(
        detectDeploySecretWarnings(suffixed, 'Plan').some((w) => /secret assignment/i.test(w)),
        `expected assignment warning for ${suffixed}`,
      );
    }
    assert.equal(detectDeploySecretWarnings('Author: Jane', 'Plan').length, 0);
    for (const nonSecretField of [
      'Passport: migrated to v2',
      'Passed: 200',
      'BypassCache: always',
      'Webhook: https://ops.example.com/hook',
      'Signing: enabled',
    ]) {
      assert.equal(
        detectDeploySecretWarnings(nonSecretField, 'Plan').length,
        0,
        `must not flag non-secret field: ${nonSecretField}`,
      );
    }
    for (const qualifiedSecret of ['WEBHOOK_SECRET=literal', 'SIGNING_KEY=literal']) {
      assert.ok(
        detectDeploySecretWarnings(qualifiedSecret, 'Plan').some((w) => /secret assignment/i.test(w)),
        `expected assignment warning for ${qualifiedSecret}`,
      );
    }
    for (const prodEnv of ['prod/us-east', 'aws/prod', 'prod.cn', 'production:cn', '生产', '生产环境', '线上', '正式环境']) {
      assert.equal(isProductionOrHighRisk(prodEnv, 'low'), true, `expected production env ${prodEnv}`);
    }
    assert.equal(isProductionOrHighRisk('staging', '高'), true);
    assert.equal(isProductionOrHighRisk('staging', '极高'), true);
    assert.equal(isProductionOrHighRisk('staging', 'low'), false);
    for (const secretSample of [
      'AKIAABCDEFGHIJKLMNOP',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz0123456789',
      'glpat-abcdefghijklmnopqrst',
      'xoxb-1234567890-abcdefghij',
    ]) {
      assert.ok(detectDeploySecretWarnings(secretSample, 'Plan').length > 0, `expected warning for ${secretSample}`);
    }
    writeDeployPlan(dir, makeDeployPlanText({ notes: 'api_key = "AbCdEf123456"' }));
    assert.equal(inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true })).ready, false);

    // Production/high-risk double hard-lock.
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        environment: 'production',
        gate: 'auto',
        requireCleanTree: false,
        riskLevel: 'low',
      }),
    );
    const prodInfo = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(prodInfo.ready, false);
    assert.equal(prodInfo.isProductionOrHighRisk, true);
    assert.equal(prodInfo.effectiveGate, 'gated');
    assert.equal(prodInfo.effectiveRequireCleanTree, true);
    assert.ok(prodInfo.errors.some((e) => /Gate: auto/.test(e)));
    assert.ok(prodInfo.errors.some((e) => /RequireCleanTree: false/.test(e)));

    writeDeployPlan(
      dir,
      makeDeployPlanText({ environment: 'staging', gate: 'auto', requireCleanTree: false, riskLevel: 'high' }),
    );
    const highRiskInfo = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(highRiskInfo.isProductionOrHighRisk, true);
    assert.equal(highRiskInfo.ready, false);
    assert.equal(highRiskInfo.effectiveGate, 'gated');
    assert.equal(highRiskInfo.effectiveRequireCleanTree, true);

    writeDeployPlan(
      dir,
      makeDeployPlanText({ environment: 'staging', gate: 'auto', requireCleanTree: false, riskLevel: '高' }),
    );
    const cnHighRiskInfo = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(cnHighRiskInfo.metadata.riskLevel, 'high');
    assert.equal(cnHighRiskInfo.isProductionOrHighRisk, true);
    assert.equal(cnHighRiskInfo.ready, false);
    assert.equal(cnHighRiskInfo.effectiveGate, 'gated');
    assert.equal(cnHighRiskInfo.effectiveRequireCleanTree, true);

    writeDeployPlan(
      dir,
      makeDeployPlanText({ environment: 'staging', gate: 'auto', requireCleanTree: false, riskLevel: '极高' }),
    );
    const cnCriticalInfo = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(cnCriticalInfo.metadata.riskLevel, 'critical');
    assert.equal(cnCriticalInfo.isProductionOrHighRisk, true);

    writeDeployPlan(
      dir,
      makeDeployPlanText({ environment: 'staging', gate: 'auto', requireCleanTree: false, riskLevel: 'low' })
        .replace('- **Environment**: staging', '- **环境**: 生产环境')
        .replace('- **RiskLevel**: low', '- **风险等级**: 高'),
    );
    const cnFieldInfo = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(cnFieldInfo.metadata.environment, '生产环境');
    assert.equal(cnFieldInfo.metadata.riskLevel, 'high');
    assert.equal(cnFieldInfo.isProductionOrHighRisk, true);
    assert.equal(cnFieldInfo.ready, false);
    assert.equal(cnFieldInfo.effectiveGate, 'gated');
    assert.equal(cnFieldInfo.effectiveRequireCleanTree, true);

    // Non-production allows Gate auto / RequireCleanTree false.
    writeDeployPlan(dir, makeDeployPlanText({ environment: 'staging', gate: 'auto', requireCleanTree: false }));
    const stagingInfo = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(stagingInfo.ready, true, JSON.stringify(stagingInfo.errors));
    assert.equal(stagingInfo.effectiveGate, 'auto');
    assert.equal(stagingInfo.effectiveRequireCleanTree, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy plan: custom Deploy Plan File protection via guards and preflight readiness priority', () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    const customRel = 'docs/custom-deploy.md';
    const customAbs = path.join(dir, customRel);
    fs.mkdirSync(path.dirname(customAbs), { recursive: true });
    fs.writeFileSync(customAbs, makeDeployPlanText(), 'utf8');
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true, deployPlanFile: customRel }));

    const entries = getDeployPlanProtectionEntries(dir, { config: resolveConfig(dir, { deploy: true }) });
    assert.ok(entries.some((e) => e.name === customRel));
    assert.ok(!PROTECTED_CODER_AI_FILES.includes(customRel));
    const snap = snapshotProtectedAiFiles(dir, []);
    assert.ok(snap.some((item) => item.name === customRel));
    fs.writeFileSync(customAbs, '# hacked\n', 'utf8');
    const restored = restoreProtectedAiFiles(dir, snap, { stageLabel: 'unit' });
    assert.ok(restored.includes(customRel));
    assert.match(fs.readFileSync(customAbs, 'utf8'), /## 3\. Deploy Commands/);

    const planText = makePlanText({ deployEnabled: true });
    const preflightOff = preflightPlan(dir, planText, resolveConfig(dir, { deploy: false }));
    assert.equal(preflightOff.deployEnabled, false);
    assert.equal(preflightOff.deployReady, false);
    assert.ok(preflightOff.deployNotes.some((note) => /deployment is disabled/i.test(note)));
    assert.ok(preflightOff.notes.some((note) => /deployment is disabled/i.test(note)));

    const preflightMissing = preflightPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(preflightMissing.deployEnabled, true);
    assert.equal(preflightMissing.deployReady, false);
    assert.ok(preflightMissing.deployNotes.length > 0);

    writeDeployPlan(dir, makeDeployPlanText());
    const preflightReady = preflightPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(preflightReady.deployEnabled, true);
    assert.equal(preflightReady.deployReady, true, JSON.stringify(preflightReady.deployNotes));
    assert.ok(preflightReady.deployInfo);
    assert.equal(preflightReady.deployInfo.ready, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy engine: health-check contract, deterministic execution, rollback, dirty tree, env block, timeout, and failure diagnosis', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    const planText = makePlanText({ deployEnabled: true });
    writeRuntimePlan(dir, planText);

    // AI Check-only without AiDiagnose fails closed.
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        healthCommands: [],
        aiCheck: 'verify deployed health endpoint',
        aiDiagnose: false,
      }),
    );
    const aiOff = inspectDeployPlan(dir, planText, resolveConfig(dir, { deploy: true }));
    assert.equal(aiOff.ready, false);
    assert.ok(aiOff.errors.some((e) => /AI Check/i.test(e)));

    // With AiDiagnose true but no runtime onAiCheck callback, engine refuses before deploying.
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'ai-deploy-ran.txt\',\'1\')"'],
        healthCommands: [],
        aiCheck: 'verify deployed health endpoint',
        aiDiagnose: true,
      }),
    );
    const config = resolveConfig(dir, { deploy: true });
    const noCallback = await runDeployEngine({ cwd: dir, config });
    assert.equal(noCallback.ok, false);
    assert.equal(noCallback.blockedKind, 'deploy_plan_blocked');
    assert.ok(noCallback.errors.some((e) => /onAiCheck/.test(e)));
    assert.equal(fs.existsSync(path.join(dir, 'ai-deploy-ran.txt')), false);

    let aiCheckCalls = 0;
    const aiOnly = await runDeployEngine({
      cwd: dir,
      config,
      onAiCheck: async ({ commit }) => {
        aiCheckCalls += 1;
        assert.ok(commit);
        return { ok: true, summary: 'readonly ai check passed' };
      },
    });
    assert.equal(aiOnly.status, 'passed', JSON.stringify(aiOnly.errors));
    assert.equal(aiCheckCalls, 1);
    assert.equal(fs.existsSync(path.join(dir, 'ai-deploy-ran.txt')), true);
    assert.match(fs.readFileSync(aiOnly.reportPath, 'utf8'), /passed/);

    // AI Check parsing is fail-closed for ambiguous/negative text and non-passing objects.
    fs.rmSync(path.join(dir, 'ai-deploy-ran.txt'), { force: true });
    const aiFailText = await runDeployEngine({
      cwd: dir,
      config,
      onAiCheck: async () => 'Health check not passed: HTTP 500',
    });
    assert.equal(aiFailText.status, 'failed');
    assert.equal(aiFailText.failedStage, 'ai_check');
    fs.rmSync(path.join(dir, 'ai-deploy-ran.txt'), { force: true });
    const aiFailObject = await runDeployEngine({
      cwd: dir,
      config,
      onAiCheck: async () => ({ summary: '未通过' }),
    });
    assert.equal(aiFailObject.status, 'failed');
    assert.equal(aiFailObject.failedStage, 'ai_check');
    fs.rmSync(path.join(dir, 'ai-deploy-ran.txt'), { force: true });
    const aiFailStatus = await runDeployEngine({
      cwd: dir,
      config,
      onAiCheck: async () => ({ status: 'unhealthy' }),
    });
    assert.equal(aiFailStatus.status, 'failed');
    assert.equal(aiFailStatus.failedStage, 'ai_check');
    fs.rmSync(path.join(dir, 'ai-deploy-ran.txt'), { force: true });

    // Deterministic health failure: output redacted, exit code captured, no auto rollback.
    fs.rmSync(path.join(dir, 'ai-deploy-ran.txt'), { force: true });
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        envLines: ['- env: DEPLOY_TOKEN (required, secret) — deploy secret token'],
        deployCommands: ['node -e "console.log(process.env.DEPLOY_TOKEN)"'],
        healthCommands: ['node -e "console.error(\'health bad \' + process.env.DEPLOY_TOKEN); process.exit(4)"'],
        rollbackCommands: ['node -e "require(\'fs\').writeFileSync(\'rollback-ran.txt\',\'1\')"'],
      }),
    );
    const processEnv = { ...process.env, DEPLOY_TOKEN: 'super-secret-token-123' };
    const failedHealth = await runDeployEngine({ cwd: dir, config, processEnv });
    assert.equal(failedHealth.status, 'failed');
    assert.equal(failedHealth.failedStage, 'health');
    assert.equal(failedHealth.exitCode, 4);
    assert.equal(fs.existsSync(path.join(dir, 'rollback-ran.txt')), false, 'must not auto rollback');
    const failedReport = fs.readFileSync(failedHealth.reportPath, 'utf8');
    assert.ok(!failedReport.includes('super-secret-token-123'), 'secret must be redacted in report');
    assert.match(failedReport, /\[REDACTED\]/);
    assert.match(failedReport, /health bad/);

    // Missing required env key blocks before commands run.
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        envLines: ['- env: MISSING_DEPLOY_KEY (required, secret) — required key'],
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'should-not-run.txt\',\'1\')"'],
      }),
    );
    const envBlocked = await runDeployEngine({
      cwd: dir,
      config,
      processEnv: { ...process.env, MISSING_DEPLOY_KEY: '' },
    });
    assert.equal(envBlocked.ok, false);
    assert.equal(envBlocked.blockedKind, 'deploy_env_blocked');
    assert.ok(envBlocked.missingEnvKeys.includes('MISSING_DEPLOY_KEY'));
    assert.equal(fs.existsSync(path.join(dir, 'should-not-run.txt')), false);

    // Dirty working tree blocks when RequireCleanTree=true and allows non-production false.
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        requireCleanTree: true,
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'dirty-ran.txt\',\'1\')"'],
      }),
    );
    fs.writeFileSync(path.join(dir, 'dirty-user-file.txt'), 'user change\n', 'utf8');
    const dirtyBlocked = await runDeployEngine({ cwd: dir, config });
    assert.equal(dirtyBlocked.ok, false);
    assert.equal(dirtyBlocked.blockedKind, 'deploy_dirty_tree');
    assert.equal(fs.existsSync(path.join(dir, 'dirty-ran.txt')), false);

    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        requireCleanTree: false,
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'dirty-ran.txt\',\'1\')"'],
      }),
    );
    const dirtyAllowed = await runDeployEngine({ cwd: dir, config });
    assert.equal(dirtyAllowed.status, 'passed', JSON.stringify(dirtyAllowed.errors));
    assert.equal(fs.existsSync(path.join(dir, 'dirty-ran.txt')), true);
    fs.rmSync(path.join(dir, 'dirty-user-file.txt'), { force: true });
    fs.rmSync(path.join(dir, 'dirty-ran.txt'), { force: true });

    // Branch constraint mismatch blocks.
    writeDeployPlan(dir, makeDeployPlanText({ gate: 'auto', branchConstraint: 'release/*' }));
    const branchBlocked = await runDeployEngine({ cwd: dir, config });
    assert.equal(branchBlocked.ok, false);
    assert.equal(branchBlocked.blockedKind, 'deploy_branch_mismatch');

    // Step timeout is captured as timedOut exitCode 124.
    const git = createGitGuard();
    const branch = (() => {
      try {
        return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      } catch {
        return '';
      }
    })();
    writeDeployPlan(dir, makeDeployPlanText({ gate: 'auto', branchConstraint: branch || 'none' }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        deployCommands: ['node -e "console.log(\'slow-deploy\')"'],
        healthCommands: ['node -e "setTimeout(() => {}, 5000)"'],
        rollbackCommands: [],
      }),
    );
    const timeoutResult = await runDeployEngine({
      cwd: dir,
      config: { ...config, deployTimeoutMs: 250 },
      git,
    });
    assert.equal(timeoutResult.status, 'failed');
    assert.equal(timeoutResult.timedOut, true);
    assert.equal(timeoutResult.exitCode, 124);
    assert.ok(timeoutResult.failedStage === 'health' || timeoutResult.failedStage === 'deploy');

    // Standalone rollback validation + execution.
    const rollbackPlan = makeDeployPlanText({ gate: 'auto', rollbackCommands: [] });
    writeDeployPlan(dir, rollbackPlan);
    const emptyRollback = await runDeployRollback({ cwd: dir, config });
    assert.equal(emptyRollback.ok, false);
    assert.match(emptyRollback.errors.join(' '), /no ## 5\. Rollback Commands/i);

    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        rollbackCommands: ['node -e "require(\'fs\').writeFileSync(\'rollback-ok.txt\',\'rolled-back\')"'],
      }),
    );
    const rolledBack = await runDeployRollback({ cwd: dir, config });
    assert.equal(rolledBack.ok, true, JSON.stringify(rolledBack.errors));
    assert.equal(rolledBack.status, 'rolled_back');
    assert.equal(fs.readFileSync(path.join(dir, 'rollback-ok.txt'), 'utf8'), 'rolled-back');
    assert.match(fs.readFileSync(rolledBack.reportPath, 'utf8'), /已回滚|rolled_back/);

    // Failure with AiDiagnose invokes read-only onDiagnose callback and never executes rollback.
    fs.rmSync(path.join(dir, 'rollback-ok.txt'), { force: true });
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        aiDiagnose: true,
        deployCommands: ['node -e "console.error(\'boom\'); process.exit(6)"'],
        rollbackCommands: ['node -e "require(\'fs\').writeFileSync(\'rollback-ok.txt\',\'1\')"'],
      }),
    );
    let diagnoseCalled = 0;
    const diagnoseFail = await runDeployEngine({
      cwd: dir,
      config,
      onDiagnose: async (context) => {
        diagnoseCalled += 1;
        assert.equal(context.failedStage, 'deploy');
        return { summary: 'diagnose summary', rootCause: 'simulated', suggestion: 'fix manually' };
      },
    });
    assert.equal(diagnoseCalled, 1);
    assert.equal(diagnoseFail.status, 'failed');
    assert.equal(diagnoseFail.exitCode, 6);
    assert.equal(diagnoseFail.diagnose.summary, 'diagnose summary');
    assert.equal(fs.existsSync(path.join(dir, 'rollback-ok.txt')), false);
    assert.match(fs.readFileSync(diagnoseFail.reportPath, 'utf8'), /diagnose summary/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: deploy_plan_blocked hard gate blocks Stage 3 and reports Orca notification', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    // Intentionally do NOT create deploy-plan.md.
    const config = resolveConfig(dir, { deploy: true, maxRefineRounds: 0, prd: false, report: false, archive: false });
    const { deps, orca } = makeFakePipelineDeps(dir);
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Deploy plan is not ready|deploy_plan_blocked/i,
    );
    const state = loadState(dir);
    assert.equal(state.status, 'needs_human');
    assert.equal(state.deployNeedsHuman?.kind, 'deploy_plan_blocked');
    assert.equal(state.deployStatus, 'needs_human');
    assert.equal(state.deploySummary?.status, 'blocked');
    assert.equal(state.deploySummary?.kind, 'deploy_plan_blocked');
    assert.ok(!state.completedSteps.includes('implement'));
    const last = orca.calls.at(-1);
    assert.equal(last.unread, true);
    assert.match(String(last.comment), /🙋 \[部署计划阻断\]/);
    assert.match(String(last.comment), /--resume|--no-deploy/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: gated deploy preview pause and single-use --resume approval reset', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'gated',
        deployCommands: ['node -e "require(\'fs\').appendFileSync(\'gated-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    const config = resolveConfig(dir, {
      deploy: true,
      maxRefineRounds: 0,
      prd: false,
      report: false,
      archive: false,
    });
    const { deps, orca, logger } = makeFakePipelineDeps(dir);
    const logBlocks = [];
    logger.block = (text) => {
      logBlocks.push(String(text));
    };
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Deploy gate requires approval/i,
    );
    let state = loadState(dir);
    assert.equal(state.status, 'needs_human');
    assert.equal(state.deployStatus, 'needs_human');
    assert.equal(state.deployNeedsHuman?.kind, 'deploy_gate');
    assert.equal(state.deployGateApproved, false);
    assert.ok(state.deployNeedsHuman?.approvalFingerprint, 'gate pause must record approval fingerprint');
    assert.equal(state.deployNeedsHuman?.riskLevel, 'low');
    assert.ok(state.deployNeedsHuman?.branch);
    assert.match(String(state.deployNeedsHuman?.summary || ''), /target=staging/);
    assert.equal(fs.existsSync(path.join(dir, 'gated-ran.txt')), false);
    const previewPath = path.join(runtimeDir(dir), 'deploy-preview.md');
    assert.ok(fs.existsSync(previewPath));
    const previewText = fs.readFileSync(previewPath, 'utf8');
    assert.match(previewText, /Deploy Preview/);
    assert.match(previewText, /## Release & Data Changes/);
    assert.match(previewText, /mock release artifact only/);
    const gateComment = String(orca.calls.at(-1).comment);
    assert.match(gateComment, /🙋 \[部署门控\]/);
    assert.match(gateComment, /目标=staging/);
    assert.match(gateComment, new RegExp(`分支=${state.deployNeedsHuman.branch}`));
    assert.match(gateComment, new RegExp(`commit=${String(state.deployCommit).slice(0, 12)}`));
    assert.match(gateComment, /风险=low/);
    assert.ok(
      orca.openedFiles.some(
        (item) => /deploy-preview\.md$/.test(item.filePath) && item.options?.focus === false,
      ),
      'deploy gate must open deploy-preview.md without stealing focus',
    );
    assert.ok(
      logBlocks.some(
        (block) =>
          /目标环境: staging/.test(block) &&
          /风险等级: low/.test(block) &&
          /变更风险说明: - mock release artifact only/.test(block) &&
          /部署命令 \(1\)/.test(block) &&
          /回滚命令 \(1\)/.test(block),
      ),
      'deploy gate must emit a redacted preview summary block to the terminal log',
    );

    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    state = resumed.state;
    assert.equal(state.status, 'completed');
    assert.equal(state.deployStatus, 'passed');
    assert.equal(state.deployGateApproved, false, 'single-use approval must reset');
    assert.equal(state.deployNeedsHuman, null);
    assert.equal(fs.readFileSync(path.join(dir, 'gated-ran.txt'), 'utf8'), '1');
    assert.match(String(orca.calls.at(-1).comment), /部署：部署通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: deploy_dirty_tree commit then --resume does not soft-reset commit, updates deployCommit, idempotent report section and archive exclusions', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        requireCleanTree: true,
        deployCommands: ['node -e "require(\'fs\').appendFileSync(\'dirty-deploy-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    const config = resolveConfig(dir, {
      deploy: true,
      // Disable finalize auto-commit so the deploy clean-tree gate can observe the dirty worktree.
      autoCommit: false,
      maxRefineRounds: 0,
      prd: false,
      report: true,
      archive: true,
      slug: 'deploy-dirty',
    });
    const git = createGitGuard();
    const baseHead = git.getHeadCommit(dir);
    const { deps } = makeFakePipelineDeps(dir, {
      opencode: async (opts) => {
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const deployedFeature = () => 42;\n', 'utf8');
          return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title?.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 'ses_r', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title?.startsWith('Super-Orch self-review')) {
          return { sessionId: 'ses_s', text: 'clean', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch report') {
          const rp = path.join(runtimeDir(dir), 'report.md');
          fs.mkdirSync(path.dirname(rp), { recursive: true });
          fs.writeFileSync(rp, '# 开发报告\n\n## 1. 背景与目标\nDeploy dirty test\n', 'utf8');
          return { sessionId: 'ses_rep', text: 'written', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 'ses_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async () => {
        fs.writeFileSync(path.join(runtimeDir(dir), 'review-1.md'), '# Audit 1\n\nLGTM\n', 'utf8');
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'clean',
            key_issues: [],
          },
          conversationId: 'conv',
          durationSec: 1,
          usage: { total_tokens: 10 },
        };
      },
    });

    // Local private env file must never leak into archive or report.
    fs.writeFileSync(
      path.join(runtimeDir(dir), 'live-inputs.local.env'),
      'PRIVATE_DEPLOY_SECRET=never-archive-this-value\n',
      'utf8',
    );

    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /clean working tree|deploy_dirty_tree/i,
    );
    let state = loadState(dir);
    assert.equal(state.status, 'needs_human');
    assert.equal(state.deployStatus, 'needs_human');
    assert.equal(state.deployNeedsHuman?.kind, 'deploy_dirty_tree');
    assert.equal(state.finalizeSoftResetDone, true);
    assert.equal(fs.existsSync(path.join(dir, 'dirty-deploy-ran.txt')), false);
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('deployedFeature'));

    // Human manually commits all changes, then resumes.
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'manual commit before deploy'], { cwd: dir, stdio: 'ignore' });
    const manualHead = git.getHeadCommit(dir);
    assert.notEqual(manualHead, baseHead);

    const resumed = await runPipeline({ cwd: dir, config, resume: true, deps });
    state = resumed.state;
    assert.equal(state.status, 'completed');
    assert.equal(state.deployStatus, 'passed');
    assert.equal(state.deployNeedsHuman, null);
    assert.equal(state.deployCommit, manualHead, 'deployCommit must resolve current HEAD after manual commit');
    assert.equal(git.getHeadCommit(dir), manualHead, 'manual commit must not be soft-reset away');
    assert.ok(fs.readFileSync(path.join(dir, 'app.js'), 'utf8').includes('deployedFeature'));
    assert.equal(fs.readFileSync(path.join(dir, 'dirty-deploy-ran.txt'), 'utf8'), '1');

    const runtimeReport = fs.readFileSync(path.join(runtimeDir(dir), 'report.md'), 'utf8');
    assert.equal((runtimeReport.match(new RegExp(DEPLOY_SECTION_MARKER, 'g')) || []).length, 1);
    assert.match(runtimeReport, /部署通过/);
    assert.ok(state.formalReportPath);
    const formalPath = path.isAbsolute(state.formalReportPath)
      ? state.formalReportPath
      : path.join(dir, state.formalReportPath);
    const formalText = fs.readFileSync(formalPath, 'utf8');
    assert.equal((formalText.match(new RegExp(DEPLOY_SECTION_MARKER, 'g')) || []).length, 1);
    assert.match(formalText, /部署通过/);
    const summaryText = fs.readFileSync(path.join(runtimeDir(dir), 'summary.md'), 'utf8');
    assert.match(summaryText, /\*\*Deploy\*\*/);
    assert.match(summaryText, /部署通过|passed/);
    assert.match(summaryText, /deploy-report\.md/);

    const archiveAbs = path.isAbsolute(state.archiveDir) ? state.archiveDir : path.join(dir, state.archiveDir);
    assert.ok(fs.existsSync(path.join(archiveAbs, 'deploy-plan.md')));
    assert.ok(fs.existsSync(path.join(archiveAbs, 'deploy-preview.md')));
    assert.ok(fs.existsSync(path.join(archiveAbs, 'deploy-report.md')));
    assert.ok(!fs.existsSync(path.join(archiveAbs, 'live-inputs.local.env')));
    assert.equal(
      (fs.readFileSync(path.join(archiveAbs, 'report.md'), 'utf8').match(new RegExp(DEPLOY_SECTION_MARKER, 'g')) || []).length,
      1,
    );

    // Idempotent upsert keeps a single marker even when called repeatedly with new content.
    const first = upsertDeployReportSection('# Report\n\nbody\n', '## Deploy\nA');
    const second = upsertDeployReportSection(first, '## Deploy\nB');
    assert.equal((second.match(new RegExp(DEPLOY_SECTION_MARKER, 'g')) || []).length, 1);
    assert.match(second, /## Deploy\nB/);
    assert.ok(!second.includes('## Deploy\nA'));

    // Direct archive refresh never copies local private env files.
    const archiveDir = path.join(dir, '.super-orch', 'runtime', 'archive-manual');
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(path.join(runtimeDir(dir), 'profiles.local.env'), 'SECRET=1\n', 'utf8');
    refreshDeployArchiveCopies(dir, { ...state, archiveDir }, { config });
    assert.ok(!fs.existsSync(path.join(archiveDir, 'profiles.local.env')));
    assert.ok(fs.existsSync(path.join(archiveDir, 'deploy-report.md')));
    const unsafeArchiveDir = path.join(dir, '.super-orch', 'runtime', 'archive-unsafe');
    fs.mkdirSync(unsafeArchiveDir, { recursive: true });
    refreshDeployArchiveCopies(
      dir,
      { ...state, archiveDir: unsafeArchiveDir, deployPlanFile: '.super-orch/runtime/profiles.local.env' },
      { config },
    );
    assert.ok(!fs.existsSync(path.join(unsafeArchiveDir, 'deploy-plan.md')));
    assert.ok(!fs.existsSync(path.join(unsafeArchiveDir, 'profiles.local.env')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: deploy failure pauses needs_human with no auto code edit/rollback, readonly diagnose, and Orca notification', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        aiDiagnose: true,
        deployCommands: ['node -e "console.error(\'deploy boom\'); process.exit(5)"'],
        healthCommands: ['node -e "console.log(\'should-not-run\')"'],
        rollbackCommands: ['node -e "require(\'fs\').writeFileSync(\'auto-rollback-ran.txt\',\'1\')"'],
      }),
    );
    const config = resolveConfig(dir, {
      deploy: true,
      maxRefineRounds: 0,
      prd: false,
      report: false,
      archive: false,
    });
    const originalApp = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    const { deps, orca, logger, getBellCount } = makeFakePipelineDeps(dir, {
      opencode: async (opts) => {
        if (opts.title?.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 's', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch implement') {
          return { sessionId: 's_i', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title?.startsWith('Super-Orch self-review')) {
          return { sessionId: 's_s', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch deploy_diagnose') {
          return {
            sessionId: 's_diag',
            text: '{"summary":"diagnose summary","rootCause":"simulated failure","suggestion":"fix manually"}',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        return { sessionId: 's_o', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
    });
    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /Deploy failed at deploy/i,
    );
    const state = loadState(dir);
    assert.equal(state.status, 'needs_human');
    assert.equal(state.deployStatus, 'failed');
    assert.equal(state.deployNeedsHuman?.kind, 'deploy_failed');
    assert.equal(state.deployNeedsHuman?.failedStage, 'deploy');
    assert.equal(state.deployNeedsHuman?.exitCode, 5);
    assert.equal(state.deployNeedsHuman?.diagnose?.summary, 'diagnose summary');
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), originalApp, 'no auto code edits');
    assert.equal(fs.existsSync(path.join(dir, 'auto-rollback-ran.txt')), false, 'no auto rollback');
    assert.ok(fs.existsSync(path.join(runtimeDir(dir), 'deploy-report.md')));
    const reportText = fs.readFileSync(path.join(runtimeDir(dir), 'deploy-report.md'), 'utf8');
    assert.match(reportText, /diagnose summary/);
    assert.ok(getBellCount() >= 1);
    const lastComment = String(orca.calls.at(-1).comment);
    assert.match(lastComment, /🙋 \[部署失败待处理\]/);
    assert.match(lastComment, /--rollback/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stage8 readonly deploy callback guard refuses source modification and restores protected files', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        aiDiagnose: true,
        deployCommands: ['node -e "process.exit(7)"'],
        rollbackCommands: [],
      }),
    );
    const config = resolveConfig(dir, { deploy: true, prd: false, report: false, archive: false });
    const state = createInitialState(config, { task: 't', mode: 'from-plan', baseCommit: null, startedDirty: false });
    state.deployEnabled = true;
    state.deployCommit = null;
    const git = createGitGuard();
    const logger = createLogger(dir, { silent: true });
    const metrics = { sourceGuardTriggered: 0, protectedAiRestoredCount: 0 };
    let diagnosePrompts = 0;
    const ctx = {
      cwd: dir,
      config,
      state,
      logger,
      git,
      isDone: () => false,
      drainBtwQueue: async () => ({ restart: false }),
      getCurrentRedactionValues: () => [],
      ensureRedactionValuesInitialized: () => {},
      ensureReviewMetrics: () => metrics,
      getLocalLiveExcludes: () => [],
      getVerifyInfo: () => ({ source: 'none', commands: [] }),
      callOpencode: async (opts) => {
        if (opts.title === 'Super-Orch deploy_diagnose') {
          diagnosePrompts += 1;
          fs.appendFileSync(path.join(dir, 'app.js'), '// mimic diagnose tamper\n', 'utf8');
          return { sessionId: 's_d', text: '{"summary":"tampered"}', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 's_o', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
    };
    await assert.rejects(
      () => runStage8Deploy(ctx),
      /modified repository files outside \.super-orch\/runtime\/ during deploy_diagnose/i,
    );
    assert.equal(diagnosePrompts, 1, 'must never auto-retry diagnose');
    assert.equal(metrics.sourceGuardTriggered, 1);
    assert.match(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), /mimic diagnose tamper/);
    assert.equal(state.deployStatus, 'failed');
    assert.equal(state.deployNeedsHuman?.kind, 'deploy_failed');
    assert.equal(state.deployNeedsHuman?.phase, 'post_deploy');
    assert.ok(state.deployNeedsHuman?.reportPath && fs.existsSync(state.deployNeedsHuman.reportPath));
    await assert.rejects(
      () => runStage8Deploy(ctx),
      /already ran commands|refusing to auto-retry deploy/i,
    );
    assert.equal(diagnosePrompts, 1, 'post-deploy failure must not re-run deploy or diagnose on resume');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --rollback: run.lock protection, rollback execution, state/report/summary/archive updates, redaction and local env exclusion', () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        envLines: ['- env: ROLLBACK_TOKEN (required, secret) — rollback token'],
        rollbackCommands: [
          'node -e "require(\'fs\').writeFileSync(\'rollback-cli-ran.txt\', process.env.ROLLBACK_TOKEN)"',
        ],
      }),
    );
    fs.writeFileSync(path.join(runtimeDir(dir), 'live-inputs.local.env'), 'ROLLBACK_TOKEN=cli-rollback-secret\n', 'utf8');
    fs.writeFileSync(path.join(runtimeDir(dir), 'report.md'), '# 开发报告\n\n## 1. 背景与目标\nDeploy CLI rollback\n', 'utf8');
    fs.writeFileSync(path.join(runtimeDir(dir), 'summary.md'), '# old summary\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'docs', 'dev-reports'), { recursive: true });
    const formalPath = path.join('docs', 'dev-reports', '2026-12-24-deploy-cli.md');
    fs.writeFileSync(path.join(dir, formalPath), '# Formal report\n\nbody\n', 'utf8');
    const archiveDir = '.super-orch/runtime/archive/20261224-0100-deploy-cli';
    fs.mkdirSync(path.join(dir, archiveDir), { recursive: true });
    const state = createInitialState(resolveConfig(dir, { deploy: true, slug: 'deploy-cli' }), {
      task: 'Deploy CLI rollback',
      mode: 'from-plan',
      baseCommit: 'a'.repeat(40),
      startedDirty: false,
    });
    state.status = 'completed';
    state.completedSteps = ['plan', 'implement', 'report', 'publish', 'archive', 'deploy'];
    state.deployEnabled = true;
    state.deployStatus = 'passed';
    state.deployTarget = 'staging';
    state.deployCommit = 'b'.repeat(40);
    state.deployRollbackRef = 'b'.repeat(40);
    state.deploySummary = { status: 'passed', target: 'staging' };
    state.formalReportPath = formalPath;
    state.archiveDir = archiveDir;
    saveState(dir, state);
    fs.writeFileSync(getRunLockPath(dir), `${JSON.stringify({ pid: process.pid, mode: 'test', startedAt: new Date().toISOString() })}\n`, 'utf8');

    const blocked = spawnSync(process.execPath, [binPath, '--rollback'], { cwd: dir, encoding: 'utf8' });
    assert.notEqual(blocked.status, 0);
    assert.match(`${blocked.stdout}\n${blocked.stderr}`, /already active/i);
    assert.ok(fs.existsSync(getRunLockPath(dir)));
    assert.equal(fs.existsSync(path.join(dir, 'rollback-cli-ran.txt')), false);
    fs.unlinkSync(getRunLockPath(dir));

    const ok = spawnSync(process.execPath, [binPath, '--rollback'], { cwd: dir, encoding: 'utf8' });
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /已回滚/);
    assert.ok(!fs.existsSync(getRunLockPath(dir)), 'run.lock must be released');
    assert.equal(
      fs.readFileSync(path.join(dir, 'rollback-cli-ran.txt'), 'utf8'),
      'cli-rollback-secret',
    );
    const after = loadState(dir);
    assert.equal(after.deployStatus, 'rolled_back');
    assert.equal(after.deployNeedsHuman, null);
    assert.equal(after.deployCommit, 'b'.repeat(40), 'original deployCommit must remain immutable for audit');
    assert.ok(after.deployRollbackRef && after.deployRollbackRef.length === 40);
    assert.ok(after.deployRollbackCommit && after.deployRollbackCommit.length === 40);
    assert.match(fs.readFileSync(path.join(runtimeDir(dir), 'report.md'), 'utf8'), /已回滚/);
    assert.equal(
      (fs.readFileSync(path.join(runtimeDir(dir), 'report.md'), 'utf8').match(new RegExp(DEPLOY_SECTION_MARKER, 'g')) || []).length,
      1,
    );
    assert.match(fs.readFileSync(path.join(dir, formalPath), 'utf8'), /已回滚/);
    assert.match(fs.readFileSync(path.join(runtimeDir(dir), 'summary.md'), 'utf8'), /Deploy/);
    assert.match(fs.readFileSync(path.join(runtimeDir(dir), 'summary.md'), 'utf8'), /rolled_back|已回滚/);
    const archiveAbs = path.join(dir, archiveDir);
    assert.ok(fs.existsSync(path.join(archiveAbs, 'deploy-report.md')));
    assert.ok(fs.existsSync(path.join(archiveAbs, 'deploy-plan.md')));
    assert.ok(fs.existsSync(path.join(archiveAbs, 'report.md')));
    assert.ok(!fs.existsSync(path.join(archiveAbs, 'live-inputs.local.env')));
    const rollbackReport = fs.readFileSync(path.join(runtimeDir(dir), 'deploy-report.md'), 'utf8');
    assert.ok(!rollbackReport.includes('cli-rollback-secret'));
    assert.match(rollbackReport, /rolled_back|已回滚/);
    const rollbackSummary = fs.readFileSync(path.join(runtimeDir(dir), 'summary.md'), 'utf8');
    assert.ok(!rollbackSummary.includes('cli-rollback-secret'));
    const persistedState = fs.readFileSync(path.join(runtimeDir(dir), 'state.json'), 'utf8');
    assert.ok(!persistedState.includes('cli-rollback-secret'));

    // Explicit --deploy-plan overrides plan.md declared Deploy Plan File during rollback.
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true, deployPlanFile: 'docs/ignored.md' }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        rollbackCommands: ['node -e "require(\'fs\').writeFileSync(\'override-rollback-ran.txt\',\'1\')"'],
      }),
      'docs/cli-override-deploy.md',
    );
    const overrideRollback = spawnSync(
      process.execPath,
      [binPath, '--rollback', '--deploy-plan', 'docs/cli-override-deploy.md'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(overrideRollback.status, 0, `${overrideRollback.stdout}\n${overrideRollback.stderr}`);
    assert.match(overrideRollback.stdout, /已回滚/);
    assert.equal(fs.readFileSync(path.join(dir, 'override-rollback-ran.txt'), 'utf8'), '1');

    // Failed rollback exits non-zero and records deploy_failed needed-human state.
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        rollbackCommands: ['node -e "process.exit(9)"'],
      }),
    );
    const failed = spawnSync(process.execPath, [binPath, '--rollback'], { cwd: dir, encoding: 'utf8' });
    assert.notEqual(failed.status, 0);
    assert.match(`${failed.stdout}\n${failed.stderr}`, /回滚失败/);
    const failedState = loadState(dir);
    assert.equal(failedState.deployStatus, 'failed');
    assert.equal(failedState.deployNeedsHuman?.kind, 'deploy_failed');
    assert.ok(!fs.existsSync(getRunLockPath(dir)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('btw: cancelDeploy validation/merge, deterministic cancel notes, deploy downstream cleanup, and finalizeSoftResetDone reset', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(dir, makeDeployPlanText({ gate: 'auto' }));

    // validate + merge cancelDeploy.
    const staging = path.join(runtimeDir(dir), 'btw', 'staging', 'bundle-cancel');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(
      path.join(staging, 'manifest.json'),
      `${JSON.stringify({ version: 1, createdAt: new Date().toISOString(), source: 'chat', summary: 'cancel deploy', changeType: 'note_only', cancelDeploy: true }, null, 2)}\n`,
      'utf8',
    );
    const validCancel = validateBtwBundle(dir, staging, { config: resolveConfig(dir) });
    assert.equal(validCancel.ok, true, JSON.stringify(validCancel.errors));
    assert.equal(validCancel.cancelDeploy, true);
    assert.equal(validCancel.manifest.cancelDeploy, true);
    const submit = submitBtwBundle(dir, staging, { config: resolveConfig(dir) });
    assert.equal(submit.ok, true, JSON.stringify(submit.errors || []));

    const staging2 = path.join(runtimeDir(dir), 'btw', 'staging', 'bundle-bad');
    fs.mkdirSync(staging2, { recursive: true });
    fs.writeFileSync(
      path.join(staging2, 'manifest.json'),
      `${JSON.stringify({ version: 1, source: 'chat', summary: 'bad cancel', changeType: 'note_only', cancelDeploy: 'yes' }, null, 2)}\n`,
      'utf8',
    );
    const badCancel = validateBtwBundle(dir, staging2, { config: resolveConfig(dir) });
    assert.equal(badCancel.ok, false);
    assert.ok(badCancel.errors.some((e) => /cancelDeploy must be a boolean/.test(e)));

    const staging3 = path.join(runtimeDir(dir), 'btw', 'staging', 'bundle-note');
    fs.mkdirSync(staging3, { recursive: true });
    fs.writeFileSync(
      path.join(staging3, 'manifest.json'),
      `${JSON.stringify({ version: 1, source: 'chat', summary: 'second note', changeType: 'note_only', steeringNotes: ['regular note'] }, null, 2)}\n`,
      'utf8',
    );
    assert.equal(submitBtwBundle(dir, staging3, { config: resolveConfig(dir) }).ok, true);
    const merged = drainBtwInbox(dir);
    assert.equal(merged.cancelDeploy, true);
    assert.equal(merged.manifest.cancelDeploy, true);

    // Cancel via steeringNote marker.
    const cancelState = {
      status: 'running',
      completedSteps: [],
      steps: {},
      checkpoints: {},
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      deltaCycle: 0,
      deployEnabled: true,
      deployStatus: 'needs_human',
      deployNeedsHuman: { kind: 'deploy_gate' },
      deployGateApproved: true,
      liveVerifyProgress: { phase: 'verify' },
    };
    const cancelRes = applyBtwToState(
      dir,
      cancelState,
      {
        id: 'cancel-note',
        mergedIds: ['cancel-note'],
        changeType: 'note_only',
        summary: 'cancel deploy note',
        steeringNotes: ['[cancel-deploy] stop before deploy'],
      },
      { config: resolveConfig(dir), git: createGitGuard() },
    );
    assert.equal(cancelRes.ok, true, JSON.stringify(cancelRes.errors));
    assert.equal(cancelState.deployCancelledByBtw, true);
    assert.equal(cancelState.deployEnabled, false);
    assert.equal(cancelState.deployNeedsHuman, null);
    assert.equal(cancelState.deployGateApproved, false);

    const cancelCnState = {
      status: 'running',
      completedSteps: [],
      steps: {},
      checkpoints: {},
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      deltaCycle: 0,
      deployEnabled: true,
      liveVerifyProgress: { phase: 'verify' },
    };
    const cnRes = applyBtwToState(
      dir,
      cancelCnState,
      {
        id: 'cancel-cn',
        mergedIds: ['cancel-cn'],
        changeType: 'note_only',
        summary: 'cancel deploy cn',
        steeringNotes: ['取消部署'],
      },
      { config: resolveConfig(dir), git: createGitGuard() },
    );
    assert.equal(cnRes.ok, true, JSON.stringify(cnRes.errors));
    assert.equal(cancelCnState.deployCancelledByBtw, true);
    assert.equal(cancelCnState.deployEnabled, false);

    // Downstream cleanup resets deploy state/artifacts & finalizeSoftResetDone on delta_implement.
    const stalePlan = fs.readFileSync(path.join(runtimeDir(dir), 'plan.md'), 'utf8');
    writeRuntimePlan(dir, stalePlan);
    fs.writeFileSync(path.join(runtimeDir(dir), 'deploy-preview.md'), '# old preview\n', 'utf8');
    fs.writeFileSync(path.join(runtimeDir(dir), 'deploy-report.md'), '# old report\n', 'utf8');
    const cleanupState = {
      status: 'completed',
      completedSteps: ['implement', 'self_review', 'audit_1', 'report', 'publish', 'archive', 'deploy'],
      steps: { audit_1: { verdict: 'REVIEW', blockingCount: 1, actionItemsCount: 1 }, report: {}, archive: {} },
      checkpoints: { cp0: 'a1', cp1: 'b2' },
      baseCommit: 'a1',
      startedDirty: false,
      steeringCount: 0,
      steeringHistory: [],
      steeringNotes: [],
      deltaCycle: 0,
      deployEnabled: true,
      deployStatus: 'passed',
      deployCommit: 'c3',
      deployRollbackRef: 'c3',
      deploySummary: { status: 'passed' },
      deployNeedsHuman: null,
      deployGateApproved: true,
      finalizeSoftResetDone: true,
      liveVerifyProgress: { phase: 'done' },
    };
    const deltaRes = applyBtwToState(
      dir,
      cleanupState,
      {
        id: 'delta-1',
        mergedIds: ['delta-1'],
        changeType: 'delta_implement',
        summary: 'second phase',
        deltaText: 'Implement phase two incrementally.',
      },
      { config: resolveConfig(dir), git: createGitGuard() },
    );
    assert.equal(deltaRes.ok, true, JSON.stringify(deltaRes.errors));
    assert.ok(deltaRes.clearedSteps.includes('deploy'));
    assert.equal(deltaRes.action, 'delta_implement');
    assert.equal(cleanupState.deployStatus, null);
    assert.equal(cleanupState.deployCommit, null);
    assert.equal(cleanupState.deployRollbackRef, null);
    assert.equal(cleanupState.deploySummary, null);
    assert.equal(cleanupState.deployNeedsHuman, null);
    assert.equal(cleanupState.deployGateApproved, false);
    assert.equal(cleanupState.finalizeSoftResetDone, false);
    assert.equal(fs.existsSync(path.join(runtimeDir(dir), 'deploy-preview.md')), false);
    assert.equal(fs.existsSync(path.join(runtimeDir(dir), 'deploy-report.md')), false);
    assert.ok(fs.existsSync(path.join(runtimeDir(dir), 'deploy-plan.md')), 'deploy-plan.md must be preserved');

    // Stage8 consumes state.deployCancelledByBtw and skips deterministically.
    const config = resolveConfig(dir, { deploy: true, prd: false, report: false, archive: false });
    const skipState = createInitialState(config, { task: 'cancel', mode: 'from-plan', baseCommit: null, startedDirty: false });
    skipState.deployEnabled = true;
    skipState.deployCancelledByBtw = true;
    const skipResult = await runStage8Deploy({
      cwd: dir,
      config,
      state: skipState,
      logger: createLogger(dir, { silent: true }),
      git: createGitGuard(),
      isDone: () => false,
      drainBtwQueue: async () => ({ restart: false }),
      getCurrentRedactionValues: () => [],
      ensureRedactionValuesInitialized: () => {},
      ensureReviewMetrics: () => ({ sourceGuardTriggered: 0, protectedAiRestoredCount: 0 }),
      getLocalLiveExcludes: () => [],
      getVerifyInfo: () => ({ source: 'none', commands: [] }),
    });
    assert.equal(skipResult.status, 'skipped');
    assert.equal(skipResult.reason, 'cancelled_by_btw');
    assert.equal(skipState.deployStatus, 'skipped');
    assert.equal(skipState.deployEnabled, false);
    assert.equal(skipState.steps.deploy.skipped, true);
    assert.equal(skipState.steps.deploy.reason, 'cancelled_by_btw');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy runner: multi-line commands fail fast on intermediate error and shell wrappers enforce errexit', async () => {
  const dir = makeTempGitRepo();
  try {
    const posix = buildShellInvocation('sh', 'echo ok', { platform: 'linux' });
    assert.equal(posix.args[0], '-lc');
    assert.match(posix.args[1], /^set -e\n/);
    const ps = buildShellInvocation('powershell', 'echo ok', { platform: 'win32' });
    assert.match(ps.args.at(-1), /\$ErrorActionPreference = 'Stop'/);
    const multiLine = [
      'node -e "process.exit(3)"',
      'node -e "console.log(\'second-line-ran\')"',
    ].join('\n');
    const failure = await runCommandSteps(dir, [{ lang: 'sh', command: multiLine }], { timeoutMs: 30_000 });
    assert.equal(failure.ok, false);
    assert.equal(failure.failedRes.exitCode, 3);
    assert.ok(!String(failure.failedRes.stdout).includes('second-line-ran'));

    const powershellCases = [
      {
        name: 'if/else blocks',
        command: ['if ($true) {', '  Write-Output ok-if', '}', 'else {', '  Write-Output no-if', '}'].join('\n'),
        present: 'ok-if',
        absent: 'no-if',
      },
      {
        name: 'try/catch/finally blocks',
        command: [
          'try {',
          '  Write-Output ok-try',
          '}',
          'catch {',
          '  Write-Output caught',
          '}',
          'finally {',
          '  Write-Output ok-finally',
          '}',
        ].join('\n'),
        present: 'ok-try',
      },
      {
        name: 'Allman braces',
        command: ['if ($true)', '{', '  Write-Output ok-allman', '}', 'else', '{', '  Write-Output no-allman', '}'].join('\n'),
        present: 'ok-allman',
        absent: 'no-allman',
      },
      {
        name: 'multi-line brackets',
        command: ['$items = @(', "  'alpha',", "  'beta'", ')', 'Write-Output $items[', '  0', ']'].join('\n'),
        present: 'alpha',
      },
    ];
    for (const item of powershellCases) {
      const res = await runCommandSteps(dir, [{ lang: 'powershell', command: item.command }], {
        timeoutMs: 30_000,
      });
      assert.equal(res.ok, true, `${item.name} failed: ${res.failedRes?.stderr || ''}`);
      assert.ok(res.results[0].stdout.includes(item.present), `${item.name} output missing ${item.present}`);
      if (item.absent) {
        assert.ok(!res.results[0].stdout.includes(item.absent), `${item.name} must not run ${item.absent}`);
      }
    }
    const psMultiLine = [
      'node -e "process.exit(4)"',
      "node -e \"Write-Output 'ps-second-ran'\"",
    ].join('\n');
    const psFailure = await runCommandSteps(dir, [{ lang: 'powershell', command: psMultiLine }], {
      timeoutMs: 30_000,
    });
    assert.equal(psFailure.ok, false);
    assert.equal(psFailure.failedRes.exitCode, 4);
    assert.ok(!String(psFailure.failedRes.stdout).includes('ps-second-ran'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy engine: standalone explicit deploy plan path works without runtime plan.md', async () => {
  const dir = makeTempGitRepo();
  try {
    const rel = 'docs/release-deploy.md';
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'standalone-deploy-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
      rel,
    );
    execFileSync('git', ['add', rel], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add standalone deploy plan'], { cwd: dir, stdio: 'ignore' });
    assert.equal(fs.existsSync(path.join(runtimeDir(dir), 'plan.md')), false);
    const result = await runDeployEngine({ cwd: dir, planPath: rel, config: resolveConfig(dir) });
    assert.equal(result.status, 'passed', JSON.stringify(result.errors));
    assert.equal(fs.existsSync(path.join(dir, 'standalone-deploy-ran.txt')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy preflight: production custom deploy plan is not excluded from clean-tree check', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    const customRel = 'docs/prod-deploy.md';
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true, deployPlanFile: customRel }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        environment: 'production',
        gate: 'gated',
        requireCleanTree: true,
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'prod-dirty-ran.txt\',\'1\')"'],
      }),
      customRel,
    );
    execFileSync('git', ['add', customRel], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add prod deploy plan'], { cwd: dir, stdio: 'ignore' });
    fs.appendFileSync(path.join(dir, customRel), '\n# uncommitted edit\n', 'utf8');
    const result = await runDeployEngine({ cwd: dir, config: resolveConfig(dir, { deploy: true }) });
    assert.equal(result.ok, false);
    assert.equal(result.blockedKind, 'deploy_dirty_tree');
    assert.equal(fs.existsSync(path.join(dir, 'prod-dirty-ran.txt')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stage2: btw cancelled deploy disables pre-implement deploy gate', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    const config = resolveConfig(dir, { deploy: true, maxRefineRounds: 0, prd: false });
    const makeCtx = (cancelled) => {
      const state = createInitialState(config, {
        task: 't',
        mode: 'from-plan',
        baseCommit: null,
        startedDirty: false,
      });
      state.deployEnabled = true;
      state.deployCancelledByBtw = cancelled;
      return {
        cwd: dir,
        config,
        state,
        logger: { info() {}, warn() {}, err() {}, ok() {}, step() {}, block() {} },
        planPath: path.join(runtimeDir(dir), 'plan.md'),
        getPlanText: () => fs.readFileSync(path.join(runtimeDir(dir), 'plan.md'), 'utf8'),
        drainBtwQueue: async () => ({ restart: false }),
        isDone: () => false,
      };
    };
    const cancelled = await runStage2Refine(makeCtx(true));
    assert.equal(cancelled.restart, false);
    const blockedCtx = makeCtx(false);
    await assert.rejects(() => runStage2Refine(blockedCtx), /Deploy plan is not ready/i);
    assert.equal(blockedCtx.state.deployNeedsHuman?.kind, 'deploy_plan_blocked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stage2: refine_1_neo can revise uncommitted Stage A custom deploy plan without source guard', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    const customRel = 'docs/deploy-plan.md';
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true, deployPlanFile: customRel }));
    writeDeployPlan(dir, makeDeployPlanText({ notes: 'Contains [TODO] placeholder' }), customRel);
    const config = resolveConfig(dir, {
      deploy: true,
      maxRefineRounds: 1,
      prd: false,
      report: false,
      archive: false,
    });
    let refineAnswerCalls = 0;
    const { deps } = makeFakePipelineDeps(dir, {
      opencode: async (opts) => {
        if (opts.title?.startsWith('Super-Orch refine-ask')) {
          return { sessionId: 'ses_ask', text: 'NO_QUESTIONS', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch implement') {
          return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title?.startsWith('Super-Orch self-review')) {
          return { sessionId: 'ses_self', text: 'clean', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 'ses_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async (opts) => {
        if (opts.schemaName === 'refine-answer-r1') {
          refineAnswerCalls += 1;
          writeDeployPlan(
            dir,
            makeDeployPlanText({
              gate: 'auto',
              deployCommands: ['node -e "console.log(\'refine-deploy-ok\')"'],
              healthCommands: ['node -e "console.log(\'refine-health-ok\')"'],
            }),
            customRel,
          );
          return {
            text: 'ok',
            structuredOutput: {
              locked: true,
              open_count: 0,
              summary: 'deploy plan fixed',
              needs_human: false,
            },
            conversationId: 'conv_refine',
            durationSec: 1,
            usage: { total_tokens: 10 },
          };
        }
        fs.writeFileSync(path.join(runtimeDir(dir), 'review-1.md'), '# Audit 1\n\nLGTM\n', 'utf8');
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'clean',
            key_issues: [],
          },
          conversationId: 'conv_audit',
          durationSec: 1,
          usage: { total_tokens: 10 },
        };
      },
    });
    const out = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    const state = out.state;
    assert.equal(refineAnswerCalls, 1);
    assert.equal(Number(state.reviewMetrics?.sourceGuardTriggered || 0), 0);
    assert.equal(state.steps.refine_1_neo?.locked, true);
    assert.match(fs.readFileSync(path.join(dir, customRel), 'utf8'), /refine-health-ok/);
    assert.equal(state.deployStatus, 'passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: gated clean-tree deploy keeps formal report clean through dirty_tree and gate pauses, then updates it on passed', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'gated',
        requireCleanTree: true,
        deployCommands: ['node -e "require(\'fs\').appendFileSync(\'gated-e2e-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    const config = resolveConfig(dir, {
      deploy: true,
      // Disable finalize auto-commit so the deploy clean-tree gate can observe the dirty worktree.
      autoCommit: false,
      maxRefineRounds: 0,
      prd: false,
      report: true,
      reportDir: 'docs/dev-reports',
      archive: true,
      slug: 'deploy-e2e-gate',
    });
    const git = createGitGuard();
    const { deps } = makeFakePipelineDeps(dir, {
      opencode: async (opts) => {
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const gatedFeature = () => 99;\n', 'utf8');
          return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch report') {
          const reportPath = path.join(runtimeDir(dir), 'report.md');
          fs.mkdirSync(path.dirname(reportPath), { recursive: true });
          fs.writeFileSync(reportPath, '# 开发报告\n\n## 1. 背景与目标\nGated deploy E2E\n', 'utf8');
          return { sessionId: 'ses_report', text: 'written', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 'ses_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
      agy: async () => {
        fs.writeFileSync(path.join(runtimeDir(dir), 'review-1.md'), '# Audit 1\n\nLGTM\n', 'utf8');
        return {
          text: 'ok',
          structuredOutput: {
            verdict: 'APPROVE',
            blocking_count: 0,
            action_items_count: 0,
            summary: 'clean',
            key_issues: [],
          },
          conversationId: 'conv',
          durationSec: 1,
          usage: { total_tokens: 10 },
        };
      },
    });

    await assert.rejects(
      () => runPipeline({ cwd: dir, config, mode: 'from-plan', deps }),
      /clean working tree|deploy_dirty_tree/i,
    );
    let state = loadState(dir);
    assert.equal(state.deployNeedsHuman?.kind, 'deploy_dirty_tree');
    assert.ok(state.formalReportPath);
    const formalAbs = path.isAbsolute(state.formalReportPath)
      ? state.formalReportPath
      : path.join(dir, state.formalReportPath);
    assert.equal(fs.existsSync(formalAbs), true);
    assert.ok(!fs.readFileSync(formalAbs, 'utf8').includes(DEPLOY_SECTION_MARKER));

    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'manual commit before gate'], { cwd: dir, stdio: 'ignore' });

    await assert.rejects(
      () => runPipeline({ cwd: dir, config, resume: true, deps }),
      /Deploy gate requires approval/i,
    );
    state = loadState(dir);
    assert.equal(state.deployNeedsHuman?.kind, 'deploy_gate');
    assert.equal(state.deployGateApproved, false);
    assert.equal(git.getStatusShort(dir), '', 'working tree must stay clean at deploy_gate pause');
    assert.ok(
      !fs.readFileSync(formalAbs, 'utf8').includes(DEPLOY_SECTION_MARKER),
      'formal report must stay clean at deploy_gate pause',
    );

    const finalRes = await runPipeline({ cwd: dir, config, resume: true, deps });
    state = finalRes.state;
    assert.equal(state.status, 'completed');
    assert.equal(state.deployStatus, 'passed');
    assert.equal(state.deployGateApproved, false);
    assert.equal(fs.readFileSync(path.join(dir, 'gated-e2e-ran.txt'), 'utf8'), '1');
    const formalText = fs.readFileSync(formalAbs, 'utf8');
    assert.equal((formalText.match(new RegExp(DEPLOY_SECTION_MARKER, 'g')) || []).length, 1);
    assert.match(formalText, /部署通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --status exposes full deploy fields', () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    const state = createInitialState(resolveConfig(dir), {
      task: 'status deploy',
      mode: 'from-plan',
      baseCommit: null,
      startedDirty: false,
    });
    state.status = 'needs_human';
    state.deployEnabled = true;
    state.deployStatus = 'failed';
    state.deployTarget = 'production';
    state.deployCommit = 'd'.repeat(40);
    state.deployRollbackRef = 'd'.repeat(40);
    state.deployGateApproved = true;
    state.deployNeedsHuman = { kind: 'deploy_failed', failedStage: 'health' };
    state.deploySummary = { status: 'failed', failedStage: 'health' };
    state.deployCancelledByBtw = false;
    saveState(dir, state);
    const res = spawnSync(process.execPath, [binPath, '--status'], { cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const json = JSON.parse(res.stdout.trim());
    assert.equal(json.deployEnabled, true);
    assert.equal(json.deployStatus, 'failed');
    assert.equal(json.deployTarget, 'production');
    assert.equal(json.deployCommit, 'd'.repeat(40));
    assert.equal(json.deployRollbackRef, 'd'.repeat(40));
    assert.equal(json.deployGateApproved, true);
    assert.equal(json.deployNeedsHuman.kind, 'deploy_failed');
    assert.equal(json.deploySummary.status, 'failed');
    assert.equal(json.deployCancelledByBtw, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy engine: gated approval is bound to the commit/plan fingerprint', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'gated',
        deployCommands: ['node -e "console.log(\'gated-fp-ok\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    const config = resolveConfig(dir, { deploy: true });
    const first = await runDeployEngine({ cwd: dir, config });
    assert.equal(first.status, 'gate');
    assert.ok(first.approvalFingerprint, 'gate result must include approval fingerprint');
    const stale = await runDeployEngine({
      cwd: dir,
      config,
      approved: true,
      approvedFingerprint: 'stale-approval-token',
    });
    assert.equal(stale.status, 'gate', 'mismatched approval token must re-gate');
    assert.equal(stale.ok, false);
    const valid = await runDeployEngine({
      cwd: dir,
      config,
      approved: true,
      approvedFingerprint: first.approvalFingerprint,
    });
    assert.equal(valid.status, 'passed', JSON.stringify(valid.errors));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeStage8Ctx(dir, config, state, git) {
  return {
    cwd: dir,
    config,
    state,
    logger: createLogger(dir, { silent: true }),
    git,
    isDone: (stepName) => state.completedSteps.includes(stepName),
    drainBtwQueue: async () => ({ restart: false }),
    getCurrentRedactionValues: () => [],
    ensureRedactionValuesInitialized: () => {},
    ensureReviewMetrics: () => ({ sourceGuardTriggered: 0, protectedAiRestoredCount: 0 }),
    getLocalLiveExcludes: () => [],
    getVerifyInfo: () => ({ source: 'none', commands: [] }),
  };
}

test('stage8: skipped deploy can be executed on resume and --no-deploy overrides a passed deploy', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'resumed-deploy.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    const git = createGitGuard();
    const config = resolveConfig(dir, { deploy: true, prd: false, report: false, archive: false });
    const state = createInitialState(config, { task: 'resume-deploy', mode: 'from-plan', baseCommit: null, startedDirty: false });
    state.deployEnabled = true;
    state.deployStatus = 'skipped';
    state.deployCommit = null;
    state.completedSteps = ['deploy'];
    state.steps = { deploy: { skipped: true, reason: 'deploy_disabled' } };
    state.currentStep = 'deploy';
    const resumed = await runStage8Deploy(makeStage8Ctx(dir, config, state, git));
    assert.equal(resumed.status, 'passed', JSON.stringify(resumed));
    assert.equal(state.deployStatus, 'passed');
    assert.equal(fs.readFileSync(path.join(dir, 'resumed-deploy.txt'), 'utf8'), '1');

    const overrideConfig = resolveConfig(dir, { deploy: false, prd: false, report: false, archive: false });
    const passedState = createInitialState(overrideConfig, { task: 'deploy-off', mode: 'from-plan', baseCommit: null, startedDirty: false });
    passedState.deployEnabled = true;
    passedState.deployStatus = 'passed';
    passedState.deployCommit = 'a'.repeat(40);
    passedState.completedSteps = ['deploy'];
    passedState.steps = { deploy: { status: 'passed' } };
    fs.writeFileSync(path.join(runtimeDir(dir), 'deploy-preview.md'), '# stale preview\n', 'utf8');
    fs.writeFileSync(path.join(runtimeDir(dir), 'deploy-report.md'), '# stale report\n', 'utf8');
    const skipped = await runStage8Deploy(makeStage8Ctx(dir, overrideConfig, passedState, git));
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.reason, 'deploy_disabled');
    assert.equal(passedState.deployStatus, 'skipped');
    assert.equal(passedState.deployCommit, null);
    assert.equal(fs.existsSync(path.join(runtimeDir(dir), 'deploy-preview.md')), false);
    assert.equal(fs.existsSync(path.join(runtimeDir(dir), 'deploy-report.md')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --rollback refuses runs that never deployed', () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        rollbackCommands: ['node -e "require(\'fs\').writeFileSync(\'should-not-rollback.txt\',\'1\')"'],
      }),
    );
    const state = createInitialState(resolveConfig(dir, { deploy: true }), {
      task: 'never-deployed',
      mode: 'from-plan',
      baseCommit: null,
      startedDirty: false,
    });
    state.status = 'paused';
    state.deployStatus = null;
    saveState(dir, state);
    const res = spawnSync(process.execPath, [binPath, '--rollback'], { cwd: dir, encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}\n${res.stderr}`, /Refusing to roll back/i);
    assert.equal(fs.existsSync(path.join(dir, 'should-not-rollback.txt')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline: autoCommit + deploy commits deploy result docs and leaves a clean worktree', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeDeployPlan(
      dir,
      makeDeployPlanText({
        gate: 'auto',
        deployCommands: ['node -e "console.log(\'deploy-ok\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    const config = resolveConfig(dir, {
      deploy: true,
      maxRefineRounds: 0,
      prd: false,
      report: true,
      reportDir: 'docs/dev-reports',
      archive: true,
      slug: 'deploy-autocommit',
    });
    const { deps, git } = makeFakePipelineDeps(dir, {
      opencode: async (opts) => {
        if (opts.title === 'Super-Orch implement') {
          fs.appendFileSync(path.join(dir, 'app.js'), 'export const deployedFeature = () => 7;\n', 'utf8');
          return { sessionId: 'ses_impl', text: 'implemented', durationSec: 1, usage: { total_tokens: 10 } };
        }
        if (opts.title === 'Super-Orch report') {
          const reportPath = path.join(runtimeDir(dir), 'report.md');
          fs.mkdirSync(path.dirname(reportPath), { recursive: true });
          fs.writeFileSync(reportPath, '# 开发报告\n\n## 1. 背景与目标\nDeploy autocommit\n', 'utf8');
          return { sessionId: 'ses_report', text: 'written', durationSec: 1, usage: { total_tokens: 10 } };
        }
        return { sessionId: 'ses_other', text: 'ok', durationSec: 1, usage: { total_tokens: 10 } };
      },
    });
    const res = await runPipeline({ cwd: dir, config, mode: 'from-plan', deps });
    const state = res.state;
    assert.equal(state.status, 'completed');
    assert.equal(state.deployStatus, 'passed');
    assert.ok(state.finalCommit);
    assert.ok(state.deployResultCommit, 'deploy result docs must be committed after deploy');
    assert.equal(git.getStatusShort(dir), '', 'worktree must be clean after deploy result commit');
    const formalAbs = path.isAbsolute(state.formalReportPath)
      ? state.formalReportPath
      : path.join(dir, state.formalReportPath);
    assert.match(fs.readFileSync(formalAbs, 'utf8'), new RegExp(DEPLOY_SECTION_MARKER));
    const subject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(subject, 'docs(deploy-autocommit): record deploy result');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
