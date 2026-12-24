import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getRuntimePath } from '../../paths.mjs';
import {
  recordStepResult,
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import {
  detectSecretWarnings,
} from '../../live-verify.mjs';
import {
  archiveRunArtifacts,
  deriveTaskSlug,
  publishFormalReport,
} from '../../archive.mjs';
import {
  prependPrdLinkToReport,
  publishFormalPrd,
} from '../../prd.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  STATS_APPENDIX_MARKER,
  computeRunStats,
  renderStatsAppendix,
  renderStatsTables,
} from '../../stats.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';
import {
  writeSummaryFile,
} from '../../pipeline/summary.mjs';
import {
  isIntrospectDisabled,
  prepareLayer2SnapshotIfTriggered,
  runLayer1Introspection,
} from '../../introspect/terminal.mjs';
import { renderIntrospectDigest } from '../../introspect/analyze.mjs';
import { runStage8Deploy } from './stage8-deploy.mjs';
import { deployStatusLabel } from '../../deploy.mjs';

export async function runFinalize(ctx) {
  const {
    callOpencode,
    config,
    getCurrentRedactionValues,
    cwd,
    drainBtwQueue,
    ensureRedactionValuesInitialized,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getDiffExcludes,
    getLiveCasesProtectionEntries,
    getLiveCasesResolution,
    getLiveTestsReportProtectionEntries,
    getLocalLiveExcludes,
    getPlanText,
    getPromptFlags,
    getVerifyInfo,
    git,
    isDone,
    liveTestsDirRel,
    logger,
    opencode,
    planPath,
    prdPath,
    reportOrcaAgentStatus,
    scheduleOrcaStatusRepost,
    setProgress,
    state,
    syncOrcaBadge,
    task,
  } = ctx;

    // Finalize: squash WIP checkpoints, distill report, archive, publish formal report
    // =========================================================================
    state.currentStep = 'finalize';
    saveState(cwd, state);
    if (
      !config.keepWip &&
      state.baseCommit &&
      !state.finalizeSoftResetDone &&
      !isDone('report') &&
      !isDone('publish')
    ) {
      const resetDone = git.softResetToBase(cwd, state.baseCommit);
      if (resetDone) {
        logger.info(`Squashed temporary WIP commits via git reset --soft ${state.baseCommit.slice(0, 8)}`);
      }
      state.finalizeSoftResetDone = true;
      saveState(cwd, state);
    }

    const verifyInfo = getVerifyInfo();
    let gitStat = git.isGitRepo(cwd)
      ? git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() })
      : '';
    const finalStatPath = getRuntimePath(cwd, 'final-stat.txt');
    if (typeof git.writeDiffStatFile === 'function') {
      git.writeDiffStatFile(cwd, {
        fromRef: state.baseCommit,
        toRef: null,
        outPath: finalStatPath,
        diffExcludes: getDiffExcludes(getPlanText()),
      });
    } else {
      git.writeDiffFile(cwd, {
        fromRef: state.baseCommit,
        toRef: null,
        outPath: finalStatPath,
        maxChars: 24_000,
        diffExcludes: getDiffExcludes(getPlanText()),
      });
    }

    state.finishedAt = new Date().toISOString();
    // Clear stale introspection summary before formal report/summary generation so
    // report.md and docs/dev-reports never inherit a previous `## Workflow Introspection` section.
    state.introspect = null;
    ensureRedactionValuesInitialized();
    let summaryPath = writeSummaryFile(cwd, state, {
      verifyInfo,
      gitStat,
      redactValues: getCurrentRedactionValues(),
    });

    const reportPath = getRuntimePath(cwd, 'report.md');
    if (config.report !== false && !isDone('report')) {
      setProgress('report', '[收尾] DeepSeek 提炼开发报告 (.super-orch/runtime/report.md)', { icon: '📝' });
      try {
        const reportCasesInfo = getLiveCasesResolution(getPlanText());
        const reportCasesRel =
          reportCasesInfo.info.casesFileRelPath || reportCasesInfo.casesFile?.relPath || null;
        const reportProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
          'summary.md',
          'final-stat.txt',
          'e2e-report.md',
          'live-fix-response.md',
          'review-post-live.md',
          'fix-post-live-response.md',
          ...(state.prdEnabled ? ['prd.md'] : []),
          ...getLiveCasesProtectionEntries(),
          ...getLiveTestsReportProtectionEntries(),
        ]);
        const reportFingerprintExcludes = [`${liveTestsDirRel}/local`];
        const beforeReportFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: reportFingerprintExcludes })
            : null;
        const syncPrdStep = state.steps.sync_prd;
        const reusableSyncSessionId =
          syncPrdStep &&
          syncPrdStep.sessionId &&
          !syncPrdStep.skippedReason &&
          !syncPrdStep.fallback
            ? syncPrdStep.sessionId
            : null;
        const res = await callOpencode({
          stageLabel: 'report',
          prompt: PROMPTS.coderGenerateReport({
            casesFile: reportCasesRel,
            promoteSummary: state.livePromoteSummary,
            suiteSelection: state.liveVerifyCoverage?.suiteSelection || null,
            prdEnabled: state.prdEnabled,
            steeringNotes: state.steeringNotes,
            activeSteering: state.activeSteering,
            reusedSyncPrdSession: Boolean(reusableSyncSessionId),
            ...getPromptFlags(),
          }),
          initialSessionId: reusableSyncSessionId,
          title: 'Super-Orch report',
          timeoutMs: Math.min(config.stepTimeoutMs, 10 * 60 * 1000),
        });
        const afterReportFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: reportFingerprintExcludes })
            : null;
        const restoredAfterReport = restoreProtectedAiFiles(cwd, reportProtectedSnapshot, {
          logger,
          stageLabel: 'report',
        });
        if (restoredAfterReport.length > 0) {
          ensureReviewMetrics().protectedAiRestoredCount += restoredAfterReport.length;
        }
        if (beforeReportFingerprint && afterReportFingerprint && beforeReportFingerprint !== afterReportFingerprint) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          throw createTypedError(
            'DeepSeek modified repository files outside .super-orch/runtime/ during report generation; refusing to mark completed. Inspect `git status` and restore unintended edits.',
            { kind: 'non_retryable', retryable: false },
          );
        }
        if (!fs.existsSync(reportPath)) {
          const fallback = (res.text || '').trim() || fs.readFileSync(summaryPath, 'utf8');
          fs.writeFileSync(reportPath, `${fallback}\n`, 'utf8');
        }
        recordStepResult(state, 'report', {
          runner: 'opencode',
          durationSec: res.durationSec,
          usage: res.usage,
          sessionId: res.sessionId,
          ...(restoredAfterReport.length > 0 ? { protectedAiRestored: restoredAfterReport } : {}),
        });
      } catch (reportErr) {
        if (reportErr?.errorKind === 'non_retryable') {
          throw reportErr;
        }
        logger.warn(`Report generation failed (non-fatal, falling back to summary): ${reportErr.message}`);
        fs.writeFileSync(reportPath, fs.readFileSync(summaryPath, 'utf8'), 'utf8');
        recordStepResult(state, 'report', {
          fallback: true,
          warning: reportErr.message,
        });
      }
      saveState(cwd, state);
    }
    const reportBtw = await drainBtwQueue({
      justFinishedStep: isDone('report') ? 'report' : null,
      nextPlannedStep: 'publish_prd',
    });
    if (reportBtw.restart) return { restart: true };

    const finalizeNow = new Date();
    state.finishedAt = finalizeNow.toISOString();
    const planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
    const slug = deriveTaskSlug({
      cwd,
      planText,
      task: state.task,
      explicitSlug: config.slug,
    });
    state.slug = slug;

    if (config.prd !== false && state.prdEnabled && fs.existsSync(prdPath) && !isDone('publish_prd')) {
      state.currentStep = 'publish_prd';
      saveState(cwd, state);
      const rawPrdForPublish = fs.readFileSync(prdPath, 'utf8');
      const publishSecretWarnings = detectSecretWarnings(rawPrdForPublish, 'PRD');
      if (publishSecretWarnings.length > 0) {
        state.publishedPrd = null;
        logger.warn(
          `[publish_prd] Refusing to publish formal PRD: plaintext credential warning(s) detected (${publishSecretWarnings.join('; ')}); skipped publishing to ${config.prdDir || 'prdDir'}.`,
        );
        recordStepResult(state, 'publish_prd', { skipped: true, reason: 'secret_guard' });
      } else {
        let prdPublishSourcePath = state.prdSourcePath || null;
        let prdPublishSourceInside = Boolean(state.prdSourceInsidePrdDir);
        const existingPublishedPrdFull = state.publishedPrd?.fullPath
          ? path.isAbsolute(String(state.publishedPrd.fullPath))
            ? path.resolve(String(state.publishedPrd.fullPath))
            : path.resolve(cwd, String(state.publishedPrd.fullPath))
          : null;
        if (existingPublishedPrdFull && fs.existsSync(existingPublishedPrdFull) && config.prdDir) {
          const prdDirAbs = path.isAbsolute(String(config.prdDir))
            ? path.resolve(String(config.prdDir))
            : path.resolve(cwd, String(config.prdDir));
          const relToPrdDir = path.relative(prdDirAbs, existingPublishedPrdFull);
          if (relToPrdDir && !relToPrdDir.startsWith('..') && !path.isAbsolute(relToPrdDir)) {
            prdPublishSourcePath = existingPublishedPrdFull;
            prdPublishSourceInside = true;
          }
        }
        const publishedPrd = publishFormalPrd(cwd, {
          prdDir: config.prdDir,
          slug,
          prdPath,
          sourcePath: prdPublishSourcePath,
          sourceInsidePrdDir: prdPublishSourceInside,
          now: finalizeNow,
        });
        if (publishedPrd) {
          state.publishedPrd = {
            fullPath: publishedPrd.fullPath,
            displayPath: publishedPrd.displayPath,
            inPlace: Boolean(publishedPrd.inPlace),
          };
          logger.ok(
            `Formal product documentation ${publishedPrd.inPlace ? 'updated in place at' : 'written to'} ${publishedPrd.displayPath}`,
          );
        } else {
          state.publishedPrd = null;
        }
        recordStepResult(
          state,
          'publish_prd',
          publishedPrd
            ? { path: publishedPrd.displayPath, inPlace: Boolean(publishedPrd.inPlace) }
            : { skipped: true, reason: config.prdDir ? 'prd_missing' : 'prd_dir_disabled' },
        );
      }
      saveState(cwd, state);
    } else if (state.publishedPrd) {
      logger.info(
        `[finalize] PRD already published at ${state.publishedPrd.displayPath} — skipping duplicate publish.`,
      );
    }

    const linkPrdToReportFile = (targetReportPath) => {
      if (!state.publishedPrd || !targetReportPath || !fs.existsSync(targetReportPath)) return;
      const prdFull = state.publishedPrd.fullPath;
      if (!prdFull || !fs.existsSync(prdFull)) return;
      const currentText = fs.readFileSync(targetReportPath, 'utf8');
      const linkedText = prependPrdLinkToReport(currentText, {
        reportFullPath: targetReportPath,
        prdFullPath: prdFull,
        prdDisplayPath: state.publishedPrd.displayPath,
      });
      if (linkedText !== currentText) {
        fs.writeFileSync(targetReportPath, linkedText, 'utf8');
      }
    };

    if (fs.existsSync(reportPath)) {
      linkPrdToReportFile(reportPath);
      if (!state.steps.report?.fallback) {
        const currentReport = fs.readFileSync(reportPath, 'utf8');
        if (
          !currentReport.includes(STATS_APPENDIX_MARKER) &&
          !currentReport.includes('<!-- superorch-stats-appendix -->') &&
          !currentReport.includes('<!-- duoflow-stats-appendix -->')
        ) {
          fs.writeFileSync(
            reportPath,
            `${currentReport.trimEnd()}\n\n${renderStatsAppendix(computeRunStats(state))}`,
            'utf8',
          );
        }
      }
    }

    let formalReportPath = state.formalReportPath || null;
    if (config.reportDir && fs.existsSync(reportPath) && !isDone('publish')) {
      state.currentStep = 'publish';
      saveState(cwd, state);
      const published = publishFormalReport(cwd, {
        reportDir: config.reportDir,
        slug,
        reportPath,
        now: finalizeNow,
        existingTargetPath: state.formalReportPath || null,
      });
      if (published) {
        formalReportPath = published.displayPath;
        state.formalReportPath = formalReportPath;
        logger.ok(`Formal development report written to ${formalReportPath}`);
      } else {
        formalReportPath = null;
      }
      recordStepResult(state, 'publish', formalReportPath ? { path: formalReportPath } : { skipped: true });
      saveState(cwd, state);
    } else if (formalReportPath) {
      logger.info(`[finalize] Formal report already published at ${formalReportPath} — skipping duplicate publish.`);
    }

    if (formalReportPath && state.publishedPrd) {
      const formalFullPath = path.isAbsolute(formalReportPath)
        ? formalReportPath
        : path.resolve(cwd, formalReportPath);
      if (fs.existsSync(formalFullPath)) {
        linkPrdToReportFile(formalFullPath);
      }
    }

    const finalPrdGateStatus = state.prdGateNeedsHuman
      ? 'needs_human'
      : state.prdGateApproved
        ? 'approved'
        : state.prdEnabled
          ? 'not_required'
          : 'n/a';
    logger.info(
      `[prd] enabled=${Boolean(state.prdEnabled)}, source=${state.prdSourcePath || 'none'}, gate=${finalPrdGateStatus} (${state.config?.prdGate || config?.prdGate || 'auto'}), published=${state.publishedPrd?.displayPath || 'none'}`,
    );

    let archiveDir = state.archiveDir || null;
    if (config.archive !== false && !archiveDir && !isDone('archive')) {
      state.currentStep = 'archive';
      saveState(cwd, state);
      const archiveCasesInfo = getLiveCasesResolution(getPlanText());
      const archiveCasesRel =
        archiveCasesInfo.info.casesFileRelPath ||
        state.liveVerifyCasesFile ||
        config.liveCasesFile ||
        null;
      const archived = archiveRunArtifacts(cwd, { slug, liveCasesFile: archiveCasesRel });
      archiveDir = archived.relativeArchiveDir;
      state.archiveDir = archiveDir;
      recordStepResult(state, 'archive', { path: archiveDir });
      saveState(cwd, state);
      logger.info(`Run artifacts archived to ${archiveDir}`);
    } else if (archiveDir) {
      logger.info(`[finalize] Run archive already exists at ${archiveDir} — skipping duplicate archive.`);
    }

    const finalBtw = await drainBtwQueue({
      justFinishedStep: isDone('archive') ? 'archive' : isDone('publish') ? 'publish' : null,
      nextPlannedStep: 'deploy',
    });
    if (finalBtw.restart) return { restart: true };

    const finalVerdict = state.finalAuditVerdict || state.audit2Verdict || state.audit1Verdict || 'DONE';
    if (config.autoCommit === false) {
      if (!isDone('commit')) {
        recordStepResult(state, 'commit', { skipped: true, reason: 'disabled' });
      }
    } else if (!isDone('commit') && git.isGitRepo(cwd) && typeof git.createFinalCommit === 'function') {
      state.currentStep = 'commit';
      saveState(cwd, state);
      const subject = `feat(${slug}): complete super-orch task`;
      const bodyLines = [];
      if (state.publishedPrd?.displayPath) bodyLines.push(`PRD: ${state.publishedPrd.displayPath}`);
      if (formalReportPath) bodyLines.push(`Report: ${formalReportPath}`);
      if (finalVerdict) bodyLines.push(`Audit: ${finalVerdict}`);
      if (state.liveVerifyStatus) bodyLines.push(`Live Verify: ${state.liveVerifyStatus}`);
      const coreAdds = Array.isArray(state.livePromoteSummary?.coreAdditions)
        ? state.livePromoteSummary.coreAdditions.map((c) => c.promotedId || c.id).filter(Boolean)
        : [];
      if (coreAdds.length > 0) {
        bodyLines.push(`Core test additions (review): ${coreAdds.join(', ')}`);
      }
      try {
        const commitExcludes =
          typeof getCasesExtraExcludes === 'function'
            ? getCasesExtraExcludes(getPlanText())
            : getLocalLiveExcludes();
        const commitRes = git.createFinalCommit(cwd, subject, {
          body: bodyLines.join('\n'),
          extraExcludes: commitExcludes,
        });
        if (commitRes.committed) {
          state.finalCommit = commitRes.commit;
          delete state.finalCommitError;
          recordStepResult(state, 'commit', {
            commit: commitRes.commit,
            filesCount: commitRes.filesCount,
            subject,
          });
          logger.ok(
            `Committed final changes to current worktree: ${String(commitRes.commit || '').slice(0, 8)} (${commitRes.filesCount} file(s))`,
          );
        } else {
          // Preserve the current HEAD when there is nothing new to commit (e.g. manual commit before --resume).
          state.finalCommit = commitRes.commit || state.finalCommit || null;
          delete state.finalCommitError;
          recordStepResult(state, 'commit', {
            skipped: true,
            reason: commitRes.skippedReason || 'no_changes',
          });
        }
        gitStat = git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() });
      } catch (commitErr) {
        state.finalCommit = null;
        state.finalCommitError = commitErr?.message || String(commitErr);
        recordStepResult(state, 'commit', {
          skipped: true,
          reason: 'error',
          error: state.finalCommitError,
        });
        logger.warn(`[finalize] Failed to auto-commit final changes: ${state.finalCommitError}`);
      }
      saveState(cwd, state);
    }

    const deployOut = await runStage8Deploy(ctx);
    if (deployOut?.restart) return { restart: true };

    // Deploy result is appended to the formal report after the code commit; commit ONLY that tracked
    // formal report file (never `git add -A`) so deploy side-effect artifacts are not swept into git.
    if (
      config.autoCommit !== false &&
      state.formalReportPath &&
      ['passed', 'rolled_back', 'skipped'].includes(state.deployStatus) &&
      git.isGitRepo(cwd)
    ) {
      try {
        const formalAbs = path.isAbsolute(state.formalReportPath)
          ? path.resolve(state.formalReportPath)
          : path.resolve(cwd, state.formalReportPath);
        const formalRel = path.relative(cwd, formalAbs);
        if (formalRel && !formalRel.startsWith('..') && !path.isAbsolute(formalRel) && fs.existsSync(formalAbs)) {
          const formalPosix = formalRel.replace(/\\/g, '/');
          const diffStatus = execFileSync('git', ['status', '--porcelain', '--', formalPosix], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (diffStatus) {
            execFileSync('git', ['add', '--', formalPosix], {
              cwd,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            const bodyLines = [
              `Deploy: ${state.deployStatus}`,
              state.deployCommit ? `Deploy Commit: ${state.deployCommit}` : null,
              state.deployRollbackRef ? `Rollback Ref: ${state.deployRollbackRef}` : null,
            ].filter(Boolean);
            const commitArgs = ['commit', '--no-verify', '-m', `docs(${slug}): record deploy result`, '--only', '--', formalPosix];
            if (bodyLines.length > 0) {
              commitArgs.splice(5, 0, '-m', bodyLines.join('\n'));
            }
            execFileSync('git', commitArgs, {
              cwd,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            const docCommit = typeof git.getHeadCommit === 'function' ? git.getHeadCommit(cwd) : null;
            if (docCommit) {
              state.deployResultCommit = docCommit;
              logger.ok(`Committed deploy result docs: ${String(docCommit).slice(0, 8)} (1 file)`);
            }
          }
        }
      } catch (deployDocErr) {
        logger.warn(`[finalize] Failed to commit deploy result docs: ${deployDocErr?.message || deployDocErr}`);
      }
    }

    try {
      if (git.isGitRepo(cwd) && typeof git.getStatusShort === 'function') {
        gitStat = git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() });
      }
    } catch {
      // keep previous gitStat on transient error
    }

    state.status = 'completed';
    state.currentStep = null;
    state.finishedAt = new Date().toISOString();
    state.pausedAt = null;
    delete state.orcaAttentionTarget;

    let introspection = null;
    let layer2Snapshot = null;
    if (!isIntrospectDisabled(config, state)) {
      try {
        ensureRedactionValuesInitialized();
        introspection = runLayer1Introspection({
          cwd,
          state,
          config,
          redactValues: getCurrentRedactionValues(),
        });
        if (!introspection.introspectWrite?.ok) {
          logger.warn(`[introspect] Failed to write introspect.json: ${introspection.introspectWrite?.error || 'unknown error'}`);
        }
      } catch (introspectErr) {
        logger.warn(`[introspect] Layer 1 introspection failed (non-fatal): ${introspectErr.message}`);
      }
    }
    saveState(cwd, state);
    summaryPath = writeSummaryFile(cwd, state, {
      verifyInfo,
      gitStat,
      redactValues: getCurrentRedactionValues(),
    });

    if (archiveDir) {
      // Refresh summary.md, state.json and introspect.json inside the archive so archive pointers are self-consistent
      try {
        const archiveAbsDir = path.isAbsolute(archiveDir) ? archiveDir : path.join(cwd, archiveDir);
        fs.mkdirSync(archiveAbsDir, { recursive: true });
        fs.copyFileSync(summaryPath, path.join(archiveAbsDir, 'summary.md'));
        fs.copyFileSync(getRuntimePath(cwd, 'state.json'), path.join(archiveAbsDir, 'state.json'));
        const runtimeIntrospectPath = getRuntimePath(cwd, 'introspect.json');
        if (fs.existsSync(runtimeIntrospectPath)) {
          fs.copyFileSync(runtimeIntrospectPath, path.join(archiveAbsDir, 'introspect.json'));
        }
      } catch (archiveErr) {
        logger.warn(`[finalize] Failed to refresh archive copies under ${archiveDir}: ${archiveErr.message}`);
      }
    }

    if (introspection?.analysis) {
      try {
        layer2Snapshot = prepareLayer2SnapshotIfTriggered({
          cwd,
          state,
          analysis: introspection.analysis,
          config,
          redactValues: getCurrentRedactionValues(),
          archiveAbsPath: archiveDir ? path.resolve(cwd, archiveDir) : null,
        });
      } catch (snapshotErr) {
        logger.warn(`[introspect] Failed to stage Layer 2 snapshot (non-fatal): ${snapshotErr.message}`);
      }
    }
    const unresolvedReview = state.reviewUnresolvedWarning;
    const unresolvedRound = unresolvedReview?.stage?.replace('audit_', '') || '2';
    const unresolvedHasBlocking = Number(unresolvedReview?.blockingCount || 0) > 0;
    const doneIcon = unresolvedHasBlocking ? '⚠️' : '✅';
    const steeringCommentSuffix =
      state.steeringCount > 0
        ? ` · 🎯 Steering×${state.steeringCount}${state.deltaCycle ? ` (deltaCycle=${state.deltaCycle})` : ''}`
        : '';
    const deployTerminalState = state.deployStatus || (state.deployEnabled ? 'pending' : 'skipped');
    const deployTerminalLabel = deployStatusLabel(deployTerminalState);
    const deploySuffix = ` · 部署：${deployTerminalLabel}`;
    const doneComment =
      (unresolvedReview
        ? unresolvedHasBlocking
          ? `⚠️ Super-Orch 完成但终审仍有 ${unresolvedReview.blockingCount} 个 blocking 未复审 · 请查看 .super-orch/runtime/review-${unresolvedRound}.md 与 .super-orch/runtime/report.md`
          : formalReportPath
            ? `✅ Super-Orch 完成 (${finalVerdict}, 无 blocking；recommended 已修未复审) · 报告已写入 ${formalReportPath}`
            : `✅ Super-Orch 完成 (${finalVerdict}, 无 blocking；recommended 已修未复审) · 请查看 .super-orch/runtime/review-${unresolvedRound}.md 与 .super-orch/runtime/report.md`
        : formalReportPath
          ? `✅ Super-Orch 完成 (${finalVerdict}) · 报告已写入 ${formalReportPath}`
          : `✅ Super-Orch 完成 (${finalVerdict}) · 请查收 .super-orch/runtime/report.md 与 git diff`) +
      (state.finalCommit ? ` · 已提交 ${String(state.finalCommit).slice(0, 8)}` : '') +
      deploySuffix +
      steeringCommentSuffix;
    syncOrcaBadge({
      icon: doneIcon,
      comment: doneComment,
      workspaceStatus: 'in-review',
      unread: true,
    });
    if (unresolvedReview) {
      logger.warn(
        `Super-Orch completed with Review Unresolved Warning: ${finalVerdict} (blocking=${unresolvedReview.blockingCount ?? 0}, fix attempt not re-audited). See .super-orch/runtime/review-${unresolvedRound}.md and .super-orch/runtime/summary.md.`,
      );
    }
    logger.ok(`Super-Orch completed! Summary written to ${summaryPath} · 部署：${deployTerminalLabel}`);
    await reportOrcaAgentStatus({ state: 'done' });
    scheduleOrcaStatusRepost({
      state: 'done',
      delayMs: 1500,
      expectedStatus: 'completed',
      expectedFinishedAt: state.finishedAt,
    });

    const finalStatsBlock = renderStatsTables(computeRunStats(state), { title: 'Super-Orch 执行统计' });
    if (finalStatsBlock) {
      if (typeof logger.block === 'function') logger.block(`\n${finalStatsBlock}`);
      else logger.info(finalStatsBlock);
    }
    if (introspection?.analysis) {
      try {
        const digest = renderIntrospectDigest(introspection.analysis, {
          jobId: layer2Snapshot?.jobId || null,
          mode: config.introspect,
        });
        if (typeof logger.block === 'function') logger.block(`\n${digest}`);
        else logger.info(digest);
      } catch {
        // digest rendering must never break completion
      }
    }

    return {
      restart: false,
      result: {
      state,
      summaryPath,
      reportPath: fs.existsSync(reportPath) ? reportPath : null,
      archiveDir,
      formalReportPath,
      introspectJobDir: layer2Snapshot?.jobDir || null,
      introspectJobId: layer2Snapshot?.jobId || null,
      },
    };
}
