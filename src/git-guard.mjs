export {
  isGitRepo,
  getHeadCommit,
  getStatusShort,
  hasWorkingChanges,
  getWorkingTreeFingerprint,
  createCheckpoint,
  createFinalCommit,
  DEFAULT_NOISE_EXCLUDES,
} from './git-guard/core.mjs';
export {
  getChangedFiles,
  extractAddedLineHints,
  writeDiffFile,
  writeDiffStatFile,
  softResetToBase,
} from './git-guard/diff.mjs';
export {
  rollbackWorkingTreeTo,
  createGitGuard,
} from './git-guard/rollback.mjs';
