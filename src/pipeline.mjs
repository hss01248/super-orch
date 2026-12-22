import fs from 'node:fs';
import path from 'node:path';
import {
  createInitialState,
  ensureAiDir,
  formatLocalTime,
  loadState,
  recordStepResult,
  saveState,
} from './state.mjs';
import {
  AUDIT_VERDICT_SCHEMA,
  PROMPTS,
  REFINE_ANSWER_SCHEMA,
  REPLAN_DECISION_SCHEMA,
} from './prompts.mjs';
import { extractMarkdownSection, resolveVerifyCommands, runVerifySuite } from './verify.mjs';
import {
  archiveRunArtifacts,
  cleanStaleRunArtifacts,
  deriveTaskSlug,
  publishFormalReport,
} from './archive.mjs';
import { createTypedError, withSmartRetry } from './retry.mjs';
import { stripStatusPrefix } from './runners/orca.mjs';
import {
  STATS_APPENDIX_MARKER,
  appendCall,
  computeRunStats,
  formatCallSummary,
  renderStatsAppendix,
  renderStatsMarkdown,
  renderStatsTables,
} from './stats.mjs';

const OPEN_QUESTIONS_HEADING_RE = /^##\s+open\s+questions\b/i;
const UNRESOLVED_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;

export function hasRealLockedPlan(planText) {
  const section = extractMarkdownSection(planText, /^locked\s+plan$/i);
  if (!section) return false;
  const cleaned = section.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (cleaned.length < 20) return false;
  if (UNRESOLVED_PLACEHOLDER_RE.test(cleaned)) return false;
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 1 && /^(?:[-*]\s*)?(?:todo|tbd|pending|placeholder|待补充|待定|占位)\b/i.test(lines[0])) {
    return false;
  }
  return lines.some(
    (line) => line.length >= 8 && !/^(?:[-*]\s*)?(?:todo|tbd|pending|placeholder|待补充|待定|占位)\b/i.test(line),
  );
}

export function hasVerifyCommandsSection(planText) {
  const section = extractMarkdownSection(planText, /^verify\s+commands$/i);
  if (!section) return false;
  const cleaned = section.replace(/<!--[\s\S]*?-->/g, '').trim();
  return cleaned.length > 0;
}

export function countOpenQuestions(planText) {
  const section = extractMarkdownSection(planText, /^open\s+questions\b/i);
  if (!section) return 0;
  const cleaned = section.replace(/<!--[\s\S]*?-->/g, '');
  let count = 0;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:[-*]\s+)?NO_QUESTIONS\b/i.test(line)) continue;
    if (/\[RESOLVED\]/i.test(line)) continue;
    if (/\[OPEN\]/i.test(line)) {
      count += 1;
      continue;
    }
    if (/^(?:[-*]\s+|\d+[.)]\s+|Q\d+\b[.:)\-\s])/i.test(line)) {
      count += 1;
    }
  }
  return count;
}

export function detectNoQuestions(planText, replyText = '') {
  const standaloneLineRe = /^\s*(?:[-*]\s+)?NO_QUESTIONS\s*$/im;
  if (standaloneLineRe.test(replyText || '')) return true;
  const section = extractMarkdownSection(planText, /^open\s+questions\b/i);
  if (!section) return false;
  return standaloneLineRe.test(section);
}

function normalizeRefineAskObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const hasStructuredFields =
    typeof obj.no_questions === 'boolean' ||
    typeof obj.noQuestions === 'boolean' ||
    Number.isFinite(Number(obj.question_count ?? obj.questionCount)) ||
    Number.isFinite(Number(obj.blocking_count ?? obj.blockingCount)) ||
    Array.isArray(obj.questions);
  if (!hasStructuredFields) return null;

  const questions = (Array.isArray(obj.questions) ? obj.questions : [])
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title ?? item.question ?? '').trim();
      if (!title) return null;
      return {
        id: String(item.id || `Q${idx + 1}`).trim(),
        title,
        blocking: item.blocking !== false,
        evidence: String(item.evidence ?? '').trim(),
        proposedDefault: String(item.proposed_default ?? item.proposedDefault ?? '').trim(),
      };
    })
    .filter(Boolean);

  const warnings = [];
  const rawNo = obj.no_questions ?? obj.noQuestions;
  const rawQuestionCount = Number(obj.question_count ?? obj.questionCount);
  const rawBlockingCount = Number(obj.blocking_count ?? obj.blockingCount);
  const questionCount = Math.max(
    Number.isFinite(rawQuestionCount) && rawQuestionCount >= 0 ? Math.trunc(rawQuestionCount) : 0,
    questions.length,
  );
  const blockingFromList = questions.filter((q) => q.blocking).length;
  const blockingCount = Math.max(
    Number.isFinite(rawBlockingCount) && rawBlockingCount >= 0 ? Math.trunc(rawBlockingCount) : 0,
    blockingFromList,
  );
  let noQuestions = rawNo === true || (rawNo === undefined && questionCount === 0 && blockingCount === 0);
  if (noQuestions && (questionCount > 0 || blockingCount > 0 || questions.length > 0)) {
    warnings.push('no_questions=true contradicted non-zero question counts; treating as unresolved');
    noQuestions = false;
  }
  if (!rawNo && !Array.isArray(obj.questions) && questionCount > 0) {
    noQuestions = false;
  }
  return {
    structured: true,
    source: 'json',
    noQuestions,
    questionCount,
    blockingCount,
    questions,
    warnings,
  };
}

/**
 * Extract the DeepSeek refine-ask structured JSON summary from reply text.
 * Falls back to the legacy NO_QUESTIONS text convention when no valid JSON is present.
 */
export function parseRefineAskResult(replyText = '', planText = '') {
  const raw = String(replyText || '');
  const candidates = [];
  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(match[1].trim());
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) candidates.push(trimmed);
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'));
  candidates.push(...lines.reverse());

  for (const candidate of candidates.reverse()) {
    if (!candidate) continue;
    try {
      const parsed = normalizeRefineAskObject(JSON.parse(candidate));
      if (parsed) return parsed;
    } catch {
      // try next candidate
    }
  }

  return {
    structured: false,
    source: 'text',
    noQuestions: detectNoQuestions(planText, raw),
    questionCount: null,
    blockingCount: null,
    questions: [],
    warnings: ['Missing structured JSON summary; fell back to NO_QUESTIONS text detection'],
  };
}

function splitPlanH2(text) {
  const source = String(text ?? '');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const preamble = [];
  const sections = [];
  let current = null;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      current = { heading: line, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { eol, preamble, sections };
}

function joinPlanH2(parsed) {
  const lines = [...parsed.preamble];
  for (const section of parsed.sections) {
    lines.push(section.heading, ...section.lines);
  }
  return lines.join(parsed.eol);
}

function normalizePlanForCompare(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trimEnd();
}

function planWithoutOpenQuestionsSection(planText) {
  const parsed = splitPlanH2(planText);
  return normalizePlanForCompare(
    joinPlanH2({
      eol: parsed.eol,
      preamble: parsed.preamble,
      sections: parsed.sections.filter((s) => !OPEN_QUESTIONS_HEADING_RE.test(s.heading)),
    }),
  );
}

/**
 * Deterministic guard: keep DeepSeek's edits to `## Open Questions (Q&A)` but restore
 * every other plan section from the pre-refine snapshot.
 */
export function enforceOpenQuestionsOnlyEdit(beforePlan, afterPlan) {
  const before = String(beforePlan ?? '');
  const after = String(afterPlan ?? '');
  if (normalizePlanForCompare(before) === normalizePlanForCompare(after)) {
    return { plan: before, changed: false, qaChanged: false, outOfScope: false };
  }

  const beforeParsed = splitPlanH2(before);
  const afterParsed = splitPlanH2(after);
  const beforeQa = beforeParsed.sections.find((s) => OPEN_QUESTIONS_HEADING_RE.test(s.heading));
  const afterQa = afterParsed.sections.find((s) => OPEN_QUESTIONS_HEADING_RE.test(s.heading));
  const outOfScope = planWithoutOpenQuestionsSection(before) !== planWithoutOpenQuestionsSection(after);
  if (!beforeQa || !afterQa) {
    return { plan: before, changed: false, qaChanged: false, outOfScope: true };
  }

  const qaChanged =
    normalizePlanForCompare(beforeQa.lines.join('\n')) !== normalizePlanForCompare(afterQa.lines.join('\n'));
  const merged = {
    eol: beforeParsed.eol,
    preamble: beforeParsed.preamble,
    sections: beforeParsed.sections.map((section) =>
      OPEN_QUESTIONS_HEADING_RE.test(section.heading)
        ? { heading: section.heading, lines: afterQa.lines }
        : section,
    ),
  };
  return { plan: joinPlanH2(merged), changed: qaChanged, qaChanged, outOfScope };
}

export function detectBlockerEscalation(cwd, replyText = '') {
  const blockerPath = path.join(cwd, '.ai', 'blocker.md');
  if (fs.existsSync(blockerPath)) {
    const content = fs.readFileSync(blockerPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim();
    if (content.length > 0) {
      return { triggered: true, reason: 'coder_wrote_blocker_md' };
    }
  }
  // Only honor an explicit standalone directive line, never inline prose like "无 `NEED_REPLAN`"
  const standaloneReplanRe = /^\s*NEED_REPLAN(?:\s*:\s*\S.*)?\s*$/m;
  if (standaloneReplanRe.test(replyText || '')) {
    return { triggered: true, reason: 'coder_signaled_NEED_REPLAN' };
  }
  return { triggered: false, reason: null };
}

function formatSec(sec) {
  if (!Number.isFinite(sec)) return '0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${s}s`;
}

function writeSummaryFile(cwd, state, { verifyInfo, gitStat }) {
  const stats = computeRunStats(state);
  let neoTokens = 0;
  let coderTokens = 0;
  for (const call of stats.calls) {
    if (call.runner === 'agy') neoTokens += call.usage.total_tokens;
    if (call.runner === 'opencode') coderTokens += call.usage.total_tokens;
  }
  const lines = [
    '# DuoFlow Run Summary',
    '',
    `- **Status**: \`${state.status}\``,
    `- **Started**: ${formatLocalTime(state.startedAt, { withOffset: true })}`,
    `- **Finished**: ${formatLocalTime(state.finishedAt || new Date(), { withOffset: true })}`,
    `- **Total Wall Time**: ${formatSec(stats.wallTimeSec)}`,
    `- **Total Active Model/Verify Time**: ${formatSec(stats.totals.durationSec)}`,
    `- **Models**: Neo=\`${state.config.neoModel}\` | Coder=\`${state.config.coderModel}\``,
    `- **Token Totals**: Neo=${neoTokens.toLocaleString()} | Coder=${coderTokens.toLocaleString()}`,
    `- **Replans Triggered**: ${state.replanCount || 0}/${state.config.maxReplans ?? 1}`,
    `- **Audit 1 Verdict**: \`${state.audit1Verdict || 'N/A'}\` (blocking: ${state.audit1BlockingCount})`,
    `- **Audit 2 Verdict**: \`${state.audit2Verdict || 'SKIPPED'}\``,
    `- **Refine Unresolved Warning**: ${state.refineUnresolvedWarning ? `${state.refineUnresolvedWarning.remainingOpenCount} open item(s) remaining after final refine round` : 'none'}`,
    `- **Verify Commands (${verifyInfo.source})**: ${verifyInfo.commands.length > 0 ? verifyInfo.commands.map((c) => `\`${c}\``).join(', ') : '(none)'}`,
    '',
    '## Completed Steps',
    ...state.completedSteps.map((name) => {
      const info = state.steps[name] || {};
      const extra = [];
      if (info.runner) extra.push(info.runner);
      if (info.durationSec != null) extra.push(formatSec(info.durationSec));
      if (info.verdict) extra.push(`verdict=${info.verdict}`);
      if (info.questionCount != null) {
        extra.push(
          `questions=${info.questionCount}${info.blockingCount != null ? ` (blocking=${info.blockingCount})` : ''}`,
        );
      }
      if (info.noQuestions) extra.push('noQuestions');
      if (info.outOfScopePlanEdits) extra.push('nonQAPlanEditsRestored');
      if (info.locked != null) extra.push(`locked=${info.locked}`);
      if (info.actualOpenCount != null) extra.push(`open=${info.actualOpenCount}`);
      if (info.skipped) extra.push(`skipped: ${info.reason || 'n/a'}`);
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
    '',
    '## Workspace Git Status',
    '```text',
    gitStat || '(clean)',
    '```',
    '',
    '## Key Artifacts',
    '- Plan: `.ai/plan.md`',
    ...(fs.existsSync(path.join(cwd, '.ai', 'report.md')) ? ['- Distilled Report: `.ai/report.md`'] : []),
    ...(state.formalReportPath ? [`- Formal Report: \`${state.formalReportPath}\``] : []),
    ...(state.archiveDir ? [`- Run Archive: \`${state.archiveDir}\``] : []),
    '- Audit 1: `.ai/review-1.md`',
    ...(state.audit2Verdict ? ['- Audit 2: `.ai/review-2.md`'] : []),
    '- Logs: `.ai/run.log`',
  ];

  const outPath = path.join(cwd, '.ai', 'summary.md');
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  return outPath;
}

/**
 * Run the deterministic 6-stage DuoFlow pipeline.
 * All external tools are injected via `deps` so tests can mock every stage deterministically.
 */
export async function runPipeline({
  cwd,
  config,
  mode = 'from-plan',
  task = '',
  resume = false,
  deps,
}) {
  const { agy, opencode, orca, git, verify = runVerifySuite, logger, sleep } = deps;
  ensureAiDir(cwd);

  const planPath = path.join(cwd, '.ai', 'plan.md');
  const taskPath = path.join(cwd, '.ai', 'task.md');

  let state;
  if (resume) {
    state = loadState(cwd);
    if (!state) {
      throw new Error('No .ai/state.json found to resume. Start with --from-plan or --task.');
    }
    state.status = 'running';
    state.error = null;
    state.config = {
      ...state.config,
      neoModel: config.neoModel,
      coderModel: config.coderModel,
      maxRefineRounds: config.maxRefineRounds,
      maxVerifyRetries: config.maxVerifyRetries,
      maxReplans: config.maxReplans,
      keepWip: config.keepWip,
    };
    state.replanCount = state.replanCount || 0;
    state.replans = state.replans || [];
    saveState(cwd, state);
    logger.step(`Resuming DuoFlow from checkpoint (${state.completedSteps.length} steps already done)`);
  } else {
    cleanStaleRunArtifacts(cwd);
    const baseCommit = git.isGitRepo(cwd) ? git.getHeadCommit(cwd) : null;
    const startedDirty = git.isGitRepo(cwd) ? git.hasWorkingChanges(cwd) : false;
    state = createInitialState(config, { task, mode, baseCommit, startedDirty });
    if (task) {
      fs.writeFileSync(taskPath, `${task}\n`, 'utf8');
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
      const tabTitle = tag ? `${icon} [${tag}] DuoFlow` : `${icon} DuoFlow`;
      orca.renameCurrentTerminal(tabTitle);
    }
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
      comment: `DuoFlow ${comment}`,
      workspaceStatus: 'in-progress',
    });
  };

  const recordCall = (call) => {
    const record = appendCall(state, call);
    saveState(cwd, state);
    return record;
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
          comment: `DuoFlow ⏳ Neo 异常重试 (${nextAttempt}/${maxRetries}): ${info.category}`,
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
            ok: false,
            error: err?.message,
          });
          throw err;
        }
      },
    });

  const callOpencode = async ({
    stageLabel,
    logicalStep = stageLabel,
    sessionKey = null,
    prompt,
    title,
    initialSessionId = null,
    timeoutMs = config.stepTimeoutMs,
  }) => {
    let capturedSessionId = initialSessionId || null;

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
          `[RETRY ${nextAttempt}/${maxRetries}] opencode (${stageLabel}) hit ${info.category}: ${info.reason} — ${modeNote} in ${Math.round(delayMs / 1000)}s`,
        );
        syncOrcaBadge({
          icon: '⏳',
          tag: `重试 ${nextAttempt}/${maxRetries}`,
          comment: `DuoFlow ⏳ DeepSeek 异常重试 (${nextAttempt}/${maxRetries}): ${info.category}`,
          workspaceStatus: 'in-progress',
        });
      },
      fn: async ({ attempt, lastError, lastClassification }) => {
        let attemptSessionId = initialSessionId;
        let attemptPrompt = prompt;

        if (attempt > 0) {
          const category = lastClassification?.category || 'transient';
          const reason = `${category}: ${lastError?.message || 'interrupted'}`;
          // If idle-stalled twice in a row, drop the potentially stuck session and start fresh
          const forceFreshOnRetry = category === 'timeout_idle' && attempt >= 2;

          if (forceFreshOnRetry) {
            attemptSessionId = null;
            attemptPrompt = PROMPTS.coderContinueAfterInterrupt({
              stageLabel,
              reason,
              freshSession: true,
            });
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
            sessionId: attemptSessionId,
            standalone: config.standalone,
            title: attempt > 0 ? `${title} [retry #${attempt}]` : title,
            timeoutMs,
            idleTimeoutMs: config.idleTimeoutMs,
            verbose: config.verbose,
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
            ok: false,
            error: err?.message,
          });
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

    state.replanCount = (state.replanCount || 0) + 1;
    const replanNum = state.replanCount;
    const stepId = `replan_${replanNum}_${stageLabel}`;
    saveState(cwd, state);

    logger.warn(
      `Escalating to Neo for bounded replan ${replanNum}/${config.maxReplans} (${stageLabel}: ${triggerReason})`,
    );
    syncOrcaBadge({
      icon: '🔁',
      tag: `Replan ${replanNum}/${config.maxReplans}`,
      comment: `DuoFlow 🔁 遇阻回弹 Neo 动态重规划 (${replanNum}/${config.maxReplans})`,
      workspaceStatus: 'in-progress',
    });

    const contextDiffPath = path.join(cwd, '.ai', 'replan-context.diff');
    git.writeDiffFile(cwd, {
      fromRef: rollbackRef || state.baseCommit,
      toRef: null,
      outPath: contextDiffPath,
      maxChars: config.maxDiffChars,
    });

    const canRollback = Boolean(canSafeRollback && rollbackRef && git.isGitRepo(cwd));
    const neoRes = await callAgy({
      stageLabel: `replan_${replanNum}`,
      logicalStep: stepId,
      prompt: PROMPTS.neoReplan({ stageLabel, triggerReason, canRollback }),
      schemaName: `replan-decision-${replanNum}`,
      schemaObj: REPLAN_DECISION_SCHEMA,
    });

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

    // Clear stale blocker.md so the next fresh coder turn does not re-trigger falsely
    const blockerPath = path.join(cwd, '.ai', 'blocker.md');
    if (fs.existsSync(blockerPath)) {
      try {
        fs.unlinkSync(blockerPath);
      } catch {
        // ignore
      }
    }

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
      const err = new Error(`Neo requested human intervention (${stageLabel}): ${rootCause}`);
      err.circuitBroken = true;
      throw err;
    }

    if (decision === 'ROLLBACK_AND_REPLAN') {
      if (canRollback) {
        git.rollbackWorkingTreeTo(cwd, rollbackRef);
        logger.info(`Rolled back stage workspace cleanly to ${rollbackRef.slice(0, 8)} (preserving .ai/)`);
      } else {
        logger.warn(
          'ROLLBACK_AND_REPLAN requested but safe git rollback is unavailable (dirty initial tree or no ref); continuing with PATCH_PLAN semantics.',
        );
      }
    }

    // Always drop the stuck DeepSeek session and start a fresh session with the revised plan
    state.sessions[sessionKey] = null;
    saveState(cwd, state);

    syncOrcaBadge({
      icon: '🔁',
      tag: 'Replan重试',
      comment: `DuoFlow 🔁 DeepSeek 新会话按修订计划重试 (${stageLabel})`,
      workspaceStatus: 'in-progress',
    });

    const freshRes = await callOpencode({
      stageLabel: `${stageLabel}_replan_${replanNum}`,
      logicalStep: stageLabel,
      sessionKey,
      prompt: PROMPTS.coderResumeAfterReplan({ stageLabel, decision }),
      initialSessionId: null,
      title: `DuoFlow replan-resume #${replanNum} (${stageLabel})`,
    });
    return freshRes;
  };

  const runCoderStageWithVerifyAndReplan = async ({
    stageLabel,
    sessionKey,
    initialPrompt,
    initialTitle,
    forceFreshInitial = false,
    rollbackRef = null,
    canSafeRollback = false,
  }) => {
    let lastCoderRes = await callOpencode({
      stageLabel,
      sessionKey: forceFreshInitial ? null : sessionKey,
      prompt: initialPrompt,
      initialSessionId: forceFreshInitial ? null : state.sessions[sessionKey] || null,
      title: initialTitle,
    });

    let totalVerifyRetries = 0;
    let stageReplans = 0;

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
        continue;
      }

      // 2. Verify suite + same-session auto-fix loop
      const verifyInfo = getVerifyInfo();
      if (verifyInfo.commands.length === 0) {
        logger.info(`No verify commands configured/detected (${verifyInfo.source}); skipping verify.`);
        return { coderRes: lastCoderRes, verifyInfo, retries: totalVerifyRetries, replans: stageReplans };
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
          comment: `DuoFlow ⚠️ 校验失败，DeepSeek 自动修复 (${attempt + 1}/${config.maxVerifyRetries})`,
          workspaceStatus: 'in-progress',
        });

        const fixRes = await callOpencode({
          stageLabel: `${stageLabel}_verify_fix_${attempt + 1}`,
          logicalStep: stageLabel,
          sessionKey,
          prompt: PROMPTS.coderFixVerify(attempt + 1, config.maxVerifyRetries, stageLabel),
          initialSessionId: state.sessions[sessionKey] || null,
          title: `DuoFlow verify-fix (${stageLabel} #${attempt + 1})`,
        });
        lastCoderRes = fixRes;

        const midBlocker = detectBlockerEscalation(cwd, fixRes.text);
        if (midBlocker.triggered) {
          escalationReason = midBlocker.reason;
          break;
        }
      }

      if (passed) {
        return { coderRes: lastCoderRes, verifyInfo, retries: totalVerifyRetries, replans: stageReplans };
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
    }
  };

  try {
    // =========================================================================
    // Stage 1: Initial Plan (Neo) — skipped if --from-plan with existing plan.md
    // =========================================================================
    if (!isDone('plan')) {
      if (mode === 'from-plan' && fs.existsSync(planPath)) {
        logger.step('[1/6] Using existing .ai/plan.md from interactive alignment');
        recordStepResult(state, 'plan', { skipped: true, reason: 'existing_plan' });
        saveState(cwd, state);
      } else {
        if (!fs.existsSync(taskPath)) {
          throw new Error('Missing .ai/task.md and .ai/plan.md. Provide --task or create .ai/plan.md first.');
        }
        setProgress('plan', '[1/6] Neo 制定初始计划 (.ai/plan.md)');
        const res = await callAgy({
          stageLabel: 'plan',
          prompt: PROMPTS.neoInitialPlan(),
        });
        if (!fs.existsSync(planPath)) {
          throw new Error('Neo finished planning step but did not create .ai/plan.md');
        }
        recordStepResult(state, 'plan', {
          runner: 'agy',
          durationSec: res.durationSec,
          usage: res.usage,
          conversationId: res.conversationId,
        });
        saveState(cwd, state);
      }
    }

    // =========================================================================
    // Stage 2: Challenge & Refine (DeepSeek <-> Neo, up to maxRefineRounds)
    // =========================================================================
    for (let round = 1; round <= config.maxRefineRounds; round += 1) {
      if (state.refineLocked) break;

      const askStep = `refine_${round}_coder`;
      const ansStep = `refine_${round}_neo`;

      if (!isDone(askStep)) {
        setProgress(askStep, `[2/6] DeepSeek 方案细化与提问 (Round ${round}/${config.maxRefineRounds})`);
        const beforePlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const beforeFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        const res = await callOpencode({
          stageLabel: askStep,
          prompt: PROMPTS.coderRefine(round, config.maxRefineRounds),
          initialSessionId: null,
          title: `DuoFlow refine-ask #${round}`,
        });
        const afterFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        if (beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint) {
          throw createTypedError(
            'DeepSeek modified repository files outside .ai/ during refine-ask; refusing to continue. Inspect `git status`, restore source files, and run `duoflow --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }

        const rawPlanAfter = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : beforePlan;
        let guard = { plan: rawPlanAfter, changed: false, qaChanged: false, outOfScope: false };
        if (beforePlan) {
          guard = enforceOpenQuestionsOnlyEdit(beforePlan, rawPlanAfter);
          if (guard.outOfScope) {
            logger.warn(
              `[${askStep}] DeepSeek edited plan sections outside ## Open Questions (Q&A); restored non-Q&A sections${guard.qaChanged ? ' while keeping Q&A changes' : ' and discarded all plan edits'}.`,
            );
          }
          if (guard.changed || guard.outOfScope) {
            fs.writeFileSync(planPath, guard.plan, 'utf8');
          }
        }
        const planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : guard.plan;
        const ask = parseRefineAskResult(res.text, planText);
        for (const warning of ask.warnings || []) {
          logger.warn(`[${askStep}] ${warning}`);
        }
        const noQuestions = ask.noQuestions;
        const actualOpenQuestions = countOpenQuestions(planText);
        const lockedPlanReady = hasRealLockedPlan(planText);
        const verifySectionReady = hasVerifyCommandsSection(planText);
        recordStepResult(state, askStep, {
          runner: 'opencode',
          durationSec: res.durationSec,
          usage: res.usage,
          sessionId: res.sessionId,
          noQuestions,
          questionSource: ask.source,
          questionCount: ask.questionCount,
          blockingCount: ask.blockingCount,
          actualOpenQuestions,
          ...(guard.outOfScope ? { outOfScopePlanEdits: true } : {}),
        });

        if (noQuestions && lockedPlanReady && verifySectionReady && actualOpenQuestions === 0) {
          logger.ok(
            `DeepSeek reported no_questions and Locked Plan is ready — locking early after round ${round}`,
          );
          state.refineLocked = true;
          recordStepResult(state, ansStep, { skipped: true, reason: 'no_questions_early_lock' });
          saveState(cwd, state);
          break;
        }
        if (noQuestions) {
          logger.warn(
            `[${askStep}] Early lock rejected (lockedPlan=${lockedPlanReady}, verifySection=${verifySectionReady}, openQuestions=${actualOpenQuestions}) — asking Neo to finalize.`,
          );
        }
        saveState(cwd, state);
      }

      if (!state.refineLocked && !isDone(ansStep)) {
        setProgress(ansStep, `[2/6] Neo 解答并收敛定稿 (Round ${round}/${config.maxRefineRounds})`);
        const res = await callAgy({
          stageLabel: ansStep,
          prompt: PROMPTS.neoRefineAnswer(round, config.maxRefineRounds),
          schemaName: `refine-answer-r${round}`,
          schemaObj: REFINE_ANSWER_SCHEMA,
        });
        const answerOut = res.structuredOutput || {};
        const planAfterAnswer = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const actualOpenCount = countOpenQuestions(planAfterAnswer);
        const rawReportedOpen = Number(answerOut.open_count);
        const reportedOpenCount = Number.isFinite(rawReportedOpen) ? Math.max(0, Math.trunc(rawReportedOpen)) : null;
        const remainingOpenCount = Math.max(actualOpenCount, reportedOpenCount ?? 0);
        const isFinalRound = round >= config.maxRefineRounds;
        const wantsLocked = Boolean(answerOut.locked);
        const locked = remainingOpenCount === 0 && (wantsLocked || isFinalRound);

        if (!locked && wantsLocked) {
          logger.warn(
            `[${ansStep}] Neo reported locked=true but ${remainingOpenCount} open item(s) remain (Q&A open=${actualOpenCount}, reported=${reportedOpenCount ?? 'n/a'}) — keeping refine unlocked.`,
          );
        }
        if (!locked && isFinalRound) {
          logger.warn(
            `[${ansStep}] Refine final round still has ${remainingOpenCount} unresolved item(s) (Q&A open=${actualOpenCount}, reported=${reportedOpenCount ?? 'n/a'}); proceeding to implement with warning.`,
          );
        }
        state.refineLocked = locked;
        if (locked) {
          state.refineUnresolvedWarning = null;
        } else if (isFinalRound) {
          state.refineUnresolvedWarning = {
            round,
            remainingOpenCount,
            actualOpenCount,
            reportedOpenCount,
            at: new Date().toISOString(),
          };
        }
        recordStepResult(state, ansStep, {
          runner: 'agy',
          durationSec: res.durationSec,
          usage: res.usage,
          conversationId: res.conversationId,
          locked,
          openCount: reportedOpenCount ?? actualOpenCount,
          actualOpenCount,
          remainingOpenCount,
          summary: answerOut.summary ?? null,
        });
        saveState(cwd, state);
        if (answerOut.summary) {
          logger.info(`  [Neo refine] ${answerOut.summary}`);
        }
        if (locked) {
          logger.ok(`Plan locked after refine round ${round}`);
          break;
        }
      }
    }

    // =========================================================================
    // Stage 3: Implement (DeepSeek) + Verify Circuit Breaker + Bounded Replan
    // =========================================================================
    if (!isDone('implement')) {
      setProgress('implement', '[3/6] DeepSeek 按 Locked Plan 实施编码');
      const { coderRes, retries, replans } = await runCoderStageWithVerifyAndReplan({
        stageLabel: 'implement',
        sessionKey: 'coderImpl',
        initialPrompt: PROMPTS.coderImplement(),
        initialTitle: 'DuoFlow implement',
        rollbackRef: state.baseCommit,
        canSafeRollback: Boolean(state.baseCommit && !state.startedDirty),
      });
      recordStepResult(state, 'implement', {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
      });
      saveState(cwd, state);
    }

    // =========================================================================
    // Stage 4: Objective Self-Review (Fresh DeepSeek Session) + Verify + CP1
    // =========================================================================
    if (!isDone('self_review')) {
      setProgress('self_review', '[4/6] DeepSeek 新会话独立自审与修复', { icon: '🔍' });
      const selfDiffPath = path.join(cwd, '.ai', 'self.diff');
      git.writeDiffFile(cwd, {
        fromRef: state.baseCommit,
        toRef: null,
        outPath: selfDiffPath,
        maxChars: config.maxDiffChars,
      });

      // Intentionally pass forceFreshInitial: true so self-review runs in a clean fresh session
      const { coderRes, retries, replans } = await runCoderStageWithVerifyAndReplan({
        stageLabel: 'self_review',
        sessionKey: 'coderImpl',
        initialPrompt: PROMPTS.coderSelfReviewFresh(),
        initialTitle: 'DuoFlow self-review (fresh)',
        forceFreshInitial: true,
        rollbackRef: state.baseCommit,
        canSafeRollback: false,
      });

      const cp1 = git.createCheckpoint(cwd, 'checkpoint-1 after self-review');
      state.checkpoints.cp1 = cp1;
      recordStepResult(state, 'self_review', {
        runner: 'opencode',
        durationSec: coderRes.durationSec,
        usage: coderRes.usage,
        sessionId: coderRes.sessionId,
        verifyRetries: retries,
        replans,
        checkpoint: cp1,
      });
      saveState(cwd, state);
    }

    // =========================================================================
    // Stage 5: Audit 1 (Neo) + Fix 1 (DeepSeek) + Verify + CP2
    // =========================================================================
    if (!isDone('audit_1')) {
      setProgress('audit_1', '[5/6] Neo 深度审计 #1', { icon: '🔍' });
      const diffPath = path.join(cwd, '.ai', 'review-1.diff');
      git.writeDiffFile(cwd, {
        fromRef: state.baseCommit,
        toRef: state.checkpoints.cp1,
        outPath: diffPath,
        maxChars: config.maxDiffChars,
      });

      const res = await callAgy({
        stageLabel: 'audit_1',
        prompt: PROMPTS.neoAudit1(),
        schemaName: 'audit-1-verdict',
        schemaObj: AUDIT_VERDICT_SCHEMA,
      });

      const out = res.structuredOutput || {};
      const verdict = out.verdict === 'APPROVE' || out.verdict === 'RE_REVIEW' ? out.verdict : 'RE_REVIEW';
      const blockingCount = Number(out.blocking_count ?? 0);
      const actionItemsCount = Number(out.action_items_count ?? (verdict === 'RE_REVIEW' ? 1 : 0));

      state.audit1Verdict = verdict;
      state.audit1BlockingCount = blockingCount;
      state.audit1HasActionItems = actionItemsCount > 0 || blockingCount > 0 || verdict === 'RE_REVIEW';

      const review1Path = path.join(cwd, '.ai', 'review-1.md');
      if (!fs.existsSync(review1Path)) {
        fs.writeFileSync(
          review1Path,
          `# Audit 1\n\nVERDICT: ${verdict}\n\n${out.summary || res.text}\n\n${(out.key_issues || []).map((x) => `- ${x}`).join('\n')}\n`,
          'utf8',
        );
      }

      logger.ok(`Audit 1 verdict: ${verdict} (blocking=${blockingCount}, actionItems=${actionItemsCount})`);
      if (out.summary) {
        logger.info(`  [Neo audit-1] ${out.summary}`);
      }
      for (const issue of (out.key_issues || []).slice(0, 4)) {
        logger.info(`  [Neo issue] - ${issue}`);
      }
      recordStepResult(state, 'audit_1', {
        runner: 'agy',
        durationSec: res.durationSec,
        usage: res.usage,
        conversationId: res.conversationId,
        verdict,
        blockingCount,
        actionItemsCount,
        summary: out.summary || null,
      });
      saveState(cwd, state);
    }

    if (!isDone('fix_1')) {
      if (!state.audit1HasActionItems) {
        logger.ok('Audit 1 approved with zero action items — skipping Fix 1');
        state.checkpoints.cp2 = state.checkpoints.cp1;
        recordStepResult(state, 'fix_1', { skipped: true, reason: 'no_action_items' });
        saveState(cwd, state);
      } else {
        setProgress('fix_1', '[5/6] DeepSeek 按 Audit 1 意见修复');
        const { coderRes, retries, replans } = await runCoderStageWithVerifyAndReplan({
          stageLabel: 'fix_1',
          sessionKey: 'coderFix1',
          initialPrompt: PROMPTS.coderFixAudit1(),
          initialTitle: 'DuoFlow fix-1',
          rollbackRef: state.checkpoints.cp1,
          canSafeRollback: Boolean(state.checkpoints.cp1),
        });
        const cp2 = git.createCheckpoint(cwd, 'checkpoint-2 after audit-1 fixes');
        state.checkpoints.cp2 = cp2;
        recordStepResult(state, 'fix_1', {
          runner: 'opencode',
          durationSec: coderRes.durationSec,
          usage: coderRes.usage,
          sessionId: coderRes.sessionId,
          verifyRetries: retries,
          replans,
          checkpoint: cp2,
        });
        saveState(cwd, state);
      }
    }

    // =========================================================================
    // Stage 6: Conditional Audit 2 (Neo on incremental diff) + Optional Final Fix
    // =========================================================================
    const shouldRunAudit2 = config.forceAudit2 || state.audit1Verdict === 'RE_REVIEW';

    if (!isDone('audit_2')) {
      if (!shouldRunAudit2) {
        logger.ok(`Audit 1 verdict is ${state.audit1Verdict} — skipping Audit 2`);
        recordStepResult(state, 'audit_2', { skipped: true, reason: 'audit1_approved' });
        saveState(cwd, state);
      } else {
        setProgress('audit_2', '[6/6] Neo 增量终审 #2', { icon: '🔍' });
        const diffPath = path.join(cwd, '.ai', 'review-2.diff');
        const hasIncrementalRefs =
          state.checkpoints.cp1 &&
          state.checkpoints.cp2 &&
          state.checkpoints.cp1 !== state.checkpoints.cp2;
        git.writeDiffFile(cwd, {
          fromRef: hasIncrementalRefs ? state.checkpoints.cp1 : state.baseCommit,
          toRef: state.checkpoints.cp2,
          outPath: diffPath,
          maxChars: config.maxDiffChars,
        });

        const res = await callAgy({
          stageLabel: 'audit_2',
          prompt: PROMPTS.neoAudit2(),
          schemaName: 'audit-2-verdict',
          schemaObj: AUDIT_VERDICT_SCHEMA,
        });

        const out = res.structuredOutput || {};
        const verdict = out.verdict === 'APPROVE' || out.verdict === 'RE_REVIEW' ? out.verdict : 'APPROVE';
        const blockingCount = Number(out.blocking_count ?? 0);
        const actionItemsCount = Number(out.action_items_count ?? 0);

        state.audit2Verdict = verdict;
        const review2Path = path.join(cwd, '.ai', 'review-2.md');
        if (!fs.existsSync(review2Path)) {
          fs.writeFileSync(
            review2Path,
            `# Audit 2\n\nVERDICT: ${verdict}\n\n${out.summary || res.text}\n\n${(out.key_issues || []).map((x) => `- ${x}`).join('\n')}\n`,
            'utf8',
          );
        }

        logger.ok(`Audit 2 verdict: ${verdict} (blocking=${blockingCount}, actionItems=${actionItemsCount})`);
        if (out.summary) {
          logger.info(`  [Neo audit-2] ${out.summary}`);
        }
        for (const issue of (out.key_issues || []).slice(0, 4)) {
          logger.info(`  [Neo issue] - ${issue}`);
        }
        recordStepResult(state, 'audit_2', {
          runner: 'agy',
          durationSec: res.durationSec,
          usage: res.usage,
          conversationId: res.conversationId,
          verdict,
          blockingCount,
          actionItemsCount,
          summary: out.summary || null,
        });
        saveState(cwd, state);
      }
    }

    if (!isDone('fix_2')) {
      const audit2Info = state.steps.audit_2 || {};
      const needFix2 =
        !audit2Info.skipped &&
        (Number(audit2Info.actionItemsCount || 0) > 0 ||
          Number(audit2Info.blockingCount || 0) > 0 ||
          audit2Info.verdict === 'RE_REVIEW');

      if (!needFix2) {
        recordStepResult(state, 'fix_2', { skipped: true, reason: 'no_audit2_fixes' });
        saveState(cwd, state);
      } else {
        setProgress('fix_2', '[6/6] DeepSeek 终审收尾修复');
        const { coderRes, retries, replans } = await runCoderStageWithVerifyAndReplan({
          stageLabel: 'fix_2',
          sessionKey: 'coderFix2',
          initialPrompt: PROMPTS.coderFixAudit2(),
          initialTitle: 'DuoFlow fix-2 (final)',
          rollbackRef: state.checkpoints.cp2,
          canSafeRollback: Boolean(state.checkpoints.cp2),
        });
        const cp3 = git.createCheckpoint(cwd, 'checkpoint-3 after audit-2 final fixes');
        state.checkpoints.cp3 = cp3;
        recordStepResult(state, 'fix_2', {
          runner: 'opencode',
          durationSec: coderRes.durationSec,
          usage: coderRes.usage,
          sessionId: coderRes.sessionId,
          verifyRetries: retries,
          replans,
          checkpoint: cp3,
        });
        saveState(cwd, state);
      }
    }

    // =========================================================================
    // Finalize: squash WIP checkpoints, distill report, archive, publish formal report
    // =========================================================================
    if (!config.keepWip && state.baseCommit) {
      const resetDone = git.softResetToBase(cwd, state.baseCommit);
      if (resetDone) {
        logger.info(`Squashed temporary WIP commits via git reset --soft ${state.baseCommit.slice(0, 8)}`);
      }
    }

    const verifyInfo = getVerifyInfo();
    const gitStat = git.isGitRepo(cwd) ? git.getStatusShort(cwd) : '';
    const finalStatPath = path.join(cwd, '.ai', 'final-stat.txt');
    git.writeDiffFile(cwd, {
      fromRef: state.baseCommit,
      toRef: null,
      outPath: finalStatPath,
      maxChars: 24_000,
    });

    state.finishedAt = new Date().toISOString();
    let summaryPath = writeSummaryFile(cwd, state, { verifyInfo, gitStat });

    const reportPath = path.join(cwd, '.ai', 'report.md');
    if (config.report !== false && !isDone('report')) {
      setProgress('report', '[收尾] DeepSeek 提炼开发报告 (.ai/report.md)', { icon: '📝' });
      try {
        const res = await callOpencode({
          stageLabel: 'report',
          prompt: PROMPTS.coderGenerateReport(),
          initialSessionId: null,
          title: 'DuoFlow report',
          timeoutMs: Math.min(config.stepTimeoutMs, 10 * 60 * 1000),
        });
        if (!fs.existsSync(reportPath)) {
          const fallback = (res.text || '').trim() || fs.readFileSync(summaryPath, 'utf8');
          fs.writeFileSync(reportPath, `${fallback}\n`, 'utf8');
        }
        recordStepResult(state, 'report', {
          runner: 'opencode',
          durationSec: res.durationSec,
          usage: res.usage,
          sessionId: res.sessionId,
        });
      } catch (reportErr) {
        logger.warn(`Report generation failed (non-fatal, falling back to summary): ${reportErr.message}`);
        fs.writeFileSync(reportPath, fs.readFileSync(summaryPath, 'utf8'), 'utf8');
        recordStepResult(state, 'report', {
          fallback: true,
          warning: reportErr.message,
        });
      }
      saveState(cwd, state);
    }

    state.finishedAt = new Date().toISOString();
    if (fs.existsSync(reportPath) && !state.steps.report?.fallback) {
      const currentReport = fs.readFileSync(reportPath, 'utf8');
      if (!currentReport.includes(STATS_APPENDIX_MARKER)) {
        fs.writeFileSync(
          reportPath,
          `${currentReport.trimEnd()}\n\n${renderStatsAppendix(computeRunStats(state))}`,
          'utf8',
        );
      }
    }

    const planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
    const slug = deriveTaskSlug({
      cwd,
      planText,
      task: state.task,
      explicitSlug: config.slug,
    });
    state.slug = slug;

    let formalReportPath = null;
    if (config.reportDir && fs.existsSync(reportPath)) {
      const published = publishFormalReport(cwd, {
        reportDir: config.reportDir,
        slug,
        reportPath,
      });
      if (published) {
        formalReportPath = published.displayPath;
        state.formalReportPath = formalReportPath;
        logger.ok(`Formal development report written to ${formalReportPath}`);
      }
    }

    state.status = 'completed';
    state.currentStep = null;
    state.finishedAt = new Date().toISOString();
    saveState(cwd, state);
    summaryPath = writeSummaryFile(cwd, state, { verifyInfo, gitStat });

    let archiveDir = null;
    if (config.archive !== false) {
      const archived = archiveRunArtifacts(cwd, { slug });
      archiveDir = archived.relativeArchiveDir;
      state.archiveDir = archiveDir;
      saveState(cwd, state);
      summaryPath = writeSummaryFile(cwd, state, { verifyInfo, gitStat });
      // Refresh summary.md and state.json inside the archive so archive pointers are self-consistent
      fs.copyFileSync(summaryPath, path.join(archived.archiveDir, 'summary.md'));
      fs.copyFileSync(path.join(cwd, '.ai', 'state.json'), path.join(archived.archiveDir, 'state.json'));
      logger.info(`Run artifacts archived to ${archiveDir}`);
    }

    const finalVerdict = state.audit2Verdict || state.audit1Verdict || 'DONE';
    const doneComment = formalReportPath
      ? `✅ DuoFlow 完成 (${finalVerdict}) · 报告已写入 ${formalReportPath}`
      : `✅ DuoFlow 完成 (${finalVerdict}) · 请查收 .ai/report.md 与 git diff`;
    syncOrcaBadge({
      icon: '✅',
      comment: doneComment,
      workspaceStatus: 'in-review',
      unread: true,
    });
    logger.ok(`DuoFlow completed! Summary written to ${summaryPath}`);

    const finalStatsBlock = renderStatsTables(computeRunStats(state), { title: 'DuoFlow 执行统计' });
    if (finalStatsBlock) {
      if (typeof logger.block === 'function') logger.block(`\n${finalStatsBlock}`);
      else logger.info(finalStatsBlock);
    }

    return {
      state,
      summaryPath,
      reportPath: fs.existsSync(reportPath) ? reportPath : null,
      archiveDir,
      formalReportPath,
    };
  } catch (err) {
    state.status = err.circuitBroken ? 'circuit_broken' : 'failed';
    state.error = {
      step: state.currentStep,
      message: err.message,
      at: new Date().toISOString(),
    };
    saveState(cwd, state);

    const label = err.circuitBroken ? '⛔ 校验熔断' : '❌ 流程中断';
    syncOrcaBadge({
      icon: err.circuitBroken ? '⛔' : '❌',
      comment: `${label} (${state.currentStep || 'init'}) · 运行 duoflow --resume 续跑`,
      workspaceStatus: 'in-progress',
      unread: true,
    });
    logger.err(`${label} at step "${state.currentStep}": ${err.message}`);
    logger.info('Fix the issue and run `duoflow --resume` to continue from this checkpoint.');
    try {
      const partialStatsBlock = renderStatsTables(computeRunStats(state), {
        title: 'DuoFlow 执行统计（未完成）',
      });
      if (partialStatsBlock) {
        if (typeof logger.block === 'function') logger.block(`\n${partialStatsBlock}`);
        else logger.info(partialStatsBlock);
      }
    } catch {
      // stats rendering must never mask the original failure
    }
    throw err;
  }
}
