import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../paths.mjs';
import { formatLocalTime } from '../state.mjs';
import { redactSecretValues } from '../live-verify.mjs';
import { computeRunStats, renderStatsMarkdown } from '../stats.mjs';
import { renderIntrospectSummaryMarkdown } from '../introspect/analyze.mjs';
import { inspectDeployPlanIndex } from '../deploy/plan.mjs';


export function formatSec(sec) {
  if (!Number.isFinite(sec)) return '0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${s}s`;
}

export function writeSummaryFile(cwd, state, { verifyInfo, gitStat, redactValues = [] }) {
  const stats = computeRunStats(state);
  let neoTokens = 0;
  let coderTokens = 0;
  for (const call of stats.calls) {
    if (call.runner === 'agy') neoTokens += call.usage.total_tokens;
    if (call.runner === 'opencode') coderTokens += call.usage.total_tokens;
  }
  const suiteSelection =
    state.liveVerifyCoverage && typeof state.liveVerifyCoverage.suiteSelection === 'object'
      ? state.liveVerifyCoverage.suiteSelection
      : null;
  const suiteSelectionText = suiteSelection
    ? [
        `recommended=${(suiteSelection.recommended || []).map((s) => `${s.label || s.tier}:${s.path}`).join(', ') || 'none'}`,
        `required=${(suiteSelection.required || []).map((s) => `${s.label || s.tier}:${s.path}`).join(', ') || 'none'}`,
        `selected=${(suiteSelection.selected || []).join(', ') || 'none'}`,
        `missing=${(suiteSelection.missing || []).join(', ') || 'none'}`,
        ...(Array.isArray(suiteSelection.exemptions) && suiteSelection.exemptions.length > 0
          ? [`exempt=${suiteSelection.exemptions.join(', ')}`]
          : []),
      ].join('; ')
    : 'n/a';
  const promoteSummary = state.livePromoteSummary && typeof state.livePromoteSummary === 'object'
    ? state.livePromoteSummary
    : null;
  const promoteSummaryText = promoteSummary
    ? promoteSummary.skipped
      ? `skipped (reason=${promoteSummary.reason || 'n/a'})`
      : [
          `promotedCases=${(promoteSummary.promotedCases || []).length}${(promoteSummary.promotedCases || []).length > 0 ? ` [${(promoteSummary.promotedCases || []).map((c) => `${c.promotedId || c.id}->${c.targetFile}`).join(', ')}]` : ''}`,
          `coreAdditions=${(promoteSummary.coreAdditions || []).length}${(promoteSummary.coreAdditions || []).length > 0 ? ` (HIGHLIGHT core-addition-review: manual git diff review required: ${(promoteSummary.coreAdditions || []).map((c) => c.promotedId || c.id).join(', ')})` : ''}`,
          `promotedFixtures=${(promoteSummary.promotedFixtures || []).length}`,
          `routedLocalFixtures=${(promoteSummary.routedLocalFixtures || []).length}`,
          `dedupedFixtures=${(promoteSummary.dedupedFixtures || []).length}`,
          `skippedSecrets=${(promoteSummary.skippedSecrets || []).length}`,
          `skippedDuplicates=${(promoteSummary.skippedDuplicates || []).length}`,
          `warnings=${(promoteSummary.warnings || []).length}`,
        ].join(', ')
    : 'none';
  const prdGateStatus = state.prdGateNeedsHuman
    ? 'needs_human'
    : state.prdGateApproved
      ? 'approved'
      : state.prdEnabled
        ? 'not_required'
        : 'n/a';
  const prdSummaryText = `enabled=${Boolean(state.prdEnabled)}, source=${state.prdSourcePath || 'none'}, gate=${prdGateStatus} (${state.config?.prdGate || 'auto'}), published=${state.publishedPrd?.displayPath || 'none'}`;
  const deployStatus = state.deployStatus || (state.deployEnabled ? 'pending' : 'skipped');
  const deployStatusLabel = (() => {
    switch (deployStatus) {
      case 'skipped':
        return '未部署（跳过）';
      case 'passed':
        return '部署通过';
      case 'rolled_back':
        return '已回滚';
      case 'failed':
        return '部署失败待处理';
      case 'needs_human':
        return '部署待处理';
      default:
        return String(deployStatus);
    }
  })();
  const deploySummaryText =
    state.deploySummary && typeof state.deploySummary === 'object'
      ? Object.entries(state.deploySummary)
          .filter(([, value]) => value !== null && value !== undefined && value !== '' && !Array.isArray(value))
          .map(([key, value]) => `${key}=${value}`)
          .join(', ') || deployStatus
      : typeof state.deploySummary === 'string' && state.deploySummary.trim()
        ? state.deploySummary.trim()
        : deployStatus;
  const deployNeedsText =
    state.deployNeedsHuman && typeof state.deployNeedsHuman === 'object'
      ? [
          state.deployNeedsHuman.kind || 'pending',
          Array.isArray(state.deployNeedsHuman.errors) && state.deployNeedsHuman.errors.length > 0
            ? `errors=${state.deployNeedsHuman.errors.slice(0, 3).join('; ')}`
            : null,
          Array.isArray(state.deployNeedsHuman.missingEnvKeys) &&
          state.deployNeedsHuman.missingEnvKeys.length > 0
            ? `missingEnvKeys=${state.deployNeedsHuman.missingEnvKeys.join(', ')}`
            : null,
        ]
          .filter(Boolean)
          .join('; ')
      : 'none';
  let deployPlanRel = state.deployPlanFile || null;
  if (!deployPlanRel) {
    try {
      const summaryPlanText = fs.existsSync(getRuntimePath(cwd, 'plan.md'))
        ? fs.readFileSync(getRuntimePath(cwd, 'plan.md'), 'utf8')
        : '';
      const summaryDeployIndex = inspectDeployPlanIndex(summaryPlanText, {
        cwd,
        config: state.config || null,
      });
      deployPlanRel = summaryDeployIndex.planFileRel || null;
    } catch {
      deployPlanRel = null;
    }
  }
  const deployPlanAbs = deployPlanRel
    ? path.isAbsolute(String(deployPlanRel))
      ? String(deployPlanRel)
      : path.resolve(cwd, String(deployPlanRel))
    : getRuntimePath(cwd, 'deploy-plan.md');
  const hasDeployPlanArtifact = fs.existsSync(deployPlanAbs);
  const lines = [
    '# Super-Orch Run Summary',
    '',
    `- **Status**: \`${state.status}\``,
    ...(state.finalCommit
      ? [`- **Final Commit**: \`${state.finalCommit}\` (local worktree branch; not merged)`]
      : state.finalCommitError
        ? [`- **Final Commit**: failed (${state.finalCommitError})`]
        : state.config?.autoCommit === false
          ? [`- **Final Commit**: skipped (\`autoCommit=false\`)`]
          : []),
    `- **Started**: ${formatLocalTime(state.startedAt, { withOffset: true })}`,
    `- **Finished**: ${formatLocalTime(state.finishedAt || new Date(), { withOffset: true })}`,
    `- **Total Wall Time**: ${formatSec(stats.wallTimeSec)}`,
    `- **Total Active Model/Verify Time**: ${formatSec(stats.totals.durationSec)}`,
    `- **Models**: Neo=\`${state.config.neoModel}\`${state.config.neoEffort ? ` (effort=\`${state.config.neoEffort}\`)` : ''} | Coder=\`${state.config.coderModel}\`${state.config.coderEffort ? ` (effort=\`${state.config.coderEffort}\`)` : ''}`,
    `- **Token Totals**: Neo=${neoTokens.toLocaleString()} | Coder=${coderTokens.toLocaleString()}`,
    `- **Replans Triggered**: ${state.replanCount || 0}/${state.config.maxReplans ?? 1}`,
    `- **Steering Adjustments**: ${state.steeringCount || 0} (deltaCycle=${state.deltaCycle || 0}, active=${state.activeSteering?.changeType || 'none'})`,
    ...(Array.isArray(state.steeringNotes) && state.steeringNotes.length > 0
      ? [`- **Steering Notes**: ${state.steeringNotes.map((note) => String(note).replace(/\s+/g, ' ').trim()).join(' | ')}`]
      : []),
    `- **Audit 1 Verdict**: \`${state.audit1Verdict || 'N/A'}\` (blocking: ${state.audit1BlockingCount})`,
    `- **Audit 2 Verdict**: \`${state.audit2Verdict || 'SKIPPED'}\``,
    ...(state.steps?.audit_3 && !state.steps.audit_3.skipped
      ? [`- **Audit 3 Verdict**: \`${state.steps.audit_3.verdict || 'N/A'}\` (blocking: ${state.steps.audit_3.blockingCount ?? 0})`]
      : []),
    `- **Review Metrics**: selfReviewChanged=${state.reviewMetrics?.selfReviewChangedFiles ?? 'n/a'}, selfReviewVerifySkipped=${Boolean(state.reviewMetrics?.selfReviewVerifySkipped)}, diffTruncated=${state.reviewMetrics?.diffTruncatedCount || 0}, sourceGuard=${state.reviewMetrics?.sourceGuardTriggered || 0}, protectedAiRestored=${state.reviewMetrics?.protectedAiRestoredCount || 0}`,
    `- **Review Unresolved Warning**: ${
      state.reviewUnresolvedWarning
        ? `${state.reviewUnresolvedWarning.stageLabel || 'Final audit'} still ${state.reviewUnresolvedWarning.verdict || 'RE_REVIEW'} after final fix (not re-audited; blocking=${state.reviewUnresolvedWarning.blockingCount ?? 0}, actionItems=${state.reviewUnresolvedWarning.actionItemsCount ?? 0})${state.reviewUnresolvedWarning.summary ? ` — ${state.reviewUnresolvedWarning.summary}` : ''}`
        : 'none'
    }`,
    `- **Refine Unresolved Warning**: ${
      state.refineUnresolvedWarning
        ? [
            state.refineUnresolvedWarning.remainingOpenCount > 0
              ? `${state.refineUnresolvedWarning.remainingOpenCount} open item(s)`
              : null,
            state.refineUnresolvedWarning.lockedPlanReady === false ? 'Locked Plan incomplete' : null,
            state.refineUnresolvedWarning.verifyReady === false ? 'Verify Commands missing/placeholder' : null,
            state.refineUnresolvedWarning.liveVerifyReady === false ? 'Live Verification Plan not ready' : null,
            state.refineUnresolvedWarning.deployReady === false ? 'Deploy Plan not ready' : null,
            state.refineUnresolvedWarning.needsHuman ? 'needs human input' : null,
          ]
            .filter(Boolean)
            .join(', ') || 'unresolved refine state'
        : 'none'
    }`,
    `- **PRD**: ${prdSummaryText}`,
    `- **Deploy**: enabled=${Boolean(state.deployEnabled)}, status=${deployStatus} (${deployStatusLabel}), target=${state.deployTarget || 'n/a'}, commit=${state.deployCommit ? String(state.deployCommit).slice(0, 12) : 'none'}, rollbackRef=${state.deployRollbackRef ? String(state.deployRollbackRef).slice(0, 12) : 'none'}, gateApproved=${Boolean(state.deployGateApproved)}, cancelledByBtw=${Boolean(state.deployCancelledByBtw)}, needsHuman=${deployNeedsText}, summary=${deploySummaryText}`,
    `- **Verify Commands (${verifyInfo.source})**: ${verifyInfo.commands.length > 0 ? verifyInfo.commands.map((c) => `\`${c}\``).join(', ') : '(none)'}`,
    `- **Live Verify Status**: ${state.liveVerifyStatus || 'n/a'}${state.liveVerifyDecision ? ` [decision: configEnabled=${Boolean(state.liveVerifyDecision.configEnabled)}, planEnabled=${Boolean(state.liveVerifyDecision.planEnabled)}, hasCases=${Boolean(state.liveVerifyDecision.hasCases)}, reason=${state.liveVerifyDecision.reason}]` : ''}${state.liveVerifyMetrics ? ` (attempts=${state.liveVerifyMetrics.attemptCount ?? 0}, passedCases=${state.liveVerifyMetrics.passedCaseCount ?? 0}, failedCases=${state.liveVerifyMetrics.failedCaseCount ?? 0}, pendingCases=${state.liveVerifyMetrics.pendingCaseCount ?? 0}, fixRounds=${state.liveVerifyMetrics.totalFixRoundsRun ?? 0}, triage=${state.liveVerifyMetrics.triageCount ?? 0}, liveFixMadeChanges=${Boolean(state.liveVerifyMetrics.liveFixMadeChanges)}, postLiveAudit=${state.liveVerifyMetrics.postLiveAuditVerdict || (state.liveVerifyMetrics.postLiveAuditRan ? 'ran' : 'n/a')}, fixPostLive=${Boolean(state.liveVerifyMetrics.fixPostLiveRan)}, fallbackToDeskdive=${Boolean(state.liveVerifyMetrics.fallbackToDeskdive)})` : ''}`,
    `- **Live Verify Drivers**: ${Array.isArray(state.liveVerifyMetrics?.driversUsed) && state.liveVerifyMetrics.driversUsed.length > 0 ? state.liveVerifyMetrics.driversUsed.join(', ') : (state.liveVerifyProgress?.driversUsed?.length ? state.liveVerifyProgress.driversUsed.join(', ') : 'n/a')}`,
    `- **Live Verify Cases File**: ${state.liveVerifyCasesFile || state.config?.liveCasesFile || getRuntimeRelPath(cwd, 'live-verify-cases.md')}`,
    `- **Live Verify Coverage**: ${
      state.liveVerifyCoverage && typeof state.liveVerifyCoverage === 'object'
        ? `${state.liveVerifyCoverage.ok === false ? 'blocked' : 'ok'}${Array.isArray(state.liveVerifyCoverage.affectedSurfaces) && state.liveVerifyCoverage.affectedSurfaces.length > 0 ? ` (surfaces=${state.liveVerifyCoverage.affectedSurfaces.join(', ')})` : ''}${Array.isArray(state.liveVerifyCoverage.missingSurfaces) && state.liveVerifyCoverage.missingSurfaces.length > 0 ? ` missing=${state.liveVerifyCoverage.missingSurfaces.join(', ')}` : ''}${Array.isArray(state.liveVerifyCoverage.exemptions) && state.liveVerifyCoverage.exemptions.length > 0 ? ` exempt=${state.liveVerifyCoverage.exemptions.join(', ')}` : ''}`
        : 'n/a'
    }`,
    `- **Input Gate Needs Human**: ${
      state.inputGateNeedsHuman && typeof state.inputGateNeedsHuman === 'object'
        ? [
            Array.isArray(state.inputGateNeedsHuman.missingEnvKeys) && state.inputGateNeedsHuman.missingEnvKeys.length > 0
              ? `missingEnvKeys=${state.inputGateNeedsHuman.missingEnvKeys.join(', ')}`
              : null,
            Array.isArray(state.inputGateNeedsHuman.missingManualTasks) && state.inputGateNeedsHuman.missingManualTasks.length > 0
              ? `missingManualTasks=${state.inputGateNeedsHuman.missingManualTasks.join(', ')}`
              : null,
            state.inputGateNeedsHuman.missingEnvProbe
              ? `missingEnvProbe=${state.inputGateNeedsHuman.missingEnvProbe.blockedReason || state.inputGateNeedsHuman.missingEnvProbe.reason || 'blocked'}`
              : null,
            Array.isArray(state.inputGateNeedsHuman.missingAssetRoots) && state.inputGateNeedsHuman.missingAssetRoots.length > 0
              ? `missingAssetRoots=${state.inputGateNeedsHuman.missingAssetRoots.join(', ')}`
              : null,
            Array.isArray(state.inputGateNeedsHuman.missingFixtures) && state.inputGateNeedsHuman.missingFixtures.length > 0
              ? `missingFixtures=${state.inputGateNeedsHuman.missingFixtures.join(', ')}`
              : null,
            state.inputGateNeedsHuman.inputsFile ? `inputsFile=${state.inputGateNeedsHuman.inputsFile}` : null,
            state.inputGateNeedsHuman.profilesFile ? `profilesFile=${state.inputGateNeedsHuman.profilesFile}` : null,
            state.inputGateNeedsHuman.pathsFile ? `pathsFile=${state.inputGateNeedsHuman.pathsFile}` : null,
            state.inputGateNeedsHuman.casesFile ? `casesFile=${state.inputGateNeedsHuman.casesFile}` : null,
          ]
            .filter(Boolean)
            .join('; ') || 'pending'
        : 'none'
    }`,
    `- **Live Suite Selection**: ${suiteSelectionText}`,
    `- **Live Promote Summary**: ${promoteSummaryText}`,
    `- **Live Verify Wait**: ${
      state.liveVerifyWait && typeof state.liveVerifyWait === 'object'
        ? `active=${Boolean(state.liveVerifyWait.active)}${state.liveVerifyWait.action ? `, action=${state.liveVerifyWait.action}` : ''}${state.liveVerifyWait.timeoutMs != null ? `, timeoutMs=${state.liveVerifyWait.timeoutMs}` : ''}${state.liveVerifyWait.inputsFile ? `, inputsFile=${state.liveVerifyWait.inputsFile}` : ''}`
        : 'none'
    }`,
    '',
    '## Completed Steps',
    ...state.completedSteps.map((name) => {
      const info = state.steps[name] || {};
      const extra = [];
      if (info.runner) extra.push(info.runner);
      if (info.durationSec != null) extra.push(formatSec(info.durationSec));
      if (info.verdict) extra.push(`verdict=${info.verdict}`);
      if (info.verdictSource && info.verdictSource !== 'structured') extra.push(`verdictSource=${info.verdictSource}`);
      if (info.reviewVerdictMismatch) extra.push('reviewVerdictMismatch');
      if (Array.isArray(info.protectedAiRestored) && info.protectedAiRestored.length > 0) {
        extra.push(`protectedAiRestored=${info.protectedAiRestored.join('+')}`);
      }
      if (info.verifyRetries) extra.push(`verifyRetries=${info.verifyRetries}`);
      if (info.replans) extra.push(`replans=${info.replans}`);
      if (info.checkpoint) extra.push(`checkpoint=${String(info.checkpoint).slice(0, 8)}`);
      if (info.path) extra.push(String(info.path));
      if (info.questionCount != null) {
        extra.push(
          `questions=${info.questionCount}${info.blockingCount != null ? ` (blocking=${info.blockingCount})` : ''}`,
        );
      }
      if (info.noQuestions) extra.push('noQuestions');
      if (info.autoDefaultedCount) extra.push(`autoDefaulted=${info.autoDefaultedCount}`);
      if (info.outOfScopePlanEdits) extra.push('nonQAPlanEditsRestored');
      if (info.locked != null) extra.push(`locked=${info.locked}`);
      if (info.actualOpenCount != null) extra.push(`open=${info.actualOpenCount}`);
      if (info.skipped) extra.push(`skipped: ${info.reason || 'n/a'}`);
      if (info.skippedReason) extra.push(`skippedReason=${info.skippedReason}`);
      if (info.sourceGuardRestored) extra.push('sourceGuardRestored');
      if (info.inPlace) extra.push('inPlace');
      if (info.changed === true) extra.push('changed');
      if (info.changed === false && !info.skippedReason) extra.push('unchanged');
      if (info.status) extra.push(`status=${info.status}`);
      if (name === 'deploy') {
        if (info.target) extra.push(`target=${info.target}`);
        if (info.commit) extra.push(`commit=${String(info.commit).slice(0, 8)}`);
        if (info.reason) extra.push(`reason=${info.reason}`);
        if (info.commandCount != null) extra.push(`commands=${info.commandCount}`);
        if (info.healthCount != null) extra.push(`healthChecks=${info.healthCount}`);
        if (info.failedStage) extra.push(`failedStage=${info.failedStage}`);
        if (info.exitCode != null) extra.push(`exitCode=${info.exitCode}`);
        if (info.rolledBack) extra.push('rolledBack');
      }
      if (info.lastStatus && !info.status) extra.push(`status=${info.lastStatus}`);
      if (Array.isArray(info.driversUsed) && info.driversUsed.length > 0) {
        extra.push(`drivers=${info.driversUsed.join('+')}`);
      }
      if (info.attempts != null) extra.push(`attempts=${info.attempts}`);
      if (info.fixRounds != null && info.fixRounds > 0) extra.push(`fixRounds=${info.fixRounds}`);
      if (info.triageCount) extra.push(`triage=${info.triageCount}`);
      if (info.postLiveAuditVerdict) extra.push(`postLiveAudit=${info.postLiveAuditVerdict}`);
      if (info.promotedCases != null) {
        extra.push(
          `promotedCases=${info.promotedCases}, coreAdditions=${info.coreAdditions ?? 0}, promotedFixtures=${info.promotedFixtures ?? 0}, routedLocalFixtures=${info.routedLocalFixtures ?? 0}, skippedSecrets=${info.skippedSecrets ?? 0}`,
        );
      }
      return `- \`${name}\`${extra.length ? ` (${extra.join(', ')})` : ''}`;
    }),
    '',
    '## 执行耗时与 Token 统计',
    '',
    ...renderStatsMarkdown(stats).split('\n'),
    ...(state.replans && state.replans.length > 0
      ? [
          '',
          '## Replan History',
          ...state.replans.map(
            (r, idx) =>
              `- #${idx + 1} [\`${r.stage}\`] **${r.decision}** (${r.trigger}): ${r.rootCause || 'n/a'}`,
          ),
        ]
      : []),
    ...(state.steeringHistory && state.steeringHistory.length > 0
      ? [
          '',
          '## Steering History',
          ...state.steeringHistory.map(
            (h, idx) =>
              `- #${h.seq || idx + 1} [\`${h.changeType || h.requestedChangeType || 'n/a'}\` → \`${h.action || h.effectiveChangeType || 'n/a'}\`] ids=${(h.ids || [h.id]).filter(Boolean).join(',') || 'n/a'}: ${h.summary || 'n/a'}${Array.isArray(h.clearedSteps) && h.clearedSteps.length > 0 ? ` (cleared: ${h.clearedSteps.join(', ')})` : ''}${h.forceVerifyOnSelfReview ? ' (forceVerifyOnSelfReview)' : ''}${h.needRefine ? ' (needRefine)' : ''}${h.degradedFromRollback ? ' (degraded: rollback_to_base_blocked)' : ''}`,
          ),
        ]
      : []),
    '',
    '## Workspace Git Status',
    '```text',
    gitStat || '(clean)',
    '```',
    '',
    '## Key Artifacts',
    `- Plan: \`${getRuntimeRelPath(cwd, 'plan.md')}\``,
    ...(hasDeployPlanArtifact || state.deployPlanFile
      ? [`- Deploy Plan: \`${deployPlanRel || getRuntimeRelPath(cwd, 'deploy-plan.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'deploy-preview.md'))
      ? [`- Deploy Preview: \`${getRuntimeRelPath(cwd, 'deploy-preview.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'deploy-report.md'))
      ? [`- Deploy Report: \`${getRuntimeRelPath(cwd, 'deploy-report.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'prd.md')) ? [`- Product Documentation (PRD): \`${getRuntimeRelPath(cwd, 'prd.md')}\``] : []),
    ...(state.publishedPrd?.displayPath
      ? [`- Published Product Documentation: \`${state.publishedPrd.displayPath}\``]
      : []),
    `- Live Verify Cases: \`${state.liveVerifyCasesFile || state.config?.liveCasesFile || getRuntimeRelPath(cwd, 'live-verify-cases.md')}\``,
    ...(fs.existsSync(getRuntimePath(cwd, 'report.md')) ? [`- Distilled Report: \`${getRuntimeRelPath(cwd, 'report.md')}\``] : []),
    ...(state.formalReportPath ? [`- Formal Report: \`${state.formalReportPath}\``] : []),
    ...(state.archiveDir ? [`- Run Archive: \`${state.archiveDir}\``] : []),
    `- Audit 1: \`${getRuntimeRelPath(cwd, 'review-1.md')}\``,
    ...(state.audit2Verdict ? [`- Audit 2: \`${getRuntimeRelPath(cwd, 'review-2.md')}\``] : []),
    ...(state.steps?.audit_3 && !state.steps.audit_3.skipped ? [`- Audit 3: \`${getRuntimeRelPath(cwd, 'review-3.md')}\``] : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'self-review.md')) ? [`- Self Review: \`${getRuntimeRelPath(cwd, 'self-review.md')}\``] : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'fix-1-response.md'))
      ? [`- Fix 1 Response: \`${getRuntimeRelPath(cwd, 'fix-1-response.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'fix-2-response.md'))
      ? [`- Fix 2 Response: \`${getRuntimeRelPath(cwd, 'fix-2-response.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'fix-3-response.md'))
      ? [`- Fix 3 Response: \`${getRuntimeRelPath(cwd, 'fix-3-response.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'e2e-report.md'))
      ? [`- Live Verify Report: \`${getRuntimeRelPath(cwd, 'e2e-report.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'live-fix-response.md'))
      ? [`- Live Fix Response: \`${getRuntimeRelPath(cwd, 'live-fix-response.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'review-post-live.md'))
      ? [`- Post-Live Audit: \`${getRuntimeRelPath(cwd, 'review-post-live.md')}\``]
      : []),
    ...(fs.existsSync(getRuntimePath(cwd, 'fix-post-live-response.md'))
      ? [`- Fix Post-Live Response: \`${getRuntimeRelPath(cwd, 'fix-post-live-response.md')}\``]
      : []),
    `- Logs: \`${getRuntimeRelPath(cwd, 'run.log')}\``,
    ...(state.introspect && typeof state.introspect === 'object'
      ? ['', ...renderIntrospectSummaryMarkdown(state.introspect).split('\n')]
      : []),
  ];

  const outPath = getRuntimePath(cwd, 'summary.md');
  const content = redactSecretValues(`${lines.join('\n')}\n`, redactValues);
  fs.writeFileSync(outPath, content, 'utf8');
  return outPath;
}

