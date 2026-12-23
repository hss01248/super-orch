import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LIVE_TESTS_DIR,
  resolveMainWorktreeRoot,
  toPosixPath,
  validateLiveTestsDir,
} from './constants.mjs';
import {
  getRuntimePath,
  resolveDefaultLiveTestsDirRel,
} from '../paths.mjs';
import {
  mergeLiveEnvLayers,
  normalizeDataModeValue,
  parseCasesFromText,
  parseSuiteFrontmatter,
  readEnvFileSafe,
  readJsonFileSafe,
} from './parsing.mjs';

export function normalizeAccountEnvKeys(rawEnvKeys) {
  const out = [];
  const seen = new Set();
  const add = (key, { secret = false, required = true, description = '' } = {}) => {
    const cleaned = String(key || '').trim();
    if (!cleaned || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleaned)) return;
    const upper = cleaned.toUpperCase();
    if (seen.has(upper)) return;
    seen.add(upper);
    out.push({ key: cleaned, secret: Boolean(secret), required: required !== false, description });
  };
  if (Array.isArray(rawEnvKeys)) {
    for (const item of rawEnvKeys) {
      if (typeof item === 'string') add(item);
      else if (item && typeof item === 'object') {
        add(item.key ?? item.name ?? item.env ?? item.envKey, {
          secret: item.secret,
          required: item.required !== false,
          description: item.description || '',
        });
      }
    }
    return out;
  }
  if (rawEnvKeys && typeof rawEnvKeys === 'object') {
    if (
      typeof rawEnvKeys.key === 'string' &&
      Object.keys(rawEnvKeys).some((k) => ['secret', 'required', 'description'].includes(k))
    ) {
      add(rawEnvKeys.key, {
        secret: rawEnvKeys.secret,
        required: rawEnvKeys.required !== false,
        description: rawEnvKeys.description || '',
      });
      return out;
    }
    for (const [mapKey, val] of Object.entries(rawEnvKeys)) {
      if (typeof val === 'string') {
        // Mapping form `{ role: ENV_KEY }` or `{ ENV_KEY: "description" }`.
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(val.trim())) {
          add(val, { description: '' });
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(mapKey)) {
          add(mapKey, { description: '' });
        }
      } else if (typeof val === 'boolean') {
        add(mapKey, { secret: val });
      } else if (val && typeof val === 'object') {
        add(val.key ?? val.env ?? val.name ?? mapKey, {
          secret: val.secret,
          required: val.required !== false,
          description: val.description || '',
        });
      } else if (val === null || val === undefined) {
        add(mapKey);
      }
    }
    return out;
  }
  return out;
}

export function normalizeAccountRecord(raw, fallbackId = null) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.accountId ?? fallbackId ?? '').trim();
  if (!id) return null;
  const envKeys = normalizeAccountEnvKeys(raw.envKeys ?? raw.env_keys ?? raw.env ?? []);
  return {
    id,
    role: raw.role ? String(raw.role) : '',
    dataMode: normalizeDataModeValue(raw.dataMode ?? raw.data_mode) || 'readonly',
    surfaces: Array.isArray(raw.surfaces)
      ? raw.surfaces.map((s) => String(s).toLowerCase()).filter(Boolean)
      : raw.surfaces
        ? String(raw.surfaces).split(/[,，\s]+/).filter(Boolean)
        : [],
    envKeys,
    env_keys: envKeys,
    namespacePrefix: raw.namespacePrefix ?? raw.namespace_prefix ?? null,
    forbidden: Array.isArray(raw.forbidden) ? raw.forbidden.map(String) : [],
    raw,
  };
}

export function normalizeAccounts(rawAccounts) {
  const list = [];
  const add = (raw, key) => {
    const rec = normalizeAccountRecord(raw, key);
    if (!rec) return;
    if (!list.some((x) => x.id.toLowerCase() === rec.id.toLowerCase())) list.push(rec);
  };
  if (Array.isArray(rawAccounts)) {
    for (const item of rawAccounts) add(item);
  } else if (rawAccounts && typeof rawAccounts === 'object') {
    const source = Array.isArray(rawAccounts.accounts) ? rawAccounts.accounts : rawAccounts;
    if (Array.isArray(source)) {
      for (const item of source) add(item);
    } else {
      for (const [key, val] of Object.entries(source)) {
        if (key === 'version' || key === 'defaultAccount') continue;
        add(val, key);
      }
    }
  }
  const map = {};
  for (const acc of list) map[acc.id] = acc;
  return { list, map };
}

export function defaultManifest() {
  return {
    version: 1,
    roots: {
      reference: { type: 'repo', path: 'fixtures/reference', readonly: true },
      repo_gen: { type: 'repo', path: 'fixtures/generated', readonly: false },
      local_big: { type: 'local', path: 'local/fixtures', readonly: false },
    },
    fixtures: [],
  };
}

export function normalizeManifest(raw) {
  const base = defaultManifest();
  if (!raw || typeof raw !== 'object') return base;
  const manifest = { ...base, ...raw };
  manifest.version = Number.isFinite(Number(raw.version)) ? Number(raw.version) : base.version;
  const rawRoots = raw.roots && typeof raw.roots === 'object' && !Array.isArray(raw.roots) ? raw.roots : null;
  manifest.roots = rawRoots ? { ...base.roots, ...rawRoots } : { ...base.roots };
  manifest.fixtures = Array.isArray(raw.fixtures)
    ? raw.fixtures.filter((f) => f && typeof f === 'object').map((f) => ({ ...f }))
    : raw.fixtures && typeof raw.fixtures === 'object'
      ? Object.entries(raw.fixtures)
          .filter(([, f]) => f && typeof f === 'object')
          .map(([id, f]) => ({ id, ...f }))
      : [];
  return manifest;
}

export function listMdFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

export function inferTierFromSuitePath(relPath) {
  const p = toPosixPath(relPath).toLowerCase();
  if (p.endsWith('/smoke.md') || p === 'suites/smoke.md') return 'smoke';
  if (p.endsWith('/core-flows.md') || p === 'suites/core-flows.md') return 'core';
  if (/(^|\/)branches\//.test(p)) return 'branch';
  if (/(^|\/)regressions\//.test(p)) return 'regression';
  return null;
}

export function buildLiveAssetsContext(cwd, config = null) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? resolveDefaultLiveTestsDirRel(resolvedCwd));
  const liveTestsDir = dirCheck.valid ? dirCheck.relPath : resolveDefaultLiveTestsDirRel(resolvedCwd);
  const liveTestsDirAbs = path.resolve(resolvedCwd, liveTestsDir);
  const errors = [];
  const warnings = [];
  const exists = fs.existsSync(liveTestsDirAbs);

  const configJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'config.json'));
  if (configJson.error) errors.push(`Invalid ${liveTestsDir}/config.json: ${configJson.error}`);
  const liveConfig = configJson.data && typeof configJson.data === 'object' ? configJson.data : {};

  const accountsJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'accounts.json'));
  if (accountsJson.error) errors.push(`Invalid ${liveTestsDir}/accounts.json: ${accountsJson.error}`);
  const normalizedAccounts = normalizeAccounts(accountsJson.data || []);

  const manifestJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'fixtures', 'manifest.json'));
  if (manifestJson.error) errors.push(`Invalid ${liveTestsDir}/fixtures/manifest.json: ${manifestJson.error}`);
  const manifest = normalizeManifest(manifestJson.data || null);
  const manifestExists = manifestJson.exists;

  const suites = [];
  const suitesRoot = path.join(liveTestsDirAbs, 'suites');
  for (const absFile of listMdFilesRecursive(suitesRoot)) {
    const relPath = path.relative(resolvedCwd, absFile).replace(/\\/g, '/');
    let text = '';
    try {
      text = fs.readFileSync(absFile, 'utf8');
    } catch (err) {
      errors.push(`Unable to read suite ${relPath}: ${err?.message || err}`);
      continue;
    }
    const fm = parseSuiteFrontmatter(text);
    const tier = fm.tier || inferTierFromSuitePath(relPath) || 'branch';
    const mod = fm.module || '';
    const cases = parseCasesFromText(fm.body).map((c) => ({
      ...c,
      account: c.account || fm.default_account || null,
      dataMode: c.dataMode || fm.data_mode || null,
      tier: c.tier || tier,
      _source: `suite:${relPath}`,
      _suite: relPath,
      _suiteTier: tier,
    }));
    suites.push({
      relPath,
      absPath: absFile,
      tier,
      module: mod,
      surfaces: fm.surfaces || [],
      paths: fm.paths || [],
      tags: fm.tags || [],
      default_account: fm.default_account || null,
      defaultAccount: fm.default_account || null,
      data_mode: fm.data_mode || null,
      dataMode: fm.data_mode || null,
      requires_accounts: fm.requires_accounts || [],
      requiresAccounts: fm.requires_accounts || [],
      requires_fixtures: fm.requires_fixtures || [],
      requiresFixtures: fm.requires_fixtures || [],
      fields: fm.fields,
      hasFrontmatter: fm.hasFrontmatter,
      text,
      body: fm.body,
      cases,
      validCaseCount: cases.filter((c) => c.valid).length,
    });
  }

  return {
    cwd: resolvedCwd,
    liveTestsDir,
    liveTestsDirAbs,
    exists,
    config: liveConfig,
    liveConfig,
    manifest,
    manifestExists,
    accounts: normalizedAccounts.map,
    accountsById: normalizedAccounts.map,
    accountList: normalizedAccounts.list,
    suites,
    suitesByPath: Object.fromEntries(suites.map((s) => [s.relPath, s])),
    errors,
    warnings,
  };
}

/**
 * Load `.live-tests/` config/accounts/manifest and all suites (L0-L3) into a context.
 */
export function loadLiveAssetsContext(cwd, { config = null } = {}) {
  return buildLiveAssetsContext(cwd, config);
}

export function loadLayeredLiveInputSources(
  cwd,
  { config = null, processEnv = process.env, mainRepoRoot = null } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? resolveDefaultLiveTestsDirRel(resolvedCwd));
  const liveTestsDir = dirCheck.valid ? dirCheck.relPath : resolveDefaultLiveTestsDirRel(resolvedCwd);
  const mainRoot = path.resolve(resolvedCwd, mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd));
  const files = [];
  const addFile = (role, filePath) => {
    const abs = path.resolve(filePath);
    if (files.some((f) => f.absPath === abs)) return;
    const env = readEnvFileSafe(abs);
    files.push({
      role,
      relPath: path.relative(resolvedCwd, abs).replace(/\\/g, '/'),
      absPath: abs,
      exists: fs.existsSync(abs),
      env,
    });
  };
  addFile('ai-inputs', getRuntimePath(resolvedCwd, 'live-inputs.local.env'));
  addFile('worktree-profile', path.join(resolvedCwd, liveTestsDir, 'local', 'profiles.local.env'));
  addFile('main-profile', path.join(mainRoot, liveTestsDir, 'local', 'profiles.local.env'));
  const fileEnv = mergeLiveEnvLayers(...files.map((f) => f.env));
  const env = mergeLiveEnvLayers(processEnv || {}, fileEnv);
  return {
    env,
    fileEnv,
    files,
    liveTestsDir,
    mainRepoRoot: mainRoot,
  };
}

/**
 * Merge 4 levels of local inputs (non-empty wins):
 * OS env > .ai/live-inputs.local.env > current worktree profile env > main repo profile env.
 */
export function loadLayeredLiveInputsEnv(cwd, { config = null, processEnv = process.env, mainRepoRoot = null } = {}) {
  return loadLayeredLiveInputSources(cwd, { config, processEnv, mainRepoRoot }).env;
}

