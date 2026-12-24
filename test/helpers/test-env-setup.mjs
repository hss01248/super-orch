import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared test preload (`node --import`): isolate every test process from the
// developer's real `~/.super-orch/` unless the caller explicitly opted in via
// SUPER_ORCH_HOME. The temp home is unique per process and removed on exit.
if (!process.env.SUPER_ORCH_HOME) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-orch-home-test-'));
  process.env.SUPER_ORCH_HOME = dir;
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup on exit
    }
  });
}
