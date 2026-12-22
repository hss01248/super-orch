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
     - `## Live Verification Plan` — Optional real-environment E2E acceptance (write `none` when no live verification is needed). Confirm with the user first: real verification conditions; driver selection from the 4-layer priority (Web first `orca-browser`/`playwright` → desktop default `orca-computer` with optional `Fallback: deskdive` when `get-app-state` `treeText` is empty/flat and has no internal controls → Android `adb` for local emulator); optional `Base Suite` repo-relative regression file references (e.g. `` `docs/e2e/smoke.md` ``); `Gate: auto|gated`; machine-readable `Target & Preconditions` subfields (`app|target_app|process`, `adb_serial|serial`, `package|package_name`, `url|target_url`); test data scope + forbidden actions/redlines; concrete `E2E-<n>` test cases each with `Steps`/`步骤` and `Assert:`/`断言:`/`Expected:`/`期望:` assertions; and `Teardown`. NEVER write plaintext passwords, Bearer tokens, API keys (`sk-...`/`ghp_...`), or private key blocks—reference env var/Profile names only.
     - `## Open Questions (Q&A)` — Any residual implementation-level details for DeepSeek to double-check (or leave empty).
     - `## Locked Plan` — Numbered, unambiguous, step-by-step implementation checklist ready for DeepSeek to challenge and execute.

   Step 2 refine will challenge both `## Locked Plan` and `## Live Verification Plan` (including `Base Suite`) against the real codebase before locking; legacy plans without the section remain compatible and default to `none`.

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
     - Stage 7 Live Verify flags: `--live-verify` / `--no-live-verify`, `--max-live-fix-rounds <n>` (default 3, 0..3), `--live-verify-gate <auto|gated>` (deskdive plans default gated), `--post-live-audit` / `--no-post-live-audit`, `--live-verify-timeout <seconds>` (default 900)
   - Do **NOT** run `super-orch --from-plan` synchronously inside chat (long pipelines can exceed chat tool timeouts). Always use `--spawn` when triggered from GUI chat.

4. **Report back concisely and stop**:
   - Confirm `.ai/plan.md` has been written (with clickable link).
   - Report the spawned Orca terminal tab title/handle returned by `--spawn`.
   - Remind the user that progress will sync live to the Orca sidebar worktree card, and an unread badge will appear once the distilled report is written to `docs/dev-reports/` (with full run artifacts archived under `.ai/archive/`) and `.ai/summary.md` is ready (or if `needs_human` / verify circuit breaker pauses the pipeline, in which case resolve the item in `.ai/plan.md` / code and run `super-orch --resume`).
   - **Resume notes**: `super-orch --resume` restores the saved run config snapshot by default (explicit CLI flags override; `--ignore-saved-config` ignores the snapshot; `--verify` re-enables verification over a saved `noVerify`). In an Orca-managed terminal, Super-Orch reports native needs-input / working / done agent status through Orca's agent hook endpoint, so the sidebar / mobile shows needs-input and can clear the old waiting pane even when `--resume` runs from Orca Chat or another terminal. If paused by `--strict-audit`, running `--resume` after fixing the code/plan re-opens that audit + fix round for re-audit. A `completed` run refuses plain `--resume`; use `--force` only to idempotently refresh finalize artifacts (no duplicate formal report/archive). SIGINT/SIGTERM pauses persist `paused` status and clean up child process trees; stale `.ai/run.lock` from a dead PID is auto-taken over.
   - **Stage 7 Live Verify resume semantics**: human-blocking pauses (QR login, captcha/2FA, DeskDive mouse takeover gate, 0ms environment preflight failure, busy cross-worktree resource lock, exhausted `maxLiveFixRounds`, or lightweight `live_triage` `ABORT_TO_HUMAN`) write `.ai/e2e-report.md` guidance, release locks, notify Orca (`🙋 [状态]` comment + unread + auto-open report tab without stealing focus + terminal BEL), and exit as `needs_human`. Resolve the requested action and run `super-orch --resume`: gate pauses approve one gated attempt; `ENV_BLOCKED`/lock-busy pauses retain `passedCases`/`pendingCases` and prioritize remaining cases; failed/triage-abort pauses reset the current `fixRoundsRun` (preserving `totalFixRoundsRun`) and force re-testing; `post_live_strict_audit_gate` re-opens `audit_post_live` + `fix_post_live` after human edits. Step 2/7 `live_triage` only allows `PATCH_TEST_CASES` (plan-only guarded) / `PATCH_CODE_GUIDANCE` (localized fresh-session fix) / `ABORT_TO_HUMAN`—never a full rollback/rewrite in Step 7.
