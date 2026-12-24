import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LIVE_FIXTURE_MAX_BYTES,
  DEFAULT_LIVE_TESTS_DIR,
  LIVE_FIXTURE_ALLOWED_EXTS,
  detectSecretWarnings,
  resolveMainWorktreeRoot,
  toPosixPath,
  validateLiveTestsDir,
} from './constants.mjs';
import {
  getRuntimePath,
  resolveDefaultLiveTestsDirRel,
} from '../paths.mjs';
import {
  parseCasesFromText,
  parseSuiteFrontmatter,
  readJsonFileSafe,
} from './parsing.mjs';
import {
  listMdFilesRecursive,
  normalizeManifest,
} from './context.mjs';
import {
  extractRootMap,
  normalizeRootType,
  resolveFixtureReference,
  resolveLiveAssetRoots,
} from './resolve.mjs';
import {
  initLiveTestsScaffold,
} from './scaffold.mjs';
import {
  buildSecretValueList,
  buildSuiteTemplate,
  chooseUniqueTargetPath,
  deriveFixtureIdFromRel,
  emptyPromoteSummary,
  ensureManifestRoot,
  findSecretValueMatch,
  generateStableCaseId,
  getRootBaseForPromotion,
  isPathInside,
  decodeFixtureText,
  isProbablyTextFixture,
  listAllFilesRecursive,
  readStagingMetadata,
  replaceFirstCaseId,
  rewriteFixtureRefsInRawCase,
  sanitizeFixtureRelPath,
  sanitizeModuleSlug,
  sha256Buffer,
} from './promote-helpers.mjs';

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
  const dirCheck = validateLiveTestsDir(resolvedCwd, config?.liveTestsDir ?? resolveDefaultLiveTestsDirRel(resolvedCwd));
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
    : getRuntimePath(resolvedCwd, 'live-verify-cases.md');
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
    : getRuntimePath(resolvedCwd, 'live-fixtures-staging');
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
      if (!key) continue;
      const lower = String(key).toLowerCase();
      // Never poison an already-registered golden fixture on ID collision.
      if (preExistingFixtureIdsLower.has(lower)) continue;
      skippedFixtureKeys.add(lower);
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
    const metaTextForScan = [
      meta?.id || '',
      meta?.purpose || '',
      ...(Array.isArray(meta?.tags) ? meta.tags.map(String) : []),
    ]
      .filter(Boolean)
      .join('\n');
    if (metaTextForScan) {
      const metaSecretWarnings = detectSecretWarnings(metaTextForScan, `Live fixture metadata (${rel})`);
      const metaValueMatch = findSecretValueMatch(metaTextForScan, secretList);
      if (metaSecretWarnings.length > 0 || metaValueMatch) {
        summary.skippedSecrets.push({
          kind: 'fixture',
          id: candidateId,
          path: rel,
          reason: metaSecretWarnings.length > 0 ? 'secret_detected' : 'secret_value_match',
          ...(metaSecretWarnings.length > 0 ? { warnings: metaSecretWarnings } : {}),
        });
        markSkippedFixture(candidateId, rel);
        if (requestedId) markSkippedFixture(requestedId, rel);
        return;
      }
    }
    const ext = path.extname(rel).toLowerCase();
    if (isProbablyTextFixture(buffer, ext)) {
      const text = decodeFixtureText(buffer);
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

  const byRelKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const stagingMetaByRel = new Map();
  for (const [k, v] of stagingMetadata.byRel.entries()) {
    stagingMetaByRel.set(byRelKey(k), v);
  }
  const seenStagingKeys = new Set();
  for (const full of stagingFilePaths) {
    const rel = path.relative(stagingAbs, full).replace(/\\/g, '/');
    seenStagingKeys.add(byRelKey(full));
    handleStagingFile(full, stagingMetaByRel.get(byRelKey(rel)) || null);
  }
  // Metadata entries referencing files that may not be found by plain recursion (e.g. nested paths).
  for (const [rel, meta] of stagingMetadata.byRel.entries()) {
    const full = path.resolve(stagingAbs, rel);
    if (!isPathInside(stagingAbs, full)) continue;
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      if (!seenStagingKeys.has(byRelKey(full))) {
        seenStagingKeys.add(byRelKey(full));
        handleStagingFile(full, meta);
      }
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



