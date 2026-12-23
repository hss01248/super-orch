import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeRelPath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import {
  DEFAULT_PRD_FILE,
  inspectPrdDocument,
  shouldTriggerPrdGate,
  snapshotInitialPrdIfMissing,
} from '../../prd.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';

export async function runStage0Prd(ctx) {
  const {
    agy,
    callAgy,
    config,
    cwd,
    drainBtwQueue,
    ensureReviewMetrics,
    getLocalLiveExcludes,
    git,
    isDone,
    logger,
    mode,
    orca,
    prdFileExists,
    prdInitialPath,
    prdPath,
    resume,
    resumedPrdGate,
    setProgress,
    stageTag,
    state,
    syncOrcaBadge,
    task,
  } = ctx;

    // Stage 0: Product Documentation (PRD) generation, entry & confirmation gate
    // =========================================================================
    const effectiveMode = state.mode || mode;
    const prdFeatureEnabled = config?.prd !== false;
    if (!prdFeatureEnabled) state.prdEnabled = false;
    const pauseForPrdGate = ({ reason, mode: gateMode } = {}) => {
      const gateReason =
        reason ||
        '请审阅或修改 .super-orch/runtime/prd.md，确认后运行 super-orch --resume 继续生成工程计划并实施。';
      state.status = 'needs_human';
      state.currentStep = 'prd_gate';
      state.prdGateNeedsHuman = {
        prdFile: getRuntimeRelPath(cwd, 'prd.md'),
        mode: gateMode || effectiveMode,
        reason: gateReason,
      };
      state.prdGateApproved = false;
      state.steps.prd_gate = {
        updatedAt: new Date().toISOString(),
        status: 'needs_human',
        prdFile: getRuntimeRelPath(cwd, 'prd.md'),
      };
      saveState(cwd, state);
      const gateComment = `🙋 [请确认产品文档] ${gateReason}`;
      syncOrcaBadge({
        icon: '🙋',
        tag: '请确认产品文档',
        comment: gateComment,
        workspaceStatus: 'in-progress',
        unread: true,
      });
      if (typeof orca.openFile === 'function') {
        try {
          orca.openFile(getRuntimeRelPath(cwd, 'prd.md'), { focus: false });
        } catch {
          // ignore Orca open failures
        }
      }
      try {
        if (typeof logger.bell === 'function') logger.bell();
      } catch {
        // ignore bell failures
      }
      const err = new Error(
        'Product documentation confirmation required: review or update .super-orch/runtime/prd.md, then run `super-orch --resume` to continue.',
      );
      err.needsHuman = true;
      err.retryable = false;
      err.prdGateHuman = true;
      err.prdGateAlreadyNotified = true;
      throw err;
    };

    const entryBtw = await drainBtwQueue({ justFinishedStep: null, nextPlannedStep: 'prd' });
    if (entryBtw.restart) return { restart: true };

    if (effectiveMode === 'task') {
      if (!isDone('prd')) {
        if (prdFeatureEnabled) {
          setProgress('prd', `${stageTag(1)} Neo 生成产品需求文档 (.super-orch/runtime/prd.md)`);
          const prePrdTaskSnapshot = snapshotProtectedAiFiles(cwd, ['task.md', 'plan.md']);
          const beforePrdText = prdFileExists() ? fs.readFileSync(prdPath, 'utf8') : null;
          const beforePrdFingerprint =
            typeof git.getWorkingTreeFingerprint === 'function'
              ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
              : null;
          const prdRes = await callAgy({
            stageLabel: 'prd',
            logicalStep: 'prd',
            prompt: PROMPTS.neoInitialPrd(),
          });
          const afterPrdFingerprint =
            typeof git.getWorkingTreeFingerprint === 'function'
              ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
              : null;
          const restoredTask = restoreProtectedAiFiles(cwd, prePrdTaskSnapshot, {
            logger,
            stageLabel: 'prd',
          });
          if (restoredTask.length > 0) {
            ensureReviewMetrics().protectedAiRestoredCount += restoredTask.length;
          }
          if (beforePrdFingerprint && afterPrdFingerprint && beforePrdFingerprint !== afterPrdFingerprint) {
            ensureReviewMetrics().sourceGuardTriggered += 1;
            try {
              if (beforePrdText !== null) {
                fs.mkdirSync(path.dirname(prdPath), { recursive: true });
                fs.writeFileSync(prdPath, beforePrdText, 'utf8');
              } else if (fs.existsSync(prdPath)) {
                fs.unlinkSync(prdPath);
              }
            } catch {
              // best-effort PRD restore
            }
            saveState(cwd, state);
            throw createTypedError(
              'Neo modified repository files outside .super-orch/runtime/ during PRD generation; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
              { kind: 'non_retryable', retryable: false },
            );
          }
          if (!prdFileExists()) {
            throw new Error('Neo finished PRD step but did not create .super-orch/runtime/prd.md');
          }
          const generatedPrdText = fs.readFileSync(prdPath, 'utf8');
          const generatedPrdInfo = inspectPrdDocument(generatedPrdText);
          fs.copyFileSync(prdPath, prdInitialPath);
          state.prdEnabled = generatedPrdInfo.enabled;
          recordStepResult(state, 'prd', {
            runner: 'agy',
            durationSec: prdRes.durationSec,
            usage: prdRes.usage,
            conversationId: prdRes.conversationId,
            enabled: generatedPrdInfo.enabled,
            ready: generatedPrdInfo.ready,
          });
          saveState(cwd, state);
          logger.ok(
            `[prd] Generated ${getRuntimeRelPath(cwd, 'prd.md')} (enabled=${generatedPrdInfo.enabled}, ready=${generatedPrdInfo.ready}).`,
          );
        } else {
          state.prdEnabled = false;
          recordStepResult(state, 'prd', { skipped: true, reason: 'config_disabled' });
          saveState(cwd, state);
        }
      } else if (prdFeatureEnabled && prdFileExists()) {
        const refreshedInfo = inspectPrdDocument(fs.readFileSync(prdPath, 'utf8'));
        state.prdEnabled = refreshedInfo.enabled;
        if (state.prdEnabled) snapshotInitialPrdIfMissing(cwd);
      } else if (!prdFeatureEnabled) {
        state.prdEnabled = false;
      }
      if (!isDone('prd_gate')) {
        if (
          shouldTriggerPrdGate({
            config,
            mode: 'task',
            prdEnabled: state.prdEnabled,
            prdGateApproved: state.prdGateApproved,
          })
        ) {
          pauseForPrdGate({ mode: 'task' });
        }
        recordStepResult(
          state,
          'prd_gate',
          state.prdGateApproved
            ? { approved: true }
            : { skipped: true, reason: config?.prdGate === 'never' ? 'policy_never' : 'policy_auto' },
        );
        saveState(cwd, state);
      }
    } else if (effectiveMode === 'from-prd') {
      if (!isDone('prd')) {
        if (!prdFeatureEnabled) {
          state.prdEnabled = false;
        } else if (prdFileExists() && !resume) {
          const stagedInfo = inspectPrdDocument(fs.readFileSync(prdPath, 'utf8'));
          state.prdEnabled = stagedInfo.enabled;
        }
        recordStepResult(state, 'prd', {
          source: state.prdSourcePath,
          insidePrdDir: Boolean(state.prdSourceInsidePrdDir),
          enabled: state.prdEnabled,
        });
        saveState(cwd, state);
      }
      if (!isDone('prd_gate')) {
        if (
          shouldTriggerPrdGate({
            config,
            mode: 'from-prd',
            prdEnabled: state.prdEnabled,
            prdGateApproved: state.prdGateApproved,
          })
        ) {
          pauseForPrdGate({ mode: 'from-prd' });
        }
        recordStepResult(
          state,
          'prd_gate',
          state.prdGateApproved
            ? { approved: true }
            : { skipped: true, reason: config?.prdGate === 'never' ? 'policy_never' : 'policy_auto_from_prd' },
        );
        saveState(cwd, state);
      }
    } else {
      if (!prdFeatureEnabled) {
        state.prdEnabled = false;
      } else if ((!resume || resumedPrdGate || !state.prdEnabled) && prdFileExists()) {
        const detectedInfo = inspectPrdDocument(fs.readFileSync(prdPath, 'utf8'));
        state.prdEnabled = detectedInfo.enabled;
        if (state.prdEnabled) {
          snapshotInitialPrdIfMissing(cwd);
          logger.info(`[prd] Detected product documentation ${getRuntimeRelPath(cwd, 'prd.md')} (ready=${detectedInfo.ready}).`);
        }
        saveState(cwd, state);
      }
      if (!isDone('prd_gate')) {
        if (
          shouldTriggerPrdGate({
            config,
            mode: 'from-plan',
            prdEnabled: state.prdEnabled,
            prdGateApproved: state.prdGateApproved,
          })
        ) {
          pauseForPrdGate({ mode: 'from-plan' });
        }
        recordStepResult(
          state,
          'prd_gate',
          state.prdGateApproved
            ? { approved: true }
            : { skipped: true, reason: config?.prdGate === 'never' ? 'policy_never' : 'policy_auto_from_plan' },
        );
        saveState(cwd, state);
      }
    }

    const prdBtw = await drainBtwQueue({
      justFinishedStep: isDone('prd_gate') ? 'prd_gate' : isDone('prd') ? 'prd' : null,
      nextPlannedStep: 'plan',
    });
    if (prdBtw.restart) return { restart: true };


  return { restart: false };
}
