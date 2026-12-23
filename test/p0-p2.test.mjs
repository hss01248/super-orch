import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyError } from '../src/retry.mjs';
import { runSingleCommand } from '../src/verify.mjs';
import { formatOpencodeLogEvent } from '../src/runners/opencode.mjs';
import { createLogger, rotateRunLog } from '../src/state.mjs';
import { PROMPTS } from '../src/prompts.mjs';

test('P0 retry: Go net/http EOF, TLS, proxy, and websocket 1006 are retryable', () => {
  const samples = [
    'agy exited with code 1: error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    'Get "https://example.com": unexpected EOF',
    'net/http: TLS handshake timeout',
    'dial tcp 1.2.3.4:443: i/o timeout',
    'context deadline exceeded',
    'proxyconnect tcp: connection refused',
    'http2: client connection lost',
    'wsarecv: An existing connection was forcibly closed by the remote host.',
    'WebSocket closed with code 1006',
  ];
  for (const msg of samples) {
    const info = classifyError(new Error(msg));
    assert.equal(info.retryable, true, `expected retryable for: ${msg}`);
    assert.equal(info.category, 'transient_network');
  }
});

test('P0 verify: runSingleCommand resolves promptly after shell exit even if grandchild holds stdio pipes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-pipe-'));
  try {
    const script =
      process.platform === 'win32'
        ? 'node -e "const { spawn } = require(\'node:child_process\'); const c = spawn(process.execPath, [\'-e\', \'setTimeout(()=>{}, 15000)\'], { stdio: \'inherit\' }); c.unref(); console.log(\'parent-done\');"'
        : 'node -e "const { spawn } = require(\'node:child_process\'); const c = spawn(process.execPath, [\'-e\', \'setTimeout(()=>{}, 15000)\'], { stdio: \'inherit\' }); c.unref(); console.log(\'parent-done\');"';
    const started = Date.now();
    const res = await runSingleCommand(dir, script, { timeoutMs: 20_000, closeGraceMs: 400 });
    const elapsedMs = Date.now() - started;
    assert.equal(res.ok, true);
    assert.match(res.output, /parent-done/);
    assert.ok(elapsedMs < 6000, `expected prompt resolution via closeGraceMs, got ${elapsedMs}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 prompts: coder prompts delegate full Verify Commands suite to harness', () => {
  const checked = [
    PROMPTS.coderImplement(),
    PROMPTS.coderDeltaImplement(),
    PROMPTS.coderSelfReviewFresh(),
    PROMPTS.coderFixAudit1(),
    PROMPTS.coderFixAudit2({ round: 2 }),
  ];
  for (const prompt of checked) {
    assert.match(prompt, /Do NOT run the full `## Verify Commands`/i);
  }
});

test('P2 log hygiene: formatOpencodeLogEvent truncates huge tool_use payloads without mutating source', () => {
  const huge = 'X'.repeat(5000);
  const evt = {
    type: 'tool_use',
    part: {
      tool: 'read',
      state: {
        status: 'completed',
        input: { path: 'src/pipeline.mjs', content: huge },
        output: huge,
        rawInput: huge,
        metadata: { content: [{ type: 'text', text: huge }] },
      },
    },
  };
  const formatted = formatOpencodeLogEvent(evt, { maxChars: 1500 });
  assert.equal(evt.part.state.output.length, 5000, 'original event must not be mutated');
  assert.ok(formatted.part.state.output.length < 1600);
  assert.match(formatted.part.state.output, /truncated .* chars in run\.log/);
  assert.ok(formatted.part.state.input.content.length < 1600);
  assert.ok(formatted.part.state.rawInput.length < 1600);
  assert.ok(formatted.part.state.metadata.content[0].text.length < 500);
});

test('P2 log rotation: rotateRunLog moves existing run.log to run.log.prev', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-logrot-'));
  try {
    const logger = createLogger(dir, { silent: true });
    logger.info('old-run-entry');
    const logPath = path.join(dir, '.super-orch', 'runtime', 'run.log');
    const prevPath = path.join(dir, '.super-orch', 'runtime', 'run.log.prev');
    assert.equal(fs.existsSync(logPath), true);

    const res = rotateRunLog(dir);
    assert.equal(res.rotated, true);
    assert.equal(fs.existsSync(logPath), false);
    assert.match(fs.readFileSync(prevPath, 'utf8'), /old-run-entry/);

    const logger2 = createLogger(dir, { silent: true });
    logger2.info('new-run-entry');
    assert.match(fs.readFileSync(logPath, 'utf8'), /new-run-entry/);
    assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /old-run-entry/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
