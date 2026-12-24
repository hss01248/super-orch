import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AUDIT_BLOCKING_RUBRIC, CORE_PROMPTS } from '../src/prompts/core.mjs';
import { writeDiffFile, writeDiffShards } from '../src/git-guard/diff.mjs';
import {
  buildChangeManifest,
  collectFindingLedgerFromState,
  readChangeManifest,
  writeChangeManifest,
} from '../src/pipeline/change-manifest.mjs';
import { resolveLiveVerifyDecision } from '../src/pipeline/live-decision.mjs';
import {
  DEFAULT_COMPACT_FIX_INPUT_BUDGET,
  shouldUseCompactFixSession,
} from '../src/pipeline/stages/audit-fix-helpers.mjs';

function makeTempDir(prefix = 'retro-imp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
}

test('prop-b102bf26ba: self-review and audit 1 share blocking rubric and structured findings contract', () => {
  assert.ok(AUDIT_BLOCKING_RUBRIC.includes('Contract & Locked Plan conformance'));
  assert.ok(AUDIT_BLOCKING_RUBRIC.includes('Regression test coverage'));
  const selfPrompt = CORE_PROMPTS.coderSelfReviewFresh({ liveVerifyEnabled: false });
  const auditPrompt = CORE_PROMPTS.neoAudit1({ liveVerifyEnabled: false });
  assert.ok(selfPrompt.includes(AUDIT_BLOCKING_RUBRIC));
  assert.ok(auditPrompt.includes(AUDIT_BLOCKING_RUBRIC));
  assert.ok(selfPrompt.includes('{id, blocking, file, evidence, test}'));
  assert.ok(selfPrompt.includes('prerequisite ONLY'));
  assert.ok(auditPrompt.includes('Reviewed Files'));
  assert.ok(auditPrompt.includes('Unreviewed Files'));
});

test('prop-eb48b88f7c: fix prompts require per-finding regression test and adjacent-branch check', () => {
  const fix1 = CORE_PROMPTS.coderFixAudit1({ liveVerifyEnabled: false });
  const fix2 = CORE_PROMPTS.coderFixAudit2({ round: 2, liveVerifyEnabled: false, compactSession: true });
  assert.ok(fix1.includes('regression-test:'));
  assert.ok(fix1.includes('adjacent-branch-check:'));
  assert.ok(fix2.includes('regression-test:'));
  assert.ok(fix2.includes('adjacent-branch-check:'));
  assert.ok(fix2.includes('COMPACT fresh fix session'));
});

test('prop-38ca166f2d: final refine round prompt prohibits new non-blocking questions', () => {
  const r1 = CORE_PROMPTS.coderRefine(1, 2, { liveVerifyEnabled: false });
  const r2 = CORE_PROMPTS.coderRefine(2, 2, { liveVerifyEnabled: false });
  assert.ok(!r1.includes('FINAL REFINE ROUND RULE'));
  assert.ok(r2.includes('FINAL REFINE ROUND RULE'));
  assert.ok(r2.includes('acceptedRisk: true'));
});

test('prop-793548f610: writeDiffShards and writeDiffFile shard oversized diffs with complete index', () => {
  const dir = makeTempDir();
  try {
    const bigA = Array.from({ length: 80 }, (_, i) => `+lineA_${i}_xxxxxxxxxxxx`).join('\n');
    const bigB = Array.from({ length: 80 }, (_, i) => `+lineB_${i}_yyyyyyyyyyyy`).join('\n');
    const diffText = [
      'diff --git a/src/a.mjs b/src/a.mjs',
      '--- a/src/a.mjs',
      '+++ b/src/a.mjs',
      '@@ -1,1 +1,80 @@',
      bigA,
      'diff --git a/src/b.mjs b/src/b.mjs',
      '--- a/src/b.mjs',
      '+++ b/src/b.mjs',
      '@@ -1,1 +1,80 @@',
      bigB,
    ].join('\n');

    const res = writeDiffShards(diffText, {
      shardDir: dir,
      shardPrefix: 'review-1-diff',
      maxShardChars: 1200,
    });
    assert.ok(res.shards.length >= 2);
    assert.ok(res.indexFile && fs.existsSync(res.indexFile));
    const idxText = fs.readFileSync(res.indexFile, 'utf8');
    assert.ok(idxText.includes('src/a.mjs'));
    assert.ok(idxText.includes('src/b.mjs'));
    assert.ok(idxText.includes('@@ -1,1 +1,80 @@'));

    const repo = makeTempDir('retro-git-');
    try {
      initTempGitRepo(repo);
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src/a.mjs'), 'base\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'src/b.mjs'), 'base\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
      const baseRef = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(repo, 'src/a.mjs'), `${bigA}\n`, 'utf8');
      fs.writeFileSync(path.join(repo, 'src/b.mjs'), `${bigB}\n`, 'utf8');
      const outPath = path.join(repo, '.super-orch/runtime/review-1.diff');
      const written = writeDiffFile(repo, {
        fromRef: baseRef,
        outPath,
        maxChars: 1000,
        shardDir: path.dirname(outPath),
        shardPrefix: 'review-1-diff',
        maxShardChars: 1200,
      });
      assert.equal(written.truncated, true);
      assert.ok(written.diffShards.length >= 2);
      assert.ok(written.diffIndexFile && fs.existsSync(written.diffIndexFile));
      const mainDiff = fs.readFileSync(outPath, 'utf8');
      assert.ok(mainDiff.includes('Complete diff shards'));
      assert.ok(mainDiff.includes('review-1-diff-index.md'));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prop-18c634803f: change manifest writes, reads, and captures finding ledger deterministically', () => {
  const repo = makeTempDir('retro-manifest-');
  try {
    const state = {
      steps: {
        audit_1: {
          blockingIds: ['B1', 'B2'],
          recommendedIds: ['R1'],
        },
        fix_1: {
          skipped: false,
          missingResponseIds: ['B2'],
        },
      },
    };
    const ledger = collectFindingLedgerFromState(state);
    assert.deepEqual(ledger, [
      { id: 'B1', severity: 'blocking', round: 1, status: 'addressed' },
      { id: 'B2', severity: 'blocking', round: 1, status: 'unreported' },
      { id: 'R1', severity: 'recommended', round: 1, status: 'addressed' },
    ]);

    const built = buildChangeManifest({
      cwd: repo,
      state,
      stage: 'audit_1',
      fromRef: 'aaa',
      toRef: 'bbb',
      changedFiles: ['b.mjs', 'a.mjs', 'a.mjs'],
      diffFile: path.join(repo, '.super-orch/runtime/review-1.diff'),
      diffTruncated: true,
      diffShards: [path.join(repo, '.super-orch/runtime/review-1-diff-1.patch')],
      diffIndexFile: path.join(repo, '.super-orch/runtime/review-1-diff-index.md'),
      verifyInfo: { source: 'plan', commands: ['npm test'] },
      verifyOk: true,
    });
    assert.deepEqual(built.changedFiles, ['a.mjs', 'b.mjs']);
    assert.equal(built.diffTruncated, true);
    assert.equal(built.verify.ok, true);

    writeChangeManifest(repo, {
      state,
      stage: 'audit_1',
      changedFiles: ['src/x.mjs'],
      verifyInfo: { source: 'plan', commands: ['npm test'] },
      verifyOk: true,
    });
    const loaded = readChangeManifest(repo);
    assert.equal(loaded.stage, 'audit_1');
    assert.deepEqual(loaded.changedFiles, ['src/x.mjs']);
    assert.equal(loaded.findingLedger.length, 3);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('prop-7efeaca2f1: shouldUseCompactFixSession switches to compact fresh session on small scope or large context', () => {
  assert.deepEqual(
    shouldUseCompactFixSession({ round: 1, auditInfo: { actionItemsCount: 1, blockingCount: 1 } }),
    { compact: false, reason: 'round_1' },
  );
  const smallScope = shouldUseCompactFixSession({
    round: 2,
    auditInfo: { actionItemsCount: 1, blockingCount: 1 },
    prevFixStep: { usage: { input_tokens: 60_000 } },
  });
  assert.equal(smallScope.compact, true);
  assert.ok(smallScope.reason.startsWith('small_fix_scope_'));

  const smallScopeCheapReuse = shouldUseCompactFixSession({
    round: 2,
    auditInfo: { actionItemsCount: 1, blockingCount: 0 },
    prevFixStep: { usage: { input_tokens: 10_000 } },
  });
  assert.deepEqual(smallScopeCheapReuse, { compact: false, reason: 'reuse_prev_session' });

  const largeCtx = shouldUseCompactFixSession({
    round: 2,
    auditInfo: { actionItemsCount: 5, blockingCount: 3 },
    prevFixStep: { usage: { input_tokens: DEFAULT_COMPACT_FIX_INPUT_BUDGET } },
  });
  assert.equal(largeCtx.compact, true);
  assert.ok(largeCtx.reason.startsWith('prev_input_tokens_exceeded_'));

  const reuse = shouldUseCompactFixSession({
    round: 2,
    auditInfo: { actionItemsCount: 4, blockingCount: 3 },
    prevFixStep: { usage: { input_tokens: 30_000 } },
  });
  assert.deepEqual(reuse, { compact: false, reason: 'reuse_prev_session' });
});

test('prop-b2aa03afb7: resolveLiveVerifyDecision distinguishes config_disabled, no_live_plan, no_cases, enabled', () => {
  assert.deepEqual(
    resolveLiveVerifyDecision({ liveVerify: false }, { enabled: true }),
    { configEnabled: false, planEnabled: true, hasCases: false, enabled: false, reason: 'config_disabled' },
  );
  assert.deepEqual(
    resolveLiveVerifyDecision({ liveVerify: true }, { enabled: false }),
    { configEnabled: true, planEnabled: false, hasCases: false, enabled: false, reason: 'no_live_plan' },
  );
  assert.deepEqual(
    resolveLiveVerifyDecision({ liveVerify: true }, { enabled: true, hasTestCasesFileField: true, casesFileExists: false }),
    { configEnabled: true, planEnabled: true, hasCases: false, enabled: true, reason: 'no_cases' },
  );
  assert.deepEqual(
    resolveLiveVerifyDecision({ liveVerify: true }, { enabled: true, casesFileExists: true, allCases: [{ id: 'E2E-1' }] }),
    { configEnabled: true, planEnabled: true, hasCases: true, enabled: true, reason: 'enabled' },
  );
});
