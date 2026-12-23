import {
  extractMarkdownSection,
  inspectVerifyCommandsSection,
  joinMarkdownH2,
  splitMarkdownH2,
  stepFenceState,
} from '../verify.mjs';

export const OPEN_QUESTIONS_HEADING_RE = /^##\s+open\s+questions\b/i;
export const LOCKED_PLAN_HEADING_RE = /^##\s+locked\s+plan$/i;
export const REPLAN_LOG_HEADING_RE = /^##\s+replan\s+log$/i;
export const UNRESOLVED_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;
export const RESOLVED_TAG_RE = /\[(?:RESOLVED|AUTO-DEFAULT)\]/i;
export const NEW_FILE_HINT_RE = /\b(?:new|create|created|add|added|generate)\b|新建|新增|创建|生成/i;

export function isNonNegativeFiniteNumber(value) {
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

export function normalizeRefineAskObject(obj) {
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

export function extractBalancedJsonObjects(text) {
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


export function normalizePlanForCompare(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trimEnd();
}

export function planWithoutOpenQuestionsSection(planText) {
  const parsed = splitMarkdownH2(planText);
  return normalizePlanForCompare(
    joinMarkdownH2({
      eol: parsed.eol,
      preamble: parsed.preamble,
      sections: parsed.sections.filter((s) => !OPEN_QUESTIONS_HEADING_RE.test(s.heading)),
    }),
  );
}

export function insertOpenQuestionsSection(sections, qaSection) {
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
