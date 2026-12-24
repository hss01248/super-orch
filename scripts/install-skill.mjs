#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const skills = [
  { name: 'super-orch', src: path.join(repoRoot, 'skill', 'super-orch', 'SKILL.md') },
  { name: 'super-orch-btw', src: path.join(repoRoot, 'skill', 'super-orch-btw', 'SKILL.md') },
  { name: 'super-orch-retro', src: path.join(repoRoot, 'skill', 'super-orch-retro', 'SKILL.md') },
  { name: 'super-orch-release', src: path.join(repoRoot, 'skill', 'super-orch-release', 'SKILL.md') },
];

for (const skill of skills) {
  if (!fs.existsSync(skill.src)) {
    console.error(`Source skill not found: ${skill.src}`);
    process.exit(1);
  }
}

let argHome = null;
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === '--home') {
    const val = process.argv[i + 1];
    if (!val || !val.trim()) {
      console.error('Missing or empty value for --home <path>');
      process.exit(1);
    }
    argHome = val;
    i += 1;
  } else if (arg.startsWith('--home=')) {
    const val = arg.slice('--home='.length);
    if (!val.trim()) {
      console.error('Empty value for --home=<path>');
      process.exit(1);
    }
    argHome = val;
  }
}

const home = path.resolve(argHome || process.env.SUPER_ORCH_SKILL_HOME || os.homedir());
const skillRoots = [
  path.join(home, '.agents', 'skills'),
  path.join(home, '.gemini', 'config', 'skills'),
];

for (const root of skillRoots) {
  for (const skill of skills) {
    const dest = path.join(root, skill.name, 'SKILL.md');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(skill.src, dest);
    console.log(`Installed skill -> ${dest}`);
  }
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
