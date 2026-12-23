import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import {
  loadLayeredLiveInputSources,
  loadLiveAssetsContext,
  promoteLiveAssets,
  resolveLiveAssetRoots,
  resolveMainWorktreeRoot,
} from '../../live-assets.mjs';
import {
  detectSecretWarnings,
} from '../../live-verify.mjs';
import {
  deriveTaskSlug,
} from '../../archive.mjs';
import {
  inspectPrdDocument,
} from '../../prd.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';

export async function runPromoteAndSyncPrd(ctx) {
  const {
    callOpencode,
    collectRedactionValues,
    config,
    cwd,
    drainBtwQueue,
    ensureRedactionValuesInitialized,
    ensureReviewMetrics,
    getDiffExcludes,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getLiveTestsReportProtectionEntries,
    getPlanText,
    getProtectedRollbackExcludes,
    git,
    isDone,
    liveTestsDirRel,
    logger,
    opencode,
    prdFileExists,
    prdPath,
    redactWithCurrentSecrets,
    resume,
    setProgress,
    stageTag,
    state,
    task,
    verify,
  } = ctx;

    const stage7PlanInfo = ctx.stage7PlanInfo || ctx.inspectPlan(getPlanText());

    // Stage 7 Post-Live Asset Promotion (deterministic 5-gate, no auto-commit)
    // =========================================================================
    if (
      config.liveVerify !== false &&
      stage7PlanInfo.enabled &&
      state.liveVerifyStatus === 'passed' &&
      !isDone('live_promote')
    ) {
      const emptyPromoteSummary = (reason, executed = false) => ({
        skipped: true,
        executed,
        reason,
        promotedCases: [],
        coreAdditions: [],
        promotedFixtures: [],
        routedLocalFixtures: [],
        routedExternalFixtures: [],
        dedupedFixtures: [],
        skippedSecrets: [],
        skippedDuplicates: [],
        warnings: [],
        updatedFiles: [],
        createdAt: new Date().toISOString(),
      });
      state.currentStep = 'live_promote';
      saveState(cwd, state);
      let promoteSummary;
      if (config.liveAutoPromote === false) {
        promoteSummary = emptyPromoteSummary('config_disabled');
      } else {
        logger.step(`${stageTag(7)} 测试资产沉淀自动晋升 (${liveTestsDirRel}/)`);
        try {
          ensureRedactionValuesInitialized();
          const promotionPlanText = getPlanText();
          const promotionCasesRes = getLiveCasesResolution(promotionPlanText);
          const promotionCasesRel =
            promotionCasesRes.info.casesFileRelPath || promotionCasesRes.casesFile?.relPath || null;
          const promoteSlug = state.slug || deriveTaskSlug({
            cwd,
            planText: promotionPlanText,
            task: state.task,
            explicitSlug: config.slug,
          });
          state.slug = state.slug || promoteSlug;
          const promotionMainRoot = resolveMainWorktreeRoot(cwd);
          const promotionAssetsCtx = loadLiveAssetsContext(cwd, { config });
          const promotionLayered = loadLayeredLiveInputSources(cwd, {
            config,
            processEnv: process.env,
            mainRepoRoot: promotionMainRoot,
          });
          const promotionRequiredInputs =
            promotionCasesRes.info.requiredHumanInputs &&
            typeof promotionCasesRes.info.requiredHumanInputs === 'object'
              ? promotionCasesRes.info.requiredHumanInputs
              : { env: [] };
          const promotionSecrets = collectRedactionValues(
            promotionLayered.fileEnv,
            promotionRequiredInputs,
            promotionLayered.env,
          );
          const promotionResolvedRoots = resolveLiveAssetRoots(cwd, {
            config,
            processEnv: process.env,
            manifest: promotionAssetsCtx.manifest,
            mainRepoRoot: promotionMainRoot,
          });
          promoteSummary = promoteLiveAssets(cwd, {
            config,
            slug: promoteSlug,
            casesFilePath: promotionCasesRel
              ? path.resolve(cwd, promotionCasesRel)
              : getRuntimePath(cwd, 'live-verify-cases.md'),
            passedCases: Array.isArray(state.liveVerifyProgress?.passedCases)
              ? [...state.liveVerifyProgress.passedCases]
              : [],
            stagingDir: getRuntimePath(cwd, 'live-fixtures-staging'),
            secretValues: promotionSecrets,
            assetsCtx: promotionAssetsCtx,
            resolvedRoots: promotionResolvedRoots,
          });
        } catch (promoteErr) {
          const safePromoteErr = redactWithCurrentSecrets(promoteErr?.message || String(promoteErr));
          promoteSummary = emptyPromoteSummary('promotion_error');
          promoteSummary.warnings = [`Asset promotion failed: ${safePromoteErr}`];
          logger.warn(`[live_promote] Asset promotion error: ${safePromoteErr}`);
        }
      }
      state.livePromoteSummary = promoteSummary;
      const promotedCasesCount = Array.isArray(promoteSummary.promotedCases)
        ? promoteSummary.promotedCases.length
        : 0;
      const coreAdditionsCount = Array.isArray(promoteSummary.coreAdditions)
        ? promoteSummary.coreAdditions.length
        : 0;
      const promotedFixturesCount = Array.isArray(promoteSummary.promotedFixtures)
        ? promoteSummary.promotedFixtures.length
        : 0;
      const routedLocalCount = Array.isArray(promoteSummary.routedLocalFixtures)
        ? promoteSummary.routedLocalFixtures.length
        : 0;
      const dedupedFixturesCount = Array.isArray(promoteSummary.dedupedFixtures)
        ? promoteSummary.dedupedFixtures.length
        : 0;
      const skippedSecretsCount = Array.isArray(promoteSummary.skippedSecrets)
        ? promoteSummary.skippedSecrets.length
        : 0;
      const skippedDuplicatesCount = Array.isArray(promoteSummary.skippedDuplicates)
        ? promoteSummary.skippedDuplicates.length
        : 0;
      recordStepResult(state, 'live_promote', {
        ...(promoteSummary.skipped ? { skipped: true } : {}),
        ...(promoteSummary.reason ? { reason: promoteSummary.reason } : {}),
        promotedCases: promotedCasesCount,
        coreAdditions: coreAdditionsCount,
        promotedFixtures: promotedFixturesCount,
        routedLocalFixtures: routedLocalCount,
        dedupedFixtures: dedupedFixturesCount,
        skippedSecrets: skippedSecretsCount,
        skippedDuplicates: skippedDuplicatesCount,
        warnings: Array.isArray(promoteSummary.warnings) ? promoteSummary.warnings : [],
      });
      saveState(cwd, state);
      if (promoteSummary.skipped) {
        logger.info(`[live_promote] skipped (${promoteSummary.reason || 'no_candidates'})`);
      } else {
        logger.ok(
          `[live_promote] promotedCases=${promotedCasesCount}, coreAdditions=${coreAdditionsCount}, promotedFixtures=${promotedFixturesCount}, routedLocalFixtures=${routedLocalCount}, dedupedFixtures=${dedupedFixturesCount}, skippedSecrets=${skippedSecretsCount}, skippedDuplicates=${skippedDuplicatesCount} (changes kept in working tree for final git diff review)`,
        );
        if (coreAdditionsCount > 0) {
          const ids = (promoteSummary.coreAdditions || [])
            .map((c) => c.promotedId || c.id || c)
            .join(', ');
          logger.warn(
            `[live_promote] CORE ADDITIONS REQUIRE HUMAN GIT DIFF REVIEW (promoted-by core-addition-review): ${ids}`,
          );
        }
        if (skippedSecretsCount > 0) {
          logger.warn(
            `[live_promote] ${skippedSecretsCount} promoted candidate(s) rejected due to plaintext secret/sensitive value matches (values never logged).`,
          );
        }
      }
    }

    const syncPrdBtw = await drainBtwQueue({
      justFinishedStep: isDone('live_promote') ? 'live_promote' : null,
      nextPlannedStep: 'sync_prd',
    });
    if (syncPrdBtw.restart) return { restart: true };

    // =========================================================================
    // Stage C: Final PRD anti-drift sync (before squash soft reset)
    // =========================================================================
    if (config.prd !== false && state.prdEnabled && !isDone('sync_prd')) {
      const prdRel = getRuntimeRelPath(cwd, 'prd.md');
      setProgress('sync_prd', `[收尾] DeepSeek 终版 PRD 反漂移校准 (${prdRel})`, { icon: '📝' });
      const prdSyncDiffPath = getRuntimePath(cwd, 'prd-sync.diff');
      const beforeSyncPrdExists = prdFileExists();
      const beforeSyncPrdText = beforeSyncPrdExists ? fs.readFileSync(prdPath, 'utf8') : null;
      const syncProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
        'summary.md',
        'final-stat.txt',
        'report.md',
        'task.md',
        'prd-initial.md',
        'e2e-report.md',
        'live-fix-response.md',
        'review-post-live.md',
        'review-post-live.diff',
        'fix-post-live-response.md',
        ...getLiveCasesProtectionEntries(),
        ...getLiveTestsReportProtectionEntries(),
      ]);
      const syncExtraExcludes = getProtectedRollbackExcludes(getPlanText());
      const syncFingerprintExcludes = [`${liveTestsDirRel}/local`];
      const canSafeSyncRollback = Boolean(
        git.isGitRepo(cwd) &&
          !state.startedDirty &&
          typeof git.createCheckpoint === 'function' &&
          typeof git.rollbackWorkingTreeTo === 'function',
      );
      let preSyncRef = null;
      if (canSafeSyncRollback) {
        try {
          const hasPreSyncChanges =
            typeof git.hasWorkingChanges === 'function'
              ? git.hasWorkingChanges(cwd, { extraExcludes: syncExtraExcludes })
              : false;
          if (hasPreSyncChanges) {
            preSyncRef = git.createCheckpoint(cwd, 'checkpoint-pre-sync-prd', {
              extraExcludes: syncExtraExcludes,
            });
          } else {
            preSyncRef = typeof git.getHeadCommit === 'function' ? git.getHeadCommit(cwd) : null;
          }
        } catch (preSyncErr) {
          preSyncRef = null;
          logger.warn(`[sync_prd] Failed to capture safe pre-sync checkpoint: ${preSyncErr?.message || preSyncErr}`);
        }
      }
      const beforeSyncFingerprint =
        typeof git.getWorkingTreeFingerprint === 'function'
          ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: syncFingerprintExcludes })
          : null;
      const restoreBeforeSyncPrd = () => {
        try {
          if (beforeSyncPrdText !== null) {
            fs.mkdirSync(path.dirname(prdPath), { recursive: true });
            fs.writeFileSync(prdPath, beforeSyncPrdText, 'utf8');
          } else if (fs.existsSync(prdPath)) {
            fs.unlinkSync(prdPath);
          }
        } catch {
          // best-effort restore
        }
      };
      const cleanupSyncDiff = () => {
        try {
          if (fs.existsSync(prdSyncDiffPath)) fs.unlinkSync(prdSyncDiffPath);
        } catch {
          // ignore cleanup failure
        }
      };
      let syncRecord = null;
      let syncProtectedRestored = [];
      let protectedRestoredCommitted = false;
      const restoreSyncProtectedOnce = () => {
        if (protectedRestoredCommitted) return syncProtectedRestored;
        protectedRestoredCommitted = true;
        syncProtectedRestored = restoreProtectedAiFiles(cwd, syncProtectedSnapshot, {
          logger,
          stageLabel: 'sync_prd',
        });
        if (syncProtectedRestored.length > 0) {
          ensureReviewMetrics().protectedAiRestoredCount += syncProtectedRestored.length;
        }
        return syncProtectedRestored;
      };
      const enforceSyncSourceGuard = () => {
        const afterSyncFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: syncFingerprintExcludes })
            : null;
        cleanupSyncDiff();
        const sourceGuardHit = Boolean(
          beforeSyncFingerprint && afterSyncFingerprint && beforeSyncFingerprint !== afterSyncFingerprint,
        );
        if (!sourceGuardHit) return null;
        ensureReviewMetrics().sourceGuardTriggered += 1;
        restoreBeforeSyncPrd();
        logger.warn(
          `[sync_prd] DeepSeek modified files outside ${prdRel} during final PRD sync; restored ${prdRel}.`,
        );
        let sourceGuardRestored = false;
        if (preSyncRef && canSafeSyncRollback) {
          try {
            sourceGuardRestored = Boolean(
              git.rollbackWorkingTreeTo(cwd, preSyncRef, { extraExcludes: syncExtraExcludes }),
            );
          } catch {
            sourceGuardRestored = false;
          }
        }
        if (sourceGuardRestored) {
          logger.warn(
            `[sync_prd] Rolled back out-of-bounds business source changes to pre-sync checkpoint ${String(preSyncRef).slice(0, 8)}; continuing finalize.`,
          );
          return {
            changed: false,
            skippedReason: 'source_guard',
            sourceGuardRestored: true,
            ...(syncProtectedRestored.length > 0 ? { protectedAiRestored: syncProtectedRestored } : {}),
          };
        }
        saveState(cwd, state);
        throw createTypedError(
          `DeepSeek modified repository files outside ${prdRel} during sync_prd and safe git rollback is unavailable; refusing to mark completed with unaudited business source edits. Inspect \`git status\`, restore unintended edits, and run \`super-orch --resume\`.`,
          { kind: 'non_retryable', retryable: false },
        );
      };
      try {
        if (beforeSyncPrdText === null) {
          syncRecord = { changed: false, skippedReason: 'invalid_prd' };
        } else {
          git.writeDiffFile(cwd, {
            fromRef: state.baseCommit,
            toRef: null,
            outPath: prdSyncDiffPath,
            maxChars: config.maxDiffChars,
            diffExcludes: getDiffExcludes(getPlanText()),
          });
          const syncRes = await callOpencode({
            stageLabel: 'sync_prd',
            logicalStep: 'sync_prd',
            prompt: PROMPTS.coderSyncPrd({
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            }),
            initialSessionId: null,
            title: 'Super-Orch sync-prd',
            timeoutMs: Math.min(config.stepTimeoutMs, 10 * 60 * 1000),
          });
          restoreSyncProtectedOnce();
          const sourceGuardRecord = enforceSyncSourceGuard();
          if (sourceGuardRecord) {
            syncRecord = sourceGuardRecord;
          } else {
            const nextPrdExists = prdFileExists();
            const nextPrdText = nextPrdExists ? fs.readFileSync(prdPath, 'utf8') : '';
            const nextPrdInfo = inspectPrdDocument(nextPrdText);
            const nextPrdSecrets = detectSecretWarnings(nextPrdText, 'PRD');
            if (nextPrdSecrets.length > 0) {
              restoreBeforeSyncPrd();
              logger.warn(
                `[sync_prd] Final PRD contained plaintext credential warning(s) (${nextPrdSecrets.join('; ')}); restored pre-sync ${prdRel} and continuing finalize.`,
              );
              syncRecord = {
                changed: false,
                skippedReason: 'secret_guard',
                ...(syncProtectedRestored.length > 0 ? { protectedAiRestored: syncProtectedRestored } : {}),
              };
            } else if (!nextPrdExists || !nextPrdInfo.enabled || !nextPrdInfo.ready) {
              restoreBeforeSyncPrd();
              logger.warn(
                `[sync_prd] Final PRD failed validation (exists=${nextPrdExists}, enabled=${nextPrdInfo.enabled}, missing=${nextPrdInfo.missingSections.join(', ') || 'none'}, placeholder=${Boolean(nextPrdInfo.hasPlaceholder)}); restored pre-sync ${prdRel} and continuing finalize.`,
              );
              syncRecord = {
                changed: false,
                skippedReason: 'invalid_prd',
                ...(syncProtectedRestored.length > 0 ? { protectedAiRestored: syncProtectedRestored } : {}),
              };
            } else {
              const changed = nextPrdText !== beforeSyncPrdText;
              syncRecord = {
                changed,
                runner: 'opencode',
                durationSec: syncRes.durationSec,
                usage: syncRes.usage,
                sessionId: syncRes.sessionId,
                ...(syncProtectedRestored.length > 0 ? { protectedAiRestored: syncProtectedRestored } : {}),
              };
              logger.ok(
                changed
                  ? '[sync_prd] Final PRD calibrated against delivered implementation.'
                  : '[sync_prd] Final PRD already aligned; no changes needed.',
              );
            }
          }
        }
      } catch (syncErr) {
        cleanupSyncDiff();
        restoreSyncProtectedOnce();
        if (syncErr?.errorKind === 'non_retryable') {
          if (!String(syncErr.message || '').includes(`outside ${prdRel}`)) {
            restoreBeforeSyncPrd();
          }
          saveState(cwd, state);
          throw syncErr;
        }
        restoreBeforeSyncPrd();
        const sourceGuardRecord = enforceSyncSourceGuard();
        if (sourceGuardRecord) {
          syncRecord = sourceGuardRecord;
        } else {
          logger.warn(
            `[sync_prd] Final PRD sync runner failed (non-fatal): ${syncErr?.message || syncErr}; restored pre-sync ${prdRel} and continuing finalize.`,
          );
          syncRecord = {
            changed: false,
            skippedReason: 'runner_error',
            ...(syncProtectedRestored.length > 0 ? { protectedAiRestored: syncProtectedRestored } : {}),
          };
        }
      }
      cleanupSyncDiff();
      recordStepResult(state, 'sync_prd', syncRecord || { changed: false });
      saveState(cwd, state);
    }
    const syncPrdDoneBtw = await drainBtwQueue({
      justFinishedStep: isDone('sync_prd') ? 'sync_prd' : null,
      nextPlannedStep: 'report',
    });
    if (syncPrdDoneBtw.restart) return { restart: true };


  return { restart: false };
}
