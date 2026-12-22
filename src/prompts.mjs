export const PLAN_TEMPLATE = `# Super-Orch Task Plan

## Goal
<!-- Describe the feature, deep bug, or performance optimization goal -->

## Scope & Files
<!-- Target files, modules, and explicit non-goals -->

## Approach
<!-- Architecture, data flow, edge cases, and risk mitigations -->

## Replan Triggers
<!-- Conditions under which DeepSeek MUST stop and escalate to Neo instead of hacking around (e.g., unexpected API signature, scope expansion beyond listed files, blocking dependency conflict) -->

## Verify Commands
\`\`\`sh
# Replace with exact build/typecheck/test commands for this task (or leave "none")
\`\`\`

## Open Questions (Q&A)
<!-- DeepSeek appends concrete engineering questions here; Neo marks each [RESOLVED] -->

## Locked Plan
<!-- Neo writes the final actionable step-by-step checklist here once aligned -->

## Replan Log
<!-- Populated automatically if Neo revises the plan after an implementation blocker -->
`;

export const REFINE_ASK_SCHEMA = {
  type: 'object',
  properties: {
    no_questions: {
      type: 'boolean',
      description: 'True only when no open questions or blocking refinements remain in this round.',
    },
    question_count: {
      type: 'integer',
      minimum: 0,
      description: 'Number of open questions written/left open in this refine round.',
    },
    blocking_count: {
      type: 'integer',
      minimum: 0,
      description: 'Number of blocking questions among question_count.',
    },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable question id, e.g. Q1.' },
          title: { type: 'string', description: 'Concrete engineering question or refinement.' },
          blocking: { type: 'boolean' },
          evidence: { type: 'string', description: 'Repository evidence as path:line references.' },
          proposed_default: { type: 'string', description: 'Recommended default answer if no objection.' },
        },
        required: ['id', 'title', 'blocking', 'evidence', 'proposed_default'],
        additionalProperties: false,
      },
    },
  },
  required: ['no_questions', 'question_count', 'blocking_count', 'questions'],
  additionalProperties: false,
};

export const REFINE_ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    locked: {
      type: 'boolean',
      description: 'True when all blocking ambiguities are resolved and Locked Plan is ready for implementation.',
    },
    open_count: {
      type: 'integer',
      minimum: 0,
      description: 'Number of remaining unresolved questions.',
    },
    needs_human: {
      type: 'boolean',
      description:
        'True only when an unresolved blocking item requires an explicit human product/business/credential decision before implementation can safely start.',
    },
    summary: {
      type: 'string',
      description: 'Concise summary of decisions made in this round.',
    },
  },
  required: ['locked', 'open_count', 'needs_human', 'summary'],
  additionalProperties: false,
};

export const AUDIT_VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['APPROVE', 'RE_REVIEW'],
      description:
        'APPROVE if no blocking or actionable code issue remains (minor cosmetic notes may still be listed); RE_REVIEW if blocking or actionable fixes are required. In Audit 2 (final incremental review), RE_REVIEW means remaining issues still need the final fix pass.',
    },
    blocking_count: {
      type: 'integer',
      minimum: 0,
      description: 'Count of blocking correctness, security, or regression issues (must match Blocking Issues / Remaining Issues entries).',
    },
    action_items_count: {
      type: 'integer',
      minimum: 0,
      description: 'Total count of concrete code fixes requested in the review file (blocking + non-blocking; must match the review file entries).',
    },
    needs_human: {
      type: 'boolean',
      description:
        'True only when a blocking decision requires explicit human product/business/credential input before safe fixes can proceed; the pipeline pauses until the human resolves it and runs super-orch --resume.',
    },
    summary: {
      type: 'string',
      description: 'Short 1-2 sentence audit summary.',
    },
    key_issues: {
      type: 'array',
      items: { type: 'string' },
      description: 'Up to 6 concise path:line-tagged bullet points of the top findings.',
    },
  },
  required: ['verdict', 'blocking_count', 'action_items_count', 'needs_human', 'summary', 'key_issues'],
  additionalProperties: false,
};

export const REPLAN_DECISION_SCHEMA = {
  type: 'object',
  properties: {
    decision: {
      type: 'string',
      enum: ['PATCH_PLAN', 'ROLLBACK_AND_REPLAN', 'ABORT_TO_HUMAN'],
      description:
        'PATCH_PLAN to revise .ai/plan.md while keeping current code changes; ROLLBACK_AND_REPLAN to discard broken stage changes and restart from the revised plan; ABORT_TO_HUMAN if blocked by environment/credentials/product decision.',
    },
    root_cause: {
      type: 'string',
      description: 'Concise diagnosis of why execution or verification failed.',
    },
    scope_changed: {
      type: 'boolean',
      description: 'True if Scope & Files or architecture had to be revised.',
    },
    handoff_note: {
      type: 'string',
      description: 'Concrete guidance for the fresh DeepSeek session (or for the human if ABORT_TO_HUMAN).',
    },
  },
  required: ['decision', 'root_cause', 'scope_changed', 'handoff_note'],
  additionalProperties: false,
};

export const PROMPTS = {
  interactiveGrill(taskHint = '') {
    const base = [
      'Use the grilling / grill-me workflow to interview me relentlessly about this task until all requirements, edge cases, and architecture decisions are resolved.',
      'Whenever an interactive question tool (`question`, `ask_question`, `AskUserQuestion`, or `ask_user_question`) is available in your session, you MUST use it to present each round as interactive multiple-choice cards (recommended option first with `(Recommended)`) rather than plain-text lists.',
      'Once I confirm everything is aligned, write the final structured plan to `.ai/plan.md` with exact headings:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers`, `## Verify Commands` (include concrete local build/test commands in a fenced code block), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'Do NOT modify business source code yet. After writing `.ai/plan.md`, tell me I can exit to hand off to Super-Orch.',
    ].join(' ');
    return taskHint ? `${base}\n\nInitial task: ${taskHint}` : base;
  },

  neoInitialPlan() {
    return [
      'Read `.ai/task.md` and inspect relevant files in this repository.',
      'Write a thorough, actionable implementation plan into `.ai/plan.md` using these exact sections:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers` (conditions where the coder must escalate back to Neo), `## Verify Commands` (put exact runnable local build/typecheck/test commands in a fenced code block), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'Do NOT edit any business source code—only create/update `.ai/plan.md`.',
    ].join(' ');
  },

  coderRefine(
    round,
    maxRounds,
    { mode = 'from-plan', preflightNotes = [], hasPlanDiff = false, resumedSession = false } = {},
  ) {
    const isFollowUp = round > 1;
    const isFromPlan = mode === 'from-plan';
    const focusClause = isFollowUp
      ? hasPlanDiff
        ? 'This is a follow-up round: read `.ai/refine-plan.diff` and the updated `.ai/plan.md`. Focus ONLY on remaining `[OPEN]` items and concrete risks introduced by the latest `[RESOLVED]` answers. Do NOT reopen `[RESOLVED]`/`[AUTO-DEFAULT]` items unless new code evidence contradicts them, and do not expand scope.'
        : 'This is a follow-up round: focus only on unresolved `[OPEN]` questions and concrete risks introduced by the latest `[RESOLVED]` answers. Do NOT reopen `[RESOLVED]`/`[AUTO-DEFAULT]` items unless you found new code evidence, and do not expand scope.'
      : isFromPlan
        ? 'This plan was already aligned interactively with the user. Focus on executability verification against the actual codebase: referenced file paths, real function/API signatures, hidden callers, edge cases, missing verification steps, and concrete mismatches. Do NOT re-litigate settled architecture or scope unless real code evidence contradicts it.'
        : 'Critically review the plan against the actual codebase: interface signatures, edge cases, error handling, concurrency/performance bottlenecks, hidden dependencies, and missing implementation details.';
    const preflightClause =
      Array.isArray(preflightNotes) && preflightNotes.length > 0
        ? `Local pre-flight checks flagged: ${preflightNotes.join('; ')}. Verify these against the repository and report concrete blocking issues if needed.`
        : '';
    return [
      `Refine Round ${round}/${maxRounds}${resumedSession ? ' (continuing previous refine session)' : ''}.`,
      'Read `.ai/plan.md` and inspect the relevant source files in the repository BEFORE asking anything; cite concrete repository evidence.',
      focusClause,
      preflightClause,
      'Ask only concrete engineering questions that would change architecture, API/contract, scope, or verification—never ask details that can be answered by reading the repository. At most 5 blocking questions; keep non-blocking refinements minimal.',
      'This turn is STRICTLY READ-ONLY: do NOT edit `.ai/plan.md` or any repository file. The harness will deterministically append your structured questions to `## Open Questions (Q&A)`.',
      'Set `blocking: false` for minor refinements that have a safe `proposed_default` (non-blocking-only rounds can auto-default and lock early without invoking Neo). Set `blocking: true` only for ambiguities that could break correctness, contract, or scope.',
      'If no open questions or blocking refinements remain, return `no_questions: true`, zero counts, and an empty `questions` array.',
      'Finish your reply with a fenced ```json block matching this exact schema:',
      '{"no_questions": boolean, "question_count": number, "blocking_count": number, "questions": [{"id": "Q1", "title": "...", "blocking": true, "evidence": "path:line", "proposed_default": "..."}]}',
      '`question_count` and `blocking_count` describe the questions returned in this round; use an empty array and zero counts when `no_questions` is true.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  neoRefineAnswer(round, maxRounds) {
    const isFinal = round >= maxRounds;
    return [
      `Plan Alignment Round ${round}/${maxRounds}.`,
      'Read `.ai/plan.md` (especially `## Open Questions (Q&A)`) and inspect ONLY repository files referenced as evidence there; avoid rescanning unrelated files.',
      'Answer every open question inline in `## Open Questions (Q&A)` by its stable ID (e.g. `Q1: [RESOLVED] ...`). Preserve existing `[RESOLVED]` and `[AUTO-DEFAULT]` items and mark newly answered items `[RESOLVED]`.',
      'Reconcile the plan with your answers: update `## Locked Plan` with the concrete, unambiguous step-by-step implementation checklist (no TODO/TBD placeholders), remove contradictions in `## Approach` / `## Scope & Files` / `## Replan Triggers`, and ensure `## Verify Commands` has accurate local verification commands (or explicit `none`).',
      'If any blocking ambiguity remains, keep it `[OPEN]` and set `locked: false` with an accurate `open_count`. Only set `locked: true` when `open_count` is 0, no `[OPEN]` items remain, `## Locked Plan` is concrete, and `## Verify Commands` is ready.',
      'If an unresolved blocking question requires an explicit human product/business/credential decision (cannot be resolved from the codebase), keep it `[OPEN]`, set `locked: false`, and set `needs_human: true`. Otherwise set `needs_human: false`.',
      isFinal
        ? 'This is the final alignment round—resolve all remaining ambiguities you can from the repository, set `locked: true` only when completely ready, or set `needs_human: true` if human input is required.'
        : 'Set `locked: true` if no blocking ambiguities remain and implementation can start immediately.',
      'Do NOT modify business source code—only update `.ai/plan.md`.',
    ].join(' ');
  },

  coderImplement() {
    return [
      'Read `.ai/plan.md` and strictly implement every item in `## Locked Plan`.',
      'Follow existing repository conventions and formatting. Do not touch unrelated files or leave placeholder TODOs.',
      'If you hit any condition in `## Replan Triggers` or discover a fundamental mismatch between the plan and actual codebase (missing API, incompatible constraint, required scope expansion), DO NOT hack around it or weaken tests—write the exact blocker facts to `.ai/blocker.md` and put `NEED_REPLAN` on its own standalone line so Neo can revise the plan. When completing normally, do NOT create `.ai/blocker.md` and do NOT mention the token `NEED_REPLAN` in your summary.',
      'Run relevant local checks if helpful and ensure your changes compile cleanly.',
    ].join(' ');
  },

  coderFixVerify(attempt, maxRetries, stageLabel) {
    return [
      `Verification failed after ${stageLabel} (auto-fix attempt ${attempt}/${maxRetries}).`,
      'Read `.ai/verify-error.log` and `.ai/plan.md`, diagnose the root cause, and fix the code so verification passes.',
      'Do not weaken tests or bypass checks unless the plan explicitly says to.',
      'If the failure proves an assumption in `.ai/plan.md` is invalid, write the concrete root cause to `.ai/blocker.md` and put `NEED_REPLAN` on its own line instead of hacking around it. When fixed normally, do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  neoReplan({ stageLabel, triggerReason, canRollback }) {
    const extraReviewInputs = (() => {
      const m = String(stageLabel || '').match(/^fix_(\d+)$/);
      if (m) {
        const round = Number(m[1]);
        const inputs = [`.ai/review-${round}.md`, `.ai/fix-${round}-response.md (if present)`];
        if (round > 1) inputs.push(`.ai/review-${round - 1}.md`);
        return `Also read ${inputs.join(', ')} to see the exact review finding(s) that triggered this blocker.`;
      }
      if (stageLabel === 'self_review') {
        return 'Also read `.ai/self.diff` and `.ai/self-review.md` (if present).';
      }
      return '';
    })();
    return [
      `Execution hit a blocker during stage \`${stageLabel}\` (${triggerReason}).`,
      'Read `.ai/plan.md`, `.ai/replan-context.diff`, and if present `.ai/verify-error.log` and `.ai/blocker.md` (inspect repo source files as needed).',
      extraReviewInputs,
      'Diagnose whether the failure is a plan/assumption flaw, a wrong coding path, or an external/human blocker.',
      'Choose `PATCH_PLAN` (keep current code and revise `.ai/plan.md`), `ROLLBACK_AND_REPLAN` (' +
        (canRollback
          ? 'discard current stage edits cleanly via git rollback and restart with a revised `.ai/plan.md`'
          : 'workspace rollback unavailable; prefer PATCH_PLAN unless human intervention is required') +
        '), or `ABORT_TO_HUMAN` (missing credentials, broken external environment, or product decision needed).',
      'For `PATCH_PLAN` or `ROLLBACK_AND_REPLAN`, update `.ai/plan.md` (`## Locked Plan`, and if needed `## Scope & Files` / `## Verify Commands`) and append a short entry under `## Replan Log`.',
      'Do NOT edit business source code—only update `.ai/plan.md` and return the JSON decision.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  coderResumeAfterReplan({ stageLabel, decision }) {
    const stageContract = (() => {
      const m = String(stageLabel || '').match(/^fix_(\d+)$/);
      if (m) {
        const round = Number(m[1]);
        return `Also read \`.ai/review-${round}.md\`, keep fixing any non-conflicting review items under the revised plan, do NOT edit protected \`.ai/review-*.md\` or \`.ai/plan.md\`, and rewrite \`.ai/fix-${round}-response.md\` listing every item as \`- [fixed|not_fixed|conflict] <ID> — <files changed / reason>\`.`;
      }
      if (stageLabel === 'self_review') {
        return 'Also read `.ai/self.diff`, do NOT edit protected `.ai/plan.md`, `.ai/review-*.md`, or `.ai/self.diff`, and rewrite `.ai/self-review.md` (`## Findings`, `## Fixes Applied`, `## Not Changed (Rationale)`).';
      }
      return '';
    })();
    return [
      `Neo has revised the plan after a blocker in stage \`${stageLabel}\` (decision: ${decision}).`,
      'You are starting a FRESH coding session.',
      'Read `.ai/plan.md` (updated `## Locked Plan` and `## Replan Log`) and `.ai/replan-handoff.md`.',
      stageContract,
      'Implement the revised plan cleanly so all verification commands pass.',
      'If another fundamental blocker arises, write it to `.ai/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  coderContinueAfterInterrupt({ stageLabel, reason, freshSession }) {
    if (freshSession) {
      return [
        `The previous coding session stalled during \`${stageLabel}\` (${reason}) and was replaced by a FRESH session.`,
        'Read `.ai/plan.md` and inspect current workspace changes (`git status` / `git diff`) to see what has already been implemented.',
        'Keep valid existing edits—do NOT redo completed work—and finish the remaining items cleanly.',
      ].join(' ');
    }
    return [
      `The previous turn was interrupted during \`${stageLabel}\` (${reason}) before finishing.`,
      'Inspect current workspace progress (`git status`), do NOT redo already completed edits, and finish the remaining items cleanly.',
    ].join(' ');
  },

  coderSelfReviewFresh() {
    return [
      'You are starting a FRESH independent code self-review session.',
      'Read `.ai/plan.md` (especially `## Locked Plan` and `## Verify Commands`) and `.ai/self.diff`.',
      'Critically inspect the diff for bugs, missed plan requirements, edge cases, resource leaks, type errors, or formatting regressions.',
      'Directly fix any real defects you find in the codebase. Do not make cosmetic churn if code is already correct.',
      'Write a concise `.ai/self-review.md` with sections `## Findings` (each with `path:line` and severity), `## Fixes Applied` (what changed and why), and `## Not Changed (Rationale)` (suspicious findings intentionally left as-is).',
      'Do NOT edit `.ai/plan.md`, `.ai/review-*.md`, or `.ai/self.diff`—they are protected harness inputs.',
    ].join(' ');
  },

  neoAudit1() {
    return [
      'Perform Audit 1 (deep engineering review) of the implementation.',
      'Read `.ai/plan.md`, `.ai/review-1.diff`, and `.ai/self-review.md` if present (especially `## Not Changed (Rationale)` for deferred risks; inspect surrounding repo files if needed for context).',
      'Review the `# Diff Context` header carefully for pre-audit facts (Verify status, Scope Drift, Dirty Start warnings, added-line hygiene hints). If the diff contains a `[TRUNCATED]` marker or file-level truncation notice, use the preserved stat plus `git diff` / direct file reads to inspect omitted changes before deciding.',
      'Check correctness against `## Locked Plan`, logic bugs, concurrency/lifecycle/memory issues, security, edge cases, and meaningful optimizations.',
      'Write your structured findings to `.ai/review-1.md` grouped into `## Blocking Issues`, `## Recommended Improvements`, and `## Verdict`. Every finding MUST have a stable ID (`B1`, `B2`... for blocking; `R1`, `R2`... for recommended), a severity tag `[blocking]` or `[recommended]`, a `path:line` location, observed vs expected behavior/impact, and a concrete suggested fix.',
      'JSON verdict counts MUST match `.ai/review-1.md`: `blocking_count` = number of Blocking Issues entries; `action_items_count` = total entries in Blocking Issues + Recommended Improvements (0 when none); `key_issues` = up to 6 concise ID + `path:line`-tagged bullets; `summary` = 1-2 sentences. `verdict` = `APPROVE` ONLY when `blocking_count` is 0 and no further Neo review is needed; otherwise `RE_REVIEW`.',
      'Set `needs_human: true` ONLY when a blocking item requires an explicit human product/business/credential decision that cannot be resolved from the repository (explain it in `.ai/review-1.md`); otherwise set `needs_human: false`.',
      'Do NOT edit business source code—only write `.ai/review-1.md`.',
      'Finish with a JSON object matching the schema: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixAudit1() {
    return [
      'Read `.ai/review-1.md`, `.ai/plan.md`, and `.ai/review-1.diff` (inspect repo source files as needed).',
      'Fix all Blocking Issues (`B*`) and worthwhile Recommended Improvements (`R*`) listed in `.ai/review-1.md`.',
      'Keep changes minimal, clean, and consistent with existing code style.',
      'Do NOT edit `.ai/review-1.md`, `.ai/review-1.diff`, or `.ai/plan.md`; they are protected harness inputs.',
      'Write `.ai/fix-1-response.md` listing every review item by its stable ID as `- [fixed|not_fixed|conflict] B1 — <files changed / reason>` so Audit 2 can verify your work.',
      'If any requested fix conflicts fundamentally with `.ai/plan.md` or codebase constraints, write the conflict to `.ai/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  neoAudit2({
    round = 2,
    prevReviewFile = `.ai/review-${round - 1}.md`,
    prevResponseFile = `.ai/fix-${round - 1}-response.md`,
    isFinalRound = true,
  } = {}) {
    const label = isFinalRound ? `Audit ${round} (incremental final review)` : `Audit ${round} (incremental review)`;
    return [
      `Perform ${label}.`,
      `Read \`${prevReviewFile}\`, \`.ai/review-${round}.diff\`, \`${prevResponseFile}\` (if present), and \`.ai/plan.md\`. Also read \`## Replan Log\` and \`.ai/replan-handoff.md\` (if present): if the plan changed after a replan, verify the diff still covers the revised \`## Locked Plan\`.`,
      'The diff file header states the actual range, pre-audit notes, and any missing response IDs. If it says the diff is a full diff (not incremental) or contains a `[TRUNCATED]` marker, inspect omitted/all changed files directly via `git diff` / file reads before deciding.',
      `Verify that every blocking issue ID from Audit ${round - 1} (and every \`[fixed]\` claim in \`${prevResponseFile}\`) is properly fixed without introducing regressions.`,
      `Write your findings to \`.ai/review-${round}.md\` with sections \`## Verification of Audit ${round - 1} Fixes\`, \`## Remaining Issues\`, and \`## Verdict\`. Every remaining issue MUST have a stable ID (\`B${round}-1\`, \`R${round}-1\`...), \`[blocking]\` or \`[recommended]\`, a \`path:line\` location, observed vs expected behavior/impact, and a concrete fix.`,
      `JSON verdict counts MUST match \`.ai/review-${round}.md\`: \`blocking_count\` = remaining \`[blocking]\` entries in \`## Remaining Issues\`; \`action_items_count\` = total remaining entries in \`## Remaining Issues\` (0 if none); \`key_issues\` = up to 6 concise ID + \`path:line\`-tagged bullets; \`summary\` = 1-2 sentences. Use \`APPROVE\` ONLY when \`blocking_count\` is 0 and no actionable issue remains; otherwise \`RE_REVIEW\`.`,
      'Set `needs_human: true` ONLY when a remaining issue requires an explicit human product/business/credential decision that cannot be resolved from repository evidence; otherwise set `needs_human: false`.',
      `Do NOT edit business source code—only write \`.ai/review-${round}.md\`.`,
      'Finish with a JSON object matching the schema: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixAudit2({ round = 2 } = {}) {
    const prevReviews = Array.from({ length: round }, (_, idx) => `.ai/review-${idx + 1}.md`).join(', ');
    return [
      `Read \`.ai/review-${round}.md\`${round > 1 ? `, \`.ai/review-${round - 1}.md\`` : ''}, and \`.ai/plan.md\`.`,
      'Apply only the remaining fixes requested there, prioritizing `[blocking]` items.',
      'Keep changes surgical and ensure everything builds and passes verification.',
      `Do NOT edit ${prevReviews}, \`.ai/review-${round}.diff\`, or \`.ai/plan.md\`; they are protected harness inputs.`,
      `Write \`.ai/fix-${round}-response.md\` listing each requested item by its stable ID as \`- [fixed|not_fixed|conflict] <ID> — <files changed / reason>\`.`,
      'If any requested fix conflicts fundamentally with `.ai/plan.md` or codebase constraints, write the conflict to `.ai/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  coderGenerateReport() {
    return [
      'Write a clean, human-readable development report in Simplified Chinese to `.ai/report.md`.',
      'Read `.ai/plan.md`, `.ai/summary.md`, `.ai/final-stat.txt`, and any existing `.ai/self-review.md` / `.ai/fix-*-response.md` / `.ai/review-*.md` / `.ai/replan-handoff.md`.',
      'Distill ONLY final outcomes and decisions—omit intermediate Q&A chatter and already-resolved draft noise (if `## Replan Log` exists, summarize key pivots under `## 2. 关键设计决策`).',
      'If `.ai/summary.md` reports a `Review Unresolved Warning` (final audit still `RE_REVIEW` after final fixes, not re-audited), explicitly call it out under `## 5. 已知限制与后续待办`.',
      'Use these exact 5 headings:',
      '`## 1. 背景与目标`, `## 2. 关键设计决策`, `## 3. 代码改动清单`, `## 4. 验证与审计结论`, `## 5. 已知限制与后续待办`.',
      'STRICTLY READ-ONLY for business source code and protected `.ai` inputs—only write `.ai/report.md`.',
    ].join(' ');
  },
};
