import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LIVE_TESTS_DIR,
  LIVE_TIER_LABELS,
  LIVE_VERIFY_PLACEHOLDER_RE,
  normalizeRepoRelInput,
  resolveMainWorktreeRoot,
  toPosixPath,
  validateLiveTestsDir,
} from './constants.mjs';
import {
  matchGlobPath,
  normalizeDataModeValue,
  readEnvFileSafe,
  readJsonFileSafe,
} from './parsing.mjs';
import {
  buildLiveAssetsContext,
  normalizeManifest,
} from './context.mjs';

export function normalizeRootType(name, def) {
  if (def && typeof def === 'object' && def.type) return String(def.type).trim().toLowerCase();
  if (def && typeof def === 'object' && def.env) return 'external';
  if (def && typeof def === 'object' && typeof def.path === 'string' && path.isAbsolute(def.path)) return 'external';
  const lower = String(name || '').toLowerCase();
  if (lower === 'reference' || lower === 'repo_gen' || lower === 'generated') return 'repo';
  if (lower === 'local_big' || lower.includes('local')) return 'local';
  if (lower.includes('external')) return 'external';
  return 'repo';
}

export function envVarNameForRoot(name, def) {
  if (def && typeof def === 'object' && typeof def.env === 'string' && def.env.trim()) return def.env.trim();
  const upper = String(name || '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return `LIVE_ASSET_ROOT_${upper || 'ROOT'}`;
}

export function readPathMapFile(filePath) {
  const res = readJsonFileSafe(filePath);
  if (!res.exists || !res.data || typeof res.data !== 'object') return {};
  const source = res.data.roots && typeof res.data.roots === 'object' ? res.data.roots : res.data;
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    else if (value && typeof value === 'object' && typeof value.path === 'string' && value.path.trim()) {
      out[key] = value.path.trim();
    }
  }
  return out;
}

/**
 * Resolve manifest roots with the 4-level asset-root chain.
 * External roots are read-only unless manifest.json explicitly declares `readonly: false`.
 */
export function resolveLiveAssetRoots(
  cwd,
  { config = null, processEnv = process.env, layeredEnv = null, manifest = null, mainRepoRoot = null } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const assetsCtx = manifest ? null : buildLiveAssetsContext(resolvedCwd, config);
  const manifestObj = normalizeManifest(manifest || assetsCtx?.manifest || null);
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? DEFAULT_LIVE_TESTS_DIR);
  const liveTestsDir = dirCheck.valid ? dirCheck.relPath : DEFAULT_LIVE_TESTS_DIR;
  const liveTestsDirAbs = path.resolve(resolvedCwd, liveTestsDir);
  const mainRoot = path.resolve(resolvedCwd, mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd));
  const envObj = processEnv && typeof processEnv === 'object' ? processEnv : {};

  const flowJson = readJsonFileSafe(path.join(resolvedCwd, '.ai', 'flow.json'));
  const flowRoots =
    flowJson.data && typeof flowJson.data === 'object' && flowJson.data.liveAssetRoots && typeof flowJson.data.liveAssetRoots === 'object'
      ? flowJson.data.liveAssetRoots
      : {};
  const configRoots =
    config && config.liveAssetRoots && typeof config.liveAssetRoots === 'object' ? config.liveAssetRoots : {};
  const aiInputsEnv = readEnvFileSafe(path.join(resolvedCwd, '.ai', 'live-inputs.local.env'));
  const worktreePaths = readPathMapFile(path.join(resolvedCwd, liveTestsDir, 'local', 'paths.local.json'));
  const worktreeProfileEnv = readEnvFileSafe(path.join(resolvedCwd, liveTestsDir, 'local', 'profiles.local.env'));
  const mainPaths = readPathMapFile(path.join(mainRoot, liveTestsDir, 'local', 'paths.local.json'));
  const mainProfileEnv = readEnvFileSafe(path.join(mainRoot, liveTestsDir, 'local', 'profiles.local.env'));
  const layered = layeredEnv && typeof layeredEnv === 'object' ? layeredEnv : {};

  const roots = {};
  const missingAssetRoots = [];
  const errors = [];
  const configCliNames = Array.isArray(config?.liveAssetRootsCli)
    ? new Set(config.liveAssetRootsCli.map((n) => String(n)))
    : null;
  const rootDefs = manifestObj.roots && typeof manifestObj.roots === 'object' ? manifestObj.roots : {};
  for (const [name, rawDef] of Object.entries(rootDefs)) {
    const def = rawDef && typeof rawDef === 'object' ? rawDef : {};
    const type = normalizeRootType(name, def);
    const envName = envVarNameForRoot(name, def);
    if (type === 'external') {
      const flowVal = typeof flowRoots[name] === 'string' && flowRoots[name].trim() ? flowRoots[name].trim() : null;
      const configVal = typeof configRoots[name] === 'string' && configRoots[name].trim() ? configRoots[name].trim() : null;
      const isCliOverride = configCliNames
        ? configCliNames.has(name) && Boolean(configVal)
        : Boolean(configVal && configVal !== flowVal);
      const candidates = [
        isCliOverride ? { source: 'cli', value: configVal } : null,
        { source: 'env', value: envObj[envName] },
        flowVal ? { source: 'flow', value: flowVal } : null,
        configVal && !flowVal ? { source: 'flow', value: configVal } : null,
        { source: 'ai-inputs', value: aiInputsEnv[envName] },
        { source: 'worktree-paths', value: worktreePaths[name] },
        { source: 'worktree-profile', value: worktreeProfileEnv[envName] },
        { source: 'main-paths', value: mainPaths[name] },
        { source: 'main-profile', value: mainProfileEnv[envName] },
        { source: 'layered', value: layered[envName] },
      ].filter(Boolean);
      const chosen = candidates.find(
        (c) => c.value !== undefined && c.value !== null && String(c.value).trim() !== '' && !String(c.value).includes('\0'),
      );
      const readonly = def.readonly === false ? false : true;
      if (!chosen) {
        roots[name] = {
          name,
          type,
          env: envName,
          path: null,
          basePath: null,
          absPath: null,
          relPath: null,
          readonly,
          exists: false,
          missing: true,
          source: null,
          configured: null,
        };
        if (def.required !== false && def.optional !== true) missingAssetRoots.push(name);
        continue;
      }
      const configured = String(chosen.value).trim();
      const baseAbs = path.resolve(resolvedCwd, configured);
      let exists = false;
      try {
        exists = fs.existsSync(baseAbs) && fs.statSync(baseAbs).isDirectory();
      } catch {
        exists = false;
      }
      roots[name] = {
        name,
        type,
        env: envName,
        path: baseAbs,
        basePath: baseAbs,
        absPath: baseAbs,
        relPath: null,
        readonly,
        exists,
        missing: !exists,
        source: chosen.source,
        configured,
      };
      if (!exists && def.required !== false && def.optional !== true) missingAssetRoots.push(name);
    } else {
      const defaultPath =
        name === 'reference'
          ? 'fixtures/reference'
          : name === 'repo_gen' || name === 'generated'
            ? 'fixtures/generated'
            : name === 'local_big'
              ? 'local/fixtures'
              : type === 'local'
                ? 'local/fixtures'
                : 'fixtures/reference';
      const relRaw = def.path ? String(def.path) : defaultPath;
      const relNorm = toPosixPath(relRaw).trim().replace(/^\.\/+/, '');
      const unsafe =
        !relNorm ||
        relNorm.startsWith('/') ||
        /^[A-Za-z]:/.test(relNorm) ||
        relNorm.includes('\0') ||
        relNorm.split('/').includes('..');
      if (unsafe) {
        errors.push(`Invalid root path for "${name}" in fixtures/manifest.json`);
        roots[name] = {
          name,
          type,
          path: null,
          basePath: null,
          absPath: null,
          relPath: null,
          readonly: def.readonly !== false,
          exists: false,
          missing: true,
          source: 'manifest',
          configured: null,
        };
        missingAssetRoots.push(name);
        continue;
      }
      const baseAbs = path.resolve(liveTestsDirAbs, relNorm);
      const relToLive = path.relative(liveTestsDirAbs, baseAbs);
      if (relToLive.startsWith('..') || path.isAbsolute(relToLive)) {
        errors.push(`Root path for "${name}" escapes ${liveTestsDir}`);
        roots[name] = {
          name,
          type,
          path: null,
          basePath: null,
          absPath: null,
          relPath: null,
          readonly: def.readonly !== false,
          exists: false,
          missing: true,
          source: 'manifest',
          configured: null,
        };
        missingAssetRoots.push(name);
        continue;
      }
      const isReference = name === 'reference' || relNorm === 'fixtures/reference';
      // fixtures/reference is always AI read-only (golden samples); other roots follow the manifest.
      const readonly = isReference ? true : def.readonly !== undefined ? Boolean(def.readonly) : false;
      roots[name] = {
        name,
        type,
        path: baseAbs,
        basePath: baseAbs,
        absPath: baseAbs,
        relPath: relNorm,
        readonly,
        exists: fs.existsSync(baseAbs),
        missing: false,
        source: 'repo',
        configured: null,
      };
    }
  }

  const result = {
    ok: missingAssetRoots.length === 0 && errors.length === 0,
    roots,
    resolvedRoots: roots,
    missingAssetRoots: [...new Set(missingAssetRoots)],
    missing: [...new Set(missingAssetRoots)],
    errors,
    liveTestsDir,
    liveTestsDirAbs,
    mainRepoRoot: mainRoot,
  };
  for (const [name, entry] of Object.entries(roots)) {
    if (Object.prototype.hasOwnProperty.call(result, name)) continue;
    Object.defineProperty(result, name, { value: entry, enumerable: false, configurable: true });
  }
  return result;
}

export function extractRootMap(resolvedRoots) {
  if (!resolvedRoots || typeof resolvedRoots !== 'object') return {};
  if (resolvedRoots.roots && typeof resolvedRoots.roots === 'object') return resolvedRoots.roots;
  if (resolvedRoots.resolvedRoots && typeof resolvedRoots.resolvedRoots === 'object') return resolvedRoots.resolvedRoots;
  return resolvedRoots;
}

/**
 * Resolve and validate a fixture registration (relative path must stay within its root;
 * optional sha256 is verified; absolute path is returned for env injection).
 */
export function resolveFixtureReference(
  fixtureId,
  { manifest = null, resolvedRoots = null, cwd = null, assetsCtx = null } = {},
) {
  const id = String(fixtureId ?? '').trim();
  const manifestObj = normalizeManifest(manifest || assetsCtx?.manifest || null);
  if (!id) {
    return { ok: false, id, fixtureId: id, reason: 'fixture_id_empty', error: 'fixture_id_empty' };
  }
  const fixture = manifestObj.fixtures.find((f) => String(f.id) === id) ||
    manifestObj.fixtures.find((f) => String(f.id).toLowerCase() === id.toLowerCase());
  if (!fixture) {
    return { ok: false, id, fixtureId: id, reason: 'fixture_not_registered', error: 'fixture_not_registered' };
  }
  const rootName = String(fixture.root || 'repo_gen');
  let rootMap = extractRootMap(resolvedRoots);
  if (Object.keys(rootMap).length === 0 && cwd) {
    try {
      rootMap = extractRootMap(
        resolveLiveAssetRoots(cwd, {
          manifest: manifestObj,
          processEnv: process.env,
        }),
      );
    } catch {
      rootMap = {};
    }
  }
  let rootEntry = rootMap[rootName] || null;
  if (typeof rootEntry === 'string') {
    rootEntry = { name: rootName, basePath: rootEntry, path: rootEntry, readonly: true, type: 'unknown' };
  }
  if (!rootEntry || !(rootEntry.basePath || rootEntry.path || rootEntry.absPath)) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      reason: 'root_not_resolved',
      error: 'root_not_resolved',
    };
  }
  const rawBasePath = rootEntry.basePath || rootEntry.path || rootEntry.absPath;
  const basePath = path.isAbsolute(String(rawBasePath))
    ? path.resolve(String(rawBasePath))
    : path.resolve(cwd || process.cwd(), String(rawBasePath));
  const rawRel = toPosixPath(fixture.path ?? '');
  if (
    !rawRel ||
    rawRel.startsWith('/') ||
    /^[A-Za-z]:/.test(rawRel) ||
    rawRel.includes('\0') ||
    rawRel.split('/').includes('..')
  ) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      reason: 'fixture_path_invalid',
      error: 'fixture_path_invalid',
    };
  }
  const absPath = path.resolve(basePath, rawRel);
  const relInside = path.relative(basePath, absPath);
  if (!relInside || relInside.startsWith('..') || path.isAbsolute(relInside)) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      reason: 'fixture_path_escape',
      error: 'fixture_path_escape',
      path: rawRel,
    };
  }
  let exists = false;
  let isFile = false;
  try {
    if (fs.existsSync(absPath)) {
      exists = true;
      isFile = fs.statSync(absPath).isFile();
    }
  } catch {
    exists = false;
  }
  if (!exists || !isFile) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      rootType: rootEntry.type || null,
      path: rawRel,
      absPath,
      exists: false,
      readonly: Boolean(rootEntry.readonly),
      reason: 'fixture_missing_file',
      error: 'fixture_missing_file',
    };
  }
  let actualSha = null;
  try {
    actualSha = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    actualSha = null;
  }
  const expectedSha = fixture.sha256 ? String(fixture.sha256).trim().toLowerCase() : null;
  if (expectedSha && actualSha && expectedSha !== actualSha) {
    return {
      ok: false,
      id: String(fixture.id),
      fixtureId: String(fixture.id),
      root: rootName,
      rootType: rootEntry.type || null,
      path: rawRel,
      absPath,
      exists: true,
      readonly: Boolean(rootEntry.readonly),
      sha256: actualSha,
      expectedSha256: expectedSha,
      reason: 'fixture_sha256_mismatch',
      error: 'fixture_sha256_mismatch',
    };
  }
  return {
    ok: true,
    valid: true,
    id: String(fixture.id),
    fixtureId: String(fixture.id),
    root: rootName,
    rootType: rootEntry.type || null,
    type: rootEntry.type || null,
    path: rawRel,
    absPath,
    resolvedPath: absPath,
    exists: true,
    readonly: Boolean(rootEntry.readonly),
    sha256: actualSha,
    sha256Verified: Boolean(expectedSha && actualSha && expectedSha === actualSha),
    fixture,
  };
}

export function collectReferencedFixtureIds(cases = [], suites = []) {
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ids.push(id);
  };
  for (const c of Array.isArray(cases) ? cases : []) {
    for (const id of Array.isArray(c?.fixtures) ? c.fixtures : []) add(id);
  }
  for (const suite of Array.isArray(suites) ? suites : []) {
    for (const id of Array.isArray(suite?.requires_fixtures) ? suite.requires_fixtures : []) add(id);
    for (const c of Array.isArray(suite?.cases) ? suite.cases : []) {
      for (const id of Array.isArray(c?.fixtures) ? c.fixtures : []) add(id);
    }
  }
  return ids;
}

export function resolveLiveFixtures(
  cwd,
  {
    config = null,
    assetsCtx = null,
    manifest = null,
    resolvedRoots = null,
    processEnv = process.env,
    mainRepoRoot = null,
    referencedFixtureIds = [],
    includeManifestRequired = true,
  } = {},
) {
  const ctx = assetsCtx || buildLiveAssetsContext(cwd, config);
  const rootsResolved =
    resolvedRoots ||
    resolveLiveAssetRoots(cwd, {
      config,
      processEnv,
      manifest: manifest || ctx.manifest,
      mainRepoRoot,
    });
  const manifestObj = normalizeManifest(manifest || ctx.manifest || null);
  const rootMap = extractRootMap(rootsResolved);
  const requiredRoots = new Set();
  const isOptionalRootDef = (name) => {
    const def = manifestObj.roots && typeof manifestObj.roots === 'object' ? manifestObj.roots[name] : null;
    return Boolean(def && typeof def === 'object' && (def.required === false || def.optional === true));
  };
  for (const [name, root] of Object.entries(rootMap)) {
    if (!(root?.missing && root?.type === 'external')) continue;
    if (isOptionalRootDef(name)) continue;
    requiredRoots.add(name);
  }
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ids.push(id);
  };
  for (const id of referencedFixtureIds || []) add(id);
  if (includeManifestRequired) {
    for (const f of manifestObj.fixtures) {
      if (f.required !== false) add(f.id);
    }
  }
  const fixtureIdsSet = new Set(manifestObj.fixtures.map((f) => String(f.id).toLowerCase()));
  const invalidFixtureRefs = [];
  const missingFixtures = [];
  const fixtureErrors = [];
  const resolvedFixtures = {};
  const missingAssetRoots = new Set(rootsResolved?.missingAssetRoots || []);
  for (const id of ids) {
    if (!fixtureIdsSet.has(id.toLowerCase())) {
      invalidFixtureRefs.push(id);
      missingFixtures.push(id);
      fixtureErrors.push({ id, reason: 'fixture_not_registered' });
      continue;
    }
    const res = resolveFixtureReference(id, {
      manifest: manifestObj,
      resolvedRoots: rootMap,
      cwd,
    });
    resolvedFixtures[id] = res;
    if (!res.ok) {
      missingFixtures.push(id);
      fixtureErrors.push({ id, reason: res.reason || res.error || 'fixture_error', root: res.root || null });
      if (res.root) {
        const rootEntry = rootMap[res.root];
        if (
          res.reason === 'root_not_resolved' ||
          rootEntry?.missing ||
          (rootEntry?.type === 'external' && rootEntry?.exists === false)
        ) {
          requiredRoots.add(res.root);
        }
      }
    } else if (res.root) {
      const rootEntry = rootMap[res.root];
      if (rootEntry?.type === 'external') requiredRoots.add(res.root);
    }
  }
  if (includeManifestRequired) {
    for (const f of manifestObj.fixtures) {
      const rootEntry = rootMap[f.root];
      if (rootEntry?.type === 'external' && f.required !== false) requiredRoots.add(f.root);
    }
  }
  for (const name of requiredRoots) {
    const rootEntry = rootMap[name];
    if (!rootEntry || rootEntry.missing || !rootEntry.exists) missingAssetRoots.add(name);
  }
  return {
    resolvedRoots: rootsResolved,
    resolvedFixtures,
    invalidFixtureRefs,
    missingFixtures: [...new Set(missingFixtures)],
    missingAssetRoots: [...missingAssetRoots],
    fixtureErrors,
    referencedFixtureIds: ids,
  };
}

export function buildLiveStageAssetEnv(arg1 = {}, arg2 = {}) {
  const opts = typeof arg1 === 'string' ? { ...arg2, cwd: arg1 } : arg1 && typeof arg1 === 'object' ? arg1 : {};
  const { resolvedRoots = null, roots = null, manifest = null, assetsCtx = null, cwd = null, fixtureIds = null } = opts;
  let rootMap = extractRootMap(resolvedRoots || roots || {});
  if (Object.keys(rootMap).length === 0 && cwd && (manifest || assetsCtx)) {
    try {
      rootMap = extractRootMap(
        resolveLiveAssetRoots(cwd, {
          manifest: manifest || assetsCtx?.manifest || null,
          processEnv: process.env,
        }),
      );
    } catch {
      rootMap = {};
    }
  }
  const manifestObj = normalizeManifest(manifest || assetsCtx?.manifest || null);
  const env = {};
  for (const [name, root] of Object.entries(rootMap)) {
    if (!root) continue;
    const abs = root.absPath || root.basePath || root.path;
    if (!abs) continue;
    const upper = String(name)
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase();
    if (upper) env[`LIVE_ASSET_ROOT_${upper}`] = abs;
    if (root.env) env[root.env] = abs;
  }
  const ids = Array.isArray(fixtureIds) && fixtureIds.length > 0
    ? fixtureIds
    : manifestObj.fixtures.map((f) => f.id);
  for (const id of ids) {
    const res = resolveFixtureReference(id, {
      manifest: manifestObj,
      resolvedRoots: rootMap,
      cwd,
    });
    if (!res.ok) continue;
    const upper = String(id)
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase();
    if (upper) env[`LIVE_FIXTURE_${upper}`] = res.absPath;
  }
  return env;
}

export function extractScopePaths(scopeText) {
  const tokens = new Set();
  const source = String(scopeText ?? '');
  for (const match of source.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1].trim();
    if (token) tokens.add(token);
  }
  for (const rawLine of source.split(/\r?\n/)) {
    for (const match of rawLine.matchAll(
      /(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.@-]+|\b[A-Za-z0-9_-]+\.(?:java|kt|kts|gradle|xml|md|tsx?|jsx?|vue|mjs|cjs|json|ya?ml|toml|css|scss|html)\b/g,
    )) {
      const token = match[0].trim();
      if (token) tokens.add(token);
    }
  }
  const out = [];
  for (const raw of tokens) {
    let token = toPosixPath(raw).replace(/^\.\/+/, '').trim();
    if (!token || /^https?:/i.test(token) || token.includes(' ')) continue;
    token = token.replace(/:\d+(?:-\d+)?$/, '');
    if (!token) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

export function parseExemptionItem(line) {
  let cleaned = String(line || '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .trim();
  if (!cleaned) return null;
  if (/^(?:none|n\/a|skip|无)(?:\s|[.!。]|$)/i.test(cleaned)) return null;
  const prefixed = cleaned.match(/^(?:suite|surface)\s*[:：]\s*([^\s:：—–-]+)\s*(?:[:：—–]|\s+-\s+)\s*(.*)$/i);
  let key = '';
  let reason = '';
  if (prefixed) {
    key = prefixed[1].trim();
    reason = prefixed[2].trim();
  } else {
    const sep = cleaned.match(/^(.*?)(?:\s*[:：]\s*|\s*—\s*|\s*–\s*|\s+-\s+)(.*)$/);
    if (sep) {
      key = sep[1].trim().split(/\s+/)[0] || '';
      reason = sep[2].trim();
    } else {
      key = cleaned.split(/\s+/)[0] || '';
      reason = '';
    }
  }
  key = toPosixPath(key).replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase();
  const placeholder =
    !reason ||
    LIVE_VERIFY_PLACEHOLDER_RE.test(reason) ||
    /^(?:todo|tbd|changeme|placeholder|n\/a|none|待补充|待定)[.!。]?$/i.test(reason);
  return { surface: key, key, reason, valid: Boolean(key && reason && !placeholder) };
}

export function parseSuiteExemptionsField(text) {
  const items = [];
  const invalid = [];
  const raw = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    const item = parseExemptionItem(rawLine);
    if (!item) continue;
    if (!item.valid) {
      invalid.push(item);
      continue;
    }
    if (!items.some((x) => x.surface === item.surface)) items.push(item);
  }
  return { items, invalid };
}

export function normalizeSuiteExemptions(suiteExemptions) {
  const items = [];
  const invalid = [];
  const add = (raw) => {
    if (!raw) return;
    if (typeof raw === 'string') {
      for (const line of raw.split(/\r?\n/)) {
        const item = parseExemptionItem(line);
        if (!item) continue;
        if (!item.valid) invalid.push(item);
        else if (!items.some((x) => x.surface === item.surface)) items.push(item);
      }
      return;
    }
    if (Array.isArray(raw)) {
      for (const entry of raw) add(entry);
      return;
    }
    if (typeof raw === 'object') {
      const key = toPosixPath(raw.surface ?? raw.suite ?? raw.target ?? raw.key ?? '').replace(/^\.\/+/, '').toLowerCase();
      const reason = String(raw.reason ?? '').trim();
      const placeholder =
        !reason ||
        LIVE_VERIFY_PLACEHOLDER_RE.test(reason) ||
        /^(?:todo|tbd|changeme|placeholder|n\/a|none|待补充|待定)[.!。]?$/i.test(reason);
      const valid = Boolean(key && reason && !placeholder && raw.valid !== false);
      const item = { ...raw, surface: key, key, reason, valid };
      if (valid) {
        if (!items.some((x) => x.surface === item.surface)) items.push(item);
      } else {
        invalid.push(item);
      }
    }
  };
  add(suiteExemptions);
  return { items, invalid };
}

export function suiteExemptedBy(suite, exemptions) {
  const rel = String(suite.relPath || '').toLowerCase();
  const basename = path.posix.basename(rel);
  const basenameNoExt = basename.replace(/\.md$/i, '');
  const mod = String(suite.module || '').toLowerCase();
  const tier = String(suite.tier || '').toLowerCase();
  const tierLabel = LIVE_TIER_LABELS[tier]?.toLowerCase();
  for (const ex of exemptions) {
    if (!ex || ex.valid === false) continue;
    const key = String(ex.surface ?? ex.key ?? ex.suite ?? ex.target ?? '')
      .replace(/`/g, '')
      .replace(/^\.\/+/, '')
      .replace(/\\/g, '/')
      .toLowerCase()
      .replace(/\/+$/, '');
    if (!key) continue;
    const stripped = key.replace(/^suite\s*[:：]\s*/, '');
    if (
      stripped === rel ||
      stripped === basename ||
      stripped === basenameNoExt ||
      (mod && (stripped === mod || stripped === `${tier}:${mod}` || stripped === `${tier}/${mod}`)) ||
      (tierLabel && stripped === tierLabel) ||
      rel.endsWith(`/${stripped}`) ||
      rel.endsWith(`/${stripped}.md`)
    ) {
      return true;
    }
  }
  return false;
}

export function scopeMatchesSuitePaths(scopePaths, suitePaths) {
  const paths = Array.isArray(suitePaths) ? suitePaths.filter(Boolean) : [];
  if (paths.length === 0) return [];
  const matched = [];
  for (const sp of scopePaths) {
    const candidates = [sp];
    if (sp.endsWith('/')) candidates.push(`${sp}__probe__`);
    else if (!path.posix.extname(sp) && !/[.*?]/.test(sp)) candidates.push(`${sp}/__probe__`, `${sp}/index`);
    for (const pattern of paths) {
      const hit = candidates.some((cand) => matchGlobPath(cand, pattern));
      if (hit && !matched.includes(pattern)) matched.push(pattern);
    }
  }
  return matched;
}

export function selectLiveSuitesForScope(
  assetsCtx,
  { scopeText = '', affectedSurfaces = [], selectedSuites = [], baseSuites = [], suiteExemptions = [] } = {},
) {
  const ctx = assetsCtx || {};
  const suites = Array.isArray(ctx.suites) ? ctx.suites : [];
  const scopePaths = extractScopePaths(scopeText);
  const affected = (Array.isArray(affectedSurfaces) ? affectedSurfaces : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  const normalizeSelectionList = (rawList, out) => {
    const add = (raw) => {
      if (raw && typeof raw === 'object') {
        const p = normalizeRepoRelInput(raw.relPath ?? raw.path ?? '');
        if (p && !out.includes(p)) out.push(p);
      } else {
        const p = normalizeRepoRelInput(raw);
        if (p && !out.includes(p)) out.push(p);
      }
    };
    for (const entry of Array.isArray(rawList) ? rawList : rawList ? [rawList] : []) add(entry);
    return out;
  };
  const normalizedSelected = normalizeSelectionList(selectedSuites, []);
  // Legacy `Base Suite` paths that point at `.live-tests/suites/...` count as explicit suite selection.
  const normalizedBaseSuites = normalizeSelectionList(baseSuites, []);
  const exParsed = normalizeSuiteExemptions(suiteExemptions);
  const exemptions = exParsed.items;
  const invalidSuiteExemptions = exParsed.invalid;

  const suiteBasenameCounts = new Map();
  for (const suite of suites) {
    const base = path.posix.basename(String(suite.relPath || '').toLowerCase());
    suiteBasenameCounts.set(base, (suiteBasenameCounts.get(base) || 0) + 1);
  }
  const matchesSelected = (suite, sel, allowBasename) => {
    const rel = String(suite.relPath || '').toLowerCase();
    const s = String(sel || '').toLowerCase();
    if (!rel || !s) return false;
    if (rel === s) return true;
    if (s.includes('/')) return rel.endsWith(`/${s}`);
    const base = path.posix.basename(rel);
    if (base !== s) return false;
    if (!allowBasename && !rel.endsWith(`/${s}`)) return false;
    return suiteBasenameCounts.get(base) === 1;
  };
  const selectedSuiteObjects = [];
  for (const sel of normalizedSelected) {
    const hit = suites.find((s) => matchesSelected(s, sel, true));
    if (hit && !selectedSuiteObjects.some((x) => x.relPath === hit.relPath)) selectedSuiteObjects.push(hit);
  }
  for (const sel of normalizedBaseSuites) {
    const hit = suites.find((s) => matchesSelected(s, sel, false));
    if (hit && !selectedSuiteObjects.some((x) => x.relPath === hit.relPath)) selectedSuiteObjects.push(hit);
  }
  const isSelected = (suite) => {
    if (normalizedSelected.some((sel) => matchesSelected(suite, sel, true))) return true;
    return normalizedBaseSuites.some((sel) => matchesSelected(suite, sel, false));
  };

  const recommendedSuites = [];
  const requiredSuites = [];
  const matchedSuites = [];
  const addRec = (suite, reason) => {
    if (recommendedSuites.some((x) => x.path === suite.relPath)) return;
    recommendedSuites.push({
      path: suite.relPath,
      tier: suite.tier,
      label: LIVE_TIER_LABELS[suite.tier] || suite.tier,
      module: suite.module || '',
      reason,
    });
  };
  const addReq = (suite, reason) => {
    if (requiredSuites.some((x) => x.path === suite.relPath)) return;
    requiredSuites.push({
      path: suite.relPath,
      tier: suite.tier,
      label: LIVE_TIER_LABELS[suite.tier] || suite.tier,
      module: suite.module || '',
      reason,
    });
  };

  for (const suite of suites) {
    const matchedPathPatterns = scopeMatchesSuitePaths(scopePaths, suite.paths);
    const tier = suite.tier;
    if (tier === 'smoke') {
      addRec(suite, 'L0 smoke baseline');
      continue;
    }
    if (tier === 'branch' || tier === 'regression') {
      if (matchedPathPatterns.length > 0) {
        matchedSuites.push({ path: suite.relPath, tier, matchedPaths: matchedPathPatterns });
        addRec(suite, `paths matched: ${matchedPathPatterns.join(', ')}`);
        addReq(suite, `paths matched: ${matchedPathPatterns.join(', ')}`);
      }
      continue;
    }
    if (tier === 'core') {
      const crossSurface = affected.length > 1;
      if (matchedPathPatterns.length > 0 || crossSurface) {
        const reason = matchedPathPatterns.length > 0
          ? `core paths matched: ${matchedPathPatterns.join(', ')}`
          : `cross-surface change (${affected.join(', ')})`;
        if (matchedPathPatterns.length > 0) {
          matchedSuites.push({ path: suite.relPath, tier, matchedPaths: matchedPathPatterns });
        }
        addRec(suite, reason);
        addReq(suite, reason);
      }
    }
  }

  const missingSelectedSuites = [];
  for (const req of requiredSuites) {
    const suite = suites.find((s) => s.relPath === req.path);
    if (!suite) continue;
    if (isSelected(suite)) continue;
    if (suiteExemptedBy(suite, exemptions)) continue;
    missingSelectedSuites.push(req.path);
  }
  const recommendedNotSelected = recommendedSuites
    .filter((r) => !r.path || r.tier !== 'smoke')
    .map((r) => r.path)
    .filter((p) => {
      if (!p) return false;
      const suite = suites.find((s) => s.relPath === p);
      return !(suite && isSelected(suite));
    });
  const ok = missingSelectedSuites.length === 0 && invalidSuiteExemptions.length === 0;
  return {
    ok,
    scopePaths,
    affectedSurfaces: affected,
    selectedSuites: normalizedSelected,
    baseSuites: normalizedBaseSuites,
    selectedSuiteObjects,
    recommendedSuites,
    recommendedSuitePaths: recommendedSuites.map((s) => s.path),
    requiredSuites,
    requiredSuitePaths: requiredSuites.map((s) => s.path),
    matchedSuites,
    missingSelectedSuites,
    missingRequiredSuites: missingSelectedSuites,
    recommendedNotSelected,
    suiteExemptions: exemptions,
    invalidSuiteExemptions,
    suitesByTier: {
      smoke: suites.filter((s) => s.tier === 'smoke').map((s) => s.relPath),
      core: suites.filter((s) => s.tier === 'core').map((s) => s.relPath),
      branch: suites.filter((s) => s.tier === 'branch').map((s) => s.relPath),
      regression: suites.filter((s) => s.tier === 'regression').map((s) => s.relPath),
    },
  };
}

export function findAccount(accounts, accountId) {
  if (!accountId) return null;
  const map = accounts && typeof accounts === 'object' && accounts.map ? accounts.map : accounts;
  if (Array.isArray(map)) {
    return (
      map.find((a) => String(a.id) === String(accountId)) ||
      map.find((a) => String(a.id).toLowerCase() === String(accountId).toLowerCase()) ||
      null
    );
  }
  if (map && typeof map === 'object') {
    if (map[accountId]) return map[accountId];
    const lower = String(accountId).toLowerCase();
    for (const [key, val] of Object.entries(map)) {
      if (key.toLowerCase() === lower || String(val?.id || '').toLowerCase() === lower) return val;
    }
  }
  return null;
}

export function validateAccountDataModes(cases = [], accounts = []) {
  const violations = [];
  const unknownAccounts = [];
  const accountSource = accounts && typeof accounts === 'object' && accounts.map ? accounts.map : accounts;
  const accountsEmpty = Array.isArray(accountSource)
    ? accountSource.length === 0
    : !accountSource ||
      typeof accountSource !== 'object' ||
      Object.keys(accountSource).filter((k) => k !== 'version' && k !== 'defaultAccount').length === 0;
  for (const c of Array.isArray(cases) ? cases : []) {
    if (!c) continue;
    const accountId = c.account || c.default_account || c._defaultAccount || null;
    if (!accountId) continue;
    const account = findAccount(accounts, accountId);
    if (!account) {
      if (!accountsEmpty) {
        unknownAccounts.push({ caseId: c.id || null, accountId: String(accountId) });
      }
      continue;
    }
    const accountMode = normalizeDataModeValue(account.dataMode ?? account.data_mode) || 'readonly';
    const caseMode = normalizeDataModeValue(c.dataMode ?? c.data_mode);
    if (accountMode === 'readonly' && (caseMode === 'isolated-write' || caseMode === 'destructive')) {
      violations.push({
        type: 'data_mode_violation',
        caseId: c.id || null,
        accountId: account.id || accountId,
        accountDataMode: accountMode,
        dataMode: caseMode,
        message: `Case ${c.id || '(unknown)'} requests DataMode ${caseMode} but account ${account.id || accountId} is readonly`,
      });
    }
  }
  Object.defineProperty(violations, 'ok', { value: violations.length === 0, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'valid', { value: violations.length === 0, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'violations', { value: violations, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'unknownAccounts', { value: unknownAccounts, enumerable: false, configurable: true });
  return violations;
}

export function collectIsolatedWriteMissingTeardown(cases = []) {
  const out = [];
  for (const c of Array.isArray(cases) ? cases : []) {
    if (!c) continue;
    const mode = normalizeDataModeValue(c.dataMode ?? c.data_mode);
    if (mode !== 'isolated-write') continue;
    const rawTd = String(c.teardown ?? '').trim();
    const missing = !rawTd || /^(?:none|n\/a|na|skip|无|tbd|todo|待补充|待定)[.!。]?$/i.test(rawTd);
    if (missing) {
      out.push({ caseId: c.id || null, accountId: c.account || null, dataMode: mode });
    }
  }
  return out;
}

export function collectReferencedAccountIds({ cases = [], suites = [] } = {}) {
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    const lower = id.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    ids.push(id);
  };
  for (const c of Array.isArray(cases) ? cases : []) {
    if (c?.account) add(c.account);
  }
  for (const suite of Array.isArray(suites) ? suites : []) {
    if (!suite) continue;
    if (suite.default_account) add(suite.default_account);
    for (const id of Array.isArray(suite.requires_accounts) ? suite.requires_accounts : []) add(id);
    for (const c of Array.isArray(suite.cases) ? suite.cases : []) {
      if (c?.account) add(c.account);
    }
  }
  return ids;
}

export function collectAccountEnvInputs(accounts = [], accountIds = []) {
  const out = [];
  const seen = new Set();
  const add = (item, accountId, accountRole) => {
    const key = String(item?.key || '').trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return;
    const upper = key.toUpperCase();
    if (seen.has(upper)) return;
    seen.add(upper);
    out.push({
      kind: 'env',
      key,
      required: item.required !== false,
      secret: Boolean(item.secret),
      description: `account ${accountId}${accountRole ? ` (${accountRole})` : ''} required env`,
      source: `account:${accountId}`,
    });
  };
  for (const id of Array.isArray(accountIds) ? accountIds : []) {
    const acc = findAccount(accounts, id);
    if (!acc) continue;
    const envKeys = Array.isArray(acc.envKeys) ? acc.envKeys : [];
    for (const item of envKeys) add(item, acc.id || id, acc.role || '');
  }
  return out;
}

export function mergeRequiredHumanInputsWithAccounts(requiredInputs = {}, accounts = [], accountIds = []) {
  const base = {
    env: Array.isArray(requiredInputs?.env) ? requiredInputs.env.map((x) => ({ ...x })) : [],
    manual: Array.isArray(requiredInputs?.manual) ? requiredInputs.manual.map((x) => ({ ...x })) : [],
    errors: Array.isArray(requiredInputs?.errors) ? [...requiredInputs.errors] : [],
    duplicates: requiredInputs?.duplicates || { env: [], manual: [] },
  };
  base.items = [...base.env, ...base.manual];
  const existingEnv = new Set(base.env.map((item) => String(item?.key || '').toUpperCase()).filter(Boolean));
  for (const item of collectAccountEnvInputs(accounts, accountIds)) {
    if (existingEnv.has(item.key.toUpperCase())) continue;
    existingEnv.add(item.key.toUpperCase());
    base.env.push(item);
    base.items.push(item);
  }
  return base;
}

