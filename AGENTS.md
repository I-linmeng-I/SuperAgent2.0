# AGENTS.md

给在本仓库工作的 AI agent 的说明。随设计推进更新。

## 这是什么

SuperAgent 2.0：一套「自动化工厂 / 包工头体系」。用户以「项目 + 任务」为坐标向包工头下达意图，由包工头拆解、派活、收口，而不是直接指挥单个 agent。

**当前状态：通信层、执行层（Copilot 封装）、记忆层（`src/memory/` + `src/session/`）已落地并验证，审计与记忆提示词已完成实测校准。**

- `src/lark/` + `src/config/` + `src/domain/` 已实现并通过真实飞书联调（[docs/test/feishu-IO.md](docs/test/feishu-IO.md)）；含 `botAdded` 单群绑定（首次写 `project.json.larkChatId`，第二个群直接拒绝）。
- `src/harness/`（Copilot SDK 2.0.1 封装、失败分类、Rewind 封装）与 `src/agents/{capability,role-block}.ts` 已实现并通过单测（`tests/harness/` 11 个文件 / 134 用例（133 通过 + 1 跳过））；`harness/router.ts` 已建，`sessionKey → sessionId` / 双 client / rewind 透传由 `tests/flows/router.test.ts` 覆盖。
- `src/memory/`（L1/L2 SQLite 常驻记忆、Verdict 翻译、硬校验、渲染与维护管道）与 `src/session/transcript.ts`（`raw_turn.db`）已实现并通过单测与高对抗测试（`tests/memory/` 13 文件 / 108 用例，[docs/test/memory.md](docs/test/memory.md)）；已含项目定位固定键 `project-position`、`workflow` 整桶对账重建、schema v4（`bootstrap` 触发源）；生产流程接线已随 `flows/` 落地。
- `planner.md` 与 `memory.md` 提示词已落盘并通过真实 LLM 评测 36/36 PASS（[docs/test/audit-handoff.md](docs/test/audit-handoff.md)）；**2026-11-30 改了 `planner.md` §二.3 第 6 条（用户原话与工人产出并存、用户宣告完成即结单），那次评测早于改动、须重跑 → 现为 `未验证`**。
- 智能体业务壳（`router/planner/worker/memory-agent`）、四份角色提示词、编排（`src/flows/` 全套）、`src/git/`、`config/resolve.ts`、进程入口 `src/index.ts` 已落地并通过离线测试（`npx tsc --noEmit` → `EXIT=0`，`npx vitest run --exclude "tests/live/**"` → 113 文件 / 1091 用例（1090 通过 + 1 跳过）；`tests/live/lark-real.test.ts` 需真实飞书，离线环境必失败，默认排除）；含 §9.2 慢轮看门狗与自动续跑（`tests/flows/nudge.test.ts`，三触发维度）与 `/stop` 工人会话回退（`tests/flows/stop-rewind.test.ts`）、任务阶段状态机断言（`tests/flows/task-state.test.ts`）、`calibration` 自动 prune（`tests/flows/prune-trigger.test.ts`）、**门禁由工人 `gates.json` 提出 → 代码机械校验 → `checklist.md`**（`tests/flows/gates-file.test.ts`）、**产物回传通道**（工人写 `artifacts.json` → 代码校验 → 结单后发飞书，`src/flows/artifacts-file.ts` + `Notifier.sendArtifact`，见 `tests/flows/artifacts-file.test.ts`、`tests/flows/artifacts-delivery.test.ts`）、**逐文件简介通道**（工人写 `changes.json` 声明「每个文件改了什么」→ 代码校验（worktree 相对路径、≤160 字、≤20 条）→ **两张卡同源**：合并卡经 `MergeCardParams` 进 `renderMergeCardBody`（**不进 `MergeCardInput`** —— `lark/` 层不得认识业务概念），播报卡经 `fileSummaries` 进 `renderHandoffCard` 并**优先于**从工人正文正则抽的简介，`src/domain/changes.ts` + `src/flows/changes-file.ts`；**任务进度通道**（工人写 `status.json` 的 `done` = 本棒新做完、`todos` / `risks` = 当前剩余快照 → 代码把 `done` **跨轮累积**进**任务级** `progress.json`（在 worktree 之外，不进「本轮修改」）→ 超 20 条时用**裸 HTTP** 打项目默认角色 `models.router` 的 `/chat/completions` 压成 ≤5 条（提示词自写两句、不传 reasoning、格式错只重试一次，失败降级截断保留最近 5 条且**永不抛错**）→ 播报卡统一渲染 `## 任务进度`（`- [x]` 在前、`- [ ]` 在后，两节恒出），`src/domain/status.ts` + `src/domain/progress.ts` + `src/flows/status-file.ts` + `src/flows/progress-file.ts`，见 `tests/flows/status-file.test.ts`、`tests/flows/progress-file.test.ts`、`tests/flows/render-card.test.ts`、`tests/flows/handoff-notify.test.ts`；**只读轮（`audit_restate`）不接 progress**）、编排中间文件（`gates.json`/`artifacts.json`/`changes.json`/`status.json`）一律不进「本轮修改」，判定单一来源在 `src/domain/orchestration-files.ts`，见 `tests/flows/changes-file.test.ts`、`tests/flows/merge-card-body.test.ts`、`tests/flows/render-card.test.ts`、`tests/domain/orchestration-files.test.ts`）、**网页端口建单分配**（`src/flows/port-alloc.ts`，池 4400–4499，排除其他任务已登记与真在监听的端口，见 `tests/flows/port-alloc.test.ts`）、播报详细度 `full|compact`（`tests/flows/announce-detail.test.ts`）、**结单链路补齐**（审计包带上用户原话、`update_charter` 接线 `src/flows/charter-sync.ts`、非 PASS 出口也跑记忆维护、用户回话把 `phase` 拉回 `active`、**初始化任务与正式任务完全同构**（撤销 `closeBootstrapTask` 旁路：同样发合并卡、同样等用户点「批准合并」，卡片参数集合相同；验证节缺席只因初始化剧本无门禁，`tests/flows/task-closure.test.ts` 13 例 + `tests/flows/charter-sync.test.ts` 6 例）、**Web 面板观察面 + 设置页**（`/settings` 读写 `data/{memory,orchestration,lark,harness}.json`，字段描述与默认值单一来源在 `src/config/defaults.ts`，见 `tests/panel/settings.test.ts`、`tests/config/modules.test.ts`）、**MCP 按角色开关**（`src/harness/mcp.ts`：`router`/`planner`/`memory` 全禁、工人按**本项目** `project.json` 的 `workerMcpServers`（面板「编辑项目」里勾选，`tests/panel/projects.test.ts`）、全局统一禁用留在 `harness.json` 的 `disabledMcpServers`；面板打开设置页/项目弹层时向 harness 调 `rpc.mcp.discover` 拉清单，`tests/harness/mcp.test.ts`、`tests/panel/mcp-route.test.ts`，动机见 [docs/test/harness-byok.md](docs/test/harness-byok.md)）、**投递与判重的语义修正（2026-12-01）**：`dedup` 拆成 `isSeen`/`markSeen`（先判重、业务成功才记，见 `tests/lark/dedup-retry.test.ts` 5 例）、`outbox` 达 `maxAttempts` 后写 `<outbox>.dead.jsonl` 死信而不阻塞后继（`tests/lark/outbox-dead-letter.test.ts` 4 例）、`Notifier` 改成 at-least-once（`getEffect` 查账 → 发送 → `recordEffect`，`tests/flows/notify-delivery.test.ts` 10 例）、**合并幂等不靠退出码**（`up-to-date` 一等结果 + `MERGE_HEAD`/HEAD 比对，`tests/flows/merge-decision.test.ts` 15 例）、**R5 批准按钮只认建单时那个人**（`initiator_user_id` + `FLOW_OWNED_ACTIVE_TASK_FIELDS`）、**指令写回必须原样带回任务正文**（`currentTaskBody`，`tests/flows/command-body-preservation.test.ts` 4 例）、**指令落地失败也要通知到人**（`Notifier.sendFailure`，60 s 去重）、**工人 `sessionId` 由执行层自己生成并落回章程**（`writeBackWorkerSession`，`tests/flows/session-writeback.test.ts` 3 例）、**L2 游标只记「这一轮真的消化过」且只认本源桶**（被预算截掉的候选不写进游标，`MEM-POL-17`/`MEM-POL-18`）；**尚未跑过任何真实飞书 + 真实模型的端到端用例**，执行手册见 [docs/test/e2e-real.md](docs/test/e2e-real.md)。实现进度表见 [docs/framework.md](docs/framework.md) §0。动代码前先对齐 `docs/`。

**编排层开工前必读**：[docs/orchestration.md](docs/orchestration.md) §3.3「初始化任务」。新建项目后的第一个任务负责聊清「项目定位 + 工作流」（协作约定不单独成步，用户自己提到就顺带记下），它的产出完全由 `memory-agent` 常规归纳落地 —— **不要切断 `workflow` 的常规归纳**，否则初始化任务只剩一条 `assistant` 占位条目。

**技术选型（已定）：** TypeScript 实现；执行层 **v0 用 Copilot CLI**（BYOK 环境变量模式，无订阅、免登录，实测见 [docs/test/harness-byok.md](docs/test/harness-byok.md)），四个角色全部走它。DeepSeek Harness（DSH，经官方 SDK `@deepseek-ai/dsh-sdk-client`）保留为**后续第二条实现**，v0 不做。后续做一个 Web 面板来操控这套体系。

## 两个上游仓库

| 仓库                                      | 在本项目里扮演什么   |
| ----------------------------------------- | -------------------- |
| `zarazhangrui/lark-coding-agent-bridge` | 与飞书的通信层       |
| `HKUDS/DeepTutor`                       | 记忆系统的结构与写法 |

## 先读哪里

- 体系分层与飞书消息模型 → [docs/architecture.md](docs/architecture.md)
- 代码分层、目录、端口、执行层约束 → [docs/framework.md](docs/framework.md)
- 设计期的协作习惯与用户画像 → [docs/collaboration.md](docs/collaboration.md)
- 记忆系统 → [docs/memory.md](docs/memory.md)
- 研究参考与论文索引 → [docs/references.md](docs/references.md)

不要把这些文档的内容复制到别处，需要引用就链接。

## 三条最容易搞错的地方

1. **三层，不是四层。** 项目包工头 → 任务包工头 → 工人。
2. **用户只 @ 项目 bot。** 工人的产出由 bot 代为发出，形态是 `[agent 名] 我完成了，交给 agent 名2。` 工人对用户不直接可见。
3. **任务会话与工人会话必须分离。** 理由不是成本，是判断独立性：两者要在不同上下文、不同思考链下判断。合并等于让工人自己审自己。

## 会话模型

| 项            | 结论                                                                                                                                                                                                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话边界      | 一个任务 = 一个 harness session。v0 用 Copilot `--session-id` 贯穿任务生命周期，续接复用同一 id                                                                                                                                                                                                                                             |
| 任务会话定位  | **接线员 + 审计员**。零语义修改：用户的回复逐字经代码落盘后完整投递，工人需人工介入时原文直发飞书                                                                                                                                                                                                                                       |
| system prompt | 由 Copilot 自身决定，一个任务内不变；角色切换只靠当轮 prompt 末尾的角色块                                                                                                                                                                                                                                                                     |
| 工具面        | 由 `--available-tools` / `--excluded-tools` / MCP 开关固定，一次定死的最小必要并集                                                                                                                                                                                                                                                        |
| 角色切换      | 角色块放当轮 prompt **末尾**；不换 agent、不换工具面                                                                                                                                                                                                                                                                                    |
| 角色块内容    | 从目标 agent 的 `.md` 剥离 frontmatter 与名字行，正文原文保留，前置祈使语气标记；不做语义改写                                                                                                                                                                                                                                                |
| 角色块生产    | **零 LLM，编排层每次 handoff 现算**（`buildRoleBlock`）；不缓存、不落盘、不经任务会话                                                                                                                                                                                                                                                          |
| 偏离处置      | 三情况分流：**情况 1**（用户觉得不对，任务会话未交接）→ 对现有任务会话调 `SessionHandle.rewind`（底层 `session.rpc.history.rewind`）退到偏离点，**不新建 sessionId**；**情况 2 / 3**（工人偏离，任务会话判定出 / 未判定出）→ **新建 sessionId**。判定依据见 [docs/architecture.md](docs/architecture.md) §6.3.1 |

## 执行层约束

**实测（Copilot CLI 1.0.112 + BYOK `deepseek-flash`，历史约 2.1 万 token）：** 下表数字来自 Copilot CLI 本身，v0 走的就是这条路径，换到 DSH 后需重新验证。

| 改动                     | cache 命中   |
| ------------------------ | ------------ |
| system 不变              | 99.6%        |
| system 只改 1 个字符     | **0%** |
| 角色卡加在 system 最前面 | **0%** |
| 角色卡放在当轮 user 末尾 | 99.5%        |

- **换 agent 定义不丢信息**：换掉整个 system 角色后，仍能准确答出历史正文里的内容。
- **resume 是完整历史重发**，不是只发增量（请求体字节逐轮增长）。
- **工具集规模是缓存分水岭**：96 工具 / 32,741 tok → 命中 95%+；167 工具 / 48,611 tok → 命中 0。阈值落在两者之间，**未确认**。
- **`--agent` 不可用于角色轮转**：它同时改 system prompt 与工具集，两项都会把缓存打到 0。DSH 里的等价物是 profile / preset，同样不可用于轮转。
- **按轮回退底层只在 SDK 的 `session.rpc.history`，执行层已封装**：CLI 命令行面与 `CopilotSession` 公开方法均无 `rewind`；`rewind` / `truncate` / `previewRewind` / `listRewindPoints` 都在 `session.rpc.history.*`，现已包进 `SessionHandle`（同名 4 方法，`src/harness/copilot/session.ts`），上层不再直接调 SDK。文件回滚需建会话时 `trackFileChanges: true`（`SessionSpec`）。实测 7/7 PASS（`tests/live/rewind-probe.ts`，含 1 条走执行层）。离线封装单测见 `tests/harness/rewind.test.ts`。文档见 [docs/harness-capabilities.md](docs/harness-capabilities.md) §3.4。
- **能力面不靠 `COPILOT_HOME` 隔离**：单一全局 home；包工头 `mode: "empty"` + `enableConfigDiscovery: true` + `addBuiltIn(按需) + addMcp('*')`（内建按需、MCP 全开），工人 `mode: "coding-agent"` 不传 `tools`（默认全开）。实测 10/10 见 [docs/harness-capabilities.md](docs/harness-capabilities.md) §3.5。

## Output Style

**默认生效，无需触发。** 对用户的每条回复按 `.agents/skills/ste-zh/SKILL.md` 的规则写：

- 关键信息先行，一句一事，短句
- 状态词固定：已完成 / 部分完成 / 未开始 / 进行中 / 已验证 / 未验证 / 失败 / 跳过 / 阻塞 / 未确认
- 如实写验证状态；未执行的检查写「未验证」
- 不叙述过程，证据写 `路径:行号` 或完整命令
- 待决定事项列编号选项，推荐项第一

只管**对话回复**。代码、注释、commit message、写入项目的文件不受约束。

用户说「停止 ste」或「stop ste」后才恢复默认写法。

## 约定

- 中文。
- 状态词只用：已完成 / 部分完成 / 未开始 / 进行中 / 已验证 / 未验证 / 失败 / 跳过 / 阻塞 / 未确认。
- 未确认的设计不要写成定论，标 `未确认` 或 `待定`。
- 方案先确认，再动手改文件。
