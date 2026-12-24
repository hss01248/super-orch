import fs from 'node:fs';
import path from 'node:path';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  AUDIT_VERDICT_SCHEMA,
  PROMPTS,
} from '../../prompts.mjs';
import {
  getRuntimeRelPath,
} from '../../paths.mjs';
import {
  collectReferencedAccountIds,
  initLiveTestsScaffold,
  loadLayeredLiveInputSources,
  loadLiveAssetsContext,
  mergeRequiredHumanInputsWithAccounts,
  resolveMainWorktreeRoot,
} from '../../live-assets.mjs';
import {
  evaluateLiveInputReadiness,
  formatLiveVerifyPreflightNotes,
  generateLiveInputsTemplate,
  getLiveInputsFilePath,
  isLiveVerifyPlanReady,
  parseRequiredHumanInputs,
  probeLiveVerifyEnvironment,
  resolveLiveCasesFile,
  surfaceListFromExemptions,
} from '../../live-verify.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  PROTECTED_CODER_AI_FILES,
  restoreCasesFileSnapshot,
  restoreProtectedAiFiles,
  reviewRequestsCasesUpdate,
  snapshotProtectedAiFiles,
  validateUpdatedCasesFile,
} from '../../pipeline/guards.mjs';
import {
  buildPreAuditContext,
  checkFixResponseCoverage,
  parseAuditVerdict,
  reconcileAuditReviewFile,
} from '../../pipeline/audit-utils.mjs';
import { resolveLiveVerifyDecision } from '../../pipeline/live-decision.mjs';


export async function runInputGate(ctx) {
  const {
    agy,
    callAgy,
    config,
    cwd,
    deps,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getDiffExcludes,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getLiveReadinessBreakdown,
    getLocalLiveExcludes,
    getPlanText,
    getProtectedRollbackExcludes,
    getVerifyInfo,
    git,
    inspectPlan,
    isDone,
    liveTestsDirRel,
    logger,
    opencode,
    orca,
    recordAuditRoundSummary,
    refreshLiveVerifyState,
    resume,
    runCoderStageWithVerifyAndReplan,
    setProgress,
    state,
    stageTag,
  } = ctx;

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
      const liveDecision = resolveLiveVerifyDecision(config, gateInfo);
      state.liveVerifyDecision = liveDecision;
      if (liveDecision.configEnabled && liveDecision.planEnabled) {
        refreshLiveVerifyState(gateInfo);
        const gateCasesFile = gateInfo.casesFile || resolveLiveCasesFile(cwd, {
          config,
          planCasesFile: gateInfo.hasTestCasesFileField ? gateInfo.testCasesFileRaw : null,
          planUsesNewFormat: gateInfo.usesNewFormat,
        });
        const gateCasesRel = gateInfo.casesFileRelPath || gateCasesFile?.relPath || null;
        const gateCasesExists = Boolean(gateInfo.casesFileExists && gateInfo.casesFileAbsPath);
        const gateMainRepoRoot = resolveMainWorktreeRoot(cwd);
        const liveAutoInitMode = String(config?.liveAutoInit ?? 'on-live').trim().toLowerCase();
        const gateLiveTestsAbs = path.resolve(cwd, liveTestsDirRel);
        if (liveAutoInitMode === 'on-live' && !fs.existsSync(gateLiveTestsAbs)) {
          try {
            const scaffolded = initLiveTestsScaffold(cwd, { liveTestsDir: liveTestsDirRel });
            state.liveAutoInitSummary = {
              at: new Date().toISOString(),
              trigger: 'on-live',
              liveTestsDir: scaffolded.liveTestsDir,
              createdCount: scaffolded.createdCount,
              skippedCount: scaffolded.skippedCount,
              created: scaffolded.created,
            };
            saveState(cwd, state);
            logger.ok(
              `[input_gate] Auto-initialized project live-tests scaffold at ${scaffolded.liveTestsDir}/ (created=${scaffolded.createdCount}; local/ is git-excluded, assets are ready to review & commit).`,
            );
          } catch (scaffoldErr) {
            logger.warn(
              `[input_gate] Failed to auto-initialize live-tests scaffold at ${liveTestsDirRel}: ${scaffoldErr?.message || scaffoldErr}`,
            );
          }
        }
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
        const gateInputsRel = getRuntimeRelPath(cwd, 'live-inputs.local.env');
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
          reason: liveDecision.reason,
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
    if (inputGateBtw.restart) return { restart: true };

    // =========================================================================

  return { restart: false };
}
