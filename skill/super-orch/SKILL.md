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
     - `## Open Questions (Q&A)` — Any residual implementation-level details for DeepSeek to double-check (or leave empty).
     - `## Locked Plan` — Numbered, unambiguous, step-by-step implementation checklist ready for DeepSeek to challenge and execute.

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
     - `--max-audit-rounds <n>` (default 2, 1..3; round 3 only runs when blocking remains or `fix_2` replans)
     - `--strict-audit` (pause as `needs_human` if the final audit still reports `blocking > 0` without re-audit)
     - `--force-audit-2` or `--keep-wip`
   - Do **NOT** run `super-orch --from-plan` synchronously inside chat (long pipelines can exceed chat tool timeouts). Always use `--spawn` when triggered from GUI chat.

4. **Report back concisely and stop**:
   - Confirm `.ai/plan.md` has been written (with clickable link).
   - Report the spawned Orca terminal tab title/handle returned by `--spawn`.
   - Remind the user that progress will sync live to the Orca sidebar worktree card, and an unread badge will appear once the distilled report is written to `docs/dev-reports/` (with full run artifacts archived under `.ai/archive/`) and `.ai/summary.md` is ready (or if `needs_human` / verify circuit breaker pauses the pipeline, in which case resolve the item in `.ai/plan.md` / code and run `super-orch --resume`).
   - **Resume notes**: `super-orch --resume` restores the saved run config snapshot by default (explicit CLI flags override; `--ignore-saved-config` ignores the snapshot; `--verify` re-enables verification over a saved `noVerify`). If paused by `--strict-audit`, running `--resume` after fixing the code/plan re-opens that audit + fix round for re-audit. A `completed` run refuses plain `--resume`; use `--force` only to idempotently refresh finalize artifacts (no duplicate formal report/archive). SIGINT/SIGTERM pauses persist `paused` status and clean up child process trees; stale `.ai/run.lock` from a dead PID is auto-taken over.
