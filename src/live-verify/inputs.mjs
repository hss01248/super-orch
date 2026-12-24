import fs from 'node:fs';
import path from 'node:path';
import { extractMarkdownSection } from '../verify.mjs';
import {
  isExcludedSecretValue,
  mergeRequiredHumanInputsWithAccounts,
} from '../live-assets.mjs';
import { LIVE_VERIFY_PLACEHOLDER_RE } from './constants.mjs';
import { getRuntimePath, getRuntimeRelPath } from '../paths.mjs';

export function normalizeManualTaskId(taskId) {
  return String(taskId || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

export function getManualAckKey(taskId) {
  const norm = normalizeManualTaskId(taskId);
  return norm ? `ACK_${norm}` : null;
}

export function parseInputFlags(rawFlags, label, errors) {
  let required = true;
  let secret = false;
  const tokens = String(rawFlags || '')
    .split(/[,，;；\s]+/)
    .map((t) => t.replace(/[`*]/g, '').trim().toLowerCase())
    .filter(Boolean);
  let sawRequired = false;
  let sawOptional = false;
  for (const token of tokens) {
    if (token === 'required') {
      sawRequired = true;
      required = true;
    } else if (token === 'optional') {
      sawOptional = true;
      required = false;
    } else if (token === 'secret') {
      secret = true;
    } else if (token === 'plain') {
      secret = false;
    } else {
      errors.push(`Invalid Required Human Inputs flag "${token}" for ${label}`);
    }
  }
  if (sawRequired && sawOptional) {
    errors.push(`Conflicting required/optional flags for ${label}`);
  }
  return { required, secret };
}

/**
 * Parse the machine-readable `## Required Human Inputs` section of live verification cases.
 * Returns only key/task metadata and descriptions (never input values).
 */
export function parseRequiredHumanInputs(text) {
  const source = String(text ?? '');
  const hasSection = /^\s*##\s+required\s+human\s+inputs\b/im.test(source);
  const section = hasSection
    ? extractMarkdownSection(source, /^required\s+human\s+inputs$/i)
    : source;
  const env = [];
  const manual = [];
  const errors = [];
  const duplicates = { env: [], manual: [] };
  const seenEnv = new Map();
  const seenManual = new Map();
  let current = null;
  let inFence = null;

  for (const rawLine of section.split(/\r?\n/)) {
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) inFence = { ch: marker[0], len: marker.length };
      else if (inFence.ch === marker[0] && marker.length >= inFence.len) inFence = null;
      continue;
    }
    if (inFence) continue;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (hasSection && current) current = null;
      continue;
    }
    if (trimmed.startsWith('<!--') || trimmed.startsWith('#')) continue;

    const envMatch = rawLine.match(/^\s*(?:[-*+]\s+)?(?:\*\*)?env(?:\*\*)?\s*[:：]\s*(.+)$/i);
    const manualMatch = rawLine.match(/^\s*(?:[-*+]\s+)?(?:\*\*)?manual(?:\*\*)?\s*[:：]\s*(.+)$/i);
    if (!envMatch && !manualMatch) {
      if (
        current &&
        /^\s+/.test(rawLine) &&
        !/^\s*(?:[-*+]\s+)?(?:\*\*)?(?:env|manual)(?:\*\*)?\s*[:：]/i.test(rawLine)
      ) {
        current.description = `${current.description ? `${current.description} ` : ''}${trimmed}`.trim();
      }
      continue;
    }

    const isEnv = Boolean(envMatch);
    const restRaw = (isEnv ? envMatch[1] : manualMatch[1]).trim();
    let rest = restRaw;
    let head = rest;
    let description = '';
    const dashMatch = head.match(/\s*(?:—|–|--|\s-\s)\s*(.*)$/);
    if (dashMatch) {
      description = dashMatch[1].trim();
      head = head.slice(0, dashMatch.index).trim();
    }
    const flagsMatch = head.match(/\(([^)]*)\)|（([^）]*)）/);
    const flagText = flagsMatch ? (flagsMatch[1] ?? flagsMatch[2] ?? '') : '';
    if (flagsMatch) {
      const idx = flagsMatch.index;
      head = `${head.slice(0, idx)} ${head.slice(idx + flagsMatch[0].length)}`.trim();
    }
    const identifier = (head.split(/\s+/)[0] || '').replace(/^[`*\s]+|[`*\s]+$/g, '').trim();
    if (isEnv) {
      const key = identifier;
      const flags = parseInputFlags(flagText, `env:${key || '(missing)'}`, errors);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        errors.push(`Invalid env key "${key}" (must match ^[A-Za-z_][A-Za-z0-9_]*$)`);
        current = null;
        continue;
      }
      const keyUpper = key.toUpperCase();
      if (seenEnv.has(keyUpper)) {
        duplicates.env.push(key);
        errors.push(`Duplicate env key: ${key}`);
      } else {
        seenEnv.set(keyUpper, key);
      }
      current = {
        kind: 'env',
        key,
        required: flags.required,
        secret: flags.secret,
        description,
      };
      env.push(current);
    } else {
      const id = identifier;
      const ackKey = getManualAckKey(id);
      const flags = parseInputFlags(flagText, `manual:${id || '(missing)'}`, errors);
      if (!id || !ackKey) {
        errors.push(`Invalid manual task id "${id}" (must contain ASCII letters or digits)`);
        current = null;
        continue;
      }
      const ackUpper = ackKey.toUpperCase();
      if (seenManual.has(ackUpper)) {
        duplicates.manual.push(id);
        errors.push(`Duplicate manual task id: ${id}`);
      } else {
        seenManual.set(ackUpper, id);
      }
      current = {
        kind: 'manual',
        id,
        taskId: id,
        ackKey,
        ackEntry: `${ackKey}=1`,
        required: flags.required,
        description,
      };
      manual.push(current);
    }
  }

  return {
    hasSection,
    env,
    manual,
    items: [...env, ...manual],
    errors,
    duplicates,
  };
}

export function getLiveInputsFilePath(cwd) {
  return getRuntimePath(path.resolve(cwd || process.cwd()), 'live-inputs.local.env');
}

/**
 * Create `<runtime>/live-inputs.local.env` once. Never overwrites or rewrites an existing file.
 */
export function generateLiveInputsTemplate(cwdOrInputs, maybeInputs = null, options = {}) {
  let cwd = null;
  let inputs = null;
  let filePath = options?.filePath || null;
  if (typeof cwdOrInputs === 'string') {
    const first = cwdOrInputs;
    let isDir = false;
    try {
      isDir = fs.existsSync(first) && fs.statSync(first).isDirectory();
    } catch {
      isDir = false;
    }
    if (filePath || isDir) {
      cwd = first;
      inputs = maybeInputs || {};
    } else if (/\.env$/i.test(first) || path.basename(first).includes('.env')) {
      filePath = first;
      inputs = maybeInputs || {};
    } else {
      cwd = first;
      inputs = maybeInputs || {};
    }
  } else if (cwdOrInputs && typeof cwdOrInputs === 'object') {
    if (
      'cwd' in cwdOrInputs ||
      'inputs' in cwdOrInputs ||
      'requiredHumanInputs' in cwdOrInputs ||
      'filePath' in cwdOrInputs
    ) {
      cwd = cwdOrInputs.cwd || null;
      inputs = cwdOrInputs.inputs || cwdOrInputs.requiredHumanInputs || {};
      filePath = cwdOrInputs.filePath || filePath;
    } else {
      inputs = cwdOrInputs;
      if (typeof maybeInputs === 'string') {
        if (/\.env$/i.test(maybeInputs)) filePath = maybeInputs;
        else cwd = maybeInputs;
      }
    }
  }
  if (!inputs || typeof inputs !== 'object') inputs = {};
  const resolvedCwd = cwd ? path.resolve(cwd) : null;
  const resolvedFile = filePath
    ? path.resolve(filePath)
    : getRuntimePath(resolvedCwd || process.cwd(), 'live-inputs.local.env');
  const relPath =
    resolvedCwd && !path.relative(resolvedCwd, resolvedFile).startsWith('..')
      ? path.relative(resolvedCwd, resolvedFile).replace(/\\/g, '/')
      : getRuntimeRelPath(resolvedCwd || process.cwd(), 'live-inputs.local.env');
  if (fs.existsSync(resolvedFile)) {
    return { created: false, skipped: true, exists: true, path: resolvedFile, relPath };
  }
  const envItems = Array.isArray(inputs.env)
    ? inputs.env
    : Array.isArray(inputs.envItems)
      ? inputs.envItems
      : [];
  const manualItems = Array.isArray(inputs.manual)
    ? inputs.manual
    : Array.isArray(inputs.manualItems)
      ? inputs.manualItems
      : [];
  const lines = [
    '# Super-Orch Live Verify local human inputs (PRIVATE — do not commit)',
    '# This file is local-only and lives under .super-orch/runtime/ (excluded from git).',
    '# OS environment variables take precedence over values in this file.',
    '# Fill required entries below; secret values are redacted from logs/summary/notifications.',
    '',
  ];
  for (const item of envItems) {
    const key = typeof item === 'string' ? item : String(item?.key || '').trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const required = typeof item === 'object' && item ? item.required !== false : true;
    const secret = typeof item === 'object' && item ? Boolean(item.secret) : false;
    const description = String(typeof item === 'object' && item ? item.description || '' : '')
      .replace(/\s+/g, ' ')
      .trim();
    lines.push(
      `# env: ${key} (${required ? 'required' : 'optional'}, ${secret ? 'secret' : 'plain'})${description ? ` — ${description}` : ''}`,
    );
    if (secret) lines.push('# secret: do not echo or share this value');
    lines.push(`${key}=`);
    lines.push('');
  }
  for (const item of manualItems) {
    const id = typeof item === 'string' ? item : String(item?.id || item?.taskId || '').trim();
    const ackKey = (typeof item === 'object' && item?.ackKey) || getManualAckKey(id);
    if (!id || !ackKey) continue;
    const required = typeof item === 'object' && item ? item.required !== false : true;
    const description = String(typeof item === 'object' && item ? item.description || '' : '')
      .replace(/\s+/g, ' ')
      .trim();
    lines.push(
      `# manual: ${id} (${required ? 'required' : 'optional'})${description ? ` — ${description}` : ''}`,
    );
    lines.push(`# After completing this manual task, set ${ackKey}=1 (1/true/yes/on).`);
    lines.push(`${ackKey}=`);
    lines.push('');
  }
  fs.mkdirSync(path.dirname(resolvedFile), { recursive: true });
  try {
    fs.writeFileSync(resolvedFile, `${lines.join('\n')}\n`, { encoding: 'utf8', flag: 'wx' });
    return { created: true, skipped: false, exists: true, path: resolvedFile, relPath };
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { created: false, skipped: true, exists: true, path: resolvedFile, relPath };
    }
    throw err;
  }
}

/**
 * Parse simple KEY=VALUE lines (# comments, export prefix, optional single/double quotes).
 * No shell variable expansion is performed.
 */
export function loadLiveInputsEnv(input = null) {
  let filePath = input ? String(input) : getLiveInputsFilePath(process.cwd());
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = getLiveInputsFilePath(filePath);
    } else if (!fs.existsSync(filePath) && !/\.env$/i.test(filePath)) {
      filePath = getLiveInputsFilePath(filePath);
    }
  } catch {
    // treat as file path below
  }
  if (!fs.existsSync(filePath)) return {};
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return {};
  }
  const env = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/^export\s+/i, '').trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

/**
 * Merge OS environment and local file env with strict OS precedence:
 * keep all processEnv keys; only undefined/empty-string OS values are filled from fileEnv.
 */
export function mergeLiveEnv(processEnv = {}, ...fileEnvs) {
  const layers = [];
  const addLayer = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) addLayer(entry);
    } else {
      layers.push(value);
    }
  };
  addLayer(processEnv);
  for (const env of fileEnvs) addLayer(env);
  const out = {};
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue;
      if (out[key] === undefined || out[key] === null || String(out[key]).trim() === '') {
        out[key] = value;
      }
    }
  }
  return out;
}

const REDACTED_PLACEHOLDER = '[REDACTED]';

export function isRedactableSecretValue(value) {
  const s = String(value ?? '');
  if (!s || s.trim().length < 4) return false;
  if (/^(?:1|true|false|yes|no|on|off)$/i.test(s.trim())) return false;
  return true;
}

/**
 * Deterministically replace secret values with `[REDACTED]` (longest values first).
 */
export function redactSecretValues(text, values = []) {
  const rawList =
    values && !Array.isArray(values) && typeof values === 'object' ? Object.values(values) : values;
  const secrets = [...new Set(
    (Array.isArray(rawList) ? rawList : []).map((v) => String(v ?? '')).filter(isRedactableSecretValue),
  )].sort((a, b) => b.length - a.length);
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (!secret || !out.includes(secret)) continue;
    out = out.split(secret).join(REDACTED_PLACEHOLDER);
  }
  return out;
}

export function isPlaceholderInputValue(value) {
  const v = String(value ?? '').trim().replace(/^["']|["']$/g, '');
  if (!v) return true;
  if (/^<[^>]*>$/.test(v)) return true;
  if (/^(?:todo|tbd|changeme|change_me|change-me|placeholder|replace_me|replace-me|example|sample)$/i.test(v)) return true;
  if (/\b(?:TODO|TBD|CHANGEME|CHANGE_ME|PLACEHOLDER)\b/i.test(v)) return true;
  if (/^x{3,}$/i.test(v)) return true;
  if (/^(?:xxx+|your[_-].*|your\s+.*)/i.test(v)) return true;
  return false;
}

export function isTruthyAck(value) {
  return /^(?:1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/**
 * Evaluate required human input readiness from a merged env.
 * Returned missing entries contain only key/task metadata and descriptions (never values).
 */
export function evaluateLiveInputReadiness(requiredOrOptions, envArg = null, extraOptions = {}) {
  const looksLikeInputs = (obj) =>
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    (Array.isArray(obj.env) || Array.isArray(obj.manual) || Array.isArray(obj.envItems) || Array.isArray(obj.manualItems)) &&
    !('requiredInputs' in obj) &&
    !('inputs' in obj) &&
    !('processEnv' in obj) &&
    !('fileEnv' in obj) &&
    !('mergedEnv' in obj);

  let requiredInputs = null;
  let mergedEnv = null;
  let missingAssetRootsRaw = [];
  let missingFixturesRaw = [];
  if (looksLikeInputs(requiredOrOptions)) {
    requiredInputs = requiredOrOptions;
    if (envArg && typeof envArg === 'object' && ('processEnv' in envArg || 'fileEnv' in envArg)) {
      mergedEnv = mergeLiveEnv(envArg.processEnv || {}, envArg.fileEnv || {});
    } else {
      mergedEnv = envArg && typeof envArg === 'object' ? envArg : {};
    }
    if (Array.isArray(requiredInputs.missingAssetRoots)) missingAssetRootsRaw.push(...requiredInputs.missingAssetRoots);
    if (Array.isArray(requiredInputs.missingFixtures)) missingFixturesRaw.push(...requiredInputs.missingFixtures);
    if (envArg && typeof envArg === 'object' && !Array.isArray(envArg)) {
      if (Array.isArray(envArg.missingAssetRoots)) missingAssetRootsRaw.push(...envArg.missingAssetRoots);
      if (Array.isArray(envArg.missingFixtures)) missingFixturesRaw.push(...envArg.missingFixtures);
    }
  } else if (requiredOrOptions && typeof requiredOrOptions === 'object' && !Array.isArray(requiredOrOptions)) {
    const options = requiredOrOptions;
    requiredInputs = options.requiredInputs || options.inputs || options.requiredHumanInputs || {};
    if (options.mergedEnv && typeof options.mergedEnv === 'object') mergedEnv = options.mergedEnv;
    else if ('env' in options && options.env && typeof options.env === 'object' && !Array.isArray(options.env)) mergedEnv = options.env;
    else if (options.processEnv || options.fileEnv) mergedEnv = mergeLiveEnv(options.processEnv || {}, options.fileEnv || {});
    else mergedEnv = {};
    if (Array.isArray(options.missingAssetRoots)) missingAssetRootsRaw.push(...options.missingAssetRoots);
    if (Array.isArray(options.missingFixtures)) missingFixturesRaw.push(...options.missingFixtures);
  } else {
    requiredInputs = requiredOrOptions || {};
    mergedEnv = envArg && typeof envArg === 'object' ? envArg : {};
    if (Array.isArray(requiredInputs.missingAssetRoots)) missingAssetRootsRaw.push(...requiredInputs.missingAssetRoots);
    if (Array.isArray(requiredInputs.missingFixtures)) missingFixturesRaw.push(...requiredInputs.missingFixtures);
  }
  if (extraOptions && typeof extraOptions === 'object') {
    if (Array.isArray(extraOptions.missingAssetRoots)) missingAssetRootsRaw.push(...extraOptions.missingAssetRoots);
    if (Array.isArray(extraOptions.missingFixtures)) missingFixturesRaw.push(...extraOptions.missingFixtures);
  }
  const normalizeMissingNames = (list) => {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const name =
        typeof item === 'string'
          ? item.trim()
          : String(item?.root ?? item?.name ?? item?.id ?? item?.fixtureId ?? item?.caseId ?? '').trim();
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  };
  const missingAssetRoots = normalizeMissingNames(missingAssetRootsRaw);
  const missingFixtures = normalizeMissingNames(missingFixturesRaw);

  const envItems = Array.isArray(requiredInputs.env)
    ? requiredInputs.env
    : Array.isArray(requiredInputs.envItems)
      ? requiredInputs.envItems
      : [];
  const manualItems = Array.isArray(requiredInputs.manual)
    ? requiredInputs.manual
    : Array.isArray(requiredInputs.manualItems)
      ? requiredInputs.manualItems
      : [];
  const errors = Array.isArray(requiredInputs.errors) ? [...requiredInputs.errors] : [];
  const missingEnv = [];
  const missingEnvKeys = [];
  const missingManual = [];
  const missingManualTasks = [];
  const missingManualAckKeys = [];
  const missingItems = [];

  for (const rawItem of envItems) {
    const item = typeof rawItem === 'string' ? { key: rawItem, required: true } : rawItem;
    if (!item || typeof item !== 'object') continue;
    const key = String(item.key || '').trim();
    if (!key) continue;
    const required = item.required !== false;
    if (!required) continue;
    const rawVal = mergedEnv ? mergedEnv[key] : undefined;
    const strVal = rawVal === undefined || rawVal === null ? '' : String(rawVal);
    const empty = !strVal.trim();
    const placeholder = !empty && isPlaceholderInputValue(strVal);
    if (empty || placeholder) {
      const reason = empty ? 'missing_or_empty' : 'placeholder';
      const entry = {
        kind: 'env',
        category: 'env',
        key,
        description: String(item.description || ''),
        secret: Boolean(item.secret),
        required: true,
        reason,
      };
      missingEnv.push(entry);
      missingEnvKeys.push(key);
      missingItems.push(entry);
    }
  }

  for (const rawItem of manualItems) {
    const item =
      typeof rawItem === 'string' ? { id: rawItem, taskId: rawItem, required: true } : rawItem;
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || item.taskId || '').trim();
    if (!id) continue;
    const required = item.required !== false;
    if (!required) continue;
    const ackKey = item.ackKey || getManualAckKey(id);
    if (!ackKey) continue;
    const val = mergedEnv ? mergedEnv[ackKey] : undefined;
    if (!isTruthyAck(val)) {
      const hasVal = val !== undefined && val !== null && String(val).trim() !== '';
      const entry = {
        kind: 'manual',
        category: 'manual',
        id,
        taskId: id,
        ackKey,
        description: String(item.description || ''),
        required: true,
        reason: hasVal ? 'ack_not_truthy' : 'ack_missing',
      };
      missingManual.push(entry);
      missingManualTasks.push(id);
      missingManualAckKeys.push(ackKey);
      missingItems.push(entry);
    }
  }

  const ready =
    errors.length === 0 &&
    missingEnvKeys.length === 0 &&
    missingManualTasks.length === 0 &&
    missingAssetRoots.length === 0 &&
    missingFixtures.length === 0;
  return {
    ready,
    ok: ready,
    missingEnvKeys,
    missingManualTasks,
    missingManualAckKeys,
    missingAssetRoots,
    missingFixtures,
    missingEnv,
    missingManual,
    missingItems,
    errors,
  };
}
