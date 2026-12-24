import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DEPLOY_PLAN_FILE,
  LEGACY_DEPLOY_PLAN_FILE,
  getRuntimePath,
} from '../paths.mjs';
import {
  extractMarkdownSection,
  splitMarkdownH2,
  stepFenceState,
} from '../verify.mjs';
import {
  detectSecretWarnings,
  isExcludedSecretValue,
  parseRequiredHumanInputs,
} from '../live-verify.mjs';
import {
  composeDeployPlanFromAssets,
  getDeployDirAbs,
  getPlanMetadataProfile,
} from './assets.mjs';

const DEPLOY_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;
const DEPLOY_NONE_RE = /^(?:none|n\/a|skip|无)$/i;
const SENSITIVE_DEPLOY_PLAN_PATH_RE =
  /(?:^|\/)(?:profiles\.local\.env|paths\.local\.json|live-inputs[^/]*\.env|(?:^|.*\.)env(?:\.(?:local|[A-Za-z0-9_-]+))?|[^/]*\.local\.(?:env|json))$/i;
const DEPLOY_SHELL_LANGS = ['', 'sh', 'bash', 'shell', 'powershell', 'pwsh', 'ps1'];
const ENV_SECTION_HEADING_RE = /^1\.\s*targets\s*(?:&|and)\s*preconditions$/i;
const RELEASE_SECTION_HEADING_RE = /^2\.\s*release\s*(?:&|and)\s*data\s+changes$/i;
const DEPLOY_SECTION_HEADING_RE = /^3\.\s*deploy\s+commands$/i;
const HEALTH_SECTION_HEADING_RE = /^4\.\s*health\s+check\s*(?:\/|&|and)?\s*smoke$/i;
const ROLLBACK_SECTION_HEADING_RE = /^5\.\s*rollback\s+commands$/i;
const NOTES_SECTION_HEADING_RE = /^6\.\s*post-deploy\s+notes$/i;

export const DEPLOY_PLAN_SECTIONS = [
  { key: 'targets', label: '## 1. Targets & Preconditions', pattern: ENV_SECTION_HEADING_RE },
  { key: 'release', label: '## 2. Release & Data Changes', pattern: RELEASE_SECTION_HEADING_RE },
  { key: 'deploy', label: '## 3. Deploy Commands', pattern: DEPLOY_SECTION_HEADING_RE },
  { key: 'health', label: '## 4. Health Check / Smoke', pattern: HEALTH_SECTION_HEADING_RE },
  { key: 'rollback', label: '## 5. Rollback Commands', pattern: ROLLBACK_SECTION_HEADING_RE },
  { key: 'notes', label: '## 6. Post-Deploy Notes', pattern: NOTES_SECTION_HEADING_RE },
];

function parseBoolField(raw) {
  if (typeof raw === 'boolean') return { value: raw, valid: true };
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(cleaned)) return { value: true, valid: true };
  if (['false', 'no', 'off', '0'].includes(cleaned)) return { value: false, valid: true };
  return { value: null, valid: false };
}

function cleanupFieldValue(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .trim();
}

/**
 * Validate a deploy-plan path: must stay inside the repository, must not use
 * `..` / absolute escapes, and must never point at local private env/profile files.
 */
export function validateDeployPlanRelPath(cwd, rawPath) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  let value = String(rawPath ?? '').trim();
  if (!value) return { valid: false, reason: 'path is empty', relPath: null, absPath: null };
  if (value.includes('\0')) return { valid: false, reason: 'path contains NUL byte', relPath: null, absPath: null };
  value = value.replace(/^["'`]+|["'`]+$/g, '').trim();
  if (!value) return { valid: false, reason: 'path is empty', relPath: null, absPath: null };
  value = value.replace(/\\/g, '/');
  if (/^(?:\/|~|[A-Za-z]:)/.test(value) || path.isAbsolute(value)) {
    return { valid: false, reason: 'path must be repository-relative', relPath: null, absPath: null };
  }
  while (value.startsWith('./')) value = value.slice(2);
  const segments = value.split('/').filter((seg) => seg.length > 0);
  if (segments.length === 0) return { valid: false, reason: 'path is empty', relPath: null, absPath: null };
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    return { valid: false, reason: 'path must not contain . or .. segments', relPath: null, absPath: null };
  }
  const posixRel = segments.join('/');
  if (SENSITIVE_DEPLOY_PLAN_PATH_RE.test(posixRel)) {
    return {
      valid: false,
      reason: 'path must not point at local private env/profile/json files',
      relPath: null,
      absPath: null,
    };
  }
  const absPath = path.resolve(resolvedCwd, posixRel);
  const rel = path.relative(resolvedCwd, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { valid: false, reason: 'path escapes repository root', relPath: null, absPath: null };
  }
  try {
    if (fs.existsSync(absPath)) {
      if (fs.statSync(absPath).isDirectory()) {
        return { valid: false, reason: 'path points to a directory, not a file', relPath: null, absPath: null };
      }
      const realCwd = fs.realpathSync(resolvedCwd);
      const realAbs = fs.realpathSync(absPath);
      const realRel = path.relative(realCwd, realAbs);
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return { valid: false, reason: 'symlink target escapes repository root', relPath: null, absPath: null };
      }
      if (SENSITIVE_DEPLOY_PLAN_PATH_RE.test(realRel.replace(/\\/g, '/'))) {
        return { valid: false, reason: 'symlink target must not point at local private env/profile/json files', relPath: null, absPath: null };
      }
    }
  } catch {
    // unreadable path is handled later by missing/unreadable checks
  }
  return {
    valid: true,
    reason: null,
    relPath: rel.replace(/\\/g, '/'),
    absPath,
  };
}

function parseKeyValueFields(lines) {
  const fields = [];
  let fence = null;
  for (const rawLine of Array.isArray(lines) ? lines : []) {
    const nextFence = stepFenceState(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;
    let line = String(rawLine ?? '').trim();
    if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;
    line = line.replace(/^[-*+]\s+/, '').trim();
    const boldMatch = line.match(/^\*\*([^*]+)\*\*\s*(?:[:：]\s*)?(.*)$/);
    if (boldMatch && boldMatch[2].trim()) {
      const cleanKey = boldMatch[1].trim().replace(/[:：]\s*$/, '').trim();
      line = `${cleanKey}: ${boldMatch[2].trim()}`;
    }
    const match = line.match(/^([A-Za-z][A-Za-z0-9 _-]*?|环境|门控|分支约束|风险等级|诊断)\s*[:：]\s*(.+?)\s*$/);
    if (!match) continue;
    const key = match[1].trim().toLowerCase().replace(/[\s_-]+/g, '');
    fields.push({ key, rawKey: match[1].trim(), value: match[2].trim() });
  }
  return fields;
}

function parsePlanIndexSection(sectionText) {
  const cleaned = String(sectionText ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  const fields = parseKeyValueFields(cleaned.split(/\r?\n/));
  let enabled = false;
  let explicitEnabled = null;
  let enabledInvalid = false;
  let declaredPlanFile = null;
  for (const field of fields) {
    if (field.key === 'enabled') {
      const parsed = parseBoolField(field.value);
      if (!parsed.valid) {
        enabledInvalid = true;
      } else {
        enabled = parsed.value;
        explicitEnabled = parsed.value;
      }
    } else if (field.key === 'deployplanfile') {
      declaredPlanFile = cleanupFieldValue(field.value);
    }
  }
  return { cleaned, enabled, explicitEnabled, enabledInvalid, declaredPlanFile };
}

/**
 * Inspect the `## Deploy Plan` index section of .super-orch/runtime/plan.md.
 * Missing / `none` sections remain backward compatible and mean deployment is disabled.
 */
export function inspectDeployPlanIndex(planText, { cwd = null, config = null } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const source = String(planText ?? '');
  const parsed = splitMarkdownH2(source);
  const section = parsed.sections.find((item) =>
    /^deploy\s+plan$/i.test(item.heading.replace(/^##\s+/, '').trim()),
  );
  const hasSection = Boolean(section);
  const errors = [];
  const notes = [];
  let isNone = false;
  let enabled = false;
  let explicitEnabled = null;
  let declaredPlanFile = null;

  if (!section) {
    isNone = true;
  } else {
    const parsedSection = parsePlanIndexSection([section.heading, ...section.lines].slice(1).join('\n'));
    if (!parsedSection.cleaned || DEPLOY_NONE_RE.test(parsedSection.cleaned)) {
      isNone = true;
    } else {
      explicitEnabled = parsedSection.explicitEnabled;
      enabled = parsedSection.enabled;
      declaredPlanFile = parsedSection.declaredPlanFile;
      if (parsedSection.enabledInvalid) {
        errors.push('Deploy Plan section has invalid Enabled value (expected true|false)');
      } else if (explicitEnabled === null) {
        errors.push('Deploy Plan section is missing `Enabled: true|false`');
      }
    }
  }

  let planFileRel = null;
  let planFileAbs = null;
  let fileSource = 'default';
  const explicitConfigPlanFile = config?.deployPlanFileExplicit === true;
  let declaredPlanInvalid = false;
  if (declaredPlanFile && !explicitConfigPlanFile) {
    const checked = validateDeployPlanRelPath(resolvedCwd, declaredPlanFile);
    if (!checked.valid) {
      declaredPlanInvalid = true;
      errors.push(`Invalid Deploy Plan File "${declaredPlanFile}": ${checked.reason}`);
    } else {
      planFileRel = checked.relPath;
      planFileAbs = checked.absPath;
      fileSource = 'plan.md';
    }
  }
  if (!planFileRel && !declaredPlanInvalid) {
    const configured = config?.deployPlanFile;
    const configValue =
      typeof configured === 'string' && configured.trim() ? configured.trim() : DEFAULT_DEPLOY_PLAN_FILE;
    const checked = validateDeployPlanRelPath(resolvedCwd, configValue);
    if (!checked.valid) {
      errors.push(`Invalid deployPlanFile "${configValue}": ${checked.reason}`);
    } else {
      const usesDefaultConfig =
        !configured ||
        String(configured).replace(/\\/g, '/').replace(/^\.\//, '') === DEFAULT_DEPLOY_PLAN_FILE;
      if (usesDefaultConfig && !fs.existsSync(checked.absPath)) {
        const legacyChecked = validateDeployPlanRelPath(resolvedCwd, LEGACY_DEPLOY_PLAN_FILE);
        if (legacyChecked.valid && fs.existsSync(legacyChecked.absPath)) {
          planFileRel = legacyChecked.relPath;
          planFileAbs = legacyChecked.absPath;
          fileSource = 'legacy_default';
        }
      }
      if (!planFileRel) {
        planFileRel = checked.relPath;
        planFileAbs = checked.absPath;
      }
    }
  }

  if (hasSection && !isNone && enabled && !planFileRel) {
    notes.push('Deploy Plan is enabled but no valid deploy plan file path could be resolved');
  }

  return {
    cwd: resolvedCwd,
    hasSection,
    isNone,
    enabled,
    explicitEnabled,
    declaredPlanFile,
    planFile: planFileRel,
    planFileRel,
    planFileAbs,
    fileSource,
    errors,
    notes,
  };
}

function extractFencedBlocks(sectionText, { label, allowedLangs = DEPLOY_SHELL_LANGS, errors = [] } = {}) {
  const lines = String(sectionText ?? '').split(/\r?\n/);
  const blocks = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let lang = '';
  let body = [];
  let startLine = 0;

  const closeFence = () => {
    const code = body.join('\n').trim();
    if (code) {
      let normalizedLang = String(lang || '').trim().toLowerCase();
      if (normalizedLang === 'ps1') normalizedLang = 'powershell';
      if (normalizedLang === 'shell') normalizedLang = 'sh';
      if (allowedLangs && !allowedLangs.includes(normalizedLang)) {
        errors.push(
          `${label} fenced block uses unsupported language "${lang}" (use sh/bash/powershell/pwsh)`,
        );
      }
      blocks.push({
        lang: normalizedLang || 'sh',
        command: code,
        line: startLine + 1,
      });
    }
    inFence = false;
    fenceChar = '';
    fenceLen = 0;
    lang = '';
    body = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)?[^`]*$/);
    if (!inFence) {
      if (match) {
        inFence = true;
        fenceChar = match[1][0];
        fenceLen = match[1].length;
        lang = match[2] || '';
        body = [];
        startLine = i;
      }
      continue;
    }
    const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (
      closeMatch &&
      closeMatch[1][0] === fenceChar &&
      closeMatch[1].length >= fenceLen
    ) {
      closeFence();
      continue;
    }
    body.push(line);
  }
  if (inFence) {
    errors.push(`${label} has an unclosed fenced code block`);
  }
  return blocks;
}

function extractAiCheck(sectionText) {
  const lines = String(sectionText ?? '').split(/\r?\n/);
  const checks = [];
  let fence = null;
  for (const rawLine of lines) {
    const nextFence = stepFenceState(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;
    const line = String(rawLine ?? '').trim();
    if (!line) continue;
    const match = line.match(
      /^(?:[-*+]\s+)?(?:\*\*)?AI\s*Check(?:\*\*)?\s*[:：]\s*(.+?)\s*$/i,
    );
    if (match && match[1].trim()) checks.push(match[1].trim());
  }
  return checks.length > 0 ? checks.join('\n') : null;
}

export function isProductionOrHighRisk(environment, riskLevel) {
  const env = String(environment ?? '').trim();
  const riskRaw = String(riskLevel ?? '').trim().toLowerCase();
  const risk = riskRaw === '高' || riskRaw === '高风险' ? 'high' : riskRaw === '极高' ? 'critical' : riskRaw;
  const prodEnv =
    /(?:^|[-_\s/.:])(prod|production|prd)(?:$|[-_\s/.:])/i.test(env) ||
    /(?:生产|线上|正式环境)/.test(env);
  return prodEnv || risk === 'high' || risk === 'critical';
}

/**
 * Extended fail-closed credential scan for deploy plans: base secret warnings plus
 * URI-embedded credentials, sensitive key assignments, and common cloud/platform prefixes.
 */
export function detectDeploySecretWarnings(text, sourceLabel = 'Deploy Plan') {
  const scan = String(text ?? '');
  const warnings = [...detectSecretWarnings(scan, sourceLabel)];
  const addWarning = (message) => {
    if (!warnings.includes(message)) warnings.push(message);
  };

  const uriRe =
    /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqps?|https?|sftp|mssql|ftp)):\/\/([^\s/@:'"`]*):([^\s/@'"`]+)@/gi;
  for (const match of scan.matchAll(uriRe)) {
    const password = String(match[3] || '').replace(/[.,;，；)\]}]+$/g, '');
    if (!password) continue;
    if (/^(?:\*+|x{3,}|<[^>]+>|\{\{[^}]+\}\})$/.test(password)) continue;
    if (/^\$|^%[A-Za-z_][A-Za-z0-9_]*%$/.test(password)) continue;
    if (/\$\{?[A-Za-z_][A-Za-z0-9_]*/.test(password)) continue;
    if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(password)) continue;
    if (/^(?:your|example|sample|placeholder|redacted)[_-]/i.test(password)) continue;
    if (/(?:环境变量|占位|示例)/.test(password)) continue;
    addWarning(`possible plaintext credentials in URI detected in ${sourceLabel}`);
    break;
  }

  const genericValues = new Set(['true', 'false', 'null', 'none', 'undefined', 'yes', 'no', 'on', 'off', '0', '1']);
  const keyCore =
    'api[_-]?key|access[_-]?key|secret|token|private[_-]?key|dsn|connection[_-]?string|password|passwd|credential|webhook[_-]?(?:secret|token|key)|signing[_-]?(?:secret|key)|令牌|密钥|秘钥';
  const keyToken = `(?:[A-Za-z0-9_.-]*(?:${keyCore})[A-Za-z0-9_.-]*|(?:[A-Za-z0-9_.-]*[_.-])?(?:pass|pwd|auth)(?:[_.-][A-Za-z0-9_.-]*)?)`;
  const sensitiveKeyRe = new RegExp(
    `["'\`]?${keyToken}["'\`]?\\s*[:：=]\\s*("[^"]*"|'[^']*'|\`[^\`]*\`|[^\\s,;，；]+)`,
    'gi',
  );
  for (const rawLine of scan.split(/\r?\n/)) {
    const line = rawLine.replace(/\*\*/g, '').trim();
    if (!line) continue;
    for (const keyMatch of line.matchAll(sensitiveKeyRe)) {
      let value = String(keyMatch[1] ?? '').trim();
      if (!value) continue;
      const quoted = value.match(/^(["'`])([\s\S]*?)\1$/);
      if (quoted) {
        value = quoted[2].trim();
      } else {
        value = value.replace(/^["'`]|["'`.,;，；)\]}]+$/g, '').trim();
      }
      if (!value || genericValues.has(value.toLowerCase())) continue;
      if (/^\([^)]*\)$/.test(value)) continue;
      if (
        /^auth$/i.test(keyMatch[0].split(/[:：=]/)[0].replace(/["'`]/g, '').trim()) &&
        /^(?:oauth2?|oidc|jwt|saml|sso|basic|bearer|token|session|cookie|api[-_\s]?key|service[-_\s]?account|ldap|kerberos|mtls|iam|rbac)$/i.test(value)
      ) {
        continue;
      }
      if (/(?:see\s+env|from\s+env|env\s+var|environment variable|环境变量|见文档|占位|示例)/i.test(value)) continue;
      if (/^(?:process\.env|os\.environ|import\.meta\.env|env\[)/i.test(value)) continue;
      if (isExcludedSecretValue(value)) continue;
      addWarning(`possible plaintext secret assignment detected in ${sourceLabel}`);
      break;
    }
  }

  const platformPrefixes = [
    { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'possible AWS access key (AKIA...) detected' },
    { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: 'possible GitHub token (gh*_...) detected' },
    { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, label: 'possible GitHub fine-grained token (github_pat_...) detected' },
    { re: /\bglpat-[A-Za-z0-9_-]{16,}\b/, label: 'possible GitLab token (glpat-...) detected' },
    { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, label: 'possible Slack token (xox...) detected' },
  ];
  for (const { re, label } of platformPrefixes) {
    if (re.test(scan)) addWarning(`${label} in ${sourceLabel}`);
  }

  return [...new Set(warnings)];
}

function resolveSectionMap(parsed) {
  const map = new Map();
  const found = [];
  for (const def of DEPLOY_PLAN_SECTIONS) {
    const matched = parsed.sections.find((section) =>
      def.pattern.test(section.heading.replace(/^##\s+/, '').trim()),
    );
    if (matched) {
      map.set(def.key, matched.lines.join('\n'));
      found.push(def.key);
    }
  }
  return { map, found };
}

function stripComments(text) {
  return String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Inspect .super-orch/runtime/deploy-plan.md (or configured/declared deploy plan file).
 */
export function inspectDeployPlan(cwd, planText, config = null, options = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const index = inspectDeployPlanIndex(planText, { cwd: resolvedCwd, config });
  let planFileRel = index.planFileRel;
  let planFileAbs = index.planFileAbs;
  const errors = [...(index.errors || [])];
  const warnings = [];
  const notes = [];
  let overridePath = options?.planFileRel || options?.planFilePath || null;
  if (overridePath) {
    const checked = validateDeployPlanRelPath(resolvedCwd, overridePath);
    if (!checked.valid) {
      errors.push(`Invalid deploy plan path "${overridePath}": ${checked.reason}`);
      planFileRel = null;
      planFileAbs = null;
    } else {
      planFileRel = checked.relPath;
      planFileAbs = checked.absPath;
    }
  }

  const baseResult = {
    cwd: resolvedCwd,
    exists: false,
    ready: false,
    errors: [],
    warnings,
    notes,
    secretWarnings: [],
    hasPlaceholder: false,
    planFileRel,
    planFileAbs,
    index,
    metadata: {
      environment: 'unspecified',
      profile: null,
      gate: null,
      requireCleanTree: null,
      branchConstraint: null,
      riskLevel: 'low',
      aiDiagnose: false,
    },
    envRequirements: [],
    env: [],
    releaseChanges: '',
    deployCommands: [],
    healthCommands: [],
    aiCheck: null,
    rollbackCommands: [],
    commands: [],
    healthChecks: [],
    rollback: [],
    isProductionOrHighRisk: false,
    effectiveGate: 'gated',
    effectiveRequireCleanTree: true,
    aiDiagnose: false,
    sections: { found: [], missing: DEPLOY_PLAN_SECTIONS.map((s) => s.label) },
    rawText: '',
  };

  if (!planFileAbs) {
    if (typeof options?.planTextOverride === 'string') {
      const fallbackRel = options.planFileRel || options.planFilePath || DEFAULT_DEPLOY_PLAN_FILE;
      const checked = validateDeployPlanRelPath(resolvedCwd, fallbackRel);
      if (checked.valid) {
        planFileRel = checked.relPath;
        planFileAbs = checked.absPath;
      }
    }
  }
  if (!planFileAbs) {
    return { ...baseResult, planFileRel, planFileAbs, errors: [...new Set(errors)] };
  }
  const hasTextOverride = typeof options?.planTextOverride === 'string';
  if (!hasTextOverride && !fs.existsSync(planFileAbs)) {
    errors.push(`Deploy plan file not found: ${planFileRel}`);
    return { ...baseResult, planFileRel, planFileAbs, errors: [...new Set(errors)] };
  }
  let text = '';
  if (hasTextOverride) {
    text = String(options.planTextOverride ?? '').replace(/^\uFEFF/, '');
  } else {
    try {
      text = fs.readFileSync(planFileAbs, 'utf8').replace(/^\uFEFF/, '');
    } catch (err) {
      errors.push(`Unable to read deploy plan file ${planFileRel}: ${err?.message || err}`);
      return { ...baseResult, planFileRel, planFileAbs, errors: [...new Set(errors)] };
    }
  }

  const rawProfile = getPlanMetadataProfile(text);
  const renderOptions = {
    commit: options?.commit ?? null,
    branch: options?.branch ?? null,
    releaseId: options?.releaseId ?? null,
    stateRunId: options?.stateRunId ?? null,
    now: options?.now instanceof Date ? options.now : new Date(),
  };
  if (rawProfile && options?.skipProfileCompose !== true) {
    const deployDirAbs = getDeployDirAbs(resolvedCwd);
    if (!fs.existsSync(deployDirAbs) || !fs.statSync(deployDirAbs).isDirectory()) {
      errors.push(
        `Deploy plan references Profile "${rawProfile}" but project deploy assets are missing at .super-orch/deploy/`,
      );
    } else {
      const composeErrors = [];
      const composed = composeDeployPlanFromAssets({
        cwd: resolvedCwd,
        envName: options?.envName || null,
        profile: rawProfile,
        taskPlanText: text,
        ...renderOptions,
        errors: composeErrors,
      });
      if (composed.errors.length > 0) errors.push(...composed.errors);
      if (composed.text) text = composed.text;
    }
  }
  // Phase-1 compatibility: plans that do not declare `Profile:` are never treated as
  // project templates and keep their original (non-interpolated) inspection semantics.

  const parsed = splitMarkdownH2(text);
  const preambleFields = parseKeyValueFields(
    parsed.preamble.join('\n').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/),
  );
  const fieldAliases = {
    environment: ['environment', '环境'],
    profile: ['profile', '环境模板', '模板'],
    gate: ['gate', '门控'],
    requirecleantree: ['requirecleantree'],
    branchconstraint: ['branchconstraint', '分支约束'],
    risklevel: ['risklevel', '风险等级'],
    aidiagnose: ['aidiagnose', '诊断'],
  };
  const fieldValue = (key) => {
    const aliases = fieldAliases[key] || [key];
    const found = preambleFields.find(
      (field) => aliases.includes(field.key) && field.value.trim(),
    );
    return found ? cleanupFieldValue(found.value) : null;
  };

  let environment = fieldValue('environment') || 'unspecified';
  const profile = fieldValue('profile') || rawProfile || null;
  let gateRaw = null;
  if (fieldValue('gate') !== null) {
    const lowered = fieldValue('gate').toLowerCase();
    if (lowered === 'gated' || lowered === 'auto') gateRaw = lowered;
    else errors.push(`Deploy plan has invalid Gate "${fieldValue('gate')}" (expected gated|auto)`);
  }
  let requireCleanTreeRaw = null;
  if (fieldValue('requirecleantree') !== null) {
    const parsedBool = parseBoolField(fieldValue('requirecleantree'));
    if (parsedBool.valid) requireCleanTreeRaw = parsedBool.value;
    else errors.push(`Deploy plan has invalid RequireCleanTree "${fieldValue('requirecleantree')}" (expected true|false)`);
  }
  let riskLevel = 'low';
  if (fieldValue('risklevel') !== null) {
    const rawRiskLevel = fieldValue('risklevel');
    const lowered = rawRiskLevel.toLowerCase();
    const riskMap = {
      low: 'low',
      medium: 'medium',
      high: 'high',
      critical: 'critical',
      '低': 'low',
      '中': 'medium',
      '高': 'high',
      '高风险': 'high',
      '极高': 'critical',
    };
    if (riskMap[lowered]) riskLevel = riskMap[lowered];
    else errors.push(`Deploy plan has invalid RiskLevel "${rawRiskLevel}" (expected low|medium|high)`);
  }
  let aiDiagnoseRaw = null;
  if (fieldValue('aidiagnose') !== null) {
    const parsedBool = parseBoolField(fieldValue('aidiagnose'));
    if (parsedBool.valid) aiDiagnoseRaw = parsedBool.value;
    else errors.push(`Deploy plan has invalid AiDiagnose "${fieldValue('aidiagnose')}" (expected true|false)`);
  }
  const branchConstraintRaw = fieldValue('branchconstraint');
  let branchConstraint = null;
  if (
    branchConstraintRaw !== null &&
    branchConstraintRaw.trim() &&
    !/^(?:none|n\/a|any|\*|无)$/i.test(branchConstraintRaw.trim())
  ) {
    branchConstraint = branchConstraintRaw.trim();
  }

  const { map: sectionMap, found } = resolveSectionMap(parsed);
  const missing = DEPLOY_PLAN_SECTIONS.filter((def) => !sectionMap.has(def.key));
  for (const def of missing) {
    errors.push(`Deploy plan missing required section: ${def.label}`);
  }

  const targetsSection = sectionMap.get('targets') || '';
  const releaseChanges = stripComments(sectionMap.get('release') || '').trim();
  const envParsed = parseRequiredHumanInputs(targetsSection);
  for (const parserError of envParsed.errors || []) {
    errors.push(`Deploy plan env declaration: ${parserError}`);
  }
  const envRequirements = (envParsed.env || []).map((item) => ({
    key: item.key,
    required: item.required !== false,
    secret: Boolean(item.secret),
    description: item.description || '',
  }));

  const deployCommands = extractFencedBlocks(sectionMap.get('deploy') || '', {
    label: 'Deploy Commands',
    errors,
  });
  if (deployCommands.length === 0) {
    errors.push('Deploy plan Deploy Commands requires at least one fenced command block');
  }

  const healthSection = sectionMap.get('health') || '';
  const healthCommands = extractFencedBlocks(healthSection, {
    label: 'Health Check / Smoke',
    errors,
  });
  const aiCheck = extractAiCheck(healthSection);

  const rollbackCommands = extractFencedBlocks(sectionMap.get('rollback') || '', {
    label: 'Rollback Commands',
    errors,
  });

  const withoutComments = stripComments(text);
  const hasPlaceholder =
    DEPLOY_PLACEHOLDER_RE.test(withoutComments) ||
    /\b(?:TODO|TBD)\b/i.test(withoutComments);
  if (hasPlaceholder) {
    errors.push('Deploy plan contains unresolved placeholder markers ([TODO]/[TBD]/...)');
  }

  const secretWarnings = detectDeploySecretWarnings(text, 'Deploy Plan');
  for (const warning of secretWarnings) {
    errors.push(warning);
  }

  const prodOrHighRisk = isProductionOrHighRisk(environment, riskLevel);
  const configuredGate = String(config?.deployGate ?? '').trim().toLowerCase();
  const configGateAuto = configuredGate === 'auto';
  const configRequireCleanTreeFalse = config?.deployRequireCleanTree === false;
  let effectiveGate = gateRaw || (configGateAuto ? 'auto' : 'gated');
  let effectiveRequireCleanTree =
    requireCleanTreeRaw !== null ? requireCleanTreeRaw : !configRequireCleanTreeFalse;

  if (prodOrHighRisk) {
    if (gateRaw === 'auto') {
      errors.push('Production/high-risk deploy forbids Gate: auto; Gate is forced to gated');
    }
    if (configGateAuto) {
      errors.push('Production/high-risk deploy forbids deployGate=auto; Gate is forced to gated');
    }
    if (requireCleanTreeRaw === false) {
      errors.push('Production/high-risk deploy forbids RequireCleanTree: false; clean tree is forced');
    }
    if (configRequireCleanTreeFalse) {
      errors.push(
        'Production/high-risk deploy forbids deployRequireCleanTree=false; clean tree is forced',
      );
    }
    effectiveGate = 'gated';
    effectiveRequireCleanTree = true;
  }

  const aiDiagnose = aiDiagnoseRaw === true || config?.deployAiDiagnose === true;
  if (healthCommands.length === 0 && !aiCheck) {
    errors.push(
      'Deploy plan Health Check / Smoke requires at least one deterministic fenced command or an AI Check',
    );
  } else if (healthCommands.length === 0 && aiCheck && !aiDiagnose) {
    errors.push(
      'AI Check-only health check requires AiDiagnose: true (or config deployAiDiagnose=true) and a runtime readonly onAiCheck callback',
    );
  }

  if (aiCheck && !aiDiagnose && healthCommands.length > 0) {
    notes.push('AI Check declared but AiDiagnose is disabled; deterministic health commands only');
  }

  const metadata = {
    environment,
    profile,
    gate: gateRaw,
    requireCleanTree: requireCleanTreeRaw,
    branchConstraint,
    riskLevel,
    aiDiagnose: aiDiagnoseRaw === true,
  };

  return {
    ...baseResult,
    exists: true,
    ready: errors.length === 0,
    errors: [...new Set(errors)],
    notes,
    secretWarnings,
    hasPlaceholder,
    planFileRel,
    planFileAbs,
    index,
    metadata,
    envRequirements,
    env: envRequirements,
    releaseChanges,
    deployCommands,
    healthCommands,
    aiCheck,
    rollbackCommands,
    commands: deployCommands,
    healthChecks: healthCommands,
    rollback: rollbackCommands,
    isProductionOrHighRisk: prodOrHighRisk,
    effectiveGate,
    effectiveRequireCleanTree,
    aiDiagnose,
    sections: { found, missing: missing.map((def) => def.label) },
    rawText: text,
  };
}

/**
 * Combined readiness decision for preflight/refine gating. Respects the explicit
 * toggle priority: config.deploy === false always wins and never blocks refine.
 */
export function evaluateDeployPlanGate(cwd, planText, config = null) {
  const requested = config?.deploy === true;
  const index = inspectDeployPlanIndex(planText, { cwd, config });
  if (!requested) {
    const notes = [];
    if (index.enabled) {
      notes.push(
        'Deploy Plan in plan.md is enabled but deployment is disabled (config deploy=false); pass --deploy to enable or set Deploy Plan to none — deployment skipped',
      );
    }
    return {
      requested: false,
      enabled: false,
      ready: false,
      index,
      info: null,
      notes,
      errors: [],
    };
  }
  const notes = [...(index.errors || [])];
  if (!index.enabled) {
    notes.push(
      index.isNone
        ? 'Deployment is enabled (deploy=true) but plan.md ## Deploy Plan is missing or none; add `## Deploy Plan` with `Enabled: true` + deploy-plan.md, or pass --no-deploy'
        : 'Deployment is enabled (deploy=true) but plan.md ## Deploy Plan is not enabled; set `Enabled: true` or pass --no-deploy',
    );
    return {
      requested: true,
      enabled: false,
      ready: false,
      index,
      info: null,
      notes: [...new Set(notes)],
      errors: [...new Set(notes)],
    };
  }
  const info = inspectDeployPlan(cwd, planText, config);
  const allErrors = [...new Set([...(index.errors || []), ...(info.errors || [])])];
  return {
    requested: true,
    enabled: true,
    ready: info.ready && (index.errors || []).length === 0,
    index,
    info,
    notes: allErrors,
    errors: allErrors,
  };
}
