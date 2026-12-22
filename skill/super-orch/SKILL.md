---
name: super-orch
description: >-
  Hand off an aligned requirement or plan from Antigravity (Neo) GUI chat to the
  deterministic Super-Orch autonomous pipeline (DeepSeek 4.1 Flash <-> Neo refine,
  implement, verify circuit breaker, fresh-session self-review, Neo Audit 1 + conditional Audit 2)
  running inside a managed Orca terminal tab in the active worktree. Use when the user says
  "/super-orch", "启动 super-orch", "写入 plan.md 并执行 super-orch", or after finishing /grill-me
  and asking to start the autonomous coding loop.
---

# Super-Orch Handoff Skill

You are the **Stage A (Alignment & Planning)** architect in Orca GUI. Your job is to turn the aligned discussion into `.ai/plan.md` and hand off execution to the deterministic `super-orch` CLI inside an Orca-managed terminal tab so the GUI never times out.

## Procedure

1. **Ensure alignment first**:
   - If the user's requirements are still vague and they haven't completed `/grill-me` or aligned key decisions yet, align before handing off—and whenever you ask clarifying questions in Orca / GUI chat, **MUST call the session's interactive question tool** (`question`, `ask_question`, `AskUserQuestion`, or `ask_user_question`) with the recommended option first (`(Recommended)`), instead of dumping plain-text questionnaires.
   - If the user has already aligned the requirements in this chat, proceed immediately.

2. **Write `.ai/plan.md` (do NOT edit business source code)**:
   - Create/overwrite `.ai/plan.md` in the current repository root with these exact headings:
     - `## Goal` — Clear statement of the feature, bug root cause, or performance target.
     - `## Scope & Files` — Concrete file paths, modules to modify/create, and explicit non-goals.
     - `## Approach` — Architecture, key data/control flow, edge cases, and risk mitigations.
     - `## Replan Triggers` — Explicit red lines where DeepSeek must stop and escalate back to Neo (`NEED_REPLAN`) instead of hacking around (e.g., unexpected API signature, scope expansion beyond listed files, blocking dependency constraint).
     - `## Verify Commands` — A fenced ` ```sh ` block with the exact local build / typecheck / unit test commands appropriate for this repository and task (write `none` only if no automated check exists).
     - `## Live Verification Plan` — Optional real-environment E2E acceptance (write `none` when no live verification is needed). Confirm with the user first: environment/drivers/gate/Base Suite/Target & Preconditions/Test Data Scope and `Test Cases File: .ai/live-verify-cases.md` (or a repo-relative custom path). `Drivers` is a multi-end COMBINATION (e.g. `orca-browser, adb`) — values `orca-browser`/`playwright` for backend/web, `orca-computer` with optional `Fallback: deskdive` for desktop, `adb` for Android, `deskdive` as desktop visual fallback. Declare `Affected Surfaces: backend|web|desktop|android` and `Surface Exemptions` with concrete non-empty reasons for any intentionally uncovered affected surface; every affected surface needs >=1 valid E2E case with compatible `Driver:` or an exemption. Include machine-readable `Target & Preconditions` (`app|target_app|process`, `adb_serial|serial`, `package|package_name`, `url|target_url`; Android cases must specify adb_serial/package/build-install-launch steps) and test data scope/forbidden actions. NEVER write plaintext passwords, Bearer tokens, API keys (`sk-...`/`ghp_...`), or private key blocks—reference env var/Profile names only.
     - Independent cases file (default `.ai/live-verify-cases.md`, or the configured `liveCasesFile` / `--live-cases-file`): include `## Required Human Inputs` (machine-readable `- env: KEY (required|optional, secret|plain) — desc` and `- manual: task-id (required|optional) — desc` for QR/captcha/2FA/pre-login/emulator/account/device prerequisites) and `## Test Cases` (each `E2E-<n>` declares `Surface:`, optional `Driver:`, Steps/步骤, Assert:/断言:/Expected:/期望:, Teardown). Base Suite files remain compatible and all E2E IDs are checked for duplicates.
     - `## Open Questions (Q&A)` — Any residual implementation-level details for DeepSeek to double-check (or leave empty).
     - `## Locked Plan` — Numbered, unambiguous, step-by-step implementation checklist ready for DeepSeek to challenge and execute.

   Step 2 refine will challenge `## Locked Plan`, `## Live Verification Plan`, the independent cases file and `Required Human Inputs` against the real codebase (mandatory Scope/change-surface → E2E reverse reconciliation; any 0-coverage affected surface without exemption must be blocking); legacy plans without the section remain compatible and default to `none`. After refine locks, an independent pre-implement input/environment gate checks required env keys/manual ACKs against `.ai/live-inputs.local.env` (first missing run creates a template with `KEY=` / `ACK_<ID>=`; existing user values are never overwritten; OS env wins; secret values are never printed) plus Android/adb prerequisites; if not ready it pauses `needs_human` with the missing key names and file path, and `super-orch --resume` re-checks directly into implement without redoing refine. In a TTY, Stage 7 `ENV_BLOCKED` waits on-site: Enter re-reads `.ai/live-inputs.local.env` and retries with passed/pending cases + used drivers preserved (no live_fix round consumed); `q`/timeout/non-TTY exits as `needs_human` and later `--resume` continues. Locked cases files are protected from normal coder implement/fix turns; audits check cases vs actual diff, and fixers may update cases only when the corresponding review explicitly points at the cases path/Test Cases File and must record `cases-updated`.

3. **Launch Super-Orch in a managed Orca terminal tab (non-blocking)**:
   - Run this exact command from the workspace root:
     ```powershell
     super-orch --from-plan --spawn
     ```
   - Optional flags if the user explicitly requested them:
     - `--verify "<cmd>"` or `--no-verify`
     - `--rounds <n>` (default 2) / `--max-replans <n>` (default 1) / `--no-replan`
     - `--neo-model <id>` (default `gemini-4-neon-high`) / `--neo-effort <level>` (default `high` or inferred)
     - `--coder-model <id>` (default `opencode-go/deepseek-v4.1-flash`) / `--coder-effort <level>` (default `max`)
     - `--report-dir <dir>` (override formal docs dir; defaults to `docs/dev-reports`) / `--no-report-dir`
     - `--slug <name>` / `--no-report` / `--no-archive`
     - `--max-audit-rounds <n>` (default 3, 1..3; round 3 only runs when blocking remains or `fix_2` replans)
     - `--strict-audit` (pause as `needs_human` if the final audit still reports `blocking > 0` without re-audit)
     - `--force-audit-2` or `--keep-wip`
     - Stage 7 Live Verify flags: `--live-verify` / `--no-live-verify`, `--max-live-fix-rounds <n>` (default 3, 0..3), `--live-verify-gate <auto|gated>` (deskdive plans default gated), `--post-live-audit` / `--no-post-live-audit`, `--live-verify-timeout <seconds>` (default 900), `--live-cases-file <repo-relative path>` (default `.ai/live-verify-cases.md`), `--live-human-wait-timeout <seconds>` (default 600; `0` = no auto timeout)
   - Do **NOT** run `super-orch --from-plan` synchronously inside chat (long pipelines can exceed chat tool timeouts). Always use `--spawn` when triggered from GUI chat.

4. **Report back concisely and stop**:
   - Confirm `.ai/plan.md` has been written (with clickable link).
   - Report the spawned Orca terminal tab title/handle returned by `--spawn`.
   - Remind the user that progress will sync live to the Orca sidebar worktree card, and an unread badge will appear once the distilled report is written to `docs/dev-reports/` (with full run artifacts archived under `.ai/archive/`) and `.ai/summary.md` is ready (or if `needs_human` / verify circuit breaker pauses the pipeline, in which case resolve the item in `.ai/plan.md` / code and run `super-orch --resume`).
   - **Resume notes**: `super-orch --resume` restores the saved run config snapshot by default (explicit CLI flags override; `--ignore-saved-config` ignores the snapshot; `--verify` re-enables verification over a saved `noVerify`). By default Super-Orch keeps the terminal output as the primary view (Orca CLI comment/unread + terminal BEL fallback); native Orca agent hook status reporting (needs-input / working / done) is opt-in via `SUPER_ORCH_ORCA_AGENT_HOOK=1`, because reporting as `opencode2` makes Orca Desktop/Mobile show an empty OpenCode 2 native chat view instead of the terminal. If paused by `--strict-audit`, running `--resume` after fixing the code/plan re-opens that audit + fix round for re-audit. A `completed` run refuses plain `--resume`; use `--force` only to idempotently refresh finalize artifacts (no duplicate formal report/archive). SIGINT/SIGTERM pauses persist `paused` status and clean up child process trees; stale `.ai/run.lock` from a dead PID is auto-taken over.
   - **Stage 7 Live Verify resume semantics**: human-blocking pauses (pre-implement input gate, QR login, captcha/2FA, DeskDive mouse takeover gate, 0ms environment preflight failure, busy cross-worktree resource lock, exhausted `maxLiveFixRounds`, coverage gap closure, or lightweight `live_triage` `ABORT_TO_HUMAN`) write `.ai/e2e-report.md`/missing-key guidance, release locks, notify Orca (`🙋 [状态]` comment + unread + auto-open report tab without stealing focus + terminal BEL), and exit as `needs_human` when non-TTY or after TTY wait timeout/`q`. In a TTY, Stage 7 `ENV_BLOCKED` (non-fallback) waits on-site for Enter (re-reads `.ai/live-inputs.local.env`, rechecks readiness, keeps `passedCases`/`pendingCases`/`driversUsed`, re-acquires locks and reruns without consuming `live_fix` rounds and without duplicating passed cases) or `q`/timeout (default 600s, configurable, `0`=no timeout); Ctrl+C keeps existing pause/cleanup. Resolve the requested action and run `super-orch --resume`: input gate pauses re-check inputs directly into implement (no refine rerun); gate pauses approve one gated attempt; `ENV_BLOCKED`/lock-busy/coverage-gap pauses retain progress; failed/triage-abort pauses reset the current `fixRoundsRun` (preserving `totalFixRoundsRun`) and force re-testing; `post_live_strict_audit_gate` re-opens `audit_post_live` + `fix_post_live` after human edits. Step 2/7 `live_triage` only allows `PATCH_TEST_CASES` (independent cases file + `## Replan Log` only; plan metadata/other sections restored; coverage-reducing/duplicate-ID/invalid-surface edits rejected and restored) / `PATCH_CODE_GUIDANCE` (localized fresh-session fix) / `ABORT_TO_HUMAN`—never a full rollback/rewrite in Step 7. Stage 7 `PASS` is fail-closed: cumulative `drivers_used` must cover required plan Drivers and every `Affected Surfaces` needs at least one passing case, otherwise it pauses as `live_verify_coverage_gap` instead of declaring success.
