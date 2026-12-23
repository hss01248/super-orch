# Super-Orch 项目级真实测试资产库与自动晋升开发报告

## 1. 背景与目标

将 `super-orch` 的真实数据/真实环境测试能力，从单次任务 `.ai/` 热态升级为“项目级可持续积累的 `.live-tests/` 真实测试资产库 + L0–L3 四级分层回归体系 + 外部大素材目录配置 + Stage 7 PASS 后自动晋升闭环”，同时保持零第三方 npm 依赖、纯 Node.js >=20 ESM 与 100% 向后兼容。

本轮目标包括：

1. 建立项目级 `.live-tests/` 资产目录规范与幂等初始化入口 `--init-live`，区分可提交资产与本机私有目录。
2. 支持外部资源根、四级本地输入继承链及 Pre-Implement 门控，兼容 Orca 多 Worktree 场景。
3. 建立 L0 Smoke / L1 Core / L2 Branch / L3 Regression 分层套件、Scope 自动选集与账号 `DataMode` 安全红线。
4. 在 Stage 7 验证通过后执行确定性自动晋升，并确保既有项目默认行为和原有测试全部保持兼容。

## 2. 关键设计决策

- **项目级资产边界**：`.live-tests/` 中 `config.json`、`accounts.json`、`fixtures/manifest.json`、套件文件等可纳入 Git；`.live-tests/local/`、`*.local.env`、`*.local.json` 永不入库、不归档、不进入检查点。`liveTestsDir` 仅允许仓库内相对路径，拒绝绝对路径、盘符、`..`、NUL 与 `.ai` 等保留路径；`--init-live` 幂等初始化脚手架，已有文件不覆盖。
- **四级本地输入与外部资源根**：本地账号环境变量按 OS env > `.ai/live-inputs.local.env` > 当前 Worktree `local/profiles.local.env` > 主仓库 `local/profiles.local.env` 合并；外部资源根按 CLI/OS env > `.ai/flow.json` 或 `.ai/live-inputs.local.env` > 当前 Worktree `local/paths.local.json` > 主仓库同名文件解析。外部根默认 `readonly: true`，只有 manifest 显式配置 `readonly: false` 才允许大素材分流写入；解析时校验路径不逃逸、目录存在与可选 `sha256`。CLI 资源根名称通过 `liveAssetRootsCli` 显式跟踪，保证复用配置与 `--resume` 时 CLI 优先级稳定。
- **分层套件与安全红线**：使用零依赖轻量 Frontmatter 与 glob 匹配实现套件解析和按 `Scope & Files` 自动选集，支持 `Selected Suites`、`Suite Exemptions`，并兼容旧 `Base Suite`。用例新增 `Account:`、`Fixtures:`、`DataMode:`、`Promote:`、`Tier:` 与 `Teardown:` 元数据；`readonly` 账号用于 `isolated-write`/`destructive` 用例时在 Pre-flight 与 Pre-Implement Gate 确定性阻塞，`isolated-write` 缺少非空 `Teardown:` 时给出警告。
- **Stage 7 自动晋升与五道门禁**：在 Stage 7 PASS（以及启用时的 post-live audit / final verify 闭环通过）后执行 `promoteLiveAssets`，仅追加通过且带 `Promote:` 的用例与候选样本，严格执行 reference 只读保护、全库 ID 去重与幂等指纹、明文凭据拦截、体积/扩展名分流、SHA-256 去重引用改写。`Promote: core` 追加需人工复核并高亮提示；晋升结果不自动 commit，保留工作区供 `git diff` 审查。
- **Git、归档与运行时护栏**：`git-guard` 保护 `.live-tests/local/` 不被检查点、回滚、清理污染；回滚时改为将排除目录临时移出后合并恢复，避免把大素材读入内存，并保留受 Git 跟踪的 `.live-tests/local/.gitkeep`。`archive` 清理任务热态 `.ai/live-fixtures-staging/`，但绝不清理本地私有目录或敏感本地文件。外部资源路径环境变量仅注入 Stage 7 子进程，并与敏感值使用同一脱敏边界。
- **计划收敛记录**：`.ai/plan.md` 中 `## Replan Log` 为空，本轮 Replan 触发 0/1，未发生计划改道；refine 阶段的非阻塞自动默认决策已全部纳入 Locked Plan，未留下开放问题。

## 3. 代码改动清单

最终工作区共改动 13 个文件，合计 `+6616 / -303` 行：

- `src/live-assets.mjs`（新增，+3093）：实现 `.live-tests/` 校验与脚手架、Frontmatter/glob 解析、四级输入与外部根解析、选集与账号红线校验、`promoteLiveAssets` 及五道自动晋升门禁。
- `src/pipeline.mjs`（+612 / -57）：接入 Pre-Implement Input Gate、Stage 7 路径环境注入与脱敏、自动晋升步骤、受保护快照与报告阶段资产保护。
- `src/live-verify.mjs`（+408 / -184）：扩展用例元数据解析、`Selected Suites`/`Suite Exemptions`、套装加载与预检、外部资源与 fixture 校验、账号 `DataMode` 校验及 Stage 7 环境探测。
- `src/git-guard.mjs`（+184 / -18）：增加自定义排除项支持；重构 `rollbackWorkingTreeTo`，以目录迁移/合并方式保护排除目录并修复受跟踪 `.gitkeep` 被删除问题。
- `bin/super-orch.mjs`（+99 / -7）：新增 `--init-live`、`--live-tests-dir`、`--live-promote`/`--no-live-promote`、`--live-asset-root`、`--live-fixture-max-bytes`，更新帮助与 `--status` 输出。
- `src/config.mjs`（+85 / -1）：新增并校验 `liveTestsDir`、`liveAutoPromote`、`liveAssetRoots`、`liveAssetRootsCli`、`liveFixtureMaxBytes`，纳入配置快照与 `--resume` 合并。
- `src/prompts.mjs`（+69 / -15）：更新计划/用例模板、refine、self-review、Audit、Stage 7 与报告提示词，补充资产库、分层执行顺序与“测试资产沉淀清单”要求。
- `src/stats.mjs`（+68）：补充自动晋升统计字段、汇总输出及历史统计中的晋升指标展示。
- `README.md`（+60 / -4）：记录 `.live-tests/` 目录结构、CLI、四级继承、分层选题与自动晋升流程。
- `src/state.mjs`（+22 / -14）：初始化 `livePromoteSummary`，扩展 Git exclude 写入 `<liveTestsDir>/local/`，兼容输入门控新字段。
- `src/archive.mjs`（+24 / -2）：清理热态 `.ai/live-fixtures-staging/`，排除 `.live-tests/local/` 及其他本地私有文件。
- `skill/super-orch/SKILL.md`（+8 / -1）：同步 Stage A `/super-orch` 交接说明。
- `test/super-orch.test.mjs`（+1884）：补充资产库、配置、CLI、四级继承、选集红线、晋升门禁、回滚保护及 pipeline mock 回归测试。

## 4. 验证与审计结论

- **独立用例文件与输入门控**：配置的独立用例文件路径为 `.ai/live-verify-cases.md`（本轮未生成，文件不存在；`liveCasesFileExplicit=false`）。Pre-Implement Input Gate 状态为 `skipped`（原因 `live_verify_disabled`），`inputGateNeedsHuman=null`、`inputGatePauseCount=0`。未读取或输出任何本地凭据与输入文件内容。
- **静态验证**：按计划执行 `node --check bin/super-orch.mjs src/config.mjs src/live-assets.mjs src/live-verify.mjs src/state.mjs src/git-guard.mjs src/archive.mjs src/prompts.mjs src/pipeline.mjs src/stats.mjs` 与 `npm test`，均通过；最终 `npm test` 为 **129/129 通过**。`final-stat.txt` 记录 4 处新增行卫生提示（3 处 `console.log`、1 处 `TODO/FIXME`），不构成阻塞项。
- **Self Review**：已执行并修改源码，修复 4 项阻塞问题与 7 项建议项，覆盖默认 manifest 根合并、可选外部根、未知 fixture 根处理、`fixtures/reference` 强制只读、无扩展名文本敏感扫描、扩展名点号规范化、`Base Suite` 选集识别、Stage 7 selected-suite 探测、自定义 `liveTestsDir` 的 Git 排除、历史晋升统计与 coverage 错误透出等；补充了回归测试，`selfReviewVerifySkipped=false`、`sourceGuardTriggered=0`、`protectedAiRestoredCount=0`。详见 `.ai/self-review.md`。
- **Audit 1**：结论 `RE_REVIEW`，阻塞 4 项、待办 8 项（B1–B4、R1–R4）。主要问题为跨层同名套件 basename 冲突（B1）、fixture `aliasMap` 覆盖既有 manifest 引用（B2）、`rollbackWorkingTreeTo` 大目录内存风险与删除受跟踪 `.gitkeep`（B3）、`suiteSelection.missing` 字段写错（B4），以及 CLI 资源根优先级/目录校验、晋升 `updatedFiles` 与脚手架时机、自定义目录 Git 排除/TTY 就绪检查、账号与平台边界校验（R1–R4）。`fix_1` 已全部修复并补充回归测试，详见 `.ai/fix-1-response.md` 与 `.ai/review-1.md`。
- **Audit 2（最终增量审核）**：结论 `APPROVE`，阻塞 0、待办 0；确认 B1–B4 与 R1–R4 全部修复且无新增问题，`npm test` 129/129 通过（含 7 个新增回归测试）。详见 `.ai/review-2.md`。
- **未解决警告**：`Review Unresolved Warning: none`，`Refine Unresolved Warning: none`。
- **Stage 7 Live Verification（已脱敏结论）**：`## Live Verification Plan` 为 `none`，`liveVerifyStatus=skipped`。受影响端与用例覆盖为 n/a；未使用驱动（`driversUsed` 为空）；尝试 0 次，通过/失败/待定用例均为 0，通过率 n/a；`live_fix` 轮次 0、`live_triage` 决策 0 次、`liveFixMadeChanges=false`、未触发 DeskDive 回退。post-live 增量审计与 `fix_post_live` 均未运行（不适用），`postLiveAudit=n/a`、`fixPostLive=false`。本轮未产生 `.ai/live-fix-response.md`、`.ai/review-post-live.md`、`.ai/fix-post-live-response.md` 或 `.ai/e2e-report.md`。

## 5. 已知限制与后续待办

- **未解决警告**：无（`Review Unresolved Warning: none`，`Refine Unresolved Warning: none`）。
- **真实环境验证本轮未执行**：由于 Live Verification Plan 为 `none` 且独立用例文件不存在，Stage 7 的真实资产库加载、外部资源根读取、分层套件执行、自动晋升及 post-live 流程仅通过单元测试与 pipeline mock 覆盖，尚未在真实项目环境中端到端验证。
- **已接受的设计边界**：项目 `config.json` 中 `fixtureMaxBytes` 作为项目级安全上限保留（CLI 降低阈值生效）；`fixtures/manifest.json` 解析失败仍由 preflight/gate 在晋升前阻塞；不内置云端对象存储/大文件下载器，仅校验本机外部目录与可选摘要；未启用 `.live-tests/` 的项目保持原有默认行为。
- **后续待办**：如后续任务需要真实环境资产沉淀，可先执行 `super-orch --init-live` 初始化 `.live-tests/`，由人工维护不入库的本地 profiles/paths 文件并填写独立用例文件，再执行完整 Stage 7；对 `Promote: core` 产生的核心用例追加项，应结合最终 `git diff` 单独复核。相关产物路径：`.ai/plan.md`、`.ai/summary.md`、`.ai/final-stat.txt`、`.ai/self-review.md`、`.ai/fix-1-response.md`、`.ai/review-1.md`、`.ai/review-2.md`。

---

## 附录：执行耗时与 Token 统计（分模型）

<!-- super-orch-stats-appendix -->

### 分步骤统计

| 步骤 | 模型 | 调用 | 耗时 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| refine_1_coder | deepseek-v4.1-flash | 1 | 3m05s | 167,711 | 1,583,360 | 4,633 | 34,240 |
| implement | deepseek-v4.1-flash | 1 | 43m37s | 382,976 | 57,266,688 | 135,707 | 122,875 |
| self_review | deepseek-v4.1-flash | 1 | 15m13s | 405,578 | 16,368,000 | 21,080 | 88,777 |
| audit_1 | gemini-4-neon-high | 1 | 6m26s | 224,548 | 2,271,305 | 31,599 | 25,310 |
| fix_1 | deepseek-v4.1-flash | 1 | 13m26s | 238,053 | 8,841,728 | 31,149 | 37,903 |
| audit_2 | gemini-4-neon-high | 1 | 5m31s | 109,408 | 1,001,391 | 10,497 | 7,262 |
| report | deepseek-v4.1-flash | 1 | 1m16s | 50,879 | 370,688 | 4,912 | 6,912 |
| (本地校验) | - | 3 | 10m22s | - | - | - | - |
| **合计** | - | 10 | 1h38m | 1,579,153 | 87,703,160 | 239,577 | 323,279 |

### 分模型统计

| 模型 | 调用 | 耗时 | 占比 | 输入(新) | 缓存命中 | 输出 | 思考 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| deepseek-v4.1-flash | 5 | 1h16m | 77% | 1,245,197 | 84,430,464 | 197,481 | 290,707 |
| gemini-4-neon-high | 2 | 11m56s | 12% | 333,956 | 3,272,696 | 42,096 | 32,572 |
| (本地校验) | 3 | 10m22s | 10% | - | - | - | - |
| **合计** | 10 | 1h38m | 100% | 1,579,153 | 87,703,160 | 239,577 | 323,279 |

- **端到端耗时（Wall Time）**：1h39m ｜ **模型+校验调用合计耗时**：1h38m ｜ **本地校验耗时**：10m22s
- **模型调用次数**：7 ｜ **本地校验次数**：3 ｜ **Token 合计（新输入）**：1,579,153 ｜ **缓存命中**：87,703,160 ｜ **输出**：239,577（含思考 323,279）
