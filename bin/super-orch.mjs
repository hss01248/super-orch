#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { mergeResumeConfig, resolveConfig } from '../src/config.mjs';
import { initLiveTestsScaffold } from '../src/live-assets.mjs';
import {
  acquireRunLock,
  createLogger,
  ensureAiDir,
  loadState,
  releaseRunLock,
  saveState,
} from '../src/state.mjs';
import { LIVE_CASES_TEMPLATE, PLAN_TEMPLATE, PRD_TEMPLATE, PROMPTS } from '../src/prompts.mjs';
import { resolvePrdSourcePath } from '../src/prd.mjs';
import { createOrcaClient, stripStatusPrefix } from '../src/runners/orca.mjs';
import { runAgyInteractive, runAgyPrint } from '../src/runners/agy.mjs';
import { runOpencode } from '../src/runners/opencode.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import {
  evaluateLiveCoverage,
  inspectLiveVerificationPlan,
  releaseAllActiveResourceLocks,
  resolveLiveCasesFile,
} from '../src/live-verify.mjs';
import { killActiveChildren } from '../src/retry.mjs';
import {
  collectArchiveStats,
  computeRunStats,
  renderHistoricalStats,
  renderStatsTables,
} from '../src/stats.mjs';
import {
  cancelBtwBundle,
  getBtwStatus,
  listBtwBundles,
  submitBtwBundle,
  validateBtwBundle,
} from '../src/btw.mjs';

function parseArgs(argv) {
  const opts = {
    help: false,
    fromPlan: false,
    fromPrd: null,
    resume: false,
    force: false,
    ignoreSavedConfig: false,
    spawn: false,
    initPlan: false,
    initPrd: false,
    initLive: false,
    status: false,
    stats: false,
    task: '',
    verify: undefined,
    noVerify: undefined,
    neoModel: undefined,
    neoEffort: undefined,
    coderModel: undefined,
    coderEffort: undefined,
    rounds: undefined,
    verifyRetries: undefined,
    maxReplans: undefined,
    maxTransientRetries: undefined,
    stepTimeoutMs: undefined,
    idleTimeoutMs: undefined,
    keepWip: undefined,
    maxAuditRounds: undefined,
    strictAudit: undefined,
    forceAudit2: undefined,
    liveVerify: undefined,
    maxLiveFixRounds: undefined,
    liveVerifyGate: undefined,
    postLiveAudit: undefined,
    liveVerifyTimeoutMs: undefined,
    liveCasesFile: undefined,
    liveHumanWaitTimeoutMs: undefined,
    liveTestsDir: undefined,
    liveAutoPromote: undefined,
    liveAssetRoots: {},
    liveFixtureMaxBytes: undefined,
    noStandalone: false,
    report: undefined,
    archive: undefined,
    reportDir: undefined,
    prd: undefined,
    prdDir: undefined,
    prdGate: undefined,
    slug: undefined,
    verbose: undefined,
    title: 'Super-Orch',
  };

  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--from-plan') opts.fromPlan = true;
    else if (arg === '--from-prd') {
      if (!argv[i + 1]) throw new Error('Missing value for --from-prd <path>');
      opts.fromPrd = argv[++i];
    }
    else if (arg === '--resume') opts.resume = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--ignore-saved-config') opts.ignoreSavedConfig = true;
    else if (arg === '--spawn') opts.spawn = true;
    else if (arg === '--init-plan') opts.initPlan = true;
    else if (arg === '--init-prd') opts.initPrd = true;
    else if (arg === '--init-live') opts.initLive = true;
    else if (arg === '--status') opts.status = true;
    else if (arg === '--stats') opts.stats = true;
    else if (arg === '--no-verify') opts.noVerify = true;
    else if (arg === '--keep-wip') opts.keepWip = true;
    else if (arg === '--strict-audit') opts.strictAudit = true;
    else if (arg === '--no-strict-audit') opts.strictAudit = false;
    else if (arg === '--force-audit-2') opts.forceAudit2 = true;
    else if (arg === '--no-force-audit-2') opts.forceAudit2 = false;
    else if (arg === '--live-verify') opts.liveVerify = true;
    else if (arg === '--no-live-verify') opts.liveVerify = false;
    else if (arg === '--post-live-audit') opts.postLiveAudit = true;
    else if (arg === '--no-post-live-audit') opts.postLiveAudit = false;
    else if (arg === '--live-promote') opts.liveAutoPromote = true;
    else if (arg === '--no-live-promote') opts.liveAutoPromote = false;
    else if (arg === '--no-standalone') opts.noStandalone = true;
    else if (arg === '--no-report') opts.report = false;
    else if (arg === '--no-archive') opts.archive = false;
    else if (arg === '--no-report-dir') opts.reportDir = null;
    else if (arg === '--prd-dir' && argv[i + 1]) opts.prdDir = argv[++i];
    else if (arg === '--no-prd-dir') opts.prdDir = null;
    else if (arg === '--no-prd') opts.prd = false;
    else if (arg === '--prd-gate') opts.prdGate = 'always';
    else if (arg === '--no-prd-gate') opts.prdGate = 'never';
    else if (arg === '--no-replan') opts.maxReplans = 0;
    else if (arg === '--verbose' || arg === '-v') opts.verbose = true;
    else if (arg === '--task' && argv[i + 1]) opts.task = argv[++i];
    else if (arg === '--verify' && argv[i + 1]) opts.verify = argv[++i];
    else if (arg === '--neo-model' && argv[i + 1]) opts.neoModel = argv[++i];
    else if (arg === '--neo-effort' && argv[i + 1]) opts.neoEffort = argv[++i];
    else if (arg === '--coder-model' && argv[i + 1]) opts.coderModel = argv[++i];
    else if (arg === '--coder-effort' && argv[i + 1]) opts.coderEffort = argv[++i];
    else if (arg === '--rounds' && argv[i + 1]) opts.rounds = Number(argv[++i]);
    else if (arg === '--verify-retries' && argv[i + 1]) opts.verifyRetries = Number(argv[++i]);
    else if (arg === '--max-replans' && argv[i + 1]) opts.maxReplans = Number(argv[++i]);
    else if (arg === '--max-audit-rounds' && argv[i + 1]) opts.maxAuditRounds = Number(argv[++i]);
    else if (arg === '--max-retries' && argv[i + 1]) opts.maxTransientRetries = Number(argv[++i]);
    else if (arg === '--max-live-fix-rounds' && argv[i + 1]) opts.maxLiveFixRounds = Number(argv[++i]);
    else if (arg === '--live-verify-gate' && argv[i + 1]) opts.liveVerifyGate = argv[++i];
    else if (arg === '--live-verify-timeout' && argv[i + 1]) opts.liveVerifyTimeoutMs = Number(argv[++i]) * 1000;
    else if (arg === '--live-cases-file' && argv[i + 1]) opts.liveCasesFile = argv[++i];
    else if (arg === '--live-tests-dir' && argv[i + 1]) opts.liveTestsDir = argv[++i];
    else if (arg === '--live-asset-root' && argv[i + 1]) {
      const raw = argv[++i];
      const eq = raw.indexOf('=');
      if (eq <= 0 || eq === raw.length - 1) {
        throw new Error('Invalid --live-asset-root value (expected name=path)');
      }
      const name = raw.slice(0, eq).trim();
      const value = raw.slice(eq + 1).trim();
      if (!name || !/^[A-Za-z0-9_.-]+$/.test(name) || !value) {
        throw new Error('Invalid --live-asset-root value (expected name=path)');
      }
      opts.liveAssetRoots[name] = value;
    }
    else if (arg === '--live-fixture-max-bytes' && argv[i + 1]) {
      opts.liveFixtureMaxBytes = Number(argv[++i]);
    }
    else if (arg === '--live-human-wait-timeout' && argv[i + 1]) {
      opts.liveHumanWaitTimeoutMs = Number(argv[++i]) * 1000;
    }
    else if (arg === '--step-timeout' && argv[i + 1]) opts.stepTimeoutMs = Number(argv[++i]) * 1000;
    else if (arg === '--idle-timeout' && argv[i + 1]) opts.idleTimeoutMs = Number(argv[++i]) * 1000;
    else if (arg === '--report-dir' && argv[i + 1]) opts.reportDir = argv[++i];
    else if (arg === '--slug' && argv[i + 1]) opts.slug = argv[++i];
    else if (arg === '--title' && argv[i + 1]) opts.title = argv[++i];
    else if (!arg.startsWith('-')) positionals.push(arg);
    else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!opts.task && positionals.length > 0) {
    opts.task = positionals.join(' ');
  }
  if (opts.fromPrd && (opts.fromPlan || opts.task)) {
    throw new Error('--from-prd cannot be combined with --from-plan or --task.');
  }
  if (opts.fromPrd && opts.prd === false) {
    throw new Error('Cannot run --from-prd: --from-prd cannot be combined with --no-prd.');
  }
  return opts;
}

function printBtwHelp() {
  console.log(`
Super-Orch btw — Mid-run steering mailbox (/super-orch-btw backend CLI, lock-free)

USAGE
  super-orch btw status [--json]                  Show backend liveness, state summary, inbox queue, effective baseline paths, recent results
  super-orch btw validate --dir <path> [--json]   Run 0ms Shift-Left validation on a staged change bundle
  super-orch btw submit --dir <path> [--json]     Validate and atomically enqueue a change bundle into .ai/btw/inbox/
  super-orch btw list [--json]                    List pending inbox bundles and recent processed/results records
  super-orch btw cancel <id> [--json]             Cancel a still-queued bundle in .ai/btw/inbox/ (fails if consumed/not found)

OPTIONS
  --dir <path>   Bundle directory containing manifest.json (+ delta.md/plan.md/prd.md/cases.md)
  --json         Print machine-readable JSON output
  -h, --help     Show this help

NOTES
  - Commands under "btw" never acquire .ai/run.lock and can run concurrently with an active pipeline.
  - changeType: note_only | patch_tests | delta_implement | rollback_and_redo.
  - submit returns id, changeType, summary, backendRunning, currentStep, effectiveAfterStep, queuedCount and cancelCommand.
`.trim());
}

function parseBtwArgs(args) {
  const opts = { command: null, dir: null, id: null, json: false, help: false };
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--dir') {
      if (!args[i + 1]) throw new Error('Missing value for --dir <path>');
      opts.dir = args[++i];
    } else if (arg.startsWith('--dir=')) {
      opts.dir = arg.slice('--dir='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length > 0) opts.command = positionals.shift();
  if (opts.command === 'cancel' && positionals.length > 0 && !opts.id) opts.id = positionals.shift();
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument: ${positionals.join(' ')}`);
  }
  return opts;
}

function printBtwStatusText(status) {
  const lines = [];
  lines.push(`Backend: ${status.backendRunning ? `running (pid ${status.runLock?.pid ?? 'unknown'})` : 'not running'}`);
  lines.push(
    `State: ${status.state?.exists ? `status=${status.state.status || 'n/a'} currentStep=${status.state.currentStep || 'n/a'} steeringCount=${status.state.steeringCount || 0} deltaCycle=${status.state.deltaCycle || 0}` : 'no .ai/state.json'}`,
  );
  lines.push(`Pending inbox: ${status.pendingCount}${status.pendingBundles?.length ? ` (${status.pendingBundles.map((b) => `${b.id}:${b.changeType || '?'}`).join(', ')})` : ''}`);
  lines.push(`Effective baseline plan: ${status.effectiveBaselinePaths.plan}`);
  lines.push(`Effective baseline prd: ${status.effectiveBaselinePaths.prd}`);
  lines.push(`Effective baseline cases: ${status.effectiveBaselinePaths.cases}`);
  if (status.recentResults?.length > 0) {
    lines.push('Recent results:');
    for (const r of status.recentResults.slice(0, 5)) {
      lines.push(
        `  - ${r.id || 'n/a'} [${r.action || r.effectiveChangeType || r.changeType || 'n/a'}] ${r.at || ''} merged=${(r.mergedIds || []).join(',') || 'n/a'}${r.error ? ` error=${r.error}` : ''}`,
      );
    }
  } else {
    lines.push('Recent results: none');
  }
  return lines.join('\n');
}

async function handleBtwCli(args, cwd) {
  let opts;
  try {
    opts = parseBtwArgs(args);
  } catch (err) {
    console.error(`[Super-Orch btw Error] ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (opts.help || !opts.command) {
    printBtwHelp();
    if (!opts.help && !opts.command) process.exitCode = 1;
    return;
  }
  try {
    if (opts.command === 'status') {
      const status = getBtwStatus(cwd);
      if (opts.json) console.log(JSON.stringify(status, null, 2));
      else console.log(printBtwStatusText(status));
      return;
    }
    if (opts.command === 'list') {
      const listed = listBtwBundles(cwd);
      if (opts.json) {
        console.log(JSON.stringify(listed, null, 2));
      } else {
        console.log(`Pending (${listed.pending.length}):`);
        for (const b of listed.pending) {
          console.log(`  - ${b.id} [${b.changeType || '?'}] ${b.summary || ''}`);
        }
        console.log(`Processed (${listed.processed.length}):`);
        for (const b of listed.processed) {
          console.log(`  - ${b.id} [${b.manifest?.changeType || '?'}] ${b.summary || ''}`);
        }
        console.log(`Recent results (${listed.results.length}):`);
        for (const r of listed.results.slice(0, 10)) {
          console.log(`  - ${r.id || 'n/a'} [${r.action || r.effectiveChangeType || r.status || 'n/a'}] ${r.at || ''}`);
        }
      }
      return;
    }
    if (opts.command === 'validate') {
      if (!opts.dir) throw new Error('Missing --dir <path> for btw validate');
      const result = validateBtwBundle(cwd, opts.dir);
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              ok: result.ok,
              valid: result.valid,
              errors: result.errors,
              warnings: result.warnings,
              changeType: result.changeType,
              summary: result.summary,
            },
            null,
            2,
          ),
        );
      } else if (result.valid) {
        console.log(`Valid bundle (changeType=${result.changeType}).`);
        for (const w of result.warnings || []) console.log(`Warning: ${w}`);
      } else {
        console.error('Invalid bundle:');
        for (const err of result.errors || []) console.error(`  - ${err}`);
        for (const w of result.warnings || []) console.error(`Warning: ${w}`);
      }
      if (!result.valid) process.exitCode = 1;
      return;
    }
    if (opts.command === 'submit') {
      if (!opts.dir) throw new Error('Missing --dir <path> for btw submit');
      const result = submitBtwBundle(cwd, opts.dir, { source: 'cli' });
      if (!result.ok) {
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.error('Submit failed:');
          for (const err of result.errors || []) console.error(`  - ${err}`);
          for (const w of result.warnings || []) console.error(`Warning: ${w}`);
        }
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              ok: result.ok,
              id: result.id,
              changeType: result.changeType,
              summary: result.summary,
              backendRunning: result.backendRunning,
              currentStep: result.currentStep,
              effectiveAfterStep: result.effectiveAfterStep,
              queuedCount: result.queuedCount,
              cancelCommand: result.cancelCommand,
              warnings: result.warnings,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`Queued change ${result.id}`);
        console.log(`- changeType: ${result.changeType}`);
        console.log(`- summary: ${result.summary}`);
        console.log(`- backendRunning: ${result.backendRunning}`);
        console.log(`- currentStep: ${result.currentStep || 'n/a'}`);
        console.log(`- effectiveAfterStep: ${result.effectiveAfterStep}`);
        console.log(`- queuedCount: ${result.queuedCount}`);
        console.log(`- cancelCommand: ${result.cancelCommand}`);
        for (const w of result.warnings || []) console.log(`Warning: ${w}`);
      }
      return;
    }
    if (opts.command === 'cancel') {
      if (!opts.id) throw new Error('Missing <id> for btw cancel');
      const result = cancelBtwBundle(cwd, opts.id);
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else if (result.ok) console.log(`Cancelled queued change ${result.id} (queuedCount=${result.queuedCount}).`);
      else console.error(`Cancel failed: ${result.reason || 'unknown reason'}`);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    throw new Error(`Unknown btw subcommand: ${opts.command}. Run \`super-orch btw --help\`.`);
  } catch (err) {
    if (opts.json) console.log(JSON.stringify({ ok: false, errors: [err.message] }, null, 2));
    else console.error(`[Super-Orch btw Error] ${err.message}`);
    process.exitCode = 1;
  }
}

function printHelp() {
  console.log(`
Super-Orch - Antigravity (Neo) + OpenCode (DeepSeek) Deterministic Harness for Orca

USAGE
  super-orch                        Interactive agy (grill-me) -> auto-handoff when .ai/plan.md exists
  super-orch --from-plan            Run full autonomous loop starting from existing .ai/plan.md
  super-orch --from-prd <path>      Run full autonomous loop from an existing product document (PRD)
  super-orch --task "<prompt>"      Run full autonomous loop from scratch (Neo writes .ai/prd.md -> gate -> .ai/plan.md)
  super-orch --resume               Resume from last .ai/state.json checkpoint (restores saved run config)
  super-orch --from-plan --spawn    Launch in a new managed Orca terminal tab in the active worktree
  super-orch --init-plan            Scaffold a standard .ai/plan.md + .ai/live-verify-cases.md template
  super-orch --init-prd             Idempotently scaffold a pure-business .ai/prd.md template
  super-orch --init-live            Idempotently scaffold project-level .live-tests/ asset repository
  super-orch --status               Show current .ai/state.json progress and live step/token stats
  super-orch --stats                Aggregate per-model duration & token stats across .ai/archive/*/state.json
  super-orch btw <status|validate|submit|list|cancel> [--dir <path>] [--json]
                                    Lock-free mid-run /super-orch-btw mailbox management (never acquires .ai/run.lock)

OPTIONS
  --neo-model <id>                Planner/Auditor model (default: gemini-4-neon-high)
  --neo-effort <level>            Neo reasoning effort: none|low|medium|high|xhigh|max|default (default: high / inferred)
  --coder-model <id>              Coder/Refiner model (default: opencode-go/deepseek-v4.1-flash)
  --coder-effort <level>          Coder reasoning variant: low|high|max|default (default: max; skipped if model has #variant)
  --rounds <n>                    Max DeepSeek <-> Neo refine rounds (default: 2)
  --verify "<cmd>"                Explicit verify command (overrides .ai/plan.md & auto-detect)
  --no-verify                     Disable verify circuit breaker
  --verify-retries <n>            Max auto-fix retries when verify fails (default: 2)
  --max-replans <n>               Max bounded Neo replans on blockers/verify exhaustion (default: 1)
  --no-replan                     Disable Neo bounded replan (circuit break immediately)
  --max-retries <n>               Max automatic retries on retryable transient/timeout errors (default: 2)
  --step-timeout <seconds>        Hard max duration per model step in seconds (default: 2700)
  --idle-timeout <seconds>        Stall timeout with zero output in seconds (default: 300)
  --keep-wip                      Keep temporary super-orch-wip commits instead of soft-resetting
  --max-audit-rounds <n>          Max Neo audit rounds, 1..3 (default: 3; round 3 only when blocking remains)
  --strict-audit                  Pause as needs_human if final audit still has blocking > 0 without re-audit
  --no-strict-audit               Explicitly disable --strict-audit (overrides saved/flow config)
  --force-audit-2                 Always run Neo Audit 2 even when Audit 1 returns APPROVE
  --no-force-audit-2              Explicitly disable --force-audit-2 (overrides saved/flow config)
  --live-verify                   Enable Stage 7 real-environment Live Verify (default when plan enables it)
  --no-live-verify                Disable Stage 7 Live Verify even if the plan defines it
  --max-live-fix-rounds <n>       Max live_fix rounds after Stage 7 FAIL, 0..3 (default: 3; decoupled from transient retries)
  --live-verify-gate <auto|gated> Gate mode for desktop/DeskDive takeover (default: auto; deskdive plans default gated)
  --post-live-audit               Run one incremental Neo audit after live_fix changed code (default: enabled)
  --no-post-live-audit            Disable automatic post-live incremental audit
  --live-verify-timeout <seconds> Max duration per Stage 7 live_verify turn in seconds (default: 900)
  --live-cases-file <path>        Repo-relative independent live cases file (default: .ai/live-verify-cases.md)
  --live-human-wait-timeout <s>   Stage 7 TTY inline wait timeout in seconds (default: 600; 0 = no auto timeout)
  --init-live                     Scaffold .live-tests/ config/accounts/fixtures/suites/local skeleton (idempotent)
  --live-tests-dir <dir>          Repo-relative .live-tests directory (default .live-tests; rejects unsafe/reserved paths)
  --live-promote / --no-live-promote Enable/disable Stage 7 PASS post-live asset promotion (default enabled)
  --live-asset-root <name=path>   Local path for an external fixture root (repeatable)
  --live-fixture-max-bytes <n>    Max single generated fixture size before local/external routing (default 1048576)
  --force                         Allow --resume to re-run idempotent finalize on an already completed run
  --ignore-saved-config           On --resume, ignore saved state.config and re-resolve from flow.json/defaults/CLI
  --report-dir <dir>              Formal docs dir for distilled report (default: docs/dev-reports)
  --no-report-dir                 Skip writing distilled report into formal docs dir
  --prd-dir <dir>                 Formal PRD docs dir (default: docs/prd)
  --no-prd-dir                    Skip publishing the formal PRD file into docs/prd
  --no-prd                        Disable PRD generation, gate, protection, sync and publishing
  --prd-gate                      Always pause for human confirmation of .ai/prd.md before Plan/Refine
  --no-prd-gate                   Never pause for PRD confirmation (auto policy: --task triggers gate)
  --slug <name>                   Custom slug for archive folder, report and PRD filenames
  --no-report                     Skip generating distilled .ai/report.md
  --no-archive                    Skip archiving artifacts under .ai/archive/
  --verbose, -v                   Print every individual read/edit/shell tool call without collapsing
  --no-standalone                 Connect opencode to background service instead of --standalone
  --title "<tab title>"           Orca managed terminal tab title when using --spawn
  -h, --help                      Show this help
`.trim());
}

function quoteForShell(str) {
  if (/^[a-zA-Z0-9._:/\\-]+$/.test(str)) return str;
  return `"${String(str).replace(/"/g, '\\"')}"`;
}

function buildSpawnCommand(argv) {
  const filtered = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--spawn') continue;
    if (argv[i] === '--title') {
      i += 1;
      continue;
    }
    filtered.push(argv[i]);
  }
  return ['super-orch', ...filtered.map(quoteForShell)].join(' ');
}

async function main() {
  const argv = process.argv.slice(2);
  const cwd = process.cwd();
  if (argv[0] === 'btw') {
    await handleBtwCli(argv.slice(1), cwd);
    return;
  }
  const opts = parseArgs(argv);

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.initLive) {
    const initConfig = resolveConfig(cwd, {
      ...(opts.liveTestsDir !== undefined ? { liveTestsDir: opts.liveTestsDir } : {}),
    });
    const scaffold = initLiveTestsScaffold(cwd, { liveTestsDir: initConfig.liveTestsDir });
    ensureAiDir(cwd, { liveTestsDir: initConfig.liveTestsDir });
    for (const rel of scaffold.created) console.log(`Created ${rel}`);
    for (const rel of scaffold.skipped) console.log(`Kept existing ${rel}`);
    console.log(
      `Live tests scaffold ready at ${scaffold.liveTestsDir} (created=${scaffold.createdCount}, skipped=${scaffold.skippedCount}).`,
    );
    return;
  }

  if (opts.initPrd) {
    const initConfig = resolveConfig(cwd, {
      ...(opts.liveTestsDir !== undefined ? { liveTestsDir: opts.liveTestsDir } : {}),
    });
    ensureAiDir(cwd, { liveTestsDir: initConfig.liveTestsDir });
    const prdPath = path.join(cwd, '.ai', 'prd.md');
    if (fs.existsSync(prdPath)) {
      console.log(`.ai/prd.md already exists at ${prdPath}`);
    } else {
      fs.writeFileSync(prdPath, PRD_TEMPLATE, 'utf8');
      console.log(`Created ${prdPath}`);
    }
    return;
  }

  if (opts.initPlan) {
    const initConfig = resolveConfig(cwd, {
      liveCasesFile: opts.liveCasesFile,
      ...(opts.liveTestsDir !== undefined ? { liveTestsDir: opts.liveTestsDir } : {}),
    });
    ensureAiDir(cwd, { liveTestsDir: initConfig.liveTestsDir });
    const planPath = path.join(cwd, '.ai', 'plan.md');
    let planCasesFile = null;
    if (fs.existsSync(planPath)) {
      const existingPlan = fs.readFileSync(planPath, 'utf8');
      const existingInfo = inspectLiveVerificationPlan(existingPlan, { cwd, config: initConfig });
      if (existingInfo.hasTestCasesFileField) planCasesFile = existingInfo.testCasesFileRaw;
    }
    const casesFile = resolveLiveCasesFile(cwd, {
      config: initConfig,
      planCasesFile,
      planUsesNewFormat: Boolean(planCasesFile),
      allowDefault: true,
    });
    if (casesFile.conflict) {
      throw new Error(
        `Live cases file conflict: configured liveCasesFile=${initConfig.liveCasesFile} vs plan Test Cases File=${planCasesFile}`,
      );
    }
    if (casesFile.invalid || !casesFile.relPath) {
      throw new Error(`Invalid live cases file path: ${casesFile.invalidReason || 'path is invalid'}`);
    }
    if (fs.existsSync(planPath)) {
      console.log(`.ai/plan.md already exists at ${planPath}`);
    } else {
      const planTemplate = PLAN_TEMPLATE.replaceAll('.ai/live-verify-cases.md', casesFile.relPath);
      fs.writeFileSync(planPath, planTemplate, 'utf8');
      console.log(`Created ${planPath}`);
    }
    if (fs.existsSync(casesFile.absPath)) {
      console.log(`${casesFile.relPath} already exists at ${casesFile.absPath}`);
    } else {
      fs.mkdirSync(path.dirname(casesFile.absPath), { recursive: true });
      fs.writeFileSync(casesFile.absPath, LIVE_CASES_TEMPLATE, 'utf8');
      console.log(`Created ${casesFile.absPath}`);
    }
    return;
  }

  if (opts.stats) {
    const historical = collectArchiveStats(cwd);
    if (historical.runs.length === 0) {
      console.log('No archived Super-Orch runs found under .ai/archive/.');
      return;
    }
    console.log(renderHistoricalStats(historical));
    return;
  }

  if (opts.status) {
    const state = loadState(cwd);
    if (!state) {
      console.log('No .ai/state.json found in current workspace.');
      return;
    }
    let statusConfig;
    try {
      statusConfig = state.config
        ? mergeResumeConfig(cwd, state.config, {})
        : resolveConfig(cwd);
    } catch {
      statusConfig = resolveConfig(cwd);
    }
    const statusPlanPath = path.join(cwd, '.ai', 'plan.md');
    const statusPlanText = fs.existsSync(statusPlanPath)
      ? fs.readFileSync(statusPlanPath, 'utf8')
      : '';
    const statusLiveInfo = inspectLiveVerificationPlan(statusPlanText, {
      cwd,
      config: statusConfig,
    });
    let statusCoverage = state.liveVerifyCoverage || null;
    if (statusLiveInfo.enabled) {
      const cov = evaluateLiveCoverage(statusLiveInfo, null, { cwd, planText: statusPlanText });
      statusCoverage = {
        ok:
          cov.ok &&
          !statusLiveInfo.scopeAndroidUncovered &&
          !statusLiveInfo.casesFileConflict &&
          !statusLiveInfo.casesFileInvalid &&
          !statusLiveInfo.casesFileMissing &&
          !statusLiveInfo.casesFileUnreadable &&
          (statusLiveInfo.duplicateCaseIds || []).length === 0 &&
          (statusLiveInfo.requiredInputsErrors || []).length === 0 &&
          (statusLiveInfo.missingSelectedSuites || []).length === 0 &&
          (statusLiveInfo.invalidSelectedSuites || []).length === 0 &&
          (statusLiveInfo.invalidSuiteExemptions || []).length === 0 &&
          statusLiveInfo.suiteSelection?.ok !== false &&
          (statusLiveInfo.dataModeViolations || []).length === 0 &&
          (statusLiveInfo.invalidFixtureRefs || []).length === 0 &&
          (statusLiveInfo.liveAssets?.errors || []).length === 0,
        affectedSurfaces: statusLiveInfo.affectedSurfaces,
        missingSurfaces: cov.missingSurfaces,
        uncoveredCases: cov.uncoveredCases,
        invalidCaseSurfaces: cov.invalidCaseSurfaces,
        duplicateCaseIds: statusLiveInfo.duplicateCaseIds,
        exemptions: (statusLiveInfo.surfaceExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
        scopeAndroidUncovered: Boolean(statusLiveInfo.scopeAndroidUncovered),
        casesFile: statusLiveInfo.casesFileRelPath || statusLiveInfo.testCasesFileRaw || null,
        selectedSuites: [...(statusLiveInfo.selectedSuites || [])],
        missingSelectedSuites: [...(statusLiveInfo.missingSelectedSuites || [])],
        missingRequiredSuites: [...(statusLiveInfo.missingRequiredSuites || [])],
        suiteSelection: statusLiveInfo.suiteSelection
          ? {
              ok: statusLiveInfo.suiteSelection.ok !== false,
              selected: [...(statusLiveInfo.selectedSuites || [])],
              recommended: statusLiveInfo.suiteSelection.recommendedSuites || [],
              required: statusLiveInfo.suiteSelection.requiredSuites || [],
              missing: statusLiveInfo.suiteSelection.missingSelectedSuites || [],
              exemptions: (statusLiveInfo.suiteExemptions || []).map((e) => `${e.surface}: ${e.reason}`),
            }
          : null,
        dataModeViolations: statusLiveInfo.dataModeViolations || [],
        invalidFixtureRefs: statusLiveInfo.invalidFixtureRefs || [],
        missingAssetRoots: statusLiveInfo.missingAssetRoots || [],
        missingFixtures: statusLiveInfo.missingFixtures || [],
      };
    }
    const statusInputGate =
      state.inputGateNeedsHuman && typeof state.inputGateNeedsHuman === 'object'
        ? {
            ...state.inputGateNeedsHuman,
            missingAssetRoots: Array.isArray(state.inputGateNeedsHuman.missingAssetRoots)
              ? [...state.inputGateNeedsHuman.missingAssetRoots]
              : [],
            missingFixtures: Array.isArray(state.inputGateNeedsHuman.missingFixtures)
              ? [...state.inputGateNeedsHuman.missingFixtures]
              : [],
          }
        : null;
    console.log(
      JSON.stringify(
        {
          status: state.status,
          currentStep: state.currentStep,
          completedSteps: state.completedSteps,
          audit1Verdict: state.audit1Verdict,
          audit2Verdict: state.audit2Verdict,
          finalAuditVerdict: state.finalAuditVerdict || state.audit2Verdict || state.audit1Verdict || null,
          replanCount: state.replanCount || 0,
          steeringCount: Number(state.steeringCount || 0),
          deltaCycle: Number(state.deltaCycle || 0),
          pendingBtwCount: getBtwStatus(cwd).pendingCount,
          steeringHistory: Array.isArray(state.steeringHistory) ? state.steeringHistory.slice(-10) : [],
          steeringNotes: Array.isArray(state.steeringNotes) ? state.steeringNotes : [],
          activeSteering: state.activeSteering || null,
          checkpoints: state.checkpoints || null,
          refineNeedsHuman: state.refineNeedsHuman || null,
          prdEnabled: Boolean(state.prdEnabled),
          prdSourcePath: state.prdSourcePath || null,
          prdGateNeedsHuman: state.prdGateNeedsHuman || null,
          prdGateApproved: Boolean(state.prdGateApproved),
          publishedPrd: state.publishedPrd || null,
          inputGateNeedsHuman: statusInputGate,
          inputsFile: '.ai/live-inputs.local.env',
          auditNeedsHuman: state.auditNeedsHuman || null,
          liveCasesFile:
            state.liveVerifyCasesFile ||
            statusLiveInfo.casesFileRelPath ||
            statusConfig.liveCasesFile ||
            '.ai/live-verify-cases.md',
          liveCasesFileExplicit: Boolean(statusConfig.liveCasesFileExplicit),
          liveHumanWaitTimeoutMs: statusConfig.liveHumanWaitTimeoutMs,
          liveTestsDir: statusConfig.liveTestsDir,
          liveAutoPromote: statusConfig.liveAutoPromote,
          livePromoteSummary: state.livePromoteSummary || null,
          liveVerifyCoverage: statusCoverage,
          liveVerifyWait: state.liveVerifyWait || null,
          liveVerifyStatus: state.liveVerifyStatus || null,
          liveVerifyNeedsHuman: state.liveVerifyNeedsHuman || null,
          liveVerifyProgress: state.liveVerifyProgress || null,
          liveVerifyMetrics: state.liveVerifyMetrics || null,
          liveVerifyGateApproved: Boolean(state.liveVerifyGateApproved),
          reviewUnresolvedWarning: state.reviewUnresolvedWarning || null,
          reviewMetrics: state.reviewMetrics || null,
          error: state.error,
          errorHistory: Array.isArray(state.errorHistory) ? state.errorHistory.slice(-10) : [],
          updatedAt: state.updatedAt,
        },
        null,
        2,
      ),
    );
    const stats = computeRunStats(state);
    if (stats.calls.length > 0) {
      console.log('');
      console.log(renderStatsTables(stats, { title: 'Super-Orch 当前进度统计' }));
    }
    return;
  }

  const cliOverrides = {
    neoModel: opts.neoModel,
    neoEffort: opts.neoEffort,
    coderModel: opts.coderModel,
    coderEffort: opts.coderEffort,
    maxRefineRounds: opts.rounds,
    maxVerifyRetries: opts.verifyRetries,
    maxReplans: opts.maxReplans,
    maxTransientRetries: opts.maxTransientRetries,
    stepTimeoutMs: opts.stepTimeoutMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    verify: opts.verify,
    noVerify: opts.noVerify,
    keepWip: opts.keepWip,
    maxAuditRounds: opts.maxAuditRounds,
    strictAudit: opts.strictAudit,
    forceAudit2: opts.forceAudit2,
    liveVerify: opts.liveVerify,
    maxLiveFixRounds: opts.maxLiveFixRounds,
    liveVerifyGate: opts.liveVerifyGate,
    postLiveAudit: opts.postLiveAudit,
    liveVerifyTimeoutMs: opts.liveVerifyTimeoutMs,
    liveCasesFile: opts.liveCasesFile,
    liveHumanWaitTimeoutMs: opts.liveHumanWaitTimeoutMs,
    liveTestsDir: opts.liveTestsDir,
    liveAutoPromote: opts.liveAutoPromote,
    ...(Object.keys(opts.liveAssetRoots || {}).length > 0 ? { liveAssetRoots: opts.liveAssetRoots } : {}),
    liveFixtureMaxBytes: opts.liveFixtureMaxBytes,
    standalone: opts.noStandalone ? false : undefined,
    report: opts.report,
    archive: opts.archive,
    reportDir: opts.reportDir,
    prd: opts.prd,
    prdDir: opts.prdDir,
    prdGate: opts.prdGate,
    slug: opts.slug,
    verbose: opts.verbose,
  };
  if (cliOverrides.verify !== undefined && cliOverrides.noVerify === undefined) {
    cliOverrides.noVerify = false;
  }

  // On --resume, default to the saved run config snapshot; only explicit CLI flags override it.
  let config;
  if (opts.resume && !opts.ignoreSavedConfig) {
    const savedState = loadState(cwd);
    config = savedState?.config
      ? mergeResumeConfig(cwd, savedState.config, cliOverrides)
      : resolveConfig(cwd, cliOverrides);
  } else {
    config = resolveConfig(cwd, cliOverrides);
  }

  if (opts.fromPrd) {
    try {
      resolvePrdSourcePath(cwd, opts.fromPrd, { prdDir: config.prdDir });
    } catch (err) {
      throw new Error(`Cannot run --from-prd: ${err.message}`);
    }
  }

  // Spawn inside a managed Orca terminal tab in the active worktree (instant return, zero GUI timeout)
  if (opts.spawn) {
    const orca = createOrcaClient({ cwd });
    const command = buildSpawnCommand(argv);
    const res = orca.spawnManagedTerminal({ title: opts.title, command });
    orca.setWorktreeStatus({
      comment: 'Super-Orch 已在托管终端启动...',
      workspaceStatus: 'in-progress',
    });
    console.log(JSON.stringify({ spawned: true, command, terminal: res?.result || res }, null, 2));
    return;
  }

  const logger = createLogger(cwd, { liveTestsDir: config.liveTestsDir });
  const orca = createOrcaClient({ cwd, logger });
  const git = createGitGuard();

  let lockHeld = false;
  let exiting = false;
  const releaseLock = () => {
    if (!lockHeld) return;
    releaseRunLock(cwd);
    lockHeld = false;
  };
  const handleTermination = (signal) => {
    if (exiting) return;
    exiting = true;
    try {
      releaseAllActiveResourceLocks();
    } catch {
      // ignore lock cleanup failures
    }
    try {
      const killed = killActiveChildren();
      if (killed > 0) logger.warn(`Killed ${killed} active child process tree(s) on ${signal}.`);
    } catch {
      // ignore cleanup failures
    }
    try {
      const st = loadState(cwd);
      if (st && st.status === 'running') {
        const at = new Date().toISOString();
        st.status = 'paused';
        st.error = {
          step: st.currentStep,
          message: `Interrupted by ${signal} — run \`super-orch --resume\` to continue.`,
          at,
        };
        st.errorHistory = Array.isArray(st.errorHistory) ? st.errorHistory : [];
        st.errorHistory.push({ status: 'paused', step: st.currentStep, message: st.error.message, signal, at });
        if (st.errorHistory.length > 20) st.errorHistory = st.errorHistory.slice(-20);
        saveState(cwd, st);
      }
    } catch {
      // best-effort pause persistence
    }
    try {
      const st = loadState(cwd);
      const baseName = st?.originalDisplayName ? stripStatusPrefix(st.originalDisplayName) : '';
      orca.setWorktreeStatus({
        displayName: baseName ? `⏸️ ${baseName}` : undefined,
        comment: `⏸️ Super-Orch 已暂停 (${signal}) · 运行 super-orch --resume 续跑`,
        workspaceStatus: 'in-progress',
      });
      orca.renameCurrentTerminal('⏸️ Super-Orch');
    } catch {
      // ignore badge failures
    }
    logger.warn(`Super-Orch paused by ${signal}. Run \`super-orch --resume\` to continue.`);
    releaseLock();
    process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129);
  };
  const terminationSignals =
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of terminationSignals) {
    try {
      process.once(signal, () => handleTermination(signal));
    } catch {
      // signal not supported on this platform/runtime
    }
  }

  const modeLabel = opts.resume
    ? 'resume'
    : opts.fromPrd
      ? 'from-prd'
      : opts.fromPlan
        ? 'from-plan'
        : opts.task
          ? 'task'
          : 'interactive';
  const lock = acquireRunLock(cwd, { mode: modeLabel, liveTestsDir: config.liveTestsDir });
  lockHeld = true;
  if (lock.stale) {
    logger.warn(`Took over stale .ai/run.lock from dead pid ${lock.stale.pid}.`);
  }

  try {
    // Interactive grill-me -> auto-handoff mode (when invoked as bare `super-orch`)
    let mode = 'from-plan';
    if (opts.resume) {
      mode = 'resume';
    } else if (opts.fromPrd) {
      mode = 'from-prd';
    } else if (opts.fromPlan) {
      const planPath = path.join(cwd, '.ai', 'plan.md');
      if (!fs.existsSync(planPath)) {
        throw new Error('Cannot run --from-plan: .ai/plan.md does not exist. Run `super-orch --init-plan` or align in chat first.');
      }
      mode = 'from-plan';
    } else if (opts.task) {
      mode = 'task';
    } else {
      // Bare `super-orch`: launch interactive agy (grill-me), then auto-handoff once .ai/plan.md exists
      ensureAiDir(cwd, { liveTestsDir: config.liveTestsDir });
      const planPath = path.join(cwd, '.ai', 'plan.md');
      const prevMtime = fs.existsSync(planPath) ? fs.statSync(planPath).mtimeMs : 0;
      logger.step('Stage A: Launching interactive Antigravity (grill-me). Exit agy after writing .ai/plan.md to start Super-Orch.');
      orca.setWorktreeStatus({
        comment: 'Super-Orch [阶段A] agy grill-me 需求对齐中...',
        workspaceStatus: 'in-progress',
      });

      await runAgyInteractive({
        cwd,
        initialPrompt: PROMPTS.interactiveGrill('', { prdEnabled: config.prd !== false }),
        model: config.neoModel,
      });

      const newExists = fs.existsSync(planPath);
      const newMtime = newExists ? fs.statSync(planPath).mtimeMs : 0;
      if (!newExists || (prevMtime > 0 && newMtime === prevMtime)) {
        logger.warn('.ai/plan.md was not created/updated during interactive session. Exiting without starting pipeline.');
        return;
      }
      logger.ok('.ai/plan.md detected! Taking over in full autonomous mode...');
      mode = 'from-plan';
    }

    await runPipeline({
      cwd,
      config,
      mode,
      task: opts.task,
      prdSourcePath: opts.fromPrd || undefined,
      resume: opts.resume,
      force: opts.force,
      deps: {
        agy: runAgyPrint,
        opencode: runOpencode,
        orca,
        git,
        logger,
      },
    });
  } finally {
    releaseLock();
    try {
      releaseAllActiveResourceLocks();
    } catch {
      // ignore lock cleanup failures
    }
  }
}

main().catch((err) => {
  console.error(`\n[Super-Orch Error] ${err.message}`);
  process.exitCode = 1;
});
