import fs from 'node:fs';
import path from 'node:path';
import { diffConfigs, pickSavedConfig } from './config.mjs';
import {
  createInitialState,
  ensureAiDir,
  formatLocalTime,
  loadState,
  recordStepResult,
  releaseRunLock,
  rotateRunLog,
  saveState,
} from './state.mjs';
import {
  AUDIT_VERDICT_SCHEMA,
  LIVE_TRIAGE_SCHEMA,
  PROMPTS,
  REFINE_ANSWER_SCHEMA,
  REPLAN_DECISION_SCHEMA,
} from './prompts.mjs';
import {
  buildLiveStageAssetEnv,
  collectReferencedAccountIds,
  collectReferencedFixtureIds,
  loadLayeredLiveInputSources,
  loadLiveAssetsContext,
  mergeRequiredHumanInputsWithAccounts,
  promoteLiveAssets,
  resolveLiveFixtures,
  resolveLiveAssetRoots,
  resolveMainWorktreeRoot,
} from './live-assets.mjs';
import {
  acquireResourceLocks,
  detectSecretWarnings,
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
  parseLiveVerifyResult,
  parseRequiredHumanInputs,
  probeLiveVerifyEnvironment,
  redactSecretValues,
  releaseResourceLocks,
  resolveLiveCasesFile,
  resolveResourceLockKeys,
  surfaceListFromExemptions,
  waitForHumanAction,
} from './live-verify.mjs';
import {
  extractMarkdownSection,
  inspectVerifyCommandsSection,
  joinMarkdownH2,
  resolveVerifyCommands,
  runVerifySuite,
  splitMarkdownH2,
  stepFenceState,
} from './verify.mjs';
import {
  archiveRunArtifacts,
  cleanStaleRunArtifacts,
  deriveTaskSlug,
  publishFormalReport,
} from './archive.mjs';
import {
  applyBtwToState,
  drainBtwInbox,
  hasPendingBtwInbox,
  writeBtwResult,
} from './btw.mjs';
import {
  DEFAULT_PRD_DIR,
  DEFAULT_PRD_FILE,
  DEFAULT_PRD_INITIAL_FILE,
  inspectPrdDocument,
  isPrdReady,
  loadAndStageFromPrd,
  prependPrdLinkToReport,
  publishFormalPrd,
  resolvePrdSourcePath,
  shouldTriggerPrdGate,
  snapshotInitialPrdIfMissing,
} from './prd.mjs';
import { createTypedError, isInvalidSessionError, withSmartRetry } from './retry.mjs';
import { stripStatusPrefix } from './runners/orca.mjs';
import {
  STATS_APPENDIX_MARKER,
  appendCall,
  computeLiveVerifyMetrics,
  computeRunStats,
  formatCallSummary,
  renderStatsAppendix,
  renderStatsMarkdown,
  renderStatsTables,
} from './stats.mjs';
import {
  appendQuestionsToPlan,
  buildPlanDiffText,
  countOpenQuestions,
  detectBlockerEscalation,
  detectNoQuestions,
  enforceOpenQuestionsOnlyEdit,
  ensurePlanSkeleton,
  extractBalancedJsonObjects,
  hasRealLockedPlan,
  hasVerifyCommandsSection,
  isNonNegativeFiniteNumber,
  isVerifyReady,
  parseRefineAskResult,
  preflightPlan,
} from './pipeline/plan-utils.mjs';
import {
  PROTECTED_CODER_AI_FILES,
  captureChangedPathsSnapshot,
  pathChangedBeforeCall,
  restoreCasesFileSnapshot,
  restoreProtectedAiFiles,
  reviewRequestsCasesUpdate,
  snapshotProtectedAiFiles,
  validateUpdatedCasesFile,
} from './pipeline/guards.mjs';
import {
  buildPreAuditContext,
  checkFixResponseCoverage,
  countReviewFindings,
  parseAuditVerdict,
  reconcileAuditReviewFile,
} from './pipeline/audit-utils.mjs';
import { formatSec, writeSummaryFile } from './pipeline/summary.mjs';
import { runStage0Prd } from './pipeline/stages/stage0-prd.mjs';
import { runStage1Plan } from './pipeline/stages/stage1-plan.mjs';
import { runStage2Refine } from './pipeline/stages/stage2-refine.mjs';
import { runStage7Live } from './pipeline/stages/stage7-live.mjs';
import { runPromoteAndSyncPrd } from './pipeline/stages/promote-sync-prd.mjs';
import { runFinalize } from './pipeline/stages/finalize.mjs';

export {
  hasRealLockedPlan,
  hasVerifyCommandsSection,
  isVerifyReady,
  countOpenQuestions,
  detectNoQuestions,
  parseRefineAskResult,
  snapshotProtectedAiFiles,
  restoreProtectedAiFiles,
  reviewRequestsCasesUpdate,
  countReviewFindings,
  checkFixResponseCoverage,
  buildPreAuditContext,
  parseAuditVerdict,
  enforceOpenQuestionsOnlyEdit,
  ensurePlanSkeleton,
  preflightPlan,
  appendQuestionsToPlan,
  buildPlanDiffText,
  detectBlockerEscalation,
};

/**
 * Run the deterministic 6-stage Super-Orch pipeline.
 * All external tools are injected via `deps` so tests can mock every stage deterministically.
 */
export async function runPipeline({
  cwd,
  config,
  mode = 'from-plan',
  task = '',
  prdSourcePath = null,
  resume = false,
  force = false,
  deps,
}) {
  const { agy, opencode, orca, git, verify = runVerifySuite, logger, sleep } = deps;
  ensureAiDir(cwd, { liveTestsDir: config?.liveTestsDir || '.live-tests' });

  const planPath = path.join(cwd, '.ai', 'plan.md');
  const taskPath = path.join(cwd, '.ai', 'task.md');
  const prdPath = path.resolve(cwd, DEFAULT_PRD_FILE);
  const prdInitialPath = path.resolve(cwd, DEFAULT_PRD_INITIAL_FILE);
  const prdFileExists = () => {
    try {
      return fs.existsSync(prdPath) && fs.statSync(prdPath).isFile();
    } catch {
      return false;
    }
  };
  const isPrdFileReady = () => {
    if (!prdFileExists()) return false;
    try {
      return isPrdReady(fs.readFileSync(prdPath, 'utf8'));
    } catch {
      return false;
    }
  };
  let currentRedactionValues = [];
  const getPlanText = () => (fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '');
  const collectRedactionValues = (fileEnv, requiredInputs, mergedEnv) => {
    const rawValues = [];
    for (const [key, value] of Object.entries(fileEnv || {})) {
      if (/^ACK_/i.test(key)) continue;
      if (typeof value === 'string') rawValues.push(value);
    }
    for (const item of Array.isArray(requiredInputs?.env) ? requiredInputs.env : []) {
      const key = item?.key;
      if (key && mergedEnv && mergedEnv[key] !== undefined) rawValues.push(mergedEnv[key]);
    }
    return [
      ...new Set(
        rawValues
          .map((v) => String(v ?? ''))
          .filter(
            (v) =>
              v.trim().length >= 4 &&
              !/^(?:1|true|false|yes|no|on|off)$/i.test(v.trim()),
          ),
      ),
    ];
  };
  const ensureRedactionValuesInitialized = () => {
    if (currentRedactionValues.length > 0) return;
    try {
      const mainRepoRoot = resolveMainWorktreeRoot(cwd);
      const layeredDetails = loadLayeredLiveInputSources(cwd, {
        config,
        processEnv: process.env,
        mainRepoRoot,
      });
      const requiredInputs = inspectPlan(getPlanText()).requiredHumanInputs || { env: [] };
      currentRedactionValues = collectRedactionValues(
        layeredDetails.fileEnv,
        requiredInputs,
        layeredDetails.env,
      );
    } catch {
      // best-effort redaction initialization
    }
  };
  const inspectPlan = (planText, extra = {}) => inspectLiveVerificationPlan(planText ?? '', { cwd, config, ...extra });
  const getLiveCasesResolution = (planText = getPlanText()) => {
    const info = inspectPlan(planText);
    const casesFile =
      info.casesFile ||
      resolveLiveCasesFile(cwd, {
        config,
        planCasesFile: info.hasTestCasesFileField ? info.testCasesFileRaw : null,
        planUsesNewFormat: info.usesNewFormat,
      });
    return { info, casesFile };
  };
  const liveTestsDirRel = config?.liveTestsDir || '.live-tests';
  const getLocalLiveExcludes = () => [`${liveTestsDirRel}/local`];
  const getCasesExtraExcludes = (planText = getPlanText()) => {
    const extra = [];
    const localRel = `${liveTestsDirRel}/local`;
    extra.push(localRel);
    const info = inspectPlan(planText);
    const rel = info.casesFileRelPath || info.casesFile?.relPath;
    if (rel && !rel.startsWith('.ai/') && !extra.includes(rel)) extra.push(rel);
    return extra;
  };
  const getProtectedRollbackExcludes = (planText = getPlanText()) => {
    const excludes = new Set(getCasesExtraExcludes(planText));
    const addProtected = (rawPath) => {
      if (!rawPath || typeof rawPath !== 'string') return;
      const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
      const rel = path.relative(cwd, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const norm = rel.replace(/\\/g, '/');
        if (norm) excludes.add(norm);
      }
    };
    addProtected(state?.formalReportPath || null);
    addProtected(state?.publishedPrd?.fullPath || null);
    return [...excludes];
  };
  const getDiffExcludes = (planText = getPlanText()) => {
    const base = Array.isArray(config.diffExcludes) ? config.diffExcludes : [];
    const extra = getCasesExtraExcludes(planText).map((rel) => `:!${rel}`);
    return [...new Set([...base, ...extra])];
  };
  const getLiveCasesProtectionEntries = (planText = getPlanText()) => {
    const { info, casesFile } = getLiveCasesResolution(planText);
    if (info.casesFileInvalid || info.casesFileConflict) return [];
    const rel = info.casesFileRelPath || casesFile?.relPath;
    if (!rel) return [];
    return [{ name: rel, full: path.resolve(cwd, rel) }];
  };
  const getLiveAssetsProtectionEntries = () => {
    const liveRoot = path.resolve(cwd, liveTestsDirRel);
    if (!fs.existsSync(liveRoot)) return [];
    const entries = [];
    const refDir = path.join(liveRoot, 'fixtures', 'reference');
    entries.push({
      name: `${liveTestsDirRel}/fixtures/reference`,
      full: refDir,
      directory: true,
    });
    for (const suiteRel of ['suites/smoke.md', 'suites/core-flows.md']) {
      const full = path.join(liveRoot, ...suiteRel.split('/'));
      if (fs.existsSync(full)) {
        entries.push({
          name: `${liveTestsDirRel}/${suiteRel}`,
          full,
        });
      }
    }
    return entries;
  };
  const getLiveTestsReportProtectionEntries = () => {
    const liveRoot = path.resolve(cwd, liveTestsDirRel);
    if (!fs.existsSync(liveRoot)) return [];
    return [
      {
        name: liveTestsDirRel,
        full: liveRoot,
        directory: true,
        excludeDirs: ['local'],
      },
    ];
  };
  const liveVerifyPlanEnabled = () => {
    if (config.liveVerify === false) return false;
    if (!fs.existsSync(planPath)) return false;
    try {
      return inspectPlan(fs.readFileSync(planPath, 'utf8')).enabled;
    } catch {
      return false;
    }
  };
  const stageTag = (n) => `[${n}/${liveVerifyPlanEnabled() ? 7 : 6}]`;
  const clearStaleLiveVerifyBlocker = () => {
    const blockerPath = path.join(cwd, '.ai', 'blocker.md');
    if (!fs.existsSync(blockerPath)) return false;
    try {
      fs.unlinkSync(blockerPath);
      return true;
    } catch {
      return false;
    }
  };

  let state;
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
        `[resume] Product documentation gate approved — reloaded ${DEFAULT_PRD_FILE} (enabled=${state.prdEnabled}).`,
      );
    }
    state.inputGateNeedsHuman =
      state.inputGateNeedsHuman && typeof state.inputGateNeedsHuman === 'object'
        ? state.inputGateNeedsHuman
        : null;
    state.inputGatePauseCount = Math.max(0, Number(state.inputGatePauseCount || 0) || 0);
    state.liveVerifyCasesFile =
      state.liveVerifyCasesFile || state.config?.liveCasesFile || '.ai/live-verify-cases.md';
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

  const refreshLiveVerifyState = (info) => {
    if (!info) return;
    if (info.casesFileRelPath) state.liveVerifyCasesFile = info.casesFileRelPath;
    const suiteSelection =
      info.suiteSelection && typeof info.suiteSelection === 'object'
        ? {
            ok: info.suiteSelection.ok !== false,
            selected: [...(info.selectedSuites || [])],
            recommended: (info.suiteSelection.recommendedSuites || []).map((s) => ({
              path: s.path,
              tier: s.tier,
              label: s.label || s.tier,
              module: s.module || '',
              reason: s.reason || '',
            })),
            required: (info.suiteSelection.requiredSuites || []).map((s) => ({
              path: s.path,
              tier: s.tier,
              label: s.label || s.tier,
              reason: s.reason || '',
            })),
            missing: [...(info.suiteSelection.missingSelectedSuites || [])],
            exemptions: (info.suiteExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
          }
        : null;
    const coverageOk = Boolean(
      info.coverage?.ok !== false &&
        !info.scopeAndroidUncovered &&
        !info.casesFileConflict &&
        !info.casesFileInvalid &&
        !info.casesFileMissing &&
        !info.casesFileUnreadable &&
        (info.duplicateCaseIds || []).length === 0 &&
        (info.requiredInputsErrors || []).length === 0 &&
        (info.casesFileMissingSurface || []).length === 0 &&
        (info.invalidSurfaces || []).length === 0 &&
        (info.missingSelectedSuites || []).length === 0 &&
        (info.invalidSelectedSuites || []).length === 0 &&
        (info.invalidSuiteExemptions || []).length === 0 &&
        (info.dataModeViolations || []).length === 0 &&
        (info.invalidFixtureRefs || []).length === 0 &&
        (info.liveAssets?.errors || []).length === 0 &&
        info.suiteSelection?.ok !== false,
    );
    state.liveVerifyCoverage = {
      ok: coverageOk,
      affectedSurfaces: [...(info.affectedSurfaces || [])],
      missingSurfaces: [...(info.coverage?.missingSurfaces || [])],
      exemptions: (info.surfaceExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
      missingSurfaceCases: [...(info.coverage?.missingSurfaceCases || [])],
      duplicateCaseIds: [...(info.duplicateCaseIds || [])],
      selectedSuites: [...(info.selectedSuites || [])],
      suiteSelection,
      missingSelectedSuites: [...(info.missingSelectedSuites || [])],
      missingRequiredSuites: [
        ...(info.missingRequiredSuites || info.suiteSelection?.missingSelectedSuites || []),
      ],
      dataModeViolations: (info.dataModeViolations || []).map((v) => ({ ...v })),
      invalidFixtureRefs: [...(info.invalidFixtureRefs || [])],
      missingAssetRoots: [...(info.missingAssetRoots || [])],
      missingFixtures: [...(info.missingFixtures || [])],
      updatedAt: new Date().toISOString(),
    };
  };

  const getLiveReadinessBreakdown = (planText) => {
    const info = inspectPlan(planText);
    if (!info.enabled) {
      return { info, liveCasesReady: true, liveCoverageReady: true };
    }
    const liveCasesReady = !(
      info.casesFileInvalid ||
      info.casesFileConflict ||
      info.casesFileMissing ||
      info.casesFileUnreadable ||
      (info.duplicateCaseIds || []).length > 0 ||
      (info.requiredInputsErrors || []).length > 0 ||
      (info.invalidSelectedSuites || []).length > 0 ||
      (info.invalidSuiteExemptions || []).length > 0 ||
      (info.dataModeViolations || []).length > 0 ||
      (info.invalidFixtureRefs || []).length > 0 ||
      (info.liveAssets?.errors || []).length > 0
    );
    const liveCoverageReady = Boolean(
      info.coverage?.ok !== false &&
        !info.scopeAndroidUncovered &&
        (info.casesFileMissingSurface || []).length === 0 &&
        (info.invalidSurfaces || []).length === 0 &&
        (info.missingSelectedSuites || []).length === 0 &&
        info.suiteSelection?.ok !== false,
    );
    return { info, liveCasesReady, liveCoverageReady };
  };

  const redactWithCurrentSecrets = (value) => redactSecretValues(value, currentRedactionValues);

  const getStage7LiveEnvContext = () => {
    const info = inspectPlan(getPlanText());
    refreshLiveVerifyState(info);
    const requiredInputs =
      info.requiredHumanInputs && typeof info.requiredHumanInputs === 'object'
        ? info.requiredHumanInputs
        : { env: [], manual: [], errors: [] };
    const inputsPath = getLiveInputsFilePath(cwd);
    const mainRepoRoot = resolveMainWorktreeRoot(cwd);
    const layeredDetails = loadLayeredLiveInputSources(cwd, {
      config,
      processEnv: process.env,
      mainRepoRoot,
    });
    const fileEnv = layeredDetails.fileEnv;
    const mergedEnv = layeredDetails.env;
    const assetsCtx = loadLiveAssetsContext(cwd, { config });
    let assetEnv = {};
    let resolvedRoots = null;
    let missingAssetRoots = Array.isArray(info.missingAssetRoots) ? [...info.missingAssetRoots] : [];
    let missingFixtures = Array.isArray(info.missingFixtures) ? [...info.missingFixtures] : [];
    if (assetsCtx.exists) {
      const selectedSuites = info.suiteSelection?.selectedSuiteObjects || [];
      const referencedFixtureIds = collectReferencedFixtureIds(info.allCases || [], selectedSuites);
      const fixtureCheck = resolveLiveFixtures(cwd, {
        config,
        assetsCtx,
        referencedFixtureIds,
        includeManifestRequired: true,
        processEnv: process.env,
        mainRepoRoot,
      });
      resolvedRoots = fixtureCheck.resolvedRoots || null;
      missingAssetRoots = Array.isArray(fixtureCheck.missingAssetRoots)
        ? [...fixtureCheck.missingAssetRoots]
        : missingAssetRoots;
      missingFixtures = Array.isArray(fixtureCheck.missingFixtures)
        ? [...fixtureCheck.missingFixtures]
        : missingFixtures;
      assetEnv = buildLiveStageAssetEnv({
        resolvedRoots,
        manifest: assetsCtx.manifest,
        cwd,
      });
    }
    const extraEnv = { ...mergedEnv, ...assetEnv };
    const redactValues = collectRedactionValues(fileEnv, requiredInputs, extraEnv);
    currentRedactionValues = redactValues;
    return {
      planInfo: info,
      requiredInputs,
      inputsPath,
      fileEnv,
      mergedEnv,
      assetEnv,
      resolvedRoots,
      missingAssetRoots,
      missingFixtures,
      assetsCtx,
      mainRepoRoot,
      extraEnv,
      redactValues,
    };
  };

  const orcaAgentHooksEnabled = orca?.agentHooksEnabled === true;
  let activeOrcaHookTarget = null;
  const reportOrcaAgentStatus = async (payload) => {
    if (!orcaAgentHooksEnabled) return null;
    if (!orca || typeof orca.reportAgentStatus !== 'function') return null;
    const request = { ...payload };
    if (!request.target && activeOrcaHookTarget) request.target = activeOrcaHookTarget;
    try {
      return await orca.reportAgentStatus(request);
    } catch {
      return null;
    }
  };

  const queueOrcaWorking = () => {
    if (!orcaAgentHooksEnabled) return;
    if (!orca || typeof orca.reportAgentStatus !== 'function') return;
    try {
      const request = { state: 'working' };
      if (activeOrcaHookTarget) request.target = activeOrcaHookTarget;
      const pending = orca.reportAgentStatus(request);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      // Orca hook sync is best-effort and must never break the pipeline.
    }
  };

  const ringOrcaBellFallback = (reportResult) => {
    if (reportResult && reportResult.ok === true) return;
    if (typeof logger.bell === 'function') {
      try {
        logger.bell();
      } catch {
        // ignore bell failures
      }
    }
  };

  const scheduleOrcaStatusRepost = ({
    state: statusState,
    question = null,
    header = 'Super-Orch',
    delayMs = 1500,
    expectedStatus = null,
    expectedErrorAt = null,
    expectedFinishedAt = null,
  } = {}) => {
    if (!orcaAgentHooksEnabled) return null;
    if (!orca || typeof orca.repostAgentStatusLater !== 'function') return null;
    try {
      return orca.repostAgentStatusLater({
        state: statusState,
        question,
        header,
        target: activeOrcaHookTarget || null,
        delayMs,
        statePath: path.join(cwd, '.ai', 'state.json'),
        expectedStatus,
        expectedErrorAt,
        expectedFinishedAt,
      });
    } catch {
      return null;
    }
  };

  const syncOrcaBadge = ({ icon, tag = null, comment, workspaceStatus = 'in-progress', unread } = {}) => {
    const baseName = state.originalDisplayName ? stripStatusPrefix(state.originalDisplayName) : '';
    const displayName = baseName
      ? tag
        ? `${icon} [${tag}] ${baseName}`
        : `${icon} ${baseName}`
      : undefined;
    orca.setWorktreeStatus({
      displayName,
      comment,
      workspaceStatus,
      unread,
    });
    if (typeof orca.renameCurrentTerminal === 'function') {
      const tabTitle = tag ? `${icon} [${tag}] Super-Orch` : `${icon} Super-Orch`;
      orca.renameCurrentTerminal(tabTitle);
    }
    if (workspaceStatus === 'in-progress' && unread !== true) {
      queueOrcaWorking();
    }
  };

  const stage7ReportPath = path.join(cwd, '.ai', 'e2e-report.md');
  const ensureStage7ReportGuide = (record = {}) => {
    try {
      if (fs.existsSync(stage7ReportPath) && fs.readFileSync(stage7ReportPath, 'utf8').trim()) {
        return false;
      }
    } catch {
      // fall through and write guide
    }
    const kind = record.kind || 'needs_human';
    const reason = record.blockedReason || record.reason || '需要人工处理真实环境/账号前提';
    const action = record.humanAction || '请处理人工阻断后运行 `super-orch --resume`';
    const lines = [
      '# Live Verify 现场指引 (On-Site Guide)',
      '',
      `- **Blocking Kind**: \`${kind}\``,
      `- **Blocked Reason**: ${reason}`,
      `- **Human Action**: ${action}`,
      '',
      '## 恢复步骤',
      '1. 按上方 Human Action 完成扫码登录 / 验证码 / 2FA / 释放鼠标 / 环境修复等人工操作。',
      '2. 在仓库根目录运行：`super-orch --resume`',
      '',
      '_Super-Orch 已落盘状态并释放资源锁退出，不会绕过登录或安全校验。_',
      '',
    ];
    try {
      fs.mkdirSync(path.dirname(stage7ReportPath), { recursive: true });
      fs.writeFileSync(stage7ReportPath, lines.join('\n'), 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  const normalizeStage7HumanRecord = (record = {}) => {
    const kind = record.kind || 'live_verify_failed';
    const humanAction = redactWithCurrentSecrets(
      String(record.humanAction || '请处理人工阻断后运行 super-orch --resume').trim(),
    );
    const safeRecord = {
      ...record,
      summary: record.summary != null ? redactWithCurrentSecrets(String(record.summary)) : record.summary,
      blockedReason: record.blockedReason != null ? redactWithCurrentSecrets(String(record.blockedReason)) : record.blockedReason,
    };
    const tag =
      record.tag ||
      (/(?:登录|扫码|验证码|2fa|二次认证|认证|login|qr)/i.test(humanAction)
        ? '等待登录'
        : /(?:鼠标|deskdive|自绘)/i.test(humanAction)
          ? '切DeskDive'
          : kind === 'live_verify_failed'
            ? 'E2E失败'
            : kind === 'live_verify_coverage_gap'
              ? '覆盖缺口'
              : '人工确认');
    const rawComment =
      record.comment ||
      (tag === '切DeskDive' || tag === 'E2E失败'
        ? `🙋 [${tag}] ${humanAction}`
        : `🙋 [${tag}] ${humanAction}${/--resume/.test(humanAction) ? '' : ' · 完成后运行 super-orch --resume'}`);
    const comment = redactWithCurrentSecrets(String(rawComment));
    return { ...safeRecord, kind, tag, humanAction, comment };
  };

  const ensureResumeHint = (text) => {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    return /--resume/.test(cleaned) ? cleaned : `${cleaned} · 处理后运行 super-orch --resume 续跑`;
  };

  const notifyLiveVerifyHuman = (record = {}) => {
    const info = normalizeStage7HumanRecord(record);
    ensureStage7ReportGuide(info);
    syncOrcaBadge({
      icon: '🙋',
      tag: info.tag,
      comment: info.comment,
      workspaceStatus: 'in-progress',
      unread: true,
    });
    if (typeof orca.openFile === 'function') {
      try {
        orca.openFile('.ai/e2e-report.md', { focus: false });
      } catch {
        // ignore Orca open failures
      }
    }
    return info;
  };

  const notifyStage7HumanOnce = async (record = {}) => {
    const info = notifyLiveVerifyHuman(record);
    const question = ensureResumeHint(info.comment);
    const reportResult = await reportOrcaAgentStatus({
      state: 'needs_input',
      header: 'Super-Orch',
      question,
    });
    ringOrcaBellFallback(reportResult);
    logger.err(`${info.comment}`);
    logger.info(
      `Stage 7 paused (${info.kind}) — resolve "${info.humanAction}" (see .ai/e2e-report.md) and run \`super-orch --resume\` to continue.`,
    );
    return { info, question };
  };

  const pauseLiveVerifyHuman = ({
    kind,
    tag = null,
    humanAction,
    blockedReason = null,
    reason = null,
    summary = null,
    comment = null,
    extra = {},
  }) => {
    const record = normalizeStage7HumanRecord({
      kind,
      tag,
      humanAction,
      blockedReason,
      reason,
      summary,
      comment,
      phase: state.liveVerifyProgress?.phase || 'verify',
      at: new Date().toISOString(),
      ...extra,
    });
    state.liveVerifyNeedsHuman = record;
    state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
    saveState(cwd, state);
    const err = new Error(
      `Live Verify paused for human action (${record.kind}): ${record.humanAction}. Run \`super-orch --resume\` after resolving it.`,
    );
    err.needsHuman = true;
    err.retryable = false;
    err.stage7Human = true;
    throw err;
  };

  const isDone = (stepName) => state.completedSteps.includes(stepName);

  const setProgress = (stepName, comment, { icon = '⏳', tag = null } = {}) => {
    state.currentStep = stepName;
    saveState(cwd, state);
    logger.step(`${comment}`);
    const inferredTag = tag || (comment.match(/^\[([^\]]+)\]/)?.[1] ?? null);
    syncOrcaBadge({
      icon,
      tag: inferredTag,
      comment: `Super-Orch ${comment}`,
      workspaceStatus: 'in-progress',
    });
  };

  const recordCall = (call) => {
    const record = appendCall(state, call);
    saveState(cwd, state);
    return record;
  };

  const drainBtwQueue = async ({ justFinishedStep = null, nextPlannedStep = null } = {}) => {
    if (!hasPendingBtwInbox(cwd)) return { applied: false, restart: false };
    let merged = null;
    try {
      merged = drainBtwInbox(cwd);
    } catch (err) {
      logger.warn(`[btw] Failed to drain steering inbox: ${err?.message || err}`);
      return { applied: false, restart: false };
    }
    if (!merged) return { applied: false, restart: false };
    const wasCompletedForApply = completedBtwWakeupPending;
    completedBtwWakeupPending = false;
    const result = applyBtwToState(cwd, state, merged, {
      config,
      git,
      justFinishedStep,
      nextPlannedStep,
      wasCompleted: wasCompletedForApply,
    });
    const primaryId = merged.primaryId || merged.id;
    if (!result.ok) {
      const errorText = (result.errors || ['apply failed']).join('; ');
      logger.err(`[btw] Failed to apply steering bundle(s) ${merged.mergedIds?.join(', ') || primaryId}: ${errorText}`);
      try {
        if (primaryId) {
          writeBtwResult(cwd, primaryId, {
            id: primaryId,
            mergedIds: merged.mergedIds || (merged.id ? [merged.id] : []),
            status: 'error',
            error: errorText,
            route: null,
            at: new Date().toISOString(),
          });
        }
      } catch {
        // result receipt is best-effort
      }
      return { applied: false, restart: false, error: errorText };
    }
    const summaryText = result.summary || merged.summary || '';
    try {
      if (primaryId) {
        writeBtwResult(cwd, primaryId, {
          id: primaryId,
          mergedIds: result.ids || merged.mergedIds || [],
          changeType: result.requestedChangeType,
          effectiveChangeType: result.action,
          action: result.action,
          route: result.action,
          summary: summaryText,
          clearedSteps: result.clearedSteps || [],
          forceVerifyOnSelfReview: Boolean(result.forceVerifyOnSelfReview),
          needRefine: Boolean(result.needRefine),
          steeringBaseCp: result.steeringBaseCp || null,
          checkpoint: result.steeringBaseCp || null,
          deltaFile: result.deltaFile || null,
          mergedAuditReview: result.mergedAuditReview || null,
          degradedFromRollback: Boolean(result.degradedFromRollback),
          warnings: result.warnings || [],
          message: `Absorbed steering change(s) ${result.ids.join(', ') || primaryId} (${result.action})`,
          justFinishedStep,
          nextPlannedStep,
          at: new Date().toISOString(),
        });
      }
    } catch (err) {
      logger.warn(`[btw] Failed to write steering result receipt: ${err?.message || err}`);
    }
    try {
      if (fs.existsSync(planPath)) {
        const refreshed = inspectPlan(getPlanText());
        if (refreshed.enabled) refreshLiveVerifyState(refreshed);
      }
    } catch {
      // best-effort live coverage state refresh
    }
    saveState(cwd, state);
    logger.ok(
      `[btw] Absorbed steering change(s) ${result.ids.join(', ') || primaryId} (${result.requestedChangeType} -> ${result.action}): ${summaryText}${result.clearedSteps?.length ? ` · cleared=${result.clearedSteps.join(',')}` : ''}${result.steeringBaseCp ? ` · steeringBaseCp=${String(result.steeringBaseCp).slice(0, 8)}` : ''}${result.forceVerifyOnSelfReview ? ' · forceVerifyOnSelfReview=true' : ''}${result.needRefine ? ' · needRefine=true' : ''}`,
    );
    for (const warning of result.warnings || []) {
      logger.warn(`[btw] ${warning}`);
    }
    syncOrcaBadge({
      icon: '🎯',
      tag: 'Steering',
      comment: `Super-Orch 🎯 已吸收中途调整 (Steering ${result.action}): ${summaryText}${result.clearedSteps?.length ? ` · 新路线将重跑 ${result.clearedSteps.slice(0, 4).join(', ')}` : ' · 沿用当前路线'}`,
      workspaceStatus: 'in-progress',
    });
    return {
      applied: true,
      restart: Boolean(result.restart),
      result,
      merged,
    };
  };

  const callAgy = async ({
    stageLabel,
    logicalStep = stageLabel,
    prompt,
    schemaName = null,
    schemaObj = null,
    timeoutMs = config.stepTimeoutMs,
  }) =>
    withSmartRetry({
      maxRetries: config.maxTransientRetries,
      baseBackoffMs: config.retryBackoffMs,
      sleepFn: sleep,
      onRetry: ({ nextAttempt, maxRetries, info, delayMs }) => {
        logger.warn(
          `[RETRY ${nextAttempt}/${maxRetries}] agy (${stageLabel}) hit ${info.category}: ${info.reason} — retrying in ${Math.round(delayMs / 1000)}s`,
        );
        syncOrcaBadge({
          icon: '⏳',
          tag: `重试 ${nextAttempt}/${maxRetries}`,
          comment: `Super-Orch ⏳ Neo 异常重试 (${nextAttempt}/${maxRetries}): ${info.category}`,
          workspaceStatus: 'in-progress',
        });
      },
      fn: async ({ attempt }) => {
        const attemptStartedAt = Date.now();
        try {
          const res = await agy({
            cwd,
            prompt,
            model: config.neoModel,
            effort: config.neoEffort ?? null,
            schemaName,
            schemaObj,
            timeoutMs,
            idleTimeoutMs: config.idleTimeoutMs,
            verbose: config.verbose,
            logger,
          });
          const durationSec = Number.isFinite(res?.durationSec)
            ? res.durationSec
            : (Date.now() - attemptStartedAt) / 1000;
          const recorded = recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'agy',
            model: config.neoModel,
            kind: 'model',
            attempt,
            durationSec,
            usage: res?.usage,
            requestCount: res?.requestCount ?? null,
            toolCount: res?.toolCount ?? null,
            ok: true,
          });
          if (logger) logger.ok(formatCallSummary(recorded));
          return res;
        } catch (err) {
          recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'agy',
            model: config.neoModel,
            kind: 'model',
            attempt,
            durationSec: (Date.now() - attemptStartedAt) / 1000,
            usage: null,
            requestCount: err?.requestCount ?? null,
            toolCount: err?.toolCount ?? null,
            ok: false,
            error: err?.message,
          });
          throw err;
        }
      },
    });

  const ensureReviewMetrics = () => {
    state.reviewMetrics = {
      selfReviewChangedFiles: null,
      selfReviewVerifySkipped: false,
      diffTruncatedCount: 0,
      sourceGuardTriggered: 0,
      protectedAiRestoredCount: 0,
      ...state.reviewMetrics,
    };
    return state.reviewMetrics;
  };

  const callOpencode = async ({
    stageLabel,
    logicalStep = stageLabel,
    sessionKey = null,
    prompt,
    title,
    initialSessionId = null,
    timeoutMs = config.stepTimeoutMs,
    extraEnv = null,
    redactValues = null,
  }) => {
    let capturedSessionId = initialSessionId || null;
    const liveEnvExtras = extraEnv && typeof extraEnv === 'object' ? extraEnv : null;
    const secretValues = Array.isArray(redactValues) ? redactValues : [];
    const redactCallText = (value) => redactSecretValues(value, secretValues);

    const res = await withSmartRetry({
      maxRetries: config.maxTransientRetries,
      baseBackoffMs: config.retryBackoffMs,
      sleepFn: sleep,
      onRetry: ({ nextAttempt, maxRetries, info, delayMs, err }) => {
        if (err?.sessionId && !capturedSessionId) {
          capturedSessionId = err.sessionId;
        }
        if (sessionKey && capturedSessionId) {
          state.sessions[sessionKey] = capturedSessionId;
          saveState(cwd, state);
        }
        const willFresh = info.category === 'timeout_idle' && nextAttempt >= 2;
        const modeNote = willFresh
          ? 'switching to fresh session'
          : capturedSessionId
            ? `resuming session ${capturedSessionId.slice(0, 12)}...`
            : 'restarting';
        logger.warn(
          `[RETRY ${nextAttempt}/${maxRetries}] opencode (${stageLabel}) hit ${info.category}: ${redactCallText(info.reason)} — ${modeNote} in ${Math.round(delayMs / 1000)}s`,
        );
        syncOrcaBadge({
          icon: '⏳',
          tag: `重试 ${nextAttempt}/${maxRetries}`,
          comment: `Super-Orch ⏳ DeepSeek 异常重试 (${nextAttempt}/${maxRetries}): ${info.category}`,
          workspaceStatus: 'in-progress',
        });
      },
      fn: async ({ attempt, lastError, lastClassification }) => {
        let attemptSessionId = initialSessionId;
        let attemptPrompt = prompt;

        if (attempt > 0) {
          const category = lastClassification?.category || 'transient';
          const reason = `${category}: ${lastError?.message || 'interrupted'}`;
          // If idle-stalled twice in a row, or the saved session is invalid/expired, drop it and start fresh
          const forceFreshOnRetry =
            (category === 'timeout_idle' && attempt >= 2) || category === 'invalid_session';

          if (forceFreshOnRetry) {
            attemptSessionId = null;
            attemptPrompt = [
              PROMPTS.coderContinueAfterInterrupt({
                stageLabel,
                reason,
                freshSession: true,
              }),
              '',
              'Original stage objective and output contract (preserve all required outputs and protected-file rules):',
              prompt,
            ].join('\n');
          } else if (capturedSessionId) {
            attemptSessionId = capturedSessionId;
            attemptPrompt = PROMPTS.coderContinueAfterInterrupt({
              stageLabel,
              reason,
              freshSession: false,
            });
          }
        }

        const attemptStartedAt = Date.now();
        try {
          const res = await opencode({
            cwd,
            prompt: attemptPrompt,
            model: config.coderModel,
            effort: config.coderEffort ?? null,
            sessionId: attemptSessionId,
            standalone: config.standalone,
            title: attempt > 0 ? `${title} [retry #${attempt}]` : title,
            timeoutMs,
            idleTimeoutMs: config.idleTimeoutMs,
            verbose: config.verbose,
            ...(liveEnvExtras ? { extraEnv: liveEnvExtras, redactValues: secretValues } : {}),
            onSessionId: (sid) => {
              if (!sid) return;
              capturedSessionId = sid;
              if (sessionKey) {
                state.sessions[sessionKey] = sid;
                saveState(cwd, state);
              }
            },
            logger,
          });
          const durationSec = Number.isFinite(res?.durationSec)
            ? res.durationSec
            : (Date.now() - attemptStartedAt) / 1000;
          const recorded = recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'opencode',
            model: config.coderModel,
            kind: 'model',
            attempt,
            durationSec,
            usage: res?.usage,
            requestCount: res?.requestCount ?? null,
            toolCount: res?.toolCount ?? null,
            ok: true,
          });
          if (logger) logger.ok(formatCallSummary(recorded));
          return res;
        } catch (err) {
          recordCall({
            step: logicalStep,
            stage: stageLabel,
            runner: 'opencode',
            model: config.coderModel,
            kind: 'model',
            attempt,
            durationSec: (Date.now() - attemptStartedAt) / 1000,
            usage: null,
            requestCount: err?.requestCount ?? null,
            toolCount: err?.toolCount ?? null,
            ok: false,
            error: redactCallText(err?.message),
          });
          if (attemptSessionId && isInvalidSessionError(err)) {
            // Saved/resumed session no longer exists (e.g. stale state from another run): drop it and
            // retry once in a fresh session using the continuation prompt instead of failing fast.
            capturedSessionId = null;
            if (sessionKey) {
              state.sessions[sessionKey] = null;
              saveState(cwd, state);
            }
            throw createTypedError(
              redactCallText(
                `opencode session ${String(attemptSessionId).slice(0, 12)} is invalid or expired (${err?.message || 'session error'}); retrying in a fresh session`,
              ),
              { kind: 'invalid_session', retryable: true, sessionId: null },
            );
          }
          if (secretValues.length > 0 && err && typeof err.message === 'string') {
            const redacted = redactCallText(err.message);
            if (redacted !== err.message) {
              try {
                err.message = redacted;
              } catch {
                throw createTypedError(redacted, { kind: err.errorKind || 'non_retryable', retryable: false, sessionId: err.sessionId });
              }
            }
          }
          throw err;
        }
      },
    });

    if (res.sessionId && sessionKey) {
      state.sessions[sessionKey] = res.sessionId;
      saveState(cwd, state);
    }
    return res;
  };

  const getVerifyInfo = () => {
    const planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
    return resolveVerifyCommands({ cwd, config, planText });
  };

  const performBoundedReplan = async ({
    stageLabel,
    triggerReason,
    sessionKey,
    rollbackRef = null,
    canSafeRollback = false,
  }) => {
    if ((state.replanCount || 0) >= config.maxReplans) {
      const msg = `Circuit breaker tripped during ${stageLabel} (${triggerReason}); replan budget exhausted (${state.replanCount}/${config.maxReplans}). See .ai/verify-error.log or .ai/blocker.md`;
      const err = new Error(msg);
      err.circuitBroken = true;
      throw err;
    }

    const nextReplanNum = (state.replanCount || 0) + 1;
    const stepId = `replan_${nextReplanNum}_${stageLabel}`;

    logger.warn(
      `Escalating to Neo for bounded replan ${nextReplanNum}/${config.maxReplans} (${stageLabel}: ${triggerReason})`,
    );
    syncOrcaBadge({
      icon: '🔁',
      tag: `Replan ${nextReplanNum}/${config.maxReplans}`,
      comment: `Super-Orch 🔁 遇阻回弹 Neo 动态重规划 (${nextReplanNum}/${config.maxReplans})`,
      workspaceStatus: 'in-progress',
    });

    const contextDiffPath = path.join(cwd, '.ai', 'replan-context.diff');
    const beforeReplanPlanForDiff = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
    git.writeDiffFile(cwd, {
      fromRef: rollbackRef || state.baseCommit,
      toRef: null,
      outPath: contextDiffPath,
      maxChars: config.maxDiffChars,
      diffExcludes: getDiffExcludes(beforeReplanPlanForDiff),
    });

    const canRollback = Boolean(canSafeRollback && rollbackRef && git.isGitRepo(cwd));
    const beforeReplanPlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : null;
    const beforeReplanPrdExists = prdFileExists();
    const beforeReplanPrd = beforeReplanPrdExists ? fs.readFileSync(prdPath, 'utf8') : null;
    const restoreReplanDocs = () => {
      try {
        if (beforeReplanPlan !== null && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforeReplanPlan) {
          fs.writeFileSync(planPath, beforeReplanPlan, 'utf8');
          logger.warn(`[replan_${nextReplanNum}] Restored .ai/plan.md to pre-replan snapshot before halting.`);
        }
        if (beforeReplanPrd !== null) {
          if (!fs.existsSync(prdPath) || fs.readFileSync(prdPath, 'utf8') !== beforeReplanPrd) {
            fs.writeFileSync(prdPath, beforeReplanPrd, 'utf8');
            logger.warn(`[replan_${nextReplanNum}] Restored ${DEFAULT_PRD_FILE} to pre-replan snapshot before halting.`);
          }
        } else if (fs.existsSync(prdPath)) {
          fs.unlinkSync(prdPath);
          logger.warn(`[replan_${nextReplanNum}] Removed ${DEFAULT_PRD_FILE} created during replan before halting.`);
        }
      } catch {
        // best-effort document restore
      }
    };
    const replanRollbackExcludes = getProtectedRollbackExcludes(beforeReplanPlan || '');
    const beforeReplanFingerprint =
      typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: replanRollbackExcludes })
        : null;
    let neoRes;
    try {
      neoRes = await callAgy({
        stageLabel: `replan_${nextReplanNum}`,
        logicalStep: stepId,
        prompt: PROMPTS.neoReplan({ stageLabel, triggerReason, canRollback, prdEnabled: state.prdEnabled }),
        schemaName: `replan-decision-${nextReplanNum}`,
        schemaObj: REPLAN_DECISION_SCHEMA,
      });
    } catch (replanErr) {
      restoreReplanDocs();
      saveState(cwd, state);
      throw replanErr;
    }
    const afterReplanFingerprint =
      typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: replanRollbackExcludes })
        : null;
    if (beforeReplanFingerprint && afterReplanFingerprint && beforeReplanFingerprint !== afterReplanFingerprint) {
      ensureReviewMetrics().sourceGuardTriggered += 1;
      restoreReplanDocs();
      saveState(cwd, state);
      throw createTypedError(
        'Neo modified repository files outside .ai/ during replan; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
        { kind: 'non_retryable', retryable: false },
      );
    }

    // Consume the replan budget only after Neo returns cleanly and passes the source guard.
    state.replanCount = nextReplanNum;
    const replanNum = nextReplanNum;
    saveState(cwd, state);

    const out = neoRes.structuredOutput || {};
    const validDecisions = new Set(['PATCH_PLAN', 'ROLLBACK_AND_REPLAN', 'ABORT_TO_HUMAN']);
    const decision = validDecisions.has(out.decision) ? out.decision : 'ABORT_TO_HUMAN';
    const rootCause = out.root_cause || neoRes.text || 'Unspecified blocker';
    const handoffNote = out.handoff_note || rootCause;
    const scopeChanged = Boolean(out.scope_changed);

    const handoffPath = path.join(cwd, '.ai', 'replan-handoff.md');
    fs.writeFileSync(
      handoffPath,
      [
        `# Replan #${replanNum} (${stageLabel})`,
        '',
        `- **Trigger**: ${triggerReason}`,
        `- **Decision**: \`${decision}\``,
        `- **Scope Changed**: ${scopeChanged}`,
        `- **Root Cause**: ${rootCause}`,
        '',
        '## Handoff Instructions for DeepSeek',
        handoffNote,
      ].join('\n') + '\n',
      'utf8',
    );

    const record = {
      at: new Date().toISOString(),
      stage: stageLabel,
      trigger: triggerReason,
      decision,
      rootCause,
      scopeChanged,
    };
    state.replans = state.replans || [];
    state.replans.push(record);
    recordStepResult(state, stepId, {
      runner: 'agy',
      durationSec: neoRes.durationSec,
      usage: neoRes.usage,
      conversationId: neoRes.conversationId,
      decision,
      rootCause,
      scopeChanged,
    });
    saveState(cwd, state);

    logger.ok(`Neo replan #${replanNum} decision: ${decision} — ${rootCause}`);

    if (decision === 'ABORT_TO_HUMAN') {
      const err = new Error(
        `Neo requested human intervention (${stageLabel}): ${rootCause}. Resolve the blocker (see .ai/blocker.md / .ai/replan-handoff.md), then run \`super-orch --resume\`.`,
      );
      err.needsHuman = true;
      err.retryable = false;
      throw err;
    }

    if (decision === 'ROLLBACK_AND_REPLAN') {
      if (canRollback) {
        git.rollbackWorkingTreeTo(cwd, rollbackRef, { extraExcludes: replanRollbackExcludes });
        logger.info(`Rolled back stage workspace cleanly to ${rollbackRef.slice(0, 8)} (preserving .ai/, protected outputs and custom live cases file)`);
        // Remove partial stage response artifacts so stale claims cannot mislead later audits.
        const stageResponseMap = {
          self_review: 'self-review.md',
          fix_1: 'fix-1-response.md',
          fix_2: 'fix-2-response.md',
          fix_3: 'fix-3-response.md',
        };
        const staleResp = stageResponseMap[stageLabel];
        if (staleResp) {
          const respPath = path.join(cwd, '.ai', staleResp);
          if (fs.existsSync(respPath)) {
            try {
              fs.unlinkSync(respPath);
            } catch {
              // ignore
            }
          }
        }
      } else {
        logger.warn(
          'ROLLBACK_AND_REPLAN requested but safe git rollback is unavailable (dirty initial tree or no ref); continuing with PATCH_PLAN semantics.',
        );
      }
    }

    // Clear stale blocker.md only when continuing with a fresh coder turn; keep it for human inspection on ABORT_TO_HUMAN.
    const blockerPath = path.join(cwd, '.ai', 'blocker.md');
    if (fs.existsSync(blockerPath)) {
      try {
        fs.unlinkSync(blockerPath);
      } catch {
        // ignore
      }
    }

    // Always drop the stuck DeepSeek session and start a fresh session with the revised plan
    state.sessions[sessionKey] = null;
    saveState(cwd, state);

    syncOrcaBadge({
      icon: '🔁',
      tag: 'Replan重试',
      comment: `Super-Orch 🔁 DeepSeek 新会话按修订计划重试 (${stageLabel})`,
      workspaceStatus: 'in-progress',
    });

    const stageProtectedExtras = (() => {
      const liveAssetProtection = getLiveAssetsProtectionEntries();
      const prdProtection = state.prdEnabled ? ['prd.md'] : [];
      if (stageLabel === 'self_review') {
        return ['self.diff', ...prdProtection, ...getLiveCasesProtectionEntries(), ...liveAssetProtection];
      }
      const m = String(stageLabel || '').match(/^fix_(\d+)$/);
      return m
        ? [`review-${m[1]}.diff`, ...prdProtection, ...getLiveCasesProtectionEntries(), ...liveAssetProtection]
        : [...prdProtection, ...getLiveCasesProtectionEntries(), ...liveAssetProtection];
    })();
    const freshGuardSnapshot = snapshotProtectedAiFiles(cwd, stageProtectedExtras);
    const freshRes = await callOpencode({
      stageLabel: `${stageLabel}_replan_${replanNum}`,
      logicalStep: stageLabel,
      sessionKey,
      prompt: PROMPTS.coderResumeAfterReplan({ stageLabel, decision }),
      initialSessionId: null,
      title: `Super-Orch replan-resume #${replanNum} (${stageLabel})`,
    });
    const replanProtectedRestored = restoreProtectedAiFiles(cwd, freshGuardSnapshot, {
      logger,
      stageLabel: `${stageLabel}_replan_${replanNum}`,
    });
    if (replanProtectedRestored.length > 0) {
      ensureReviewMetrics().protectedAiRestoredCount += replanProtectedRestored.length;
    }
    return { ...freshRes, protectedAiRestored: replanProtectedRestored };
  };

  const runCoderStageWithVerifyAndReplan = async ({
    stageLabel,
    sessionKey,
    initialPrompt,
    initialTitle,
    forceFreshInitial = false,
    rollbackRef = null,
    canSafeRollback = false,
    protectedAiExtras = [],
    skipVerifyIfUnchanged = false,
    allowCasesUpdate = false,
  }) => {
    const restoredProtectedFiles = [];
    const rememberRestored = (names) => {
      for (const name of names || []) {
        if (!restoredProtectedFiles.includes(name)) restoredProtectedFiles.push(name);
      }
    };
    const liveCasesProtection = allowCasesUpdate ? [] : getLiveCasesProtectionEntries();
    const callCoder = async (opts) => {
      const snapshot = snapshotProtectedAiFiles(cwd, [
        ...protectedAiExtras,
        ...(state.prdEnabled ? ['prd.md'] : []),
        ...liveCasesProtection,
        ...getLiveAssetsProtectionEntries(),
      ]);
      const res = await callOpencode(opts);
      const restored = restoreProtectedAiFiles(cwd, snapshot, { logger, stageLabel: opts.stageLabel });
      if (restored.length > 0) {
        ensureReviewMetrics().protectedAiRestoredCount += restored.length;
      }
      rememberRestored(restored);
      return res;
    };

    if (forceFreshInitial) {
      // Drop any stale session for this key, but keep sessionKey so the fresh session ID is persisted
      // and later verify-fix / replan turns resume the fresh session rather than an older stage session.
      state.sessions[sessionKey] = null;
      saveState(cwd, state);
    }

    const preStageFingerprint =
      skipVerifyIfUnchanged && typeof git.getWorkingTreeFingerprint === 'function'
        ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
        : null;

    let lastCoderRes = await callCoder({
      stageLabel,
      sessionKey,
      prompt: initialPrompt,
      initialSessionId: forceFreshInitial ? null : state.sessions[sessionKey] || null,
      title: initialTitle,
    });

    let totalVerifyRetries = 0;
    let stageReplans = 0;
    let changedFiles = null;

    while (true) {
      // 1. Active escalation check (DeepSeek explicitly raised NEED_REPLAN or wrote .ai/blocker.md)
      const activeBlocker = detectBlockerEscalation(cwd, lastCoderRes.text);
      if (activeBlocker.triggered) {
        stageReplans += 1;
        lastCoderRes = await performBoundedReplan({
          stageLabel,
          triggerReason: activeBlocker.reason,
          sessionKey,
          rollbackRef,
          canSafeRollback,
        });
        rememberRestored(lastCoderRes.protectedAiRestored);
        continue;
      }

      if (skipVerifyIfUnchanged && preStageFingerprint && stageReplans === 0 && typeof git.getWorkingTreeFingerprint === 'function') {
        const postStageFingerprint = git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() });
        changedFiles = postStageFingerprint !== preStageFingerprint;
        if (!changedFiles) {
          logger.info(`[${stageLabel}] No business source changes detected; skipping redundant verify.`);
          return {
            coderRes: lastCoderRes,
            verifyInfo: getVerifyInfo(),
            retries: totalVerifyRetries,
            replans: stageReplans,
            changedFiles: false,
            verifySkipped: true,
            protectedAiRestored: restoredProtectedFiles,
          };
        }
      }

      // 2. Verify suite + same-session auto-fix loop
      const verifyInfo = getVerifyInfo();
      if (verifyInfo.commands.length === 0) {
        logger.info(`No verify commands configured/detected (${verifyInfo.source}); skipping verify.`);
        return {
          coderRes: lastCoderRes,
          verifyInfo,
          retries: totalVerifyRetries,
          replans: stageReplans,
          changedFiles,
          verifySkipped: true,
          protectedAiRestored: restoredProtectedFiles,
        };
      }

      let passed = false;
      let escalationReason = null;

      for (let attempt = 0; attempt <= config.maxVerifyRetries; attempt += 1) {
        const verifyStartedAt = Date.now();
        const res = await verify(cwd, verifyInfo.commands, {
          timeoutMs: config.verifyTimeoutMs,
          logger,
        });
        const verifyDurationSec = Number.isFinite(res?.durationSec)
          ? res.durationSec
          : (Date.now() - verifyStartedAt) / 1000;
        recordCall({
          step: stageLabel,
          stage: `${stageLabel}_verify`,
          runner: 'verify',
          model: 'local-verify',
          kind: 'verify',
          durationSec: verifyDurationSec,
          usage: null,
          ok: Boolean(res?.ok),
        });
        if (res.ok) {
          logger.ok(`Verify passed (${verifyInfo.commands.join(' && ')})`);
          passed = true;
          break;
        }

        logger.warn(
          `Verify failed on "${res.failedCommand}" (exit ${res.exitCode}) [attempt ${attempt}/${config.maxVerifyRetries}]`,
        );

        if (attempt >= config.maxVerifyRetries) {
          escalationReason = `verify_failed:${res.failedCommand} (exit ${res.exitCode})`;
          break;
        }

        totalVerifyRetries += 1;
        syncOrcaBadge({
          icon: '⚠️',
          tag: `修验 ${attempt + 1}/${config.maxVerifyRetries}`,
          comment: `Super-Orch ⚠️ 校验失败，DeepSeek 自动修复 (${attempt + 1}/${config.maxVerifyRetries})`,
          workspaceStatus: 'in-progress',
        });

        const fixRes = await callCoder({
          stageLabel: `${stageLabel}_verify_fix_${attempt + 1}`,
          logicalStep: stageLabel,
          sessionKey,
          prompt: PROMPTS.coderFixVerify(attempt + 1, config.maxVerifyRetries, stageLabel, {
            steeringNotes: state.steeringNotes,
            activeSteering: state.activeSteering,
          }),
          initialSessionId: state.sessions[sessionKey] || null,
          title: `Super-Orch verify-fix (${stageLabel} #${attempt + 1})`,
        });
        lastCoderRes = fixRes;

        const midBlocker = detectBlockerEscalation(cwd, fixRes.text);
        if (midBlocker.triggered) {
          escalationReason = midBlocker.reason;
          break;
        }
      }

      if (passed) {
        return {
          coderRes: lastCoderRes,
          verifyInfo,
          retries: totalVerifyRetries,
          replans: stageReplans,
          changedFiles,
          verifySkipped: false,
          protectedAiRestored: restoredProtectedFiles,
        };
      }

      // 3. Passive escalation to Neo bounded replan (or circuit break if budget exhausted)
      stageReplans += 1;
      lastCoderRes = await performBoundedReplan({
        stageLabel,
        triggerReason: escalationReason || 'verify_exhausted',
        sessionKey,
        rollbackRef,
        canSafeRollback,
      });
      rememberRestored(lastCoderRes.protectedAiRestored);
    }
  };

  // Clear any previous needs-input state (including a saved pane when resuming from chat/another terminal).
  const currentHookTarget =
    orcaAgentHooksEnabled && orca && typeof orca.getAgentHookTarget === 'function'
      ? orca.getAgentHookTarget()
      : null;
  const savedHookTarget =
    orcaAgentHooksEnabled && resume && state.orcaAttentionTarget && typeof state.orcaAttentionTarget === 'object'
      ? state.orcaAttentionTarget
      : null;
  if (
    savedHookTarget &&
    (!currentHookTarget || savedHookTarget.paneKey !== currentHookTarget.paneKey)
  ) {
    await reportOrcaAgentStatus({ state: 'working', target: savedHookTarget });
  }
  activeOrcaHookTarget = currentHookTarget || savedHookTarget || null;
  if (currentHookTarget && state.orcaAttentionTarget) {
    delete state.orcaAttentionTarget;
    saveState(cwd, state);
  }
  await reportOrcaAgentStatus({ state: 'working' });

  try {
    stageLoop: while (true) {
    const stageCtx = {
      agy,
      callAgy,
      callOpencode,
      clearStaleLiveVerifyBlocker,
      collectRedactionValues,
      config,
      getCurrentRedactionValues: () => currentRedactionValues,
      currentRedactionValues,
      cwd,
      deps,
      drainBtwQueue,
      ensureRedactionValuesInitialized,
      ensureReviewMetrics,
      getCasesExtraExcludes,
      getDiffExcludes,
      getLiveAssetsProtectionEntries,
      getLiveCasesProtectionEntries,
      getLiveCasesResolution,
      getLiveReadinessBreakdown,
      getLiveTestsReportProtectionEntries,
      getLocalLiveExcludes,
      getPlanText,
      getProtectedRollbackExcludes,
      getStage7LiveEnvContext,
      getVerifyInfo,
      git,
      inspectPlan,
      isDone,
      isPrdFileReady,
      liveTestsDirRel,
      logger,
      mode,
      normalizeStage7HumanRecord,
      notifyStage7HumanOnce,
      opencode,
      orca,
      pauseLiveVerifyHuman,
      planPath,
      prdFileExists,
      prdInitialPath,
      prdPath,
      recordCall,
      redactWithCurrentSecrets,
      refreshLiveVerifyState,
      reportOrcaAgentStatus,
      resume,
      resumedPrdGate,
      scheduleOrcaStatusRepost,
      setProgress,
      stage7ReportPath,
      stageTag,
      state,
      syncOrcaBadge,
      task,
      taskPath,
      verify,
    };

    if ((await runStage0Prd(stageCtx))?.restart) continue stageLoop;
    if ((await runStage1Plan(stageCtx))?.restart) continue stageLoop;
    if ((await runStage2Refine(stageCtx))?.restart) continue stageLoop;

    const maxAuditRounds = Math.max(1, Math.min(3, Math.trunc(Number(config.maxAuditRounds ?? 3))));

    const recordAuditRoundSummary = (entry) => {
      state.auditRounds = Array.isArray(state.auditRounds) ? state.auditRounds : [];
      const idx = state.auditRounds.findIndex((r) => r.round === entry.round);
      if (idx >= 0) state.auditRounds[idx] = entry;
      else state.auditRounds.push(entry);
      state.auditRounds.sort((a, b) => a.round - b.round);
    };

    const runAuditRound = async ({
      round,
      fromRef,
      toRef,
      diffNote = null,
      prevReviewFile = null,
      prevResponseFile = null,
      missingResponseIds = [],
      isFinalRound = false,
      checkpointKey = null,
    }) => {
      const stepName = `audit_${round}`;
      const diffPath = path.join(cwd, '.ai', `review-${round}.diff`);
      const reviewPath = path.join(cwd, '.ai', `review-${round}.md`);
      let effectiveToRef = toRef;
      let humanEditNote = null;

      // If resuming from a needs_human pause during this audit, capture any manual edits the user made
      // so Neo audits the updated code and the source-guard rollback never wipes user edits.
      if (state.auditNeedsHuman?.stage === stepName && git.isGitRepo(cwd) && git.hasWorkingChanges(cwd, {
        extraExcludes: getCasesExtraExcludes(),
      })) {
        const humanCp = git.createCheckpoint(cwd, `checkpoint-human before ${stepName} resume`, {
          extraExcludes: getCasesExtraExcludes(),
        });
        if (humanCp) {
          effectiveToRef = humanCp;
          if (checkpointKey) {
            state.checkpoints[checkpointKey] = humanCp;
            saveState(cwd, state);
          }
          humanEditNote = `Includes human edits made after ${stepName} needs_human pause (checkpoint ${humanCp.slice(0, 8)}).`;
          logger.info(`[${stepName}] Captured human edits into checkpoint ${humanCp.slice(0, 8)} before resuming audit.`);
        } else {
          effectiveToRef = null;
          humanEditNote = `Includes uncommitted human edits made after ${stepName} needs_human pause.`;
        }
      }

      const verifyInfo = getVerifyInfo();
      const auditPlanTextForDiff = getPlanText();
      const auditDiffExcludes = getDiffExcludes(auditPlanTextForDiff);
      const changedFiles =
        typeof git.getChangedFiles === 'function'
          ? git.getChangedFiles(cwd, {
              fromRef,
              toRef: effectiveToRef,
              diffExcludes: auditDiffExcludes,
            })
          : [];
      const selfReviewExists =
        round === 1 && fs.existsSync(path.join(cwd, '.ai', 'self-review.md'));
      const preAuditLines = buildPreAuditContext({
        cwd,
        state,
        fromRef,
        toRef: effectiveToRef,
        verifyInfo,
        diffExcludes: auditDiffExcludes,
        changedFiles,
        missingResponseIds,
        humanEditNote,
        selfReviewExists,
        config,
      });

      const diffResult = git.writeDiffFile(cwd, {
        fromRef,
        toRef: effectiveToRef,
        outPath: diffPath,
        maxChars: config.maxDiffChars,
        note: diffNote,
        diffExcludes: auditDiffExcludes,
        extraContextLines: preAuditLines,
      });
      if (diffResult?.truncated) {
        ensureReviewMetrics().diffTruncatedCount += 1;
        logger.warn(
          `[${stepName}] Diff exceeded ${config.maxDiffChars} chars and was truncated with file-level prioritization (truncated=${diffResult.truncatedFiles?.length || 0}, omitted=${diffResult.omittedFiles?.length || 0}).`,
        );
      }

      // Clear any stale review file from an earlier attempt so only this audit's output is consumed.
      if (fs.existsSync(reviewPath)) {
        try {
          fs.unlinkSync(reviewPath);
        } catch {
          // ignore cleanup failure
        }
      }
      const beforeFingerprint =
        typeof git.getWorkingTreeFingerprint === 'function'
          ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
          : null;
      const auditPlanTextBefore = auditPlanTextForDiff;
      const auditCasesInfo = getLiveCasesResolution(auditPlanTextBefore);
      const auditCasesRel = auditCasesInfo.info.casesFileRelPath || auditCasesInfo.casesFile?.relPath || null;
      const auditRollbackExtraExcludes = getProtectedRollbackExcludes(auditPlanTextBefore);
      const auditCasesSnapshot = snapshotProtectedAiFiles(cwd, [
        ...(state.prdEnabled ? ['prd.md'] : []),
        ...getLiveCasesProtectionEntries(),
        ...getLiveAssetsProtectionEntries(),
      ]).filter((item) => !PROTECTED_CODER_AI_FILES.includes(item.name));
      const prompt =
        round === 1
          ? PROMPTS.neoAudit1({
              casesFile: auditCasesRel,
              prdEnabled: state.prdEnabled,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            })
          : PROMPTS.neoAudit2({
              round,
              prevReviewFile: prevReviewFile || `.ai/review-${round - 1}.md`,
              prevResponseFile: prevResponseFile || `.ai/fix-${round - 1}-response.md`,
              isFinalRound,
              casesFile: auditCasesRel,
              prdEnabled: state.prdEnabled,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            });
      const res = await callAgy({
        stageLabel: stepName,
        prompt,
        schemaName: `audit-${round}-verdict`,
        schemaObj: AUDIT_VERDICT_SCHEMA,
      });
      const afterFingerprint =
        typeof git.getWorkingTreeFingerprint === 'function'
          ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
          : null;
      const restoredAuditCases = restoreProtectedAiFiles(cwd, auditCasesSnapshot, {
        logger,
        stageLabel: stepName,
      });
      if (restoredAuditCases.length > 0) {
        ensureReviewMetrics().protectedAiRestoredCount += restoredAuditCases.length;
      }
      if (beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint) {
        ensureReviewMetrics().sourceGuardTriggered += 1;
        saveState(cwd, state);
        let restored = false;
        if (effectiveToRef && typeof git.rollbackWorkingTreeTo === 'function') {
          try {
            restored = git.rollbackWorkingTreeTo(cwd, effectiveToRef, {
              extraExcludes: auditRollbackExtraExcludes,
            });
          } catch {
            restored = false;
          }
        }
        throw createTypedError(
          `Neo modified repository files outside .ai/ during ${stepName}; refusing to continue.${
            restored
              ? ` Restored workspace to checkpoint ${effectiveToRef.slice(0, 8)}.`
              : ' Inspect `git status`, restore source files, and run `super-orch --resume`.'
          }`,
          { kind: 'non_retryable', retryable: false },
        );
      }

      const audit = parseAuditVerdict(res, { reviewPath });
      for (const warning of audit.warnings) {
        logger.warn(`[${stepName}] ${warning}`);
      }
      const reconciliation = reconcileAuditReviewFile(reviewPath, audit, {
        title: `Audit ${round}`,
        fallbackText: res.text,
        logger,
        stageLabel: stepName,
      });
      const { verdict, blockingCount, actionItemsCount } = audit;

      if (audit.needsHuman) {
        state.auditNeedsHuman = {
          stage: stepName,
          verdict,
          blockingCount,
          actionItemsCount,
          summary: audit.summary || `Human decision required (see .ai/review-${round}.md)`,
          at: new Date().toISOString(),
        };
        saveState(cwd, state);
        if (audit.summary) {
          logger.warn(`  [Neo audit-${round}] ${audit.summary}`);
        }
        const err = new Error(
          `Neo requested human input during ${stepName}: ${state.auditNeedsHuman.summary}. Resolve the decision (see .ai/review-${round}.md and update .ai/plan.md or code if needed), then run \`super-orch --resume\`.`,
        );
        err.needsHuman = true;
        err.retryable = false;
        throw err;
      }

      state.auditNeedsHuman = null;
      if (round === 1) {
        state.audit1Verdict = verdict;
        state.audit1BlockingCount = blockingCount;
        state.audit1HasActionItems = actionItemsCount > 0 || blockingCount > 0 || verdict === 'RE_REVIEW';
      } else if (round === 2) {
        state.audit2Verdict = verdict;
      }
      state.finalAuditVerdict = verdict;
      state.finalAuditBlockingCount = blockingCount;
      recordAuditRoundSummary({
        round,
        verdict,
        verdictSource: audit.verdictSource,
        blockingCount,
        actionItemsCount,
        blockingIds: audit.blockingIds || [],
        truncated: Boolean(diffResult?.truncated),
      });

      logger.ok(
        `Audit ${round} verdict: ${verdict} (blocking=${blockingCount}, actionItems=${actionItemsCount}${audit.verdictSource !== 'structured' ? `, source=${audit.verdictSource}` : ''})`,
      );
      if (audit.summary) {
        logger.info(`  [Neo audit-${round}] ${audit.summary}`);
      }
      for (const issue of audit.keyIssues.slice(0, 4)) {
        logger.info(`  [Neo issue] - ${issue}`);
      }
      recordStepResult(state, stepName, {
        runner: 'agy',
        durationSec: res.durationSec,
        usage: res.usage,
        conversationId: res.conversationId,
        verdict,
        verdictSource: audit.verdictSource,
        blockingCount,
        actionItemsCount,
        ...(audit.blockingIds?.length > 0 ? { blockingIds: audit.blockingIds } : {}),
        ...(audit.recommendedIds?.length > 0 ? { recommendedIds: audit.recommendedIds } : {}),
        summary: audit.summary || null,
        ...(diffResult?.truncated ? { diffTruncated: true } : {}),
        ...(audit.warnings.length > 0 ? { parseWarnings: audit.warnings } : {}),
        ...(reconciliation.reviewVerdictMismatch ? { reviewVerdictMismatch: true } : {}),
      });
      saveState(cwd, state);
      return audit;
    };

    const runFixRound = async ({ round, rollbackRef, nextCheckpointKey, nextCheckpointLabel, hasActionItems }) => {
      const fixStep = `fix_${round}`;
      if (!hasActionItems) {
        logger.ok(`Audit ${round} approved with zero action items — skipping Fix ${round}`);
        if (nextCheckpointKey) state.checkpoints[nextCheckpointKey] = rollbackRef;
        recordStepResult(state, fixStep, { skipped: true, reason: 'no_action_items' });
        saveState(cwd, state);
        return { skipped: true, missingResponseIds: [] };
      }

      setProgress(
        fixStep,
        round === 1 ? `${stageTag(5)} DeepSeek 按 Audit 1 意见修复` : `${stageTag(6)} DeepSeek 终审收尾修复 (Round ${round})`,
      );
      const reviewPath = path.join(cwd, '.ai', `review-${round}.md`);
      const casesResolution = getLiveCasesResolution(getPlanText());
      const casesRelPath = casesResolution.info.casesFileRelPath || casesResolution.casesFile?.relPath || null;
      const reviewText = fs.existsSync(reviewPath) ? fs.readFileSync(reviewPath, 'utf8') : '';
      const allowCasesUpdate = Boolean(
        casesRelPath && reviewRequestsCasesUpdate(reviewText, casesRelPath),
      );
      const casesBeforeFix = casesRelPath && fs.existsSync(path.resolve(cwd, casesRelPath))
        ? fs.readFileSync(path.resolve(cwd, casesRelPath), 'utf8')
        : null;
      const { coderRes, retries, replans, protectedAiRestored } = await runCoderStageWithVerifyAndReplan({
        stageLabel: fixStep,
        sessionKey: `coderFix${round}`,
        initialPrompt:
          round === 1
            ? PROMPTS.coderFixAudit1({
                casesFile: casesRelPath,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              })
            : PROMPTS.coderFixAudit2({
                round,
                casesFile: casesRelPath,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              }),
        initialTitle: round === 1 ? 'Super-Orch fix-1' : round === 2 ? 'Super-Orch fix-2 (final)' : `Super-Orch fix-${round} (final)`,
        rollbackRef,
        canSafeRollback: Boolean(rollbackRef),
        protectedAiExtras: [`review-${round}.diff`],
        allowCasesUpdate,
      });
      if (allowCasesUpdate && casesRelPath) {
        const casesAbs = path.resolve(cwd, casesRelPath);
        const casesAfterFix = fs.existsSync(casesAbs) ? fs.readFileSync(casesAbs, 'utf8') : null;
        if (casesAfterFix !== casesBeforeFix) {
          const casesValidation = validateUpdatedCasesFile(cwd, config, getPlanText());
          if (!casesValidation.ok) {
            restoreCasesFileSnapshot(cwd, casesRelPath, casesBeforeFix);
            ensureReviewMetrics().protectedAiRestoredCount += 1;
            logger.warn(
              `[${fixStep}] Whitelisted cases-file update left ${casesRelPath} missing/invalid or reduced affected-surface coverage; restored pre-fix snapshot.`,
            );
          } else {
            const responseFile = path.join(cwd, '.ai', `fix-${round}-response.md`);
            try {
              const existing = fs.existsSync(responseFile) ? fs.readFileSync(responseFile, 'utf8') : '';
              if (!/cases-updated/i.test(existing)) {
                fs.mkdirSync(path.dirname(responseFile), { recursive: true });
                fs.writeFileSync(
                  responseFile,
                  `${existing.trimEnd()}${existing.trim() ? '\n' : ''}- [cases-updated] ${casesRelPath} — updated per review finding\n`,
                  'utf8',
                );
              }
            } catch {
              // response recording is best-effort
            }
          }
        }
      }

      const auditInfo = state.steps[`audit_${round}`] || {};
      const requiredBlockingIds = Array.isArray(auditInfo.blockingIds) ? auditInfo.blockingIds : [];
      const responsePath = path.join(cwd, '.ai', `fix-${round}-response.md`);
      const coverage =
        requiredBlockingIds.length > 0
          ? checkFixResponseCoverage(responsePath, requiredBlockingIds)
          : { exists: fs.existsSync(responsePath), missingIds: [], respondedIds: [] };
      if (coverage.missingIds.length > 0) {
        logger.warn(
          `[${fixStep}] ${coverage.exists ? `fix-${round}-response.md` : `Missing fix-${round}-response.md`} did not record status for blocking ID(s): ${coverage.missingIds.join(', ')}`,
        );
      }

      const nextCp = git.createCheckpoint(cwd, nextCheckpointLabel, {
        extraExcludes: getCasesExtraExcludes(),
      });
      if (nextCheckpointKey) state.checkpoints[nextCheckpointKey] = nextCp;
      recordStepResult(state, fixStep, {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
        checkpoint: nextCp,
        ...(coverage.missingIds.length > 0 ? { missingResponseIds: coverage.missingIds } : {}),
        ...(protectedAiRestored.length > 0 ? { protectedAiRestored } : {}),
      });
      saveState(cwd, state);
      return { skipped: false, missingResponseIds: coverage.missingIds, checkpoint: nextCp };
    };

    // =========================================================================
    // Pre-Implement Gate (DeepSeek refine locked -> before Stage 3 implement)
    // Validates Required Human Inputs (.ai/live-inputs.local.env template/readiness)
    // and Android/adb environment prerequisites without rerunning refine on --resume.
    // =========================================================================
    const rerunInputGateForPatchBtw = Boolean(
      state.activeSteering?.changeType === 'patch_tests' &&
        state.activeSteering?.clearInputGate &&
        !isDone('input_gate'),
    );
    if (!isDone('input_gate') && (!isDone('implement') || rerunInputGateForPatchBtw)) {
      const gatePlanText = getPlanText();
      const gateInfo = inspectPlan(gatePlanText);
      if (config.liveVerify !== false && gateInfo.enabled) {
        refreshLiveVerifyState(gateInfo);
        const gateCasesFile = gateInfo.casesFile || resolveLiveCasesFile(cwd, {
          config,
          planCasesFile: gateInfo.hasTestCasesFileField ? gateInfo.testCasesFileRaw : null,
          planUsesNewFormat: gateInfo.usesNewFormat,
        });
        const gateCasesRel = gateInfo.casesFileRelPath || gateCasesFile?.relPath || null;
        const gateCasesExists = Boolean(gateInfo.casesFileExists && gateInfo.casesFileAbsPath);
        const gateMainRepoRoot = resolveMainWorktreeRoot(cwd);
        const gateAssetsCtx = loadLiveAssetsContext(cwd, { config });
        let gateBaseInputs = gateInfo.requiredHumanInputs || { env: [], manual: [], errors: [] };
        if (gateCasesExists) {
          try {
            gateBaseInputs = parseRequiredHumanInputs(fs.readFileSync(gateInfo.casesFileAbsPath, 'utf8'));
          } catch {
            // keep parsed metadata from inspection
          }
        }
        const gateReferencedAccounts = Array.isArray(gateInfo.referencedAccounts) && gateInfo.referencedAccounts.length > 0
          ? gateInfo.referencedAccounts
          : collectReferencedAccountIds({
              cases: gateInfo.allCases || [],
              suites: gateInfo.suiteSelection?.selectedSuiteObjects || [],
            });
        const gateRequiredInputs = gateAssetsCtx.exists
          ? mergeRequiredHumanInputsWithAccounts(gateBaseInputs, gateAssetsCtx.accounts, gateReferencedAccounts)
          : gateBaseInputs;
        const gateInputsPath = getLiveInputsFilePath(cwd);
        const gateInputsRel = '.ai/live-inputs.local.env';
        const gateProfilesRel = `${liveTestsDirRel}/local/profiles.local.env`;
        const gatePathsRel = `${liveTestsDirRel}/local/paths.local.json`;
        if (gateCasesExists) {
          generateLiveInputsTemplate(cwd, gateRequiredInputs, { filePath: gateInputsPath });
        }
        const gateLayeredSources = loadLayeredLiveInputSources(cwd, {
          config,
          processEnv: process.env,
          mainRepoRoot: gateMainRepoRoot,
        });
        const gateFileEnv = gateLayeredSources.fileEnv;
        const gateMergedEnv = gateLayeredSources.env;
        const gateReadiness = evaluateLiveInputReadiness(gateRequiredInputs, gateMergedEnv, {
          missingAssetRoots: gateInfo.missingAssetRoots || [],
          missingFixtures: gateInfo.missingFixtures || [],
        });
        const gateLiveReadiness = getLiveReadinessBreakdown(gatePlanText);
        const gatePlanReady = isLiveVerifyPlanReady(gatePlanText, { cwd, config });
        const gateCoverageBlocked =
          !gateLiveReadiness.liveCasesReady || !gateLiveReadiness.liveCoverageReady || !gatePlanReady;
        const gateMissingCoverageNotes = gateCoverageBlocked
          ? formatLiveVerifyPreflightNotes(gateLiveReadiness.info || gateInfo)
          : [];
        const gateAndroidExempt = surfaceListFromExemptions(gateInfo.surfaceExemptions).has('android');
        const gateNeedsAndroid =
          (gateInfo.drivers || []).includes('adb') ||
          (!gateAndroidExempt &&
            ((gateInfo.affectedSurfaces || []).includes('android') ||
              (gateInfo.detectedSurfaces || []).includes('android')));
        let gateProbeRes = null;
        if (gateNeedsAndroid) {
          const gateProbeFn =
            typeof deps.probeLiveEnv === 'function' ? deps.probeLiveEnv : probeLiveVerifyEnvironment;
          try {
            gateProbeRes = await gateProbeFn({
              cwd,
              planInfo: {
                ...gateInfo,
                drivers: (gateInfo.drivers || []).includes('adb')
                  ? gateInfo.drivers
                  : [...(gateInfo.drivers || []), 'adb'],
              },
              orca,
              execSyncFn: deps.execSyncFn,
            });
          } catch (probeErr) {
            gateProbeRes = {
              ok: false,
              blockedReason: `probe_error:${probeErr?.message || probeErr}`,
              humanAction: '修复 Android/adb 环境后运行 super-orch --resume',
              details: null,
            };
          }
        }
        state.liveVerifyPrepProbe = gateNeedsAndroid
          ? {
              at: new Date().toISOString(),
              ok: gateProbeRes?.ok === true,
              blockedReason: gateProbeRes?.blockedReason || null,
            }
          : state.liveVerifyPrepProbe || null;
        const gateProbeOk = !gateNeedsAndroid || gateProbeRes?.ok === true;
        if (!gateReadiness.ready || !gateProbeOk || gateCoverageBlocked) {
          const missingEnvProbe = gateProbeOk
            ? null
            : {
                ok: false,
                blockedReason: gateProbeRes?.blockedReason || 'env_probe_failed',
                humanAction: gateProbeRes?.humanAction || '修复 Android/adb 环境后运行 super-orch --resume',
                details: gateProbeRes?.details || null,
              };
          const missingParts = [];
          if (gateReadiness.missingEnvKeys.length > 0) {
            missingParts.push(`env keys: ${gateReadiness.missingEnvKeys.join(', ')}`);
          }
          if (gateReadiness.missingManualTasks.length > 0) {
            missingParts.push(
              `manual ACK tasks: ${gateReadiness.missingManualTasks
                .map((id, idx) => `${id} (${gateReadiness.missingManualAckKeys[idx] || `ACK_${id}`}=1)`)
                .join(', ')}`,
            );
          }
          if (Array.isArray(gateReadiness.errors) && gateReadiness.errors.length > 0) {
            missingParts.push(`required inputs errors: ${gateReadiness.errors.join('; ')}`);
          }
          if (Array.isArray(gateReadiness.missingAssetRoots) && gateReadiness.missingAssetRoots.length > 0) {
            missingParts.push(
              `asset roots: ${gateReadiness.missingAssetRoots.join(', ')} (configure in ${gatePathsRel} / ${gateProfilesRel})`,
            );
          }
          if (Array.isArray(gateReadiness.missingFixtures) && gateReadiness.missingFixtures.length > 0) {
            missingParts.push(`fixtures: ${gateReadiness.missingFixtures.join(', ')}`);
          }
          if (!gateProbeOk) {
            missingParts.push(`environment probe: ${missingEnvProbe.blockedReason}`);
          }
          if (gateCoverageBlocked) {
            missingParts.push(
              `plan readiness: ${gateMissingCoverageNotes.join('; ') || 'Live Verification Plan is not ready'}`,
            );
          }
          const hint = `请填写 ${gateInputsRel} 与 ${gateProfilesRel} 中缺失项、配置 ${gatePathsRel} 的本地外部资源根并完成人工任务后运行 super-orch --resume（缺失: ${missingParts.join('; ') || 'n/a'}）`;
          state.inputGateNeedsHuman = {
            at: new Date().toISOString(),
            missingEnvKeys: [...gateReadiness.missingEnvKeys],
            missingManualTasks: [...gateReadiness.missingManualTasks],
            missingManualAckKeys: [...gateReadiness.missingManualAckKeys],
            missingAssetRoots: [...gateReadiness.missingAssetRoots],
            missingFixtures: [...gateReadiness.missingFixtures],
            missingEnvProbe,
            missingCoverageNotes: [...gateMissingCoverageNotes],
            casesFile: gateCasesRel,
            inputsFile: gateInputsRel,
            profilesFile: gateProfilesRel,
            pathsFile: gatePathsRel,
            hint,
          };
          state.currentStep = 'input_gate';
          state.steps.input_gate = {
            updatedAt: new Date().toISOString(),
            status: 'needs_human',
            missingEnvKeys: [...gateReadiness.missingEnvKeys],
            missingManualTasks: [...gateReadiness.missingManualTasks],
            missingAssetRoots: [...gateReadiness.missingAssetRoots],
            missingFixtures: [...gateReadiness.missingFixtures],
            missingEnvProbe,
            missingCoverageNotes: [...gateMissingCoverageNotes],
            casesFile: gateCasesRel,
            inputsFile: gateInputsRel,
            profilesFile: gateProfilesRel,
            pathsFile: gatePathsRel,
          };
          state.inputGatePauseCount = Math.max(0, Number(state.inputGatePauseCount || 0) || 0) + 1;
          saveState(cwd, state);
          logger.warn(
            `[input_gate] Pre-implement gate paused (needs_human). Inputs file: ${gateInputsRel}; Cases file: ${gateCasesRel || 'n/a'}; ${missingParts.join('; ') || 'missing required human input'}. Only key names/status are shown; secret values are never logged.`,
          );
          const err = new Error(
            `Pre-implement human input gate not ready (${missingParts.join('; ') || 'required input missing'}). Fill ${gateInputsRel} / resolve environment, then run \`super-orch --resume\`.`,
          );
          err.needsHuman = true;
          err.retryable = false;
          err.inputGateHuman = true;
          throw err;
        }
        recordStepResult(state, 'input_gate', {
          status: 'passed',
          casesFile: gateCasesRel || null,
          inputsFile: gateInputsRel,
          requiredEnvCount: Array.isArray(gateRequiredInputs.env) ? gateRequiredInputs.env.length : 0,
          requiredManualCount: Array.isArray(gateRequiredInputs.manual) ? gateRequiredInputs.manual.length : 0,
          ...(gateNeedsAndroid ? { androidProbe: { ok: true } } : {}),
        });
        state.inputGateNeedsHuman = null;
        state.status = 'running';
        saveState(cwd, state);
        logger.ok('[input_gate] Required human inputs and environment prerequisites are ready.');
      } else {
        recordStepResult(state, 'input_gate', {
          skipped: true,
          reason: config.liveVerify === false ? 'config_disabled' : 'live_verify_disabled',
        });
        saveState(cwd, state);
      }
    }
    if (
      state.activeSteering &&
      state.activeSteering.clearInputGate &&
      isDone('input_gate')
    ) {
      state.activeSteering.clearInputGate = false;
      saveState(cwd, state);
    }

    const inputGateBtw = await drainBtwQueue({
      justFinishedStep: isDone('input_gate') ? 'input_gate' : null,
      nextPlannedStep: 'implement',
    });
    if (inputGateBtw.restart) continue stageLoop;

    // =========================================================================
    // Stage 3: Implement (DeepSeek) + Verify Circuit Breaker + Bounded Replan + CP0
    // =========================================================================
    if (!isDone('implement')) {
      setProgress('implement', `${stageTag(3)} DeepSeek 按 Locked Plan 实施编码`);
      const implementSteering = state.activeSteering && typeof state.activeSteering === 'object' ? state.activeSteering : null;
      const incrementalImplement = Boolean(
        implementSteering?.incrementalImplement && implementSteering?.deltaFile,
      );
      const implementRollbackRef = incrementalImplement
        ? implementSteering.steeringBaseCp || state.baseCommit
        : state.baseCommit;
      const implementCanRollback = incrementalImplement
        ? Boolean(implementSteering.steeringBaseCp)
        : Boolean(state.baseCommit && !state.startedDirty);
      const { coderRes, retries, replans, protectedAiRestored } = await runCoderStageWithVerifyAndReplan({
        stageLabel: 'implement',
        sessionKey: 'coderImpl',
        initialPrompt: incrementalImplement
          ? PROMPTS.coderDeltaImplement({
              deltaFile: implementSteering.deltaFile,
              seq: implementSteering.seq,
              steeringBaseCp: implementSteering.steeringBaseCp,
              mergedReviewFile: implementSteering.mergedAuditReview || null,
              steeringNotes: state.steeringNotes,
              activeSteering: implementSteering,
            })
          : PROMPTS.coderImplement({
              steeringNotes: state.steeringNotes,
              activeSteering: implementSteering,
            }),
        initialTitle: incrementalImplement ? 'Super-Orch incremental implement' : 'Super-Orch implement',
        rollbackRef: implementRollbackRef,
        canSafeRollback: implementCanRollback,
      });
      const cp0 = git.createCheckpoint(cwd, 'checkpoint-0 after implement', {
        extraExcludes: getCasesExtraExcludes(),
      });
      state.checkpoints.cp0 = cp0;
      recordStepResult(state, 'implement', {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
        checkpoint: cp0,
        ...(incrementalImplement
          ? { incremental: true, deltaFile: implementSteering.deltaFile, steeringBaseCp: implementSteering.steeringBaseCp }
          : {}),
        ...(protectedAiRestored.length > 0 ? { protectedAiRestored } : {}),
      });
      saveState(cwd, state);
    }
    const implementBtw = await drainBtwQueue({
      justFinishedStep: 'implement',
      nextPlannedStep: 'self_review',
    });
    if (implementBtw.restart) continue stageLoop;

    // =========================================================================
    // Stage 4: Objective Self-Review (Fresh DeepSeek Session) + Verify + CP1
    // =========================================================================
    if (!isDone('self_review')) {
      setProgress('self_review', `${stageTag(4)} DeepSeek 新会话独立自审与修复`, { icon: '🔍' });
      const selfDiffPath = path.join(cwd, '.ai', 'self.diff');
      git.writeDiffFile(cwd, {
        fromRef: state.baseCommit,
        toRef: null,
        outPath: selfDiffPath,
        maxChars: config.maxDiffChars,
        diffExcludes: getDiffExcludes(getPlanText()),
      });

      const selfRollbackRef = state.checkpoints.cp0 || state.baseCommit;
      const canRollbackSelf = Boolean(state.checkpoints.cp0);

      // Intentionally pass forceFreshInitial: true so self-review runs in a clean fresh session.
      // Uses its own session key so verify-fix / replan resume the fresh self-review session,
      // not the earlier implementation session.
      const selfCasesInfo = getLiveCasesResolution(getPlanText());
      const selfCasesRel =
        selfCasesInfo.info.casesFileRelPath || selfCasesInfo.casesFile?.relPath || null;
      const { coderRes, retries, replans, changedFiles, verifySkipped, protectedAiRestored } =
        await runCoderStageWithVerifyAndReplan({
          stageLabel: 'self_review',
          sessionKey: 'coderSelfReview',
          initialPrompt: PROMPTS.coderSelfReviewFresh({
            casesFile: selfCasesRel,
            prdEnabled: state.prdEnabled,
            steeringNotes: state.steeringNotes,
            activeSteering: state.activeSteering,
          }),
          initialTitle: 'Super-Orch self-review (fresh)',
          forceFreshInitial: true,
          rollbackRef: selfRollbackRef,
          canSafeRollback: canRollbackSelf,
          protectedAiExtras: ['self.diff'],
          skipVerifyIfUnchanged: Boolean(
            state.checkpoints.cp0 && !state.activeSteering?.forceVerifyOnSelfReview,
          ),
        });

      const rm = ensureReviewMetrics();
      if (typeof changedFiles === 'boolean') rm.selfReviewChangedFiles = changedFiles;
      rm.selfReviewVerifySkipped = Boolean(verifySkipped && changedFiles === false);

      const cp1 =
        verifySkipped && changedFiles === false && state.checkpoints.cp0
          ? state.checkpoints.cp0
          : git.createCheckpoint(cwd, 'checkpoint-1 after self-review', {
              extraExcludes: getCasesExtraExcludes(),
            });
      state.checkpoints.cp1 = cp1;
      recordStepResult(state, 'self_review', {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
        ...(typeof changedFiles === 'boolean' ? { changedFiles } : {}),
        ...(verifySkipped && changedFiles === false ? { verifySkipped: true } : {}),
        checkpoint: cp1,
        ...(protectedAiRestored.length > 0 ? { protectedAiRestored } : {}),
      });
      if (state.activeSteering?.forceVerifyOnSelfReview) {
        delete state.activeSteering.forceVerifyOnSelfReview;
        state.activeSteering.forceVerifyClearedAt = new Date().toISOString();
      }
      saveState(cwd, state);
    }
    const selfReviewBtw = await drainBtwQueue({
      justFinishedStep: 'self_review',
      nextPlannedStep: 'audit_1',
    });
    if (selfReviewBtw.restart) continue stageLoop;

    // =========================================================================
    // Stage 5: Audit 1 (Neo) + Fix 1 (DeepSeek) + Verify + CP2
    // =========================================================================
    if (!isDone('audit_1')) {
      setProgress('audit_1', `${stageTag(5)} Neo 深度审计 #1`, { icon: '🔍' });
      await runAuditRound({
        round: 1,
        fromRef: state.baseCommit,
        toRef: state.checkpoints.cp1,
        checkpointKey: 'cp1',
        isFinalRound: maxAuditRounds === 1,
      });
    }
    const audit1Btw = await drainBtwQueue({
      justFinishedStep: 'audit_1',
      nextPlannedStep: 'fix_1',
    });
    if (audit1Btw.restart) continue stageLoop;

    if (!isDone('fix_1')) {
      const audit1Info = state.steps.audit_1 || {};
      const hasAudit1ActionItems =
        state.audit1HasActionItems == null
          ? Number(audit1Info.actionItemsCount || 0) > 0 ||
            Number(audit1Info.blockingCount || 0) > 0 ||
            audit1Info.verdict === 'RE_REVIEW'
          : state.audit1HasActionItems;
      await runFixRound({
        round: 1,
        rollbackRef: state.checkpoints.cp1,
        nextCheckpointKey: 'cp2',
        nextCheckpointLabel: 'checkpoint-2 after audit-1 fixes',
        hasActionItems: hasAudit1ActionItems,
      });
    }
    const fix1Btw = await drainBtwQueue({
      justFinishedStep: 'fix_1',
      nextPlannedStep: 'audit_2',
    });
    if (fix1Btw.restart) continue stageLoop;

    // =========================================================================
    // Stage 6: Conditional Audit 2 (+ optional Audit 3 when maxAuditRounds >= 3)
    // =========================================================================
    const stageHasReplan = (stageName) =>
      Number(state.steps[stageName]?.replans || 0) > 0 ||
      (Array.isArray(state.replans) && state.replans.some((r) => r?.stage === stageName));
    const fix1Replanned = stageHasReplan('fix_1');
    const shouldRunAudit2 =
      maxAuditRounds >= 2 &&
      (config.forceAudit2 || state.audit1Verdict === 'RE_REVIEW' || fix1Replanned);

    if (!isDone('audit_2')) {
      if (!shouldRunAudit2) {
        const reason = maxAuditRounds < 2 ? 'max_audit_rounds_1' : 'audit1_approved';
        logger.ok(
          maxAuditRounds < 2
            ? 'maxAuditRounds=1 — skipping Audit 2'
            : `Audit 1 verdict is ${state.audit1Verdict} — skipping Audit 2`,
        );
        recordStepResult(state, 'audit_2', { skipped: true, reason });
        saveState(cwd, state);
      } else {
        setProgress('audit_2', `${stageTag(6)} Neo 增量终审 #2`, { icon: '🔍' });
        const hasIncrementalRefs =
          state.checkpoints.cp1 &&
          state.checkpoints.cp2 &&
          state.checkpoints.cp1 !== state.checkpoints.cp2;
        const diffNote = hasIncrementalRefs
          ? `Incremental diff of fix_1 checkpoint (cp1..cp2) since Audit 1.${fix1Replanned ? ' (fix_1 triggered replan — verify revised Locked Plan.)' : ''}`
          : 'Full diff since base commit..cp2 because fix_1 produced no new checkpoint (NOT a small incremental diff).';
        if (!hasIncrementalRefs) {
          logger.info('Audit 2 is using a full diff (baseCommit..cp2) because cp1 === cp2.');
        }
        await runAuditRound({
          round: 2,
          fromRef: hasIncrementalRefs ? state.checkpoints.cp1 : state.baseCommit,
          toRef: state.checkpoints.cp2,
          diffNote,
          checkpointKey: 'cp2',
          missingResponseIds: state.steps.fix_1?.missingResponseIds || [],
          isFinalRound: maxAuditRounds < 3,
        });
      }
    }
    const audit2Btw = await drainBtwQueue({
      justFinishedStep: 'audit_2',
      nextPlannedStep: 'fix_2',
    });
    if (audit2Btw.restart) continue stageLoop;

    if (!isDone('fix_2')) {
      const audit2Info = state.steps.audit_2 || {};
      const audit2Verdict = audit2Info.verdict || state.audit2Verdict;
      const needFix2 =
        !audit2Info.skipped &&
        (Number(audit2Info.actionItemsCount || 0) > 0 ||
          Number(audit2Info.blockingCount || 0) > 0 ||
          audit2Verdict === 'RE_REVIEW');
      await runFixRound({
        round: 2,
        rollbackRef: state.checkpoints.cp2,
        nextCheckpointKey: 'cp3',
        nextCheckpointLabel: 'checkpoint-3 after audit-2 final fixes',
        hasActionItems: needFix2,
      });
    }
    const fix2Btw = await drainBtwQueue({
      justFinishedStep: 'fix_2',
      nextPlannedStep: 'audit_3',
    });
    if (fix2Btw.restart) continue stageLoop;

    // Optional Audit 3 + Fix 3 when maxAuditRounds >= 3 and blocking issues or fix_2 replan remain.
    const audit2InfoForR3 = state.steps.audit_2 || {};
    const fix2Replanned = stageHasReplan('fix_2');
    const shouldRunAudit3 =
      maxAuditRounds >= 3 &&
      !audit2InfoForR3.skipped &&
      (Number(audit2InfoForR3.blockingCount || 0) > 0 || fix2Replanned);

    if (shouldRunAudit3) {
      if (!isDone('audit_3')) {
        setProgress('audit_3', `${stageTag(6)} Neo 增量终审 #3`, { icon: '🔍' });
        const hasInc3 =
          state.checkpoints.cp2 &&
          state.checkpoints.cp3 &&
          state.checkpoints.cp2 !== state.checkpoints.cp3;
        const diffNote3 = hasInc3
          ? 'Incremental diff of fix_2 checkpoint (cp2..cp3) since Audit 2.'
          : 'Full diff since base commit..cp3 because fix_2 produced no new checkpoint (NOT a small incremental diff).';
        await runAuditRound({
          round: 3,
          fromRef: hasInc3 ? state.checkpoints.cp2 : state.baseCommit,
          toRef: state.checkpoints.cp3,
          diffNote: diffNote3,
          checkpointKey: 'cp3',
          missingResponseIds: state.steps.fix_2?.missingResponseIds || [],
          isFinalRound: true,
        });
      }
      const audit3Btw = await drainBtwQueue({
        justFinishedStep: 'audit_3',
        nextPlannedStep: 'fix_3',
      });
      if (audit3Btw.restart) continue stageLoop;

      if (!isDone('fix_3')) {
        const audit3Info = state.steps.audit_3 || {};
        const needFix3 =
          !audit3Info.skipped &&
          (Number(audit3Info.actionItemsCount || 0) > 0 ||
            Number(audit3Info.blockingCount || 0) > 0 ||
            audit3Info.verdict === 'RE_REVIEW');
        await runFixRound({
          round: 3,
          rollbackRef: state.checkpoints.cp3,
          nextCheckpointKey: 'cp4',
          nextCheckpointLabel: 'checkpoint-4 after audit-3 final fixes',
          hasActionItems: needFix3,
        });
      }
      const fix3Btw = await drainBtwQueue({
        justFinishedStep: 'fix_3',
        nextPlannedStep: 'live_verify',
      });
      if (fix3Btw.restart) continue stageLoop;
    }

    const auditStageBtw = await drainBtwQueue({
      justFinishedStep: isDone('fix_2') ? 'fix_2' : isDone('audit_2') ? 'audit_2' : null,
      nextPlannedStep: 'live_verify',
    });
    if (auditStageBtw.restart) continue stageLoop;

    // Track final audit verdict & unresolved warning before Finalize / Strict Audit gate.
    const executedAuditRounds = [1, 2, 3]
      .map((round) => ({ round, info: state.steps[`audit_${round}`], fixInfo: state.steps[`fix_${round}`] }))
      .filter((entry) => entry.info && !entry.info.skipped);
    const lastAuditEntry = executedAuditRounds.at(-1) || null;
    const lastAuditVerdict = lastAuditEntry
      ? lastAuditEntry.info.verdict ||
        (lastAuditEntry.round === 2 ? state.audit2Verdict : lastAuditEntry.round === 1 ? state.audit1Verdict : state.finalAuditVerdict)
      : state.audit2Verdict || state.audit1Verdict || null;
    const lastAuditBlocking = Number(lastAuditEntry?.info?.blockingCount ?? state.finalAuditBlockingCount ?? 0);
    const lastAuditActionItems = Number(lastAuditEntry?.info?.actionItemsCount ?? 0);
    const lastFixAttempted = Boolean(lastAuditEntry?.fixInfo && !lastAuditEntry.fixInfo.skipped);

    state.finalAuditVerdict = lastAuditVerdict;
    state.finalAuditBlockingCount = lastAuditBlocking;
    if (lastAuditEntry && lastAuditVerdict === 'RE_REVIEW') {
      state.reviewUnresolvedWarning = {
        stage: `audit_${lastAuditEntry.round}`,
        stageLabel: `Audit ${lastAuditEntry.round}`,
        verdict: 'RE_REVIEW',
        blockingCount: lastAuditBlocking,
        actionItemsCount: lastAuditActionItems,
        summary: lastAuditEntry.info.summary || state.reviewUnresolvedWarning?.summary || null,
        fixAttempted: lastFixAttempted,
        at: state.reviewUnresolvedWarning?.at || new Date().toISOString(),
      };
    } else {
      state.reviewUnresolvedWarning = null;
    }

    // Optional strict-audit gate: refuse to mark completed when final audit still has blocking > 0 without re-audit.
    if (config.strictAudit && lastAuditEntry && lastAuditBlocking > 0 && lastFixAttempted) {
      state.auditNeedsHuman = {
        stage: `audit_${lastAuditEntry.round}`,
        kind: 'strict_audit_gate',
        round: lastAuditEntry.round,
        verdict: lastAuditVerdict,
        blockingCount: lastAuditBlocking,
        actionItemsCount: lastAuditActionItems,
        summary: `Strict audit gate: Audit ${lastAuditEntry.round} still reported ${lastAuditBlocking} blocking issue(s) after final fix (not re-audited).`,
        at: new Date().toISOString(),
      };
      saveState(cwd, state);
      const err = new Error(
        `Strict audit gate blocked completion: Audit ${lastAuditEntry.round} still reported ${lastAuditBlocking} blocking issue(s) after final fix (not re-audited). Inspect .ai/review-${lastAuditEntry.round}.md and .ai/fix-${lastAuditEntry.round}-response.md.`,
      );
      err.needsHuman = true;
      err.retryable = false;
      throw err;
    }

    if ((await runStage7Live(stageCtx))?.restart) continue stageLoop;
    if ((await runPromoteAndSyncPrd(stageCtx))?.restart) continue stageLoop;
    const finalizeOut = await runFinalize(stageCtx);
    if (finalizeOut?.restart) continue stageLoop;
    return finalizeOut.result;
    }
  } catch (err) {
    const safeErrMessage = redactWithCurrentSecrets(err?.message || 'Unknown error');
    if (err && typeof err === 'object' && err.message !== safeErrMessage) {
      try {
        err.message = safeErrMessage;
      } catch {
        // ignore read-only error message
      }
    }
    state.status = err.needsHuman ? 'needs_human' : err.circuitBroken ? 'circuit_broken' : 'failed';
    state.error = {
      step: state.currentStep,
      message: safeErrMessage,
      at: new Date().toISOString(),
    };
    state.errorHistory = Array.isArray(state.errorHistory) ? state.errorHistory : [];
    state.errorHistory.push({
      status: state.status,
      step: state.currentStep,
      message: safeErrMessage,
      at: state.error.at,
    });
    if (state.errorHistory.length > 20) state.errorHistory = state.errorHistory.slice(-20);
    const stage7Human =
      err.needsHuman &&
      state.liveVerifyNeedsHuman &&
      typeof state.liveVerifyNeedsHuman === 'object' &&
      (err.stage7Human || state.liveVerifyNeedsHuman.kind);
    const prdGateHuman = Boolean(
      err.needsHuman &&
        (err.prdGateHuman ||
          (state.prdGateNeedsHuman &&
            typeof state.prdGateNeedsHuman === 'object' &&
            state.currentStep === 'prd_gate')),
    );
    const inputGateHuman = Boolean(
      err.needsHuman &&
        (err.inputGateHuman ||
          (state.inputGateNeedsHuman && typeof state.inputGateNeedsHuman === 'object')),
    );
    if (stage7Human) {
      state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
    }
    if (activeOrcaHookTarget) {
      state.orcaAttentionTarget = activeOrcaHookTarget;
    }
    saveState(cwd, state);

    const icon = err.needsHuman ? '🙋' : err.circuitBroken ? '⛔' : '❌';
    const label = err.needsHuman ? '🙋 等待人工确认' : err.circuitBroken ? '⛔ 校验熔断' : '❌ 流程中断';
    if (stage7Human) {
      let info = normalizeStage7HumanRecord(state.liveVerifyNeedsHuman);
      let question = ensureResumeHint(info.comment);
      if (!err.stage7AlreadyNotified) {
        const notified = await notifyStage7HumanOnce(info);
        info = notified.info;
        question = notified.question;
      }
      scheduleOrcaStatusRepost({
        state: 'needs_input',
        header: 'Super-Orch',
        question,
        delayMs: 1500,
        expectedStatus: state.status,
        expectedErrorAt: state.error?.at || null,
      });
    } else if (prdGateHuman) {
      const gate = state.prdGateNeedsHuman || {};
      const gateReason =
        gate.reason ||
        '请审阅或修改 .ai/prd.md，确认后运行 super-orch --resume 继续生成工程计划并实施。';
      const gateComment = `🙋 [请确认产品文档] ${gateReason}`;
      if (!err.prdGateAlreadyNotified) {
        syncOrcaBadge({
          icon: '🙋',
          tag: '请确认产品文档',
          comment: gateComment,
          workspaceStatus: 'in-progress',
          unread: true,
        });
        if (typeof orca.openFile === 'function') {
          try {
            orca.openFile('.ai/prd.md', { focus: false });
          } catch {
            // ignore Orca open failures
          }
        }
        try {
          if (typeof logger.bell === 'function') logger.bell();
        } catch {
          // ignore bell failures
        }
      }
      const prdReportResult = await reportOrcaAgentStatus({
        state: 'needs_input',
        header: 'Super-Orch',
        question: ensureResumeHint(gateComment),
      });
      if ((!prdReportResult || prdReportResult.ok !== true) && !err.prdGateAlreadyNotified) {
        try {
          if (typeof logger.bell === 'function') logger.bell();
        } catch {
          // ignore bell failures
        }
      }
      scheduleOrcaStatusRepost({
        state: 'needs_input',
        header: 'Super-Orch',
        question: ensureResumeHint(gateComment),
        delayMs: 1500,
        expectedStatus: state.status,
        expectedErrorAt: state.error?.at || null,
      });
      logger.err(gateComment);
      logger.info(
        'Product documentation gate needs human confirmation: review or edit `.ai/prd.md`, then run `super-orch --resume` to generate the engineering plan and continue.',
      );
    } else if (inputGateHuman) {
      const gate = state.inputGateNeedsHuman || {};
      const missingParts = [];
      if (Array.isArray(gate.missingEnvKeys) && gate.missingEnvKeys.length > 0) {
        missingParts.push(`env keys: ${gate.missingEnvKeys.join(', ')}`);
      }
      if (Array.isArray(gate.missingManualTasks) && gate.missingManualTasks.length > 0) {
        const ackKeys = Array.isArray(gate.missingManualAckKeys) ? gate.missingManualAckKeys : [];
        missingParts.push(
          `manual ACK tasks: ${gate.missingManualTasks
            .map((id, idx) => `${id}${ackKeys[idx] ? ` (${ackKeys[idx]}=1)` : ''}`)
            .join(', ')}`,
        );
      }
      if (gate.missingEnvProbe) {
        missingParts.push(
          `environment probe: ${gate.missingEnvProbe.blockedReason || gate.missingEnvProbe.reason || 'blocked'}`,
        );
      }
      if (Array.isArray(gate.missingCoverageNotes) && gate.missingCoverageNotes.length > 0) {
        missingParts.push(`plan readiness: ${gate.missingCoverageNotes.join('; ')}`);
      }
      const gateFiles = [
        gate.inputsFile ? `inputsFile=${gate.inputsFile}` : '.ai/live-inputs.local.env',
        gate.casesFile ? `casesFile=${gate.casesFile}` : null,
      ]
        .filter(Boolean)
        .join(', ');
      const gateDetail = `${missingParts.join('; ') || 'required input missing'} · ${gateFiles}`;
      const gateComment = redactWithCurrentSecrets(
        `🙋 [等待输入] ${gateDetail} · 填写/处理后运行 super-orch --resume`,
      );
      syncOrcaBadge({
        icon: '🙋',
        tag: '等待输入',
        comment: gateComment,
        workspaceStatus: 'in-progress',
        unread: true,
      });
      const gateReportResult = await reportOrcaAgentStatus({
        state: 'needs_input',
        header: 'Super-Orch',
        question: ensureResumeHint(gateComment),
      });
      ringOrcaBellFallback(gateReportResult);
      scheduleOrcaStatusRepost({
        state: 'needs_input',
        header: 'Super-Orch',
        question: ensureResumeHint(gateComment),
        delayMs: 1500,
        expectedStatus: state.status,
        expectedErrorAt: state.error?.at || null,
      });
      logger.err(gateComment);
      logger.info(
        `Pre-implement input gate needs human input: fill ${gate.inputsFile || '.ai/live-inputs.local.env'} (keys: ${(gate.missingEnvKeys || []).join(', ') || 'none'}; manual tasks: ${(gate.missingManualTasks || []).join(', ') || 'none'}) and run \`super-orch --resume\`. Secret values are never logged.`,
      );
    } else {
      syncOrcaBadge({
        icon,
        comment: `${label} (${state.currentStep || 'init'}) · 运行 super-orch --resume 续跑`,
        workspaceStatus: 'in-progress',
        unread: true,
      });
      const attentionLabel = err.needsHuman ? '等待人工确认' : err.circuitBroken ? '校验熔断' : '流程中断';
      const question = ensureResumeHint(
        `${attentionLabel}（${state.currentStep || 'init'}）：${safeErrMessage}`,
      );
      const reportResult = await reportOrcaAgentStatus({
        state: 'needs_input',
        header: 'Super-Orch',
        question,
      });
      ringOrcaBellFallback(reportResult);
      scheduleOrcaStatusRepost({
        state: 'needs_input',
        header: 'Super-Orch',
        question,
        delayMs: 1500,
        expectedStatus: state.status,
        expectedErrorAt: state.error?.at || null,
      });
      logger.err(`${label} at step "${state.currentStep}": ${safeErrMessage}`);
      logger.info(
        err.needsHuman
          ? 'Resolve the requested human input (see .ai/plan.md / .ai/review-*.md) and run `super-orch --resume` to continue.'
          : 'Fix the issue and run `super-orch --resume` to continue from this checkpoint.',
      );
    }
    try {
      const partialStatsBlock = renderStatsTables(computeRunStats(state), {
        title: 'Super-Orch 执行统计（未完成）',
      });
      if (partialStatsBlock) {
        if (typeof logger.block === 'function') logger.block(`\n${partialStatsBlock}`);
        else logger.info(partialStatsBlock);
      }
    } catch {
      // stats rendering must never mask the original failure
    }
    if (stage7Human) {
      try {
        releaseRunLock(cwd);
      } catch {
        // ignore lock release failure
      }
    }
    throw err;
  }
}

