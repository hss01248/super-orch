import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { parseArgs, quoteForShell } from '../src/cli/args.mjs';
import { PROMPTS } from '../src/prompts.mjs';
import { isFileMatchedByScope } from '../src/pipeline/audit-utils.mjs';
import { rewritePosixAndForPowerShell } from '../src/verify.mjs';
import { isReadOnlyShellCommand, normalizeToolEvent } from '../src/activity-reporter.mjs';
import { createCheckpoint, createFinalCommit } from '../src/git-guard/core.mjs';
import { parseExemptionItem } from '../src/live-assets/suites-accounts.mjs';
import { isReservedHarnessCasesPath } from '../src/live-verify/cases-parse.mjs';
import { parseLiveVerifyResult } from '../src/live-verify/result.mjs';
import { detectDeploySecretWarnings, inspectDeployPlan } from '../src/deploy/plan.mjs';
import { upsertDeployReportSection } from '../src/deploy.mjs';
import { branchMatchesConstraint } from '../src/deploy/preflight.mjs';
import {
  decodeFixtureText,
  detectUtf16Encoding,
  isProbablyTextFixture,
  rewriteFixtureRefsInRawCase,
} from '../src/live-assets/promote-helpers.mjs';
import { parseCasesFromText } from '../src/live-assets/parsing.mjs';
import { sanitizeJobId } from '../src/introspect/paths.mjs';
import { capTextBytes, capTextBytesTail, parseIntrospectModelOutput } from '../src/introspect/worker.mjs';
import { analyzeRunIntrospection } from '../src/introspect/analyze.mjs';
import { exportAnonymousIssue } from '../src/introspect/export-issue.mjs';
import { acquireResourceLocks, releaseResourceLocks } from '../src/live-verify/locks.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

test('audit fix: CORE_PROMPTS.neoAudit works without ReferenceError', () => {
  const prompt = PROMPTS.neoAudit({ casesFile: '.super-orch/runtime/live-verify-cases.md' });
  assert.ok(typeof prompt === 'string' && prompt.includes('Audit 1'));
});

test('audit fix: isFileMatchedByScope matches globstar patterns accurately', () => {
  assert.equal(isFileMatchedByScope('src/a/b/c.mjs', ['src/**/*.mjs']), true);
  assert.equal(isFileMatchedByScope('src/index.mjs', ['src/**/*.mjs']), true);
  assert.equal(isFileMatchedByScope('test/index.mjs', ['src/**/*.mjs']), false);
});

test('audit fix: rewritePosixAndForPowerShell ignores apostrophes in # comments', () => {
  const cmd = "# don't skip this\necho one && echo two";
  const rewritten = rewritePosixAndForPowerShell(cmd);
  assert.ok(rewritten.includes('LASTEXITCODE'));
  assert.ok(!/\becho one\s*&&\s*echo two/.test(rewritten));
});

test('audit fix: activity-reporter rejects chained writes and handles null input', () => {
  assert.equal(isReadOnlyShellCommand('ls && rm -rf dist'), false);
  assert.equal(isReadOnlyShellCommand('cat a | tee b'), false);
  assert.equal(isReadOnlyShellCommand('find . -delete'), false);
  assert.equal(isReadOnlyShellCommand('ls -la'), true);
  const evt = normalizeToolEvent({ tool: 'read_file', input: null });
  assert.equal(evt.tool, 'read_file');
});

test('audit fix: parseArgs parses --no-auto-commit and rejects missing/invalid numeric values', () => {
  const opts = parseArgs(['--no-auto-commit']);
  assert.equal(opts.autoCommit, false);
  assert.throws(() => parseArgs(['--rounds']), /Missing value for --rounds/);
  assert.throws(() => parseArgs(['--rounds', 'abc']), /Invalid --rounds/);
  assert.throws(() => parseArgs(['--live-fixture-max-bytes', '0']), /positive/);
  if (process.platform === 'win32') {
    assert.ok(quoteForShell('$foo').includes('`$foo'));
  }
});

test('audit fix: unborn HEAD excludes runtime secrets during checkpoint and final commit', () => {
  const dir = makeTempDir('so-unborn-');
  try {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const ok = true;\n', 'utf8');
    const rt = path.join(dir, '.super-orch', 'runtime');
    fs.mkdirSync(rt, { recursive: true });
    fs.writeFileSync(path.join(rt, 'live-inputs.local.env'), 'API_TOKEN=supersecret123\n', 'utf8');

    const cp = createCheckpoint(dir, 'initial-unborn');
    assert.ok(cp);
    const committed = execFileSync('git', ['show', '--name-only', '--format=', cp], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ok(committed.includes('app.js'));
    assert.equal(committed.includes('live-inputs.local.env'), false);

    fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 2;\n', 'utf8');
    const finalRes = createFinalCommit(dir, 'feat: test');
    assert.equal(finalRes.committed, true);
    const finalCommitted = execFileSync('git', ['show', '--name-only', '--format=', finalRes.commit], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(finalCommitted.includes('live-inputs.local.env'), false);
  } finally {
    rmDir(dir);
  }
});

test('audit fix: parseExemptionItem preserves hyphenated suite paths and rejects malformed prefixes', () => {
  const item = parseExemptionItem('- suite: core-flows.md — not applicable for CLI');
  assert.equal(item.valid, true);
  assert.equal(item.key, 'core-flows.md');
  assert.equal(item.reason, 'not applicable for CLI');

  const malformed = parseExemptionItem('- suite: broken-without-reason');
  assert.equal(malformed.valid, false);
});

test('audit fix: isReservedHarnessCasesPath blocks .git and deploy/btw runtime files', () => {
  assert.equal(isReservedHarnessCasesPath('.git/hooks/pre-commit'), true);
  assert.equal(isReservedHarnessCasesPath('.git/config'), true);
  assert.equal(isReservedHarnessCasesPath('.super-orch/runtime/deploy-plan.md'), true);
  assert.equal(isReservedHarnessCasesPath('.super-orch/runtime/btw-delta-1.md'), true);
});

test('audit fix: parseLiveVerifyResult checks drivers_used mismatch and preserves explicit FAIL', () => {
  const mkBlock = (overrides) =>
    '```json\n' +
    JSON.stringify({
      status: 'PASS',
      passed_count: 1,
      failed_count: 0,
      blocked_count: 0,
      passed_cases: ['E2E-1'],
      failed_cases: [],
      pending_cases: [],
      drivers_used: ['orca-browser'],
      human_action: '',
      ...overrides,
    }) +
    '\n```';
  const mismatch = parseLiveVerifyResult(
    mkBlock({ drivers_used: ['orca-browser', 'adb'] }),
    mkBlock({ drivers_used: ['orca-browser'] }),
  );
  assert.equal(mismatch.status, 'FAIL');
  assert.equal(mismatch.parsed, false);

  const explicitFail = parseLiveVerifyResult(
    mkBlock({ status: 'FAIL', passed_count: 0, blocked_count: 1, passed_cases: [], pending_cases: ['E2E-1'], human_action: 'fix it' }),
    mkBlock({ status: 'FAIL', passed_count: 0, blocked_count: 1, passed_cases: [], pending_cases: ['E2E-1'], human_action: 'fix it' }),
  );
  assert.equal(explicitFail.status, 'FAIL');
});

test('audit fix: deploy secret scan, bold colon parsing, branch constraint, and paired report markers', () => {
  const uriWarnings = detectDeploySecretWarnings('redis://:s3cr3tPass@localhost:6379/0');
  assert.ok(uriWarnings.length > 0);
  const authWarnings = detectDeploySecretWarnings('auth: oauth2');
  assert.equal(authWarnings.length, 0);

  assert.equal(branchMatchesConstraint('main/wip', 'main'), false);
  assert.equal(branchMatchesConstraint('main', 'main'), true);
  assert.equal(branchMatchesConstraint('release/1.0', 'release/*'), true);

  const updated = upsertDeployReportSection(
    '# Report\n\nBody\n\n<!-- super-orch-deploy-section -->\nold\n<!-- /super-orch-deploy-section -->\n\n## Appendix\nkeep me\n',
    '## Deploy\nnew',
  );
  assert.ok(updated.includes('## Deploy\nnew'));
  assert.ok(updated.includes('## Appendix\nkeep me'));
  assert.equal(updated.includes('\nold\n'), false);

  const dir = makeTempDir('so-deploy-bold-');
  try {
    const deployPlanPath = path.join(dir, 'deploy-plan.md');
    fs.writeFileSync(
      deployPlanPath,
      [
        '# Deploy Plan',
        '- **Environment:** staging',
        '- **Gate:** auto',
        '- **BranchConstraint:** main',
        '',
        '## 1. Targets & Preconditions',
        'none',
        '',
        '## 2. Release & Data Changes',
        'none',
        '',
        '## 3. Deploy Commands',
        '```sh',
        'echo deploy',
        '```',
        '',
        '## 4. Health Check / Smoke',
        '```sh',
        'echo ok',
        '```',
        '',
        '## 5. Rollback Commands',
        '```sh',
        'echo rollback',
        '```',
        '',
        '## 6. Post-Deploy Notes',
        'none',
      ].join('\n'),
      'utf8',
    );
    const indexPlanText = [
      '## Deploy Plan',
      '- **Enabled:** true',
      '- **Deploy Plan File:** deploy-plan.md',
    ].join('\n');
    const info = inspectDeployPlan(dir, indexPlanText, null);
    assert.equal(info.index.enabled, true);
    assert.equal(info.metadata.environment, 'staging');
    assert.equal(info.metadata.branchConstraint, 'main');
  } finally {
    rmDir(dir);
  }
});

test('audit fix: UTF-16 fixture decoding, single-pass alias rewrite, and H3 case boundary', () => {
  const secretText = 'API_KEY=sk-1234567890abcdef';
  const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(secretText, 'utf16le')]);
  assert.equal(detectUtf16Encoding(utf16Buf), 'utf16le');
  assert.equal(isProbablyTextFixture(utf16Buf, '.txt'), true);
  assert.equal(decodeFixtureText(utf16Buf), secretText);

  const aliasMap = new Map([
    ['sample-a', 'sample-b'],
    ['sample-b', 'sample-c'],
  ]);
  const rewritten = rewriteFixtureRefsInRawCase('Fixtures: sample-a', aliasMap);
  assert.equal(rewritten, 'Fixtures: sample-b');

  const parsed = parseCasesFromText('### E2E-1 Case A\n- Steps: do a\n- Assert: ok\n### Other Section\nnoise\n');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].rawText.includes('Other Section'), false);
});

test('audit fix: introspect job id sanitization, surrogate safety, audit round dedupe, and fenced JSON break', () => {
  assert.equal(sanitizeJobId('con.1'), '_con.1');
  assert.equal(sanitizeJobId('nul.json'), '_nul.json');
  assert.ok(!sanitizeJobId(`${'a'.repeat(119)}.xyz`).endsWith('.'));

  const emoji = '🔎'.repeat(3000);
  const capped = capTextBytes(emoji, 100);
  assert.ok(encodeURIComponent(capped));
  const tailCapped = capTextBytesTail(emoji, 100);
  assert.ok(encodeURIComponent(tailCapped));

  const exported = exportAnonymousIssue(
    {
      runId: 'run-emoji-1',
      status: 'completed',
      healthScore: 90,
      summary: emoji,
      anomalies: [],
    },
    { cwd: os.tmpdir(), homeDir: makeTempDir('so-export-') },
  );
  assert.ok(exported.url.startsWith('https://'));

  const analysis = analyzeRunIntrospection({
    runId: 'r1',
    status: 'completed',
    calls: [
      { step: 'audit_1', runner: 'agy', durationSec: 5, ok: false, attempt: 0 },
      { step: 'audit_1', runner: 'agy', durationSec: 5, ok: true, attempt: 1 },
    ],
    steps: { audit_1: { verdict: 'APPROVE' } },
  });
  assert.equal(analysis.metrics.auditRounds, 1);

  const parsedModel = parseIntrospectModelOutput(
    '```json\n{"summary":"real","proposals":[{"title":"Fix A","suggestedChange":"do A"}]}\n```\nExample:\n```json\n{"summary":"example","proposals":[]}\n```',
  );
  assert.equal(parsedModel.parseOk, true);
  assert.equal(parsedModel.diagnosis.summary, 'real');
  assert.equal(parsedModel.diagnosis.proposals.length, 1);
});

test('audit fix: acquireResourceLocks acquires multiple keys atomically in sorted order', () => {
  const lockDir = makeTempDir('so-locks-');
  try {
    const held = acquireResourceLocks(['a.lock'], { lockDir, waitMs: 50 });
    assert.equal(held.ok, true);
    const blocked = acquireResourceLocks(['b.lock', 'a.lock'], { lockDir, waitMs: 60, pollMs: 20 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.busyKey, 'a.lock');
    // b.lock must not remain held when a.lock failed
    assert.equal(fs.existsSync(path.join(lockDir, 'b.lock')), false);
    releaseResourceLocks(held);
  } finally {
    rmDir(lockDir);
  }
});
