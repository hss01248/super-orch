import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  killProcessTree,
  registerActiveChild,
  unregisterActiveChild,
} from '../retry.mjs';
import { redactSecretValues } from '../live-verify.mjs';
import { rewritePosixAndForPowerShell } from '../verify.mjs';
import { getRuntimePath } from '../paths.mjs';

const OUTPUT_CAPTURE_LIMIT = 24_000;
const OUTPUT_TAIL_CHARS = 4_000;
const CLOSE_GRACE_MS = 1_500;

function appendCapped(current, chunk) {
  const next = `${current}${chunk}`;
  if (next.length <= OUTPUT_CAPTURE_LIMIT) return next;
  return next.slice(next.length - OUTPUT_CAPTURE_LIMIT);
}

export function tailText(text, maxChars = OUTPUT_TAIL_CHARS) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  return value.slice(value.length - maxChars);
}

export function normalizeShellLang(lang) {
  const cleaned = String(lang ?? '')
    .trim()
    .toLowerCase();
  if (cleaned === 'ps1' || cleaned === 'powershell' || cleaned === 'pwsh') return 'powershell';
  if (cleaned === 'bash' || cleaned === 'shell' || cleaned === 'sh' || cleaned === '') return 'sh';
  return cleaned;
}

const PWSH_STEP_CHECK = [
  '$__soOk = $?',
  '$__soCode = $LASTEXITCODE',
  'if (-not $__soOk) { if ($__soCode -is [int] -and $__soCode -ne 0) { exit $__soCode }; exit 1 }',
  'if ($__soCode -is [int] -and $__soCode -ne 0) { exit $__soCode }',
].join('\n');

function wrapPowerShellExit(command) {
  const source = String(command ?? '').replace(/\r\n/g, '\n');
  const lines = source.split('\n');
  const hasMergedStderr = /2>&1/.test(source);
  const startsWithParam = /^\s*(?:#[^\n]*\n|\s)*param\s*\(/i.test(source);
  const out = startsWithParam
    ? []
    : [`$ErrorActionPreference = '${hasMergedStderr ? 'Continue' : 'Stop'}'`, '$global:LASTEXITCODE = 0'];
  const braceStack = [];
  let bracketDepth = 0;
  let parenDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let hereTerminator = null;
  let inBlockComment = false;

  const scanLine = (line) => {
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inSingle) {
        if (ch === "'") {
          if (line[i + 1] === "'") i += 1;
          else inSingle = false;
        }
        continue;
      }
      if (inDouble) {
        if (ch === '`') i += 1;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === '#') break;
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === '[') bracketDepth += 1;
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === '{') {
        const isHash = i > 0 && line[i - 1] === '@';
        braceStack.push(isHash ? 'hash' : 'block');
      } else if (ch === '}' && braceStack.length > 0) {
        braceStack.pop();
      }
    }
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (hereTerminator) {
      out.push(line);
      if (trimmed === hereTerminator) hereTerminator = null;
      continue;
    }
    if (inBlockComment) {
      out.push(line);
      if (trimmed.includes('#>')) inBlockComment = false;
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('<#')) {
      out.push(line);
      if (!trimmed.includes('#>')) inBlockComment = true;
      continue;
    }
    out.push(line);
    const hereStart = line.match(/@(["'])\s*$/);
    if (hereStart) {
      hereTerminator = hereStart[1] === '"' ? '"@' : "'@";
      continue;
    }
    scanLine(line);
    if (inSingle || inDouble) continue;
    if (bracketDepth > 0 || parenDepth > 0) continue;
    if (braceStack.includes('hash')) continue;
    if (/[|,`+\-*={]\s*$/.test(line) || /(?:&&|\|\|)\s*$/.test(line)) continue;
    if (/^\s*param\s*\(/i.test(trimmed)) continue;
    let nextTrimmed = '';
    for (let j = idx + 1; j < lines.length; j += 1) {
      const candidate = lines[j].trim();
      if (candidate) {
        nextTrimmed = candidate;
        break;
      }
    }
    if (/^(?:\||&&|\|\||\)|\]|,|\{|(?:else|elseif|catch|finally)\b)/i.test(nextTrimmed)) continue;
    if (braceStack.length > 0 && /^[\w"']+\s*=/.test(trimmed)) continue;
    out.push(PWSH_STEP_CHECK);
    out.push('$global:LASTEXITCODE = 0');
  }
  out.push('exit 0');
  return out.join('\n');
}

export function buildShellInvocation(lang, command, { platform = process.platform } = {}) {
  const normalized = normalizeShellLang(lang);
  const isWin = platform === 'win32';
  if (isWin) {
    const execCommand =
      normalized === 'powershell' ? command : rewritePosixAndForPowerShell(command);
    return {
      bin: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', wrapPowerShellExit(execCommand)],
      shellKind: 'powershell',
    };
  }
  if (normalized === 'powershell') {
    return {
      bin: 'pwsh',
      args: ['-NoProfile', '-NonInteractive', '-Command', wrapPowerShellExit(command)],
      shellKind: 'pwsh',
    };
  }
  return {
    bin: '/bin/sh',
    args: ['-lc', `set -e\n${command}`],
    shellKind: 'sh',
  };
}

/**
 * Execute one deploy/rollback/health command deterministically with per-step timeout,
 * active child tree registration, redaction, and captured output tails.
 */
export async function runShellStep(
  cwd,
  step,
  {
    timeoutMs = 15 * 60 * 1000,
    env = null,
    processEnv = null,
    logger = null,
    redactValues = [],
    closeGraceMs = CLOSE_GRACE_MS,
  } = {},
) {
  const normalizedStep =
    typeof step === 'string' ? { lang: 'sh', command: step } : step || { lang: 'sh', command: '' };
  const command = String(normalizedStep.command ?? '');
  const lang = normalizeShellLang(normalizedStep.lang);
  const invocation = buildShellInvocation(lang, command);
  const baseEnv = processEnv && typeof processEnv === 'object' ? processEnv : process.env;
  const childEnv = env && typeof env === 'object' ? { ...baseEnv, ...env } : baseEnv;
  const startedAt = Date.now();
  const safeCommand = redactSecretValues(command, redactValues);
  if (logger && typeof logger.info === 'function') {
    logger.info(`[deploy] Running (${lang}): ${safeCommand.split(/\r?\n/)[0]}${command.includes('\n') ? ' ...' : ''}`);
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(invocation.bin, invocation.args, {
        cwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        ok: false,
        command: safeCommand,
        rawCommand: command,
        lang,
        exitCode: 1,
        timedOut: false,
        durationSec: (Date.now() - startedAt) / 1000,
        stdout: '',
        stderr: redactSecretValues(err?.message || String(err), redactValues),
        tail: redactSecretValues(err?.message || String(err), redactValues),
      });
      return;
    }
    registerActiveChild(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitCodeSeen = null;
    let closeGraceTimer = null;

    const destroyPipes = () => {
      try {
        if (!child.stdout.destroyed) child.stdout.destroy();
      } catch {
        // ignore
      }
      try {
        if (!child.stderr.destroyed) child.stderr.destroy();
      } catch {
        // ignore
      }
    };

    const finish = (code, extraStderr = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      unregisterActiveChild(child);
      const exitCode = timedOut ? 124 : (code ?? 1);
      const safeStdout = redactSecretValues(stdout, redactValues);
      const safeStderr = redactSecretValues(`${stderr}${extraStderr || ''}`, redactValues);
      resolve({
        ok: !timedOut && exitCode === 0,
        command: safeCommand,
        rawCommand: command,
        lang,
        exitCode,
        timedOut,
        durationSec: (Date.now() - startedAt) / 1000,
        stdout: safeStdout,
        stderr: safeStderr,
        tail: tailText(`${safeStdout}${safeStdout && safeStderr ? '\n' : ''}${safeStderr}`),
      });
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              killProcessTree(child);
            } catch {
              // ignore kill failure
            }
            if (!closeGraceTimer && closeGraceMs >= 0) {
              closeGraceTimer = setTimeout(() => {
                destroyPipes();
                finish(exitCodeSeen ?? 124);
              }, closeGraceMs);
              if (typeof closeGraceTimer.unref === 'function') closeGraceTimer.unref();
            }
          }, timeoutMs)
        : null;

    child.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdout = appendCapped(stdout, s);
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr = appendCapped(stderr, s);
    });
    child.on('error', (err) => {
      finish(1, `\n${err?.message || String(err)}`);
    });
    child.on('exit', (code) => {
      exitCodeSeen = code ?? 1;
      if (!closeGraceTimer && closeGraceMs >= 0) {
        closeGraceTimer = setTimeout(() => {
          destroyPipes();
          finish(exitCodeSeen);
        }, closeGraceMs);
        if (typeof closeGraceTimer.unref === 'function') closeGraceTimer.unref();
      }
    });
    child.on('close', (code) => {
      finish(code ?? exitCodeSeen ?? 1);
    });
  });
}

/**
 * Execute command steps sequentially, stopping at the first failure.
 */
export async function runCommandSteps(cwd, steps, options = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const results = [];
  for (let i = 0; i < list.length; i += 1) {
    const res = await runShellStep(cwd, list[i], options);
    results.push({ ...res, index: i + 1 });
    if (!res.ok) {
      return {
        ok: false,
        failedIndex: i,
        failedCommand: res.command,
        failedRes: res,
        results,
      };
    }
  }
  return { ok: true, failedIndex: null, failedCommand: null, failedRes: null, results };
}

function commandFenceLang(lang) {
  return normalizeShellLang(lang) === 'powershell' ? 'powershell' : 'sh';
}

function renderCommandList(commands) {
  if (!Array.isArray(commands) || commands.length === 0) return ['(none)'];
  const lines = [];
  commands.forEach((step, idx) => {
    const lang = commandFenceLang(step.lang);
    lines.push(`${idx + 1}. \`${step.command.split(/\r?\n/)[0]}${step.command.includes('\n') ? ' ...' : ''}\``);
    lines.push(`\`\`\`${lang}`);
    lines.push(step.command);
    lines.push('```');
  });
  return lines;
}

function formatDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n)) return 'n/a';
  return `${n.toFixed(2)}s`;
}

export function renderDeployPreview({
  planInfo,
  commit = null,
  branch = null,
  target = null,
  now = new Date(),
  planFileRel = null,
} = {}) {
  const metadata = planInfo?.metadata || {};
  const planRel = planFileRel || planInfo?.planFileRel || '.super-orch/runtime/deploy-plan.md';
  const releaseChanges = String(planInfo?.releaseChanges || '').trim();
  const lines = [
    '# Deploy Preview',
    '',
    `- **Status**: awaiting confirmation / not executed`,
    `- **Environment**: ${metadata.environment || target || 'unspecified'}`,
    `- **Target Branch**: ${branch || 'n/a'}`,
    `- **Commit**: ${commit || 'n/a'}`,
    `- **Gate**: ${planInfo?.effectiveGate || 'gated'}`,
    `- **RequireCleanTree**: ${planInfo?.effectiveRequireCleanTree !== false}`,
    `- **RiskLevel**: ${metadata.riskLevel || 'low'}`,
    `- **BranchConstraint**: ${metadata.branchConstraint || 'none'}`,
    `- **Deploy Plan**: ${planRel}`,
    `- **Generated**: ${now instanceof Date ? now.toISOString() : String(now)}`,
    '',
    '## Release & Data Changes',
    '',
    ...(releaseChanges ? releaseChanges.split(/\r?\n/) : ['(none)']),
    '',
    '## Deploy Commands',
    '',
    ...renderCommandList(planInfo?.deployCommands || []),
    '',
    '## Health Check / Smoke',
    '',
    ...(planInfo?.healthCommands?.length
      ? renderCommandList(planInfo.healthCommands)
      : ['(no deterministic command)']),
    ...(planInfo?.aiCheck ? ['', `AI Check: ${planInfo.aiCheck}`] : []),
    '',
    '## Rollback Commands',
    '',
    ...renderCommandList(planInfo?.rollbackCommands || []),
    '',
  ];
  return lines.join('\n');
}

function renderStepResults(results, { redactValues = [] } = {}) {
  if (!Array.isArray(results) || results.length === 0) return ['(none)'];
  const lines = [];
  results.forEach((res, idx) => {
    lines.push(
      `### Step ${idx + 1} — ${res.ok ? 'PASS' : res.timedOut ? 'TIMEOUT' : 'FAIL'} (exit ${res.exitCode}, ${formatDuration(res.durationSec)})`,
      '',
      `\`\`\`${commandFenceLang(res.lang)}`,
      redactSecretValues(res.command || '', redactValues),
      '```',
    );
    const safeStdout = redactSecretValues(res.stdout || '', redactValues);
    const safeStderr = redactSecretValues(res.stderr || '', redactValues);
    if (safeStdout.trim()) {
      lines.push('', 'stdout (tail):', '```text', tailText(safeStdout), '```');
    }
    if (safeStderr.trim()) {
      lines.push('', 'stderr (tail):', '```text', tailText(safeStderr), '```');
    }
    lines.push('');
  });
  return lines;
}

function renderDiagnoseSection(diagnose, redactValues) {
  if (!diagnose) return [];
  const safe = (value) => redactSecretValues(String(value ?? ''), redactValues);
  const lines = ['', '## AI Diagnose (read-only)'];
  if (diagnose.summary) lines.push('', `- **Summary**: ${safe(diagnose.summary)}`);
  if (diagnose.rootCause) lines.push(`- **Root Cause**: ${safe(diagnose.rootCause)}`);
  if (diagnose.suggestion) lines.push(`- **Suggestion**: ${safe(diagnose.suggestion)}`);
  if (Array.isArray(diagnose.issues) && diagnose.issues.length > 0) {
    for (const issue of diagnose.issues) lines.push(`- ${safe(issue)}`);
  }
  return lines;
}

export function renderDeployReport({
  planInfo,
  result = {},
  commit = null,
  branch = null,
  target = null,
  now = new Date(),
  planFileRel = null,
  mode = 'deploy',
  redactValues = [],
} = {}) {
  const metadata = planInfo?.metadata || {};
  const status = result.status || 'unknown';
  const generatedAt = now instanceof Date ? now.toISOString() : String(now);
  const errors = Array.isArray(result.errors) ? result.errors : [];
  const lines = [
    `# Deploy ${mode === 'rollback' ? 'Rollback ' : ''}Report`,
    '',
    `- **Status**: ${status === 'rolled_back' ? '已回滚 (rolled_back)' : status === 'passed' ? '部署通过 (passed)' : status === 'failed' ? '失败 (failed)' : status}`,
    `- **Environment**: ${metadata.environment || target || 'unspecified'}`,
    `- **Target Branch**: ${branch || 'n/a'}`,
    `- **Commit**: ${commit || 'n/a'}`,
    `- **Rollback Reference**: ${result.rollbackRef || commit || 'n/a'}`,
    `- **Gate**: ${planInfo?.effectiveGate || 'gated'}`,
    `- **RequireCleanTree**: ${planInfo?.effectiveRequireCleanTree !== false}`,
    `- **Deploy Plan**: ${planFileRel || planInfo?.planFileRel || '.super-orch/runtime/deploy-plan.md'}`,
    `- **Generated**: ${generatedAt}`,
    '',
    '## Summary',
    '',
    `- **Mode**: ${mode}`,
    `- **Status**: ${status}`,
  ];
  if (result.failedStage) lines.push(`- **Failed Stage**: ${result.failedStage}`);
  if (result.failedCommand) lines.push(`- **Failed Command**: \`${String(result.failedCommand).split(/\r?\n/)[0]}\``);
  if (result.exitCode != null) lines.push(`- **Exit Code**: ${result.exitCode}`);
  if (result.timedOut) lines.push('- **Timed Out**: true');
  if (result.envCheckSkipped === true) {
    lines.push('- **Env Check Skipped**: true (envCheckSkipped: true; rollback env preflight bypassed with --skip-env-check)');
  }
  if (result.skippedReason) lines.push(`- **Skipped Reason**: ${result.skippedReason}`);
  if (Array.isArray(result.deploySteps)) {
    lines.push(`- **Deploy Steps**: ${result.deploySteps.length}`);
  }
  if (Array.isArray(result.healthSteps)) {
    lines.push(`- **Health Check Steps**: ${result.healthSteps.length}`);
  }
  if (Array.isArray(result.rollbackSteps)) {
    lines.push(`- **Rollback Steps**: ${result.rollbackSteps.length}`);
  }
  if (errors.length > 0) {
    lines.push('', '## Errors', '');
    for (const err of errors) {
      lines.push(`- ${redactSecretValues(String(err ?? ''), redactValues)}`);
    }
  }

  if (mode === 'rollback') {
    lines.push('', '## Rollback Steps', '', ...renderStepResults(result.rollbackSteps || result.steps || [], { redactValues }));
  } else {
    lines.push('', '## Deploy Steps', '', ...renderStepResults(result.deploySteps || [], { redactValues }));
    lines.push('', '## Health Checks', '');
    if (Array.isArray(result.healthSteps) && result.healthSteps.length > 0) {
      lines.push(...renderStepResults(result.healthSteps, { redactValues }));
    } else if (planInfo?.aiCheck && result.aiCheckResult) {
      lines.push(
        `- **AI Check**: ${result.aiCheckResult.ok ? 'PASS' : 'FAIL'}${result.aiCheckResult.summary ? ` — ${redactSecretValues(String(result.aiCheckResult.summary), redactValues)}` : ''}`,
      );
    } else {
      lines.push(`(none)`);
    }
    if (planInfo?.aiCheck) {
      lines.push('', `- **AI Check Description**: ${planInfo.aiCheck}`);
      if (result.aiCheckResult) {
        lines.push(
          `- **AI Check Result**: ${result.aiCheckResult.ok ? 'PASS' : 'FAIL'}${result.aiCheckResult.summary ? ` — ${redactSecretValues(String(result.aiCheckResult.summary), redactValues)}` : ''}`,
        );
      }
    }
  }

  lines.push('', '## Rollback Commands (reference)', '', ...renderCommandList(planInfo?.rollbackCommands || []));
  lines.push(...renderDiagnoseSection(result.diagnose, redactValues));
  lines.push('');
  const markdown = lines.join('\n');
  return redactSecretValues(markdown, redactValues);
}

function resolveDeployArtifactPath(cwd, fileName, data = {}, options = {}) {
  const optionOutDir =
    typeof options === 'string'
      ? options
      : options && typeof options === 'object'
        ? options.outDir ?? null
        : null;
  const outDir = optionOutDir ?? data?.outDir ?? data?.runtimeOutDir ?? null;
  if (outDir !== null && outDir !== undefined && String(outDir).trim()) {
    const raw = String(outDir).trim();
    const dirAbs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
    return path.join(dirAbs, fileName);
  }
  return getRuntimePath(cwd, fileName);
}

export function writeDeployPreview(cwd, data = {}, options = {}) {
  const targetPath = resolveDeployArtifactPath(cwd, 'deploy-preview.md', data, options);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const content = redactSecretValues(renderDeployPreview(data), data.redactValues || []);
  fs.writeFileSync(targetPath, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
  return targetPath;
}

export function writeDeployReport(cwd, data = {}, options = {}) {
  const targetPath = resolveDeployArtifactPath(cwd, 'deploy-report.md', data, options);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const content = renderDeployReport(data);
  fs.writeFileSync(targetPath, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
  return targetPath;
}
