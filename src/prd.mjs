import fs from 'node:fs';
import path from 'node:path';
import { pickUniquePath, sanitizeSlug } from './archive.mjs';
import { detectSecretWarnings } from './live-verify.mjs';
import { splitMarkdownH2 } from './verify.mjs';
import {
  DEFAULT_PRD_FILE,
  DEFAULT_PRD_INITIAL_FILE,
  getRuntimeDir,
  getRuntimePath,
} from './paths.mjs';

export { DEFAULT_PRD_FILE, DEFAULT_PRD_INITIAL_FILE };
export const DEFAULT_PRD_DIR = 'docs/prd';
export const PRD_REPORT_LINK_MARKER = '<!-- super-orch-prd-link -->';

const PRD_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;
const PRD_EXPLICIT_NONE_RE = /^(?:none|n\/a|skip|无)$/i;

export const PRD_SECTIONS = [
  { number: 1, label: '1. 需求背景与目标', requiredContent: true },
  { number: 2, label: '2. 业务核心改动', requiredContent: true },
  { number: 3, label: '3. 核心业务逻辑与规则', requiredContent: true },
  { number: 4, label: '4. 关键交互与 UI 设计', requiredContent: false },
  { number: 5, label: '5. 业务验收标准', requiredContent: true },
  { number: 6, label: '6. 变更记录', requiredContent: false, optional: true },
];

export const PRD_TEMPLATE = `# 产品需求文档 (PRD)

## 1. 需求背景与目标
<!-- 用纯业务语言说明需求背景、要解决的问题与业务目标（禁止写入源码文件路径、函数签名等实现细节） -->

## 2. 业务核心改动
<!-- 列出本次要新增或调整的业务能力、页面/流程范围与不包含项 -->

## 3. 核心业务逻辑与规则
<!-- 说明业务规则、状态流转、边界条件、数据口径与校验约束 -->

## 4. 关键交互与 UI 设计
<!-- 描述用户操作路径、交互反馈、状态提示与界面布局；无界面交互改动时写：无界面交互改动 -->

## 5. 业务验收标准
<!-- 用可验证的业务验收条目描述完成标准 -->

## 6. 变更记录
<!-- 后续业务规则/UI 交互调整在此追加条目：- YYYY-MM-DD: 变更内容与原因 -->
`;

function identifyPrdSection(heading) {
  const title = String(heading || '').replace(/^##\s+/, '').trim();
  const match = title.match(/^([1-6])(?:\s*[.、．)）]\s*|\s+)/u);
  if (!match) return null;
  const number = Number(match[1]);
  return PRD_SECTIONS.find((section) => section.number === number) || null;
}

/**
 * Inspect a PRD document. A blank document or an explicit single-line `none`/`n/a`/`skip`/`无`
 * disables PRD tracking while keeping the pipeline backward compatible.
 */
export function inspectPrdDocument(text) {
  const raw = String(text ?? '');
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, '');
  const trimmed = withoutComments.trim();
  const rawSecretWarnings = detectSecretWarnings(raw, 'PRD');
  if (!trimmed || PRD_EXPLICIT_NONE_RE.test(trimmed)) {
    return {
      enabled: false,
      hasExplicitNone: true,
      ready: true,
      missingSections: [],
      hasPlaceholder: false,
      secretWarnings: rawSecretWarnings,
    };
  }

  const hasPlaceholder = PRD_PLACEHOLDER_RE.test(withoutComments);
  const secretWarnings = rawSecretWarnings;
  const { sections } = splitMarkdownH2(raw);
  const found = new Map();
  for (const section of sections) {
    const meta = identifyPrdSection(section.heading);
    if (!meta || found.has(meta.number)) continue;
    found.set(meta.number, section);
  }

  const missingSections = [];
  for (const meta of PRD_SECTIONS) {
    if (meta.optional) continue;
    const section = found.get(meta.number);
    if (!section) {
      missingSections.push(meta.label);
      continue;
    }
    if (!meta.requiredContent) continue;
    const body = section.lines.join('\n').replace(/<!--[\s\S]*?-->/g, '').trim();
    if (!body) missingSections.push(meta.label);
  }

  return {
    enabled: true,
    hasExplicitNone: false,
    ready: missingSections.length === 0 && !hasPlaceholder && secretWarnings.length === 0,
    missingSections,
    hasPlaceholder,
    secretWarnings,
  };
}

export function isPrdReady(text) {
  return Boolean(inspectPrdDocument(text).ready);
}

function normalizePrdDir(cwd, prdDir = DEFAULT_PRD_DIR) {
  if (prdDir === null || prdDir === undefined) return null;
  if (typeof prdDir !== 'string') return null;
  const trimmed = prdDir.trim();
  if (!trimmed) return null;
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed);
}

function toDisplayPath(cwd, absPath) {
  const rel = path.relative(cwd, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/');
  return absPath;
}

function formatLocalDate(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Resolve and validate a `--from-prd <path>` source file and determine whether it already
 * lives inside the configured formal PRD directory.
 */
export function resolvePrdSourcePath(cwd, rawPath, { prdDir = DEFAULT_PRD_DIR } = {}) {
  const raw = String(rawPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Invalid PRD source path: path is empty or contains invalid characters');
  }
  const sourceAbsPath = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
  let stat;
  try {
    stat = fs.statSync(sourceAbsPath);
  } catch {
    throw new Error(`PRD source file not found: ${raw}`);
  }
  if (!stat.isFile()) {
    throw new Error(`PRD source path is not a regular file: ${raw}`);
  }
  const prdDirAbs = normalizePrdDir(cwd, prdDir);
  let insidePrdDir = false;
  if (prdDirAbs) {
    const rel = path.relative(prdDirAbs, sourceAbsPath);
    insidePrdDir = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  }
  return {
    sourceAbsPath,
    sourcePath: toDisplayPath(cwd, sourceAbsPath),
    insidePrdDir,
    prdDirAbs,
  };
}

/**
 * Validate and copy a `--from-prd` source into `<runtime>/prd.md` and `<runtime>/prd-initial.md`.
 */
export function loadAndStageFromPrd(cwd, rawPath, { prdDir = DEFAULT_PRD_DIR } = {}) {
  const resolved = resolvePrdSourcePath(cwd, rawPath, { prdDir });
  const text = fs.readFileSync(resolved.sourceAbsPath, 'utf8');
  const aiDir = getRuntimeDir(cwd);
  fs.mkdirSync(aiDir, { recursive: true });
  fs.writeFileSync(getRuntimePath(cwd, 'prd.md'), text, 'utf8');
  fs.writeFileSync(getRuntimePath(cwd, 'prd-initial.md'), text, 'utf8');
  return { ...resolved, text };
}

export function snapshotInitialPrdIfMissing(cwd) {
  const prdFull = getRuntimePath(cwd, 'prd.md');
  const initialFull = getRuntimePath(cwd, 'prd-initial.md');
  if (!fs.existsSync(prdFull) || fs.existsSync(initialFull)) return false;
  fs.mkdirSync(path.dirname(initialFull), { recursive: true });
  fs.copyFileSync(prdFull, initialFull);
  return true;
}

export function shouldTriggerPrdGate({
  config = null,
  mode = 'from-plan',
  prdEnabled = false,
  prdGateApproved = false,
} = {}) {
  if (!prdEnabled) return false;
  if (config?.prd === false) return false;
  if (prdGateApproved) return false;
  const gate = String(config?.prdGate ?? 'auto').trim().toLowerCase();
  if (gate === 'never') return false;
  if (gate === 'always') return true;
  return mode === 'task';
}

/**
 * Publish `.ai/prd.md` either in place (when `--from-prd` source already lives inside prdDir)
 * or as `docs/prd/YYYY-MM-DD-<slug>.md`. Path traversal outside prdDir is rejected.
 */
export function publishFormalPrd(
  cwd,
  {
    prdDir = DEFAULT_PRD_DIR,
    slug = 'task',
    prdPath = null,
    sourcePath = null,
    sourceInsidePrdDir = false,
    now = new Date(),
  } = {},
) {
  const prdFull = prdPath
    ? path.isAbsolute(String(prdPath))
      ? path.resolve(String(prdPath))
      : path.resolve(cwd, String(prdPath))
    : getRuntimePath(cwd, 'prd.md');
  if (!fs.existsSync(prdFull) || !fs.statSync(prdFull).isFile()) return null;
  if (detectSecretWarnings(fs.readFileSync(prdFull, 'utf8'), 'PRD').length > 0) return null;

  const prdDirAbs = normalizePrdDir(cwd, prdDir);
  if (sourceInsidePrdDir && sourcePath && prdDirAbs) {
    const rawSource = String(sourcePath);
    const sourceAbs = path.isAbsolute(rawSource) ? path.resolve(rawSource) : path.resolve(cwd, rawSource);
    const relFromDir = path.relative(prdDirAbs, sourceAbs);
    const safeInside = Boolean(relFromDir && !relFromDir.startsWith('..') && !path.isAbsolute(relFromDir));
    if (safeInside) {
      fs.mkdirSync(path.dirname(sourceAbs), { recursive: true });
      fs.copyFileSync(prdFull, sourceAbs);
      return {
        fullPath: sourceAbs,
        displayPath: toDisplayPath(cwd, sourceAbs),
        inPlace: true,
      };
    }
  }

  if (!prdDirAbs) return null;
  fs.mkdirSync(prdDirAbs, { recursive: true });
  const dateStr = formatLocalDate(now);
  const safeSlug = sanitizeSlug(slug);
  const destPath = pickUniquePath(path.join(prdDirAbs, `${dateStr}-${safeSlug}.md`), false);
  fs.copyFileSync(prdFull, destPath);
  return {
    fullPath: destPath,
    displayPath: toDisplayPath(cwd, destPath),
    inPlace: false,
  };
}

/**
 * Idempotently insert (or rewrite in place) a single-line PRD link at the top of a report.
 */
export function prependPrdLinkToReport(
  reportText,
  { reportFullPath, prdFullPath, prdDisplayPath = null } = {},
) {
  const source = String(reportText ?? '');
  if (!reportFullPath || !prdFullPath) return source;
  const relRaw = path.relative(path.dirname(reportFullPath), prdFullPath).replace(/\\/g, '/');
  const linkTarget = relRaw || path.basename(prdFullPath);
  const display = prdDisplayPath || linkTarget;
  const linkLine = `${PRD_REPORT_LINK_MARKER} 产品文档（PRD）：[${display}](${linkTarget})`;
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const markerIndex = lines.findIndex((line) => line.includes(PRD_REPORT_LINK_MARKER));
  if (markerIndex >= 0) {
    const out = [];
    let replaced = false;
    for (const line of lines) {
      if (!line.includes(PRD_REPORT_LINK_MARKER)) {
        out.push(line);
      } else if (!replaced) {
        out.push(linkLine);
        replaced = true;
      }
    }
    return out.join(eol);
  }
  if (!source) return `${linkLine}${eol}`;
  return `${linkLine}${eol}${source}`;
}
