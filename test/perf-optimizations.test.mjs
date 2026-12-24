import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveConfig, resolveStageCoderEffort, resolveStageNeo } from '../src/config.mjs';
import { PROMPTS } from '../src/prompts.mjs';
import { createGitGuard, getWorkingTreeFingerprint, writeDiffFile, writeDiffStatFile } from '../src/git-guard.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { createLogger } from '../src/state.mjs';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-perf-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeFakeOrca() {
  return {
    getCurrentWorktree: () => null,
    getAgentHookTarget: () => null,
    reportAgentStatus: () => ({ ok: true }),
    setWorktreeStatus: () => ({ ok: true }),
    setBadge: () => ({ ok: true }),
    openFile: () => ({ ok: true }),
  };
}

function writeLockedPlanNoLive(dir) {
  fs.mkdirSync(path.join(dir, '.ai'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.ai', 'plan.md'),
    [
      '# Plan',
      '',
      '## Goal',
      'Perf optimization test',
      '',
      '## Scope & Files',
      '- `app.js`',
      '',
      '## Approach',
      'Update app.js cleanly.',
      '',
      '## Replan Triggers',
      '- None',
      '',
      '## Verify Commands',
      '```sh',
      'node -e "process.exit(0)"',
      '```',
      '',
      '## Live Verification Plan',
      'none',
      '',
      '## Open Questions (Q&A)',
      'NO_QUESTIONS',
      '',
      '## Locked Plan',
      '- [ ] Update `app.js`',
      '',
    ].join('\n'),
    'utf8',
  );
}

test('resolveStageCoderEffort applies default tiering, respects explicit overrides, and ignores preset variants', () => {
  const dir = makeTempGitRepo();
  try {
    const def = resolveConfig(dir);
    assert.equal(def.coderEffort, 'max');
    assert.equal(def.coderEffortTiered, true);
    assert.equal(resolveStageCoderEffort(def, 'implement'), 'max');
    assert.equal(resolveStageCoderEffort(def, 'implement_replan_1'), 'max');
    assert.equal(resolveStageCoderEffort(def, 'implement_verify_fix_1'), 'high');
    assert.equal(resolveStageCoderEffort(def, 'refine_1_coder'), 'high');
    assert.equal(resolveStageCoderEffort(def, 'btw_refine_1_coder'), 'high');
    assert.equal(resolveStageCoderEffort(def, 'fix_1'), 'high');
    assert.equal(resolveStageCoderEffort(def, 'live_fix_r1'), 'high');
    assert.equal(resolveStageCoderEffort(def, 'self_review'), 'high');
    assert.equal(resolveStageCoderEffort(def, 'live_verify_r1'), 'medium');
    assert.equal(resolveStageCoderEffort(def, 'fix_2'), 'medium');
    assert.equal(resolveStageCoderEffort(def, 'fix_3_verify_fix_1'), 'medium');
    assert.equal(resolveStageCoderEffort(def, 'sync_prd'), 'low');
    assert.equal(resolveStageCoderEffort(def, 'report'), 'low');

    const explicit = resolveConfig(dir, { coderEffort: 'max' });
    assert.equal(explicit.coderEffortTiered, false);
    assert.equal(resolveStageCoderEffort(explicit, 'sync_prd'), 'max');
    assert.equal(resolveStageCoderEffort(explicit, 'fix_2'), 'max');

    const custom = resolveConfig(dir, {
      coderEffortByStage: { report: 'medium', fix_2: 'low', implement: 'max', implement_verify_fix: 'medium' },
    });
    assert.equal(resolveStageCoderEffort(custom, 'report'), 'medium');
    assert.equal(resolveStageCoderEffort(custom, 'fix_2_verify_fix_1'), 'low');
    assert.equal(resolveStageCoderEffort(custom, 'implement_verify_fix_1'), 'medium');
    assert.equal(resolveStageCoderEffort(custom, 'sync_prd'), 'low');

    const preset = resolveConfig(dir, { coderModel: 'opencode-go/deepseek-v4.1-flash#max' });
    assert.equal(resolveStageCoderEffort(preset, 'sync_prd'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveStageNeo applies default tiering, respects explicit overrides, and supports neoByStage formats', () => {
  const dir = makeTempGitRepo();
  try {
    const def = resolveConfig(dir);
    assert.equal(def.neoModel, 'gemini-4-neon-high');
    assert.equal(def.neoEffort, 'high');
    assert.equal(def.neoTiered, true);
    assert.deepEqual(resolveStageNeo(def, 'audit_1'), { model: 'gemini-4-neon-high', effort: 'high' });
    assert.deepEqual(resolveStageNeo(def, 'replan_1'), { model: 'gemini-4-neon-high', effort: 'high' });
    assert.deepEqual(resolveStageNeo(def, 'live_triage_1'), { model: 'gemini-4-neon-high', effort: 'high' });
    assert.deepEqual(resolveStageNeo(def, 'plan'), { model: 'gemini-4-neon-high', effort: 'high' });
    assert.deepEqual(resolveStageNeo(def, 'prd'), { model: 'gemini-4-neon-high', effort: 'high' });
    assert.deepEqual(resolveStageNeo(def, 'refine_1_neo'), { model: 'gemini-4-neon-medium', effort: 'medium' });
    assert.deepEqual(resolveStageNeo(def, 'btw_refine_answer'), { model: 'gemini-4-neon-medium', effort: 'medium' });
    assert.deepEqual(resolveStageNeo(def, 'audit_2'), { model: 'gemini-4-neon-medium', effort: 'medium' });
    assert.deepEqual(resolveStageNeo(def, 'audit_3'), { model: 'gemini-4-neon-medium', effort: 'medium' });
    assert.deepEqual(resolveStageNeo(def, 'audit_post_live'), { model: 'gemini-4-neon-medium', effort: 'medium' });

    const explicitModel = resolveConfig(dir, { neoModel: 'gemini-helium-high' });
    assert.equal(explicitModel.neoTiered, false);
    assert.deepEqual(resolveStageNeo(explicitModel, 'audit_2'), { model: 'gemini-helium-high', effort: 'high' });

    const explicitEffort = resolveConfig(dir, { neoEffort: 'xhigh' });
    assert.equal(explicitEffort.neoTiered, false);
    assert.deepEqual(resolveStageNeo(explicitEffort, 'refine_1_neo'), { model: 'gemini-4-neon-high', effort: 'xhigh' });

    const custom = resolveConfig(dir, {
      neoByStage: {
        audit_2: 'gemini-helium-high',
        refine: 'low',
        audit_post_live: { model: 'gemini-helium-medium', effort: 'medium' },
      },
    });
    assert.deepEqual(resolveStageNeo(custom, 'audit_2'), { model: 'gemini-helium-high', effort: 'high' });
    assert.deepEqual(resolveStageNeo(custom, 'refine_2_neo'), { model: 'gemini-4-neon-low', effort: 'low' });
    assert.deepEqual(resolveStageNeo(custom, 'audit_post_live'), { model: 'gemini-helium-medium', effort: 'medium' });
    assert.deepEqual(resolveStageNeo(custom, 'audit_1'), { model: 'gemini-4-neon-high', effort: 'high' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prompts prune live-verify and .live-tests sections when disabled, and tighten fix prompts', () => {
  const refinePruned = PROMPTS.coderRefine(1, 2, { liveVerifyEnabled: false, hasLiveTestsDir: false });
  assert.doesNotMatch(refinePruned, /\.live-tests\/|Android Activity|Driver:|Surface Exemptions/);

  const selfPruned = PROMPTS.coderSelfReviewFresh({ liveVerifyEnabled: false, hasLiveTestsDir: false });
  assert.doesNotMatch(selfPruned, /\.live-tests\/|Live verification drift check|Android Activity/);

  const audit1Pruned = PROMPTS.neoAudit1({ liveVerifyEnabled: false, hasLiveTestsDir: false });
  assert.doesNotMatch(audit1Pruned, /\.live-tests\/|Audit the live cases file|Android\/Web\/Desktop/);

  const audit2Pruned = PROMPTS.neoAudit2({ round: 2, liveVerifyEnabled: false, hasLiveTestsDir: false });
  assert.doesNotMatch(audit2Pruned, /\.live-tests\/|When a Live Verification Plan exists/);

  const reportPruned = PROMPTS.coderGenerateReport({
    liveVerifyEnabled: false,
    hasLiveTestsDir: false,
    reusedSyncPrdSession: true,
  });
  assert.doesNotMatch(reportPruned, /测试资产沉淀清单|DataMode/);
  assert.match(reportPruned, /Reuse the repository\/plan\/PRD context already loaded in this session/);

  const fixVerify = PROMPTS.coderFixVerify(1, 2, 'implement');
  assert.match(fixVerify, /do NOT re-run the full `## Verify Commands`/i);

  const fix3 = PROMPTS.coderFixAudit2({ round: 3, liveVerifyEnabled: false });
  assert.match(fix3, /Read `\.super-orch\/runtime\/review-3\.md` and `\.super-orch\/runtime\/plan\.md`/);
  assert.doesNotMatch(fix3, /Read `\.super-orch\/runtime\/review-3\.md`, `\.super-orch\/runtime\/review-2\.md`/);
});

test('git-guard: writeDiffStatFile skips patches, writeDiffFile returns changedFiles, and large untracked fingerprint works', () => {
  const dir = makeTempGitRepo();
  try {
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'new-file.js'), 'export const n = 1;\n', 'utf8');

    const diffPath = path.join(dir, '.ai', 'full.diff');
    const diffRes = writeDiffFile(dir, { fromRef: 'HEAD', toRef: null, outPath: diffPath });
    assert.deepEqual(diffRes.changedFiles, ['app.js', 'new-file.js']);

    const statPath = path.join(dir, '.ai', 'stat.txt');
    const statRes = writeDiffStatFile(dir, { fromRef: 'HEAD', toRef: null, outPath: statPath });
    const statText = fs.readFileSync(statPath, 'utf8');
    assert.equal(statRes.empty, false);
    assert.match(statText, /# Diff Stat/);
    assert.match(statText, /app\.js/);
    assert.match(statText, /new-file\.js/);
    assert.doesNotMatch(statText, /@@ -/);

    const bigPath = path.join(dir, 'big.bin');
    fs.writeFileSync(bigPath, Buffer.alloc(300 * 1024, 65));
    const fp1 = getWorkingTreeFingerprint(dir);
    fs.writeFileSync(bigPath, Buffer.alloc(300 * 1024, 66));
    const fp2 = getWorkingTreeFingerprint(dir);
    assert.notEqual(fp1, fp2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline reuses self.diff on unchanged self_review, reuses fix & sync_prd sessions, skips unchanged fix verify, and passes tiered efforts', async () => {
  const dir = makeTempGitRepo();
  try {
    writeLockedPlanNoLive(dir);
    fs.writeFileSync(
      path.join(dir, '.ai', 'prd.md'),
      [
        '# PRD',
        '## 1. 需求背景与目标',
        '优化执行性能。',
        '## 2. 业务核心改动',
        '无新增业务规则。',
        '## 3. 核心业务逻辑与规则',
        '保持原有流程契约。',
        '## 4. 关键交互与 UI 设计',
        '无界面交互改动',
        '## 5. 业务验收标准',
        '- 流程可正常完成。',
        '## 6. 变更记录',
        '- 初始版本。',
      ].join('\n'),
      'utf8',
    );
    const seenCalls = [];
    let verifyCalls = 0;
    let auditCalls = 0;
    const { state } = await runPipeline({
      cwd: dir,
      config: resolveConfig(dir, {
        slug: 'perf-pipe',
        maxRefineRounds: 0,
        maxAuditRounds: 2,
        prd: true,
        prdGate: 'never',
      }),
      mode: 'from-prd',
      prdSourcePath: '.ai/prd.md',
      deps: {
        git: createGitGuard(),
        orca: makeFakeOrca(),
        logger: createLogger(dir, { silent: true }),
        verify: async () => {
          verifyCalls += 1;
          return { ok: true, skipped: false, results: [] };
        },
        opencode: async (opts) => {
          seenCalls.push({
            title: opts.title,
            effort: opts.effort,
            sessionId: opts.sessionId,
            prompt: opts.prompt,
          });
          if (opts.title === 'Super-Orch implement') {
            fs.appendFileSync(path.join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
            return { sessionId: 'sess-impl', text: 'done', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch self-review (fresh)') {
            // No business edits -> self.diff should be reused by audit_1
            return { sessionId: 'sess-self', text: 'clean', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch fix-1') {
            fs.appendFileSync(path.join(dir, 'app.js'), 'export const f1 = 1;\n', 'utf8');
            return { sessionId: 'sess-fix1', text: 'fixed 1', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch fix-2 (final)') {
            // No business edits -> skipVerifyIfUnchanged should skip verify
            return { sessionId: opts.sessionId || 'sess-fix2', text: 'no-op', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch sync-prd') {
            return { sessionId: 'sess-sync', text: 'aligned', durationSec: 1, usage: { total_tokens: 1 } };
          }
          if (opts.title === 'Super-Orch report') {
            fs.writeFileSync(
              path.join(dir, '.ai', 'report.md'),
              '## 1. 背景与目标\nok\n## 2. 关键设计决策\nok\n## 3. 代码改动清单\nok\n## 4. 验证与审计结论\nok\n## 5. 已知限制与后续待办\nok\n',
              'utf8',
            );
            return { sessionId: opts.sessionId || 'sess-report', text: 'report done', durationSec: 1, usage: { total_tokens: 1 } };
          }
          return { sessionId: 'sess-other', text: 'ok', durationSec: 1, usage: { total_tokens: 1 } };
        },
        agy: async (opts) => {
          if (!opts.schemaName) {
            // Stage 1 initial plan from PRD: keep locked plan ready on disk
            return { text: 'plan ready', conversationId: 'c-plan', durationSec: 1, usage: { total_tokens: 1 } };
          }
          auditCalls += 1;
          if (opts.schemaName === 'audit-1-verdict') {
            const diff1 = fs.readFileSync(path.join(dir, '.ai', 'review-1.diff'), 'utf8');
            assert.match(diff1, /Reused unchanged `(?:\.super-orch\/runtime|\.ai)\/self\.diff`/);
            fs.writeFileSync(
              path.join(dir, '.ai', 'review-1.md'),
              '# A1\n\n## Blocking Issues\n- B1 [blocking] app.js:1 fix me\n\n## Verdict\nVERDICT: RE_REVIEW\n',
              'utf8',
            );
            return {
              text: 're_review',
              structuredOutput: {
                verdict: 'RE_REVIEW',
                blocking_count: 1,
                action_items_count: 1,
                needs_human: false,
                summary: 'fix b1',
                key_issues: ['B1 app.js:1'],
              },
              conversationId: 'c1',
              durationSec: 1,
              usage: { total_tokens: 1 },
            };
          }
          fs.writeFileSync(
            path.join(dir, '.ai', 'review-2.md'),
            '# A2\n\n## Remaining Issues\n- R2-1 [recommended] app.js:1 note\n\n## Verdict\nVERDICT: RE_REVIEW\n',
            'utf8',
          );
          return {
            text: 'r2',
            structuredOutput: {
              verdict: 'RE_REVIEW',
              blocking_count: 0,
              action_items_count: 1,
              needs_human: false,
              summary: 'minor note',
              key_issues: ['R2-1 app.js:1'],
            },
            conversationId: 'c2',
            durationSec: 1,
            usage: { total_tokens: 1 },
          };
        },
      },
    });

    assert.equal(state.status, 'completed');
    const byTitle = Object.fromEntries(seenCalls.map((c) => [c.title, c]));
    assert.equal(byTitle['Super-Orch implement'].effort, 'max');
    assert.equal(byTitle['Super-Orch self-review (fresh)'].effort, 'high');
    assert.equal(byTitle['Super-Orch fix-1'].effort, 'high');
    assert.equal(byTitle['Super-Orch fix-2 (final)'].effort, 'medium');
    assert.equal(byTitle['Super-Orch fix-2 (final)'].sessionId, 'sess-fix1');
    assert.equal(byTitle['Super-Orch sync-prd'].effort, 'low');
    assert.equal(byTitle['Super-Orch report'].effort, 'low');
    assert.equal(byTitle['Super-Orch report'].sessionId, 'sess-sync');
    assert.match(byTitle['Super-Orch report'].prompt, /Reuse the repository\/plan\/PRD context/);
    // implement (1) + fix_1 (1); self_review (0, unchanged) + fix_2 (0, unchanged)
    assert.equal(verifyCalls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
