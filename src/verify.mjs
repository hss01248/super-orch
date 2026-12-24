import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from './paths.mjs';
import { spawn } from 'node:child_process';
import { killProcessTree, registerActiveChild, unregisterActiveChild } from './retry.mjs';

const VERIFY_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;

/**
 * Update fenced code block state for a line (supports ``` and ~~~ fences).
 */
export function stepFenceState(line, activeFence) {
  const match = String(line ?? '').match(/^\s{0,3}(`{3,}|~{3,})/);
  if (!match) return activeFence;
  const marker = match[1];
  const ch = marker[0];
  if (!activeFence) {
    return { ch, len: marker.length };
  }
  if (activeFence.ch === ch && marker.length >= activeFence.len && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
    return null;
  }
  return activeFence;
}

/**
 * Split a markdown document on level-2 headings (`## ...`) while ignoring headings inside fenced code blocks.
 */
export function splitMarkdownH2(markdown) {
  const source = String(markdown ?? '');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const preamble = [];
  const sections = [];
  let current = null;
  let fence = null;

  for (const line of lines) {
    const nextFence = stepFenceState(line, fence);
    const toggledFence = nextFence !== fence;
    if (!fence && !toggledFence && /^##\s+/.test(line)) {
      current = { heading: line, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
    fence = nextFence;
  }
  return { eol, preamble, sections };
}

export function joinMarkdownH2(parsed) {
  const lines = [...parsed.preamble];
  for (const section of parsed.sections) {
    lines.push(section.heading, ...section.lines);
  }
  return lines.join(parsed.eol);
}

/**
 * Extract the body text under a level-2 markdown heading (`## ...`) until the next `## ` heading or EOF.
 * Fenced code blocks are respected so shell/python `##` comments do not split sections.
 */
export function extractMarkdownSection(markdown, headingPattern) {
  if (!markdown) return '';
  const { sections } = splitMarkdownH2(markdown);
  for (const section of sections) {
    const title = section.heading.replace(/^##\s+/, '').trim();
    if (headingPattern.test(title)) {
      return section.lines.join('\n');
    }
  }
  return '';
}

/**
 * Inspect the `## Verify Commands` section of `.super-orch/runtime/plan.md`.
 * Distinguishes real runnable commands, explicit `none/skip/无`, and empty/comment placeholders.
 */
export function inspectVerifyCommandsSection(planText) {
  const section = extractMarkdownSection(planText, /^verify\s+commands$/i);
  if (!section) {
    return { hasSection: false, hasExplicitNone: false, hasPlaceholder: false, commands: [] };
  }
  const commands = [];
  let hasExplicitNone = false;
  let hasPlaceholder = false;

  const fenceRegex = /```[^\r\n]*\r?\n([\s\S]*?)```/g;
  let fenceMatch;
  while ((fenceMatch = fenceRegex.exec(section)) !== null) {
    for (const rawLine of fenceMatch[1].split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) continue;
      if (/^(none|n\/a|skip|无)$/i.test(line)) {
        return { hasSection: true, hasExplicitNone: true, hasPlaceholder: false, commands: [] };
      }
      if (VERIFY_PLACEHOLDER_RE.test(line)) {
        hasPlaceholder = true;
        continue;
      }
      commands.push(line);
    }
  }

  if (commands.length === 0 && !hasExplicitNone) {
    for (const rawLine of section.split(/\r?\n/)) {
      const line = rawLine.trim();
      const bullet = line.match(/^[-*]\s+`([^`]+)`/);
      if (bullet && bullet[1].trim()) {
        const cmd = bullet[1].trim();
        if (/^(none|n\/a|skip|无)$/i.test(cmd)) {
          hasExplicitNone = true;
          return { hasSection: true, hasExplicitNone: true, hasPlaceholder: false, commands: [] };
        }
        if (VERIFY_PLACEHOLDER_RE.test(cmd)) {
          hasPlaceholder = true;
          continue;
        }
        commands.push(cmd);
      }
    }
  }

  if (!hasPlaceholder && VERIFY_PLACEHOLDER_RE.test(section.replace(/<!--[\s\S]*?-->/g, ''))) {
    hasPlaceholder = true;
  }

  return { hasSection: true, hasExplicitNone, hasPlaceholder, commands };
}

/**
 * Extract shell commands from the `## Verify Commands` section of `.super-orch/runtime/plan.md`.
 * Supports fenced code blocks (```sh / ```bash / ```powershell / ```) or bullet items (`- \`cmd\``).
 */
export function extractVerifyCommandsFromPlan(planText) {
  return inspectVerifyCommandsSection(planText).commands;
}

export function detectProjectVerifyCommands(cwd) {
  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
      const scripts = pkg.scripts || {};
      const runner = fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : fs.existsSync(path.join(cwd, 'yarn.lock'))
          ? 'yarn'
          : 'npm run';
      const picked = [];
      for (const name of ['typecheck', 'check', 'build', 'test']) {
        if (scripts[name] && !/no test specified/i.test(String(scripts[name]))) {
          picked.push(runner === 'npm run' ? `npm run ${name}` : `${runner} ${name}`);
          if (picked.length >= 2) break;
        }
      }
      if (picked.length > 0) return picked;
    } catch {
      // ignore malformed package.json
    }
  }

  if (fs.existsSync(path.join(cwd, 'gradlew.bat')) || fs.existsSync(path.join(cwd, 'gradlew'))) {
    const gradlew = process.platform === 'win32' && fs.existsSync(path.join(cwd, 'gradlew.bat')) ? '.\\gradlew.bat' : './gradlew';
    return [`${gradlew} test`];
  }

  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) {
    return ['cargo check'];
  }

  if (fs.existsSync(path.join(cwd, 'go.mod'))) {
    return ['go test ./...'];
  }

  if (fs.existsSync(path.join(cwd, 'pyproject.toml')) || fs.existsSync(path.join(cwd, 'pytest.ini'))) {
    return ['pytest'];
  }

  return [];
}

export function resolveVerifyCommands({ cwd, config, planText = '' }) {
  if (config.noVerify) {
    return { source: 'disabled', commands: [] };
  }
  if (Array.isArray(config.verify) && config.verify.length > 0) {
    return { source: 'config/cli', commands: config.verify };
  }
  const fromPlan = extractVerifyCommandsFromPlan(planText);
  if (fromPlan.length > 0) {
    return { source: 'plan.md', commands: fromPlan };
  }
  const detected = detectProjectVerifyCommands(cwd);
  if (detected.length > 0) {
    return { source: 'auto-detect', commands: detected };
  }
  return { source: 'none', commands: [] };
}

/**
 * Rewrite unquoted top-level POSIX `&&` chains into Windows PowerShell 5.1 compatible
 * sequential statements that stop on the first failing native command or cmdlet.
 * Leaves commands without top-level `&&` untouched.
 */
export function rewritePosixAndForPowerShell(command) {
  const src = String(command ?? '');
  if (!src.includes('&&')) return src;

  const segments = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'") {
        if (src[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '`') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '#' && (i === 0 || /[\r\n;\s]/.test(src[i - 1]))) {
      const nl = src.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
    } else if (
      ch === '&' &&
      src[i + 1] === '&' &&
      parenDepth === 0 &&
      braceDepth === 0
    ) {
      segments.push(src.slice(start, i).trim());
      i += 1;
      start = i + 1;
    }
  }

  if (segments.length === 0) return src;
  segments.push(src.slice(start).trim());
  if (segments.some((seg) => !seg)) return src;

  return segments
    .map((seg, idx) => {
      const guarded = `$global:LASTEXITCODE = 0; ${seg}`;
      if (idx === segments.length - 1) return guarded;
      return `${guarded}; if (-not $? -or $LASTEXITCODE -ne 0) { exit $(if ($LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 1 }) }`;
    })
    .join('; ');
}

/**
 * Classify a verify command into an execution domain group so independent surfaces
 * (e.g. server, web, mobile) can run concurrently while intra-domain commands stay ordered.
 * Commands that produce shared SDK/OpenAPI artifacts are placed in a leading serial batch.
 */
export function classifyVerifyCommandDomain(command) {
  const src = String(command ?? '').trim();
  if (!src) return { phase: 'main', group: 'default' };
  if (/(?:sync:open-api|generate-open-api|@immich\/sdk|\bopen-api\b)/i.test(src)) {
    return { phase: 'pre', group: 'sdk' };
  }
  const filterMatch = src.match(/\bpnpm\s+--filter\s+["']?([^\s"']+)["']?/i);
  if (filterMatch) {
    return { phase: 'main', group: `pkg:${filterMatch[1].toLowerCase()}` };
  }
  const dirMatch = src.match(/(?:^|;\s*)(?:Set-Location\s+(?:-Path\s+)?|cd\s+)["']?([^\s;"']+)["']?/i);
  if (dirMatch) {
    const top = dirMatch[1].replace(/\\/g, '/').replace(/^\.\//, '').split('/')[0].toLowerCase();
    if (top && top !== '.' && top !== '..') {
      return { phase: 'main', group: `dir:${top}` };
    }
  }
  if (/\b(?:flutter|dart)\b/i.test(src)) {
    return { phase: 'main', group: 'dir:mobile' };
  }
  if (/\bgradlew(?:\.bat)?\b/i.test(src)) {
    return { phase: 'main', group: 'dir:android' };
  }
  return { phase: 'main', group: 'default' };
}

export function groupVerifyCommands(commands) {
  const pre = [];
  const mainGroups = new Map();
  for (const cmd of Array.isArray(commands) ? commands : []) {
    const { phase, group } = classifyVerifyCommandDomain(cmd);
    if (phase === 'pre') {
      pre.push(cmd);
      continue;
    }
    if (!mainGroups.has(group)) mainGroups.set(group, []);
    mainGroups.get(group).push(cmd);
  }
  return {
    pre,
    groups: [...mainGroups.entries()].map(([name, cmds]) => ({ name, commands: cmds })),
  };
}

export async function runSingleCommand(
  cwd,
  command,
  { timeoutMs = 5 * 60 * 1000, logger = null, closeGraceMs = 1500, quietSuccessLog = false } = {},
) {
  const isWin = process.platform === 'win32';
  const execCommand = isWin ? rewritePosixAndForPowerShell(command) : command;
  if (isWin && execCommand !== command && logger) {
    logger.info('[verify] Rewrote POSIX && chain for Windows PowerShell 5.1 compatibility.');
  }
  const shellBin = isWin ? 'powershell.exe' : '/bin/sh';
  const shellArgs = isWin ? ['-NoProfile', '-Command', execCommand] : ['-lc', command];

  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(shellBin, shellArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    registerActiveChild(child);

    let output = '';
    let timedOut = false;
    let settled = false;
    let exitCodeSeen = null;
    let closeGraceTimer = null;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
            // If an orphaned grandchild daemon (e.g. adb fork-server) keeps inherited stdio pipes
            // open after the shell is killed, destroy the pipes after a short grace window so we
            // never hang forever waiting for `close`.
            if (!closeGraceTimer && closeGraceMs >= 0) {
              closeGraceTimer = setTimeout(() => {
                destroyPipes();
                finish(exitCodeSeen ?? 124);
              }, closeGraceMs);
              if (typeof closeGraceTimer.unref === 'function') closeGraceTimer.unref();
            }
          }, timeoutMs)
        : null;

    const destroyPipes = () => {
      try {
        if (child.stdout && !child.stdout.destroyed) child.stdout.destroy();
      } catch {
        // ignore
      }
      try {
        if (child.stderr && !child.stderr.destroyed) child.stderr.destroy();
      } catch {
        // ignore
      }
    };

    const finish = (code, extraOutput = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      unregisterActiveChild(child);
      const exitCode = timedOut ? 124 : (code ?? 1);
      resolve({
        ok: !timedOut && exitCode === 0,
        command,
        exitCode,
        timedOut,
        durationSec: (Date.now() - startedAt) / 1000,
        output: `${output}${extraOutput}`.trim(),
      });
    };

    const MAX_CAPTURE_CHARS = 64 * 1024;
    const append = (chunk) => {
      const s = chunk.toString('utf8');
      output += s;
      if (output.length > MAX_CAPTURE_CHARS) output = output.slice(-MAX_CAPTURE_CHARS);
      if (logger && !quietSuccessLog) logger.raw(s);
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);

    child.on('error', (err) => {
      finish(1, `\n${err.message}`);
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

export async function runVerifySuite(
  cwd,
  commands,
  { timeoutMs = 5 * 60 * 1000, logger = null, parallel = true } = {},
) {
  const errLogPath = getRuntimePath(cwd, 'verify-error.log');
  // Clear any stale failure log from an earlier stage/attempt so replan/verify-fix never read outdated errors.
  if (fs.existsSync(errLogPath)) {
    try {
      fs.unlinkSync(errLogPath);
    } catch {
      // ignore cleanup failure
    }
  }
  if (!commands || commands.length === 0) {
    return { ok: true, skipped: true, results: [] };
  }

  const startedAll = Date.now();
  const recordFailure = (command, res, results) => {
    fs.mkdirSync(path.dirname(errLogPath), { recursive: true });
    const truncated = res.output.length > 24_000 ? res.output.slice(-24_000) : res.output;
    if (logger && truncated) {
      logger.raw(`${truncated}\n`);
    }
    fs.writeFileSync(
      errLogPath,
      `# Failed Command\n${command}\n\n# Exit Code\n${res.exitCode}${res.timedOut ? ' (TIMED OUT)' : ''}\n\n# Output\n${truncated}\n`,
      'utf8',
    );
    return {
      ok: false,
      skipped: false,
      failedCommand: command,
      exitCode: res.exitCode,
      errorLogPath: errLogPath,
      durationSec: (Date.now() - startedAll) / 1000,
      results,
    };
  };

  const runGroup = async (cmds, label = null) => {
    const groupResults = [];
    for (const command of cmds) {
      if (logger) logger.info(`Verify${label ? ` [${label}]` : ''}: ${command}`);
      const res = await runSingleCommand(cwd, command, {
        timeoutMs,
        logger,
        quietSuccessLog: true,
      });
      groupResults.push(res);
      if (logger && res.ok) {
        logger.info(`Verify ok${label ? ` [${label}]` : ''} (${res.durationSec.toFixed(1)}s): ${command}`);
      }
      if (!res.ok) {
        return { ok: false, failedCommand: command, failedRes: res, results: groupResults };
      }
    }
    return { ok: true, results: groupResults };
  };

  const { pre, groups } = groupVerifyCommands(commands);
  const canParallel = parallel && groups.length >= 2 && !groups.some((g) => g.name === 'default');
  const results = [];

  if (!canParallel) {
    const seq = await runGroup(commands);
    results.push(...seq.results);
    if (!seq.ok) return recordFailure(seq.failedCommand, seq.failedRes, results);
    return { ok: true, skipped: false, durationSec: (Date.now() - startedAll) / 1000, results };
  }

  // Run shared SDK/OpenAPI generators first, sequentially.
  if (pre.length > 0) {
    const preRun = await runGroup(pre, 'pre');
    results.push(...preRun.results);
    if (!preRun.ok) return recordFailure(preRun.failedCommand, preRun.failedRes, results);
  }

  if (logger) {
    logger.info(
      `[verify] Running ${groups.length} independent domain group(s) in parallel: ${groups.map((g) => g.name).join(', ')}`,
    );
  }
  const groupOutcomes = await Promise.all(groups.map((g) => runGroup(g.commands, g.name)));
  let firstFailure = null;
  for (const outcome of groupOutcomes) {
    results.push(...outcome.results);
    if (!outcome.ok && !firstFailure) firstFailure = outcome;
  }
  if (firstFailure) {
    return recordFailure(firstFailure.failedCommand, firstFailure.failedRes, results);
  }

  return {
    ok: true,
    skipped: false,
    parallelGroups: groups.map((g) => g.name),
    durationSec: (Date.now() - startedAll) / 1000,
    results,
  };
}
