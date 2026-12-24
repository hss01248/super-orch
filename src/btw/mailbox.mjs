import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BTW_CHANGE_PRIORITY, BTW_ID_RE } from './constants.mjs';
import {
  atomicWriteFileSync,
  computeEffectiveBaselinePaths,
  ensureBtwDirs,
  getBtwDir,
  getBtwInboxDir,
  getBtwProcessedDir,
  getBtwResultsDir,
  getBtwStagingDir,
  getRunLockStatus,
  isBackendRunning,
  listPendingBundles,
  listProcessedIds,
  listResultFiles,
  normalizeIdList,
  normalizeRepoRelPath,
  parseBundleFileEntry,
  readJsonFile,
  readManifestFromDir,
  readResultFile,
  readTextIfExists,
  resolveStateAndConfig,
  safeId,
} from './shared.mjs';
import { validateBtwBundle } from './validate.mjs';

function generateBtwId(cwd) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  ensureBtwDirs(cwd);
  const existingDirs = new Set([
    ...normalizeIdList(cwd),
    ...listProcessedIds(cwd),
    ...(() => {
      try {
        return fs.readdirSync(getBtwResultsDir(cwd)).map((n) => n.replace(/\.json$/i, ''));
      } catch {
        return [];
      }
    })(),
  ]);
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const sameStamp = [...existingDirs].filter((id) => id.startsWith(`${stamp}-`)).length;
    const seq = String(sameStamp + 1 + attempt).padStart(3, '0');
    const rand = crypto.randomBytes(3).toString('hex');
    const id = `${stamp}-${seq}-${rand}`;
    if (
      !existingDirs.has(id) &&
      !fs.existsSync(path.join(getBtwInboxDir(cwd), id)) &&
      !fs.existsSync(path.join(getBtwProcessedDir(cwd), id)) &&
      !fs.existsSync(path.join(getBtwResultsDir(cwd), `${id}.json`))
    ) {
      return id;
    }
  }
  return `${stamp}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function deriveEffectiveAfterStep(state, backendRunning) {
  if (!backendRunning) {
    if (!state) return 'next_run';
    if (state.status === 'completed') return 'resume_incremental';
    if (state.status === 'running') return 'next_safety_point';
    return 'resume';
  }
  const step = state?.currentStep || null;
  if (!step) return 'next_safety_point';
  return `after_${step}`;
}

export function getBtwStatus(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const lock = getRunLockStatus(resolvedCwd);
  const backendRunning = Boolean(lock.alive);
  const { state: loadedState, config } = resolveStateAndConfig(resolvedCwd, {});
  const pendingBundles = listPendingBundles(resolvedCwd);
  const results = listResultFiles(resolvedCwd);
  const effectiveBaselinePaths = computeEffectiveBaselinePaths(
    resolvedCwd,
    loadedState,
    config,
    pendingBundles,
  );
  const stateSummary = loadedState
    ? {
        exists: true,
        status: loadedState.status || null,
        currentStep: loadedState.currentStep || null,
        completedSteps: Array.isArray(loadedState.completedSteps) ? [...loadedState.completedSteps] : [],
        steeringCount: Number(loadedState.steeringCount || 0),
        deltaCycle: Number(loadedState.deltaCycle || 0),
        steeringNotes: Array.isArray(loadedState.steeringNotes) ? [...loadedState.steeringNotes] : [],
        steeringHistory: Array.isArray(loadedState.steeringHistory) ? [...loadedState.steeringHistory] : [],
        activeSteering: loadedState.activeSteering || null,
        replanCount: Number(loadedState.replanCount || 0),
        baseCommit: loadedState.baseCommit || null,
        startedDirty: Boolean(loadedState.startedDirty),
        error: loadedState.error || null,
        updatedAt: loadedState.updatedAt || null,
      }
    : { exists: false };
  return {
    cwd: resolvedCwd,
    backendRunning,
    runLock: lock,
    lock,
    state: stateSummary,
    status: loadedState?.status || null,
    currentStep: loadedState?.currentStep || null,
    steeringCount: loadedState ? Number(loadedState.steeringCount || 0) : 0,
    deltaCycle: loadedState ? Number(loadedState.deltaCycle || 0) : 0,
    steeringHistory: Array.isArray(loadedState?.steeringHistory) ? [...loadedState.steeringHistory] : [],
    pendingBundles,
    pending: pendingBundles,
    inbox: pendingBundles,
    pendingCount: pendingBundles.length,
    queuedCount: pendingBundles.length,
    effectiveBaselinePaths,
    results,
    recentResults: results.slice(0, 10),
    lastResult: results[0] || null,
    btwDir: getBtwDir(resolvedCwd),
  };
}

export function listBtwBundles(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const pending = listPendingBundles(resolvedCwd);
  const processedDir = getBtwProcessedDir(resolvedCwd);
  const processed = listProcessedIds(resolvedCwd).map((id) => {
    const dir = path.join(processedDir, id);
    const manifest = readManifestFromDir(dir) || {};
    return {
      id,
      dir,
      path: dir,
      summary: typeof manifest.summary === 'string' ? manifest.summary : '',
      changeType: manifest.changeType || null,
      manifest,
      result: readResultFile(resolvedCwd, id),
    };
  });
  const results = listResultFiles(resolvedCwd);
  return {
    pending,
    inbox: pending,
    processed,
    results,
    recentResults: results.slice(0, 10),
  };
}

export function hasPendingBtwInbox(cwd) {
  return normalizeIdList(cwd).length > 0;
}

export function cancelBtwBundle(cwd, id) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const rawId = String(id ?? '').trim();
  if (!rawId || !BTW_ID_RE.test(rawId)) {
    return { ok: false, cancelled: false, id: rawId, code: 'INVALID_ID', reason: 'Invalid change id' };
  }
  const inboxBundleDir = path.join(getBtwInboxDir(resolvedCwd), rawId);
  if (fs.existsSync(inboxBundleDir)) {
    try {
      fs.rmSync(inboxBundleDir, { recursive: true, force: true });
      return {
        ok: true,
        cancelled: true,
        id: rawId,
        queuedCount: normalizeIdList(resolvedCwd).length,
      };
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        id: rawId,
        code: 'CANCEL_FAILED',
        reason: err?.message || 'Failed to remove queued bundle',
      };
    }
  }
  if (fs.existsSync(path.join(getBtwProcessedDir(resolvedCwd), rawId))) {
    return {
      ok: false,
      cancelled: false,
      id: rawId,
      code: 'ALREADY_CONSUMED',
      reason: `Change ${rawId} has already been consumed and can no longer be cancelled`,
    };
  }
  if (fs.existsSync(path.join(getBtwResultsDir(resolvedCwd), `${rawId}.json`))) {
    return {
      ok: false,
      cancelled: false,
      id: rawId,
      code: 'ALREADY_CONSUMED',
      reason: `Change ${rawId} has already been consumed and can no longer be cancelled`,
    };
  }
  return {
    ok: false,
    cancelled: false,
    id: rawId,
    code: 'NOT_FOUND',
    reason: `Change ${rawId} was not found in the inbox`,
  };
}

function copyBundleFilesToDir(cwd, bundleDir, destDir, validation, normalizedManifest) {
  fs.mkdirSync(destDir, { recursive: true });
  atomicWriteFileSync(
    path.join(destDir, 'manifest.json'),
    `${JSON.stringify(normalizedManifest, null, 2)}\n`,
  );
  const copied = new Set(['manifest.json']);
  const copyEntry = (entry) => {
    if (!entry?.present || entry.invalid || entry.missing || !entry.relPath || !entry.absPath) return;
    if (copied.has(entry.relPath)) return;
    const dest = path.resolve(destDir, entry.relPath);
    const rel = path.relative(destDir, dest);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(entry.absPath, dest);
    copied.add(entry.relPath);
  };
  for (const key of ['plan', 'prd', 'cases', 'delta']) {
    const entry = validation.files?.[key];
    if (entry?.present) copyEntry(entry);
  }
  const implicitDelta = path.join(bundleDir, 'delta.md');
  if (
    !copied.has('delta.md') &&
    fs.existsSync(implicitDelta) &&
    fs.statSync(implicitDelta).isFile() &&
    validation.files?.delta?.present
  ) {
    copyEntry({
      present: true,
      relPath: 'delta.md',
      absPath: implicitDelta,
    });
  }
  return copied;
}

export function submitBtwBundle(cwd, bundleDir, { source = 'cli', state, config } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const validation = validateBtwBundle(resolvedCwd, bundleDir, { state, config, source });
  if (!validation.valid) {
    return {
      ok: false,
      valid: false,
      errors: validation.errors,
      warnings: validation.warnings,
      changeType: validation.changeType,
      summary: validation.summary,
    };
  }
  const { state: loadedState } = resolveStateAndConfig(resolvedCwd, { state, config });
  ensureBtwDirs(resolvedCwd);
  const id = generateBtwId(resolvedCwd);
  const now = new Date().toISOString();
  const manifest = {
    ...validation.manifest,
    id,
    createdAt: validation.manifest.createdAt || now,
    source: validation.manifest.source || source || 'cli',
    needRefine: Boolean(validation.manifest.needRefine),
    steeringNotes: Array.isArray(validation.manifest.steeringNotes)
      ? validation.manifest.steeringNotes
      : [],
  };
  if (!manifest.files || typeof manifest.files !== 'object') manifest.files = {};
  const tempDir = path.join(
    getBtwStagingDir(resolvedCwd),
    `.submit-${id}-${crypto.randomBytes(3).toString('hex')}`,
  );
  const inboxDir = path.join(getBtwInboxDir(resolvedCwd), id);
  try {
    copyBundleFilesToDir(resolvedCwd, validation.bundleDir, tempDir, validation, manifest);
    fs.renameSync(tempDir, inboxDir);
    const stagingRoot = path.resolve(getBtwStagingDir(resolvedCwd));
    const relFromStaging = path.relative(stagingRoot, validation.bundleDir);
    if (
      relFromStaging &&
      !relFromStaging.startsWith('..') &&
      !path.isAbsolute(relFromStaging) &&
      fs.existsSync(validation.bundleDir)
    ) {
      try {
        fs.rmSync(validation.bundleDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup of the consumed staging draft
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
    return {
      ok: false,
      valid: false,
      errors: [`Failed to submit bundle atomically: ${err?.message || err}`],
      warnings: validation.warnings,
      changeType: validation.changeType,
      summary: validation.summary,
    };
  }
  const backendRunning = isBackendRunning(resolvedCwd);
  const currentStep = loadedState?.currentStep || null;
  const queuedCount = normalizeIdList(resolvedCwd).length;
  return {
    ok: true,
    valid: true,
    id,
    changeType: validation.changeType,
    summary: validation.summary,
    backendRunning,
    currentStep,
    effectiveAfterStep: deriveEffectiveAfterStep(loadedState, backendRunning),
    queuedCount,
    cancelCommand: `super-orch btw cancel ${id}`,
    bundleDir: inboxDir,
    warnings: validation.warnings,
  };
}

export function writeBtwResult(cwd, id, payload = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const resultId = String(id || '').trim();
  if (!resultId || !safeId(resolvedCwd, resultId)) {
    throw new Error('Invalid btw result id');
  }
  ensureBtwDirs(resolvedCwd);
  const at = payload.at || new Date().toISOString();
  const record = { ...payload, id: payload.id || resultId, at, timestamp: payload.timestamp || at };
  atomicWriteFileSync(
    path.join(getBtwResultsDir(resolvedCwd), `${resultId}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  return record;
}

function mergeDrainedBundles(cwd, entries) {
  const ids = entries.map((entry) => entry.id);
  const primary = entries[entries.length - 1];
  const primaryId = primary.id;
  const manifests = entries.map((entry) => entry.manifest || {});
  let changeType = 'note_only';
  for (const manifest of manifests) {
    if ((BTW_CHANGE_PRIORITY[manifest.changeType] ?? -1) > (BTW_CHANGE_PRIORITY[changeType] ?? 0)) {
      changeType = manifest.changeType;
    }
  }
  let needRefine = false;
  let cancelDeploy = false;
  const steeringNotes = [];
  const summaries = [];
  let rollbackTarget = null;
  let casesRelPath = null;
  let createdAt = null;
  let source = null;
  const fileContents = { plan: null, prd: null, cases: null, delta: null };
  const deltaParts = [];
  for (const entry of entries) {
    const manifest = entry.manifest || {};
    const dir = entry.dir;
    if (!createdAt && manifest.createdAt) createdAt = manifest.createdAt;
    if (manifest.source) source = manifest.source;
    if (manifest.needRefine === true) needRefine = true;
    if (manifest.cancelDeploy === true) cancelDeploy = true;
    if (typeof manifest.summary === 'string' && manifest.summary.trim()) summaries.push(manifest.summary.trim());
    if (Array.isArray(manifest.steeringNotes)) {
      for (const note of manifest.steeringNotes) {
        if (typeof note === 'string' && note.trim()) steeringNotes.push(note.trim());
      }
    }
    if (typeof manifest.rollbackTarget === 'string' && manifest.rollbackTarget.trim()) {
      rollbackTarget = manifest.rollbackTarget.trim();
    }
    const files = manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
    if (typeof files.casesRelPath === 'string' && files.casesRelPath.trim()) {
      // casesRelPath is repo-relative, not bundle-relative; normalize safely.
      const norm = normalizeRepoRelPath(files.casesRelPath);
      if (norm && !norm.startsWith('..') && !path.isAbsolute(norm)) casesRelPath = norm;
    }
    for (const key of ['plan', 'prd', 'cases']) {
      if (typeof files[key] !== 'string' || !files[key].trim()) continue;
      const parsed = parseBundleFileEntry(dir, files[key], key);
      if (!parsed.present || parsed.invalid) continue;
      const content = readTextIfExists(parsed.absPath);
      if (content === null) continue;
      fileContents[key] = {
        content,
        relPath: parsed.relPath,
        absPath: parsed.absPath,
        bundleId: entry.id,
        bundleDir: dir,
      };
    }
    let deltaPath = null;
    if (typeof files.delta === 'string' && files.delta.trim()) {
      const parsed = parseBundleFileEntry(dir, files.delta, 'delta');
      if (parsed.present && !parsed.invalid) deltaPath = parsed.absPath;
    }
    if (!deltaPath) deltaPath = path.join(dir, 'delta.md');
    const delta = readTextIfExists(deltaPath);
    if (delta !== null && delta.trim()) {
      deltaParts.push(delta.trim());
      fileContents.delta = { content: delta, absPath: deltaPath, bundleId: entry.id, bundleDir: dir };
    }
  }
  const summary = summaries.length > 0 ? [...new Set(summaries)].join(' | ') : '';
  const mergedManifest = {
    version: 1,
    id: primaryId,
    createdAt: createdAt || new Date().toISOString(),
    source: source || 'cli',
    summary,
    changeType,
    needRefine,
    cancelDeploy: Boolean(cancelDeploy),
    ...(rollbackTarget ? { rollbackTarget } : {}),
    files: {
      ...(fileContents.plan ? { plan: fileContents.plan.relPath } : {}),
      ...(fileContents.prd ? { prd: fileContents.prd.relPath } : {}),
      ...(fileContents.cases ? { cases: fileContents.cases.relPath } : {}),
      ...(casesRelPath ? { casesRelPath } : {}),
    },
    steeringNotes,
  };
  const deltaText = deltaParts.join('\n\n');
  return {
    id: primaryId,
    primaryId,
    ids,
    mergedIds: ids,
    dirs: entries.map((entry) => entry.dir),
    primaryDir: primary.dir,
    manifests,
    manifest: mergedManifest,
    summaries,
    summary,
    changeType,
    needRefine,
    cancelDeploy,
    rollbackTarget,
    steeringNotes,
    casesRelPath,
    deltaText,
    deltaFileContent: deltaText,
    fileContents,
    planText: fileContents.plan ? fileContents.plan.content : null,
    prdText: fileContents.prd ? fileContents.prd.content : null,
    casesText: fileContents.cases ? fileContents.cases.content : null,
  };
}

function claimBundleToProcessed(resolvedCwd, srcDir, id) {
  const processedRoot = getBtwProcessedDir(resolvedCwd);
  fs.mkdirSync(processedRoot, { recursive: true });
  let dest = path.join(processedRoot, id);
  if (fs.existsSync(dest)) {
    let suffix = 2;
    while (fs.existsSync(path.join(processedRoot, `${id}-${suffix}`))) suffix += 1;
    dest = path.join(processedRoot, `${id}-${suffix}`);
  }
  try {
    fs.renameSync(srcDir, dest);
    return dest;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    // cross-device or transient Windows handle fallback
    fs.cpSync(srcDir, dest, { recursive: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
    return dest;
  }
}

export function drainBtwInbox(cwd, { moveToProcessed = true } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const inboxDir = getBtwInboxDir(resolvedCwd);
  const ids = normalizeIdList(resolvedCwd);
  if (ids.length === 0) return null;
  const entries = [];
  if (moveToProcessed) ensureBtwDirs(resolvedCwd);
  for (const id of ids) {
    const srcDir = path.join(inboxDir, id);
    let readDir = srcDir;
    if (moveToProcessed) {
      let claimedDir = null;
      try {
        claimedDir = claimBundleToProcessed(resolvedCwd, srcDir, id);
      } catch {
        // Failed to claim cleanly (e.g. locked on Windows); skip so we never loop forever on a stuck entry.
        continue;
      }
      if (!claimedDir) continue;
      readDir = claimedDir;
    }
    const manifest = readManifestFromDir(readDir);
    if (!manifest) continue;
    entries.push({ id, dir: readDir, manifest });
  }
  if (entries.length === 0) return null;
  return mergeDrainedBundles(resolvedCwd, entries);
}

export function getBtwBundle(cwd, id) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  if (!safeId(resolvedCwd, id)) return null;
  const dir = path.join(getBtwInboxDir(resolvedCwd), String(id));
  if (!fs.existsSync(dir)) return null;
  const manifest = readManifestFromDir(dir) || {};
  return { id: String(id), dir, path: dir, manifest };
}
