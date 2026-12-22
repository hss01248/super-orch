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
const LOCKED_PLAN_HEADING_RE = /^##\s+locked\s+plan$/i;
const REPLAN_LOG_HEADING_RE = /^##\s+replan\s+log$/i;
const UNRESOLVED_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;
const RESOLVED_TAG_RE = /\[(?:RESOLVED|AUTO-DEFAULT)\]/i;
const NEW_FILE_HINT_RE = /\b(?:new|create|created|add|added|generate)\b|新建|新增|创建|生成/i;

function isNonNegativeFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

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
  const info = inspectVerifyCommandsSection(planText);
  if (!info.hasSection) return false;
  if (info.hasExplicitNone) return true;
  return info.commands.length > 0 && !info.hasPlaceholder;
}

export function isVerifyReady(planText, config = null) {
  if (config?.noVerify) return true;
  if (Array.isArray(config?.verify) && config.verify.length > 0) return true;
  return hasVerifyCommandsSection(planText);
}

export function countOpenQuestions(planText) {
  const section = extractMarkdownSection(planText, /^open\s+questions\b/i);
  if (!section) return 0;
  const cleaned = section.replace(/<!--[\s\S]*?-->/g, '');
  let count = 0;
  let fence = null;
  let hasTopLevelItem = false;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const nextFence = stepFenceState(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;

    const line = rawLine.trim();
    if (!line) continue;

    const isIndented = /^(?:\s{2,}|\t)/.test(rawLine);
    if (isIndented && hasTopLevelItem) {
      // Sub-bullets (Evidence, Decision, Proposed default, etc.) belong to the parent Q&A item.
      continue;
    }

    if (/^(?:[-*]\s+)?NO_QUESTIONS\b/i.test(line)) {
      hasTopLevelItem = false;
      continue;
    }
    if (RESOLVED_TAG_RE.test(line)) {
      hasTopLevelItem = true;
      continue;
    }
    if (/\[OPEN\]/i.test(line)) {
      count += 1;
      hasTopLevelItem = true;
      continue;
    }
    if (/^(?:[-*]\s+|\d+[.)]\s+|Q\d+\b[.:)\-\s])/i.test(line)) {
      count += 1;
      hasTopLevelItem = true;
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
  const rawQuestionCountField = obj.question_count ?? obj.questionCount;
  const rawBlockingCountField = obj.blocking_count ?? obj.blockingCount;
  const hasStructuredFields =
    typeof obj.no_questions === 'boolean' ||
    typeof obj.noQuestions === 'boolean' ||
    isNonNegativeFiniteNumber(rawQuestionCountField) ||
    isNonNegativeFiniteNumber(rawBlockingCountField) ||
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
  const questionCount = Math.max(
    isNonNegativeFiniteNumber(rawQuestionCountField) ? Math.trunc(rawQuestionCountField) : 0,
    questions.length,
  );
  const blockingFromList = questions.filter((q) => q.blocking).length;
  const blockingCount = Math.max(
    isNonNegativeFiniteNumber(rawBlockingCountField) ? Math.trunc(rawBlockingCountField) : 0,
    blockingFromList,
  );
  let noQuestions = rawNo === true || (rawNo === undefined && questionCount === 0 && blockingCount === 0);
  if (noQuestions && (questionCount > 0 || blockingCount > 0 || questions.length > 0)) {
    warnings.push('no_questions=true contradicted non-zero question counts; treating as unresolved');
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

function extractBalancedJsonObjects(text) {
  const results = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

/**
 * Extract the DeepSeek refine-ask structured JSON summary from reply text.
 * Priority: last fenced JSON block -> whole trimmed JSON -> last single-line JSON -> last balanced JSON object.
 * Falls back to the legacy NO_QUESTIONS text convention when no valid JSON is present.
 */
export function parseRefineAskResult(replyText = '', planText = '') {
  const raw = String(replyText || '');
  const candidates = [];

  const fenced = [];
  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    fenced.push(match[1].trim());
  }
  candidates.push(...fenced.reverse());

  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }

  const singleLines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'));
  candidates.push(...singleLines.reverse());

  const balanced = extractBalancedJsonObjects(raw);
  candidates.push(...balanced.reverse());

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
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

function normalizePlanForCompare(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trimEnd();
}

function planWithoutOpenQuestionsSection(planText) {
  const parsed = splitMarkdownH2(planText);
  return normalizePlanForCompare(
    joinMarkdownH2({
      eol: parsed.eol,
      preamble: parsed.preamble,
      sections: parsed.sections.filter((s) => !OPEN_QUESTIONS_HEADING_RE.test(s.heading)),
    }),
  );
}

function insertOpenQuestionsSection(sections, qaSection) {
  const lockedIdx = sections.findIndex((s) => LOCKED_PLAN_HEADING_RE.test(s.heading));
  const copy = [...sections];
  if (lockedIdx >= 0) {
    copy.splice(lockedIdx, 0, qaSection);
  } else {
    const replanIdx = copy.findIndex((s) => REPLAN_LOG_HEADING_RE.test(s.heading));
    if (replanIdx >= 0) copy.splice(replanIdx, 0, qaSection);
    else copy.push(qaSection);
  }
  return copy;
}

/**
 * Deterministic guard: keep edits to `## Open Questions (Q&A)` (including adding the section if missing)
 * while restoring every other plan section from the pre-refine snapshot.
 */
export function enforceOpenQuestionsOnlyEdit(beforePlan, afterPlan) {
  const before = String(beforePlan ?? '');
  const after = String(afterPlan ?? '');
  if (normalizePlanForCompare(before) === normalizePlanForCompare(after)) {
    return { plan: before, changed: false, qaChanged: false, outOfScope: false };
  }

  const beforeParsed = splitMarkdownH2(before);
  const afterParsed = splitMarkdownH2(after);
  const beforeQa = beforeParsed.sections.find((s) => OPEN_QUESTIONS_HEADING_RE.test(s.heading));
  const afterQa = afterParsed.sections.find((s) => OPEN_QUESTIONS_HEADING_RE.test(s.heading));
  const outOfScope = planWithoutOpenQuestionsSection(before) !== planWithoutOpenQuestionsSection(after);

  if (!afterQa) {
    return { plan: before, changed: false, qaChanged: false, outOfScope: true };
  }

  if (!beforeQa) {
    const qaLines = afterQa.lines.length > 0 && afterQa.lines.at(-1) === '' ? afterQa.lines : [...afterQa.lines, ''];
    const merged = {
      eol: beforeParsed.eol,
      preamble: beforeParsed.preamble,
      sections: insertOpenQuestionsSection(beforeParsed.sections, {
        heading: '## Open Questions (Q&A)',
        lines: qaLines,
      }),
    };
    return { plan: joinMarkdownH2(merged), changed: true, qaChanged: true, outOfScope };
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
  return { plan: joinMarkdownH2(merged), changed: qaChanged, qaChanged, outOfScope };
}

/**
 * Ensure standard skeleton sections exist in `.ai/plan.md` before refine starts.
 */
export function ensurePlanSkeleton(planText) {
  const source = String(planText ?? '');
  if (!source.trim()) return { plan: source, changed: false, addedSections: [] };
  const parsed = splitMarkdownH2(source);
  const addedSections = [];
  let sections = [...parsed.sections];

  if (!sections.some((s) => OPEN_QUESTIONS_HEADING_RE.test(s.heading))) {
    sections = insertOpenQuestionsSection(sections, {
      heading: '## Open Questions (Q&A)',
      lines: [''],
    });
    addedSections.push('## Open Questions (Q&A)');
  }
  if (!sections.some((s) => REPLAN_LOG_HEADING_RE.test(s.heading))) {
    sections.push({
      heading: '## Replan Log',
      lines: [''],
    });
    addedSections.push('## Replan Log');
  }

  if (addedSections.length === 0) {
    return { plan: source, changed: false, addedSections: [] };
  }
  return {
    plan: joinMarkdownH2({ ...parsed, sections }),
    changed: true,
    addedSections,
  };
}

function findMissingScopePaths(cwd, planText) {
  if (!cwd) return [];
  const scope = extractMarkdownSection(planText, /^scope\b/i);
  if (!scope) return [];
  const missing = [];
  const seen = new Set();
  for (const rawLine of scope.split(/\r?\n/)) {
    if (NEW_FILE_HINT_RE.test(rawLine)) continue;
    for (const match of rawLine.matchAll(/`([^`\r\n]+)`/g)) {
      const token = match[1].trim().replace(/:\d+(?:-\d+)?$/, '');
      if (!token || token.includes('*') || token.includes('?') || token.includes('<') || token.includes(' ')) continue;
      if (/^(?:https?:|mailto:|--)/i.test(token)) continue;
      if (!token.includes('/') && !token.includes('\\') && !/\.[a-zA-Z0-9]{1,8}$/.test(token)) continue;
      if (path.isAbsolute(token) || seen.has(token)) continue;
      seen.add(token);
      if (!fs.existsSync(path.join(cwd, token))) {
        missing.push(token);
      }
    }
  }
  return missing;
}

/**
 * Zero-cost local pre-flight check run right before Stage 2 refine.
 */
export function preflightPlan(cwd, planText, config = null) {
  const skeleton = ensurePlanSkeleton(planText);
  const missingFiles = findMissingScopePaths(cwd, skeleton.plan);
  const verifyReady = isVerifyReady(skeleton.plan, config);
  const lockedPlanReady = hasRealLockedPlan(skeleton.plan);
  const notes = [];
  if (missingFiles.length > 0) {
    notes.push(`Scope references possibly missing file(s): ${missingFiles.slice(0, 6).join(', ')}`);
  }
  if (!verifyReady) {
    notes.push('Verify Commands section is missing, placeholder-only, or contains TODO/TBD');
  }
  if (!lockedPlanReady) {
    notes.push('Locked Plan section is empty or still contains placeholders');
  }
  return {
    plan: skeleton.plan,
    changed: skeleton.changed,
    addedSections: skeleton.addedSections,
    missingFiles,
    verifyReady,
    lockedPlanReady,
    notes,
  };
}

function normalizeQuestionTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministically append structured refine questions into `## Open Questions (Q&A)`.
 * Assigns non-conflicting stable `Q<n>` IDs and skips duplicate IDs or titles.
 */
export function appendQuestionsToPlan(
  planText,
  questions = [],
  { autoDefault = false, markNoQuestions = false } = {},
) {
  const skeleton = ensurePlanSkeleton(planText);
  const parsed = splitMarkdownH2(skeleton.plan);
  const qaIdx = parsed.sections.findIndex((s) => OPEN_QUESTIONS_HEADING_RE.test(s.heading));
  if (qaIdx < 0) {
    return { plan: skeleton.plan, changed: skeleton.changed, addedCount: 0, autoDefaultedCount: 0, addedIds: [] };
  }

  const qaLines = [...parsed.sections[qaIdx].lines];
  let maxQNum = 0;
  const existingIds = new Set();
  const existingLinesNorm = new Set();

  let fence = null;
  for (const rawLine of qaLines) {
    const nextFence = stepFenceState(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    existingLinesNorm.add(normalizeQuestionTitle(trimmed));
    const qMatch = trimmed.match(/^(?:[-*]\s+|\d+[.)]\s+)?(Q(\d+))\b/i);
    if (qMatch) {
      existingIds.add(qMatch[1].toUpperCase());
      maxQNum = Math.max(maxQNum, Number(qMatch[2]));
    }
  }

  const linesToAppend = [];
  const addedIds = [];
  let autoDefaultedCount = 0;

  // Strip trailing blank lines before appending cleanly
  while (qaLines.length > 0 && qaLines.at(-1).trim() === '') {
    qaLines.pop();
  }

  for (const q of Array.isArray(questions) ? questions : []) {
    const title = String(q?.title || '').trim();
    if (!title) continue;
    const normTitle = normalizeQuestionTitle(title);
    if ([...existingLinesNorm].some((line) => normTitle.length >= 6 && line.includes(normTitle))) {
      continue;
    }

    let id = String(q.id || '').trim().toUpperCase();
    const idMatch = id.match(/^Q(\d+)$/);
    if (!id || !idMatch || existingIds.has(id)) {
      maxQNum += 1;
      id = `Q${maxQNum}`;
    } else {
      maxQNum = Math.max(maxQNum, Number(idMatch[1]));
    }
    existingIds.add(id);
    addedIds.push(id);

    const isAutoDefaulted = autoDefault && q.blocking === false;
    if (isAutoDefaulted) {
      autoDefaultedCount += 1;
      linesToAppend.push(`- ${id} [AUTO-DEFAULT] (non-blocking): ${title}`);
    } else {
      linesToAppend.push(`- ${id} [OPEN] (${q.blocking === false ? 'non-blocking' : 'blocking'}): ${title}`);
    }
    if (q.evidence) {
      linesToAppend.push(`  - Evidence: ${q.evidence}`);
    }
    if (q.proposedDefault) {
      linesToAppend.push(
        isAutoDefaulted
          ? `  - Applied default: ${q.proposedDefault}`
          : `  - Proposed default: ${q.proposedDefault}`,
      );
    }
  }

  let addedNoQuestions = false;
  if (
    markNoQuestions &&
    linesToAppend.length === 0 &&
    !qaLines.some((line) => /^\s*(?:[-*]\s+)?NO_QUESTIONS\s*$/i.test(line))
  ) {
    linesToAppend.push('- NO_QUESTIONS');
    addedNoQuestions = true;
  }

  if (linesToAppend.length === 0) {
    return {
      plan: skeleton.plan,
      changed: skeleton.changed,
      addedCount: 0,
      autoDefaultedCount: 0,
      addedIds: [],
    };
  }

  const nextQaLines = [...qaLines, ...linesToAppend, ''];
  const nextSections = parsed.sections.map((section, idx) =>
    idx === qaIdx ? { ...section, lines: nextQaLines } : section,
  );
  return {
    plan: joinMarkdownH2({ ...parsed, sections: nextSections }),
    changed: true,
    addedCount: addedIds.length,
    autoDefaultedCount,
    addedIds,
    addedNoQuestions,
  };
}

/**
 * Produce a compact unified-like diff between two versions of `.ai/plan.md`.
 * Pure JS (no git needed because `.ai/` is excluded from git).
 */
export function buildPlanDiffText(beforeText, afterText, maxChars = 12_000) {
  const a = String(beforeText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(afterText ?? '').replace(/\r\n/g, '\n').split('\n');
  if (a.join('\n') === b.join('\n')) return '';

  const lines = [];
  if (a.length * b.length <= 250_000) {
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push(`- ${a[i]}`);
        i += 1;
      } else {
        lines.push(`+ ${b[j]}`);
        j += 1;
      }
    }
    while (i < a.length) {
      lines.push(`- ${a[i]}`);
      i += 1;
    }
    while (j < b.length) {
      lines.push(`+ ${b[j]}`);
      j += 1;
    }
  } else {
    // Fallback for unusually large plans: section-level changed headings summary
    const beforeMap = new Map(splitMarkdownH2(beforeText).sections.map((s) => [s.heading, s.lines.join('\n')]));
    const afterMap = new Map(splitMarkdownH2(afterText).sections.map((s) => [s.heading, s.lines.join('\n')]));
    for (const [heading, body] of afterMap.entries()) {
      if (!beforeMap.has(heading)) lines.push(`+ ${heading} (added section)`);
      else if (beforeMap.get(heading) !== body) lines.push(`~ ${heading} (updated section)`);
    }
    for (const heading of beforeMap.keys()) {
      if (!afterMap.has(heading)) lines.push(`- ${heading} (removed section)`);
    }
  }

  let out = lines.join('\n');
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars)}\n... [truncated] ...`;
  }
  return out;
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
    `- **Refine Unresolved Warning**: ${
      state.refineUnresolvedWarning
        ? [
            state.refineUnresolvedWarning.remainingOpenCount > 0
              ? `${state.refineUnresolvedWarning.remainingOpenCount} open item(s)`
              : null,
            state.refineUnresolvedWarning.lockedPlanReady === false ? 'Locked Plan incomplete' : null,
            state.refineUnresolvedWarning.verifyReady === false ? 'Verify Commands missing/placeholder' : null,
            state.refineUnresolvedWarning.needsHuman ? 'needs human input' : null,
          ]
            .filter(Boolean)
            .join(', ') || 'unresolved refine state'
        : 'none'
    }`,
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
      if (info.autoDefaultedCount) extra.push(`autoDefaulted=${info.autoDefaultedCount}`);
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
    state.sessions = { coderRefine: null, ...state.sessions };
    state.refineNeedsHuman = null;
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
        const beforePlanFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        const res = await callAgy({
          stageLabel: 'plan',
          prompt: PROMPTS.neoInitialPlan(),
        });
        const afterPlanFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        if (beforePlanFingerprint && afterPlanFingerprint && beforePlanFingerprint !== afterPlanFingerprint) {
          throw createTypedError(
            'Neo modified repository files outside .ai/ during initial planning; refusing to continue. Inspect `git status`, restore source files, and run `duoflow --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }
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
    let preflightNotes = [];
    const refinePrevPlanPath = path.join(cwd, '.ai', 'refine-prev-plan.md');
    const refinePlanDiffPath = path.join(cwd, '.ai', 'refine-plan.diff');
    if (config.maxRefineRounds > 0 && !state.refineLocked && fs.existsSync(planPath)) {
      const preflight = preflightPlan(cwd, fs.readFileSync(planPath, 'utf8'), config);
      if (preflight.changed) {
        fs.writeFileSync(planPath, preflight.plan, 'utf8');
        logger.info(`[preflight] Added missing plan section(s): ${preflight.addedSections.join(', ')}`);
      }
      preflightNotes = preflight.notes;
      for (const note of preflightNotes) {
        logger.warn(`[preflight] ${note}`);
      }
    }

    for (let round = 1; round <= config.maxRefineRounds; round += 1) {
      if (state.refineLocked) break;

      const askStep = `refine_${round}_coder`;
      const ansStep = `refine_${round}_neo`;

      if (!isDone(askStep)) {
        setProgress(askStep, `[2/6] DeepSeek 方案细化与提问 (Round ${round}/${config.maxRefineRounds})`);
        const beforePlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        let hasPlanDiff = false;
        if (round > 1 && fs.existsSync(refinePrevPlanPath) && beforePlan) {
          const prevPlan = fs.readFileSync(refinePrevPlanPath, 'utf8');
          const diffText = buildPlanDiffText(prevPlan, beforePlan);
          if (diffText) {
            fs.writeFileSync(refinePlanDiffPath, `${diffText}\n`, 'utf8');
            hasPlanDiff = true;
          }
        }
        const reuseRefineSession = round > 1 ? state.sessions.coderRefine || null : null;
        const beforeFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        const res = await callOpencode({
          stageLabel: askStep,
          sessionKey: 'coderRefine',
          prompt: PROMPTS.coderRefine(round, config.maxRefineRounds, {
            mode: state.mode || mode,
            preflightNotes,
            hasPlanDiff,
            resumedSession: Boolean(reuseRefineSession),
          }),
          initialSessionId: reuseRefineSession,
          title: `DuoFlow refine-ask #${round}`,
        });
        const afterFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        if (beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint) {
          if (beforePlan && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforePlan) {
            fs.writeFileSync(planPath, beforePlan, 'utf8');
            logger.warn(`[${askStep}] Restored .ai/plan.md to pre-refine snapshot before halting.`);
          }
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
        let planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : guard.plan;
        const ask = parseRefineAskResult(res.text, planText);
        for (const warning of ask.warnings || []) {
          logger.warn(`[${askStep}] ${warning}`);
        }

        const noQuestions = ask.noQuestions;
        const preAppendOpenCount = countOpenQuestions(planText);
        const lockedPlanReady = hasRealLockedPlan(planText);
        const verifySectionReady = isVerifyReady(planText, config);
        const canAutoDefaultEarlyLock =
          ask.source === 'json' &&
          !noQuestions &&
          ask.blockingCount === 0 &&
          ask.questions.length > 0 &&
          preAppendOpenCount === 0 &&
          lockedPlanReady &&
          verifySectionReady;

        let autoDefaultedCount = 0;
        if (ask.source === 'json') {
          const appended = appendQuestionsToPlan(planText, ask.questions, {
            autoDefault: canAutoDefaultEarlyLock,
            markNoQuestions: noQuestions && preAppendOpenCount === 0,
          });
          if (appended.changed) {
            planText = appended.plan;
            fs.writeFileSync(planPath, planText, 'utf8');
            autoDefaultedCount = appended.autoDefaultedCount;
            if (appended.addedCount > 0) {
              logger.info(
                `[${askStep}] Harness recorded ${appended.addedCount} question(s) into ## Open Questions (Q&A) (${appended.addedIds.join(', ')}${autoDefaultedCount ? `, ${autoDefaultedCount} auto-defaulted` : ''}).`,
              );
            }
          }
        }

        const actualOpenQuestions = countOpenQuestions(planText);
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
          ...(autoDefaultedCount > 0 ? { autoDefaultedCount } : {}),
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
        if (canAutoDefaultEarlyLock && actualOpenQuestions === 0) {
          logger.ok(
            `DeepSeek reported only non-blocking refinement(s) (blocking=0) and plan is ready — auto-defaulting ${autoDefaultedCount} item(s) and locking early after round ${round}`,
          );
          state.refineLocked = true;
          recordStepResult(state, ansStep, {
            skipped: true,
            reason: 'non_blocking_auto_default_early_lock',
            autoDefaultedCount,
          });
          saveState(cwd, state);
          break;
        }
        if (noQuestions) {
          logger.warn(
            `[${askStep}] Early lock rejected (lockedPlan=${lockedPlanReady}, verifyReady=${verifySectionReady}, openQuestions=${actualOpenQuestions}) — asking Neo to finalize.`,
          );
        }
        saveState(cwd, state);
      }

      if (!state.refineLocked && !isDone(ansStep)) {
        setProgress(ansStep, `[2/6] Neo 解答并收敛定稿 (Round ${round}/${config.maxRefineRounds})`);
        const beforeAnswerPlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        if (beforeAnswerPlan) {
          fs.writeFileSync(refinePrevPlanPath, beforeAnswerPlan, 'utf8');
        }
        const beforeAnswerFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        const res = await callAgy({
          stageLabel: ansStep,
          prompt: PROMPTS.neoRefineAnswer(round, config.maxRefineRounds),
          schemaName: `refine-answer-r${round}`,
          schemaObj: REFINE_ANSWER_SCHEMA,
        });
        const afterAnswerFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function' ? git.getWorkingTreeFingerprint(cwd) : null;
        if (beforeAnswerFingerprint && afterAnswerFingerprint && beforeAnswerFingerprint !== afterAnswerFingerprint) {
          if (beforeAnswerPlan && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforeAnswerPlan) {
            fs.writeFileSync(planPath, beforeAnswerPlan, 'utf8');
            logger.warn(`[${ansStep}] Restored .ai/plan.md to pre-answer snapshot before halting.`);
          }
          throw createTypedError(
            'Neo modified repository files outside .ai/ during refine-answer; refusing to continue. Inspect `git status`, restore source files, and run `duoflow --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }

        const answerOut = res.structuredOutput || {};
        const planAfterAnswer = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const actualOpenCount = countOpenQuestions(planAfterAnswer);
        const rawReportedOpen = answerOut.open_count;
        const reportedOpenCount = isNonNegativeFiniteNumber(rawReportedOpen)
          ? Math.trunc(rawReportedOpen)
          : null;
        const remainingOpenCount = Math.max(actualOpenCount, reportedOpenCount ?? 0);
        const lockedPlanReady = hasRealLockedPlan(planAfterAnswer);
        const verifyReady = isVerifyReady(planAfterAnswer, config);
        const needsHuman = Boolean(answerOut.needs_human);
        const isFinalRound = round >= config.maxRefineRounds;
        const wantsLocked = Boolean(answerOut.locked);
        const locked = !needsHuman && remainingOpenCount === 0 && lockedPlanReady && verifyReady && (wantsLocked || isFinalRound);

        if (needsHuman) {
          state.refineNeedsHuman = {
            round,
            remainingOpenCount,
            summary: answerOut.summary ?? 'Human decision required on open questions in .ai/plan.md',
            at: new Date().toISOString(),
          };
          state.refineUnresolvedWarning = {
            round,
            remainingOpenCount,
            actualOpenCount,
            reportedOpenCount,
            needsHuman: true,
            at: new Date().toISOString(),
          };
          saveState(cwd, state);
          if (answerOut.summary) {
            logger.warn(`  [Neo refine] ${answerOut.summary}`);
          }
          const err = new Error(
            `Neo requested human input during refine round ${round}: ${state.refineNeedsHuman.summary}. Resolve [OPEN] items in .ai/plan.md and run \`duoflow --resume\`.`,
          );
          err.needsHuman = true;
          err.retryable = false;
          throw err;
        }

        if (!locked && wantsLocked) {
          logger.warn(
            `[${ansStep}] Neo reported locked=true but plan is not ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}) — keeping refine unlocked.`,
          );
        }
        if (!locked && isFinalRound) {
          logger.warn(
            `[${ansStep}] Refine final round still not fully ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}); proceeding to implement with warning.`,
          );
        }
        state.refineLocked = locked;
        state.refineNeedsHuman = null;
        if (locked) {
          state.refineUnresolvedWarning = null;
        } else if (isFinalRound) {
          state.refineUnresolvedWarning = {
            round,
            remainingOpenCount,
            actualOpenCount,
            reportedOpenCount,
            lockedPlanReady,
            verifyReady,
            at: new Date().toISOString(),
          };
        }
        recordStepResult(state, ansStep, {
          runner: 'agy',
          durationSec: res.durationSec,
          usage: res.usage,
          conversationId: res.conversationId,
          locked,
          lockedPlanReady,
          verifyReady,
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
    state.status = err.needsHuman ? 'needs_human' : err.circuitBroken ? 'circuit_broken' : 'failed';
    state.error = {
      step: state.currentStep,
      message: err.message,
      at: new Date().toISOString(),
    };
    saveState(cwd, state);

    const icon = err.needsHuman ? '🙋' : err.circuitBroken ? '⛔' : '❌';
    const label = err.needsHuman ? '🙋 等待人工确认' : err.circuitBroken ? '⛔ 校验熔断' : '❌ 流程中断';
    syncOrcaBadge({
      icon,
      comment: `${label} (${state.currentStep || 'init'}) · 运行 duoflow --resume 续跑`,
      workspaceStatus: 'in-progress',
      unread: true,
    });
    logger.err(`${label} at step "${state.currentStep}": ${err.message}`);
    logger.info(
      err.needsHuman
        ? 'Answer the [OPEN] items in .ai/plan.md and run `duoflow --resume` to continue.'
        : 'Fix the issue and run `duoflow --resume` to continue from this checkpoint.',
    );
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
