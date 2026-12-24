import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../paths.mjs';

export const CHANGE_MANIFEST_FILE = 'change-manifest.json';

function normalizeRel(filePath) {
  return String(filePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

export function collectFindingLedgerFromState(state) {
  const ledger = [];
  const steps = state?.steps && typeof state.steps === 'object' ? state.steps : {};
  for (const round of [1, 2, 3]) {
    const audit = steps[`audit_${round}`];
    if (!audit || audit.skipped) continue;
    const fix = steps[`fix_${round}`];
    const blockingIds = Array.isArray(audit.blockingIds) ? audit.blockingIds : [];
    const recommendedIds = Array.isArray(audit.recommendedIds) ? audit.recommendedIds : [];
    const missingSet = new Set(Array.isArray(fix?.missingResponseIds) ? fix.missingResponseIds : []);
    for (const id of blockingIds) {
      ledger.push({
        id,
        severity: 'blocking',
        round,
        status: !fix || fix.skipped ? 'open' : missingSet.has(id) ? 'unreported' : 'addressed',
      });
    }
    for (const id of recommendedIds) {
      ledger.push({
        id,
        severity: 'recommended',
        round,
        status: !fix || fix.skipped ? 'open' : 'addressed',
      });
    }
  }
  return ledger;
}

export function buildChangeManifest({
  cwd,
  state = null,
  stage = 'unknown',
  fromRef = null,
  toRef = null,
  changedFiles = [],
  diffFile = null,
  diffTruncated = false,
  diffShards = [],
  diffIndexFile = null,
  verifyInfo = null,
  verifyOk = null,
  now = new Date(),
} = {}) {
  const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();
  const normalizedFiles = [...new Set(
    (Array.isArray(changedFiles) ? changedFiles : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.path))
      .map(normalizeRel)
      .filter(Boolean),
  )].sort();

  const relOrNull = (p) => {
    if (!p) return null;
    const raw = String(p);
    if (!path.isAbsolute(raw)) return normalizeRel(raw);
    const rel = path.relative(resolvedCwd, raw);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return normalizeRel(rel);
    return normalizeRel(raw);
  };

  return {
    schemaVersion: 1,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    stage: String(stage || 'unknown'),
    range: {
      fromRef: fromRef ? String(fromRef) : null,
      toRef: toRef ? String(toRef) : null,
    },
    changedFiles: normalizedFiles,
    changedFileCount: normalizedFiles.length,
    diffFile: relOrNull(diffFile),
    diffTruncated: Boolean(diffTruncated),
    diffShards: (Array.isArray(diffShards) ? diffShards : []).map(relOrNull).filter(Boolean),
    diffIndexFile: relOrNull(diffIndexFile),
    verify: {
      source: verifyInfo?.source || 'none',
      commands: Array.isArray(verifyInfo?.commands) ? verifyInfo.commands.map(String) : [],
      ok: typeof verifyOk === 'boolean' ? verifyOk : null,
    },
    findingLedger: collectFindingLedgerFromState(state),
    artifactPath: getRuntimeRelPath(resolvedCwd, CHANGE_MANIFEST_FILE),
  };
}

export function writeChangeManifest(cwd, options = {}) {
  const manifest = buildChangeManifest({ cwd, ...options });
  const outPath = getRuntimePath(cwd, CHANGE_MANIFEST_FILE);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { path: outPath, relPath: manifest.artifactPath, manifest };
}

export function readChangeManifest(cwd) {
  const filePath = getRuntimePath(cwd, CHANGE_MANIFEST_FILE);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}
