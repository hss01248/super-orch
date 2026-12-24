import { formatSteeringPromptContext } from './core.mjs';

export const LIVE_PROMPTS = {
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
    workspaceDir = null,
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
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the `Test Cases File` (default `.super-orch/runtime/live-verify-cases.md`)';
    const resumeInstruction =
      Array.isArray(skipPassedCases) && skipPassedCases.length > 0
        ? `Previous run was paused by ENV_BLOCKED after passing these cases (passedCases: ${skipPassedCases.join(', ')}). Keep them in passed_cases without redoing them; prioritize continuing from pending/blocked cases: ${pendingCases.join(', ') || '(all remaining cases)'}. ${pendingNote}`
        : Array.isArray(previouslyFailedCases) && previouslyFailedCases.length > 0
          ? `Code was changed after previous FAIL. You MUST re-test these previously failed cases: ${previouslyFailedCases.join(', ')}, plus regression coverage of related core cases. Do not skip them.${pendingNote ? ` ${pendingNote}` : ''} (previouslyFailedCases)`
          : pendingNote || 'Run the full ## Live Verification Plan case set across every Affected Surface.';
    return [
      `Execute Stage 7 real-environment Live Verify (attempt ${attempt}${phase === 'final_verify' ? ', final confirmation after post-live fixes' : ''}).`,
      ...(workspaceDir
        ? [
            `Current workspace root (BUILD AND INSTALL FROM HERE; NEVER read/build/install artifacts from another checkout or main repo path): \`${workspaceDir}\`.`,
          ]
        : []),
      `Read \`.super-orch/runtime/plan.md\` (especially \`## Live Verification Plan\`, \`Test Cases File\`, \`## Affected Surfaces\`, \`## Surface Exemptions\`, \`## Target & Preconditions\`, \`## Test Data Scope & Forbidden Actions\`, \`## Base Suite\`, \`Selected Suites\` and \`Suite Exemptions\`) AND the independent cases file ${casesNote} (its \`## Required Human Inputs\` and \`## Test Cases\` with \`Surface:\`/\`Driver:\`/\`Account:\`/\`Fixtures:\`/\`DataMode:\`/\`Promote:\`/\`Tier:\` metadata) and inspect repo source/logs as needed.`,
      ...(prdEnabled
        ? [
            'PRD acceptance expectations: read `.super-orch/runtime/prd.md` (especially `## 4. 关键交互与 UI 设计` and `## 5. 业务验收标准`) and include its UI/interaction states, feedback, and business acceptance expectations in real-environment verification and assertions; `.super-orch/runtime/prd.md` is strictly read-only.',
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
      `4) Android: operate the target emulator/device through \`adb\` using the plan's \`adb_serial\`${adbSerial ? ` (${adbSerial})` : ''} and package${androidPackage ? ` \`${androidPackage}\`` : ''}. You MUST build the CURRENT workspace APK this round (use the plan build command or detect \`gradlew assembleDebug\`/\`gradlew.bat assembleDebug\`), install it on the target serial (e.g. \`adb -s <serial> install -r <apk>\`), launch the app/Activity, and drive real App UI/network/persistence behavior via \`adb shell\`/uiautomator/screencap or the Orca driver. NEVER substitute PowerShell/curl requests to a server API for Android client end-to-end verification. Record concrete build/install/launch evidence in \`.super-orch/runtime/e2e-report.md\` (no secrets).`,
      '5) On QR-code login, captcha/verification code, 2FA, or DeskDive Local Confirm Gate: immediately stop operating and screenshot evidence under `.super-orch/runtime/e2e-artifacts/`, write the exact concrete `human_action` at the top of `.super-orch/runtime/e2e-report.md`, and return `status: ENV_BLOCKED` with `blocked_reason`, `human_action`, `passed_cases`, `pending_cases`, and `drivers_used` (preserving all drivers already used across attempts). NEVER try to bypass verification or read `.env`/secrets; required local input values and resolved `LIVE_ASSET_ROOT_*`/`LIVE_FIXTURE_*` paths are injected by the harness into the environment when needed and must never be printed into reports/logs.',
      `Guardrails: this stage is STRICTLY READ-ONLY for business source code and protected \`.super-orch/runtime\`/\`.super-orch/live-tests/\` files (\`plan.md\`, independent cases file, \`.super-orch/live-tests/fixtures/reference/\`, existing L0/L1 suites, \`review-*.md\`, etc.). Do not modify source or weaken checks/tests. Only write \`.super-orch/runtime/e2e-report.md\` and evidence under \`.super-orch/runtime/e2e-artifacts/\`. Passed cases carrying \`Promote: core|branch:<module>|regression[:<module>]\` (and candidate fixtures staged under \`.super-orch/runtime/live-fixtures-staging/\`) are deterministically promoted after Stage 7 PASS with 5 gates; \`Promote: none\` stays only in \`.super-orch/runtime/\`.`,
      'Efficiency: run independent pre-build steps in parallel when possible (e.g. backend/web sync+restart alongside Android debug APK build), group API setup/check/teardown steps into a single script per case instead of many tiny scripts, and chain `action + wait + snapshot/UI-dump` in one shell command to minimize single-step round trips. Keep shell commands compatible with your actual shell (do not emit PowerShell cmdlets inside bash).',
      `Case resumption strategy: ${resumeInstruction}${driversNote ? ` ${driversNote}` : ''}`,
      'Report contract (fail-closed): write `.super-orch/runtime/e2e-report.md` (when ENV_BLOCKED, put the concrete `human_action` at the top), and at BOTH the END of `.super-orch/runtime/e2e-report.md` AND the very end of your final reply output EXACTLY the same fenced JSON block:',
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
      'Read `.super-orch/runtime/plan.md` (especially `## Locked Plan` and `## Live Verification Plan`), ' + casesNote + ', `.super-orch/runtime/e2e-report.md`, and `.super-orch/runtime/live-fix-response.md` if present.',
      ...(guidance ? ['Also read `.super-orch/runtime/replan-handoff.md` and follow its localized guidance precisely; keep existing architecture and all non-conflicting code.'] : []),
      ...(steeringContext ? [steeringContext] : []),
      'Fix the actual implementation bugs so the failing E2E cases pass while keeping existing behavior and tests intact. Do NOT weaken tests, modify `.super-orch/runtime/plan.md`, the independent cases file, `.super-orch/runtime/e2e-report.md`, `.super-orch/live-tests/` protected assets, or review files; keep changes surgical. Required local input env values and resolved `LIVE_ASSET_ROOT_*`/`LIVE_FIXTURE_*` paths are injected by the harness for Stage 7; never print them into responses/logs. Only stage new candidate fixtures under `.super-orch/runtime/live-fixtures-staging/` when a task explicitly needs promotion candidates.',
      'Write `.super-orch/runtime/live-fix-response.md` summarizing root cause, files changed, failing case IDs addressed, and verification notes.',
      'If you confirm this is NOT an implementation bug but a wrong test case or invalid local plan premise/precondition, DO NOT hack around it: write exact facts to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own standalone line in your reply so Neo can perform lightweight live_triage. When fixed normally, do NOT create `.super-orch/runtime/blocker.md` and do NOT mention the token `NEED_REPLAN`.',
      'The harness will run the static Verify Commands after your changes; ensure they pass.',
    ].join(' ');
  },

  neoLiveTriage({ triggerReason = 'blocker_during_live_fix' } = {}) {
    return [
      `Perform lightweight live_triage after live_fix escalation (${triggerReason}). This is NOT a full rollback/replan.`,
      'Read `.super-orch/runtime/plan.md` (especially `## Live Verification Plan`, `Test Cases File`, `Affected Surfaces`, `## Locked Plan`, `## Replan Log`), the independent cases file (default `.super-orch/runtime/live-verify-cases.md`), `.super-orch/runtime/e2e-report.md`, `.super-orch/runtime/blocker.md` (if present), `.super-orch/runtime/live-fix-response.md` (if present), and `.super-orch/runtime/replan-handoff.md` (if present); inspect repo source as needed.',
      'Choose exactly one decision:',
      '- `PATCH_TEST_CASES`: the implementation is fine but test cases/local premises in the independent `Test Cases File` are wrong. Edit ONLY the independent cases file (update `## Test Cases` and/or `## Required Human Inputs`; create it only if the configured path is missing) and append a short entry under `## Replan Log` in `.super-orch/runtime/plan.md`; do NOT modify `## Live Verification Plan` metadata or any other plan section, business source code, or `.super-orch/runtime/e2e-report.md`; NEVER delete cases or reduce `Affected Surfaces` coverage to bypass failures (coverage gaps/duplicate IDs/invalid surfaces are fail-closed by the harness). The harness enforces this with a deterministic guard and restores violations.',
      '- `PATCH_CODE_GUIDANCE`: keep all existing code and write localized revision guidance to `.super-orch/runtime/replan-handoff.md` (optionally make tiny adjustments to `## Locked Plan` and append `## Replan Log`); do NOT modify business source code or the independent cases file.',
      '- `ABORT_TO_HUMAN`: requirements or architecture would need a large rewrite / human decision. NEVER rollback or rewrite code in Step 7; preserve `.super-orch/runtime/blocker.md` and `.super-orch/runtime/replan-handoff.md` and return ABORT_TO_HUMAN.',
      'Do NOT edit business source code—only update the independent cases file and/or `.super-orch/runtime/plan.md` `## Replan Log` and/or `.super-orch/runtime/replan-handoff.md` as allowed above.',
      'Finish with a structured JSON decision matching the schema: `{decision, root_cause, scope_changed, handoff_note}`.',
    ].join(' ');
  },

  neoAuditPostLive({
    preLiveCp = '',
    cp5 = '',
    diffPath = '.super-orch/runtime/review-post-live.diff',
    casesFile = null,
    prdEnabled = false,
    steeringNotes = [],
    activeSteering = null,
  } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Perform one incremental post-live Neo audit after `live_fix` modified business code and Live Verify passed.',
      `Read \`.super-orch/runtime/plan.md\`, \`${diffPath}\`, \`.super-orch/runtime/e2e-report.md\`, \`.super-orch/runtime/live-fix-response.md\` (if present), prior \`.super-orch/runtime/review-*.md\` / \`.super-orch/runtime/fix-*-response.md\` (if present), and the independent cases file ${casesNote} when a Live Verification Plan exists. Diff range: ${String(preLiveCp || '(base)').slice(0, 12)}..${String(cp5 || 'working-tree').slice(0, 12)}.`,
      'Verify the live_fix changes are correct, minimal, consistent with `## Locked Plan`/`## Live Verification Plan`, and do not bypass prior audit fixes or introduce regressions. Inspect the diff header; if full diff or truncated, inspect remaining files via git diff / direct reads.',
      ...(prdEnabled
        ? [
            'Requirement compliance audit: compare the post-live diff and delivered behavior against `.super-orch/runtime/prd.md` core business logic/rules, interaction/UI expectations, and business boundaries; report any drift as a finding with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete fix. Do NOT edit `.super-orch/runtime/prd.md`.',
          ]
        : []),
      ...(steeringContext ? [steeringContext] : []),
      'Check live cases consistency against the actual post-live diff: `Affected Surfaces` matches all changed surfaces (including Android/Web/Desktop files added outside plan), new/modified routes/Activities/control labels/assertions/data preconditions have matching E2E cases, existing E2E steps/assertions are not stale, and `Required Human Inputs` remain accurate. When `.super-orch/live-tests/` exists, verify `Selected Suites`/`Suite Exemptions` coverage, `Account:`/`DataMode:` redlines, `Fixtures:` registration, isolated-write Teardown, and `Promote:`/`Tier:` metadata. Report drift as findings with stable ID, `path:line`, `[blocking]`/`[recommended]`, and concrete fix; do NOT edit the cases file.',
      'Write your findings to `.super-orch/runtime/review-post-live.md` with sections `## Blocking Issues`, `## Recommended Improvements`, and `## Verdict`. Every finding MUST have a stable ID (`B1`, `R1`...), `[blocking]` or `[recommended]`, a `path:line` location, observed vs expected impact, and a concrete fix.',
      'JSON verdict counts MUST match `.super-orch/runtime/review-post-live.md`: `blocking_count` = number of `[blocking]` entries; `action_items_count` = total Blocking Issues + Recommended Improvements entries; `key_issues` = concise ID + path:line bullets; `summary` = 1-2 sentences. `verdict` = `APPROVE` only when blocking_count is 0 and no actionable item remains; otherwise `RE_REVIEW`.',
      'Set `needs_human: true` only when a blocking item requires an explicit human decision that cannot be resolved from repo evidence; otherwise false.',
      'Do NOT edit business source code or protected `.super-orch/runtime` inputs including the cases file—only write `.super-orch/runtime/review-post-live.md`.',
      'Finish with a JSON object matching AUDIT_VERDICT_SCHEMA: `{verdict, blocking_count, action_items_count, needs_human, summary, key_issues}`.',
    ].join(' ');
  },

  coderFixPostLive({ casesFile = null, steeringNotes = [], activeSteering = null } = {}) {
    const casesNote = casesFile ? `\`${casesFile}\`` : 'the independent live cases file';
    const steeringContext = formatSteeringPromptContext({ steeringNotes, activeSteering });
    return [
      'Fix the remaining post-live audit findings in `.super-orch/runtime/review-post-live.md`.',
      'Read `.super-orch/runtime/review-post-live.md`, `.super-orch/runtime/review-post-live.diff` (and `.super-orch/runtime/plan.md` / `.super-orch/runtime/e2e-report.md` / ' + casesNote + ' if needed).',
      ...(steeringContext ? [steeringContext] : []),
      'Apply minimal surgical fixes for all `[blocking]` issues first, then worthwhile `[recommended]` items. Keep changes consistent with existing style and do not weaken verification.',
      'Only when `.super-orch/runtime/review-post-live.md` explicitly contains a finding pointing at the cases file with an explicit update request may you update ONLY the requested region of ' + casesNote + '; do not weaken/delete affected-surface coverage, and record a `cases-updated` item in `.super-orch/runtime/fix-post-live-response.md`. Otherwise do NOT modify the cases file (it is protected and will be restored).',
      'Do NOT edit `.super-orch/runtime/review-post-live.md`, `.super-orch/runtime/review-post-live.diff`, `.super-orch/runtime/plan.md`, or `.super-orch/runtime/e2e-report.md`; they are protected harness inputs.',
      'Write `.super-orch/runtime/fix-post-live-response.md` listing every item by stable ID as `- [fixed|not_fixed|conflict] <ID> — <files changed / reason>` (include a `cases-updated` item if the cases file was legitimately updated).',
      'If a requested fix fundamentally conflicts with `.super-orch/runtime/plan.md` or codebase constraints, write the conflict to `.super-orch/runtime/blocker.md` and put `NEED_REPLAN` on its own line; otherwise do NOT mention `NEED_REPLAN`.',
      'The harness will run the static Verify Commands and then re-run Live Verify for final confirmation.',
    ].join(' ');
  },
};
