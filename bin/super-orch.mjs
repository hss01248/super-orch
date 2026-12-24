#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { mergeResumeConfig, resolveConfig } from '../src/config.mjs';
import { initLiveTestsScaffold } from '../src/live-assets.mjs';
import {
  acquireRunLock,
  createLogger,
  ensureAiDir,
  loadState,
  recordStepResult,
  releaseRunLock,
  saveState,
} from '../src/state.mjs';
import { LIVE_CASES_TEMPLATE, PLAN_TEMPLATE, PRD_TEMPLATE, PROMPTS } from '../src/prompts.mjs';
import { resolvePrdSourcePath } from '../src/prd.mjs';
import { createOrcaClient, stripStatusPrefix } from '../src/runners/orca.mjs';
import { runAgyInteractive, runAgyPrint } from '../src/runners/agy.mjs';
import { runOpencode } from '../src/runners/opencode.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import {
  refreshDeployArchiveCopies,
  runDeployRollback,
  syncDeploySectionToFiles,
} from '../src/deploy.mjs';
import { writeSummaryFile } from '../src/pipeline/summary.mjs';
import { resolveVerifyCommands } from '../src/verify.mjs';
import {
  evaluateLiveCoverage,
  inspectLiveVerificationPlan,
  releaseAllActiveResourceLocks,
  resolveLiveCasesFile,
} from '../src/live-verify.mjs';
import { killActiveChildren } from '../src/retry.mjs';
import {
  collectArchiveStats,
  computeRunStats,
  renderHistoricalStats,
  renderStatsTables,
} from '../src/stats.mjs';
import {
  cancelBtwBundle,
  getBtwStatus,
  listBtwBundles,
  submitBtwBundle,
  validateBtwBundle,
} from '../src/btw.mjs';

import { buildSpawnCommand, parseArgs, printHelp } from '../src/cli/args.mjs';
import { handleBtwCli } from '../src/cli/btw-cli.mjs';
import { runIntrospectJob, spawnIntrospectWorker } from '../src/introspect/worker.mjs';
import {
  DEFAULT_LIVE_CASES_FILE,
  getRuntimePath,
  getRuntimeRelPath,
  resolveRuntimeDirInfo,
} from '../src/paths.mjs';

async function main() {
  const argv = process.argv.slice(2);
  const cwd = process.cwd();
  if (argv[0] === 'btw') {
    await handleBtwCli(argv.slice(1), cwd);
    return;
  }
  if (argv[0] === 'retro') {
    const { handleRetroCli } = await import('../src/cli/retro-cli.mjs');
    const retroRes = await handleRetroCli(argv.slice(1), cwd);
    if (retroRes && retroRes.ok === false) process.exitCode = 1;
    return;
  }
  if (argv[0] === 'release') {
    const { handleReleaseCli } = await import('../src/cli/release-cli.mjs');
    const releaseRes = await handleReleaseCli(argv.slice(1), cwd);
    if (releaseRes && releaseRes.ok === false) process.exitCode = 1;
    return;
  }
  const opts = parseArgs(argv);

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.initLive) {
    const initConfig = resolveConfig(cwd, {
      ...(opts.liveTestsDir !== undefined ? { liveTestsDir: opts.liveTestsDir } : {}),
    });
    const scaffold = initLiveTestsScaffold(cwd, { liveTestsDir: initConfig.liveTestsDir });
    ensureAiDir(cwd, { liveTestsDir: initConfig.liveTestsDir });
    for (const rel of scaffold.created) console.log(`Created ${rel}`);
    for (const rel of scaffold.skipped) console.log(`Kept existing ${rel}`);
    console.log(
      `Live tests scaffold ready at ${scaffold.liveTestsDir} (created=${scaffold.createdCount}, skipped=${scaffold.skippedCount}).`,
    );
    return;
  }

  if (opts.initPrd) {
    const initConfig = resolveConfig(cwd, {
      ...(opts.liveTestsDir !== undefined ? { liveTestsDir: opts.liveTestsDir } : {}),
    });
    ensureAiDir(cwd, { liveTestsDir: initConfig.liveTestsDir });
    const prdPath = getRuntimePath(cwd, 'prd.md');
    const prdRel = getRuntimeRelPath(cwd, 'prd.md');
    if (fs.existsSync(prdPath)) {
      console.log(`${prdRel} already exists at ${prdPath}`);
    } else {
      fs.writeFileSync(prdPath, PRD_TEMPLATE, 'utf8');
      console.log(`Created ${prdPath}`);
    }
    return;
  }

  if (opts.initPlan) {
    const initConfig = resolveConfig(cwd, {
      liveCasesFile: opts.liveCasesFile,
      ...(opts.liveTestsDir !== undefined ? { liveTestsDir: opts.liveTestsDir } : {}),
    });
    ensureAiDir(cwd, { liveTestsDir: initConfig.liveTestsDir });
    const planPath = getRuntimePath(cwd, 'plan.md');
    const planRel = getRuntimeRelPath(cwd, 'plan.md');
    let planCasesFile = null;
    if (fs.existsSync(planPath)) {
      const existingPlan = fs.readFileSync(planPath, 'utf8');
      const existingInfo = inspectLiveVerificationPlan(existingPlan, { cwd, config: initConfig });
      if (existingInfo.hasTestCasesFileField) planCasesFile = existingInfo.testCasesFileRaw;
    }
    const casesFile = resolveLiveCasesFile(cwd, {
      config: initConfig,
      planCasesFile,
      planUsesNewFormat: Boolean(planCasesFile),
      allowDefault: true,
    });
    if (casesFile.conflict) {
      throw new Error(
        `Live cases file conflict: configured liveCasesFile=${initConfig.liveCasesFile} vs plan Test Cases File=${planCasesFile}`,
      );
    }
    if (casesFile.invalid || !casesFile.relPath) {
      throw new Error(`Invalid live cases file path: ${casesFile.invalidReason || 'path is invalid'}`);
    }
    if (fs.existsSync(planPath)) {
      console.log(`${planRel} already exists at ${planPath}`);
    } else {
      const planTemplate = PLAN_TEMPLATE
        .replaceAll(DEFAULT_LIVE_CASES_FILE, casesFile.relPath)
        .replaceAll('.ai/live-verify-cases.md', casesFile.relPath);
      fs.writeFileSync(planPath, planTemplate, 'utf8');
      console.log(`Created ${planPath}`);
    }
    if (fs.existsSync(casesFile.absPath)) {
      console.log(`${casesFile.relPath} already exists at ${casesFile.absPath}`);
    } else {
      fs.mkdirSync(path.dirname(casesFile.absPath), { recursive: true });
      fs.writeFileSync(casesFile.absPath, LIVE_CASES_TEMPLATE, 'utf8');
      console.log(`Created ${casesFile.absPath}`);
    }
    return;
  }

  if (opts.stats) {
    const historical = collectArchiveStats(cwd);
    if (historical.runs.length === 0) {
      console.log(`No archived Super-Orch runs found under ${getRuntimeRelPath(cwd, 'archive')}/.`);
      return;
    }
    console.log(renderHistoricalStats(historical));
    return;
  }

  if (opts.status) {
    const state = loadState(cwd);
    if (!state) {
      console.log(`No ${getRuntimeRelPath(cwd, 'state.json')} found in current workspace.`);
      return;
    }
    let statusConfig;
    try {
      statusConfig = state.config
        ? mergeResumeConfig(cwd, state.config, {})
        : resolveConfig(cwd);
    } catch {
      statusConfig = resolveConfig(cwd);
    }
    const statusPlanPath = getRuntimePath(cwd, 'plan.md');
    const statusPlanText = fs.existsSync(statusPlanPath)
      ? fs.readFileSync(statusPlanPath, 'utf8')
      : '';
    const statusLiveInfo = inspectLiveVerificationPlan(statusPlanText, {
      cwd,
      config: statusConfig,
    });
    let statusCoverage = state.liveVerifyCoverage || null;
    if (statusLiveInfo.enabled) {
      const cov = evaluateLiveCoverage(statusLiveInfo, null, { cwd, planText: statusPlanText });
      statusCoverage = {
        ok:
          cov.ok &&
          !statusLiveInfo.scopeAndroidUncovered &&
          !statusLiveInfo.casesFileConflict &&
          !statusLiveInfo.casesFileInvalid &&
          !statusLiveInfo.casesFileMissing &&
          !statusLiveInfo.casesFileUnreadable &&
          (statusLiveInfo.duplicateCaseIds || []).length === 0 &&
          (statusLiveInfo.requiredInputsErrors || []).length === 0 &&
          (statusLiveInfo.missingSelectedSuites || []).length === 0 &&
          (statusLiveInfo.invalidSelectedSuites || []).length === 0 &&
          (statusLiveInfo.invalidSuiteExemptions || []).length === 0 &&
          statusLiveInfo.suiteSelection?.ok !== false &&
          (statusLiveInfo.dataModeViolations || []).length === 0 &&
          (statusLiveInfo.invalidFixtureRefs || []).length === 0 &&
          (statusLiveInfo.liveAssets?.errors || []).length === 0,
        affectedSurfaces: statusLiveInfo.affectedSurfaces,
        missingSurfaces: cov.missingSurfaces,
        uncoveredCases: cov.uncoveredCases,
        invalidCaseSurfaces: cov.invalidCaseSurfaces,
        duplicateCaseIds: statusLiveInfo.duplicateCaseIds,
        exemptions: (statusLiveInfo.surfaceExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
        scopeAndroidUncovered: Boolean(statusLiveInfo.scopeAndroidUncovered),
        casesFile: statusLiveInfo.casesFileRelPath || statusLiveInfo.testCasesFileRaw || null,
        selectedSuites: [...(statusLiveInfo.selectedSuites || [])],
        missingSelectedSuites: [...(statusLiveInfo.missingSelectedSuites || [])],
        missingRequiredSuites: [...(statusLiveInfo.missingRequiredSuites || [])],
        suiteSelection: statusLiveInfo.suiteSelection
          ? {
              ok: statusLiveInfo.suiteSelection.ok !== false,
              selected: [...(statusLiveInfo.selectedSuites || [])],
              recommended: statusLiveInfo.suiteSelection.recommendedSuites || [],
              required: statusLiveInfo.suiteSelection.requiredSuites || [],
              missing: statusLiveInfo.suiteSelection.missingSelectedSuites || [],
              exemptions: (statusLiveInfo.suiteExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
            }
          : null,
        dataModeViolations: statusLiveInfo.dataModeViolations || [],
        invalidFixtureRefs: statusLiveInfo.invalidFixtureRefs || [],
        missingAssetRoots: statusLiveInfo.missingAssetRoots || [],
        missingFixtures: statusLiveInfo.missingFixtures || [],
      };
    }
    const statusInputGate =
      state.inputGateNeedsHuman && typeof state.inputGateNeedsHuman === 'object'
        ? {
            ...state.inputGateNeedsHuman,
            missingAssetRoots: Array.isArray(state.inputGateNeedsHuman.missingAssetRoots)
              ? [...state.inputGateNeedsHuman.missingAssetRoots]
              : [],
            missingFixtures: Array.isArray(state.inputGateNeedsHuman.missingFixtures)
              ? [...state.inputGateNeedsHuman.missingFixtures]
              : [],
          }
        : null;
    console.log(
      JSON.stringify(
        {
          status: state.status,
          currentStep: state.currentStep,
          completedSteps: state.completedSteps,
          audit1Verdict: state.audit1Verdict,
          audit2Verdict: state.audit2Verdict,
          finalAuditVerdict: state.finalAuditVerdict || state.audit2Verdict || state.audit1Verdict || null,
          replanCount: state.replanCount || 0,
          steeringCount: Number(state.steeringCount || 0),
          deltaCycle: Number(state.deltaCycle || 0),
          pendingBtwCount: getBtwStatus(cwd).pendingCount,
          steeringHistory: Array.isArray(state.steeringHistory) ? state.steeringHistory.slice(-10) : [],
          steeringNotes: Array.isArray(state.steeringNotes) ? state.steeringNotes : [],
          activeSteering: state.activeSteering || null,
          checkpoints: state.checkpoints || null,
          refineNeedsHuman: state.refineNeedsHuman || null,
          prdEnabled: Boolean(state.prdEnabled),
          prdSourcePath: state.prdSourcePath || null,
          prdGateNeedsHuman: state.prdGateNeedsHuman || null,
          prdGateApproved: Boolean(state.prdGateApproved),
          publishedPrd: state.publishedPrd || null,
          inputGateNeedsHuman: statusInputGate,
          deployEnabled: Boolean(state.deployEnabled),
          deployStatus: state.deployStatus || null,
          deployTarget: state.deployTarget || null,
          deployCommit: state.deployCommit || null,
          deployRollbackRef: state.deployRollbackRef || null,
          deployGateApproved: Boolean(state.deployGateApproved),
          deployNeedsHuman: state.deployNeedsHuman || null,
          deploySummary: state.deploySummary || null,
          deployCancelledByBtw: Boolean(state.deployCancelledByBtw),
          runtimeDir: getRuntimeRelPath(cwd),
          inputsFile: getRuntimeRelPath(cwd, 'live-inputs.local.env'),
          auditNeedsHuman: state.auditNeedsHuman || null,
          liveCasesFile:
            state.liveVerifyCasesFile ||
            statusLiveInfo.casesFileRelPath ||
            statusConfig.liveCasesFile ||
            getRuntimeRelPath(cwd, 'live-verify-cases.md'),
          liveCasesFileExplicit: Boolean(statusConfig.liveCasesFileExplicit),
          liveHumanWaitTimeoutMs: statusConfig.liveHumanWaitTimeoutMs,
          liveTestsDir: statusConfig.liveTestsDir,
          liveAutoInit: statusConfig.liveAutoInit,
          liveAutoPromote: statusConfig.liveAutoPromote,
          livePromoteSummary: state.livePromoteSummary || null,
          liveVerifyCoverage: statusCoverage,
          liveVerifyWait: state.liveVerifyWait || null,
          liveVerifyStatus: state.liveVerifyStatus || null,
          liveVerifyNeedsHuman: state.liveVerifyNeedsHuman || null,
          liveVerifyProgress: state.liveVerifyProgress || null,
          liveVerifyMetrics: state.liveVerifyMetrics || null,
          liveVerifyGateApproved: Boolean(state.liveVerifyGateApproved),
          reviewUnresolvedWarning: state.reviewUnresolvedWarning || null,
          reviewMetrics: state.reviewMetrics || null,
          error: state.error,
          errorHistory: Array.isArray(state.errorHistory) ? state.errorHistory.slice(-10) : [],
          updatedAt: state.updatedAt,
        },
        null,
        2,
      ),
    );
    const stats = computeRunStats(state);
    if (stats.calls.length > 0) {
      console.log('');
      console.log(renderStatsTables(stats, { title: 'Super-Orch 当前进度统计' }));
    }
    return;
  }

  const cliOverrides = {
    neoModel: opts.neoModel,
    neoEffort: opts.neoEffort,
    coderModel: opts.coderModel,
    coderEffort: opts.coderEffort,
    maxRefineRounds: opts.rounds,
    maxVerifyRetries: opts.verifyRetries,
    maxReplans: opts.maxReplans,
    maxTransientRetries: opts.maxTransientRetries,
    stepTimeoutMs: opts.stepTimeoutMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    verify: opts.verify,
    noVerify: opts.noVerify,
    keepWip: opts.keepWip,
    autoCommit: opts.autoCommit,
    maxAuditRounds: opts.maxAuditRounds,
    strictAudit: opts.strictAudit,
    forceAudit2: opts.forceAudit2,
    liveVerify: opts.liveVerify,
    maxLiveFixRounds: opts.maxLiveFixRounds,
    liveVerifyGate: opts.liveVerifyGate,
    postLiveAudit: opts.postLiveAudit,
    liveVerifyTimeoutMs: opts.liveVerifyTimeoutMs,
    liveCasesFile: opts.liveCasesFile,
    liveHumanWaitTimeoutMs: opts.liveHumanWaitTimeoutMs,
    liveTestsDir: opts.liveTestsDir,
    liveAutoInit: opts.liveAutoInit,
    liveAutoPromote: opts.liveAutoPromote,
    ...(Object.keys(opts.liveAssetRoots || {}).length > 0 ? { liveAssetRoots: opts.liveAssetRoots } : {}),
    liveFixtureMaxBytes: opts.liveFixtureMaxBytes,
    standalone: opts.noStandalone ? false : undefined,
    report: opts.report,
    archive: opts.archive,
    reportDir: opts.reportDir,
    prd: opts.prd,
    prdDir: opts.prdDir,
    prdGate: opts.prdGate,
    deploy: opts.deploy,
    deployGate: opts.deployGate,
    deployPlanFile: opts.deployPlan,
    deployTimeoutMs: opts.deployTimeoutMs,
    slug: opts.slug,
    verbose: opts.verbose,
    introspect: opts.introspect,
    introspectSync: opts.introspectSync,
  };
  if (cliOverrides.verify !== undefined && cliOverrides.noVerify === undefined) {
    cliOverrides.noVerify = false;
  }

  if (opts.rollback) {
    if (opts.spawn) {
      throw new Error('--rollback cannot be combined with --spawn.');
    }
    const rollbackState = loadState(cwd);
    if (!rollbackState) {
      throw new Error(`No ${getRuntimeRelPath(cwd, 'state.json')} found to rollback.`);
    }
    const rollbackDeployable =
      ['passed', 'failed', 'rolled_back'].includes(String(rollbackState.deployStatus || '')) ||
      rollbackState.deployNeedsHuman?.kind === 'deploy_failed';
    if (!rollbackDeployable) {
      throw new Error(
        `Refusing to roll back: no deployable state found (deployStatus=${rollbackState.deployStatus || 'none'}). Rollback requires a previous passed/failed deployment.`,
      );
    }
    const rollbackConfig = rollbackState.config
      ? mergeResumeConfig(cwd, rollbackState.config, cliOverrides)
      : resolveConfig(cwd, cliOverrides);
    acquireRunLock(cwd, { mode: 'rollback', liveTestsDir: rollbackConfig.liveTestsDir });
    try {
      const logger = createLogger(cwd, { liveTestsDir: rollbackConfig.liveTestsDir });
      const git = createGitGuard();
      const result = await runDeployRollback({
        cwd,
        config: rollbackConfig,
        git,
        logger,
        skipEnvCheck: Boolean(opts.skipEnvCheck),
      });
      const savedState = loadState(cwd) || rollbackState;
      // Keep the original deployed commit immutable for audit; record rollback HEAD separately.
      savedState.deployCommit = savedState.deployCommit || result.commit || null;
      savedState.deployRollbackRef =
        result.rollbackRef || result.commit || savedState.deployRollbackRef || null;
      savedState.deployRollbackCommit = result.commit || savedState.deployRollbackRef || null;
      savedState.deployTarget =
        result.target || savedState.deployTarget || result.planInfo?.metadata?.environment || null;
      savedState.deployGateApproved = false;
      savedState.deployGateApprovalFingerprint = null;
      const planText = fs.existsSync(getRuntimePath(cwd, 'plan.md'))
        ? fs.readFileSync(getRuntimePath(cwd, 'plan.md'), 'utf8')
        : '';
      const refreshRollbackArtifacts = () => {
        syncDeploySectionToFiles(cwd, savedState, {
          logger,
          redactValues: Array.isArray(result.redactValues) ? result.redactValues : [],
        });
        const verifyInfo = resolveVerifyCommands({ cwd, config: rollbackConfig, planText });
        let gitStat = '';
        try {
          if (git.isGitRepo(cwd) && typeof git.getStatusShort === 'function') {
            gitStat = git.getStatusShort(cwd, {
              extraExcludes: [`${rollbackConfig.liveTestsDir || '.super-orch/live-tests'}/local`],
            });
          }
        } catch {
          gitStat = '';
        }
        writeSummaryFile(cwd, savedState, {
          verifyInfo,
          gitStat,
          redactValues: Array.isArray(result.redactValues) ? result.redactValues : [],
        });
        refreshDeployArchiveCopies(cwd, savedState, {
          logger,
          config: rollbackConfig,
          planFileRel: result.planInfo?.planFileRel || null,
        });
      };
      if (result.planInfo?.planFileRel) savedState.deployPlanFile = result.planInfo.planFileRel;
      if (result.ok && result.status === 'rolled_back') {
        savedState.deployStatus = 'rolled_back';
        savedState.deployNeedsHuman = null;
        savedState.status = 'completed';
        savedState.currentStep = null;
        savedState.error = null;
        savedState.deploySummary = {
          status: 'rolled_back',
          target: savedState.deployTarget,
          commit: savedState.deployCommit,
          rollbackRef: savedState.deployRollbackRef,
          rollbackSteps: Array.isArray(result.rollbackSteps) ? result.rollbackSteps.length : 0,
          envCheckSkipped: result.envCheckSkipped === true,
          at: new Date().toISOString(),
        };
        recordStepResult(savedState, 'deploy', {
          status: 'rolled_back',
          rolledBack: true,
          target: savedState.deployTarget,
          commit: savedState.deployCommit,
          rollbackRef: savedState.deployRollbackRef,
          envCheckSkipped: result.envCheckSkipped === true,
          reportPath: result.reportPath || null,
        });
        saveState(cwd, savedState);
        refreshRollbackArtifacts();
        console.log(
          `✅ 已回滚：target=${savedState.deployTarget || 'n/a'} · commit=${savedState.deployCommit ? String(savedState.deployCommit).slice(0, 12) : 'n/a'} · report=${result.reportPath || getRuntimeRelPath(cwd, 'deploy-report.md')}${
            result.envCheckSkipped === true
              ? ' · envCheckSkipped=true（已显式 --skip-env-check 跳过回滚前环境变量检查）'
              : ''
          }`,
        );
      } else {
        const errors = Array.isArray(result.errors) ? result.errors.filter(Boolean) : [];
        savedState.deployStatus = 'failed';
        savedState.status = 'needs_human';
        savedState.currentStep = 'deploy';
        savedState.deployNeedsHuman = {
          kind: 'deploy_failed',
          phase: 'rollback',
          failedStage: result.failedStage || 'rollback',
          failedCommand: result.failedCommand || null,
          exitCode: result.exitCode ?? null,
          errors,
          ...(Array.isArray(result.missingEnvKeys) && result.missingEnvKeys.length > 0
            ? { missingEnvKeys: [...result.missingEnvKeys] }
            : {}),
          envCheckSkipped: result.envCheckSkipped === true,
          reportPath: result.reportPath || null,
          at: new Date().toISOString(),
          hint:
            result.failedStage === 'preflight_env'
              ? '回滚前必需环境变量键缺失；补齐本地私密 env 后重试，或显式传 --skip-env-check 临时跳过（会在报告与输出中标注）'
              : '回滚失败；查看 deploy-report.md 修复后重新运行 super-orch --rollback',
        };
        savedState.deploySummary = {
          status: 'failed',
          phase: 'rollback',
          target: savedState.deployTarget,
          commit: savedState.deployCommit,
          failedStage: result.failedStage || 'rollback',
          error: errors[0] || 'rollback failed',
          envCheckSkipped: result.envCheckSkipped === true,
          at: new Date().toISOString(),
        };
        recordStepResult(savedState, 'deploy', {
          status: 'failed',
          rolledBack: false,
          phase: 'rollback',
          target: savedState.deployTarget,
          commit: savedState.deployCommit,
          failedStage: result.failedStage || 'rollback',
          exitCode: result.exitCode ?? null,
          envCheckSkipped: result.envCheckSkipped === true,
          reportPath: result.reportPath || null,
        });
        saveState(cwd, savedState);
        refreshRollbackArtifacts();
        const message = `❌ 回滚失败：${errors[0] || 'rollback command failed'} · 查看 ${result.reportPath || getRuntimeRelPath(cwd, 'deploy-report.md')}${
          result.failedStage === 'preflight_env'
            ? ' · 补齐缺失的环境变量键，或显式传 --skip-env-check 跳过环境检查'
            : '，修复后重新运行 super-orch --rollback'
        }`;
        try {
          if (typeof logger.err === 'function') logger.err(message);
        } catch {
          // ignore logger failure
        }
        throw new Error(message);
      }
    } finally {
      releaseRunLock(cwd);
    }
    return;
  }

  // On --resume, default to the saved run config snapshot; only explicit CLI flags override it.
  let config;
  if (opts.resume && !opts.ignoreSavedConfig) {
    const savedState = loadState(cwd);
    config = savedState?.config
      ? mergeResumeConfig(cwd, savedState.config, cliOverrides)
      : resolveConfig(cwd, cliOverrides);
  } else {
    config = resolveConfig(cwd, cliOverrides);
  }

  if (opts.fromPrd) {
    try {
      resolvePrdSourcePath(cwd, opts.fromPrd, { prdDir: config.prdDir });
    } catch (err) {
      throw new Error(`Cannot run --from-prd: ${err.message}`);
    }
  }

  // Spawn inside a managed Orca terminal tab in the active worktree (instant return, zero GUI timeout)
  if (opts.spawn) {
    const orca = createOrcaClient({ cwd });
    const command = buildSpawnCommand(argv);
    const res = orca.spawnManagedTerminal({ title: opts.title, command });
    orca.setWorktreeStatus({
      comment: 'Super-Orch 已在托管终端启动...',
      workspaceStatus: 'in-progress',
    });
    console.log(JSON.stringify({ spawned: true, command, terminal: res?.result || res }, null, 2));
    return;
  }

  const logger = createLogger(cwd, { liveTestsDir: config.liveTestsDir });
  const rtInfo = resolveRuntimeDirInfo(cwd);
  if (rtInfo.legacy) {
    logger.warn(
      `Detected legacy runtime directory "${rtInfo.relPath}/". Staying on "${rtInfo.relPath}/" for backward compatibility; new workspaces use ".super-orch/runtime/" and ".super-orch/live-tests/".`,
    );
  }
  const orca = createOrcaClient({ cwd, logger });
  const git = createGitGuard();

  let lockHeld = false;
  let exiting = false;
  const releaseLock = () => {
    if (!lockHeld) return;
    releaseRunLock(cwd);
    lockHeld = false;
  };
  const handleTermination = (signal) => {
    if (exiting) return;
    exiting = true;
    try {
      releaseAllActiveResourceLocks();
    } catch {
      // ignore lock cleanup failures
    }
    try {
      const killed = killActiveChildren();
      if (killed > 0) logger.warn(`Killed ${killed} active child process tree(s) on ${signal}.`);
    } catch {
      // ignore cleanup failures
    }
    try {
      const st = loadState(cwd);
      if (st && st.status === 'running') {
        const at = new Date().toISOString();
        st.status = 'paused';
        st.pausedAt = at;
        st.deployGateApproved = false;
        st.deployGateApprovalFingerprint = null;
        st.error = {
          step: st.currentStep,
          message: `Interrupted by ${signal} — run \`super-orch --resume\` to continue.`,
          at,
        };
        st.errorHistory = Array.isArray(st.errorHistory) ? st.errorHistory : [];
        st.errorHistory.push({ status: 'paused', step: st.currentStep, message: st.error.message, signal, at });
        if (st.errorHistory.length > 20) st.errorHistory = st.errorHistory.slice(-20);
        saveState(cwd, st);
      }
    } catch {
      // best-effort pause persistence
    }
    try {
      const st = loadState(cwd);
      const baseName = st?.originalDisplayName ? stripStatusPrefix(st.originalDisplayName) : '';
      orca.setWorktreeStatus({
        displayName: baseName ? `⏸️ ${baseName}` : undefined,
        comment: `⏸️ Super-Orch 已暂停 (${signal}) · 运行 super-orch --resume 续跑`,
        workspaceStatus: 'in-progress',
      });
      orca.renameCurrentTerminal('⏸️ Super-Orch');
    } catch {
      // ignore badge failures
    }
    logger.warn(`Super-Orch paused by ${signal}. Run \`super-orch --resume\` to continue.`);
    releaseLock();
    process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129);
  };
  const terminationSignals =
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of terminationSignals) {
    try {
      process.once(signal, () => handleTermination(signal));
    } catch {
      // signal not supported on this platform/runtime
    }
  }

  const modeLabel = opts.resume
    ? 'resume'
    : opts.fromPrd
      ? 'from-prd'
      : opts.fromPlan
        ? 'from-plan'
        : opts.task
          ? 'task'
          : 'interactive';
  const lock = acquireRunLock(cwd, { mode: modeLabel, liveTestsDir: config.liveTestsDir });
  lockHeld = true;
  if (lock.stale) {
    logger.warn(`Took over stale ${getRuntimeRelPath(cwd, 'run.lock')} from dead pid ${lock.stale.pid}.`);
  }

  let pendingIntrospectJobDir = null;
  let pendingIntrospectSync = false;
  try {
    // Interactive grill-me -> auto-handoff mode (when invoked as bare `super-orch`)
    let mode = 'from-plan';
    if (opts.resume) {
      mode = 'resume';
    } else if (opts.fromPrd) {
      mode = 'from-prd';
    } else if (opts.fromPlan) {
      const planPath = getRuntimePath(cwd, 'plan.md');
      if (!fs.existsSync(planPath)) {
        throw new Error(`Cannot run --from-plan: ${getRuntimeRelPath(cwd, 'plan.md')} does not exist. Run \`super-orch --init-plan\` or align in chat first.`);
      }
      mode = 'from-plan';
    } else if (opts.task) {
      mode = 'task';
    } else {
      // Bare `super-orch`: launch interactive agy (grill-me), then auto-handoff once plan.md exists
      ensureAiDir(cwd, { liveTestsDir: config.liveTestsDir });
      const planPath = getRuntimePath(cwd, 'plan.md');
      const planRel = getRuntimeRelPath(cwd, 'plan.md');
      const prevMtime = fs.existsSync(planPath) ? fs.statSync(planPath).mtimeMs : 0;
      logger.step(`Stage A: Launching interactive Antigravity (grill-me). Exit agy after writing ${planRel} to start Super-Orch.`);
      orca.setWorktreeStatus({
        comment: 'Super-Orch [阶段A] agy grill-me 需求对齐中...',
        workspaceStatus: 'in-progress',
      });

      await runAgyInteractive({
        cwd,
        initialPrompt: PROMPTS.interactiveGrill('', { prdEnabled: config.prd !== false }),
        model: config.neoModel,
      });

      const newExists = fs.existsSync(planPath);
      const newMtime = newExists ? fs.statSync(planPath).mtimeMs : 0;
      if (!newExists || (prevMtime > 0 && newMtime === prevMtime)) {
        logger.warn(`${planRel} was not created/updated during interactive session. Exiting without starting pipeline.`);
        return;
      }
      logger.ok(`${planRel} detected! Taking over in full autonomous mode...`);
      mode = 'from-plan';
    }

    const pipelineResult = await runPipeline({
      cwd,
      config,
      mode,
      task: opts.task,
      prdSourcePath: opts.fromPrd || undefined,
      resume: opts.resume,
      force: opts.force,
      deps: {
        agy: runAgyPrint,
        opencode: runOpencode,
        orca,
        git,
        logger,
      },
    });
    if (pipelineResult?.introspectJobDir) {
      pendingIntrospectJobDir = pipelineResult.introspectJobDir;
      pendingIntrospectSync = Boolean(config.introspectSync);
    }
  } catch (err) {
    if (err?.introspectJobDir) {
      pendingIntrospectJobDir = err.introspectJobDir;
      pendingIntrospectSync = Boolean(err.introspectSync ?? config.introspectSync);
    }
    throw err;
  } finally {
    releaseLock();
    try {
      releaseAllActiveResourceLocks();
    } catch {
      // ignore lock cleanup failures
    }
    if (pendingIntrospectJobDir) {
      // Layer 2 worker is launched strictly after run.lock and resource locks are released.
      try {
        if (pendingIntrospectSync) {
          await runIntrospectJob(pendingIntrospectJobDir);
        } else {
          spawnIntrospectWorker(pendingIntrospectJobDir);
        }
      } catch (introspectErr) {
        try {
          logger.warn(`[introspect] Failed to launch Layer 2 worker (non-fatal): ${introspectErr?.message || introspectErr}`);
        } catch {
          // worker issues must never alter the main exit code
        }
      }
    }
  }
}

main().catch((err) => {
  console.error(`\n[Super-Orch Error] ${err.message}`);
  process.exitCode = 1;
});

