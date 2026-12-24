import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LIVE_CASES_FILE,
  DEFAULT_LIVE_TESTS_DIR,
  getRuntimePath,
  getRuntimeRelPath,
  isInsideRuntimeDir,
} from './paths.mjs';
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
  getDeployPlanProtectionEntries,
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
import {
  DEPLOY_SECTION_MARKER,
  inspectDeployPlan,
  inspectDeployPlanIndex,
  runDeployEngine,
  runDeployRollback,
  upsertDeployReportSection,
} from './deploy.mjs';
import { initializePipelineState } from './pipeline/runtime/state-init.mjs';
import { createOrcaSyncHelpers } from './pipeline/runtime/orca-sync.mjs';
import { createRunnerBridge } from './pipeline/runtime/runners-bridge.mjs';
import { createReplanCoderHelpers } from './pipeline/runtime/replan-coder.mjs';
import { createAuditFixHelpers } from './pipeline/stages/audit-fix-helpers.mjs';
import { runInputGate } from './pipeline/stages/stage2b-input-gate.mjs';
import { runStages3To6 } from './pipeline/stages/stage3-6-code.mjs';
import {
  isIntrospectDisabled,
  prepareLayer2SnapshotIfTriggered,
  runLayer1Introspection,
} from './introspect/terminal.mjs';
import { renderIntrospectDigest } from './introspect/analyze.mjs';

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
  getDeployPlanProtectionEntries,
  inspectDeployPlan,
  inspectDeployPlanIndex,
  runDeployEngine,
  runDeployRollback,
  upsertDeployReportSection,
  DEPLOY_SECTION_MARKER,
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
  ensureAiDir(cwd, { liveTestsDir: config?.liveTestsDir || DEFAULT_LIVE_TESTS_DIR });

  const planPath = getRuntimePath(cwd, 'plan.md');
  const taskPath = getRuntimePath(cwd, 'task.md');
  const prdPath = getRuntimePath(cwd, 'prd.md');
  const prdInitialPath = getRuntimePath(cwd, 'prd-initial.md');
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
  let cachedPlanKey = null;
  let cachedPlanInfo = null;
  const liveTestsDirRel = config?.liveTestsDir || DEFAULT_LIVE_TESTS_DIR;
  const hasLiveTestsDir = () => {
    try {
      return fs.existsSync(path.resolve(cwd, liveTestsDirRel));
    } catch {
      return false;
    }
  };
  const safeStatSig = (targetPath) => {
    try {
      const st = fs.statSync(targetPath);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return 'missing';
    }
  };
  const inspectPlan = (planText, extra = {}) => {
    const text = planText ?? '';
    const hasExtra = extra && Object.keys(extra).length > 0;
    if (hasExtra) {
      return inspectLiveVerificationPlan(text, { cwd, config, ...extra });
    }
    const casesHintMatch = text.match(/\*{0,2}Test\s+Cases\s+File\*{0,2}\s*[:：]\s*`?([^\r\n`]+)`?/i);
    const casesHint = casesHintMatch ? casesHintMatch[1].trim() : config?.liveCasesFile || DEFAULT_LIVE_CASES_FILE;
    const casesAbs = path.isAbsolute(casesHint) ? casesHint : path.resolve(cwd, casesHint);
    const liveRoot = path.resolve(cwd, liveTestsDirRel);
    const suitesBranchesDir = path.join(liveRoot, 'suites', 'branches');
    const suitesRegressionsDir = path.join(liveRoot, 'suites', 'regressions');
    const key = [
      text.length,
      text,
      safeStatSig(casesAbs),
      safeStatSig(liveRoot),
      safeStatSig(path.join(liveRoot, 'config.json')),
      safeStatSig(path.join(liveRoot, 'accounts.json')),
      safeStatSig(path.join(liveRoot, 'fixtures', 'manifest.json')),
      safeStatSig(path.join(liveRoot, 'suites', 'smoke.md')),
      safeStatSig(path.join(liveRoot, 'suites', 'core-flows.md')),
      safeStatSig(suitesBranchesDir),
      safeStatSig(suitesRegressionsDir),
    ].join('\0');
    if (cachedPlanKey === key && cachedPlanInfo) {
      return cachedPlanInfo;
    }
    const info = inspectLiveVerificationPlan(text, { cwd, config });
    cachedPlanKey = key;
    cachedPlanInfo = info;
    return info;
  };
  const getPromptFlags = () => ({
    liveVerifyEnabled: liveVerifyPlanEnabled(),
    hasLiveTestsDir: hasLiveTestsDir(),
  });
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
  const getLocalLiveExcludes = () => [`${liveTestsDirRel}/local`];
  const getCasesExtraExcludes = (planText = getPlanText()) => {
    const extra = [];
    const localRel = `${liveTestsDirRel}/local`;
    extra.push(localRel);
    const info = inspectPlan(planText);
    const rel = info.casesFileRelPath || info.casesFile?.relPath;
    if (rel && !isInsideRuntimeDir(rel) && !extra.includes(rel)) extra.push(rel);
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
    const blockerPath = getRuntimePath(cwd, 'blocker.md');
    if (!fs.existsSync(blockerPath)) return false;
    try {
      fs.unlinkSync(blockerPath);
      return true;
    } catch {
      return false;
    }
  };

  let state = null;
  let resumedPrdGate = false;
  let completedBtwWakeupPending = false;
  let activeOrcaHookTarget = null;
  const stageCtx = {
    cwd, config, mode, task, prdSourcePath, resume, force, deps, sleep,
    agy, opencode, orca, git, verify, logger,
    planPath, taskPath, prdPath, prdInitialPath, prdFileExists, isPrdFileReady,
    getPlanText, collectRedactionValues, ensureRedactionValuesInitialized,
    inspectPlan, getLiveCasesResolution, liveTestsDirRel,
    getLocalLiveExcludes, getCasesExtraExcludes, getProtectedRollbackExcludes,
    getDiffExcludes, getLiveCasesProtectionEntries, getLiveAssetsProtectionEntries,
    getLiveTestsReportProtectionEntries, liveVerifyPlanEnabled, hasLiveTestsDir, getPromptFlags, stageTag,
    clearStaleLiveVerifyBlocker,
    getCurrentRedactionValues: () => currentRedactionValues,
    get state() { return state; },
    set state(v) { state = v; },
    get currentRedactionValues() { return currentRedactionValues; },
    set currentRedactionValues(v) { currentRedactionValues = v; },
    get resumedPrdGate() { return resumedPrdGate; },
    set resumedPrdGate(v) { resumedPrdGate = v; },
    get completedBtwWakeupPending() { return completedBtwWakeupPending; },
    set completedBtwWakeupPending(v) { completedBtwWakeupPending = v; },
    get activeOrcaHookTarget() { return activeOrcaHookTarget; },
    set activeOrcaHookTarget(v) { activeOrcaHookTarget = v; },
  };
  initializePipelineState(stageCtx);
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

  Object.assign(stageCtx, {
    refreshLiveVerifyState,
    getLiveReadinessBreakdown,
    redactWithCurrentSecrets,
    getStage7LiveEnvContext,
  });
  const orcaHelpers = createOrcaSyncHelpers(stageCtx);
  const {
    orcaAgentHooksEnabled,
    reportOrcaAgentStatus,
    queueOrcaWorking,
    ringOrcaBellFallback,
    scheduleOrcaStatusRepost,
    syncOrcaBadge,
    stage7ReportPath,
    normalizeStage7HumanRecord,
    ensureResumeHint,
    notifyLiveVerifyHuman,
    notifyStage7HumanOnce,
    pauseLiveVerifyHuman,
  } = orcaHelpers;
  Object.assign(stageCtx, orcaHelpers);
  const runnerHelpers = createRunnerBridge(stageCtx);
  const {
    isDone,
    setProgress,
    recordCall,
    drainBtwQueue,
    callAgy,
    ensureReviewMetrics,
    callOpencode,
    getVerifyInfo,
  } = runnerHelpers;
  Object.assign(stageCtx, runnerHelpers);
  const replanHelpers = createReplanCoderHelpers(stageCtx);
  Object.assign(stageCtx, replanHelpers);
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
    Object.assign(stageCtx, { maxAuditRounds, recordAuditRoundSummary });
    const auditFixHelpers = createAuditFixHelpers(stageCtx);
    Object.assign(stageCtx, auditFixHelpers);
    if ((await runInputGate(stageCtx))?.restart) continue stageLoop;
    if ((await runStages3To6(stageCtx))?.restart) continue stageLoop;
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
    state.deployGateApproved = false;
    state.deployGateApprovalFingerprint = null;
    state.status = err.needsHuman ? 'needs_human' : err.circuitBroken ? 'circuit_broken' : 'failed';
    state.error = {
      step: state.currentStep,
      message: safeErrMessage,
      at: new Date().toISOString(),
    };
    if (err.needsHuman) {
      state.pausedAt = state.error.at;
    } else if (state.status === 'circuit_broken' || state.status === 'failed') {
      state.finishedAt = state.error.at;
    }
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
    const deployHuman = Boolean(
      err.needsHuman &&
        (err.deployHuman ||
          (state.deployNeedsHuman && typeof state.deployNeedsHuman === 'object')),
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
      const prdRel = getRuntimeRelPath(cwd, 'prd.md');
      const gateReason =
        gate.reason ||
        `请审阅或修改 ${prdRel}，确认后运行 super-orch --resume 继续生成工程计划并实施。`;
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
            orca.openFile(prdRel, { focus: false });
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
        `Product documentation gate needs human confirmation: review or edit \`${prdRel}\`, then run \`super-orch --resume\` to generate the engineering plan and continue.`,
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
        gate.inputsFile ? `inputsFile=${gate.inputsFile}` : getRuntimeRelPath(cwd, 'live-inputs.local.env'),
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
        `Pre-implement input gate needs human input: fill ${gate.inputsFile || getRuntimeRelPath(cwd, 'live-inputs.local.env')} (keys: ${(gate.missingEnvKeys || []).join(', ') || 'none'}; manual tasks: ${(gate.missingManualTasks || []).join(', ') || 'none'}) and run \`super-orch --resume\`. Secret values are never logged.`,
      );
    } else if (deployHuman) {
      const deployPause = state.deployNeedsHuman || {};
      const deployKind = deployPause.kind || 'deploy_pending';
      const deployErrors = Array.isArray(deployPause.errors)
        ? deployPause.errors.filter(Boolean).slice(0, 2).join('; ')
        : '';
      let deployComment;
      if (deployKind === 'deploy_plan_blocked') {
        deployComment = `🙋 [部署计划阻断] ${deployErrors || 'deploy-plan.md / plan.md ## Deploy Plan 未就绪'} · 修复后运行 super-orch --resume（或使用 --no-deploy 跳过部署）`;
      } else if (deployKind === 'deploy_gate') {
        const gateTarget = deployPause.target || 'unspecified';
        const gateBranch = deployPause.branch || 'n/a';
        const gateCommit = deployPause.commit ? String(deployPause.commit).slice(0, 12) : 'n/a';
        const gateRisk = deployPause.riskLevel || 'low';
        deployComment = `🙋 [部署门控] 目标=${gateTarget} · 分支=${gateBranch} · commit=${gateCommit} · 风险=${gateRisk} · 预览=${deployPause.previewPath || getRuntimeRelPath(cwd, 'deploy-preview.md')}；请审阅确认后运行 super-orch --resume 单次放行本次部署`;
      } else if (deployKind === 'deploy_dirty_tree') {
        deployComment = `🙋 [等待提交] 工作区存在未提交改动；请 git commit 或清理工作区后运行 super-orch --resume（部署会重新解析当前 HEAD 作为 deployCommit）`;
      } else if (deployKind === 'deploy_env_blocked') {
        const missingKeys = Array.isArray(deployPause.missingEnvKeys) && deployPause.missingEnvKeys.length > 0
          ? deployPause.missingEnvKeys.join(', ')
          : 'required deploy env keys';
        deployComment = `🙋 [缺少部署环境变量] 缺失键: ${missingKeys}（仅键名）· 填写 .super-orch/runtime/live-inputs.local.env 或本地 profile 后运行 super-orch --resume`;
      } else if (deployKind === 'deploy_branch_mismatch') {
        deployComment = `🙋 [部署分支不匹配] ${deployErrors || '当前分支不满足 BranchConstraint'} · 切换到允许分支后运行 super-orch --resume`;
      } else if (deployKind === 'deploy_failed') {
        const failedPart = `${deployPause.failedStage || 'deploy'}${deployPause.failedCommand ? ` (${String(deployPause.failedCommand).split(/\r?\n/)[0]})` : ''}`;
        deployComment = `🙋 [部署失败待处理] ${failedPart} 失败${deployErrors ? `：${deployErrors}` : ''} · 未自动改代码/重试/回滚；查看 deploy-report.md 修复后可运行 super-orch --resume 重试，或运行 super-orch --rollback 显式回滚`;
      } else {
        deployComment = `🙋 [部署待处理] ${deployErrors || safeErrMessage} · 处理后运行 super-orch --resume`;
      }
      deployComment = redactWithCurrentSecrets(deployComment);
      syncOrcaBadge({
        icon: '🙋',
        tag: '部署待处理',
        comment: deployComment,
        workspaceStatus: 'in-progress',
        unread: true,
      });
      if (deployKind === 'deploy_gate' && typeof orca.openFile === 'function') {
        try {
          orca.openFile(getRuntimeRelPath(cwd, 'deploy-preview.md'), { focus: false });
        } catch {
          // ignore Orca open failures
        }
      }
      const deployReportResult = await reportOrcaAgentStatus({
        state: 'needs_input',
        header: 'Super-Orch',
        question: ensureResumeHint(deployComment),
      });
      void deployReportResult;
      try {
        if (typeof logger.bell === 'function') logger.bell();
      } catch {
        // ignore bell failure
      }
      scheduleOrcaStatusRepost({
        state: 'needs_input',
        header: 'Super-Orch',
        question: ensureResumeHint(deployComment),
        delayMs: 1500,
        expectedStatus: state.status,
        expectedErrorAt: state.error?.at || null,
      });
      logger.err(deployComment);
      if (deployKind === 'deploy_failed') {
        logger.info(
          `Deploy paused after failure (no auto-fix/retry/rollback). Inspect ${getRuntimeRelPath(cwd, 'deploy-report.md')}; fix then run \`super-orch --resume\`, or run \`super-orch --rollback\` for an explicit rollback.`,
        );
      } else {
        logger.info(
          `Deploy paused (${deployKind}) at step "${state.currentStep}". ${deployPause.hint || 'Resolve the deploy prerequisite and run `super-orch --resume`.'}`,
        );
      }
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
          ? `Resolve the requested human input (see ${getRuntimeRelPath(cwd, 'plan.md')} / ${getRuntimeRelPath(cwd, 'review-*.md')}) and run \`super-orch --resume\` to continue.`
          : 'Fix the issue and run `super-orch --resume` to continue from this checkpoint.',
      );
    }
    let introspectionDigest = null;
    if (
      (state.status === 'circuit_broken' || state.status === 'failed') &&
      !isIntrospectDisabled(config, state)
    ) {
      try {
        ensureRedactionValuesInitialized();
        const layer1 = runLayer1Introspection({
          cwd,
          state,
          config,
          redactValues: currentRedactionValues,
        });
        if (!layer1.introspectWrite?.ok) {
          try {
            logger.warn(`[introspect] Failed to write introspect.json: ${layer1.introspectWrite?.error || 'unknown error'}`);
          } catch {
            // ignore logging failure
          }
        }
        saveState(cwd, state);
        let snapshot = null;
        try {
          snapshot = prepareLayer2SnapshotIfTriggered({
            cwd,
            state,
            analysis: layer1.analysis,
            config,
            redactValues: currentRedactionValues,
          });
        } catch (snapshotErr) {
          try {
            logger.warn(`[introspect] Failed to stage Layer 2 snapshot (non-fatal): ${snapshotErr.message}`);
          } catch {
            // ignore logging failure
          }
        }
        if (snapshot) {
          err.introspectJobDir = snapshot.jobDir;
          err.introspectSync = Boolean(config.introspectSync);
        }
        introspectionDigest = renderIntrospectDigest(layer1.analysis, {
          jobId: snapshot?.jobId || null,
          mode: config.introspect,
        });
      } catch (introspectErr) {
        try {
          logger.warn(`[introspect] Failure-path introspection failed (non-fatal): ${introspectErr.message}`);
        } catch {
          // ignore logging failure
        }
      }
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
    if (introspectionDigest) {
      try {
        if (typeof logger.block === 'function') logger.block(`\n${introspectionDigest}`);
        else logger.info(introspectionDigest);
      } catch {
        // digest rendering must never mask the original failure
      }
    }
    if (stage7Human || deployHuman) {
      try {
        releaseRunLock(cwd);
      } catch {
        // ignore lock release failure
      }
    }
    throw err;
  }
}


