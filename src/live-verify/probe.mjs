import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { resolveOrcaBin } from '../runners/orca.mjs';
import { LIVE_VERIFY_DRIVERS, LIVE_VERIFY_SURFACES, SURFACE_DRIVER_COMPAT } from './constants.mjs';
import { caseDriversForCoverage, collectPlanCasesForCoverage, surfaceListFromExemptions } from './cases.mjs';

export function evaluateLiveVerifyCoverage(
  planInfo,
  parsedRes = {},
  {
    plannedDrivers = null,
    cumulativeDriversUsed = [],
    cumulativePassedCases = [],
    fallbackToDeskdive = null,
  } = {},
) {
  const info = planInfo || {};
  const parsed = parsedRes || {};
  const allCases = collectPlanCasesForCoverage(info);
  const planned = [
    ...new Set(
      (Array.isArray(plannedDrivers) ? plannedDrivers : Array.isArray(info.drivers) ? info.drivers : [])
        .map((d) => String(d || '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const cumulativeDrivers = Array.isArray(cumulativeDriversUsed) ? cumulativeDriversUsed : [];
  const parsedDrivers = Array.isArray(parsed.driversUsed) ? parsed.driversUsed : [];
  const effectiveDriversUsed = [
    ...new Set(
      [...cumulativeDrivers, ...parsedDrivers]
        .map((d) => String(d || '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const cumulativePassed = Array.isArray(cumulativePassedCases) ? cumulativePassedCases : [];
  const parsedPassed = Array.isArray(parsed.passedCases) ? parsed.passedCases : [];
  const effectivePassedCases = [
    ...new Map(
      [...cumulativePassed, ...parsedPassed]
        .map((id) => String(id ?? '').trim())
        .filter(Boolean)
        .map((id) => [id.toUpperCase(), id]),
    ).values(),
  ];

  const missingDrivers = [];
  for (const driver of planned) {
    if (effectiveDriversUsed.includes(driver)) continue;
    const fallbackAllow =
      driver === 'orca-computer' &&
      info.fallback === 'deskdive' &&
      effectiveDriversUsed.includes('deskdive') &&
      fallbackToDeskdive !== false;
    if (fallbackAllow) continue;
    missingDrivers.push(driver);
  }

  const exemptions = surfaceListFromExemptions(info.surfaceExemptions || []);
  const affected = (Array.isArray(info.affectedSurfaces) ? info.affectedSurfaces : []).filter((s) =>
    LIVE_VERIFY_SURFACES.includes(String(s).toLowerCase()),
  );
  const passedUpper = new Set(effectivePassedCases.map((id) => id.toUpperCase()));
  const missingSurfaces = [];
  const surfaceCoverage = {};
  for (const surface of affected) {
    if (exemptions.has(surface)) {
      surfaceCoverage[surface] = { required: false, exempt: true, covered: true };
      continue;
    }
    const matching = allCases.filter((c) => {
      if (!passedUpper.has(String(c.id || '').toUpperCase())) return false;
      if (String(c.surface || '').toLowerCase() !== surface) return false;
      if (c.valid === false) return false;
      const drivers = caseDriversForCoverage(c, planned);
      return drivers.some((d) => (SURFACE_DRIVER_COMPAT[surface] || []).includes(d));
    });
    const covered = matching.length > 0;
    surfaceCoverage[surface] = { required: true, exempt: false, covered };
    if (!covered) missingSurfaces.push(surface);
  }

  const coverageGap = missingSurfaces.length > 0 || missingDrivers.length > 0;
  const notes = [];
  if (missingSurfaces.length > 0) {
    notes.push(`Missing passing E2E case(s) for affected surface(s): ${missingSurfaces.join(', ')}`);
  }
  if (missingDrivers.length > 0) {
    notes.push(`Required driver(s) not present in effective drivers_used: ${missingDrivers.join(', ')}`);
  }
  return {
    ok: !coverageGap,
    coverageGap,
    missingSurfaces,
    missingDrivers,
    effectiveDriversUsed,
    effectivePassedCases,
    surfaceCoverage,
    notes,
  };
}

/**
 * Stage 7 on-site human wait helper. In TTY mode waits for Enter (continue), q/EOF (quit),
 * timeout (timeout) or abort/Ctrl+C (quit); non-TTY returns immediately with non_tty.
 */
export function waitForHumanAction({
  humanAction = '',
  inputsFile = '',
  missingItems = [],
  timeoutMs = 600000,
  stdin = process.stdin,
  stdout = process.stdout,
  isTTY = undefined,
  signal = null,
} = {}) {
  const output = (line) => {
    try {
      if (stdout && typeof stdout.write === 'function') stdout.write(`${line}\n`);
    } catch {
      // ignore prompt write failures
    }
  };
  const tty =
    isTTY === false
      ? false
      : isTTY === true
        ? true
        : Boolean(stdin && stdout && stdin.isTTY && stdout.isTTY);
  const stdinUsable = Boolean(stdin && typeof stdin.on === 'function');
  if (!tty || !stdinUsable) {
    return Promise.resolve({ action: 'non_tty' });
  }
  const missingLines = (Array.isArray(missingItems) ? missingItems : [])
    .map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      if (item.kind === 'manual' || item.category === 'manual') {
        const id = item.id || item.taskId || '';
        const ack = item.ackKey ? ` (${item.ackKey}=1)` : '';
        return `manual ${id}${ack}${item.description ? ` — ${item.description}` : ''}`;
      }
      const key = item.key || '';
      return `env ${key}${item.description ? ` — ${item.description}` : ''}`;
    })
    .filter(Boolean);
  output(`[Super-Orch] Stage 7 需要人工操作: ${humanAction || '请完成现场操作'}`);
  if (inputsFile) output(`[Super-Orch] 本地输入文件: ${inputsFile}`);
  if (missingLines.length > 0) {
    output('[Super-Orch] 缺失项:');
    for (const line of missingLines) output(`  - ${line}`);
  }
  const timeoutConfig = timeoutMs === undefined || timeoutMs === null ? 600000 : Number(timeoutMs);
  const noTimeout = !Number.isFinite(timeoutConfig) || timeoutConfig <= 0;
  const timeoutLabel = noTimeout ? '不自动超时' : `${Math.round(timeoutConfig / 1000)}s`;
  output(
    `[Super-Orch] 完成后按 Enter 继续重试；输入 q 退出（之后可运行 super-orch --resume）；超时: ${timeoutLabel}`,
  );

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    let timer = null;
    const onData = (chunk) => {
      if (settled) return;
      const text = (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''))
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
      if (text.includes('\x03')) {
        finish('quit');
        return;
      }
      if (!buffer && /^\s*[qQ]\s*$/.test(text)) {
        finish('quit');
        return;
      }
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (/^(?:q|quit)$/i.test(line)) {
          finish('quit');
          return;
        }
        if (line === '') {
          finish('continue');
          return;
        }
        // Any non-empty line other than q acts like Enter continue for simple shells/pastes.
        finish('continue');
        return;
      }
    };
    const onEnd = () => finish('quit');
    const onClose = () => finish('quit');
    const onError = () => finish('quit');
    const onAbort = () => finish('quit');
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        if (typeof stdin.removeListener === 'function') {
          stdin.removeListener('data', onData);
          stdin.removeListener('end', onEnd);
          stdin.removeListener('close', onClose);
          stdin.removeListener('error', onError);
        } else if (typeof stdin.off === 'function') {
          stdin.off('data', onData);
          stdin.off('end', onEnd);
          stdin.off('close', onClose);
          stdin.off('error', onError);
        }
      } catch {
        // ignore listener cleanup failure
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // ignore
        }
      }
      try {
        if (typeof stdin.pause === 'function') stdin.pause();
      } catch {
        // ignore pause failure
      }
    };
    function finish(action) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ action });
    }
    stdin.on('data', onData);
    if (typeof stdin.on === 'function') {
      stdin.on('end', onEnd);
      stdin.on('close', onClose);
      stdin.on('error', onError);
    }
    if (typeof stdin.resume === 'function') {
      try {
        stdin.resume();
      } catch {
        // ignore
      }
    }
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        finish('quit');
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (!noTimeout) {
      timer = setTimeout(() => finish('timeout'), Math.max(1, Math.trunc(timeoutConfig)));
      // Intentionally keep the timer ref'd: the interactive prompt is the process's active work.
    }
  });
}

function parseAdbDevicesOutput(output) {
  const devices = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^list of devices/i.test(line) || line.startsWith('*')) continue;
    const match = line.match(/^(\S+)\s+(\S+)/);
    if (match) devices.push({ serial: match[1], state: match[2] });
  }
  return devices;
}

/**
 * 0ms runtime environment pre-flight (no model tokens consumed).
 * Supports injected `execSyncFn` for deterministic unit tests.
 */
export function probeLiveVerifyEnvironment({ cwd = null, planInfo = null, orca = null, execSyncFn = null } = {}) {
  const info = planInfo || {};
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const details = { baseSuites: [], selectedSuites: [], casesFile: null, orca: null, adb: null };
  const exec =
    typeof execSyncFn === 'function'
      ? execSyncFn
      : (command, options) => execSync(command, options);

  if (Array.isArray(info.invalidBaseSuites) && info.invalidBaseSuites.length > 0) {
    const bad = info.invalidBaseSuites.join(', ');
    details.baseSuites = info.invalidBaseSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `base_suite_invalid:${bad}`,
      humanAction: `Base Suite 路径非法或越界（必须在仓库内）：${bad}；修正 .super-orch/runtime/plan.md 后运行 super-orch --resume`,
      details,
    };
  }
  if (Array.isArray(info.missingBaseSuites) && info.missingBaseSuites.length > 0) {
    const missing = info.missingBaseSuites.join(', ');
    details.baseSuites = info.missingBaseSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `base_suite_missing:${missing}`,
      humanAction: `恢复可读的 Base Suite 文件 ${missing} 后运行 super-orch --resume`,
      details,
    };
  }
  const baseSuites = Array.isArray(info.baseSuites) ? info.baseSuites : [];
  for (const rel of baseSuites) {
    const trimmed = String(rel || '').trim();
    const unsafe =
      !trimmed ||
      path.isAbsolute(trimmed) ||
      /^[A-Za-z]:/.test(trimmed) ||
      /^[\\/]/.test(trimmed);
    if (unsafe) {
      details.baseSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `base_suite_invalid:${trimmed}`,
        humanAction: `Base Suite 路径非法（必须在仓库内）：${trimmed}；修正 .super-orch/runtime/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    const resolved = path.resolve(resolvedCwd, trimmed);
    const relToCwd = path.relative(resolvedCwd, resolved);
    if (!relToCwd || relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
      details.baseSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `base_suite_invalid:${trimmed}`,
        humanAction: `Base Suite 路径越界（必须在仓库内）：${trimmed}；修正 .super-orch/runtime/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    try {
      fs.accessSync(resolved, fs.constants.R_OK);
      fs.readFileSync(resolved);
      details.baseSuites.push({ path: trimmed, ok: true });
    } catch {
      details.baseSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `base_suite_missing:${trimmed}`,
        humanAction: `恢复可读的 Base Suite 文件 ${trimmed} 后运行 super-orch --resume`,
        details,
      };
    }
  }

  if (Array.isArray(info.invalidSelectedSuites) && info.invalidSelectedSuites.length > 0) {
    const bad = info.invalidSelectedSuites.join(', ');
    details.selectedSuites = info.invalidSelectedSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `selected_suite_invalid:${bad}`,
      humanAction: `Selected Suites 路径非法或越界（必须在仓库内）：${bad}；修正 .super-orch/runtime/plan.md 后运行 super-orch --resume`,
      details,
    };
  }
  if (Array.isArray(info.missingSelectedSuites) && info.missingSelectedSuites.length > 0) {
    const missing = info.missingSelectedSuites.join(', ');
    details.selectedSuites = info.missingSelectedSuites.map((rel) => ({ path: rel, ok: false }));
    return {
      ok: false,
      blockedReason: `selected_suite_missing:${missing}`,
      humanAction: `恢复可读的 Selected Suites 文件 ${missing} 后运行 super-orch --resume`,
      details,
    };
  }
  const selectedSuites = Array.isArray(info.selectedSuites) ? info.selectedSuites : [];
  for (const rel of selectedSuites) {
    const trimmed = String(rel || '').trim();
    const unsafe =
      !trimmed ||
      path.isAbsolute(trimmed) ||
      /^[A-Za-z]:/.test(trimmed) ||
      /^[\\/]/.test(trimmed) ||
      trimmed.includes('\0');
    if (unsafe) {
      details.selectedSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `selected_suite_invalid:${trimmed}`,
        humanAction: `Selected Suites 路径非法（必须在仓库内）：${trimmed}；修正 .super-orch/runtime/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    const resolved = path.resolve(resolvedCwd, trimmed);
    const relToCwd = path.relative(resolvedCwd, resolved);
    if (!relToCwd || relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
      details.selectedSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `selected_suite_invalid:${trimmed}`,
        humanAction: `Selected Suites 路径越界（必须在仓库内）：${trimmed}；修正 .super-orch/runtime/plan.md 后运行 super-orch --resume`,
        details,
      };
    }
    try {
      fs.accessSync(resolved, fs.constants.R_OK);
      fs.readFileSync(resolved);
      details.selectedSuites.push({ path: trimmed, ok: true });
    } catch {
      details.selectedSuites.push({ path: trimmed, ok: false });
      return {
        ok: false,
        blockedReason: `selected_suite_missing:${trimmed}`,
        humanAction: `恢复可读的 Selected Suites 文件 ${trimmed} 后运行 super-orch --resume`,
        details,
      };
    }
  }

  if (info.casesFileInvalid || info.casesFileConflict) {
    const label = info.casesFileRelPath || info.testCasesFileRaw || '.super-orch/runtime/live-verify-cases.md';
    details.casesFile = { path: label, ok: false };
    return {
      ok: false,
      blockedReason: 'cases_file_invalid',
      humanAction: `Live Verification Test Cases File 路径非法或与配置冲突：${label}；修正 .super-orch/runtime/plan.md 或 flow.json 后运行 super-orch --resume`,
      details,
    };
  }
  const casesRel = info.casesFileRelPath || info.testCasesFileRaw || null;
  const casesAbs = info.casesFileAbsPath || (casesRel ? path.resolve(resolvedCwd, casesRel) : null);
  if (info.casesFileMissing || info.casesFileUnreadable) {
    const label = casesRel || '.super-orch/runtime/live-verify-cases.md';
    details.casesFile = { path: label, ok: false };
    return {
      ok: false,
      blockedReason: 'cases_file_missing',
      humanAction: `恢复可读的 Test Cases File ${label} 后运行 super-orch --resume`,
      details,
    };
  }
  if (casesAbs) {
    try {
      const stat = fs.statSync(casesAbs);
      if (!stat.isFile()) throw new Error('not a regular file');
      fs.accessSync(casesAbs, fs.constants.R_OK);
      details.casesFile = { path: casesRel || casesAbs, ok: true };
    } catch {
      const label = casesRel || casesAbs;
      details.casesFile = { path: label, ok: false };
      return {
        ok: false,
        blockedReason: 'cases_file_missing',
        humanAction: `恢复可读的 Test Cases File ${label} 后运行 super-orch --resume`,
        details,
      };
    }
  }

  const drivers = Array.isArray(info.drivers) ? info.drivers : [];
  if (drivers.includes('orca-browser') || drivers.includes('orca-computer')) {
    let available;
    if (orca && typeof orca === 'object') {
      if (typeof orca.available === 'boolean') available = orca.available;
      else if (Object.prototype.hasOwnProperty.call(orca, 'bin')) available = Boolean(orca.bin);
      else if (
        typeof orca.setWorktreeStatus === 'function' ||
        typeof orca.openFile === 'function' ||
        typeof orca.getCurrentWorktree === 'function'
      ) {
        available = true;
      } else {
        available = false;
      }
    } else {
      available = Boolean(resolveOrcaBin());
    }
    details.orca = { available };
    if (!available) {
      return {
        ok: false,
        blockedReason: 'orca_cli_unavailable',
        humanAction: '安装并启动 Orca CLI（确保 orca 命令可用）后运行 super-orch --resume',
        details,
      };
    }
  }

  const androidExempt = surfaceListFromExemptions(info.surfaceExemptions).has('android');
  const needsAdb =
    drivers.includes('adb') ||
    (!androidExempt && Array.isArray(info.affectedSurfaces) && info.affectedSurfaces.includes('android'));
  if (needsAdb) {
    let output = '';
    try {
      const out = exec('adb devices', {
        cwd: os.tmpdir(),
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      output = typeof out === 'string' ? out : String(out?.stdout ?? '');
    } catch (err) {
      details.adb = { ok: false, devices: [], error: err?.message || 'adb failed' };
      return {
        ok: false,
        blockedReason: 'adb_unavailable',
        humanAction: '安装并配置 adb（确保 `adb devices` 可用）后运行 super-orch --resume',
        details,
      };
    }
    const devices = parseAdbDevicesOutput(output);
    details.adb = { ok: false, devices };
    const online = devices.filter((d) => d.state === 'device');
    const targetSerial = info.adbSerial ? String(info.adbSerial).trim() : null;
    if (targetSerial) {
      if (!online.some((d) => d.serial === targetSerial)) {
        return {
          ok: false,
          blockedReason: `adb_serial_not_online:${targetSerial}`,
          humanAction: `启动 Android 设备/模拟器 ${targetSerial} 并通过 adb 连接后运行 super-orch --resume`,
          details,
        };
      }
    } else if (online.length === 0) {
      return {
        ok: false,
        blockedReason: 'adb_no_online_device',
        humanAction: '启动 Android 模拟器并通过 adb 连接（至少一台 device 在线）后运行 super-orch --resume',
        details,
      };
    }
    details.adb.ok = true;
  }

  return { ok: true, blockedReason: null, humanAction: null, details };
}
