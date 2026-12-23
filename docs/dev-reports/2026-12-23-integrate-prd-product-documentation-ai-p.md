# 开发报告：Super-Orch 集成产品文档（PRD）全链路闭环

## 1. 背景与目标

本任务在 `work-flow-coding` 仓库的 Super-Orch 7 阶段确定性闭环中，将“产品文档（PRD）”接入为业务真源，打通：
`.ai/prd.md`（纯业务/逻辑/交互/UI）→ `docs/prd/YYYY-MM-DD-<slug>.md` → `.ai/plan.md` → 实施与需求合规审计 → 真实数据验收 → 终版反漂移校准 → 开发报告（`.ai/report.md` 与 `docs/dev-reports/YYYY-MM-DD-<slug>.md`）双向互链。

目标与约束：

- 支持三种入口：既有 `--from-plan`、`--task` 自动生成 PRD 并默认触发人工确认门控（`prd_gate`）、`--from-prd <path>` 基于已有 PRD 启动。
- 保持零第三方 npm 依赖、纯 Node.js >=20 ESM，既有 `--from-plan` 流程 100% 向后兼容；无 `.ai/prd.md`，或内容为 `none`/`n/a`/`skip`/`无` 时自动跳过 PRD 流程。
- 本次任务自身 `.ai/plan.md` 的 `## Live Verification Plan` 为 `none`，不执行 Stage 7 真实环境验收；新流程通过单元测试与 pipeline mock 回归测试覆盖。

## 2. 关键设计决策

- **PRD 契约与校验（`src/prd.mjs`）**：固定 6 个纯业务章节模板（1 需求背景与目标、2 业务核心改动、3 核心业务逻辑与规则、4 关键交互与 UI 设计、5 业务验收标准、6 变更记录）。核心章节 1/2/3/5 必须有实体内容，第 4 节允许写“无界面交互改动”，第 6 节可选；拒绝 `[TODO]`/`[TBD]`/`[OPEN]`/`[UNRESOLVED]`/`[PENDING]` 占位符；明文凭据扫描覆盖原始文本（含 HTML 注释），复用既有 `detectSecretWarnings`。空白或单行 `none`/`n/a`/`skip`/`无` 视为关闭 PRD 且校验通过。
- **入口与门控**：默认配置为 `prd: true`、`prdDir: 'docs/prd'`、`prdGate: 'auto'`。`auto` 仅在 `--task` 模式自动暂停确认，`--from-plan` 与 `--from-prd` 默认不暂停；另提供 `--prd-gate`（always）与 `--no-prd-gate`（never）。`prd_gate` 暂停时写入 `state.prdGateNeedsHuman`，通过 Orca `openFile` 打开 `.ai/prd.md`，在侧边栏/红点提示并响铃；`--resume` 接续用户可能已手工修订（甚至改为 `none`）的 PRD 并继续生成计划。`--from-prd` 与 `--from-plan`/`--task` 互斥，且禁止与 `--no-prd` 组合。
- **阶段 B 业务真源护栏**：锁定后将 `.ai/prd.md` 纳入受保护文件快照，Coder 在 `implement`、`verify-fix`、`self_review`、`fix_N`、`live_verify`、`live_fix`、`fix_post_live`、`report` 中修改会被自动还原并计入 `protectedAiRestoredCount`。Neo 可在 `refine-answer` 与 `replan` 修订 PRD 并记录变更；对已确认（`--from-prd` 或已通过 `prd_gate`）的 PRD，Neo 不得静默改写为 `none`/空，否则还原并保持 `prdEnabled = true`。Refine、Self-Review、Audit 1-3、Post-Live Audit、Live Verify、Report 提示词在 `prdEnabled` 时附加需求合规核对。
- **阶段 C 终版反漂移校准与发布**：`sync_prd` 位于 `live_promote` 之后、`softResetToBase` 之前，只允许更新 `.ai/prd.md`。调用前保存 PRD 原文、受保护 `.ai`/`.live-tests` 文件快照与业务源码指纹，并在安全前提下准备 `preSyncRef`（临时 checkpoint 或 HEAD）；正常完成与 runner 异常路径统一执行源码越界检查：可安全回滚时还原源码与 PRD 并继续收尾，不可安全回滚（非 Git、`startedDirty`、回滚失败等）时以 `non_retryable` fail-fast 拒绝带着未审计源码改动完成。凭据、结构失效或普通失败均还原 PRD 并记录对应 `skippedReason` 非致命继续。`publish_prd` 在开发报告生成后执行，与 `publishFormalReport` 共享同一个 `finalizeNow` 与 `slug`；非原位发布遇同名文件时使用 `pickUniquePath` 生成 `-2`/`-3` 后缀避免覆盖；发布前有明文凭据最终拦截；`--from-prd` 源文件位于 `prdDir` 内时原位回写，否则发布到 `docs/prd/`。
- **双文档幂等互链**：使用单行标记 `<!-- super-orch-prd-link -->`，按报告所在目录分别计算到已发布 PRD 的相对路径（`.ai/report.md` 与 `docs/dev-reports/*.md` 各自正确），已有标记时原地替换而非重复插入，保证 `--resume --force` 幂等。
- **归档与清理**：`prd.md`、`prd-initial.md` 纳入归档列表；`cleanStaleRunArtifacts(cwd, { cleanPrd = false, preservePaths = [] })` 始终清理 `prd-initial.md` 与 `prd-sync.diff`，默认保留 `.ai/prd.md`，仅在 `cleanPrd: true`（`--task` 新任务）时清理，并保留 `--from-prd` 显式指定的源文件路径，避免先清理后读取导致数据丢失。
- **Replan 情况**：`.ai/plan.md` 存在 `## Replan Log` 章节但内容为空；本轮 `Replans Triggered = 0/1`，未发生重新规划，实现与 `## Locked Plan` 一致（Audit 2 已核对无漂移）。
- **范围外改动处理**：`src/runners/agy.mjs`、`src/runners/opencode.mjs`、`src/stats.mjs` 的请求数/工具数统计能力属于并行工作区改动，未回滚；仅按 Audit 1 `R1` 修复了 `opencode` 零事件成功路径的 `null` 归一化，其余保留供人工在最终 `git diff` 审查时决定是否拆分提交。

## 3. 代码改动清单

最终工作区相对 `HEAD` 共 13 个文件变更（+3413 / -135），均保持在工作区未提交，供人工 `git diff` 审查：

| 文件 | 增/删 | 说明 |
| --- | ---: | --- |
| `src/prd.mjs` | +284 / -0 | 新增 PRD 核心模块：模板与校验、源路径解析与暂存、初始快照、门控判断、正式发布（唯一路径与凭据拦截）、报告顶部 PRD 互链幂等写入 |
| `src/pipeline.mjs` | +886 / -40 | 接入三种入口模式与 `prd_gate` 暂停/恢复、受保护 PRD 快照与还原、`preflightPlan` 校验补充、`sync_prd` 终版校准与源码越界回滚/fail-fast、`publish_prd` 与双文档互链、状态/摘要/日志输出 |
| `src/config.mjs` | +17 / -0 | 默认配置 `prd`/`prdDir`/`prdGate` 与规范化校验 |
| `src/state.mjs` | +6 / -0 | 新增 `prdEnabled`、`prdSourcePath`、`prdSourceInsidePrdDir`、`prdGateNeedsHuman`、`prdGateApproved`、`publishedPrd` 并兼容旧状态迁移 |
| `src/archive.mjs` | +14 / -2 | `prd.md`/`prd-initial.md` 纳入归档；导出 `pickUniquePath`；清理函数支持 `cleanPrd`/`preservePaths` |
| `src/prompts.mjs` | +122 / -12 | 复出 `PRD_TEMPLATE`；新增 `neoInitialPrd`、`neoPlanFromPrd`、`coderSyncPrd`；各阶段提示词按 `prdEnabled` 注入业务真源与合规审计要求 |
| `bin/super-orch.mjs` | +76 / -5 | 新增 `--from-prd`、`--init-prd`、`--prd-dir`/`--no-prd-dir`、`--no-prd`、`--prd-gate`/`--no-prd-gate`；参数互斥校验；帮助、状态输出与 spawn 命令更新 |
| `test/super-orch.test.mjs` | +1703 / -11 | 仅 2 个既有 `mode: 'task'` 测试传入 `prd: false` 隔离，127 个既有测试零改动；新增 PRD 模块、配置/CLI、`--task` 门控暂停与恢复、`--from-prd` 原位/外目录发布、护栏、`sync_prd` 回滚/fail-fast、发布凭据拦截与互链幂等回归测试 |
| `README.md` | +45 / -14 | 补充 PRD 全流程、四层文档管理、CLI 参数与配置说明 |
| `skill/super-orch/SKILL.md` | +11 / -4 | 更新 Stage A 交接指南：先写 PRD 并经交互卡片确认，再写计划启动 |
| `src/runners/opencode.mjs` | +56 / -19 | 请求数/工具数/重试数采集（范围外并行改动保留）；修复零事件成功路径归一化为 `null`（Audit 1 `R1`） |
| `src/runners/agy.mjs` | +66 / -11 | 流式统计提取与错误路径计数附加（范围外并行改动，保留待人工审查） |
| `src/stats.mjs` | +127 / -17 | 请求/工具次数统计与汇总表展示（范围外并行改动，保留待人工审查） |

说明：计划中曾拟修改 `src/live-verify.mjs` 以导出 `detectSecretWarnings`，但基线已由 `src/live-verify.mjs` 复出该函数，因此最终无需改动；`src/prd.mjs` 直接复用。

## 4. 验证与审计结论

### 静态验证与测试

- 计划验证命令：`node --check bin/super-orch.mjs src/prd.mjs src/live-verify.mjs src/config.mjs src/state.mjs src/archive.mjs src/prompts.mjs src/pipeline.mjs test/super-orch.test.mjs` 与 `npm test`。
- 自审阶段：语法检查通过，`npm test` 136/136 通过。
- Fix 1 后最终验证：语法检查通过；`npm test` 共 142 项，141 通过、1 失败。唯一失败为既有环境问题：`live-verify: detectSurfacesFromScope detects Android changes and preflight/refinement gate blocks 0 coverage` 在 `test/super-orch.test.mjs:7387` 清理临时目录时遇到 Windows `EPERM`，与 PRD 改动无关（`.ai/fix-1-response.md` 记录在未修改 `HEAD` 上也可复现）；全部 PRD、runner 与审计回归用例通过。Audit 2 记录本地复跑同为 141/142 并给出 `APPROVE`。
- `.ai/final-stat.txt` 记录变更规模 13 个文件（+3413 / -135），并附带 10 条新增行卫生提示（`console.log` ×2、`TODO/FIXME` 关键字 ×8，多为提示词/占位符校验文本），建议人工复核。

### 自审与双轮审计

- 独立自审（`.ai/self-review.md`）：`selfReviewChanged=true`、`selfReviewVerifySkipped=false`，共 8 项发现（F1-F8）均已在实现中修复，包含 `--from-prd .ai/prd.md` 先清理导致数据丢失、`--no-prd-dir` 显式 `null` 回退、`sync_prd` 接受被删除 PRD、`--resume --no-prd` 状态不一致、Neo 删除 PRD 未还原、报告提示词重复链接、受保护快照缺项与 README 示例矛盾等问题；自审回归通过 136/136。
- Audit 1（`.ai/review-1.md`）：结论 `RE_REVIEW`，4 项 blocking（B1-B4），共 7 项 action items（含 R1-R3 建议项）；指出 `sync_prd` runner 异常绕过源码护栏、`publishFormalPrd` 覆盖同日同名文件、明文凭据扫描遗漏 HTML 注释且发布缺少最终拦截、`--from-prd` 与 `--no-prd`/`none` 组合进入缺 `.ai/task.md` 的计划分支，并记录 3 个计划范围外文件漂移。
- Fix 1（`.ai/fix-1-response.md`）：B1-B4 与 R1-R3 全部修复并补充回归测试（`sync_prd` runner 异常护栏、`pickUniquePath` 冲突用例、原始文本凭据与发布拦截、`--from-prd` 校验、`refine-answer` 保护已确认 PRD、Stage 0 PRD 快照保护等）。
- Audit 2（`.ai/review-2.md`）：结论 `APPROVE`，0 blocking、0 action items、无剩余问题；确认 B1-B4 与 R1-R3 均已修复且未引入新回归。最终审计结论为 `APPROVE`；`.ai/summary.md` 中 `Review Unresolved Warning: none`、`Refine Unresolved Warning: none`。
- 运行统计：端到端 Wall Time 约 4h01m（模型与本地校验合计约 1h19m，本地校验 7m41s）；模型 Neo=`gemini-4-neon-high`，Coder=`opencode-go/deepseek-v4.1-flash`。

### Stage 7 真实环境验收（Live Verification）

- **总体结论**：`skipped`。`.ai/plan.md` 的 `## Live Verification Plan` 为 `none`，因此 Stage 7 未执行，`.ai/live-verify-cases.md` 虽为配置声明的独立用例文件路径，但本轮未生成该文件（工作区不存在），`.ai/e2e-report.md` 亦未生成；`.ai/live-fix-response.md`、`.ai/review-post-live.md`、`.ai/fix-post-live-response.md`、`.ai/replan-handoff.md` 均不存在/不适用。
- **覆盖与用例**：受影响表面与用例覆盖为 `n/a`（`Live Verify Coverage: n/a`）；用例数 0，attempts=0，passedCases=0，failedCases=0，pendingCases=0，passRate=`n/a`。`live_verify` 步骤记录 `skipped: none`。
- **驱动、账号与 DataMode 合规**：`Live Verify Drivers: n/a`，实际 driversUsed 为空，未调用任何驱动或账号，driver/account DataMode 合规检查不适用。
- **live_fix 与分诊**：`fixRounds=0`、`triage=0`、`liveFixMadeChanges=false`、`fallbackToDeskdive=false`，无 live_fix 轮次或分诊决策。
- **Post-live 增量审计与 fix_post_live**：`postLiveAudit=n/a`（未运行）、`fixPostLive=false`（未运行），结论为跳过/不适用。
- **前置输入门控与套件分层**：pre-implement 输入门控步骤 `input_gate` 为 `skipped`（原因 `live_verify_disabled`），`Input Gate Needs Human: none`，无暂停/等待（`inputGatePauseCount=0`、`Live Verify Wait: none`）；L0-L3 套件选择层级 `Live Suite Selection: n/a`（未选择任何层级）。`Live Promote Summary: none`。
- **本轮任务自身 PRD 运行状态**：外层运行使用 `mode: from-plan` 且未提供 `.ai/prd.md`，`PRD: enabled=false, source=none, gate=n/a (auto), published=none`，`prd_gate` 以 `policy_auto_from_plan` 跳过，验证了无 PRD 任务的向后兼容路径。

### 测试资产沉淀清单

本轮 Stage 7 Live Verification 按计划跳过，未执行资产晋升（promote）：promoted cases 为 **none**（无 tier/id/目标 `.live-tests/` 文件），core additions requiring human `git diff` review 为 **none**（无晋升用例需要人工审查）；promoted/routed-local/deduped fixtures 均为 **none**；skipped secret/duplicate counts 因未发生晋升而为 `n/a`（0/0）；工作区 `.live-tests/` 与 `.live-tests/local/` 均不存在且未被修改。需要提醒：当前所有代码改动（包括 `src/prd.mjs`、`src/pipeline.mjs` 以及范围外的 `src/runners/agy.mjs`、`src/runners/opencode.mjs`、`src/stats.mjs`）仍留在工作区未提交（已由最终 `git reset --soft` 暂存），请人工通过 `git diff --cached` 审查后再决定提交与拆分方式。

## 5. 已知限制与后续待办

- **未决审查告警**：无。`.ai/summary.md` 的 `Review Unresolved Warning` 与 `Refine Unresolved Warning` 均为 `none`，最终 Audit 2 为 `APPROVE`。
- **最终测试并非全绿**：`npm test` 为 141/142，通过 1 项失败源于 Windows 临时目录清理 `EPERM`（`test/super-orch.test.mjs:7387`，与本次改动无关且可在基线复现，属间歇性环境问题）。建议后续修复该测试的临时目录清理/重试，或在干净环境复跑以确认 142/142。
- **范围外并行改动待人工处理**：`src/runners/agy.mjs`、`src/runners/opencode.mjs`、`src/stats.mjs` 的请求/工具次数统计不在原 `## Scope & Files` 内，按 Audit 1 `R1` 建议保留而未回滚，需人工审查并决定是否拆分提交。
- **真实环境验证缺失**：Stage 7 按计划跳过，真实驱动/账号 DataMode、Live 资产晋升与 post-live 审计路径未在本任务中实际执行；PRD 新流程目前由 mock pipeline 与单元测试覆盖。后续可在适用的真实项目中运行 `--task`（PRD 门控暂停与 `--resume`）及 `--from-prd` 场景并开启 Live Verification 验证端到端行为。
- **边界行为说明（自审未改项）**：PRD 目录包含判断使用 `!rel.startsWith('..')`，对位于 `prdDir` 内但文件名以 `..` 开头的合法文件（如 `..notes.md`）会保守地走按日期发布路径，属非安全问题的误判；路径判断不解析符号链接，与现有 harness 行为一致；`--prd-dir` 缺少参数时按未知选项报错，与既有 CLI 风格一致。
- **Diff 卫生提示**：`.ai/final-stat.txt` 标记 10 条新增行关键字（`console.log` ×2、`TODO/FIXME` ×8），经核对多为提示词模板与占位符匹配/校验文本，建议人工在最终 diff 审查时确认是否保留或清理。

---

## 附录：执行耗时与 Token 统计（分模型）

<!-- super-orch-stats-appendix -->

### 分步骤统计

| 步骤 | 模型 | 调用 | 请求 | 工具 | 耗时 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| refine_1_coder | deepseek-v4.1-flash | 1 | - | - | 5m52s | 158,021 | 1,884,416 | 5,482 | 23,591 |
| refine_1_neo | gemini-4-neon-high | 1 | - | - | 3m11s | 67,348 | 262,055 | 16,651 | 7,440 |
| implement | deepseek-v4.1-flash | 1 | - | - | 21m21s | 358,107 | 17,720,576 | 63,569 | 71,720 |
| self_review | deepseek-v4.1-flash | 1 | - | - | 15m04s | 282,850 | 5,091,906 | 12,693 | 49,673 |
| audit_1 | gemini-4-neon-high | 1 | - | - | 6m42s | 257,612 | 2,344,502 | 28,412 | 22,081 |
| fix_1 | deepseek-v4.1-flash | 1 | 48 | 100 | 14m17s | 186,754 | 6,980,352 | 20,054 | 27,763 |
| audit_2 | gemini-4-neon-high | 1 | 8 | 17 | 5m40s | 82,839 | 427,719 | 7,815 | 5,125 |
| report | deepseek-v4.1-flash | 1 | 15 | 36 | 2m55s | 105,288 | 1,044,736 | 7,085 | 12,128 |
| (本地校验) | - | 2 | - | - | 7m41s | - | - | - | - |
| **合计** | - | 10 | 71 | 153 | 1h22m | 1,498,819 | 35,756,262 | 161,761 | 219,521 |

### 分模型统计

| 模型 | 调用 | 请求 | 工具 | 耗时 | 占比 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| deepseek-v4.1-flash | 5 | 63 | 136 | 59m29s | 72% | 1,091,020 | 32,721,986 | 108,883 | 184,875 |
| gemini-4-neon-high | 3 | 8 | 17 | 15m32s | 19% | 407,799 | 3,034,276 | 52,878 | 34,646 |
| (本地校验) | 2 | - | - | 7m41s | 9% | - | - | - | - |
| **合计** | 10 | 71 | 153 | 1h22m | 100% | 1,498,819 | 35,756,262 | 161,761 | 219,521 |

- **端到端耗时（Wall Time）**：4h04m ｜ **模型+校验调用合计耗时**：1h22m ｜ **本地校验耗时**：7m41s
- **模型调用次数**：8 ｜ **本地校验次数**：2 ｜ **模型请求轮次**：71 ｜ **工具调用次数**：153 ｜ **Token 合计（新输入）**：1,498,819 ｜ **缓存命中**：35,756,262 ｜ **输出**：161,761（含思考 219,521）
