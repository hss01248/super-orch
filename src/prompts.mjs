export { PRD_TEMPLATE } from './prd.mjs';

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
     Test Cases File: repo-relative path to the independent live cases file (default \`.ai/live-verify-cases.md\`; must not override an explicit \`liveCasesFile\` with a conflicting path).
     Example fields: \`- **Test Cases File**: .ai/live-verify-cases.md\`, \`- **Drivers**: orca-browser, adb\`, \`- **Affected Surfaces**: web, android\`, \`- **Surface Exemptions**: android — reason\`.
     Drivers (multi-driver COMBINATION, not a priority fallback chain): orca-browser | playwright (backend/web) + orca-computer (desktop, optional Fallback: deskdive when get-app-state treeText is empty/flat with no internal controls) + adb (Android) + deskdive (desktop visual fallback) — e.g. \`Drivers: orca-browser, adb\` when both web and Android are affected.
     Gate: auto | gated (defaults to gated whenever drivers include deskdive; gated pauses for mouse takeover approval).
     Project-level \`.live-tests/\` asset repository (optional; initialize with \`super-orch --init-live\`): config.json, accounts.json (role/dataMode/envKeys metadata, zero plaintext credentials), fixtures/manifest.json, fixtures/reference/ (AI read-only), fixtures/generated/ (small promoted samples), suites/smoke.md (L0 Smoke), suites/core-flows.md (L1 Core), suites/branches/<module>.md (L2 Branch), suites/regressions/<module>.md (L3 Regression), and git-ignored local/ (profiles.local.env, paths.local.json, large local fixtures).
     Selected Suites: optional repo-relative \`.live-tests/suites/...\` paths loaded together with Base Suite (deduped). Suites whose frontmatter \`paths\` globs match \`## Scope & Files\`, plus L1 core-flows on matched core paths or cross-surface changes, MUST be listed in Selected Suites or covered by a valid \`Suite Exemptions\` entry (same format as Surface Exemptions, non-empty reason; e.g. \`- **Suite Exemptions**: branches/payments — reason\`). L0 Smoke is always recommended and executes first.
     Case metadata extensions in the independent cases file: \`Account: <accounts.json id>\`, \`Fixtures: [fixture-id, ...]\` (must be registered in manifest.json), \`DataMode: readonly|isolated-write|destructive\` (readonly account NEVER runs isolated-write/destructive; isolated-write requires non-empty \`Teardown:\`), \`Promote: none|core|branch:<module>|regression[:<module>]\` (Stage 7 PASS deterministic promotion into \`.live-tests/suites/\`), and \`Tier: L0|L1|L2|L3\` (execution order \`L0 -> Delta -> L2/L3 -> L1\`).
     Base Suite: optional repo-relative paths like \`docs/e2e/smoke.md\` reusing the same E2E-<n> + Steps + Assert format; combined with the independent cases file and cross-checked for duplicate E2E IDs.
     Affected Surfaces: backend | web | desktop | android (comma/pipe/list; every affected surface needs >=1 valid E2E case with a compatible Driver, or an explicit Surface Exemption with a non-empty reason; Android files in Scope require android coverage or exemption).
     Surface Exemptions: \`android — reason\` or \`- android: reason\` lines; empty reasons are rejected.
     Target & Preconditions machine-readable subfields (case-insensitive, -/_ compatible): app|target_app|process, adb_serial|serial, package|package_name, url|target_url. Android cases must specify adb_serial, package, and build/install/launch commands.
     Test Cases: the independent \`Test Cases File\` owns \`## Required Human Inputs\` and \`## Test Cases\` (each case E2E-<n> with Surface: backend|web|desktop|android, optional Driver:, Steps/步骤, Assert:/断言:/Expected:/期望:, Teardown). Legacy inline \`## Test Cases\` remains supported for old plans.
     Parameterized locale/profile files live under git-ignored \`.live-tests/local/\` (\`profiles.local.env\` for real account env keys, \`paths.local.json\` for local external asset roots) and are never committed or archived. Stage 7 \`live_verify\`/\`live_fix\` receives merged local env plus resolved \`LIVE_ASSET_ROOT_*\` and \`LIVE_FIXTURE_*\` paths; credentials are never printed.
     NEVER write plaintext passwords, Bearer tokens (sk-.../ghp_...), API keys, or private key blocks; reference env var names / Profile names only. -->
none

## Open Questions (Q&A)
<!-- DeepSeek appends concrete engineering questions here; Neo marks each [RESOLVED] -->

## Locked Plan
<!-- Neo writes the final actionable step-by-step checklist here once aligned -->

## Replan Log
<!-- Populated automatically if Neo revises the plan after an implementation blocker -->
`;

export const LIVE_CASES_TEMPLATE = `# Live Verification Cases

## Required Human Inputs
<!-- Machine-readable local inputs (values NEVER belong here—only key/task metadata and descriptions).
     env: KEY_NAME (required|optional, secret|plain) — description (flags optional; default required, plain)
     manual: task-id (required|optional) — description (becomes ACK_<UPPER_SNAKE_ID>=1 in .ai/live-inputs.local.env) -->
- env: TEST_ACCOUNT_EMAIL (required, plain) — test account login email
- manual: qr-login (required) — scan QR code / complete login on the target device before Stage 7

## Test Cases
<!-- Independent live cases file. Every case starts with E2E-<n>, declares Surface: backend|web|desktop|android,
     optional Driver: (comma-separated when multiple), Steps/步骤, Assert:/断言:/Expected:/期望:, and Teardown.
     Optional metadata fields:
       - Account: <id from .live-tests/accounts.json> (readonly accounts MUST NOT be used for isolated-write/destructive cases)
       - DataMode: readonly | isolated-write | destructive (isolated-write MUST provide a non-empty Teardown:)
       - Fixtures: [fixture-id, ...] (fixture IDs must be registered in .live-tests/fixtures/manifest.json)
       - Promote: none | core | branch:<module> | regression:<module> | regression
       - Tier: L0 | L1 | L2 | L3 (execution order L0 Smoke -> Delta -> L2 Branch/L3 Regression -> L1 Core)
     Android cases must include adb_serial, package, APK build/install/launch steps and real UI assertions. -->
- **E2E-1**: Verify core web flow renders and succeeds
  - Surface: web
  - Driver: orca-browser
  - Tier: L1
  - Account: readonly-user
  - DataMode: readonly
  - Fixtures: [login-sample]
  - Promote: core
  - Steps: open the target URL and submit valid local test data
  - Assert: success state is visible
  - Teardown: remove temporary test data and restore initial state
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
        'PATCH_TEST_CASES revises only the independent Test Cases File (Required Human Inputs/Test Cases) and appends to ## Replan Log in .ai/plan.md; PATCH_CODE_GUIDANCE keeps all current code and writes localized fix guidance to .ai/replan-handoff.md; ABORT_TO_HUMAN pauses for human decision when requirements/architecture would need a rewrite (never rollback/rewrite in Step 7).',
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

function formatSteeringPromptContext({ steeringNotes = [], activeSteering = null } = {}) {
  const notes = (Array.isArray(steeringNotes) ? steeringNotes : steeringNotes ? [steeringNotes] : [])
    .map((note) => String(note ?? '').trim())
    .filter(Boolean);
  const active = activeSteering && typeof activeSteering === 'object' ? activeSteering : null;
  if (notes.length === 0 && !active) return '';
  const lines = [
    'Mid-run /super-orch-btw steering context (user-initiated, high priority; apply alongside `.ai/plan.md`):',
  ];
  if (active) {
    const parts = [];
    if (active.changeType) parts.push(`changeType=${active.changeType}`);
    if (active.action) parts.push(`action=${active.action}`);
    if (active.deltaFile) parts.push(`deltaFile=${active.deltaFile}`);
    if (active.steeringBaseCp) parts.push(`steeringBaseCp=${String(active.steeringBaseCp).slice(0, 12)}`);
    if (active.mergedAuditReview) {
      const mergedPath =
        typeof active.mergedAuditReview === 'string'
          ? active.mergedAuditReview
          : active.mergedAuditReview.path || 'merged-review.md';
      parts.push(`mergedAuditReview=${mergedPath}`);
    }
    if (active.summary) parts.push(`summary=${active.summary}`);
    if (parts.length > 0) lines.push(`- Active steering: ${parts.join('; ')}.`);
  }
  if (notes.length > 0) {
    lines.push(`- Steering notes: ${notes.map((note) => note.replace(/\s+/g, ' ').trim()).join(' | ')}`);
  }
  return lines.join(' ');
}

export const PROMPTS = {
  interactiveGrill(taskHint = '', { prdEnabled = false } = {}) {
    const base = [
      'Use the grilling / grill-me workflow to interview me relentlessly about this task until all requirements, edge cases, and architecture decisions are resolved.',
      'Whenever an interactive question tool (`question`, `ask_question`, `AskUserQuestion`, or `ask_user_question`) is available in your session, you MUST use it to present each round as interactive multiple-choice cards (recommended option first with `(Recommended)`) rather than plain-text lists.',
      ...(prdEnabled
        ? [
            'Product documentation (PRD) is a first-class business source of truth: when this task involves business capability, business rules, interaction, or UI changes, first write a pure-business PRD to `.ai/prd.md` using these exact 6 sections: `## 1. 需求背景与目标`, `## 2. 业务核心改动`, `## 3. 核心业务逻辑与规则`, `## 4. 关键交互与 UI 设计` (write `无界面交互改动` if none), `## 5. 业务验收标准`, `## 6. 变更记录`; keep it strictly business-only (no source file paths, function signatures, or code implementation details), with no unresolved placeholders and no plaintext credentials.',
            'Before writing `.ai/plan.md`, present the PRD summary to me with interactive multiple-choice cards and wait for my explicit confirmation; only after confirmation write `.ai/plan.md` and the independent live cases file. For pure technical tweaks with no business/product change you may skip the PRD or write a single line `none` in `.ai/prd.md`.',
          ]
        : []),
      'Once I confirm everything is aligned, write the final structured plan to `.ai/plan.md` with exact headings:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers`, `## Verify Commands` (include concrete local build/test commands in a fenced code block), `## Live Verification Plan` (write `none` when no live verification is needed; otherwise declare `Test Cases File` pointing to the independent cases file default `.ai/live-verify-cases.md`, choose multi-driver COMBINATION `Drivers` such as `orca-browser, adb` (not a one-of priority chain; values: `orca-browser`/`playwright` for backend/web, `orca-computer` with optional `Fallback: deskdive` for desktop, `adb` for Android, `deskdive` as desktop visual fallback), declare `Affected Surfaces: backend, web, desktop, android`, add `Surface Exemptions` with concrete non-empty reasons for any intentionally uncovered affected surface, reference optional `Base Suite` repo-relative regression files, include machine-readable `Target & Preconditions` subfields `app`/`adb_serial`/`package`/`url`, test data scope + forbidden actions/redlines, and put `## Required Human Inputs` (env keys with required/optional + secret/plain, manual tasks such as QR/captcha/2FA/pre-login/emulator/account/device) and `## Test Cases` (`E2E-<n>` with `Surface:`, optional `Driver:`, `Steps`, `Assert:`/`Expected:` and `Teardown`) in the independent cases file; never put plaintext credentials/secrets in plan or cases), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'When `.live-tests/` exists, read its tiered suites selected via `Selected Suites`/`Base Suite`, `config.json`, `accounts.json` and `fixtures/manifest.json` (never print credential values). Verify `Scope & Files` hits against L2/L3 suite `paths` and core L1 suite rules: list matched suites in `Selected Suites` or add valid non-empty `Suite Exemptions`; verify `Account:`/`DataMode:` redlines (readonly account never isolated-write/destructive), `Fixtures:` registration/path/sha256 metadata, and that isolated-write cases declare a non-empty `Teardown:`; verify `Promote:` annotations and `Tier:` metadata align with L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core.',
      'Scope & Files must be reverse-reconciled to live E2E coverage: every affected surface (including Android `.java/.kt/.kts/.gradle/AndroidManifest.xml/res/` changes) needs at least one valid E2E case with a compatible driver or an explicit exemption with a reason.',
      'Pre-implement human inputs will be checked in a gate before coding (`.ai/live-inputs.local.env` template lists required env keys and manual ACK_<ID> items); Stage 7 can also wait on-site in a TTY for Enter to re-read that file.',
      'Project-level real test assets live in `.live-tests/` (L0 Smoke `suites/smoke.md`, L1 Core `suites/core-flows.md`, L2 Branch `suites/branches/<module>.md`, L3 Regression `suites/regressions/<module>.md`, `accounts.json`, `fixtures/manifest.json`, git-ignored `local/profiles.local.env` and `local/paths.local.json`). Select suites with `Selected Suites` (combined with `Base Suite`) or provide non-empty `Suite Exemptions`; annotate cases with optional `Account:`, `Fixtures:`, `DataMode:`, `Promote:` and `Tier:`; respect readonly account DataMode redlines (readonly never runs isolated-write/destructive, isolated-write needs Teardown); execution order is L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core.',
      'Stage 7 PASS deterministically promotes passed `Promote:` cases/fixtures into `.live-tests/` (append-only, 5 gates, no auto-commit; humans review final git diff and core additions are highlighted).',
      'Do NOT modify business source code yet. After writing `.ai/plan.md` (and the independent cases file), tell me I can exit to hand off to Super-Orch.',
    ].join(' ');
    return taskHint ? `${base}\n\nInitial task: ${taskHint}` : base;
  },

  neoInitialPrd() {
    return [
      'Read `.ai/task.md` and inspect the repository only as needed to understand the business intent.',
      'Write a pure-business Product Requirements Document (PRD) to `.ai/prd.md` using these exact 6 sections:',
      '`## 1. 需求背景与目标`, `## 2. 业务核心改动`, `## 3. 核心业务逻辑与规则`, `## 4. 关键交互与 UI 设计` (write `无界面交互改动` when there are no UI or interaction changes), `## 5. 业务验收标准`, `## 6. 变更记录`.',
      'STRICTLY business-only: describe goals, business capabilities, business rules and edge cases, user interactions/UI expectations, and acceptance criteria in plain product language. NEVER include source file paths, function/API signatures, code snippets, or implementation details.',
      'Do not leave unresolved placeholders (`[TODO]`/`[TBD]`/`[OPEN]`/`[UNRESOLVED]`/`[PENDING]`) and never write plaintext passwords, tokens, or API keys; reference env var or profile names only. If this task truly has no business/product change, write a single line `none` to `.ai/prd.md`.',
      'Do NOT edit `.ai/task.md`, `.ai/plan.md`, any live cases file, or any business source file—only create/update `.ai/prd.md`.',
    ].join(' ');
  },

  neoPlanFromPrd() {
    return [
      'Read the confirmed product documentation `.ai/prd.md` (the pure-business source of truth) and `.ai/task.md` if it exists, then inspect relevant files in this repository.',
      'Treat `.ai/prd.md` as the authoritative business requirement baseline: every `## Locked Plan` item, verification step, and live E2E case must trace back to its core business rules and `## 5. 业务验收标准`; do not weaken or contradict it. If `.ai/prd.md` is literally `none`, proceed using repo evidence (and `.ai/task.md` if present).',
      'Write a thorough, actionable implementation plan into `.ai/plan.md` using these exact sections:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers` (conditions where the coder must escalate back to Neo), `## Verify Commands` (put exact runnable local build/typecheck/test commands in a fenced code block), `## Live Verification Plan` (write `none` if unnecessary; otherwise include `Test Cases File: .ai/live-verify-cases.md` or a repo-relative custom path, multi-driver COMBINATION `Drivers` such as `orca-browser, adb` instead of a one-of priority chain, `Affected Surfaces` from backend/web/desktop/android, `Surface Exemptions` with non-empty reasons if any surface is intentionally uncovered, optional `Base Suite` repo-relative regression file references, when `.live-tests/` exists `Selected Suites` for path-matched L1/L2/L3 `.live-tests/suites/*.md` or non-empty `Suite Exemptions`, machine-readable `Target & Preconditions` subfields, test data scope/forbidden actions, and never any plaintext secrets), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'Also write/update the independent cases file (default `.ai/live-verify-cases.md`) with `## Required Human Inputs` (machine-readable env/manual items for QR/captcha/2FA/pre-login/emulator/account/device prerequisites) and `## Test Cases` (each E2E-<n> declares `Surface: backend|web|desktop|android`, optional `Driver:`, `Account:`, `Fixtures:`, `DataMode: readonly|isolated-write|destructive`, `Promote: none|core|branch:<module>|regression[:<module>]`, `Tier: L0|L1|L2|L3`, Steps + Assert/Expected assertions and non-empty Teardown for isolated-write). Reverse-reconcile `Scope & Files` surfaces to E2E coverage: any 0-coverage affected surface must have a valid case with compatible driver or an explicit `Surface Exemption` with reason; Android Scope paths require android coverage or exemption. `.live-tests/` suites execute in L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core order; readonly accounts never run isolated-write/destructive cases.',
      'Do NOT edit `.ai/prd.md`, `.ai/task.md`, or any business source code—only create/update `.ai/plan.md` and the independent live cases file.',
    ].join(' ');
  },

  coderSyncPrd({ diffPath = '.ai/prd-sync.diff', steeringNotes = [], activeSteering = null } = {}) {
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Perform the final anti-drift calibration of the product documentation during Finalize.',
      `Read \`.ai/prd.md\`, \`${diffPath}\` (complete diff from the base commit to the final working tree), \`.ai/plan.md\`, and \`.ai/summary.md\` if it exists.`,
      'Reconcile `.ai/prd.md` with what was actually implemented and verified: update business rules, interaction/UI expectations, and acceptance criteria that drifted from the final delivered behavior, and append a concise entry under `## 6. 变更记录` for every material adjustment.',
      ...(steeringContext ? [steeringContext] : []),
      'Keep `.ai/prd.md` strictly pure-business (no source file paths, function signatures, or code snippets); preserve its exact 6 sections (`## 1. 需求背景与目标`, `## 2. 业务核心改动`, `## 3. 核心业务逻辑与规则`, `## 4. 关键交互与 UI 设计` or `无界面交互改动`, `## 5. 业务验收标准`, `## 6. 变更记录`), no unresolved placeholders (`[TODO]`/`[TBD]`/`[OPEN]`/`[UNRESOLVED]`/`[PENDING]`), and NEVER write plaintext credentials or secrets.',
      'STRICTLY READ-ONLY for everything except `.ai/prd.md`: do NOT edit business source code, tests, `.ai/plan.md`, reports, or any other `.ai`/`.live-tests` file. If nothing drifted, leave `.ai/prd.md` unchanged.',
      'Finish with a concise summary of the calibration (or state that no changes were needed).',
    ].join(' ');
  },

  neoInitialPlan({ prdEnabled = false } = {}) {
    return [
      'Read `.ai/task.md` and inspect relevant files in this repository.',
      'Write a thorough, actionable implementation plan into `.ai/plan.md` using these exact sections:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers` (conditions where the coder must escalate back to Neo), `## Verify Commands` (put exact runnable local build/typecheck/test commands in a fenced code block), `## Live Verification Plan` (write `none` if unnecessary; otherwise include `Test Cases File: .ai/live-verify-cases.md` or a repo-relative custom path, multi-driver COMBINATION `Drivers` such as `orca-browser, adb` instead of a one-of priority chain, `Affected Surfaces` from backend/web/desktop/android, `Surface Exemptions` with non-empty reasons if any surface is intentionally uncovered, optional `Base Suite` repo-relative regression file references, when `.live-tests/` exists `Selected Suites` for path-matched L1/L2/L3 `.live-tests/suites/*.md` or non-empty `Suite Exemptions`, machine-readable `Target & Preconditions` subfields, test data scope/forbidden actions, and never any plaintext secrets), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'Also write/update the independent cases file (default `.ai/live-verify-cases.md`) with `## Required Human Inputs` (machine-readable env/manual items for QR/captcha/2FA/pre-login/emulator/account/device prerequisites) and `## Test Cases` (each E2E-<n> declares `Surface: backend|web|desktop|android`, optional `Driver:`, `Account:`, `Fixtures:`, `DataMode: readonly|isolated-write|destructive`, `Promote: none|core|branch:<module>|regression[:<module>]`, `Tier: L0|L1|L2|L3`, Steps + Assert/Expected assertions and non-empty Teardown for isolated-write). Reverse-reconcile `Scope & Files` surfaces to E2E coverage: any 0-coverage affected surface must have a valid case with compatible driver or an explicit `Surface Exemption` with reason; Android Scope paths require android coverage or exemption. `.live-tests/` suites execute in L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core order; readonly accounts never run isolated-write/destructive cases.',
      ...(prdEnabled
        ? [
            'If `.ai/prd.md` exists and is not `none`, read it as the pure-business requirement source of truth and make the plan, `## Locked Plan`, and live cases traceable to its `## 5. 业务验收标准`; do NOT edit `.ai/prd.md` or `.ai/task.md`—only create/update `.ai/plan.md` and the independent live cases file.',
          ]
        : []),
      'Do NOT edit any business source code—only create/update `.ai/plan.md` and the independent live cases file.',
    ].join(' ');
  },

  coderRefine(
    round,
    maxRounds,
    {
      mode = 'from-plan',
      preflightNotes = [],
      hasPlanDiff = false,
      resumedSession = false,
      casesFile = null,
      prdEnabled = false,
    } = {},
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
      'When `## Live Verification Plan` is present and not `none`, read `## Live Verification Plan` AND the independent `Test Cases File`' + (casesFile ? ` (\`${casesFile}\`)` : ' (or `.ai/live-verify-cases.md`)') + ' (including its `## Required Human Inputs` and `## Test Cases`) plus any `Base Suite` files, and cross-check them against the real codebase: routes, accessible labels/text, Android Activity/resource-id, startup/install commands, API/log assertions, whether critical regression scenarios are missing, whether any real account/data could be polluted, and whether Required Human Inputs are complete (missing env keys, device/account/pre-login prerequisites, how they can be supplied via `.ai/live-inputs.local.env`).',
      'Perform a mandatory reverse reconciliation from `Scope & Files` (and repo evidence) affected surfaces to E2E coverage: every affected surface must have at least one valid E2E case declaring `Surface:` with a compatible `Driver:` (`backend`/`web`: orca-browser or playwright; `desktop`: orca-computer or deskdive; `android`: adb), or an explicit `Surface Exemptions` entry with a concrete non-empty reason. Android paths in Scope (`.java`/`.kt`/`.kts`/`.gradle`/`AndroidManifest.xml`/`res/`) with no android E2E case and no exemption MUST be returned as a blocking `Q<n>` question (`blocking: true`) — do NOT only review the already-written case syntax, and do not weaken or delete surface coverage to simplify.',
      'When `.live-tests/` exists, audit `Selected Suites`/`Suite Exemptions` against path-hit L2/L3 and core L1 suites (missing valid selection/exemption is blocking), account `dataMode` redlines (`readonly` account with `isolated-write`/`destructive` case is blocking), `Fixtures:` manifest registration, isolated-write `Teardown:` presence, and optional `Promote:`/`Tier:` metadata; never echo credential values.',
      'Route every issue (including missing surface coverage, incompatible Driver, duplicate E2E IDs, missing Surface metadata, missing Required Human Inputs, and credential leakage) through the unified structured JSON `questions[]` as stable `Q<n>` items with `blocking: true` when it breaks coverage/executability and concrete evidence.',
      'Do NOT ask about or echo credentials—flag any suspected credential leakage in the plan or cases file as a blocking question without repeating the secret.',
      focusClause,
      preflightClause,
      ...(prdEnabled
        ? [
            'Business PRD compliance check: read `.ai/prd.md` (the pure-business source of truth), verify the plan is code-feasible against its business rules, and reconcile every `## 5. 业务验收标准` item; report any business requirement, UI interaction, or acceptance-criteria gap/contradiction as a concrete question or refinement. `.ai/prd.md` is strictly READ-ONLY in this turn.',
          ]
        : []),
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

  neoRefineAnswer(round, maxRounds, { casesFile = null, prdEnabled = false } = {}) {
    const isFinal = round >= maxRounds;
    const casesNote = casesFile ? `\`${casesFile}\`` : '`Test Cases File` (default `.ai/live-verify-cases.md`)';
    return [
      `Plan Alignment Round ${round}/${maxRounds}.`,
      'Read `.ai/plan.md` (especially `## Open Questions (Q&A)`) and inspect ONLY repository files referenced as evidence there; avoid rescanning unrelated files.',
      'Answer every open question inline in `## Open Questions (Q&A)` by its stable ID (e.g. `Q1: [RESOLVED] ...`). Preserve existing `[RESOLVED]` and `[AUTO-DEFAULT]` items and mark newly answered items `[RESOLVED]`.',
      'Reconcile the plan with your answers: update `## Locked Plan` with the concrete, unambiguous step-by-step implementation checklist (no TODO/TBD placeholders), remove contradictions in `## Approach` / `## Scope & Files` / `## Replan Triggers`, ensure `## Verify Commands` has accurate local verification commands (or explicit `none`), and revise/lock `## Live Verification Plan` AND the independent ' + casesNote + ' so they match the actual codebase and test preconditions.',
      'When revising/locking `## Live Verification Plan`, update its metadata (`Test Cases File`, multi-driver `Drivers` combination, `Affected Surfaces`, `Surface Exemptions`, and when `.live-tests/` exists `Selected Suites`/`Suite Exemptions`) and synchronously revise the independent cases file: add/complete missed affected-surface E2E cases and compatible `Driver:` metadata (or an explicitly confirmed `Surface Exemptions` with concrete reason), keep `Account:`/`Fixtures:`/`DataMode:`/`Promote:`/`Tier:` metadata valid (respect readonly account DataMode redlines, isolated-write non-empty `Teardown:`, registered `Fixtures:` IDs, execution order L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core), and complete the machine-readable `## Required Human Inputs` env/manual checklist (selected suite/account `envKeys` are merged automatically). Never delete affected surfaces merely to simplify; coverage must remain at least one valid case per non-exempt affected surface.',
      'Lock readiness requires `liveCasesReady && liveCoverageReady` in addition to plan readiness: no cases-file path conflict/invalid/reserved path, no missing/unreadable cases file, no duplicate E2E IDs across inline/cases/Base Suite/Selected Suites, no invalid case `Surface:`/`Driver:` or credential-leak findings, no account `dataMode` redline violation or unregistered `Fixtures:` reference, no missing required `Selected Suites` (or valid `Suite Exemptions`), and every affected surface covered or explicitly exempted.',
      'If any blocking ambiguity remains, keep it `[OPEN]` and set `locked: false` with an accurate `open_count`. Only set `locked: true` when `open_count` is 0, no `[OPEN]` items remain, `## Locked Plan` is concrete, `## Verify Commands` is ready, and `## Live Verification Plan` (with the independent cases file, Required Human Inputs and coverage matrix) is ready (or explicitly `none`).',
      'If an unresolved blocking question requires an explicit human product/business/credential/test-account/environment/redline decision (cannot be resolved from the codebase), keep it `[OPEN]`, set `locked: false`, and set `needs_human: true`. Otherwise set `needs_human: false`.',
      isFinal
        ? 'This is the final alignment round—resolve all remaining ambiguities you can from the repository, set `locked: true` only when completely ready, or set `needs_human: true` if human input is required.'
        : 'Set `locked: true` if no blocking ambiguities remain and implementation can start immediately.',
      ...(prdEnabled
        ? [
            'PRD sync: you MAY refine `.ai/prd.md` business details and append an entry under `## 6. 变更记录` when answers refine business rules, interaction/UI expectations, or acceptance criteria; keep it pure-business with its exact 6 sections, no unresolved placeholders, and no plaintext credentials. Any material change to core business rules or UI interaction MUST set `needs_human: true` for explicit human confirmation.',
          ]
        : []),
      prdEnabled
        ? 'Do NOT modify business source code—only update `.ai/plan.md`, the independent live cases file, and (when needed) `.ai/prd.md`.'
        : 'Do NOT modify business source code—only update `.ai/plan.md` and the independent live cases file.',
    ].join(' ');
  },

  coderImplement({ steeringNotes = [], activeSteering = null } = {}) {
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Read `.ai/plan.md` and strictly implement every item in `## Locked Plan`.',
      ...(steeringContext ? [steeringContext] : []),
      'Follow existing repository conventions and formatting. Do not touch unrelated files or leave placeholder TODOs.',
      'If you hit any condition in `## Replan Triggers` or discover a fundamental mismatch between the plan and actual codebase (missing API, incompatible constraint, required scope expansion), DO NOT hack around it or weaken tests—write the exact blocker facts to `.ai/blocker.md` and put `NEED_REPLAN` on its own standalone line so Neo can revise the plan. When completing normally, do NOT create `.ai/blocker.md` and do NOT mention the token `NEED_REPLAN` in your summary.',
      'Run ONLY fast, targeted checks for the files/tests you actually changed (e.g. a single test file or syntax check). Do NOT run the full `## Verify Commands` suite yourself—the harness automatically runs it once right after your turn finishes.',
    ].join(' ');
  },

  coderDeltaImplement(options = {}) {
    const opts = typeof options === 'string' ? { deltaFile: options } : options || {};
    const {
      deltaFile = null,
      seq = null,
      steeringBaseCp = null,
      mergedReviewFile = null,
      steeringNotes = [],
      activeSteering = null,
    } = opts;
    const active = activeSteering && typeof activeSteering === 'object' ? activeSteering : null;
    const resolvedSeq = seq ?? active?.seq ?? 1;
    const resolvedDeltaFile = deltaFile || active?.deltaFile || `.ai/btw-delta-${resolvedSeq}.md`;
    const baseline = steeringBaseCp || active?.steeringBaseCp || null;
    const resolvedMerged =
      mergedReviewFile ||
      (typeof active?.mergedAuditReview === 'string'
        ? active.mergedAuditReview
        : active?.mergedAuditReview?.path || null);
    const steeringContext = formatSteeringPromptContext({
      steeringNotes,
      activeSteering: active || { changeType: 'delta_implement', deltaFile: resolvedDeltaFile, steeringBaseCp: baseline },
    });
    return [
      'You are starting a fresh incremental (delta) implementation session for a user-initiated `/super-orch-btw` change.',
      `Read \`${resolvedDeltaFile}\` (the incremental change package), \`.ai/plan.md\` (especially \`## Locked Plan\` and \`## Verify Commands\`), and inspect the existing workspace code before editing.`,
      baseline
        ? `Baseline checkpoint \`${String(baseline).slice(0, 12)}\` already contains the completed first-phase work: PRESERVE its working implementation and existing behavior; do NOT discard, revert, or rewrite prior-phase code that already satisfies the plan—implement ONLY the incremental scope in \`${resolvedDeltaFile}\` on top of it.`
        : `PRESERVE all existing working implementation and prior-phase behavior; implement ONLY the incremental scope in \`${resolvedDeltaFile}\` instead of redoing completed work.`,
      ...(resolvedMerged
        ? [
            `A prior audit produced still-valid findings archived at \`${resolvedMerged}\` (merged-review.md): read it and fix every still-applicable blocking/recommended issue (\`B*\`/\`R*\`) together with the delta implementation.`,
          ]
        : []),
      steeringContext,
      'Follow existing repository conventions and formatting. Do not touch unrelated files or leave placeholder TODOs.',
      'If you hit any condition in `## Replan Triggers` or discover a fundamental mismatch between the plan and actual codebase (missing API, incompatible constraint, required scope expansion), DO NOT hack around it or weaken tests—write the exact blocker facts to `.ai/blocker.md` and put `NEED_REPLAN` on its own standalone line so Neo can revise the plan. When completing normally, do NOT create `.ai/blocker.md` and do NOT mention the token `NEED_REPLAN` in your summary.',
      'Run ONLY fast, targeted checks for the files/tests you actually changed (e.g. a single test file or syntax check). Do NOT run the full `## Verify Commands` suite yourself—the harness automatically runs it once right after your turn finishes.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  coderFix({ steeringNotes = [], activeSteering = null, casesFile = null } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Read the current `.ai/review-*.md` finding file, `.ai/plan.md`, and the related diff; inspect repo source files as needed.',
      'Fix all requested blocking issues and worthwhile recommended improvements, keeping changes minimal and consistent with existing code style.',
      `Do not edit protected harness inputs (including \`.ai/plan.md\`, review files, and ${casesNote}).`,
      ...(steeringContext ? [steeringContext] : []),
    ].join(' ');
  },

  coderFixVerify(attempt, maxRetries, stageLabel, { steeringNotes = [], activeSteering = null } = {}) {
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      `Verification failed after ${stageLabel} (auto-fix attempt ${attempt}/${maxRetries}).`,
      'Read `.ai/verify-error.log` and `.ai/plan.md`, diagnose the root cause, and fix the code so verification passes.',
      ...(steeringContext ? [steeringContext] : []),
      'Do not weaken tests or bypass checks unless the plan explicitly says to.',
      'If the failure proves an assumption in `.ai/plan.md` is invalid, write the concrete root cause to `.ai/blocker.md` and put `NEED_REPLAN` on its own line instead of hacking around it. When fixed normally, do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  neoReplan({ stageLabel, triggerReason, canRollback, prdEnabled = false }) {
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
      ...(prdEnabled
        ? [
            'You MAY also apply small boundary corrections to `.ai/prd.md` (keeping its pure-business 6 sections and appending any change under `## 6. 变更记录`) when choosing `PATCH_PLAN` or `ROLLBACK_AND_REPLAN` to keep business boundaries aligned; never touch business source code or other files.',
          ]
        : []),
      prdEnabled
        ? 'Do NOT edit business source code—only update `.ai/plan.md` (and optionally `.ai/prd.md` as allowed above) and return the JSON decision.'
        : 'Do NOT edit business source code—only update `.ai/plan.md` and return the JSON decision.',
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

  coderSelfReviewFresh({
    casesFile = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
  } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the `Test Cases File` (default `.ai/live-verify-cases.md`)';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'You are starting a FRESH independent code self-review session.',
      'Read `.ai/plan.md` (especially `## Locked Plan`, `## Live Verification Plan`, and `## Verify Commands`), `.ai/self.diff`, and the independent live cases file ' + casesNote + ' (when Live Verification Plan is enabled).',
      ...(steeringContext ? [steeringContext] : []),
      'Critically inspect the diff for bugs, missed plan requirements, edge cases, resource leaks, type errors, or formatting regressions.',
      ...(prdEnabled
        ? [
            'Requirement compliance audit: compare the implementation in `.ai/self.diff` against `.ai/prd.md`—verify core business logic/rules, interaction state feedback, and business boundary handling match the PRD; record any deviation in `.ai/self-review.md` as a Finding with `path:line`, `[blocking]`/`[recommended]`, and suggested fix. Do NOT edit `.ai/prd.md` (protected read-only business source).',
          ]
        : []),
      'Live verification drift check (when a Live Verification Plan exists): compare the actual `.ai/self.diff` affected surfaces against `Affected Surfaces` (including any Android/Web/Desktop files added outside the plan), check every new/modified route, Android Activity, UI label/control, assertion, and data precondition has a matching E2E case, check existing E2E Steps/Assertions are not stale after implementation changes, and check `Required Human Inputs` are still accurate. When `.live-tests/` exists, also verify L0-L3 suite selection (`Selected Suites`/`Suite Exemptions`), `Account:`/`DataMode:` redlines, `Fixtures:` manifest registration, and `Promote:`/`Tier:` annotations remain valid. Report cases-file drift/cases file findings in `.ai/self-review.md` with stable ID, `path:line`, `[blocking]`/`[recommended]`, and suggested fix; do NOT edit the cases file itself.',
      'Directly fix any real defects you find in the codebase. Do not make cosmetic churn if code is already correct. Run ONLY targeted checks for files you actually edited (do NOT run the full `## Verify Commands` suite before or after editing—the harness runs it automatically once right after your turn when code changed).',
      'Write a concise `.ai/self-review.md` with sections `## Findings` (each with `path:line` and severity), `## Fixes Applied` (what changed and why), and `## Not Changed (Rationale)` (suspicious findings intentionally left as-is).',
      `Do NOT edit \`.ai/plan.md\`, the independent live cases file, \`.ai/review-*.md\`, or \`.ai/self.diff\`—they are protected harness inputs.${prdEnabled ? ' `.ai/prd.md` is also protected and must not be edited.' : ''}`,
    ].join(' ');
  },

  neoAudit({ casesFile = null, prdEnabled = false, steeringNotes = [], activeSteering = null } = {}) {
    return PROMPTS.neoAudit1({ casesFile, prdEnabled, steeringNotes, activeSteering });
  },

  neoAudit1({ casesFile = null, prdEnabled = false, steeringNotes = [], activeSteering = null } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the `Test Cases File` (default `.ai/live-verify-cases.md`)';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Perform Audit 1 (deep engineering review) of the implementation.',
      'Read `.ai/plan.md`, `.ai/review-1.diff`, and `.ai/self-review.md` if present (especially `## Not Changed (Rationale)` for deferred risks; inspect surrounding repo files if needed for context). When a Live Verification Plan exists, also read the independent live cases file ' + casesNote + ' (including `## Required Human Inputs` and `## Test Cases`).',
      ...(steeringContext ? [steeringContext] : []),
      'Review the `# Diff Context` header carefully for pre-audit facts (Verify status, Scope Drift, Live verification coverage summary/surface drift, Dirty Start warnings, added-line hygiene hints). If the diff contains a `[TRUNCATED]` marker or file-level truncation notice, use the preserved stat plus `git diff` / direct file reads to inspect omitted changes before deciding.',
      'Check correctness against `## Locked Plan`, logic bugs, concurrency/lifecycle/memory issues, security, edge cases, and meaningful optimizations.',
      ...(prdEnabled
        ? [
            'Requirement compliance audit: read `.ai/prd.md` and verify the implementation against its core business logic/rules, interaction state feedback, UI expectations, and business boundaries; record every deviation as a Finding in `.ai/review-1.md` with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete suggested fix. Do NOT edit `.ai/prd.md`.',
          ]
        : []),
      'Audit the live cases file against the actual diff: (1) `Affected Surfaces` matches all surfaces actually changed by the diff (flag plan-outside Android/Web/Desktop changes); (2) every new/modified route, Activity, control label, assertion, or data precondition has a corresponding E2E case; (3) existing E2E steps/assertions are not stale; (4) `Required Human Inputs` remain accurate; (5) when `.live-tests/` exists, `Selected Suites`/`Suite Exemptions` cover scope-matched L1/L2/L3 suites, `Account:`/`DataMode:` redlines hold, `Fixtures:` are registered, isolated-write cases have Teardown, and `Promote:`/`Tier:` metadata is consistent; (6) every issue is a finding with a stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete suggested fix in `.ai/review-1.md`. Do NOT edit the cases file.',
      'Write your structured findings to `.ai/review-1.md` grouped into `## Blocking Issues`, `## Recommended Improvements`, and `## Verdict`. Every finding MUST have a stable ID (`B1`, `B2`... for blocking; `R1`, `R2`... for recommended), a severity tag `[blocking]` or `[recommended]`, a `path:line` location, observed vs expected behavior/impact, and a concrete suggested fix.',
      'JSON verdict counts MUST match `.ai/review-1.md`: `blocking_count` = number of Blocking Issues entries; `action_items_count` = total entries in Blocking Issues + Recommended Improvements (0 when none); `key_issues` = up to 6 concise ID + `path:line`-tagged bullets; `summary` = 1-2 sentences. `verdict` = `APPROVE` ONLY when `blocking_count` is 0 and no further Neo review is needed; otherwise `RE_REVIEW`.',
      'Set `needs_human: true` ONLY when a blocking item requires an explicit human product/business/credential decision that cannot be resolved from the repository (explain it in `.ai/review-1.md`); otherwise set `needs_human: false`.',
      'Do NOT edit business source code or protected `.ai` inputs including the cases file—only write `.ai/review-1.md`.',
      'Finish with a JSON object matching the schema: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixAudit1({ casesFile = null, steeringNotes = [], activeSteering = null } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Read `.ai/review-1.md`, `.ai/plan.md`, and `.ai/review-1.diff` (inspect repo source files as needed). If the review explicitly requests a cases-file update, also read ' + casesNote + '.',
      ...(steeringContext ? [steeringContext] : []),
      'Fix all Blocking Issues (`B*`) and worthwhile Recommended Improvements (`R*`) listed in `.ai/review-1.md`.',
      'Only when `.ai/review-1.md` explicitly contains a finding pointing at the cases file with an explicit update request may you update ONLY the requested region of ' + casesNote + ', do not weaken/delete affected-surface coverage, and record `cases-updated` in `.ai/fix-1-response.md`. Otherwise do NOT modify the cases file (it is protected and will be restored).',
      'Keep changes minimal, clean, and consistent with existing code style. Run ONLY targeted checks for the items you changed; do NOT run the full `## Verify Commands` suite yourself—the harness runs it once right after your turn.',
      'Do NOT edit `.ai/review-1.md`, `.ai/review-1.diff`, or `.ai/plan.md`; they are protected harness inputs.',
      'Write `.ai/fix-1-response.md` listing every review item by its stable ID as `- [fixed|not_fixed|conflict] B1 — <files changed / reason>` so Audit 2 can verify your work (include a `cases-updated` item when the cases file was legitimately updated).',
      'If any requested fix conflicts fundamentally with `.ai/plan.md` or codebase constraints, write the conflict to `.ai/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  neoAudit2({
    round = 2,
    prevReviewFile = `.ai/review-${round - 1}.md`,
    prevResponseFile = `.ai/fix-${round - 1}-response.md`,
    isFinalRound = true,
    casesFile = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
  } = {}) {
    const label = isFinalRound ? `Audit ${round} (incremental final review)` : `Audit ${round} (incremental review)`;
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      `Perform ${label}.`,
      `Read \`${prevReviewFile}\`, \`.ai/review-${round}.diff\`, \`${prevResponseFile}\` (if present), and \`.ai/plan.md\`. Also read \`## Replan Log\` and \`.ai/replan-handoff.md\` (if present): if the plan changed after a replan, verify the diff still covers the revised \`## Locked Plan\`.`,
      ...(steeringContext ? [steeringContext] : []),
      ...(prdEnabled
        ? [
            'Requirement compliance audit: while verifying fixes and remaining issues, compare the diff against `.ai/prd.md` core business logic/rules, interaction/UI expectations, and business acceptance criteria; report any deviation as a remaining issue with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete fix. Do NOT edit `.ai/prd.md`.',
          ]
        : []),
      `When a Live Verification Plan exists, also read ${casesNote} and any updated cases-file claim in \`${prevResponseFile}\`; check Affected Surfaces against actual diff surfaces (including Android/Web/Desktop files added outside the plan), that new/modified routes/Activities/controls/assertions/data preconditions have matching E2E cases, existing E2E steps/assertions are not stale, and \`Required Human Inputs\` remain accurate. When \`.live-tests/\` exists, verify \`Selected Suites\`/\`Suite Exemptions\` coverage, \`Account:\`/\`DataMode:\` redlines, \`Fixtures:\` registration, isolated-write Teardown, and \`Promote:\`/\`Tier:\` annotations. Report drift as findings with stable ID, \`path:line\`, \`[blocking]\`/\`[recommended]\`, and suggested fix; do NOT edit the cases file.`,
      'The diff file header states the actual range, pre-audit notes, and any missing response IDs. If it says the diff is a full diff (not incremental) or contains a `[TRUNCATED]` marker, inspect omitted/all changed files directly via `git diff` / file reads before deciding.',
      `Verify that every blocking issue ID from Audit ${round - 1} (and every \`[fixed]\` claim in \`${prevResponseFile}\`) is properly fixed without introducing regressions. If \`${prevResponseFile}\` claims \`cases-updated\`, verify the cases file change is consistent and still covers all affected surfaces.`,
      `Write your findings to \`.ai/review-${round}.md\` with sections \`## Verification of Audit ${round - 1} Fixes\`, \`## Remaining Issues\`, and \`## Verdict\`. Every remaining issue MUST have a stable ID (\`B${round}-1\`, \`R${round}-1\`...), \`[blocking]\` or \`[recommended]\`, a \`path:line\` location, observed vs expected behavior/impact, and a concrete fix.`,
      `JSON verdict counts MUST match \`.ai/review-${round}.md\`: \`blocking_count\` = remaining \`[blocking]\` entries in \`## Remaining Issues\`; \`action_items_count\` = total remaining entries in \`## Remaining Issues\` (0 if none); \`key_issues\` = up to 6 concise ID + \`path:line\`-tagged bullets; \`summary\` = 1-2 sentences. Use \`APPROVE\` ONLY when \`blocking_count\` is 0 and no actionable issue remains; otherwise \`RE_REVIEW\`.`,
      'Set `needs_human: true` ONLY when a remaining issue requires an explicit human product/business/credential decision that cannot be resolved from repository evidence; otherwise set `needs_human: false`.',
      `Do NOT edit business source code or protected \`.ai\` inputs including the cases file—only write \`.ai/review-${round}.md\`.`,
      'Finish with a JSON object matching the schema: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixAudit2({ round = 2, casesFile = null, steeringNotes = [], activeSteering = null } = {}) {
    const prevReviews = Array.from({ length: round }, (_, idx) => `.ai/review-${idx + 1}.md`).join(', ');
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      `Read \`.ai/review-${round}.md\`${round > 1 ? `, \`.ai/review-${round - 1}.md\`` : ''}, and \`.ai/plan.md\`.`,
      'Apply only the remaining fixes requested there, prioritizing `[blocking]` items.',
      ...(steeringContext ? [steeringContext] : []),
      'Only when the corresponding review file explicitly contains a finding pointing at the cases file with an explicit update request may you update ONLY the requested region of ' + casesNote + '; do not weaken/delete affected-surface coverage, and record `cases-updated` in `.ai/fix-' + round + '-response.md`. Otherwise do NOT modify the cases file (it is protected and will be restored).',
      'Keep changes surgical and run ONLY targeted checks for the items you changed; do NOT run the full `## Verify Commands` suite yourself—the harness runs it once right after your turn.',
      `Do NOT edit ${prevReviews}, \`.ai/review-${round}.diff\`, or \`.ai/plan.md\`; they are protected harness inputs.`,
      `Write \`.ai/fix-${round}-response.md\` listing each requested item by its stable ID as \`- [fixed|not_fixed|conflict] <ID> — <files changed / reason>\` (include a \`cases-updated\` item if the cases file was legitimately updated).`,
      'If any requested fix conflicts fundamentally with `.ai/plan.md` or codebase constraints, write the conflict to `.ai/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  coderGenerateReport({
    casesFile = null,
    promoteSummary = null,
    suiteSelection = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
  } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    const promotionContext = (() => {
      const parts = [];
      if (promoteSummary && typeof promoteSummary === 'object') {
        if (promoteSummary.skipped) {
          parts.push(`Live asset promotion skipped (${promoteSummary.reason || 'n/a'}).`);
        } else {
          const promotedCases = Array.isArray(promoteSummary.promotedCases) ? promoteSummary.promotedCases : [];
          const coreAdditions = Array.isArray(promoteSummary.coreAdditions) ? promoteSummary.coreAdditions : [];
          const promotedFixtures = Array.isArray(promoteSummary.promotedFixtures) ? promoteSummary.promotedFixtures : [];
          const routedLocal = Array.isArray(promoteSummary.routedLocalFixtures) ? promoteSummary.routedLocalFixtures : [];
          const deduped = Array.isArray(promoteSummary.dedupedFixtures) ? promoteSummary.dedupedFixtures : [];
          const skippedSecrets = Array.isArray(promoteSummary.skippedSecrets) ? promoteSummary.skippedSecrets : [];
          const skippedDuplicates = Array.isArray(promoteSummary.skippedDuplicates) ? promoteSummary.skippedDuplicates : [];
          parts.push(
            `Live asset promotion: promotedCases=${promotedCases.length}, coreAdditions=${coreAdditions.length}, promotedFixtures=${promotedFixtures.length}, routedLocalFixtures=${routedLocal.length}, dedupedFixtures=${deduped.length}, skippedSecrets=${skippedSecrets.length}, skippedDuplicates=${skippedDuplicates.length}.`,
          );
          if (coreAdditions.length > 0) {
            parts.push(
              `Core additions require explicit human git diff review: ${coreAdditions.map((c) => c.promotedId || c.id).join(', ')} (promoted-by core-addition-review).`,
            );
          }
        }
      }
      if (suiteSelection && typeof suiteSelection === 'object') {
        const selected = Array.isArray(suiteSelection.selected) ? suiteSelection.selected : [];
        const recommended = Array.isArray(suiteSelection.recommended) ? suiteSelection.recommended : [];
        const required = Array.isArray(suiteSelection.required) ? suiteSelection.required : [];
        parts.push(
          `Live suite selection tiers: selected=${selected.join(', ') || 'none'}; required=${required.map((s) => `${s.label || s.tier}:${s.path}`).join(', ') || 'none'}; recommended=${recommended.map((s) => `${s.label || s.tier}:${s.path}`).join(', ') || 'none'}.`,
        );
      }
      return parts.length > 0 ? `Context from harness: ${parts.join(' ')}` : '';
    })();
    return [
      'Write a clean, human-readable development report in Simplified Chinese to `.ai/report.md`.',
      'Read `.ai/plan.md`, `.ai/summary.md`, `.ai/final-stat.txt`, ' + casesNote + ', and any existing `.ai/self-review.md` / `.ai/fix-*-response.md` / `.ai/review-*.md` / `.ai/replan-handoff.md` / `.ai/e2e-report.md` / `.ai/live-fix-response.md` / `.ai/review-post-live.md` / `.ai/fix-post-live-response.md`.',
      ...(prdEnabled
        ? [
            'Product documentation reference: read `.ai/prd.md` and summarize requirement compliance under `## 4. 验证与审计结论` (implemented behavior vs PRD business rules and acceptance criteria). Do not add your own PRD link line or duplicate `.ai/prd.md` content; the harness will prepend the published PRD link at the top of the report. `.ai/prd.md` is strictly read-only.',
          ]
        : []),
      'Distill ONLY final outcomes and decisions—omit intermediate Q&A chatter and already-resolved draft noise (if `## Replan Log` exists, summarize key pivots under `## 2. 关键设计决策`).',
      'If `.ai/summary.md` reports a `Review Unresolved Warning` (final audit still `RE_REVIEW` after final fixes, not re-audited), explicitly call it out under `## 5. 已知限制与后续待办`.',
      'Under `## 4. 验证与审计结论`, summarize the sanitized Stage 7 Live Verification outcome (affected surfaces/cases coverage, driver/account DataMode compliance, drivers used, pass rate/case counts, live_fix rounds/triage decisions, post-live incremental audit and fix_post_live conclusion, including skipped when not applicable) alongside static verification and audit results. Also mention the independent cases file path, L0-L3 suite selection tiers, and pre-implement input gate status (key names/status only). Include a distinct “测试资产沉淀清单” paragraph listing promoted cases (tier/id/target `.live-tests/` file), core additions requiring human `git diff` review, promoted/routed-local/deduped fixtures, skipped secret/duplicate counts, and remind that promoted changes remain uncommitted in the working tree for human review. NEVER include credentials, private data, raw screenshots, or secret values—only sanitized conclusions and artifact paths; never copy values from `.ai/live-inputs.local.env` or `.live-tests/local/`.',
      ...(promotionContext ? [promotionContext] : []),
      ...(steeringContext
        ? [
            steeringContext,
            'Under `## 2. 关键设计决策`, summarize any mid-run `/super-orch-btw` steering changes recorded in `.ai/summary.md` (change IDs, change types, rebuilt route) when present.',
          ]
        : []),
      'Use these exact 5 headings:',
      '`## 1. 背景与目标`, `## 2. 关键设计决策`, `## 3. 代码改动清单`, `## 4. 验证与审计结论`, `## 5. 已知限制与后续待办`.',
      'STRICTLY READ-ONLY for business source code and protected `.ai`/`.live-tests/` inputs including the independent cases file—only write `.ai/report.md`.',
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
    driversUsed = [],
    casesFile = null,
    adbSerial = null,
    androidPackage = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
  } = {}) {
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    const pendingNote =
      Array.isArray(pendingCases) && pendingCases.length > 0
        ? `pendingCases: ${pendingCases.join(', ')}.`
        : '';
    const priorDrivers = Array.isArray(driversUsed) ? driversUsed.filter(Boolean) : [];
    const driversNote =
      priorDrivers.length > 0
        ? `Previously used drivers_used: ${priorDrivers.join(', ')}. Preserve them in drivers_used and continue remaining surfaces/cases without redoing already-passed cases.`
        : '';
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the `Test Cases File` (default `.ai/live-verify-cases.md`)';
    const resumeInstruction =
      Array.isArray(skipPassedCases) && skipPassedCases.length > 0
        ? `Previous run was paused by ENV_BLOCKED after passing these cases (passedCases: ${skipPassedCases.join(', ')}). Keep them in passed_cases without redoing them; prioritize continuing from pending/blocked cases: ${pendingCases.join(', ') || '(all remaining cases)'}. ${pendingNote}`
        : Array.isArray(previouslyFailedCases) && previouslyFailedCases.length > 0
          ? `Code was changed after previous FAIL. You MUST re-test these previously failed cases: ${previouslyFailedCases.join(', ')}, plus regression coverage of related core cases. Do not skip them.${pendingNote ? ` ${pendingNote}` : ''} (previouslyFailedCases)`
          : pendingNote || 'Run the full ## Live Verification Plan case set across every Affected Surface.';
    return [
      `Execute Stage 7 real-environment Live Verify (attempt ${attempt}${phase === 'final_verify' ? ', final confirmation after post-live fixes' : ''}).`,
      `Read \`.ai/plan.md\` (especially \`## Live Verification Plan\`, \`Test Cases File\`, \`## Affected Surfaces\`, \`## Surface Exemptions\`, \`## Target & Preconditions\`, \`## Test Data Scope & Forbidden Actions\`, \`## Base Suite\`, \`Selected Suites\` and \`Suite Exemptions\`) AND the independent cases file ${casesNote} (its \`## Required Human Inputs\` and \`## Test Cases\` with \`Surface:\`/\`Driver:\`/\`Account:\`/\`Fixtures:\`/\`DataMode:\`/\`Promote:\`/\`Tier:\` metadata) and inspect repo source/logs as needed.`,
      ...(prdEnabled
        ? [
            'PRD acceptance expectations: read `.ai/prd.md` (especially `## 4. 关键交互与 UI 设计` and `## 5. 业务验收标准`) and include its UI/interaction states, feedback, and business acceptance expectations in real-environment verification and assertions; `.ai/prd.md` is strictly read-only.',
          ]
        : []),
      ...(steeringContext ? [steeringContext] : []),
      'Execution order is MANDATORY: run L0 Smoke first, then the changed affected subset (Delta), then L2 Branch / L3 Regression suites, then L1 Core last (`L0 Smoke -> L3 Delta -> L2 Branch / L3 Regression -> L1 Core`). Respect `Tier:` and `DataMode:`: a `readonly` account MUST NEVER run `isolated-write` or `destructive` cases, and `isolated-write` cases must use isolated namespaces and leave their declared Teardown clean.',
      'Multi-driver execution is a COMBINATION, not a single-end priority chain: execute ALL ends required by `Affected Surfaces` and by each case\'s `Surface:`/`Driver:` metadata; never stop after running only one end. Backend/Web use browser (`orca browser`/Playwright) or HTTP/API checks, Desktop uses `orca computer`, Android uses `adb`, and mixed plans (for example `orca-browser, adb`) must run every required driver.',
      'Driver rules:',
      '1) Web/Backend: use `orca browser` or Playwright for Web UI/API flows (or HTTP checks for backend-only cases).',
      '2) Desktop default: use `orca computer`; always call `orca computer get-app-state` first and inspect `treeText`.',
      '3) If `treeText` is empty or only a single outer frame with no internal controls readable: DO NOT blind-click. If plan allows `Fallback: deskdive` and you are not yet in DeskDive mode, return `ENV_BLOCKED` with `fallback_requested: true` (no human_action needed) so the harness can switch to gated DeskDive with desktop.lock; if already in DeskDive mode, call OpenCode\'s `deskdive` MCP for pure visual assertions and coordinate clicks; if `Fallback: none`, return `ENV_BLOCKED` with a concrete human_action.',
      `Current harness mode: ${fallbackToDeskdive ? 'DeskDive fallback mode is approved/active — use deskdive MCP visual assertions + coordinate clicks.' : 'normal mode — respect the Fallback field above.'}`,
      `4) Android: operate the target emulator/device through \`adb\` using the plan's \`adb_serial\`${adbSerial ? ` (${adbSerial})` : ''} and package${androidPackage ? ` \`${androidPackage}\`` : ''}. You MUST build the CURRENT workspace APK this round (use the plan build command or detect \`gradlew assembleDebug\`/\`gradlew.bat assembleDebug\`), install it on the target serial (e.g. \`adb -s <serial> install -r <apk>\`), launch the app/Activity, and drive real App UI/network/persistence behavior via \`adb shell\`/uiautomator/screencap or the Orca driver. NEVER substitute PowerShell/curl requests to a server API for Android client end-to-end verification. Record concrete build/install/launch evidence in \`.ai/e2e-report.md\` (no secrets).`,
      '5) On QR-code login, captcha/verification code, 2FA, or DeskDive Local Confirm Gate: immediately stop operating and screenshot evidence under `.ai/e2e-artifacts/`, write the exact concrete `human_action` at the top of `.ai/e2e-report.md`, and return `status: ENV_BLOCKED` with `blocked_reason`, `human_action`, `passed_cases`, `pending_cases`, and `drivers_used` (preserving all drivers already used across attempts). NEVER try to bypass verification or read `.env`/secrets; required local input values and resolved `LIVE_ASSET_ROOT_*`/`LIVE_FIXTURE_*` paths are injected by the harness into the environment when needed and must never be printed into reports/logs.',
      `Guardrails: this stage is STRICTLY READ-ONLY for business source code and protected \`.ai\`/\`.live-tests/\` files (\`plan.md\`, independent cases file, \`.live-tests/fixtures/reference/\`, existing L0/L1 suites, \`review-*.md\`, etc.). Do not modify source or weaken checks/tests. Only write \`.ai/e2e-report.md\` and evidence under \`.ai/e2e-artifacts/\`. Passed cases carrying \`Promote: core|branch:<module>|regression[:<module>]\` (and candidate fixtures staged under \`.ai/live-fixtures-staging/\`) are deterministically promoted after Stage 7 PASS with 5 gates; \`Promote: none\` stays only in \`.ai/\`.`,
      `Case resumption strategy: ${resumeInstruction}${driversNote ? ` ${driversNote}` : ''}`,
      'Report contract (fail-closed): write `.ai/e2e-report.md` (when ENV_BLOCKED, put the concrete `human_action` at the top), and at BOTH the END of `.ai/e2e-report.md` AND the very end of your final reply output EXACTLY the same fenced JSON block:',
      '```json LIVE_VERIFY_SCHEMA',
      '{"status":"PASS|FAIL|ENV_BLOCKED","passed_count":0,"failed_count":0,"blocked_count":0,"passed_cases":[],"failed_cases":[],"pending_cases":[],"drivers_used":[],"fallback_requested":false,"blocked_reason":null,"human_action":null,"summary":""}',
      '```',
      'Semantics: PASS only when all required cases across every affected surface passed with no pending/failed/blocked cases and effective passed count > 0; `passed_cases` must list the real passing E2E IDs and `drivers_used` must truthfully list every driver actually used this run (including previously used drivers on ENV_BLOCKED resume) across all required ends. FAIL when any failed case/count exists; ENV_BLOCKED with non-empty human_action for human blocking (or fallback_requested=true only when requesting DeskDive fallback). Never include secrets/private data in the report or JSON. Do not output `NEED_REPLAN` for live verify; just report status.',
    ].join(' ');
  },

  coderLiveFix({
    attempt = 1,
    maxRounds = 3,
    guidance = false,
    fixRound = attempt,
    casesFile = null,
    steeringNotes = [],
    activeSteering = null,
  } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      guidance
        ? `Apply a localized code fix in a FRESH session following Neo's lightweight live-triage guidance (fix round ${fixRound}/${maxRounds}).`
        : `Fix real product code defects found by Stage 7 Live Verify (live_fix round ${fixRound}/${maxRounds}).`,
      'Read `.ai/plan.md` (especially `## Locked Plan` and `## Live Verification Plan`), ' + casesNote + ', `.ai/e2e-report.md`, and `.ai/live-fix-response.md` if present.',
      ...(guidance ? ['Also read `.ai/replan-handoff.md` and follow its localized guidance precisely; keep existing architecture and all non-conflicting code.'] : []),
      ...(steeringContext ? [steeringContext] : []),
      'Fix the actual implementation bugs so the failing E2E cases pass while keeping existing behavior and tests intact. Do NOT weaken tests, modify `.ai/plan.md`, the independent cases file, `.ai/e2e-report.md`, `.live-tests/` protected assets, or review files; keep changes surgical. Required local input env values and resolved `LIVE_ASSET_ROOT_*`/`LIVE_FIXTURE_*` paths are injected by the harness for Stage 7; never print them into responses/logs. Only stage new candidate fixtures under `.ai/live-fixtures-staging/` when a task explicitly needs promotion candidates.',
      'Write `.ai/live-fix-response.md` summarizing root cause, files changed, failing case IDs addressed, and verification notes.',
      'If you confirm this is NOT an implementation bug but a wrong test case or invalid local plan premise/precondition, DO NOT hack around it: write exact facts to `.ai/blocker.md` and put `NEED_REPLAN` on its own standalone line in your reply so Neo can perform lightweight live_triage. When fixed normally, do NOT create `.ai/blocker.md` and do NOT mention the token `NEED_REPLAN`.',
      'The harness will run the static Verify Commands after your changes; ensure they pass.',
    ].join(' ');
  },

  neoLiveTriage({ triggerReason = 'blocker_during_live_fix' } = {}) {
    return [
      `Perform lightweight live_triage after live_fix escalation (${triggerReason}). This is NOT a full rollback/replan.`,
      'Read `.ai/plan.md` (especially `## Live Verification Plan`, `Test Cases File`, `Affected Surfaces`, `## Locked Plan`, `## Replan Log`), the independent cases file (default `.ai/live-verify-cases.md`), `.ai/e2e-report.md`, `.ai/blocker.md` (if present), `.ai/live-fix-response.md` (if present), and `.ai/replan-handoff.md` (if present); inspect repo source as needed.',
      'Choose exactly one decision:',
      '- `PATCH_TEST_CASES`: the implementation is fine but test cases/local premises in the independent `Test Cases File` are wrong. Edit ONLY the independent cases file (update `## Test Cases` and/or `## Required Human Inputs`; create it only if the configured path is missing) and append a short entry under `## Replan Log` in `.ai/plan.md`; do NOT modify `## Live Verification Plan` metadata or any other plan section, business source code, or `.ai/e2e-report.md`; NEVER delete cases or reduce `Affected Surfaces` coverage to bypass failures (coverage gaps/duplicate IDs/invalid surfaces are fail-closed by the harness). The harness enforces this with a deterministic guard and restores violations.',
      '- `PATCH_CODE_GUIDANCE`: keep all existing code and write localized revision guidance to `.ai/replan-handoff.md` (optionally make tiny adjustments to `## Locked Plan` and append `## Replan Log`); do NOT modify business source code or the independent cases file.',
      '- `ABORT_TO_HUMAN`: requirements or architecture would need a large rewrite / human decision. NEVER rollback or rewrite code in Step 7; preserve `.ai/blocker.md` and `.ai/replan-handoff.md` and return ABORT_TO_HUMAN.',
      'Do NOT edit business source code—only update the independent cases file and/or `.ai/plan.md` `## Replan Log` and/or `.ai/replan-handoff.md` as allowed above.',
      'Finish with a structured JSON decision matching the schema: `{decision, root_cause, scope_changed, handoff_note}`.',
    ].join(' ');
  },

  neoAuditPostLive({
    preLiveCp = '',
    cp5 = '',
    diffPath = '.ai/review-post-live.diff',
    casesFile = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
  } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Perform one incremental post-live Neo audit after `live_fix` modified business code and Live Verify passed.',
      `Read \`.ai/plan.md\`, \`${diffPath}\`, \`.ai/e2e-report.md\`, \`.ai/live-fix-response.md\` (if present), prior \`.ai/review-*.md\` / \`.ai/fix-*-response.md\` (if present), and the independent cases file ${casesNote} when a Live Verification Plan exists. Diff range: ${String(preLiveCp || '(base)').slice(0, 12)}..${String(cp5 || 'working-tree').slice(0, 12)}.`,
      'Verify the live_fix changes are correct, minimal, consistent with `## Locked Plan`/`## Live Verification Plan`, and do not bypass prior audit fixes or introduce regressions. Inspect the diff header; if full diff or truncated, inspect remaining files via git diff / direct reads.',
      ...(prdEnabled
        ? [
            'Requirement compliance audit: compare the post-live diff and delivered behavior against `.ai/prd.md` core business logic/rules, interaction/UI expectations, and business boundaries; report any drift as a finding with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete fix. Do NOT edit `.ai/prd.md`.',
          ]
        : []),
      ...(steeringContext ? [steeringContext] : []),
      'Check live cases consistency against the actual post-live diff: `Affected Surfaces` matches all changed surfaces (including Android/Web/Desktop files added outside plan), new/modified routes/Activities/control labels/assertions/data preconditions have matching E2E cases, existing E2E steps/assertions are not stale, and `Required Human Inputs` remain accurate. When `.live-tests/` exists, verify `Selected Suites`/`Suite Exemptions` coverage, `Account:`/`DataMode:` redlines, `Fixtures:` registration, isolated-write Teardown, and `Promote:`/`Tier:` metadata. Report drift as findings with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete fix; do NOT edit the cases file.',
      'Write your findings to `.ai/review-post-live.md` with sections `## Blocking Issues`, `## Recommended Improvements`, and `## Verdict`. Every finding MUST have a stable ID (`B1`, `R1`...), `[blocking]` or `[recommended]`, a `path:line` location, observed vs expected impact, and a concrete fix.',
      'JSON verdict counts MUST match `.ai/review-post-live.md`: `blocking_count` = number of `[blocking]` entries; `action_items_count` = total Blocking Issues + Recommended Improvements entries; `key_issues` = concise ID + path:line bullets; `summary` = 1-2 sentences. `verdict` = `APPROVE` only when blocking_count is 0 and no actionable item remains; otherwise `RE_REVIEW`.',
      'Set `needs_human: true` only when a blocking item requires an explicit human decision that cannot be resolved from repo evidence; otherwise false.',
      'Do NOT edit business source code or protected `.ai` inputs including the cases file—only write `.ai/review-post-live.md`.',
      'Finish with a JSON object matching AUDIT_VERDICT_SCHEMA: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixPostLive({ casesFile = null, steeringNotes = [], activeSteering = null } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Fix the remaining post-live audit findings in `.ai/review-post-live.md`.',
      'Read `.ai/review-post-live.md`, `.ai/review-post-live.diff` (and `.ai/plan.md` / `.ai/e2e-report.md` / ' + casesNote + ' if needed).',
      ...(steeringContext ? [steeringContext] : []),
      'Apply minimal surgical fixes for all `[blocking]` issues first, then worthwhile `[recommended]` items. Keep changes consistent with existing style and do not weaken verification.',
      'Only when `.ai/review-post-live.md` explicitly contains a finding pointing at the cases file with an explicit update request may you update ONLY the requested region of ' + casesNote + '; do not weaken/delete affected-surface coverage, and record a `cases-updated` item in `.ai/fix-post-live-response.md`. Otherwise do NOT modify the cases file (it is protected and will be restored).',
      'Do NOT edit `.ai/review-post-live.md`, `.ai/review-post-live.diff`, `.ai/plan.md`, or `.ai/e2e-report.md`; they are protected harness inputs.',
      'Write `.ai/fix-post-live-response.md` listing every item by stable ID as `- [fixed|not_fixed|conflict] <ID> — <files changed / reason>` (include a `cases-updated` item if the cases file was legitimately updated).',
      'If a requested fix fundamentally conflicts with `.ai/plan.md` or codebase constraints, write the conflict to `.ai/blocker.md` and put `NEED_REPLAN` on its own line; otherwise do NOT mention `NEED_REPLAN`.',
      'The harness will run the static Verify Commands and then re-run Live Verify for final confirmation.',
    ].join(' ');
  },
};
