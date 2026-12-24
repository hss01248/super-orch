import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeRelPath } from '../../paths.mjs';
import {
  diffConfigs,
  pickSavedConfig,
} from '../../config.mjs';
import {
  createInitialState,
  generateRunId,
  loadState,
  rotateRunLog,
  saveState,
} from '../../state.mjs';
import { getWorkflowBuildInfo } from '../../introspect/paths.mjs';
import {
  cleanStaleRunArtifacts,
} from '../../archive.mjs';
import {
  hasPendingBtwInbox,
} from '../../btw.mjs';
import {
  DEFAULT_PRD_DIR,
  DEFAULT_PRD_FILE,
  inspectPrdDocument,
  loadAndStageFromPrd,
  resolvePrdSourcePath,
  snapshotInitialPrdIfMissing,
} from '../../prd.mjs';
import {
  stripStatusPrefix,
} from '../../runners/orca.mjs';

export function initializePipelineState(ctx) {
  const {
    cwd,
    config,
    mode,
    task,
    prdSourcePath,
    resume,
    force,
    git,
    orca,
    logger,
    planPath,
    taskPath,
    prdPath,
    prdFileExists,
    getLocalLiveExcludes,
    clearStaleLiveVerifyBlocker,
  } = ctx;
  let state = null;

  let resumedPrdGate = false;
  let completedBtwWakeupPending = false;
  if (resume) {
    state = loadState(cwd);
    if (!state) {
      throw new Error('No .ai/state.json found to resume. Start with --from-plan or --task.');
    }
    const completedBtwWakeup =
      state.status === 'completed' && !force && hasPendingBtwInbox(cwd);
    if (state.status === 'completed' && !force && !completedBtwWakeup) {
      throw new Error(
        'This workspace run is already completed. Start a new run with --from-plan/--task, or pass --force to re-run idempotent finalize.',
      );
    }
    const previousError = state.error || null;
    const savedConfig = state.config || {};
    const configChanges = diffConfigs(savedConfig, config);
    state.status = 'running';
    state.error = null;
    state.errorHistory = Array.isArray(state.errorHistory) ? state.errorHistory : [];
    state.config = { ...state.config, ...pickSavedConfig(config) };
    state.replanCount = state.replanCount || 0;
    state.replans = state.replans || [];
    state.steeringCount = Number.isFinite(Number(state.steeringCount))
      ? Math.max(0, Math.trunc(Number(state.steeringCount)))
      : 0;
    state.steeringHistory = Array.isArray(state.steeringHistory) ? state.steeringHistory : [];
    state.steeringNotes = Array.isArray(state.steeringNotes)
      ? state.steeringNotes.map(String).filter(Boolean)
      : [];
    state.activeSteering =
      state.activeSteering && typeof state.activeSteering === 'object' ? state.activeSteering : null;
    state.deltaCycle = Number.isFinite(Number(state.deltaCycle))
      ? Math.max(0, Math.trunc(Number(state.deltaCycle)))
      : 0;
    const buildInfo = getWorkflowBuildInfo();
    if (!state.runId || typeof state.runId !== 'string' || !state.runId.trim()) {
      state.runId = generateRunId();
    }
    state.workflowVersion = state.workflowVersion || buildInfo.workflowVersion;
    state.workflowCommit = state.workflowCommit || buildInfo.workflowCommit;
    state.introspect = state.introspect && typeof state.introspect === 'object' ? state.introspect : null;
    const priorHumanWait = Number(state.humanWaitSec);
    state.humanWaitSec = Number.isFinite(priorHumanWait) && priorHumanWait > 0 ? priorHumanWait : 0;
    if (state.pausedAt) {
      const pausedMs = new Date(state.pausedAt).getTime();
      if (Number.isFinite(pausedMs)) {
        state.humanWaitSec += Math.max(0, (Date.now() - pausedMs) / 1000);
      }
    }
    state.pausedAt = null;
    if (completedBtwWakeup) {
      completedBtwWakeupPending = true;
      logger.info(
        `[resume] Detected pending /super-orch-btw change(s) on a completed run — starting incremental phase #${state.deltaCycle + 1} (preserving baseCommit, publishedPrd, formalReportPath and calls).`,
      );
    }
    state.completedSteps = Array.isArray(state.completedSteps) ? state.completedSteps : [];
    state.steps = state.steps && typeof state.steps === 'object' ? state.steps : {};
    state.checkpoints = {
      cp0: null,
      cp1: null,
      cp2: null,
      cp3: null,
      cp4: null,
      cp5: null,
      cp6: null,
      ...state.checkpoints,
    };
    state.sessions = {
      coderRefine: null,
      coderFix3: null,
      coderLiveVerify: null,
      coderLiveFix: null,
      coderFixPostLive: null,
      ...state.sessions,
    };
    state.auditRounds = Array.isArray(state.auditRounds) ? state.auditRounds : [];
    state.reviewMetrics = {
      selfReviewChangedFiles: null,
      selfReviewVerifySkipped: false,
      diffTruncatedCount: 0,
      sourceGuardTriggered: 0,
      protectedAiRestoredCount: 0,
      ...state.reviewMetrics,
    };
    state.refineNeedsHuman = null;
    state.prdEnabled = Boolean(state.prdEnabled);
    state.prdSourcePath =
      typeof state.prdSourcePath === 'string' && state.prdSourcePath.trim() ? state.prdSourcePath : null;
    state.prdSourceInsidePrdDir = Boolean(state.prdSourceInsidePrdDir);
    state.prdGateNeedsHuman =
      state.prdGateNeedsHuman && typeof state.prdGateNeedsHuman === 'object' ? state.prdGateNeedsHuman : null;
    state.prdGateApproved = Boolean(state.prdGateApproved);
    state.publishedPrd =
      state.publishedPrd && typeof state.publishedPrd === 'object' ? state.publishedPrd : null;
    if (state.prdGateNeedsHuman) {
      resumedPrdGate = true;
      state.prdGateApproved = true;
      state.prdGateNeedsHuman = null;
      if (prdFileExists()) {
        const refreshedPrd = inspectPrdDocument(fs.readFileSync(prdPath, 'utf8'));
        state.prdEnabled = config?.prd !== false && refreshedPrd.enabled;
        if (state.prdEnabled) snapshotInitialPrdIfMissing(cwd);
      } else {
        state.prdEnabled = false;
      }
      logger.info(
        `[resume] Product documentation gate approved — reloaded ${getRuntimeRelPath(cwd, 'prd.md')} (enabled=${state.prdEnabled}).`,
      );
    }
    state.inputGateNeedsHuman =
      state.inputGateNeedsHuman && typeof state.inputGateNeedsHuman === 'object'
        ? state.inputGateNeedsHuman
        : null;
    state.inputGatePauseCount = Math.max(0, Number(state.inputGatePauseCount || 0) || 0);
    state.liveVerifyCasesFile =
      state.liveVerifyCasesFile || state.config?.liveCasesFile || getRuntimeRelPath(cwd, 'live-verify-cases.md');
    state.liveVerifyCoverage =
      state.liveVerifyCoverage && typeof state.liveVerifyCoverage === 'object'
        ? state.liveVerifyCoverage
        : null;
    state.liveVerifyWait =
      state.liveVerifyWait && typeof state.liveVerifyWait === 'object' ? state.liveVerifyWait : null;
    if (state.liveVerifyWait) state.liveVerifyWait = null;

    state.liveVerifyStatus = state.liveVerifyStatus ?? null;
    const prevLiveProgress =
      state.liveVerifyProgress && typeof state.liveVerifyProgress === 'object'
        ? state.liveVerifyProgress
        : {};
    const toNonNegInt = (value, fallback = 0) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
    };
    state.liveVerifyProgress = {
      phase: ['verify', 'audit_post_live', 'fix_post_live', 'final_verify', 'done'].includes(
        prevLiveProgress.phase,
      )
        ? prevLiveProgress.phase
        : 'verify',
      preLiveCp: prevLiveProgress.preLiveCp ?? null,
      latestLiveCp: prevLiveProgress.latestLiveCp ?? null,
      attempts: toNonNegInt(prevLiveProgress.attempts),
      passedCases: Array.isArray(prevLiveProgress.passedCases)
        ? prevLiveProgress.passedCases.map(String)
        : [],
      pendingCases: Array.isArray(prevLiveProgress.pendingCases)
        ? prevLiveProgress.pendingCases.map(String)
        : [],
      failedCases: Array.isArray(prevLiveProgress.failedCases)
        ? prevLiveProgress.failedCases.map(String)
        : [],
      fixRoundsRun: toNonNegInt(prevLiveProgress.fixRoundsRun),
      totalFixRoundsRun: toNonNegInt(prevLiveProgress.totalFixRoundsRun ?? prevLiveProgress.fixRoundsRun),
      triageCount: toNonNegInt(prevLiveProgress.triageCount),
      liveFixMadeChanges: Boolean(prevLiveProgress.liveFixMadeChanges),
      fallbackToDeskdive: Boolean(prevLiveProgress.fallbackToDeskdive),
      lastStatus: typeof prevLiveProgress.lastStatus === 'string' ? prevLiveProgress.lastStatus : null,
      driversUsed: Array.isArray(prevLiveProgress.driversUsed)
        ? prevLiveProgress.driversUsed.map(String)
        : [],
      waitCount: toNonNegInt(prevLiveProgress.waitCount),
    };
    state.liveVerifyNeedsHuman =
      state.liveVerifyNeedsHuman && typeof state.liveVerifyNeedsHuman === 'object'
        ? state.liveVerifyNeedsHuman
        : null;
    if (state.inputGateNeedsHuman || state.currentStep === 'input_gate') {
      const inputGateCompleted = state.completedSteps.includes('input_gate');
      if (!inputGateCompleted && state.steps && Object.prototype.hasOwnProperty.call(state.steps, 'input_gate')) {
        delete state.steps.input_gate;
      }
      if (state.inputGateNeedsHuman) {
        logger.info('[resume] Re-checking pre-implement human input gate after human input...');
      }
      state.inputGateNeedsHuman = null;
    }
    state.liveVerifyGateApproved = Boolean(state.liveVerifyGateApproved);
    state.liveVerifyMetrics =
      state.liveVerifyMetrics && typeof state.liveVerifyMetrics === 'object'
        ? state.liveVerifyMetrics
        : null;
    state.livePromoteSummary =
      state.livePromoteSummary && typeof state.livePromoteSummary === 'object'
        ? state.livePromoteSummary
        : null;

    // Deploy state normalization + --resume semantics.
    state.deployCancelledByBtw = state.deployCancelledByBtw === true;
    state.deployEnabled = config?.deploy === true && !state.deployCancelledByBtw;
    state.deployStatus = typeof state.deployStatus === 'string' && state.deployStatus.trim()
      ? state.deployStatus.trim()
      : null;
    state.deployTarget =
      typeof state.deployTarget === 'string' && state.deployTarget.trim() ? state.deployTarget : null;
    state.deployCommit =
      typeof state.deployCommit === 'string' && state.deployCommit.trim() ? state.deployCommit : null;
    state.deployRollbackRef =
      typeof state.deployRollbackRef === 'string' && state.deployRollbackRef.trim()
        ? state.deployRollbackRef
        : null;
    state.deployGateApproved = Boolean(state.deployGateApproved);
    state.deployGateApprovalFingerprint =
      typeof state.deployGateApprovalFingerprint === 'string' && state.deployGateApprovalFingerprint.trim()
        ? state.deployGateApprovalFingerprint.trim()
        : null;
    state.deployNeedsHuman =
      state.deployNeedsHuman && typeof state.deployNeedsHuman === 'object'
        ? state.deployNeedsHuman
        : null;
    state.deploySummary =
      state.deploySummary && typeof state.deploySummary === 'object'
        ? state.deploySummary
        : typeof state.deploySummary === 'string'
          ? { summary: state.deploySummary }
          : null;
    state.finalizeSoftResetDone = state.finalizeSoftResetDone === true;
    state.deployPlanFile =
      typeof state.deployPlanFile === 'string' && state.deployPlanFile.trim()
        ? state.deployPlanFile.trim()
        : null;
    const deployPause = state.deployNeedsHuman;
    if (deployPause && typeof deployPause === 'object') {
      if (deployPause.kind === 'deploy_gate') {
        state.deployGateApproved = true;
        state.deployGateApprovalFingerprint =
          typeof deployPause.approvalFingerprint === 'string' && deployPause.approvalFingerprint.trim()
            ? deployPause.approvalFingerprint.trim()
            : null;
        state.deployNeedsHuman = null;
        logger.info(
          '[resume] Deploy gate approved once for this resume; the deployment preview will execute and the approval flag resets afterward.',
        );
      } else if (
        ['deploy_plan_blocked', 'deploy_dirty_tree', 'deploy_env_blocked', 'deploy_failed', 'deploy_branch_mismatch'].includes(
          deployPause.kind,
        )
      ) {
        state.deployGateApproved = false;
        state.deployGateApprovalFingerprint = null;
        if (deployPause.kind === 'deploy_failed' && (deployPause.phase === 'rollback' || deployPause.phase === 'post_deploy')) {
          // Failed rollback / post-deploy AI error must never fall back to re-running deploy commands on --resume.
          state.deployNeedsHuman = deployPause;
          logger.info(
            deployPause.phase === 'rollback'
              ? '[resume] Previous deploy rollback failed; resume will not re-run deploy. Fix the issue and run `super-orch --rollback`.'
              : '[resume] Previous deploy execution already ran commands before an AI Check/Diagnose error; resume will not re-run deploy. Inspect deploy-report.md and run `super-orch --rollback` or start a new run.',
          );
        } else {
          state.deployNeedsHuman = null;
          const deployIdx = state.completedSteps.indexOf('deploy');
          if (deployIdx >= 0) state.completedSteps.splice(deployIdx, 1);
          if (state.steps && Object.prototype.hasOwnProperty.call(state.steps, 'deploy')) {
            delete state.steps.deploy;
          }
          // Human fixes made during a deploy pause must be eligible for finalize auto-commit again.
          const commitIdx = state.completedSteps.indexOf('commit');
          if (commitIdx >= 0) state.completedSteps.splice(commitIdx, 1);
          if (state.steps && Object.prototype.hasOwnProperty.call(state.steps, 'commit')) {
            delete state.steps.commit;
          }
          state.finalCommit = null;
          delete state.finalCommitError;
          if (deployPause.kind === 'deploy_plan_blocked' || deployPause.kind === 'deploy_dirty_tree' || deployPause.kind === 'deploy_env_blocked' || deployPause.kind === 'deploy_branch_mismatch') {
            logger.info(`[resume] Re-checking deploy preflight after ${deployPause.kind}...`);
          } else {
            logger.info('[resume] Re-running deploy/health checks after deploy_failed pause...');
          }
        }
      }
    }

    // A previously skipped deploy must be re-runnable when --resume explicitly enables deploy.
    if (
      config?.deploy === true &&
      !state.deployCancelledByBtw &&
      state.deployStatus === 'skipped' &&
      !state.deployNeedsHuman
    ) {
      const deployIdx = state.completedSteps.indexOf('deploy');
      if (deployIdx >= 0) state.completedSteps.splice(deployIdx, 1);
      if (state.steps && Object.prototype.hasOwnProperty.call(state.steps, 'deploy')) {
        delete state.steps.deploy;
      }
      state.deployStatus = null;
    }

    const lvPause = state.liveVerifyNeedsHuman;
    if (lvPause && typeof lvPause === 'object') {
      if (lvPause.kind === 'live_verify_gate') {
        state.liveVerifyGateApproved = true;
        state.liveVerifyNeedsHuman = null;
      } else if (
        lvPause.kind === 'live_verify_env_blocked' ||
        lvPause.kind === 'live_verify_lock_busy' ||
        lvPause.kind === 'live_verify_coverage_gap'
      ) {
        state.liveVerifyNeedsHuman = null;
      } else if (lvPause.kind === 'live_verify_failed' || lvPause.kind === 'live_triage_abort') {
        state.liveVerifyNeedsHuman = null;
        state.liveVerifyProgress.fixRoundsRun = 0;
        state.liveVerifyProgress.passedCases = [];
        state.liveVerifyProgress.driversUsed = [];
        state.liveVerifyProgress.lastStatus = null;
        clearStaleLiveVerifyBlocker();
      } else if (lvPause.kind === 'post_live_strict_audit_gate') {
        for (const stepName of ['audit_post_live', 'fix_post_live']) {
          const idx = state.completedSteps.indexOf(stepName);
          if (idx >= 0) state.completedSteps.splice(idx, 1);
          delete state.steps[stepName];
        }
        state.liveVerifyProgress.phase = 'audit_post_live';
      }
    }

    // Strict-audit gate resume: re-open the gated audit + fix steps so human edits get a real re-audit
    // instead of hitting the same gate again. state.auditNeedsHuman is intentionally kept so the resumed
    // audit can capture manual working-tree edits into a checkpoint.
    let reopenedAuditRound = null;
    if (state.auditNeedsHuman?.kind === 'strict_audit_gate') {
      const round = Math.max(1, Math.min(3, Math.trunc(Number(state.auditNeedsHuman.round || 2))));
      for (const stepName of [`audit_${round}`, `fix_${round}`]) {
        const idx = state.completedSteps.indexOf(stepName);
        if (idx >= 0) state.completedSteps.splice(idx, 1);
        delete state.steps[stepName];
      }
      state.auditRounds = state.auditRounds.filter((entry) => entry.round !== round);
      if (round === 1) {
        state.audit1Verdict = null;
        state.audit1BlockingCount = 0;
        state.audit1HasActionItems = true;
      } else if (round === 2) {
        state.audit2Verdict = null;
      }
      // Advance the reopened round's toRef checkpoint so fix_N / human commits are visible in the re-audit diff.
      const headCommit = typeof git?.getHeadCommit === 'function' ? git.getHeadCommit(cwd) : null;
      if (round === 1 && (state.checkpoints.cp2 || headCommit)) {
        state.checkpoints.cp1 = state.checkpoints.cp2 || headCommit;
      } else if (round === 2 && (state.checkpoints.cp3 || headCommit)) {
        state.checkpoints.cp2 = state.checkpoints.cp3 || headCommit;
      } else if (round === 3 && (state.checkpoints.cp4 || headCommit)) {
        state.checkpoints.cp3 = state.checkpoints.cp4 || headCommit;
      }
      state.finalAuditVerdict = null;
      state.finalAuditBlockingCount = 0;
      state.reviewUnresolvedWarning = null;
      reopenedAuditRound = round;
    }

    // Preserve state.auditNeedsHuman until the resumed audit stage actually consumes it,
    // so we can detect human edits made during the pause before regenerating the audit diff.
    saveState(cwd, state);
    logger.step(`Resuming Super-Orch from checkpoint (${state.completedSteps.length} steps already done)`);
    if (previousError) {
      logger.info(
        `[resume] Previous error at step "${previousError.step || 'n/a'}" (${previousError.at || 'n/a'}): ${previousError.message}`,
      );
    }
    if (reopenedAuditRound) {
      logger.info(
        `[resume] Human pause was the strict-audit gate — re-opening Audit ${reopenedAuditRound} + Fix ${reopenedAuditRound} for re-audit.`,
      );
    }
    if (configChanges.length > 0) {
      const formatVal = (v) => {
        const s = typeof v === 'string' ? `"${v}"` : JSON.stringify(v);
        const out = s === undefined ? 'undefined' : s;
        return out.length > 120 ? `${out.slice(0, 117)}...` : out;
      };
      logger.warn(
        `[resume] Config changes vs saved state: ${configChanges
          .map((c) => `${c.key}: ${formatVal(c.from)} -> ${formatVal(c.to)}`)
          .join('; ')}`,
      );
    } else {
      logger.info('[resume] Using saved run config (no changes).');
    }
  } else {
    const prdStageDir = config?.prdDir === undefined ? DEFAULT_PRD_DIR : config.prdDir;
    let fromPrdResolution = null;
    if (mode === 'from-prd') {
      if (!prdSourcePath) {
        throw new Error('Cannot run --from-prd: missing PRD source path.');
      }
      fromPrdResolution = resolvePrdSourcePath(cwd, prdSourcePath, { prdDir: prdStageDir });
    }
    rotateRunLog(cwd, { liveTestsDir: config.liveTestsDir });
    cleanStaleRunArtifacts(cwd, {
      cleanPrd: mode === 'task',
      preservePaths: fromPrdResolution ? [fromPrdResolution.sourceAbsPath] : [],
    });
    const baseCommit = git.isGitRepo(cwd) ? git.getHeadCommit(cwd) : null;
    const startedDirty = git.isGitRepo(cwd)
      ? git.hasWorkingChanges(cwd, { extraExcludes: getLocalLiveExcludes() })
      : false;
    state = createInitialState(config, { task, mode, baseCommit, startedDirty });
    state.deployEnabled = config?.deploy === true;
    if (task) {
      fs.writeFileSync(taskPath, `${task}\n`, 'utf8');
    }
    if (mode === 'from-prd') {
      const stagedPrd = loadAndStageFromPrd(cwd, prdSourcePath, { prdDir: prdStageDir });
      state.prdSourcePath = stagedPrd.sourcePath;
      state.prdSourceInsidePrdDir = Boolean(stagedPrd.insidePrdDir);
      state.prdEnabled = config?.prd !== false && inspectPrdDocument(stagedPrd.text).enabled;
      logger.info(
        `[prd] Staged PRD from ${stagedPrd.sourcePath}${stagedPrd.insidePrdDir ? ' (source inside prdDir; final PRD will be updated in place)' : ''}.`,
      );
    }
    saveState(cwd, state);
  }

  if (!state.originalDisplayName && typeof orca.getCurrentWorktree === 'function') {
    const wt = orca.getCurrentWorktree();
    if (wt?.displayName) {
      state.originalDisplayName = stripStatusPrefix(wt.displayName) || wt.displayName;
      saveState(cwd, state);
    }
  }


  ctx.state = state;
  ctx.resumedPrdGate = resumedPrdGate;
  ctx.completedBtwWakeupPending = completedBtwWakeupPending;
  return { state, resumedPrdGate, completedBtwWakeupPending };
}
