import fs from 'node:fs';
import path from 'node:path';
import {
  cancelBtwBundle,
  getBtwStatus,
  listBtwBundles,
  submitBtwBundle,
  validateBtwBundle,
} from '../btw.mjs';

export function printBtwHelp() {
  console.log(`
Super-Orch btw — Mid-run steering mailbox (/super-orch-btw backend CLI, lock-free)

USAGE
  super-orch btw status [--json]                  Show backend liveness, state summary, inbox queue, effective baseline paths, recent results
  super-orch btw validate --dir <path> [--json]   Run 0ms Shift-Left validation on a staged change bundle
  super-orch btw submit --dir <path> [--json]     Validate and atomically enqueue a change bundle into .super-orch/runtime/btw/inbox/
  super-orch btw list [--json]                    List pending inbox bundles and recent processed/results records
  super-orch btw cancel <id> [--json]             Cancel a still-queued bundle in .super-orch/runtime/btw/inbox/ (fails if consumed/not found)

OPTIONS
  --dir <path>   Bundle directory containing manifest.json (+ delta.md/plan.md/prd.md/cases.md)
  --json         Print machine-readable JSON output
  -h, --help     Show this help

NOTES
  - Commands under "btw" never acquire run.lock and can run concurrently with an active pipeline.
  - changeType: note_only | patch_tests | delta_implement | rollback_and_redo.
  - submit returns id, changeType, summary, backendRunning, currentStep, effectiveAfterStep, queuedCount and cancelCommand.
`.trim());
}

export function parseBtwArgs(args) {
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

export function printBtwStatusText(status) {
  const lines = [];
  lines.push(`Backend: ${status.backendRunning ? `running (pid ${status.runLock?.pid ?? 'unknown'})` : 'not running'}`);
  lines.push(
    `State: ${status.state?.exists ? `status=${status.state.status || 'n/a'} currentStep=${status.state.currentStep || 'n/a'} steeringCount=${status.state.steeringCount || 0} deltaCycle=${status.state.deltaCycle || 0}` : 'no state.json'}`,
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

export async function handleBtwCli(args, cwd) {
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

