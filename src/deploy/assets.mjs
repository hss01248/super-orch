import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_DEPLOY_DIR,
  DEFAULT_DEPLOY_LOCAL_SUBDIR,
  DEFAULT_DEPLOY_RELEASES_DIR,
  DEFAULT_RUNTIME_RELEASES_DIR,
  getGitInfoExcludeEntries,
  getRuntimePath,
} from '../paths.mjs';
import { splitMarkdownH2 } from '../verify.mjs';

export const DEFAULT_DEPLOY_TAG_PATTERN = 'deploy/{{ENV}}/{{RELEASE_ID}}';
export const DEPLOY_TEMPLATE_SECTIONS = [
  {
    key: 'targets',
    heading: '## 1. Targets & Preconditions',
    pattern: /^1\.\s*targets\s*(?:&|and)\s*preconditions$/i,
  },
  {
    key: 'release',
    heading: '## 2. Release & Data Changes',
    pattern: /^2\.\s*release\s*(?:&|and)\s*data\s+changes$/i,
  },
  {
    key: 'deploy',
    heading: '## 3. Deploy Commands',
    pattern: /^3\.\s*deploy\s+commands$/i,
  },
  {
    key: 'health',
    heading: '## 4. Health Check / Smoke',
    pattern: /^4\.\s*health\s+check\s*(?:\/|&|and)?\s*smoke$/i,
  },
  {
    key: 'rollback',
    heading: '## 5. Rollback Commands',
    pattern: /^5\.\s*rollback\s+commands$/i,
  },
  {
    key: 'notes',
    heading: '## 6. Post-Deploy Notes',
    pattern: /^6\.\s*post-deploy\s+notes$/i,
  },
];

export const DEPLOY_PRIVATE_PATH_RE =
  /(?:^|\/)(?:\.super-orch\/deploy\/local|\.super-orch\/deploy\/profiles\/[^/]*\.local\.env)(?:\/|$)|(?:^|\/)(?:profiles\.local\.env|paths\.local\.json|live-inputs[^/]*\.env|[^/]*\.local\.(?:env|json))$/i;

export const DEFAULT_DEPLOY_CONFIG = {
  defaultEnv: 'staging',
  autoTag: false,
  tagPattern: DEFAULT_DEPLOY_TAG_PATTERN,
  aiSummary: { model: null, effort: null },
  environments: {
    dev: { profile: 'dev', priorEnv: null, requirePriorEnv: false },
    staging: { profile: 'staging', priorEnv: 'dev', requirePriorEnv: false },
    prod: { profile: 'prod', priorEnv: 'staging', requirePriorEnv: false },
  },
};

const DEPLOY_ASSET_TEMPLATES = {
  '.gitignore': ['# Local private deploy env files are never committed.', 'local/', '*.local.env', '*.local.*', ''].join('\n'),
  'config.json': `${JSON.stringify(DEFAULT_DEPLOY_CONFIG, null, 2)}\n`,
  'base.md': `# Deploy Plan

- **Environment**: staging
- **Gate**: gated
- **RequireCleanTree**: true
- **BranchConstraint**: none
- **RiskLevel**: low
- **AiDiagnose**: false

## 1. Targets & Preconditions
<!-- Declare required env keys by name only (never values):
- env: DEPLOY_TARGET (optional, plain) — target environment name -->
- env: DEPLOY_TARGET (optional, plain) — target environment name

## 2. Release & Data Changes
- Base deploy template for {{ENV}} at {{COMMIT}} ({{BRANCH}}).

## 3. Deploy Commands
\`\`\`sh
echo "deploy {{ENV}} {{RELEASE_ID}}"
\`\`\`

## 4. Health Check / Smoke
\`\`\`sh
echo "health {{ENV}}"
\`\`\`

## 5. Rollback Commands
\`\`\`sh
echo "rollback {{ENV}} {{RELEASE_ID}}"
\`\`\`

## 6. Post-Deploy Notes
Monitor service health after deployment.
`,
  'profiles/dev.md': `# Deploy Plan (dev profile)

- **Environment**: dev
- **Gate**: auto
- **RequireCleanTree**: false
`,
  'profiles/staging.md': `# Deploy Plan (staging profile)

- **Environment**: staging
`,
  'profiles/prod.md': `# Deploy Plan (prod profile)

- **Environment**: prod
- **Gate**: gated
- **RequireCleanTree**: true
- **RiskLevel**: high
`,
  'releases/.gitkeep': '',
  'releases/ledger.jsonl': '',
  'local/.gitkeep': '',
  'local/profiles.local.env': ['# Shared local private deploy env (never committed).', 'DEPLOY_TARGET=', ''].join('\n'),
  'local/dev.local.env': ['# dev environment local private env (never committed).', 'DEPLOY_TARGET=', ''].join('\n'),
  'local/staging.local.env': ['# staging environment local private env (never committed).', 'DEPLOY_TARGET=', ''].join('\n'),
  'local/prod.local.env': ['# prod environment local private env (never committed).', 'DEPLOY_TARGET=', ''].join('\n'),
};

function toPosix(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

function normalizeFieldKey(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

const METADATA_FIELD_ALIASES = {
  environment: ['environment', '环境'],
  profile: ['profile', '环境模板', '模板'],
  gate: ['gate', '门控'],
  requirecleantree: ['requirecleantree'],
  branchconstraint: ['branchconstraint', '分支约束'],
  risklevel: ['risklevel', '风险等级'],
  aidiagnose: ['aidiagnose', '诊断'],
};

const METADATA_FIELD_LABELS = {
  environment: 'Environment',
  profile: 'Profile',
  gate: 'Gate',
  requirecleantree: 'RequireCleanTree',
  branchconstraint: 'BranchConstraint',
  risklevel: 'RiskLevel',
  aidiagnose: 'AiDiagnose',
};

function canonicalMetadataFieldKey(rawKey) {
  const normalized = normalizeFieldKey(rawKey);
  for (const [canonical, aliases] of Object.entries(METADATA_FIELD_ALIASES)) {
    if (aliases.includes(normalized)) return canonical;
  }
  return normalized;
}

function cleanupValue(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .trim();
}

function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const cleaned = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(cleaned)) return true;
    if (['false', '0', 'no', 'off', ''].includes(cleaned)) return false;
  }
  return false;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function appendGitInfoExcludeEntries(cwd, entries = []) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!commonDir) return;
    const resolvedCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(cwd, commonDir);
    const excludePath = path.join(resolvedCommon, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    const toAdd = [];
    for (const raw of entries) {
      const entry = String(raw || '').trim();
      if (!entry || lines.includes(entry) || lines.includes(entry.replace(/\/$/, ''))) continue;
      if (!toAdd.includes(entry)) toAdd.push(entry);
    }
    if (toAdd.length === 0) return;
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}${toAdd.join('\n')}\n`, 'utf8');
  } catch {
    // Not a git repo or git unavailable; ignore safely.
  }
}

export function getDeployDirAbs(cwd) {
  return path.resolve(cwd || process.cwd(), ...DEFAULT_DEPLOY_DIR.split('/'));
}

export function isDeployPrivatePath(rawPath) {
  const norm = toPosix(rawPath).replace(/^\.\/+/, '');
  if (!norm) return false;
  return DEPLOY_PRIVATE_PATH_RE.test(norm);
}

export function validateDeployAssetRelPath(cwd, rawPath, { allowPrivate = false } = {}) {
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
  const segments = value.split('/').filter(Boolean);
  if (segments.length === 0) return { valid: false, reason: 'path is empty', relPath: null, absPath: null };
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    return { valid: false, reason: 'path must not contain . or .. segments', relPath: null, absPath: null };
  }
  const posixRel = segments.join('/');
  const lower = posixRel.toLowerCase();
  if (
    lower === '.git' ||
    lower.startsWith('.git/') ||
    lower === '.ai' ||
    lower.startsWith('.ai/') ||
    lower === '.super-orch/runtime' ||
    lower.startsWith('.super-orch/runtime/')
  ) {
    return { valid: false, reason: 'path collides with reserved harness directories', relPath: null, absPath: null };
  }
  if (!allowPrivate && DEPLOY_PRIVATE_PATH_RE.test(posixRel)) {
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
  return { valid: true, reason: null, relPath: rel.replace(/\\/g, '/'), absPath };
}

export const validateDeployAssetPath = validateDeployAssetRelPath;

/**
 * Normalize project-level deploy config.json while remaining compatible with
 * top-level alias fields (aiSummaryModel/aiSummaryEffort/priorEnv/requirePriorEnv).
 */
export function normalizeDeployConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const topAi = source.aiSummary && typeof source.aiSummary === 'object' ? source.aiSummary : {};
  const top = {
    defaultEnv:
      typeof source.defaultEnv === 'string' && source.defaultEnv.trim()
        ? source.defaultEnv.trim()
        : DEFAULT_DEPLOY_CONFIG.defaultEnv,
    autoTag: hasOwn(source, 'autoTag') ? parseBool(source.autoTag) : false,
    tagPattern:
      typeof source.tagPattern === 'string' && source.tagPattern.trim()
        ? source.tagPattern.trim()
        : DEFAULT_DEPLOY_TAG_PATTERN,
    aiSummary: {
      model:
        typeof topAi.model === 'string' && topAi.model.trim()
          ? topAi.model.trim()
          : typeof source.aiSummaryModel === 'string' && source.aiSummaryModel.trim()
            ? source.aiSummaryModel.trim()
            : null,
      effort:
        typeof topAi.effort === 'string' && topAi.effort.trim()
          ? topAi.effort.trim()
          : typeof source.aiSummaryEffort === 'string' && source.aiSummaryEffort.trim()
            ? source.aiSummaryEffort.trim()
            : null,
    },
    priorEnv: typeof source.priorEnv === 'string' && source.priorEnv.trim() ? source.priorEnv.trim() : null,
    requirePriorEnv: hasOwn(source, 'requirePriorEnv') ? parseBool(source.requirePriorEnv) : false,
    branchConstraint:
      typeof source.branchConstraint === 'string' && source.branchConstraint.trim()
        ? source.branchConstraint.trim()
        : null,
  };

  const hasSourceEnvs =
    source.environments && typeof source.environments === 'object' && !Array.isArray(source.environments);
  const rawEnvs = hasSourceEnvs ? source.environments : DEFAULT_DEPLOY_CONFIG.environments;
  const hasTopPrior = hasOwn(source, 'priorEnv');
  const hasTopRequirePrior = hasOwn(source, 'requirePriorEnv');
  const environments = {};
  for (const [rawName, rawEntry] of Object.entries(rawEnvs)) {
    const name = String(rawName || '').trim();
    if (!name) continue;
    const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? rawEntry : {};
    const entryAi = entry.aiSummary && typeof entry.aiSummary === 'object' ? entry.aiSummary : {};
    const entryHasPrior = hasOwn(entry, 'priorEnv') && (hasSourceEnvs || !hasTopPrior);
    const entryHasRequirePrior =
      hasOwn(entry, 'requirePriorEnv') && (hasSourceEnvs || !hasTopRequirePrior);
    environments[name] = {
      profile:
        typeof entry.profile === 'string' && entry.profile.trim()
          ? entry.profile.trim()
          : name,
      priorEnv: entryHasPrior
        ? typeof entry.priorEnv === 'string' && entry.priorEnv.trim()
          ? entry.priorEnv.trim()
          : null
        : top.priorEnv,
      requirePriorEnv: entryHasRequirePrior
        ? parseBool(entry.requirePriorEnv)
        : top.requirePriorEnv,
      autoTag: hasOwn(entry, 'autoTag') ? parseBool(entry.autoTag) : top.autoTag,
      tagPattern:
        typeof entry.tagPattern === 'string' && entry.tagPattern.trim()
          ? entry.tagPattern.trim()
          : top.tagPattern,
      branchConstraint: hasOwn(entry, 'branchConstraint')
        ? typeof entry.branchConstraint === 'string' && entry.branchConstraint.trim()
          ? entry.branchConstraint.trim()
          : null
        : top.branchConstraint,
      aiSummary: {
        model:
          typeof entryAi.model === 'string' && entryAi.model.trim()
            ? entryAi.model.trim()
            : typeof entry.aiSummaryModel === 'string' && entry.aiSummaryModel.trim()
              ? entry.aiSummaryModel.trim()
              : top.aiSummary.model,
        effort:
          typeof entryAi.effort === 'string' && entryAi.effort.trim()
            ? entryAi.effort.trim()
            : typeof entry.aiSummaryEffort === 'string' && entry.aiSummaryEffort.trim()
              ? entry.aiSummaryEffort.trim()
              : top.aiSummary.effort,
      },
    };
  }
  const normalized = {
    defaultEnv: top.defaultEnv,
    autoTag: top.autoTag,
    tagPattern: top.tagPattern,
    aiSummary: top.aiSummary,
    environments,
  };
  Object.defineProperty(normalized, '_topDefaults', {
    value: top,
    enumerable: false,
    configurable: true,
  });
  return normalized;
}

export function loadDeployConfig(cwd, { rawText = null } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const deployDirAbs = getDeployDirAbs(resolvedCwd);
  const configPath = path.join(deployDirAbs, 'config.json');
  const errors = [];
  let exists = false;
  let parsed = null;
  if (typeof rawText === 'string') {
    exists = true;
    try {
      parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    } catch (err) {
      errors.push(`Invalid ${DEFAULT_DEPLOY_DIR}/config.json: ${err?.message || err}`);
    }
  } else if (fs.existsSync(configPath)) {
    exists = true;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      errors.push(`Invalid ${DEFAULT_DEPLOY_DIR}/config.json: ${err?.message || err}`);
    }
  }
  if (parsed && (typeof parsed !== 'object' || Array.isArray(parsed))) {
    errors.push(`Invalid ${DEFAULT_DEPLOY_DIR}/config.json: expected a JSON object`);
    parsed = null;
  }
  const config = normalizeDeployConfig(parsed || {});
  const normalized = {
    ...config,
    exists,
    deployDirRel: DEFAULT_DEPLOY_DIR,
    deployDirAbs,
    configPath,
    errors,
  };
  Object.defineProperty(normalized, '_topDefaults', {
    value: config._topDefaults || null,
    enumerable: false,
    configurable: true,
  });
  return normalized;
}

export function resolveDeployEnvironmentConfig(config, envName) {
  const normalized = config && config.environments ? config : normalizeDeployConfig(config || {});
  const name =
    typeof envName === 'string' && envName.trim()
      ? envName.trim()
      : normalized.defaultEnv || DEFAULT_DEPLOY_CONFIG.defaultEnv;
  const topDefaults =
    normalized._topDefaults && typeof normalized._topDefaults === 'object'
      ? normalized._topDefaults
      : normalized;
  const explicit = normalized.environments?.[name] || null;
  const topAi = topDefaults.aiSummary && typeof topDefaults.aiSummary === 'object' ? topDefaults.aiSummary : {};
  const topPriorEnv =
    typeof topDefaults.priorEnv === 'string' && topDefaults.priorEnv.trim() ? topDefaults.priorEnv.trim() : null;
  const topRequirePrior = hasOwn(topDefaults, 'requirePriorEnv')
    ? parseBool(topDefaults.requirePriorEnv)
    : false;
  const entryAi = explicit?.aiSummary && typeof explicit.aiSummary === 'object' ? explicit.aiSummary : {};
  return {
    name,
    exists: Boolean(explicit),
    profile:
      explicit && typeof explicit.profile === 'string' && explicit.profile.trim()
        ? explicit.profile.trim()
        : name,
    priorEnv: explicit
      ? explicit.priorEnv ?? null
      : topPriorEnv,
    requirePriorEnv: explicit ? Boolean(explicit.requirePriorEnv) : topRequirePrior,
    autoTag: explicit ? Boolean(explicit.autoTag) : Boolean(topDefaults.autoTag),
    tagPattern:
      explicit && typeof explicit.tagPattern === 'string' && explicit.tagPattern.trim()
        ? explicit.tagPattern.trim()
        : typeof topDefaults.tagPattern === 'string' && topDefaults.tagPattern.trim()
          ? topDefaults.tagPattern.trim()
          : DEFAULT_DEPLOY_TAG_PATTERN,
    branchConstraint: explicit?.branchConstraint ?? topDefaults.branchConstraint ?? null,
    aiSummary: {
      model: entryAi.model ?? topAi.model ?? null,
      effort: entryAi.effort ?? topAi.effort ?? null,
    },
  };
}

export function initDeployAssets(cwd, { now = new Date() } = {}) {
  void now;
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const rootAbs = getDeployDirAbs(resolvedCwd);
  fs.mkdirSync(rootAbs, { recursive: true });
  const created = [];
  const skipped = [];
  for (const [rel, content] of Object.entries(DEPLOY_ASSET_TEMPLATES)) {
    const full = path.join(rootAbs, ...rel.split('/'));
    const display = `${DEFAULT_DEPLOY_DIR}/${rel}`;
    if (fs.existsSync(full)) {
      skipped.push(display);
      continue;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    created.push(display);
  }
  appendGitInfoExcludeEntries(resolvedCwd, getGitInfoExcludeEntries(resolvedCwd));
  return {
    ok: true,
    deployDir: DEFAULT_DEPLOY_DIR,
    deployDirRel: DEFAULT_DEPLOY_DIR,
    deployDirAbs: rootAbs,
    created,
    skipped,
    createdCount: created.length,
    skippedCount: skipped.length,
  };
}

function parsePreambleFields(preambleLines) {
  const fields = [];
  let inComment = false;
  for (const rawLine of Array.isArray(preambleLines) ? preambleLines : []) {
    let line = String(rawLine ?? '');
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes('-->')) inComment = true;
      continue;
    }
    line = line.trim();
    if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;
    line = line.replace(/^[-*+]\s+/, '').trim();
    const boldMatch = line.match(/^\*\*([^*]+)\*\*\s*(?:[:：]\s*)?(.*)$/);
    if (boldMatch && boldMatch[2].trim()) {
      const cleanKey = boldMatch[1].trim().replace(/[:：]\s*$/, '').trim();
      line = `${cleanKey}: ${boldMatch[2].trim()}`;
    }
    const match = line.match(
      /^([A-Za-z][A-Za-z0-9 _-]*?|环境|门控|分支约束|风险等级|诊断|模板|环境模板)\s*[:：]\s*(.*?)\s*$/,
    );
    if (!match) continue;
    const key = canonicalMetadataFieldKey(match[1]);
    fields.push({
      key,
      rawKey: METADATA_FIELD_LABELS[key] || match[1].trim(),
      value: cleanupValue(match[2]),
    });
  }
  return fields;
}

function stripHtmlComments(text) {
  return String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
}

function isEnvDeclarationLine(line) {
  return /^\s*(?:[-*+]\s+)?(?:\*\*)?env(?:\*\*)?\s*[:：]\s*([A-Za-z_][A-Za-z0-9_]*)\b/i.test(line);
}

function getEnvDeclarationKey(line) {
  const match = String(line ?? '').match(
    /^\s*(?:[-*+]\s+)?(?:\*\*)?env(?:\*\*)?\s*[:：]\s*([A-Za-z_][A-Za-z0-9_]*)\b/i,
  );
  return match ? match[1] : null;
}

function parseTemplatePreambleSection(targetsLines) {
  const nonEnvLines = [];
  const envEntries = new Map();
  const envOrder = [];
  let activeKey = null;
  let inComment = false;
  for (const rawLine of Array.isArray(targetsLines) ? targetsLines : []) {
    const line = String(rawLine ?? '');
    const trimmed = line.trim();
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes('-->')) inComment = true;
      activeKey = null;
      continue;
    }
    if (!trimmed) {
      activeKey = null;
      continue;
    }
    if (isEnvDeclarationLine(line)) {
      const key = getEnvDeclarationKey(line);
      activeKey = key;
      if (!envEntries.has(key)) {
        envOrder.push(key);
        envEntries.set(key, line);
      } else {
        envEntries.set(key, line);
      }
      continue;
    }
    if (activeKey && /^\s+/.test(line) && !trimmed.startsWith('-')) {
      envEntries.set(activeKey, `${envEntries.get(activeKey)}\n${line}`);
      continue;
    }
    activeKey = null;
    if (trimmed.startsWith('#')) continue;
    nonEnvLines.push(line);
  }
  while (nonEnvLines.length > 0 && !nonEnvLines[nonEnvLines.length - 1].trim()) nonEnvLines.pop();
  return { nonEnvLines, envEntries, envOrder };
}

/**
 * Parse one deploy plan/template layer into metadata, sections, and env requirements.
 */
export function parseDeployTemplate(text, { sourceLabel = 'Deploy template' } = {}) {
  const parsed = splitMarkdownH2(String(text ?? '').replace(/^\uFEFF/, ''));
  const fields = parsePreambleFields(parsed.preamble);
  const sections = new Map();
  for (const def of DEPLOY_TEMPLATE_SECTIONS) {
    const matched = parsed.sections.find((section) =>
      def.pattern.test(section.heading.replace(/^##\s+/, '').trim()),
    );
    if (matched) {
      sections.set(def.key, {
        key: def.key,
        heading: matched.heading,
        lines: [...matched.lines],
      });
    }
  }
  return { sourceLabel, fields, sections };
}

/**
 * Merge layered deploy templates:
 * - metadata shallow merge (later non-empty fields override earlier)
 * - Env Requirements merged by key (later declaration overrides same key, others kept)
 * - Six standard H2 sections replaced as a whole when explicitly authored by a later layer
 */
export function mergeDeployPlanLayers(layers = []) {
  const metadata = new Map();
  const sectionState = new Map();
  const targetsState = {
    heading: '## 1. Targets & Preconditions',
    nonEnvLines: [],
    envEntries: new Map(),
    envOrder: [],
  };
  for (const rawLayer of Array.isArray(layers) ? layers : []) {
    if (rawLayer === null || rawLayer === undefined) continue;
    const parsed = rawLayer && typeof rawLayer === 'object' && rawLayer.fields
      ? rawLayer
      : parseDeployTemplate(String(rawLayer));
    for (const field of parsed.fields || []) {
      if (!field) continue;
      const key = canonicalMetadataFieldKey(field.key || field.rawKey);
      if (!key) continue;
      if (!String(field.value ?? '').trim()) continue;
      metadata.set(key, {
        rawKey: METADATA_FIELD_LABELS[key] || field.rawKey,
        value: field.value,
      });
    }
    for (const def of DEPLOY_TEMPLATE_SECTIONS) {
      const section = parsed.sections?.get ? parsed.sections.get(def.key) : null;
      if (!section) continue;
      if (def.key === 'targets') {
        targetsState.heading = section.heading || targetsState.heading;
        const parsedTargets = parseTemplatePreambleSection(section.lines);
        if (parsedTargets.nonEnvLines.length > 0) {
          targetsState.nonEnvLines = parsedTargets.nonEnvLines;
        }
        for (const key of parsedTargets.envOrder) {
          if (!targetsState.envEntries.has(key)) targetsState.envOrder.push(key);
          targetsState.envEntries.set(key, parsedTargets.envEntries.get(key));
        }
      } else {
        sectionState.set(def.key, {
          heading: section.heading || def.heading,
          lines: [...(section.lines || [])],
        });
      }
    }
  }
  const metadataEntries = [...metadata.entries()].map(([key, val]) => ({ key, ...val }));
  const sections = new Map();
  const targetsLines = [...targetsState.nonEnvLines];
  if (targetsLines.length > 0 && targetsState.envOrder.length > 0) targetsLines.push('');
  for (const key of targetsState.envOrder) targetsLines.push(targetsState.envEntries.get(key));
  sections.set('targets', { key: 'targets', heading: targetsState.heading, lines: targetsLines });
  for (const def of DEPLOY_TEMPLATE_SECTIONS) {
    if (def.key === 'targets') continue;
    if (sectionState.has(def.key)) sections.set(def.key, sectionState.get(def.key));
  }
  const lines = ['# Deploy Plan', ''];
  for (const field of metadataEntries) {
    lines.push(`- **${field.rawKey}**: ${field.value}`);
  }
  if (metadataEntries.length > 0) lines.push('');
  for (const def of DEPLOY_TEMPLATE_SECTIONS) {
    const section = sections.get(def.key);
    if (!section) continue;
    lines.push(`${section.heading || def.heading}`, ...(section.lines || []));
    if (lines[lines.length - 1] !== '') lines.push('');
  }
  return {
    text: `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`,
    metadata: Object.fromEntries(metadataEntries.map((field) => [field.key, field.value])),
    metadataFields: metadataEntries,
    sections,
  };
}

export function getPlanMetadataProfile(planText) {
  const parsed = splitMarkdownH2(String(planText ?? '').replace(/^\uFEFF/, ''));
  const fields = parsePreambleFields(parsed.preamble);
  const profileField = fields.find((field) =>
    ['profile', '环境模板', '模板'].includes(field.key),
  );
  return profileField && profileField.value ? profileField.value.trim() : null;
}

export function getPlanMetadataEnvironment(text) {
  const parsed = splitMarkdownH2(String(text ?? '').replace(/^\uFEFF/, ''));
  const fields = parsePreambleFields(parsed.preamble);
  const envField = fields.find((field) => ['environment', '环境'].includes(field.key));
  return envField && envField.value ? envField.value.trim() : null;
}

function resolveGitInfo(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  let commit = null;
  let branch = 'unknown';
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: resolvedCwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{4,64}$/i.test(out)) commit = out;
  } catch {
    commit = null;
  }
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: resolvedCwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out === 'HEAD') branch = 'detached';
    else if (out) branch = out;
    else branch = 'unknown';
  } catch {
    branch = 'unknown';
  }
  return {
    commit,
    shortCommit: commit ? commit.slice(0, 7) : 'unknown',
    branch,
  };
}

export function resolveDeployGitInfo(cwd) {
  return resolveGitInfo(cwd);
}

function formatReleaseStamp(now) {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function collectExistingReleaseIds(cwd) {
  const ids = new Set();
  const resolvedCwd = path.resolve(cwd || process.cwd());
  try {
    const runtimeReleases = path.resolve(
      resolvedCwd,
      ...DEFAULT_RUNTIME_RELEASES_DIR.split('/'),
    );
    if (fs.existsSync(runtimeReleases) && fs.statSync(runtimeReleases).isDirectory()) {
      for (const entry of fs.readdirSync(runtimeReleases, { withFileTypes: true })) {
        if (entry.isDirectory()) ids.add(entry.name);
        else if (/^latest-.+\.json$/i.test(entry.name)) {
          try {
            const parsed = JSON.parse(
              fs.readFileSync(path.join(runtimeReleases, entry.name), 'utf8').replace(/^\uFEFF/, ''),
            );
            if (parsed?.releaseId) ids.add(String(parsed.releaseId));
          } catch {
            // ignore corrupt pointer
          }
        }
      }
    }
  } catch {
    // ignore runtime scan failures
  }
  try {
    const ledgerPath = path.resolve(resolvedCwd, ...DEFAULT_DEPLOY_RELEASES_DIR.split('/'), 'ledger.jsonl');
    if (fs.existsSync(ledgerPath) && fs.statSync(ledgerPath).isFile()) {
      const raw = fs.readFileSync(ledgerPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const record = JSON.parse(trimmed);
          if (record?.releaseId) ids.add(String(record.releaseId));
        } catch {
          // ignore malformed historical line
        }
      }
    }
  } catch {
    // ignore ledger scan failures
  }
  try {
    const releasesDir = path.resolve(resolvedCwd, ...DEFAULT_DEPLOY_RELEASES_DIR.split('/'));
    if (fs.existsSync(releasesDir) && fs.statSync(releasesDir).isDirectory()) {
      for (const entry of fs.readdirSync(releasesDir)) {
        if (/\.md$/i.test(entry)) ids.add(entry.replace(/\.md$/i, ''));
      }
    }
  } catch {
    // ignore summary scan failures
  }
  return ids;
}

export function generateReleaseId({
  cwd = null,
  commit = null,
  now = new Date(),
  existingIds = null,
  existingReleaseIds = null,
} = {}) {
  const stamp = formatReleaseStamp(now);
  const shortRaw = commit ? String(commit).trim().slice(0, 7) : 'unknown';
  const shortCommit = shortRaw.replace(/[^A-Za-z0-9._-]/g, '') || 'unknown';
  const base = `${stamp}-${shortCommit}`;
  const used = new Set();
  if (Array.isArray(existingIds)) for (const id of existingIds) if (id) used.add(String(id));
  if (Array.isArray(existingReleaseIds)) for (const id of existingReleaseIds) if (id) used.add(String(id));
  if (existingIds instanceof Set) for (const id of existingIds) used.add(String(id));
  if (existingReleaseIds instanceof Set) for (const id of existingReleaseIds) used.add(String(id));
  if (cwd) {
    for (const id of collectExistingReleaseIds(cwd)) used.add(id);
  }
  if (!used.has(base)) return base;
  for (let seq = 2; seq < 10000; seq += 1) {
    const candidate = `${base}-${seq}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function assertSafeVariableValue(name, value) {
  const str = String(value ?? '');
  if (/[\x00-\x1f\x7f]/.test(str)) {
    return `${name} contains control characters and cannot be interpolated safely`;
  }
  return null;
}

export function renderDeployTemplateVariables(text, context = {}, { errors = [] } = {}) {
  const commitInfo = context.commit ? { commit: String(context.commit) } : null;
  const commitValue = commitInfo
    ? commitInfo.commit
    : context.gitCommit !== undefined
      ? String(context.gitCommit ?? 'unknown')
      : 'unknown';
  const branchValue =
    context.branch !== undefined && context.branch !== null && String(context.branch).trim()
      ? String(context.branch).trim()
      : 'unknown';
  const envValue =
    context.environment !== undefined && context.environment !== null && String(context.environment).trim()
      ? String(context.environment).trim()
      : context.profileName || context.envName || 'unspecified';
  let releaseIdValue =
    typeof context.releaseId === 'string' && context.releaseId.trim() ? context.releaseId.trim() : null;
  if (!releaseIdValue) {
    releaseIdValue = context.stateRunId && String(context.stateRunId).trim() ? String(context.stateRunId).trim() : null;
  }
  if (!releaseIdValue) {
    releaseIdValue = generateReleaseId({
      cwd: context.cwd || null,
      commit: commitValue && commitValue !== 'unknown' ? commitValue : null,
      now: context.now instanceof Date ? context.now : new Date(),
    });
  }
  const values = {
    ENV: envValue,
    COMMIT: commitValue || 'unknown',
    BRANCH: branchValue,
    RELEASE_ID: releaseIdValue,
  };
  const source = String(text ?? '');
  const used = new Set();
  const localErrors = [];
  for (const [name, value] of Object.entries(values)) {
    if (!source.includes(`{{${name}}}`) && !new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, 'i').test(source)) continue;
    const valueError = assertSafeVariableValue(name, value);
    if (valueError) localErrors.push(valueError);
    if (name === 'COMMIT' && (!value || value === 'unknown')) {
      localErrors.push('Template variable {{COMMIT}} cannot be resolved: git HEAD is unavailable');
    }
  }
  if (/[\x00-\x1f\x7f]/.test(releaseIdValue)) {
    localErrors.push('RELEASE_ID contains control characters and cannot be interpolated safely');
  }
  const output = source.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g, (match, rawName) => {
    const name = rawName.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(values, name)) {
      used.add(name);
      return values[name];
    }
    return match;
  });
  const unknown = [];
  for (const match of output.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
    const token = String(match[1] || '').trim();
    const rendered = String(match[0] || '');
    if (unknown.includes(token)) continue;
    // A token may be nested shell expression like `${{ ... }}`; still reject the inner marker.
    unknown.push(token);
    localErrors.push(`Deploy template contains unknown placeholder variable: ${rendered}`);
  }
  errors.push(...localErrors);
  return {
    text: output,
    errors: [...new Set(localErrors)],
    values,
    usedVariables: [...used],
  };
}

export function resolveDeployAssetsTemplateLayers({
  cwd,
  envName = null,
  profile = null,
  profileName = null,
  taskPlanText = null,
  deployPlanRel = null,
  errors = [],
} = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const deployDirAbs = getDeployDirAbs(resolvedCwd);
  const effectiveProfile = String(profile || profileName || '').trim() || null;
  const layers = [];
  const basePath = path.join(deployDirAbs, 'base.md');
  if (!fs.existsSync(basePath)) {
    errors.push(`Project deploy assets not initialized: missing ${DEFAULT_DEPLOY_DIR}/base.md (run \`super-orch release init\`)`);
    return { ok: false, layers, profile: effectiveProfile, errors };
  }
  try {
    layers.push(fs.readFileSync(basePath, 'utf8'));
  } catch (err) {
    errors.push(`Unable to read ${DEFAULT_DEPLOY_DIR}/base.md: ${err?.message || err}`);
    return { ok: false, layers, profile: effectiveProfile, errors };
  }
  if (effectiveProfile) {
    const profileCheck = validateDeployAssetRelPath(
      resolvedCwd,
      `${DEFAULT_DEPLOY_DIR}/profiles/${effectiveProfile}.md`,
    );
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(effectiveProfile) || !profileCheck.valid) {
      errors.push(`Invalid deploy profile name: ${effectiveProfile}`);
      return { ok: false, layers, profile: effectiveProfile, errors };
    }
    const profilePath = profileCheck.absPath;
    if (!fs.existsSync(profilePath)) {
      errors.push(
        `Deploy profile template not found: ${DEFAULT_DEPLOY_DIR}/profiles/${effectiveProfile}.md`,
      );
      return { ok: false, layers, profile: effectiveProfile, errors };
    }
    try {
      layers.push(fs.readFileSync(profilePath, 'utf8'));
    } catch (err) {
      errors.push(
        `Unable to read ${DEFAULT_DEPLOY_DIR}/profiles/${effectiveProfile}.md: ${err?.message || err}`,
      );
      return { ok: false, layers, profile: effectiveProfile, errors };
    }
  } else if (effectiveProfile === null && deployPlanRel) {
    // Caller requested custom task plan only; base/profile still resolved by caller.
  }
  if (typeof taskPlanText === 'string') {
    layers.push(taskPlanText);
  }
  return { ok: errors.length === 0, layers, profile: effectiveProfile, errors };
}

/**
 * Compose project-level base.md -> profiles/<profile>.md -> optional task-level deploy-plan text,
 * then render whitelisted built-in variables.
 */
export function composeDeployPlanFromAssets({
  cwd,
  envName = null,
  profile = null,
  taskPlanText = null,
  commit = null,
  branch = null,
  releaseId = null,
  stateRunId = null,
  branchConstraint = null,
  now = new Date(),
  errors = [],
} = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const layerInfo = resolveDeployAssetsTemplateLayers({
    cwd: resolvedCwd,
    envName,
    profile,
    taskPlanText,
    errors,
  });
  if (!layerInfo.ok) {
    return {
      ok: false,
      errors: layerInfo.errors,
      text: '',
      merged: null,
      context: null,
      profile: layerInfo.profile,
    };
  }
  let merged = mergeDeployPlanLayers(layerInfo.layers);
  const configuredBranchConstraint =
    typeof branchConstraint === 'string' &&
    branchConstraint.trim() &&
    !/^(?:none|n\/a|any|\*|无)$/i.test(branchConstraint.trim())
      ? branchConstraint.trim()
      : null;
  if (configuredBranchConstraint && /[\x00-\x1f\x7f]/.test(configuredBranchConstraint)) {
    errors.push('config.json branchConstraint contains control characters and cannot be used');
  } else if (configuredBranchConstraint) {
    const templateBranchConstraint = merged.metadata?.branchconstraint;
    const hasExplicitTemplateConstraint =
      typeof templateBranchConstraint === 'string' &&
      templateBranchConstraint.trim().length > 0 &&
      !/^(?:none|n\/a|any|\*|无)$/i.test(templateBranchConstraint.trim());
    if (!hasExplicitTemplateConstraint) {
      merged = mergeDeployPlanLayers([
        ...layerInfo.layers,
        `# Deploy Plan\n\n- **BranchConstraint**: ${configuredBranchConstraint}\n`,
      ]);
    }
  }
  const gitInfo = resolveGitInfo(resolvedCwd);
  const effectiveCommit = commit || gitInfo.commit;
  const effectiveBranch = branch || gitInfo.branch;
  const environmentField =
    merged.metadata?.environment ||
    merged.metadata?.['环境'] ||
    null;
  const environment =
    environmentField && String(environmentField).trim() && String(environmentField).trim().toLowerCase() !== 'unspecified'
      ? String(environmentField).trim()
      : layerInfo.profile || envName || 'unspecified';
  let stateRunIdValue = stateRunId;
  if (!stateRunIdValue) {
    try {
      const statePath = getRuntimePath(resolvedCwd, 'state.json');
      if (fs.existsSync(statePath)) {
        const parsedState = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
        if (parsedState?.runId) stateRunIdValue = String(parsedState.runId);
      }
    } catch {
      stateRunIdValue = null;
    }
  }
  const context = {
    cwd: resolvedCwd,
    envName: envName || layerInfo.profile || environment,
    profileName: layerInfo.profile,
    environment,
    commit: effectiveCommit,
    branch: effectiveBranch,
    releaseId: releaseId || null,
    stateRunId: stateRunIdValue || null,
    now,
  };
  const rendered = renderDeployTemplateVariables(merged.text, context, { errors });
  return {
    ok: rendered.errors.length === 0 && errors.length === 0,
    errors: [...new Set([...errors, ...rendered.errors])],
    text: rendered.text,
    merged,
    metadata: merged.metadata,
    values: rendered.values,
    usedVariables: rendered.usedVariables,
    context,
    profile: layerInfo.profile,
  };
}

export function describeDeployPrivatePath(cwd, rawPath) {
  const check = validateDeployAssetRelPath(cwd, rawPath, { allowPrivate: true });
  if (!check.valid) return check;
  if (DEPLOY_PRIVATE_PATH_RE.test(check.relPath)) {
    return {
      valid: false,
      reason: 'path points at local private deploy env/profile/json files',
      relPath: null,
      absPath: null,
    };
  }
  return check;
}

export { DEFAULT_DEPLOY_DIR, DEFAULT_DEPLOY_LOCAL_SUBDIR, DEFAULT_DEPLOY_RELEASES_DIR, DEFAULT_RUNTIME_RELEASES_DIR };
