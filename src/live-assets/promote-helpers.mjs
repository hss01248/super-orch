import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  LIVE_FIXTURE_BINARY_EXTS,
  LIVE_TIER_LABELS,
  toPosixPath,
} from './constants.mjs';
import {
  readJsonFileSafe,
} from './parsing.mjs';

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

export function detectUtf16Encoding(buf) {
  if (!buf || buf.length < 2) return null;
  if (buf[0] === 0xff && buf[1] === 0xfe) return 'utf16le';
  if (buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be';
  const sample = buf.subarray(0, Math.min(buf.length, 512));
  if (sample.length >= 8 && sample.length % 2 === 0) {
    let evenZeros = 0;
    let oddZeros = 0;
    const pairs = sample.length / 2;
    for (let i = 0; i < sample.length; i += 2) {
      if (sample[i] === 0) evenZeros += 1;
      if (sample[i + 1] === 0) oddZeros += 1;
    }
    if (oddZeros >= pairs * 0.6 && evenZeros <= pairs * 0.1) return 'utf16le';
    if (evenZeros >= pairs * 0.6 && oddZeros <= pairs * 0.1) return 'utf16be';
  }
  return null;
}

export function decodeFixtureText(buf) {
  const utf16 = detectUtf16Encoding(buf);
  if (utf16 === 'utf16le') {
    const start = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? 2 : 0;
    return buf.subarray(start).toString('utf16le');
  }
  if (utf16 === 'utf16be') {
    const start = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff ? 2 : 0;
    const body = Buffer.from(buf.subarray(start));
    for (let i = 0; i + 1 < body.length; i += 2) {
      const tmp = body[i];
      body[i] = body[i + 1];
      body[i + 1] = tmp;
    }
    return body.toString('utf16le');
  }
  return buf.toString('utf8');
}

export function isProbablyTextFixture(buf, ext) {
  if (LIVE_FIXTURE_BINARY_EXTS.has(String(ext || '').toLowerCase())) return false;
  if (detectUtf16Encoding(buf)) return true;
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
  const lookup = new Map();
  const keys = [...aliasMap.entries()]
    .filter(([oldId, newId]) => oldId && newId && String(oldId).toLowerCase() !== String(newId).toLowerCase())
    .sort((a, b) => String(b[0]).length - String(a[0]).length);
  if (keys.length === 0) return source;
  for (const [oldId, newId] of keys) {
    lookup.set(String(oldId).toLowerCase(), String(newId));
  }
  const alternation = keys
    .map(([oldId]) => String(oldId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const singlePassRe = new RegExp(`(?<![A-Za-z0-9_.-])(?:${alternation})(?![A-Za-z0-9_.-])`, 'gi');
  return source
    .split(/\r?\n/)
    .map((line) => {
      if (!/^\s*(?:[-*+]\s+)?(?:\*\*)?fixtures?(?:\*\*)?\s*[:：]/i.test(line)) return line;
      return line.replace(singlePassRe, (match) => lookup.get(match.toLowerCase()) ?? match);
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
