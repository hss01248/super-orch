import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { extractMarkdownSection } from './verify.mjs';

const ARCHIVE_FILES = [
  'task.md',
  'plan.md',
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
  'live-fix-response.md',
  'review-post-live.md',
  'fix-post-live-response.md',
  'state.json',
  'run.log',
];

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

function pickUniquePath(basePath, isDir = false) {
  if (!fs.existsSync(basePath)) return basePath;
  const ext = isDir ? '' : path.extname(basePath);
  const stem = isDir ? basePath : basePath.slice(0, basePath.length - ext.length);
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

export function cleanStaleRunArtifacts(cwd) {
  const aiDir = path.join(cwd, '.ai');
  if (!fs.existsSync(aiDir)) return;
  const staleFiles = [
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
  ];
  for (const name of staleFiles) {
    const full = path.join(aiDir, name);
    if (fs.existsSync(full)) {
      try {
        fs.unlinkSync(full);
      } catch {
        // ignore
      }
    }
  }
  const artifactsDir = path.join(aiDir, 'e2e-artifacts');
  if (fs.existsSync(artifactsDir)) {
    try {
      fs.rmSync(artifactsDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function archiveRunArtifacts(cwd, { slug, now = new Date() } = {}) {
  const aiDir = path.join(cwd, '.ai');
  const archiveRoot = path.join(aiDir, 'archive');
  fs.mkdirSync(archiveRoot, { recursive: true });

  const { stamp } = formatLocalTimestamp(now);
  const safeSlug = sanitizeSlug(slug);
  const destDir = pickUniquePath(path.join(archiveRoot, `${stamp}-${safeSlug}`), true);
  fs.mkdirSync(destDir, { recursive: true });

  const copied = [];
  for (const fileName of ARCHIVE_FILES) {
    const src = path.join(aiDir, fileName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(destDir, fileName));
      copied.push(fileName);
    }
  }

  return {
    archiveDir: destDir,
    relativeArchiveDir: path.relative(cwd, destDir).replace(/\\/g, '/'),
    copied,
  };
}

export function publishFormalReport(cwd, { reportDir, slug, reportPath, now = new Date() }) {
  if (!reportDir || !reportPath || !fs.existsSync(reportPath)) {
    return null;
  }
  const targetDir = path.isAbsolute(reportDir) ? reportDir : path.resolve(cwd, reportDir);
  fs.mkdirSync(targetDir, { recursive: true });

  const { dateStr } = formatLocalTimestamp(now);
  const safeSlug = sanitizeSlug(slug);
  const destPath = pickUniquePath(path.join(targetDir, `${dateStr}-${safeSlug}.md`), false);
  fs.copyFileSync(reportPath, destPath);

  const rel = path.relative(cwd, destPath);
  return {
    fullPath: destPath,
    displayPath: !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : destPath,
  };
}
