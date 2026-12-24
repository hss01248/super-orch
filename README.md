# Super-Orch

> **Cross-provider deterministic dual-model AI coding orchestrator for Orca** — pair a frontier planner/auditor (e.g. Antigravity Neo) with a fast coder (e.g. OpenCode DeepSeek 4.1 Flash) via verify circuit breakers, bounded git-rollback replans, independent fresh-session reviews, and automatic dev reports.

面向 **Orca + 强规划/审计模型（默认 Antigravity Neo）+ 高性价比执行模型（默认 OpenCode DeepSeek 4.1 Flash）** 的跨模型确定性 AI 编码编排器。

> **核心理念**：把最贵的顶级推理额度（Antigravity Neo）花在刀刃上——需求拷打、方案定稿、遇阻重规划、独立 Diff 审计；把高吞吐的代码读写、实施、编译修复、独立自审和报告提炼交给高性价比的 OpenCode DeepSeek 4.1 Flash。先把**单任务闭环**打磨成 100% 确定性的黑盒，再用 **Orca 多 Worktree** 将这个黑盒并行复制 N 份。

---

## 一、端到端完整工作流

日常使用时，整套流程拆为 **阶段 A（人机交互对齐）→ 阶段 B（全自动 7 阶段确定性闭环）→ 阶段 C（报告沉淀、归档与红点提醒）**：

![Gemini_Generated_Image_bb7bdecec58f4555](https://oss.timefly.art/imgs/2026/12/b620d7af951eb9b9eb91ec9f4ca7a684.jpg)

输出统计（统计表区分 **`调用`** = runner 子进程次数、**`请求`** = 底层 LLM API 请求轮次、**`工具`** = 工具调用总次数；失败/超时中断时会从已收到的流式事件尽量保留部分计数，单轮可并行调用多个工具，历史旧记录与 `(本地校验)` 行显示 `-`）：

![image-20261222215553694](https://oss.timefly.art/imgs/2026/12/1bc6ef32e082a3052c39adbc436f20a9.jpg)

```text
[阶段 A：人机交互对齐 — Orca GUI Chat (Antigravity Neo)]
  1. 在目标 Worktree 中打开 Antigravity (Neo) 对话
  2. 运行 `/grill-me`（强制调用 Orca 交互式点选卡片，推荐项置顶）把需求、边界与验证标准聊透
  3. 输入 `/super-orch`：
     - 涉及业务能力/业务规则/交互/UI 改动时，Neo 先用纯业务 6 节模板写入 `.super-orch/runtime/prd.md`（需求背景与目标 / 业务核心改动 / 核心业务逻辑与规则 / 关键交互与 UI 设计 / 业务验收标准 / 变更记录），并通过交互式点选卡片请用户确认 PRD；确认后再写入 `.super-orch/runtime/plan.md`（纯技术小改动可跳过 PRD 或写 `none`）
     - Neo 将共识按状态机模板写入 `.super-orch/runtime/plan.md`（含 `## Replan Triggers`、`## Verify Commands` 与可选的 `## Live Verification Plan`；无需真机实测时写 `none`），并同步产出独立测试用例文件（默认 `.super-orch/runtime/live-verify-cases.md`，含 `## Required Human Inputs` 与带 `Surface:`/`Driver:` 的 `## Test Cases`）；已有既定 PRD 也可直接 `super-orch --from-prd <path>`
     - 执行 `super-orch --from-plan --spawn`
     - 通过 `orca terminal create` 在当前 Worktree 内新建托管终端 Tab "Super-Orch" 异步启动
     - Chat 瞬间返回（零超时），你可立刻切走干别的，或开多个 Worktree 并行跑别的 `/super-orch`
        │
        ▼
[阶段 B：全自动确定性状态机 — Orca 托管终端 (Node.js Harness)]
  （每步原子落盘 `.super-orch/runtime/state.json` 支持断点续跑；实时回写 Orca 左侧边栏卡片进度）

  Stage 0 PRD             产品文档（`.super-orch/runtime/prd.md` → 发布 `docs/prd/YYYY-MM-DD-<slug>.md`，初版快照 `.super-orch/runtime/prd-initial.md`）
                           ├─ `--task` 默认由 Neo 生成纯业务 `.super-orch/runtime/prd.md`，命中 `prd_gate` 时暂停 `needs_human`（`state.prdGateNeedsHuman` + Orca `🙋 [请确认产品文档]` + unread + BEL + 无焦点打开 `.super-orch/runtime/prd.md`），人工审阅/修改后 `--resume` 基于修订版 PRD 生成计划
                           ├─ `--from-prd <path>` 校验并落盘 `.super-orch/runtime/prd.md` / `.super-orch/runtime/prd-initial.md`，位于 `prdDir` 内则终版原位回写，否则发布到 `docs/prd/`
                           └─ `--from-plan` 自动探测已有 `.super-orch/runtime/prd.md` 并快照；`--prd-gate` 强制确认、`--no-prd-gate` 跳过、`--no-prd` 完全关闭（无 PRD 或 `none` 100% 向后兼容）

  Step 1  plan            校验 `.super-orch/runtime/plan.md`，记录基准 `baseCommit` 与 `startedDirty` 安全护栏；有已确认 PRD 时由 `neoPlanFromPrd` 让计划与业务验收标准对齐
        │
  Step 2  refine          0ms 本地 Pre-flight 体检（补骨架、校验 Scope 路径、Verify 段与 Live Verification Plan：路径冲突/保留路径、独立用例文件与 `Required Human Inputs`、多驱动组合、`Affected Surfaces`/`Surface Exemptions` 覆盖矩阵、跨来源重复 `E2E-<n>` ID、Base Suite 越界与用例格式/占位符/凭据泄露、Scope→Android 端识别启发式）
          (最多 2 轮)     ├─ DeepSeek **只读**核查代码并输出结构化 JSON（问题带 ID/证据/默认建议/是否阻塞），同步核查 `## Live Verification Plan`、独立 `Test Cases File` 与 `Required Human Inputs` 的真实路由/控件标签/Activity/启动命令/断言/账号污染风险，并执行 Scope/改动面 → E2E 覆盖反向对账（0 覆盖且无豁免必须 `blocking: true`）
                          ├─ Harness 确定性写入 `## Open Questions (Q&A)`；仅非阻塞建议（blocking=0）且计划与用例/覆盖就绪时 `[AUTO-DEFAULT]` 提前锁定
                          ├─ 若 DeepSeek `no_questions` + `Locked Plan`/校验段/Live Verification Plan + 独立 cases 文件就绪 + Q&A 无 OPEN → 提前锁定
                          └─ 否则 Neo (`--json-schema`) 逐条 `[RESOLVED]` 并同步修订锁定 `## Live Verification Plan` 与独立 cases 文件（补齐受端用例/Driver 或经确认的 `Surface Exemptions`、完善 `Required Human Inputs`）；Round 2 续接 Round 1 会话 + `.super-orch/runtime/refine-plan.diff`；需人工拍板测试账号/环境前提/红线禁区时置 `needs_human: true` 暂停亮红点
        │
  Pre-Implement Input Gate  独立门控（refine 锁定后、implement 前）：首次缺失时生成 `.super-orch/runtime/live-inputs.local.env` 模板（已有文件绝不覆盖），
                          按 4 级链合并本地输入：OS env > `.super-orch/runtime/live-inputs.local.env` > 当前 Worktree `.super-orch/live-tests/local/profiles.local.env` > 主仓库 `.super-orch/live-tests/local/profiles.local.env`，校验 required env 键（含占位符/空值）与 manual ACK；
                          若 `.super-orch/live-tests/` 存在，还会合并引用账号的 `envKeys`、校验 `Fixtures:` 登记与外部资源根（`--live-asset-root`/OS env > `.super-orch/runtime/flow.json` & `.super-orch/runtime/live-inputs.local.env` > 当前 Worktree `local/paths.local.json`/`profiles.local.env` > 主仓库），并在 Android/adb 场景做明细环境探测；
                          未就绪则保存 `inputGateNeedsHuman`（含 `missingAssetRoots`/`missingFixtures`/`pathsFile`）/ `needs_human`、发 Orca `🙋 [等待输入]` comment+unread+终端 BEL 并退出；`--resume` 重检通过后直接进入 implement（不重跑 refine）
        │
  Step 3  implement       DeepSeek 按 `Locked Plan` 实施代码（锁定后独立 cases 文件纳入受保护快照，普通 implement/fix 不得修改，违规自动还原并计数）
          + 校验熔断      ──► 自动跑本地构建/类型检查/单测（Verify Commands）
          + 受控重规划    ──► 报错日志写入 `.super-orch/runtime/verify-error.log`，喂回同一会话自动修复（最多 2 次）
                          ──► 若连修未果【被动触发】，或 DeepSeek 触及 `## Replan Triggers` 写入
                              `.super-orch/runtime/blocker.md` / `NEED_REPLAN`【主动触发】：
                              回弹给 Neo（上限 `maxReplans=1`，调用失败/越界不消耗额度且还原 `plan.md`）做三路结构化裁决：
                                • PATCH_PLAN：修订计划，保留现有代码 → 新开干净 DeepSeek 会话继续（继承原阶段契约）
                                • ROLLBACK_AND_REPLAN：Git 干净回滚本阶段改动（保留 `.super-orch/runtime/`，清理半成品响应文件）→ 新会话重做
                                • ABORT_TO_HUMAN：环境/凭据/产品级阻塞 → 立即停机 + 亮红点喊人（保留 `.super-orch/runtime/blocker.md`）
                          ──► 校验通过后打基线检查点 `checkpoint-0` (`cp0`)
        │
  Step 4  self_review     导出 `.super-orch/runtime/self.diff` → 强制新开零历史 DeepSeek 会话（独立 `coderSelfReview` 会话）独立自审与修复
                          ──► 产出 `.super-orch/runtime/self-review.md`（Findings / Fixes Applied / Not Changed）；保护 `self.diff`、`plan.md` 与独立 cases 文件；检查 cases 与实际 diff 端覆盖是否漂移并写入 Finding
                          ──► 相对 `cp0` 零业务改动时自动跳过重复校验并复用 `cp0`；有改动则复跑校验（可安全回滚至 `cp0`）并打 `checkpoint-1`
        │
  Step 5  audit_1         0ms Pre-Audit 确定性体检（Verify 实况、Scope/端覆盖漂移、Dirty Start、新增行坏味提示、cases 文件路径与 surface→passed/planned 摘要）+ 分文件优先级预算 Diff（`.super-orch/runtime/review-1.diff`）
          + fix_1         ──► 清除旧 `.super-orch/runtime/review-1.md` → Neo (`--json-schema`) 深度审计（参考 `.super-orch/runtime/self-review.md` 与独立 cases 文件）并校验源码指纹
                          写入 `.super-orch/runtime/review-1.md`（稳定 Finding ID `B1/R1` + `[blocking]`/`[recommended]` + `path:line`）并输出强一致性裁决：
                              `{ verdict: "APPROVE" | "RE_REVIEW", blocking_count, action_items_count, needs_human }`
                          ├─ 强一致性 fail-closed：忽略代码块内伪指令；`blocking_count > 0` 或报告内含 `[blocking]` 必升级为 `RE_REVIEW`
                          ├─ needs_human: true → 暂停亮红点，兼容用户直接手改代码或改 `plan.md` 后 `super-orch --resume`（自动捕获新检查点防误回滚）
                          ├─ 零待修项：直接跳过 `fix_1` 与后续审计
                          └─ 有待修项：DeepSeek 按 ID 修复（产出 `.super-orch/runtime/fix-1-response.md`；校验缺失 `B*` ID 提醒二审）→ 校验 → 打 `checkpoint-2`；仅当 review 明确写出指向 cases 文件的 Finding/`Update <casesRelPath>`/`Test Cases File` 时才放行更新 cases 并记录 `cases-updated`，否则修改被还原
        │
  Step 6  audit_2 / 3     ├─ Audit 1 == APPROVE 且 `fix_1` 未触发 `replan` → 自动跳过二审（可用 `--force-audit-2` 强制）
          (条件, 1..3 轮) └─ 否则 Neo 只审增量 `cp1..cp2`（`.super-orch/runtime/review-2.diff`；`cp1==cp2` 回退全量并标注）+ Pre-Audit 提示 + 源码指纹护栏
                             默认 `--max-audit-rounds 3`：若二审仍 `blocking > 0`（或 `fix_2` 触发 `replan`），追加增量 `audit_3` + `fix_3`
                             全部审核均复检独立 cases 文件与实际 diff 端覆盖漂移，漂移作为 review Finding 要求 fixer 按白名单更新并下轮复检
          终态门控：末轮仍为 `RE_REVIEW` 时写入 `Review Unresolved Warning`；若开启 `--strict-audit` 且 `blocking > 0` 未复审，暂停为 `needs_human` 亮红点；
          收尾 `report` 阶段同样受源码指纹与受保护 `.super-orch/runtime` 文件护栏保护，断线重开会话保留原阶段任务契约。
        │
  Step 7  live_verify      仅当计划启用 `## Live Verification Plan` 且未 `--no-live-verify` 时运行（旧计划缺省按 `none` 跳过并记录 `skipped`）
          + live_fix       ├─ 0ms 环境前置探测（cases/Base Suite 可读、`adb devices` 目标 `adb_serial`/任一 device 在线、orca CLI 可用；不耗 Token）
          + live_triage    ├─ 前台门控（`deskdive` 默认 `gated`；`--live-verify-gate gated` 强制；未批准时暂停喊人释放鼠标）
          + audit_post_live├─ 跨 Worktree 资源锁（`desktop.lock` / `app-<slug>.lock` / `adb-<serial>.lock`；死进程锁自动接管）
          + fix_post_live  ├─ DeepSeek 多驱动**组合**执行（按 `Affected Surfaces` 与每条 case 的 `Surface:`/`Driver:` 覆盖所有受影响端）：Web/Backend 用 `orca-browser`/`playwright` 或 HTTP；桌面 `orca-computer`（先 `get-app-state` 查 `treeText`，空/仅外框且 `Fallback: deskdive` 时请求切门控 DeskDive 视觉断言+坐标点击）；Android 必须本轮构建 workspace APK、安装到计划 `adb_serial`、启动 App 并走真实 UI/行为用例（禁止用 curl/PowerShell 调服务端接口冒充客户端闭环）
                           ├─ 硬护栏：`live_verify` 阶段源码指纹只读 fail-fast + 受保护 `.super-orch/runtime`/cases 文件快照还原；`.super-orch/runtime/e2e-report.md` 文末与最终回复双端一致 `LIVE_VERIFY_SCHEMA` fail-closed 交叉校验；仅 Stage 7 `live_verify`/`live_fix` 子进程注入本地输入 env，敏感值在日志/state/summary/通知/报告统一脱敏 `[REDACTED]`
                           ├─ 三态裁决 `PASS` / `FAIL` / `ENV_BLOCKED`：扫码登录/验证码/2FA/DeskDive 本地确认 → 截屏存 `.super-orch/runtime/e2e-artifacts/`、写具体 `human_action`、释放锁；TTY 下不立即退出而是原地等待（Enter 重新读取 `.super-orch/runtime/live-inputs.local.env` 并保留 passed/pending/drivers 重跑当前 Stage 7、不耗 `live_fix` 轮次；`q`/超时 `--live-human-wait-timeout`/非 TTY 自动回退 `needs_human` + `--resume`）；Orca 精准 `🙋 [状态]` comment + 未读红点 + 不开焦点打开报告 Tab + 终端 BEL
                           ├─ PASS 后确定性 closure 收口：累计 `progress.driversUsed ∪ parsedRes.driversUsed` 必须覆盖计划 required Drivers，且每个 `Affected Surfaces` 至少 1 条 passing case；不满足 fail-closed 暂停 `live_verify_coverage_gap`，不标记 passed；`live_fix` 改业务代码时同步清空 `passedCases` 与 `driversUsed`
                           ├─ `FAIL` → `live_fix` 独立会话修真实 Bug（上限 `maxLiveFixRounds` 默认 3，与 `maxTransientRetries` 解耦）→ 静态 `Verify Commands` 复跑 → 打 `cp5` → 复测（必测上轮失败用例并回归关联核心用例）
                           ├─ `live_fix` 主动上报测试用例/局部前提偏差 → 轻量 3 路 `live_triage`（Neo，`LIVE_TRIAGE_SCHEMA`）：`PATCH_TEST_CASES` 仅改独立 cases 文件并追加 `## Replan Log`（严格护栏：禁止改 plan 其他节、禁止删减受影响端覆盖/重复 ID/非法 Surface；越界还原，零改代码不耗 fix 轮）/ `PATCH_CODE_GUIDANCE` 保留代码按指导小修 / `ABORT_TO_HUMAN` 人工拍板；严禁第 7 步整段回滚重写且不消耗 `replanCount`
                           ├─ `live_fix` 实际改业务代码且复测 `PASS` → 自动 `audit_post_live`（导出 `cp5` 相对 `preLiveCp` 增量 diff 并复检 cases；`APPROVE` 无待修项即完成）→ 有待修项 `fix_post_live` 打 `cp6` → `final_verify` 最终复验（`--strict-audit` 仍有 blocking 未复审则暂停 `post_live_strict_audit_gate`）
                           └─ 全链路 Token/耗时记账纳入 `calls[]`、`summary.md`、报告附录、`--status`、`--stats` 与历史 Live Verify 效能看板
        │
        ▼
[阶段 C：收尾、报告沉淀、归档与提醒 (Finalize)]
  - Stage 7 PASS（含 audit_post_live / final_verify 闭环通过）后，若 `liveAutoPromote` 开启：确定性执行 5 道门禁自动晋升本次通过且带 `Promote:` 的用例与 `.super-orch/runtime/live-fixtures-staging/` 候选样本到 `.super-orch/live-tests/`（`Promote: core` 高亮追加并附 `core-addition-review` 标记，不自动 commit，改动保留在工作区供最终 `git diff` 审核；`--no-live-promote` 可关闭）
  - 启用 PRD 时在 `softResetToBase` 之前执行 `sync_prd` 终版反漂移校准：导出 base..工作区完整 diff 至 `.super-orch/runtime/prd-sync.diff`，由 DeepSeek 仅校准 `.super-orch/runtime/prd.md`（并追记 `## 6. 变更记录`）；受保护 `.super-orch/runtime`/`.super-orch/live-tests` 文件自动还原计数，源码越界在可安全回滚时回滚到 pre-sync checkpoint 并继续、不可安全回滚时 fail-fast `non_retryable`，明文凭据/无效 PRD/普通 runner 异常则还原原 PRD 非致命继续
  - 默认执行 `git reset --soft <baseCommit>`，合并临时 `super-orch-wip` commits 留下干净工作区 diff
  - DeepSeek 提炼去噪版中文开发报告 `.super-orch/runtime/report.md`，并【默认落盘】到 `docs/dev-reports/YYYY-MM-DD-<slug>.md`；同时幂等发布产品文档到 `docs/prd/YYYY-MM-DD-<slug>.md`（与开发报告共用同一 `finalizeNow` 日期与 slug；`--from-prd` 位于 `prdDir` 内时原位回写），两份报告顶部通过单行幂等标记 `<!-- super-orch-prd-link -->` 互链到已发布 PRD（各自使用准确相对路径）
  - 自动将本轮全套过程文件快照归档至 `.super-orch/runtime/archive/YYYYMMDD-HHMM-<slug>/`（不进 Git；含 `.super-orch/runtime/prd.md`、`.super-orch/runtime/prd-initial.md` 与 `.super-orch/runtime/` 下的独立 cases 文件，但**明确排除 `.super-orch/runtime/live-inputs.local.env` 与任何本地敏感输入文件**）
  - 生成 `.super-orch/runtime/summary.md`（含分步骤/分模型耗时与 Token 账单、Replan 记录、阶段 7 状态/驱动/用例/修复/增量审计摘要、选集层级、自动晋升资产沉淀计数与 coreAdditions 高亮、cases 文件路径、覆盖矩阵状态与输入门控/等待状态，仅键名/状态不含值），并在正式报告末尾自动追加确定性统计附录（含阶段 7 小计）
  - 归档自动纳入脱敏文本报告与响应文件（`e2e-report.md` / `live-fix-response.md` / `review-post-live.md` / `fix-post-live-response.md`），**绝不归档 `.super-orch/runtime/e2e-artifacts/` 原始截图目录**
  - 终端实时打印每条模型调用耗时、请求/工具数（`req` / `tool`）与 Token，收尾打印中英文宽字符对齐的步骤明细 + 分模型汇总两张 Unicode 看板表（含 **`调用`** / **`请求`** / **`工具`** 列，失败/中断尽量保留流式部分计数）
  - 将 Orca 卡片置为 `in-review` + 点亮未读红点
```

---

## 二、为什么需要受控动态重规划（Bounded Replan）？

早期固定状态机最大的短板是**偏刚性**：如果 `Locked Plan` 的某个前提与真实代码矛盾，执行模型连修 2 次编译失败后就只能直接熔断停机喊人。

参考 Google Antigravity Orchestrator 的回弹机制，Super-Orch 实现了**带硬护栏的受控动态重规划**：

1. **双通道触发**：
   - **被动触发**：本地校验连续失败耗尽同会话自修次数（默认 2 次）；
   - **主动触发**：DeepSeek 在实施中触及 `.super-orch/runtime/plan.md` 的 `## Replan Triggers` 或发现根本架构冲突时，不硬凑、不改坏测试，直接写 `.super-orch/runtime/blocker.md` 并输出 `NEED_REPLAN` 主动举手。
2. **三路结构化裁决（`REPLAN_DECISION_SCHEMA`）**：
   - `PATCH_PLAN`：大方向正确，仅修正局部接口/依赖/验证命令，保留现有代码继续；
   - `ROLLBACK_AND_REPLAN`：当前方向已写歪，自动通过 Git 回滚当前阶段改坏的文件与未跟踪垃圾文件（**`.super-orch/runtime/` 完整保留**；若启动前工作区本身已有未提交改动，则自动安全降级为不破坏原改动的 `PATCH_PLAN`），再按新方案重来；
   - `ABORT_TO_HUMAN`：缺密钥/环境异常/需要业务决策，立刻停机亮红点，绝不浪费重试额度。
3. **三道防死循环护栏**：
   - 全局硬上限 `maxReplans`（默认 `1`，可配 `--max-replans 2`）；
   - 每次重规划后**强制丢弃卡死的旧 DeepSeek 会话**，启用全新干净会话按修订后的计划 + `.super-orch/runtime/replan-handoff.md` 实施；
   - 所有遇阻与改道原因自动写入 `## Replan Log`，并在最终 `docs/dev-reports/` 正式报告中沉淀下来。

---

## 三、文档、测试资产与过程产物的五层管理

为了做到**既不污染业务仓库、又不丢失决策上下文、还能沉淀高质量工程与测试资产**，Super-Orch 将产出分为五层：

| 层级 | 内容 | 位置 | 是否进 Git | 作用 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 当前热态** | 正在执行的 `prd.md`、`prd-initial.md`、`plan.md`、`live-verify-cases.md`、`review-*.md`、`*.diff`、`state.json`、`run.log` | `.super-orch/runtime/` | 否（自动写入 `.git/info/exclude`） | 供状态机流转与 `--resume` 断点续跑；新任务开始清理旧热态时默认保留 Stage A 写好的 `.super-orch/runtime/prd.md`（`--task` 新任务才清理） |
| **2. 产品文档（PRD）** | 纯业务产品需求文档（6 节：背景目标/业务改动/业务规则/交互 UI/验收标准/变更记录），与工程计划、报告同源 | 热态 `.super-orch/runtime/prd.md` + 正式 `docs/prd/<YYYY-MM-DD>-<slug>.md`（默认自动输出；`prdDir` 可配；`--from-prd` 位于目录内时原位回写；`--no-prd-dir` 关闭发布） | **是**（正式 PRD 随代码待审查提交；`.super-orch/runtime/` 不入库） | 业务真源：Stage A/`--task` 事前确认，Refine/实现/审计/真实验收对照合规，Finalize `sync_prd` 终版反漂移校准，并与开发报告顶部互链 |
| **3. 过程归档** | 每次任务结束后的完整原始过程快照（自动排除超大 `*.diff` 及本地敏感文件/原始截图目录） | `.super-orch/runtime/archive/<YYYYMMDD-HHMM>-<slug>/` | 否 | 防止同一 Worktree 下次任务覆盖，保留完整原始审计/重规划轨迹（含 `prd.md`、`prd-initial.md` 与 `.super-orch/runtime/` 下用例文件） |
| **4. 正式开发报告** | 将 `plan + review + Replan Log + diff` **提炼去噪**后的 5 节中文报告，顶部互链已发布 PRD | `docs/dev-reports/<YYYY-MM-DD>-<slug>.md`（默认自动输出） | **是**（随本次代码一起待审查提交） | 沉淀为正式文档、PR 描述或技术文章一手素材（可用 `--no-report-dir` 关闭或 `--report-dir` 改目录） |
| **5. 真实测试资产库** | 项目级可复用 E2E 套件（L0–L3）、账号元数据、黄金样本与小体积生成样本（`super-orch --init-live` 幂等初始化；目录可通过 `--live-tests-dir` 配置） | `.super-orch/live-tests/`（可入库资产）+ `.super-orch/live-tests/local/`（私有 env / 外部大素材路径 / 超限文件） | **资产进 Git；`local/` 永不入库**（自动写入 `.git/info/exclude`） | 跨任务持续积累真实测试回归资产：Stage 7 按 Scope 自动选集并按 `L0 → L3 Delta → L2/L3 → L1` 执行，PASS 后经 5 道门禁自动晋升（不自动 commit，`Promote: core` 高亮供人工复核） |

> **向后兼容**：新项目默认统一使用 `.super-orch/runtime/`（不入库）与 `.super-orch/live-tests/`（资产进 Git、`local/` 不入库）；若既有项目仅存在旧 `.ai/` 或 `.live-tests/`，Super-Orch 会自动兼容读取并保持原位，不会强行搬移用户的本地私有文件。

`.super-orch/` 统一目录结构：

```text
.super-orch/
├── runtime/                       # 整目录写入 .git/info/exclude，永不入库
│   ├── flow.json                  # 项目级/本机默认流水线配置
│   ├── state.json / run.log / run.lock
│   ├── prd.md / prd-initial.md / plan.md / live-verify-cases.md
│   ├── live-inputs.local.env      # 本轮临时输入（永不归档/永不入库）
│   ├── live-fixtures-staging/     # 待晋升样本暂存
│   ├── review-*.md / *.diff / e2e-report.md / e2e-artifacts/ / summary.md / report.md
│   ├── btw/                       # /super-orch-btw 无锁邮箱
│   └── archive/                   # 历次运行过程快照
└── live-tests/                    # 项目级可复用测试资产（资产进 Git；local/ 永不入库）
    ├── .gitignore                 # 忽略 local/、*.local.env、*.local.json
    ├── config.json                # 项目级 asset 配置与 fixtureMaxBytes 安全上限
    ├── accounts.json              # 账号角色 / dataMode / envKeys 元数据（零明文凭据）
    ├── profiles.example.env       # 账号环境变量示例模板
    ├── fixtures/
    │   ├── manifest.json          # 样本登记表与外部大素材根定义（默认 readonly: true）
    │   ├── reference/             # 黄金基准样本（AI 全程只读）
    │   └── generated/             # 小体积生成样本（默认上限 1MB）
    ├── suites/
    │   ├── smoke.md               # L0 Smoke（冒烟核心回归）
    │   ├── core-flows.md          # L1 Core（核心业务主流程，仅追加且人工复核）
    │   ├── branches/<module>.md   # L2 Branch（模块分支场景）
    │   └── regressions/<module>.md# L3 Regression（历史 Bug 回归场景）
    └── local/                     # 也写入 .git/info/exclude，永不入库、不进入检查点/回滚/归档
        ├── profiles.local.env     # 真实账号环境变量
        ├── paths.local.json       # 本机外部大素材根路径映射
        └── fixtures/              # 超体积上限的本地私有大文件
```

正式开发报告固定包含 5 个去噪章节：
1. `## 1. 背景与目标`
2. `## 2. 关键设计决策`（仅保留最终拍板的决定、取舍原因及关键 Replan 改道记录）
3. `## 3. 代码改动清单`
4. `## 4. 验证与审计结论`
5. `## 5. 已知限制与后续待办`

---

## 四、深度对比：Super-Orch vs. Orca 原生编排 vs. Antigravity Orchestrator

### 1. Super-Orch vs. Orca 原生 `orchestration`（Coordinator + Workers）

Orca 原生支持由当前 Antigravity (Neo) Chat 当 Coordinator，通过 `orca orchestration worker-start --agent opencode2` 拉起 OpenCode Worker 并用事件唤醒驱动多轮交互。两者定位对比如下：

| 维度 | Super-Orch（确定性 Harness + Orca 托管终端） | Orca 原生 `orchestration`（纯多 Agent 编排） |
| :--- | :--- | :--- |
| **流程确定性** | **100%**（代码硬控制循环次数、熔断、重规划上限、断点续跑） | 中（依赖 Skill/Prompt 约束，长对话偶发跳步） |
| **Token 成本** | **最低**（Neo 每步都是独立短上下文，只读 `plan.md` + 增量 `diff`） | 偏高（Coordinator 带着全流程历史上下文持续膨胀） |
| **GUI 交互与通知** | **极佳**（`/grill-me` 走 GUI 点选卡片 + 托管终端不超时 + 侧边栏进度与红点） | 极佳（每个 Worker 都有原生会话可旁观、随时插话接管） |
| **多 Worktree 并行** | **极稳**（每个 Worktree 独立黑盒 + 独立终端 Tab，互不干扰） | 良好（多套 Coordinator 长对话并行较吃上下文） |
| **适用场景** | **标准化高频全自动流水线（主力推荐）** | 高度探索性任务、需要人中途频繁插手微调 |

### 2. Super-Orch vs. Google Antigravity 原生 Orchestrator

根据 Google Antigravity 官方文档（已核对原文：[Models & Orchestrator](https://antigravity.google/docs/models.md)、[Choosing an Agent Pattern](https://antigravity.google/docs/learn/choosing-an-agent-pattern.md)），Antigravity 的 **Orchestrator** 是在**单个对话内**配对 Planner（如 Gemini 4 Neon / Carbon / Claude Opus 5.5）与 Executor（如 Gemini 4 Hydrogen / Neon / Claude Sonnet 5.5），共享热上下文，在单次回复内动态交接并在 Executor 遇阻或校验失败 2 次时自动切回 Planner 修订计划。

| 对比维度 | Super-Orch（自建 Harness） | Antigravity Orchestrator（官方原生） |
| :--- | :--- | :--- |
| **模型组合与成本结构** | **跨厂商/跨额度池套利 + 异构互补**：70%~80% 高吞吐编码/修复/自审卸载给 OpenCode DeepSeek 4.1 Flash，极少量架构定稿与审计才花 Neo 额度；且**不同模型家族互审**盲区更少 | **全吃 Antigravity 同一套套餐额度**：仅限内置模型配对（Enterprise 锁死 Carbon + Hydrogen），无法接入外部 OpenCode Go / DeepSeek 额度 |
| **执行速度与冷启动** | **偏慢**：每步独立拉进程（`opencode --standalone` 冷启动加载插件与 MCP 约 5~6s），小任务也需 3~4 分钟 | **极快且丝滑**：共享同一运行时热上下文、高 Prompt Cache 命中率、零进程冷启动 |
| **遇阻自适应能力** | **受控动态重规划（Bounded Replan）**：支持被动校验失败升级与主动 `NEED_REPLAN` 举手，Neo 三路裁决（`PATCH_PLAN` / Git 零残渣 `ROLLBACK_AND_REPLAN` / `ABORT_TO_HUMAN`）；默认上限 1 次，超限果断熔断 | **极强**：单会话内遇阻或校验失败 2 次原地无缝切回 Planner 审视现场并动态修改计划，适合多轮试探 |
| **独立审查与防幻觉** | **极强**：Step 4 强制零历史新会话审 `self.diff`，Step 5/6 让 Neo 脱离编码过程、基于纯 Git 增量 Diff + `--json-schema` 强制裁决，彻底消除上下文惯性 | **偏弱**：Planner 与 Executor 共享同一长对话记忆，自带确认偏差；官方也建议若需多轮对抗挑刺复验，应改用 `/boost` |
| **确定性与断点续跑** | **100% 确定性**：硬编码校验熔断、Git Checkpoint、`.super-orch/runtime/state.json` 断点续跑（`super-orch --resume`） | 概率性；无外部状态机级断点与标准化过程归档 |
| **工程交付物沉淀** | **自动沉淀**：默认输出去噪版 `docs/dev-reports/` 正式报告、`.super-orch/runtime/archive/` 过程快照、Token 账单与 Orca 侧边栏状态同步 | 无标准报告/归档，需自行从聊天记录整理 |
| **中途人机插话** | 偏向“前半段 `/grill-me` 聊透，后半段全自动挂机”，适合多 Worktree 并行 | 偏向“边做边聊”，Executor 干活时随时插话即可回传 Planner 调向 |
| **维护成本** | 需轻度维护（上游 `agy` / `opencode` 若变更 CLI 参数或 JSON 结构需微调 `src/runners/`） | **零维护**（官方原生升级） |

### 3. 实战选型速查表（互补使用，不必二选一）

| 任务特征 | 推荐方式 | 理由 |
| :--- | :--- | :--- |
| 改文档、小修补、单文件小改动 | **Antigravity 单模型（Hydrogen / Neon）** | 最快、最省事 |
| 常规跨文件开发、探索性改动、需要中途频繁插话微调 | **Antigravity Orchestrator（Neon + Hydrogen）** | 热上下文切换极快、丝滑、零维护 |
| 复杂需求、深层 Bug、性能优化、想省 Neo 额度、需要严格异构双审 + 自动沉淀 `docs/dev-reports/`、或在 Orca 开多 Worktree 挂机并行 | **`/grill-me` + `/super-orch`** | 异构独立审计 + 校验熔断 + 受控重规划 + 断点续跑 + 自动报告归档 + 侧边栏红点提醒 |
| 极难定位的偶发疑难 Bug（且不计 Antigravity 额度消耗） | **Antigravity `/boost`** | 官方原生多轮挑战-验证专精模式 |

---

## 五、安装与前置要求

- **环境要求**：Node.js `>= 20`（零第三方 npm 依赖）、Git、已安装并登录 `agy`（Antigravity CLI）与 `opencode`（OpenCode CLI）；在 Orca 内使用时自动识别 `ORCA_CLI_COMMAND` / `orca.exe`。
- **一键安装**：

```powershell
# 1. 注册全局 super-orch 命令
npm link

# 2. 安装全局 /super-orch Skill（自动同步至 ~/.agents/skills/ 与 ~/.gemini/config/skills/）
npm run install-skill

# 3. 运行单元测试验证环境
npm test
```

> 配套技能优化：`~/.agents/skills/grilling/SKILL.md` 已配置为**强制优先调用交互式提问工具**（`question` / `ask_question` / `AskUserQuestion`），在 Orca GUI 里运行 `/grill-me` 时会直接弹出点选卡片（推荐项排第一），无需再看大段纯文本问卷。

---

## 六、日常使用方式

### 方式 1：Orca GUI（主力推荐）

1. 在 Orca 里新建或切到目标 Worktree，打开 **Antigravity (Neo)** 对话；
2. 输入 `/grill-me`（通过交互选择卡片把需求、边界条件和验证命令聊透）；
3. 聊完直接输入 `/super-orch` —— Neo 会自动写入 `.super-orch/runtime/plan.md` 并执行 `super-orch --from-plan --spawn`，在当前 Worktree 自动打开名为 `Super-Orch` 的托管终端 Tab 异步跑完全程；
4. 你可以立刻切去别的 Worktree 并行启动下一个任务，盯左侧边栏进度条，亮未读红点时回来验 `docs/dev-reports/` 与 `git diff` 即可。

> 也可以直接一步输入 `/super-orch 你的需求`：如果需求还不清晰，Skill 会让 Neo 先弹卡片把关键点问清，再自动写 `.super-orch/runtime/plan.md` 并启动后半段。

### 方式 2：Orca 终端命令行

```powershell
# 交互一条龙：自动拉起 agy -i 做 grill-me，写入 .super-orch/runtime/plan.md 后退出 agy 自动接管后半段
super-orch

# 已有 .super-orch/runtime/plan.md，直接跑全自动闭环
super-orch --from-plan

# 在当前 Orca Worktree 新开托管终端 Tab 异步运行（不阻塞当前终端/Chat）
super-orch --from-plan --spawn

# 一句话需求全自动（Neo 先生成纯业务 .super-orch/runtime/prd.md → prd_gate 人工确认 --resume → 基于 PRD 写 .super-orch/runtime/plan.md）
super-orch --task "优化图片列表滚动时的内存抖动问题并补充单测"

# 从已确认的产品文档启动（自动落盘 .super-orch/runtime/prd.md；源在 docs/prd/ 内则终版原位回写，目录外则发布到 docs/prd/）
super-orch --from-prd docs/prd/2026-12-23-feature.md

# 幂等生成纯业务 6 节 .super-orch/runtime/prd.md 模板（已有文件不覆盖）
super-orch --init-prd

# PRD 开关与门控：强制/关闭确认门控、改正式目录或关闭正式发布、完全关闭 PRD
super-orch --from-plan --prd-gate
super-orch --from-plan --no-prd-gate --prd-dir docs/product
super-orch --from-plan --no-prd-dir
super-orch --from-plan --no-prd

# 中途因网络中断或校验熔断停机后，从 .super-orch/runtime/state.json 断点原位续跑（已完成步骤自动跳过）
super-orch --resume

# 查看当前 Worktree 进度、断点状态与当前步骤/分模型 Token 统计
super-orch --status

# 汇总当前仓库 .super-orch/runtime/archive/*/state.json 中历次任务的分模型耗时与 Token 总量
super-orch --stats

# 生成标准 .super-orch/runtime/plan.md + .super-orch/runtime/live-verify-cases.md 空白模板（已有文件不覆盖；拒绝非法/保留路径）
super-orch --init-plan

# 幂等创建项目级真实测试资产库 .super-orch/live-tests/（config/accounts/manifest/suites/local 骨架；已有文件不覆盖）
super-orch --init-live

# 可选：自定义 .super-orch/live-tests 目录、外部大素材根（可重复）与单个生成 fixture 体积上限
super-orch --init-live --live-tests-dir qa/live --live-asset-root external_samples=D:\assets\samples --live-fixture-max-bytes 2097152

# 覆盖独立用例文件路径（仓库内相对路径，需与 plan 的 Test Cases File 一致）与 Stage 7 TTY 原地等待超时（秒，0=不自动超时）
super-orch --from-plan --live-cases-file docs/e2e/cases.md --live-human-wait-timeout 600

# 关闭/开启 Stage 7 PASS 后自动晋升（默认开启）
super-orch --from-plan --no-live-promote
```

### 单任务部署（默认关闭，独立 `deploy-plan.md`）

- **默认关闭**：`deploy: false`（`flow.json` 可配）；CLI 未传 `--deploy` 时保持关闭，不阻塞非 TTY/`--spawn` 流程。即使 `plan.md` 写了 `## Deploy Plan` 的 `Enabled: true`，未开启配置也只输出非阻塞提示并跳过部署（`deployStatus=skipped`）；`--no-deploy` 优先级最高，可覆盖 `flow.json` 与 `--resume` 保存的 `deploy: true`。
- **独立部署计划**：启用时由 Stage A 产出 `.super-orch/runtime/deploy-plan.md`（或用 `## Deploy Plan` 的 `Deploy Plan File` 指定仓库内自定义路径，禁止 `..` 逃逸/绝对路径/`*.local.env`/`profiles.local.env`/`paths.local.json`），`plan.md` 仅保留 `## Deploy Plan` 索引（`Enabled: true` + 可选 `Deploy Plan File`）。`deploy-plan.md` 含元数据 `Environment`、`Gate`、`RequireCleanTree`、`BranchConstraint`、`RiskLevel`、`AiDiagnose` 与 6 个标准节：`## 1. Targets & Preconditions`、`## 2. Release & Data Changes`、`## 3. Deploy Commands`、`## 4. Health Check / Smoke`、`## 5. Rollback Commands`、`## 6. Post-Deploy Notes`。
- **健康检查合同**：`## 4. Health Check / Smoke` 至少 1 条确定性 fenced 命令；仅声明 `AI Check:` 时必须同时 `AiDiagnose: true`（或 `deployAiDiagnose: true`）且运行时提供只读 `onAiCheck` 回调，否则 fail-closed 阻断。确定性命令全部通过后才在开启时调用只读 `onAiCheck`；失败可选只读 `onDiagnose`，绝不自动改代码重发或自动回滚。
- **安全硬锁**：`Environment` 匹配 `prod/production/prd` 或 `RiskLevel: high` 时强制 `Gate: gated` + `RequireCleanTree: true`，计划或 CLI 写 `auto`/`false` 直接记错阻断；占位符和明文凭据（URI 内嵌凭据、`api_key`/`token`/`secret` 赋值、`AKIA...`/`gh*_`/`glpat-`/`xox*` 等）fail-closed；`deploy-plan.md`（默认/自定义合法路径）在全部 Coder/Fix/Live/Report 快照中自动纳入防篡改保护。
- **执行与暂停恢复**：Stage 2 未就绪以 `deploy_plan_blocked` 阻断进入 Stage 3（同时写入 `deployStatus=needs_human`/`deploySummary`）；Stage 8 依次检查 `deploy_dirty_tree`（工作区脏）/ `deploy_env_blocked`（缺分层 env 键）/ `deploy_branch_mismatch`（分支不匹配）、`deploy_gate`（`gated` 时生成脱敏 `deploy-preview.md` 并暂停）、确定性执行部署命令与健康检查。失败暂停 `deploy_failed`（状态 `needs_human`，报告 `.super-orch/runtime/deploy-report.md`，Orca `🙋 [部署失败待处理]` + unread + BEL）；`--resume` 对 gate 单次放行（审批令牌绑定 commit + 部署计划指纹，commit/计划变化需重新审批），对脏工作区/缺 env/失败重新校验或重试（`finalizeSoftResetDone` 守卫确保人工 `git commit` 后 `--resume` 不会被 `softResetToBase` 回退，且部署 commit 实时取当前 HEAD）；部署命令已执行后的 AI Check/Diagnose 异常会暂停为 `deploy_failed (phase=post_deploy)` 并拒绝在 `--resume` 时自动重跑部署；`--no-deploy`/`cancelDeploy` 始终优先于既有终态，`--resume --deploy` 可重新触发此前跳过的部署。
- **与 auto-commit 的顺序**：`autoCommit` 默认开启时，finalize 先提交代码与文档改动（满足部署的干净工作区要求），再执行部署；部署通过/回滚后追加到正式报告的 Deploy 小节会再生成一条 `docs(<slug>): record deploy result` 提交，保持工作区干净；`autoCommit: false` 时沿用人工提交后 `--resume` 的 `deploy_dirty_tree` 流程。
- **显式回滚**：`super-orch --rollback` 仅允许回滚已部署（`passed`/`failed`/`rolled_back` 或 `deploy_failed`）的运行，在 `run.lock` 保护下校验计划启用且无明文凭据后顺序执行 `## 5. Rollback Commands`，并先校验必需环境变量键就绪（缺键阻断并列出缺失键名与配置来源指引；显式传 `--skip-env-check` 可应急绕过并在报告/输出/状态中明确标注 `envCheckSkipped: true`），写入脱敏 `deploy-report.md`，更新 `state.json`（`deployStatus=rolled_back` 或失败 `failed`，保持原 `deployCommit` 不变并单独记录回滚 commit）、正式报告末尾 `<!-- super-orch-deploy-section -->` 小节、`summary.md` 与已存在归档，并输出「已回滚」或失败处理提示。
- **已有流程兼容**：`summary.md` 输出 Deploy 状态/目标/commit/回滚参考与产物；归档纳入 `deploy-plan.md`/`deploy-preview.md`/`deploy-report.md` 且严格排除本地私密 env；`/super-orch-btw` 支持 `manifest.cancelDeploy: true` 或 `[cancel-deploy]`/`cancel_deploy`/`取消部署` 确定性取消部署，并在下游清理时重置部署状态与过期产物。

```powershell
# 启用单任务部署并启动（Stage A 已确认部署并生成 deploy-plan.md）
super-orch --from-plan --spawn --deploy

# 显式关闭部署（覆盖 flow.json 或 --resume 保存的 deploy: true）
super-orch --resume --no-deploy

# 调整部署门控/计划路径/每步超时（默认 gated / .super-orch/runtime/deploy-plan.md / 900s）
super-orch --from-plan --deploy --deploy-gate auto --deploy-plan docs/deploy-plan.md --deploy-timeout 1200

# 独立显式回滚（遵循 run.lock；先校验必需 env 键，执行 ## 5. Rollback Commands 并更新报告/摘要/归档）
super-orch --rollback

# 应急绕过回滚前必需 env 键校验（报告/输出明确标注 envCheckSkipped=true）
super-orch --rollback --skip-env-check
```

### 部署二期：项目级部署资产 `.super-orch/deploy/` 与统一发布 `super-orch release`

项目级可入库部署资产与多需求合并统一发布（默认零 LLM 成本、不自动 commit/push、不自动回滚；生产/高风险双硬锁始终生效）：

```text
.super-orch/deploy/
├── .gitignore                 # 忽略 local/ 与 *.local.*
├── config.json                # defaultEnv/autoTag/tagPattern/aiSummary/environments(profile,priorEnv,requirePriorEnv,...)
├── base.md                    # 六段基础部署模板（metadata + ## 1..6，无明文凭据）
├── profiles/<env>.md          # 环境模板：metadata 浅合并、Env Requirements 按键合并去重、六段章节整段覆盖
├── releases/                  # 可入库轻量发布台账 ledger.jsonl 与 <releaseId>.md 发布单摘要（--commit 仅本地提交此目录）
└── local/                     # 永不入库：profiles.local.env + <env>.local.env（写入 .git/info/exclude，排除出归档/git-guard/回滚）
```

```powershell
# 幂等初始化项目级部署资产（已有文件不覆盖）
super-orch release init

# 规划预览（锚点：--since > 台账最近 passed > 匹配环境最新本地 tag > 最近 20 提交兜底并标注「首次发布兜底区间」；
# 自动关联 archive/*/state.json、docs/prd/、docs/dev-reports/；仅展示 env 键名/就绪状态）
super-orch release plan --env staging [--since <ref>] [--ai-summary]

# 审阅预览后单次放行（run.lock 互斥；gated/生产高风险强制 --approve；复用 plan 固定的 releaseId/renderedPlanRelPath，
# 双指纹 planFingerprint + engineApprovalFingerprint 任一漂移/已消费即 blocked_gate；默认不自动提交或推送）
super-orch release run --env staging --approve [--commit] [--dry-run]

# 显式回滚最近一次 passed/failed 发布（--release-id 可指定；回滚前强制校验必需 env 键，
# 缺键阻断；显式 --skip-env-check 可绕过并在报告/台账/输出标注 envCheckSkipped=true）
super-orch release rollback --env staging [--release-id <id>] [--skip-env-check]

# 查询当前环境状态与历史发布台账（--json 便于脚本/助手消费）
super-orch release status --env staging [--json]
super-orch release history --env staging [--json]
```

- **模板继承与变量**：`base.md -> profiles/<env>.md -> 任务级 deploy-plan.md（可选 `Profile: <env>` 局部覆盖）` 三层合并后统一执行合规/健康检查合同/生产双硬锁校验；仅白名单内置变量 `{{ENV}}` / `{{COMMIT}}` / `{{BRANCH}}` / `{{RELEASE_ID}}` 允许替换，其他 `{{...}}`、未决占位符与明文凭据 fail-closed 阻断。单任务 `--deploy` 未声明 `Profile` 时 100% 沿用一期行为。
- **7 级私密 env 分层（仅内存合并、敏感值统一脱敏、绝不落盘/入库/归档）**：`process.env` > 运行时/CLI `extraEnv` 与 `.super-orch/runtime/live-inputs.local.env` > 当前 worktree `.super-orch/deploy/local/<env>.local.env` > 当前 worktree `profiles.local.env` > 主仓库 `.super-orch/deploy/local/<env>.local.env` > 主仓库 `profiles.local.env` > 既有 `.super-orch/live-tests/local/` 分层；单任务 `Profile: <env>` 自动按元数据推导环境读取对应 `deploy/local/<env>.local.env`。
- **产物分层与台账**：可入库 `.super-orch/deploy/releases/ledger.jsonl` + `<releaseId>.md`（`<YYYYMMDD-HHmmss>-<shortCommit>`）；本地不入库 `.super-orch/runtime/releases/latest-<env>.json` 指针与 `<releaseId>/`（`rendered-deploy-plan.md`、`deploy-preview.md`、`deploy-report.md`、`approval.json`）。
- **终态枚举**：`passed` / `failed` / `rolled_back` / `blocked_prior_env` / `blocked_gate` / `cancelled`；每次 run/rollback 终态均追加台账（含 `blockedKind`/`failedStage`），仅 `passed` 进入默认发布锚点与前置环境通过判定；`blocked_*`/`cancelled` 不消费 `approval.json`，进入实际执行（`passed`/`failed`）后 `approval.json` 标记 `consumed: true`；CLI 仅 `passed` 与 `rolled_back` 返回 0。
- **前置环境与双硬锁**：`priorEnv` 同 commit 无 `passed` 记录时默认警告，`requirePriorEnv: true` 硬阻断为 `blocked_prior_env`；生产/高风险始终强制干净工作区 + `--approve` 人工确认，不可绕过。
- **只读 AI 护栏**：`--ai-summary`（可选，默认不调用模型；复用 coder 模型/强度，可由 `config.json` 的 `aiSummary` 覆盖）、执行期 `onAiCheck` / `onDiagnose` 均启用受保护快照（任务级核心运行时产物 + 实际 deploy plan；release 额外覆盖 `.super-orch/runtime/releases/<releaseId>/` 目录、`latest-<env>.json` 与 `.super-orch/deploy/releases/ledger.jsonl`）与仓库工作树源码指纹校验，发现改动立即恢复受保护产物并拒绝继续。
- **本地标签与显式提交**：`config.json` `autoTag: true` 时成功后按 `tagPattern` 创建本地 Git Tag（默认不 push）；`--commit` 仅本地暂存/提交 `.super-orch/deploy/releases/` 台账变更（不 push、不提交业务代码）。
- **配套 Skill**：`skill/super-orch-release/SKILL.md` 随 `npm run install-skill` 安装，用于交互式确认环境/工作区/摘要润色/预览/风险与显式放行，绝不静默跳过人工确认。

### 中途掌舵 `/super-orch-btw` 与增量二期

在任务启动后的**同一 Orca 对话窗口**随时输入 `/super-orch-btw <问题或调整>`（Skill 名 `super-orch-btw`，避免与原生 `/btw` 冲突），或使用底层无锁 CLI：

```powershell
# 查看后台存活态、state 摘要、待消费队列、链式基线路径与最近消费回执（不获取 .super-orch/runtime/run.lock）
super-orch btw status [--json]

# 对暂存变更包做 0ms Shift-Left 校验（格式/变更类型/PRD 完整性/占位符/凭据防泄露/合并态 plan+cases+覆盖预检）
super-orch btw validate --dir .super-orch/runtime/btw/staging/<draft-id> [--json]

# 校验通过后原子迁入 .super-orch/runtime/btw/inbox/<id>/，返回 id/changeType/summary/backendRunning/currentStep/effectiveAfterStep/queuedCount/cancelCommand
super-orch btw submit --dir .super-orch/runtime/btw/staging/<draft-id> [--json]

# 查看待消费与最近已消费记录；仅可撤销仍在 inbox 中未被后台消费的变更包
super-orch btw list [--json]
super-orch btw cancel <id> [--json]
```

- **L0 纯问答**：`/super-orch-btw 现在到哪一步了/为什么失败` 直接基于 `btw status`/状态文件答复，不创建变更包、不打断、不改路线。
- **四类变更包**（`.super-orch/runtime/btw/staging/` 草稿 → `validate` → `submit`）：`note_only`（追加 Steering Notes/Log 注入后续步骤，不回退；`manifest.cancelDeploy: true` 或 `steeringNotes` 以 `[cancel-deploy]`/`cancel_deploy`/`取消部署` 开头可在部署前安全点确定性取消部署）、`patch_tests`（更新校验命令或 Live Cases；修改 Verify Commands 时保留 implement 但强制重跑新校验，仅改 cases/Live Plan 按需重跑 input_gate / live_verify）、`delta_implement`（默认跳过 refine 直接增量实施，`needRefine: true` 时补跑 1 轮只读 `btw_refine`；保留一期成果并合并利用审计待修项 `merged-review.md`）、`rollback_and_redo`（回滚到指定 checkpoint 重做；`startedDirty` 时禁止回滚 `base` 并安全降级为 `delta_implement`）。
- **连续追发链式叠加**：`btw status --json` 的 `effectiveBaselinePaths` 指向最后一条携带该文件的排队包内路径；后台在安全点按 FIFO 一次性合并（文件取最新、delta/steeringNotes 按序拼接、changeType 取最高优先级、needRefine 取逻辑或）并原子应用，不消耗 `replanCount`，单独累计 `steeringCount` 与 `steeringHistory`，`--status` 输出 `steeringCount`/`deltaCycle`/`pendingBtwCount`/`steeringHistory`。
- **二次确认护栏**：`rollback_and_redo` 投递前必须经交互式提问卡片明确确认；后台非运行态（暂停/等待人工/熔断/已完成）投递成功后必须弹窗选择 `立即拉起后台继续执行（推荐）` 或 `仅排队暂不拉起`，确认后才运行 `super-orch --resume --spawn`，不静默拉起。
- **已完成任务增量二期**：`completed` 且未提交状态检测到待消费 inbox 时，`--resume` 免 `--force` 唤醒并递增 `deltaCycle`、保留一期 `baseCommit`/`publishedPrd`/`formalReportPath`/`calls[]`；增量实施、审计与验收后原位更新同一份已发布 PRD 与正式开发报告（不生成 `-2.md` 重复副本），同时生成新的过程快照归档（保留一期归档），`summary.md` 与 Orca 侧边栏同步呈现 Steering 消费摘要。
- **Skill 安装**：`npm run install-skill` 会同时安装 `super-orch` 与 `super-orch-btw` 到 `~/.agents/skills/` 与 `~/.gemini/config/skills/`。

### Orca 原生 needs-input / 任务完成状态对接（默认关闭，opt-in）

默认**不**启用 Orca 原生 agent hook 上报，以保持终端输出在 Orca Desktop / Mobile 中默认可见。原因：Super-Orch 通过 `/hook/opencode2`（或 `/hook/opencode`）以 `opencode2` 智能体身份上报状态后，Orca 会把这个终端窗格识别成可聊天的 OpenCode 2 智能体会话，手机端/桌面端默认显示 native chat 视图（空的“与 OpenCode 2 开始聊天”）而不是终端 stdout，需要手动切回终端模式才能看到输出。

默认路径沿用 Orca CLI 同步：worktree 状态/comment + unread 红点 + 终端 BEL 铃（`needs_human` / `circuit_broken` / 中断 / Stage 7 人工阻断时），终端输出始终是主界面。

如需此原生状态能力，可显式在运行环境设置 `SUPER_ORCH_ORCA_AGENT_HOOK=1` 重新启用（非 Orca 终端或旧版 Orca 仍会自动降级）：

- 运行 / 续跑 / 步骤推进：`working`（`SessionBusy`）；
- `needs_human`、`circuit_broken` 或流程中断：`waiting`（`AskUserQuestion`，通知正文携带具体 `humanAction` / 错误与 `super-orch --resume` 提示），桌面端与手机端可显示 `?` / Needs You；
- 成功完成：`done`（`SessionIdle`）；
- 进程退出后由短生命周期 detached helper 在 shell 空闲时补发一次状态，避免 Orca 在 shell 恢复提示符的瞬间清掉等待 / 完成状态；`.super-orch/runtime/state.json` 的 `orcaAttentionTarget` 会记住等待中的 pane，之后从 Orca Chat 或其它终端 `--resume` 也能清除旧 pane 的等待状态。

Orca Mobile 推荐通知配置（仅在启用上述 opt-in 时相关）：**启用通知** 开、**仅在智能体需要我时** 开（只过滤“任务完成”推送，保留 needs-input 推送）、**仅在我离开时** 按需；桌面端 Settings → Notifications 的 **Agent needs input** 保持开启（默认开启）。hook 请求失败、不在托管终端、开关未开启或使用旧版 Orca 时自动降级为 unread 红点 + terminal BEL 回退，不影响主流程。开启 opt-in 后如果手机端默认进入聊天视图，手动切到终端模式即可看到完整输出。

### 断点续跑与恢复语义（`--resume`）

- **步骤边界断点**：每个流程步骤完成即原子落盘 `.super-orch/runtime/state.json`（`completedSteps` / `steps` / `checkpoints` / `sessions` / `calls` / `status` / `error` / `errorHistory`）；中断发生在步骤中途时，该步骤会整步重跑，已完成步骤不会重复执行。
- **恢复原运行配置**：`state.config` 保存完整生效配置快照（模型与强度、verify、审计轮数、strict/force 标志、超时、报告/归档选项等）。`--resume` 默认 `显式 CLI > 保存的 state.config > .super-orch/runtime/flow.json > 内置默认值`，并打印与上次配置的差异；传 `--ignore-saved-config` 可忽略快照重新解析配置，`--no-strict-audit` / `--no-force-audit-2` 可显式关闭对应布尔项，`--verify` 会同时清除快照中的 `noVerify`。
- **特殊暂停态可续**：
  - `refine` / `audit` 的 `needs_human`：人工改完 `plan.md` / 代码后 `--resume` 直接继续；`audit` 暂停期间未提交的工作区修改会自动打成 checkpoint 并纳入重审 diff；
  - `--strict-audit` 终态门控暂停：`--resume` 会重新打开被门控的 `audit_N + fix_N` 步骤，在捕获人工修改后重新审计，而不是在同一门控原地重复报错；
  - `ABORT_TO_HUMAN` replan 归为 `needs_human`，解决阻塞后 `--resume` 可从当前未完成步骤继续；
  - `live_verify_gate`（前台/DeskDive 门控）：`--resume` 置 `liveVerifyGateApproved = true` 放行本次执行后复位；
  - `live_verify_env_blocked` / `live_verify_lock_busy` / `live_verify_coverage_gap`：保留 `passedCases` / `pendingCases` / `driversUsed` / `fallbackToDeskdive`，`--resume` 优先从被阻断/未执行用例继续（`coverage_gap` 需补齐用例/环境后重跑）并在 TTY 原地等待退出后兼容续跑；
  - `prd_gate`（产品文档人工确认门控）：`--resume` 置 `prdGateApproved = true` 并清除 `prdGateNeedsHuman`，重新校验（可能已被人工手改甚至改为 `none` 的）`.super-orch/runtime/prd.md`，基于确认版 PRD 继续执行未完成的 `plan` 或 `refine`；
  - `input_gate`（pre-implement 人工输入门控）：`--resume` 清除 `inputGateNeedsHuman` 并重新读取 `.super-orch/runtime/live-inputs.local.env` 重检 readiness/Android 探测；通过后直接进入 implement，不重跑已完成的 refine；仍缺失则继续 `needs_human` 并更新缺失键名；
  - `live_verify_failed` / `live_triage_abort`：重置本轮 `fixRoundsRun = 0`（保留累计 `totalFixRoundsRun`）并清空 `passedCases` 强制复测；
  - `post_live_strict_audit_gate`：仿照 `strict_audit_gate` 移除 `audit_post_live`/`fix_post_live` 已完成标记并重置 `phase = "audit_post_live"`，捕获人工修改后重审。
- **跨 Worktree 资源锁**：阶段 7 按驱动申请 `os.tmpdir()/super-orch-locks/` 下 `desktop.lock` / `app-<slug>.lock` / `adb-<serial>.lock`，活进程占用短暂等待后暂停 `needs_human`，死进程残留锁按 PID 存活检测自动接管；暂停或中断立即释放全部资源锁与 `.super-orch/runtime/run.lock`。
- **中断与并发保护**：`SIGINT` / `SIGTERM` / `SIGHUP` / `SIGBREAK` 会先清理活动子进程树并将状态落盘为 `paused`（保留 `currentStep` 与 `errorHistory`），再退出；每次运行持有 `.super-orch/runtime/run.lock`（记录 PID），阻止同 Worktree 并发双跑，死进程残留的锁会自动接管。
- **容错与幂等收尾**：失效/过期的 opencode `sessionId` 会自动降级为全新会话并重试（附中断续接提示），不再 Fail-Fast 卡死；`report`、`publish`、`archive` 独立记账，发布正式报告与归档后跳过重复执行；已完成（`completed`）的运行默认拒绝 `--resume`，需显式 `--force` 才幂等重跑收尾。`--status` 会输出 `errorHistory` 最近 10 条错误记录。

### Refine 阶段护栏

- **0ms 本地 Pre-flight**：进入 Refine 前自动补齐缺失骨架节（`## Open Questions (Q&A)`、`## Replan Log`），检查 `## Scope & Files` 中引用的现有路径是否存在，并校验 `## Verify Commands` 是否为模板占位或含 `[TODO]/[TBD]`；同时校验 `## Live Verification Plan`（合法驱动、`Base Suite` 引用存在且路径严格位于仓库内并含有效 `E2E-<n>` 用例、无占位符、无明文密码/Bearer/API Key/私钥泄露；旧计划缺失该节按 `none` 兼容）。
- **单数据源（DeepSeek 只读 JSON → Harness 写入）**：DeepSeek 在 `refine-ask` 阶段完全只读，只返回结构化 JSON（`no_questions / question_count / blocking_count / questions[]`），由 Harness 确定性地分配不冲突 `Q<n>` ID、去重并写入 `## Open Questions (Q&A)`；同时保留旧版 `NO_QUESTIONS` 文本回退与 Q&A-only 越界恢复兜底。
- **按 `mode` 区分力度 + Round 2 续接**：`--from-plan` 聚焦可执行性核验（路径/签名/调用方/校验命令），`--task` 做更全面的方案挑战；Round 2 优先续接 Round 1 的 `coderRefine` 会话并附带 `.super-orch/runtime/refine-plan.diff`。
- **严格早锁与非阻塞自动默认**：早锁须满足真实 `Locked Plan`、就绪的 `Verify Commands`（兼容 `--no-verify` / `--verify` 与显式 `none`）、Q&A 无未解决顶层条目；若本轮仅含非阻塞建议（`blocking_count === 0`）且计划已就绪，自动标 `[AUTO-DEFAULT]` 并提前锁定跳过 Neo。
- **对称源码护栏与人工介入逃生阀**：`plan`、`refine-ask`、`refine-answer` 均通过增强版指纹（覆盖 `HEAD` commit、staged/unstaged diff、status、untracked）防篡改业务源码，fail-fast 前自动还原被污染的 `.super-orch/runtime/plan.md`（PRD 启用时一并还原 `.super-orch/runtime/prd.md`）；Neo 确认存在需人工拍板的阻塞项时可返回 `needs_human: true`，流程置为 `needs_human` 并亮红点暂停，用户答复后执行 `super-orch --resume` 续跑。
- **PRD 业务真源与需求合规审计**：preflight 在 `prdEnabled` 时校验必需章节（1/2/3/5 非空、4 节存在）、占位符与明文凭据并将不就绪项写入 notes 且作为 Refine 早锁/终锁条件；`refine-ask` 只读保护 `.super-orch/runtime/prd.md`，`refine-answer`/`replan` 允许 Neo 修订 PRD 细节并追记 `## 6. 变更记录`（核心规则/UI 实质变动须 `needs_human`）；锁定后 `.super-orch/runtime/prd.md` 纳入受保护文件快照，Coder 在 implement/verify-fix/self-review/fix_N/live_verify/live_fix/fix_post_live/report 的篡改自动还原并计入 `protectedAiRestoredCount`；Self-Review、Audit 1-3、Post-Live Audit 与 Live Verify 提示词注入需求合规审计与 PRD 交互验收预期。
- **独立 Live Cases 文件契约与覆盖门禁**：`## Live Verification Plan` 保留环境/驱动/门控/Base Suite/Target & Preconditions/Test Data Scope 元信息，并通过 `Test Cases File:` 指向仓库内相对路径（默认 `.super-orch/runtime/live-verify-cases.md`；显式 `liveCasesFile` 与 plan 冲突/绝对路径/越界/命中 harness 保留路径/指向目录均阻塞；非 `.super-orch/runtime/` 自定义路径在 `refine-answer` 与 `live_triage` 通过 git-guard `extraExcludes` 放行，并在 WIP checkpoint 中排除）。独立 cases 文件包含机器可读 `## Required Human Inputs`（`env: KEY (required|optional, secret|plain) — 说明`；`manual: task-id (required|optional) — 说明`，归一化为 `ACK_<UPPER_SNAKE_ID>=1`）与 `## Test Cases`（每条 `E2E-<n>` 声明 `Surface: backend|web|desktop|android` 与可选 `Driver:`，保留 Steps/Assert/Expected/Teardown）；Base Suite 与旧内联 `## Test Cases` 继续兼容并共同计入 `validCaseCount`，跨内联/cases 文件/Base Suite 的重复 `E2E-<n>` ID 阻塞。`Drivers` 表示多端**组合**（如 `orca-browser, adb`）而非优先级链；每个 `Affected Surfaces` 至少 1 条 valid E2E（Driver 与 Surface 兼容：backend/web→orca-browser|playwright、desktop→orca-computer|deskdive、android→adb）或带非空理由的 `Surface Exemptions`；Scope 路径启发式识别 Android（`.java/.kt/.kts/.gradle/AndroidManifest.xml/res/` 或 `android/` 等）却无 android 覆盖/豁免时 preflight 阻塞。cases 文件同样执行凭据泄露扫描且不回显命中值。
- **pre-implement 输入门控**：refine 锁定后、Stage 3 implement 前独立执行；首次缺失时自动生成 `.super-orch/runtime/live-inputs.local.env` 模板（含 `KEY=` 与 `ACK_<ID>=`；已有文件绝不覆盖/改写/清空）。解析支持 `KEY=VALUE`、`#` 注释、`export` 与可选单/双引号且不做 shell 展开；统一以 `mergeLiveEnv(process.env, fileEnv)` 合并（OS 非空环境变量严格优先于本地文件）；required env 缺失/空/占位符（`<...>`/`TODO`/`TBD`/`CHANGEME`/`xxx` 等）或 required manual ACK 非 truthy（`1/true/yes/on`）视为未就绪；Android/adb 场景同步探测目标 `adb_serial`/任一在线 device。未就绪保存 `status=needs_human`、`inputGateNeedsHuman`（仅键名/状态/文件路径，无值）、发 Orca `🙋 [等待输入]` comment + unread + 终端 BEL，并提示 `.super-orch/runtime/live-inputs.local.env` 路径与缺失键；`--resume` 重检通过后直接进入实现。
- **敏感 env 注入与脱敏边界**：仅 Stage 7 的 `live_verify`（含 `final_verify`）与 `live_fix` 通过 `callOpencode` 向子进程注入 4 级合并本地 env（OS > `.super-orch/runtime/live-inputs.local.env` > 当前 Worktree `.super-orch/live-tests/local/profiles.local.env` > 主仓库 `.super-orch/live-tests/local/profiles.local.env`）以及解析后的 `LIVE_ASSET_ROOT_<ROOT>`/`root.env`/`LIVE_FIXTURE_<ID>` 路径（每次重试透传）；`live_triage`、`audit_post_live`、`fix_post_live`、`generate_report` 及 Stage 1–6 从不注入本地 env。`runOpencode` 支持 `extraEnv`、`redactValues` 与可注入 `spawnFn`，并在写入 `logger.raw`、activity reporter 文本/工具入参、错误消息及返回 `text`/`errors` 前按长度降序将非空敏感值（排除短于 4 字符与纯 ACK 布尔值）确定性替换为 `[REDACTED]`；pipeline 同步脱敏 state/summary/Orca 通知/`e2e-report.md`。`.super-orch/runtime/live-inputs.local.env`、`.super-orch/live-tests/local/` 及任何 `*.local.env` / `*.local.json` 私有文件永不归档、不被 stale 清理或 rollback 删除。
- **项目级 `.super-orch/live-tests/` 资产护栏**：锁定后 coder 阶段只读保护 `.super-orch/live-tests/fixtures/reference/` 与既有 L0 Smoke/L1 Core 套件（违规修改自动还原并计数）；`.super-orch/live-tests/local/` 自动写入 `.git/info/exclude` 且永不进入 WIP checkpoint/diff/fingerprint；`report` 阶段同样以源码指纹 + 快照保护已晋升的 `.super-orch/live-tests/` 资产；Stage 7 PASS 自动晋升绝不修改/删除 `fixtures/reference/`、只追加用例、全库 `E2E-*` 去重并规范化稳定 ID、拦截明文凭据与本地 secretValues、按体积/扩展名分流 `fixtures/generated/`（`repo_gen`）或 `local/fixtures/`（`local_big`）或显式 `readonly: false` 外部根（绝不写 `readonly: true` 外部目录），并按 SHA-256 复用既有 fixture、改写 `Fixtures:` 引用。

### Review 阶段护栏

- **`cp0` 基线与 `self_review` 零改动快跳过**：`implement` 通过校验后先打临时基线 `cp0`；独立新会话 `self_review` 若相对 `cp0` 无业务代码变动，自动跳过重复 `verify` 并直接复用 `cp0` 作为 `cp1`；若有改动则复跑校验且可安全回滚至 `cp0`。
- **0ms Pre-Audit 确定性体检**：导出 `review-N.diff` 时自动在 `# Diff Context` 中注入 Verify 实况、Scope Drift（对比 `## Scope & Files`）、`startedDirty` 提醒、新增行坏味提示（`TODO/FIXME/debugger/console.log`）以及上轮漏答的 blocking ID。
- **分文件优先级预算 Diff 与二进制安全**：未跟踪二进制文件仅输出字节大小摘要；超 `maxDiffChars` 时按 **核心源码 > 测试 > 文档/配置/Fixture** 排序并做单文件软上限截断，避免大 fixture/测试文件饿死核心源码 diff（支持 `.super-orch/runtime/flow.json` 的 `diffExcludes` 扩展排除列表）。
- **稳定 Finding ID 与强一致性 Fail-Closed**：`review-1.md` 使用 `B1/R1`、`review-2/3.md` 使用 `B2-1/R2-1`；`extractVerdictFromReviewText` 忽略代码块内伪指令；`blocking_count > 0` 或报告正文含 `[blocking]` 时一律强制升级为 `RE_REVIEW`；`fix_N` 完成后校验 `.super-orch/runtime/fix-N-response.md` 是否覆盖全部 `B*` ID。
- **全链路护栏与人工续跑**：`audit`、`replan`、`report` 均校验业务源码指纹，`self_review`/`fix_N`/`report`/`live_verify`/`live_fix`/`fix_post_live` 均按阶段保护 `.super-orch/runtime/` 输入与独立 cases 文件；锁定后独立 cases 文件纳入受保护快照，普通 coder implement/fix/self-review/replan 不得修改（违规自动还原并计入 `protectedAiRestored`）；`self_review`、Audit 1/2/3 与 `audit_post_live` 全部读取 cases 文件并对照实际 git diff 检查 `Affected Surfaces`/新增路由、Activity、控件标签、断言、数据前提、过期 E2E 与 `Required Human Inputs` 漂移，将问题作为 Finding 写入对应 review 文件；Pre-Audit 上下文附带 cases 路径、`surface→passed/planned` 覆盖摘要与实际 diff 端漂移事实；只有当对应 review 文件明确包含指向 cases 文件相对路径的 Finding（如 `path:line` 或 `Update <casesRelPath>`/`Test Cases File`）时，该轮 fixer 才可按白名单更新 cases 文件并须在 `.super-orch/runtime/fix-N-response.md` / `.super-orch/runtime/fix-post-live-response.md` 记录 `cases-updated`，否则快照还原并由下轮审核（audit 或 post-live audit）复检；`live_triage` 的 `PATCH_TEST_CASES` 仅允许修改独立 cases 文件 + `## Replan Log`，禁止改 plan 其他节或删减受影响端覆盖（违界/覆盖率缺口自动还原）；`audit` 触发 `needs_human` 后用户可直接手改代码或改 `plan.md` 再 `super-orch --resume`（自动捕获新检查点防误回滚）；`replan` 失败或越界不消耗 `maxReplans` 额度并还原 `plan.md`。
- **默认 3 轮审修与严格终态门控**：`--max-audit-rounds` 默认 `3`，仅在二审仍留 `blocking > 0` 或 `fix_2` 触发 `replan` 时追加增量 `audit_3` + `fix_3`；`--strict-audit` 在末轮仍留 `blocking > 0` 且终修后无复审时暂停为 `needs_human` 亮红点，人工修复后 `--resume` 会重新打开该轮审计 + 修复步骤重审（`auditNeedsHuman.kind = strict_audit_gate`）。

### 耗时与 Token 统计口径

- **按实际调用记账**：`state.calls[]` 明细记录每次模型调用（含 `verify-fix`、瞬态重试、Replan 恢复）与本地校验耗时，按实际模型 ID 分账；
- **四类 Token 分开列**：新输入 `input_tokens`、缓存命中 `cache_read_tokens`、输出 `output_tokens`、思考 `thinking_tokens`，避免把缓存命中混入新输入误判成本；
- **三处呈现**：终端每步收尾单行 + 结束时 Unicode 看板表；`.super-orch/runtime/summary.md` 与 `docs/dev-reports/` 正式报告附录的确定性 Markdown 表格；`super-orch --status` / `super-orch --stats` 随时回查（旧版 `state.json` 无 `calls[]` 时自动从 `steps` 兼容折算）。
- **Review 效能度量**：`state.reviewMetrics` 与 `super-orch --stats` 额外汇总一审通过率（Audit 1 `APPROVE`）、多轮 Blocking 收敛率、`self_review` 实际改动率以及护栏触发次数（源码越界 / 受保护 `.super-orch/runtime` 与 cases 文件还原 / Diff 截断）；`super-orch --status` 同步展示 `finalAuditVerdict`、`replanCount`、`checkpoints`、`refineNeedsHuman`、`inputGateNeedsHuman`、`auditNeedsHuman`、`reviewUnresolvedWarning`、`reviewMetrics`、`liveCasesFile`、`liveVerifyCoverage`、`liveVerifyWait`、`liveVerifyStatus`/`liveVerifyNeedsHuman`/`liveVerifyProgress`/`liveVerifyMetrics`（仅键名/状态，不显示输入值）。
- **阶段 7 Live Verify 效能口径**：`live_verify`、`live_fix`、`live_triage`、`audit_post_live`、`fix_post_live` 的模型调用与阶段内静态校验均写入 `state.calls[]`；`computeRunStats(state).liveVerify` 给出阶段 7 调用次数、耗时与四类 Token 小计并在 `renderStatsMarkdown` 追加汇总行；`computeLiveVerifyMetrics(state)` 从 calls/progress/status/steps 确定性派生尝试次数、用例通过率、修复轮次、triage 次数、降级、增量审计结论等，收尾固化到 `state.liveVerifyMetrics`，历史归档缺字段时实时派生并在 `--stats` 渲染 `Live Verify 效能汇总` Unicode 看板表。

### 项目级真实测试资产库（`.super-orch/live-tests/`）与分层回归

用 `super-orch --init-live` 幂等创建项目级、可进 Git 的真实测试资产库（已有文件绝不覆盖；自定义 `--live-tests-dir <dir>` 仅允许仓库内相对路径，拒绝绝对路径/盘符/`..`/NUL 与 `.super-orch/runtime` 等保留路径）：

```text
.super-orch/live-tests/
├── .gitignore                     # 忽略 local/、*.local.env、*.local.json
├── config.json                    # project 级约定（fixtureMaxBytes/fixtureAllowedExts/corePromoteHighlight 等，不含本机绝对路径）
├── accounts.json                  # 账号角色声明：id/role/dataMode/surfaces/envKeys({key,secret})/namespacePrefix/forbidden，零明文凭据
├── profiles.example.env           # 本地 env 模板
├── fixtures/
│   ├── manifest.json              # roots 逻辑根（reference/repo_gen/local_big 及可选 external）+ fixtures 登记（id/root/path/purpose/tags/required/sha256/addedBy）
│   ├── reference/                 # 人工黄金基准样本，AI 绝对只读
│   └── generated/                 # AI 自动晋升的小型参考样本
├── suites/
│   ├── smoke.md                   # L0 Smoke（默认总是推荐/最先执行）
│   ├── core-flows.md              # L1 Core（命中核心路径或跨端改动时须选中或豁免；晋升需人工 git diff 高亮审核）
│   ├── branches/<module>.md       # L2 Branch（frontmatter paths glob 命中 Scope 时须选中或豁免）
│   └── regressions/<module>.md    # L3 Regression（同上）
└── local/                         # 永不进 Git：profiles.local.env、paths.local.json、fixtures/（大体积/二进制本地样本）
```

- **Git 隔离**：`<liveTestsDir>/local/` 自动写入 `.git/info/exclude`（兼容 Worktree），且 WIP checkpoint / diff / fingerprint / rollback / archiving 均显式排除，`report` 阶段还会用指纹 + 快照保护已晋升资产。
- **4 级本地输入优先级（非空优先）**：`OS 环境变量` > `.super-orch/runtime/live-inputs.local.env`（单次任务覆盖） > 当前 Worktree `.super-orch/live-tests/local/profiles.local.env` > 主仓库 `.super-orch/live-tests/local/profiles.local.env`（兼容 Orca 多 Worktree 继承）。
- **4 级外部资源根优先级**：CLI `--live-asset-root name=path` / OS 环境变量（`root.env` 或默认 `LIVE_ASSET_ROOT_<UPPER_NAME>`）> `.super-orch/runtime/flow.json` 的 `liveAssetRoots[name]` / `.super-orch/runtime/live-inputs.local.env` 对应 env 键 > 当前 Worktree `local/paths.local.json`/`profiles.local.env` > 主仓库同名文件。外部资源根默认 `readonly: true`，只有 manifest 显式 `readonly: false` 才允许大素材分流写入；校验相对路径不逃逸根、文件存在与可选 `sha256`。
- **用例元数据与红线**：独立 cases 文件每条用例支持可选 `Account:`、`Fixtures:`（必须在 manifest 登记）、`DataMode: readonly|isolated-write|destructive`、`Promote: none|core|branch:<module>|regression[:<module>]`、`Tier: L0|L1|L2|L3` 与非空 `Teardown:`。`readonly` 账号用于 `isolated-write`/`destructive` 会被 Pre-flight 与 Pre-Implement Gate 确定性阻塞；`isolated-write` 缺少非空 Teardown 给出警告/校验提醒；引用账号的 `envKeys` 自动并入 `Required Human Inputs`。
- **Scope-driven 选集**：套件 frontmatter 声明 `tier/module/surfaces/paths/tags/default_account/data_mode/requires_accounts/requires_fixtures`。计划用 `Selected Suites`（与 `Base Suite` 统一加载去重和安全校验）显式选中，或为命中路径的 L2/L3 与核心 L1 套件给出非空理由的 `Suite Exemptions`；Stage 7 按 `L0 Smoke -> L3 Delta -> L2 Branch / L3 Regression -> L1 Core` 顺序执行。
- **5 道确定性自动晋升门禁**：Stage 7 PASS 后扫描通过且标注 `Promote:` 的用例与 `.super-orch/runtime/live-fixtures-staging/`：
  1. `fixtures/reference/` 只读不动，既有 L0/L1 只追加不删改；
  2. 扫描全库 `E2E-*` 去重，泛用 `E2E-<n>`/冲突 ID 规范化为 `E2E-<MOD>-<n>` 或 `E2E-REG-<YYYYMMDD>-<n>` 并写 `<!-- promoted-from: <slug>:<origId> -->`，`--resume`/重跑幂等跳过；
  3. 用例与文本样本执行凭据模式 + 本地 secretValues 扫描，命中即拒绝并记录 `skippedSecrets`（不回显秘密值）；
  4. 单文件 `<= liveFixtureMaxBytes`（默认 1MB）、累计 `<= 5 * liveFixtureMaxBytes` 且扩展名白名单 → `fixtures/generated/`（`repo_gen`）；否则分流可写外部根或 `local/fixtures/`（`local_big`），绝不写 `readonly: true` 外部根；
  5. 按 SHA-256 去重复用既有 fixture ID 并改写晋升用例的 `Fixtures:` 引用。`Promote: core` 追加到 `core-flows.md` 并写 `<!-- promoted-by: <slug> | core-addition-review -->`，在日志、`.super-orch/runtime/summary.md` 与报告“测试资产沉淀清单”中高亮提醒人工 `git diff` 核对；所有晋升改动不自动 commit。

---

## 七、配置与校验熔断优先级

### 默认模型与思考强度

| 角色 | 默认模型 ID | 默认强度 | 实际透传方式 | 支持档位 |
| :--- | :--- | :--- | :--- | :--- |
| **Planner / Auditor (Neo)** | `gemini-4-neon-high` | `high` | `agy --model <id> --effort <level>` | `none` / `low` / `medium` / `high` / `xhigh` / `max` / `default` |
| **Coder / Refiner (DeepSeek)** | `opencode-go/deepseek-v4.1-flash` | `max` | `opencode run --model <id>#<variant>` | `low` / `high` / `max` / `default` |

- **自动推导与防冲突规则**：
  - 未显式配置 `neoEffort` 时，若 `neoModel` 自带强度后缀（如 `gemini-4-neon-xhigh`），自动推导并传递 `--effort xhigh`；显式指定 `--neo-effort` 或 `flow.json` 的 `neoEffort` 时以其为准。
  - 若 `coderModel` 本身已包含 `#variant`（如 `opencode-go/deepseek-v4.1-flash#max`），不再重复拼接 `coderEffort`。
  - 传入 `default` 或 `auto` 可不发送强度参数，交由服务端使用默认值。
  - `state.config` 与 `.super-orch/runtime/summary.md` 的 `Models` 行会记录当前运行实际使用的模型与强度。
- **覆盖优先级**：CLI 参数（`--neo-model` / `--neo-effort` / `--coder-model` / `--coder-effort`）> 项目级 `.super-orch/runtime/flow.json` > 内置默认值。

### 校验熔断命令（Verify Commands）4 层优先级

1. **命令行参数**：`--verify "pnpm typecheck"`（或 `--no-verify` 关闭校验）
2. **项目级配置 `.super-orch/runtime/flow.json`**：`"verify": ["npm run typecheck", "npm test"]`
3. **`.super-orch/runtime/plan.md` 中的 `## Verify Commands` 代码块**：阶段 A 对齐时由 Neo 结合本次改动精准填写（写 `none` 可显式跳过）
4. **自动探测兜底**：依次探测 `package.json`（`typecheck`/`check`/`build`/`test`）、`gradlew`、`Cargo.toml`、`go.mod`、`pyproject.toml`

### 项目级配置文件 `.super-orch/runtime/flow.json`（可选）

```json
{
  "neoModel": "gemini-4-neon-high",
  "neoEffort": "high",
  "coderModel": "opencode-go/deepseek-v4.1-flash",
  "coderEffort": "max",
  "maxRefineRounds": 2,
  "maxVerifyRetries": 2,
  "maxReplans": 1,
  "maxAuditRounds": 3,
  "strictAudit": false,
  "liveVerify": true,
  "maxLiveFixRounds": 3,
  "liveVerifyGate": "auto",
  "postLiveAudit": true,
  "liveVerifyTimeoutMs": 900000,
  "liveCasesFile": ".super-orch/runtime/live-verify-cases.md",
  "liveHumanWaitTimeoutMs": 600000,
  "liveTestsDir": ".super-orch/live-tests",
  "liveAutoPromote": true,
  "liveAssetRoots": {},
  "liveFixtureMaxBytes": 1048576,
  "diffExcludes": [],
  "verify": ["npm run typecheck", "npm test"],
  "reportDir": "docs/dev-reports",
  "prd": true,
  "prdDir": "docs/prd",
  "prdGate": "auto",
  "report": true,
  "archive": true,
  "keepWip": false
}
```

### CLI 参数速查

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `--from-plan` | - | 从已有 `.super-orch/runtime/plan.md` 启动全自动闭环（自动探测已有 `.super-orch/runtime/prd.md`） |
| `--from-prd <path>` | - | 从已有产品文档（PRD）启动（与 `--from-plan`/`--task` 互斥；支持 `--spawn`） |
| `--task "<text>"` | - | 从一句话需求启动（Neo 先生成纯业务 `.super-orch/runtime/prd.md` → `prd_gate` 确认 → `.super-orch/runtime/plan.md`） |
| `--init-prd` | - | 幂等生成纯业务 6 节 `.super-orch/runtime/prd.md` 模板（已有文件不覆盖） |
| `--prd-dir <dir>` / `--no-prd-dir` | `docs/prd` | 正式 PRD 发布目录；`--no-prd-dir` 跳过发布正式 PRD |
| `--prd-gate` / `--no-prd-gate` | `auto` | `auto`（`--task` 触发确认门控，`--from-plan`/`--from-prd` 跳过）/ 强制 / `never` |
| `--no-prd` | `false` | 完全关闭 PRD 生成、门控、保护、终版校准与发布（保持 100% 向后兼容） |
| `--resume` | - | 从 `.super-orch/runtime/state.json` 断点续跑（默认恢复保存的完整运行配置，CLI 显式覆盖） |
| `--ignore-saved-config` | `false` | `--resume` 时忽略 `state.config` 快照，按 `.super-orch/runtime/flow.json` / 默认值 / CLI 重新解析配置 |
| `--force` | `false` | 允许对已完成（`completed`）的运行执行幂等收尾重跑（不重复发布报告/归档） |
| `--status` | - | 输出当前进度 JSON（含最近 10 条 `errorHistory`、`steeringCount`/`deltaCycle`/`pendingBtwCount`/`steeringHistory`、`prdEnabled`/`prdSourcePath`/`prdGateNeedsHuman`/`prdGateApproved`/`publishedPrd`、cases 文件路径/覆盖矩阵、输入门控与 Stage 7 原地等待状态及缺失键名）与已跑步骤/分模型耗时 Token 看板 |
| `--stats` | - | 扫描 `.super-orch/runtime/archive/*/state.json` 汇总历次任务分模型耗时与 Token |
| `--spawn` | `false` | 通过 `orca terminal create` 在当前 Worktree 开托管终端异步运行 |
| `--neo-model <id>` | `gemini-4-neon-high` | 规划、重规划与审计模型 |
| `--neo-effort <level>` | `high`（或随模型后缀推导） | 显式传给 `agy --effort`（`none\|low\|medium\|high\|xhigh\|max\|default`） |
| `--coder-model <id>` | `opencode-go/deepseek-v4.1-flash` | 细化、编码、自审、修复与报告提炼模型 |
| `--coder-effort <level>` | `max` | 拼接为 `opencode --model <id>#<variant>`（`low\|high\|max\|default`；模型 ID 自带 `#variant` 时跳过） |
| `--rounds <n>` | `2` | DeepSeek ↔ Neo 最大讨论轮数（支持 `NO_QUESTIONS` 早停） |
| `--verify "<cmd>"` / `--no-verify` | 自动解析 | 显式指定或关闭校验熔断命令 |
| `--verify-retries <n>` | `2` | 校验失败时同会话自动修复次数 |
| `--max-replans <n>` / `--no-replan` | `1` | 遇阻回弹 Neo 受控动态重规划最大次数 |
| `--max-retries <n>` | `2` | 可重试瞬态/超时异常最大自动重试次数（认证/额度/参数错立即 Fail-Fast） |
| `--step-timeout <seconds>` | `2700` | 单步宽松总超时上限（45 分钟，避免大任务正常干活被误杀） |
| `--idle-timeout <seconds>` | `300` | 静默卡死超时（连续 5 分钟无任何输出即触发判定与重试） |
| `--report-dir <dir>` / `--no-report-dir` | `docs/dev-reports` | 正式开发报告输出目录（支持相对路径或绝对路径如 Obsidian 目录） |
| `--slug <name>` | 自动推导 | 自定义归档目录与正式报告文件名短名 |
| `--no-report` / `--no-archive` | 均开启 | 跳过精炼报告生成或跳过 `.super-orch/runtime/archive/` 归档 |
| `--verbose` / `-v` | `false` | 逐条打印所有读写与命令工具调用（默认开启高信噪比聚合：自动合并同文件连续编辑与只读探索） |
| `--max-audit-rounds <n>` | `3` | Neo 审计最大轮数（1~3；第 3 轮仅在二审仍留 `blocking` 或 `fix_2` 触发 `replan` 时运行） |
| `--strict-audit` | `false` | 末轮审计仍留 `blocking > 0` 且终修后无复审时，暂停为 `needs_human` 亮红点（不直接标完成）；人工修复后 `--resume` 重开该轮审计 |
| `--no-strict-audit` | - | 显式关闭 `strictAudit`（覆盖保存快照 / flow.json） |
| `--force-audit-2` | `false` | 即使 Audit 1 为 `APPROVE` 也强制执行 Neo Audit 2 |
| `--no-force-audit-2` | - | 显式关闭 `forceAudit2`（覆盖保存快照 / flow.json） |
| `--live-verify` / `--no-live-verify` | `true` | 开启/关闭阶段 7 真实环境 Live Verify（旧计划缺省按 `none` 跳过） |
| `--max-live-fix-rounds <n>` | `3` | Stage 7 `FAIL` 后 `live_fix` 最大轮数（0..3，与 `maxTransientRetries` 解耦） |
| `--live-verify-gate <auto\|gated>` | `auto` | 前台门控模式；`deskdive` 计划默认 `gated`，需 `--resume` 批准释放鼠标 |
| `--post-live-audit` / `--no-post-live-audit` | `true` | `live_fix` 实际改业务代码且复测通过后自动跑 1 轮 Neo 增量审计 |
| `--live-verify-timeout <seconds>` | `900` | 单次 Stage 7 `live_verify` 会话超时（30s..120m） |
| `--live-cases-file <path>` | `.super-orch/runtime/live-verify-cases.md` | 独立 Live Verify 用例文件（仓库内相对路径；显式指定时与 plan `Test Cases File` 冲突则阻塞） |
| `--live-human-wait-timeout <seconds>` | `600` | Stage 7 `ENV_BLOCKED` TTY 原地等待超时（秒；`0` 表示不自动超时，非 TTY 立即回退 `needs_human`） |
| `--init-live` | - | 幂等脚手架初始化 `.super-orch/live-tests/` 项目级真实测试资产库（已有文件不覆盖） |
| `--live-tests-dir <dir>` | `.super-orch/live-tests` | 仓库内相对资产目录（拒绝绝对路径/盘符/`..`/NUL/`.super-orch/runtime` 等保留路径） |
| `--live-auto-init <mode>` / `--no-live-auto-init` | `on-live` | 自动初始化 `.super-orch/live-tests/` 骨架：`on-live`（启用 Live Verification 时在 `input_gate` 前自动建）/ `on-promote`（仅 PASS 晋升时建）/ `never` |
| `--live-promote` / `--no-live-promote` | `true` | 开启/关闭 Stage 7 PASS 后自动晋升 `.super-orch/live-tests/`（5 道门禁，不自动 commit） |
| `--live-asset-root <name=path>` | - | 为外部 fixture 根注入本地路径（可重复传参累积，覆盖 flow/paths 层级） |
| `--live-fixture-max-bytes <n>` | `1048576` | 单个生成 fixture 体积上限（1024..52428800），超出则分流 `local_big` 或显式可写外部根 |
| `--keep-wip` | `false` | 保留临时 `super-orch-wip` commits（默认收尾 `git reset --soft` 还原干净 diff） |
| `--no-standalone` | `false` | OpenCode 连接后台服务而非 `--standalone`（默认 `--standalone` 保障多 Worktree 隔离） |
| `--introspect <mode>` / `--no-introspect` | `local`（用户级配置） | 自省模式：`local`（默认，仅 Layer 1 0ms/0 token）/ `auto`（强信号触发 Layer 2）/ `always` / `off` |
| `--introspect-sync` | `false` | 终态释放 `run.lock` 后同步等待 Layer 2 深度自省完成（默认 detached 异步） |

---

## 八、仓库结构与 Windows 工程细节

```text
super-orch/
├── bin/super-orch.mjs           # 全局 CLI 入口与参数解析
├── src/
│   ├── paths.mjs             # 统一目录与路径解析（.super-orch/runtime + .super-orch/live-tests + 旧目录兼容）
│   ├── pipeline.mjs          # 7 阶段确定性状态机 + Bounded Replan + Stage 7 Live Verify + 收尾归档
│   ├── live-verify.mjs       # Live Verification Plan 解析/Pre-flight、确定性护栏、环境探测、资源锁与 fail-closed 结果校验
│   ├── prd.mjs               # 纯业务 PRD 模板/校验、--from-prd 解析落盘、prd_gate 策略、发布与报告互链
│   ├── config.mjs            # 默认值 + .super-orch/runtime/flow.json + CLI 合并
│   ├── live-assets.mjs       # .super-orch/live-tests/ 资产库脚手架、frontmatter/glob/4 级 env 与外部资源根、选集红线、5 道门禁自动晋升
│   ├── state.mjs             # 原子状态持久化、本地时区流式日志、.git/info/exclude 注入
│   ├── prompts.mjs           # .super-orch/runtime/plan.md 状态机模板、极短阶段指令、JSON Schemas
│   ├── retry.mjs             # 异常分类器（Fail-Fast vs 可重试）、指数退避与进程树清理
│   ├── verify.mjs            # 4 层 Verify 命令解析与执行
│   ├── git-guard.mjs         # WIP checkpoint、增量 diff 提取、安全回滚与 soft reset
│   ├── archive.mjs           # Slug 推导、旧热态清理、.super-orch/runtime/archive/ 归档与正式报告发布
│   ├── activity-reporter.mjs # 高信噪比终端进度聚合器（合并连续同文件编辑与只读探索）
│   ├── stats.mjs             # 调用账本、分步骤/分模型统计、CJK 对齐看板表与 --stats 归档汇总
│   └── runners/
│       ├── agy.mjs           # 封装 agy.exe（stream-json 实时流式输出、无 BOM --json-schema、-p、-i）
│       ├── opencode.mjs      # 直调原生 opencode.exe（关 stdin 防挂起、NDJSON 实时解析）
│       └── orca.mjs          # 封装 orca worktree 侧边栏徽章、Tab 标题同步、openFile 与托管终端创建
├── skill/super-orch/SKILL.md    # Orca GUI /super-orch 交接技能
├── scripts/install-skill.mjs # 安装全局技能脚本
├── test/super-orch.test.mjs     # 全路径单元测试（node:test，零外部依赖）
└── LICENSE                   # MIT License
```

**已踩平的 Windows 原生工程坑**：
- **无 BOM JSON Schema**：`agy --json-schema` 严格拒绝 UTF-8 BOM，Harness 统一用 Node.js 无 BOM UTF-8 原子写入 `.super-orch/runtime/schemas/*.json`。
- **绕过 `opencode.ps1` 管道挂起**：Windows 下直接解析并 `spawn` 原生 `opencode.exe` 且关闭 `stdin`（`stdio: ['ignore', 'pipe', 'pipe']`），彻底避免 PowerShell shim 的 stdin 死等与引号转义问题。
- **隔离 `.super-orch/runtime/` 避免 `git add` 冲突**：自动写入仓库 `.git/info/exclude`，打 WIP checkpoint 时显式排除 `.super-orch/runtime/` 与自定义非 `.super-orch/runtime/` cases 文件（`git reset -q HEAD -- .ai <casesRelPath>`，且 fingerprint/status/hasWorkingChanges 均支持 `extraExcludes` pathspec），收尾默认 `git reset --soft`，且在 `ROLLBACK_AND_REPLAN` 时使用 `git clean -fd -e .ai`（绝不传 `-x`），确保 `.super-orch/runtime/` 过程文件、归档与 `.super-orch/runtime/live-inputs.local.env` 永不误删/误归档。
- **双超时 + 进程树清理 + 会话续接**：用 `idleTimeoutMs`（默认 5m）抓真卡死、用 `stepTimeoutMs`（默认 45m）防误杀大任务；超时时及收到 `SIGINT`/`SIGTERM`/`SIGHUP`/`SIGBREAK` 时在 Windows 用 `taskkill /pid <pid> /T /F` 彻底清子进程树（verify 命令超时同样清理整棵进程树）；首条 NDJSON 即落盘 `sessionID`，瞬态中断或超时后最多自动重试 2 次并优先续聊原会话（连续静默卡死第 2 次切换全新会话脱困；保存的会话失效/过期时自动降级全新会话重试），认证/额度/参数类不可重试错误立刻 Fail-Fast。
- **并发锁与中断落盘**：每个 Worktree 的运行持有 `.super-orch/runtime/run.lock`（PID + 模式），活动进程存活时拒绝第二个 Super-Orch 并发写入；异常/硬退出残留的死 PID 锁会被下次启动自动接管。收到终止信号时先把 `state.status = "paused"` 与 `errorHistory` 原子落盘再退出，之后可直接 `--resume`。

---

## 九、三层工作流自省与持续改进（Introspect & Retro）

Super-Orch 在每次运行终态（`completed` / `circuit_broken` / `failed`）自动执行项目无关的三层自省闭环，所有自省产物严格保存在 `.super-orch/runtime/introspect.json` 与用户级 `~/.super-orch/`，**永不进入业务源码、Git 提交、`report.md` 或 `docs/dev-reports/` 正式报告**；`needs_human` / `paused` 仅记录 `pausedAt` 与人工等待耗时，不触发自省。

### Layer 1：0ms / 0 Token 确定性自省（默认启用）

- 终态自动汇总时间、Token、质量/护栏指标（含 `runId`、`workflowVersion`/`workflowCommit`、每次调用的 `effort`/`sessionReused`/`errorCategory` 与 `humanWaitSec`），计算 0–100 `healthScore`，检测时间/Token/质量异常标签（`wall_vs_active_gap`、`verify_bottleneck`、`thinking_bloat`、`cache_miss_heavy`、`tool_chatter`、`audit_slow_converge`、`plan_escape`、`guard_violation`、`live_verify_churn`、`steering_rework` 等）。
- 写入 `.super-orch/runtime/introspect.json`（并随运行归档进 `archive/*/introspect.json`），在 `.super-orch/runtime/summary.md` 追加 `## Workflow Introspection` 小节，终端在统计表后打印 3–5 行自省速览；同时向用户级台账 `~/.super-orch/telemetry/runs.jsonl` 追加脱敏记录（按 `runId` + `deltaCycle` 幂等去重）。
- 默认模式 `introspect: "local"`：**零额外模型调用、零联网、零后台进程**，保证开源用户零惊喜与零额外成本。

### Layer 2：物理隔离异步 AI 深度自省（opt-in）

- 通过用户级 `~/.super-orch/config.json` 或 CLI `--introspect auto|always|local|off` 启用：`auto` 仅在工作流出现强信号（非成功终态、动态重规划、审计进入第二轮及以上或首轮存在阻塞项/未复审告警、真实验收修复或分诊、源码/受保护文件护栏触发、瞬态重试损耗、无效令牌浪费占比 ≥20%、或同时命中两项及以上中度耗时/令牌异常）时触发；`always` 始终触发。
- 终态收尾时同步生成隔离快照到 `~/.super-orch/introspect/jobs/<runId>/`（仅含脱敏 `bundle.json` 与 `artifacts/` 摘要：剥离 fenced code block、unified diff hunk、代码型反引号片段、本地绝对路径、非白名单业务文件路径与密钥；单文件 ≤8KB、总快照 ≤60KB；`job.json` 仅作本地控制元数据，不注入模型 prompt）。
- 主流程在 `finally` 中**先释放 `run.lock` 与资源锁**，之后再以 `detached: true, windowsHide: true, stdio: 'ignore'` 后台拉起 `super-orch retro _worker --job <jobDir>`（或 `--introspect-sync` 同步等待）；worker 以 `cwd = jobDir` 运行 `opencode`（`effort: high`，5 分钟超时；DeepSeek 仅支持 `low|high|max`），只读取当前隔离目录，诊断 workflow 层面根因与改进提案，输出至 `~/.super-orch/introspect/reports/<YYYY-MM-DD>-<slug>-<runId>.{md,json}`，按归一化 `fingerprint` 去重合并进 `~/.super-orch/proposals/proposals.json`，并尽量回写 `introspect-ai.md` 到运行归档目录。失败/超时静默记录 `job.json: failed` 与 `error.log`，绝不影响主流程退出码。

### Layer 3：`super-orch retro` 无锁 CLI、匿名 Issue 导出与 `/super-orch-retro` 技能

- 用户级配置文件 `~/.super-orch/config.json`（支持 `SUPER_ORCH_HOME` 覆盖根目录）可配置 `introspect`（`local|auto|always|off`，默认 `local`）、`introspectEffort`（默认 `high`，允许 `low|high|max`）、`introspectTimeoutMs`（默认 `300000`）、`introspectRepoUrl`（默认 `https://github.com/hss01248/super-orch`）；优先级 `CLI > 项目 flow.json > ~/.super-orch/config.json > 默认值`，`--resume` 继续沿用运行快照。例如启用 Layer 2：`super-orch retro config set introspect auto`（或单次 `--introspect auto` / `--introspect always`）。
- `super-orch retro` 全部子命令**无锁（绝不获取 `run.lock`）**，可随时与正在运行的管线并行：
  - `super-orch retro [summary] [--last 7d] [--since <date>] [--repo <name>] [--all-repos] [--by-version] [--all] [--json]`：跨仓库/跨版本聚合健康分、异常 Top、失败率、Token 与提案看板（默认聚焦当前仓库；`--all-repos` 跨仓库；默认隐藏 `dismissed` 提案，`--all` 或 `--status dismissed` 显式显示）。
  - `super-orch retro status [--all] [--json]`：本机台账、Layer 2 job 状态、报告数量与提案状态总览。
  - `super-orch retro run [<runId>] [--dir <path>] [--layer 1|2] [--sync] [--force] [--json]`：重算历史/当前运行的 Layer 1 并幂等更新台账；`--layer 2` 显式绕过默认 `local` 生成隔离快照并触发深度自省（`--force` 覆盖既有完成报告；`--sync` 同步等待，否则异步 detached）。
  - `super-orch retro backfill [--dir <path>] [--json]`：扫描 `.super-orch/runtime/archive/*/state.json` 与旧版 `.ai/archive/*/state.json` 幂等补齐历史台账（缺失 `runId` 合成 `legacy-<archiveName>`）。
  - `super-orch retro proposals list|show|set ...`：查看/筛选提案，并将状态更新为 `open|accepted|dismissed|implemented`（`list` 默认隐藏 `dismissed`）。
  - `super-orch retro config [list|get <key>|set <key> <value>|unset <key>]`：读写用户级 `~/.super-orch/config.json`（仅允许白名单键）。
  - `super-orch retro export-issue <proposal-id|run-id> [--out <file>] [--json]`：生成严格全局匿名化 GitHub Issue Markdown 与预填 `issues/new` URL，全局清除仓库名、slug、归档路径、本地/家目录绝对路径、用户名、非 `super-orch` URL、密钥及一切未命中 `super-orch` 自身显式模块白名单的路径（业务路径统一替换为 `[redacted-path]` 或 `workflow/general`），URL 超长时自动安全截断 query body，并提醒人工审阅后手动提交（绝不自动创建 Issue）。
- 全局技能 `skill/super-orch-retro/SKILL.md`（`npm run install-skill` 与 `super-orch`/`super-orch-btw` 一并安装到 `~/.agents/skills/`、`~/.gemini/config/skills/`）：`/super-orch-retro` 引导 Neo 使用 `super-orch retro summary --by-version --json` 与 `proposals list --json` 做跨仓库/跨版本复盘，通过交互式卡片逐条 triage P0/P1/P2 提案、更新提案状态，并把采纳的改进写入目标仓库 `.super-orch/runtime/plan.md`（**写入计划即停止**，不自动实施）。
