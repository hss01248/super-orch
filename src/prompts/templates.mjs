export { PRD_TEMPLATE } from '../prd.mjs';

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
     Test Cases File: repo-relative path to the independent live cases file (default \`.super-orch/runtime/live-verify-cases.md\`; must not override an explicit \`liveCasesFile\` with a conflicting path).
     Example fields: \`- **Test Cases File**: .super-orch/runtime/live-verify-cases.md\`, \`- **Drivers**: orca-browser, adb\`, \`- **Affected Surfaces**: web, android\`, \`- **Surface Exemptions**: android — reason\`.
     Drivers (multi-driver COMBINATION, not a priority fallback chain): orca-browser | playwright (backend/web) + orca-computer (desktop, optional Fallback: deskdive when get-app-state treeText is empty/flat with no internal controls) + adb (Android) + deskdive (desktop visual fallback) — e.g. \`Drivers: orca-browser, adb\` when both web and Android are affected.
     Gate: auto | gated (defaults to gated whenever drivers include deskdive; gated pauses for mouse takeover approval).
     Project-level \`.super-orch/live-tests/\` asset repository (optional; initialize with \`super-orch --init-live\`): config.json, accounts.json (role/dataMode/envKeys metadata, zero plaintext credentials), fixtures/manifest.json, fixtures/reference/ (AI read-only), fixtures/generated/ (small promoted samples), suites/smoke.md (L0 Smoke), suites/core-flows.md (L1 Core), suites/branches/<module>.md (L2 Branch), suites/regressions/<module>.md (L3 Regression), and git-ignored local/ (profiles.local.env, paths.local.json, large local fixtures).
     Selected Suites: optional repo-relative \`.super-orch/live-tests/suites/...\` paths loaded together with Base Suite (deduped). Suites whose frontmatter \`paths\` globs match \`## Scope & Files\`, plus L1 core-flows on matched core paths or cross-surface changes, MUST be listed in Selected Suites or covered by a valid \`Suite Exemptions\` entry (same format as Surface Exemptions, non-empty reason; e.g. \`- **Suite Exemptions**: branches/payments — reason\`). L0 Smoke is always recommended and executes first.
     Case metadata extensions in the independent cases file: \`Account: <accounts.json id>\`, \`Fixtures: [fixture-id, ...]\` (must be registered in manifest.json), \`DataMode: readonly|isolated-write|destructive\` (readonly account NEVER runs isolated-write/destructive; isolated-write requires non-empty \`Teardown:\`), \`Promote: none|core|branch:<module>|regression[:<module>]\` (Stage 7 PASS deterministic promotion into \`.super-orch/live-tests/suites/\`), and \`Tier: L0|L1|L2|L3\` (execution order \`L0 -> Delta -> L2/L3 -> L1\`).
     Base Suite: optional repo-relative paths like \`docs/e2e/smoke.md\` reusing the same E2E-<n> + Steps + Assert format; combined with the independent cases file and cross-checked for duplicate E2E IDs.
     Affected Surfaces: backend | web | desktop | android (comma/pipe/list; every affected surface needs >=1 valid E2E case with a compatible Driver, or an explicit Surface Exemption with a non-empty reason; Android files in Scope require android coverage or exemption).
     Surface Exemptions: \`android — reason\` or \`- android: reason\` lines; empty reasons are rejected.
     Target & Preconditions machine-readable subfields (case-insensitive, -/_ compatible): app|target_app|process, adb_serial|serial, package|package_name, url|target_url. Android cases must specify adb_serial, package, and build/install/launch commands.
     Test Cases: the independent \`Test Cases File\` owns \`## Required Human Inputs\` and \`## Test Cases\` (each case E2E-<n> with Surface: backend|web|desktop|android, optional Driver:, Steps/步骤, Assert:/断言:/Expected:/期望:, Teardown). Legacy inline \`## Test Cases\` remains supported for old plans.
     Parameterized locale/profile files live under git-ignored \`.super-orch/live-tests/local/\` (\`profiles.local.env\` for real account env keys, \`paths.local.json\` for local external asset roots) and are never committed or archived. Stage 7 \`live_verify\`/\`live_fix\` receives merged local env plus resolved \`LIVE_ASSET_ROOT_*\` and \`LIVE_FIXTURE_*\` paths; credentials are never printed.
     NEVER write plaintext passwords, Bearer tokens (sk-.../ghp_...), API keys, or private key blocks; reference env var names / Profile names only. -->
none

## Deploy Plan
<!-- Optional single-task deployment switch. Leave \`none\` unless the user explicitly chose to deploy in Stage A.
     To enable: write \`- **Enabled**: true\` and optional \`- **Deploy Plan File**: .super-orch/runtime/deploy-plan.md\`
     (repo-relative custom path allowed; never point at *.local.env / profiles.local.env / paths.local.json). -->
none

## Open Questions (Q&A)
<!-- DeepSeek appends concrete engineering questions here; Neo marks each [RESOLVED] -->

## Locked Plan
<!-- Neo writes the final actionable step-by-step checklist here once aligned -->

## Replan Log
<!-- Populated automatically if Neo revises the plan after an implementation blocker -->
`;

export const DEPLOY_PLAN_TEMPLATE = `# Deploy Plan

- **Environment**: staging
- **Gate**: gated
- **RequireCleanTree**: true
- **BranchConstraint**: none
- **RiskLevel**: medium
- **AiDiagnose**: false

## 1. Targets & Preconditions
<!-- Declare required env keys only by name (never values):
- env: DEPLOY_ENV_NAME (required, plain) — target environment description
- env: DEPLOY_TOKEN (required, secret) — secret token injected from local env, never committed -->

## 2. Release & Data Changes
<!-- Describe release artifacts, migrations, data changes, and ordering constraints. -->

## 3. Deploy Commands
<!-- One fenced block per deterministic deploy step (sh/bash/powershell/pwsh); executed in order. -->
\`\`\`sh
# e.g. npm run deploy:staging
\`\`\`

## 4. Health Check / Smoke
<!-- Deterministic fenced health/smoke commands executed in order. Optional AI Check line may be added only with AiDiagnose enabled and a readonly callback. -->
\`\`\`sh
# e.g. curl -fsS "$DEPLOY_HEALTH_URL"
\`\`\`
<!-- AI Check: verify the deployed version endpoint reports the expected commit and key flows respond -->

## 5. Rollback Commands
<!-- Deterministic fenced rollback commands used only by explicit --rollback / report preview (never auto-run). -->
\`\`\`sh
# e.g. npm run rollback:staging
\`\`\`

## 6. Post-Deploy Notes
<!-- Monitoring links, manual follow-ups, or known limitations. -->
`;

export const LIVE_CASES_TEMPLATE = `# Live Verification Cases

## Required Human Inputs
<!-- Machine-readable local inputs (values NEVER belong here—only key/task metadata and descriptions).
     env: KEY_NAME (required|optional, secret|plain) — description (flags optional; default required, plain)
     manual: task-id (required|optional) — description (becomes ACK_<UPPER_SNAKE_ID>=1 in .super-orch/runtime/live-inputs.local.env) -->
- env: TEST_ACCOUNT_EMAIL (required, plain) — test account login email
- manual: qr-login (required) — scan QR code / complete login on the target device before Stage 7

## Test Cases
<!-- Independent live cases file. Every case starts with E2E-<n>, declares Surface: backend|web|desktop|android,
     optional Driver: (comma-separated when multiple), Steps/步骤, Assert:/断言:/Expected:/期望:, and Teardown.
     Optional metadata fields:
       - Account: <id from .super-orch/live-tests/accounts.json> (readonly accounts MUST NOT be used for isolated-write/destructive cases)
       - DataMode: readonly | isolated-write | destructive (isolated-write MUST provide a non-empty Teardown:)
       - Fixtures: [fixture-id, ...] (fixture IDs must be registered in .super-orch/live-tests/fixtures/manifest.json)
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
        'PATCH_PLAN to revise .super-orch/runtime/plan.md while keeping current code changes; ROLLBACK_AND_REPLAN to discard broken stage changes and restart from the revised plan; ABORT_TO_HUMAN if blocked by environment/credentials/product decision.',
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
        'PATCH_TEST_CASES revises only the independent Test Cases File (Required Human Inputs/Test Cases) and appends to ## Replan Log in .super-orch/runtime/plan.md; PATCH_CODE_GUIDANCE keeps all current code and writes localized fix guidance to .super-orch/runtime/replan-handoff.md; ABORT_TO_HUMAN pauses for human decision when requirements/architecture would need a rewrite (never rollback/rewrite in Step 7).',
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

