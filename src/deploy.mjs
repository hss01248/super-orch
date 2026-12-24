import fs from 'node:fs';
import path from 'node:path';
import {
  getRuntimePath,
  getRuntimeRelPath,
  DEFAULT_DEPLOY_PLAN_FILE,
} from './paths.mjs';
import { isDeployPrivatePath } from './deploy/assets.mjs';
import {
  inspectDeployPlanIndex,
  validateDeployPlanRelPath,
} from './deploy/plan.mjs';
import { redactSecretValues } from './live-verify.mjs';

export * from './deploy/plan.mjs';
export * from './deploy/assets.mjs';
export * from './deploy/env-layers.mjs';
export * from './deploy/preflight.mjs';
export * from './deploy/runner.mjs';
export * from './deploy/engine.mjs';
export * from './deploy/release.mjs';

export const DEPLOY_SECTION_MARKER = '<!-- super-orch-deploy-section -->';
export const DEPLOY_SECTION_END_MARKER = '<!-- /super-orch-deploy-section -->';

const LOCAL_SENSITIVE_FILE_RE =
  /(?:^|\.)env(?:\.(?:local|[A-Za-z0-9_-]+))?$|^live-inputs.*\.env$|\.local\.(?:env|json)$|^profiles\.local\.env$|^paths\.local\.json$|(?:^|\/)\.super-orch\/deploy\/local(?:\/|$)|(?:^|\/)\.super-orch\/deploy\/profiles\/[^/]*\.local\.env$/i;

export function deployStatusLabel(status) {
  switch (String(status || '').trim()) {
    case 'skipped':
      return '未部署（跳过）';
    case 'passed':
      return '部署通过';
    case 'rolled_back':
      return '已回滚';
    case 'failed':
      return '部署失败待处理';
    case 'needs_human':
      return '部署待人工处理';
    default:
      return status ? String(status) : '未部署';
  }
}

function summarizeDeploySummary(summary) {
  if (!summary) return 'none';
  if (typeof summary === 'string') return summary.replace(/\s+/g, ' ').trim() || 'none';
  if (typeof summary === 'object') {
    const parts = [];
    if (summary.status) parts.push(`status=${summary.status}`);
    if (summary.reason) parts.push(`reason=${summary.reason}`);
    if (summary.target) parts.push(`target=${summary.target}`);
    if (summary.failedStage) parts.push(`failedStage=${summary.failedStage}`);
    if (summary.exitCode != null) parts.push(`exitCode=${summary.exitCode}`);
    if (summary.commandCount != null) parts.push(`commands=${summary.commandCount}`);
    if (summary.healthCount != null) parts.push(`healthChecks=${summary.healthCount}`);
    if (summary.failedCommand) parts.push(`failedCommand=${String(summary.failedCommand).split(/\r?\n/)[0]}`);
    if (summary.summary) parts.push(String(summary.summary));
    return parts.join(', ') || JSON.stringify(summary);
  }
  return String(summary);
}

export function renderDeploySection(state, { cwd = null, redactValues = [] } = {}) {
  const runtimeRel = cwd ? getRuntimeRelPath(cwd, '') || '.super-orch/runtime' : '.super-orch/runtime';
  const rel = (name) => (cwd ? getRuntimeRelPath(cwd, name) : `${runtimeRel}/${name}`);
  const status = state?.deployStatus || 'skipped';
  const label = deployStatusLabel(status);
  const needs = state?.deployNeedsHuman;
  const needsText =
    needs && typeof needs === 'object'
      ? `${needs.kind || 'deploy_pending'}${Array.isArray(needs.errors) && needs.errors.length > 0 ? ` — ${needs.errors.slice(0, 3).join('; ')}` : ''}${needs.hint ? ` — ${needs.hint}` : ''}`
      : 'none';
  const planRel = state?.deployPlanFile || rel('deploy-plan.md');
  const safe = (v) => redactSecretValues(String(v ?? ''), Array.isArray(redactValues) ? redactValues : []);
  const lines = [
    '## Deploy',
    '',
    `- **Status**: \`${status}\` — ${label}`,
    `- **Target**: ${safe(state?.deployTarget || 'n/a')}`,
    `- **Commit**: ${state?.deployCommit ? `\`${state.deployCommit}\`` : 'n/a'}`,
    `- **Rollback Reference**: ${state?.deployRollbackRef ? `\`${state.deployRollbackRef}\`` : 'n/a'}`,
    `- **Gate Approved**: ${Boolean(state?.deployGateApproved)}`,
    `- **Deploy Enabled**: ${Boolean(state?.deployEnabled)}`,
    `- **Needs Human**: ${safe(needsText)}`,
    `- **Summary**: ${safe(summarizeDeploySummary(state?.deploySummary))}`,
    `- **Artifacts**: \`${planRel}\` · \`${rel('deploy-preview.md')}\` · \`${rel('deploy-report.md')}\``,
  ];
  return lines.join('\n');
}

/**
 * Idempotently replace/append the deploy section at the end of a markdown report.
 * Uses paired start/end markers so content placed after the section is never truncated.
 */
export function upsertDeployReportSection(reportText, sectionBody) {
  const source = String(reportText ?? '');
  const startEsc = DEPLOY_SECTION_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const endEsc = DEPLOY_SECTION_END_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bodyRaw = String(sectionBody ?? '')
    .replace(new RegExp(`^\\s*${startEsc}\\s*`), '')
    .replace(new RegExp(`\\s*${endEsc}\\s*$`), '')
    .trim();
  const block = bodyRaw
    ? `${DEPLOY_SECTION_MARKER}\n${bodyRaw}\n${DEPLOY_SECTION_END_MARKER}`
    : `${DEPLOY_SECTION_MARKER}\n${DEPLOY_SECTION_END_MARKER}`;
  const pairedRe = new RegExp(`(?:^|\\r?\\n)${startEsc}\\r?\\n[\\s\\S]*?${endEsc}`);
  const pairedMatch = source.match(pairedRe);
  if (pairedMatch) {
    const startIdx = pairedMatch.index + (pairedMatch[0].startsWith('\r\n') ? 2 : pairedMatch[0].startsWith('\n') ? 1 : 0);
    const endIdx = pairedMatch.index + pairedMatch[0].length;
    return `${source.slice(0, startIdx)}${block}${source.slice(endIdx)}`;
  }
  const lineStartRe = new RegExp(`(?:^|\\n)${startEsc}\\s*(?:\\n|$)`, 'g');
  let lastLineIdx = -1;
  let m;
  while ((m = lineStartRe.exec(source)) !== null) {
    lastLineIdx = m.index + (m[0].startsWith('\n') ? 1 : 0);
  }
  if (lastLineIdx >= 0) {
    const prefix = source.slice(0, lastLineIdx).replace(/\s+$/g, '');
    return prefix ? `${prefix}\n\n${block}\n` : `${block}\n`;
  }
  const trimmed = source.replace(/\s+$/g, '');
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function syncDeploySectionToFiles(
  cwd,
  state,
  { logger = null, includeFormalReport = true, onlyIfMarkerExists = false, redactValues = [] } = {},
) {
  const body = renderDeploySection(state, { cwd, redactValues });
  const updated = [];
  const applyToFile = (fullPath) => {
    if (!fullPath) return;
    const absPath = path.isAbsolute(fullPath) ? fullPath : path.resolve(cwd, fullPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return;
    try {
      const current = fs.readFileSync(absPath, 'utf8');
      if (onlyIfMarkerExists && !current.includes(DEPLOY_SECTION_MARKER)) return;
      const next = upsertDeployReportSection(current, body);
      if (next !== current) {
        fs.writeFileSync(absPath, next, 'utf8');
      }
      updated.push(absPath);
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[deploy] Failed to update deploy section in ${absPath}: ${err?.message || err}`);
      }
    }
  };
  applyToFile(getRuntimePath(cwd, 'report.md'));
  if (includeFormalReport && state?.formalReportPath) applyToFile(state.formalReportPath);
  return updated;
}

function isSensitiveLocalName(fileName) {
  const base = path.basename(String(fileName || ''));
  return LOCAL_SENSITIVE_FILE_RE.test(base);
}

export function refreshDeployArchiveCopies(
  cwd,
  state,
  { logger = null, planFileRel = null, config = null } = {},
) {
  if (!state?.archiveDir) return null;
  const archiveAbs = path.isAbsolute(state.archiveDir)
    ? path.resolve(state.archiveDir)
    : path.resolve(cwd, state.archiveDir);
  try {
    if (!fs.existsSync(archiveAbs) || !fs.statSync(archiveAbs).isDirectory()) return null;
  } catch {
    return null;
  }

  const copied = [];
  const copyIfExists = (srcAbs, destName) => {
    if (!destName || isSensitiveLocalName(destName)) return;
    if (srcAbs && (isSensitiveLocalName(path.basename(String(srcAbs))) || isDeployPrivatePath(srcAbs))) return;
    if (!srcAbs || !fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) return;
    try {
      const dest = path.join(archiveAbs, destName);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(srcAbs, dest);
      copied.push(destName);
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[deploy] Failed to refresh archive file ${destName}: ${err?.message || err}`);
      }
    }
  };

  copyIfExists(getRuntimePath(cwd, 'summary.md'), 'summary.md');
  copyIfExists(getRuntimePath(cwd, 'state.json'), 'state.json');
  copyIfExists(getRuntimePath(cwd, 'report.md'), 'report.md');

  let deployPlanRel = planFileRel || state.deployPlanFile || null;
  if (!deployPlanRel) {
    try {
      const planText = fs.readFileSync(getRuntimePath(cwd, 'plan.md'), 'utf8');
      const index = inspectDeployPlanIndex(planText, { cwd, config: config || state.config || null });
      deployPlanRel = index.planFileRel || null;
    } catch {
      deployPlanRel = null;
    }
  }
  if (deployPlanRel) {
    const checkedPlan = validateDeployPlanRelPath(cwd, deployPlanRel);
    if (checkedPlan.valid) copyIfExists(checkedPlan.absPath, 'deploy-plan.md');
  } else {
    copyIfExists(getRuntimePath(cwd, 'deploy-plan.md'), 'deploy-plan.md');
  }
  copyIfExists(getRuntimePath(cwd, 'deploy-preview.md'), 'deploy-preview.md');
  copyIfExists(getRuntimePath(cwd, 'deploy-report.md'), 'deploy-report.md');
  return copied;
}
