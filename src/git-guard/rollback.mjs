import fs from 'node:fs';
import path from 'node:path';
import {
  getLocalDeployExcludePaths,
  getLocalLiveExcludePaths,
  getRuntimeDir,
  getRuntimeExcludePaths,
} from '../paths.mjs';
import {
  DEFAULT_LIVE_LOCAL_EXCLUDE,
  createCheckpoint,
  createFinalCommit,
  getHeadCommit,
  getStatusShort,
  getWorkingTreeFingerprint,
  git,
  hasWorkingChanges,
  isGitRepo,
  normalizeExtraExcludePaths,
} from './core.mjs';
import {
  getChangedFiles,
  softResetToBase,
  writeDiffFile,
  writeDiffStatFile,
} from './diff.mjs';

export function copyDirTreeBestEffort(src, dest) {
  try {
    fs.mkdirSync(dest, { recursive: true });
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      const from = path.join(src, entry.name);
      const to = path.join(dest, entry.name);
      if (entry.isDirectory()) copyDirTreeBestEffort(from, to);
      else if (entry.isFile()) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    }
  } catch {
    // best-effort copy fallback
  }
}

export function moveDirEntryBestEffort(src, dest) {
  try {
    fs.renameSync(src, dest);
    return true;
  } catch {
    try {
      const stat = fs.statSync(src);
      if (stat.isDirectory()) {
        copyDirTreeBestEffort(src, dest);
        fs.rmSync(src, { recursive: true, force: true });
      } else if (stat.isFile()) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        fs.unlinkSync(src);
      }
      return true;
    } catch {
      return false;
    }
  }
}

export function mergeDirTreeBestEffort(src, dest) {
  if (!fs.existsSync(src)) return;
  try {
    fs.mkdirSync(dest, { recursive: true });
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      const from = path.join(src, entry.name);
      const to = path.join(dest, entry.name);
      let destExists = false;
      try {
        destExists = fs.existsSync(to);
      } catch {
        destExists = false;
      }
      if (destExists) {
        let destStat = null;
        try {
          destStat = fs.statSync(to);
        } catch {
          destStat = null;
        }
        if (entry.isDirectory() && destStat && destStat.isDirectory()) {
          mergeDirTreeBestEffort(from, to);
          continue;
        }
        try {
          if (destStat && destStat.isDirectory()) fs.rmSync(to, { recursive: true, force: true });
          else fs.unlinkSync(to);
        } catch {
          continue;
        }
      }
      moveDirEntryBestEffort(from, to);
    }
    try {
      fs.rmdirSync(src);
    } catch {
      // ignore leftover temp directory
    }
  } catch {
    // best-effort merge fallback
  }
}

export function rollbackWorkingTreeTo(cwd, targetRef, { extraExcludes = [] } = {}) {
  if (!isGitRepo(cwd) || !targetRef) return false;
  const excludes = normalizeExtraExcludePaths(extraExcludes);
  for (const localEx of [...getLocalLiveExcludePaths(cwd), ...getLocalDeployExcludePaths(cwd)]) {
    if (!excludes.includes(localEx)) excludes.push(localEx);
  }
  const preserved = [];
  const relocateDir = (full, rel) => {
    try {
      const aiDir = getRuntimeDir(cwd);
      fs.mkdirSync(aiDir, { recursive: true });
      let idx = preserved.length;
      let tempPath = path.join(aiDir, `.rollback-preserve-${process.pid}-${idx}`);
      while (fs.existsSync(tempPath)) {
        idx += 1;
        tempPath = path.join(aiDir, `.rollback-preserve-${process.pid}-${idx}`);
      }
      try {
        fs.renameSync(full, tempPath);
      } catch {
        copyDirTreeBestEffort(full, tempPath);
        fs.rmSync(full, { recursive: true, force: true });
      }
      preserved.push({ rel, full, existed: true, kind: 'relocated-dir', tempPath });
    } catch {
      // Ignore unreadable/locked excluded directories; rollback must still proceed.
    }
  };
  for (const rel of excludes) {
    const full = path.resolve(cwd, rel);
    const relInside = path.relative(cwd, full);
    if (!relInside || relInside.startsWith('..') || path.isAbsolute(relInside)) continue;
    try {
      if (!fs.existsSync(full)) {
        preserved.push({ rel, full, existed: false, kind: 'path', content: null });
        continue;
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        relocateDir(full, rel);
      } else if (stat.isFile()) {
        try {
          preserved.push({ rel, full, existed: true, kind: 'file', content: fs.readFileSync(full) });
        } catch {
          // ignore unreadable excluded file
        }
      }
    } catch {
      // Ignore unreadable excluded paths; rollback must still proceed.
    }
  }
  const restorePreserved = () => {
    for (const item of preserved) {
      try {
        if (item.existed) {
          if (item.kind === 'relocated-dir') {
            if (!item.tempPath || !fs.existsSync(item.tempPath)) continue;
            if (!fs.existsSync(item.full)) {
              fs.mkdirSync(path.dirname(item.full), { recursive: true });
              try {
                fs.renameSync(item.tempPath, item.full);
              } catch {
                copyDirTreeBestEffort(item.tempPath, item.full);
                fs.rmSync(item.tempPath, { recursive: true, force: true });
              }
            } else {
              mergeDirTreeBestEffort(item.tempPath, item.full);
              if (fs.existsSync(item.tempPath)) {
                try {
                  fs.rmSync(item.tempPath, { recursive: true, force: true });
                } catch {
                  // best effort temp cleanup
                }
              }
            }
          } else {
            fs.mkdirSync(path.dirname(item.full), { recursive: true });
            fs.writeFileSync(item.full, item.content);
          }
        } else if (fs.existsSync(item.full)) {
          const tracked = git(cwd, ['ls-files', '--', item.rel], { allowFail: true });
          if (tracked && tracked.trim()) continue;
          const stat = fs.statSync(item.full);
          if (stat.isFile()) fs.unlinkSync(item.full);
          else if (stat.isDirectory()) fs.rmSync(item.full, { recursive: true, force: true });
        }
      } catch {
        // best-effort preservation
      }
    }
  };
  try {
    git(cwd, ['reset', '--hard', targetRef]);
    // Do NOT pass `-x`: keep ignored runtime artifacts intact; also explicitly exclude runtime dir,
    // live-tests/local and all caller-provided excludes from clean.
    const cleanArgs = ['clean', '-fd'];
    for (const rt of getRuntimeExcludePaths(cwd)) cleanArgs.push('-e', rt);
    for (const rel of excludes) cleanArgs.push('-e', rel);
    git(cwd, cleanArgs, { allowFail: true });
  } finally {
    // Restore excluded files/directories (e.g. custom non-.ai live cases file, `.live-tests/local/`)
    // that reset/clean may have touched.
    restorePreserved();
  }
  return true;
}

export function createGitGuard() {
  return {
    isGitRepo,
    getHeadCommit,
    getStatusShort,
    hasWorkingChanges,
    getWorkingTreeFingerprint,
    getChangedFiles,
    createCheckpoint,
    createFinalCommit,
    writeDiffFile,
    writeDiffStatFile,
    softResetToBase,
    rollbackWorkingTreeTo,
  };
}

