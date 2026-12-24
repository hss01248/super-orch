import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeDir, getRuntimePath } from '../paths.mjs';
import { splitMarkdownH2 } from '../verify.mjs';
import {
  detectSecretWarnings,
  inspectLiveCasesFile,
  inspectLiveVerificationPlan,
} from '../live-verify.mjs';
import {
  inspectDeployPlanIndex,
  validateDeployPlanRelPath,
} from '../deploy/plan.mjs';
import { stripFencedCodeBlocks } from './audit-utils.mjs';

export const PROTECTED_CODER_AI_FILES = ['plan.md', 'review-1.md', 'review-2.md', 'review-3.md'];

export function getDeployPlanProtectionEntries(
  cwd,
  { planText = null, config = null } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const entries = [];
  const seen = new Set();
  const addEntry = (absPath, relHint = null) => {
    if (!absPath) return;
    const full = path.isAbsolute(String(absPath))
      ? path.resolve(String(absPath))
      : path.resolve(resolvedCwd, String(absPath));
    const key = full.toLowerCase();
    if (seen.has(key)) return;
    const rel = path.relative(resolvedCwd, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    seen.add(key);
    entries.push({
      name: relHint || rel.replace(/\\/g, '/'),
      full,
    });
  };

  let state = null;
  try {
    const statePath = getRuntimePath(resolvedCwd, 'state.json');
    if (fs.existsSync(statePath) && fs.statSync(statePath).isFile()) {
      state = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
    }
  } catch {
    state = null;
  }

  const planPath = getRuntimePath(resolvedCwd, 'plan.md');
  let sourcePlanText = planText;
  if (sourcePlanText === null || sourcePlanText === undefined) {
    try {
      sourcePlanText = fs.existsSync(planPath) && fs.statSync(planPath).isFile()
        ? fs.readFileSync(planPath, 'utf8')
        : '';
    } catch {
      sourcePlanText = '';
    }
  }
  const index = inspectDeployPlanIndex(sourcePlanText, { cwd: resolvedCwd, config });
  const deployRequested =
    config?.deploy === true ||
    state?.deployEnabled === true ||
    state?.config?.deploy === true;

  const declaredPaths = [];
  if (index.declaredPlanFile && index.planFileAbs && index.planFileRel) {
    declaredPaths.push({ rel: index.planFileRel, abs: index.planFileAbs });
  }
  const stateCandidates = [
    state?.deployPlanFile,
    state?.deployPlan?.planFile,
    state?.config?.deployPlanFile,
  ];
  for (const raw of stateCandidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const checked = validateDeployPlanRelPath(resolvedCwd, raw);
    if (checked.valid) {
      declaredPaths.push({ rel: checked.relPath, abs: checked.absPath });
    }
  }

  for (const candidate of declaredPaths) {
    if (fs.existsSync(candidate.abs) || deployRequested) {
      addEntry(candidate.abs, candidate.rel);
    }
  }

  const defaultPaths = [
    path.resolve(resolvedCwd, '.super-orch', 'runtime', 'deploy-plan.md'),
    path.resolve(resolvedCwd, '.ai', 'deploy-plan.md'),
    getRuntimePath(resolvedCwd, 'deploy-plan.md'),
  ];
  for (const abs of defaultPaths) {
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) addEntry(abs);
    } catch {
      // ignore unreadable default deploy plan path
    }
  }
  return entries;
}

export function resolveProtectedSnapshotEntry(cwd, entry) {
  if (entry && typeof entry === 'object') {
    const full = entry.full
      ? path.isAbsolute(String(entry.full))
        ? path.resolve(String(entry.full))
        : path.resolve(cwd, String(entry.full))
      : entry.name
        ? getRuntimePath(cwd, String(entry.name))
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
  return { name: clean, full: getRuntimePath(cwd, clean) };
}

export function collectDirectorySnapshot(full, excludeDirs = []) {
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
        items.push({ rel, full: child, exists: true, content });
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
  const aiDir = getRuntimeDir(cwd);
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
  for (const deployEntry of getDeployPlanProtectionEntries(cwd, {})) {
    add(deployEntry.name, deployEntry.full);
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
    if (item.exists && item.content === null) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[guard] Skipping restore for ${displayName} (${stageLabel}): original snapshot content was unreadable.`);
      }
      continue;
    }
    const existsNow = fs.existsSync(full);
    let current = null;
    let isDirNow = false;
    if (existsNow) {
      try {
        const st = fs.statSync(full);
        if (st.isDirectory()) isDirNow = true;
        else if (st.isFile()) current = fs.readFileSync(full);
      } catch {
        current = null;
      }
    }
    const changed = isDirNow || compareContent(item, current);
    if (!changed) continue;
    if (isDirNow) {
      try {
        fs.rmSync(full, { recursive: true, force: true });
      } catch {
        // ignore directory cleanup failure
      }
    }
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

export function validateUpdatedCasesFile(cwd, config, planText) {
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

export function restoreCasesFileSnapshot(cwd, casesRelPath, beforeText) {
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

export function statusMentionsPath(statusShort, relPath) {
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

export function captureChangedPathsSnapshot(git, cwd, statusShort) {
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

export function pathChangedBeforeCall(snapshot, relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!rel) return false;
  if (snapshot instanceof Set) return snapshot.has(rel);
  return statusMentionsPath(snapshot, rel);
}

