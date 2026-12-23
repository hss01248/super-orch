import fs from 'node:fs';
import path from 'node:path';
import {
  execFileSync,
} from 'node:child_process';
import {
  DEFAULT_LIVE_FIXTURE_MAX_BYTES,
  DEFAULT_LIVE_TESTS_DIR,
  LIVE_FIXTURE_ALLOWED_EXTS,
  validateLiveTestsDir,
} from './constants.mjs';
import {
  getGitInfoExcludeEntries,
  resolveDefaultLiveTestsDirRel,
} from '../paths.mjs';
import {
  defaultManifest,
} from './context.mjs';

export const SCAFFOLD_FILES = {
  '.gitignore': [
    '# Local machine profiles, paths and large private fixtures are never committed.',
    'local/',
    '*.local.env',
    '*.local.json',
    '',
  ].join('\n'),
  'config.json': `${JSON.stringify(
    {
      version: 1,
      fixtureMaxBytes: DEFAULT_LIVE_FIXTURE_MAX_BYTES,
      fixtureAllowedExts: [...LIVE_FIXTURE_ALLOWED_EXTS],
      corePromoteHighlight: true,
      locale: 'zh-CN',
    },
    null,
    2,
  )}\n`,
  'accounts.json': `${JSON.stringify(
    {
      version: 1,
      accounts: [
        {
          id: 'readonly-user',
          role: 'readonly',
          dataMode: 'readonly',
          surfaces: ['backend', 'web'],
          envKeys: [{ key: 'LIVE_READONLY_EMAIL', secret: false }, { key: 'LIVE_READONLY_PASSWORD', secret: true }],
          namespacePrefix: 'live_ro_',
          forbidden: ['isolated-write', 'destructive'],
        },
        {
          id: 'isolated-user',
          role: 'isolated-writer',
          dataMode: 'isolated-write',
          surfaces: ['backend', 'web', 'desktop', 'android'],
          envKeys: [{ key: 'LIVE_ISOLATED_EMAIL', secret: false }, { key: 'LIVE_ISOLATED_PASSWORD', secret: true }],
          namespacePrefix: 'live_iso_',
          forbidden: ['destroy-production-data'],
        },
      ],
    },
    null,
    2,
  )}\n`,
  'profiles.example.env': [
    '# Copy to local/profiles.local.env (git-ignored) and fill real local values.',
    '# Never commit real credentials; OS environment variables take precedence.',
    'LIVE_READONLY_EMAIL=',
    'LIVE_READONLY_PASSWORD=',
    'LIVE_ISOLATED_EMAIL=',
    'LIVE_ISOLATED_PASSWORD=',
    'LIVE_ASSET_ROOT_EXTERNAL_SAMPLES=',
    '',
  ].join('\n'),
  'fixtures/manifest.json': `${JSON.stringify(defaultManifest(), null, 2)}\n`,
  'fixtures/reference/.gitkeep': '',
  'fixtures/generated/.gitkeep': '',
  'suites/smoke.md': [
    '---',
    'tier: smoke',
    'module: smoke',
    'surfaces: [backend, web, desktop, android]',
    'paths: []',
    'tags: [L0, baseline]',
    '---',
    '',
    '# L0 Smoke Live Cases',
    '',
    '<!-- Fast, non-destructive baseline cases run first on every live verification. -->',
    '',
  ].join('\n'),
  'suites/core-flows.md': [
    '---',
    'tier: core',
    'module: core',
    'surfaces: [backend, web, desktop, android]',
    'paths: []',
    'tags: [L1, core]',
    '---',
    '',
    '# L1 Core Live Cases',
    '',
    '<!-- Core end-to-end business flows; additions require human git diff review. -->',
    '',
  ].join('\n'),
  'suites/branches/.gitkeep': '',
  'suites/regressions/.gitkeep': '',
  'local/.gitkeep': '',
};

/**
 * Idempotently create the `.live-tests/` project-level asset skeleton.
 * Existing files are never overwritten.
 */
export function appendGitInfoExcludeEntries(cwd, entries = []) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!commonDir) return;
    const resolvedCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(cwd, commonDir);
    const excludePath = path.join(resolvedCommon, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const toAdd = [];
    for (const raw of entries) {
      const entry = String(raw || '').trim();
      if (!entry || lines.includes(entry) || lines.includes(entry.replace(/\/$/, ''))) continue;
      if (!toAdd.includes(entry)) toAdd.push(entry);
    }
    if (toAdd.length === 0) return;
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}${toAdd.join('\n')}\n`, 'utf8');
  } catch {
    // not a git repo or git unavailable; ignore safely
  }
}

export function initLiveTestsScaffold(cwd, { liveTestsDir = null } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const effectiveLiveTestsDir = liveTestsDir ?? resolveDefaultLiveTestsDirRel(resolvedCwd);
  const dirCheck = validateLiveTestsDir(resolvedCwd, effectiveLiveTestsDir);
  if (!dirCheck.valid) {
    const err = new Error(`Invalid liveTestsDir "${effectiveLiveTestsDir}": ${dirCheck.invalidReason}`);
    err.code = 'EINVALIDLIVETESTSDIR';
    throw err;
  }
  const rootAbs = dirCheck.absPath;
  const created = [];
  const skipped = [];
  const writeIfMissing = (rel, content) => {
    const full = path.join(rootAbs, rel);
    const display = `${dirCheck.relPath}/${rel}`;
    if (fs.existsSync(full)) {
      skipped.push(display);
      return;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    created.push(display);
  };
  fs.mkdirSync(rootAbs, { recursive: true });
  for (const [rel, content] of Object.entries(SCAFFOLD_FILES)) {
    writeIfMissing(rel, content);
  }
  appendGitInfoExcludeEntries(
    resolvedCwd,
    getGitInfoExcludeEntries(resolvedCwd, { liveTestsDir: dirCheck.relPath }),
  );
  return {
    ok: true,
    liveTestsDir: dirCheck.relPath,
    liveTestsDirAbs: rootAbs,
    created,
    skipped,
    createdCount: created.length,
    skippedCount: skipped.length,
  };
}

