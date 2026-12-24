import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  getProposalsPath,
  getTelemetryLedgerPath,
  atomicWriteJson,
} from './paths.mjs';
import {
  analyzeRunIntrospection,
  buildIntrospectRecord,
} from './analyze.mjs';

export const PROPOSAL_STATUSES = Object.freeze(['open', 'accepted', 'dismissed', 'implemented']);

const PROPOSAL_LOCK_TIMEOUT_MS = 5000;
const PROPOSAL_LOCK_STALE_MS = 10_000;
const PROPOSAL_LOCK_RETRY_MS = 15;

function sleepSync(ms) {
  const duration = Math.max(0, Math.trunc(ms));
  if (duration <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, duration);
  } catch {
    const end = Date.now() + duration;
    while (Date.now() < end) {
      // busy-wait fallback when Atomics.wait is unavailable
    }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireFileLock(lockTargetPath, timeoutMs = PROPOSAL_LOCK_TIMEOUT_MS) {
  const lockPath = `${lockTargetPath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, nonce, createdAt: new Date().toISOString() }) + '\n';
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
          if (current?.nonce && current.nonce !== nonce) return;
          if (!current?.nonce && current?.pid && current.pid !== process.pid) return;
          fs.unlinkSync(lockPath);
        } catch {
          // ignore lock cleanup failure or already removed
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let isStale = false;
      try {
        const stat = fs.statSync(lockPath);
        let owner = null;
        try {
          owner = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
        } catch {
          owner = null;
        }
        const ownerPid = owner && Number.isInteger(owner.pid) ? owner.pid : null;
        const dead = ownerPid !== null && ownerPid !== process.pid && !isPidAlive(ownerPid);
        const expired = Date.now() - stat.mtimeMs > PROPOSAL_LOCK_STALE_MS;
        isStale = dead || (expired && (ownerPid === null || !isPidAlive(ownerPid)));
      } catch {
        continue;
      }
      if (isStale) {
        const claimPath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        try {
          fs.renameSync(lockPath, claimPath);
          fs.unlinkSync(claimPath);
        } catch {
          // another process already reclaimed or released the lock
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring lock: ${lockPath}`);
      }
      sleepSync(PROPOSAL_LOCK_RETRY_MS);
    }
  }
}

function acquireProposalsLock(proposalsPath) {
  return acquireFileLock(proposalsPath, PROPOSAL_LOCK_TIMEOUT_MS);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function recordContentFingerprint(record) {
  const { recordedAt, ...rest } = record || {};
  // wallTimeSec/humanWaitSec change across --resume/--force even when the workflow
  // outcome is identical; exclude them so the same runId+deltaCycle stays idempotent.
  if (rest.metrics && typeof rest.metrics === 'object') {
    rest.metrics = { ...rest.metrics };
    delete rest.metrics.wallTimeSec;
    delete rest.metrics.humanWaitSec;
  }
  return stableStringify(rest);
}

export function readTelemetryRecords(opts = {}) {
  const ledgerPath = opts.ledgerPath || getTelemetryLedgerPath(opts);
  if (!fs.existsSync(ledgerPath)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(ledgerPath, 'utf8');
  } catch {
    return [];
  }
  const all = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') all.push(parsed);
    } catch {
      // ignore malformed historical ledger lines
    }
  }
  if (opts.allEvents || opts.dedupe === false) return all;
  const byRun = new Map();
  const anonymous = [];
  for (const record of all) {
    const runId = record.runId != null && String(record.runId).trim() ? String(record.runId) : null;
    if (!runId) {
      anonymous.push(record);
      continue;
    }
    const prev = byRun.get(runId);
    if (!prev) {
      byRun.set(runId, record);
      continue;
    }
    const prevCycle = Number(prev.deltaCycle || 0);
    const nextCycle = Number(record.deltaCycle || 0);
    if (
      nextCycle > prevCycle ||
      (nextCycle === prevCycle &&
        String(record.recordedAt || '') >= String(prev.recordedAt || ''))
    ) {
      byRun.set(runId, record);
    }
  }
  const deduped = [...byRun.values(), ...anonymous];
  deduped.sort((a, b) => String(a.recordedAt || '').localeCompare(String(b.recordedAt || '')));
  return deduped;
}

export function appendTelemetryRecord(record, opts = {}) {
  const ledgerPath = opts.ledgerPath || getTelemetryLedgerPath(opts);
  const release = acquireFileLock(ledgerPath);
  try {
    const nextRecord = {
      ...record,
      recordedAt: record?.recordedAt || new Date().toISOString(),
    };
    const existing = readTelemetryRecords({ ...opts, ledgerPath, allEvents: true });
    const sameCycle = existing.filter(
      (item) =>
        String(item.runId || '') === String(nextRecord.runId || '') &&
        Number(item.deltaCycle || 0) === Number(nextRecord.deltaCycle || 0),
    );
    if (sameCycle.length > 0) {
      const nextFp = recordContentFingerprint(nextRecord);
      const duplicate = sameCycle.some(
        (item) =>
          String(item.status || '') === String(nextRecord.status || '') &&
          recordContentFingerprint(item) === nextFp,
      );
      if (duplicate) {
        return {
          ok: true,
          appended: false,
          skipped: true,
          duplicate: true,
          ledgerPath,
          record: sameCycle[sameCycle.length - 1],
        };
      }
    }
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, `${JSON.stringify(nextRecord)}\n`, 'utf8');
    return { ok: true, appended: true, skipped: false, duplicate: false, ledgerPath, record: nextRecord };
  } finally {
    release();
  }
}

export function findTelemetryRecordByRunId(runId, opts = {}) {
  const records = readTelemetryRecords(opts);
  const target = String(runId || '');
  if (!target) return null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (String(records[i].runId || '') === target) return records[i];
  }
  return null;
}

function normalizeFingerprintInput(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function deriveProposalFingerprint(proposal = {}) {
  const base = normalizeFingerprintInput(
    [
      proposal.title || '',
      proposal.category || '',
      proposal.targetModule || '',
      String(proposal.suggestedChange || '').slice(0, 160),
    ].join('|'),
  );
  return crypto.createHash('sha1').update(base || 'proposal').digest('hex').slice(0, 16);
}

export function normalizeProposalFingerprint(fingerprint, proposal = {}) {
  const norm = normalizeFingerprintInput(fingerprint);
  return norm || deriveProposalFingerprint(proposal);
}

function proposalIdForFingerprint(fingerprint) {
  return `prop-${crypto.createHash('sha1').update(String(fingerprint)).digest('hex').slice(0, 10)}`;
}

function normalizeString(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return value ? [normalizeString(value)].filter(Boolean) : [];
  return value
    .map((item) =>
      item && typeof item === 'object' ? normalizeString(item.message || item.text || item.title || JSON.stringify(item)) : normalizeString(item),
    )
    .filter(Boolean);
}

export function readProposals(opts = {}) {
  const proposalsPath = opts.proposalsPath || getProposalsPath(opts);
  try {
    if (!fs.existsSync(proposalsPath)) return [];
    const raw = fs.readFileSync(proposalsPath, 'utf8').replace(/^\uFEFF/, '');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((p) => p && typeof p === 'object');
    if (parsed && Array.isArray(parsed.proposals)) {
      return parsed.proposals.filter((p) => p && typeof p === 'object');
    }
  } catch {
    return [];
  }
  return [];
}

function backupCorruptProposals(proposalsPath) {
  try {
    fs.copyFileSync(
      proposalsPath,
      `${proposalsPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`,
    );
  } catch {
    // best-effort backup; never silently overwrite corrupt proposals
  }
}

function readProposalsStrict(opts = {}) {
  const proposalsPath = opts.proposalsPath || getProposalsPath(opts);
  if (!fs.existsSync(proposalsPath)) return [];
  const raw = fs.readFileSync(proposalsPath, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((p) => p && typeof p === 'object');
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.proposals)) {
      return parsed.proposals.filter((p) => p && typeof p === 'object');
    }
    throw new Error('Expected a JSON array or an object with a proposals array');
  } catch (err) {
    backupCorruptProposals(proposalsPath);
    throw new Error(
      `Proposals file is not valid JSON and will not be overwritten (${proposalsPath}): ${err?.message || err}`,
    );
  }
}

function writeProposals(proposals, opts = {}) {
  const proposalsPath = opts.proposalsPath || getProposalsPath(opts);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    proposals,
  };
  atomicWriteJson(proposalsPath, payload);
  return proposalsPath;
}

const PRIORITY_ORDER = { P0: 0, P1: 1, P2: 2 };

export function listProposals(opts = {}) {
  const {
    status = null,
    includeDismissed = false,
    all = false,
    proposalsPath = null,
    ...rest
  } = opts || {};
  let proposals = readProposals({ ...rest, ...(proposalsPath ? { proposalsPath } : {}) });
  const showDismissed = Boolean(includeDismissed || all || status === 'dismissed');
  if (status) {
    proposals = proposals.filter((p) => p.status === status);
  } else if (!showDismissed) {
    proposals = proposals.filter((p) => p.status !== 'dismissed');
  }
  return proposals.slice().sort((a, b) => {
    const pa = PRIORITY_ORDER[a.priority] ?? 9;
    const pb = PRIORITY_ORDER[b.priority] ?? 9;
    if (pa !== pb) return pa - pb;
    const oa = Number(a.occurrences || 0);
    const ob = Number(b.occurrences || 0);
    if (oa !== ob) return ob - oa;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

export function findProposalById(identifier, opts = {}) {
  const target = normalizeString(identifier);
  if (!target) return null;
  const proposals = readProposals(opts);
  return (
    proposals.find((p) => String(p.id || '') === target) ||
    proposals.find((p) => normalizeFingerprintInput(p.fingerprint) === normalizeFingerprintInput(target)) ||
    null
  );
}

export function upsertProposals(items, opts = {}) {
  const proposalsPath = opts.proposalsPath || getProposalsPath(opts);
  const releaseLock = acquireProposalsLock(proposalsPath);
  try {
    return upsertProposalsUnlocked(items, { ...opts, proposalsPath });
  } finally {
    releaseLock();
  }
}

function upsertProposalsUnlocked(items, opts = {}) {
  const incoming = Array.isArray(items) ? items : items ? [items] : [];
  const existing = readProposalsStrict(opts);
  const byFingerprint = new Map();
  for (const proposal of existing) {
    const fp = normalizeProposalFingerprint(proposal.fingerprint, proposal);
    byFingerprint.set(fp, { ...proposal, fingerprint: fp });
  }
  const now = opts.now || new Date().toISOString();
  const added = [];
  const updated = [];
  const runId = opts.runId ? String(opts.runId) : null;

  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object') continue;
    const fingerprint = normalizeProposalFingerprint(raw.fingerprint, raw);
    const runIdList = [
      ...(Array.isArray(raw.runIds) ? raw.runIds : []),
      ...(raw.runId ? [raw.runId] : []),
      ...(runId ? [runId] : []),
    ]
      .map((v) => normalizeString(v))
      .filter(Boolean);
    const current = byFingerprint.get(fingerprint);
    if (current) {
      const mergedRunIds = [...new Set([...(current.runIds || []), ...runIdList])];
      const existingStatus =
        PROPOSAL_STATUSES.includes(current.status) ? current.status : 'open';
      let nextStatus = existingStatus;
      if (raw.reopen === true || opts.reopen === true) nextStatus = 'open';
      else if (existingStatus === 'open' && PROPOSAL_STATUSES.includes(raw.status)) {
        nextStatus = raw.status;
      }
      const evidence = [
        ...new Set([
          ...(Array.isArray(current.evidence) ? current.evidence : []),
          ...normalizeStringArray(raw.evidence),
        ]),
      ].slice(0, 20);
      const merged = {
        ...current,
        fingerprint,
        title: normalizeString(raw.title) || current.title || 'Untitled proposal',
        category: normalizeString(raw.category) || current.category || 'task_inherent',
        targetModule: normalizeString(raw.targetModule ?? raw.target_module) || current.targetModule || 'workflow/general',
        impact: normalizeString(raw.impact) || current.impact || 'quality',
        priority: normalizeString(raw.priority) || current.priority || 'P2',
        confidence: normalizeString(raw.confidence) || current.confidence || 'medium',
        rationale: normalizeString(raw.rationale) || current.rationale || '',
        suggestedChange:
          normalizeString(raw.suggestedChange ?? raw.suggested_change) || current.suggestedChange || '',
        evidence,
        // A repeated analysis of the same runId is idempotent: do not inflate occurrences.
        occurrences:
          Math.max(1, Number(current.occurrences || 1)) +
          (runIdList.length === 0 || runIdList.some((id) => !(current.runIds || []).includes(id)) ? 1 : 0),
        runIds: mergedRunIds,
        status: nextStatus,
        updatedAt: now,
      };
      byFingerprint.set(fingerprint, merged);
      updated.push(merged);
      continue;
    }
    const status = PROPOSAL_STATUSES.includes(raw.status) ? raw.status : 'open';
    const created = {
      id: normalizeString(raw.id) || proposalIdForFingerprint(fingerprint),
      fingerprint,
      title: normalizeString(raw.title) || 'Untitled proposal',
      category: normalizeString(raw.category) || 'task_inherent',
      targetModule: normalizeString(raw.targetModule ?? raw.target_module) || 'workflow/general',
      impact: normalizeString(raw.impact) || 'quality',
      priority: normalizeString(raw.priority) || 'P2',
      confidence: normalizeString(raw.confidence) || 'medium',
      rationale: normalizeString(raw.rationale) || '',
      suggestedChange: normalizeString(raw.suggestedChange ?? raw.suggested_change) || '',
      evidence: normalizeStringArray(raw.evidence).slice(0, 20),
      occurrences: Math.max(1, Math.trunc(Number(raw.occurrences) || 1)),
      runIds: [...new Set(runIdList)],
      status,
      createdAt: raw.createdAt || now,
      updatedAt: now,
    };
    byFingerprint.set(fingerprint, created);
    added.push(created);
  }

  const proposals = [...byFingerprint.values()];
  writeProposals(proposals, opts);
  const result = proposals.slice();
  const defineHidden = (key, value) => {
    Object.defineProperty(result, key, {
      value,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  };
  defineHidden('ok', true);
  defineHidden('proposals', result);
  defineHidden('added', added);
  defineHidden('updated', updated);
  defineHidden('addedCount', added.length);
  defineHidden('updatedCount', updated.length);
  defineHidden('total', proposals.length);
  return result;
}

export function updateProposalStatus(id, status, opts = {}) {
  if (!PROPOSAL_STATUSES.includes(status)) {
    throw new Error(
      `Invalid proposal status "${status}". Allowed: ${PROPOSAL_STATUSES.join(', ')}`,
    );
  }
  const proposalsPath = opts.proposalsPath || getProposalsPath(opts);
  const releaseLock = acquireProposalsLock(proposalsPath);
  try {
    return updateProposalStatusUnlocked(id, status, { ...opts, proposalsPath });
  } finally {
    releaseLock();
  }
}

function updateProposalStatusUnlocked(id, status, opts = {}) {
  const proposals = readProposalsStrict(opts);
  const target = normalizeString(id);
  const index = proposals.findIndex(
    (p) =>
      String(p.id || '') === target ||
      normalizeFingerprintInput(p.fingerprint) === normalizeFingerprintInput(target),
  );
  if (index < 0) throw new Error(`Proposal not found: ${id}`);
  const updated = {
    ...proposals[index],
    status,
    updatedAt: new Date().toISOString(),
  };
  proposals[index] = updated;
  writeProposals(proposals, opts);
  return updated;
}

export function backfillArchives(targetDir = process.cwd(), opts = {}) {
  const root = path.resolve(targetDir || process.cwd());
  const archiveRoots = [
    path.join(root, '.super-orch', 'runtime', 'archive'),
    path.join(root, '.ai', 'archive'),
  ];
  const existingRecords = readTelemetryRecords(opts);
  const seenRunIds = new Set(
    existingRecords.map((record) => String(record.runId || '')).filter(Boolean),
  );
  const normalizeArchiveRef = (raw) => {
    const value = String(raw || '').trim();
    if (!value) return null;
    return path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
  };
  const seenArchivePaths = new Set(
    existingRecords.map((record) => normalizeArchiveRef(record.archivePath)).filter(Boolean),
  );
  let scanned = 0;
  let appended = 0;
  let skipped = 0;
  const records = [];
  const toAppend = [];

  for (const archiveRoot of archiveRoots) {
    if (!fs.existsSync(archiveRoot)) continue;
    let entries = [];
    try {
      entries = fs
        .readdirSync(archiveRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      continue;
    }
    for (const archiveName of entries) {
      const archiveAbs = path.join(archiveRoot, archiveName);
      const statePath = path.join(archiveAbs, 'state.json');
      if (!fs.existsSync(statePath)) continue;
      scanned += 1;
      const archiveAbsResolved = normalizeArchiveRef(archiveAbs);
      if (seenArchivePaths.has(archiveAbsResolved)) {
        skipped += 1;
        continue;
      }
      let state = null;
      try {
        const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
        state = JSON.parse(raw);
      } catch {
        skipped += 1;
        continue;
      }
      if (!state || typeof state !== 'object') {
        skipped += 1;
        continue;
      }
      const runId =
        state.runId && String(state.runId).trim()
          ? String(state.runId).trim()
          : `legacy-${archiveName}`;
      if (seenRunIds.has(runId)) {
        skipped += 1;
        continue;
      }
      const normalizedState = {
        ...state,
        runId,
        workflowVersion: state.workflowVersion ?? null,
        workflowCommit: state.workflowCommit ?? null,
      };
      const config = normalizedState.config && typeof normalizedState.config === 'object'
        ? normalizedState.config
        : {};
      const redactValues = Array.isArray(opts.redactValues) ? opts.redactValues : [];
      const analysis = analyzeRunIntrospection(normalizedState, { cwd: root, config, redactValues });
      const record = buildIntrospectRecord(normalizedState, analysis, {
        cwd: root,
        config,
        archivePath: archiveAbs,
        slug: normalizedState.slug || archiveName,
        redactValues,
      });
      const historicalAt =
        normalizedState.finishedAt ||
        normalizedState.updatedAt ||
        normalizedState.startedAt ||
        record?.recordedAt ||
        new Date().toISOString();
      const nextRecord = {
        ...record,
        recordedAt: historicalAt,
      };
      toAppend.push(nextRecord);
      seenRunIds.add(runId);
      seenArchivePaths.add(archiveAbsResolved);
      appended += 1;
      records.push(nextRecord);
    }
  }

  if (toAppend.length > 0) {
    const ledgerPath = opts.ledgerPath || getTelemetryLedgerPath(opts);
    const release = acquireFileLock(ledgerPath);
    try {
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.appendFileSync(
        ledgerPath,
        `${toAppend.map((record) => JSON.stringify(record)).join('\n')}\n`,
        'utf8',
      );
    } finally {
      release();
    }
  }

  return {
    ok: true,
    targetDir: root,
    scanned,
    appended,
    added: appended,
    skipped,
    appendedCount: appended,
    skippedCount: skipped,
    records,
  };
}
