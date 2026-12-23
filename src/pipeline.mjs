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

const PROTECTED_CODER_AI_FILES = ['plan.md', 'review-1.md', 'review-2.md', 'review-3.md'];

function resolveProtectedSnapshotEntry(cwd, entry) {
  if (entry && typeof entry === 'object') {
    const full = entry.full
      ? path.isAbsolute(String(entry.full))
        ? path.resolve(String(entry.full))
        : path.resolve(cwd, String(entry.full))
      : entry.name
        ? path.resolve(cwd, '.ai', String(entry.name))
        : null;
    if (!full) return null;
    let name = entry.name ? String(entry.name) : null;
    if (!name) {
      const rel = path.relative(cwd, full);
      name = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : full;
    }
    return { ...entry, name, full };
  }
  const clean = String(entry || '').trim();
  if (!clean) return null;
  if (path.isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean)) {
    const full = path.resolve(clean);
    const rel = path.relative(cwd, full);
    const name = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : full;
    return { name, full };
  }
  const normalized = clean.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (normalized.includes('/')) {
    const full = path.resolve(cwd, normalized);
    const rel = path.relative(cwd, full);
    const name = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : normalized;
    return { name, full };
  }
  return { name: clean, full: path.join(cwd, '.ai', clean) };
}

function collectDirectorySnapshot(full, excludeDirs = []) {
  const items = [];
  const skipped = [];
  const excluded = new Set((excludeDirs || []).map((x) => String(x).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean));
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      skipped.push(current);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      const rel = path.relative(full, child).replace(/\\/g, '/');
      const top = rel.split('/')[0];
      if (excluded.has(top) || excluded.has(rel)) continue;
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile()) {
        let content = null;
        try {
          content = fs.readFileSync(child);
        } catch {
          content = null;
        }
        items.push({ rel, full: child, existed: true, content });
      }
    }
  };
  walk(full);
  return items;
}

/**
 * Snapshot `.ai` files that coder turns must never rewrite (plan + audit evidence + stage-specific inputs).
 * Also supports repo-relative/absolute paths, `{ name, full }` entries, and binary-safe read-only
 * directory entries `{ name, full, directory: true, excludeDirs: ['local'] }`.
 */
export function snapshotProtectedAiFiles(cwd, extraFiles = []) {
  const aiDir = path.join(cwd, '.ai');
  const entries = [];
  const seen = new Set();
  const add = (name, full, meta = {}) => {
    const key = full.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (meta.directory) {
      const exists = fs.existsSync(full);
      const items = exists ? collectDirectorySnapshot(full, meta.excludeDirs) : [];
      entries.push({
        name,
        full,
        exists,
        directory: true,
        excludeDirs: meta.excludeDirs || [],
        items,
      });
      return;
    }
    const exists = fs.existsSync(full);
    let content = null;
    if (exists) {
      try {
        if (fs.statSync(full).isFile()) content = fs.readFileSync(full);
      } catch {
        content = null;
      }
    }
    entries.push({
      name,
      full,
      exists,
      content,
    });
  };
  for (const name of PROTECTED_CODER_AI_FILES) {
    add(name, path.join(aiDir, name));
  }
  for (const extra of Array.isArray(extraFiles) ? extraFiles : []) {
    const resolved = resolveProtectedSnapshotEntry(cwd, extra);
    if (resolved) {
      add(resolved.name, resolved.full, {
        directory: Boolean(resolved.directory),
        excludeDirs: resolved.excludeDirs || [],
      });
    }
  }
  return entries;
}

/**
 * Restore any protected files/directories modified by a coder turn and return changed names.
 */
export function restoreProtectedAiFiles(cwd, snapshot, { logger = null, stageLabel = 'coder' } = {}) {
  const restored = [];
  const compareContent = (item, current) => {
    if (!item.exists) return current !== null;
    if (current === null) return true;
    if (Buffer.isBuffer(item.content)) {
      const buf = Buffer.isBuffer(current) ? current : Buffer.from(String(current), 'utf8');
      return !item.content.equals(buf);
    }
    return String(current) !== String(item.content);
  };
  for (const item of Array.isArray(snapshot) ? snapshot : []) {
    if (!item) continue;
    const full = item.full
      ? path.isAbsolute(String(item.full))
        ? item.full
        : path.resolve(cwd, String(item.full))
      : null;
    if (!full) continue;
    let displayName = item.name || '';
    if (!displayName) {
      const rel = path.relative(cwd, full);
      displayName = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : full;
    }
    if (item.directory) {
      const existsNow = fs.existsSync(full);
      if (!item.exists) {
        if (existsNow) {
          try {
            fs.rmSync(full, { recursive: true, force: true });
            restored.push(displayName);
          } catch {
            // ignore cleanup failure
          }
        }
        continue;
      }
      try {
        fs.mkdirSync(full, { recursive: true });
      } catch {
        // ignore mkdir failure below
      }
      let changed = false;
      const expectedRel = new Set();
      for (const entry of item.items || []) {
        expectedRel.add(entry.rel);
        const target = path.join(full, entry.rel);
        let current = null;
        try {
          if (fs.existsSync(target) && fs.statSync(target).isFile()) current = fs.readFileSync(target);
        } catch {
          current = null;
        }
        if (compareContent(entry, current)) {
          try {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, entry.content || Buffer.alloc(0));
            restored.push(`${displayName}/${entry.rel}`);
            changed = true;
          } catch {
            // ignore restore failure
          }
        }
      }
      // Remove extra files created under protected directory during the stage.
      const extraFiles = collectDirectorySnapshot(full, item.excludeDirs || []);
      for (const extra of extraFiles) {
        if (expectedRel.has(extra.rel)) continue;
        try {
          fs.unlinkSync(extra.full);
          restored.push(`${displayName}/${extra.rel}`);
          changed = true;
        } catch {
          // ignore unlink failure
        }
      }
      continue;
    }
    const existsNow = fs.existsSync(full);
    const current = existsNow ? fs.readFileSync(full) : null;
    const changed = compareContent(item, current);
    if (!changed) continue;
    if (item.exists) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.isBuffer(item.content) ? item.content : String(item.content ?? ''), 'utf8');
    } else {
      try {
        if (existsNow) fs.unlinkSync(full);
      } catch {
        // ignore cleanup failure
      }
    }
    restored.push(displayName);
  }
  if (restored.length > 0 && logger) {
    logger.warn(
      `[${stageLabel}] Coder modified protected harness file(s); restored from pre-call snapshot: ${restored.join(', ')}`,
    );
  }
  return restored;
}

/**
 * Decide whether the corresponding review explicitly requests a live cases file update.
 * Supports `path:line` findings pointing at the cases file or explicit "Update <casesRelPath>" /
 * "Test Cases File" update findings. Negative instructions ("do not edit ...") are ignored.
 */
export function reviewRequestsCasesUpdate(reviewText, casesRelPath) {
  const text = String(reviewText || '');
  const rel = String(casesRelPath || '').replace(/\\/g, '/').replace(/^\.\/+/, '').trim();
  if (!text.trim() || !rel) return false;
  const stripped = stripFencedCodeBlocks(text).replace(/\\/g, '/');
  if (!stripped.trim()) return false;
  const OPEN_FINDING_SECTION_RE = /^(?:blocking\s+issues|recommended\s+improvements|remaining\s+issues)\b/i;
  const STANDARD_REVIEW_SECTION_RE =
    /^(?:blocking\s+issues|recommended\s+improvements|remaining\s+issues|verification\b|verdict)\b/i;
  const parsed = splitMarkdownH2(stripped);
  const hasStandardReviewSections = parsed.sections.some((section) =>
    STANDARD_REVIEW_SECTION_RE.test(section.heading.replace(/^##\s+/, '').trim()),
  );
  const scopedText = hasStandardReviewSections
    ? parsed.sections
        .filter((section) => OPEN_FINDING_SECTION_RE.test(section.heading.replace(/^##\s+/, '').trim()))
        .map((section) => [section.heading, ...section.lines].join('\n'))
        .join('\n')
    : stripped;
  if (!scopedText.trim()) return false;
  const lowerRel = rel.toLowerCase();
  const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const actionRe =
    /\b(?:update|revise|add|fix|missing|outdated|stale|drift|align|cover|coverage|remove|replace)\b|更新|补充|修改|补齐|新增|缺失|过期|不一致|漂移|覆盖/i;
  const negativeRe =
    /\b(?:do not|don't|must not|never|cannot|should not|shouldn't)\s+(?:edit|modify|update|change|touch|alter|rewrite)\b|\b(?:no changes?|no updates?|no edits?|no action|no drift|no missing|no (?:coverage )?gaps?|not required|not needed|nothing to (?:update|change|fix)|no update|already (?:aligned|consistent|covered|accurate|up to date)|(?:is|are|looks?|appears?)\s+(?:good|complete|accurate|aligned|consistent|up to date))\b|(?:不得|禁止|不要|无需|不需要|不用|不必|无须)\s*(?:修改|更新|编辑|改动|更改|变更|动)|无(?:变化|漂移|缺失|覆盖缺口)|没有(?:变化|漂移|缺失|覆盖缺口)/i;
  const pathLineRe = new RegExp(`${escaped}\\s*:\\s*\\d+`, 'i');
  if (pathLineRe.test(scopedText)) {
    const lines = scopedText.split(/\r?\n/).filter((l) => pathLineRe.test(l));
    if (lines.some((line) => !negativeRe.test(line))) return true;
  }
  for (const rawLine of scopedText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (negativeRe.test(line)) continue;
    const mentionsPath =
      lower.includes(lowerRel) ||
      new RegExp(escaped, 'i').test(line);
    const mentionsTestCasesField = /test\s+cases\s+file/i.test(line);
    if ((mentionsPath || mentionsTestCasesField) && actionRe.test(line)) {
      return true;
    }
  }
  return false;
}

function validateUpdatedCasesFile(cwd, config, planText) {
  const check = inspectLiveVerificationPlan(planText || '', { cwd, config });
  const casesFileStillExists = Boolean(check.casesFileExists && check.casesFileAbsPath);
  const invalid =
    !casesFileStillExists ||
    check.casesFileInvalid ||
    check.casesFileConflict ||
    check.casesFileMissing ||
    check.casesFileUnreadable ||
    (check.duplicateCaseIds || []).length > 0 ||
    (check.requiredInputsErrors || []).length > 0 ||
    (check.secretWarnings || []).length > 0 ||
    (check.casesFileMissingSurface || []).length > 0 ||
    check.coverage?.ok === false ||
    check.scopeAndroidUncovered;
  return { ok: !invalid, invalid };
}

function restoreCasesFileSnapshot(cwd, casesRelPath, beforeText) {
  const abs = path.resolve(cwd, casesRelPath);
  try {
    if (beforeText === null) {
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, beforeText, 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

function statusMentionsPath(statusShort, relPath) {
  if (!statusShort || !relPath) return false;
  const rel = String(relPath).replace(/\\/g, '/').replace(/^\.\/+/, '');
  return String(statusShort)
    .split(/\r?\n/)
    .some((line) => {
      const rest = line.length > 3 ? line.slice(3).trim() : line.trim();
      const normalized = rest.replace(/\\/g, '/');
      return (
        normalized === rel ||
        normalized === `"${rel}"` ||
        normalized.endsWith(` -> ${rel}`) ||
        normalized.endsWith(`/${rel}`)
      );
    });
}

function captureChangedPathsSnapshot(git, cwd, statusShort) {
  if (git && typeof git.getChangedFiles === 'function') {
    try {
      const files = git.getChangedFiles(cwd, { fromRef: null, toRef: null });
      if (Array.isArray(files)) {
        return new Set(
          files.map((file) => String(file || '').replace(/\\/g, '/').replace(/^\.\/+/, '')).filter(Boolean),
        );
      }
    } catch {
      // fall back to status text
    }
  }
  return statusShort || null;
}

function pathChangedBeforeCall(snapshot, relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!rel) return false;
  if (snapshot instanceof Set) return snapshot.has(rel);
  return statusMentionsPath(snapshot, rel);
}

function stripFencedCodeBlocks(text) {
  let fence = null;
  const kept = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const nextFence = stepFenceState(line, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function normalizeAuditVerdict(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .trim()
    .replace(/^[`*_"'\s]+|[`*_"'\s]+$/g, '')
    .toUpperCase();
  if (cleaned === 'APPROVE' || cleaned === 'RE_REVIEW') return cleaned;
  if (cleaned === 'RE-REVIEW' || cleaned === 'REREVIEW') return 'RE_REVIEW';
  return null;
}

function extractVerdictFromReviewText(text) {
  const raw = stripFencedCodeBlocks(String(text ?? ''));
  if (!raw.trim()) return null;
  // Prefer an explicit ## Verdict section first to avoid matching quotes in body prose.
  const section = extractMarkdownSection(raw, /^verdict$/i);
  if (section) {
    const directiveInSection = section.match(
      /(?:^|\n)\s*(?:[-*]\s+)?\*{0,2}VERDICT\*{0,2}\s*[:：]\s*\*{0,2}\s*(RE[_-]?REVIEW|APPROVE)\b/i,
    );
    if (directiveInSection) return normalizeAuditVerdict(directiveInSection[1]);
    const match = section.match(/\b(RE[_-]?REVIEW|APPROVE)\b/i);
    if (match) return normalizeAuditVerdict(match[1]);
  }
  const directiveRe =
    /(?:^|\n)\s*(?:[-*]\s+)?\*{0,2}VERDICT\*{0,2}\s*[:：]\s*\*{0,2}\s*(RE[_-]?REVIEW|APPROVE)\b/gi;
  let lastDirective = null;
  for (const match of raw.matchAll(directiveRe)) {
    lastDirective = match[1];
  }
  if (lastDirective) return normalizeAuditVerdict(lastDirective);
  const standalone = [...raw.matchAll(/^\s*(?:[-*]\s+)?\*{0,2}(RE[_-]?REVIEW|APPROVE)\*{0,2}\s*$/gim)].at(-1);
  if (standalone) return normalizeAuditVerdict(standalone[1]);
  return null;
}

/**
 * Parse severity tags (`[blocking]` / `[recommended]`) and stable finding IDs (`B1`, `B2-1`, `R1`...)
 * from non-fenced lines in a review markdown file.
 * For Audit 2/3, counts only findings outside `## Verification ...` so verified Audit 1 items are not double-counted.
 */
export function countReviewFindings(reviewText) {
  const stripped = stripFencedCodeBlocks(String(reviewText ?? ''));
  if (!stripped.trim()) {
    return {
      blockingCount: 0,
      recommendedCount: 0,
      actionItemsCount: 0,
      blockingIds: [],
      recommendedIds: [],
      allIds: [],
    };
  }
  const parsed = splitMarkdownH2(stripped);
  const targetSections = parsed.sections.filter((s) => !/^##\s+verification\b/i.test(s.heading));
  const body =
    targetSections.length > 0
      ? targetSections.map((s) => s.lines.join('\n')).join('\n')
      : parsed.sections.length === 0
        ? stripped
        : '';

  const blockingIds = [];
  const recommendedIds = [];
  let blockingCount = 0;
  let recommendedCount = 0;
  const seenIds = new Set();

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^(?:[-*]\s+|\d+[.)]\s+|###\s+)/.test(line)) continue;
    const isBlocking = /\[blocking\]/i.test(line);
    const isRecommended = /\[recommended\]/i.test(line);
    if (!isBlocking && !isRecommended) continue;

    const idMatch = line.match(/\b([BR](?:\d+-\d+|\d+))\b/);
    const id = idMatch ? idMatch[1].toUpperCase() : null;
    if (isBlocking) {
      blockingCount += 1;
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        blockingIds.push(id);
      }
    } else if (isRecommended) {
      recommendedCount += 1;
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        recommendedIds.push(id);
      }
    }
  }

  return {
    blockingCount,
    recommendedCount,
    actionItemsCount: blockingCount + recommendedCount,
    blockingIds,
    recommendedIds,
    allIds: [...blockingIds, ...recommendedIds],
  };
}

/**
 * Verify that `.ai/fix-N-response.md` addresses every blocking finding ID from the prior audit.
 */
export function checkFixResponseCoverage(responsePath, requiredIds = []) {
  const ids = (Array.isArray(requiredIds) ? requiredIds : []).filter(Boolean);
  const exists = Boolean(responsePath && fs.existsSync(responsePath));
  if (!exists) {
    return { exists: false, missingIds: ids, respondedIds: [] };
  }
  const content = stripFencedCodeBlocks(fs.readFileSync(responsePath, 'utf8'));
  const respondedIds = [];
  const missingIds = [];
  for (const id of ids) {
    const re = new RegExp(`\\[(?:fixed|not_fixed|conflict)\\][^\\n]*\\b${id}\\b|\\b${id}\\b[^\\n]*\\[(?:fixed|not_fixed|conflict)\\]`, 'i');
    if (re.test(content)) {
      respondedIds.push(id);
    } else {
      missingIds.push(id);
    }
  }
  return { exists: true, missingIds, respondedIds };
}

function extractScopePatternsFromPlan(planText) {
  const scope = extractMarkdownSection(planText, /^scope\b/i);
  if (!scope) return [];
  const tokens = new Set();
  for (const rawLine of scope.split(/\r?\n/)) {
    for (const match of rawLine.matchAll(/`([^`\r\n]+)`/g)) {
      const token = match[1]
        .trim()
        .replace(/\\/g, '/')
        .replace(/:\d+(?:-\d+)?$/, '')
        .replace(/^\.\//, '');
      if (!token || token.includes(' ') || /^(?:https?:|mailto:|--)/i.test(token)) continue;
      if (!token.includes('/') && !/\.[a-zA-Z0-9]{1,8}$/.test(token)) continue;
      tokens.add(token);
    }
  }
  return [...tokens];
}

function isFileMatchedByScope(relFile, scopePatterns) {
  const file = String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '');
  for (const rawPat of scopePatterns) {
    const pat = rawPat.replace(/\/+$/, '');
    if (!pat) continue;
    if (pat.includes('*')) {
      const escaped = pat
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*');
      if (new RegExp(`^${escaped}$`).test(file)) return true;
      continue;
    }
    if (file === pat || file.startsWith(`${pat}/`)) return true;
    if (!pat.includes('/') && path.posix.basename(file) === pat) return true;
  }
  return false;
}

/**
 * Zero-cost deterministic pre-audit context injected into `# Diff Context`.
 */
export function buildPreAuditContext({
  cwd,
  state,
  fromRef,
  toRef,
  verifyInfo = null,
  diffExcludes = [],
  changedFiles = null,
  missingResponseIds = [],
  humanEditNote = null,
  selfReviewExists = false,
  config = null,
} = {}) {
  const lines = [];
  if (verifyInfo) {
    if (verifyInfo.commands && verifyInfo.commands.length > 0) {
      lines.push(`Verify status: passed (${verifyInfo.commands.join(' && ')}) [source=${verifyInfo.source}]`);
    } else {
      lines.push(
        `Verify status: SKIPPED (source=${verifyInfo.source || 'none'}) — scrutinize types, syntax, and tests carefully`,
      );
    }
  }
  if (state?.startedDirty) {
    lines.push('Dirty Start Warning: workspace had uncommitted changes before Super-Orch started; diff may include pre-existing local edits');
  }
  if (humanEditNote) {
    lines.push(humanEditNote);
  }
  if (selfReviewExists) {
    lines.push('Self-review artifact present: `.ai/self-review.md` (check `## Not Changed (Rationale)` for deferred risks)');
  }
  if (Array.isArray(missingResponseIds) && missingResponseIds.length > 0) {
    lines.push(
      `Fix response warning: missing explicit status for prior blocking ID(s): ${missingResponseIds.join(', ')} — verify each closely`,
    );
  }
  const planPath = path.join(cwd, '.ai', 'plan.md');
  const planTextForContext = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
  if (Array.isArray(changedFiles) && changedFiles.length > 0 && planTextForContext) {
    const scopePatterns = extractScopePatternsFromPlan(planTextForContext);
    if (scopePatterns.length > 0) {
      const outOfScope = changedFiles.filter((f) => !isFileMatchedByScope(f, scopePatterns));
      if (outOfScope.length > 0) {
        lines.push(
          `Scope drift: ${outOfScope.length} modified file(s) outside \`## Scope & Files\`: ${outOfScope.slice(0, 10).join(', ')}${outOfScope.length > 10 ? ` ... (+${outOfScope.length - 10} more)` : ''}`,
        );
      } else {
        lines.push('Scope check: all modified files match `## Scope & Files`');
      }
    }
  }
  if (planTextForContext) {
    const liveInfo = inspectLiveVerificationPlan(planTextForContext, { cwd, config });
    if (liveInfo.enabled) {
      const casesFile = liveInfo.casesFileRelPath || liveInfo.testCasesFileRaw || '.ai/live-verify-cases.md';
      lines.push(`Live verification cases file: \`${casesFile}\``);
      const allCases = liveInfo.allCases || liveInfo.cases || [];
      const affected = Array.isArray(liveInfo.affectedSurfaces) ? liveInfo.affectedSurfaces : [];
      const passedSet = new Set(
        (Array.isArray(state?.liveVerifyProgress?.passedCases) ? state.liveVerifyProgress.passedCases : [])
          .map((id) => String(id || '').toUpperCase()),
      );
      const exemptions = Array.isArray(liveInfo.surfaceExemptions) ? liveInfo.surfaceExemptions : [];
      const surfaceParts = affected.map((surface) => {
        const planIds = allCases
          .filter((c) => String(c.surface || '').toLowerCase() === surface)
          .map((c) => c.id);
        const passedCount = planIds.filter((id) => passedSet.has(String(id).toUpperCase())).length;
        const exempt = exemptions.find(
          (e) => e && e.surface === surface && e.valid !== false && String(e.reason || '').trim(),
        );
        return `${surface}: passed=${passedCount}/${planIds.length}${planIds.length > 0 ? ` planned=${planIds.join(', ')}` : ''}${exempt ? ` (exempt: ${exempt.reason})` : ''}`;
      });
      if (surfaceParts.length > 0) {
        lines.push(`Live verification coverage summary (surface -> passed/planned): ${surfaceParts.join('; ')}`);
      }
      if (Array.isArray(changedFiles) && changedFiles.length > 0) {
        const diffSurfaces = detectSurfacesFromScope(cwd, changedFiles.join('\n'), planTextForContext);
        const missingCoverage = diffSurfaces.filter((surface) => {
          const exempt = exemptions.some(
            (e) => e && e.surface === surface && e.valid !== false && String(e.reason || '').trim(),
          );
          if (exempt) return false;
          const coveredCase = allCases.some(
            (c) => c.valid && String(c.surface || '').toLowerCase() === surface,
          );
          const listed = affected.includes(surface);
          return !listed || !coveredCase;
        });
        if (missingCoverage.length > 0) {
          lines.push(
            `Surface drift: actual diff changes ${missingCoverage.join(', ')} surface(s) with no planned E2E coverage or exemption (inspect cases file for missing/outdated cases)`,
          );
        } else if (diffSurfaces.length > 0) {
          lines.push(`Surface coverage check: actual diff surfaces (${diffSurfaces.join(', ')}) match Live Verification Plan coverage`);
        }
      }
    }
  }
  return lines;
}

function collectAuditJsonCandidates(text) {
  const raw = String(text ?? '');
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
  candidates.push(...extractBalancedJsonObjects(raw).reverse());
  return candidates;
}

/**
 * Deterministically parse an audit verdict from (in priority order):
 * structuredOutput -> JSON embedded in reply text -> `review-N.md` verdict -> fail-closed RE_REVIEW.
 * Counts are validated strictly (no Number() coercion of garbage) and mismatches are surfaced as warnings.
 */
export function parseAuditVerdict(res = {}, { reviewPath = null } = {}) {
  const warnings = [];
  const candidates = [];
  const structured = res?.structuredOutput;
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    candidates.push({ obj: structured, source: 'structured' });
  }
  const seen = new Set();
  for (const candidate of collectAuditJsonCandidates(res?.text || '')) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const obj = JSON.parse(candidate);
      if (
        obj &&
        typeof obj === 'object' &&
        !Array.isArray(obj) &&
        ('verdict' in obj || 'Verdict' in obj || 'blocking_count' in obj || 'action_items_count' in obj)
      ) {
        candidates.push({ obj, source: 'text-json' });
      }
    } catch {
      // try next candidate
    }
  }

  let dataObj = null;
  let verdict = null;
  let verdictSource = null;
  for (const candidate of candidates) {
    const normalized = normalizeAuditVerdict(candidate.obj.verdict ?? candidate.obj.Verdict);
    if (!normalized) continue;
    dataObj = candidate.obj;
    verdict = normalized;
    verdictSource = candidate.source;
    break;
  }

  let reviewText = '';
  if (reviewPath && fs.existsSync(reviewPath)) {
    try {
      reviewText = fs.readFileSync(reviewPath, 'utf8');
    } catch {
      reviewText = '';
    }
  }
  const reviewFileVerdict = extractVerdictFromReviewText(reviewText);
  const fileFindings = countReviewFindings(reviewText);
  let reviewVerdictMismatch = false;
  if (!verdict && reviewFileVerdict) {
    verdict = reviewFileVerdict;
    verdictSource = 'review-file';
  } else if (verdict && reviewFileVerdict && reviewFileVerdict !== verdict) {
    reviewVerdictMismatch = true;
    warnings.push(
      `Review file verdict (${reviewFileVerdict}) does not match authoritative verdict (${verdict}); keeping authoritative verdict`,
    );
  }
  if (!verdict) {
    verdict = 'RE_REVIEW';
    verdictSource = 'fallback';
    warnings.push(
      'Unable to parse an audit verdict from structured output, reply text, or review file; failing closed to RE_REVIEW',
    );
  }

  const pickField = (keys) => {
    if (!dataObj) return undefined;
    for (const key of keys) {
      if (dataObj[key] !== undefined && dataObj[key] !== null) return dataObj[key];
    }
    return undefined;
  };
  const rawBlocking = pickField(['blocking_count', 'blockingCount']);
  const rawActionItems = pickField(['action_items_count', 'actionItemsCount']);

  let blockingCount = 0;
  if (isNonNegativeFiniteNumber(rawBlocking)) {
    blockingCount = Math.trunc(rawBlocking);
  } else if (verdictSource === 'review-file') {
    blockingCount = fileFindings.blockingCount;
  } else if (rawBlocking !== undefined) {
    warnings.push(`Invalid blocking_count (${JSON.stringify(rawBlocking)}); using 0`);
  }

  // Fail-closed cross-check: if the review markdown itself lists [blocking] findings, never drop them to 0.
  if (fileFindings.blockingCount > blockingCount) {
    warnings.push(
      `Review file contains ${fileFindings.blockingCount} [blocking] finding(s), higher than reported blocking_count (${blockingCount}); raising blocking_count fail-closed`,
    );
    blockingCount = fileFindings.blockingCount;
  }

  let actionItemsCount;
  if (isNonNegativeFiniteNumber(rawActionItems)) {
    actionItemsCount = Math.trunc(rawActionItems);
  } else if (verdictSource === 'review-file' && fileFindings.actionItemsCount > 0) {
    actionItemsCount = fileFindings.actionItemsCount;
  } else {
    actionItemsCount = verdict === 'RE_REVIEW' ? 1 : 0;
    if (rawActionItems !== undefined) {
      warnings.push(
        `Invalid action_items_count (${JSON.stringify(rawActionItems)}); using ${actionItemsCount}`,
      );
    }
  }
  if (fileFindings.actionItemsCount > actionItemsCount) {
    actionItemsCount = fileFindings.actionItemsCount;
  }
  if (blockingCount > actionItemsCount) {
    actionItemsCount = blockingCount;
  }

  // Fail-closed consistency rule: blockingCount > 0 can never remain APPROVE.
  if (blockingCount > 0 && verdict === 'APPROVE') {
    verdict = 'RE_REVIEW';
    reviewVerdictMismatch = true;
    warnings.push(
      `Contradictory audit verdict: blocking_count=${blockingCount} with verdict=APPROVE; upgrading fail-closed to RE_REVIEW`,
    );
  }

  const summary = typeof dataObj?.summary === 'string' ? dataObj.summary.trim() : '';
  const keyIssues = Array.isArray(dataObj?.key_issues)
    ? dataObj.key_issues.map((item) => String(item).trim()).filter(Boolean)
    : [];
  const needsHuman = dataObj?.needs_human === true || dataObj?.needsHuman === true;

  return {
    parsed: Boolean(dataObj) || verdictSource === 'review-file',
    verdict,
    verdictSource,
    blockingCount,
    actionItemsCount,
    blockingIds: fileFindings.blockingIds,
    recommendedIds: fileFindings.recommendedIds,
    findingIds: fileFindings.allIds,
    needsHuman,
    summary,
    keyIssues,
    warnings,
    reviewFileVerdict,
    reviewVerdictMismatch,
  };
}

/**
 * Ensure `.ai/review-N.md` matches the authoritative verdict: recreate when missing/empty,
 * or append a `## Harness Verdict` section when the model-written file disagrees.
 */
function reconcileAuditReviewFile(
  reviewPath,
  audit,
  { title, fallbackText = '', logger = null, stageLabel = 'audit' } = {},
) {
  const existing = fs.existsSync(reviewPath) ? fs.readFileSync(reviewPath, 'utf8') : '';
  if (!existing.trim()) {
    const issuesBlock = audit.keyIssues.map((item) => `- ${item}`).join('\n');
    const body = [
      `# ${title}`,
      '',
      `VERDICT: ${audit.verdict}`,
      '',
      audit.summary || fallbackText || '(no summary)',
      ...(issuesBlock ? ['', issuesBlock] : []),
      '',
    ].join('\n');
    fs.writeFileSync(reviewPath, body, 'utf8');
    return { reviewFileWritten: true, reviewVerdictMismatch: false };
  }

  const fileVerdict = audit.reviewFileVerdict ?? extractVerdictFromReviewText(existing);
  if (fileVerdict === audit.verdict) {
    return { reviewFileWritten: false, reviewVerdictMismatch: false };
  }
  const note = [
    '',
    '---',
    '## Harness Verdict',
    '',
    `VERDICT: ${audit.verdict}`,
    `- Blocking Issues: ${audit.blockingCount}`,
    `- Action Items: ${audit.actionItemsCount}`,
    ...(audit.summary ? [`- Summary: ${audit.summary}`] : []),
    ...(audit.keyIssues.length > 0 ? ['', '### Key Issues', ...audit.keyIssues.map((item) => `- ${item}`)] : []),
    '',
  ].join('\n');
  fs.appendFileSync(reviewPath, note, 'utf8');
  if (logger) {
    logger.warn(
      `[${stageLabel}] Review file verdict (${fileVerdict || 'missing'}) differed from authoritative verdict (${audit.verdict}); appended ## Harness Verdict section.`,
    );
  }
  return { reviewFileWritten: false, reviewVerdictMismatch: true };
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
export function preflightPlan(
  cwd,
  planText,
  config = null,
  { probeLiveEnv = null, prdEnabled = null } = {},
) {
  const skeleton = ensurePlanSkeleton(planText);
  const missingFiles = findMissingScopePaths(cwd, skeleton.plan);
  const verifyReady = isVerifyReady(skeleton.plan, config);
  const lockedPlanReady = hasRealLockedPlan(skeleton.plan);
  const liveVerifyInfo = inspectLiveVerificationPlan(skeleton.plan, { cwd, config });
  const liveVerifyReady = isLiveVerifyPlanReady(skeleton.plan, { cwd, config });
  const prdPath = path.resolve(cwd, DEFAULT_PRD_FILE);
  const prdFileExists = fs.existsSync(prdPath) && fs.statSync(prdPath).isFile();
  const prdRawText = prdFileExists ? fs.readFileSync(prdPath, 'utf8') : '';
  const resolvedPrdEnabled =
    typeof prdEnabled === 'boolean'
      ? prdEnabled
      : config?.prd !== false && prdFileExists && inspectPrdDocument(prdRawText).enabled;
  const prdInfo = resolvedPrdEnabled ? inspectPrdDocument(prdRawText) : null;
  const prdReady = !resolvedPrdEnabled || (prdFileExists && Boolean(prdInfo?.ready));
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
  if (resolvedPrdEnabled && !prdReady) {
    if (!prdFileExists) {
      notes.push(`PRD file ${DEFAULT_PRD_FILE} is missing while PRD tracking is enabled`);
    } else {
      if ((prdInfo?.missingSections || []).length > 0) {
        notes.push(`PRD missing required section(s): ${prdInfo.missingSections.join(', ')}`);
      }
      if (prdInfo?.hasPlaceholder) {
        notes.push('PRD contains unresolved placeholders ([TODO]/[TBD]/[OPEN]/[UNRESOLVED]/[PENDING])');
      }
      if ((prdInfo?.secretWarnings || []).length > 0) {
        notes.push(`PRD secret warnings: ${prdInfo.secretWarnings.join('; ')}`);
      }
    }
  }
  if (!liveVerifyReady) {
    notes.push(...formatLiveVerifyPreflightNotes(liveVerifyInfo));
  } else if (liveVerifyInfo.enabled) {
    // Include non-blocking heuristic warnings (web/desktop) even when readiness passes.
    for (const note of liveVerifyInfo.scopeNotes || []) {
      if (/^Scope heuristic suggests/.test(note)) notes.push(note);
    }
  }
  let androidProbe = null;
  const preflightAndroidExempt = surfaceListFromExemptions(liveVerifyInfo.surfaceExemptions).has('android');
  const needsAndroidProbe =
    liveVerifyInfo.enabled &&
    (liveVerifyInfo.drivers.includes('adb') ||
      (!preflightAndroidExempt &&
        (liveVerifyInfo.affectedSurfaces.includes('android') ||
          (liveVerifyInfo.detectedSurfaces || []).includes('android'))));
  if (needsAndroidProbe && config?.liveVerify !== false) {
    const probeFn = typeof probeLiveEnv === 'function' ? probeLiveEnv : probeLiveVerifyEnvironment;
    try {
      androidProbe = probeFn({
        cwd,
        planInfo: {
          ...liveVerifyInfo,
          drivers: ['adb'],
        },
        execSyncFn: undefined,
      });
      if (androidProbe && androidProbe.ok !== true) {
        notes.push(
          `Android environment probe not ready: ${androidProbe.blockedReason || 'unknown'}${androidProbe.humanAction ? ` — ${androidProbe.humanAction}` : ''}`,
        );
      }
    } catch (probeErr) {
      androidProbe = {
        ok: false,
        blockedReason: `probe_error:${probeErr?.message || probeErr}`,
        humanAction: '修复 Android/adb 环境后运行 super-orch --resume',
      };
      notes.push(`Android environment probe failed: ${androidProbe.blockedReason}`);
    }
  }
  return {
    plan: skeleton.plan,
    changed: skeleton.changed,
    addedSections: skeleton.addedSections,
    missingFiles,
    verifyReady,
    lockedPlanReady,
    liveVerifyReady,
    liveVerifyInfo,
    prdEnabled: resolvedPrdEnabled,
    prdReady,
    prdInfo,
    androidProbe,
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

function writeSummaryFile(cwd, state, { verifyInfo, gitStat, redactValues = [] }) {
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
  const lines = [
    '# Super-Orch Run Summary',
    '',
    `- **Status**: \`${state.status}\``,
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
            state.refineUnresolvedWarning.needsHuman ? 'needs human input' : null,
          ]
            .filter(Boolean)
            .join(', ') || 'unresolved refine state'
        : 'none'
    }`,
    `- **PRD**: ${prdSummaryText}`,
    `- **Verify Commands (${verifyInfo.source})**: ${verifyInfo.commands.length > 0 ? verifyInfo.commands.map((c) => `\`${c}\``).join(', ') : '(none)'}`,
    `- **Live Verify Status**: ${state.liveVerifyStatus || 'n/a'}${state.liveVerifyMetrics ? ` (attempts=${state.liveVerifyMetrics.attemptCount ?? 0}, passedCases=${state.liveVerifyMetrics.passedCaseCount ?? 0}, failedCases=${state.liveVerifyMetrics.failedCaseCount ?? 0}, pendingCases=${state.liveVerifyMetrics.pendingCaseCount ?? 0}, fixRounds=${state.liveVerifyMetrics.totalFixRoundsRun ?? 0}, triage=${state.liveVerifyMetrics.triageCount ?? 0}, liveFixMadeChanges=${Boolean(state.liveVerifyMetrics.liveFixMadeChanges)}, postLiveAudit=${state.liveVerifyMetrics.postLiveAuditVerdict || (state.liveVerifyMetrics.postLiveAuditRan ? 'ran' : 'n/a')}, fixPostLive=${Boolean(state.liveVerifyMetrics.fixPostLiveRan)}, fallbackToDeskdive=${Boolean(state.liveVerifyMetrics.fallbackToDeskdive)})` : ''}`,
    `- **Live Verify Drivers**: ${Array.isArray(state.liveVerifyMetrics?.driversUsed) && state.liveVerifyMetrics.driversUsed.length > 0 ? state.liveVerifyMetrics.driversUsed.join(', ') : (state.liveVerifyProgress?.driversUsed?.length ? state.liveVerifyProgress.driversUsed.join(', ') : 'n/a')}`,
    `- **Live Verify Cases File**: ${state.liveVerifyCasesFile || state.config?.liveCasesFile || '.ai/live-verify-cases.md'}`,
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
    '- Plan: `.ai/plan.md`',
    ...(fs.existsSync(path.join(cwd, '.ai', 'prd.md')) ? ['- Product Documentation (PRD): `.ai/prd.md`'] : []),
    ...(state.publishedPrd?.displayPath
      ? [`- Published Product Documentation: \`${state.publishedPrd.displayPath}\``]
      : []),
    `- Live Verify Cases: \`${state.liveVerifyCasesFile || state.config?.liveCasesFile || '.ai/live-verify-cases.md'}\``,
    ...(fs.existsSync(path.join(cwd, '.ai', 'report.md')) ? ['- Distilled Report: `.ai/report.md`'] : []),
    ...(state.formalReportPath ? [`- Formal Report: \`${state.formalReportPath}\``] : []),
    ...(state.archiveDir ? [`- Run Archive: \`${state.archiveDir}\``] : []),
    '- Audit 1: `.ai/review-1.md`',
    ...(state.audit2Verdict ? ['- Audit 2: `.ai/review-2.md`'] : []),
    ...(state.steps?.audit_3 && !state.steps.audit_3.skipped ? ['- Audit 3: `.ai/review-3.md`'] : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'self-review.md')) ? ['- Self Review: `.ai/self-review.md`'] : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'fix-1-response.md'))
      ? ['- Fix 1 Response: `.ai/fix-1-response.md`']
      : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'fix-2-response.md'))
      ? ['- Fix 2 Response: `.ai/fix-2-response.md`']
      : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'fix-3-response.md'))
      ? ['- Fix 3 Response: `.ai/fix-3-response.md`']
      : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'e2e-report.md'))
      ? ['- Live Verify Report: `.ai/e2e-report.md`']
      : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'live-fix-response.md'))
      ? ['- Live Fix Response: `.ai/live-fix-response.md`']
      : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'review-post-live.md'))
      ? ['- Post-Live Audit: `.ai/review-post-live.md`']
      : []),
    ...(fs.existsSync(path.join(cwd, '.ai', 'fix-post-live-response.md'))
      ? ['- Fix Post-Live Response: `.ai/fix-post-live-response.md`']
      : []),
    '- Logs: `.ai/run.log`',
  ];

  const outPath = path.join(cwd, '.ai', 'summary.md');
  const content = redactSecretValues(`${lines.join('\n')}\n`, redactValues);
  fs.writeFileSync(outPath, content, 'utf8');
  return outPath;
}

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
    // =========================================================================
    // Stage 0: Product Documentation (PRD) generation, entry & confirmation gate
    // =========================================================================
    const effectiveMode = state.mode || mode;
    const prdFeatureEnabled = config?.prd !== false;
    if (!prdFeatureEnabled) state.prdEnabled = false;
    const pauseForPrdGate = ({ reason, mode: gateMode } = {}) => {
      const gateReason =
        reason ||
        '请审阅或修改 .ai/prd.md，确认后运行 super-orch --resume 继续生成工程计划并实施。';
      state.status = 'needs_human';
      state.currentStep = 'prd_gate';
      state.prdGateNeedsHuman = {
        prdFile: DEFAULT_PRD_FILE,
        mode: gateMode || effectiveMode,
        reason: gateReason,
      };
      state.prdGateApproved = false;
      state.steps.prd_gate = {
        updatedAt: new Date().toISOString(),
        status: 'needs_human',
        prdFile: DEFAULT_PRD_FILE,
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
          orca.openFile(DEFAULT_PRD_FILE, { focus: false });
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
        'Product documentation confirmation required: review or update .ai/prd.md, then run `super-orch --resume` to continue.',
      );
      err.needsHuman = true;
      err.retryable = false;
      err.prdGateHuman = true;
      err.prdGateAlreadyNotified = true;
      throw err;
    };

    const entryBtw = await drainBtwQueue({ justFinishedStep: null, nextPlannedStep: 'prd' });
    if (entryBtw.restart) continue stageLoop;

    if (effectiveMode === 'task') {
      if (!isDone('prd')) {
        if (prdFeatureEnabled) {
          setProgress('prd', `${stageTag(1)} Neo 生成产品需求文档 (.ai/prd.md)`);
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
              'Neo modified repository files outside .ai/ during PRD generation; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
              { kind: 'non_retryable', retryable: false },
            );
          }
          if (!prdFileExists()) {
            throw new Error('Neo finished PRD step but did not create .ai/prd.md');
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
            `[prd] Generated ${DEFAULT_PRD_FILE} (enabled=${generatedPrdInfo.enabled}, ready=${generatedPrdInfo.ready}).`,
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
          logger.info(`[prd] Detected product documentation ${DEFAULT_PRD_FILE} (ready=${detectedInfo.ready}).`);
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
    if (prdBtw.restart) continue stageLoop;

    // =========================================================================
    // Stage 1: Initial Plan (Neo) — skipped if --from-plan with existing plan.md
    // =========================================================================
    if (!isDone('plan')) {
      if ((state.mode || mode) === 'from-plan' && fs.existsSync(planPath)) {
        logger.step(`${stageTag(1)} Using existing .ai/plan.md from interactive alignment`);
        recordStepResult(state, 'plan', { skipped: true, reason: 'existing_plan' });
        saveState(cwd, state);
      } else {
        if (!fs.existsSync(taskPath) && !(state.prdEnabled && prdFileExists())) {
          if ((state.mode || mode) === 'from-prd') {
            throw new Error(
              '--from-prd requires a non-empty enabled .ai/prd.md (and cannot be combined with --no-prd). Provide a valid product document or create .ai/task.md / .ai/plan.md first.',
            );
          }
          throw new Error('Missing .ai/task.md and .ai/plan.md. Provide --task or create .ai/plan.md first.');
        }
        setProgress('plan', `${stageTag(1)} Neo 制定初始计划 (.ai/plan.md)`);
        const prePlanCasesExcludes = (() => {
          const localExcludes = getLocalLiveExcludes();
          try {
            const r = resolveLiveCasesFile(cwd, { config });
            return r.invalid || r.conflict || !r.relPath || r.relPath.startsWith('.ai/')
              ? localExcludes
              : [...localExcludes, r.relPath];
          } catch {
            return localExcludes;
          }
        })();
        const beforePlanStatus =
          typeof git.getStatusShort === 'function'
            ? git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() })
            : '';
        const beforePlanChangedSnapshot = captureChangedPathsSnapshot(git, cwd, beforePlanStatus);
        const beforePlanFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: prePlanCasesExcludes })
            : null;
        const beforePlanPrdText = prdFileExists() ? fs.readFileSync(prdPath, 'utf8') : null;
        const res = await callAgy({
          stageLabel: 'plan',
          prompt: state.prdEnabled ? PROMPTS.neoPlanFromPrd() : PROMPTS.neoInitialPlan({ prdEnabled: state.prdEnabled }),
        });
        if (
          beforePlanPrdText !== null &&
          (!prdFileExists() || fs.readFileSync(prdPath, 'utf8') !== beforePlanPrdText)
        ) {
          fs.mkdirSync(path.dirname(prdPath), { recursive: true });
          fs.writeFileSync(prdPath, beforePlanPrdText, 'utf8');
          logger.warn(`[plan] Neo modified ${DEFAULT_PRD_FILE} during planning; restored pre-plan PRD snapshot.`);
        }
        const planTextAfterStage1 = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const postPlanCasesExcludes = (() => {
          const set = new Set(prePlanCasesExcludes);
          if (!planTextAfterStage1) return [...set];
          try {
            const info = inspectPlan(planTextAfterStage1);
            const rel = info.casesFileRelPath || info.casesFile?.relPath;
            if (rel && !rel.startsWith('.ai/') && !pathChangedBeforeCall(beforePlanChangedSnapshot, rel)) {
              set.add(rel);
            }
          } catch {
            // ignore resolution failure; fall back to pre-plan excludes
          }
          return [...set];
        })();
        const afterPlanFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: postPlanCasesExcludes })
            : null;
        if (beforePlanFingerprint && afterPlanFingerprint && beforePlanFingerprint !== afterPlanFingerprint) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          throw createTypedError(
            'Neo modified repository files outside .ai/ during initial planning; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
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

    const planBtw = await drainBtwQueue({
      justFinishedStep: isDone('plan') ? 'plan' : null,
      nextPlannedStep: 'refine',
    });
    if (planBtw.restart) continue stageLoop;

    // =========================================================================
    // Stage 2: Challenge & Refine (DeepSeek <-> Neo, up to maxRefineRounds)
    // =========================================================================
    let preflightNotes = [];
    const refinePrevPlanPath = path.join(cwd, '.ai', 'refine-prev-plan.md');
    const refinePlanDiffPath = path.join(cwd, '.ai', 'refine-plan.diff');
    if (config.maxRefineRounds > 0 && !state.refineLocked && fs.existsSync(planPath)) {
      const preflight = preflightPlan(cwd, fs.readFileSync(planPath, 'utf8'), config, {
        ...(typeof deps.probeLiveEnv === 'function' ? { probeLiveEnv: deps.probeLiveEnv } : {}),
        prdEnabled: state.prdEnabled,
      });
      if (preflight.changed) {
        fs.writeFileSync(planPath, preflight.plan, 'utf8');
        logger.info(`[preflight] Added missing plan section(s): ${preflight.addedSections.join(', ')}`);
      }
      preflightNotes = preflight.notes;
      for (const note of preflightNotes) {
        logger.warn(`[preflight] ${note}`);
      }
      if (preflight.liveVerifyInfo?.enabled) {
        refreshLiveVerifyState(preflight.liveVerifyInfo);
        if (preflight.androidProbe) {
          state.liveVerifyPrepProbe = {
            at: new Date().toISOString(),
            ok: preflight.androidProbe.ok === true,
            blockedReason: preflight.androidProbe.blockedReason || null,
          };
        }
        saveState(cwd, state);
      }
    }

    for (let round = 1; round <= config.maxRefineRounds; round += 1) {
      if (state.refineLocked) break;

      const askStep = `refine_${round}_coder`;
      const ansStep = `refine_${round}_neo`;

      if (!isDone(askStep)) {
        setProgress(askStep, `${stageTag(2)} DeepSeek 方案细化与提问 (Round ${round}/${config.maxRefineRounds})`);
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
        const reuseRefineSession = state.sessions.coderRefine || null;
        const beforeCasesInfo = getLiveCasesResolution(beforePlan);
        const refineCasesSnapshot = snapshotProtectedAiFiles(cwd, [
          ...getLiveCasesProtectionEntries(beforePlan),
          ...getLiveAssetsProtectionEntries(),
          ...(state.prdEnabled ? ['prd.md'] : []),
        ]).filter((item) => !PROTECTED_CODER_AI_FILES.includes(item.name));
        const beforeFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        const res = await callOpencode({
          stageLabel: askStep,
          sessionKey: 'coderRefine',
          prompt: PROMPTS.coderRefine(round, config.maxRefineRounds, {
            mode: state.mode || mode,
            preflightNotes,
            hasPlanDiff,
            resumedSession: Boolean(reuseRefineSession),
            casesFile: beforeCasesInfo.casesFile?.relPath || null,
            prdEnabled: state.prdEnabled,
          }),
          initialSessionId: reuseRefineSession,
          title: `Super-Orch refine-ask #${round}`,
        });
        const afterFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        const refineCasesRestored = restoreProtectedAiFiles(cwd, refineCasesSnapshot, {
          logger,
          stageLabel: askStep,
        });
        if (refineCasesRestored.length > 0) {
          ensureReviewMetrics().protectedAiRestoredCount += refineCasesRestored.length;
        }
        if (beforeFingerprint && afterFingerprint && beforeFingerprint !== afterFingerprint) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          if (refineCasesRestored.length > 0) {
            // snapshots already restored above
          }
          if (beforePlan && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforePlan) {
            fs.writeFileSync(planPath, beforePlan, 'utf8');
            logger.warn(`[${askStep}] Restored .ai/plan.md to pre-refine snapshot before halting.`);
          }
          throw createTypedError(
            'DeepSeek modified repository files outside .ai/ during refine-ask; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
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
        const liveVerifyReady = isLiveVerifyPlanReady(planText, { cwd, config });
        const askPrdReady = !state.prdEnabled || isPrdFileReady();
        const askLiveReadiness = getLiveReadinessBreakdown(planText);
        const canAutoDefaultEarlyLock =
          ask.source === 'json' &&
          !noQuestions &&
          ask.blockingCount === 0 &&
          ask.questions.length > 0 &&
          preAppendOpenCount === 0 &&
          lockedPlanReady &&
          verifySectionReady &&
          liveVerifyReady &&
          askPrdReady &&
          askLiveReadiness.liveCasesReady &&
          askLiveReadiness.liveCoverageReady;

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
        const refineAskBtw = await drainBtwQueue({
          justFinishedStep: askStep,
          nextPlannedStep: ansStep,
        });
        if (refineAskBtw.restart) continue stageLoop;

        if (noQuestions && lockedPlanReady && verifySectionReady && liveVerifyReady && askPrdReady && actualOpenQuestions === 0) {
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
            `[${askStep}] Early lock rejected (lockedPlan=${lockedPlanReady}, verifyReady=${verifySectionReady}, liveVerifyReady=${liveVerifyReady}, prdReady=${askPrdReady}, liveCasesReady=${askLiveReadiness.liveCasesReady}, liveCoverageReady=${askLiveReadiness.liveCoverageReady}, openQuestions=${actualOpenQuestions}) — asking Neo to finalize.`,
          );
        }
        saveState(cwd, state);
      }

      if (!state.refineLocked && !isDone(ansStep)) {
        setProgress(ansStep, `${stageTag(2)} Neo 解答并收敛定稿 (Round ${round}/${config.maxRefineRounds})`);
        const beforeAnswerPlan = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const beforeAnswerPrdExists = prdFileExists();
        const beforeAnswerPrdText = beforeAnswerPrdExists ? fs.readFileSync(prdPath, 'utf8') : null;
        if (beforeAnswerPlan) {
          fs.writeFileSync(refinePrevPlanPath, beforeAnswerPlan, 'utf8');
        }
        const beforeAnswerCasesInfo = getLiveCasesResolution(beforeAnswerPlan);
        const beforeAnswerCasesRel =
          beforeAnswerCasesInfo.info.casesFileRelPath || beforeAnswerCasesInfo.casesFile?.relPath || null;
        const beforeAnswerCasesSnapshot = beforeAnswerCasesRel
          ? snapshotProtectedAiFiles(cwd, [
              { name: beforeAnswerCasesRel, full: path.resolve(cwd, beforeAnswerCasesRel) },
              ...getLiveAssetsProtectionEntries(),
            ]).filter((item) => item.name !== 'plan.md' && !/^review-\d+\.md$/.test(item.name))
          : [];
        const answerExtraExcludes = getCasesExtraExcludes(beforeAnswerPlan);
        const beforeAnswerStatus =
          typeof git.getStatusShort === 'function'
            ? git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() })
            : '';
        const beforeAnswerChangedSnapshot = captureChangedPathsSnapshot(git, cwd, beforeAnswerStatus);
        const beforeAnswerFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: answerExtraExcludes })
            : null;
        const res = await callAgy({
          stageLabel: ansStep,
          prompt: PROMPTS.neoRefineAnswer(round, config.maxRefineRounds, {
            casesFile: beforeAnswerCasesRel,
            prdEnabled: state.prdEnabled,
          }),
          schemaName: `refine-answer-r${round}`,
          schemaObj: REFINE_ANSWER_SCHEMA,
        });
        const answerExtraExcludesAfter = (() => {
          const set = new Set(answerExtraExcludes);
          try {
            const planAfter = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
            if (!planAfter) return [...set];
            const info = inspectPlan(planAfter);
            const rel = info.casesFileRelPath || info.casesFile?.relPath;
            if (
              rel &&
              !rel.startsWith('.ai/') &&
              !set.has(rel) &&
              !pathChangedBeforeCall(beforeAnswerChangedSnapshot, rel)
            ) {
              set.add(rel);
            }
          } catch {
            // fall back to pre-answer excludes
          }
          return [...set];
        })();
        const afterAnswerFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: answerExtraExcludesAfter })
            : null;
        if (beforeAnswerFingerprint && afterAnswerFingerprint && beforeAnswerFingerprint !== afterAnswerFingerprint) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          if (beforeAnswerPlan && fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8') !== beforeAnswerPlan) {
            fs.writeFileSync(planPath, beforeAnswerPlan, 'utf8');
            logger.warn(`[${ansStep}] Restored .ai/plan.md to pre-answer snapshot before halting.`);
          }
          if (beforeAnswerCasesSnapshot.length > 0) {
            restoreProtectedAiFiles(cwd, beforeAnswerCasesSnapshot, {
              logger,
              stageLabel: ansStep,
            });
          }
          try {
            if (beforeAnswerPrdText !== null) {
              fs.writeFileSync(prdPath, beforeAnswerPrdText, 'utf8');
              logger.warn(`[${ansStep}] Restored ${DEFAULT_PRD_FILE} to pre-answer snapshot before halting.`);
            } else if (fs.existsSync(prdPath)) {
              fs.unlinkSync(prdPath);
              logger.warn(`[${ansStep}] Removed ${DEFAULT_PRD_FILE} created during refine-answer before halting.`);
            }
          } catch {
            // best-effort PRD restore
          }
          throw createTypedError(
            'Neo modified repository files outside .ai/ during refine-answer; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }

        let prdUpdatedByNeo = false;
        let prdReady = true;
        if (state.prdEnabled) {
          let prdAfterAnswerExists = prdFileExists();
          let prdAfterAnswerText = prdAfterAnswerExists ? fs.readFileSync(prdPath, 'utf8') : '';
          if (!prdAfterAnswerExists && beforeAnswerPrdText !== null) {
            try {
              fs.mkdirSync(path.dirname(prdPath), { recursive: true });
              fs.writeFileSync(prdPath, beforeAnswerPrdText, 'utf8');
              prdAfterAnswerExists = true;
              prdAfterAnswerText = beforeAnswerPrdText;
              logger.warn(
                `[${ansStep}] Neo removed ${DEFAULT_PRD_FILE} during refine-answer; restored pre-answer snapshot.`,
              );
            } catch {
              // best-effort PRD restore
            }
          }
          prdUpdatedByNeo = prdAfterAnswerText !== (beforeAnswerPrdText ?? '');
          if (prdAfterAnswerExists) {
            const prdAfterAnswerInfo = inspectPrdDocument(prdAfterAnswerText);
            if (
              beforeAnswerPrdText !== null &&
              !prdAfterAnswerInfo.enabled &&
              (effectiveMode === 'from-prd' || state.prdGateApproved)
            ) {
              try {
                fs.mkdirSync(path.dirname(prdPath), { recursive: true });
                fs.writeFileSync(prdPath, beforeAnswerPrdText, 'utf8');
                prdUpdatedByNeo = false;
                logger.warn(
                  `[${ansStep}] Neo attempted to disable confirmed ${DEFAULT_PRD_FILE} during refine-answer; restored pre-answer snapshot.`,
                );
              } catch {
                // best-effort PRD restore
              }
              state.prdEnabled = true;
            } else {
              state.prdEnabled = prdAfterAnswerInfo.enabled;
            }
          }
          prdReady = !state.prdEnabled || isPrdFileReady();
          if (prdUpdatedByNeo) {
            logger.info(`[${ansStep}] Neo updated ${DEFAULT_PRD_FILE} during refine-answer.`);
          }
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
        const liveVerifyReady = isLiveVerifyPlanReady(planAfterAnswer, { cwd, config });
        prdReady = !state.prdEnabled || isPrdFileReady();
        const answerLiveReadiness = getLiveReadinessBreakdown(planAfterAnswer);
        const liveCasesReady = answerLiveReadiness.liveCasesReady;
        const liveCoverageReady = answerLiveReadiness.liveCoverageReady;
        if (answerLiveReadiness.info.enabled) {
          refreshLiveVerifyState(answerLiveReadiness.info);
        }
        const needsHuman = Boolean(answerOut.needs_human);
        const isFinalRound = round >= config.maxRefineRounds;
        const wantsLocked = Boolean(answerOut.locked);
        const locked =
          !needsHuman &&
          remainingOpenCount === 0 &&
          lockedPlanReady &&
          verifyReady &&
          prdReady &&
          liveVerifyReady &&
          liveCasesReady &&
          liveCoverageReady &&
          (wantsLocked || isFinalRound);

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
            `Neo requested human input during refine round ${round}: ${state.refineNeedsHuman.summary}. Resolve [OPEN] items in .ai/plan.md and run \`super-orch --resume\`.`,
          );
          err.needsHuman = true;
          err.retryable = false;
          throw err;
        }

        if (!locked && wantsLocked) {
          logger.warn(
            `[${ansStep}] Neo reported locked=true but plan is not ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}, prdReady=${prdReady}, liveVerifyReady=${liveVerifyReady}, liveCasesReady=${liveCasesReady}, liveCoverageReady=${liveCoverageReady}) — keeping refine unlocked.`,
          );
        }
        if (!locked && isFinalRound) {
          logger.warn(
            `[${ansStep}] Refine final round still not fully ready (open=${remainingOpenCount}, lockedPlan=${lockedPlanReady}, verifyReady=${verifyReady}, prdReady=${prdReady}, liveVerifyReady=${liveVerifyReady}, liveCasesReady=${liveCasesReady}, liveCoverageReady=${liveCoverageReady}); proceeding to implement with warning.`,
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
            prdReady,
            liveVerifyReady,
            liveCasesReady,
            liveCoverageReady,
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
          prdReady,
          liveVerifyReady,
          liveCasesReady,
          liveCoverageReady,
          ...(prdUpdatedByNeo ? { prdUpdated: true } : {}),
          openCount: reportedOpenCount ?? actualOpenCount,
          actualOpenCount,
          remainingOpenCount,
          summary: answerOut.summary ?? null,
        });
        saveState(cwd, state);
        if (answerOut.summary) {
          logger.info(`  [Neo refine] ${answerOut.summary}`);
        }
        const refineAnsBtw = await drainBtwQueue({
          justFinishedStep: ansStep,
          nextPlannedStep: round < config.maxRefineRounds ? `refine_${round + 1}_coder` : 'btw_refine',
        });
        if (refineAnsBtw.restart) continue stageLoop;
        if (locked) {
          logger.ok(`Plan locked after refine round ${round}`);
          break;
        }
      }
    }

    const refineBtw = await drainBtwQueue({
      justFinishedStep: isDone(`refine_${config.maxRefineRounds}_neo`)
        ? `refine_${config.maxRefineRounds}_neo`
        : state.refineLocked
          ? 'refine_locked'
          : null,
      nextPlannedStep: 'btw_refine',
    });
    if (refineBtw.restart) continue stageLoop;

    // Optional single read-only refine round requested via /super-orch-btw needRefine: true.
    if (state.activeSteering?.needRefine && !isDone('btw_refine') && !isDone('implement')) {
      setProgress('btw_refine', `${stageTag(2)} DeepSeek 只读核查增量方案 (btw_refine)`);
      const btwPlanText = getPlanText();
      const btwCasesInfo = getLiveCasesResolution(btwPlanText);
      const btwCasesRel = btwCasesInfo.info.casesFileRelPath || btwCasesInfo.casesFile?.relPath || null;
      const btwAskSnapshot = snapshotProtectedAiFiles(cwd, [
        'plan.md',
        'prd.md',
        ...getLiveCasesProtectionEntries(btwPlanText),
        ...getLiveAssetsProtectionEntries(),
      ]);
      const beforeBtwAskFingerprint =
        typeof git.getWorkingTreeFingerprint === 'function'
          ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
          : null;
      try {
        const refineAskRes = await callOpencode({
          stageLabel: 'btw_refine_ask',
          logicalStep: 'btw_refine',
          sessionKey: 'coderRefine',
          prompt: PROMPTS.coderRefine(1, 1, {
            mode: state.mode || mode,
            casesFile: btwCasesRel,
            prdEnabled: state.prdEnabled,
          }),
          initialSessionId: null,
          title: 'Super-Orch btw_refine (read-only)',
          timeoutMs: Math.min(config.stepTimeoutMs, 10 * 60 * 1000),
        });
        const afterBtwAskFingerprint =
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        restoreProtectedAiFiles(cwd, btwAskSnapshot, { logger, stageLabel: 'btw_refine_ask' });
        if (
          beforeBtwAskFingerprint &&
          afterBtwAskFingerprint &&
          beforeBtwAskFingerprint !== afterBtwAskFingerprint
        ) {
          ensureReviewMetrics().sourceGuardTriggered += 1;
          saveState(cwd, state);
          throw createTypedError(
            'DeepSeek modified repository files outside .ai/ during btw_refine; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
            { kind: 'non_retryable', retryable: false },
          );
        }
        const askParsed = parseRefineAskResult(refineAskRes.text, btwPlanText);
        if (askParsed.source === 'json') {
          const appended = appendQuestionsToPlan(btwPlanText, askParsed.questions, {
            autoDefault: false,
            markNoQuestions: askParsed.noQuestions && countOpenQuestions(btwPlanText) === 0,
          });
          if (appended.changed) {
            fs.writeFileSync(planPath, appended.plan, 'utf8');
          }
        }
        const btwPlanAfterAsk = getPlanText();
        const btwAskNoQuestions = Boolean(
          askParsed.noQuestions &&
            (Array.isArray(askParsed.questions) ? askParsed.questions.length : 0) === 0,
        );
        const btwAskReadyForEarlyLock = Boolean(
          btwAskNoQuestions &&
            countOpenQuestions(btwPlanAfterAsk) === 0 &&
            hasRealLockedPlan(btwPlanAfterAsk) &&
            isVerifyReady(btwPlanAfterAsk, config) &&
            isLiveVerifyPlanReady(btwPlanAfterAsk, { cwd, config }) &&
            (!state.prdEnabled || isPrdFileReady()),
        );
        if (btwAskReadyForEarlyLock) {
          logger.ok(
            'DeepSeek reported no_questions during btw_refine and the plan is ready — locking early without Neo refine-answer.',
          );
          state.refineLocked = true;
          state.refineUnresolvedWarning = null;
          recordStepResult(state, 'btw_refine', {
            skipped: true,
            reason: 'no_questions_early_lock',
            durationSec: refineAskRes.durationSec || 0,
            usage: refineAskRes.usage ?? null,
          });
          saveState(cwd, state);
        } else {
          const btwAnswerSnapshot = snapshotProtectedAiFiles(cwd, [
            ...getLiveAssetsProtectionEntries(),
          ]).filter((item) => item.name !== 'plan.md' && item.name !== 'prd.md');
          const btwAnswerExtraExcludes = getCasesExtraExcludes(btwPlanText);
          const beforeBtwAnswerFingerprint =
            typeof git.getWorkingTreeFingerprint === 'function'
              ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: btwAnswerExtraExcludes })
              : null;
          const ansRes = await callAgy({
            stageLabel: 'btw_refine_answer',
            logicalStep: 'btw_refine',
            prompt: PROMPTS.neoRefineAnswer(1, 1, {
              casesFile: btwCasesRel,
              prdEnabled: state.prdEnabled,
            }),
            schemaName: 'btw-refine-answer',
            schemaObj: REFINE_ANSWER_SCHEMA,
          });
          const btwAnswerExtraExcludesAfter = (() => {
            const set = new Set(btwAnswerExtraExcludes);
            try {
              const planAfter = getPlanText();
              const info = inspectPlan(planAfter);
              const rel = info.casesFileRelPath || info.casesFile?.relPath;
              if (rel && !rel.startsWith('.ai/') && !set.has(rel)) set.add(rel);
            } catch {
              // fall back to pre-answer excludes
            }
            return [...set];
          })();
          const afterBtwAnswerFingerprint =
            typeof git.getWorkingTreeFingerprint === 'function'
              ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: btwAnswerExtraExcludesAfter })
              : null;
          restoreProtectedAiFiles(cwd, btwAnswerSnapshot, { logger, stageLabel: 'btw_refine_answer' });
          if (
            beforeBtwAnswerFingerprint &&
            afterBtwAnswerFingerprint &&
            beforeBtwAnswerFingerprint !== afterBtwAnswerFingerprint
          ) {
            ensureReviewMetrics().sourceGuardTriggered += 1;
            saveState(cwd, state);
            throw createTypedError(
              'Neo modified repository files outside .ai/ during btw_refine; refusing to continue. Inspect `git status`, restore source files, and run `super-orch --resume`.',
              { kind: 'non_retryable', retryable: false },
            );
          }
          const answerOut = ansRes.structuredOutput || {};
          if (Boolean(answerOut.needs_human)) {
            state.refineNeedsHuman = {
              round: 1,
              summary: answerOut.summary ?? 'Human decision required during btw_refine',
              at: new Date().toISOString(),
            };
            saveState(cwd, state);
            const err = new Error(
              `Neo requested human input during btw_refine: ${state.refineNeedsHuman.summary}. Resolve it and run \`super-orch --resume\`.`,
            );
            err.needsHuman = true;
            err.retryable = false;
            throw err;
          }
          const btwRefinePlan = getPlanText();
          state.refineLocked = Boolean(
            answerOut.locked &&
              hasRealLockedPlan(btwRefinePlan) &&
              isVerifyReady(btwRefinePlan, config) &&
              isLiveVerifyPlanReady(btwRefinePlan, { cwd, config }),
          );
          if (state.refineLocked) state.refineUnresolvedWarning = null;
          recordStepResult(state, 'btw_refine', {
            runner: 'agy',
            durationSec: (refineAskRes.durationSec || 0) + (ansRes.durationSec || 0),
            usage: ansRes.usage ?? refineAskRes.usage ?? null,
            conversationId: ansRes.conversationId || null,
            summary: answerOut.summary ?? null,
            locked: state.refineLocked,
          });
          saveState(cwd, state);
        }
        const btwRefineBtw = await drainBtwQueue({
          justFinishedStep: 'btw_refine',
          nextPlannedStep: 'input_gate',
        });
        if (btwRefineBtw.restart) continue stageLoop;
      } catch (btwRefineErr) {
        if (btwRefineErr?.errorKind === 'non_retryable' || btwRefineErr?.needsHuman) throw btwRefineErr;
        logger.warn(`[btw_refine] Refine pass failed (non-fatal): ${btwRefineErr?.message || btwRefineErr}`);
        recordStepResult(state, 'btw_refine', {
          skipped: true,
          reason: 'runner_error',
          warning: btwRefineErr?.message || String(btwRefineErr),
        });
        saveState(cwd, state);
      }
    }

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

    // =========================================================================
    // Stage 7: Real-environment Live Verify (4-layer drivers) + live_fix +
    // lightweight live_triage + conditional post-live incremental audit
    // =========================================================================
    const stage7PlanInfo = inspectPlan(getPlanText());
    if (stage7PlanInfo.enabled) refreshLiveVerifyState(stage7PlanInfo);

    const runLiveCoderStageWithVerify = async ({
      stageLabel,
      logicalStep = stageLabel,
      sessionKey,
      initialPrompt,
      initialTitle,
      forceFreshInitial = true,
      protectedExtras = [],
      allowCasesUpdate = false,
      injectLiveInputs = false,
    }) => {
      const restoredNames = [];
      const casesProtection = allowCasesUpdate ? [] : getLiveCasesProtectionEntries();
      const callCoder = async (opts) => {
        const snapshot = snapshotProtectedAiFiles(cwd, [
          'e2e-report.md',
          'review-post-live.md',
          'review-post-live.diff',
          ...(state.prdEnabled ? ['prd.md'] : []),
          ...casesProtection,
          ...protectedExtras,
          ...getLiveAssetsProtectionEntries(),
        ]);
        const callOpts = { ...opts };
        if (injectLiveInputs) {
          const liveEnvCtx = getStage7LiveEnvContext();
          callOpts.extraEnv = liveEnvCtx.extraEnv;
          callOpts.redactValues = liveEnvCtx.redactValues;
        }
        const res = await callOpencode(callOpts);
        const restored = restoreProtectedAiFiles(cwd, snapshot, {
          logger,
          stageLabel: opts.stageLabel,
        });
        if (restored.length > 0) {
          ensureReviewMetrics().protectedAiRestoredCount += restored.length;
        }
        for (const name of restored) {
          if (!restoredNames.includes(name)) restoredNames.push(name);
        }
        return res;
      };

      if (forceFreshInitial) {
        state.sessions[sessionKey] = null;
        saveState(cwd, state);
      }
      let lastRes = await callCoder({
        stageLabel,
        logicalStep,
        sessionKey,
        prompt: initialPrompt,
        initialSessionId: forceFreshInitial ? null : state.sessions[sessionKey] || null,
        title: initialTitle,
      });
      let totalVerifyRetries = 0;
      const verifyInfo = getVerifyInfo();
      const firstBlocker = detectBlockerEscalation(cwd, lastRes.text);
      if (firstBlocker.triggered) {
        return {
          coderRes: lastRes,
          verifyInfo,
          retries: 0,
          verifySkipped: false,
          verifyFailed: false,
          failedCommand: null,
          blocker: firstBlocker,
          protectedAiRestored: restoredNames,
        };
      }
      if (!verifyInfo.commands || verifyInfo.commands.length === 0) {
        logger.info(
          `[${stageLabel}] No verify commands configured/detected (${verifyInfo.source}); skipping verify.`,
        );
        return {
          coderRes: lastRes,
          verifyInfo,
          retries: 0,
          verifySkipped: true,
          verifyFailed: false,
          failedCommand: null,
          blocker: { triggered: false, reason: null },
          protectedAiRestored: restoredNames,
        };
      }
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
          step: logicalStep,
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
          return {
            coderRes: lastRes,
            verifyInfo,
            retries: totalVerifyRetries,
            verifySkipped: false,
            verifyFailed: false,
            failedCommand: null,
            blocker: { triggered: false, reason: null },
            protectedAiRestored: restoredNames,
          };
        }
        logger.warn(
          `Verify failed on "${res.failedCommand}" (exit ${res.exitCode}) [attempt ${attempt}/${config.maxVerifyRetries}]`,
        );
        if (attempt >= config.maxVerifyRetries) {
          return {
            coderRes: lastRes,
            verifyInfo,
            retries: totalVerifyRetries,
            verifySkipped: false,
            verifyFailed: true,
            failedCommand: res.failedCommand || null,
            escalationReason: `verify_failed:${res.failedCommand} (exit ${res.exitCode})`,
            blocker: { triggered: false, reason: null },
            protectedAiRestored: restoredNames,
          };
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
          logicalStep,
          sessionKey,
          prompt: PROMPTS.coderFixVerify(attempt + 1, config.maxVerifyRetries, stageLabel, {
            steeringNotes: state.steeringNotes,
            activeSteering: state.activeSteering,
          }),
          initialSessionId: state.sessions[sessionKey] || null,
          title: `Super-Orch verify-fix (${stageLabel} #${attempt + 1})`,
        });
        lastRes = fixRes;
        const midBlocker = detectBlockerEscalation(cwd, fixRes.text);
        if (midBlocker.triggered) {
          return {
            coderRes: fixRes,
            verifyInfo,
            retries: totalVerifyRetries,
            verifySkipped: false,
            verifyFailed: false,
            failedCommand: res.failedCommand || null,
            blocker: midBlocker,
            protectedAiRestored: restoredNames,
          };
        }
      }
      return {
        coderRes: lastRes,
        verifyInfo,
        retries: totalVerifyRetries,
        verifySkipped: false,
        verifyFailed: true,
        failedCommand: null,
        escalationReason: 'verify_exhausted',
        blocker: { triggered: false, reason: null },
        protectedAiRestored: restoredNames,
      };
    };

    if (!isDone('live_verify')) {
      if (config.liveVerify === false || !stage7PlanInfo.enabled) {
        const skipReason = stage7PlanInfo.enabled ? 'config_disabled' : 'none';
        state.liveVerifyStatus = 'skipped';
        state.liveVerifyNeedsHuman = null;
        state.liveVerifyGateApproved = false;
        state.liveVerifyProgress = {
          ...state.liveVerifyProgress,
          phase: 'done',
        };
        recordStepResult(state, 'live_verify', { skipped: true, reason: skipReason });
        state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
        saveState(cwd, state);
        logger.info(`[Stage 7] Live Verify skipped (reason=${skipReason})`);
      } else {
        clearStaleLiveVerifyBlocker();
        const progress = state.liveVerifyProgress;
        progress.phase = ['verify', 'audit_post_live', 'fix_post_live', 'final_verify', 'done'].includes(
          progress.phase,
        )
          ? progress.phase
          : 'verify';
        if (!progress.latestLiveCp) {
          progress.latestLiveCp = state.checkpoints.cp6 || state.checkpoints.cp5 || null;
        }
        progress.passedCases = Array.isArray(progress.passedCases) ? progress.passedCases : [];
        progress.pendingCases = Array.isArray(progress.pendingCases) ? progress.pendingCases : [];
        progress.failedCases = Array.isArray(progress.failedCases) ? progress.failedCases : [];
        progress.driversUsed = Array.isArray(progress.driversUsed) ? progress.driversUsed : [];
        progress.attempts = Number.isFinite(Number(progress.attempts)) ? Number(progress.attempts) : 0;
        progress.fixRoundsRun = Number.isFinite(Number(progress.fixRoundsRun))
          ? Number(progress.fixRoundsRun)
          : 0;
        progress.totalFixRoundsRun = Number.isFinite(Number(progress.totalFixRoundsRun))
          ? Number(progress.totalFixRoundsRun)
          : 0;
        progress.triageCount = Number.isFinite(Number(progress.triageCount))
          ? Number(progress.triageCount)
          : 0;
        if (!progress.preLiveCp) {
          progress.preLiveCp =
            state.checkpoints.cp4 ||
            state.checkpoints.cp3 ||
            state.checkpoints.cp2 ||
            state.checkpoints.cp1 ||
            state.checkpoints.cp0 ||
            state.baseCommit ||
            null;
          saveState(cwd, state);
        }

        const maxLiveFixRounds = Math.max(
          0,
          Math.min(3, Math.trunc(Number(config.maxLiveFixRounds ?? 3))),
        );
        const fingerprint = () =>
          typeof git.getWorkingTreeFingerprint === 'function'
            ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: getLocalLiveExcludes() })
            : null;
        const fingerprintChanged = (before, after) => Boolean(before && after && before !== after);
        const markLiveStageCodeChanged = (changed) => {
          if (!changed) return;
          progress.liveFixMadeChanges = true;
          progress.passedCases = [];
          progress.driversUsed = [];
          if (progress.phase === 'final_verify') progress.phase = 'verify';
        };
        const mergeCaseLists = (...lists) => {
          const merged = new Map();
          for (const list of lists) {
            for (const raw of Array.isArray(list) ? list : []) {
              const id = String(raw ?? '').trim();
              if (!id) continue;
              const upper = id.toUpperCase();
              if (!merged.has(upper)) merged.set(upper, id);
            }
          }
          return [...merged.values()];
        };
        const effectiveDriversFor = (info, fallback) => {
          const drivers = Array.isArray(info.drivers) ? [...info.drivers] : [];
          if (!fallback) return drivers;
          const mapped = drivers.map((d) => (d === 'orca-computer' ? 'deskdive' : d));
          if (!mapped.includes('deskdive')) mapped.push('deskdive');
          return [...new Set(mapped)];
        };

        setProgress('live_verify', `${stageTag(7)} DeepSeek 真实环境 E2E 验收 (live_verify)`);

        while (true) {
          const planTextNow = getPlanText();
          const planInfo = inspectPlan(planTextNow);
          refreshLiveVerifyState(planInfo);
          if (!planInfo.enabled) {
            state.liveVerifyStatus = 'skipped';
            progress.phase = 'done';
            recordStepResult(state, 'live_verify', { skipped: true, reason: 'none' });
            state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            saveState(cwd, state);
            break;
          }

          if (progress.phase === 'done') {
            state.liveVerifyStatus = 'passed';
            state.liveVerifyNeedsHuman = null;
            progress.phase = 'done';
            const lvMetrics = computeLiveVerifyMetrics(state);
            recordStepResult(state, 'live_verify', {
              runner: 'opencode',
              status: 'PASS',
              verdict: 'PASS',
              lastStatus: 'PASS',
              attempts: lvMetrics.attemptCount,
              driversUsed: lvMetrics.driversUsed,
              passedCount: lvMetrics.passedCaseCount,
              failedCount: lvMetrics.failedCaseCount,
              pendingCount: lvMetrics.pendingCaseCount,
              passedCases: lvMetrics.passedCases,
              failedCases: lvMetrics.failedCases,
              pendingCases: lvMetrics.pendingCases,
              fixRounds: lvMetrics.totalFixRoundsRun,
              triageCount: lvMetrics.triageCount,
              liveFixMadeChanges: lvMetrics.liveFixMadeChanges,
              postLiveAuditVerdict: lvMetrics.postLiveAuditVerdict,
              durationSec: lvMetrics.durationSec,
            });
            state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            state.liveVerifyGateApproved = false;
            saveState(cwd, state);
            logger.ok('[Stage 7] Live Verify 完成并闭环');
            break;
          }

          if (progress.phase === 'audit_post_live') {
            const preLiveCp = progress.preLiveCp;
            const latestLiveCp =
              progress.latestLiveCp || state.checkpoints.cp6 || state.checkpoints.cp5 || null;
            const hasRefDiff = Boolean(preLiveCp && latestLiveCp && preLiveCp !== latestLiveCp);
            const hasWorktreeChanges = Boolean(
              typeof git.hasWorkingChanges === 'function' &&
                git.hasWorkingChanges(cwd, { extraExcludes: getCasesExtraExcludes() }),
            );
            if (
              !progress.liveFixMadeChanges ||
              config.postLiveAudit === false ||
              (!hasRefDiff && !hasWorktreeChanges && preLiveCp)
            ) {
              logger.info(
                '[audit_post_live] No business code changes since preLiveCp or postLiveAudit disabled — skipping incremental audit.',
              );
              progress.phase = 'done';
              saveState(cwd, state);
              continue;
            }

            logger.step(`${stageTag(7)} Neo 增量审计 live_fix 改动 (audit_post_live)`);
            let fromRef = preLiveCp;
            let toRef = latestLiveCp && preLiveCp !== latestLiveCp ? latestLiveCp : null;
            let humanEditNote = null;
            const resumedFromGate = state.liveVerifyNeedsHuman?.kind === 'post_live_strict_audit_gate';
            let humanCp = null;
            if (hasWorktreeChanges) {
              humanCp =
                typeof git.createCheckpoint === 'function'
                  ? git.createCheckpoint(
                      cwd,
                      resumedFromGate
                        ? 'checkpoint-human before audit_post_live resume'
                        : 'checkpoint-human before audit_post_live',
                      { extraExcludes: getCasesExtraExcludes() },
                    )
                  : null;
              if (humanCp) {
                if (resumedFromGate) state.checkpoints.cp5 = humanCp;
                progress.latestLiveCp = humanCp;
                toRef = humanCp;
                humanEditNote = resumedFromGate
                  ? `Includes human edits made after post_live_strict_audit_gate pause (checkpoint ${humanCp.slice(0, 8)}).`
                  : `Includes uncommitted working-tree edits made during Stage 7 (checkpoint ${humanCp.slice(0, 8)}).`;
                logger.info(
                  `[audit_post_live] Captured working-tree edits into checkpoint ${humanCp.slice(0, 8)} before resuming audit.`,
                );
              } else {
                toRef = null;
                humanEditNote = resumedFromGate
                  ? 'Includes uncommitted human edits made after post_live_strict_audit_gate pause.'
                  : 'Includes uncommitted working-tree edits made during Stage 7.';
              }
            }
            if (resumedFromGate) {
              state.liveVerifyNeedsHuman = null;
            }
            if (humanCp || resumedFromGate) {
              saveState(cwd, state);
            }
            if (!fromRef) fromRef = state.baseCommit || null;
            const diffPath = path.join(cwd, '.ai', 'review-post-live.diff');
            const reviewPath = path.join(cwd, '.ai', 'review-post-live.md');
            const postLiveDiffExcludes = getDiffExcludes(planTextNow);
            const changedFiles =
              typeof git.getChangedFiles === 'function'
                ? git.getChangedFiles(cwd, {
                    fromRef,
                    toRef,
                    diffExcludes: postLiveDiffExcludes,
                  })
                : [];
            const preAuditLines = buildPreAuditContext({
              cwd,
              state,
              fromRef,
              toRef,
              verifyInfo: getVerifyInfo(),
              diffExcludes: postLiveDiffExcludes,
              changedFiles,
              humanEditNote,
              selfReviewExists: false,
              config,
            });
            preAuditLines.push(
              `Live verify status: PASS (attempts=${progress.attempts}, passedCases=${progress.passedCases.join(', ') || 'n/a'}, fixRounds=${progress.totalFixRoundsRun})`,
            );
            preAuditLines.push(
              'Live verify report present: `.ai/e2e-report.md` — inspect sanitized acceptance evidence and `.ai/live-fix-response.md` if present',
            );
            const diffResult = git.writeDiffFile(cwd, {
              fromRef,
              toRef,
              outPath: diffPath,
              maxChars: config.maxDiffChars,
              note: `Incremental diff after live_fix (${String(preLiveCp || state.baseCommit || 'base').slice(0, 12)}..${String(toRef || 'working-tree').slice(0, 12)}).`,
              diffExcludes: postLiveDiffExcludes,
              extraContextLines: preAuditLines,
            });
            if (diffResult?.truncated) {
              ensureReviewMetrics().diffTruncatedCount += 1;
              logger.warn('[audit_post_live] Diff truncated with file-level prioritization.');
            }
            if (fs.existsSync(reviewPath)) {
              try {
                fs.unlinkSync(reviewPath);
              } catch {
                // ignore cleanup failure
              }
            }
            const postLiveCasesRes = getLiveCasesResolution(planTextNow);
            const postLiveCasesRel =
              postLiveCasesRes.info.casesFileRelPath || postLiveCasesRes.casesFile?.relPath || null;
            const postLiveRollbackExtraExcludes = getProtectedRollbackExcludes(planTextNow);
            const auditProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
              'e2e-report.md',
              'live-fix-response.md',
              'review-post-live.diff',
              ...(state.prdEnabled ? ['prd.md'] : []),
              ...getLiveCasesProtectionEntries(),
              ...getLiveAssetsProtectionEntries(),
            ]);
            const beforeAuditFp = fingerprint();
            const auditRes = await callAgy({
              stageLabel: 'audit_post_live',
              logicalStep: 'audit_post_live',
              prompt: PROMPTS.neoAuditPostLive({
                preLiveCp,
                cp5: toRef || null,
                diffPath: '.ai/review-post-live.diff',
                casesFile: postLiveCasesRel,
                prdEnabled: state.prdEnabled,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              }),
              schemaName: 'audit-post-live-verdict',
              schemaObj: AUDIT_VERDICT_SCHEMA,
            });
            const afterAuditFp = fingerprint();
            const restoredAudit = restoreProtectedAiFiles(cwd, auditProtectedSnapshot, {
              logger,
              stageLabel: 'audit_post_live',
            });
            if (restoredAudit.length > 0) {
              ensureReviewMetrics().protectedAiRestoredCount += restoredAudit.length;
            }
            if (fingerprintChanged(beforeAuditFp, afterAuditFp)) {
              ensureReviewMetrics().sourceGuardTriggered += 1;
              saveState(cwd, state);
              let restored = false;
              const rollbackTarget = progress.latestLiveCp || preLiveCp || state.baseCommit;
              if (rollbackTarget && typeof git.rollbackWorkingTreeTo === 'function') {
                try {
                  restored = git.rollbackWorkingTreeTo(cwd, rollbackTarget, {
                    extraExcludes: postLiveRollbackExtraExcludes,
                  });
                } catch {
                  restored = false;
                }
              }
              throw createTypedError(
                `Neo modified repository files outside .ai/ during audit_post_live; refusing to continue.${
                  restored
                    ? ` Restored workspace to checkpoint ${String(rollbackTarget).slice(0, 8)}.`
                    : ' Inspect `git status`, restore source files, and run `super-orch --resume`.'
                }`,
                { kind: 'non_retryable', retryable: false },
              );
            }
            const audit = parseAuditVerdict(auditRes, { reviewPath });
            for (const warning of audit.warnings) logger.warn(`[audit_post_live] ${warning}`);
            const reconciliation = reconcileAuditReviewFile(reviewPath, audit, {
              title: 'Post-Live Audit',
              fallbackText: auditRes.text,
              logger,
              stageLabel: 'audit_post_live',
            });
            logger.ok(
              `Audit post-live verdict: ${audit.verdict} (blocking=${audit.blockingCount}, actionItems=${audit.actionItemsCount})`,
            );
            if (audit.summary) logger.info(`  [Neo audit-post-live] ${audit.summary}`);
            for (const issue of audit.keyIssues.slice(0, 4)) {
              logger.info(`  [Neo issue] - ${issue}`);
            }
            if (audit.needsHuman) {
              pauseLiveVerifyHuman({
                kind: 'post_live_strict_audit_gate',
                tag: '人工确认',
                humanAction:
                  audit.summary ||
                  '请查看 .ai/review-post-live.md 完成人工决策后运行 super-orch --resume',
                blockedReason: `audit_post_live_needs_human:${audit.verdict}`,
                reason: 'needs_human',
                summary: audit.summary || null,
                extra: {
                  verdict: audit.verdict,
                  blockingCount: audit.blockingCount,
                  blockingIds: audit.blockingIds || [],
                },
              });
            }
            recordStepResult(state, 'audit_post_live', {
              runner: 'agy',
              durationSec: auditRes.durationSec,
              usage: auditRes.usage,
              conversationId: auditRes.conversationId,
              verdict: audit.verdict,
              verdictSource: audit.verdictSource,
              blockingCount: audit.blockingCount,
              actionItemsCount: audit.actionItemsCount,
              ...(audit.blockingIds?.length > 0 ? { blockingIds: audit.blockingIds } : {}),
              ...(audit.recommendedIds?.length > 0 ? { recommendedIds: audit.recommendedIds } : {}),
              summary: audit.summary || null,
              ...(diffResult?.truncated ? { diffTruncated: true } : {}),
              ...(audit.warnings.length > 0 ? { parseWarnings: audit.warnings } : {}),
              ...(reconciliation.reviewVerdictMismatch ? { reviewVerdictMismatch: true } : {}),
              ...(restoredAudit.length > 0 ? { protectedAiRestored: restoredAudit } : {}),
            });
            saveState(cwd, state);
            const postLiveAuditBtw = await drainBtwQueue({
              justFinishedStep: 'audit_post_live',
              nextPlannedStep: 'fix_post_live',
            });
            if (postLiveAuditBtw.restart) continue stageLoop;
            const hasPostActionItems =
              audit.actionItemsCount > 0 || audit.blockingCount > 0 || audit.verdict === 'RE_REVIEW';
            if (hasPostActionItems) {
              progress.phase = 'fix_post_live';
              saveState(cwd, state);
              continue;
            }
            progress.phase = 'done';
            saveState(cwd, state);
            continue;
          }

          if (progress.phase === 'fix_post_live') {
            logger.step(`${stageTag(7)} DeepSeek 修复增量终审项 (fix_post_live)`);
            const postFixCasesRes = getLiveCasesResolution(planTextNow);
            const postFixCasesRel =
              postFixCasesRes.info.casesFileRelPath || postFixCasesRes.casesFile?.relPath || null;
            const postFixReviewPath = path.join(cwd, '.ai', 'review-post-live.md');
            const postFixReviewText = fs.existsSync(postFixReviewPath)
              ? fs.readFileSync(postFixReviewPath, 'utf8')
              : '';
            const allowPostFixCasesUpdate = Boolean(
              postFixCasesRel && reviewRequestsCasesUpdate(postFixReviewText, postFixCasesRel),
            );
            const postFixCasesAbs = postFixCasesRel ? path.resolve(cwd, postFixCasesRel) : null;
            const postFixCasesBefore =
              postFixCasesAbs && fs.existsSync(postFixCasesAbs)
                ? fs.readFileSync(postFixCasesAbs, 'utf8')
                : null;
            const fixRes = await runLiveCoderStageWithVerify({
              stageLabel: 'fix_post_live',
              logicalStep: 'fix_post_live',
              sessionKey: 'coderFixPostLive',
              initialPrompt: PROMPTS.coderFixPostLive({
                casesFile: postFixCasesRel,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              }),
              initialTitle: 'Super-Orch fix-post-live',
              forceFreshInitial: true,
              protectedExtras: ['live-fix-response.md'],
              allowCasesUpdate: allowPostFixCasesUpdate,
            });
            if (allowPostFixCasesUpdate && postFixCasesAbs) {
              const postFixCasesAfter = fs.existsSync(postFixCasesAbs)
                ? fs.readFileSync(postFixCasesAbs, 'utf8')
                : null;
              if (postFixCasesAfter !== postFixCasesBefore) {
                const casesValidation = validateUpdatedCasesFile(cwd, config, getPlanText());
                if (!casesValidation.ok) {
                  restoreCasesFileSnapshot(cwd, postFixCasesRel, postFixCasesBefore);
                  ensureReviewMetrics().protectedAiRestoredCount += 1;
                  logger.warn(
                    `[fix_post_live] Whitelisted cases-file update left ${postFixCasesRel} missing/invalid or reduced affected-surface coverage; restored pre-fix snapshot.`,
                  );
                } else {
                  const respFile = path.join(cwd, '.ai', 'fix-post-live-response.md');
                  try {
                    const existing = fs.existsSync(respFile) ? fs.readFileSync(respFile, 'utf8') : '';
                    if (!/cases-updated/i.test(existing)) {
                      fs.mkdirSync(path.dirname(respFile), { recursive: true });
                      fs.writeFileSync(
                        respFile,
                        `${existing.trimEnd()}${existing.trim() ? '\n' : ''}- [cases-updated] ${postFixCasesRel} — updated per post-live review finding\n`,
                        'utf8',
                      );
                    }
                  } catch {
                    // best-effort response recording
                  }
                }
              }
            }
            if (fixRes.blocker?.triggered) {
              pauseLiveVerifyHuman({
                kind: 'live_verify_failed',
                tag: 'E2E失败',
                humanAction:
                  'fix_post_live 触发 blocker，请人工审阅 .ai/blocker.md 后运行 super-orch --resume',
                blockedReason: `fix_post_live_blocker:${fixRes.blocker.reason || 'blocker'}`,
                reason: 'fix_post_live_blocker',
                extra: { blockerReason: fixRes.blocker.reason || null },
              });
            }
            if (fixRes.verifyFailed) {
              pauseLiveVerifyHuman({
                kind: 'live_verify_failed',
                tag: 'E2E失败',
                humanAction:
                  'fix_post_live 后静态校验重试耗尽，请查看 .ai/verify-error.log 并修复后运行 super-orch --resume',
                blockedReason: `static_verify_failed_after_fix_post_live:${fixRes.escalationReason || 'verify_exhausted'}`,
                reason: 'static_verify_failed',
                extra: { failedCommand: fixRes.failedCommand || null },
              });
            }
            const cp6 =
              typeof git.createCheckpoint === 'function'
                ? git.createCheckpoint(cwd, 'checkpoint-6 after fix_post_live', {
                    extraExcludes: getCasesExtraExcludes(),
                  })
                : null;
            if (cp6) state.checkpoints.cp6 = cp6;
            if (cp6) progress.latestLiveCp = cp6;
            recordStepResult(state, 'fix_post_live', {
              runner: 'opencode',
              durationSec: fixRes.coderRes?.durationSec,
              usage: fixRes.coderRes?.usage,
              sessionId: fixRes.coderRes?.sessionId,
              verifyRetries: fixRes.retries || 0,
              verifySkipped: Boolean(fixRes.verifySkipped),
              checkpoint: cp6,
              ...(Array.isArray(fixRes.protectedAiRestored) && fixRes.protectedAiRestored.length > 0
                ? { protectedAiRestored: fixRes.protectedAiRestored }
                : {}),
            });
            progress.phase = 'final_verify';
            progress.passedCases = [];
            progress.pendingCases = [];
            progress.failedCases = [];
            progress.driversUsed = [];
            progress.lastStatus = null;
            saveState(cwd, state);
            logger.ok('[fix_post_live] checkpoint cp6 recorded; scheduling final live_verify confirmation.');
            const fixPostLiveBtw = await drainBtwQueue({
              justFinishedStep: 'fix_post_live',
              nextPlannedStep: 'live_verify',
            });
            if (fixPostLiveBtw.restart) continue stageLoop;
            continue;
          }

          // phase === 'verify' || phase === 'final_verify'
          const attemptPhase = progress.phase === 'final_verify' ? 'final_verify' : 'verify';
          const effectiveDrivers = effectiveDriversFor(planInfo, Boolean(progress.fallbackToDeskdive));
          const probePlanInfo = { ...planInfo, drivers: effectiveDrivers };
          const probeFn =
            typeof deps.probeLiveEnv === 'function' ? deps.probeLiveEnv : probeLiveVerifyEnvironment;
          let probeRes;
          try {
            probeRes = await probeFn({
              cwd,
              planInfo: probePlanInfo,
              orca,
              execSyncFn: deps.execSyncFn,
            });
          } catch (probeErr) {
            probeRes = {
              ok: false,
              blockedReason: `probe_error:${probeErr?.message || probeErr}`,
              humanAction: '真实环境探测失败，请修复环境后运行 super-orch --resume',
              details: null,
            };
          }
          if (!probeRes || probeRes.ok !== true) {
            const blockedReason = probeRes?.blockedReason || 'env_probe_failed';
            const humanAction =
              probeRes?.humanAction || '修复真实环境前置条件后运行 super-orch --resume';
            state.liveVerifyStatus = 'env_blocked';
            pauseLiveVerifyHuman({
              kind: 'live_verify_env_blocked',
              tag: '环境未就绪',
              humanAction,
              blockedReason,
              reason: 'env_probe_failed',
              extra: { status: 'ENV_BLOCKED', phase: attemptPhase },
            });
          }

          const gateRequired =
            config.liveVerifyGate === 'gated' ||
            planInfo.gate === 'gated' ||
            Boolean(progress.fallbackToDeskdive);
          if (gateRequired && !state.liveVerifyGateApproved) {
            const desk = effectiveDrivers.includes('deskdive');
            const tag = desk ? '切DeskDive' : '前台门控';
            const humanAction = desk
              ? '自绘界面需接管鼠标，请释放鼠标后运行 super-orch --resume'
              : '当前为前台门控模式，请释放鼠标并保持目标应用前台后运行 super-orch --resume';
            const comment = desk
              ? `🙋 [切DeskDive] ${humanAction}`
              : `🙋 [前台门控] ${humanAction}`;
            pauseLiveVerifyHuman({
              kind: 'live_verify_gate',
              tag,
              humanAction,
              comment,
              blockedReason: desk ? 'deskdive_mouse_takeover_gate' : 'foreground_gate',
              reason: 'gate',
              extra: { fallbackToDeskdive: Boolean(progress.fallbackToDeskdive) },
            });
          }

          const lockKeys = resolveResourceLockKeys(planInfo, {
            forceDeskdive: Boolean(progress.fallbackToDeskdive),
          });
          const lockRes = acquireResourceLocks(lockKeys, {
            ...(deps.lockDir !== undefined ? { lockDir: deps.lockDir } : {}),
            ...(deps.lockWaitMs !== undefined ? { waitMs: deps.lockWaitMs } : {}),
            ...(deps.lockPollMs !== undefined ? { pollMs: deps.lockPollMs } : {}),
          });
          if (!lockRes.ok) {
            pauseLiveVerifyHuman({
              kind: 'live_verify_lock_busy',
              tag: '资源锁占用',
              humanAction: `资源锁 ${lockRes.busyKey || 'unknown'} 正被其他 Worktree 占用，请等待释放后运行 super-orch --resume`,
              blockedReason: `resource_lock_busy:${lockRes.busyKey || 'unknown'}`,
              reason: 'lock_busy',
              extra: { busyKey: lockRes.busyKey || null },
            });
          }
          const lockHandles = lockRes.handles;
          let parsedRes = null;
          let attemptNum = progress.attempts;
          let executed = false;
          try {
            progress.attempts += 1;
            attemptNum = progress.attempts;
            state.sessions.coderLiveVerify = null;
            saveState(cwd, state);
            const skipPassedCases =
              progress.lastStatus === 'ENV_BLOCKED' ? [...progress.passedCases] : [];
            const previouslyFailedCases =
              progress.lastStatus === 'FAIL' ||
              (!progress.lastStatus &&
                Array.isArray(progress.failedCases) &&
                progress.failedCases.length > 0)
                ? [...progress.failedCases]
                : [];
            const deskMode = effectiveDrivers.includes('deskdive') || Boolean(progress.fallbackToDeskdive);
            const liveEnvCtx = getStage7LiveEnvContext();
            const liveCasesRelForPrompt =
              liveEnvCtx.planInfo.casesFileRelPath || planInfo.casesFileRelPath || planInfo.testCasesFileRaw || null;
            const prompt = PROMPTS.coderLiveVerify({
              attempt: attemptNum,
              phase: attemptPhase,
              passedCases: [...progress.passedCases],
              pendingCases: [...progress.pendingCases],
              previouslyFailedCases,
              skipPassedCases,
              fallbackToDeskdive: deskMode,
              driversUsed: [...progress.driversUsed],
              casesFile: liveCasesRelForPrompt,
              adbSerial: planInfo.adbSerial || null,
              androidPackage: planInfo.androidPackage || null,
              prdEnabled: state.prdEnabled,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            });
            const beforeFp = fingerprint();
            const liveProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
              'review-post-live.md',
              'review-post-live.diff',
              ...(state.prdEnabled ? ['prd.md'] : []),
              ...getLiveCasesProtectionEntries(),
              ...getLiveAssetsProtectionEntries(),
            ]);
            try {
              if (fs.existsSync(stage7ReportPath)) fs.unlinkSync(stage7ReportPath);
            } catch {
              // ignore stale report cleanup failure
            }
            executed = true;
            const res = await callOpencode({
              stageLabel: `live_verify_r${attemptNum}`,
              logicalStep: 'live_verify',
              sessionKey: 'coderLiveVerify',
              prompt,
              initialSessionId: null,
              title: `Super-Orch live_verify #${attemptNum}`,
              timeoutMs: config.liveVerifyTimeoutMs ?? 15 * 60 * 1000,
              extraEnv: liveEnvCtx.extraEnv,
              redactValues: liveEnvCtx.redactValues,
            });
            const afterFp = fingerprint();
            const restored = restoreProtectedAiFiles(cwd, liveProtectedSnapshot, {
              logger,
              stageLabel: `live_verify_r${attemptNum}`,
            });
            if (restored.length > 0) {
              ensureReviewMetrics().protectedAiRestoredCount += restored.length;
            }
            if (fingerprintChanged(beforeFp, afterFp)) {
              ensureReviewMetrics().sourceGuardTriggered += 1;
              saveState(cwd, state);
              throw createTypedError(
                'DeepSeek modified business source files during live_verify; refusing to continue. Restore repository files and run `super-orch --resume`.',
                { kind: 'non_retryable', retryable: false },
              );
            }
            parsedRes = parseLiveVerifyResult(res.text, { reportPath: stage7ReportPath });
            if (currentRedactionValues.length > 0) {
              for (const key of ['summary', 'humanAction', 'blockedReason']) {
                if (typeof parsedRes[key] === 'string') {
                  parsedRes[key] = redactWithCurrentSecrets(parsedRes[key]);
                }
              }
              parsedRes.warnings = (parsedRes.warnings || []).map((w) => redactWithCurrentSecrets(String(w)));
              try {
                if (fs.existsSync(stage7ReportPath)) {
                  const rawReport = fs.readFileSync(stage7ReportPath, 'utf8');
                  const redactedReport = redactWithCurrentSecrets(rawReport);
                  if (redactedReport !== rawReport) fs.writeFileSync(stage7ReportPath, redactedReport, 'utf8');
                }
              } catch {
                // sanitized report best-effort
              }
            }
            for (const warning of parsedRes.warnings || []) {
              logger.warn(`[live_verify_r${attemptNum}] ${warning}`);
            }
          } finally {
            try {
              releaseResourceLocks(lockHandles);
            } catch {
              // ignore lock release failure
            }
            if (executed) state.liveVerifyGateApproved = false;
            saveState(cwd, state);
          }

          const priorLastStatus = typeof progress.lastStatus === 'string' ? progress.lastStatus : null;
          const priorPassedCases = Array.isArray(progress.passedCases) ? [...progress.passedCases] : [];
          const priorDriversUsed = Array.isArray(progress.driversUsed) ? [...progress.driversUsed] : [];
          const mergePriorProgress = priorLastStatus === 'ENV_BLOCKED';
          progress.lastStatus = parsedRes.status;
          progress.passedCases = mergePriorProgress
            ? mergeCaseLists(priorPassedCases, parsedRes.passedCases)
            : [...parsedRes.passedCases];
          progress.pendingCases = [...parsedRes.pendingCases];
          progress.failedCases = [...parsedRes.failedCases];
          progress.driversUsed = mergePriorProgress
            ? [...new Set([...priorDriversUsed, ...(Array.isArray(parsedRes.driversUsed) ? parsedRes.driversUsed : [])])]
            : [...new Set(Array.isArray(parsedRes.driversUsed) ? parsedRes.driversUsed : [])];
          state.liveVerifyStatus =
            parsedRes.status === 'ENV_BLOCKED' ? 'env_blocked' : 'failed';
          state.steps.live_verify = {
            ...(state.steps.live_verify && typeof state.steps.live_verify === 'object'
              ? state.steps.live_verify
              : {}),
            updatedAt: new Date().toISOString(),
            status: parsedRes.status,
            lastStatus: parsedRes.status,
            attempt: attemptNum,
            phase: attemptPhase,
            driversUsed: [...progress.driversUsed],
            passedCount: parsedRes.passedCount,
            failedCount: parsedRes.failedCount,
            blockedCount: parsedRes.blockedCount,
            passedCases: [...progress.passedCases],
            failedCases: [...parsedRes.failedCases],
            pendingCases: [...parsedRes.pendingCases],
            blockedReason: parsedRes.blockedReason,
            humanAction: parsedRes.humanAction,
            summary: parsedRes.summary,
          };
          saveState(cwd, state);
          logger.info(
            `[live_verify_r${attemptNum}] status=${parsedRes.status} (passed=${parsedRes.passedCount}, failed=${parsedRes.failedCount}, blocked=${parsedRes.blockedCount}${parsedRes.driversUsed.length ? `, drivers=${parsedRes.driversUsed.join('+')}` : ''})`,
          );
          const liveAttemptBtw = await drainBtwQueue({
            justFinishedStep: 'live_verify',
            nextPlannedStep:
              parsedRes.status === 'PASS'
                ? 'audit_post_live'
                : parsedRes.status === 'FAIL'
                  ? 'live_fix'
                  : 'live_verify',
          });
          if (liveAttemptBtw.restart) continue stageLoop;

          if (
            parsedRes.fallbackRequested &&
            parsedRes.status === 'ENV_BLOCKED' &&
            planInfo.fallback === 'deskdive' &&
            Array.isArray(planInfo.drivers) &&
            planInfo.drivers.includes('orca-computer') &&
            !progress.fallbackToDeskdive
          ) {
            progress.fallbackToDeskdive = true;
            saveState(cwd, state);
            logger.warn(
              `[live_verify_r${attemptNum}] DeepSeek reported treeText degradation and requested DeskDive fallback; switching to gated DeskDive mode.`,
            );
            continue;
          }

          if (parsedRes.status === 'ENV_BLOCKED') {
            const action =
              parsedRes.humanAction ||
              (parsedRes.fallbackRequested
                ? '计划未允许 DeskDive 降级或环境仍不可用；请修复真实环境或调整计划后运行 super-orch --resume'
                : '请按现场提示完成人工操作后运行 super-orch --resume');
            const lower = action.toLowerCase();
            const tag =
              /登录|扫码|验证码|2fa|二次认证|认证|login|qr/.test(lower)
                ? '等待登录'
                : /鼠标|deskdive|自绘/.test(lower)
                  ? '切DeskDive'
                  : '环境阻断';
            if (parsedRes.fallbackRequested) {
              // Fallback requests that could not be applied (plan disallows it / already in DeskDive)
              // keep the legacy immediate needs_human pause; inline TTY waiting is only for
              // human-actionable ENV_BLOCKED (non fallback_requested) pauses.
              pauseLiveVerifyHuman({
                kind: 'live_verify_env_blocked',
                tag,
                humanAction: action,
                blockedReason: parsedRes.blockedReason || `env_blocked:${attemptNum}`,
                reason: 'env_blocked',
                summary: parsedRes.summary || null,
                extra: {
                  status: 'ENV_BLOCKED',
                  attempt: attemptNum,
                  blockedCount: parsedRes.blockedCount,
                  passedCases: [...progress.passedCases],
                  pendingCases: [...progress.pendingCases],
                  fallbackRequested: true,
                },
              });
            }
            const waitRecord = normalizeStage7HumanRecord({
              kind: 'live_verify_env_blocked',
              tag,
              humanAction: action,
              blockedReason: parsedRes.blockedReason || `env_blocked:${attemptNum}`,
              reason: 'env_blocked',
              summary: parsedRes.summary || null,
              extra: {
                status: 'ENV_BLOCKED',
                attempt: attemptNum,
                blockedCount: parsedRes.blockedCount,
                passedCases: [...progress.passedCases],
                pendingCases: [...progress.pendingCases],
                fallbackRequested: false,
              },
            });
            state.liveVerifyNeedsHuman = waitRecord;
            state.liveVerifyStatus = 'env_blocked';
            state.status = 'needs_human';
            const waitEnvCtx = getStage7LiveEnvContext();
            const waitReadiness = evaluateLiveInputReadiness(
              waitEnvCtx.requiredInputs,
              waitEnvCtx.mergedEnv,
              {
                missingAssetRoots: waitEnvCtx.missingAssetRoots || [],
                missingFixtures: waitEnvCtx.missingFixtures || [],
              },
            );
            const configuredWaitTimeout = Number(config.liveHumanWaitTimeoutMs);
            const waitTimeoutMs =
              Number.isFinite(configuredWaitTimeout) && configuredWaitTimeout >= 0
                ? Math.trunc(configuredWaitTimeout)
                : 600000;
            state.liveVerifyWait = {
              active: true,
              startedAt: new Date().toISOString(),
              timeoutMs: waitTimeoutMs,
              inputsFile: '.ai/live-inputs.local.env',
              humanAction: waitRecord.humanAction,
              missingEnvKeys: [...waitReadiness.missingEnvKeys],
              missingManualTasks: [...waitReadiness.missingManualTasks],
            };
            const waitStdin = deps.stdin !== undefined ? deps.stdin : process.stdin;
            const waitStdout = deps.stdout !== undefined ? deps.stdout : process.stdout;
            const waitUsesTty =
              deps.isTTY === false
                ? false
                : (deps.isTTY === true ||
                    Boolean(waitStdin && waitStdout && waitStdin.isTTY && waitStdout.isTTY)) &&
                  Boolean(waitStdin && typeof waitStdin.on === 'function');
            let waitCountIncremented = false;
            if (waitUsesTty) {
              progress.waitCount = Math.max(0, Number(progress.waitCount || 0) || 0) + 1;
              waitCountIncremented = true;
              state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            }
            saveState(cwd, state);
            await notifyStage7HumanOnce(waitRecord);
            if (waitUsesTty) {
              logger.info(
                `[Stage 7] 正在终端等待人工操作：${waitRecord.humanAction}。本地输入文件：.ai/live-inputs.local.env；缺失项：${
                  [
                    ...waitReadiness.missingEnvKeys,
                    ...waitReadiness.missingManualTasks,
                  ].join(', ') || '无'
                }（仅显示键名/任务名，不显示值）。按 Enter 继续重试，输入 q 退出后可用 --resume 续跑。`,
              );
            }
            const liveWaitFn =
              typeof deps.waitForHumanInput === 'function'
                ? deps.waitForHumanInput
                : waitForHumanAction;
            let waitRes;
            try {
              waitRes = await liveWaitFn({
                humanAction: waitRecord.humanAction,
                inputsFile: '.ai/live-inputs.local.env',
                missingItems: waitReadiness.missingItems,
                timeoutMs: waitTimeoutMs,
                stdin: waitStdin,
                stdout: waitStdout,
                isTTY: deps.isTTY,
                signal: deps.waitSignal || deps.signal || null,
              });
            } catch {
              waitRes = { action: 'quit' };
            }
            const waitAction = waitRes?.action || 'non_tty';
            if (waitAction === 'non_tty' && waitCountIncremented) {
              progress.waitCount = Math.max(0, Number(progress.waitCount || 0) - 1);
            }
            if (waitAction === 'continue') {
              const afterWaitCtx = getStage7LiveEnvContext();
              const afterWaitReadiness = evaluateLiveInputReadiness(
                afterWaitCtx.requiredInputs,
                afterWaitCtx.mergedEnv,
                {
                  missingAssetRoots: afterWaitCtx.missingAssetRoots || [],
                  missingFixtures: afterWaitCtx.missingFixtures || [],
                },
              );
              if (!afterWaitReadiness.ready) {
                const stillMissing = [
                  ...afterWaitReadiness.missingEnvKeys,
                  ...afterWaitReadiness.missingManualTasks,
                ];
                state.liveVerifyWait = {
                  ...state.liveVerifyWait,
                  active: false,
                  action: 'missing_inputs',
                  finishedAt: new Date().toISOString(),
                  missingEnvKeys: [...afterWaitReadiness.missingEnvKeys],
                  missingManualTasks: [...afterWaitReadiness.missingManualTasks],
                };
                state.liveVerifyNeedsHuman = normalizeStage7HumanRecord({
                  ...waitRecord,
                  comment: null,
                  humanAction: `${waitRecord.humanAction}（仍缺少输入: ${stillMissing.join(', ') || 'required inputs'}；请补充 .ai/live-inputs.local.env 后运行 super-orch --resume）`,
                });
                state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
                saveState(cwd, state);
                const err = new Error(
                  `Live Verify paused for human action (${state.liveVerifyNeedsHuman.kind}): ${state.liveVerifyNeedsHuman.humanAction}. Run \`super-orch --resume\` after resolving it.`,
                );
                err.needsHuman = true;
                err.retryable = false;
                err.stage7Human = true;
                throw err;
              }
              state.liveVerifyWait = {
                ...state.liveVerifyWait,
                active: false,
                action: 'continue',
                finishedAt: new Date().toISOString(),
              };
              state.liveVerifyNeedsHuman = null;
              state.status = 'running';
              state.error = null;
              state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
              saveState(cwd, state);
              logger.ok(
                '[Stage 7] 人工输入已就绪，重新获取资源锁并继续 live_verify（保留已通过用例/已用驱动，不消耗 live_fix 轮次）。',
              );
              continue;
            }
            state.liveVerifyWait = {
              ...state.liveVerifyWait,
              active: false,
              action: waitAction,
              finishedAt: new Date().toISOString(),
            };
            state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            saveState(cwd, state);
            const err = new Error(
              `Live Verify paused for human action (${waitRecord.kind}): ${waitRecord.humanAction}. Run \`super-orch --resume\` after resolving it.`,
            );
            err.needsHuman = true;
            err.retryable = false;
            err.stage7Human = true;
            err.stage7AlreadyNotified = true;
            throw err;
          }

          if (parsedRes.status === 'PASS') {
            const coverageCheck = evaluateLiveVerifyCoverage(planInfo, parsedRes, {
              plannedDrivers: planInfo.drivers,
              cumulativeDriversUsed: [...progress.driversUsed],
              cumulativePassedCases: [...progress.passedCases],
              fallbackToDeskdive: Boolean(progress.fallbackToDeskdive),
            });
            if (!coverageCheck.ok || coverageCheck.coverageGap) {
              const gapSummary = `Live Verify coverage gap: ${coverageCheck.notes.join('; ') || 'required coverage missing'}`;
              state.liveVerifyStatus = 'failed';
              pauseLiveVerifyHuman({
                kind: 'live_verify_coverage_gap',
                tag: '覆盖缺口',
                humanAction: `${gapSummary}。请补齐受影响端 E2E 用例/环境后运行 super-orch --resume`,
                blockedReason: `live_verify_coverage_gap:surfaces=${coverageCheck.missingSurfaces.join(',') || 'none'};drivers=${coverageCheck.missingDrivers.join(',') || 'none'}`,
                reason: 'coverage_gap',
                summary: gapSummary,
                extra: {
                  coverageGap: true,
                  missingSurfaces: [...coverageCheck.missingSurfaces],
                  missingDrivers: [...coverageCheck.missingDrivers],
                  passedCases: [...progress.passedCases],
                  pendingCases: [...progress.pendingCases],
                },
              });
            }
            state.liveVerifyStatus = 'passed';
            if (attemptPhase === 'final_verify') {
              const postAuditStep = state.steps.audit_post_live || {};
              const postBlocking = Number(postAuditStep.blockingCount || 0);
              if (config.strictAudit && postBlocking > 0) {
                pauseLiveVerifyHuman({
                  kind: 'post_live_strict_audit_gate',
                  tag: '终审门控',
                  humanAction: `增量终审仍有 ${postBlocking} 个 blocking 未复审，请修复代码/验证后运行 super-orch --resume`,
                  blockedReason: `post_live_strict_audit_gate:blocking=${postBlocking}`,
                  reason: 'strict_audit_gate',
                  summary: postAuditStep.summary || null,
                  extra: {
                    blockingCount: postBlocking,
                    blockingIds: postAuditStep.blockingIds || [],
                  },
                });
              }
              progress.phase = 'done';
              saveState(cwd, state);
              continue;
            }
            const preCp = progress.preLiveCp;
            const latestLiveCp =
              progress.latestLiveCp || state.checkpoints.cp6 || state.checkpoints.cp5 || null;
            const refChanged = Boolean(preCp && latestLiveCp && preCp !== latestLiveCp);
            const worktreeChanged = Boolean(
              preCp &&
                typeof git.hasWorkingChanges === 'function' &&
                git.hasWorkingChanges(cwd, { extraExcludes: getCasesExtraExcludes() }),
            );
            const needsPostAudit = Boolean(
              progress.liveFixMadeChanges &&
                config.postLiveAudit !== false &&
                (refChanged || worktreeChanged || !preCp),
            );
            if (needsPostAudit) {
              progress.phase = 'audit_post_live';
              saveState(cwd, state);
              logger.info(
                '[live_verify] PASS after live_fix code changes; scheduling incremental audit_post_live.',
              );
              continue;
            }
            progress.phase = 'done';
            saveState(cwd, state);
            continue;
          }

          // FAIL flow
          logger.warn(
            `[live_verify_r${attemptNum}] FAIL (failed_cases=${parsedRes.failedCases.join(', ') || 'n/a'})`,
          );
          if (progress.fixRoundsRun >= maxLiveFixRounds) {
            const humanAction = '达修复上限，请查看 .ai/e2e-report.md';
            pauseLiveVerifyHuman({
              kind: 'live_verify_failed',
              tag: 'E2E失败',
              humanAction,
              blockedReason:
                parsedRes.blockedReason ||
                `live_verify_failed:${parsedRes.failedCases.join(',') || 'unknown'}`,
              reason: 'max_live_fix_rounds_exhausted',
              summary: parsedRes.summary || null,
              extra: {
                status: 'FAIL',
                failedCases: [...parsedRes.failedCases],
                fixRoundsRun: progress.fixRoundsRun,
                attempts: attemptNum,
              },
            });
          }

          const fixRoundNum = progress.fixRoundsRun + 1;
          logger.step(
            `${stageTag(7)} live_fix 修复真实环境 E2E 失败 (Round ${fixRoundNum}/${maxLiveFixRounds})`,
          );
          const beforeFixFp = fingerprint();
          const liveFixCasesResolution = getLiveCasesResolution(planTextNow);
          const liveFixCasesRel =
            liveFixCasesResolution.info.casesFileRelPath ||
            liveFixCasesResolution.casesFile?.relPath ||
            null;
          const fixRes = await runLiveCoderStageWithVerify({
            stageLabel: `live_fix_r${fixRoundNum}`,
            logicalStep: 'live_fix',
            sessionKey: 'coderLiveFix',
            initialPrompt: PROMPTS.coderLiveFix({
              attempt: fixRoundNum,
              maxRounds: maxLiveFixRounds,
              fixRound: fixRoundNum,
              casesFile: liveFixCasesRel,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            }),
            initialTitle: `Super-Orch live_fix #${fixRoundNum}`,
            forceFreshInitial: true,
            injectLiveInputs: true,
          });
          const afterFixFp = fingerprint();
          const fixChanged = fingerprintChanged(beforeFixFp, afterFixFp);
          markLiveStageCodeChanged(fixChanged);
          if (fixRes.blocker?.triggered) {
            if (progress.triageCount >= 1) {
              pauseLiveVerifyHuman({
                kind: 'live_triage_abort',
                tag: '需人工决策',
                humanAction:
                  '轻量裁决预算已用尽，请人工审阅 .ai/blocker.md 后运行 super-orch --resume',
                blockedReason: 'live_triage_budget_exhausted',
                reason: 'live_triage_budget_exhausted',
                extra: { blockerReason: fixRes.blocker.reason || null },
              });
            }
            progress.triageCount += 1;
            saveState(cwd, state);
            const triageStageLabel = `live_triage_r${progress.triageCount}`;
            logger.step(`${stageTag(7)} 轻量 live_triage 裁决 (Neo)`);
            const beforeTriagePlanText = fs.existsSync(planPath)
              ? fs.readFileSync(planPath, 'utf8')
              : '';
            const blockerPath = path.join(cwd, '.ai', 'blocker.md');
            const handoffPath = path.join(cwd, '.ai', 'replan-handoff.md');
            const beforeTriageHandoffText = fs.existsSync(handoffPath)
              ? fs.readFileSync(handoffPath, 'utf8')
              : null;
            const triageCasesInfo = getLiveCasesResolution(beforeTriagePlanText);
            const beforeTriageCasesRel =
              triageCasesInfo.info.casesFileRelPath || triageCasesInfo.casesFile?.relPath || null;
            const beforeTriageCasesAbs = beforeTriageCasesRel ? path.resolve(cwd, beforeTriageCasesRel) : null;
            const beforeTriageCasesText =
              beforeTriageCasesAbs && fs.existsSync(beforeTriageCasesAbs)
                ? fs.readFileSync(beforeTriageCasesAbs, 'utf8')
                : null;
            const triageExtraExcludes = getCasesExtraExcludes(beforeTriagePlanText);
            const beforeTriageFp =
              typeof git.getWorkingTreeFingerprint === 'function'
                ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: triageExtraExcludes })
                : fingerprint();
            const triageProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
              'e2e-report.md',
              'live-fix-response.md',
              'review-post-live.md',
              'review-post-live.diff',
              ...(state.prdEnabled ? ['prd.md'] : []),
              ...getLiveAssetsProtectionEntries(),
            ]).filter((item) => item.name !== 'plan.md');
            const triageRes = await callAgy({
              stageLabel: triageStageLabel,
              logicalStep: 'live_triage',
              prompt: PROMPTS.neoLiveTriage({
                triggerReason: fixRes.blocker.reason || 'blocker_during_live_fix',
              }),
              schemaName: `live-triage-${progress.triageCount}`,
              schemaObj: LIVE_TRIAGE_SCHEMA,
            });
            const afterTriageFp =
              typeof git.getWorkingTreeFingerprint === 'function'
                ? git.getWorkingTreeFingerprint(cwd, { extraExcludes: triageExtraExcludes })
                : fingerprint();
            const restoredTriage = restoreProtectedAiFiles(cwd, triageProtectedSnapshot, {
              logger,
              stageLabel: triageStageLabel,
            });
            if (restoredTriage.length > 0) {
              ensureReviewMetrics().protectedAiRestoredCount += restoredTriage.length;
            }
            if (fingerprintChanged(beforeTriageFp, afterTriageFp)) {
              ensureReviewMetrics().sourceGuardTriggered += 1;
              if (
                beforeTriagePlanText &&
                fs.existsSync(planPath) &&
                fs.readFileSync(planPath, 'utf8') !== beforeTriagePlanText
              ) {
                fs.writeFileSync(planPath, beforeTriagePlanText, 'utf8');
                logger.warn(
                  `[${triageStageLabel}] Restored .ai/plan.md to pre-triage snapshot before halting.`,
                );
              }
              if (beforeTriageCasesAbs) {
                try {
                  if (beforeTriageCasesText === null) {
                    if (fs.existsSync(beforeTriageCasesAbs)) fs.unlinkSync(beforeTriageCasesAbs);
                  } else {
                    fs.writeFileSync(beforeTriageCasesAbs, beforeTriageCasesText, 'utf8');
                  }
                } catch {
                  // ignore cases restore failure
                }
              }
              saveState(cwd, state);
              throw createTypedError(
                `Neo modified business source files during ${triageStageLabel}; refusing to continue. Restore repository files and run \`super-orch --resume\`.`,
                { kind: 'non_retryable', retryable: false },
              );
            }
            let triageOut = triageRes.structuredOutput;
            if (!triageOut || typeof triageOut !== 'object' || Array.isArray(triageOut)) {
              triageOut = null;
              for (const candidate of extractBalancedJsonObjects(triageRes.text || '').reverse()) {
                try {
                  const parsed = JSON.parse(candidate);
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    triageOut = parsed;
                    break;
                  }
                } catch {
                  // try next candidate
                }
              }
            }
            triageOut = triageOut && typeof triageOut === 'object' ? triageOut : {};
            const validTriageDecisions = new Set([
              'PATCH_TEST_CASES',
              'PATCH_CODE_GUIDANCE',
              'ABORT_TO_HUMAN',
            ]);
            const triageDecision = validTriageDecisions.has(triageOut.decision)
              ? triageOut.decision
              : 'ABORT_TO_HUMAN';
            const triageRootCause = String(
              triageOut.root_cause || triageRes.text || 'live_fix reported blocker',
            ).trim();
            const triageHandoff = String(triageOut.handoff_note || triageRootCause).trim();
            const triageScopeChanged = Boolean(triageOut.scope_changed);
            const triageCasesAfter =
              beforeTriageCasesAbs && fs.existsSync(beforeTriageCasesAbs)
                ? fs.readFileSync(beforeTriageCasesAbs, 'utf8')
                : null;
            const triageCasesChanged = triageCasesAfter !== beforeTriageCasesText;
            const restoreTriageCases = (label) => {
              if (!beforeTriageCasesAbs) return;
              try {
                if (beforeTriageCasesText === null) {
                  if (fs.existsSync(beforeTriageCasesAbs)) fs.unlinkSync(beforeTriageCasesAbs);
                } else {
                  fs.writeFileSync(beforeTriageCasesAbs, beforeTriageCasesText, 'utf8');
                }
                logger.warn(
                  `[${label}] Restored independent live cases file to pre-triage snapshot.`,
                );
              } catch {
                // best-effort restore
              }
            };
            if (triageDecision !== 'PATCH_TEST_CASES' && triageCasesChanged) {
              restoreTriageCases(triageStageLabel);
            }
            recordStepResult(state, 'live_triage', {
              runner: 'agy',
              durationSec: triageRes.durationSec,
              usage: triageRes.usage,
              conversationId: triageRes.conversationId,
              decision: triageDecision,
              rootCause: triageRootCause,
              scopeChanged: triageScopeChanged,
              trigger: fixRes.blocker.reason || 'blocker_during_live_fix',
            });
            if (triageDecision === 'ABORT_TO_HUMAN') {
              const handoffNow = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, 'utf8') : '';
              if (!handoffNow.trim() || handoffNow === beforeTriageHandoffText) {
                fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
                fs.writeFileSync(
                  handoffPath,
                  `# Live Triage Handoff (ABORT_TO_HUMAN)\n\n- **Root Cause**: ${triageRootCause}\n\n${triageHandoff}\n`,
                  'utf8',
                );
              }
              if (!fs.existsSync(blockerPath)) {
                fs.writeFileSync(
                  blockerPath,
                  `# Live Triage Blocker\n\n${triageRootCause}\n`,
                  'utf8',
                );
              }
              saveState(cwd, state);
              pauseLiveVerifyHuman({
                kind: 'live_triage_abort',
                tag: '需人工决策',
                humanAction: `Neo 拒绝在第 7 步自动大改，需要人工拍板：${triageRootCause}`,
                blockedReason: `live_triage_abort:${triageRootCause}`,
                reason: 'ABORT_TO_HUMAN',
                summary: triageHandoff,
                extra: {
                  rootCause: triageRootCause,
                  handoffNote: triageHandoff,
                  scopeChanged: triageScopeChanged,
                },
              });
            }
            if (triageDecision === 'PATCH_TEST_CASES') {
              const afterTriagePlanText = fs.existsSync(planPath)
                ? fs.readFileSync(planPath, 'utf8')
                : beforeTriagePlanText;
              const guard = enforceLiveCasesOnlyEdit(beforeTriagePlanText, afterTriagePlanText);
              if (guard.outOfScope) {
                logger.warn(
                  `[${triageStageLabel}] Neo edited plan sections outside ## Replan Log; restored out-of-scope sections (PATCH_TEST_CASES must edit the independent cases file).`,
                );
              }
              if (guard.changed || guard.outOfScope) {
                fs.writeFileSync(planPath, guard.plan, 'utf8');
              }
              // Validate cases-file modifications; never allow deleting/weakening coverage.
              let casesRejected = false;
              if (triageCasesChanged) {
                const casesValidation = validateUpdatedCasesFile(cwd, config, guard.plan);
                if (!casesValidation.ok) {
                  casesRejected = true;
                  restoreTriageCases(triageStageLabel);
                  ensureReviewMetrics().protectedAiRestoredCount += 1;
                  state.steps.live_triage = {
                    ...(state.steps.live_triage || {}),
                    casesUpdateRejected: true,
                  };
                  logger.warn(
                    `[${triageStageLabel}] PATCH_TEST_CASES would leave the cases file missing/invalid or reduce affected-surface coverage; restored cases snapshot.`,
                  );
                }
              }
              if (fs.existsSync(blockerPath)) fs.unlinkSync(blockerPath);
              if (triageCasesChanged && !casesRejected) {
                progress.passedCases = [];
                progress.driversUsed = [];
              }
              progress.lastStatus = 'FAIL';
              saveState(cwd, state);
              logger.ok(
                `[${triageStageLabel}] decision=PATCH_TEST_CASES — independent cases file updated${casesRejected ? ' (invalid/coverage-reducing update rejected and restored)' : ''}; zero business code change, skipping static verify and fix-round consumption.`,
              );
              const triagePatchBtw = await drainBtwQueue({
                justFinishedStep: 'live_triage',
                nextPlannedStep: 'live_verify',
              });
              if (triagePatchBtw.restart) continue stageLoop;
              continue;
            }

            // PATCH_CODE_GUIDANCE
            const handoffNow = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, 'utf8') : '';
            if (!handoffNow.trim() || handoffNow === beforeTriageHandoffText) {
              fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
              fs.writeFileSync(
                handoffPath,
                `# Live Triage Guidance\n\n- **Root Cause**: ${triageRootCause}\n- **Scope Changed**: ${triageScopeChanged}\n\n${triageHandoff}\n`,
                'utf8',
              );
            }
            if (fs.existsSync(blockerPath)) fs.unlinkSync(blockerPath);
            const beforeGuidFp = fingerprint();
            const guidRes = await runLiveCoderStageWithVerify({
              stageLabel: `live_fix_r${fixRoundNum}_guidance`,
              logicalStep: 'live_fix',
              sessionKey: 'coderLiveFix',
              initialPrompt: PROMPTS.coderLiveFix({
                attempt: fixRoundNum,
                maxRounds: maxLiveFixRounds,
                guidance: true,
                fixRound: fixRoundNum,
                casesFile: liveFixCasesRel,
                steeringNotes: state.steeringNotes,
                activeSteering: state.activeSteering,
              }),
              initialTitle: `Super-Orch live_fix guidance #${fixRoundNum}`,
              forceFreshInitial: true,
              injectLiveInputs: true,
            });
            const afterGuidFp = fingerprint();
            const guidChanged = fingerprintChanged(beforeGuidFp, afterGuidFp);
            markLiveStageCodeChanged(guidChanged);
            if (guidRes.blocker?.triggered) {
              pauseLiveVerifyHuman({
                kind: 'live_triage_abort',
                tag: '需人工决策',
                humanAction:
                  'PATCH_CODE_GUIDANCE 小修仍触发 blocker，请人工审阅 .ai/blocker.md 后运行 super-orch --resume',
                blockedReason: `live_triage_abort:${guidRes.blocker.reason || 'blocker_after_guidance'}`,
                reason: 'blocker_after_guidance',
                extra: { blockerReason: guidRes.blocker.reason || null },
              });
            }
            if (guidRes.verifyFailed) {
              pauseLiveVerifyHuman({
                kind: 'live_verify_failed',
                tag: 'E2E失败',
                humanAction:
                  'PATCH_CODE_GUIDANCE 小修后静态校验重试耗尽，请查看 .ai/verify-error.log 并修复后运行 super-orch --resume',
                blockedReason: `static_verify_failed_after_guidance:${guidRes.escalationReason || 'verify_exhausted'}`,
                reason: 'static_verify_failed',
                extra: { failedCommand: guidRes.failedCommand || null },
              });
            }
            const cp5Guid =
              typeof git.createCheckpoint === 'function'
                ? git.createCheckpoint(cwd, `checkpoint-5 after live_fix guidance round ${fixRoundNum}`, {
                    extraExcludes: getCasesExtraExcludes(),
                  })
                : null;
            if (cp5Guid) state.checkpoints.cp5 = cp5Guid;
            if (cp5Guid) progress.latestLiveCp = cp5Guid;
            progress.fixRoundsRun += 1;
            progress.totalFixRoundsRun += 1;
            recordStepResult(state, 'live_fix', {
              runner: 'opencode',
              durationSec: guidRes.coderRes?.durationSec,
              usage: guidRes.coderRes?.usage,
              sessionId: guidRes.coderRes?.sessionId,
              verifyRetries: guidRes.retries || 0,
              verifySkipped: Boolean(guidRes.verifySkipped),
              attempt: fixRoundNum,
              changedFiles: guidChanged,
              checkpoint: cp5Guid,
              guidance: true,
              ...(Array.isArray(guidRes.protectedAiRestored) && guidRes.protectedAiRestored.length > 0
                ? { protectedAiRestored: guidRes.protectedAiRestored }
                : {}),
            });
            progress.lastStatus = 'FAIL';
            saveState(cwd, state);
            logger.ok(
              `[${triageStageLabel}] decision=PATCH_CODE_GUIDANCE — localized fix applied and static verify passed; re-running live_verify.`,
            );
            const liveFixGuidanceBtw = await drainBtwQueue({
              justFinishedStep: 'live_fix',
              nextPlannedStep: 'live_verify',
            });
            if (liveFixGuidanceBtw.restart) continue stageLoop;
            continue;
          }
          if (fixRes.verifyFailed) {
            pauseLiveVerifyHuman({
              kind: 'live_verify_failed',
              tag: 'E2E失败',
              humanAction:
                'live_fix 后静态校验重试耗尽，请查看 .ai/verify-error.log 并修复后运行 super-orch --resume',
              blockedReason: `static_verify_failed_after_live_fix:${fixRes.escalationReason || 'verify_exhausted'}`,
              reason: 'static_verify_failed',
              extra: { failedCommand: fixRes.failedCommand || null },
            });
          }
          const cp5 =
            typeof git.createCheckpoint === 'function'
              ? git.createCheckpoint(cwd, `checkpoint-5 after live_fix round ${fixRoundNum}`, {
                  extraExcludes: getCasesExtraExcludes(),
                })
              : null;
          if (cp5) state.checkpoints.cp5 = cp5;
          if (cp5) progress.latestLiveCp = cp5;
          progress.fixRoundsRun += 1;
          progress.totalFixRoundsRun += 1;
          recordStepResult(state, 'live_fix', {
            runner: 'opencode',
            durationSec: fixRes.coderRes?.durationSec,
            usage: fixRes.coderRes?.usage,
            sessionId: fixRes.coderRes?.sessionId,
            verifyRetries: fixRes.retries || 0,
            verifySkipped: Boolean(fixRes.verifySkipped),
            attempt: fixRoundNum,
            changedFiles: fixChanged,
            checkpoint: cp5,
            ...(Array.isArray(fixRes.protectedAiRestored) && fixRes.protectedAiRestored.length > 0
              ? { protectedAiRestored: fixRes.protectedAiRestored }
              : {}),
          });
          progress.lastStatus = 'FAIL';
          saveState(cwd, state);
          logger.ok(
            `[live_fix_r${fixRoundNum}] static verify passed and checkpoint cp5 recorded; re-running live_verify.`,
          );
          const liveFixBtw = await drainBtwQueue({
            justFinishedStep: 'live_fix',
            nextPlannedStep: 'live_verify',
          });
          if (liveFixBtw.restart) continue stageLoop;
          continue;
        }
      }
    }

    const liveVerifyBtw = await drainBtwQueue({
      justFinishedStep: isDone('live_verify') ? 'live_verify' : null,
      nextPlannedStep: 'live_promote',
    });
    if (liveVerifyBtw.restart) continue stageLoop;

    // =========================================================================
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
        logger.step(`${stageTag(7)} 测试资产沉淀自动晋升 (.live-tests/)`);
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
              : path.join(cwd, '.ai', 'live-verify-cases.md'),
            passedCases: Array.isArray(state.liveVerifyProgress?.passedCases)
              ? [...state.liveVerifyProgress.passedCases]
              : [],
            stagingDir: path.join(cwd, '.ai', 'live-fixtures-staging'),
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
    if (syncPrdBtw.restart) continue stageLoop;

    // =========================================================================
    // Stage C: Final PRD anti-drift sync (before squash soft reset)
    // =========================================================================
    if (config.prd !== false && state.prdEnabled && !isDone('sync_prd')) {
      setProgress('sync_prd', '[收尾] DeepSeek 终版 PRD 反漂移校准 (.ai/prd.md)', { icon: '📝' });
      const prdSyncDiffPath = path.join(cwd, '.ai', 'prd-sync.diff');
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
          '[sync_prd] DeepSeek modified files outside .ai/prd.md during final PRD sync; restored .ai/prd.md.',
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
          'DeepSeek modified repository files outside .ai/prd.md during sync_prd and safe git rollback is unavailable; refusing to mark completed with unaudited business source edits. Inspect `git status`, restore unintended edits, and run `super-orch --resume`.',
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
                `[sync_prd] Final PRD contained plaintext credential warning(s) (${nextPrdSecrets.join('; ')}); restored pre-sync .ai/prd.md and continuing finalize.`,
              );
              syncRecord = {
                changed: false,
                skippedReason: 'secret_guard',
                ...(syncProtectedRestored.length > 0 ? { protectedAiRestored: syncProtectedRestored } : {}),
              };
            } else if (!nextPrdExists || !nextPrdInfo.enabled || !nextPrdInfo.ready) {
              restoreBeforeSyncPrd();
              logger.warn(
                `[sync_prd] Final PRD failed validation (exists=${nextPrdExists}, enabled=${nextPrdInfo.enabled}, missing=${nextPrdInfo.missingSections.join(', ') || 'none'}, placeholder=${Boolean(nextPrdInfo.hasPlaceholder)}); restored pre-sync .ai/prd.md and continuing finalize.`,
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
          if (!String(syncErr.message || '').includes('outside .ai/prd.md')) {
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
            `[sync_prd] Final PRD sync runner failed (non-fatal): ${syncErr?.message || syncErr}; restored pre-sync .ai/prd.md and continuing finalize.`,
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
    if (syncPrdDoneBtw.restart) continue stageLoop;

    // =========================================================================
    // Finalize: squash WIP checkpoints, distill report, archive, publish formal report
    // =========================================================================
    state.currentStep = 'finalize';
    saveState(cwd, state);
    if (!config.keepWip && state.baseCommit) {
      const resetDone = git.softResetToBase(cwd, state.baseCommit);
      if (resetDone) {
        logger.info(`Squashed temporary WIP commits via git reset --soft ${state.baseCommit.slice(0, 8)}`);
      }
    }

    const verifyInfo = getVerifyInfo();
    const gitStat = git.isGitRepo(cwd)
      ? git.getStatusShort(cwd, { extraExcludes: getLocalLiveExcludes() })
      : '';
    const finalStatPath = path.join(cwd, '.ai', 'final-stat.txt');
    git.writeDiffFile(cwd, {
      fromRef: state.baseCommit,
      toRef: null,
      outPath: finalStatPath,
      maxChars: 24_000,
      diffExcludes: getDiffExcludes(getPlanText()),
    });

    state.finishedAt = new Date().toISOString();
    ensureRedactionValuesInitialized();
    let summaryPath = writeSummaryFile(cwd, state, {
      verifyInfo,
      gitStat,
      redactValues: currentRedactionValues,
    });

    const reportPath = path.join(cwd, '.ai', 'report.md');
    if (config.report !== false && !isDone('report')) {
      setProgress('report', '[收尾] DeepSeek 提炼开发报告 (.ai/report.md)', { icon: '📝' });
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
        const res = await callOpencode({
          stageLabel: 'report',
          prompt: PROMPTS.coderGenerateReport({
            casesFile: reportCasesRel,
            promoteSummary: state.livePromoteSummary,
            suiteSelection: state.liveVerifyCoverage?.suiteSelection || null,
            prdEnabled: state.prdEnabled,
            steeringNotes: state.steeringNotes,
            activeSteering: state.activeSteering,
          }),
          initialSessionId: null,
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
            'DeepSeek modified repository files outside .ai/ during report generation; refusing to mark completed. Inspect `git status` and restore unintended edits.',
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
    if (reportBtw.restart) continue stageLoop;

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
      nextPlannedStep: 'completed',
    });
    if (finalBtw.restart) continue stageLoop;

    state.status = 'completed';
    state.currentStep = null;
    state.finishedAt = new Date().toISOString();
    delete state.orcaAttentionTarget;
    saveState(cwd, state);
    ensureRedactionValuesInitialized();
    summaryPath = writeSummaryFile(cwd, state, {
      verifyInfo,
      gitStat,
      redactValues: currentRedactionValues,
    });

    if (archiveDir) {
      // Refresh summary.md and state.json inside the archive so archive pointers are self-consistent
      try {
        const archiveAbsDir = path.isAbsolute(archiveDir) ? archiveDir : path.join(cwd, archiveDir);
        fs.mkdirSync(archiveAbsDir, { recursive: true });
        fs.copyFileSync(summaryPath, path.join(archiveAbsDir, 'summary.md'));
        fs.copyFileSync(path.join(cwd, '.ai', 'state.json'), path.join(archiveAbsDir, 'state.json'));
      } catch (archiveErr) {
        logger.warn(`[finalize] Failed to refresh archive copies under ${archiveDir}: ${archiveErr.message}`);
      }
    }

    const finalVerdict = state.finalAuditVerdict || state.audit2Verdict || state.audit1Verdict || 'DONE';
    const unresolvedReview = state.reviewUnresolvedWarning;
    const unresolvedRound = unresolvedReview?.stage?.replace('audit_', '') || '2';
    const unresolvedHasBlocking = Number(unresolvedReview?.blockingCount || 0) > 0;
    const doneIcon = unresolvedHasBlocking ? '⚠️' : '✅';
    const steeringCommentSuffix =
      state.steeringCount > 0
        ? ` · 🎯 Steering×${state.steeringCount}${state.deltaCycle ? ` (deltaCycle=${state.deltaCycle})` : ''}`
        : '';
    const doneComment =
      (unresolvedReview
        ? unresolvedHasBlocking
          ? `⚠️ Super-Orch 完成但终审仍有 ${unresolvedReview.blockingCount} 个 blocking 未复审 · 请查看 .ai/review-${unresolvedRound}.md 与 .ai/report.md`
          : formalReportPath
            ? `✅ Super-Orch 完成 (${finalVerdict}, 无 blocking；recommended 已修未复审) · 报告已写入 ${formalReportPath}`
            : `✅ Super-Orch 完成 (${finalVerdict}, 无 blocking；recommended 已修未复审) · 请查看 .ai/review-${unresolvedRound}.md 与 .ai/report.md`
        : formalReportPath
          ? `✅ Super-Orch 完成 (${finalVerdict}) · 报告已写入 ${formalReportPath}`
          : `✅ Super-Orch 完成 (${finalVerdict}) · 请查收 .ai/report.md 与 git diff`) + steeringCommentSuffix;
    syncOrcaBadge({
      icon: doneIcon,
      comment: doneComment,
      workspaceStatus: 'in-review',
      unread: true,
    });
    if (unresolvedReview) {
      logger.warn(
        `Super-Orch completed with Review Unresolved Warning: ${finalVerdict} (blocking=${unresolvedReview.blockingCount ?? 0}, fix attempt not re-audited). See .ai/review-${unresolvedRound}.md and .ai/summary.md.`,
      );
    }
    logger.ok(`Super-Orch completed! Summary written to ${summaryPath}`);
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

    return {
      state,
      summaryPath,
      reportPath: fs.existsSync(reportPath) ? reportPath : null,
      archiveDir,
      formalReportPath,
    };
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
