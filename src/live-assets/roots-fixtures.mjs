import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? resolveDefaultLiveTestsDirRel(resolvedCwd));
  const liveTestsDir = dirCheck.valid ? dirCheck.relPath : resolveDefaultLiveTestsDirRel(resolvedCwd);
  const liveTestsDirAbs = path.resolve(resolvedCwd, liveTestsDir);
  const mainRoot = path.resolve(resolvedCwd, mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd));
  const envObj = processEnv && typeof processEnv === 'object' ? processEnv : {};

  const flowJson = readJsonFileSafe(getRuntimePath(resolvedCwd, 'flow.json'));
  const flowRoots =
    flowJson.data && typeof flowJson.data === 'object' && flowJson.data.liveAssetRoots && typeof flowJson.data.liveAssetRoots === 'object'
      ? flowJson.data.liveAssetRoots
      : {};
  const configRoots =
    config && config.liveAssetRoots && typeof config.liveAssetRoots === 'object' ? config.liveAssetRoots : {};
  const aiInputsEnv = readEnvFileSafe(getRuntimePath(resolvedCwd, 'live-inputs.local.env'));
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
      const refAbs = path.resolve(liveTestsDirAbs, 'fixtures', 'reference');
      const refCmp = process.platform === 'win32' ? refAbs.toLowerCase() : refAbs;
      const baseCmp = process.platform === 'win32' ? baseAbs.toLowerCase() : baseAbs;
      const isReference =
        name === 'reference' ||
        baseCmp === refCmp ||
        baseCmp.startsWith(`${refCmp}${path.sep}`);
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
  let hashError = null;
  try {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(absPath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        hash.update(chunk.subarray(0, bytesRead));
      }
    } finally {
      fs.closeSync(fd);
    }
    actualSha = hash.digest('hex');
  } catch (err) {
    hashError = err;
    actualSha = null;
  }
  const expectedSha = fixture.sha256 ? String(fixture.sha256).trim().toLowerCase() : null;
  if (hashError || !actualSha) {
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
      expectedSha256: expectedSha,
      reason: 'fixture_unreadable',
      error: 'fixture_unreadable',
    };
  }
  if (expectedSha && expectedSha !== actualSha) {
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

