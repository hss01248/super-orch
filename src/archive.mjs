import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { extractMarkdownSection } from './verify.mjs';
import {
  DEFAULT_RUNTIME_DIR,
  getRuntimeDir,
  getRuntimeDirRel,
  isInsideRuntimeDir,
  stripRuntimeDirPrefix,
} from './paths.mjs';

const ARCHIVE_FILES = [
  'task.md',
  'plan.md',
  'deploy-plan.md',
  'deploy-preview.md',
  'deploy-report.md',
  'prd.md',
  'prd-initial.md',
  'self-review.md',
  'review-1.md',
  'review-2.md',
  'review-3.md',
  'fix-1-response.md',
  'fix-2-response.md',
  'fix-3-response.md',
  'blocker.md',
  'replan-handoff.md',
  'summary.md',
  'report.md',
  'e2e-report.md',
  'live-verify-cases.md',
  'live-fix-response.md',
  'review-post-live.md',
  'fix-post-live-response.md',
  'state.json',
  'introspect.json',
  'run.log',
];

const ARCHIVE_EXCLUDED_LOCAL_INPUT_RE =
  /(?:^|\.)env(?:\.(?:local|[A-Za-z0-9_-]+))?$|^live-inputs.*\.env$|\.local\.(?:env|json)$/i;
const ARCHIVE_EXCLUDED_PRIVATE_PATH_RE = /(?:^|\/)(?:\.super-orch\/(?:live-tests|deploy)|\.live-tests)\/local(?:\/|$)|(?:^|\/)profiles\.local\.env$|(?:^|\/)paths\.local\.json$|(?:^|\/)[^/]*\.local\.(?:env|json)$/i;

function isExcludedLocalInputFile(fileName) {
  const base = path.basename(String(fileName || ''));
  return ARCHIVE_EXCLUDED_LOCAL_INPUT_RE.test(base);
}

function isExcludedPrivateLivePath(relPath) {
  const posix = String(relPath || '').replace(/\\/g, '/');
  if (ARCHIVE_EXCLUDED_PRIVATE_PATH_RE.test(posix)) return true;
  return posix.split('/').some((seg) => isExcludedLocalInputFile(seg));
}

const DEFAULT_BRANCHES = new Set(['main', 'master', 'dev', 'develop', 'HEAD', '']);

export function sanitizeSlug(raw, maxLen = 40) {
  const cleaned = String(raw || '')
    .replace(/[`*_#[\]()]/g, ' ')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/[^\p{L}\p{N}\s_-]+/gu, ' ')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();

  if (!cleaned) return 'task';
  return cleaned.slice(0, maxLen).replace(/-+$/g, '') || 'task';
}

function getCurrentBranchName(cwd) {
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out;
  } catch {
    return '';
  }
}

export function deriveTaskSlug({ cwd, planText = '', task = '', explicitSlug = null } = {}) {
  if (explicitSlug && explicitSlug.trim()) {
    return sanitizeSlug(explicitSlug);
  }

  const branch = cwd ? getCurrentBranchName(cwd) : '';
  if (branch && !DEFAULT_BRANCHES.has(branch)) {
    const branchTail = branch.split('/').pop() || branch;
    const candidate = sanitizeSlug(branchTail);
    if (candidate !== 'task') return candidate;
  }

  const goalSection = extractMarkdownSection(planText, /^goal$/i);
  const firstGoalLine = goalSection
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (firstGoalLine) {
    return sanitizeSlug(firstGoalLine);
  }

  if (task && task.trim()) {
    const firstTaskLine = task.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (firstTaskLine) return sanitizeSlug(firstTaskLine);
  }

  return 'task';
}

function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const mi = pad(date.getMinutes());
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    stamp: `${yyyy}${mm}${dd}-${hh}${mi}`,
  };
}

export function pickUniquePath(basePath, isDir = false) {
  if (!fs.existsSync(basePath)) return basePath;
  const ext = isDir ? '' : path.extname(basePath);
  const stem = isDir ? basePath : basePath.slice(0, basePath.length - ext.length);
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

export function cleanStaleRunArtifacts(cwd, { cleanPrd = false, preservePaths = [] } = {}) {
  const aiDir = getRuntimeDir(cwd);
  if (!fs.existsSync(aiDir)) return;
  const preserved = new Set(
    (Array.isArray(preservePaths) ? preservePaths : [])
      .map((p) => String(p || '').trim())
      .filter(Boolean)
      .map((p) => path.resolve(cwd, p)),
  );
  const staleFiles = [
    'prd-initial.md',
    'prd-sync.diff',
    ...(cleanPrd ? ['prd.md'] : []),
    'self-review.md',
    'review-1.md',
    'review-2.md',
    'review-3.md',
    'fix-1-response.md',
    'fix-2-response.md',
    'fix-3-response.md',
    'blocker.md',
    'replan-handoff.md',
    'replan-context.diff',
    'report.md',
    'summary.md',
    'deploy-preview.md',
    'deploy-report.md',
    'verify-error.log',
    'refine-prev-plan.md',
    'refine-plan.diff',
    'self.diff',
    'review-1.diff',
    'review-2.diff',
    'review-3.diff',
    'review-post-live.md',
    'review-post-live.diff',
    'e2e-report.md',
    'live-fix-response.md',
    'fix-post-live-response.md',
    'final-stat.txt',
    'introspect.json',
  ];
  for (const name of staleFiles) {
    // Never clean local human input files (for example .ai/live-inputs.local.env).
    if (isExcludedLocalInputFile(name)) continue;
    const full = path.join(aiDir, name);
    if (preserved.has(path.resolve(full))) continue;
    if (fs.existsSync(full)) {
      try {
        fs.unlinkSync(full);
      } catch {
        // ignore
      }
    }
  }
  // Clean stale /super-orch-btw steering artifacts (queue + incremental delta files) on a new task start.
  try {
    const btwDir = path.join(aiDir, 'btw');
    if (fs.existsSync(btwDir) && !preserved.has(path.resolve(btwDir))) {
      fs.rmSync(btwDir, { recursive: true, force: true });
    }
  } catch {
    // ignore
  }
  try {
    for (const entry of fs.readdirSync(aiDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^btw-delta-.*\.md$/i.test(entry.name)) continue;
      const full = path.join(aiDir, entry.name);
      if (preserved.has(path.resolve(full))) continue;
      try {
        fs.unlinkSync(full);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  const artifactsDir = path.join(aiDir, 'e2e-artifacts');
  if (fs.existsSync(artifactsDir)) {
    try {
      fs.rmSync(artifactsDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  // Task-hot candidate fixture staging is cleaned between runs; project-level
  // `.live-tests/local/` and other local private files are never touched here.
  const liveStagingDir = path.join(aiDir, 'live-fixtures-staging');
  if (fs.existsSync(liveStagingDir)) {
    try {
      fs.rmSync(liveStagingDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function archiveRunArtifacts(cwd, { slug, now = new Date(), liveCasesFile = null } = {}) {
  const aiDir = getRuntimeDir(cwd);
  const archiveRoot = path.join(aiDir, 'archive');
  fs.mkdirSync(archiveRoot, { recursive: true });

  const { stamp } = formatLocalTimestamp(now);
  const safeSlug = sanitizeSlug(slug);
  const destDir = pickUniquePath(path.join(archiveRoot, `${stamp}-${safeSlug}`), true);
  fs.mkdirSync(destDir, { recursive: true });

  const copied = [];
  for (const fileName of ARCHIVE_FILES) {
    if (isExcludedLocalInputFile(fileName)) continue;
    const src = path.join(aiDir, fileName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(destDir, fileName));
      copied.push(fileName);
    }
  }

  // Archive /super-orch-btw incremental delta files.
  try {
    for (const entry of fs.readdirSync(aiDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^btw-delta-.*\.md$/i.test(entry.name)) continue;
      if (isExcludedLocalInputFile(entry.name)) continue;
      const src = path.join(aiDir, entry.name);
      fs.copyFileSync(src, path.join(destDir, entry.name));
      if (!copied.includes(entry.name)) copied.push(entry.name);
    }
  } catch {
    // ignore btw delta archive failures
  }

  // Archive sanitized /super-orch-btw processed bundle metadata (strictly excluding any
  // local sensitive env/profile/json files even if someone placed one there manually).
  try {
    const processedRoot = path.join(aiDir, 'btw', 'processed');
    if (fs.existsSync(processedRoot) && fs.statSync(processedRoot).isDirectory()) {
      const walkProcessed = (current) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          const relToAi = path.relative(aiDir, full).replace(/\\/g, '/');
          if (isExcludedPrivateLivePath(relToAi) || relToAi.split('/').some((seg) => isExcludedLocalInputFile(seg))) {
            continue;
          }
          if (entry.isDirectory()) {
            walkProcessed(full);
          } else if (entry.isFile()) {
            const rel = relToAi.replace(/^btw\//, 'btw/');
            const dest = path.resolve(destDir, rel);
            const destRel = path.relative(destDir, dest);
            if (!destRel || destRel.startsWith('..') || path.isAbsolute(destRel)) continue;
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(full, dest);
            if (!copied.includes(rel)) copied.push(rel);
          }
        }
      };
      walkProcessed(processedRoot);
    }
  } catch {
    // ignore btw processed archive failures
  }

  // Archive a custom independent cases file only when it lives under the runtime dir
  // (never archive live-inputs.local.env or any other local sensitive input file).
  if (typeof liveCasesFile === 'string' && liveCasesFile.trim()) {
    const posixRel = path.posix.normalize(liveCasesFile.replace(/\\/g, '/').replace(/^\.\/+/, ''));
    const runtimeRel = getRuntimeDirRel(cwd);
    const insideAi = isInsideRuntimeDir(posixRel, runtimeRel)
      ? stripRuntimeDirPrefix(posixRel, runtimeRel)
      : null;
    if (
      insideAi &&
      !posixRel.split('/').some((seg) => isExcludedLocalInputFile(seg)) &&
      !isExcludedPrivateLivePath(posixRel)
    ) {
      const src = path.resolve(cwd, posixRel);
      const relInside = path.relative(cwd, src);
      if (
        !path.posix.isAbsolute(insideAi) &&
        relInside &&
        !relInside.startsWith('..') &&
        !path.isAbsolute(relInside) &&
        fs.existsSync(src)
      ) {
        try {
          if (fs.statSync(src).isFile()) {
            const dest = path.resolve(destDir, insideAi);
            const destRel = path.relative(destDir, dest);
            if (destRel && !destRel.startsWith('..') && !path.isAbsolute(destRel)) {
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              fs.copyFileSync(src, dest);
              const archiveRel = insideAi.replace(/\\/g, '/');
              if (!copied.includes(archiveRel)) copied.push(archiveRel);
            }
          }
        } catch {
          // ignore custom cases copy failure
        }
      }
    }
  }

  return {
    archiveDir: destDir,
    relativeArchiveDir: path.relative(cwd, destDir).replace(/\\/g, '/'),
    copied,
  };
}

export function publishFormalReport(
  cwd,
  { reportDir, slug, reportPath, now = new Date(), existingTargetPath = null },
) {
  if (!reportDir || !reportPath || !fs.existsSync(reportPath)) {
    return null;
  }
  const targetDir = path.isAbsolute(reportDir) ? reportDir : path.resolve(cwd, reportDir);
  fs.mkdirSync(targetDir, { recursive: true });

  let destPath = null;
  if (typeof existingTargetPath === 'string' && existingTargetPath.trim()) {
    const existingFull = path.isAbsolute(existingTargetPath.trim())
      ? path.resolve(existingTargetPath.trim())
      : path.resolve(cwd, existingTargetPath.trim());
    const relToTarget = path.relative(targetDir, existingFull);
    try {
      if (
        relToTarget &&
        !relToTarget.startsWith('..') &&
        !path.isAbsolute(relToTarget) &&
        fs.existsSync(existingFull) &&
        fs.statSync(existingFull).isFile()
      ) {
        destPath = existingFull;
      }
    } catch {
      destPath = null;
    }
  }
  if (!destPath) {
    const { dateStr } = formatLocalTimestamp(now);
    const safeSlug = sanitizeSlug(slug);
    destPath = pickUniquePath(path.join(targetDir, `${dateStr}-${safeSlug}.md`), false);
  }
  fs.copyFileSync(reportPath, destPath);

  const rel = path.relative(cwd, destPath);
  return {
    fullPath: destPath,
    displayPath: !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : destPath,
  };
}
