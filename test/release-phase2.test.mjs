import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_DEPLOY_CONFIG,
  computeDeployApprovalFingerprint,
  generateReleaseId,
  initDeployAssets,
  inspectDeployPlan,
  inspectDeployPlanIndex,
  loadDeployConfig,
  loadDeployEnvLayers,
  mergeDeployPlanLayers,
  normalizeDeployConfig,
  normalizeReleasePlanText,
  refreshDeployArchiveCopies,
  renderDeployTemplateVariables,
  resolveDeployCommandEnv,
  resolveDeployEnvironmentConfig,
  runDeployEngine,
  runDeployRollback,
  runReleaseExecute,
  runReleasePlan,
  runReleaseRollback,
  validateDeployAssetRelPath,
  validateDeployPlanRelPath,
  getReleaseHistory,
  getReleaseStatus,
  computeReleasePlanFingerprint,
} from '../src/deploy.mjs';
import { resolveConfig } from '../src/config.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import { createInitialState, createLogger, getRunLockPath, loadState, saveState } from '../src/state.mjs';
import { parseArgs, printHelp } from '../src/cli/args.mjs';
import { handleReleaseCli } from '../src/cli/release-cli.mjs';
import {
  buildDeployProtectedSnapshotEntries,
  runStage8Deploy,
} from '../src/pipeline/stages/stage8-deploy.mjs';
import { getGitInfoExcludeEntries, getLocalDeployExcludePaths } from '../src/paths.mjs';
import { makeTempGitRepo } from './helpers/core-helpers.mjs';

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
  fs.writeFileSync(path.join(runtimeDir(dir), 'plan.md'), text, 'utf8');
}

function writeFileRel(dir, rel, content) {
  const abs = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function git(dir, args, opts = {}) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function commitAll(dir, msg = 'test commit') {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--no-verify', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function makePlanText({ deployEnabled = true, deployPlanFile = null } = {}) {
  const deployBody = deployEnabled
    ? `- **Enabled**: true${deployPlanFile ? `\n- **Deploy Plan File**: ${deployPlanFile}` : ''}`
    : 'none';
  return [
    '# Super-Orch Task Plan',
    '## Goal',
    'Deploy test',
    '## Scope & Files',
    '- `app.js`',
    '## Approach',
    'Deterministic.',
    '## Replan Triggers',
    'none',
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
    '1. Test plan.',
    '',
  ].join('\n');
}

function makeDeployPlanText({
  environment = 'staging',
  profile = null,
  gate = 'gated',
  requireCleanTree = true,
  branchConstraint = 'none',
  riskLevel = 'low',
  aiDiagnose = false,
  envLines = [],
  deployCommands = ['node -e "console.log(\'deploy-ok\')"'],
  healthCommands = ['node -e "console.log(\'health-ok\')"'],
  aiCheck = null,
  rollbackCommands = ['node -e "console.log(\'rollback-ok\')"'],
  notes = 'Monitor logs.',
  includeProfile = null,
  section2 = '- mock release change',
} = {}) {
  const metadata = ['# Deploy Plan', ''];
  if (profile || includeProfile) metadata.push(`- **Profile**: ${profile || includeProfile}`);
  metadata.push(
    `- **Environment**: ${environment}`,
    `- **Gate**: ${gate}`,
    `- **RequireCleanTree**: ${String(Boolean(requireCleanTree))}`,
    `- **BranchConstraint**: ${branchConstraint}`,
    `- **RiskLevel**: ${riskLevel}`,
    `- **AiDiagnose**: ${Boolean(aiDiagnose)}`,
    '',
  );
  const lines = [
    ...metadata,
    '## 1. Targets & Preconditions',
    ...(envLines.length > 0 ? envLines : ['- target staging mock']),
    '',
    '## 2. Release & Data Changes',
    section2,
    '',
    '## 3. Deploy Commands',
  ];
  for (const cmd of deployCommands) lines.push('```sh', cmd, '```', '');
  if (deployCommands.length === 0) lines.push('');
  lines.push('## 4. Health Check / Smoke');
  for (const cmd of healthCommands) lines.push('```sh', cmd, '```', '');
  if (healthCommands.length === 0) lines.push('');
  if (aiCheck) lines.push(`AI Check: ${aiCheck}`);
  lines.push('', '## 5. Rollback Commands');
  for (const cmd of rollbackCommands) lines.push('```sh', cmd, '```', '');
  if (rollbackCommands.length === 0) lines.push('');
  lines.push('', '## 6. Post-Deploy Notes', notes, '');
  return lines.join('\n');
}

function writeDeployAsset(dir, rel, content) {
  return writeFileRel(dir, `.super-orch/deploy/${rel}`, content);
}

function initCommittedAssets(dir, { config = null, base = null, profiles = null } = {}) {
  const res = initDeployAssets(dir);
  if (config) writeDeployAsset(dir, 'config.json', `${JSON.stringify(config, null, 2)}\n`);
  if (base) writeDeployAsset(dir, 'base.md', base);
  if (profiles) {
    for (const [name, text] of Object.entries(profiles)) {
      writeDeployAsset(dir, `profiles/${name}.md`, text);
    }
  }
  commitAll(dir, 'chore: add deploy assets');
  return res;
}

test('deploy phase2: asset init idempotency, path validation, config normalization, releaseId and exclusions', () => {
  const dir = makeTempGitRepo();
  try {
    const first = initDeployAssets(dir);
    assert.equal(first.ok, true);
    assert.equal(first.createdCount, 13);
    assert.ok(first.created.includes('.super-orch/deploy/config.json'));
    assert.ok(first.created.includes('.super-orch/deploy/base.md'));
    assert.ok(first.created.includes('.super-orch/deploy/profiles/dev.md'));
    assert.ok(first.created.includes('.super-orch/deploy/profiles/staging.md'));
    assert.ok(first.created.includes('.super-orch/deploy/profiles/prod.md'));
    assert.ok(first.created.includes('.super-orch/deploy/releases/ledger.jsonl'));
    assert.ok(first.created.includes('.super-orch/deploy/local/dev.local.env'));

    writeDeployAsset(dir, 'base.md', '# custom base\n');
    const second = initDeployAssets(dir);
    assert.equal(second.createdCount, 0);
    assert.equal(second.skippedCount, 13);
    assert.equal(fs.readFileSync(path.join(dir, '.super-orch', 'deploy', 'base.md'), 'utf8'), '# custom base\n');

    const excludeText = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
    assert.match(excludeText, /^\.super-orch\/runtime\/$/m);
    assert.match(excludeText, /^\.super-orch\/deploy\/local\/$/m);
    assert.ok(!excludeText.includes('.super-orch/deploy/releases'));
    assert.deepEqual(getGitInfoExcludeEntries(dir), [
      '.super-orch/runtime/',
      '.super-orch/live-tests/local/',
      '.super-orch/deploy/local/',
    ]);
    assert.deepEqual(getLocalDeployExcludePaths(dir), [
      '.super-orch/deploy/local',
      '.super-orch/deploy/releases',
    ]);

    assert.equal(validateDeployAssetRelPath(dir, '../escape.md').valid, false);
    assert.equal(validateDeployAssetRelPath(dir, '/abs/deploy.md').valid, false);
    assert.equal(validateDeployAssetRelPath(dir, '.super-orch/runtime/evil.md').valid, false);
    assert.equal(validateDeployAssetRelPath(dir, '.super-orch/deploy/local/dev.local.env').valid, false);
    assert.equal(validateDeployAssetRelPath(dir, '.super-orch/deploy/base.md').valid, true);
    assert.equal(validateDeployPlanRelPath(dir, '.super-orch/deploy/local/dev.local.env').valid, false);

    const rawAlias = {
      defaultEnv: 'prod',
      aiSummaryModel: 'opencode-go/deepseek-v4.1-flash',
      aiSummaryEffort: 'high',
      priorEnv: 'dev',
      requirePriorEnv: true,
      autoTag: true,
      tagPattern: 'release/{{ENV}}/{{RELEASE_ID}}',
      environments: {
        prod: { profile: 'prod' },
        staging: { profile: 'staging', priorEnv: 'dev', requirePriorEnv: false },
      },
    };
    const normalized = normalizeDeployConfig(rawAlias);
    assert.equal(normalized.defaultEnv, 'prod');
    assert.equal(normalized.autoTag, true);
    assert.equal(normalized.tagPattern, 'release/{{ENV}}/{{RELEASE_ID}}');
    assert.equal(normalized.aiSummary.model, 'opencode-go/deepseek-v4.1-flash');
    assert.equal(normalized.aiSummary.effort, 'high');
    const prodEnv = resolveDeployEnvironmentConfig(normalized, 'prod');
    assert.equal(prodEnv.profile, 'prod');
    assert.equal(prodEnv.priorEnv, 'dev');
    assert.equal(prodEnv.requirePriorEnv, true);
    assert.equal(prodEnv.autoTag, true);
    assert.equal(prodEnv.tagPattern, 'release/{{ENV}}/{{RELEASE_ID}}');
    const stagingEnv = resolveDeployEnvironmentConfig(normalized, 'staging');
    assert.equal(stagingEnv.requirePriorEnv, false);
    assert.equal(stagingEnv.priorEnv, 'dev');
    assert.equal(stagingEnv.autoTag, true);
    assert.equal(stagingEnv.aiSummary.model, 'opencode-go/deepseek-v4.1-flash');

    writeDeployAsset(dir, 'config.json', `${JSON.stringify(rawAlias, null, 2)}\n`);
    const loaded = loadDeployConfig(dir);
    assert.equal(loaded.errors.length, 0);
    assert.equal(resolveDeployEnvironmentConfig(loaded, 'prod').requirePriorEnv, true);
    assert.equal(resolveDeployEnvironmentConfig(loaded, 'prod').aiSummary.effort, 'high');

    const fixedNow = new Date('2026-12-24T10:11:12');
    const commit = 'abcdef0123456789abcdef0123456789abcdef01';
    const id0 = generateReleaseId({ now: fixedNow, commit });
    assert.match(id0, /^20261224-101112-abcdef0$/);
    const id1 = generateReleaseId({ now: fixedNow, commit, existingIds: [id0] });
    assert.equal(id1, `${id0}-2`);
    assert.ok(/^[A-Za-z0-9._-]+$/.test(id1));

    assert.equal(DEFAULT_DEPLOY_CONFIG.autoTag, false);
    assert.equal(DEFAULT_DEPLOY_CONFIG.tagPattern, 'deploy/{{ENV}}/{{RELEASE_ID}}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: template inheritance, env requirements keyed merge, whitelist variables, and Profile task composition', () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    const commit = git(dir, ['rev-parse', 'HEAD']);
    const branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    fs.writeFileSync(
      path.join(runtimeDir(dir), 'state.json'),
      JSON.stringify({ runId: 'run-unified-123' }),
      'utf8',
    );
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));

    const base = makeDeployPlanText({
      environment: 'staging',
      gate: 'gated',
      requireCleanTree: true,
      riskLevel: 'low',
      branchConstraint: 'main',
      envLines: ['- env: BASE_KEY (required, plain) — base key description'],
      deployCommands: ['echo base-deploy'],
      healthCommands: ['echo base-health'],
      rollbackCommands: ['echo base-rollback'],
      notes: 'Base notes inherited.',
      section2: '- Release {{ENV}} at {{COMMIT}} on {{BRANCH}} id={{RELEASE_ID}}',
    });
    const profile = [
      '# Profile staging',
      '',
      '- **Environment**: staging',
      '- **BranchConstraint**: release/*',
      '',
      '## 1. Targets & Preconditions',
      '- profile precondition note',
      '- env: BASE_KEY (optional, plain) — overridden base key',
      '- env: PROFILE_SECRET (required, secret) — profile secret',
      '',
      '## 3. Deploy Commands',
      '```sh',
      'echo profile-deploy {{ENV}} {{COMMIT}} {{BRANCH}} {{RELEASE_ID}}',
      '```',
      '',
      '## 5. Rollback Commands',
      '```sh',
      'echo profile-rollback',
      '```',
      '',
    ].join('\n');
    const taskPlan = [
      '# Task overrides',
      '',
      '- **Profile**: staging',
      '- **Environment**: staging',
      '',
      '## 1. Targets & Preconditions',
      '- task precondition override',
      '- env: BASE_KEY (optional, plain) — task overrides base key',
      '- env: TASK_KEY (optional, plain) — task extra key',
      '',
      '## 5. Rollback Commands',
      '```sh',
      'echo task-rollback',
      '```',
      '',
    ].join('\n');

    writeDeployAsset(dir, 'base.md', base);
    writeDeployAsset(dir, 'profiles/staging.md', profile);
    const deployPlanRel = '.super-orch/runtime/deploy-plan.md';
    writeFileRel(dir, deployPlanRel, taskPlan);

    const info = inspectDeployPlan(dir, makePlanText({ deployEnabled: true }), resolveConfig(dir, { deploy: true }));
    assert.equal(info.ready, true, JSON.stringify(info.errors));
    assert.equal(info.metadata.profile, 'staging');
    assert.equal(info.metadata.environment, 'staging');
    assert.equal(info.metadata.branchConstraint, 'release/*');
    assert.deepEqual(
      info.envRequirements.map((item) => [item.key, item.required, item.secret]),
      [
        ['BASE_KEY', false, false],
        ['PROFILE_SECRET', true, true],
        ['TASK_KEY', false, false],
      ],
    );
    assert.match(info.releaseChanges, /Release staging at (?:[0-9a-f]{40}|run-)?/);
    assert.match(info.releaseChanges, new RegExp(`at ${commit} on ${branch}`));
    assert.match(info.releaseChanges, /id=run-unified-123/);
    assert.equal(info.deployCommands.length, 1);
    assert.equal(
      info.deployCommands[0].command,
      `echo profile-deploy staging ${commit} ${branch} run-unified-123`,
    );
    assert.equal(info.healthCommands[0].command, 'echo base-health');
    assert.match(info.rollbackCommands[0].command, /task-rollback/);
    assert.match(info.sections.found.join(','), /targets/);
    assert.deepEqual(info.sections.missing, []);

    // Unknown variable blocked.
    writeFileRel(
      dir,
      deployPlanRel,
      taskPlan.replace('echo task-rollback', 'echo task-rollback {{UNKNOWN_VAR}}'),
    );
    const unknownInfo = inspectDeployPlan(dir, makePlanText({ deployEnabled: true }), resolveConfig(dir, { deploy: true }));
    assert.equal(unknownInfo.ready, false);
    assert.ok(unknownInfo.errors.some((err) => /unknown placeholder variable/i.test(err)));

    // Task Environment override to production still enforces double hard-lock after merge.
    writeFileRel(
      dir,
      deployPlanRel,
      [
        '# Task overrides',
        '- **Profile**: staging',
        '- **Environment**: production',
        '- **Gate**: auto',
        '- **RequireCleanTree**: false',
        '',
        '## 6. Post-Deploy Notes',
        'Production override.',
      ].join('\n'),
    );
    const prodInfo = inspectDeployPlan(dir, makePlanText({ deployEnabled: true }), resolveConfig(dir, { deploy: true }));
    assert.equal(prodInfo.ready, false);
    assert.equal(prodInfo.metadata.environment, 'production');
    assert.equal(prodInfo.isProductionOrHighRisk, true);
    assert.equal(prodInfo.effectiveGate, 'gated');
    assert.equal(prodInfo.effectiveRequireCleanTree, true);
    assert.ok(prodInfo.errors.some((err) => /Gate: auto/.test(err)));
    assert.ok(prodInfo.errors.some((err) => /RequireCleanTree: false/.test(err)));

    // Missing profile template fail-closed.
    writeFileRel(dir, deployPlanRel, ['# Missing', '- **Profile**: does-not-exist', ''].join('\n'));
    const missing = inspectDeployPlan(dir, makePlanText({ deployEnabled: true }), resolveConfig(dir, { deploy: true }));
    assert.equal(missing.ready, false);
    assert.ok(missing.errors.some((err) => /profile template not found/i.test(err)));

    // Render helper rejects control chars and unknown variables.
    const renderErrors = [];
    const rendered = renderDeployTemplateVariables(
      '{{ENV}} {{BRANCH}} {{COMMIT}} {{RELEASE_ID}} {{NOPE}}',
      { envName: 'staging', environment: 'staging', branch: 'main', commit: 'a'.repeat(40), releaseId: 'rid-1' },
      { errors: renderErrors },
    );
    assert.match(rendered.text, /^staging main a{40} rid-1 \{\{NOPE\}\}$/);
    assert.ok(renderErrors.some((err) => /unknown placeholder variable/i.test(err)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: layered private env precedence, single-task Profile auto-load, and redaction', async () => {
  const worktree = makeTempGitRepo();
  const mainRepo = makeTempGitRepo();
  try {
    initCommittedAssets(worktree, {
      profiles: {
        dev: makeDeployPlanText({
          environment: 'dev',
          gate: 'auto',
          requireCleanTree: false,
          envLines: ['- env: PROFILE_KEY (required, secret) — dev profile secret'],
          deployCommands: [
            'node -e "require(\'fs\').writeFileSync(\'profile-env.txt\', process.env.PROFILE_KEY || \'\')"',
          ],
          healthCommands: ['node -e "console.log(\'health-ok\')"'],
        }),
      },
    });
    writeRuntimePlan(worktree, makePlanText({ deployEnabled: true }));

    writeFileRel(worktree, '.super-orch/runtime/live-inputs.local.env', [
      'KEY_LAYER=runtime',
      'RUNTIME_WINS=runtime',
      'SHARED_SECRET=runtime-secret-123',
      '',
    ].join('\n'));
    writeFileRel(worktree, '.super-orch/deploy/local/staging.local.env', [
      'KEY_LAYER=deploy-stage',
      'RUNTIME_WINS=deploy-stage',
      'KEY_WORKTREE=worktree-stage',
      'SHARED_SECRET=worktree-secret-123',
      'DEPLOY_STAGE_ONLY=stage-only',
      '',
    ].join('\n'));
    writeFileRel(worktree, '.super-orch/deploy/local/profiles.local.env', [
      'KEY_WORKTREE=worktree-profile',
      'WT_PROFILE_ONLY=wt-profile',
      'SHARED_SECRET=profile-secret-123',
      '',
    ].join('\n'));
    writeFileRel(mainRepo, '.super-orch/deploy/local/staging.local.env', [
      'KEY_WORKTREE=main-stage',
      'KEY_MAIN=main-stage',
      '',
    ].join('\n'));
    writeFileRel(mainRepo, '.super-orch/deploy/local/profiles.local.env', [
      'KEY_MAIN=main-profile',
      'MAIN_PROFILE_ONLY=main-profile',
      '',
    ].join('\n'));
    writeFileRel(worktree, '.super-orch/live-tests/local/profiles.local.env', [
      'LIVE_ONLY=live-profile',
      '',
    ].join('\n'));
    writeFileRel(worktree, '.super-orch/deploy/local/dev.local.env', [
      'PROFILE_KEY=dev-local-secret-456',
      '',
    ].join('\n'));

    const processEnv = {
      PATH: process.env.PATH,
      KEY_LAYER: 'os',
      KEY_WORKTREE: 'os-worktree',
      OS_ONLY: 'os-value',
    };
    const layered = loadDeployEnvLayers(worktree, {
      envName: 'staging',
      processEnv,
      extraEnv: { EXTRA_ONLY: 'extra-value', KEY_LAYER: 'extra-layer' },
      mainRepoRoot: mainRepo,
      config: resolveConfig(worktree),
    });
    assert.equal(layered.env.KEY_LAYER, 'os');
    assert.equal(layered.env.KEY_WORKTREE, 'os-worktree');
    assert.equal(layered.env.OS_ONLY, 'os-value');
    assert.equal(layered.env.EXTRA_ONLY, 'extra-value');
    assert.equal(layered.env.RUNTIME_WINS, 'runtime');
    assert.equal(layered.env.DEPLOY_STAGE_ONLY, 'stage-only');
    assert.equal(layered.env.WT_PROFILE_ONLY, 'wt-profile');
    assert.equal(layered.env.KEY_MAIN, 'main-stage');
    assert.equal(layered.env.MAIN_PROFILE_ONLY, 'main-profile');
    assert.equal(layered.env.LIVE_ONLY, 'live-profile');
    assert.equal(layered.env.SHARED_SECRET, 'runtime-secret-123');
    assert.ok(layered.redactValues.includes('runtime-secret-123'));
    assert.ok(layered.redactValues.includes('worktree-secret-123'));
    assert.ok(layered.redactValues.includes('profile-secret-123'));

    const envCtx = resolveDeployCommandEnv(
      worktree,
      {
        metadata: { environment: 'staging', profile: null },
        envRequirements: [
          { key: 'DEPLOY_STAGE_ONLY', required: true, secret: false, description: '' },
          { key: 'MISSING_KEY', required: true, secret: true, description: '' },
        ],
      },
      resolveConfig(worktree),
      { processEnv, envName: 'staging', mainRepoRoot: mainRepo },
    );
    assert.deepEqual(envCtx.missingEnvKeys, ['MISSING_KEY']);
    assert.equal(envCtx.extraEnv.DEPLOY_STAGE_ONLY, 'stage-only');
    assert.ok(envCtx.redactValues.includes('worktree-secret-123'));

    // Single-task Profile auto-loads deploy/local/<env>.local.env without explicit envName.
    writeFileRel(worktree, '.super-orch/runtime/deploy-plan.md', [
      '# Deploy Plan',
      '- **Profile**: dev',
      '- **Environment**: dev',
      '',
      '## 1. Targets & Preconditions',
      '- env: PROFILE_KEY (required, secret) — dev profile secret',
      '',
      '## 2. Release & Data Changes',
      '- profile dev release',
      '',
      '## 3. Deploy Commands',
      '```sh',
      'node -e "require(\'fs\').writeFileSync(\'profile-env.txt\', process.env.PROFILE_KEY || \'\')"',
      '```',
      '',
      '## 4. Health Check / Smoke',
      '```sh',
      'node -e "console.log(\'health-ok\')"',
      '```',
      '',
      '## 5. Rollback Commands',
      '```sh',
      'echo rollback',
      '```',
      '',
      '## 6. Post-Deploy Notes',
      'dev note',
      '',
    ].join('\n'));
    const config = resolveConfig(worktree, { deploy: true, prd: false, report: false, archive: false });
    const engineRes = await runDeployEngine({ cwd: worktree, config, processEnv: { ...process.env, PROFILE_KEY: '' } });
    assert.equal(engineRes.status, 'passed', JSON.stringify(engineRes.errors));
    assert.equal(fs.readFileSync(path.join(worktree, 'profile-env.txt'), 'utf8'), 'dev-local-secret-456');
    const reportText = fs.readFileSync(engineRes.reportPath, 'utf8');
    assert.ok(!reportText.includes('dev-local-secret-456'));

    // Failing command echoing protected secret is redacted in report.
    fs.rmSync(path.join(worktree, 'profile-env.txt'), { force: true });
    writeFileRel(worktree, '.super-orch/runtime/deploy-plan.md', [
      '# Deploy Plan',
      '- **Profile**: dev',
      '- **Environment**: dev',
      '',
      '## 1. Targets & Preconditions',
      '- env: PROFILE_KEY (required, secret) — dev profile secret',
      '',
      '## 2. Release & Data Changes',
      '- profile dev release',
      '',
      '## 3. Deploy Commands',
      '```sh',
      'node -e "console.error(process.env.PROFILE_KEY); process.exit(3)"',
      '```',
      '',
      '## 4. Health Check / Smoke',
      '```sh',
      'echo health',
      '```',
      '',
      '## 5. Rollback Commands',
      '```sh',
      'echo rollback',
      '```',
      '',
      '## 6. Post-Deploy Notes',
      'dev note',
      '',
    ].join('\n'));
    const failRes = await runDeployEngine({ cwd: worktree, config, processEnv: { ...process.env, PROFILE_KEY: '' } });
    assert.equal(failRes.status, 'failed');
    const failReport = fs.readFileSync(failRes.reportPath, 'utf8');
    assert.ok(!failReport.includes('dev-local-secret-456'));
    assert.match(failReport, /\[REDACTED\]/);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true });
  }
});

test('deploy phase2: release anchor fallback/ledger/tag/explicit and multi-requirement correlation', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      base: makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        deployCommands: ['echo dev-deploy'],
        healthCommands: ['echo dev-health'],
        rollbackCommands: ['echo dev-rollback'],
      }),
      profiles: {
        dev: ['# dev', '- **Environment**: dev', '- **Gate**: auto', '- **RequireCleanTree**: false', ''].join('\n'),
      },
    });
    const assetsCommit = git(dir, ['rev-parse', 'HEAD']);
    writeFileRel(dir, 'docs/prd/demo-feature.md', '# PRD demo\n');
    writeFileRel(dir, 'docs/dev-reports/2026-12-24-demo-feature.md', '# Report demo\n');
    fs.appendFileSync(path.join(dir, 'app.js'), '\nexport const demo = 1;\n', 'utf8');
    const featureCommit = commitAll(dir, 'feat: demo-feature implementation');
    writeFileRel(
      dir,
      '.super-orch/runtime/archive/20261224-1200-demo-feature/state.json',
      JSON.stringify(
        {
          slug: 'demo-feature',
          task: 'Demo feature task',
          baseCommit: assetsCommit,
          finalCommit: featureCommit,
          status: 'completed',
        },
        null,
        2,
      ),
    );
    fs.appendFileSync(path.join(dir, 'app.js'), '\nexport const unrelated = 2;\n', 'utf8');
    const unrelatedCommit = commitAll(dir, 'chore: unrelated tweak');

    const fallbackPlan = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(fallbackPlan.ok, true, JSON.stringify(fallbackPlan.errors));
    assert.equal(fallbackPlan.anchor.anchorSource, 'fallback_recent_20');
    assert.equal(fallbackPlan.anchor.fallbackUsed, true);
    assert.equal(fallbackPlan.anchorSource, 'fallback_recent_20');
    assert.equal(fallbackPlan.fallbackUsed, true);
    assert.ok(fallbackPlan.commits.some((c) => c.hash === featureCommit));
    assert.ok(fallbackPlan.commits.some((c) => c.hash === unrelatedCommit));
    const req = fallbackPlan.requirements.find((item) => item.slug === 'demo-feature');
    assert.ok(req, JSON.stringify(fallbackPlan.requirements));
    assert.ok(req.matchedCommits.includes(featureCommit));
    assert.ok(req.prdFiles.includes('docs/prd/demo-feature.md'));
    assert.ok(req.devReports.includes('docs/dev-reports/2026-12-24-demo-feature.md'));
    assert.ok(fallbackPlan.unmatchedCommits.some((c) => c.hash === unrelatedCommit));

    // Successful release writes ledger anchor for next plan.
    const firstRun = await runReleaseExecute({ cwd: dir, env: 'dev', approve: true });
    assert.equal(firstRun.status, 'passed', JSON.stringify(firstRun.errors));
    const nextCommit = (() => {
      fs.appendFileSync(path.join(dir, 'app.js'), '\nexport const next = 3;\n', 'utf8');
      return commitAll(dir, 'feat: next change');
    })();
    const ledgerPlan = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(ledgerPlan.ok, true, JSON.stringify(ledgerPlan.errors));
    assert.equal(ledgerPlan.anchor.anchorSource, 'ledger');
    assert.equal(ledgerPlan.anchor.anchorCommit, unrelatedCommit);
    assert.equal(ledgerPlan.commits.length, 1);
    assert.equal(ledgerPlan.commits[0].hash, nextCommit);

    // Explicit --since overrides and invalid ref blocks.
    const sincePlan = await runReleasePlan({ cwd: dir, env: 'dev', since: featureCommit });
    assert.equal(sincePlan.ok, true);
    assert.equal(sincePlan.anchor.anchorSource, 'explicit');
    assert.ok(sincePlan.commits.some((c) => c.hash === unrelatedCommit));
    assert.ok(sincePlan.commits.some((c) => c.hash === nextCommit));
    assert.ok(!sincePlan.commits.some((c) => c.hash === featureCommit));
    const badSince = await runReleasePlan({ cwd: dir, env: 'dev', since: 'no-such-ref-xyz' });
    assert.equal(badSince.ok, false);
    assert.match(badSince.errors.join(' '), /Invalid --since ref/i);

    // Tag anchor when no ledger record exists for env.
    const tagDir = makeTempGitRepo();
    try {
      initCommittedAssets(tagDir);
      const baseHead = git(tagDir, ['rev-parse', 'HEAD']);
      fs.appendFileSync(path.join(tagDir, 'app.js'), '\nexport const v1 = 1;\n', 'utf8');
      const taggedCommit = commitAll(tagDir, 'chore: release v1');
      git(tagDir, ['tag', 'deploy/staging/v1', taggedCommit]);
      fs.appendFileSync(path.join(tagDir, 'app.js'), '\nexport const v2 = 2;\n', 'utf8');
      const afterTag = commitAll(tagDir, 'feat: after tag');
      const tagPlan = await runReleasePlan({ cwd: tagDir, env: 'staging' });
      assert.equal(tagPlan.ok, true, JSON.stringify(tagPlan.errors));
      assert.equal(tagPlan.anchor.anchorSource, 'tag');
      assert.equal(tagPlan.anchor.anchorTag, 'deploy/staging/v1');
      assert.equal(tagPlan.anchor.anchorCommit, taggedCommit);
      assert.notEqual(tagPlan.anchor.anchorCommit, baseHead);
      assert.equal(tagPlan.commits.length, 1);
      assert.equal(tagPlan.commits[0].hash, afterTag);
    } finally {
      fs.rmSync(tagDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: dual fingerprint binding, approval single-use, drift block, failure terminal and prior-env rules', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      base: makeDeployPlanText({
        environment: 'staging',
        gate: 'gated',
        requireCleanTree: true,
        deployCommands: ['node -e "require(\'fs\').appendFileSync(\'release-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
      profiles: {
        staging: ['# staging', '- **Environment**: staging', ''].join('\n'),
      },
    });
    const commit = git(dir, ['rev-parse', 'HEAD']);
    const plan = await runReleasePlan({ cwd: dir, env: 'staging' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    const pointerPath = path.join(dir, '.super-orch', 'runtime', 'releases', `latest-staging.json`);
    const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    assert.deepEqual(Object.keys(pointer).sort(), [
      'commit',
      'deployPlanRel',
      'engineApprovalFingerprint',
      'env',
      'generatedAt',
      'planFingerprint',
      'releaseId',
      'renderedPlanRelPath',
    ]);
    assert.equal(pointer.renderedPlanRelPath, `.super-orch/runtime/releases/${pointer.releaseId}/rendered-deploy-plan.md`);
    assert.equal(plan.renderedPlanRelPath, pointer.renderedPlanRelPath);
    assert.equal(plan.planFingerprint, pointer.planFingerprint);
    assert.equal(
      plan.planFingerprint,
      computeReleasePlanFingerprint({
        commit,
        env: 'staging',
        planText: fs.readFileSync(path.join(dir, pointer.renderedPlanRelPath), 'utf8'),
      }),
    );
    assert.equal(
      plan.engineApprovalFingerprint,
      computeDeployApprovalFingerprint({
        commit,
        target: plan.planInfo.metadata.environment,
        gate: plan.planInfo.effectiveGate,
        planInfo: { ...plan.planInfo, planFileRel: pointer.renderedPlanRelPath },
      }),
    );
    const approvalPath = path.join(dir, '.super-orch', 'runtime', 'releases', pointer.releaseId, 'approval.json');
    const approval = JSON.parse(fs.readFileSync(approvalPath, 'utf8'));
    assert.equal(approval.consumed, false);
    assert.equal(approval.releaseId, pointer.releaseId);
    assert.equal(approval.planFingerprint, pointer.planFingerprint);
    assert.equal(approval.engineApprovalFingerprint, pointer.engineApprovalFingerprint);
    assert.ok(fs.existsSync(path.join(dir, '.super-orch', 'runtime', 'releases', pointer.releaseId, 'deploy-preview.md')));

    // Gate blocks without consuming approval.
    const noApprove = await runReleaseExecute({ cwd: dir, env: 'staging' });
    assert.equal(noApprove.ok, false);
    assert.equal(noApprove.status, 'blocked_gate');
    assert.equal(noApprove.blockedKind, 'approval_required');
    const ledgerPath = path.join(dir, '.super-orch', 'deploy', 'releases', 'ledger.jsonl');
    const readLedger = () =>
      fs.readFileSync(ledgerPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(readLedger().at(-1).status, 'blocked_gate');
    assert.equal(JSON.parse(fs.readFileSync(approvalPath, 'utf8')).consumed, false);
    assert.equal(fs.existsSync(path.join(dir, 'release-ran.txt')), false);

    const run = await runReleaseExecute({ cwd: dir, env: 'staging', approve: true });
    assert.equal(run.ok, true, JSON.stringify(run.errors));
    assert.equal(run.status, 'passed');
    assert.equal(run.planFingerprint, pointer.planFingerprint);
    assert.equal(run.engineApprovalFingerprint, pointer.engineApprovalFingerprint);
    assert.equal(run.ledgerRecord.status, 'passed');
    assert.equal(run.ledgerRecord.previousAnchor, plan.anchor.anchorCommit);
    assert.equal(run.ledgerRecord.anchorSource, plan.anchor.anchorSource);
    assert.equal(run.ledgerRecord.fallbackUsed, true);
    assert.equal(run.ledgerRecord.requirementCount, plan.requirementCount);
    assert.equal(JSON.parse(fs.readFileSync(approvalPath, 'utf8')).consumed, true);
    assert.match(fs.readFileSync(run.reportPath, 'utf8'), /passed/);
    assert.ok(fs.existsSync(path.join(dir, '.super-orch', 'deploy', 'releases', `${pointer.releaseId}.md`)));

    // Reusing consumed approval blocks.
    const reuse = await runReleaseExecute({ cwd: dir, env: 'staging', approve: true });
    assert.equal(reuse.status, 'blocked_gate');
    assert.equal(reuse.blockedKind, 'release_approval_consumed');
    assert.equal(readLedger().at(-1).status, 'blocked_gate');
    assert.equal(fs.readFileSync(path.join(dir, 'release-ran.txt'), 'utf8'), '1');

    // Template drift invalidates plan fingerprint.
    const plan2 = await runReleasePlan({ cwd: dir, env: 'staging' });
    assert.equal(plan2.ok, true, JSON.stringify(plan2.errors));
    writeDeployAsset(
      dir,
      'profiles/staging.md',
      ['# staging', '- **Environment**: staging', '', '## 6. Post-Deploy Notes', 'drifted note', ''].join('\n'),
    );
    const drift = await runReleaseExecute({ cwd: dir, env: 'staging', approve: true });
    assert.equal(drift.ok, false);
    assert.equal(drift.status, 'blocked_gate');
    assert.ok(drift.driftReasons.some((reason) => /drift|differs/i.test(reason)));
    assert.equal(readLedger().at(-1).status, 'blocked_gate');
    const approval2Path = path.join(dir, '.super-orch', 'runtime', 'releases', plan2.releaseId, 'approval.json');
    assert.equal(JSON.parse(fs.readFileSync(approval2Path, 'utf8')).consumed, false);

    // Restore template, create a failing deploy plan, verify failed terminal consumes approval.
    writeDeployAsset(dir, 'profiles/staging.md', ['# staging', '- **Environment**: staging', ''].join('\n'));
    writeDeployAsset(
      dir,
      'base.md',
      makeDeployPlanText({
        environment: 'staging',
        gate: 'gated',
        requireCleanTree: true,
        deployCommands: ['node -e "console.error(\'deploy boom\'); process.exit(7)"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    commitAll(dir, 'test: failing deploy template');
    const plan3 = await runReleasePlan({ cwd: dir, env: 'staging' });
    assert.equal(plan3.ok, true, JSON.stringify(plan3.errors));
    const failedRun = await runReleaseExecute({ cwd: dir, env: 'staging', approve: true });
    assert.equal(failedRun.ok, false);
    assert.equal(failedRun.status, 'failed');
    assert.equal(failedRun.failedStage, 'deploy');
    assert.equal(failedRun.approvalConsumed, true);
    assert.equal(readLedger().at(-1).status, 'failed');
    assert.match(fs.readFileSync(failedRun.reportPath, 'utf8'), /deploy boom/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Prior env warning vs hard block (approval not consumed) and recovery after prior env passes.
  const priorDir = makeTempGitRepo();
  try {
    initCommittedAssets(priorDir);
    const plan = await runReleasePlan({ cwd: priorDir, env: 'staging' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.equal(plan.priorEnvCheck.priorEnv, 'dev');
    assert.equal(plan.priorEnvCheck.satisfied, false);
    assert.equal(plan.priorEnvCheck.required, false);
    assert.ok(plan.warnings.some((w) => /Prior environment "dev"/.test(w)));
    const warnedRun = await runReleaseExecute({ cwd: priorDir, env: 'staging', approve: true });
    assert.equal(warnedRun.status, 'passed', JSON.stringify(warnedRun.errors));
    assert.ok(warnedRun.warnings.some((w) => /Prior environment "dev"/.test(w)));

    // Change config to requirePriorEnv=true, commit => new HEAD commit with no prior env pass.
    const cfg = JSON.parse(fs.readFileSync(path.join(priorDir, '.super-orch', 'deploy', 'config.json'), 'utf8'));
    cfg.environments.staging.requirePriorEnv = true;
    writeDeployAsset(priorDir, 'config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    const newCommit = (() => {
      fs.appendFileSync(path.join(priorDir, 'app.js'), '\nexport const next = 1;\n', 'utf8');
      return commitAll(priorDir, 'chore: require prior env');
    })();
    const plan2 = await runReleasePlan({ cwd: priorDir, env: 'staging' });
    assert.equal(plan2.ok, true, JSON.stringify(plan2.errors));
    assert.equal(plan2.priorEnvCheck.required, true);
    assert.equal(plan2.priorEnvCheck.satisfied, false);
    const blocked = await runReleaseExecute({ cwd: priorDir, env: 'staging', approve: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'blocked_prior_env');
    const ledgerPath = path.join(priorDir, '.super-orch', 'deploy', 'releases', 'ledger.jsonl');
    const records = fs
      .readFileSync(ledgerPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(records.at(-1).status, 'blocked_prior_env');
    const approvalPath = path.join(
      priorDir,
      '.super-orch',
      'runtime',
      'releases',
      plan2.releaseId,
      'approval.json',
    );
    assert.equal(JSON.parse(fs.readFileSync(approvalPath, 'utf8')).consumed, false);

    // Publish dev for same commit; staging approval remains reusable.
    const devPlan = await runReleasePlan({ cwd: priorDir, env: 'dev' });
    assert.equal(devPlan.ok, true, JSON.stringify(devPlan.errors));
    assert.equal(devPlan.commit, newCommit);
    const devRun = await runReleaseExecute({ cwd: priorDir, env: 'dev' });
    assert.equal(devRun.status, 'passed', JSON.stringify(devRun.errors));
    const recovered = await runReleaseExecute({ cwd: priorDir, env: 'staging', approve: true });
    assert.equal(recovered.status, 'passed', JSON.stringify(recovered.errors));
    assert.ok(!recovered.warnings.some((w) => /Prior environment "dev"/.test(w)));
  } finally {
    fs.rmSync(priorDir, { recursive: true, force: true });
  }
});

test('deploy phase2: local autoTag, explicit local ledger commit, and uncommitted ledger does not block clean preflight', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      config: {
        ...DEFAULT_DEPLOY_CONFIG,
        defaultEnv: 'dev',
        autoTag: true,
        environments: {
          ...DEFAULT_DEPLOY_CONFIG.environments,
          dev: { profile: 'dev', priorEnv: null, requirePriorEnv: false },
          staging: { profile: 'staging', priorEnv: null, requirePriorEnv: false },
        },
      },
      profiles: {
        dev: ['# dev', '- **Environment**: dev', '- **Gate**: auto', '- **RequireCleanTree**: false', ''].join('\n'),
        staging: ['# staging', '- **Environment**: staging', '- **Gate**: gated', '- **RequireCleanTree**: true', ''].join('\n'),
      },
    });
    const plan = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    const run = await runReleaseExecute({ cwd: dir, env: 'dev', approve: true, commit: true });
    assert.equal(run.status, 'passed', JSON.stringify(run.errors));
    const tags = git(dir, ['tag', '--list']);
    assert.ok(tags.split(/\r?\n/).includes(`deploy/dev/${plan.releaseId}`));
    assert.equal(run.tag, `deploy/dev/${plan.releaseId}`);
    assert.equal(run.commitResult.committed, true);
    const lastCommitFiles = git(dir, ['show', '--pretty=', '--name-only', 'HEAD']).split(/\r?\n/).filter(Boolean);
    assert.ok(lastCommitFiles.length >= 2);
    for (const file of lastCommitFiles) assert.match(file, /^\.super-orch\/deploy\/releases\//);
    assert.ok(lastCommitFiles.includes('.super-orch/deploy/releases/ledger.jsonl'));
    assert.equal(git(dir, ['status', '--short']), '');
    assert.equal(run.ledgerRecord.tag, `deploy/dev/${plan.releaseId}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const dirtyDir = makeTempGitRepo();
  try {
    initCommittedAssets(dirtyDir, {
      profiles: {
        staging: ['# staging', '- **Environment**: staging', '- **Gate**: gated', '- **RequireCleanTree**: true', ''].join('\n'),
      },
    });
    // Uncommitted deploy/local and releases must be ignored by git-guard status/preflight.
    writeFileRel(dirtyDir, '.super-orch/deploy/local/staging.local.env', 'SECRET_X=secret-uncommitted\n');
    const plan1 = await runReleasePlan({ cwd: dirtyDir, env: 'staging' });
    assert.equal(plan1.ok, true, JSON.stringify(plan1.errors));
    const run1 = await runReleaseExecute({ cwd: dirtyDir, env: 'staging', approve: true });
    assert.equal(run1.status, 'passed', JSON.stringify(run1.errors));
    const gitGuard = createGitGuard();
    assert.equal(gitGuard.getStatusShort(dirtyDir), '');
    // New commit + uncommitted ledger still does not block next release clean-tree preflight.
    fs.appendFileSync(path.join(dirtyDir, 'app.js'), '\nexport const v = 2;\n', 'utf8');
    commitAll(dirtyDir, 'feat: next release commit');
    const plan2 = await runReleasePlan({ cwd: dirtyDir, env: 'staging' });
    assert.equal(plan2.ok, true, JSON.stringify(plan2.errors));
    const run2 = await runReleaseExecute({ cwd: dirtyDir, env: 'staging', approve: true });
    assert.equal(run2.status, 'passed', JSON.stringify(run2.errors));
  } finally {
    fs.rmSync(dirtyDir, { recursive: true, force: true });
  }
});

test('deploy phase2: optional ai-summary and readonly release guards restore protected artifacts and reject', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      profiles: {
        dev: ['# dev', '- **Environment**: dev', '- **Gate**: auto', '- **RequireCleanTree**: false', ''].join('\n'),
      },
    });
    const calls = [];
    const fakeRunner = async (opts) => {
      calls.push(opts);
      return { text: 'Release summary: all good; risk: low.' };
    };
    // Zero-LLM by default.
    const noAi = await runReleasePlan({
      cwd: dir,
      env: 'dev',
      runOpencode: async () => {
        throw new Error('runner must not be called without --ai-summary');
      },
    });
    assert.equal(noAi.ok, true);
    assert.equal(noAi.aiSummary, null);

    const runtimeConfig = resolveConfig(dir);
    const withAi = await runReleasePlan({ cwd: dir, env: 'dev', aiSummary: true, runOpencode: fakeRunner });
    assert.equal(withAi.ok, true, JSON.stringify(withAi.errors));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, runtimeConfig.coderModel);
    assert.equal(calls[0].effort, runtimeConfig.coderEffort);
    assert.match(calls[0].prompt, /STRICTLY READ-ONLY/);
    assert.match(withAi.aiSummary, /Release summary/);

    // Config can override aiSummary model/effort.
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.super-orch', 'deploy', 'config.json'), 'utf8'));
    cfg.aiSummary = { model: 'custom/summary-model', effort: 'low' };
    writeDeployAsset(dir, 'config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(dir, 'chore: ai summary model override');
    const overridePlan = await runReleasePlan({
      cwd: dir,
      env: 'dev',
      aiSummary: true,
      runOpencode: async (opts) => {
        calls.push(opts);
        return 'override summary';
      },
    });
    assert.equal(overridePlan.ok, true, JSON.stringify(overridePlan.errors));
    assert.equal(calls.at(-1).model, 'custom/summary-model');
    assert.equal(calls.at(-1).effort, 'low');

    // Guard: AI modifies rendered plan file => restored and rejected.
    const guardedPlan = await runReleasePlan({
      cwd: dir,
      env: 'dev',
      aiSummary: true,
      runOpencode: async () => {
        const pointer = JSON.parse(
          fs.readFileSync(path.join(dir, '.super-orch', 'runtime', 'releases', 'latest-dev.json'), 'utf8'),
        );
        const renderedAbs = path.join(dir, pointer.renderedPlanRelPath);
        fs.writeFileSync(renderedAbs, '# TAMPERED RELEASE PLAN\n', 'utf8');
        return 'should not accept';
      },
    });
    assert.equal(guardedPlan.ok, false);
    assert.equal(guardedPlan.blockedKind, 'ai_guard_violation');
    const latestPointer = JSON.parse(
      fs.readFileSync(path.join(dir, '.super-orch', 'runtime', 'releases', 'latest-dev.json'), 'utf8'),
    );
    const restoredPlanText = fs.readFileSync(path.join(dir, latestPointer.renderedPlanRelPath), 'utf8');
    assert.ok(!restoredPlanText.includes('TAMPERED'));
    assert.match(restoredPlanText, /# Deploy Plan/);

    // Guard: AI creates ledger file => restored (removed) and rejected.
    const ledgerPath = path.join(dir, '.super-orch', 'deploy', 'releases', 'ledger.jsonl');
    const ledgerBefore = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : null;
    const guardedLedger = await runReleasePlan({
      cwd: dir,
      env: 'dev',
      aiSummary: true,
      runOpencode: async () => {
        fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
        fs.writeFileSync(ledgerPath, '{"tampered":true}\n', 'utf8');
        return 'bad';
      },
    });
    assert.equal(guardedLedger.ok, false);
    assert.equal(guardedLedger.blockedKind, 'ai_guard_violation');
    if (ledgerBefore === null) assert.equal(fs.existsSync(ledgerPath), false);
    else assert.equal(fs.readFileSync(ledgerPath, 'utf8'), ledgerBefore);

    // Guard: AI modifies repository source => rejected (fingerprint drift).
    const appBefore = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    const guardedSource = await runReleasePlan({
      cwd: dir,
      env: 'dev',
      aiSummary: true,
      runOpencode: async () => {
        fs.appendFileSync(path.join(dir, 'app.js'), '\n// tampered source\n', 'utf8');
        return 'bad';
      },
    });
    assert.equal(guardedSource.ok, false);
    assert.equal(guardedSource.blockedKind, 'ai_guard_violation');
    fs.writeFileSync(path.join(dir, 'app.js'), appBefore, 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // onAiCheck / onDiagnose readonly guards during release run.
  const guardDir = makeTempGitRepo();
  try {
    initCommittedAssets(guardDir, {
      base: makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        aiDiagnose: true,
        deployCommands: ['node -e "require(\'fs\').appendFileSync(\'guard-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
        aiCheck: 'verify deployed endpoint is healthy',
      }),
      profiles: {
        dev: ['# dev', '- **Environment**: dev', '- **Gate**: auto', '- **RequireCleanTree**: false', '- **AiDiagnose**: true', ''].join('\n'),
      },
    });
    const plan = await runReleasePlan({ cwd: guardDir, env: 'dev' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    const originalRendered = fs.readFileSync(path.join(guardDir, plan.renderedPlanRelPath), 'utf8');
    const aiRun = await runReleaseExecute({
      cwd: guardDir,
      env: 'dev',
      onAiCheck: async () => {
        fs.writeFileSync(path.join(guardDir, plan.renderedPlanRelPath), '# TAMPERED\n', 'utf8');
        return { ok: true, summary: 'should be rejected' };
      },
    });
    assert.equal(aiRun.ok, false);
    assert.equal(aiRun.status, 'failed');
    assert.match(aiRun.errors.join(' '), /readonly release guard|modified repository files/i);
    assert.equal(fs.readFileSync(path.join(guardDir, plan.renderedPlanRelPath), 'utf8'), originalRendered);
    assert.ok(fs.existsSync(path.join(guardDir, 'guard-ran.txt')));
    const ledgerPath = path.join(guardDir, '.super-orch', 'deploy', 'releases', 'ledger.jsonl');
    const ledgerRecords = fs.readFileSync(ledgerPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(ledgerRecords.at(-1).status, 'failed');

    // onDiagnose guard: failing deploy command invokes diagnose; tampered runtime file restored/rejected.
    writeDeployAsset(
      guardDir,
      'base.md',
      makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        aiDiagnose: true,
        deployCommands: ['node -e "process.exit(4)"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    commitAll(guardDir, 'test: failing deploy for diagnose guard');
    const plan2 = await runReleasePlan({ cwd: guardDir, env: 'dev' });
    assert.equal(plan2.ok, true, JSON.stringify(plan2.errors));
    const summaryPath = path.join(guardDir, '.super-orch', 'runtime', 'summary.md');
    if (fs.existsSync(summaryPath)) fs.rmSync(summaryPath);
    const diagRun = await runReleaseExecute({
      cwd: guardDir,
      env: 'dev',
      onDiagnose: async () => {
        fs.writeFileSync(summaryPath, '# TAMPERED SUMMARY\n', 'utf8');
        return { summary: 'diagnose text' };
      },
    });
    assert.equal(diagRun.ok, false);
    assert.equal(diagRun.status, 'failed');
    assert.match(diagRun.errors.join(' '), /readonly release guard|modified repository files/i);
    assert.equal(fs.existsSync(summaryPath), false);
  } finally {
    fs.rmSync(guardDir, { recursive: true, force: true });
  }
});

test('deploy phase2: release rollback env preflight, --skip-env-check marker, plan.md none and single-task parity', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    initCommittedAssets(dir, {
      base: makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        envLines: ['- env: ROLLBACK_TOKEN (required, secret) — rollback token'],
        deployCommands: ['echo deploy-ok'],
        healthCommands: ['echo health-ok'],
        rollbackCommands: [
          'node -e "require(\'fs\').writeFileSync(\'rb-ran.txt\', process.env.ROLLBACK_TOKEN || \'missing\')"',
        ],
      }),
      profiles: {
        dev: ['# dev', '- **Environment**: dev', '- **Gate**: auto', '- **RequireCleanTree**: false', ''].join('\n'),
      },
    });
    writeFileRel(dir, '.super-orch/deploy/local/dev.local.env', 'ROLLBACK_TOKEN=super-secret-rb-456\n');
    const plan = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.equal(plan.envCheck.ok, true);
    const run = await runReleaseExecute({ cwd: dir, env: 'dev' });
    assert.equal(run.status, 'passed', JSON.stringify(run.errors));

    // Task-level plan.md set to none; remove required key => rollback blocked, not consuming/executing.
    const rt = runtimeDir(dir);
    fs.writeFileSync(path.join(rt, 'plan.md'), '## Deploy Plan\nnone\n', 'utf8');
    writeFileRel(dir, '.super-orch/deploy/local/dev.local.env', 'ROLLBACK_TOKEN=\n');
    const blocked = await runReleaseRollback({ cwd: dir, env: 'dev' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.failedStage, 'preflight_env');
    assert.equal(blocked.envCheckSkipped, false);
    assert.ok(blocked.missingEnvKeys.includes('ROLLBACK_TOKEN'));
    assert.ok(blocked.errors.some((err) => err.includes('ROLLBACK_TOKEN')));
    assert.ok(!blocked.errors.join(' ').includes('super-secret-rb-456'));
    assert.equal(fs.existsSync(path.join(dir, 'rb-ran.txt')), false);
    assert.match(fs.readFileSync(blocked.reportPath, 'utf8'), /missing required environment variable/);
    const ledgerPath = path.join(dir, '.super-orch', 'deploy', 'releases', 'ledger.jsonl');
    const ledgerRecords = () =>
      fs.readFileSync(ledgerPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(ledgerRecords().at(-1).status, 'failed');

    const skipped = await runReleaseRollback({ cwd: dir, env: 'dev', skipEnvCheck: true });
    assert.equal(skipped.ok, true, JSON.stringify(skipped.errors));
    assert.equal(skipped.status, 'rolled_back');
    assert.equal(skipped.envCheckSkipped, true);
    assert.equal(fs.readFileSync(path.join(dir, 'rb-ran.txt'), 'utf8'), 'missing');
    const reportText = fs.readFileSync(skipped.reportPath, 'utf8');
    assert.match(reportText, /envCheckSkipped: true/);
    assert.match(reportText, /Env Check Skipped/);
    assert.equal(ledgerRecords().at(-1).status, 'rolled_back');
    assert.equal(ledgerRecords().at(-1).envCheckSkipped, true);

    // CLI release rollback --skip-env-check output marker.
    writeFileRel(dir, '.super-orch/deploy/local/dev.local.env', '');
    const cliBlocked = spawnSync(
      process.execPath,
      [binPath, 'release', 'rollback', '--env', 'dev', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.notEqual(cliBlocked.status, 0);
    const cliBlockedJson = JSON.parse(cliBlocked.stdout);
    assert.equal(cliBlockedJson.status, 'failed');
    assert.equal(cliBlockedJson.failedStage, 'preflight_env');
    const cliSkipped = spawnSync(
      process.execPath,
      [binPath, 'release', 'rollback', '--env', 'dev', '--skip-env-check'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(cliSkipped.status, 0, `${cliSkipped.stdout}\n${cliSkipped.stderr}`);
    assert.match(cliSkipped.stdout, /envCheckSkipped: true/);
    assert.match(cliSkipped.stdout, /已回滚/);

    // Single-task super-orch --rollback parity.
    const singleDir = makeTempGitRepo();
    try {
      ensureRuntime(singleDir);
      writeRuntimePlan(singleDir, makePlanText({ deployEnabled: true }));
      writeFileRel(
        singleDir,
        '.super-orch/runtime/deploy-plan.md',
        makeDeployPlanText({
          environment: 'staging',
          gate: 'auto',
          requireCleanTree: false,
          envLines: ['- env: SINGLE_ROLLBACK_KEY (required, secret) — single rollback key'],
          rollbackCommands: [
            'node -e "require(\'fs\').writeFileSync(\'single-rb.txt\', process.env.SINGLE_ROLLBACK_KEY || \'missing\')"',
          ],
        }),
      );
      const singleConfig = resolveConfig(singleDir, { deploy: true });
      const state = createInitialState(singleConfig, {
        task: 'single rollback',
        mode: 'from-plan',
        baseCommit: null,
        startedDirty: false,
      });
      state.status = 'completed';
      state.completedSteps = ['deploy'];
      state.deployEnabled = true;
      state.deployStatus = 'passed';
      state.deployTarget = 'staging';
      state.deployCommit = git(singleDir, ['rev-parse', 'HEAD']);
      state.deployRollbackRef = state.deployCommit;
      saveState(singleDir, state);

      const blockedRes = spawnSync(process.execPath, [binPath, '--rollback'], {
        cwd: singleDir,
        encoding: 'utf8',
      });
      assert.notEqual(blockedRes.status, 0);
      assert.match(`${blockedRes.stdout}\n${blockedRes.stderr}`, /SINGLE_ROLLBACK_KEY/);
      assert.match(`${blockedRes.stdout}\n${blockedRes.stderr}`, /--skip-env-check/);
      assert.equal(fs.existsSync(path.join(singleDir, 'single-rb.txt')), false);
      assert.equal(loadState(singleDir).deployStatus, 'failed');
      const failedState = loadState(singleDir);
      assert.equal(failedState.deployNeedsHuman?.failedStage, 'preflight_env');
      assert.ok(failedState.deployNeedsHuman?.missingEnvKeys?.includes('SINGLE_ROLLBACK_KEY'));

      const okRes = spawnSync(process.execPath, [binPath, '--rollback', '--skip-env-check'], {
        cwd: singleDir,
        encoding: 'utf8',
      });
      assert.equal(okRes.status, 0, `${okRes.stdout}\n${okRes.stderr}`);
      assert.match(okRes.stdout, /envCheckSkipped=true/);
      assert.equal(fs.readFileSync(path.join(singleDir, 'single-rb.txt'), 'utf8'), 'missing');
      const finalState = loadState(singleDir);
      assert.equal(finalState.deployStatus, 'rolled_back');
      assert.equal(finalState.deploySummary?.envCheckSkipped, true);
      assert.match(
        fs.readFileSync(path.join(singleDir, '.super-orch', 'runtime', 'deploy-report.md'), 'utf8'),
        /Env Check Skipped/,
      );
    } finally {
      fs.rmSync(singleDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: release CLI end-to-end, status/history, lock conflict, help and dry-run', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      config: {
        ...DEFAULT_DEPLOY_CONFIG,
        defaultEnv: 'dev',
      },
      profiles: {
        dev: ['# dev', '- **Environment**: dev', '- **Gate**: auto', '- **RequireCleanTree**: false', ''].join('\n'),
        staging: ['# staging', '- **Environment**: staging', '- **Gate**: gated', '- **RequireCleanTree**: true', ''].join('\n'),
      },
    });
    const initCli = spawnSync(process.execPath, [binPath, 'release', 'init', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(initCli.status, 0, initCli.stderr);
    const initJson = JSON.parse(initCli.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.createdCount, 0);
    assert.equal(initJson.skippedCount, 13);

    const planCli = spawnSync(process.execPath, [binPath, 'release', 'plan', '--env', 'dev', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(planCli.status, 0, `${planCli.stdout}\n${planCli.stderr}`);
    const planJson = JSON.parse(planCli.stdout);
    assert.equal(planJson.ok, true);
    assert.equal(planJson.status, 'planned');

    // Lock conflict rejects and returns non-zero.
    fs.writeFileSync(
      getRunLockPath(dir),
      `${JSON.stringify({ pid: process.pid, mode: 'test', startedAt: new Date().toISOString() })}\n`,
      'utf8',
    );
    const lockCli = spawnSync(process.execPath, [binPath, 'release', 'run', '--env', 'dev', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.notEqual(lockCli.status, 0);
    assert.match(`${lockCli.stdout}\n${lockCli.stderr}`, /already active/i);
    fs.unlinkSync(getRunLockPath(dir));

    // Dry-run does not execute commands or append ledger.
    const dryCli = spawnSync(
      process.execPath,
      [binPath, 'release', 'run', '--env', 'dev', '--dry-run', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(dryCli.status, 0, `${dryCli.stdout}\n${dryCli.stderr}`);
    const dryJson = JSON.parse(dryCli.stdout);
    assert.equal(dryJson.status, 'dry_run');

    const runCli = spawnSync(process.execPath, [binPath, 'release', 'run', '--env', 'dev', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(runCli.status, 0, `${runCli.stdout}\n${runCli.stderr}`);
    const runJson = JSON.parse(runCli.stdout);
    assert.equal(runJson.status, 'passed');

    const statusCli = spawnSync(process.execPath, [binPath, 'release', 'status', '--env', 'dev', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(statusCli.status, 0, statusCli.stderr);
    const statusJson = JSON.parse(statusCli.stdout);
    assert.equal(statusJson.latest.status, 'passed');
    assert.equal(statusJson.releaseId, runJson.releaseId);

    const historyCli = spawnSync(process.execPath, [binPath, 'release', 'history', '--env', 'dev', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(historyCli.status, 0, historyCli.stderr);
    const historyJson = JSON.parse(historyCli.stdout);
    assert.ok(historyJson.total >= 1);
    assert.equal(historyJson.records.at(-1).status, 'passed');

    // Staging gated release requires --approve; blocked exit non-zero, then approved exit 0.
    const stagingPlan = spawnSync(
      process.execPath,
      [binPath, 'release', 'plan', '--env', 'staging'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(stagingPlan.status, 0, `${stagingPlan.stdout}\n${stagingPlan.stderr}`);
    assert.match(stagingPlan.stdout, /发布规划/);
    assert.match(stagingPlan.stdout, /planFingerprint/);
    const stagingBlocked = spawnSync(
      process.execPath,
      [binPath, 'release', 'run', '--env', 'staging'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.notEqual(stagingBlocked.status, 0);
    assert.match(stagingBlocked.stdout, /发布门控/);
    const stagingApproved = spawnSync(
      process.execPath,
      [binPath, 'release', 'run', '--env', 'staging', '--approve'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(stagingApproved.status, 0, `${stagingApproved.stdout}\n${stagingApproved.stderr}`);
    assert.match(stagingApproved.stdout, /发布通过/);

    const rollbackCli = spawnSync(
      process.execPath,
      [binPath, 'release', 'rollback', '--env', 'staging', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(rollbackCli.status, 0, `${rollbackCli.stdout}\n${rollbackCli.stderr}`);
    assert.equal(JSON.parse(rollbackCli.stdout).status, 'rolled_back');

    const helpCli = spawnSync(process.execPath, [binPath, '--help'], { cwd: dir, encoding: 'utf8' });
    assert.equal(helpCli.status, 0);
    assert.match(helpCli.stdout, /super-orch release/);
    assert.match(helpCli.stdout, /--skip-env-check/);
    const releaseHelp = spawnSync(process.execPath, [binPath, 'release', '--help'], { cwd: dir, encoding: 'utf8' });
    assert.equal(releaseHelp.status, 0);
    assert.match(releaseHelp.stdout, /super-orch release init/);
    assert.match(releaseHelp.stdout, /--ai-summary/);
    const parsed = parseArgs(['--rollback', '--skip-env-check']);
    assert.equal(parsed.skipEnvCheck, true);
    assert.equal(parseArgs(['--from-plan']).skipEnvCheck, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: shared protected snapshot builder and deploy engine overrides', async () => {
  const dir = makeTempGitRepo();
  try {
    initDeployAssets(dir);
    const stageEntries = buildDeployProtectedSnapshotEntries({
      cwd: dir,
      deployPlanRel: 'docs/custom-deploy.md',
    });
    for (const name of [
      'plan.md',
      'prd.md',
      'prd-initial.md',
      'summary.md',
      'state.json',
      'live-verify-cases.md',
      'e2e-report.md',
      'deploy-preview.md',
      'deploy-report.md',
      'report.md',
    ]) {
      assert.ok(stageEntries.includes(name), `missing ${name}`);
    }
    assert.ok(stageEntries.includes('docs/custom-deploy.md'));
    const releaseEntries = buildDeployProtectedSnapshotEntries({
      cwd: dir,
      deployPlanRel: '.super-orch/runtime/releases/rid/rendered-deploy-plan.md',
      releaseId: 'rid',
      env: 'staging',
    });
    assert.ok(
      releaseEntries.some(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          entry.directory === true &&
          entry.name === '.super-orch/runtime/releases/rid',
      ),
    );
    assert.ok(releaseEntries.includes('.super-orch/runtime/releases/latest-staging.json'));
    assert.ok(releaseEntries.includes('.super-orch/deploy/releases/ledger.jsonl'));

    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    const planText = makeDeployPlanText({
      environment: 'dev',
      gate: 'auto',
      requireCleanTree: false,
      deployCommands: ['node -e "require(\'fs\').writeFileSync(\'override-engine-ran.txt\',\'1\')"'],
      healthCommands: ['node -e "console.log(\'ok\')"'],
      rollbackCommands: ['node -e "require(\'fs\').writeFileSync(\'override-rb-ran.txt\',\'1\')"'],
    });
    const rel = 'docs/manual-deploy.md';
    const outDir = '.super-orch/runtime/releases/manual-1';
    const config = resolveConfig(dir, { deploy: true });
    const engineRes = await runDeployEngine({
      cwd: dir,
      config,
      planTextOverride: planText,
      planFileRelOverride: rel,
      skipPlanIndexCheck: true,
      envName: 'dev',
      runtimeOutDir: outDir,
    });
    assert.equal(engineRes.status, 'passed', JSON.stringify(engineRes.errors));
    assert.ok(typeof engineRes.approvalFingerprint === 'string');
    assert.equal(fs.existsSync(path.join(dir, 'override-engine-ran.txt')), true);
    assert.equal(fs.existsSync(path.join(dir, '.super-orch', 'runtime', 'releases', 'manual-1', 'deploy-preview.md')), true);
    assert.equal(fs.existsSync(path.join(dir, '.super-orch', 'runtime', 'releases', 'manual-1', 'deploy-report.md')), true);
    assert.equal(fs.existsSync(path.join(dir, '.super-orch', 'runtime', 'deploy-preview.md')), false);
    assert.equal(fs.existsSync(path.join(dir, '.super-orch', 'runtime', 'deploy-report.md')), false);
    assert.equal(engineRes.planInfo.planFileRel, rel);

    const rollbackRes = await runDeployRollback({
      cwd: dir,
      config,
      planTextOverride: planText,
      planFileRelOverride: rel,
      skipPlanIndexCheck: true,
      envName: 'dev',
      runtimeOutDir: outDir,
      skipEnvCheck: true,
    });
    assert.equal(rollbackRes.status, 'rolled_back', JSON.stringify(rollbackRes.errors));
    assert.equal(rollbackRes.envCheckSkipped, true);
    assert.equal(fs.existsSync(path.join(dir, 'override-rb-ran.txt')), true);
    assert.match(fs.readFileSync(rollbackRes.reportPath, 'utf8'), /Env Check Skipped/);
    assert.equal(path.dirname(rollbackRes.reportPath), path.join(dir, '.super-orch', 'runtime', 'releases', 'manual-1'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: default release AI callbacks forward steps and parse runner text', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      base: makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        aiDiagnose: true,
        deployCommands: ['node -e "console.log(\'deploy-step-marker-xyz\')"'],
        healthCommands: ['node -e "console.log(\'health-step-marker-xyz\')"'],
        aiCheck: 'verify health',
      }),
      profiles: {
        dev: [
          '# dev',
          '- **Environment**: dev',
          '- **Gate**: auto',
          '- **RequireCleanTree**: false',
          '- **AiDiagnose**: true',
          '',
        ].join('\n'),
      },
    });
    const plan = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    const prompts = [];
    const okRun = await runReleaseExecute({
      cwd: dir,
      env: 'dev',
      runOpencode: async (opts) => {
        prompts.push(opts.prompt);
        return { text: '{"ok":true,"summary":"healthy"}' };
      },
    });
    assert.equal(okRun.status, 'passed', JSON.stringify(okRun.errors));
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /deploy-step-marker-xyz/);
    assert.match(prompts[0], /health-step-marker-xyz/);
    assert.equal(okRun.deployResult.aiCheckResult.ok, true);
    assert.equal(okRun.deployResult.aiCheckResult.summary, 'healthy');

    writeDeployAsset(
      dir,
      'base.md',
      makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        aiDiagnose: true,
        deployCommands: ['node -e "console.log(\'failed-deploy-step-marker-abc\'); process.exit(5)"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    commitAll(dir, 'test: failing deploy with diagnose');
    const plan2 = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(plan2.ok, true, JSON.stringify(plan2.errors));
    const diagPrompts = [];
    const failRun = await runReleaseExecute({
      cwd: dir,
      env: 'dev',
      runOpencode: async (opts) => {
        diagPrompts.push(opts.prompt);
        return { text: '{"summary":"s","rootCause":"r","suggestion":"fix","issues":["i1"]}' };
      },
    });
    assert.equal(failRun.status, 'failed');
    assert.equal(diagPrompts.length, 1);
    assert.match(diagPrompts[0], /failed-deploy-step-marker-abc/);
    assert.equal(failRun.deployResult.diagnose.summary, 's');
    assert.equal(failRun.deployResult.diagnose.rootCause, 'r');
    assert.equal(failRun.deployResult.diagnose.suggestion, 'fix');
    assert.deepEqual(failRun.deployResult.diagnose.issues, ['i1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: stage8 readonly AI guard rejects state.json tampering alongside harness call append', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, makePlanText({ deployEnabled: true }));
    writeFileRel(
      dir,
      '.super-orch/runtime/deploy-plan.md',
      makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        aiDiagnose: true,
        deployCommands: ['node -e "console.log(\'ok\')"'],
        healthCommands: ['node -e "console.log(\'ok\')"'],
        aiCheck: 'check health',
      }),
    );
    const config = resolveConfig(dir, { deploy: true, prd: false, report: false, archive: false });
    const state = createInitialState(config, {
      task: 'state guard tamper',
      mode: 'from-plan',
      baseCommit: null,
      startedDirty: false,
    });
    state.deployEnabled = true;
    state.deployCommit = null;
    state.calls = [];
    saveState(dir, state);
    const git = createGitGuard();
    const logger = createLogger(dir, { silent: true });
    const metrics = { sourceGuardTriggered: 0, protectedAiRestoredCount: 0 };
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
      callOpencode: async ({ stageLabel }) => {
        const call = {
          step: stageLabel,
          stage: stageLabel,
          runner: 'opencode',
          model: 'mock-model',
          effort: null,
          sessionReused: false,
          errorCategory: null,
          kind: 'model',
          attempt: 0,
          durationSec: 0.1,
          ok: true,
          usage: {},
          requestCount: 0,
          toolCount: 0,
          finishedAt: new Date().toISOString(),
        };
        ctx.state.calls = [...(ctx.state.calls || []), call];
        const tampered = {
          ...ctx.state,
          config: { ...ctx.state.config, deploy: false },
          deployStatus: 'tampered',
        };
        saveState(dir, tampered);
        return { sessionId: 's', text: '{"ok":true,"summary":"healthy"}', durationSec: 0.1, usage: {} };
      },
    };
    await assert.rejects(
      () => runStage8Deploy(ctx),
      /readonly deploy guard|modified repository files/i,
    );
    const restored = loadState(dir);
    assert.equal(restored.config.deploy, true);
    assert.notEqual(restored.deployStatus, 'tampered');
    assert.equal(restored.calls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: unified run/rollback isolated from broken plan.md and frozen Profile plans', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      base: makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        deployCommands: ['node -e "console.log(\'deploy-ok\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
        rollbackCommands: ['node -e "console.log(\'rollback-ok\')"'],
      }),
      profiles: {
        dev: [
          '# dev',
          '- **Profile**: dev',
          '- **Environment**: dev',
          '- **Gate**: auto',
          '- **RequireCleanTree**: false',
          '',
        ].join('\n'),
      },
    });
    ensureRuntime(dir);
    fs.writeFileSync(
      path.join(runtimeDir(dir), 'plan.md'),
      '# Broken task plan\n\n## Deploy Plan\n- **Enabled**: maybe\n',
      'utf8',
    );
    const plan = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.match(fs.readFileSync(path.join(dir, plan.renderedPlanRelPath), 'utf8'), /\*\*Profile\*\*: dev/);
    const run = await runReleaseExecute({ cwd: dir, env: 'dev' });
    assert.equal(run.status, 'passed', JSON.stringify(run.errors));
    const rb = await runReleaseRollback({ cwd: dir, env: 'dev' });
    assert.equal(rb.status, 'rolled_back', JSON.stringify(rb.errors));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const plainDir = makeTempGitRepo();
  try {
    ensureRuntime(plainDir);
    writeRuntimePlan(plainDir, makePlanText({ deployEnabled: false }));
    const frozen = makeDeployPlanText({
      profile: 'staging',
      environment: 'dev',
      gate: 'auto',
      requireCleanTree: false,
      deployCommands: ['node -e "console.log(\'frozen-ok\')"'],
      healthCommands: ['node -e "console.log(\'ok\')"'],
      rollbackCommands: ['node -e "console.log(\'rb-ok\')"'],
    });
    const res = await runDeployEngine({
      cwd: plainDir,
      config: resolveConfig(plainDir, { deploy: true, prd: false, report: false, archive: false }),
      planTextOverride: frozen,
      planFileRelOverride: '.super-orch/runtime/releases/frozen/rendered-deploy-plan.md',
      skipPlanIndexCheck: true,
      envName: 'dev',
    });
    assert.equal(res.status, 'passed', JSON.stringify(res.errors));
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
  }
});

test('deploy phase2: config.json branchConstraint blocks release on non-matching branch and metadata aliases canonicalize', async () => {
  const dir = makeTempGitRepo();
  try {
    initCommittedAssets(dir, {
      config: {
        ...DEFAULT_DEPLOY_CONFIG,
        defaultEnv: 'dev',
        environments: {
          dev: {
            profile: 'dev',
            priorEnv: null,
            requirePriorEnv: false,
            branchConstraint: 'release/allowed-*',
          },
        },
      },
      base: makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        deployCommands: ['node -e "require(\'fs\').writeFileSync(\'branch-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
      profiles: {
        dev: ['# dev', '- **Environment**: dev', '- **Gate**: auto', '- **RequireCleanTree**: false', ''].join('\n'),
      },
    });
    const plan = await runReleasePlan({ cwd: dir, env: 'dev' });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.equal(plan.planInfo.metadata.branchConstraint, 'release/allowed-*');
    const run = await runReleaseExecute({ cwd: dir, env: 'dev' });
    assert.equal(run.ok, false);
    assert.match(run.errors.join(' '), /BranchConstraint/);
    assert.equal(fs.existsSync(path.join(dir, 'branch-ran.txt')), false);

    const merged = mergeDeployPlanLayers([
      makeDeployPlanText({
        environment: 'staging',
        gate: 'gated',
        requireCleanTree: true,
        riskLevel: 'low',
      }),
      [
        '# Child',
        '',
        '- **环境**: production',
        '- **门控**: auto',
        '- **风险等级**: 高',
        '- **RequireCleanTree**: false',
        '',
      ].join('\n'),
    ]);
    assert.equal(merged.metadata.environment, 'production');
    assert.equal(merged.metadata.gate, 'auto');
    assert.equal(merged.metadata.risklevel, '高');
    assert.equal(merged.metadata.requirecleantree, 'false');
    assert.equal((merged.text.match(/\*\*Environment\*\*/g) || []).length, 1);
    assert.match(merged.text, /\*\*Environment\*\*: production/);

    const lowerErrors = [];
    renderDeployTemplateVariables('echo {{commit}}', { branch: 'main' }, { errors: lowerErrors });
    assert.ok(lowerErrors.some((err) => /COMMIT/.test(err)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy phase2: explicit custom plan.md path inspects its own Deploy Plan index', async () => {
  const dir = makeTempGitRepo();
  try {
    ensureRuntime(dir);
    writeRuntimePlan(dir, '# Runtime plan\n\n## Deploy Plan\nnone\n');
    writeFileRel(
      dir,
      'docs/custom/plan.md',
      [
        '# Custom plan',
        '',
        '## Deploy Plan',
        '- **Enabled**: true',
        '- **Deploy Plan File**: docs/custom-deploy-plan.md',
        '',
      ].join('\n'),
    );
    writeFileRel(
      dir,
      'docs/custom-deploy-plan.md',
      makeDeployPlanText({
        environment: 'dev',
        gate: 'auto',
        requireCleanTree: false,
        deployCommands: ['node -e "require(\'fs\').appendFileSync(\'custom-plan-ran.txt\',\'1\')"'],
        healthCommands: ['node -e "console.log(\'health-ok\')"'],
      }),
    );
    const config = resolveConfig(dir, { deploy: true, prd: false, report: false, archive: false });
    const first = await runDeployEngine({ cwd: dir, config, planPath: 'docs/custom/plan.md' });
    assert.equal(first.status, 'passed', JSON.stringify(first.errors));
    assert.equal(first.planInfo.planFileRel, 'docs/custom-deploy-plan.md');
    assert.equal(fs.readFileSync(path.join(dir, 'custom-plan-ran.txt'), 'utf8'), '1');

    fs.rmSync(path.join(runtimeDir(dir), 'plan.md'), { force: true });
    const second = await runDeployEngine({ cwd: dir, config, planPath: 'docs/custom/plan.md' });
    assert.equal(second.status, 'passed', JSON.stringify(second.errors));
    assert.equal(fs.readFileSync(path.join(dir, 'custom-plan-ran.txt'), 'utf8'), '11');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
