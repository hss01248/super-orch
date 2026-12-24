import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../paths.mjs';
import {
  evaluateLiveCoverage,
  inspectLiveVerificationPlan,
  isLiveVerifyPlanReady,
} from '../live-verify.mjs';
import {
  extractMarkdownSection,
  extractVerifyCommandsFromPlan,
  joinMarkdownH2,
  splitMarkdownH2,
} from '../verify.mjs';
import { BTW_CHANGE_PRIORITY, BTW_CHANGE_TYPES } from './constants.mjs';
import { readTextIfExists, resolveStateAndConfig } from './shared.mjs';
import { resolveRollbackTargetInfo } from './validate.mjs';

export function appendSteeringSectionToPlan(planText, options = {}) {
  const source = String(planText ?? '');
  const opts =
    typeof options === 'string' || Array.isArray(options) ? { notes: options } : options || {};
  const rawNotes = opts.notes !== undefined ? opts.notes : opts.steeringNotes;
  const rawLogs = opts.logLines !== undefined ? opts.logLines : opts.log !== undefined ? opts.log : opts.logEntry;
  const notes = (Array.isArray(rawNotes) ? rawNotes : rawNotes ? [rawNotes] : [])
    .map((note) => String(note ?? '').trim())
    .filter(Boolean);
  const logLines = (Array.isArray(rawLogs) ? rawLogs : rawLogs ? [rawLogs] : [])
    .map((line) => String(line ?? '').trim())
    .filter(Boolean);
  const includeNotes = (opts.includeNotes ?? true) && notes.length > 0;
  const includeLog = (opts.includeLog ?? true) && logLines.length > 0;
  if (!includeNotes && !includeLog) return source;
  const parsed = splitMarkdownH2(source);
  const eol = parsed.eol || '\n';
  const findSection = (pattern) =>
    parsed.sections.find((section) => pattern.test(section.heading.replace(/^##\s+/, '').trim()));
  const appendLinesToSection = (heading, lines) => {
    let section = findSection(
      heading === '## Steering Notes' ? /^steering\s+notes$/i : /^steering\s+log$/i,
    );
    if (!section) {
      section = { heading, lines: [] };
      parsed.sections.push(section);
    }
    while (section.lines.length > 0 && !section.lines[section.lines.length - 1].trim()) {
      section.lines.pop();
    }
    if (section.lines.length > 0) section.lines.push('');
    section.lines.push(...lines);
    section.lines.push('');
  };
  if (includeNotes) {
    appendLinesToSection(
      '## Steering Notes',
      notes.flatMap((note) => {
        const lines = note.split(/\r?\n/);
        return [`- ${lines[0]}`, ...lines.slice(1).map((line) => `  ${line}`)];
      }),
    );
  }
  if (includeLog) {
    appendLinesToSection(
      '## Steering Log',
      logLines.flatMap((line) => {
        const lines = line.split(/\r?\n/);
        const first = lines[0].startsWith('- ') ? lines[0] : `- ${lines[0]}`;
        return [first, ...lines.slice(1).map((line) => `  ${line}`)];
      }),
    );
  }
  let out = joinMarkdownH2(parsed);
  if (!out.endsWith(eol)) out += eol;
  return out;
}

export const DOWNSTREAM_FROM_SELF_REVIEW = [
  'self_review',
  'audit_1',
  'fix_1',
  'audit_2',
  'fix_2',
  'audit_3',
  'fix_3',
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
  'live_promote',
  'sync_prd',
  'report',
  'publish_prd',
  'publish',
  'archive',
  'commit',
  'deploy',
];

export const DOWNSTREAM_FROM_IMPLEMENT = [
  'implement',
  'self_review',
  'audit_1',
  'fix_1',
  'audit_2',
  'fix_2',
  'audit_3',
  'fix_3',
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
  'live_promote',
  'sync_prd',
  'report',
  'publish_prd',
  'publish',
  'archive',
  'commit',
  'deploy',
];

export const DOWNSTREAM_FROM_LIVE_VERIFY = [
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
  'live_promote',
  'sync_prd',
  'report',
  'publish_prd',
  'publish',
  'archive',
  'commit',
  'deploy',
];

export function inputKeySet(info) {
  const set = new Set();
  const inputs = info?.requiredHumanInputs;
  if (!inputs) return set;
  for (const item of Array.isArray(inputs.env) ? inputs.env : []) {
    if (item?.key) set.add(`env:${String(item.key).toUpperCase()}`);
  }
  for (const item of Array.isArray(inputs.manual) ? inputs.manual : []) {
    if (item?.ackKey) set.add(`manual:${String(item.ackKey).toUpperCase()}`);
    else if (item?.id) set.add(`manual:${String(item.id).toUpperCase()}`);
  }
  return set;
}

export function liveInputsAdded(oldInfo, newInfo) {
  const oldSet = inputKeySet(oldInfo);
  for (const key of inputKeySet(newInfo)) {
    if (!oldSet.has(key)) return true;
  }
  return false;
}

export function newAffectedSurfaces(oldInfo, newInfo) {
  const oldSet = new Set(Array.isArray(oldInfo?.affectedSurfaces) ? oldInfo.affectedSurfaces : []);
  return (Array.isArray(newInfo?.affectedSurfaces) ? newInfo.affectedSurfaces : []).filter(
    (surface) => !oldSet.has(surface),
  );
}

export function computeBtwRoutingPlan({
  cwd,
  state,
  bundle,
  config = {},
  justFinishedStep = null,
  oldPlanText = null,
  newPlanText = null,
  oldCasesText = null,
  newCasesText = null,
  processedId = null,
  wasCompleted = false,
}) {
  const planPath = getRuntimePath(cwd, 'plan.md');
  const oldPlan = oldPlanText !== null ? oldPlanText : readTextIfExists(planPath) || '';
  const newPlan = newPlanText !== null ? newPlanText : oldPlan;
  let oldCases = oldCasesText;
  let oldCasesRel = null;
  if (oldCases === null) {
    try {
      const oldInfoOnDisk = inspectLiveVerificationPlan(oldPlan, { cwd, config });
      oldCasesRel = oldInfoOnDisk.casesFileRelPath || null;
      if (oldCasesRel) {
        oldCases = readTextIfExists(path.resolve(cwd, oldCasesRel));
      }
    } catch {
      oldCases = null;
    }
  }
  const newCases = newCasesText !== null ? newCasesText : oldCases;
  const oldInfo = inspectLiveVerificationPlan(oldPlan, {
    cwd,
    config,
    casesContentOverride: oldCases ?? null,
  });
  const newInfo = inspectLiveVerificationPlan(newPlan, {
    cwd,
    config,
    casesContentOverride: newCases ?? null,
  });
  const oldCommands = extractVerifyCommandsFromPlan(oldPlan);
  const newCommands = extractVerifyCommandsFromPlan(newPlan);
  const verifyCommandsChanged = oldCommands.join('\n') !== newCommands.join('\n');
  const oldLiveSection = extractMarkdownSection(oldPlan, /^live\s+verification\s+plan$/i).trim();
  const newLiveSection = extractMarkdownSection(newPlan, /^live\s+verification\s+plan$/i).trim();
  const livePlanChanged = oldLiveSection !== newLiveSection;
  const casesChanged = (oldCases ?? '') !== (newCases ?? '');
  const inputsAdded = liveInputsAdded(oldInfo, newInfo);
  const surfacesAdded = newAffectedSurfaces(oldInfo, newInfo);
  const liveInputOrSurfaceChanged = inputsAdded || surfacesAdded.length > 0;
  const implementDone = Boolean(state?.completedSteps?.includes('implement'));
  const liveVerifyDone = Boolean(state?.completedSteps?.includes('live_verify'));
  const completedSteps = new Set();
  const addCleared = (names) => {
    for (const name of names) {
      if (name && state?.completedSteps?.includes(name)) completedSteps.add(name);
    }
  };

  const requestedChangeType = bundle?.changeType || bundle?.manifest?.changeType || 'note_only';
  let action = BTW_CHANGE_TYPES.includes(requestedChangeType) ? requestedChangeType : 'note_only';
  let rollbackTargetInfo = null;
  let degradedFromRollback = false;
  let warning = null;
  if (action === 'rollback_and_redo') {
    rollbackTargetInfo = resolveRollbackTargetInfo(state, bundle?.rollbackTarget || bundle?.manifest?.rollbackTarget);
    const mentionedTarget = bundle?.rollbackTarget || bundle?.manifest?.rollbackTarget || '';
    if (rollbackTargetInfo.error) {
      return {
        action: 'rollback_and_redo',
        requestedChangeType,
        error: rollbackTargetInfo.error,
        completedSteps: [],
        clearCompletedSteps: [],
        stepsToClear: [],
        forceVerifyOnSelfReview: false,
        requireBtwRefine: false,
        needsBtwRefine: false,
        requiresBtwRefine: false,
        runBtwRefine: false,
        clearInputGate: false,
        needsInputGate: false,
        requiresInputGate: false,
        livePlanChanged,
        casesChanged,
        inputsAdded,
        surfacesAdded,
        mergedAuditReview: null,
        rollbackTargetInfo,
        degradedFromRollback: false,
        warning: null,
        restart: false,
        verifyCommandsChanged,
        implementDone,
        liveVerifyDone,
      };
    }
    const baseTarget =
      mentionedTarget === 'base' || rollbackTargetInfo.ref === state?.baseCommit;
    const rollbackAllowed = !(state?.startedDirty === true && baseTarget);
    if (!rollbackAllowed) {
      action = 'delta_implement';
      degradedFromRollback = true;
      warning =
        'rollback_and_redo target resolves to base commit while startedDirty=true; safely degraded to delta_implement instead of rolling back pre-existing user changes';
    }
  }

  let forceVerifyOnSelfReview = false;
  let clearInputGate = false;
  let requireBtwRefine = false;
  let mergedAuditReview = null;
  let restart = false;
  const completedRun = Boolean(wasCompleted || state?.status === 'completed');

  if (action === 'note_only') {
    // no step clearing
  } else if (action === 'patch_tests') {
    if (verifyCommandsChanged && implementDone) {
      addCleared(DOWNSTREAM_FROM_SELF_REVIEW);
      forceVerifyOnSelfReview = true;
    } else if (liveVerifyDone || completedRun || casesChanged || livePlanChanged) {
      addCleared(DOWNSTREAM_FROM_LIVE_VERIFY);
    }
    if (liveInputOrSurfaceChanged) {
      clearInputGate = true;
      if (state?.completedSteps?.includes('input_gate')) addCleared(['input_gate']);
    }
    restart = completedSteps.size > 0 || casesChanged || livePlanChanged;
  } else if (action === 'delta_implement' || action === 'rollback_and_redo') {
    addCleared(DOWNSTREAM_FROM_IMPLEMENT);
    if (state?.completedSteps?.includes('btw_refine')) addCleared(['btw_refine']);
    if (livePlanChanged || casesChanged || liveInputOrSurfaceChanged) {
      clearInputGate = true;
      if (state?.completedSteps?.includes('input_gate')) addCleared(['input_gate']);
    }
    requireBtwRefine = Boolean(bundle?.needRefine || bundle?.manifest?.needRefine);
    restart = true;
  }

  const runtimeRel = getRuntimeRelPath(cwd);
  const finishedStep = justFinishedStep || null;
  if (action === 'delta_implement' && finishedStep) {
    const plainAuditMatch = /^audit_(\d+)$/.exec(finishedStep);
    const isPostLiveAudit = finishedStep === 'audit_post_live';
    if (plainAuditMatch || isPostLiveAudit) {
      const round = plainAuditMatch ? Number(plainAuditMatch[1]) : null;
      const stepName = isPostLiveAudit ? 'audit_post_live' : finishedStep;
      const fixStepName = isPostLiveAudit ? 'fix_post_live' : `fix_${round}`;
      const fixDone = Boolean(state?.completedSteps?.includes(fixStepName));
      const info = state?.steps?.[stepName] || {};
      const blockingCount = Number(info.blockingCount || 0);
      const actionItemsCount = Number(info.actionItemsCount || 0);
      const sourceFile = isPostLiveAudit ? `${runtimeRel}/review-post-live.md` : `${runtimeRel}/review-${round}.md`;
      if (!fixDone && (blockingCount > 0 || actionItemsCount > 0)) {
        const resolvedProcessedId =
          processedId || bundle?.primaryId || bundle?.id || bundle?.ids?.at(-1) || 'merged';
        mergedAuditReview = {
          enabled: true,
          ...(round !== null ? { round } : {}),
          ...(isPostLiveAudit ? { kind: 'audit_post_live' } : {}),
          sourceFile,
          processedId: resolvedProcessedId,
          targetRelative: `${runtimeRel}/btw/processed/${resolvedProcessedId}/merged-review.md`,
          blockingCount,
          actionItemsCount,
        };
      } else {
        mergedAuditReview = {
          enabled: false,
          ...(round !== null ? { round } : {}),
          ...(isPostLiveAudit ? { kind: 'audit_post_live' } : {}),
          sourceFile,
          processedId: null,
          targetRelative: null,
          blockingCount,
          actionItemsCount,
          reason: fixDone ? 'fix_already_done' : 'no_action_items',
        };
      }
    }
  }

  const clearedList = [...completedSteps];
  return {
    action,
    requestedChangeType,
    completedSteps: clearedList,
    clearCompletedSteps: clearedList,
    stepsToClear: clearedList,
    forceVerifyOnSelfReview,
    requireBtwRefine,
    needsBtwRefine: requireBtwRefine,
    requiresBtwRefine: requireBtwRefine,
    runBtwRefine: requireBtwRefine,
    clearInputGate,
    needsInputGate: clearInputGate,
    requiresInputGate: clearInputGate,
    livePlanChanged,
    casesChanged,
    inputsAdded,
    surfacesAdded,
    verifyCommandsChanged,
    mergedAuditReview,
    rollbackTargetInfo,
    rollbackAllowed: action === 'rollback_and_redo',
    degradedFromRollback,
    warning,
    restart,
    implementDone,
    liveVerifyDone,
  };
}

export function buildBtwRoutingPlan(...args) {
  let cwd = process.cwd();
  let state = null;
  let bundle = null;
  let ctx = {};
  if (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    const opts = args[0];
    cwd = path.resolve(opts.cwd || cwd);
    state = opts.state || null;
    bundle = opts.bundle || opts.merged || opts.change || null;
    ctx = opts;
  } else {
    cwd = path.resolve(args[0] || cwd);
    const looksLikeState = (v) =>
      Boolean(v && typeof v === 'object' && (Array.isArray(v.completedSteps) || v.checkpoints || v.status));
    if (looksLikeState(args[1])) {
      state = args[1];
      bundle = args[2] || null;
      ctx = args[3] || {};
    } else if (looksLikeState(args[2])) {
      bundle = args[1] || null;
      state = args[2];
      ctx = args[3] || {};
    } else {
      bundle = args[1] || null;
      ctx = args[2] || {};
      state = ctx.state || null;
    }
  }
  const { config } = resolveStateAndConfig(cwd, { state: state === null ? undefined : state, config: ctx.config });
  const planPath = getRuntimePath(cwd, 'plan.md');
  const oldPlanText = ctx.oldPlanText !== undefined ? ctx.oldPlanText : readTextIfExists(planPath) || '';
  const newPlanText =
    ctx.newPlanText !== undefined
      ? ctx.newPlanText
      : bundle?.planText !== undefined && bundle?.planText !== null
        ? bundle.planText
        : oldPlanText;
  return computeBtwRoutingPlan({
    cwd,
    state: state || { completedSteps: [], steps: {} },
    bundle,
    config: ctx.config || config,
    justFinishedStep: ctx.justFinishedStep || null,
    oldPlanText,
    newPlanText,
    oldCasesText: ctx.oldCasesText !== undefined ? ctx.oldCasesText : null,
    newCasesText: ctx.newCasesText !== undefined ? ctx.newCasesText : bundle?.casesText !== undefined ? bundle.casesText : null,
    processedId: ctx.processedId || ctx.primaryId || bundle?.primaryId || bundle?.id || null,
    wasCompleted: Boolean(ctx.wasCompleted),
  });
}
