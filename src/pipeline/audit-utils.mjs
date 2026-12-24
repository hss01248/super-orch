import fs from 'node:fs';
import path from 'node:path';
import { extractMarkdownSection, splitMarkdownH2, stepFenceState } from '../verify.mjs';
import { extractBalancedJsonObjects, isNonNegativeFiniteNumber } from './plan-utils.mjs';
import {
  detectSurfacesFromScope,
  inspectLiveVerificationPlan,
  surfaceListFromExemptions,
} from '../live-verify.mjs';

export function stripFencedCodeBlocks(text) {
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

export function normalizeAuditVerdict(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .trim()
    .replace(/^[`*_"'\s]+|[`*_"'\s]+$/g, '')
    .toUpperCase();
  if (cleaned === 'APPROVE' || cleaned === 'RE_REVIEW') return cleaned;
  if (cleaned === 'RE-REVIEW' || cleaned === 'REREVIEW') return 'RE_REVIEW';
  return null;
}

export function extractVerdictFromReviewText(text) {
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
 * Verify that `.super-orch/runtime/fix-N-response.md` addresses every blocking finding ID from the prior audit.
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

export function extractScopePatternsFromPlan(planText) {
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

export function isFileMatchedByScope(relFile, scopePatterns) {
  const file = String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '');
  for (const rawPat of scopePatterns) {
    const pat = rawPat.replace(/\/+$/, '');
    if (!pat) continue;
    if (pat.includes('*')) {
      const escaped = pat
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
        .replace(/\*\*/g, '__GLOBSTAR__')
        .replace(/\*/g, '[^/]*')
        .replace(/__GLOBSTAR_SLASH__/g, '(?:.*/)?')
        .replace(/__GLOBSTAR__/g, '.*');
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
import { getRuntimePath, getRuntimeRelPath } from '../paths.mjs';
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
    lines.push('Self-review artifact present: `.super-orch/runtime/self-review.md` (check `## Not Changed (Rationale)` for deferred risks)');
  }
  if (Array.isArray(missingResponseIds) && missingResponseIds.length > 0) {
    lines.push(
      `Fix response warning: missing explicit status for prior blocking ID(s): ${missingResponseIds.join(', ')} — verify each closely`,
    );
  }
  const planPath = getRuntimePath(cwd, 'plan.md');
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
      const casesFile = liveInfo.casesFileRelPath || liveInfo.testCasesFileRaw || getRuntimeRelPath(cwd, 'live-verify-cases.md');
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

export function collectAuditJsonCandidates(text) {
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
 * Ensure `.super-orch/runtime/review-N.md` matches the authoritative verdict: recreate when missing/empty,
 * or append a `## Harness Verdict` section when the model-written file disagrees.
 */
export function reconcileAuditReviewFile(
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

