export function formatSteeringPromptContext({ steeringNotes = [], activeSteering = null } = {}) {
  const notes = (Array.isArray(steeringNotes) ? steeringNotes : steeringNotes ? [steeringNotes] : [])
    .map((note) => String(note ?? '').trim())
    .filter(Boolean);
  const active = activeSteering && typeof activeSteering === 'object' ? activeSteering : null;
  if (notes.length === 0 && !active) return '';
  const lines = [
    'Mid-run /super-orch-btw steering context (user-initiated, high priority; apply alongside `.super-orch/runtime/plan.md`):',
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


export const AUDIT_BLOCKING_RUBRIC = [
  '1. Contract & Locked Plan conformance: every promised behavior, CLI flag, schema field, return value, and error code matches `.super-orch/runtime/plan.md` (and `.super-orch/runtime/prd.md` when enabled).',
  '2. Fail-closed gates & security: auth/permission/path/credential/lock/fingerprint/clean-tree checks fail closed with zero plaintext secret leakage.',
  '3. Exception & error branches: invalid inputs, missing files, timeouts, partial writes, and external command failures leave consistent state and actionable errors.',
  '4. Edge cases & adjacent branches: boundary values, empty/null/unicode/Windows-path cases, and sibling `if/else` conditions in modified functions.',
  '5. Regression test coverage: every blocking fix and new contract branch has a concrete automated test proving the behavior (passing existing tests alone is only a prerequisite, never sufficient proof).',
  '6. Docs & acceptance mapping: user-facing flags, status labels, reports, and acceptance criteria match actual implemented behavior.',
].join(' ');

export const CORE_PROMPTS = {
  interactiveGrill(taskHint = '', { prdEnabled = false } = {}) {
    const base = [
      'Use the grilling / grill-me workflow to interview me relentlessly about this task until all requirements, edge cases, and architecture decisions are resolved.',
      'Whenever an interactive question tool (`question`, `ask_question`, `AskUserQuestion`, or `ask_user_question`) is available in your session, you MUST use it to present each round as interactive multiple-choice cards (recommended option first with `(Recommended)`) rather than plain-text lists.',
      ...(prdEnabled
        ? [
            'Product documentation (PRD) is a first-class business source of truth: when this task involves business capability, business rules, interaction, or UI changes, first write a pure-business PRD to `.super-orch/runtime/prd.md` using these exact 6 sections: `## 1. 需求背景与目标`, `## 2. 业务核心改动`, `## 3. 核心业务逻辑与规则`, `## 4. 关键交互与 UI 设计` (write `无界面交互改动` if none), `## 5. 业务验收标准`, `## 6. 变更记录`; keep it strictly business-only (no source file paths, function signatures, or code implementation details), with no unresolved placeholders and no plaintext credentials.',
            'Before writing `.super-orch/runtime/plan.md`, present the PRD summary to me with interactive multiple-choice cards and wait for my explicit confirmation; only after confirmation write `.super-orch/runtime/plan.md` and the independent live cases file. For pure technical tweaks with no business/product change you may skip the PRD or write a single line `none` in `.super-orch/runtime/prd.md`.',
          ]
        : []),
      'Stage A mandatory deployment decision card: ALWAYS ask me with an interactive single-choice question card before writing `.super-orch/runtime/plan.md`: `本次是否需要直接部署？` with the first/recommended option `不需要直接部署（合并到主干/发布分支后统一发版）` and the alternative `需要直接部署（同步制定部署计划）`. Never enable deployment silently or default to deploy.',
      'If I choose to deploy, also write `.super-orch/runtime/deploy-plan.md` (or a documented repo-relative custom path) with metadata `Environment`, `Gate`, `RequireCleanTree`, `BranchConstraint`, `RiskLevel`, `AiDiagnose` and the 6 standard H2 sections `## 1. Targets & Preconditions` (declare required env keys by name only), `## 2. Release & Data Changes`, `## 3. Deploy Commands`, `## 4. Health Check / Smoke`, `## 5. Rollback Commands`, `## 6. Post-Deploy Notes`; in `plan.md` set `## Deploy Plan` to `- **Enabled**: true` and `- **Deploy Plan File**: <path>`, and hand off with `super-orch --from-plan --spawn --deploy`. Otherwise set `## Deploy Plan` to `none`. Never write plaintext credentials/secrets; production/high-risk environments (prod/production/prd or RiskLevel high) always require `Gate: gated` and `RequireCleanTree: true`.',
      'Once I confirm everything is aligned, write the final structured plan to `.super-orch/runtime/plan.md` with exact headings:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers`, `## Verify Commands` (include concrete local build/test commands in a fenced code block), `## Live Verification Plan` (write `none` when no live verification is needed; otherwise declare `Test Cases File` pointing to the independent cases file default `.super-orch/runtime/live-verify-cases.md`, choose multi-driver COMBINATION `Drivers` such as `orca-browser, adb` (not a one-of priority chain; values: `orca-browser`/`playwright` for backend/web, `orca-computer` with optional `Fallback: deskdive` for desktop, `adb` for Android, `deskdive` as desktop visual fallback), declare `Affected Surfaces: backend, web, desktop, android`, add `Surface Exemptions` with concrete non-empty reasons for any intentionally uncovered affected surface, reference optional `Base Suite` repo-relative regression files, include machine-readable `Target & Preconditions` subfields `app`/`adb_serial`/`package`/`url`, test data scope + forbidden actions/redlines, and put `## Required Human Inputs` (env keys with required/optional + secret/plain, manual tasks such as QR/captcha/2FA/pre-login/emulator/account/device) and `## Test Cases` (`E2E-<n>` with `Surface:`, optional `Driver:`, `Steps`, `Assert:`/`Expected:` and `Teardown`) in the independent cases file; never put plaintext credentials/secrets in plan or cases), `## Deploy Plan` (optional index: `none` or `Enabled: true` + `Deploy Plan File`), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'When `.super-orch/live-tests/` exists, read its tiered suites selected via `Selected Suites`/`Base Suite`, `config.json`, `accounts.json` and `fixtures/manifest.json` (never print credential values). Verify `Scope & Files` hits against L2/L3 suite `paths` and core L1 suite rules: list matched suites in `Selected Suites` or add valid non-empty `Suite Exemptions`; verify `Account:`/`DataMode:` redlines (readonly account never isolated-write/destructive), `Fixtures:` registration/path/sha256 metadata, and that isolated-write cases declare a non-empty `Teardown:`; verify `Promote:` annotations and `Tier:` metadata align with L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core.',
      'Scope & Files must be reverse-reconciled to live E2E coverage: every affected surface (including Android `.java/.kt/.kts/.gradle/AndroidManifest.xml/res/` changes) needs at least one valid E2E case with a compatible driver or an explicit exemption with a reason.',
      'Pre-implement human inputs will be checked in a gate before coding (`.super-orch/runtime/live-inputs.local.env` template lists required env keys and manual ACK_<ID> items); Stage 7 can also wait on-site in a TTY for Enter to re-read that file.',
      'Project-level real test assets live in `.super-orch/live-tests/` (L0 Smoke `suites/smoke.md`, L1 Core `suites/core-flows.md`, L2 Branch `suites/branches/<module>.md`, L3 Regression `suites/regressions/<module>.md`, `accounts.json`, `fixtures/manifest.json`, git-ignored `local/profiles.local.env` and `local/paths.local.json`). Select suites with `Selected Suites` (combined with `Base Suite`) or provide non-empty `Suite Exemptions`; annotate cases with optional `Account:`, `Fixtures:`, `DataMode:`, `Promote:` and `Tier:`; respect readonly account DataMode redlines (readonly never runs isolated-write/destructive, isolated-write needs Teardown); execution order is L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core.',
      'Stage 7 PASS deterministically promotes passed `Promote:` cases/fixtures into `.super-orch/live-tests/` (append-only, 5 gates, no auto-commit; humans review final git diff and core additions are highlighted).',
      'Do NOT modify business source code yet. After writing `.super-orch/runtime/plan.md` (and the independent cases file), tell me I can exit to hand off to Super-Orch.',
    ].join(' ');
    return taskHint ? `${base}\n\nInitial task: ${taskHint}` : base;
  },

  neoInitialPrd() {
    return [
      'Read `.super-orch/runtime/task.md` and inspect the repository only as needed to understand the business intent.',
      'Write a pure-business Product Requirements Document (PRD) to `.super-orch/runtime/prd.md` using these exact 6 sections:',
      '`## 1. 需求背景与目标`, `## 2. 业务核心改动`, `## 3. 核心业务逻辑与规则`, `## 4. 关键交互与 UI 设计` (write `无界面交互改动` when there are no UI or interaction changes), `## 5. 业务验收标准`, `## 6. 变更记录`.',
      'STRICTLY business-only: describe goals, business capabilities, business rules and edge cases, user interactions/UI expectations, and acceptance criteria in plain product language. NEVER include source file paths, function/API signatures, code snippets, or implementation details.',
      'Do not leave unresolved placeholders (`[TODO]`/`[TBD]`/`[OPEN]`/`[UNRESOLVED]`/`[PENDING]`) and never write plaintext passwords, tokens, or API keys; reference env var or profile names only. If this task truly has no business/product change, write a single line `none` to `.super-orch/runtime/prd.md`.',
      'Do NOT edit `.super-orch/runtime/task.md`, `.super-orch/runtime/plan.md`, any live cases file, or any business source file—only create/update `.super-orch/runtime/prd.md`.',
    ].join(' ');
  },

  neoPlanFromPrd() {
    return [
      'Read the confirmed product documentation `.super-orch/runtime/prd.md` (the pure-business source of truth) and `.super-orch/runtime/task.md` if it exists, then inspect relevant files in this repository.',
      'Treat `.super-orch/runtime/prd.md` as the authoritative business requirement baseline: every `## Locked Plan` item, verification step, and live E2E case must trace back to its core business rules and `## 5. 业务验收标准`; do not weaken or contradict it. If `.super-orch/runtime/prd.md` is literally `none`, proceed using repo evidence (and `.super-orch/runtime/task.md` if present).',
      'Write a thorough, actionable implementation plan into `.super-orch/runtime/plan.md` using these exact sections:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers` (conditions where the coder must escalate back to Neo), `## Verify Commands` (put exact runnable local build/typecheck/test commands in a fenced code block), `## Live Verification Plan` (write `none` if unnecessary; otherwise include `Test Cases File: .super-orch/runtime/live-verify-cases.md` or a repo-relative custom path, multi-driver COMBINATION `Drivers` such as `orca-browser, adb` instead of a one-of priority chain, `Affected Surfaces` from backend/web/desktop/android, `Surface Exemptions` with non-empty reasons if any surface is intentionally uncovered, optional `Base Suite` repo-relative regression file references, when `.super-orch/live-tests/` exists `Selected Suites` for path-matched L1/L2/L3 `.super-orch/live-tests/suites/*.md` or non-empty `Suite Exemptions`, machine-readable `Target & Preconditions` subfields, test data scope/forbidden actions, and never any plaintext secrets), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'Also write/update the independent cases file (default `.super-orch/runtime/live-verify-cases.md`) with `## Required Human Inputs` (machine-readable env/manual items for QR/captcha/2FA/pre-login/emulator/account/device prerequisites) and `## Test Cases` (each E2E-<n> declares `Surface: backend|web|desktop|android`, optional `Driver:`, `Account:`, `Fixtures:`, `DataMode: readonly|isolated-write|destructive`, `Promote: none|core|branch:<module>|regression[:<module>]`, `Tier: L0|L1|L2|L3`, Steps + Assert/Expected assertions and non-empty Teardown for isolated-write). Reverse-reconcile `Scope & Files` surfaces to E2E coverage: any 0-coverage affected surface must have a valid case with compatible driver or an explicit `Surface Exemption` with reason; Android Scope paths require android coverage or exemption. `.super-orch/live-tests/` suites execute in L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core order; readonly accounts never run isolated-write/destructive cases.',
      'Do NOT edit `.super-orch/runtime/prd.md`, `.super-orch/runtime/task.md`, or any business source code—only create/update `.super-orch/runtime/plan.md` and the independent live cases file.',
      'Deployment plan: include `## Deploy Plan` in plan.md; write `none` unless deployment is explicitly requested in the confirmed PRD/task, otherwise `- **Enabled**: true` and optional `- **Deploy Plan File**`. When enabled, synchronously write `.super-orch/runtime/deploy-plan.md` (or the declared repo-relative path) with metadata `Environment`, `Gate`, `RequireCleanTree`, `BranchConstraint`, `RiskLevel`, `AiDiagnose` and exactly 6 H2 sections (`## 1. Targets & Preconditions` env keys only, `## 2. Release & Data Changes`, `## 3. Deploy Commands`, `## 4. Health Check / Smoke`, `## 5. Rollback Commands`, `## 6. Post-Deploy Notes`); never include plaintext credentials/secrets; production/high-risk requires `Gate: gated` and `RequireCleanTree: true`.',
    ].join(' ');
  },

  coderSyncPrd({ diffPath = '.super-orch/runtime/prd-sync.diff', steeringNotes = [], activeSteering = null } = {}) {
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Perform the final anti-drift calibration of the product documentation during Finalize.',
      `Read \`.super-orch/runtime/prd.md\`, \`${diffPath}\` (complete diff from the base commit to the final working tree), \`.super-orch/runtime/plan.md\`, and \`.super-orch/runtime/summary.md\` if it exists.`,
      'Reconcile `.super-orch/runtime/prd.md` with what was actually implemented and verified: update business rules, interaction/UI expectations, and acceptance criteria that drifted from the final delivered behavior, and append a concise entry under `## 6. 变更记录` for every material adjustment.',
      ...(steeringContext ? [steeringContext] : []),
      'Keep `.super-orch/runtime/prd.md` strictly pure-business (no source file paths, function signatures, or code snippets); preserve its exact 6 sections (`## 1. 需求背景与目标`, `## 2. 业务核心改动`, `## 3. 核心业务逻辑与规则`, `## 4. 关键交互与 UI 设计` or `无界面交互改动`, `## 5. 业务验收标准`, `## 6. 变更记录`), no unresolved placeholders (`[TODO]`/`[TBD]`/`[OPEN]`/`[UNRESOLVED]`/`[PENDING]`), and NEVER write plaintext credentials or secrets.',
      'STRICTLY READ-ONLY for everything except `.super-orch/runtime/prd.md`: do NOT edit business source code, tests, `.super-orch/runtime/plan.md`, reports, or any other `.super-orch/runtime`/`.super-orch/live-tests` file. If nothing drifted, leave `.super-orch/runtime/prd.md` unchanged.',
      'Finish with a concise summary of the calibration (or state that no changes were needed).',
    ].join(' ');
  },

  neoInitialPlan({ prdEnabled = false } = {}) {
    return [
      'Read `.super-orch/runtime/task.md` and inspect relevant files in this repository.',
      'Write a thorough, actionable implementation plan into `.super-orch/runtime/plan.md` using these exact sections:',
      '`## Goal`, `## Scope & Files`, `## Approach`, `## Replan Triggers` (conditions where the coder must escalate back to Neo), `## Verify Commands` (put exact runnable local build/typecheck/test commands in a fenced code block), `## Live Verification Plan` (write `none` if unnecessary; otherwise include `Test Cases File: .super-orch/runtime/live-verify-cases.md` or a repo-relative custom path, multi-driver COMBINATION `Drivers` such as `orca-browser, adb` instead of a one-of priority chain, `Affected Surfaces` from backend/web/desktop/android, `Surface Exemptions` with non-empty reasons if any surface is intentionally uncovered, optional `Base Suite` repo-relative regression file references, when `.super-orch/live-tests/` exists `Selected Suites` for path-matched L1/L2/L3 `.super-orch/live-tests/suites/*.md` or non-empty `Suite Exemptions`, machine-readable `Target & Preconditions` subfields, test data scope/forbidden actions, and never any plaintext secrets), `## Open Questions (Q&A)`, and `## Locked Plan`.',
      'Also write/update the independent cases file (default `.super-orch/runtime/live-verify-cases.md`) with `## Required Human Inputs` (machine-readable env/manual items for QR/captcha/2FA/pre-login/emulator/account/device prerequisites) and `## Test Cases` (each E2E-<n> declares `Surface: backend|web|desktop|android`, optional `Driver:`, `Account:`, `Fixtures:`, `DataMode: readonly|isolated-write|destructive`, `Promote: none|core|branch:<module>|regression[:<module>]`, `Tier: L0|L1|L2|L3`, Steps + Assert/Expected assertions and non-empty Teardown for isolated-write). Reverse-reconcile `Scope & Files` surfaces to E2E coverage: any 0-coverage affected surface must have a valid case with compatible driver or an explicit `Surface Exemption` with reason; Android Scope paths require android coverage or exemption. `.super-orch/live-tests/` suites execute in L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core order; readonly accounts never run isolated-write/destructive cases.',
      ...(prdEnabled
        ? [
            'If `.super-orch/runtime/prd.md` exists and is not `none`, read it as the pure-business requirement source of truth and make the plan, `## Locked Plan`, and live cases traceable to its `## 5. 业务验收标准`; do NOT edit `.super-orch/runtime/prd.md` or `.super-orch/runtime/task.md`—only create/update `.super-orch/runtime/plan.md` and the independent live cases file.',
          ]
        : []),
      'Deployment plan: include `## Deploy Plan` in plan.md; write `none` unless deployment was explicitly requested (e.g. in task.md or PRD), otherwise `- **Enabled**: true` and optional `- **Deploy Plan File**`. When enabled, synchronously write `.super-orch/runtime/deploy-plan.md` (or the declared repo-relative path) with metadata `Environment`, `Gate`, `RequireCleanTree`, `BranchConstraint`, `RiskLevel`, `AiDiagnose` and exactly 6 H2 sections (`## 1. Targets & Preconditions` env keys only, `## 2. Release & Data Changes`, `## 3. Deploy Commands`, `## 4. Health Check / Smoke`, `## 5. Rollback Commands`, `## 6. Post-Deploy Notes`); never include plaintext credentials/secrets; production/high-risk requires `Gate: gated` and `RequireCleanTree: true`.',
      'Do NOT edit any business source code—only create/update `.super-orch/runtime/plan.md` and the independent live cases file.',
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
      liveVerifyEnabled = true,
      hasLiveTestsDir = true,
    } = {},
  ) {
    const isFollowUp = round > 1;
    const isFromPlan = mode === 'from-plan';
    const focusClause = isFollowUp
      ? hasPlanDiff
        ? 'This is a follow-up round: read `.super-orch/runtime/refine-plan.diff` and the updated `.super-orch/runtime/plan.md`. Focus ONLY on remaining `[OPEN]` items and concrete risks introduced by the latest `[RESOLVED]` answers. Do NOT reopen `[RESOLVED]`/`[AUTO-DEFAULT]` items unless new code evidence contradicts them, and do not expand scope.'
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
      'Read `.super-orch/runtime/plan.md` and inspect the relevant source files in the repository BEFORE asking anything; cite concrete repository evidence.',
      ...(liveVerifyEnabled
        ? [
            'When `## Live Verification Plan` is present and not `none`, read `## Live Verification Plan` AND the independent `Test Cases File`' + (casesFile ? ` (\`${casesFile}\`)` : ' (or `.super-orch/runtime/live-verify-cases.md`)') + ' (including its `## Required Human Inputs` and `## Test Cases`) plus any `Base Suite` files, and cross-check them against the real codebase: routes, accessible labels/text, Android Activity/resource-id, startup/install commands, API/log assertions, whether critical regression scenarios are missing, whether any real account/data could be polluted, and whether Required Human Inputs are complete (missing env keys, device/account/pre-login prerequisites, how they can be supplied via `.super-orch/runtime/live-inputs.local.env`).',
            'Perform a mandatory reverse reconciliation from `Scope & Files` (and repo evidence) affected surfaces to E2E coverage: every affected surface must have at least one valid E2E case declaring `Surface:` with a compatible `Driver:` (`backend`/`web`: orca-browser or playwright; `desktop`: orca-computer or deskdive; `android`: adb), or an explicit `Surface Exemptions` entry with a concrete non-empty reason. Android paths in Scope (`.java`/`.kt`/`.kts`/`.gradle`/`AndroidManifest.xml`/`res/`) with no android E2E case and no exemption MUST be returned as a blocking `Q<n>` question (`blocking: true`) — do NOT only review the already-written case syntax, and do not weaken or delete surface coverage to simplify.',
            ...(hasLiveTestsDir
              ? [
                  'When `.super-orch/live-tests/` exists, audit `Selected Suites`/`Suite Exemptions` against path-hit L2/L3 and core L1 suites (missing valid selection/exemption is blocking), account `dataMode` redlines (`readonly` account with `isolated-write`/`destructive` case is blocking), `Fixtures:` manifest registration, isolated-write `Teardown:` presence, and optional `Promote:`/`Tier:` metadata; never echo credential values.',
                ]
              : []),
            'Route every issue (including missing surface coverage, incompatible Driver, duplicate E2E IDs, missing Surface metadata, missing Required Human Inputs, and credential leakage) through the unified structured JSON `questions[]` as stable `Q<n>` items with `blocking: true` when it breaks coverage/executability and concrete evidence.',
          ]
        : [
            'Route every issue (including missing verification steps, broken contracts, and credential leakage) through the unified structured JSON `questions[]` as stable `Q<n>` items with `blocking: true` when it breaks correctness/executability and concrete evidence.',
          ]),
      'Do NOT ask about or echo credentials—flag any suspected credential leakage in the plan or cases file as a blocking question without repeating the secret.',
      'Deploy plan check: read `## Deploy Plan` in `.super-orch/runtime/plan.md`. When it is `none` or deployment is disabled, deployment is skipped and must not block refine. When enabled, read the declared/default `.super-orch/runtime/deploy-plan.md` and validate metadata (`Environment`, `Gate`, `RequireCleanTree`, `BranchConstraint`, `RiskLevel`, `AiDiagnose`), all 6 required sections, required env key declarations, deterministic deploy/health/rollback commands, placeholders, and credential leakage (connection-string credentials/token assignments/cloud keys forbidden). Production/high-risk (prod/production/prd or RiskLevel high) requires `Gate: gated` and `RequireCleanTree: true`; health checks require at least one deterministic command or `AI Check:` with `AiDiagnose: true`. Report violations as blocking `Q<n>` questions without repeating secrets.',
      focusClause,
      preflightClause,
      ...(prdEnabled
        ? [
            'Business PRD compliance check: read `.super-orch/runtime/prd.md` (the pure-business source of truth), verify the plan is code-feasible against its business rules, and reconcile every `## 5. 业务验收标准` item; report any business requirement, UI interaction, or acceptance-criteria gap/contradiction as a concrete question or refinement. `.super-orch/runtime/prd.md` is strictly READ-ONLY in this turn.',
          ]
        : []),
      'Ask only concrete engineering questions that would change architecture, API/contract, scope, or verification—never ask details that can be answered by reading the repository. At most 5 blocking questions; keep non-blocking refinements minimal.',
      ...(round >= maxRounds
        ? [
            'FINAL REFINE ROUND RULE: do NOT introduce brand-new non-blocking questions (`blocking: false`). Only answer/converge existing `[OPEN]` items or report genuinely blocking (`blocking: true`) defects; any intentionally deferred non-blocking risk must carry `acceptedRisk: true` in its note.',
          ]
        : []),
      'This turn is STRICTLY READ-ONLY: do NOT edit `.super-orch/runtime/plan.md` or any repository file. The harness will deterministically append your structured questions to `## Open Questions (Q&A)`.',
      'Set `blocking: false` for minor refinements that have a safe `proposed_default` (non-blocking-only rounds can auto-default and lock early without invoking Neo). Set `blocking: true` only for ambiguities that could break correctness, contract, or scope.',
      'If no open questions or blocking refinements remain, return `no_questions: true`, zero counts, and an empty `questions` array.',
      'Finish your reply with a fenced ```json block matching this exact schema:',
      '{"no_questions": boolean, "question_count": number, "blocking_count": number, "questions": [{"id": "Q1", "title": "...", "blocking": true, "evidence": "path:line", "proposed_default": "..."}]}',
      '`question_count` and `blocking_count` describe the questions returned in this round; use an empty array and zero counts when `no_questions` is true.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  neoRefineAnswer(
    round,
    maxRounds,
    {
      casesFile = null,
      prdEnabled = false,
      deployEnabled = false,
      deployPlanFile = null,
      liveVerifyEnabled = true,
      hasLiveTestsDir = true,
    } = {},
  ) {
    const isFinal = round >= maxRounds;
    const casesNote = casesFile ? `\`${casesFile}\`` : '`Test Cases File` (default `.super-orch/runtime/live-verify-cases.md`)';
    const deployPlanNote = deployPlanFile
      ? `\`${deployPlanFile}\``
      : 'the deploy plan file declared by `## Deploy Plan` (default `.super-orch/runtime/deploy-plan.md`)';
    const deployReadOnlyNote = deployEnabled
      ? `Deploy plan sync: deployment is enabled — you MAY revise the deploy plan file ${deployPlanNote} (keep metadata and all 6 required H2 sections, env keys by name only, no plaintext credentials/URI secrets/token assignments, and deterministic health commands or AI Check with AiDiagnose; production/high-risk requires Gate: gated and RequireCleanTree: true) and keep \`## Deploy Plan\` in \`.super-orch/runtime/plan.md\` consistent.`
      : '';
    const allowedEditTargets = ['.super-orch/runtime/plan.md'];
    if (liveVerifyEnabled) allowedEditTargets.push('the independent live cases file');
    if (prdEnabled) allowedEditTargets.push('(when needed) `.super-orch/runtime/prd.md`');
    if (deployEnabled) allowedEditTargets.push(`(when needed) the deploy plan file ${deployPlanNote}`);
    const allowedTargetsText =
      allowedEditTargets.length <= 2
        ? allowedEditTargets.join(' and ')
        : `${allowedEditTargets.slice(0, -1).join(', ')}, and ${allowedEditTargets.at(-1)}`;
    return [
      `Plan Alignment Round ${round}/${maxRounds}.`,
      'Read `.super-orch/runtime/plan.md` (especially `## Open Questions (Q&A)`) and inspect ONLY repository files referenced as evidence there; avoid rescanning unrelated files.',
      'Answer every open question inline in `## Open Questions (Q&A)` by its stable ID (e.g. `Q1: [RESOLVED] ...`). Preserve existing `[RESOLVED]` and `[AUTO-DEFAULT]` items and mark newly answered items `[RESOLVED]`.',
      liveVerifyEnabled
        ? 'Reconcile the plan with your answers: update `## Locked Plan` with the concrete, unambiguous step-by-step implementation checklist (no TODO/TBD placeholders), remove contradictions in `## Approach` / `## Scope & Files` / `## Replan Triggers`, ensure `## Verify Commands` has accurate local verification commands (or explicit `none`), and revise/lock `## Live Verification Plan` AND the independent ' + casesNote + ' so they match the actual codebase and test preconditions.'
        : 'Reconcile the plan with your answers: update `## Locked Plan` with the concrete, unambiguous step-by-step implementation checklist (no TODO/TBD placeholders), remove contradictions in `## Approach` / `## Scope & Files` / `## Replan Triggers`, and ensure `## Verify Commands` has accurate local verification commands (or explicit `none`).',
      ...(liveVerifyEnabled
        ? [
            'When revising/locking `## Live Verification Plan`, update its metadata (`Test Cases File`, multi-driver `Drivers` combination, `Affected Surfaces`, `Surface Exemptions`' + (hasLiveTestsDir ? ', and when `.super-orch/live-tests/` exists `Selected Suites`/`Suite Exemptions`' : '') + ') and synchronously revise the independent cases file: add/complete missed affected-surface E2E cases and compatible `Driver:` metadata (or an explicitly confirmed `Surface Exemptions` with concrete reason)' + (hasLiveTestsDir ? ', keep `Account:`/`Fixtures:`/`DataMode:`/`Promote:`/`Tier:` metadata valid (respect readonly account DataMode redlines, isolated-write non-empty `Teardown:`, registered `Fixtures:` IDs, execution order L0 Smoke -> L3 Delta -> L2 Branch/L3 Regression -> L1 Core)' : '') + ', and complete the machine-readable `## Required Human Inputs` env/manual checklist' + (hasLiveTestsDir ? ' (selected suite/account `envKeys` are merged automatically)' : '') + '. Never delete affected surfaces merely to simplify; coverage must remain at least one valid case per non-exempt affected surface.',
            'Lock readiness requires `liveCasesReady && liveCoverageReady` in addition to plan readiness: no cases-file path conflict/invalid/reserved path, no missing/unreadable cases file, no duplicate E2E IDs across inline/cases/Base Suite' + (hasLiveTestsDir ? '/Selected Suites' : '') + ', no invalid case `Surface:`/`Driver:` or credential-leak findings' + (hasLiveTestsDir ? ', no account `dataMode` redline violation or unregistered `Fixtures:` reference, no missing required `Selected Suites` (or valid `Suite Exemptions`)' : '') + ', and every affected surface covered or explicitly exempted.',
          ]
        : []),
      'If any blocking ambiguity remains, keep it `[OPEN]` and set `locked: false` with an accurate `open_count`. Only set `locked: true` when `open_count` is 0, no `[OPEN]` items remain, `## Locked Plan` is concrete, `## Verify Commands` is ready, and `## Live Verification Plan` (with the independent cases file, Required Human Inputs and coverage matrix) is ready (or explicitly `none`).',
      'If an unresolved blocking question requires an explicit human product/business/credential/test-account/environment/redline decision (cannot be resolved from the codebase), keep it `[OPEN]`, set `locked: false`, and set `needs_human: true`. Otherwise set `needs_human: false`.',
      isFinal
        ? 'This is the final alignment round—resolve all remaining ambiguities you can from the repository, set `locked: true` only when completely ready, or set `needs_human: true` if human input is required.'
        : 'Set `locked: true` if no blocking ambiguities remain and implementation can start immediately.',
      ...(prdEnabled
        ? [
            'PRD sync: you MAY refine `.super-orch/runtime/prd.md` business details and append an entry under `## 6. 变更记录` when answers refine business rules, interaction/UI expectations, or acceptance criteria; keep it pure-business with its exact 6 sections, no unresolved placeholders, and no plaintext credentials. Any material change to core business rules or UI interaction MUST set `needs_human: true` for explicit human confirmation.',
          ]
        : []),
      ...(deployReadOnlyNote ? [deployReadOnlyNote] : []),
      `Do NOT modify business source code—only update ${allowedTargetsText}.`,
    ].join(' ');
  },

  coderImplement({ steeringNotes = [], activeSteering = null } = {}) {
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Read `.super-orch/runtime/plan.md` and strictly implement every item in `## Locked Plan`.',
      ...(steeringContext ? [steeringContext] : []),
      'Follow existing repository conventions and formatting. Do not touch unrelated files or leave placeholder TODOs.',
      'Efficiency: batch independent reads/searches in parallel in the same turn, prefer dedicated read/grep/glob tools over single-file shell cat/sed calls, consolidate multiple edits per file, work domain-by-domain on multi-surface tasks (e.g. Backend/SDK -> Web -> Mobile), avoid running package install unless dependencies changed, and do not mix PowerShell cmdlets into bash commands.',
      'If you hit any condition in `## Replan Triggers` or discover a fundamental mismatch between the plan and actual codebase (missing API, incompatible constraint, required scope expansion), DO NOT hack around it or weaken tests—write the exact blocker facts to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own standalone line so Neo can revise the plan. When completing normally, do NOT create `.super-orch/runtime/blocker.md` and do NOT mention the token `NEED_REPLAN` in your summary.',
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
    const resolvedDeltaFile = deltaFile || active?.deltaFile || `.super-orch/runtime/btw-delta-${resolvedSeq}.md`;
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
      `Read \`${resolvedDeltaFile}\` (the incremental change package), \`.super-orch/runtime/plan.md\` (especially \`## Locked Plan\` and \`## Verify Commands\`), and inspect the existing workspace code before editing.`,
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
      'Efficiency: batch independent reads/searches in parallel in the same turn, prefer dedicated read/grep/glob tools over single-file shell cat/sed calls, consolidate multiple edits per file, work domain-by-domain on multi-surface tasks (e.g. Backend/SDK -> Web -> Mobile), avoid running package install unless dependencies changed, and do not mix PowerShell cmdlets into bash commands.',
      'If you hit any condition in `## Replan Triggers` or discover a fundamental mismatch between the plan and actual codebase (missing API, incompatible constraint, required scope expansion), DO NOT hack around it or weaken tests—write the exact blocker facts to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own standalone line so Neo can revise the plan. When completing normally, do NOT create `.super-orch/runtime/blocker.md` and do NOT mention the token `NEED_REPLAN` in your summary.',
      'Run ONLY fast, targeted checks for the files/tests you actually changed (e.g. a single test file or syntax check). Do NOT run the full `## Verify Commands` suite yourself—the harness automatically runs it once right after your turn finishes.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  coderFix({ steeringNotes = [], activeSteering = null, casesFile = null } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Read the current `.super-orch/runtime/review-*.md` finding file, `.super-orch/runtime/plan.md`, and the related diff; inspect repo source files as needed.',
      'Fix all requested blocking issues and worthwhile recommended improvements, keeping changes minimal and consistent with existing code style.',
      'Efficiency: batch independent reads/edits in parallel, prefer dedicated read/grep/glob tools over shell cat/sed, and do not mix PowerShell cmdlets into bash commands.',
      `Do not edit protected harness inputs (including \`.super-orch/runtime/plan.md\`, review files, and ${casesNote}).`,
      ...(steeringContext ? [steeringContext] : []),
    ].join(' ');
  },

  coderFixVerify(attempt, maxRetries, stageLabel, { steeringNotes = [], activeSteering = null } = {}) {
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      `Verification failed after ${stageLabel} (auto-fix attempt ${attempt}/${maxRetries}).`,
      'Read `.super-orch/runtime/verify-error.log` and `.super-orch/runtime/plan.md`, diagnose the root cause, and fix the code so verification passes.',
      ...(steeringContext ? [steeringContext] : []),
      'Do not weaken tests or bypass checks unless the plan explicitly says to.',
      'Run ONLY the failed check or targeted tests for the files you changed; do NOT re-run the full `## Verify Commands` suite yourself—the harness re-runs it automatically right after your turn.',
      'If the failure proves an assumption in `.super-orch/runtime/plan.md` is invalid, write the concrete root cause to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own line instead of hacking around it. When fixed normally, do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  neoReplan({ stageLabel, triggerReason, canRollback, prdEnabled = false }) {
    const extraReviewInputs = (() => {
      const m = String(stageLabel || '').match(/^fix_(\d+)$/);
      if (m) {
        const round = Number(m[1]);
        const inputs = [`.super-orch/runtime/review-${round}.md`, `.super-orch/runtime/fix-${round}-response.md (if present)`];
        if (round > 1) inputs.push(`.super-orch/runtime/review-${round - 1}.md`);
        return `Also read ${inputs.join(', ')} to see the exact review finding(s) that triggered this blocker.`;
      }
      if (stageLabel === 'self_review') {
        return 'Also read `.super-orch/runtime/self.diff` and `.super-orch/runtime/self-review.md` (if present).';
      }
      return '';
    })();
    return [
      `Execution hit a blocker during stage \`${stageLabel}\` (${triggerReason}).`,
      'Read `.super-orch/runtime/plan.md`, `.super-orch/runtime/replan-context.diff`, and if present `.super-orch/runtime/verify-error.log` and `.super-orch/runtime/blocker.md` (inspect repo source files as needed).',
      extraReviewInputs,
      'Diagnose whether the failure is a plan/assumption flaw, a wrong coding path, or an external/human blocker.',
      'Choose `PATCH_PLAN` (keep current code and revise `.super-orch/runtime/plan.md`), `ROLLBACK_AND_REPLAN` (' +
        (canRollback
          ? 'discard current stage edits cleanly via git rollback and restart with a revised `.super-orch/runtime/plan.md`'
          : 'workspace rollback unavailable; prefer PATCH_PLAN unless human intervention is required') +
        '), or `ABORT_TO_HUMAN` (missing credentials, broken external environment, or product decision needed).',
      'For `PATCH_PLAN` or `ROLLBACK_AND_REPLAN`, update `.super-orch/runtime/plan.md` (`## Locked Plan`, and if needed `## Scope & Files` / `## Verify Commands`) and append a short entry under `## Replan Log`.',
      ...(prdEnabled
        ? [
            'You MAY also apply small boundary corrections to `.super-orch/runtime/prd.md` (keeping its pure-business 6 sections and appending any change under `## 6. 变更记录`) when choosing `PATCH_PLAN` or `ROLLBACK_AND_REPLAN` to keep business boundaries aligned; never touch business source code or other files.',
          ]
        : []),
      prdEnabled
        ? 'Do NOT edit business source code—only update `.super-orch/runtime/plan.md` (and optionally `.super-orch/runtime/prd.md` as allowed above) and return the JSON decision.'
        : 'Do NOT edit business source code—only update `.super-orch/runtime/plan.md` and return the JSON decision.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  coderResumeAfterReplan({ stageLabel, decision }) {
    const stageContract = (() => {
      const m = String(stageLabel || '').match(/^fix_(\d+)$/);
      if (m) {
        const round = Number(m[1]);
        return `Also read \`.super-orch/runtime/review-${round}.md\`, keep fixing any non-conflicting review items under the revised plan, do NOT edit protected \`.super-orch/runtime/review-*.md\` or \`.super-orch/runtime/plan.md\`, and rewrite \`.super-orch/runtime/fix-${round}-response.md\` listing every item as \`- [fixed|not_fixed|conflict] <ID> — <files changed / reason>\`.`;
      }
      if (stageLabel === 'self_review') {
        return 'Also read `.super-orch/runtime/self.diff`, do NOT edit protected `.super-orch/runtime/plan.md`, `.super-orch/runtime/review-*.md`, or `.super-orch/runtime/self.diff`, and rewrite `.super-orch/runtime/self-review.md` (`## Findings`, `## Fixes Applied`, `## Not Changed (Rationale)`).';
      }
      return '';
    })();
    return [
      `Neo has revised the plan after a blocker in stage \`${stageLabel}\` (decision: ${decision}).`,
      'You are starting a FRESH coding session.',
      'Read `.super-orch/runtime/plan.md` (updated `## Locked Plan` and `## Replan Log`) and `.super-orch/runtime/replan-handoff.md`.',
      stageContract,
      'Implement the revised plan cleanly so all verification commands pass.',
      'If another fundamental blocker arises, write it to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ]
      .filter(Boolean)
      .join(' ');
  },

  coderContinueAfterInterrupt({ stageLabel, reason, freshSession }) {
    if (freshSession) {
      return [
        `The previous coding session stalled during \`${stageLabel}\` (${reason}) and was replaced by a FRESH session.`,
        'Read `.super-orch/runtime/plan.md` and inspect current workspace changes (`git status` / `git diff`) to see what has already been implemented.',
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
    liveVerifyEnabled = true,
    hasLiveTestsDir = true,
  } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the `Test Cases File` (default `.super-orch/runtime/live-verify-cases.md`)';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'You are starting a FRESH independent code self-review session.',
      liveVerifyEnabled
        ? 'Read `.super-orch/runtime/plan.md` (especially `## Locked Plan`, `## Live Verification Plan`, and `## Verify Commands`), `.super-orch/runtime/change-manifest.json` (if present — prefer it to locate changed files/verify summary instead of rescanning the whole repo), `.super-orch/runtime/self.diff`, and the independent live cases file ' + casesNote + ' (when Live Verification Plan is enabled).'
        : 'Read `.super-orch/runtime/plan.md` (especially `## Locked Plan` and `## Verify Commands`), `.super-orch/runtime/change-manifest.json` (if present — prefer it to locate changed files/verify summary instead of rescanning the whole repo), and `.super-orch/runtime/self.diff`.',
      ...(steeringContext ? [steeringContext] : []),
      `Shared blocking rubric (aligned with Audit 1): ${AUDIT_BLOCKING_RUBRIC}`,
      'Treat passing verify as a prerequisite ONLY, never as proof of self-review pass. Critically inspect every changed file against all 6 rubric dimensions; mark any item you cannot prove satisfied as `[blocking]` instead of skipping.',
      ...(prdEnabled
        ? [
            'Requirement compliance audit: compare the implementation in `.super-orch/runtime/self.diff` against `.super-orch/runtime/prd.md`—verify core business logic/rules, interaction state feedback, and business boundary handling match the PRD; record any deviation in `.super-orch/runtime/self-review.md` as a Finding with `path:line`, `[blocking]`/`[recommended]`, and suggested fix. Do NOT edit `.super-orch/runtime/prd.md` (protected read-only business source).',
          ]
        : []),
      ...(liveVerifyEnabled
        ? [
            'Live verification drift check (when a Live Verification Plan exists): compare the actual `.super-orch/runtime/self.diff` affected surfaces against `Affected Surfaces` (including any Android/Web/Desktop files added outside the plan), check every new/modified route, Android Activity, UI label/control, assertion, and data precondition has a matching E2E case, check existing E2E Steps/Assertions are not stale after implementation changes, and check `Required Human Inputs` are still accurate.' +
              (hasLiveTestsDir
                ? ' When `.super-orch/live-tests/` exists, also verify L0-L3 suite selection (`Selected Suites`/`Suite Exemptions`), `Account:`/`DataMode:` redlines, `Fixtures:` manifest registration, and `Promote:`/`Tier:` annotations remain valid.'
                : '') +
              ' Report cases-file drift/cases file findings in `.super-orch/runtime/self-review.md` with stable ID, `path:line`, `[blocking]`/`[recommended]`, and suggested fix; do NOT edit the cases file itself.',
          ]
        : []),
      'Directly fix any real defects you find in the codebase. Do not make cosmetic churn if code is already correct. Run ONLY targeted checks for files you actually edited (do NOT run the full `## Verify Commands` suite before or after editing—the harness runs it automatically once right after your turn when code changed).',
      'Write a concise `.super-orch/runtime/self-review.md` with sections `## Findings` (each with structured fields `{id, blocking, file, evidence, test}` plus `path:line` and `[blocking]`/`[recommended]` severity), `## Fixes Applied` (what changed and why), and `## Not Changed (Rationale)` (suspicious findings intentionally left as-is).',
      `Do NOT edit \`.super-orch/runtime/plan.md\`${liveVerifyEnabled ? ', the independent live cases file' : ''}, \`.super-orch/runtime/review-*.md\`, or \`.super-orch/runtime/self.diff\`—they are protected harness inputs.${prdEnabled ? ' `.super-orch/runtime/prd.md` is also protected and must not be edited.' : ''}`,
    ].join(' ');
  },

  neoAudit({ casesFile = null, prdEnabled = false, steeringNotes = [], activeSteering = null, liveVerifyEnabled = true, hasLiveTestsDir = true } = {}) {
    return CORE_PROMPTS.neoAudit1({ casesFile, prdEnabled, steeringNotes, activeSteering, liveVerifyEnabled, hasLiveTestsDir });
  },

  neoAudit1({ casesFile = null, prdEnabled = false, steeringNotes = [], activeSteering = null, liveVerifyEnabled = true, hasLiveTestsDir = true } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the `Test Cases File` (default `.super-orch/runtime/live-verify-cases.md`)';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Perform Audit 1 (deep engineering review) of the implementation.',
      'Read `.super-orch/runtime/plan.md`, `.super-orch/runtime/change-manifest.json` (if present — prefer it for changed-file/verify/shard lookup before broad repo searches), `.super-orch/runtime/review-1.diff`, and `.super-orch/runtime/self-review.md` if present (especially `## Not Changed (Rationale)` for deferred risks; inspect surrounding repo files if needed for context).' +
        (liveVerifyEnabled ? ' When a Live Verification Plan exists, also read the independent live cases file ' + casesNote + ' (including `## Required Human Inputs` and `## Test Cases`).' : ''),
      ...(steeringContext ? [steeringContext] : []),
      'Review the `# Diff Context` header carefully for pre-audit facts (Verify status, Scope Drift' + (liveVerifyEnabled ? ', Live verification coverage summary/surface drift' : '') + ', Dirty Start warnings, added-line hygiene hints). If the diff contains a `[TRUNCATED]` marker or lists shard files (e.g. `review-1-diff-*.patch` and `review-1-diff-index.md`), read ALL listed shards / omitted files before deciding — NEVER approve with unreviewed changed files.',
      `Shared blocking rubric: ${AUDIT_BLOCKING_RUBRIC}`,
      'Check correctness against `## Locked Plan`, logic bugs, concurrency/lifecycle/memory issues, security, edge cases, and meaningful optimizations.',
      ...(prdEnabled
        ? [
            'Requirement compliance audit: read `.super-orch/runtime/prd.md` and verify the implementation against its core business logic/rules, interaction state feedback, UI expectations, and business boundaries; record every deviation as a Finding in `.super-orch/runtime/review-1.md` with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete suggested fix. Do NOT edit `.super-orch/runtime/prd.md`.',
          ]
        : []),
      ...(liveVerifyEnabled
        ? [
            'Audit the live cases file against the actual diff: (1) `Affected Surfaces` matches all surfaces actually changed by the diff (flag plan-outside Android/Web/Desktop changes); (2) every new/modified route, Activity, control label, assertion, or data precondition has a corresponding E2E case; (3) existing E2E steps/assertions are not stale; (4) `Required Human Inputs` remain accurate; ' +
              (hasLiveTestsDir
                ? '(5) when `.super-orch/live-tests/` exists, `Selected Suites`/`Suite Exemptions` cover scope-matched L1/L2/L3 suites, `Account:`/`DataMode:` redlines hold, `Fixtures:` are registered, isolated-write cases have Teardown, and `Promote:`/`Tier:` metadata is consistent; (6) '
                : '(5) ') +
              'every issue is a finding with a stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete suggested fix in `.super-orch/runtime/review-1.md`. Do NOT edit the cases file.',
          ]
        : []),
      'Write your structured findings to `.super-orch/runtime/review-1.md` grouped into `## Blocking Issues`, `## Recommended Improvements`, `## Coverage` (explicitly listing `Reviewed Files` and `Unreviewed Files`, which must be `none` before approving), and `## Verdict`. Every finding MUST have a stable ID (`B1`, `B2`... for blocking; `R1`, `R2`... for recommended), a severity tag `[blocking]` or `[recommended]`, a `path:line` location, observed vs expected behavior/impact, and a concrete suggested fix.',
      'JSON verdict counts MUST match `.super-orch/runtime/review-1.md`: `blocking_count` = number of Blocking Issues entries; `action_items_count` = total entries in Blocking Issues + Recommended Improvements (0 when none); `key_issues` = up to 6 concise ID + `path:line`-tagged bullets; `summary` = 1-2 sentences. `verdict` = `APPROVE` ONLY when `blocking_count` is 0 and no further Neo review is needed; otherwise `RE_REVIEW`.',
      'Set `needs_human: true` ONLY when a blocking item requires an explicit human product/business/credential decision that cannot be resolved from the repository (explain it in `.super-orch/runtime/review-1.md`); otherwise set `needs_human: false`.',
      `Do NOT edit business source code or protected \`.super-orch/runtime\` inputs${liveVerifyEnabled ? ' including the cases file' : ''}—only write \`.super-orch/runtime/review-1.md\`.`,
      'Finish with a JSON object matching the schema: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixAudit1({ casesFile = null, steeringNotes = [], activeSteering = null, liveVerifyEnabled = true } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Read `.super-orch/runtime/review-1.md`, `.super-orch/runtime/plan.md`, `.super-orch/runtime/change-manifest.json` (if present — avoid broad repo scans when already listed), and `.super-orch/runtime/review-1.diff` (inspect repo source files as needed).' +
        (liveVerifyEnabled ? ' If the review explicitly requests a cases-file update, also read ' + casesNote + '.' : ''),
      ...(steeringContext ? [steeringContext] : []),
      'Fix all Blocking Issues (`B*`) and worthwhile Recommended Improvements (`R*`) listed in `.super-orch/runtime/review-1.md`.',
      ...(liveVerifyEnabled
        ? [
            'Only when `.super-orch/runtime/review-1.md` explicitly contains a finding pointing at the cases file with an explicit update request may you update ONLY the requested region of ' + casesNote + ', do not weaken/delete affected-surface coverage, and record `cases-updated` in `.super-orch/runtime/fix-1-response.md`. Otherwise do NOT modify the cases file (it is protected and will be restored).',
          ]
        : []),
      'Keep changes minimal, clean, and consistent with existing code style. Run ONLY targeted checks for the items you changed; do NOT run the full `## Verify Commands` suite yourself—the harness runs it once right after your turn.',
      'Do NOT edit `.super-orch/runtime/review-1.md`, `.super-orch/runtime/review-1.diff`, or `.super-orch/runtime/plan.md`; they are protected harness inputs.',
      `Write \`.super-orch/runtime/fix-1-response.md\` listing every review item by its stable ID as \`- [fixed|not_fixed|conflict] B1 — <files changed / reason> | regression-test: <test file/name> | adjacent-branch-check: <what sibling branch was checked>\` so Audit 2 can verify your work${liveVerifyEnabled ? ' (include a `cases-updated` item when the cases file was legitimately updated)' : ''}. Do NOT mark a blocking finding \`[fixed]\` without adding/updating a targeted regression test (or explicitly explaining why a test is impossible). Check sibling conditional branches in every modified function before finishing.`,
      'If any requested fix conflicts fundamentally with `.super-orch/runtime/plan.md` or codebase constraints, write the conflict to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  neoAudit2({
    round = 2,
    prevReviewFile = `.super-orch/runtime/review-${round - 1}.md`,
    prevResponseFile = `.super-orch/runtime/fix-${round - 1}-response.md`,
    isFinalRound = true,
    casesFile = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
    liveVerifyEnabled = true,
    hasLiveTestsDir = true,
  } = {}) {
    const label = isFinalRound ? `Audit ${round} (incremental final review)` : `Audit ${round} (incremental review)`;
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      `Perform ${label}.`,
      `Read \`${prevReviewFile}\`, \`.super-orch/runtime/change-manifest.json\` (if present), \`.super-orch/runtime/review-${round}.diff\`, \`${prevResponseFile}\` (if present), and \`.super-orch/runtime/plan.md\`. Also read \`## Replan Log\` and \`.super-orch/runtime/replan-handoff.md\` (if present): if the plan changed after a replan, verify the diff still covers the revised \`## Locked Plan\`.`,
      ...(steeringContext ? [steeringContext] : []),
      ...(prdEnabled
        ? [
            'Requirement compliance audit: while verifying fixes and remaining issues, compare the diff against `.super-orch/runtime/prd.md` core business logic/rules, interaction/UI expectations, and business acceptance criteria; report any deviation as a remaining issue with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete fix. Do NOT edit `.super-orch/runtime/prd.md`.',
          ]
        : []),
      ...(liveVerifyEnabled
        ? [
            `When a Live Verification Plan exists, also read ${casesNote} and any updated cases-file claim in \`${prevResponseFile}\`; check Affected Surfaces against actual diff surfaces (including Android/Web/Desktop files added outside the plan), that new/modified routes/Activities/controls/assertions/data preconditions have matching E2E cases, existing E2E steps/assertions are not stale, and \`Required Human Inputs\` remain accurate.` +
              (hasLiveTestsDir
                ? ' When `.super-orch/live-tests/` exists, verify `Selected Suites`/`Suite Exemptions` coverage, `Account:`/`DataMode:` redlines, `Fixtures:` registration, isolated-write Teardown, and `Promote:`/`Tier:` annotations.'
                : '') +
              ' Report drift as findings with stable ID, `path:line`, `[blocking]`/`[recommended]`, and suggested fix; do NOT edit the cases file.',
          ]
        : []),
      'The diff file header states the actual range, pre-audit notes, any shard/index files, and any missing response IDs. If it says the diff is a full diff (not incremental) or contains a `[TRUNCATED]` marker, read ALL listed shards / omitted files directly via `git diff` / file reads before deciding and report `Reviewed Files` / `Unreviewed Files`.',
      `Verify that every blocking issue ID from Audit ${round - 1} (and every \`[fixed]\` claim in \`${prevResponseFile}\`) is properly fixed without introducing regressions.${liveVerifyEnabled ? ` If \`${prevResponseFile}\` claims \`cases-updated\`, verify the cases file change is consistent and still covers all affected surfaces.` : ''}`,
      `Write your findings to \`.super-orch/runtime/review-${round}.md\` with sections \`## Verification of Audit ${round - 1} Fixes\`, \`## Remaining Issues\`, and \`## Verdict\`. Every remaining issue MUST have a stable ID (\`B${round}-1\`, \`R${round}-1\`...), \`[blocking]\` or \`[recommended]\`, a \`path:line\` location, observed vs expected behavior/impact, and a concrete fix.`,
      `JSON verdict counts MUST match \`.super-orch/runtime/review-${round}.md\`: \`blocking_count\` = remaining \`[blocking]\` entries in \`## Remaining Issues\`; \`action_items_count\` = total remaining entries in \`## Remaining Issues\` (0 if none); \`key_issues\` = up to 6 concise ID + \`path:line\`-tagged bullets; \`summary\` = 1-2 sentences. Use \`APPROVE\` ONLY when \`blocking_count\` is 0 and no actionable issue remains; otherwise \`RE_REVIEW\`.`,
      'Set `needs_human: true` ONLY when a remaining issue requires an explicit human product/business/credential decision that cannot be resolved from repository evidence; otherwise set `needs_human: false`.',
      `Do NOT edit business source code or protected \`.super-orch/runtime\` inputs${liveVerifyEnabled ? ' including the cases file' : ''}—only write \`.super-orch/runtime/review-${round}.md\`.`,
      'Finish with a JSON object matching the schema: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixAudit2({ round = 2, casesFile = null, steeringNotes = [], activeSteering = null, liveVerifyEnabled = true, compactSession = false } = {}) {
    const prevReviews = Array.from({ length: round }, (_, idx) => `.super-orch/runtime/review-${idx + 1}.md`).join(', ');
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      compactSession
        ? `You are starting a COMPACT fresh fix session (Round ${round}) to save context tokens. Read ONLY \`.super-orch/runtime/review-${round}.md\`, \`.super-orch/runtime/change-manifest.json\` (if present), \`.super-orch/runtime/review-${round}.diff\`, and \`.super-orch/runtime/plan.md\` — do NOT scan unrelated files.`
        : `Read \`.super-orch/runtime/review-${round}.md\` and \`.super-orch/runtime/plan.md\` (only open earlier review files if a finding explicitly references an unresolved prior ID; prefer \`.super-orch/runtime/change-manifest.json\` if present for changed-file lookup).`,
      'Apply only the remaining fixes requested there, prioritizing `[blocking]` items.',
      ...(steeringContext ? [steeringContext] : []),
      ...(liveVerifyEnabled
        ? [
            'Only when the corresponding review file explicitly contains a finding pointing at the cases file with an explicit update request may you update ONLY the requested region of ' + casesNote + '; do not weaken/delete affected-surface coverage, and record `cases-updated` in `.super-orch/runtime/fix-' + round + '-response.md`. Otherwise do NOT modify the cases file (it is protected and will be restored).',
          ]
        : []),
      'Keep changes surgical and run ONLY targeted checks for the items you changed; do NOT run the full `## Verify Commands` suite yourself—the harness runs it once right after your turn.',
      `Do NOT edit ${prevReviews}, \`.super-orch/runtime/review-${round}.diff\`, or \`.super-orch/runtime/plan.md\`; they are protected harness inputs.`,
      `Write \`.super-orch/runtime/fix-${round}-response.md\` listing each requested item by its stable ID as \`- [fixed|not_fixed|conflict] <ID> — <files changed / reason> | regression-test: <test file/name> | adjacent-branch-check: <sibling branch checked>\`${liveVerifyEnabled ? ' (include a `cases-updated` item if the cases file was legitimately updated)' : ''}. Do NOT close a blocking finding as \`[fixed]\` without a targeted regression test (or explicit justification).`,
      'If any requested fix conflicts fundamentally with `.super-orch/runtime/plan.md` or codebase constraints, write the conflict to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own line. Otherwise do NOT mention `NEED_REPLAN`.',
    ].join(' ');
  },

  coderGenerateReport({
    casesFile = null,
    promoteSummary = null,
    suiteSelection = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
    liveVerifyEnabled = true,
    hasLiveTestsDir = true,
    reusedSyncPrdSession = false,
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
      'Write a clean, human-readable development report in Simplified Chinese to `.super-orch/runtime/report.md`.',
      reusedSyncPrdSession
        ? 'Reuse the repository/plan/PRD context already loaded in this session, and read `.super-orch/runtime/summary.md`, `.super-orch/runtime/final-stat.txt`, and any existing `.super-orch/runtime/self-review.md` / `.super-orch/runtime/fix-*-response.md` / `.super-orch/runtime/review-*.md` / `.super-orch/runtime/replan-handoff.md`' + (liveVerifyEnabled ? ' / `.super-orch/runtime/e2e-report.md` / `.super-orch/runtime/live-fix-response.md` / `.super-orch/runtime/review-post-live.md` / `.super-orch/runtime/fix-post-live-response.md`' : '') + ' as needed.'
        : 'Read `.super-orch/runtime/plan.md`, `.super-orch/runtime/summary.md`, `.super-orch/runtime/final-stat.txt`' + (liveVerifyEnabled ? ', ' + casesNote : '') + ', and any existing `.super-orch/runtime/self-review.md` / `.super-orch/runtime/fix-*-response.md` / `.super-orch/runtime/review-*.md` / `.super-orch/runtime/replan-handoff.md`' + (liveVerifyEnabled ? ' / `.super-orch/runtime/e2e-report.md` / `.super-orch/runtime/live-fix-response.md` / `.super-orch/runtime/review-post-live.md` / `.super-orch/runtime/fix-post-live-response.md`' : '') + '.',
      ...(prdEnabled
        ? [
            'Product documentation reference: read `.super-orch/runtime/prd.md` and summarize requirement compliance under `## 4. 验证与审计结论` (implemented behavior vs PRD business rules and acceptance criteria). Do not add your own PRD link line or duplicate `.super-orch/runtime/prd.md` content; the harness will prepend the published PRD link at the top of the report. `.super-orch/runtime/prd.md` is strictly read-only.',
          ]
        : []),
      'Distill ONLY final outcomes and decisions—omit intermediate Q&A chatter and already-resolved draft noise (if `## Replan Log` exists, summarize key pivots under `## 2. 关键设计决策`).',
      'If `.super-orch/runtime/summary.md` reports a `Review Unresolved Warning` (final audit still `RE_REVIEW` after final fixes, not re-audited), explicitly call it out under `## 5. 已知限制与后续待办`.',
      liveVerifyEnabled
        ? 'Under `## 4. 验证与审计结论`, summarize the sanitized Stage 7 Live Verification outcome (affected surfaces/cases coverage, driver/account DataMode compliance, drivers used, pass rate/case counts, live_fix rounds/triage decisions, post-live incremental audit and fix_post_live conclusion, including skipped when not applicable) alongside static verification and audit results.' +
          (hasLiveTestsDir
            ? ' Also mention the independent cases file path, L0-L3 suite selection tiers, and pre-implement input gate status (key names/status only). Include a distinct “测试资产沉淀清单” paragraph listing promoted cases (tier/id/target `.super-orch/live-tests/` file), core additions requiring human `git diff` review, promoted/routed-local/deduped fixtures, skipped secret/duplicate counts, and remind that promoted changes remain uncommitted in the working tree for human review.'
            : ' Also mention the independent cases file path and pre-implement input gate status (key names/status only).') +
          ' NEVER include credentials, private data, raw screenshots, or secret values—only sanitized conclusions and artifact paths; never copy values from `.super-orch/runtime/live-inputs.local.env` or `.super-orch/live-tests/local/`.'
        : 'Under `## 4. 验证与审计结论`, summarize static verification and audit results clearly (note that Live Verification was skipped/disabled if relevant). NEVER include credentials, private data, or secret values—only sanitized conclusions and artifact paths.',
      ...(promotionContext ? [promotionContext] : []),
      ...(steeringContext
        ? [
            steeringContext,
            'Under `## 2. 关键设计决策`, summarize any mid-run `/super-orch-btw` steering changes recorded in `.super-orch/runtime/summary.md` (change IDs, change types, rebuilt route) when present.',
          ]
        : []),
      'Use these exact 5 headings:',
      '`## 1. 背景与目标`, `## 2. 关键设计决策`, `## 3. 代码改动清单`, `## 4. 验证与审计结论`, `## 5. 已知限制与后续待办`.',
      `STRICTLY READ-ONLY for business source code and protected \`.super-orch/runtime\`${hasLiveTestsDir ? '/`.super-orch/live-tests/`' : ''} inputs${liveVerifyEnabled ? ' including the independent cases file' : ''}—only write \`.super-orch/runtime/report.md\`.`,
    ].join(' ');
  },

  coderDeployAiCheck({
    aiCheck = '',
    metadata = {},
    target = null,
    commit = null,
    branch = null,
    planFileRel = null,
    deploySteps = [],
    healthSteps = [],
  } = {}) {
    const stepSummary = (steps) =>
      (Array.isArray(steps) ? steps : [])
        .map((step, idx) => {
          const tail = String(step?.tail || step?.stdout || step?.stderr || '').replace(/\s+/g, ' ').slice(-400);
          return `#${idx + 1} ${step?.ok ? 'PASS' : 'FAIL'} (exit=${step?.exitCode ?? 'n/a'}) ${String(step?.command || '').split(/\r?\n/)[0]}${tail ? ` :: ${tail}` : ''}`;
        })
        .join(' | ') || 'none';
    return [
      'Perform a STRICTLY READ-ONLY AI health check for the deployed target.',
      `Deploy plan: \`${planFileRel || '.super-orch/runtime/deploy-plan.md'}\`. Target environment: ${metadata.environment || target || 'unspecified'}; branch: ${branch || 'n/a'}; commit: ${commit || 'n/a'}.`,
      `AI Check requirement: ${aiCheck || '(not specified)'}`,
      `Deterministic deploy step results: ${stepSummary(deploySteps)}`,
      `Deterministic health check results: ${stepSummary(healthSteps)}`,
      'STRICTLY READ-ONLY: do NOT modify, create, or delete ANY repository file, do NOT run deploy/rollback commands, do NOT retry or auto-fix code, and do not touch `.super-orch/runtime/` files. Only inspect existing read-only evidence if needed.',
      'Return a concise JSON object: `{"ok": true|false, "summary": "...", "issues": ["..."]}` (fail closed if evidence shows failure; never include secrets).',
    ].join(' ');
  },

  coderDeployDiagnose({
    failedStage = 'deploy',
    failedCommand = null,
    exitCode = null,
    timedOut = false,
    errors = [],
    metadata = {},
    target = null,
    commit = null,
    branch = null,
    planFileRel = null,
    deploySteps = [],
    healthSteps = [],
  } = {}) {
    const stepSummary = (steps) =>
      (Array.isArray(steps) ? steps : [])
        .map((step, idx) => {
          const tail = String(step?.tail || step?.stdout || step?.stderr || '').replace(/\s+/g, ' ').slice(-400);
          return `#${idx + 1} ${step?.ok ? 'PASS' : 'FAIL'} (exit=${step?.exitCode ?? 'n/a'}) ${String(step?.command || '').split(/\r?\n/)[0]}${tail ? ` :: ${tail}` : ''}`;
        })
        .join(' | ') || 'none';
    return [
      'Provide a STRICTLY READ-ONLY failure diagnosis for a failed deployment/health check.',
      `Deploy plan: \`${planFileRel || '.super-orch/runtime/deploy-plan.md'}\`. Target environment: ${metadata.environment || target || 'unspecified'}; branch: ${branch || 'n/a'}; commit: ${commit || 'n/a'}.`,
      `Failed stage: ${failedStage}; failed command: ${failedCommand || 'n/a'}; exit code: ${exitCode ?? 'n/a'}; timedOut: ${Boolean(timedOut)}.`,
      `Errors: ${Array.isArray(errors) && errors.length > 0 ? errors.join(' ; ') : 'none'}`,
      `Deploy step results: ${stepSummary(deploySteps)}`,
      `Health check results: ${stepSummary(healthSteps)}`,
      'STRICTLY READ-ONLY: do NOT modify, create, or delete ANY repository file, do NOT run deploy/rollback commands, do NOT edit code or automatically retry, and do not touch `.super-orch/runtime/` files. The harness never auto-fixes or auto-rolls back after failure.',
      'Return a concise JSON object: `{"summary": "...", "rootCause": "...", "suggestion": "...", "issues": ["..."]}` (never include secrets).',
    ].join(' ');
  },
};
