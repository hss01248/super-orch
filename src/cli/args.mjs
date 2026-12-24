export function parseArgs(argv) {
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
    liveAutoInit: undefined,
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
    deploy: undefined,
    deployGate: undefined,
    deployPlan: undefined,
    deployTimeoutMs: undefined,
    skipEnvCheck: false,
    rollback: false,
    slug: undefined,
    verbose: undefined,
    introspect: undefined,
    introspectSync: undefined,
    title: 'Super-Orch',
  };

  const requireValue = (flag) => {
    if (i + 1 >= argv.length || argv[i + 1] === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[++i];
  };
  const parseNonNegNumber = (flag, { positive = false, multiplier = 1 } = {}) => {
    const raw = requireValue(flag);
    const n = Number(raw);
    if (!Number.isFinite(n) || (positive ? n <= 0 : n < 0)) {
      throw new Error(`Invalid ${flag} value (expected ${positive ? 'positive' : 'non-negative'} number)`);
    }
    return n * multiplier;
  };
  const positionals = [];
  let i = 0;
  for (; i < argv.length; i += 1) {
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
    else if (arg === '--auto-commit') opts.autoCommit = true;
    else if (arg === '--no-auto-commit') opts.autoCommit = false;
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
    else if (arg === '--live-auto-init') opts.liveAutoInit = requireValue('--live-auto-init');
    else if (arg === '--no-live-auto-init') opts.liveAutoInit = 'never';
    else if (arg === '--no-standalone') opts.noStandalone = true;
    else if (arg === '--no-report') opts.report = false;
    else if (arg === '--no-archive') opts.archive = false;
    else if (arg === '--no-report-dir') opts.reportDir = null;
    else if (arg === '--prd-dir') opts.prdDir = requireValue('--prd-dir');
    else if (arg === '--no-prd-dir') opts.prdDir = null;
    else if (arg === '--no-prd') opts.prd = false;
    else if (arg === '--prd-gate') opts.prdGate = 'always';
    else if (arg === '--no-prd-gate') opts.prdGate = 'never';
    else if (arg === '--deploy') opts.deploy = true;
    else if (arg === '--no-deploy') opts.deploy = false;
    else if (arg === '--deploy-gate' && argv[i + 1]) {
      const gate = String(argv[++i]).trim().toLowerCase();
      if (gate !== 'gated' && gate !== 'auto') {
        throw new Error('Invalid --deploy-gate value (expected gated|auto)');
      }
      opts.deployGate = gate;
    }
    else if (arg === '--deploy-gate') throw new Error('Missing value for --deploy-gate <gated|auto>');
    else if (arg === '--deploy-plan' && argv[i + 1]) opts.deployPlan = argv[++i];
    else if (arg === '--deploy-plan') throw new Error('Missing value for --deploy-plan <path>');
    else if (arg === '--deploy-timeout' && argv[i + 1]) {
      const seconds = Number(argv[++i]);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error('Invalid --deploy-timeout value (expected positive seconds)');
      }
      opts.deployTimeoutMs = Math.trunc(seconds * 1000);
    }
    else if (arg === '--deploy-timeout') throw new Error('Missing value for --deploy-timeout <seconds>');
    else if (arg === '--skip-env-check') opts.skipEnvCheck = true;
    else if (arg === '--rollback') opts.rollback = true;
    else if (arg === '--no-replan') opts.maxReplans = 0;
    else if (arg === '--introspect') opts.introspect = requireValue('--introspect');
    else if (arg.startsWith('--introspect=')) opts.introspect = arg.slice('--introspect='.length);
    else if (arg === '--no-introspect') opts.introspect = 'off';
    else if (arg === '--introspect-sync') opts.introspectSync = true;
    else if (arg === '--verbose' || arg === '-v') opts.verbose = true;
    else if (arg === '--task') opts.task = requireValue('--task');
    else if (arg === '--verify') opts.verify = requireValue('--verify');
    else if (arg === '--neo-model') opts.neoModel = requireValue('--neo-model');
    else if (arg === '--neo-effort') opts.neoEffort = requireValue('--neo-effort');
    else if (arg === '--coder-model') opts.coderModel = requireValue('--coder-model');
    else if (arg === '--coder-effort') opts.coderEffort = requireValue('--coder-effort');
    else if (arg === '--rounds') opts.rounds = parseNonNegNumber('--rounds');
    else if (arg === '--verify-retries') opts.verifyRetries = parseNonNegNumber('--verify-retries');
    else if (arg === '--max-replans') opts.maxReplans = parseNonNegNumber('--max-replans');
    else if (arg === '--max-audit-rounds') opts.maxAuditRounds = parseNonNegNumber('--max-audit-rounds');
    else if (arg === '--max-retries') opts.maxTransientRetries = parseNonNegNumber('--max-retries');
    else if (arg === '--max-live-fix-rounds') opts.maxLiveFixRounds = parseNonNegNumber('--max-live-fix-rounds');
    else if (arg === '--live-verify-gate') opts.liveVerifyGate = requireValue('--live-verify-gate');
    else if (arg === '--live-verify-timeout') opts.liveVerifyTimeoutMs = parseNonNegNumber('--live-verify-timeout', { multiplier: 1000 });
    else if (arg === '--live-cases-file') opts.liveCasesFile = requireValue('--live-cases-file');
    else if (arg === '--live-tests-dir') opts.liveTestsDir = requireValue('--live-tests-dir');
    else if (arg === '--live-asset-root') {
      const raw = requireValue('--live-asset-root');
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
    else if (arg === '--live-fixture-max-bytes') {
      opts.liveFixtureMaxBytes = parseNonNegNumber('--live-fixture-max-bytes', { positive: true });
    }
    else if (arg === '--live-human-wait-timeout') {
      opts.liveHumanWaitTimeoutMs = parseNonNegNumber('--live-human-wait-timeout', { multiplier: 1000 });
    }
    else if (arg === '--step-timeout') opts.stepTimeoutMs = parseNonNegNumber('--step-timeout', { multiplier: 1000 });
    else if (arg === '--idle-timeout') opts.idleTimeoutMs = parseNonNegNumber('--idle-timeout', { multiplier: 1000 });
    else if (arg === '--report-dir') opts.reportDir = requireValue('--report-dir');
    else if (arg === '--slug') opts.slug = requireValue('--slug');
    else if (arg === '--title') opts.title = requireValue('--title');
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


export function printHelp() {
  console.log(`
Super-Orch - Antigravity (Neo) + OpenCode (DeepSeek) Deterministic Harness for Orca

USAGE
  super-orch                        Interactive agy (grill-me) -> auto-handoff when plan.md exists
  super-orch --from-plan            Run full autonomous loop starting from existing .super-orch/runtime/plan.md
  super-orch --from-prd <path>      Run full autonomous loop from an existing product document (PRD)
  super-orch --task "<prompt>"      Run full autonomous loop from scratch (Neo writes prd.md -> gate -> plan.md)
  super-orch --resume               Resume from last state.json checkpoint (restores saved run config)
  super-orch --from-plan --spawn    Launch in a new managed Orca terminal tab in the active worktree
  super-orch --init-plan            Scaffold a standard .super-orch/runtime/plan.md + live-verify-cases.md template
  super-orch --init-prd             Idempotently scaffold a pure-business .super-orch/runtime/prd.md template
  super-orch --init-live            Idempotently scaffold project-level .super-orch/live-tests/ asset repository
  super-orch --status               Show current state.json progress and live step/token stats
  super-orch --stats                Aggregate per-model duration & token stats across archive/*/state.json
  super-orch btw <status|validate|submit|list|cancel> [--dir <path>] [--json]
                                    Lock-free mid-run /super-orch-btw mailbox management (never acquires run.lock)
  super-orch retro [summary|status|run|backfill|proposals|config|export-issue] [options]
                                    Lock-free Layer 1/2/3 introspection, proposal triage, export-issue & backfill (never acquires run.lock)
  super-orch release <init|plan|run|rollback|status|history> [--env <name>] [--since <ref>] [--ai-summary] [--approve] [--commit] [--skip-env-check] [--deploy-plan <path>] [--deploy-timeout <s>] [--dry-run] [--json]
                                    Project-level .super-orch/deploy/ assets & unified multi-requirement release (uses run.lock for run/rollback)

OPTIONS
  --neo-model <id>                Planner/Auditor model (default: gemini-4-neon-high)
  --neo-effort <level>            Neo reasoning effort: none|low|medium|high|xhigh|max|default (default: high / inferred)
  --coder-model <id>              Coder/Refiner model (default: opencode-go/deepseek-v4.1-flash)
  --coder-effort <level>          Coder reasoning variant: low|high|max|default (default: max; skipped if model has #variant)
  --rounds <n>                    Max DeepSeek <-> Neo refine rounds (default: 2)
  --verify "<cmd>"                Explicit verify command (overrides plan.md & auto-detect)
  --no-verify                     Disable verify circuit breaker
  --verify-retries <n>            Max auto-fix retries when verify fails (default: 2)
  --max-replans <n>               Max bounded Neo replans on blockers/verify exhaustion (default: 1)
  --no-replan                     Disable Neo bounded replan (circuit break immediately)
  --max-retries <n>               Max automatic retries on retryable transient/timeout errors (default: 2)
  --step-timeout <seconds>        Hard max duration per model step in seconds (default: 2700)
  --idle-timeout <seconds>        Stall timeout with zero output in seconds (default: 300)
  --keep-wip                      Keep temporary super-orch-wip commits instead of soft-resetting
  --auto-commit                   Commit final changes to the current worktree branch on completion (default: enabled)
  --no-auto-commit                Leave final changes uncommitted in the working tree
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
  --live-cases-file <path>        Repo-relative independent live cases file (default: .super-orch/runtime/live-verify-cases.md)
  --live-human-wait-timeout <s>   Stage 7 TTY inline wait timeout in seconds (default: 600; 0 = no auto timeout)
  --init-live                     Scaffold .super-orch/live-tests/ config/accounts/fixtures/suites/local skeleton (idempotent)
  --live-tests-dir <dir>          Repo-relative live-tests directory (default .super-orch/live-tests; rejects unsafe/reserved paths)
  --live-auto-init <mode>         Auto-init live-tests scaffold: on-live|on-promote|never (default: on-live)
  --no-live-auto-init             Disable automatic live-tests scaffold initialization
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
  --prd-gate                      Always pause for human confirmation of prd.md before Plan/Refine
  --no-prd-gate                   Never pause for PRD confirmation (auto policy: --task triggers gate)
  --deploy                        Enable single-task deployment (default off; requires plan.md Deploy Plan + deploy-plan.md)
  --no-deploy                     Explicitly disable deployment (overrides flow.json and saved --resume config)
  --deploy-gate <gated|auto>      Deployment gate mode (default gated; production/high-risk is always forced gated)
  --deploy-plan <path>            Repo-relative deploy plan file (default .super-orch/runtime/deploy-plan.md)
  --deploy-timeout <seconds>      Per-step deployment command timeout in seconds (default 900)
  --rollback                      Run ## 5. Rollback Commands from the deploy plan for the current run (acquires run.lock)
  --skip-env-check                Explicitly bypass rollback preflight missing-env-key block (marked envCheckSkipped=true in report/state)
  --env <name>                    Target environment for super-orch release commands
  --slug <name>                   Custom slug for archive folder, report and PRD filenames
  --no-report                     Skip generating distilled report.md
  --no-archive                    Skip archiving artifacts under archive/
  --verbose, -v                   Print every individual read/edit/shell tool call without collapsing
  --no-standalone                 Connect opencode to background service instead of --standalone
  --introspect <mode>             Self-introspection mode: local|auto|always|off (default: local from ~/.super-orch/config.json)
  --no-introspect                 Disable introspection (same as --introspect off)
  --introspect-sync               Run Layer 2 deep introspection synchronously after lock release (default: detached async)
  --title "<tab title>"           Orca managed terminal tab title when using --spawn
  -h, --help                      Show this help
`.trim());
}

export function quoteForShell(str) {
  const s = String(str);
  if (/^[a-zA-Z0-9._:/\\-]+$/.test(s)) return s;
  if (process.platform === 'win32') {
    return `"${s.replace(/`/g, '``').replace(/"/g, '`"').replace(/\$/g, '`$')}"`;
  }
  return `"${s.replace(/([\\"`$])/g, '\\$1')}"`;
}

export function buildSpawnCommand(argv) {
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

