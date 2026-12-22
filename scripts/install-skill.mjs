#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const srcSkill = path.join(repoRoot, 'skill', 'super-orch', 'SKILL.md');

if (!fs.existsSync(srcSkill)) {
  console.error(`Source skill not found: ${srcSkill}`);
  process.exit(1);
}

const home = os.homedir();
const targets = [
  path.join(home, '.agents', 'skills', 'super-orch', 'SKILL.md'),
  path.join(home, '.gemini', 'config', 'skills', 'super-orch', 'SKILL.md'),
];

for (const dest of targets) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(srcSkill, dest);
  console.log(`Installed skill -> ${dest}`);
}

// Clean up legacy pre-rename deepflow/duoflow/superorch skill directories to avoid duplicate slash commands
const legacyDirs = [
  path.join(home, '.agents', 'skills', 'deepflow'),
  path.join(home, '.gemini', 'config', 'skills', 'deepflow'),
  path.join(home, '.agents', 'skills', 'duoflow'),
  path.join(home, '.gemini', 'config', 'skills', 'duoflow'),
  path.join(home, '.agents', 'skills', 'superorch'),
  path.join(home, '.gemini', 'config', 'skills', 'superorch'),
];
for (const oldDir of legacyDirs) {
  if (fs.existsSync(oldDir)) {
    fs.rmSync(oldDir, { recursive: true, force: true });
    console.log(`Removed legacy skill dir -> ${oldDir}`);
  }
}
