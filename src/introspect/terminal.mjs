import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from '../paths.mjs';
import {
  analyzeRunIntrospection,
  buildIntrospectRecord,
  shouldTriggerLayer2,
} from './analyze.mjs';
import {
  appendTelemetryRecord,
  readTelemetryRecords,
} from './store.mjs';
import {
  atomicWriteJson,
  getTelemetryLedgerPath,
} from './paths.mjs';
import { normalizeIntrospectMode } from '../config.mjs';
import { prepareIntrospectJobSnapshot } from './worker.mjs';

export function isIntrospectDisabled(config = {}, state = {}) {
  const mode = normalizeIntrospectMode(config?.introspect ?? state?.config?.introspect ?? 'local');
  return mode === 'off';
}

export function resolveArchiveAbsPath(cwd, state, override = null) {
  if (override) return path.isAbsolute(override) ? override : path.resolve(cwd || process.cwd(), override);
  if (state?.archiveDir) {
    const dir = String(state.archiveDir);
    return path.isAbsolute(dir) ? dir : path.resolve(cwd || process.cwd(), dir);
  }
  return null;
}

export function writeIntrospectJson(introspectPath, analysis) {
  try {
    atomicWriteJson(introspectPath, analysis);
    return { ok: true, path: introspectPath };
  } catch (err) {
    return { ok: false, path: introspectPath, error: String(err?.message || err) };
  }
}

export function runLayer1Introspection({
  cwd = process.cwd(),
  state = {},
  config = {},
  redactValues = [],
  homeDir,
  introspectPath = null,
  archivePath = null,
  updateState = true,
  ledgerPath = null,
  repoName = null,
  repoHash = null,
} = {}) {
  const analysis = analyzeRunIntrospection(state, { cwd, config, redactValues });
  if (updateState) state.introspect = analysis;
  const targetPath = introspectPath || getRuntimePath(cwd, 'introspect.json');
  const writeRes = writeIntrospectJson(targetPath, analysis);
  const archiveAbsPath =
    archivePath !== null ? archivePath : resolveArchiveAbsPath(cwd, state);
  const record = buildIntrospectRecord(state, analysis, {
    cwd,
    config,
    archivePath: archiveAbsPath,
    slug: state.slug || null,
    repoName,
    repoHash,
    redactValues,
  });
  const appendRes = appendTelemetryRecord(record, {
    homeDir,
    ...(ledgerPath ? { ledgerPath } : {}),
  });
  return {
    ok: true,
    analysis,
    record,
    introspectPath: targetPath,
    introspectWrite: writeRes,
    ledgerPath: appendRes.ledgerPath || getTelemetryLedgerPath({ homeDir }),
    appended: appendRes.appended,
    duplicate: appendRes.duplicate,
  };
}

export function prepareLayer2SnapshotIfTriggered({
  cwd = process.cwd(),
  state = {},
  analysis = null,
  config = {},
  redactValues = [],
  homeDir,
  archiveAbsPath = null,
} = {}) {
  const effectiveAnalysis = analysis || state.introspect || null;
  if (!effectiveAnalysis) return null;
  if (!shouldTriggerLayer2(config, effectiveAnalysis)) return null;
  const resolvedArchive = resolveArchiveAbsPath(cwd, state, archiveAbsPath);
  const snapshot = prepareIntrospectJobSnapshot({
    cwd,
    state,
    analysis: effectiveAnalysis,
    archiveAbsPath: resolvedArchive,
    config,
    redactValues,
    homeDir,
  });
  return snapshot;
}

export function runTerminalIntrospection({
  cwd = process.cwd(),
  state = {},
  config = {},
  redactValues = [],
  homeDir,
  archivePath = null,
  updateState = true,
} = {}) {
  const layer1 = runLayer1Introspection({
    cwd,
    state,
    config,
    redactValues,
    homeDir,
    archivePath,
    updateState,
  });
  const layer2Snapshot = prepareLayer2SnapshotIfTriggered({
    cwd,
    state,
    analysis: layer1.analysis,
    config,
    redactValues,
    homeDir,
    archiveAbsPath: archivePath,
  });
  return {
    ...layer1,
    introspectJobDir: layer2Snapshot?.jobDir || null,
    introspectJobId: layer2Snapshot?.jobId || null,
    layer2Snapshot,
  };
}

export function listRecentTelemetry(opts = {}) {
  return readTelemetryRecords(opts);
}
