#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const srcSkill = path.join(repoRoot, 'skill', 'superorch', 'SKILL.md');

if (!fs.existsSync(srcSkill)) {
  console.error(`Source skill not found: ${srcSkill}`);
  process.exit(1);
}

const home = os.homedir();
const targets = [
  path.join(home, '.agents', 'skills', 'superorch', 'SKILL.md'),
  path.join(home, '.gemini', 'config', 'skills', 'superorch', 'SKILL.md'),
];

for (const dest of targets) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(srcSkill, dest);
  console.log(`Installed skill -> ${dest}`);
}

// Clean up legacy pre-rename deepflow/duoflow skill directories to avoid duplicate slash commands
const legacyDirs = [
  path.join(home, '.agents', 'skills', 'deepflow'),
  path.join(home, '.gemini', 'config', 'skills', 'deepflow'),
  path.join(home, '.agents', 'skills', 'duoflow'),
  path.join(home, '.gemini', 'config', 'skills', 'duoflow'),
];
for (const oldDir of legacyDirs) {
  if (fs.existsSync(oldDir)) {
    fs.rmSync(oldDir, { recursive: true, force: true });
    console.log(`Removed legacy skill dir -> ${oldDir}`);
  }
}
