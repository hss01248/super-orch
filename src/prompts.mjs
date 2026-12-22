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

## Live Verification Plan
<!-- Optional real-environment E2E acceptance. Replace the body below with \`none\` if this task needs no live verification.
     Drivers (4-layer priority): orca-browser | playwright (Web) -> orca-computer (desktop, Fallback: deskdive when get-app-state treeText is empty/flat with no internal controls) -> adb (Android emulator via adb devices + uiautomator dump + logcat + screencap) ; deskdive is the visual fallback.
     Gate: auto | gated (defaults to gated whenever drivers include deskdive; gated pauses for mouse takeover approval).
     Base Suite: optional repo-relative paths like \`docs/e2e/smoke.md\` reusing the same E2E-<n> + Steps + Assert format.
     Target & Preconditions machine-readable subfields (case-insensitive, -/_ compatible): app|target_app|process, adb_serial|serial, package|package_name, url|target_url.
     Test Cases format: each case starts with E2E-<n> (e.g. - **E2E-1**: ...), includes Steps/步骤 and Assert:/断言:/Expected:/期望: descriptions; Teardown restores test data.
     NEVER write plaintext passwords, Bearer tokens (sk-.../ghp_...), API keys, or private key blocks; reference env var names / Profile names only. -->
none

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

export const LIVE_VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['PASS', 'FAIL', 'ENV_BLOCKED'],
      description: 'PASS only when all required cases passed with no pending/failed/blocked cases.',
    },
    passed_count: { type: 'integer', minimum: 0 },
    failed_count: { type: 'integer', minimum: 0 },
    blocked_count: { type: 'integer', minimum: 0 },
    passed_cases: { type: 'array', items: { type: 'string' } },
    failed_cases: { type: 'array', items: { type: 'string' } },
    pending_cases: { type: 'array', items: { type: 'string' } },
    drivers_used: { type: 'array', items: { type: 'string' } },
    fallback_requested: { type: 'boolean' },
    blocked_reason: { type: ['string', 'null'] },
    human_action: { type: ['string', 'null'] },
    summary: { type: 'string' },
  },
  required: [
    'status',
    'passed_count',
    'failed_count',
    'blocked_count',
    'passed_cases',
    'failed_cases',
    'pending_cases',
    'drivers_used',
    'fallback_requested',
    'blocked_reason',
    'human_action',
    'summary',
  ],
  additionalProperties: false,
};

export const LIVE_TRIAGE_SCHEMA = {
  type: 'object',
  properties: {
    decision: {
      type: 'string',
      enum: ['PATCH_TEST_CASES', 'PATCH_CODE_GUIDANCE', 'ABORT_TO_HUMAN'],
      description:
        'PATCH_TEST_CASES revises only the test cases/premises in ## Live Verification Plan; PATCH_CODE_GUIDANCE keeps all current code and writes localized fix guidance to .ai/replan-handoff.md; ABORT_TO_HUMAN pauses for human decision when requirements/architecture would need a rewrite (never rollback/rewrite in Step 7).',
    },
    root_cause: {
      type: 'string',
      description: 'Concise diagnosis of why live verification or live fix hit a test-case/plan mismatch.',
    },
    scope_changed: {
      type: 'boolean',
      description: 'True only if local plan premises changed; large requirement/architecture changes must ABORT_TO_HUMAN.',
    },
    handoff_note: {
      type: 'string',
      description: 'Concrete localized guidance/instructions for DeepSeek or the human.',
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
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers`, `## Verify Commands` (include concrete local build/test commands in a fenced code block), `## Live Verification Plan` (write `none` when no live verification is needed; otherwise confirm real verification conditions, choose from the 4-layer drivers `orca-browser`/`playwright` -> `orca-computer` with optional `Fallback: deskdive` -> `adb`, optional `Base Suite` repo-relative regression files, machine-readable `Target & Preconditions` subfields `app`/`adb_serial`/`package`/`url`, test data scope + forbidden actions/redlines, concrete `E2E-<n>` cases with `Steps` and `Assert:`/`Expected:` assertions and `Teardown`, and NEVER put plaintext credentials/secrets in the plan), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'Do NOT modify business source code yet. After writing `.ai/plan.md`, tell me I can exit to hand off to Super-Orch.',
    ].join(' ');
    return taskHint ? `${base}\n\nInitial task: ${taskHint}` : base;
  },

  neoInitialPlan() {
    return [
      'Read `.ai/task.md` and inspect relevant files in this repository.',
      'Write a thorough, actionable implementation plan into `.ai/plan.md` using these exact sections:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers` (conditions where the coder must escalate back to Neo), `## Verify Commands` (put exact runnable local build/typecheck/test commands in a fenced code block), `## Live Verification Plan` (write `none` if unnecessary; otherwise include the 4-layer driver selection, optional `Base Suite` repo-relative regression file references, machine-readable `Target & Preconditions` subfields, test data scope/forbidden actions, concrete `E2E-<n>` cases with Steps + Assert/Expected assertions and Teardown, and never any plaintext secrets), `## Open Questions (Q&A)`, and `## Locked Plan`.',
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
      'When `## Live Verification Plan` is present and not `none`, cross-check it (including any `Base Suite` referenced files) against the real codebase too: routes, accessible labels/text, Android Activity/resource-id, startup/install commands, API/log assertions, whether critical regression scenarios are missing, and whether any real account/data could be polluted. Route every issue through the unified structured JSON `questions[]` as stable `Q<n>` items (with concrete evidence).',
      'Do NOT ask about or echo credentials—flag any suspected credential leakage in the plan as a blocking question without repeating the secret.',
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
      'Reconcile the plan with your answers: update `## Locked Plan` with the concrete, unambiguous step-by-step implementation checklist (no TODO/TBD placeholders), remove contradictions in `## Approach` / `## Scope & Files` / `## Replan Triggers`, ensure `## Verify Commands` has accurate local verification commands (or explicit `none`), and revise/lock `## Live Verification Plan` (including any `Base Suite` references and `E2E-<n>` cases) so it matches the actual codebase and test preconditions.',
      'If any blocking ambiguity remains, keep it `[OPEN]` and set `locked: false` with an accurate `open_count`. Only set `locked: true` when `open_count` is 0, no `[OPEN]` items remain, `## Locked Plan` is concrete, `## Verify Commands` is ready, and `## Live Verification Plan` is ready (or explicitly `none`).',
      'If an unresolved blocking question requires an explicit human product/business/credential/test-account/environment/redline decision (cannot be resolved from the codebase), keep it `[OPEN]`, set `locked: false`, and set `needs_human: true`. Otherwise set `needs_human: false`.',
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
      'Read `.ai/plan.md`, `.ai/summary.md`, `.ai/final-stat.txt`, and any existing `.ai/self-review.md` / `.ai/fix-*-response.md` / `.ai/review-*.md` / `.ai/replan-handoff.md` / `.ai/e2e-report.md` / `.ai/live-fix-response.md` / `.ai/review-post-live.md` / `.ai/fix-post-live-response.md`.',
      'Distill ONLY final outcomes and decisions—omit intermediate Q&A chatter and already-resolved draft noise (if `## Replan Log` exists, summarize key pivots under `## 2. 关键设计决策`).',
      'If `.ai/summary.md` reports a `Review Unresolved Warning` (final audit still `RE_REVIEW` after final fixes, not re-audited), explicitly call it out under `## 5. 已知限制与后续待办`.',
      'Under `## 4. 验证与审计结论`, summarize the sanitized Stage 7 Live Verification outcome (drivers used, pass rate/case counts, live_fix rounds/triage decisions, post-live incremental audit and fix_post_live conclusion, including skipped when not applicable) alongside static verification and audit results. NEVER include credentials, private data, raw screenshots, or secret values—only sanitized conclusions and artifact paths.',
      'Use these exact 5 headings:',
      '`## 1. 背景与目标`, `## 2. 关键设计决策`, `## 3. 代码改动清单`, `## 4. 验证与审计结论`, `## 5. 已知限制与后续待办`.',
      'STRICTLY READ-ONLY for business source code and protected `.ai` inputs—only write `.ai/report.md`.',
    ].join(' ');
  },

  coderLiveVerify({
    attempt = 1,
    phase = 'verify',
    passedCases = [],
    pendingCases = [],
    previouslyFailedCases = [],
    skipPassedCases = [],
    fallbackToDeskdive = false,
  } = {}) {
    const pendingNote =
      Array.isArray(pendingCases) && pendingCases.length > 0
        ? `pendingCases: ${pendingCases.join(', ')}.`
        : '';
    const resumeInstruction =
      Array.isArray(skipPassedCases) && skipPassedCases.length > 0
        ? `Previous run was paused by ENV_BLOCKED after passing these cases (passedCases: ${skipPassedCases.join(', ')}). Keep them in passed_cases without redoing them; prioritize continuing from pending/blocked cases: ${pendingCases.join(', ') || '(all remaining cases)'}. ${pendingNote}`
        : Array.isArray(previouslyFailedCases) && previouslyFailedCases.length > 0
          ? `Code was changed after previous FAIL. You MUST re-test these previously failed cases: ${previouslyFailedCases.join(', ')}, plus regression coverage of related core cases. Do not skip them.${pendingNote ? ` ${pendingNote}` : ''} (previouslyFailedCases)`
          : pendingNote || 'Run the full ## Live Verification Plan case set.';
    return [
      `Execute Stage 7 real-environment Live Verify (attempt ${attempt}${phase === 'final_verify' ? ', final confirmation after post-live fixes' : ''}).`,
      'Read `.ai/plan.md` (especially `## Live Verification Plan`, `## Target & Preconditions`, `## Test Data Scope & Forbidden Actions`, `## Test Cases` and `## Base Suite` referenced files) and inspect repo source/logs as needed.',
      '4-layer driver priority and degradation rules:',
      '1) Web first: use `orca browser` or Playwright for Web UI/API flows.',
      '2) Desktop default: use `orca computer`; always call `orca computer get-app-state` first and inspect `treeText`.',
      '3) If `treeText` is empty or only a single outer frame with no internal controls readable: DO NOT blind-click. If plan allows `Fallback: deskdive` and you are not yet in DeskDive mode, return `ENV_BLOCKED` with `fallback_requested: true` (no human_action needed) so the harness can switch to gated DeskDive with desktop.lock; if already in DeskDive mode, call OpenCode\'s `deskdive` MCP for pure visual assertions and coordinate clicks; if `Fallback: none`, return `ENV_BLOCKED` with a concrete human_action.',
      `Current harness mode: ${fallbackToDeskdive ? 'DeskDive fallback mode is approved/active — use deskdive MCP visual assertions + coordinate clicks.' : 'normal mode — respect the Fallback field above.'}`,
      '4) Android: operate the local emulator through `adb` (check `adb devices`; use `uiautomator dump`, `logcat`, and `screencap` only when needed).',
      '5) On QR-code login, captcha/verification code, 2FA, or DeskDive Local Confirm Gate: immediately stop operating and screenshot evidence under `.ai/e2e-artifacts/`, write the exact concrete `human_action` at the top of `.ai/e2e-report.md`, and return `status: ENV_BLOCKED` with `blocked_reason`, `human_action`, `passed_cases`, `pending_cases`. NEVER try to bypass verification or read `.env`/secrets.',
      'Guardrails: this stage is STRICTLY READ-ONLY for business source code and protected `.ai` files (`plan.md`, `review-*.md`, etc.). Do not modify source or weaken checks/tests. Only write `.ai/e2e-report.md` and evidence under `.ai/e2e-artifacts/`.',
      `Case resumption strategy: ${resumeInstruction}`,
      'Report contract (fail-closed): write `.ai/e2e-report.md` (when ENV_BLOCKED, put the concrete `human_action` at the top), and at BOTH the END of `.ai/e2e-report.md` AND the very end of your final reply output EXACTLY the same fenced JSON block:',
      '```json LIVE_VERIFY_SCHEMA',
      '{"status":"PASS|FAIL|ENV_BLOCKED","passed_count":0,"failed_count":0,"blocked_count":0,"passed_cases":[],"failed_cases":[],"pending_cases":[],"drivers_used":[],"fallback_requested":false,"blocked_reason":null,"human_action":null,"summary":""}',
      '```',
      'Semantics: PASS only when all required cases passed with no pending/failed/blocked cases and effective passed count > 0; FAIL when any failed case/count exists; ENV_BLOCKED with non-empty human_action for human blocking (or fallback_requested=true only when requesting DeskDive fallback). Never include secrets/private data in the report or JSON. Do not output `NEED_REPLAN` for live verify; just report status.',
    ].join(' ');
  },

  coderLiveFix({ attempt = 1, maxRounds = 3, guidance = false, fixRound = attempt } = {}) {
    return [
      guidance
        ? `Apply a localized code fix in a FRESH session following Neo's lightweight live-triage guidance (fix round ${fixRound}/${maxRounds}).`
        : `Fix real product code defects found by Stage 7 Live Verify (live_fix round ${fixRound}/${maxRounds}).`,
      'Read `.ai/plan.md` (especially `## Locked Plan` and `## Live Verification Plan`), `.ai/e2e-report.md`, and `.ai/live-fix-response.md` if present.',
      ...(guidance ? ['Also read `.ai/replan-handoff.md` and follow its localized guidance precisely; keep existing architecture and all non-conflicting code.'] : []),
      'Fix the actual implementation bugs so the failing E2E cases pass while keeping existing behavior and tests intact. Do NOT weaken tests, modify `.ai/plan.md`, `.ai/e2e-report.md`, or review files; keep changes surgical.',
      'Write `.ai/live-fix-response.md` summarizing root cause, files changed, failing case IDs addressed, and verification notes.',
      'If you confirm this is NOT an implementation bug but a wrong test case or invalid local plan premise/precondition, DO NOT hack around it: write exact facts to `.ai/blocker.md` and put `NEED_REPLAN` on its own standalone line in your reply so Neo can perform lightweight live_triage. When fixed normally, do NOT create `.ai/blocker.md` and do NOT mention the token `NEED_REPLAN`.',
      'The harness will run the static Verify Commands after your changes; ensure they pass.',
    ].join(' ');
  },

  neoLiveTriage({ triggerReason = 'blocker_during_live_fix' } = {}) {
    return [
      `Perform lightweight live_triage after live_fix escalation (${triggerReason}). This is NOT a full rollback/replan.`,
      'Read `.ai/plan.md` (especially `## Live Verification Plan`, `## Locked Plan`, `## Replan Log`), `.ai/e2e-report.md`, `.ai/blocker.md` (if present), `.ai/live-fix-response.md` (if present), and `.ai/replan-handoff.md` (if present); inspect repo source as needed.',
      'Choose exactly one decision:',
      '- `PATCH_TEST_CASES`: the implementation is fine but test cases/local premises in `## Live Verification Plan` are wrong. Edit ONLY `## Live Verification Plan` and append a short entry under `## Replan Log` in `.ai/plan.md`; do NOT modify business source code, `.ai/e2e-report.md`, or other plan sections; the harness enforces this with a deterministic guard.',
      '- `PATCH_CODE_GUIDANCE`: keep all existing code and write localized revision guidance to `.ai/replan-handoff.md` (optionally make tiny adjustments to `## Locked Plan` and append `## Replan Log`); do NOT modify business source code.',
      '- `ABORT_TO_HUMAN`: requirements or architecture would need a large rewrite / human decision. NEVER rollback or rewrite code in Step 7; preserve `.ai/blocker.md` and `.ai/replan-handoff.md` and return ABORT_TO_HUMAN.',
      'Do NOT edit business source code—only update `.ai/plan.md` and/or `.ai/replan-handoff.md` as allowed above.',
      'Finish with a structured JSON decision matching the schema: `{decision, root_cause, scope_changed, handoff_note}`.',
    ].join(' ');
  },

  neoAuditPostLive({ preLiveCp = '', cp5 = '', diffPath = '.ai/review-post-live.diff' } = {}) {
    return [
      'Perform one incremental post-live Neo audit after `live_fix` modified business code and Live Verify passed.',
      `Read \`.ai/plan.md\`, \`${diffPath}\`, \`.ai/e2e-report.md\`, \`.ai/live-fix-response.md\` (if present), and prior \`.ai/review-*.md\` / \`.ai/fix-*-response.md\` (if present). Diff range: ${String(preLiveCp || '(base)').slice(0, 12)}..${String(cp5 || 'working-tree').slice(0, 12)}.`,
      'Verify the live_fix changes are correct, minimal, consistent with `## Locked Plan`/`## Live Verification Plan`, and do not bypass prior audit fixes or introduce regressions. Inspect the diff header; if full diff or truncated, inspect remaining files via git diff / direct reads.',
      'Write your findings to `.ai/review-post-live.md` with sections `## Blocking Issues`, `## Recommended Improvements`, and `## Verdict`. Every finding MUST have a stable ID (`B1`, `R1`...), `[blocking]` or `[recommended]`, a `path:line` location, observed vs expected impact, and a concrete fix.',
      'JSON verdict counts MUST match `.ai/review-post-live.md`: `blocking_count` = number of `[blocking]` entries; `action_items_count` = total Blocking Issues + Recommended Improvements entries; `key_issues` = concise ID + path:line bullets; `summary` = 1-2 sentences. `verdict` = `APPROVE` only when blocking_count is 0 and no actionable item remains; otherwise `RE_REVIEW`.',
      'Set `needs_human: true` only when a blocking item requires an explicit human decision that cannot be resolved from repo evidence; otherwise false.',
      'Do NOT edit business source code or protected `.ai` inputs—only write `.ai/review-post-live.md`.',
      'Finish with a JSON object matching AUDIT_VERDICT_SCHEMA: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixPostLive() {
    return [
      'Fix the remaining post-live audit findings in `.ai/review-post-live.md`.',
      'Read `.ai/review-post-live.md`, `.ai/review-post-live.diff` (and `.ai/plan.md` / `.ai/e2e-report.md` if needed).',
      'Apply minimal surgical fixes for all `[blocking]` issues first, then worthwhile `[recommended]` items. Keep changes consistent with existing style and do not weaken verification.',
      'Do NOT edit `.ai/review-post-live.md`, `.ai/review-post-live.diff`, `.ai/plan.md`, or `.ai/e2e-report.md`; they are protected harness inputs.',
      'Write `.ai/fix-post-live-response.md` listing every item by stable ID as `- [fixed|not_fixed|conflict] <ID> — <files changed / reason>`.',
      'If a requested fix fundamentally conflicts with `.ai/plan.md` or codebase constraints, write the conflict to `.ai/blocker.md` and put `NEED_REPLAN` on its own line; otherwise do NOT mention `NEED_REPLAN`.',
      'The harness will run the static Verify Commands and then re-run Live Verify for final confirmation.',
    ].join(' ');
  },
};
