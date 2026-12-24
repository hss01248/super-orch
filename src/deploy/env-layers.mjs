import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath } from '../paths.mjs';
import { loadLayeredLiveInputSources, resolveMainWorktreeRoot } from '../live-assets.mjs';
import { mergeLiveEnvLayers, readEnvFileSafe } from '../live-assets/parsing.mjs';

export const SECRET_KEY_NAME_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|DSN|CONNECTION[_-]?STRING|AUTH|SIGNING|WEBHOOK)/i;

const SAFE_ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function normalizeEnvName(raw) {
  const name = String(raw ?? '').trim();
  if (!name || name.toLowerCase() === 'unspecified') return null;
  return name;
}

export function deriveDeployEnvName({ envName = null, planInfo = null } = {}) {
  const explicit = normalizeEnvName(envName);
  if (explicit) return explicit;
  const metadata = planInfo?.metadata && typeof planInfo.metadata === 'object' ? planInfo.metadata : {};
  return normalizeEnvName(metadata.profile) || normalizeEnvName(metadata.environment) || null;
}

function collectFileRedactionValues(fileLayers, mergedEnv) {
  const values = [];
  const add = (raw) => {
    if (raw === undefined || raw === null) return;
    const value = String(raw);
    if (value.trim().length < 4) return;
    if (/^(?:1|true|false|yes|no|on|off)$/i.test(value.trim())) return;
    if (!values.includes(value)) values.push(value);
  };
  for (const layer of Array.isArray(fileLayers) ? fileLayers : []) {
    for (const [key, value] of Object.entries(layer?.env || {})) {
      if (!SECRET_KEY_NAME_RE.test(key)) continue;
      if (/^ACK_/i.test(key)) continue;
      add(value);
    }
  }
  if (mergedEnv && typeof mergedEnv === 'object') {
    for (const [key, value] of Object.entries(mergedEnv)) {
      if (!SECRET_KEY_NAME_RE.test(key)) continue;
      if (/^ACK_/i.test(key)) continue;
      add(value);
    }
  }
  return values.sort((a, b) => b.length - a.length);
}

/**
 * Load multi-environment layered private deploy env sources.
 * Priority (high -> low):
 * 1. process.env
 * 2. runtime/CLI overrides (extraEnv / .super-orch/runtime/live-inputs.local.env)
 * 3. <worktree>/.super-orch/deploy/local/<env>.local.env
 * 4. <worktree>/.super-orch/deploy/local/profiles.local.env
 * 5. <mainRepo>/.super-orch/deploy/local/<env>.local.env
 * 6. <mainRepo>/.super-orch/deploy/local/profiles.local.env
 * 7. existing loadLayeredLiveInputSources live local profiles
 */
export function loadDeployEnvLayers(
  cwd,
  {
    config = null,
    processEnv = process.env,
    extraEnv = null,
    envName = null,
    explicitEnvName = null,
    mainRepoRoot = null,
    enableDeployLocal = null,
  } = {},
) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const mainRoot = path.resolve(resolvedCwd, mainRepoRoot || resolveMainWorktreeRoot(resolvedCwd));
  const effectiveEnvName = normalizeEnvName(envName) || normalizeEnvName(explicitEnvName);
  const deployDirExists = (() => {
    try {
      const dir = path.join(resolvedCwd, '.super-orch', 'deploy');
      return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  })();
  const deployLayersEnabled =
    enableDeployLocal === null || enableDeployLocal === undefined
      ? deployDirExists || Boolean(normalizeEnvName(explicitEnvName))
      : Boolean(enableDeployLocal);

  let liveLayered = { env: {}, fileEnv: {}, files: [], liveTestsDir: null, mainRepoRoot: mainRoot };
  try {
    liveLayered = loadLayeredLiveInputSources(resolvedCwd, {
      config,
      processEnv: {},
      mainRepoRoot: mainRoot,
    });
  } catch {
    liveLayered = { env: {}, fileEnv: {}, files: [], liveTestsDir: null, mainRepoRoot: mainRoot };
  }

  const liveFiles = Array.isArray(liveLayered.files) ? liveLayered.files : [];
  const runtimeInputLayer = liveFiles.find((file) => file.role === 'ai-inputs') || null;
  const liveWorktreeProfileLayer = liveFiles.find((file) => file.role === 'worktree-profile') || null;
  const liveMainProfileLayer = liveFiles.find((file) => file.role === 'main-profile') || null;

  const layers = [];
  const addLayer = (role, absPath, envMap = null, { relHint = null } = {}) => {
    const abs = absPath ? path.resolve(absPath) : null;
    if (abs && layers.some((layer) => layer.role === role && layer.absPath === abs)) return;
    const rel = relHint || (abs ? path.relative(resolvedCwd, abs).replace(/\\/g, '/') : '');
    const env = envMap && typeof envMap === 'object' ? envMap : fs.existsSync(abs) ? readEnvFileSafe(abs) : {};
    const exists = abs ? fs.existsSync(abs) : false;
    layers.push({ role, relPath: rel, absPath: abs, exists, env });
  };

  // Priority 2: runtime inputs from existing live input sources.
  if (runtimeInputLayer) {
    addLayer('runtime-inputs', runtimeInputLayer.absPath, runtimeInputLayer.env);
  }

  const validEnvFileName = effectiveEnvName && SAFE_ENV_NAME_RE.test(effectiveEnvName);
  if (deployLayersEnabled) {
    if (validEnvFileName) {
      addLayer(
        'deploy-worktree-env',
        path.join(resolvedCwd, '.super-orch', 'deploy', 'local', `${effectiveEnvName}.local.env`),
      );
    }
    addLayer(
      'deploy-worktree-profile',
      path.join(resolvedCwd, '.super-orch', 'deploy', 'local', 'profiles.local.env'),
    );
    if (validEnvFileName) {
      addLayer(
        'deploy-main-env',
        path.join(mainRoot, '.super-orch', 'deploy', 'local', `${effectiveEnvName}.local.env`),
      );
    }
    addLayer(
      'deploy-main-profile',
      path.join(mainRoot, '.super-orch', 'deploy', 'local', 'profiles.local.env'),
    );
  }

  if (liveWorktreeProfileLayer) {
    addLayer(
      'live-worktree-profile',
      liveWorktreeProfileLayer.absPath,
      liveWorktreeProfileLayer.env,
    );
  }
  if (liveMainProfileLayer) {
    addLayer('live-main-profile', liveMainProfileLayer.absPath, liveMainProfileLayer.env);
  }

  const extraEnvLayer = extraEnv && typeof extraEnv === 'object' ? extraEnv : {};
  const fileLayerSources = [
    { role: 'extra-env', env: extraEnvLayer },
    ...layers.map((layer) => ({ role: layer.role, env: layer.env })),
  ];
  const fileEnv = mergeLiveEnvLayers(...fileLayerSources.map((layer) => layer.env));
  const mergedEnv = mergeLiveEnvLayers(
    processEnv && typeof processEnv === 'object' ? processEnv : {},
    extraEnvLayer,
    ...layers.map((layer) => layer.env),
  );
  const redactValues = collectFileRedactionValues(fileLayerSources, mergedEnv);
  return {
    cwd: resolvedCwd,
    mainRepoRoot: mainRoot,
    envName: effectiveEnvName,
    enabledDeployLayers: deployLayersEnabled,
    deployLayers: layers.filter((layer) => layer.role.startsWith('deploy-')),
    files: layers,
    layers: fileLayerSources,
    liveLayered,
    fileEnv,
    env: mergedEnv,
    mergedEnv,
    redactValues,
  };
}

export const loadLayeredDeployEnv = loadDeployEnvLayers;

export function getDeployEnvRuntimeInputPath(cwd) {
  return getRuntimePath(cwd, 'live-inputs.local.env');
}

export { mergeLiveEnvLayers };
