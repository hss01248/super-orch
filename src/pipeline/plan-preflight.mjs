import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../paths.mjs';
import {
  extractMarkdownSection,
  joinMarkdownH2,
  splitMarkdownH2,
  stepFenceState,
} from '../verify.mjs';
import {
  DEFAULT_PRD_FILE,
  inspectPrdDocument,
} from '../prd.mjs';
import {
  formatLiveVerifyPreflightNotes,
  inspectLiveVerificationPlan,
  isLiveVerifyPlanReady,
  probeLiveVerifyEnvironment,
  surfaceListFromExemptions,
} from '../live-verify.mjs';
import {
  NEW_FILE_HINT_RE,
  OPEN_QUESTIONS_HEADING_RE,
  REPLAN_LOG_HEADING_RE,
  hasRealLockedPlan,
  insertOpenQuestionsSection,
  isVerifyReady,
  normalizePlanForCompare,
  planWithoutOpenQuestionsSection,
} from './plan-parse.mjs';
import { evaluateDeployPlanGate } from '../deploy/plan.mjs';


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
 * Ensure standard skeleton sections exist in `.super-orch/runtime/plan.md` before refine starts.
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

const KNOWN_SCOPE_FILE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|json|mdx?|txt|svelte|vue|dart|py|go|rs|java|kts?|sql|ya?ml|toml|css|scss|less|html?|xml|gradle|sh|ps1|bat|cmd|env|lock|svg|png|jpe?g|webp|proto|graphql)$/i;

export function findMissingScopePaths(cwd, planText) {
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
      const hasSlash = token.includes('/') || token.includes('\\');
      if (!hasSlash && !KNOWN_SCOPE_FILE_EXT_RE.test(token)) continue;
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
  const deployGate = evaluateDeployPlanGate(cwd, skeleton.plan, config);
  const prdPath = getRuntimePath(cwd, 'prd.md');
  const prdRel = getRuntimeRelPath(cwd, 'prd.md');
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
      notes.push(`PRD file ${prdRel} is missing while PRD tracking is enabled`);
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
  for (const note of deployGate.notes || []) {
    notes.push(note);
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
    deployEnabled: Boolean(deployGate.enabled),
    deployReady: Boolean(deployGate.ready),
    deployInfo: deployGate.info || deployGate.index || null,
    deployNotes: [...(deployGate.notes || [])],
    prdEnabled: resolvedPrdEnabled,
    prdReady,
    prdInfo,
    androidProbe,
    notes,
  };
}

export function normalizeQuestionTitle(title) {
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
 * Produce a compact unified-like diff between two versions of `.super-orch/runtime/plan.md`.
 * Pure JS (no git needed because `.super-orch/runtime/` is excluded from git).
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
  const blockerPath = getRuntimePath(cwd, 'blocker.md');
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

