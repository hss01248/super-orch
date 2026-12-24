import {
  getReleaseHistory,
  getReleaseStatus,
  runReleaseExecute,
  runReleasePlan,
  runReleaseRollback,
  getReleaseStatusLabel,
} from '../deploy/release.mjs';
import { initDeployAssets } from '../deploy/assets.mjs';

const RELEASE_COMMANDS = new Set(['init', 'plan', 'run', 'rollback', 'status', 'history']);

export function printReleaseHelp() {
  console.log(`
Super-Orch release — Project-level deploy assets & unified multi-requirement release

USAGE
  super-orch release init                          Idempotently scaffold .super-orch/deploy/ asset repository
  super-orch release plan [--env <name>] [--since <ref>] [--ai-summary] [--deploy-plan <path>] [--json]
  super-orch release run [--env <name>] [--approve] [--commit] [--deploy-plan <path>] [--deploy-timeout <seconds>] [--dry-run] [--json]
  super-orch release rollback [--env <name>] [--release-id <id>] [--deploy-plan <path>] [--skip-env-check] [--commit] [--json]
  super-orch release status [--env <name>] [--json]
  super-orch release history [--env <name>] [--json]

OPTIONS
  --env <name>            Target environment (default from .super-orch/deploy/config.json defaultEnv)
  --since <ref>           Explicit anchor ref overriding ledger/tag/fallback anchor
  --ai-summary            Optional strictly read-only AI release summary (default zero-LLM cost)
  --approve               Single-use approval for gated/production release run (bound to dual fingerprints)
  --commit                Explicitly commit ONLY .super-orch/deploy/releases/ ledger changes locally (never pushes)
  --release-id <id>       Target release id for rollback (default: latest passed/failed record for env)
  --dry-run               Validate current release plan/pointers/fingerprints without executing commands
  --deploy-plan <path>    Repo-relative deploy plan file (optional task-level layer/override)
  --deploy-timeout <s>    Per-step deploy/rollback command timeout in seconds
  --skip-env-check        Bypass rollback missing-env-key block explicitly (marked envCheckSkipped=true)
  --json                  Print machine-readable JSON output
  -h, --help              Show this help

NOTES
  - Never pushes code or tags automatically; --commit only creates a local ledger commit.
  - Unified release terminal statuses: passed | failed | rolled_back | blocked_prior_env | blocked_gate | cancelled.
`.trim());
}

function parseReleaseArgs(args = []) {
  const opts = {
    command: null,
    positionals: [],
    env: null,
    since: null,
    aiSummary: false,
    approve: false,
    commit: false,
    skipEnvCheck: false,
    deployTimeoutMs: undefined,
    deployPlan: null,
    releaseId: null,
    json: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const takeValue = (name) => {
      if (i + 1 >= args.length || args[i + 1] === undefined) {
        throw new Error(`Missing value for ${name}`);
      }
      return args[++i];
    };
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--ai-summary') opts.aiSummary = true;
    else if (arg === '--approve') opts.approve = true;
    else if (arg === '--commit') opts.commit = true;
    else if (arg === '--skip-env-check') opts.skipEnvCheck = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--env') opts.env = takeValue('--env');
    else if (arg.startsWith('--env=')) opts.env = arg.slice('--env='.length);
    else if (arg === '--since') opts.since = takeValue('--since');
    else if (arg.startsWith('--since=')) opts.since = arg.slice('--since='.length);
    else if (arg === '--deploy-plan') opts.deployPlan = takeValue('--deploy-plan');
    else if (arg.startsWith('--deploy-plan=')) opts.deployPlan = arg.slice('--deploy-plan='.length);
    else if (arg === '--release-id') opts.releaseId = takeValue('--release-id');
    else if (arg.startsWith('--release-id=')) opts.releaseId = arg.slice('--release-id='.length);
    else if (arg === '--deploy-timeout') {
      const raw = takeValue('--deploy-timeout');
      const seconds = Number(raw);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error('Invalid --deploy-timeout value (expected positive seconds)');
      }
      opts.deployTimeoutMs = Math.trunc(seconds * 1000);
    } else if (arg.startsWith('--deploy-timeout=')) {
      const seconds = Number(arg.slice('--deploy-timeout='.length));
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error('Invalid --deploy-timeout value (expected positive seconds)');
      }
      opts.deployTimeoutMs = Math.trunc(seconds * 1000);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.positionals.push(arg);
    }
  }
  const first = opts.positionals[0];
  if (first) {
    if (!RELEASE_COMMANDS.has(first)) {
      throw new Error(`Unknown release subcommand: ${first}. Run \`super-orch release --help\`.`);
    }
    opts.command = first;
    opts.positionals.shift();
  } else {
    opts.command = 'status';
  }
  return opts;
}

function printPlanResult(result, opts) {
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(
    `📋 发布规划: releaseId=${result.releaseId} · env=${result.env} · target=${result.target} · commit=${String(result.commit || 'n/a').slice(0, 12)} · branch=${result.branch || 'n/a'}`,
  );
  const anchor = result.anchor || {};
  console.log(
    `锚点: source=${anchor.anchorSource || 'n/a'} · commit=${anchor.anchorCommit || 'n/a'}${anchor.anchorTag ? ` · tag=${anchor.anchorTag}` : ''}${anchor.fallbackUsed ? ' · ⚠️ 首次发布兜底区间 (fallback_recent_20)' : ''}`,
  );
  console.log(`提交区间数量: ${result.commits?.length || 0}`);
  const requirementItems = Array.isArray(result.requirements) ? result.requirements : [];
  console.log(
    `关联需求 (${requirementItems.length || result.requirementCount || 0}): ${
      requirementItems.map((req) => req.slug).join(', ') || '(none)'
    }`,
  );
  for (const req of requirementItems) {
    const docs = [
      ...(req.prdFiles || []).map((p) => `PRD: ${p}`),
      ...(req.devReports || []).map((p) => `Report: ${p}`),
    ];
    if (req.task || docs.length > 0) {
      console.log(
        `  - ${req.slug || 'task'}${req.task ? `: ${req.task}` : ''}${docs.length > 0 ? ` · ${docs.join(' · ')}` : ''}`,
      );
    }
  }
  if (Array.isArray(result.unmatchedCommits) && result.unmatchedCommits.length > 0) {
    console.log(`未关联提交 (${result.unmatchedCommits.length}):`);
    for (const commit of result.unmatchedCommits) {
      console.log(`  - ${String(commit.shortHash || commit.hash || '').slice(0, 8)} ${commit.subject}`);
    }
  }
  if (result.priorEnvCheck?.priorEnv) {
    const p = result.priorEnvCheck;
    console.log(
      `前置环境检查: priorEnv=${p.priorEnv} · satisfied=${p.satisfied} · requirePriorEnv=${p.required}${
        p.warning ? ` · ${p.required ? '⛔ 将硬阻断' : '⚠️ 警告'} : ${p.warning}` : ''
      }`,
    );
  }
  if (result.envCheck) {
    const envCheck = result.envCheck;
    console.log(
      `环境变量检查: ${envCheck.ok ? '就绪' : `缺失键 ${envCheck.missingEnvKeys.join(', ')}`}${
        envCheck.requiredEnvKeys?.length ? ` (必需键: ${envCheck.requiredEnvKeys.join(', ')})` : ''
      }`,
    );
  }
  const info = result.planInfo || {};
  console.log(
    `部署/健康/回滚命令: ${info.deployCommands?.length || 0} / ${info.healthCommands?.length || 0} / ${info.rollbackCommands?.length || 0} · gate=${info.effectiveGate || 'gated'} · risk=${info.metadata?.riskLevel || 'low'}`,
  );
  for (const [label, commands] of [
    ['部署', info.deployCommands],
    ['健康检查', info.healthCommands],
    ['回滚', info.rollbackCommands],
  ]) {
    if (!Array.isArray(commands)) continue;
    for (let i = 0; i < commands.length; i += 1) {
      const step = commands[i];
      const command = typeof step === 'string' ? step : step?.command || '';
      const firstLine = String(command).split(/\r?\n/)[0].trim();
      if (firstLine) console.log(`  ${label} ${i + 1}: ${firstLine}`);
    }
  }
  console.log(`planFingerprint: ${result.planFingerprint}`);
  console.log(`engineApprovalFingerprint: ${result.engineApprovalFingerprint}`);
  console.log(`预览: ${result.previewRelPath || result.previewPath}`);
  console.log(`渲染计划: ${result.renderedPlanRelPath}`);
  if (result.aiSummary) {
    console.log('');
    console.log('AI 发布摘要 (只读):');
    console.log(result.aiSummary);
  }
  if (result.warnings?.length) {
    for (const warning of result.warnings) console.log(`⚠️ ${warning}`);
  }
  const deployPlanHint = result.deployPlanRel ? ` --deploy-plan ${result.deployPlanRel}` : '';
  console.log(
    `下一步: 审阅预览后运行 \`super-orch release run --env ${result.env}${deployPlanHint}${info.effectiveGate === 'gated' || info.isProductionOrHighRisk ? ' --approve' : ''}\``,
  );
}

function printRunResult(result, opts) {
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const label = result.statusLabel || getReleaseStatusLabel(result.status);
  const icon =
    result.status === 'passed' || result.status === 'rolled_back'
      ? '✅'
      : result.status === 'blocked_prior_env'
        ? '⛔'
        : result.status === 'blocked_gate'
          ? '🙋'
          : result.status === 'cancelled'
            ? '🚫'
            : result.status === 'dry_run'
              ? '🧪'
              : '❌';
  console.log(
    `${icon} ${label}: releaseId=${result.releaseId || 'n/a'} · env=${result.env || 'n/a'} · target=${result.target || 'n/a'} · commit=${String(result.commit || 'n/a').slice(0, 12)} · branch=${result.branch || 'n/a'}`,
  );
  if (result.envCheckSkipped === true) {
    console.log('⚠️ envCheckSkipped: true (已显式跳过环境变量检查)');
  }
  if (result.missingEnvKeys?.length) {
    console.log(`缺失环境变量键: ${result.missingEnvKeys.join(', ')}`);
  }
  if (result.reportPath || result.reportRelPath) {
    console.log(`详细报告: ${result.reportPath || result.reportRelPath}`);
  }
  if (result.ledgerRel || result.ledgerPath) {
    console.log(`发布台账: ${result.ledgerRel || result.ledgerPath}`);
  }
  if (result.tag) console.log(`本地标签: ${result.tag} (不自动 push)`);
  if (result.commitResult?.committed) {
    console.log(`台账本地提交: ${result.commitResult.hash || ''} (${result.commitResult.subject || 'ledger commit'})`);
  }
  if (result.previewRelPath || result.previewPath) {
    console.log(`发布预览: ${result.previewRelPath || result.previewPath}`);
  }
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    console.log('阻断/错误原因:');
    for (const err of result.errors) console.log(`  - ${err}`);
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    for (const warning of result.warnings) console.log(`⚠️ ${warning}`);
  }
  if (result.status === 'blocked_gate') {
    console.log(
      `提示: 若需重新审阅或指纹变化，运行 \`super-orch release plan --env ${result.env || opts.env || '<env>'}\` 后携带 --approve 执行。`,
    );
  } else if (result.status === 'failed') {
    console.log(
      `提示: 查看报告修复后重新运行 \`super-orch release plan --env ${result.env || opts.env || '<env>'}\` 再发布，或运行 \`super-orch release rollback --env ${result.env || opts.env || '<env>'}\` 显式回滚。`,
    );
  } else if (result.status === 'rolled_back') {
    console.log('回滚完成；台账与脱敏报告已更新。');
  }
}

export async function handleReleaseCli(args = [], cwd = process.cwd(), deps = {}) {
  let opts;
  try {
    opts = parseReleaseArgs(args);
  } catch (err) {
    console.error(`[Super-Orch release Error] ${err?.message || err}`);
    process.exitCode = 1;
    return { ok: false, error: err?.message || String(err), exitCode: 1 };
  }
  if (opts.help) {
    printReleaseHelp();
    process.exitCode = 0;
    return { ok: true, help: true, exitCode: 0 };
  }
  const baseDeps = deps && typeof deps === 'object' ? deps : {};
  try {
    if (opts.command === 'init') {
      const res = initDeployAssets(cwd);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `部署资产已初始化: ${res.deployDir} (created=${res.createdCount}, skipped=${res.skippedCount})`,
        );
        for (const rel of res.created) console.log(`Created ${rel}`);
        for (const rel of res.skipped) console.log(`Kept existing ${rel}`);
      }
      process.exitCode = 0;
      return { ok: true, result: res, exitCode: 0 };
    }
    if (opts.command === 'plan') {
      const result = await runReleasePlan({
        cwd,
        env: opts.env,
        since: opts.since,
        aiSummary: opts.aiSummary,
        deployPlan: opts.deployPlan,
        deployTimeoutMs: opts.deployTimeoutMs,
        ...baseDeps,
      });
      if (result.ok) printPlanResult(result, opts);
      else if (opts.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.error(`[Super-Orch release Error] 发布规划失败 (${result.blockedKind || result.status})`);
        for (const err of result.errors || []) console.error(`- ${err}`);
      }
      const exitCode = result.ok ? 0 : 1;
      process.exitCode = exitCode;
      return { ok: result.ok, result, exitCode };
    }
    if (opts.command === 'run') {
      const result = await runReleaseExecute({
        cwd,
        env: opts.env,
        approve: opts.approve,
        commit: opts.commit,
        deployPlan: opts.deployPlan,
        deployTimeoutMs: opts.deployTimeoutMs,
        dryRun: opts.dryRun,
        ...baseDeps,
      });
      printRunResult(result, opts);
      if (!result.ok && !opts.json && Array.isArray(result.errors) && result.errors.length === 0) {
        console.error(`[Super-Orch release Error] ${result.status}`);
      }
      const exitCode =
        result.status === 'passed' || result.status === 'dry_run' ? 0 : 1;
      process.exitCode = exitCode;
      return { ok: exitCode === 0, result, exitCode };
    }
    if (opts.command === 'rollback') {
      const result = await runReleaseRollback({
        cwd,
        env: opts.env,
        releaseId: opts.releaseId,
        deployPlan: opts.deployPlan,
        deployTimeoutMs: opts.deployTimeoutMs,
        skipEnvCheck: opts.skipEnvCheck,
        commit: opts.commit,
        ...baseDeps,
      });
      printRunResult(result, opts);
      const exitCode = result.status === 'rolled_back' ? 0 : 1;
      process.exitCode = exitCode;
      return { ok: exitCode === 0, result, exitCode };
    }
    if (opts.command === 'status') {
      const result = getReleaseStatus(cwd, { env: opts.env || null });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `Super-Orch Release Status (env=${opts.env || result.env}): status=${result.status || 'none'} · releaseId=${result.releaseId || 'n/a'}`,
        );
        if (result.latest) {
          const latest = result.latest;
          console.log(
            `Latest: env=${latest.env} releaseId=${latest.releaseId} status=${latest.status} commit=${String(latest.commit || 'n/a').slice(0, 12)} requirements=${latest.requirementCount ?? 0} finishedAt=${latest.finishedAt || latest.startedAt || 'n/a'}${latest.envCheckSkipped ? ' envCheckSkipped=true' : ''}`,
          );
        } else {
          console.log('Latest: (none)');
        }
        if (!opts.env && result.latestByEnv && Object.keys(result.latestByEnv).length > 0) {
          console.log('Environments:');
          for (const [envName, record] of Object.entries(result.latestByEnv)) {
            console.log(
              `- ${envName} · releaseId=${record.releaseId || 'n/a'} · status=${record.status || 'none'} · commit=${String(record.commit || 'n/a').slice(0, 12)} · requirements=${record.requirementCount ?? 0} · finishedAt=${record.finishedAt || record.startedAt || 'n/a'}`,
            );
          }
        }
        if (result.pointer) {
          console.log(
            `Pending plan pointer: releaseId=${result.pointer.releaseId} env=${result.pointer.env} commit=${String(result.pointer.commit || 'n/a').slice(0, 12)}`,
          );
        }
        for (const err of result.errors || []) console.log(`⚠️ ${err}`);
        console.log(`Ledger: ${result.ledgerRel} (${result.ledgerExists ? 'exists' : 'not created yet'})`);
      }
      process.exitCode = 0;
      return { ok: true, result, exitCode: 0 };
    }
    if (opts.command === 'history') {
      const result = getReleaseHistory(cwd, { env: opts.env || null });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `Super-Orch Release History (${opts.env ? `env=${opts.env}` : 'all envs'}): ${result.total} record(s)`,
        );
        if (result.records.length === 0) console.log('(none)');
        for (const record of result.records) {
          console.log(
            `- ${record.releaseId} · env=${record.env} · status=${record.status} · commit=${String(record.commit || 'n/a').slice(0, 12)} · requirements=${record.requirementCount ?? 0} · finishedAt=${record.finishedAt || record.startedAt || 'n/a'}${record.envCheckSkipped ? ' · envCheckSkipped=true' : ''}${record.tag ? ` · tag=${record.tag}` : ''}`,
          );
        }
        for (const err of result.errors || []) console.log(`⚠️ ${err}`);
      }
      process.exitCode = 0;
      return { ok: true, result, exitCode: 0 };
    }
    throw new Error(`Unsupported release subcommand: ${opts.command}`);
  } catch (err) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2));
    } else {
      console.error(`[Super-Orch release Error] ${err?.message || String(err)}`);
    }
    process.exitCode = 1;
    return { ok: false, error: err?.message || String(err), exitCode: 1 };
  }
}
