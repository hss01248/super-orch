# Super-Orch

> **Cross-provider deterministic dual-model AI coding orchestrator for Orca** — pair a frontier planner/auditor (e.g. Antigravity Neo) with a fast coder (e.g. OpenCode DeepSeek 4.1 Flash) via verify circuit breakers, bounded git-rollback replans, independent fresh-session reviews, and automatic dev reports.

面向 **Orca + 强规划/审计模型（默认 Antigravity Neo）+ 高性价比执行模型（默认 OpenCode DeepSeek 4.1 Flash）** 的跨模型确定性 AI 编码编排器。

> **核心理念**：把最贵的顶级推理额度（Antigravity Neo）花在刀刃上——需求拷打、方案定稿、遇阻重规划、独立 Diff 审计；把高吞吐的代码读写、实施、编译修复、独立自审和报告提炼交给高性价比的 OpenCode DeepSeek 4.1 Flash。先把**单任务闭环**打磨成 100% 确定性的黑盒，再用 **Orca 多 Worktree** 将这个黑盒并行复制 N 份。

---

## 一、端到端完整工作流

日常使用时，整套流程拆为 **阶段 A（人机交互对齐）→ 阶段 B（全自动 7 阶段确定性闭环）→ 阶段 C（报告沉淀、归档与红点提醒）**：

![Gemini_Generated_Image_bb7bdecec58f4555](https://oss.timefly.art/imgs/2026/12/b620d7af951eb9b9eb91ec9f4ca7a684.jpg)

```text
[阶段 A：人机交互对齐 — Orca GUI Chat (Antigravity Neo)]
  1. 在目标 Worktree 中打开 Antigravity (Neo) 对话
  2. 运行 `/grill-me`（强制调用 Orca 交互式点选卡片，推荐项置顶）把需求、边界与验证标准聊透
  3. 输入 `/super-orch`：
     - Neo 将共识按状态机模板写入 `.ai/plan.md`（含 `## Replan Triggers`、`## Verify Commands` 与可选的 `## Live Verification Plan`；无需真机实测时写 `none`）
     - 执行 `super-orch --from-plan --spawn`
     - 通过 `orca terminal create` 在当前 Worktree 内新建托管终端 Tab "Super-Orch" 异步启动
     - Chat 瞬间返回（零超时），你可立刻切走干别的，或开多个 Worktree 并行跑别的 `/super-orch`
        │
        ▼
[阶段 B：全自动确定性状态机 — Orca 托管终端 (Node.js Harness)]
  （每步原子落盘 `.ai/state.json` 支持断点续跑；实时回写 Orca 左侧边栏卡片进度）

  Step 1  plan            校验 `.ai/plan.md`，记录基准 `baseCommit` 与 `startedDirty` 安全护栏
        │
  Step 2  refine          0ms 本地 Pre-flight 体检（补骨架、校验 Scope 路径、Verify 段与 Live Verification Plan：驱动/Base Suite 越界与用例格式/占位符/凭据泄露）
          (最多 2 轮)     ├─ DeepSeek **只读**核查代码并输出结构化 JSON（问题带 ID/证据/默认建议/是否阻塞），同步核查 `## Live Verification Plan` 的真实路由/控件标签/Activity/启动命令/断言与账号污染风险
                          ├─ Harness 确定性写入 `## Open Questions (Q&A)`；仅非阻塞建议（blocking=0）且计划就绪时 `[AUTO-DEFAULT]` 提前锁定
                          ├─ 若 DeepSeek `no_questions` + `Locked Plan`/校验段/Live Verification Plan 就绪 + Q&A 无 OPEN → 提前锁定
                          └─ 否则 Neo (`--json-schema`) 逐条 `[RESOLVED]` 并同步修订锁定 `## Live Verification Plan`；Round 2 续接 Round 1 会话 + `.ai/refine-plan.diff`；需人工拍板测试账号/环境前提/红线禁区时置 `needs_human: true` 暂停亮红点
        │
  Step 3  implement       DeepSeek 按 `Locked Plan` 实施代码
          + 校验熔断      ──► 自动跑本地构建/类型检查/单测（Verify Commands）
          + 受控重规划    ──► 报错日志写入 `.ai/verify-error.log`，喂回同一会话自动修复（最多 2 次）
                          ──► 若连修未果【被动触发】，或 DeepSeek 触及 `## Replan Triggers` 写入
                              `.ai/blocker.md` / `NEED_REPLAN`【主动触发】：
                              回弹给 Neo（上限 `maxReplans=1`，调用失败/越界不消耗额度且还原 `plan.md`）做三路结构化裁决：
                                • PATCH_PLAN：修订计划，保留现有代码 → 新开干净 DeepSeek 会话继续（继承原阶段契约）
                                • ROLLBACK_AND_REPLAN：Git 干净回滚本阶段改动（保留 `.ai/`，清理半成品响应文件）→ 新会话重做
                                • ABORT_TO_HUMAN：环境/凭据/产品级阻塞 → 立即停机 + 亮红点喊人（保留 `.ai/blocker.md`）
                          ──► 校验通过后打基线检查点 `checkpoint-0` (`cp0`)
        │
  Step 4  self_review     导出 `.ai/self.diff` → 强制新开零历史 DeepSeek 会话（独立 `coderSelfReview` 会话）独立自审与修复
                          ──► 产出 `.ai/self-review.md`（Findings / Fixes Applied / Not Changed）；保护 `self.diff` 与 `plan.md`
                          ──► 相对 `cp0` 零业务改动时自动跳过重复校验并复用 `cp0`；有改动则复跑校验（可安全回滚至 `cp0`）并打 `checkpoint-1`
        │
  Step 5  audit_1         0ms Pre-Audit 确定性体检（Verify 实况、Scope 漂移、Dirty Start、新增行坏味提示）+ 分文件优先级预算 Diff（`.ai/review-1.diff`）
          + fix_1         ──► 清除旧 `.ai/review-1.md` → Neo (`--json-schema`) 深度审计（参考 `.ai/self-review.md`）并校验源码指纹
                          写入 `.ai/review-1.md`（稳定 Finding ID `B1/R1` + `[blocking]`/`[recommended]` + `path:line`）并输出强一致性裁决：
                              `{ verdict: "APPROVE" | "RE_REVIEW", blocking_count, action_items_count, needs_human }`
                          ├─ 强一致性 fail-closed：忽略代码块内伪指令；`blocking_count > 0` 或报告内含 `[blocking]` 必升级为 `RE_REVIEW`
                          ├─ needs_human: true → 暂停亮红点，兼容用户直接手改代码或改 `plan.md` 后 `super-orch --resume`（自动捕获新检查点防误回滚）
                          ├─ 零待修项：直接跳过 `fix_1` 与后续审计
                          └─ 有待修项：DeepSeek 按 ID 修复（产出 `.ai/fix-1-response.md`；校验缺失 `B*` ID 提醒二审）→ 校验 → 打 `checkpoint-2`
        │
  Step 6  audit_2 / 3     ├─ Audit 1 == APPROVE 且 `fix_1` 未触发 `replan` → 自动跳过二审（可用 `--force-audit-2` 强制）
          (条件, 1..3 轮) └─ 否则 Neo 只审增量 `cp1..cp2`（`.ai/review-2.diff`；`cp1==cp2` 回退全量并标注）+ Pre-Audit 提示 + 源码指纹护栏
                             默认 `--max-audit-rounds 3`：若二审仍 `blocking > 0`（或 `fix_2` 触发 `replan`），追加增量 `audit_3` + `fix_3`
          终态门控：末轮仍为 `RE_REVIEW` 时写入 `Review Unresolved Warning`；若开启 `--strict-audit` 且 `blocking > 0` 未复审，暂停为 `needs_human` 亮红点；
          收尾 `report` 阶段同样受源码指纹与受保护 `.ai` 文件护栏保护，断线重开会话保留原阶段任务契约。
        │
  Step 7  live_verify      仅当计划启用 `## Live Verification Plan` 且未 `--no-live-verify` 时运行（旧计划缺省按 `none` 跳过并记录 `skipped`）
          + live_fix       ├─ 0ms 环境前置探测（Base Suite 可读、`adb devices` 目标设备在线、orca CLI 可用；不耗 Token）
          + live_triage    ├─ 前台门控（`deskdive` 默认 `gated`；`--live-verify-gate gated` 强制；未批准时暂停喊人释放鼠标）
          + audit_post_live├─ 跨 Worktree 资源锁（`desktop.lock` / `app-<slug>.lock` / `adb-<serial>.lock`；死进程锁自动接管）
          + fix_post_live  ├─ DeepSeek（`config.coderModel`，多模态）4 层驱动：Web `orca-browser`/`playwright` → 桌面 `orca-computer`（先 `get-app-state` 查 `treeText`，空/仅外框且 `Fallback: deskdive` 时请求切门控 DeskDive 视觉断言+坐标点击）→ Android `adb`（uiautomator dump / logcat / screencap）
                           ├─ 硬护栏：`live_verify` 阶段源码指纹只读 fail-fast + 受保护 `.ai` 快照还原；`.ai/e2e-report.md` 文末与最终回复双端一致 `LIVE_VERIFY_SCHEMA` fail-closed 交叉校验
                           ├─ 三态裁决 `PASS` / `FAIL` / `ENV_BLOCKED`：扫码登录/验证码/2FA/DeskDive 本地确认 → 截屏存 `.ai/e2e-artifacts/`、写具体 `human_action`、释放锁并暂停 `needs_human`；Orca 精准 `🙋 [状态]` comment + 未读红点 + 不开焦点打开报告 Tab + 终端 BEL；`--resume` 优先续跑 `pendingCases`（跳过已通过 `passedCases`）
                           ├─ `FAIL` → `live_fix` 独立会话修真实 Bug（上限 `maxLiveFixRounds` 默认 3，与 `maxTransientRetries` 解耦）→ 静态 `Verify Commands` 复跑 → 打 `cp5` → 复测（必测上轮失败用例并回归关联核心用例）
                           ├─ `live_fix` 主动上报测试用例/局部前提偏差 → 轻量 3 路 `live_triage`（Neo，`LIVE_TRIAGE_SCHEMA`）：`PATCH_TEST_CASES` 仅改 `## Live Verification Plan`+`## Replan Log`（确定性护栏越界还原，零改代码不耗 fix 轮）/ `PATCH_CODE_GUIDANCE` 保留代码按指导小修 / `ABORT_TO_HUMAN` 人工拍板；严禁第 7 步整段回滚重写且不消耗 `replanCount`
                           ├─ `live_fix` 实际改业务代码且复测 `PASS` → 自动 `audit_post_live`（导出 `cp5` 相对 `preLiveCp` 增量 diff；`APPROVE` 无待修项即完成）→ 有待修项 `fix_post_live` 打 `cp6` → `final_verify` 最终复验（`--strict-audit` 仍有 blocking 未复审则暂停 `post_live_strict_audit_gate`）
                           └─ 全链路 Token/耗时记账纳入 `calls[]`、`summary.md`、报告附录、`--status`、`--stats` 与历史 Live Verify 效能看板
        │
        ▼
[阶段 C：收尾、报告沉淀、归档与提醒 (Finalize)]
  - 默认执行 `git reset --soft <baseCommit>`，合并临时 `super-orch-wip` commits 留下干净工作区 diff
  - DeepSeek 提炼去噪版中文开发报告 `.ai/report.md`，并【默认落盘】到 `docs/dev-reports/YYYY-MM-DD-<slug>.md`
  - 自动将本轮全套过程文件快照归档至 `.ai/archive/YYYYMMDD-HHMM-<slug>/`（不进 Git）
  - 生成 `.ai/summary.md`（含分步骤/分模型耗时与 Token 账单、Replan 记录、阶段 7 状态/驱动/用例/修复/增量审计摘要），并在正式报告末尾自动追加确定性统计附录（含阶段 7 小计）
  - 归档自动纳入脱敏文本报告与响应文件（`e2e-report.md` / `live-fix-response.md` / `review-post-live.md` / `fix-post-live-response.md`），**绝不归档 `.ai/e2e-artifacts/` 原始截图目录**
  - 终端实时打印每条模型调用耗时与 Token，收尾打印中英文宽字符对齐的步骤明细 + 分模型汇总两张 Unicode 看板表
  - 将 Orca 卡片置为 `in-review` + 点亮未读红点
```

---

## 二、为什么需要受控动态重规划（Bounded Replan）？

早期固定状态机最大的短板是**偏刚性**：如果 `Locked Plan` 的某个前提与真实代码矛盾，执行模型连修 2 次编译失败后就只能直接熔断停机喊人。

参考 Google Antigravity Orchestrator 的回弹机制，Super-Orch 实现了**带硬护栏的受控动态重规划**：

1. **双通道触发**：
   - **被动触发**：本地校验连续失败耗尽同会话自修次数（默认 2 次）；
   - **主动触发**：DeepSeek 在实施中触及 `.ai/plan.md` 的 `## Replan Triggers` 或发现根本架构冲突时，不硬凑、不改坏测试，直接写 `.ai/blocker.md` 并输出 `NEED_REPLAN` 主动举手。
2. **三路结构化裁决（`REPLAN_DECISION_SCHEMA`）**：
   - `PATCH_PLAN`：大方向正确，仅修正局部接口/依赖/验证命令，保留现有代码继续；
   - `ROLLBACK_AND_REPLAN`：当前方向已写歪，自动通过 Git 回滚当前阶段改坏的文件与未跟踪垃圾文件（**`.ai/` 完整保留**；若启动前工作区本身已有未提交改动，则自动安全降级为不破坏原改动的 `PATCH_PLAN`），再按新方案重来；
   - `ABORT_TO_HUMAN`：缺密钥/环境异常/需要业务决策，立刻停机亮红点，绝不浪费重试额度。
3. **三道防死循环护栏**：
   - 全局硬上限 `maxReplans`（默认 `1`，可配 `--max-replans 2`）；
   - 每次重规划后**强制丢弃卡死的旧 DeepSeek 会话**，启用全新干净会话按修订后的计划 + `.ai/replan-handoff.md` 实施；
   - 所有遇阻与改道原因自动写入 `## Replan Log`，并在最终 `docs/dev-reports/` 正式报告中沉淀下来。

---

## 三、文档与过程产物的三层管理

为了做到**既不污染业务仓库、又不丢失决策上下文、还能沉淀高质量工程资产**，Super-Orch 将产出分为三层：

| 层级 | 内容 | 位置 | 是否进 Git | 作用 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 当前热态** | 正在执行的 `plan.md`、`review-*.md`、`*.diff`、`state.json`、`run.log` | `.ai/` | 否（自动写入 `.git/info/exclude`） | 供状态机流转与 `--resume` 断点续跑；新任务开始时自动清理旧热态防污染 |
| **2. 过程归档** | 每次任务结束后的完整原始过程快照（自动排除超大 `*.diff`） | `.ai/archive/<YYYYMMDD-HHMM>-<slug>/` | 否 | 防止同一 Worktree 下次任务覆盖，保留完整原始审计/重规划轨迹 |
| **3. 正式开发报告** | 将 `plan + review + Replan Log + diff` **提炼去噪**后的 5 节中文报告 | `docs/dev-reports/<YYYY-MM-DD>-<slug>.md`（默认自动输出） | **是**（随本次代码一起待审查提交） | 沉淀为正式文档、PR 描述或技术文章一手素材（可用 `--no-report-dir` 关闭或 `--report-dir` 改目录） |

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
| **确定性与断点续跑** | **100% 确定性**：硬编码校验熔断、Git Checkpoint、`.ai/state.json` 断点续跑（`super-orch --resume`） | 概率性；无外部状态机级断点与标准化过程归档 |
| **工程交付物沉淀** | **自动沉淀**：默认输出去噪版 `docs/dev-reports/` 正式报告、`.ai/archive/` 过程快照、Token 账单与 Orca 侧边栏状态同步 | 无标准报告/归档，需自行从聊天记录整理 |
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
3. 聊完直接输入 `/super-orch` —— Neo 会自动写入 `.ai/plan.md` 并执行 `super-orch --from-plan --spawn`，在当前 Worktree 自动打开名为 `Super-Orch` 的托管终端 Tab 异步跑完全程；
4. 你可以立刻切去别的 Worktree 并行启动下一个任务，盯左侧边栏进度条，亮未读红点时回来验 `docs/dev-reports/` 与 `git diff` 即可。

> 也可以直接一步输入 `/super-orch 你的需求`：如果需求还不清晰，Skill 会让 Neo 先弹卡片把关键点问清，再自动写 `.ai/plan.md` 并启动后半段。

### 方式 2：Orca 终端命令行

```powershell
# 交互一条龙：自动拉起 agy -i 做 grill-me，写入 .ai/plan.md 后退出 agy 自动接管后半段
super-orch

# 已有 .ai/plan.md，直接跑全自动闭环
super-orch --from-plan

# 在当前 Orca Worktree 新开托管终端 Tab 异步运行（不阻塞当前终端/Chat）
super-orch --from-plan --spawn

# 一句话需求全自动（跳过人工对齐，由 Neo 先写 .ai/plan.md）
super-orch --task "优化图片列表滚动时的内存抖动问题并补充单测"

# 中途因网络中断或校验熔断停机后，从 .ai/state.json 断点原位续跑（已完成步骤自动跳过）
super-orch --resume

# 查看当前 Worktree 进度、断点状态与当前步骤/分模型 Token 统计
super-orch --status

# 汇总当前仓库 .ai/archive/*/state.json 中历次任务的分模型耗时与 Token 总量
super-orch --stats

# 生成标准 .ai/plan.md 空白模板
super-orch --init-plan
```

### Orca 原生 needs-input / 任务完成状态对接

在 Orca 托管终端中运行时，Super-Orch 会自动通过 Orca 注入的 agent hook endpoint（`ORCA_AGENT_HOOK_*` / `ORCA_PANE_KEY`）上报原生 agent 状态（无需额外配置；非 Orca 终端或旧版 Orca 自动降级）：

- 运行 / 续跑 / 步骤推进：`working`（`SessionBusy`）；
- `needs_human`、`circuit_broken` 或流程中断：`waiting`（`AskUserQuestion`，通知正文携带具体 `humanAction` / 错误与 `super-orch --resume` 提示），桌面端与手机端可显示 `?` / Needs You；
- 成功完成：`done`（`SessionIdle`）；
- 进程退出后由短生命周期 detached helper 在 shell 空闲时补发一次状态，避免 Orca 在 shell 恢复提示符的瞬间清掉等待 / 完成状态；`.ai/state.json` 的 `orcaAttentionTarget` 会记住等待中的 pane，之后从 Orca Chat 或其它终端 `--resume` 也能清除旧 pane 的等待状态。

Orca Mobile 推荐通知配置：**启用通知** 开、**仅在智能体需要我时** 开（只过滤“任务完成”推送，保留 needs-input 推送）、**仅在我离开时** 按需；桌面端 Settings → Notifications 的 **Agent needs input** 保持开启（默认开启）。hook 请求失败、不在托管终端或使用旧版 Orca 时自动降级为 unread 红点 + terminal BEL 回退，不影响主流程。

### 断点续跑与恢复语义（`--resume`）

- **步骤边界断点**：每个流程步骤完成即原子落盘 `.ai/state.json`（`completedSteps` / `steps` / `checkpoints` / `sessions` / `calls` / `status` / `error` / `errorHistory`）；中断发生在步骤中途时，该步骤会整步重跑，已完成步骤不会重复执行。
- **恢复原运行配置**：`state.config` 保存完整生效配置快照（模型与强度、verify、审计轮数、strict/force 标志、超时、报告/归档选项等）。`--resume` 默认 `显式 CLI > 保存的 state.config > .ai/flow.json > 内置默认值`，并打印与上次配置的差异；传 `--ignore-saved-config` 可忽略快照重新解析配置，`--no-strict-audit` / `--no-force-audit-2` 可显式关闭对应布尔项，`--verify` 会同时清除快照中的 `noVerify`。
- **特殊暂停态可续**：
  - `refine` / `audit` 的 `needs_human`：人工改完 `plan.md` / 代码后 `--resume` 直接继续；`audit` 暂停期间未提交的工作区修改会自动打成 checkpoint 并纳入重审 diff；
  - `--strict-audit` 终态门控暂停：`--resume` 会重新打开被门控的 `audit_N + fix_N` 步骤，在捕获人工修改后重新审计，而不是在同一门控原地重复报错；
  - `ABORT_TO_HUMAN` replan 归为 `needs_human`，解决阻塞后 `--resume` 可从当前未完成步骤继续；
  - `live_verify_gate`（前台/DeskDive 门控）：`--resume` 置 `liveVerifyGateApproved = true` 放行本次执行后复位；
  - `live_verify_env_blocked` / `live_verify_lock_busy`：保留 `passedCases` / `pendingCases` / `fallbackToDeskdive`，`--resume` 优先从被阻断/未执行用例继续；
  - `live_verify_failed` / `live_triage_abort`：重置本轮 `fixRoundsRun = 0`（保留累计 `totalFixRoundsRun`）并清空 `passedCases` 强制复测；
  - `post_live_strict_audit_gate`：仿照 `strict_audit_gate` 移除 `audit_post_live`/`fix_post_live` 已完成标记并重置 `phase = "audit_post_live"`，捕获人工修改后重审。
- **跨 Worktree 资源锁**：阶段 7 按驱动申请 `os.tmpdir()/super-orch-locks/` 下 `desktop.lock` / `app-<slug>.lock` / `adb-<serial>.lock`，活进程占用短暂等待后暂停 `needs_human`，死进程残留锁按 PID 存活检测自动接管；暂停或中断立即释放全部资源锁与 `.ai/run.lock`。
- **中断与并发保护**：`SIGINT` / `SIGTERM` / `SIGHUP` / `SIGBREAK` 会先清理活动子进程树并将状态落盘为 `paused`（保留 `currentStep` 与 `errorHistory`），再退出；每次运行持有 `.ai/run.lock`（记录 PID），阻止同 Worktree 并发双跑，死进程残留的锁会自动接管。
- **容错与幂等收尾**：失效/过期的 opencode `sessionId` 会自动降级为全新会话并重试（附中断续接提示），不再 Fail-Fast 卡死；`report`、`publish`、`archive` 独立记账，发布正式报告与归档后跳过重复执行；已完成（`completed`）的运行默认拒绝 `--resume`，需显式 `--force` 才幂等重跑收尾。`--status` 会输出 `errorHistory` 最近 10 条错误记录。

### Refine 阶段护栏

- **0ms 本地 Pre-flight**：进入 Refine 前自动补齐缺失骨架节（`## Open Questions (Q&A)`、`## Replan Log`），检查 `## Scope & Files` 中引用的现有路径是否存在，并校验 `## Verify Commands` 是否为模板占位或含 `[TODO]/[TBD]`；同时校验 `## Live Verification Plan`（合法驱动、`Base Suite` 引用存在且路径严格位于仓库内并含有效 `E2E-<n>` 用例、无占位符、无明文密码/Bearer/API Key/私钥泄露；旧计划缺失该节按 `none` 兼容）。
- **单数据源（DeepSeek 只读 JSON → Harness 写入）**：DeepSeek 在 `refine-ask` 阶段完全只读，只返回结构化 JSON（`no_questions / question_count / blocking_count / questions[]`），由 Harness 确定性地分配不冲突 `Q<n>` ID、去重并写入 `## Open Questions (Q&A)`；同时保留旧版 `NO_QUESTIONS` 文本回退与 Q&A-only 越界恢复兜底。
- **按 `mode` 区分力度 + Round 2 续接**：`--from-plan` 聚焦可执行性核验（路径/签名/调用方/校验命令），`--task` 做更全面的方案挑战；Round 2 优先续接 Round 1 的 `coderRefine` 会话并附带 `.ai/refine-plan.diff`。
- **严格早锁与非阻塞自动默认**：早锁须满足真实 `Locked Plan`、就绪的 `Verify Commands`（兼容 `--no-verify` / `--verify` 与显式 `none`）、Q&A 无未解决顶层条目；若本轮仅含非阻塞建议（`blocking_count === 0`）且计划已就绪，自动标 `[AUTO-DEFAULT]` 并提前锁定跳过 Neo。
- **对称源码护栏与人工介入逃生阀**：`plan`、`refine-ask`、`refine-answer` 均通过增强版指纹（覆盖 `HEAD` commit、staged/unstaged diff、status、untracked）防篡改业务源码，fail-fast 前自动还原被污染的 `.ai/plan.md`；Neo 确认存在需人工拍板的阻塞项时可返回 `needs_human: true`，流程置为 `needs_human` 并亮红点暂停，用户答复后执行 `super-orch --resume` 续跑。

### Review 阶段护栏

- **`cp0` 基线与 `self_review` 零改动快跳过**：`implement` 通过校验后先打临时基线 `cp0`；独立新会话 `self_review` 若相对 `cp0` 无业务代码变动，自动跳过重复 `verify` 并直接复用 `cp0` 作为 `cp1`；若有改动则复跑校验且可安全回滚至 `cp0`。
- **0ms Pre-Audit 确定性体检**：导出 `review-N.diff` 时自动在 `# Diff Context` 中注入 Verify 实况、Scope Drift（对比 `## Scope & Files`）、`startedDirty` 提醒、新增行坏味提示（`TODO/FIXME/debugger/console.log`）以及上轮漏答的 blocking ID。
- **分文件优先级预算 Diff 与二进制安全**：未跟踪二进制文件仅输出字节大小摘要；超 `maxDiffChars` 时按 **核心源码 > 测试 > 文档/配置/Fixture** 排序并做单文件软上限截断，避免大 fixture/测试文件饿死核心源码 diff（支持 `.ai/flow.json` 的 `diffExcludes` 扩展排除列表）。
- **稳定 Finding ID 与强一致性 Fail-Closed**：`review-1.md` 使用 `B1/R1`、`review-2/3.md` 使用 `B2-1/R2-1`；`extractVerdictFromReviewText` 忽略代码块内伪指令；`blocking_count > 0` 或报告正文含 `[blocking]` 时一律强制升级为 `RE_REVIEW`；`fix_N` 完成后校验 `.ai/fix-N-response.md` 是否覆盖全部 `B*` ID。
- **全链路护栏与人工续跑**：`audit`、`replan`、`report` 均校验业务源码指纹，`self_review`/`fix_N`/`report` 均按阶段保护 `.ai/` 输入文件；`audit` 触发 `needs_human` 后用户可直接手改代码或改 `plan.md` 再 `super-orch --resume`（自动捕获新检查点防误回滚）；`replan` 失败或越界不消耗 `maxReplans` 额度并还原 `plan.md`。
- **默认 3 轮审修与严格终态门控**：`--max-audit-rounds` 默认 `3`，仅在二审仍留 `blocking > 0` 或 `fix_2` 触发 `replan` 时追加增量 `audit_3` + `fix_3`；`--strict-audit` 在末轮仍留 `blocking > 0` 且终修后无复审时暂停为 `needs_human` 亮红点，人工修复后 `--resume` 会重新打开该轮审计 + 修复步骤重审（`auditNeedsHuman.kind = strict_audit_gate`）。

### 耗时与 Token 统计口径

- **按实际调用记账**：`state.calls[]` 明细记录每次模型调用（含 `verify-fix`、瞬态重试、Replan 恢复）与本地校验耗时，按实际模型 ID 分账；
- **四类 Token 分开列**：新输入 `input_tokens`、缓存命中 `cache_read_tokens`、输出 `output_tokens`、思考 `thinking_tokens`，避免把缓存命中混入新输入误判成本；
- **三处呈现**：终端每步收尾单行 + 结束时 Unicode 看板表；`.ai/summary.md` 与 `docs/dev-reports/` 正式报告附录的确定性 Markdown 表格；`super-orch --status` / `super-orch --stats` 随时回查（旧版 `state.json` 无 `calls[]` 时自动从 `steps` 兼容折算）。
- **Review 效能度量**：`state.reviewMetrics` 与 `super-orch --stats` 额外汇总一审通过率（Audit 1 `APPROVE`）、多轮 Blocking 收敛率、`self_review` 实际改动率以及护栏触发次数（源码越界 / 受保护 `.ai` 还原 / Diff 截断）；`super-orch --status` 同步展示 `finalAuditVerdict`、`replanCount`、`checkpoints`、`refineNeedsHuman`、`auditNeedsHuman`、`reviewUnresolvedWarning`、`reviewMetrics` 与 `liveVerifyStatus`/`liveVerifyNeedsHuman`/`liveVerifyProgress`/`liveVerifyMetrics`。
- **阶段 7 Live Verify 效能口径**：`live_verify`、`live_fix`、`live_triage`、`audit_post_live`、`fix_post_live` 的模型调用与阶段内静态校验均写入 `state.calls[]`；`computeRunStats(state).liveVerify` 给出阶段 7 调用次数、耗时与四类 Token 小计并在 `renderStatsMarkdown` 追加汇总行；`computeLiveVerifyMetrics(state)` 从 calls/progress/status/steps 确定性派生尝试次数、用例通过率、修复轮次、triage 次数、降级、增量审计结论等，收尾固化到 `state.liveVerifyMetrics`，历史归档缺字段时实时派生并在 `--stats` 渲染 `Live Verify 效能汇总` Unicode 看板表。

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
  - `state.config` 与 `.ai/summary.md` 的 `Models` 行会记录当前运行实际使用的模型与强度。
- **覆盖优先级**：CLI 参数（`--neo-model` / `--neo-effort` / `--coder-model` / `--coder-effort`）> 项目级 `.ai/flow.json` > 内置默认值。

### 校验熔断命令（Verify Commands）4 层优先级

1. **命令行参数**：`--verify "pnpm typecheck"`（或 `--no-verify` 关闭校验）
2. **项目级配置 `.ai/flow.json`**：`"verify": ["npm run typecheck", "npm test"]`
3. **`.ai/plan.md` 中的 `## Verify Commands` 代码块**：阶段 A 对齐时由 Neo 结合本次改动精准填写（写 `none` 可显式跳过）
4. **自动探测兜底**：依次探测 `package.json`（`typecheck`/`check`/`build`/`test`）、`gradlew`、`Cargo.toml`、`go.mod`、`pyproject.toml`

### 项目级配置文件 `.ai/flow.json`（可选）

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
  "diffExcludes": [],
  "verify": ["npm run typecheck", "npm test"],
  "reportDir": "docs/dev-reports",
  "report": true,
  "archive": true,
  "keepWip": false
}
```

### CLI 参数速查

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `--from-plan` | - | 从已有 `.ai/plan.md` 启动全自动闭环 |
| `--task "<text>"` | - | 从一句话需求启动（Neo 自动先写 `.ai/plan.md`） |
| `--resume` | - | 从 `.ai/state.json` 断点续跑（默认恢复保存的完整运行配置，CLI 显式覆盖） |
| `--ignore-saved-config` | `false` | `--resume` 时忽略 `state.config` 快照，按 `.ai/flow.json` / 默认值 / CLI 重新解析配置 |
| `--force` | `false` | 允许对已完成（`completed`）的运行执行幂等收尾重跑（不重复发布报告/归档） |
| `--status` | - | 输出当前进度 JSON（含最近 10 条 `errorHistory`）与已跑步骤/分模型耗时 Token 看板 |
| `--stats` | - | 扫描 `.ai/archive/*/state.json` 汇总历次任务分模型耗时与 Token |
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
| `--no-report` / `--no-archive` | 均开启 | 跳过精炼报告生成或跳过 `.ai/archive/` 归档 |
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
| `--keep-wip` | `false` | 保留临时 `super-orch-wip` commits（默认收尾 `git reset --soft` 还原干净 diff） |
| `--no-standalone` | `false` | OpenCode 连接后台服务而非 `--standalone`（默认 `--standalone` 保障多 Worktree 隔离） |

---

## 八、仓库结构与 Windows 工程细节

```text
super-orch/
├── bin/super-orch.mjs           # 全局 CLI 入口与参数解析
├── src/
│   ├── pipeline.mjs          # 7 阶段确定性状态机 + Bounded Replan + Stage 7 Live Verify + 收尾归档
│   ├── live-verify.mjs       # Live Verification Plan 解析/Pre-flight、确定性护栏、环境探测、资源锁与 fail-closed 结果校验
│   ├── config.mjs            # 默认值 + .ai/flow.json + CLI 合并
│   ├── state.mjs             # 原子状态持久化、本地时区流式日志、.git/info/exclude 注入
│   ├── prompts.mjs           # .ai/plan.md 状态机模板、极短阶段指令、JSON Schemas
│   ├── retry.mjs             # 异常分类器（Fail-Fast vs 可重试）、指数退避与进程树清理
│   ├── verify.mjs            # 4 层 Verify 命令解析与执行
│   ├── git-guard.mjs         # WIP checkpoint、增量 diff 提取、安全回滚与 soft reset
│   ├── archive.mjs           # Slug 推导、旧热态清理、.ai/archive/ 归档与正式报告发布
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
- **无 BOM JSON Schema**：`agy --json-schema` 严格拒绝 UTF-8 BOM，Harness 统一用 Node.js 无 BOM UTF-8 写入 `.ai/schemas/*.json`。
- **绕过 `opencode.ps1` 管道挂起**：Windows 下直接解析并 `spawn` 原生 `opencode.exe` 且关闭 `stdin`（`stdio: ['ignore', 'pipe', 'pipe']`），彻底避免 PowerShell shim 的 stdin 死等与引号转义问题。
- **隔离 `.ai/` 避免 `git add` 冲突**：自动写入仓库 `.git/info/exclude`，打 WIP checkpoint 时显式排除 `.ai/`，收尾默认 `git reset --soft`，且在 `ROLLBACK_AND_REPLAN` 时使用 `git clean -fd -e .ai`（绝不传 `-x`），确保 `.ai/` 过程文件与归档永不误删。
- **双超时 + 进程树清理 + 会话续接**：用 `idleTimeoutMs`（默认 5m）抓真卡死、用 `stepTimeoutMs`（默认 45m）防误杀大任务；超时时及收到 `SIGINT`/`SIGTERM`/`SIGHUP`/`SIGBREAK` 时在 Windows 用 `taskkill /pid <pid> /T /F` 彻底清子进程树（verify 命令超时同样清理整棵进程树）；首条 NDJSON 即落盘 `sessionID`，瞬态中断或超时后最多自动重试 2 次并优先续聊原会话（连续静默卡死第 2 次切换全新会话脱困；保存的会话失效/过期时自动降级全新会话重试），认证/额度/参数类不可重试错误立刻 Fail-Fast。
- **并发锁与中断落盘**：每个 Worktree 的运行持有 `.ai/run.lock`（PID + 模式），活动进程存活时拒绝第二个 Super-Orch 并发写入；异常/硬退出残留的死 PID 锁会被下次启动自动接管。收到终止信号时先把 `state.status = "paused"` 与 `errorHistory` 原子落盘再退出，之后可直接 `--resume`。
