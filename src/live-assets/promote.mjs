import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_LIVE_FIXTURE_MAX_BYTES,
  DEFAULT_LIVE_TESTS_DIR,
  LIVE_FIXTURE_ALLOWED_EXTS,
  LIVE_FIXTURE_BINARY_EXTS,
  LIVE_TIER_LABELS,
  detectSecretWarnings,
  resolveMainWorktreeRoot,
  toPosixPath,
  validateLiveTestsDir,
} from './constants.mjs';
import {
  parseCasesFromText,
  parseSuiteFrontmatter,
  readJsonFileSafe,
} from './parsing.mjs';
import {
  defaultManifest,
  listMdFilesRecursive,
  normalizeManifest,
} from './context.mjs';
import {
  extractRootMap,
  normalizeRootType,
  resolveFixtureReference,
  resolveLiveAssetRoots,
} from './resolve.mjs';

export const SCAFFOLD_FILES = {
  '.gitignore': [
    '# Local machine profiles, paths and large private fixtures are never committed.',
    'local/',
    '*.local.env',
    '*.local.json',
    '',
  ].join('\n'),
  'config.json': `${JSON.stringify(
    {
      version: 1,
      fixtureMaxBytes: DEFAULT_LIVE_FIXTURE_MAX_BYTES,
      fixtureAllowedExts: [...LIVE_FIXTURE_ALLOWED_EXTS],
      corePromoteHighlight: true,
      locale: 'zh-CN',
    },
    null,
    2,
  )}\n`,
  'accounts.json': `${JSON.stringify(
    {
      version: 1,
      accounts: [
        {
          id: 'readonly-user',
          role: 'readonly',
          dataMode: 'readonly',
          surfaces: ['backend', 'web'],
          envKeys: [{ key: 'LIVE_READONLY_EMAIL', secret: false }, { key: 'LIVE_READONLY_PASSWORD', secret: true }],
          namespacePrefix: 'live_ro_',
          forbidden: ['isolated-write', 'destructive'],
        },
        {
          id: 'isolated-user',
          role: 'isolated-writer',
          dataMode: 'isolated-write',
          surfaces: ['backend', 'web', 'desktop', 'android'],
          envKeys: [{ key: 'LIVE_ISOLATED_EMAIL', secret: false }, { key: 'LIVE_ISOLATED_PASSWORD', secret: true }],
          namespacePrefix: 'live_iso_',
          forbidden: ['destroy-production-data'],
        },
      ],
    },
    null,
    2,
  )}\n`,
  'profiles.example.env': [
    '# Copy to local/profiles.local.env (git-ignored) and fill real local values.',
    '# Never commit real credentials; OS environment variables take precedence.',
    'LIVE_READONLY_EMAIL=',
    'LIVE_READONLY_PASSWORD=',
    'LIVE_ISOLATED_EMAIL=',
    'LIVE_ISOLATED_PASSWORD=',
    'LIVE_ASSET_ROOT_EXTERNAL_SAMPLES=',
    '',
  ].join('\n'),
  'fixtures/manifest.json': `${JSON.stringify(defaultManifest(), null, 2)}\n`,
  'fixtures/reference/.gitkeep': '',
  'fixtures/generated/.gitkeep': '',
  'suites/smoke.md': [
    '---',
    'tier: smoke',
    'module: smoke',
    'surfaces: [backend, web, desktop, android]',
    'paths: []',
    'tags: [L0, baseline]',
    '---',
    '',
    '# L0 Smoke Live Cases',
    '',
    '<!-- Fast, non-destructive baseline cases run first on every live verification. -->',
    '',
  ].join('\n'),
  'suites/core-flows.md': [
    '---',
    'tier: core',
    'module: core',
    'surfaces: [backend, web, desktop, android]',
    'paths: []',
    'tags: [L1, core]',
    '---',
    '',
    '# L1 Core Live Cases',
    '',
    '<!-- Core end-to-end business flows; additions require human git diff review. -->',
    '',
  ].join('\n'),
  'suites/branches/.gitkeep': '',
  'suites/regressions/.gitkeep': '',
  'local/.gitkeep': '',
};

/**
 * Idempotently create the `.live-tests/` project-level asset skeleton.
 * Existing files are never overwritten.
 */
export function appendGitInfoExcludeEntries(cwd, entries = []) {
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
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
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
    // not a git repo or git unavailable; ignore safely
  }
}

export function initLiveTestsScaffold(cwd, { liveTestsDir = DEFAULT_LIVE_TESTS_DIR } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, liveTestsDir);
  if (!dirCheck.valid) {
    const err = new Error(`Invalid liveTestsDir "${liveTestsDir}": ${dirCheck.invalidReason}`);
    err.code = 'EINVALIDLIVETESTSDIR';
    throw err;
  }
  const rootAbs = dirCheck.absPath;
  const created = [];
  const skipped = [];
  const writeIfMissing = (rel, content) => {
    const full = path.join(rootAbs, rel);
    const display = `${dirCheck.relPath}/${rel}`;
    if (fs.existsSync(full)) {
      skipped.push(display);
      return;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    created.push(display);
  };
  fs.mkdirSync(rootAbs, { recursive: true });
  for (const [rel, content] of Object.entries(SCAFFOLD_FILES)) {
    writeIfMissing(rel, content);
  }
  appendGitInfoExcludeEntries(resolvedCwd, ['.ai/', `${dirCheck.relPath}/local/`]);
  return {
    ok: true,
    liveTestsDir: dirCheck.relPath,
    liveTestsDirAbs: rootAbs,
    created,
    skipped,
    createdCount: created.length,
    skippedCount: skipped.length,
  };
}

export function listAllFilesRecursive(dir, { ignoreDotKeep = true } = {}) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      if (ignoreDotKeep && entry.name === '.gitkeep') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function isPathInside(parent, child) {
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(normalize(parent), normalize(child));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel) ? true : rel === '';
}

export function sanitizeModuleSlug(raw, fallback = 'general') {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === 'general' && !String(raw ?? '').trim()) {
    return fallback;
  }
  return cleaned;
}

export function sanitizeFixtureRelPath(relRaw) {
  const posix = toPosixPath(relRaw).replace(/^\.\/+/, '').replace(/^\/+/, '');
  const parts = [];
  for (const seg of posix.split('/')) {
    if (!seg || seg === '.' || seg === '..') continue;
    const cleaned = seg.replace(/[\0:*?"<>|]+/g, '-').replace(/\s+/g, '-').trim();
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('/') || 'fixture.bin';
}

export function deriveFixtureIdFromRel(rel) {
  const withoutExt = toPosixPath(rel).replace(/\.[^/.]+$/, '');
  const cleaned = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  return cleaned || 'fixture';
}

export function hasBinaryNull(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

export function isProbablyTextFixture(buf, ext) {
  if (LIVE_FIXTURE_BINARY_EXTS.has(String(ext || '').toLowerCase())) return false;
  // Any NUL-free non-binary candidate fixture is treated as text and scanned for secrets.
  return !hasBinaryNull(buf);
}

export function buildSecretValueList(secretValues) {
  const raw = secretValues && !Array.isArray(secretValues) && typeof secretValues === 'object'
    ? Object.values(secretValues)
    : secretValues;
  const list = [];
  for (const val of Array.isArray(raw) ? raw : []) {
    if (val === null || val === undefined) continue;
    const s = String(val);
    if (s.trim().length < 4) continue;
    if (/^(?:1|true|false|yes|no|on|off)$/i.test(s.trim())) continue;
    if (!list.includes(s)) list.push(s);
  }
  return list;
}

export function findSecretValueMatch(text, secretValues) {
  for (const secret of secretValues) {
    if (secret && String(text).includes(secret)) return true;
  }
  return false;
}

export function readStagingMetadata(stagingAbs) {
  const byRel = new Map();
  const byId = new Map();
  const metadataFiles = new Set();
  const candidates = ['manifest.json', 'fixtures.json', 'staging-manifest.json', 'metadata.json'];
  for (const name of candidates) {
    const full = path.join(stagingAbs, name);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    metadataFiles.add(full);
    const parsed = readJsonFileSafe(full);
    if (!parsed.exists || !parsed.data) continue;
    const rawList = Array.isArray(parsed.data)
      ? parsed.data
      : Array.isArray(parsed.data.fixtures)
        ? parsed.data.fixtures
        : parsed.data.fixtures && typeof parsed.data.fixtures === 'object'
          ? Object.entries(parsed.data.fixtures).map(([id, val]) => ({ id, ...(val || {}) }))
          : [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const rel = toPosixPath(item.path || item.file || '').replace(/^\.\/+/, '');
      const id = String(item.id || item.fixtureId || deriveFixtureIdFromRel(rel)).trim();
      if (!rel || !id) continue;
      const meta = { ...item, id, path: rel };
      byRel.set(rel, meta);
      byId.set(id.toLowerCase(), meta);
    }
  }
  return { byRel, byId, metadataFiles };
}

export function ensureManifestRoot(manifest, name, def) {
  if (!manifest.roots || typeof manifest.roots !== 'object') manifest.roots = {};
  if (!manifest.roots[name]) {
    manifest.roots[name] = def;
    return true;
  }
  return false;
}

export function getRootBaseForPromotion(name, manifest, resolvedRootMap, liveDirAbs, fallbackRel) {
  const entry = resolvedRootMap?.[name];
  if (entry && (entry.basePath || entry.absPath || entry.path)) {
    return path.resolve(entry.absPath || entry.basePath || entry.path);
  }
  const def = manifest.roots?.[name];
  if (def && typeof def.path === 'string' && !path.isAbsolute(def.path) && !toPosixPath(def.path).split('/').includes('..')) {
    return path.resolve(liveDirAbs, toPosixPath(def.path));
  }
  return path.resolve(liveDirAbs, fallbackRel);
}

export function chooseUniqueTargetPath(targetDir, relPath, buffer) {
  const safeRel = sanitizeFixtureRelPath(relPath);
  const ext = path.extname(safeRel);
  const stem = ext ? safeRel.slice(0, -ext.length) : safeRel;
  let candidate = safeRel;
  for (let i = 2; i < 1000; i += 1) {
    const full = path.resolve(targetDir, candidate);
    if (!isPathInside(targetDir, full)) throw new Error(`Fixture target escapes root: ${safeRel}`);
    if (!fs.existsSync(full)) return { rel: candidate, abs: full };
    try {
      const existing = fs.readFileSync(full);
      if (existing.equals(buffer)) return { rel: candidate, abs: full };
    } catch {
      // choose next candidate
    }
    candidate = `${stem}-${i}${ext}`;
  }
  const fallbackRelName = `${stem}-${Date.now()}${ext}`;
  return { rel: fallbackRelName, abs: path.resolve(targetDir, fallbackRelName) };
}

export function buildSuiteTemplate(tier, moduleName) {
  const surfaces =
    tier === 'smoke' || tier === 'core' ? 'backend, web, desktop, android' : '';
  const tags = tier === 'smoke' ? 'L0, baseline' : tier === 'core' ? 'L1, core' : tier === 'branch' ? 'L2, branch' : 'L3, regression';
  return [
    '---',
    `tier: ${tier}`,
    `module: ${moduleName || 'core'}`,
    ...(surfaces ? [`surfaces: [${surfaces}]`] : ['surfaces: []']),
    'paths: []',
    `tags: [${tags}]`,
    '---',
    '',
    `# ${LIVE_TIER_LABELS[tier] || tier} Live Cases`,
    '',
  ].join('\n');
}

export function generateStableCaseId({ tier, moduleName, reservedIds, now = new Date() }) {
  const reservedUpper = reservedIds instanceof Set
    ? new Set([...reservedIds].map((x) => String(x).toUpperCase()))
    : new Set();
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  let prefix;
  if (tier === 'regression') {
    prefix = `E2E-REG-${dateStr}`;
  } else {
    const mod = String(moduleName || (tier === 'core' ? 'core' : 'case'))
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toUpperCase() || (tier === 'core' ? 'CORE' : 'CASE');
    prefix = `E2E-${mod}`;
  }
  let maxNum = 0;
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`, 'i');
  for (const id of reservedUpper) {
    const m = id.match(re);
    if (m) maxNum = Math.max(maxNum, Number(m[1]) || 0);
  }
  let next = maxNum + 1;
  let candidate = `${prefix}-${next}`;
  while (reservedUpper.has(candidate.toUpperCase())) {
    next += 1;
    candidate = `${prefix}-${next}`;
  }
  return candidate;
}

export function replaceFirstCaseId(rawText, oldId, newId) {
  const text = String(rawText || '');
  if (!oldId || oldId === newId) return text;
  const re = new RegExp(oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return text.replace(re, newId);
}

export function rewriteFixtureRefsInRawCase(rawText, aliasMap) {
  const source = String(rawText || '');
  if (!aliasMap || aliasMap.size === 0) return source;
  const keys = [...aliasMap.entries()]
    .filter(([oldId, newId]) => oldId && newId && String(oldId).toLowerCase() !== String(newId).toLowerCase())
    .sort((a, b) => String(b[0]).length - String(a[0]).length);
  if (keys.length === 0) return source;
  return source
    .split(/\r?\n/)
    .map((line) => {
      if (!/^\s*(?:[-*+]\s+)?(?:\*\*)?fixtures?(?:\*\*)?\s*[:：]/i.test(line)) return line;
      let out = line;
      for (const [oldId, newId] of keys) {
        const escaped = String(oldId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])`, 'gi');
        out = out.replace(re, newId);
      }
      return out;
    })
    .join('\n');
}

export function emptyPromoteSummary(overrides = {}) {
  return {
    skipped: false,
    executed: true,
    reason: null,
    promotedCases: [],
    coreAdditions: [],
    promotedFixtures: [],
    routedLocalFixtures: [],
    routedExternalFixtures: [],
    dedupedFixtures: [],
    skippedSecrets: [],
    skippedDuplicates: [],
    warnings: [],
    updatedFiles: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * Deterministic Stage 7 PASS post-live asset promotion with 5 mandatory gates:
 * 1) fixtures/reference stay read-only, existing L0/L1 cases are never deleted/overwritten;
 * 2) global E2E ID dedupe + stable ID normalization + idempotent promoted-from marker;
 * 3) plaintext secret / local secret value interception;
 * 4) size + extension routing (repo generated vs local_big vs explicit writable external root);
 * 5) SHA-256 content dedupe with Fixtures: reference rewrite.
 */
export function promoteLiveAssets(
  cwd,
  {
    config = null,
    slug = null,
    casesFilePath = null,
    passedCases = undefined,
    stagingDir = null,
    secretValues = [],
    assetsCtx = null,
    resolvedRoots = null,
    now = new Date(),
  } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? DEFAULT_LIVE_TESTS_DIR);
  if (!dirCheck.valid) {
    return emptyPromoteSummary({
      skipped: true,
      executed: false,
      reason: 'invalid_live_tests_dir',
      warnings: [`Invalid liveTestsDir: ${dirCheck.invalidReason}`],
    });
  }
  const liveTestsDir = dirCheck.relPath;
  let liveTestsDirAbs = dirCheck.absPath;
  const slugInput = slug === null || slug === undefined ? '' : String(slug).trim();
  const safeSlug = slugInput ? sanitizeModuleSlug(slugInput, 'task') : 'super-orch';
  const casesPath = casesFilePath
    ? path.isAbsolute(String(casesFilePath))
      ? path.resolve(String(casesFilePath))
      : path.resolve(resolvedCwd, String(casesFilePath))
    : path.join(resolvedCwd, '.ai', 'live-verify-cases.md');
  let casesText = '';
  try {
    if (fs.existsSync(casesPath) && fs.statSync(casesPath).isFile()) {
      casesText = fs.readFileSync(casesPath, 'utf8');
    }
  } catch {
    casesText = '';
  }
  const parsedCases = parseCasesFromText(casesText);
  const passedSet = Array.isArray(passedCases)
    ? new Set(passedCases.map((item) => String(item?.id ?? item ?? '').trim().toUpperCase()).filter(Boolean))
    : null;
  const hasPassedCase = (id) => (passedSet ? passedSet.has(String(id).toUpperCase()) : true);
  const hasCaseCandidates = parsedCases.some(
    (c) => c.promote && c.promote !== 'none' && hasPassedCase(c.id),
  );
  const stagingAbs = stagingDir
    ? path.isAbsolute(String(stagingDir))
      ? path.resolve(String(stagingDir))
      : path.resolve(resolvedCwd, String(stagingDir))
    : path.join(resolvedCwd, '.ai', 'live-fixtures-staging');
  const stagingMetadata = readStagingMetadata(stagingAbs);
  const stagingFilePaths = listAllFilesRecursive(stagingAbs).filter(
    (full) => !(stagingMetadata.metadataFiles.has(full) && !stagingMetadata.byRel.has(path.relative(stagingAbs, full).replace(/\\/g, '/'))),
  );
  const hasStagingCandidates = stagingFilePaths.length > 0 || stagingMetadata.byRel.size > 0;

  const rootExists = fs.existsSync(liveTestsDirAbs);
  if (!hasCaseCandidates && !hasStagingCandidates) {
    return emptyPromoteSummary({
      skipped: true,
      executed: false,
      reason: rootExists ? 'no_promote_candidates' : 'no_live_tests_assets',
    });
  }
  let scaffoldReady = rootExists;
  const ensureScaffold = () => {
    if (scaffoldReady) return;
    // Defer scaffold creation until at least one candidate passes all gates and is about to be written.
    const scaffolded = initLiveTestsScaffold(resolvedCwd, { liveTestsDir });
    liveTestsDirAbs = scaffolded.liveTestsDirAbs;
    scaffoldReady = true;
  };

  const warnings = [];
  const updatedFiles = new Set();
  const manifestPath = path.join(liveTestsDirAbs, 'fixtures', 'manifest.json');
  const manifestJson = readJsonFileSafe(manifestPath);
  const manifestWasMissing = !manifestJson.exists;
  let manifestDirty = false;
  const manifest = normalizeManifest(manifestJson.data || null);
  const rootMap = extractRootMap(
    resolvedRoots ||
      resolveLiveAssetRoots(resolvedCwd, {
        config,
        processEnv: process.env,
        manifest,
        mainRepoRoot: resolveMainWorktreeRoot(resolvedCwd),
      }),
  );
  const referenceRootAbs = path.resolve(
    liveTestsDirAbs,
    toPosixPath(manifest.roots?.reference?.path || 'fixtures/reference'),
  );
  const defaultReferenceRootAbs = path.resolve(liveTestsDirAbs, 'fixtures', 'reference');
  // Always protect the conventional fixtures/reference location too, even if manifest roots were customized.
  const protectedReferenceRoots = [...new Set([referenceRootAbs, defaultReferenceRootAbs].map((p) => path.resolve(p)))];
  const isInsideProtectedReference = (target) =>
    protectedReferenceRoots.some((root) => isPathInside(root, target));
  if ((rootMap.reference?.basePath || rootMap.reference?.absPath)) {
    // Reference root is always read-only regardless of configured resolved path.
    rootMap.reference = { ...rootMap.reference, readonly: true };
  }

  const liveConfigJson = readJsonFileSafe(path.join(liveTestsDirAbs, 'config.json'));
  const liveConfig = liveConfigJson.data && typeof liveConfigJson.data === 'object' ? liveConfigJson.data : {};
  const runMax = Number(config?.liveFixtureMaxBytes);
  const fileMax = Number(liveConfig.fixtureMaxBytes);
  let maxBytes = DEFAULT_LIVE_FIXTURE_MAX_BYTES;
  if (Number.isFinite(runMax) && runMax > 0 && Number.isFinite(fileMax) && fileMax > 0) {
    maxBytes = Math.min(runMax, fileMax);
  } else if (Number.isFinite(runMax) && runMax > 0) {
    maxBytes = runMax;
  } else if (Number.isFinite(fileMax) && fileMax > 0) {
    maxBytes = fileMax;
  }
  const cumulativeLimit = 5 * maxBytes;
  const allowedExts =
    Array.isArray(liveConfig.fixtureAllowedExts) && liveConfig.fixtureAllowedExts.length > 0
      ? new Set(
          liveConfig.fixtureAllowedExts
            .map((e) => String(e || '').trim().toLowerCase())
            .filter(Boolean)
            .map((e) => (e.startsWith('.') ? e : `.${e}`)),
        )
      : LIVE_FIXTURE_ALLOWED_EXTS;

  const secretList = buildSecretValueList(secretValues);
  const suiteTexts = new Map();
  const suiteFiles = listMdFilesRecursive(path.join(liveTestsDirAbs, 'suites'));
  const reservedIds = new Set();
  for (const abs of suiteFiles) {
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    suiteTexts.set(abs, text);
    for (const c of parseCasesFromText(text)) {
      if (c.id) reservedIds.add(c.id.toUpperCase());
    }
  }

  const manifestFixtureIdsLower = new Set(manifest.fixtures.map((f) => String(f.id).toLowerCase()));
  const preExistingFixtureIdsLower = new Set(manifestFixtureIdsLower);
  const manifestShaMap = new Map();
  for (const f of manifest.fixtures) {
    const sha = f.sha256 ? String(f.sha256).trim().toLowerCase() : null;
    if (sha) manifestShaMap.set(sha, f);
  }
  if (manifestShaMap.size < manifest.fixtures.length) {
    // Attempt lazy sha lookup for existing entries lacking sha256 metadata.
    for (const f of manifest.fixtures) {
      if (f.sha256) continue;
      const res = resolveFixtureReference(f.id, { manifest, resolvedRoots: rootMap, cwd: resolvedCwd });
      if (res.ok && res.sha256) manifestShaMap.set(String(res.sha256).toLowerCase(), f);
    }
  }

  // Map requested new fixture IDs from case `Fixtures:` metadata to staging files.
  const requestedIdByRel = new Map();
  const findStagingRelForId = (id) => {
    const idLower = String(id).toLowerCase();
    const idPosix = toPosixPath(id).replace(/^\.\/+/, '');
    if (stagingMetadata.byId.has(idLower)) {
      const meta = stagingMetadata.byId.get(idLower);
      if (meta.path) return toPosixPath(meta.path).replace(/^\.\/+/, '');
    }
    for (const full of stagingFilePaths) {
      const rel = path.relative(stagingAbs, full).replace(/\\/g, '/');
      const base = path.posix.basename(rel);
      const baseNoExt = base.replace(/\.[^/.]+$/, '');
      if (
        rel.toLowerCase() === idLower ||
        rel.replace(/\.[^/.]+$/, '').toLowerCase() === idLower ||
        base.toLowerCase() === idLower ||
        baseNoExt.toLowerCase() === idLower ||
        deriveFixtureIdFromRel(rel) === idLower ||
        rel.toLowerCase() === idPosix.toLowerCase()
      ) {
        return rel;
      }
    }
    return null;
  };
  for (const c of parsedCases) {
    for (const id of c.fixtures || []) {
      if (manifestFixtureIdsLower.has(String(id).toLowerCase())) continue;
      const rel = findStagingRelForId(id);
      if (rel && !requestedIdByRel.has(rel)) requestedIdByRel.set(rel, id);
    }
  }

  const summary = emptyPromoteSummary();
  summary.warnings = warnings;
  const aliasMap = new Map();
  const mapAlias = (key, value) => {
    const cleaned = String(key ?? '').trim();
    if (!cleaned || !value) return;
    const lower = cleaned.toLowerCase();
    const valueLower = String(value).toLowerCase();
    // Never hijack references to already-registered manifest fixtures on ID collision.
    if (preExistingFixtureIdsLower.has(lower) && lower !== valueLower) return;
    if (!aliasMap.has(lower)) aliasMap.set(lower, value);
  };
  const skippedFixtureKeys = new Set();
  const markSkippedFixture = (candidateId, rel) => {
    for (const key of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, '')]) {
      if (key) skippedFixtureKeys.add(String(key).toLowerCase());
    }
  };

  // Compute current repo_gen bytes already registered so cumulative budget is deterministic across runs.
  let generatedTotalBytes = 0;
  const generatedRootAbs = getRootBaseForPromotion('repo_gen', manifest, rootMap, liveTestsDirAbs, 'fixtures/generated');
  for (const f of manifest.fixtures) {
    if (String(f.root || '') !== 'repo_gen') continue;
    try {
      const p = path.resolve(generatedRootAbs, toPosixPath(f.path || ''));
      if (isPathInside(generatedRootAbs, p) && fs.existsSync(p) && fs.statSync(p).isFile()) {
        generatedTotalBytes += fs.statSync(p).size;
      }
    } catch {
      // ignore unreadable existing generated fixture
    }
  }

  const findWritableExternalRoot = () => {
    const roots = manifest.roots && typeof manifest.roots === 'object' ? manifest.roots : {};
    for (const [name, def] of Object.entries(roots)) {
      if (!def || typeof def !== 'object') continue;
      if (normalizeRootType(name, def) !== 'external') continue;
      if (def.readonly !== false) continue;
      const entry = rootMap[name];
      const basePath = entry?.basePath || entry?.absPath || entry?.path;
      if (!basePath) {
        warnings.push(`Writable external asset root "${name}" is configured without a resolved local path; falling back to local_big`);
        continue;
      }
      const abs = path.resolve(basePath);
      if (isInsideProtectedReference(abs)) {
        warnings.push(`Writable external asset root "${name}" points at the read-only reference root; refusing to write`);
        continue;
      }
      return { name, def, basePath: abs };
    }
    return null;
  };

  // ---- Gate 3/4/5 for staging candidate fixtures ----
  const handleStagingFile = (full, metaForPath = null) => {
    const rel = path.relative(stagingAbs, full).replace(/\\/g, '/');
    let buffer;
    try {
      buffer = fs.readFileSync(full);
    } catch (err) {
      warnings.push(`Unable to read staging fixture ${rel}: ${err?.message || err}`);
      return;
    }
    const bytes = buffer.length;
    const sha256 = sha256Buffer(buffer);
    const meta = metaForPath || stagingMetadata.byRel.get(rel) || null;
    const requestedId = requestedIdByRel.get(rel) || null;
    const candidateId = String(meta?.id || requestedId || deriveFixtureIdFromRel(rel)).trim() || deriveFixtureIdFromRel(rel);
    const ext = path.extname(rel).toLowerCase();
    if (isProbablyTextFixture(buffer, ext)) {
      const text = buffer.toString('utf8');
      const sourceLabel = `Live fixture (${rel})`;
      const secretWarnings = detectSecretWarnings(text, sourceLabel);
      const valueMatch = findSecretValueMatch(text, secretList);
      if (secretWarnings.length > 0 || valueMatch) {
        summary.skippedSecrets.push({
          kind: 'fixture',
          id: candidateId,
          path: rel,
          reason: secretWarnings.length > 0 ? 'secret_detected' : 'secret_value_match',
          ...(secretWarnings.length > 0 ? { warnings: secretWarnings } : {}),
        });
        markSkippedFixture(candidateId, rel);
        if (requestedId) markSkippedFixture(requestedId, rel);
        return;
      }
    }
    const existingBySha = manifestShaMap.get(sha256.toLowerCase());
    if (existingBySha) {
      summary.dedupedFixtures.push({
        kind: 'fixture',
        sourcePath: rel,
        sourceId: candidateId,
        fixtureId: existingBySha.id,
        id: existingBySha.id,
        sha256,
        bytes,
      });
      const aliases = [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean);
      for (const alias of aliases) mapAlias(alias, existingBySha.id);
      return;
    }

    let finalId = candidateId;
    if (manifestFixtureIdsLower.has(finalId.toLowerCase())) {
      let n = 2;
      while (manifestFixtureIdsLower.has(`${candidateId}-${n}`.toLowerCase())) n += 1;
      finalId = `${candidateId}-${n}`;
    }

    const safeRel = sanitizeFixtureRelPath(rel);
    const allowedByExt = allowedExts.has(ext);
    const repoGenReadonly = manifest.roots?.repo_gen?.readonly === true;
    const fitsGenerated =
      bytes <= maxBytes &&
      allowedByExt &&
      generatedTotalBytes + bytes <= cumulativeLimit &&
      !repoGenReadonly &&
      !isInsideProtectedReference(generatedRootAbs);
    const registered = {
      id: finalId,
      root: 'repo_gen',
      path: safeRel,
      purpose: String(meta?.purpose || `promoted candidate fixture from ${rel}`),
      tags: Array.isArray(meta?.tags) ? meta.tags.map(String) : [],
      required: meta?.required !== false,
      sha256,
      addedBy: safeSlug,
    };
    if (fitsGenerated) {
      const targetDir = generatedRootAbs;
      const chosen = chooseUniqueTargetPath(targetDir, safeRel, buffer);
      if (isInsideProtectedReference(chosen.abs)) {
        warnings.push(`Refusing to write generated fixture inside fixtures/reference: ${rel}`);
        markSkippedFixture(candidateId, rel);
        return;
      }
      ensureScaffold();
      if (ensureManifestRoot(manifest, 'repo_gen', { type: 'repo', path: 'fixtures/generated', readonly: false })) {
        manifestDirty = true;
      }
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(path.dirname(chosen.abs), { recursive: true });
      if (!fs.existsSync(chosen.abs)) fs.writeFileSync(chosen.abs, buffer);
      registered.root = 'repo_gen';
      registered.path = chosen.rel;
      manifest.fixtures.push(registered);
      manifestShaMap.set(sha256.toLowerCase(), registered);
      manifestFixtureIdsLower.add(finalId.toLowerCase());
      generatedTotalBytes += bytes;
      manifestDirty = true;
      updatedFiles.add(path.relative(resolvedCwd, chosen.abs).replace(/\\/g, '/'));
      updatedFiles.add(path.relative(resolvedCwd, path.join(liveTestsDirAbs, 'fixtures', 'manifest.json')).replace(/\\/g, '/'));
      summary.promotedFixtures.push({
        kind: 'fixture',
        id: finalId,
        root: 'repo_gen',
        routed: 'repo_gen',
        path: chosen.rel,
        sourcePath: rel,
        sha256,
        bytes,
      });
      for (const alias of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean)) {
        mapAlias(alias, finalId);
      }
      return;
    }

    // Oversized / disallowed extension / cumulative overflow: route to explicit writable
    // external root when configured, otherwise always to `<liveTestsDir>/local/fixtures/` (local_big).
    const writableExternal = findWritableExternalRoot();
    if (writableExternal) {
      const targetDir = writableExternal.basePath;
      try {
        const chosen = chooseUniqueTargetPath(targetDir, safeRel, buffer);
        if (isInsideProtectedReference(chosen.abs)) {
          throw new Error('target inside reference root');
        }
        ensureScaffold();
        fs.mkdirSync(targetDir, { recursive: true });
        fs.mkdirSync(path.dirname(chosen.abs), { recursive: true });
        if (!fs.existsSync(chosen.abs)) fs.writeFileSync(chosen.abs, buffer);
        registered.root = writableExternal.name;
        registered.path = chosen.rel;
        manifest.fixtures.push(registered);
        manifestShaMap.set(sha256.toLowerCase(), registered);
        manifestFixtureIdsLower.add(finalId.toLowerCase());
        manifestDirty = true;
        updatedFiles.add(path.relative(resolvedCwd, manifestPath).replace(/\\/g, '/'));
        summary.promotedFixtures.push({
          kind: 'fixture',
          id: finalId,
          root: writableExternal.name,
          routed: 'external',
          path: chosen.rel,
          sourcePath: rel,
          sha256,
          bytes,
        });
        summary.routedExternalFixtures.push({
          id: finalId,
          root: writableExternal.name,
          path: chosen.rel,
          sha256,
          bytes,
          sourcePath: rel,
        });
      } catch (err) {
        warnings.push(
          `Failed to route large fixture ${rel} to writable external root "${writableExternal.name}": ${err?.message || err}; falling back to local_big`,
        );
      }
      if (summary.promotedFixtures.some((f) => f.sourcePath === rel)) {
        for (const alias of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean)) {
          mapAlias(alias, finalId);
        }
        return;
      }
    }
    const localDir = getRootBaseForPromotion('local_big', manifest, rootMap, liveTestsDirAbs, 'local/fixtures');
    const chosen = chooseUniqueTargetPath(localDir, safeRel, buffer);
    if (isInsideProtectedReference(chosen.abs)) {
      warnings.push(`Refusing to write local fixture inside fixtures/reference: ${rel}`);
      markSkippedFixture(candidateId, rel);
      return;
    }
    ensureScaffold();
    if (ensureManifestRoot(manifest, 'local_big', { type: 'local', path: 'local/fixtures', readonly: false })) {
      manifestDirty = true;
    }
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(path.dirname(chosen.abs), { recursive: true });
    if (!fs.existsSync(chosen.abs)) fs.writeFileSync(chosen.abs, buffer);
    registered.root = 'local_big';
    registered.path = chosen.rel;
    manifest.fixtures.push(registered);
    manifestShaMap.set(sha256.toLowerCase(), registered);
    manifestFixtureIdsLower.add(finalId.toLowerCase());
    manifestDirty = true;
    updatedFiles.add(path.relative(resolvedCwd, manifestPath).replace(/\\/g, '/'));
    const routedEntry = {
      id: finalId,
      root: 'local_big',
      routed: 'local_big',
      path: chosen.rel,
      sourcePath: rel,
      sha256,
      bytes,
    };
    summary.promotedFixtures.push({ kind: 'fixture', ...routedEntry });
    summary.routedLocalFixtures.push(routedEntry);
    for (const alias of [candidateId, rel, path.posix.basename(rel), path.posix.basename(rel).replace(/\.[^/.]+$/, ''), requestedId].filter(Boolean)) {
      mapAlias(alias, finalId);
    }
  };

  for (const full of stagingFilePaths) {
    const rel = path.relative(stagingAbs, full).replace(/\\/g, '/');
    handleStagingFile(full, stagingMetadata.byRel.get(rel) || null);
  }
  // Metadata entries referencing files that may not be found by plain recursion (e.g. nested paths).
  for (const [rel, meta] of stagingMetadata.byRel.entries()) {
    const full = path.resolve(stagingAbs, rel);
    if (!isPathInside(stagingAbs, full)) continue;
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      if (!stagingFilePaths.includes(full)) handleStagingFile(full, meta);
    } else {
      warnings.push(`Staging fixture metadata references missing file: ${rel}`);
    }
  }

  // ---- Cases promotion (gates 1/2/3) ----
  const ensureSuiteFile = (absFile, tier, moduleName) => {
    if (fs.existsSync(absFile)) return fs.readFileSync(absFile, 'utf8');
    ensureScaffold();
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    const template = buildSuiteTemplate(tier, moduleName);
    fs.writeFileSync(absFile, `${template}\n`, 'utf8');
    updatedFiles.add(path.relative(resolvedCwd, absFile).replace(/\\/g, '/'));
    return `${template}\n`;
  };

  for (const c of parsedCases) {
    const origId = String(c.id || '').trim();
    if (!origId) continue;
    if (!hasPassedCase(origId)) continue;
    const promote = c.promote;
    if (!promote || promote === 'none') continue;
    const rawBefore = c.rawText || `${origId} ${c.title || ''}`;

    let tier = null;
    let moduleName = '';
    let targetRel = '';
    if (promote === 'core') {
      tier = 'core';
      const corePath = path.join(liveTestsDirAbs, 'suites', 'core-flows.md');
      let coreModule = 'core';
      if (fs.existsSync(corePath)) {
        try {
          const fm = parseSuiteFrontmatter(fs.readFileSync(corePath, 'utf8'));
          if (fm.module) coreModule = fm.module;
        } catch {
          // ignore malformed existing core suite frontmatter
        }
      }
      moduleName = sanitizeModuleSlug(coreModule || 'core', 'core');
      targetRel = 'suites/core-flows.md';
    } else if (promote === 'branch' || promote.startsWith('branch:')) {
      tier = 'branch';
      const modRaw = promote.includes(':') ? promote.split(':').slice(1).join(':') : safeSlug;
      moduleName = sanitizeModuleSlug(modRaw || safeSlug, 'general');
      targetRel = `suites/branches/${moduleName}.md`;
    } else if (promote === 'regression' || promote.startsWith('regression:')) {
      tier = 'regression';
      const modRaw = promote.includes(':') ? promote.split(':').slice(1).join(':') : slugInput || 'general';
      moduleName = sanitizeModuleSlug(modRaw || slugInput || 'general', 'general');
      targetRel = `suites/regressions/${moduleName}.md`;
    } else {
      warnings.push(`Ignoring unsupported Promote value "${promote}" on ${origId}`);
      continue;
    }

    const targetAbs = path.resolve(liveTestsDirAbs, targetRel);
    if (
      !isPathInside(path.join(liveTestsDirAbs, 'suites'), targetAbs) ||
      isInsideProtectedReference(targetAbs)
    ) {
      warnings.push(`Refusing to promote case ${origId} outside suites directory`);
      continue;
    }

    const sourceLabel = `Case ${origId}`;
    const secretWarnings = detectSecretWarnings(rawBefore, sourceLabel);
    const valueMatch = findSecretValueMatch(rawBefore, secretList);
    if (secretWarnings.length > 0 || valueMatch) {
      summary.skippedSecrets.push({
        kind: 'case',
        id: origId,
        reason: secretWarnings.length > 0 ? 'secret_detected' : 'secret_value_match',
        ...(secretWarnings.length > 0 ? { warnings: secretWarnings } : {}),
      });
      continue;
    }
    const rejectedRef = (c.fixtures || []).find((fid) => skippedFixtureKeys.has(String(fid).toLowerCase()));
    if (rejectedRef) {
      summary.skippedSecrets.push({
        kind: 'case',
        id: origId,
        reason: 'referenced_fixture_rejected',
        fixtureId: rejectedRef,
      });
      continue;
    }

    const marker = `<!-- promoted-from: ${safeSlug}:${origId} -->`;
    const alreadyPromoted = [...suiteTexts.values()].some((text) => text.includes(marker));
    if (alreadyPromoted) {
      summary.skippedDuplicates.push({ kind: 'case', id: origId, reason: 'already_promoted', marker });
      continue;
    }

    let finalId = origId;
    const origUpper = origId.toUpperCase();
    const numericGeneric = /^E2E-\d+$/i.test(origId);
    if (numericGeneric || reservedIds.has(origUpper)) {
      finalId = generateStableCaseId({ tier, moduleName, reservedIds, now });
    }
    reservedIds.add(finalId.toUpperCase());

    let rewritten = replaceFirstCaseId(rawBefore.trim(), origId, finalId);
    rewritten = rewriteFixtureRefsInRawCase(rewritten, aliasMap);

    let existingSuiteText = suiteTexts.get(targetAbs);
    if (existingSuiteText === undefined) {
      existingSuiteText = ensureSuiteFile(targetAbs, tier, moduleName);
    }
    const separator = existingSuiteText.endsWith('\n\n')
      ? ''
      : existingSuiteText.endsWith('\n')
        ? '\n'
        : '\n\n';
    const blockLines = [];
    if (tier === 'core') {
      blockLines.push(`<!-- promoted-by: ${safeSlug} | core-addition-review -->`);
    }
    blockLines.push(marker);
    blockLines.push(rewritten);
    const blockText = `${blockLines.join('\n')}\n`;
    const nextSuiteText = `${existingSuiteText}${separator}${blockText}`;
    fs.writeFileSync(targetAbs, nextSuiteText, 'utf8');
    suiteTexts.set(targetAbs, nextSuiteText);
    reservedIds.add(finalId.toUpperCase());
    const repoRelTarget = path.relative(resolvedCwd, targetAbs).replace(/\\/g, '/');
    updatedFiles.add(repoRelTarget);
    const promotedEntry = {
      kind: 'case',
      id: origId,
      sourceId: origId,
      promotedId: finalId,
      tier,
      module: moduleName,
      promote,
      targetFile: repoRelTarget,
      marker,
      ...(tier === 'core'
        ? {
            coreAddition: true,
            reviewComment: `<!-- promoted-by: ${safeSlug} | core-addition-review -->`,
          }
        : {}),
    };
    summary.promotedCases.push(promotedEntry);
    if (tier === 'core') summary.coreAdditions.push(promotedEntry);
  }

  if (manifestWasMissing && summary.promotedCases.length > 0) manifestDirty = true;
  if (manifestDirty) {
    ensureScaffold();
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    updatedFiles.add(path.relative(resolvedCwd, manifestPath).replace(/\\/g, '/'));
  }
  summary.updatedFiles = [...updatedFiles];
  if (summary.promotedCases.length === 0 &&
      summary.promotedFixtures.length === 0 &&
      summary.dedupedFixtures.length === 0 &&
      summary.skippedSecrets.length === 0 &&
      summary.skippedDuplicates.length === 0 &&
      summary.warnings.length === 0 &&
      !manifestDirty) {
    // Scaffold may have created `.live-tests/` before finding nothing promotable; still report executed cleanly.
  }
  return summary;
}


