#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { createLogger, ensureAiDir, loadState } from '../src/state.mjs';
import { PLAN_TEMPLATE, PROMPTS } from '../src/prompts.mjs';
import { createOrcaClient, stripStatusPrefix } from '../src/runners/orca.mjs';
import { runAgyInteractive, runAgyPrint } from '../src/runners/agy.mjs';
import { runOpencode } from '../src/runners/opencode.mjs';
import { createGitGuard } from '../src/git-guard.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import {
  collectArchiveStats,
  computeRunStats,
  renderHistoricalStats,
  renderStatsTables,
} from '../src/stats.mjs';

function parseArgs(argv) {
  const opts = {
    help: false,
    fromPlan: false,
    resume: false,
    spawn: false,
    initPlan: false,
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
    noStandalone: false,
    report: undefined,
    archive: undefined,
    reportDir: undefined,
    slug: undefined,
    verbose: undefined,
    title: 'SuperOrch',
  };

  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--from-plan') opts.fromPlan = true;
    else if (arg === '--resume') opts.resume = true;
    else if (arg === '--spawn') opts.spawn = true;
    else if (arg === '--init-plan') opts.initPlan = true;
    else if (arg === '--status') opts.status = true;
    else if (arg === '--stats') opts.stats = true;
    else if (arg === '--no-verify') opts.noVerify = true;
    else if (arg === '--keep-wip') opts.keepWip = true;
    else if (arg === '--strict-audit') opts.strictAudit = true;
    else if (arg === '--force-audit-2') opts.forceAudit2 = true;
    else if (arg === '--no-standalone') opts.noStandalone = true;
    else if (arg === '--no-report') opts.report = false;
    else if (arg === '--no-archive') opts.archive = false;
    else if (arg === '--no-report-dir') opts.reportDir = null;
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
  return opts;
}

function printHelp() {
  console.log(`
SuperOrch - Antigravity (Neo) + OpenCode (DeepSeek) Deterministic Harness for Orca

USAGE
  superorch                        Interactive agy (grill-me) -> auto-handoff when .ai/plan.md exists
  superorch --from-plan            Run full autonomous loop starting from existing .ai/plan.md
  superorch --task "<prompt>"      Run full autonomous loop from scratch (Neo writes .ai/plan.md)
  superorch --resume               Resume from last .ai/state.json checkpoint
  superorch --from-plan --spawn    Launch in a new managed Orca terminal tab in the active worktree
  superorch --init-plan            Scaffold a standard .ai/plan.md state-machine template
  superorch --status               Show current .ai/state.json progress and live step/token stats
  superorch --stats                Aggregate per-model duration & token stats across .ai/archive/*/state.json

OPTIONS
  --neo-model <id>                Planner/Auditor model (default: gemini-4-neon-high)
  --neo-effort <level>            Neo reasoning effort: none|low|medium|high|xhigh|max|default (default: high / inferred)
  --coder-model <id>              Coder/Refiner model (default: opencode-go/deepseek-v4.1-flash)
  --coder-effort <level>          Coder reasoning variant: low|high|max|default (default: high; skipped if model has #variant)
  --rounds <n>                    Max DeepSeek <-> Neo refine rounds (default: 2)
  --verify "<cmd>"                Explicit verify command (overrides .ai/plan.md & auto-detect)
  --no-verify                     Disable verify circuit breaker
  --verify-retries <n>            Max auto-fix retries when verify fails (default: 2)
  --max-replans <n>               Max bounded Neo replans on blockers/verify exhaustion (default: 1)
  --no-replan                     Disable Neo bounded replan (circuit break immediately)
  --max-retries <n>               Max automatic retries on retryable transient/timeout errors (default: 2)
  --step-timeout <seconds>        Hard max duration per model step in seconds (default: 2700)
  --idle-timeout <seconds>        Stall timeout with zero output in seconds (default: 300)
  --keep-wip                      Keep temporary superorch-wip commits instead of soft-resetting
  --max-audit-rounds <n>          Max Neo audit rounds, 1..3 (default: 2; round 3 only when blocking remains)
  --strict-audit                  Pause as needs_human if final audit still has blocking > 0 without re-audit
  --force-audit-2                 Always run Neo Audit 2 even when Audit 1 returns APPROVE
  --report-dir <dir>              Formal docs dir for distilled report (default: docs/dev-reports)
  --no-report-dir                 Skip writing distilled report into formal docs dir
  --slug <name>                   Custom slug for archive folder and report filename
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
  return ['superorch', ...filtered.map(quoteForShell)].join(' ');
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  const cwd = process.cwd();

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.initPlan) {
    ensureAiDir(cwd);
    const planPath = path.join(cwd, '.ai', 'plan.md');
    if (fs.existsSync(planPath)) {
      console.log(`.ai/plan.md already exists at ${planPath}`);
    } else {
      fs.writeFileSync(planPath, PLAN_TEMPLATE, 'utf8');
      console.log(`Created ${planPath}`);
    }
    return;
  }

  if (opts.stats) {
    const historical = collectArchiveStats(cwd);
    if (historical.runs.length === 0) {
      console.log('No archived SuperOrch runs found under .ai/archive/.');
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
          checkpoints: state.checkpoints || null,
          refineNeedsHuman: state.refineNeedsHuman || null,
          auditNeedsHuman: state.auditNeedsHuman || null,
          reviewUnresolvedWarning: state.reviewUnresolvedWarning || null,
          reviewMetrics: state.reviewMetrics || null,
          error: state.error,
          updatedAt: state.updatedAt,
        },
        null,
        2,
      ),
    );
    const stats = computeRunStats(state);
    if (stats.calls.length > 0) {
      console.log('');
      console.log(renderStatsTables(stats, { title: 'SuperOrch 当前进度统计' }));
    }
    return;
  }

  const config = resolveConfig(cwd, {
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
    standalone: opts.noStandalone ? false : undefined,
    report: opts.report,
    archive: opts.archive,
    reportDir: opts.reportDir,
    slug: opts.slug,
    verbose: opts.verbose,
  });

  // Spawn inside a managed Orca terminal tab in the active worktree (instant return, zero GUI timeout)
  if (opts.spawn) {
    const orca = createOrcaClient({ cwd });
    const command = buildSpawnCommand(argv);
    const res = orca.spawnManagedTerminal({ title: opts.title, command });
    orca.setWorktreeStatus({
      comment: 'SuperOrch 已在托管终端启动...',
      workspaceStatus: 'in-progress',
    });
    console.log(JSON.stringify({ spawned: true, command, terminal: res?.result || res }, null, 2));
    return;
  }

  const logger = createLogger(cwd);
  const orca = createOrcaClient({ cwd, logger });
  const git = createGitGuard();

  const handleManualInterrupt = () => {
    const st = loadState(cwd);
    const baseName = st?.originalDisplayName ? stripStatusPrefix(st.originalDisplayName) : '';
    orca.setWorktreeStatus({
      displayName: baseName ? `⏸️ ${baseName}` : undefined,
      comment: '⏸️ SuperOrch 已手动暂停 · 运行 superorch --resume 续跑',
      workspaceStatus: 'in-progress',
    });
    orca.renameCurrentTerminal('⏸️ SuperOrch');
    process.exit(130);
  };
  process.once('SIGINT', handleManualInterrupt);

  // Interactive grill-me -> auto-handoff mode (when invoked as bare `superorch`)
  let mode = 'from-plan';
  if (opts.resume) {
    mode = 'resume';
  } else if (opts.fromPlan) {
    const planPath = path.join(cwd, '.ai', 'plan.md');
    if (!fs.existsSync(planPath)) {
      throw new Error('Cannot run --from-plan: .ai/plan.md does not exist. Run `superorch --init-plan` or align in chat first.');
    }
    mode = 'from-plan';
  } else if (opts.task) {
    mode = 'task';
  } else {
    // Bare `superorch`: launch interactive agy (grill-me), then auto-handoff once .ai/plan.md exists
    ensureAiDir(cwd);
    const planPath = path.join(cwd, '.ai', 'plan.md');
    const prevMtime = fs.existsSync(planPath) ? fs.statSync(planPath).mtimeMs : 0;
    logger.step('Stage A: Launching interactive Antigravity (grill-me). Exit agy after writing .ai/plan.md to start SuperOrch.');
    orca.setWorktreeStatus({
      comment: 'SuperOrch [阶段A] agy grill-me 需求对齐中...',
      workspaceStatus: 'in-progress',
    });

    await runAgyInteractive({
      cwd,
      initialPrompt: PROMPTS.interactiveGrill(''),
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
    resume: opts.resume,
    deps: {
      agy: runAgyPrint,
      opencode: runOpencode,
      orca,
      git,
      logger,
    },
  });
}

main().catch((err) => {
  console.error(`\n[SuperOrch Error] ${err.message}`);
  process.exitCode = 1;
});
