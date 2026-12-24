import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  resolveConfig,
} from '../config.mjs';
import {
  loadState,
  getRunLockPath,
  saveState,
} from '../state.mjs';
import { getRuntimePath } from '../paths.mjs';
import {
  atomicWriteFile,
  buildIntrospectJobId,
  getIntrospectJobsDir,
  readUserConfig,
  setUserConfigValue,
  unsetUserConfigValue,
} from '../introspect/paths.mjs';
import {
  backfillArchives,
  findProposalById,
  findTelemetryRecordByRunId,
  listProposals,
  updateProposalStatus,
} from '../introspect/store.mjs';
import {
  computeRetroSummary,
  getRetroStatus,
  renderRetroSummary,
} from '../introspect/retro.mjs';
import { exportAnonymousIssue } from '../introspect/export-issue.mjs';
import {
  prepareIntrospectJobSnapshot,
  runIntrospectJob,
  spawnIntrospectWorker,
} from '../introspect/worker.mjs';
import {
  analyzeRunIntrospection,
} from '../introspect/analyze.mjs';
import {
  resolveArchiveAbsPath,
  runLayer1Introspection,
} from '../introspect/terminal.mjs';

const RETRO_COMMANDS = new Set([
  'summary',
  'status',
  'run',
  'backfill',
  'proposals',
  'config',
  'export-issue',
  '_worker',
]);

export function printRetroHelp() {
  console.log(`
Super-Orch retro — Lock-free Layer 1/2/3 introspection & self-improvement CLI

USAGE
  super-orch retro [summary] [--last <7d|24h|N>] [--since <date>] [--repo <name>] [--all-repos] [--by-version] [--all] [--json]
  super-orch retro status [--all] [--status <open|accepted|dismissed|implemented>] [--json]
  super-orch retro run [<runId>] [--dir <path>] [--layer 1|2] [--sync] [--force] [--json]
  super-orch retro backfill [--dir <path>] [--json]
  super-orch retro proposals list [--status <status>] [--all] [--json]
  super-orch retro proposals show <id> [--json]
  super-orch retro proposals set <id> <open|accepted|dismissed|implemented> [--json]
  super-orch retro config [list|get <key>|set <key> <value>|unset <key>] [--json]
  super-orch retro export-issue <proposal-id|run-id> [--out <file>] [--json]
  super-orch retro _worker --job <jobDir> [--json]

OPTIONS
  --last <dur>      Relative window (e.g. 7d, 24h, 30m, 60s)
  --since <date>    Only include runs recorded at/after this date
  --repo <name>     Filter runs by repoName
  --all-repos       Aggregate runs across all repositories
  --by-version      Show per-workflow-version breakdown
  --all             Include dismissed proposals (default hides them)
  --status <s>      Filter proposals by status (or use with proposals list)
  --status dismissed explicitly lists dismissed proposals
  --dir <path>      Target workspace directory (default: current directory)
  --layer <1|2>     Layer 1 deterministic (default) or explicit Layer 2 deep introspection
  --sync            Run Layer 2 synchronously instead of detached async
  --force           Overwrite an existing completed Layer 2 job/report
  --out <file>      Write exported anonymous Markdown to file
  --json            Print machine-readable JSON output
  -h, --help        Show this help

NOTES
  - Every command under "retro" is lock-free and never acquires run.lock.
  - User config lives at ~/.super-orch/config.json (keys: introspect, introspectEffort, introspectTimeoutMs, introspectRepoUrl).
  - Default introspect mode is "local": Layer 1 only (0ms/0 token). Use \`super-orch retro config set introspect auto\` to enable Layer 2.
  - Dismissed proposals are hidden from summary/status/proposals list unless --all or --status dismissed is passed.
`.trim());
}

function parseRetroArgs(args = []) {
  const opts = {
    command: null,
    positionals: [],
    json: false,
    help: false,
    dir: null,
    home: null,
    last: null,
    since: null,
    repo: null,
    allRepos: false,
    byVersion: false,
    all: false,
    status: null,
    layer: null,
    sync: false,
    force: false,
    job: null,
    out: null,
    allEvents: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const takeValue = (name) => {
      if (i + 1 >= args.length) throw new Error(`Missing value for ${name}`);
      return args[++i];
    };
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--all-repos') opts.allRepos = true;
    else if (arg === '--by-version') opts.byVersion = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--all-events') opts.allEvents = true;
    else if (arg === '--sync') opts.sync = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--dir') opts.dir = takeValue('--dir');
    else if (arg.startsWith('--dir=')) opts.dir = arg.slice('--dir='.length);
    else if (arg === '--home') opts.home = takeValue('--home');
    else if (arg.startsWith('--home=')) opts.home = arg.slice('--home='.length);
    else if (arg === '--last') opts.last = takeValue('--last');
    else if (arg.startsWith('--last=')) opts.last = arg.slice('--last='.length);
    else if (arg === '--since') opts.since = takeValue('--since');
    else if (arg.startsWith('--since=')) opts.since = arg.slice('--since='.length);
    else if (arg === '--repo') opts.repo = takeValue('--repo');
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length);
    else if (arg === '--status') opts.status = takeValue('--status');
    else if (arg.startsWith('--status=')) opts.status = arg.slice('--status='.length);
    else if (arg === '--layer') opts.layer = takeValue('--layer');
    else if (arg.startsWith('--layer=')) opts.layer = arg.slice('--layer='.length);
    else if (arg === '--job') opts.job = takeValue('--job');
    else if (arg.startsWith('--job=')) opts.job = arg.slice('--job='.length);
    else if (arg === '--out') opts.out = takeValue('--out');
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else opts.positionals.push(arg);
  }
  const first = opts.positionals[0];
  if (first && RETRO_COMMANDS.has(first)) {
    opts.command = first;
    opts.positionals.shift();
  } else if (!first) {
    opts.command = 'summary';
  } else {
    throw new Error(`Unknown retro subcommand: ${first}. Run \`super-orch retro --help\`.`);
  }
  return opts;
}

function resolveBaseDir(cwd, dirOpt) {
  if (!dirOpt) return path.resolve(cwd || process.cwd());
  return path.isAbsolute(dirOpt) ? path.resolve(dirOpt) : path.resolve(cwd || process.cwd(), dirOpt);
}

function collectRetroRedactValues(baseDir) {
  const candidates = [
    getRuntimePath(baseDir, 'live-inputs.local.env'),
    path.join(baseDir, '.super-orch', 'live-tests', 'local', 'profiles.local.env'),
    path.join(baseDir, '.live-tests', 'local', 'profiles.local.env'),
  ];
  const values = [];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      for (const line of raw.split(/\r?\n/)) {
        const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!match || /^ACK_/i.test(match[1])) continue;
        const value = match[2].trim().replace(/^["']|["']$/g, '');
        if (value.length >= 4 && !/^(?:1|true|false|yes|no|on|off)$/i.test(value)) values.push(value);
      }
    } catch {
      // best-effort local secret collection
    }
  }
  return [...new Set(values)];
}

function hasLiveRunLock(baseDir) {
  try {
    return fs.existsSync(getRunLockPath(baseDir));
  } catch {
    return false;
  }
}

function parseLayer(value) {
  const cleaned = String(value ?? '1').trim().toLowerCase();
  if (cleaned === '1' || cleaned === 'layer1' || cleaned === 'layer-1') return 1;
  if (cleaned === '2' || cleaned === 'layer2' || cleaned === 'layer-2') return 2;
  throw new Error(`Invalid --layer value "${value}" (expected 1 or 2)`);
}

function safeParseStateFile(statePath) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function resolveRetroRunTarget(runId, baseDir, homeDir) {
  if (!runId) {
    const state = loadState(baseDir);
    if (!state) throw new Error(`No .super-orch/runtime/state.json (or .ai/state.json) found in ${baseDir}`);
    return {
      state,
      baseDir,
      isArchive: false,
      introspectPath: getRuntimePath(baseDir, 'introspect.json'),
      archiveAbsPath: resolveArchiveAbsPath(baseDir, state),
      resolvedRunId: state.runId || null,
    };
  }
  const targetId = String(runId).trim();
  const record = findTelemetryRecordByRunId(targetId, { homeDir });
  if (record?.archivePath) {
    const archiveAbs = path.isAbsolute(record.archivePath)
      ? path.resolve(record.archivePath)
      : path.resolve(baseDir, record.archivePath);
    const statePath = path.join(archiveAbs, 'state.json');
    if (fs.existsSync(statePath)) {
      const state = safeParseStateFile(statePath);
      if (state) {
        return {
          state: { ...state, runId: state.runId || targetId },
          baseDir,
          isArchive: true,
          archiveAbsPath: archiveAbs,
          introspectPath: path.join(archiveAbs, 'introspect.json'),
          resolvedRunId: state.runId || targetId,
          sourceRepoName: record.repoName || null,
          sourceRepoHash: record.repoHash || null,
        };
      }
    }
  }
  const archiveRoots = [
    path.join(baseDir, '.super-orch', 'runtime', 'archive'),
    path.join(baseDir, '.ai', 'archive'),
  ];
  for (const root of archiveRoots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch {
      continue;
    }
    for (const name of entries) {
      const archiveAbs = path.join(root, name);
      const statePath = path.join(archiveAbs, 'state.json');
      if (!fs.existsSync(statePath)) continue;
      const state = safeParseStateFile(statePath);
      if (!state) continue;
      const stateRunId = state.runId && String(state.runId).trim() ? String(state.runId).trim() : null;
      if (stateRunId === targetId || (!stateRunId && `legacy-${name}` === targetId)) {
        return {
          state: { ...state, runId: stateRunId || targetId },
          baseDir,
          isArchive: true,
          archiveAbsPath: archiveAbs,
          introspectPath: path.join(archiveAbs, 'introspect.json'),
          resolvedRunId: stateRunId || targetId,
        };
      }
    }
  }
  const activeState = loadState(baseDir);
  if (
    activeState &&
    (String(activeState.runId || '') === targetId ||
      (!activeState.runId && `legacy-${path.basename(baseDir)}` === targetId))
  ) {
    return {
      state: { ...activeState, runId: activeState.runId || targetId },
      baseDir,
      isArchive: false,
      introspectPath: getRuntimePath(baseDir, 'introspect.json'),
      archiveAbsPath: resolveArchiveAbsPath(baseDir, activeState),
      resolvedRunId: activeState.runId || targetId,
    };
  }
  throw new Error(`Run not found: ${targetId}`);
}

function buildRetroConfig(baseDir, state, homeDir) {
  const saved = state?.config && typeof state.config === 'object' ? state.config : {};
  const userCfg = readUserConfig({ homeDir });
  const merged = { ...saved };
  for (const key of ['introspect', 'introspectEffort', 'introspectTimeoutMs', 'introspectRepoUrl']) {
    if (Object.prototype.hasOwnProperty.call(userCfg, key) && userCfg[key] !== undefined) {
      merged[key] = userCfg[key];
    }
  }
  try {
    return resolveConfig(baseDir, merged);
  } catch {
    return { ...DEFAULT_CONFIG, ...merged };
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

function inferRepoRootFromArchive(archiveAbsPath, fallbackBaseDir) {
  if (!archiveAbsPath) return fallbackBaseDir;
  const normalized = path.resolve(archiveAbsPath).replace(/\\/g, '/');
  const markers = ['/.super-orch/runtime/archive/', '/.ai/archive/'];
  for (const marker of markers) {
    const idx = normalized.indexOf(marker);
    if (idx > 0) return path.resolve(normalized.slice(0, idx));
  }
  return fallbackBaseDir;
}

function renderStatusText(status) {
  const lines = [];
  lines.push(`Super-Orch Retro Status (home=${status.home})`);
  lines.push(
    `Ledger: ${status.ledgerExists ? `${status.totalRuns} run(s)` : 'not created yet'} · jobs=${status.jobs.total} (pending=${status.jobs.pending}, running=${status.jobs.running || 0}, done=${status.jobs.done}, failed=${status.jobs.failed}) · reports=${status.reports.count}`,
  );
  lines.push(
    `Config: introspect=${status.effectiveIntrospect} · userConfig=${JSON.stringify(status.userConfig || {})}`,
  );
  if (status.latestRun) {
    const r = status.latestRun;
    lines.push(
      `Latest run: ${r.runId || 'n/a'} status=${r.status || 'n/a'} health=${r.healthScore ?? 'n/a'} repo=${r.repoName || 'n/a'} at=${r.recordedAt || 'n/a'}`,
    );
  }
  if (status.jobs.recent?.length > 0) {
    lines.push('Recent Layer 2 jobs:');
    for (const job of status.jobs.recent) {
      lines.push(
        `  - ${job.jobId} status=${job.status}${job.reportPath ? ` report=${job.reportPath}` : ''}${job.error ? ` error=${job.error}` : ''}`,
      );
    }
  }
  lines.push(
    `Proposals: visible=${status.proposalCounts.visible} · open=${status.proposalCounts.open} · accepted=${status.proposalCounts.accepted} · implemented=${status.proposalCounts.implemented} · dismissed=${status.proposalCounts.dismissed}${status.proposalCounts.hiddenDismissed ? ` (hiddenDismissed=${status.proposalCounts.hiddenDismissed})` : ''}`,
  );
  for (const item of status.proposals || []) {
    lines.push(
      `  - [${item.priority || 'P2'}/${item.status || 'open'}×${item.occurrences ?? 1}] ${item.id || 'n/a'} ${item.title || '(untitled)'} (target=${item.targetModule || 'workflow/general'})`,
    );
  }
  return lines.join('\n');
}

function renderProposalsText(proposals, { all = false, status = null } = {}) {
  const lines = [];
  lines.push(
    `Proposals (${proposals.length}${status ? `, status=${status}` : ''}${all ? ', includeDismissed=true' : ''}):`,
  );
  if (proposals.length === 0) {
    lines.push('  (none)');
    return lines.join('\n');
  }
  for (const p of proposals) {
    lines.push(
      `- ${p.id} [${p.priority || 'P2'}/${p.status || 'open'}×${p.occurrences ?? 1}] ${p.title}`,
    );
    lines.push(
      `  category=${p.category || 'n/a'} · impact=${p.impact || 'n/a'} · target=${p.targetModule || 'workflow/general'} · confidence=${p.confidence || 'n/a'}`,
    );
    if (p.rationale) lines.push(`  rationale: ${p.rationale}`);
    if (p.suggestedChange) lines.push(`  suggestedChange: ${p.suggestedChange}`);
    if (Array.isArray(p.evidence) && p.evidence.length > 0) {
      lines.push(`  evidence: ${p.evidence.join('; ')}`);
    }
  }
  return lines.join('\n');
}

function parseConfigValue(key, rawValue) {
  if (key === 'introspectTimeoutMs') {
    const n = Number(rawValue);
    if (!Number.isInteger(n) || n < 100) {
      throw new Error(
        `Invalid numeric value for ${key}: ${rawValue} (expected integer >= 100)`,
      );
    }
    return n;
  }
  return String(rawValue);
}

export async function handleRetroCli(args = [], cwd = process.cwd(), deps = {}) {
  let opts;
  try {
    opts = parseRetroArgs(args);
  } catch (err) {
    console.error(`[Super-Orch retro Error] ${err.message}`);
    process.exitCode = 1;
    return null;
  }
  if (opts.help) {
    printRetroHelp();
    return null;
  }
  const baseDir = resolveBaseDir(cwd, opts.dir);
  const homeDir = opts.home || deps.homeDir || undefined;
  const json = Boolean(opts.json);
  const printJson = (value) => console.log(JSON.stringify(value, null, 2));

  try {
    if (opts.command === '_worker') {
      const jobDir = opts.job || opts.positionals[0];
      if (!jobDir) throw new Error('Missing --job <jobDir> for _worker');
      const runner = deps.runIntrospectJob || runIntrospectJob;
      const res = await runner(
        path.isAbsolute(jobDir) ? jobDir : path.resolve(baseDir, jobDir),
        { homeDir, opencodeRunner: deps.opencodeRunner },
      );
      if (json) printJson(res);
      else {
        console.log(
          `Introspect worker ${res.status}${res.reportPath ? ` · report=${res.reportPath}` : ''}${res.error ? ` · error=${res.error}` : ''}`,
        );
      }
      return res;
    }

    if (opts.command === 'summary') {
      const summary = computeRetroSummary({
        cwd: baseDir,
        homeDir,
        last: opts.last,
        since: opts.since,
        repo: opts.repo,
        allRepos: opts.allRepos,
        byVersion: opts.byVersion,
        all: opts.all,
        status: opts.status,
        allEvents: opts.allEvents,
      });
      if (json) printJson(summary);
      else console.log(renderRetroSummary(summary));
      return summary;
    }

    if (opts.command === 'status') {
      const status = getRetroStatus({
        homeDir,
        all: opts.all,
        status: opts.status,
      });
      if (json) printJson(status);
      else console.log(renderStatusText(status));
      return status;
    }

    if (opts.command === 'run') {
      const runId = opts.positionals[0] || null;
      const layer = parseLayer(opts.layer);
      const resolved = resolveRetroRunTarget(runId, baseDir, homeDir);
      const state = resolved.state;
      const runLabel = resolved.resolvedRunId || runId || `legacy-${path.basename(baseDir)}`;
      if (!state.runId) state.runId = runLabel;
      const config = buildRetroConfig(baseDir, state, homeDir);
      const sourceBaseDir = resolved.isArchive
        ? inferRepoRootFromArchive(resolved.archiveAbsPath, baseDir)
        : baseDir;
      const retroRedactValues = collectRetroRedactValues(sourceBaseDir);
      if (layer === 1) {
        const layer1Fn = deps.runLayer1Introspection || runLayer1Introspection;
        const result = await layer1Fn({
          cwd: sourceBaseDir,
          state,
          config,
          redactValues: retroRedactValues,
          homeDir,
          introspectPath: resolved.introspectPath,
          archivePath: resolved.archiveAbsPath || null,
          updateState: true,
          repoName: resolved.sourceRepoName || null,
          repoHash: resolved.sourceRepoHash || null,
        });
        if (!resolved.isArchive && state.status !== 'running' && !hasLiveRunLock(baseDir)) {
          try {
            saveState(baseDir, state);
          } catch {
            // state persistence is best-effort for lock-free retro run
          }
        }
        const out = {
          ok: true,
          layer: 1,
          mode: 'layer1',
          runId: state.runId || runLabel,
          dir: baseDir,
          resolvedDir: resolved.isArchive ? resolved.archiveAbsPath : path.dirname(resolved.introspectPath),
          introspectPath: result.introspectPath,
          introspectWritten: Boolean(result.introspectWrite?.ok),
          ledgerPath: result.ledgerPath,
          appended: Boolean(result.appended),
          duplicate: Boolean(result.duplicate),
          status: state.status || result.analysis.status || null,
          healthScore: result.analysis.healthScore,
          anomalyCount: result.analysis.anomalies?.length || 0,
          anomalies: result.analysis.anomalies || [],
          deepTrigger: result.analysis.deepTrigger,
        };
        if (json) printJson(out);
        else {
          console.log(
            `Layer 1 introspection ${out.appended ? 'recorded' : out.duplicate ? 'unchanged (duplicate skipped)' : 'processed'}: runId=${out.runId} status=${out.status} healthScore=${out.healthScore}/100 anomalies=${out.anomalyCount}${out.deepTrigger?.shouldRun ? ` (deepTrigger=${(out.deepTrigger.reasons || []).join(',')})` : ''}`,
          );
          console.log(
            `- introspect.json: ${out.introspectPath}${out.introspectWritten ? '' : ' (write failed)'}`,
          );
          console.log(`- ledger: ${out.ledgerPath}`);
        }
        return out;
      }

      // Explicit Layer 2 (bypasses the global 'local' default).
      const jobId = String(state.runId || runLabel);
      const safeJobId = buildIntrospectJobId(jobId, state.deltaCycle || 0);
      const jobDir = path.join(getIntrospectJobsDir({ homeDir }), safeJobId);
      const existingJobPath = path.join(jobDir, 'job.json');
      if (fs.existsSync(existingJobPath)) {
        const existingJob = safeParseStateFile(existingJobPath);
        const liveRunning =
          existingJob?.status === 'running' &&
          Number.isInteger(existingJob.pid) &&
          isPidAlive(existingJob.pid);
        if (opts.force && liveRunning) {
          throw new Error(
            `Layer 2 introspection job ${safeJobId} is currently running (pid ${existingJob.pid}). Wait for it to finish before using --force.`,
          );
        }
        if (!opts.force && existingJob && ['done', 'pending', 'running'].includes(existingJob.status)) {
          const isStaleRunning =
            existingJob.status === 'running' &&
            Number.isInteger(existingJob.pid) &&
            !isPidAlive(existingJob.pid);
          if (!isStaleRunning) {
            const skipped = {
              ok: true,
              layer: 2,
              mode: 'skipped',
              skipped: true,
              reason: `already_${existingJob.status}`,
              jobId: safeJobId,
              jobDir,
              status: existingJob.status,
              reportPath: existingJob.reportPath || null,
              reportJsonPath: existingJob.reportJsonPath || null,
            };
            if (json) printJson(skipped);
            else {
              console.log(
                `Layer 2 introspection already ${existingJob.status} for ${safeJobId} (use --force to re-run)${skipped.reportPath ? ` · report=${skipped.reportPath}` : ''}`,
              );
            }
            return skipped;
          }
        }
      }
      const configForLayer2 = { ...config, introspect: 'always' };
      const analysis = analyzeRunIntrospection(state, {
        cwd: sourceBaseDir,
        config: configForLayer2,
        redactValues: retroRedactValues,
      });
      const snapshotParams = {
        cwd: sourceBaseDir,
        state,
        analysis,
        archiveAbsPath: resolved.archiveAbsPath || null,
        config: configForLayer2,
        redactValues: retroRedactValues,
        homeDir,
        artifactsSourceDir: resolved.isArchive ? resolved.archiveAbsPath : null,
        repoName: resolved.sourceRepoName || null,
      };
      const snapshot = deps.prepareIntrospectJobSnapshot
        ? await deps.prepareIntrospectJobSnapshot(snapshotParams)
        : prepareIntrospectJobSnapshot(snapshotParams);
      if (opts.sync) {
        const runner = deps.runIntrospectJob || runIntrospectJob;
        const res = await runner(snapshot.jobDir, {
          homeDir,
          opencodeRunner: deps.opencodeRunner,
        });
        const out = {
          ok: Boolean(res.ok),
          layer: 2,
          mode: 'sync',
          jobId: snapshot.jobId,
          jobDir: snapshot.jobDir,
          status: res.status,
          reportPath: res.reportPath || null,
          reportJsonPath: res.reportJsonPath || null,
          error: res.error || null,
          result: res,
        };
        if (json) printJson(out);
        else {
          console.log(
            `Layer 2 introspection sync finished: jobId=${snapshot.jobId} status=${res.status}${res.reportPath ? ` report=${res.reportPath}` : ''}${res.error ? ` error=${res.error}` : ''}`,
          );
          console.log('Check dashboard with `super-orch retro status`.');
        }
        if (!res.ok) process.exitCode = 1;
        return out;
      }
      const spawnFn = deps.spawnIntrospectWorker || spawnIntrospectWorker;
      spawnFn(snapshot.jobDir, { homeDir });
      const out = {
        ok: true,
        layer: 2,
        mode: 'async',
        jobId: snapshot.jobId,
        jobDir: snapshot.jobDir,
        status: 'pending',
        hint: 'super-orch retro status',
      };
      if (json) printJson(out);
      else {
        console.log(`Layer 2 introspection job queued: jobId=${snapshot.jobId}`);
        console.log(`- jobDir: ${snapshot.jobDir}`);
        console.log('Check progress with `super-orch retro status`.');
      }
      return out;
    }

    if (opts.command === 'backfill') {
      const result = backfillArchives(baseDir, {
        homeDir,
        redactValues: collectRetroRedactValues(baseDir),
      });
      if (json) printJson(result);
      else {
        console.log(
          `Backfill complete: scanned=${result.scanned}, appended=${result.appended}, skipped=${result.skipped} (dir=${result.targetDir})`,
        );
      }
      return result;
    }

    if (opts.command === 'proposals') {
      const sub = opts.positionals[0] || 'list';
      if (sub === 'list') {
        const status = opts.status || null;
        const includeDismissed = Boolean(opts.all || status === 'dismissed');
        const proposals = listProposals({ homeDir, status, includeDismissed });
        if (json) printJson(proposals);
        else console.log(renderProposalsText(proposals, { all: opts.all, status }));
        return proposals;
      }
      if (sub === 'show') {
        const id = opts.positionals[1];
        if (!id) throw new Error('Missing <id> for proposals show');
        const proposal = findProposalById(id, { homeDir });
        if (!proposal) throw new Error(`Proposal not found: ${id}`);
        if (json) printJson(proposal);
        else console.log(renderProposalsText([proposal], { all: true }));
        return proposal;
      }
      if (sub === 'set') {
        const id = opts.positionals[1];
        const status = opts.positionals[2];
        if (!id || !status) throw new Error('Usage: proposals set <id> <open|accepted|dismissed|implemented>');
        const updated = updateProposalStatus(id, status, { homeDir });
        const out = { ok: true, ...updated, proposal: updated };
        if (json) printJson(out);
        else console.log(`Proposal ${updated.id} status -> ${updated.status}`);
        return out;
      }
      throw new Error(`Unknown proposals subcommand: ${sub}`);
    }

    if (opts.command === 'config') {
      const sub = opts.positionals[0] || 'list';
      if (sub === 'list') {
        const cfg = readUserConfig({ homeDir });
        if (json) printJson(cfg);
        else {
          const keys = Object.keys(cfg);
          if (keys.length === 0) console.log('(empty user config)');
          else for (const key of keys) console.log(`${key}=${typeof cfg[key] === 'string' ? cfg[key] : JSON.stringify(cfg[key])}`);
        }
        return cfg;
      }
      if (sub === 'get') {
        const key = opts.positionals[1];
        if (!key) throw new Error('Missing <key> for config get');
        const cfg = readUserConfig({ homeDir });
        if (!Object.prototype.hasOwnProperty.call(cfg, key)) {
          throw new Error(`Config key not set: ${key}`);
        }
        if (json) printJson({ key, value: cfg[key] });
        else console.log(typeof cfg[key] === 'string' ? cfg[key] : JSON.stringify(cfg[key]));
        return cfg[key];
      }
      if (sub === 'set') {
        const key = opts.positionals[1];
        const rawValue = opts.positionals.slice(2).join(' ');
        if (!key || rawValue === '') throw new Error('Usage: config set <key> <value>');
        const value = parseConfigValue(key, rawValue);
        const cfg = setUserConfigValue(key, value, { homeDir });
        if (json) printJson(cfg);
        else console.log(`Set ${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
        return cfg;
      }
      if (sub === 'unset') {
        const key = opts.positionals[1];
        if (!key) throw new Error('Missing <key> for config unset');
        const cfg = unsetUserConfigValue(key, { homeDir });
        if (json) printJson(cfg);
        else console.log(`Unset ${key}`);
        return cfg;
      }
      throw new Error(`Unknown config subcommand: ${sub}`);
    }

    if (opts.command === 'export-issue') {
      const id = opts.positionals[0];
      if (!id) throw new Error('Missing <proposal-id|run-id> for export-issue');
      const userCfg = readUserConfig({ homeDir });
      const exported = exportAnonymousIssue(id, {
        homeDir,
        cwd: baseDir,
        repoUrl: userCfg.introspectRepoUrl || undefined,
        redactValues: collectRetroRedactValues(baseDir),
      });
      let outPath = null;
      if (opts.out) {
        outPath = path.isAbsolute(opts.out) ? path.resolve(opts.out) : path.resolve(cwd || process.cwd(), opts.out);
        atomicWriteFile(outPath, exported.markdown);
      }
      const payload = { ...exported, outPath };
      if (json) {
        printJson(payload);
      } else {
        if (outPath) {
          console.log(`Anonymous issue Markdown written to ${outPath}`);
          console.log(`Prefilled GitHub Issue URL: ${exported.url}`);
          console.log(exported.reminder);
        } else {
          console.log(exported.markdown);
          console.log('');
          console.log(`Prefilled GitHub Issue URL: ${exported.url}`);
          console.log(exported.reminder);
        }
      }
      return payload;
    }

    throw new Error(`Unknown retro subcommand: ${opts.command}`);
  } catch (err) {
    if (json) printJson({ ok: false, error: err?.message || String(err) });
    else console.error(`[Super-Orch retro Error] ${err?.message || String(err)}`);
    process.exitCode = 1;
    return null;
  }
}
