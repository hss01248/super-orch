# Super-Orch Live Verify 流程与人工交互增强开发报告

## 1. 背景与目标

在现有 Super-Orch 7 阶段确定性闭环（零第三方 npm 依赖、纯 Node.js >=20 ESM、100% 向下兼容）之上，补齐真实环境 Live Verify 的流程设计漏洞与人工交互体验：

1. **独立测试用例文件**：支持用 `.ai/live-verify-cases.md`（可由 `liveCasesFile` 配置覆盖）承载 `Required Human Inputs` 与 `Test Cases`，用例支持 `Surface:` / `Driver:` 标注，同时兼容旧计划内联 `## Test Cases` 与 `Base Suite`。
2. **前期人工输入收集与门控**：前期生成 `.ai/live-inputs.local.env` 模板，在 refine 锁定后、进入实现前执行独立 pre-implement gate，校验必需环境变量、人工任务 ACK 及 Android/ADB 环境；未就绪时暂停为 `needs_human`，`--resume` 重检通过后直接进入实现。
3. **全链路覆盖检查**：引入 `Affected Surfaces`、`Surface Exemptions`、多驱动组合语义和基于 Scope 路径的端识别启发式；refine、self-review、Audit 1/2、post-live audit 均检查用例文件与实际实现/diff 的一致性。
4. **修复“漏覆盖”与假闭环**：Stage 7 结果按 `Affected Surfaces` 与计划驱动做确定性 closure 校验，使用累计 `passedCases` / `driversUsed`，缺失时 fail-closed，不得误判 PASS；`live_fix` 改动业务代码后重置旧验证证据。
5. **Stage 7 现场人工阻断原地等待**：TTY 下遇到 `ENV_BLOCKED` 时可原地等待人工处理，Enter 重新加载本地输入并续跑，`q`/超时/非 TTY 回退 `needs_human` 并支持 `--resume`，且不消耗 `live_fix` 轮次。

## 2. 关键设计决策

- **配置与路径契约**：新增配置项 `liveCasesFile`（默认 `.ai/live-verify-cases.md`）、`liveCasesFileExplicit` 与 `liveHumanWaitTimeoutMs`（默认 600000ms，`0` 表示不自动超时）。显式 CLI/`flow.json` 配置与 plan 的 `Test Cases File` 规范化后不一致时 preflight 直接阻塞；两者一致或仅一方显式声明时采用该路径。路径仅允许仓库内相对路径，拒绝绝对路径、盘符、`..`、目录、NUL 以及 `.ai/plan.md`、`.ai/state.json`、`.ai/live-inputs.local.env`、review/fix-response 等 harness 保留路径。`--init-plan`、`--status` 与 pipeline 共用同一解析与校验逻辑。
- **用例格式与覆盖矩阵**：`Affected Surfaces` 支持 `backend | web | desktop | android`；每个受影响端至少需要 1 条带兼容 `Surface:`/`Driver:` 的有效用例，否则必须给出带非空理由的 `Surface Exemptions`。旧内联用例与 Base Suite 缺少 `Surface:` 时仍计入有效用例数，但不自动满足端覆盖。跨内联、独立文件与 Base Suite 检测重复 `E2E-<n>` ID 并阻塞。`Drivers` 按多端组合理解而非优先级回退链；Android 路径启发式采用保守策略，发现 Android 改动但无覆盖/豁免时 preflight、refine 与 pre-implement gate 均阻断。被有效豁免且 `Drivers` 不含 `adb` 时，preflight、pre-implement gate 与 Stage 7 探测均跳过 ADB 检查。
- **输入管理、环境变量优先级与脱敏边界**：本地输入文件仅在缺失时生成模板，绝不覆盖已有值；合并环境统一通过 `mergeLiveEnv(process.env, fileEnv)`，保证 OS 非空环境变量严格优先于本地文件，读取与子进程注入使用同一逻辑。就绪校验仅输出缺失键名/任务 ID/说明，不返回也不打印值。敏感值仅在 Stage 7 `live_verify`（含 `final_verify`）与 `live_fix` 子进程注入，Stage 1–6、`live_triage`、`audit_post_live`、`fix_post_live`、`generate_report` 不注入；日志、reporter、错误消息、返回文本及 summary 写入前统一做确定性 `[REDACTED]` 替换。`cleanStaleRunArtifacts` 与归档排除 `.ai/live-inputs.local.env` 等本地敏感输入文件（大小写不敏感，覆盖 `.env.*` / `.local.env`）。
- **Stage 7 closure 与续跑语义**：PASS 后使用累计 `progress.passedCases` / `progress.driversUsed` 与当次结果判定驱动与端覆盖；`live_fix` 改动业务代码时同时清空 `passedCases` 与 `driversUsed`。`--resume` 承接失败或 `live_triage_abort` 时清理陈旧驱动与状态；`PATCH_TEST_CASES` 接受改动后重置已通过用例与驱动；仅前一次状态为 `ENV_BLOCKED` 时才合并历史进度。覆盖不足时暂停 `needs_human`，不得进入 `passed` 或触发误闭环。
- **Stage 7 原地等待**：仅对非 `fallback_requested` 的 `ENV_BLOCKED` 在真实 TTY 下进入等待，等待前释放资源锁；仅在真实进入 TTY 等待时累计 `waitCount`，非 TTY 自动回退并回滚计数。Enter 重新读取本地 env、重检门控并保留 `passedCases`/`pendingCases`/`driversUsed` 续跑，仍缺输入时刷新通知内容；`q`/超时/Ctrl+C 沿用 `needs_human` 与现有中断清理链路，`--resume` 可继续。
- **用例文件保护与修复白名单**：独立用例文件在 refine 锁定后纳入受保护快照，普通实现、只读审核与 replan 不得修改；仅当对应 review 文件在开放 finding 区域明确指向该用例文件路径（剥离代码块，并收窄否定词匹配避免误判）时，fixer 才可修改。所有白名单修改统一通过 `validateUpdatedCasesFile` 校验完整性、重复 ID、必需输入、敏感信息与覆盖不缩减，失败则还原并计入 `protectedAiRestoredCount`，不记录 `cases-updated`。`live_triage` 的 `PATCH_TEST_CASES` 仅允许修改用例文件与 `plan.md` 的 `## Replan Log`。非 `.ai/` 的自定义用例路径在 `git-guard` 中通过 `extraExcludes` 从指纹、业务 diff、检查点与回滚中隔离，并在回滚时保护原文件。
- **Replan 与 refine 收敛**：`## Replan Log` 为空，未触发重规划；refine 阶段收敛的 Q1–Q5 决策已全部纳入 Locked Plan（Git Guard 隔离与配置透传、OS 优先 env 合并与脱敏、Base Suite/旧内联兼容与重复 ID、Stage 7 累计 closure 与 `live_fix` 重置）。

## 3. 代码改动清单

最终工作区改动 14 个文件，`+6714 / -309` 行：

- `src/live-verify.mjs`（+1842）：实现独立用例与输入清单解析、计划新字段与多驱动组合解析、路径安全/冲突/保留路径校验、重复 E2E ID 检测、覆盖矩阵与 Scope 端识别、输入模板/就绪校验/环境合并/敏感值脱敏、环境探测（adb 设备在线、orca CLI、cases/Base Suite 可读性）、Stage 7 closure 校验、`waitForHumanAction` 与 `enforceLiveCasesOnlyEdit`。
- `src/pipeline.mjs`（+1622）：接入 preflight、refine 锁定、pre-implement 输入/环境与覆盖门控及 `--resume` 重检；Stage 7 环境注入与脱敏、多驱动累计 closure 与 `live_fix` 重置、TTY 原地等待及资源锁释放；受保护文件快照扩展至任意仓库内路径；实现 fixer 白名单校验、审核上下文联动、diff/回滚排除自定义用例路径与状态/摘要更新。
- `src/prompts.mjs`（+173）：更新计划模板并新增 `LIVE_CASES_TEMPLATE`；同步 refine、self-review、Audit 1/2/post-live、fix、live verify/fix/triage、report 等提示词中的用例一致性、多端覆盖、敏感输入与原地等待要求。
- `src/git-guard.mjs`（+89）：为 `getStatusShort`、`hasWorkingChanges`、`getWorkingTreeFingerprint`、`createCheckpoint` 增加 `extraExcludes`；`rollbackWorkingTreeTo` 在回滚前后保留被排除的自定义用例文件。
- `src/runners/opencode.mjs`（+84）：`runOpencode` 支持 `extraEnv`、`redactValues`、`spawnFn`；对日志、reporter、返回文本/错误及同步 spawn 异常脱敏；`stderr` 按行缓冲并在 `close` 时刷出后再脱敏，避免跨 chunk 泄密。
- `src/config.mjs`（+42）：新增并校验 `liveCasesFile`、`liveCasesFileExplicit`、`liveHumanWaitTimeoutMs`，保留 resume 配置快照中的显式来源。
- `src/archive.mjs`（+47）：归档独立用例文件与报告；排除本地敏感输入文件并防止路径穿越；清理旧产物时不删除用户输入文件。
- `src/state.mjs`（+6）：新增 `inputGateNeedsHuman`、`inputGatePauseCount`、`liveVerifyCasesFile`、`liveVerifyCoverage`、`liveVerifyWait`、`progress.waitCount` 等状态字段。
- `src/stats.mjs`（+15）：统计输入门控暂停与 Stage 7 等待次数，并在归档汇总中累计。
- `bin/super-orch.mjs`（+102）：新增 `--live-cases-file`、`--live-human-wait-timeout`，更新帮助与 `--status` 展示；`--init-plan` 初始化缺失用例模板并复用路径校验。
- `test/super-orch.test.mjs`（+2889）：补充配置/路径安全、解析与覆盖门禁、输入门控与脱敏、受保护文件与 fixer 白名单、`live_triage` 护栏、Stage 7 closure 与原地等待等回归测试；最终 `npm test` 109/109 通过。
- `README.md`（+83）、`skill/super-orch/SKILL.md`（+11）：更新工作流、文件契约、配置/CLI 参数、门控、审核与 Stage 7 行为说明。
- `src/runners/orca.mjs`（+18）：既有本地工作区改动，保持 `SUPER_ORCH_ORCA_AGENT_HOOK` 默认关闭/显式开启；不属于本次任务实现，审核确认无范围漂移。

## 4. 验证与审计结论

- **静态验证**：按 `plan.md` 的 Verify Commands 执行 `npm test`，最终 **109/109 全部通过**，未引入第三方依赖。
- **Self Review**：执行并修复发现的问题（覆盖 preflight 缺失提示、覆盖用例去重、无效豁免判定、回退请求的等待边界、回滚保护自定义用例文件、diff 排除用例文件、review 白名单误判、Stage 1/refine 源保护误报、归档排除与路径安全、超时配置校验、同步 spawn 错误脱敏、stdin `close` 处理等）。期间 `sourceGuardTriggered=0`、`protectedAiRestoredCount=0`。
- **Audit 1**：结论 `RE_REVIEW`，提出 4 项阻塞问题（B1 Android 豁免仍被 ADB 探测阻断；B2 失败续跑/`PATCH_TEST_CASES` 残留旧 `driversUsed`/`passedCases` 造成假闭环；B3 白名单 fixer 修改用例缺少完整性/覆盖校验及 review 解析误判；B4 pre-implement gate 未阻断缺失用例/路径冲突/未覆盖端）与 6 项建议改进（R1–R6）。`fix_1` 已逐项修复并补充回归测试，详见 `.ai/fix-1-response.md`。
- **Audit 2（最终增量审核）**：结论 `APPROVE`，阻塞 0、待办 0；确认 B1–B4、R1–R6 全部修复且无回归，`npm test` 109/109 通过。详见 `.ai/review-2.md`。
- **未解决警告**：Review Unresolved Warning 为 `none`；Refine Unresolved Warning 为 `none`。
- **Stage 7 Live Verification**：`## Live Verification Plan` 为 `none`，本轮 **skipped**。驱动 n/a，尝试 0 次，通过/失败/待定用例均为 0，通过率不适用；`live_fix` 轮次 0、`live_triage` 0 次、未触发 DeskDive 回退；post-live audit 与 `fix_post_live` 均未运行（不适用），无 `live-fix-response.md` / `review-post-live.md` / `fix-post-live-response.md` / `.ai/e2e-report.md` 产物。

## 5. 已知限制与后续待办

- **未解决警告**：无（`Review Unresolved Warning: none`，`Refine Unresolved Warning: none`）。
- **真实环境未验证**：本轮 Live Verification 被跳过，Stage 7 的真实多驱动执行、Android ADB/APK 安装与控件验证、TTY 原地等待与 `adb`/Orca CLI 环境探测仅通过单元与 pipeline mock 测试覆盖，尚未在真实设备/桌面环境中端到端运行。
- **已接受的实现边界**：
  - 用例路径安全为词法校验 + `path.relative` 越界检查，不解析符号链接逃逸，与现有 Base Suite 安全契约一致。
  - `detectSurfacesFromScope` 采用保守启发式，在含根 `build.gradle` 的非 Android JVM 项目中可能过度识别 Android。
  - 旧内联计划若已存在默认 `.ai/live-verify-cases.md`，按存在独立用例文件处理；独立用例文件的 `Surface:` 强制要求不提供兼容绕过。
  - Stage 7 closure 仍要求计划列出的全部 `Drivers` 出现在 `drivers_used`；如有端被豁免，计划不应列出未使用的驱动。
  - Stage 7 Ctrl+C 沿用 CLI 既有 SIGINT 清理链路，不等待 helper 内部额外处理。
- **后续建议**：无需追加代码修复；后续遇到需要真实环境验收的任务时，按新契约编写独立用例文件（含 `Required Human Inputs`、`Affected Surfaces`、`Surface:`/`Driver:`），在本地填写 `.ai/live-inputs.local.env`（不提交、不归档），再执行完整 Stage 7 与 post-live audit，以实测覆盖真实多驱动与现场人工等待流程。

---

## 附录：执行耗时与 Token 统计（分模型）

<!-- super-orch-stats-appendix -->

### 分步骤统计

| 步骤 | 模型 | 调用 | 耗时 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| refine_1_coder | deepseek-v4.1-flash | 1 | 8m26s | 180,550 | 1,914,368 | 4,382 | 38,426 |
| refine_1_neo | gemini-4-neon-high | 1 | 3m40s | 89,024 | 303,078 | 25,354 | 7,208 |
| implement | deepseek-v4.1-flash | 2 | 48m28s | 63,752 | 2,887,128 | 971 | 2,962 |
| self_review | deepseek-v4.1-flash | 1 | 30m25s | 664,594 | 17,418,339 | 24,145 | 122,621 |
| audit_1 | gemini-4-neon-high | 1 | 6m57s | 268,017 | 2,269,586 | 36,057 | 28,443 |
| fix_1 | deepseek-v4.1-flash | 1 | 21m06s | 587,235 | 14,041,088 | 43,385 | 41,163 |
| audit_2 | gemini-4-neon-high | 1 | 5m19s | 148,566 | 1,623,039 | 19,378 | 15,506 |
| report | deepseek-v4.1-flash | 1 | 1m25s | 61,254 | 387,328 | 4,543 | 4,743 |
| (本地校验) | - | 3 | 7m57s | - | - | - | - |
| **合计** | - | 12 | 2h13m | 2,062,992 | 40,843,954 | 158,215 | 261,072 |

### 分模型统计

| 模型 | 调用 | 耗时 | 占比 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| deepseek-v4.1-flash | 6 | 1h49m | 82% | 1,557,385 | 36,648,251 | 77,426 | 209,915 |
| gemini-4-neon-high | 3 | 15m56s | 12% | 505,607 | 4,195,703 | 80,789 | 51,157 |
| (本地校验) | 3 | 7m57s | 6% | - | - | - | - |
| **合计** | 12 | 2h13m | 100% | 2,062,992 | 40,843,954 | 158,215 | 261,072 |

- **端到端耗时（Wall Time）**：2h14m ｜ **模型+校验调用合计耗时**：2h13m ｜ **本地校验耗时**：7m57s
- **模型调用次数**：9 ｜ **本地校验次数**：3 ｜ **Token 合计（新输入）**：2,062,992 ｜ **缓存命中**：40,843,954 ｜ **输出**：158,215（含思考 261,072）
