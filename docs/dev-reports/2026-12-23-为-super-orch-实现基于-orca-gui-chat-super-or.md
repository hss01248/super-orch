<!-- super-orch-prd-link --> 产品文档（PRD）：[docs/prd/2026-12-23-为-super-orch-实现基于-orca-gui-chat-super-or.md](../prd/2026-12-23-为-super-orch-实现基于-orca-gui-chat-super-or.md)
# 开发报告：Super-Orch 中途掌舵与增量二期（`/super-orch-btw`）

## 1. 背景与目标

Super-Orch 进入全自动执行流水线后，用户无法在运行中查询进展、补充约束、调整测试或追加需求；任务刚完成但未提交时，补一个小需求也只能重开新流程，造成文档割裂与重复开销。

本次改造的目标是在不破坏原有确定性流水线、断点续跑与文件保护护栏的前提下，交付以下能力：

- 原 Orca 对话窗口通过 `/super-orch-btw` 提供 L0 纯问答、L1 轻量补充、L2 测试调整 / 方案变更 / 新增需求 / 推翻重做的统一入口；
- 对话侧只投递独立变更包，不直接改写业务源码或运行中的热态文档；投递时执行 0ms Shift-Left 校验，后台在原子步骤安全点批量吸收；
- 支持连续追发链式叠加与 FIFO 合并消费，后台不中断当前步骤，也不消耗 AI 自动重规划额度（`maxReplans`）；
- 审计运行期间收到增量需求时，保留本轮有效待修项并与新需求合并交由增量实施，随后重走完整审计闭环；
- 支持 `completed` 状态任务免 `--force` 唤醒增量二期，并原位更新同一份正式产品文档与开发报告；
- 为推翻重做与后台非运行态拉起提供强制二次确认护栏，并提供无锁 CLI 队列管理能力。

## 2. 关键设计决策

- **无锁文件信箱**：`.ai/btw/` 下以 `staging/`（草稿区）、`inbox/`（原子投递队列）、`processed/`（已消费归档与 `merged-review.md`）、`results/`（消费回执）组织变更包。`btw` 子命令不获取 `.ai/run.lock`，可与后台流水线并发执行。
- **0ms 校验基于链式有效基线**：`validateBtwBundle` 校验新包时，若未携带 `plan.md` 或 `cases.md`，会基于 `inbox/` 中最后携带该文件的变更包内容进行合并预检，而不是只看热态磁盘文件。为此为 `inspectLiveVerificationPlan` / `isLiveVerifyPlanReady` 增加了向后兼容的可选参数 `casesContentOverride`，在不落盘的前提下完成 Plan + Cases + Live Coverage 预检；同时记录在途 `casesRelPath`，防止后续 `plan.md` 改指不同用例路径时误用旧用例内容。
- **凭据扫描全字段覆盖且不回显**：`manifest.summary`、`manifest.steeringNotes`、manifest 其余自由文本字段，以及 `delta.md`、`plan.md`、`prd.md`、`cases.md` 均执行明文凭据扫描；命中时仅返回不含命中值的脱敏告警。
- **FIFO 合并规则**：同一文档以最后携带该文档的包为准；`delta.md` 与 `steeringNotes` 按序拼接；变更级别取 `rollback_and_redo > delta_implement > patch_tests > note_only`；`needRefine` 取逻辑或。`note_only` 在同时带 `steeringNotes` 与 `delta.md` 时仍完整保留 `delta.md` 内容，避免合并丢失。
- **确定性路由与阶段边界清理**：
  - `note_only`：仅在计划中追加 `## Steering Notes` / `## Steering Log` 并更新状态备注，不清除已完成步骤；
  - `patch_tests`：比较新旧 `Verify Commands`。若命令变化且 `implement` 已完成，保留 `implement`，清理 `self_review` 及下游，并置 `forceVerifyOnSelfReview` 强制真实执行新校验；若仅调整用例或 Live Plan，则按需清理 `input_gate` / `live_verify` 及收尾阶段。检查点按阶段边界清理（而非仅按步骤名）；Stage 7 进行中时保留已产生的 `liveFixMadeChanges` / `preLiveCp` / `latestLiveCp` 与 `cp5`/`cp6`，避免绕过 `audit_post_live`；已完成态的纯 Stage 7 `patch_tests` 会捕获新的 `cp_steering_<seq>` 作为 `preLiveCp`；
  - `delta_implement`：默认直接进入增量实施，仅当 `needRefine: true` 时补跑一轮只读 `btw_refine`（若 DeepSeek 报告无需提问且计划就绪则提前锁定跳过 Neo）；实施前会为现有工作区打 `cp_steering_<seq>` 作为 `steeringBaseCp`，增量提示词要求保留既有成果；审计期间（`audit_N` 或 `audit_post_live`）收到的增量需求，会在本轮审计结束且存在待修项时归档为 `merged-review.md` 一并交付增量实施，若待修项为空则按普通增量执行；
  - `rollback_and_redo`：校验回滚目标必须为有效检查点；若任务启动前工作区已有未提交改动且目标是 `base`，或回滚执行失败，则安全降级为 `delta_implement` 并记录告警。
- **受保护文件不因回滚丢失**：统一的 `getProtectedRollbackExcludes` 在 `performBoundedReplan` 与所有 `rollbackWorkingTreeTo` 调用中保护已发布 PRD、正式报告、自定义用例文件和 `.live-tests/local`，确保增量二期回滚不会删除一期正式产物。
- **已完成任务增量二期**：`resume` 在 `status === 'completed'` 且 `inbox` 有包时免 `--force` 唤醒并递增 `deltaCycle`，保留 `baseCommit`、`publishedPrd`、`formalReportPath` 与累计调用；收尾时原位覆写同一份 PRD 与正式报告（`publishFormalReport` 会校验 `existingTargetPath` 必须位于 `reportDir` 内），本轮生成独立过程归档，同时保留一期归档。
- **二次确认护栏落在 Skill 层**：`skill/super-orch-btw/SKILL.md` 固化 L0/L1/L2 行为、`rollback_and_redo` 投递前交互式二次确认、后台非运行态拉起确认卡片（推荐“立即拉起后台继续执行”与“仅排队暂不拉起”），以及包含编号、类型、预计生效环节、队列条数和撤销命令的“已排队”回复模板。
- **Replan 关键调整**：执行中触发 1 次 `PATCH_PLAN`（消耗 1/1 `maxReplans`）。原因是 Windows 下既有测试触发真实 `adb devices` 拉起后台守护进程，导致临时目录清理 `EPERM` 与测试进程管道句柄泄漏、超时 `exit 124`。最终将 `test/super-orch.test.mjs` 中该 Android 用例的 `preflightPlan` 注入确定性 `probeLiveEnv` 桩，并将 `src/live-verify.mjs` 中 `adb devices` 的执行目录改为 `os.tmpdir()`，未削弱任何既有断言。

## 3. 代码改动清单

工作区变更共 13 个文件、6598 行新增、79 行删除（全部尚未提交）：

| 文件 | 变更性质 | 说明 |
| --- | --- | --- |
| `src/btw.mjs` | 新增（2527 行） | 无锁信箱、0ms 校验、CLI 核心操作、FIFO 合并、路由计划与状态应用、检查点/审计产物清理、合并审计快照 |
| `src/pipeline.mjs` | 修改 | 阶段调度循环与安全点挂载、四类路由接入、`completed` 增量二期唤醒、`btw_refine`、受保护回滚排除、原位发布与报告/PRD 同步 |
| `src/live-verify.mjs` | 修改 | `casesContentOverride` 内存预检支持；`adb devices` 改在 `os.tmpdir()` 执行 |
| `src/prompts.mjs` | 修改 | 新增 `coderDeltaImplement` 与通用 steering 上下文注入 |
| `src/state.mjs` | 修改 | 新增 `steeringCount`、`steeringHistory`、`steeringNotes`、`activeSteering`、`deltaCycle` 状态字段 |
| `src/archive.mjs` | 修改 | 正式报告原位更新（带目录边界校验）；归档增量 delta 与脱敏后 `btw/processed/` 元数据；新任务清理旧 `btw` 产物 |
| `bin/super-orch.mjs` | 修改 | 新增 `super-orch btw status/validate/submit/list/cancel` 子命令与帮助；`--status` 展示 steering 统计 |
| `skill/super-orch-btw/SKILL.md` | 新增 | `/super-orch-btw` 交互入口规范、投递/校验/确认/撤销流程 |
| `skill/super-orch/SKILL.md` | 修改 | 启动后引导提示补充 `/super-orch-btw` 用法 |
| `scripts/install-skill.mjs` | 修改 | 同时安装 `super-orch` 与 `super-orch-btw` 两个 Skill |
| `README.md` | 修改 | 补充 `/super-orch-btw` 与 `super-orch btw` 使用文档 |
| `test/btw.test.mjs` | 新增（2720 行） | 20 个新增单测/模拟流水线端到端用例，覆盖队列、校验、链式合并、路由、审计合并、增量二期与回滚保护 |
| `test/super-orch.test.mjs` | 修改（4 行） | 仅为既有 Android preflight 用例注入 `probeLiveEnv` 桩，未改断言 |

## 4. 验证与审计结论

### 静态验证与审计闭环

- **Verify Commands**：`npm test`、`node bin/super-orch.mjs --help`、`node bin/super-orch.mjs btw --help` 均通过。`fix-3` 回复记录全量测试 162/162 通过、`test/btw.test.mjs` 20/20 通过；本次复核 `test/btw.test.mjs` 为 20/20 通过。
- **PRD 与门控**：`prd` 启用、来源为空、门控 `not_required (auto)`，`sync_prd` 已执行并更新 `.ai/prd.md`，无正式发布产物路径。
- **预实施输入门控（仅键名/状态）**：`input_gate: skipped (live_verify_disabled)`；`inputGateNeedsHuman: none`；`liveVerifyGateApproved: false`；`liveVerifyStatus: skipped`；`Live Verification Plan: none`。
- **独立用例文件**：配置路径为 `.ai/live-verify-cases.md`，因 Live Verification Plan 为 `none` 且不存在 `.live-tests/`，本次未创建独立用例文件；L0–L3 套件选择层级不适用（`n/a`）。
- **Self-Review**：独立会话发现并修复 4 项问题（`note_only` 合并丢失 `delta.md`、重置时未清理旧 live 报告、`patch_tests` 合并覆盖待执行增量字段、`coderSyncPrd` 调用缩进），修复后复核通过。
- **审计 1**：`RE_REVIEW`，5 个阻塞项（`B1`–`B5`）与 5 个建议项（`R1`–`R5`），涉及检查点清理、链式 0ms 校验基线、Stage 7 `patch_tests` 重置、增量二期回滚误删已发布 PRD/报告、`btw_refine` 用例保护与提前锁定等。`fix-1` 逐项修复。
- **审计 2**：`RE_REVIEW`，2 个阻塞项（`B2-1` `btw_refine_answer` 误回滚 Neo 对 `.ai/plan.md` 的修改；`B2-2` Stage 7 中途与已完成态 `patch_tests` 的审计跟踪/检查点残留）与 1 个建议项（`R2-1` 链式追发改 `Test Cases File` 路径时误复用旧队列用例）。`fix-2` 修复了 `B2-1`、`R2-1` 与 `B2-2` 的主要分支。
- **审计 3**：`RE_REVIEW`，剩余 1 个阻塞项 `B3-1`：`src/btw.mjs:2318-2348` 在 Stage 7 中途收到 `rollback_and_redo` 或仅改 `Verify Commands` 的 `patch_tests` 时，`liveAffected`/`auditAffected`/Stage 7 步骤清理与 `sessions.coderImpl` 重置仍未按阶段边界覆盖。`fix-3` 已按审计建议补齐实现并新增两项回归测试（20/20 通过），但**尚未经过第 4 轮复审**。

### Stage 7 Live Verification（脱敏结论）

- **总体结果**：`skipped`（`attempts=0`、`passedCases=0`、`failedCases=0`、`pendingCases=0`、通过率 `n/a`）。
- **受影响端面与用例覆盖**：不适用（`Live Verification Plan: none`，无 `.ai/live-verify-cases.md`，无 `.live-tests/` 资产，覆盖率 `n/a`）。
- **驱动、账号与 DataMode 合规性**：不适用；未使用任何外部驱动或账号（`drivers=n/a`，DataMode 合规检查未触发）。
- **live_fix 轮次与 triage 决策**：0 轮、0 次（`liveFixMadeChanges=false`、`triage=0`）。
- **Post-live 增量审计与 fix_post_live**：不适用（`postLiveAudit=n/a`、`fixPostLive=false`）。
- 其余审计/修复/复审响应文件（`e2e-report.md`、`live-fix-response.md`、`review-post-live.md`、`fix-post-live-response.md`）均未产生，与 live verify 跳过一致。

### PRD 需求与验收标准符合性

1. **纯问答零打断**：Skill 约定 L0 只读答复且不写入信箱，不影响后台步骤与路线。
2. **前置校验拦截**：已覆盖 Schema、变更类型与所附文件一致性、PRD 必填章节与占位符、`delta.md` 占位符、用例路径安全与目标一致性、重复用例编号、受影响端面覆盖、DataMode/Fixture 约束、回滚目标有效性及自由文本凭据扫描；命中凭据不回显，`isLiveVerifyPlanReady` 失败有 fail-closed 兜底；校验失败不进入队列。
3. **连续追发链式叠加**：FIFO 合并按既定优先级与拼接规则执行，校验与消费均基于在途基线；`note_only` 不再丢失 `delta.md`，链式用例路径切换会被正确拦截。
4. **四类路由**：`note_only` 不回退步骤；`patch_tests` 在 `Verify Commands` 变化时保留 `implement`、从 `self_review` 起强制真实复验并重走后续闭环，纯用例/Live Plan 调整按需重跑门控与 Stage 7；`delta_implement` 默认跳过 refine、按需执行只读核查、用新检查点保护既有成果；`rollback_and_redo` 校验目标，遇脏基线或回滚失败安全降级为增量实施。
5. **审计结果合并利用**：`audit_N` 与 `audit_post_live` 均支持将有效待修项快照为 `merged-review.md` 并交给增量实施，随后重置审计结论与旧产物并重走完整闭环；无有效待修项时按普通增量处理。
6. **已完成任务增量二期**：支持免 `--force` 唤醒，覆盖增量需求、测试调整与轻量补充路径；PRD 与正式报告原位更新且有目录边界保护，一期归档保留、二期独立归档，摘要与报告呈现 Steering 历史与统计。相关路径已通过模拟流水线测试验证，未在本次运行中实际触发 `completed` 二期。
7. **确认护栏与撤销**：Skill 固化推翻重做二次确认、非运行态拉起确认卡片；CLI `cancel` 仅撤销仍在队列中的包，已消费或不存在时返回错误；`submit` 返回编号、类型、摘要、后台运行态、当前步骤、预计生效环节、队列条数与撤销命令。
8. **向后兼容**：无 `/super-orch-btw` 场景下既有流程与测试保持通过；既有测试仅做最小桩注入，未删改或削弱断言。需要说明的是，确认卡片与对话交互属于 Skill 指令层约束，本次通过文档审阅与 CLI/状态机自动化测试验证，未执行真实 Orca 对话 GUI 端到端测试。

### 测试资产沉淀清单

- **晋升用例**：无。因 Live Verification Plan 为 `none`、live verify 跳过且不存在 `.live-tests/`，L0/L1/L2/L3 各层级均无晋升用例（0 条），亦无目标 `.live-tests/` 文件写入。
- **需人工 `git diff` 审阅的核心新增/改动**：`src/btw.mjs`、`src/pipeline.mjs`、`src/live-verify.mjs`、`src/archive.mjs`、`src/prompts.mjs`、`src/state.mjs`、`bin/super-orch.mjs`、`skill/super-orch-btw/SKILL.md`、`scripts/install-skill.mjs`、`test/btw.test.mjs` 以及 `test/super-orch.test.mjs` 的最小桩改动。
- **Fixture 处置**：晋升 0、routed-local 0、去重 0。
- **跳过统计**：因敏感信息跳过 0 条、因重复跳过 0 条。
- **未提交提醒**：本次全部改动（含潜在后续晋升资产）仍留在工作区未提交，请人工完成 `git diff` / `git diff --cached` 审阅后再决定提交。

## 5. 已知限制与后续待办

- **Review Unresolved Warning（必须关注）**：审计 3 在最终 `fix_3` 之后仍为 `RE_REVIEW`（`blocking=1`、`actionItems=1`），且**最终修复尚未重新审计**。`fix_3` 声明已修复 `B3-1` 并通过 `test/btw.test.mjs` 20/20 与全量 162/162 测试，但正式审计结论仍停留在修复前，建议安排新一轮独立复审确认关闭 `B3-1` 后再合并。
- **Live Verification 未实际执行**：本次 `Live Verification Plan` 为 `none`，未生成独立用例文件，也未沉淀或晋升任何 `.live-tests/` 资产；真实设备/真实环境验收与驱动合规性未获现场验证，若后续需要真实端到端验证，应补充 Live Verification Plan 与独立用例文件后重跑 Stage 7。
- **Skill 交互护栏缺乏 GUI 自动化验证**：两次二次确认、“已排队”回复模板与两选项拉起卡片依赖 Skill 指令执行，未覆盖真实 Orca 聊天界面的端到端交互回归。
- **已知设计边界**：`btw_refine` 为最小只读单轮核查，不复刻完整 refine 的全部 PRD 恢复/开放问题守卫；`completed` 状态只要有待消费包（含 `note_only`/`patch_tests`）唤醒即递增 `deltaCycle`，与 Locked Plan 一致；无法解析的 `inbox` 目录会被跳过且不删除，以保护人工文件，但 `hasPendingBtwInbox` 仍会感知其存在；报告阶段读取的 Steering 历史来自计划/注入上下文，完整 Steering History 由最终 `summary.md` 呈现。
- **后续建议**：完成人工 diff 审阅与提交前，优先重新审计 `B3-1` 最终修复；补充真实 Orca 对话侧 `/super-orch-btw` 手工冒烟（L0/L1/L2、推翻重做确认、非运行态拉起确认、撤销队列包），并在具备真实环境时启用 Stage 7 Live Verification。

---

## 附录：执行耗时与 Token 统计（分模型）

<!-- super-orch-stats-appendix -->

### 分步骤统计

| 步骤 | 模型 | 调用 | 请求 | 工具 | 耗时 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| refine_1_coder | deepseek-v4.1-flash | 1 | 18 | 52 | 4m30s | 138,613 | 1,206,272 | 4,560 | 35,061 |
| refine_1_neo | gemini-4-neon-high | 1 | 7 | 12 | 2m28s | 63,442 | 222,711 | 14,161 | 4,760 |
| implement | deepseek-v4.1-flash | 3 | 133 | 264 | 44m09s | 1,271,447 | 41,086,336 | 99,985 | 127,350 |
| replan_1_implement | gemini-4-neon-high | 1 | 11 | 19 | 2m59s | 79,290 | 521,648 | 9,203 | 5,605 |
| self_review | deepseek-v4.1-flash | 1 | 52 | 94 | 18m48s | 393,531 | 9,436,416 | 11,476 | 55,909 |
| audit_1 | gemini-4-neon-high | 2 | 19 | 41 | 7m30s | 233,140 | 2,882,630 | 35,714 | 28,240 |
| fix_1 | deepseek-v4.1-flash | 1 | 62 | 127 | 16m33s | 217,274 | 12,700,160 | 31,544 | 51,637 |
| audit_2 | gemini-4-neon-high | 1 | 16 | 36 | 5m45s | 136,500 | 1,458,216 | 22,961 | 16,885 |
| fix_2 | deepseek-v4.1-flash | 1 | 30 | 62 | 10m02s | 161,383 | 4,116,992 | 12,941 | 30,747 |
| audit_3 | gemini-4-neon-high | 1 | 8 | 18 | 3m27s | 92,454 | 462,959 | 16,920 | 13,514 |
| fix_3 | deepseek-v4.1-flash | 1 | 20 | 30 | 6m58s | 76,046 | 1,151,232 | 7,378 | 11,032 |
| sync_prd | deepseek-v4.1-flash | 1 | 17 | 40 | 4m58s | 119,463 | 1,643,776 | 8,076 | 24,233 |
| report | deepseek-v4.1-flash | 1 | 9 | 27 | 2m01s | 68,010 | 435,200 | 6,935 | 3,611 |
| (本地校验) | - | 6 | - | - | 1h29m | - | - | - | - |
| **合计** | - | 22 | 402 | 822 | 3h39m | 3,050,593 | 77,324,548 | 281,854 | 408,584 |

### 分模型统计

| 模型 | 调用 | 请求 | 工具 | 耗时 | 占比 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| deepseek-v4.1-flash | 10 | 341 | 696 | 1h47m | 49% | 2,445,767 | 71,776,384 | 182,895 | 339,580 |
| gemini-4-neon-high | 6 | 61 | 126 | 22m09s | 10% | 604,826 | 5,548,164 | 98,959 | 69,004 |
| (本地校验) | 6 | - | - | 1h29m | 41% | - | - | - | - |
| **合计** | 22 | 402 | 822 | 3h39m | 100% | 3,050,593 | 77,324,548 | 281,854 | 408,584 |

- **端到端耗时（Wall Time）**：3h50m ｜ **模型+校验调用合计耗时**：3h39m ｜ **本地校验耗时**：1h29m
- **模型调用次数**：16 ｜ **本地校验次数**：6 ｜ **模型请求轮次**：402 ｜ **工具调用次数**：822 ｜ **Token 合计（新输入）**：3,050,593 ｜ **缓存命中**：77,324,548 ｜ **输出**：281,854（含思考 408,584）
