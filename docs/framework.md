 

# 代码框架与目录设计

状态：**各层均已落地**；离线套件 178 文件 / 1797 用例通过 + 1 跳过（2026-12-22 实测）。逐层数字见 §0。

本文件描述 SuperAgent 2.0 的代码分层、目录结构、每个文件的职责与边界。实现前以本文件与 [architecture.md](architecture.md)、[memory.md](memory.md) 为准；三者冲突时先改文档。

## 0. 实现进度

| 层 | 状态 | 证据 |
| --- | --- | --- |
| `src/lark/` 通信层 | 已完成、已验证 | `tests/lark/` 28 文件 / 157 用例；真实飞书 LIVE-AUTO-01..08 全绿，见 [test/feishu-IO.md](test/feishu-IO.md) |
| `src/config/` 配置解析 | 已完成、已验证 | `tests/config/` 6 文件 / 65 用例；根目录启动脚本 `tests/config/startup-launchers.test.ts` 7 用例（依赖补装标记 + Git/Node/依赖镜像测速择优与直装） |
| `src/domain/` 纯类型 | 已完成、已验证 | `tests/domain/` 4 文件 / 58 用例。任务状态机在编排层 `src/flows/task-state.ts`，不在 `domain/` |
| `src/agents/` 四个智能体 | 已完成、已验证 | `tests/agents/` 3 文件 / 16 用例；四份提示词 `router.md` / `planner.md` / `worker.md` / `memory.md` 均已落盘；真实模型题库与当前通过数见 [README](../README.md) 成绩单；逐条见 [test/audit-handoff.md](test/audit-handoff.md) |
| `src/harness/` 执行层 | 已完成、已验证 | `tests/harness/` 26 文件 / 256 用例（255 通过 + 1 跳过），含 `harness/router.ts`；四个适配器 `copilot/` `codex/` `zcode/` `antigravity/`；能力面见 [harness-capabilities.md](harness-capabilities.md)，Antigravity 实测见 [test/harness-antigravity.md](test/harness-antigravity.md)，失败分类见 [test/harness-boundaries.md](test/harness-boundaries.md) §6.4。`dsh/` 未建（v3） |
| `src/memory/`、`src/session/` 记忆与原版会话 | 已完成、已验证（`flows/memory-port.ts` 已接入） | `npx vitest run tests/memory` 6 文件 / 40 用例全绿，见 [test/memory.md](test/memory.md) |
| `src/flows/` 编排层 | 已完成、已验证 | `tests/flows/` 68 文件 / 778 用例；合并保留工作区 / 删除链路见 [test/retain-worktree.md](test/retain-worktree.md) |
| `src/git/` | 已完成、已验证 | `tests/git/` 10 文件 / 93 用例 |
| `src/panel/` Web 面板 | 已完成、已验证 | `tests/panel/` 21 文件 / 266 用例 |
| `src/update/` 一键更新 | 已完成；离线已验证，真实 Release 端到端与换机重启**未验证** | `tests/update/` 4 文件 / 35 用例 + 面板路由 4 条；见 [test/update.md](test/update.md) |
| `src/cli/` 命令行入口 | 已完成、已验证 | `tests/cli/` 1 文件 / 4 用例 |
| `src/log/` 日志 | 已完成、已验证 | `tests/log/` 1 文件 / 5 用例 |

**合计（2026-12-22 实跑 `npx vitest run --exclude 'tests/live/**'`）：178 文件 / 1798 用例，1797 通过 + 1 条要开真机开关才跑的 `SES-07`。** 改动测试后必须回来改这一行和 [README](../README.md) 成绩单。

## 1. 总原则

- **决策与投递分离。** 四个智能体（`agents/`）只产决策与产出；发消息走 `lark/`，动仓库走 `git/`。
- **执行层只有一层壳。** 智能体本体是 **Copilot CLI** 子进程（v0），本项目不自研 agent 循环，也不实现任何工具。DSH 作为后续第二条实现，经 `harness/router` 接入。
- **IO 集中在四个包。** 飞书 `lark/`、执行层 `harness/`、git `git/`、记忆 `memory/`。
- **编排只有一层。** `flows/` 是唯一把决策与副作用串起来的地方。
- **domain 零依赖。** 纯类型与词汇，任何包都可以引用它，它不引用任何包。

这样每个文件都能单测；换掉飞书、换掉 CLI、换掉模型，都不影响其他层。

## 2. 目录结构

> 下面是 2026-12-13 的真实清单（`ls` 得来，不是设想）。唯一还没建的目录是 `harness/dsh/`（v3 才做）；运行时产物（`attachments/`、`outbox.jsonl`、`_staging/`、`.worktrees/`）由代码实际生成。

### 2.1 仓库根

```
SuperAgent2.0/
├─ AGENTS.md                       给 AI 协作者的规矩与入口
├─ README.md
├─ LICENSE                         Apache-2.0
├─ package.json                    0.12.13
├─ start(windows用户点击这个运行).bat / start(MacOS用户点击这个运行).command / start.sh    三平台启动脚本（装依赖 + 起进程）
├─ .mcp.json                       本仓库自带的 MCP 配置（自迭代时用得上）
├─ docs/                           文档，见 §2.2
├─ src/                            全部实现，见 §2.3
├─ tests/                          离线用例 + 真实模型评测，见 §2.4
├─ data/                           运行时数据，不提交，见 §2.5
└─ .worktrees/<projectId>/<taskId>/    任务代码副本（git worktree），结单保留、删除任务时清理
```

### 2.2 docs/

| 文件 | 内容 |
| :--- | :--- |
| `architecture.md` | 体系分层与飞书消息模型 |
| `framework.md` | 本文件：分层、目录、端口、执行层约束 |
| `orchestration.md` | 编排层：一个任务从建单到合并怎么走完 |
| `memory.md` | 记忆系统 v2（现行规范） |
| `onboarding.md` | 新手引导：首装向导与权限自检 |
| `collaboration.md` | 协作习惯与用户画像 |
| `references.md` | 研究参考与论文索引 |
| `harness-capabilities.md` | 四种 AI 工具的能力面与按轮回退 |
| `harness-adapter-pitfalls.md` | 适配四种 AI 工具踩过的坑 |
| `test/` | 各模块测试清单与实测证据（16 个文件） |
| `private/` | 不外发的工作笔记 |
| `assets/` | 文档配图 |

### 2.3 src/：13 个分层 + 进程入口

| 目录 | 文件数 | 干什么 | 主要文件 |
| :--- | :-: | :--- | :--- |
| `src/index.ts` | 1 | 进程入口：读两份配置 → 实例化各层 → 注入端口 → 订阅 Bot 事件 → 转 `flows/` | — |
| `cli/` | 1 | 打开系统默认浏览器（跨平台，失败不致命） | `browser.ts` |
| `log/` | 2 | 诊断日志落盘 `data/logs/app.log` | `sink.ts`、`index.ts` |
| `config/` | 7 | 两份配置的解析与校验、角色选型、数据目录初始化 | `global.ts`、`project.ts`、`resolve.ts`、`defaults.ts`、`modules.ts`、`scaffold.ts`、`task-verbose.ts` |
| `domain/` | 14 | 纯类型与词汇，零 IO、零依赖 | 见 §4.2 |
| `lark/` | 16 | 与飞书的通信层：收发、附件、路由、去重、权限、通道状态、各类卡片 | 见 §4.3 |
| `agents/` | 9 + 5 | 四个智能体 + 能力面 + 角色正文 + 决策类型 + 结构化输出 schema | 见 §4.4 |
| `harness/` | 6 + 29 | 四种 AI 工具的适配：`copilot/` `codex/` `zcode/` `antigravity/` 各一套，外加路由、失败分类、MCP 计算、JSON 兜底 | 见 §4.5 |
| `git/` | 3 | 任务分支、worktree、合并预演、工作区快照与回退、残留进程回收 | `index.ts`、`snapshot.ts`、`reap.ts` |
| `memory/` | 10 | 常驻记忆的读写、渲染、判决清洗、维护管道、单写者队列 | 见 §4.7 |
| `session/` | 2 | 原始会话与交接流水（永久留档）、会话 id 持久化 | `transcript.ts`、`session-registry.ts` |
| `flows/` | 43 | 编排层：把上面各层装成一条完整流水线 | 见下 |
| `panel/` | 13 | Web 面板：项目增删改、设置页、新手引导、任务一键开目录、本地预览、一键更新入口 | `server.ts`、`projects.ts`、`settings.ts`、`onboard.ts`、`guide.ts`、`snapshot.ts` … |
| `update/` | 5 | 一键更新：GitHub Release 检测（Gitee 回退）、源码归档下载、独立更新进程覆盖与回滚 | `source.ts`、`index.ts`、`apply.mjs`、`paths.ts`、`types.ts`；见 [update.md](update.md) |

`flows/` 按流水线的阶段分组（43 个文件）：

| 阶段 | 文件 |
| :--- | :--- |
| 入口与调度 | `inbound.ts` 入口全链路 · `commands.ts` 斜杠指令 · `director.ts` 任务级串行 · `effect-key.ts` 副作用幂等键 · `pending-create.ts` 被权限闸门挡下的建单意图暂存 |
| 建单与章程 | `bootstrap.ts` 初始化任务 · `lifecycle.ts` 建单／结单／打回／重开 · `task-state.ts` 阶段状态机 · `charter.ts` 章程写入与事实校验 · `charter-sync.ts` 章程可维护字段提炼 · `spec.ts` 会话规格编译 · `role-scope.ts` 本轮角色边界 · `workflow-resolve.ts` workflow 可用性判定与降级 · `project-position.ts` 重置初始化状态 |
| 一轮之内 | `worker-report.ts` 工人的一轮与整条回路 · `handoff.ts` 交接包拼装 · `worktree-notice.ts` 「本次任务目录」提示 · `thinking-stream.ts` 思考过程流式控制 · `status-file.ts` · `changes-file.ts` · `gates-file.ts` · `artifacts-file.ts` · `service-file.ts` · `conflict-resolution.ts` · `settle.ts` 结算 |
| 门禁与审计 | `gate.ts` 机械门禁执行与汇总 · `circuit.ts` 熔断计数与三情况分流 · `deviation.ts` 偏离处置 · `retry.ts` 可重试失败与失败卡片 · `merge-decision.ts` 合并决定的三个出口 |
| 记忆 | `memory-port.ts` 记忆端口的实现 · `maintenance.ts` 记忆维护的触发调度 |
| 投递 | `notify.ts` 用户可见文案与卡片的唯一出口 · `render-card.ts` 卡片排版（纯函数） |
| 进程与端口 | `port-alloc.ts` 任务本地端口分配与回收 · `exec.ts` 命令执行 · `service-action.ts` 「启动服务」卡片回调 · `service-run.ts` 起进程／探端口／回收旧进程 |
| 进度与提交 | `progress-file.ts` 跨轮累计进度 · `commit-message.ts` 提交信息 |
| 清扫与装配 | `worktree-sweep.ts` 清扫过期死 worktree · `ports.ts` 编排层端口 · `index.ts` 编排层装配 |

### 2.4 tests/

| 目录 | 文件数 | 干什么 |
| :--- | :-: | :--- |
| `tests/flows/` | 69 | 编排层：建单、门禁、交接、结算、偏离、合并……最大的一块 |
| `tests/live/` | 46 | 真实模型评测与探针（要花钱、要 key，不进 `npm test`）＋ `logs/` 实测日志 |
| `tests/lark/` | 28 | 通信层：路由、附件、去重、outbox、卡片 |
| `tests/harness/` | 26 | 执行层四种适配的封装、失败分类、按轮回退（真实 CLI 的 live 用例在 `tests/live/`） |
| `tests/panel/` | 21 | 面板快照、引导、设置页、更新路由 |
| `tests/git/` | 9 | worktree、合并预演、快照回退 |
| `tests/update/` | 3 | GitHub/Gitee Release 解析、源回退、归档解压剥根、下载暂停、更新器覆盖与回滚 |
| `tests/config/` | 6 | 配置解析与校验 |
| `tests/memory/` | 5 | 记忆读写、判决、维护管道 |
| `tests/domain/` | 4 | 纯类型与机械上限 |
| `tests/agents/` | 3 | 决策表驱动的路由与规划用例 |
| `tests/cli/`、`tests/log/` | 各 1 | 浏览器打开、日志落盘 |

### 2.5 data/

```
data/
├─ config.json                     全局设置（默认项目、Web 端口、providers）
├─ memory.db                       L2 全局记忆真源（SQLite，2 桶：user-preferences / auditor-identity）
├─ dedup.jsonl                     入站事件去重（飞书至少投一次，重启后不重复建单）
├─ backups/  logs/
└─ projects/<projectId>/
   ├─ project.json                 项目配置（仓库路径、飞书凭据、四角色选型……）
   ├─ sessions.db                  会话 id 持久化（重启／升级后接着跑）
   ├─ memory.db                    L1 项目记忆真源（SQLite，3 桶：active-tasks / workflow / project-memory）
   ├─ memory/active-tasks.md       L1 过渡期 markdown（通信层写，话题绑定用）
   ├─ pending-create.json          被权限闸门挡下的建单意图
   ├─ outbox.jsonl                 出站队列（断连持久化，按需创建；死信另落 outbox.dead.jsonl）
   ├─ _staging/attachments/<hash>/ 还没分配任务号的附件暂存
   └─ <taskId>/
      ├─ raw_turn.db               原始会话与交接流水（追加写、永久留档）
      ├─ progress.json             跨轮累计进度（在 worktree 之外）
      ├─ sent-messages.jsonl       本任务已发消息台账
      └─ attachments/              入站附件：<hash>/ + manifest.json，清单落 attachments-index.jsonl
```

任务 worktree 在仓库根的 `.worktrees/<projectId>/<taskId>/`，不落在 `data/` 里，也不碰原仓库。工人每轮在里面写 `status.json` / `changes.json` / `gates.json` / `artifacts.json`（`gates.json` 即门禁唯一真源，不再落 `checklist.md`）。


## 3. 依赖规则（硬约束）

| 层          | 可 import                     | 禁止 import                 |
| ----------- | ----------------------------- | --------------------------- |
| `domain/` | 无                            | 任何东西                    |
| `config/` | domain                        | 其余全部                    |
| `harness/` | domain                        | agents、flows               |
| `lark/`   | domain、`harness/failures.ts` 的纯类型与常量 | agents、git、harness 的具体实现（`harness/copilot/` 等） |
| `git/`    | domain                        | lark、agents                |
| `memory/` | domain、session 的读接口      | lark、agents                |
| `agents/` | domain、config、memory 读接口 | lark、git 与 harness 的具体实现 |
| `flows/`  | 全部                          | —                          |

单向：`flows → {agents, lark, harness, git, memory} → domain ← config`。`session/` 只被上层读，自身只依赖 domain。

智能体看不到 `lark/` 与 `git/`，决策与投递、产出与合并在类型层面就被隔开。

**错误基类的分层（2026-11-25 定）：** `HarnessError` 与 `HarnessErrorCode` 属于跨层通用形状，放在 `domain/errors.ts`，agents / memory / harness / lark 都可以引用；`src/harness/types.ts` 仅重导出以兼容旧路径。**报错文本由抛出方各自维护**，不集中；各 harness 的失败分类与文案仍留在自己的 `failures.ts`（见下）。

`lark/` 触达 `harness/` 只允许一种形态：**失败文案**。`src/lark/failure-card.ts` 消费 `src/harness/failures.ts` 的 `FailureKind`（类型）与 `FAILURE_KIND_LABELS`（常量）来渲染失败卡片。

理由：各 harness 的错误码与文案本就不一致（v0 的 Copilot、后续的 DSH 各有各的分类），文案必须由各自的 harness 自己拥有，下沉到 `domain/` 会强行统一它们。`failures.ts` 是 harness 层的失败词汇表，纯类型 + 纯常量、零 IO、不 import 任何 SDK；lark 只读取它拼文案，不 import 任何 harness 实现（`harness/copilot/`）。

## 4. 每个文件的实现内容与边界

### 4.1 入口与配置

| 文件                  | 实现内容                                                                                               | 边界（不做）             |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------ |
| `index.ts`          | 读两份配置 → 实例化 lark / harness / git / memory / session → 注入端口 → 订阅 bot 事件 → 转 `flows/` | 不写业务判断、不认识任务 |
| `config/global.ts`  | 解析 `data/config.json`：强校验 `defaultProjectId`（必须指向合法项目），确定 `web.port`（缺省 4321）；`providers` 原样透传不校验 | 不碰项目配置             |
| `config/project.ts` | 解析 `data/projects/<id>/project.json`：强校验 `id` / `name` / `repoPath` / `appId` / `appSecret` / `baseBranch` 与四角色；`githubToken` 可缺省 | 不碰全局配置             |
| `config/resolve.ts` | 角色名 → `{provider, model, reasoningEffort, maxTokens}`；provider 不存在时报错退出                 | 不调 DSH、不调飞书       |

### 4.2 domain（纯类型）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `errors.ts` | `HarnessError`（`code` + `message` + `cause`）与 `HarnessErrorCode`；**只统一形状，不含任何文案** | 不 import 任何东西；不管分类、不管重试 |
| `message.ts` | `InboundMessage{projectId,topicId?,text,userId,at,attachments,quoted}`；`WorkerReport{agent,nextAgent,summary}`；附件清单与 `OutboundMessage` 类型 | 不负责解析原始事件（那是 `lark/inbound.ts`） |
| `channel-status.ts` | `BotConnectionStatus`、`BotWsState`、`ChannelHealth`、`ProjectChannelStatus`、`ChannelStateSnapshot`、`ChannelStatusEvent`、`PermissionCheckResult` | 零 IO；只描述形状 |
| `artifacts.ts` | `artifacts.json` 的纯类型与机械上限：≤8 条、单文件 ≤30 MB | 零 IO；不判断产物有没有用 |
| `changes.ts` | `changes.json` 的纯类型与机械上限：≤25 条、单条简介 ≤160 字、问题条目 ≤12 | 零 IO |
| `gates.ts` | `gates.json` 的纯类型与机械上限：≤8 条、单条超时 1 s ~ 10 min | 零 IO；不执行命令（执行在 `flows/gate.ts`） |
| `status.ts` | `status.json` 的纯类型与机械上限：待办 ≤20、本轮完成 ≤20、风险 ≤8 | 零 IO |
| `progress.ts` | 任务级进度快照的纯类型与上限（累计 >20 条触发合并，合并后 ≤5 条），另含注入 prompt 的条数上限 | 零 IO |
| `progress-note.ts` | 长轮进度播报的文案渲染 | 纯函数，不落盘 |
| `service.ts` | `service.json` 的纯类型与机械上限 —— 「一键启动本地服务」卡片 | 零 IO |
| `conflict-resolution.ts` | `conflict-resolution.md` 的纯类型与机械上限 —— 冲突处置说明（见 [orchestration.md](orchestration.md) §7.1） | 零 IO |
| `orchestration-files.ts` | 编排层自己的中间文件清单：这些文件永远不混进「本轮修改」与提交 | 零 IO、零依赖业务概念 |
| `retry.ts` | `RetryAction`、`RetryPayload{action,taskId,projectId,retryKey}`、`parseRetryPayload`：失败卡片重试载荷与幂等门 | 纯逻辑；不 import 飞书 SDK、不做 IO |
| `ports.ts` | 通信层端口：`LarkPort`（= `ChannelStatusHubPort` + `PermissionInspectorPort`）、`TopicBindingPort`、`SessionDispatchPort`，以及合并卡／提问卡／话题打开的载荷类型 | 不写实现 |

**不在 `domain/` 的三类东西（早期设想的 `coordinates.ts` / `decision.ts` / `task-state.ts` 已分别搬家或取消）：**

- 决策联合类型 `ProjectDecision` / `TaskDecision` 在 `agents/decision.ts` —— 它带领域判断，不算纯词汇。
- 任务阶段状态机在 `flows/task-state.ts`：`active → reviewing → merged | rejected | rework`。
- 其余端口在各自的使用方：`AgentRuntimePort` 在 `agents/runtime.ts`；`CommandPort` / `GitPort` / `MemoryPort` / `TranscriptPort` 在 `flows/ports.ts`（见 §5）。

### 4.3 lark（通信层）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `index.ts` | `LarkCommLayer` 总装配：多项目 Bot 并发连接（两阶段：先全部 connect，再绑事件/权限/排空队列）、连接监督器（指数退避重连 + `reconnecting` 超时看门狗）、`getChannelStates` / `onChannelStateChange` / `reconnectProject`、`openTaskTopic`、`relayUserMessageToTask`、`sendToTask` | 不含业务判定，不认识任务语义 |
| `client.ts` | 包飞书 SDK：`connect` / `disconnect` / `sendMessage`（文本·Markdown·卡片+原地更新·文件·图片）/ `replyInThread`（文本或卡片，`card` 优先）/ `downloadResource` / `downloadDriveFile` / `fetchRawMessage` / `lookupMessageThreadId` / `fetchGrantedScopes`；`keepalive` 探活；每 Bot 独立缓存 | 不做消息格式编排、不做路由 |
| `inbound.ts` | 原始事件 → `InboundMessage`；过滤 bot / 应用 / `cli_` 发送者；去重；突发附件聚合；路由；卡片展开；剥离 `@_user_N` | 不判定新任务 / 旧任务 |
| `outbound.ts` | `send`、`sendToTask`（按 `(projectId,taskId)` 定位话题）、`sendWorkerReport`（`[agentX] 我完成了，交给 agentY。`）、`askUser`、`sendMergeCard`（批准 / 打回） | 不做聚合、不做限流；重试由 outbox 承担 |
| `routing.ts` | 三条确定性规则：① 已绑定话题 → 只归该绑定项目（带 taskId）；② 被本 Bot 自身 @（`mentionedBot` 或 mentions 命中自身 openId）→ 本项目，@ 他人一律返回 null；③ 无 @ 且未绑定 → 仅 `defaultProjectId` 接管 | 不读记忆、不建任务、无跨 Bot 猜测 |
| `attachments.ts` | 5 类来源统一下载到 `.tmp` 屏障目录，尺寸 + SHA-256 校验，`.zip` 安全解压（越界 `../` / 绝对路径 / 加密 / 损坏 → 回退原文件），写 `manifest.json`，原子 rename 到 `attachfile/<hash>/`；`_staging` → 任务目录原子迁入；`BurstAttachmentBuffer` 5 分钟窗口按 `chat::thread::sender` 聚合 | 不判断内容对错 |
| `outbox.ts` | 每项目 `data/projects/<id>/outbox.jsonl` 持久化 FIFO；断开暂停、连接成功自动排空；失败暂停并落盘 | 不做业务顺序决策 |
| `dedup.ts` | 消息与卡片回调 token 去重，TTL 可配 | 不记忆业务状态 |
| `permissions.ts` | 启动自检：10 项必检 + 2 项可选 scope；查询异常容错并落为 `error` | 不自动申请权限 |
| `status-hub.ts` | 通道状态快照读写；`status_changed` / `outbox_changed` / `permission_alert` 事件广播；重连与 WS 细节变化也广播，无重复广播 | 不渲染 UI |
| `failure-card.ts` | 执行层失败卡片渲染（`buildFailureCard`）与 `redactUrl` 凭据抹除；消费 `harness/failures.ts` 的 `FailureKind` 与 `FAILURE_KIND_LABELS` | 不发请求、不落盘；只读 harness 的纯类型与常量，不 import harness 实现 |
| `topic-binding-file.ts` | 绑定写入 L1 `memory/active-tasks.md`，启动时全量扫描重建 `topicId ↔ (projectId, taskId)` 双向索引 | 不改写记忆正文语义 |

展示句由 `planner` 的决策直接生成，不需要反向解析工人输出。

#### 附件来源（5 类，已实现并真实验证）

1. **突发聚合**：同一发送者在窗口内先发的独立附件消息。
2. **当前消息自身资源**：`file` / `image` / `video` / `media` / `audio` / `post` 富文本内嵌图。
3. **合并转发（`merge_forward`）**：`fetchRawMessage` 拉子消息。**子消息的 `file_key` 是转发时的新拷贝，必须用合并转发容器消息 ID 下载**，否则返回 `234003 File not in msg`。
4. **引用回复**：`replyToMessageId` 指向的父消息资源（单文件或合并转发）。
5. **云空间链接**：文本中的 `drive:file:download` token。

**消息链接不可用（已取证）：** `applink.feishu.cn/client/message/link/open?token=` 的 token 是不透明二进制，开放平台无解析接口；当 `message_id` 调用返回 `99992354`。用户要让 Bot 取旧文件，只能引用回复 / 合并转发 / 贴云空间链接。

#### 连接可用性与 Web 面板接口（已实现）

| 机制 | 实现 |
| --- | --- |
| SDK keepalive 探活 | `RealLarkBotClient` 构造时 `keepalive:{enabled,intervalMs:15000,onUnrecoverable}`，不可恢复时上报连接失败 |
| 指数退避重连 | 1s → 2s → 4s → … → 30s 上限（`reconnect.baseDelayMs` / `maxDelayMs`）；成功后计数归零并自动排空 outbox |
| 停滞看门狗 | 处于 `reconnecting` 超过 `staleTimeoutMs`（默认 60s）未恢复 → 主动断开重连 |
| 手动重连 | `reconnectProject(projectId)`，供面板按钮与运维脚本；重连成功后丢弃权限缓存重查一次（用户点重连多半是刚补完权限，不必重启进程）。面板上点「重连」会**先隐藏旧的缺失权限结果**并显示「重连中，正在重新检测权限…」，等这次复查回来再按新结果展示（20 秒没回来则恢复旧结果，避免一直卡住） |
| 状态拉取 | `getChannelStates(): ChannelStateSnapshot[]`，含 `status` / `wsState` / `health` / `reconnectAttempts` / `nextReconnectAt` / `lastInboundAt` / `pendingOutboxCount` / `lastError` / `permissions` |
| 状态推送 | `onChannelStateChange(listener)`，事件类型 `status_changed` / `outbox_changed` / `permission_alert`，可直接做 SSE / WebSocket 数据源 |

**飞书平台约束（实测）：** 同一 App 只能保有一条长连接，第二个进程会顶掉第一个。禁止同时运行两个同 App 的探针或 Bot 实例。

### 4.4 agents（四个智能体）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `router.ts` | 项目包工头：新开任务 vs 并入已有任务 → `ProjectDecision`。有 topicId 直接 attach，无 topicId 走 LLM 判定 | 不执行、不建实体、不发消息、不写记忆 |
| `planner.ts` | 任务包工头：任务 + 工人产出或用户消息 + L1 工作流 → `TaskDecision`。判定完成时产出 `proposeMerge` | 不亲自产出、不直接调执行层 |
| `worker.ts` | 工人：指令 + worktree 路径 → 在 worktree 内跑一轮，收成 `WorkerReport` | 不合并、不改记忆 |
| `memory-agent.ts` | 记忆归纳智能体：会话 → `MemoryOp[]`；L1 → L2 `MemoryOp[]` | **不写 Markdown、不直接写库** |
| `decision.ts` | `ProjectDecision` / `TaskDecision` 联合类型与合法性校验（见 [orchestration.md](orchestration.md) §6） | 纯类型与校验，零 IO |
| `capability.ts` | 角色能力面声明 → 工具集：`builtIn` / `custom` / `mcp` 三类，顺序固定；未声明时返回空集（fail closed） | 不自实现任何工具；不建会话、不发消息 |
| `runtime.ts` | `AgentRuntimePort`：agents 层对执行层的最小依赖 | 不碰具体执行层实现 |
| `schema.ts` | 手写结构化输出 schema（见 [orchestration.md](orchestration.md) §6.1） | 不调 LLM |
| `role-block.ts` | 角色 Markdown → 角色正文，两条出口：`buildRolePrompt` 剥 frontmatter + 名字行（装配层拿去当会话 system）；`buildRoleBlock` 再加标记与祈使前缀（当轮 user 末尾，现仅 `handoff.ts` 显式注入用，生产装配不传）。**不改写身份陈述正文**。零 LLM、纯确定变换 | 不碰 SDK；不决定注入位置（装配层定） |
| `prompts/.github/agents/*.md` | 四段角色正文，作为会话 system 注入（见 AGENTS.md「会话模型」） | 不放凭据、不放渠道信息 |

### 4.5 harness（执行层）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `factory.ts` | 客户端工厂：按 `HarnessKind`（`copilot` / `codex` / `zcode` / `antigravity`）构造对应客户端 | 不做角色路由 |
| `router.ts` | 角色 → 运行时实例的路由：按 `models.<role>.harness` + provider/model/cwd 复用或新建，维护 `sessionKey → sessionId` | 不做业务判断 |
| `types.ts` | `ProviderSpec` / `ModelSpec` / `InferenceSpec`；`SystemMessageSpec` / `PermissionMode`；`TurnOptions` / `TurnResult`；`HarnessEvent` 联合；`SessionSpec` / `SessionHandle`；`HarnessClientOptions` / `HarnessClient`；回退类型 `RewindMode` / `RewindOutcome` / `RewindPoint` / `RewindPoints` / `RewindPreview` / `RewindResult` / `TruncateResult`；错误基类从 `domain/errors.ts` 重导出 | 不做分类、不做重试 |
| `failures.ts` | `FailureKind` + 7 个具体错误类 + `FailureHint` + `toFailure`（第三参 `hint`，仅 4xx 参与重分类）+ `FAILURE_KIND_LABELS` | 不做重试 |
| `json-repair.ts` | 结构化 JSON 的三级兜底：确定性剥离（零 LLM）→ 一次裸 `chat/completions` 格式修复 → `tools` + `tool_choice` 硬约束重做。四套执行层与四个角色共用 | 不绕过 schema 校验 |
| `mcp.ts` | MCP server 清单与「本会话禁用哪些」的确定性计算 | 不改用户自己的 MCP 配置 |
| `copilot/`（6 文件） | 对外入口 `index.ts`、客户端生命周期 `client.ts`、会话与事件归一 + 按轮回退 `session.ts`、会话选项装配 `options.ts`、`COPILOT_HOME` 工具 `home.ts`、错误映射 `errors.ts` | v0 唯一接线的执行层 |
| `codex/`（7 文件） | 跨平台 CLI 定位 `locate.ts`、会话选项与隔离 `CODEX_HOME` `options.ts`、会话包装 + 事件归一 + 看门狗 `session.ts`、本地 rollout 轮次解析（支持按轮回退）`rollout.ts`、错误映射 `errors.ts` | — |
| `antigravity/`（8 文件） | 全角色走 ACP：`locate.ts`（`agy` 定位，`ANTIGRAVITY_CLI_PATH` / 默认目录 / PATH）、`options.ts`（模型/思考档、自定义 agent 定义、系统提示词 meta、工具名映射）、`transport.ts`（`agy acp` JSON-RPC 2.0 NDJSON）、`session.ts`（`SessionHandle` + 按轮 `session/fork` 回退 + `session/load` 重建回退点）、`client.ts`、`protocol.ts`、`errors.ts`。系统提示词走真 system 通道：默认 agent（全工具）用 `_meta.antigravity.systemPrompt.append`；自定义 agent（零工具的 router / planner / memory、复述短轮只读白名单）用 agent 正文（`excludeDefaultComponents` 映射 replace/append）。**不走 headless**：headless 无 fork / 截断接口，planner 失败重打无法摘除出错轮次 | — |
| `zcode/`（8 文件） | `app-server --stdio` 的 NDJSON JSON-RPC 传输 `transport.ts`、客户端（反向请求应答 + 账号 provider 注册）`client.ts`、方法名与协议类型 `protocol.ts`、会话包装 + 事件归一 + 看门狗 + fork 回退 `session.ts`、临时 Personal Provider 配置生成与账号 provider 解析 `options.ts`、`enc:v2` 凭证解密桥与 runtime headers `credentials.ts`、错误映射 `errors.ts` | — |
| `dsh/`（**未建**） | v3 才接，见 §7.4 | — |

四套执行层共用同一套接口与同一套 JSON 兜底。provider 走 provider 级配置、prompt 走 SDK 会话 API，**不通过环境变量注入**（Antigravity 只允许软件订阅、不接受 BYOK：面板 / 配置 / 运行时都强制落回「软件订阅」）。

### 4.6 git（工作区与合并）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `index.ts` | git 层的全部业务：任务分支命名 `task/<taskId>`、`addWorktree` / `removeWorktree`、`commitWorktree`、合并预演 `probeMerge`、把本地基线拉进 worktree `mergeBaseIntoWorktree`（远端未拉取提交只检测提示 `countRemoteUnpulled`）、审批后的 `commitMerge` / 驳回时 `abortMerge`、改动清单 `listChangedFiles` / `diffNumstat`、`createGitPort`（`GitPort` 的生产实现）、仓库体检 `checkRepoReady` / `inspectRepo`、**非 git 目录自动 `initRepo`** | 冲突解法不自己决定；合并一律本地，不走 PR |
| `snapshot.ts` | 工作区快照与回退：`createWorktreeSnapshot` / `restoreWorktreeSnapshot`，另有一轮一份的 `saveRoundSnapshot` / `readRoundSnapshot` / `clearRoundSnapshot` / `restoreLatestSnapshot` | 纯 git，执行层中立 |
| `reap.ts` | `reapProcessesUnder`：删 worktree 前按目录回收残留进程（Windows 文件占用兜底） | 只杀该目录下的进程 |

### 4.7 memory（记忆的写通道、存储与维护管道，已实现）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `index.ts` | 记忆层统一对外出口 | 纯重导出，零逻辑 |
| `types.ts` | `MemoryOp` / `MemoryOpBatch` / `SourceRef` / `FactVerdict` / `DedupDecision` / `BucketMission` / `Watermark` 与 `MemoryAgentPort` | 纯类型，零 IO |
| `schema.ts` | L1/L2 SQLite 初始化（`WAL` + `foreign_keys` + `busy_timeout=5000` + `memory_schema_meta` + 按库附加 `bucket CHECK` + `memory_watermarks`） | 只负责 DDL，不含业务逻辑 |
| `verdict.ts` | 剥离 `<think>` 与代码围栏、解析 `FactVerdict` / `DedupDecision`、`kind` Fail-Closed（仅 `'lasting'` 放行）、近似名校验、同批多证据保留、1-by-1 仲裁 Fail-Closed 默认 `keep` | 纯函数，不碰磁盘、不调 LLM |
| `apply.ts` | 全批原子硬校验（槽位唯一、按桶校验 `extra_json` 契约、原型污染防护、NFKC+零宽归一化全写操作防重、引用池白名单、时间戳防倒灌、`maintenance` 禁 `add`、`active-tasks` 三方分权与键序无关深比较）→ 确定性变更计划 | 纯函数，不碰磁盘、不调 LLM |
| `render.ts` | 确定性内存拼装（按 3 角色 × 5 桶注入矩阵过滤、输出各桶 `extra` 判据字段、`active-tasks` 按 UTC epoch 排序与消费者裁切、`checklistMarkdown` 数据边界隔离、`ref:` 取真实最新、容量水位提示） | 纯函数，不落盘 `.md`、不调 LLM |
| `store.ts` | 唯一碰 `memory.db` 的 IO 层：异常全收敛、初始化失败关句柄、`BEGIN IMMEDIATE` 内读快照、单事务写入条目+审计+游标、只读不建库、路径穿越拦截、L1 真实时间戳核验、L2 `active` 状态与来源桶校验、`listOpLogs` 分页 | 不判断语义对错、不调 LLM |
| `queue.ts` | 进程级单写者异步队列：同一时刻只有一个写者碰库，批不丢（见 [memory.md](memory.md) §8.1） | 不判断语义对错 |
| `read.ts` | 按 `SourceRef` 下钻 `raw_turn.db` / L1 条目返回原文与上下文窗口 | 只读不写、不返回摘要、不引入向量库 |
| `maintenance.ts` | 编排 `update`（分批 + 截断 + 损坏游标不归零）/ `dedup`（禁 `active-tasks` + `maxLlmCalls` 预算 + `extra` 合并 + 0-edits 早停）/ `rollup(L1→L2)`（仅读 L1 + 游标紧凑化）；同桶串行防重入且 `processing` 后新增量不丢 | 不碰飞书/git，LLM 通过注入端口调用 |

归纳推理由 `agents/memory-agent.ts` 承载，记忆层通过 `MemoryAgentPort` 注入调用；硬约束不变：模型只产出结构化判决 JSON，不产出 Markdown，不直接写库。测试清单与实测证据见 [test/memory.md](test/memory.md)。

### 4.8 session / flows

| 文件                               | 实现内容                                                                           | 边界                             |
| ---------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------- |
| `session/transcript.ts`          | `append(projectId, taskId, entry)`；`locate(ref)` 供 `read.ts` 用            | 只追加，不改写                   |
| `flows/commands.ts`              | 斜杠指令统一解析（`/cmd [args]`）与 `CommandRegistry` 注册表                       | 控制面短路，不进 LLM；不耦合飞书 |
| `flows/handle-inbound.ts`        | 归一化 → 指令拦截（命中则短路）→ `router` → attach / create → `planner` → 派给 `worker` 或 @用户 | 不含判定规则本身                 |
| `flows/handle-worker-report.ts`  | 工人产出 → `planner` 取下一棒 → 代发 → 记会话                                 | 不修改 L1（归 `memory-agent`） |
| `flows/handle-merge-decision.ts` | 卡片回调 → 批准 / 打回；删除走 `/delete` 指令同一条流水线 → 调 `git` → 结单保留 / 删除清理 worktree → 记会话 | 不自行改判用户选择               |

#### 指令控制设计（`flows/commands.ts`，具体清单待定）

- **零侵入通信层**：`lark/` 不感知业务指令，只剥离 `@_user_N` 占位符并将干净的 `InboundMessage`（含 `text`、`projectId`、`topicId`、`taskId`）通过 `start(handler)` 交出。未来 Web 面板也可共用同一套指令注册表。
- **控制面短路**：`flows/handle-inbound.ts` 入口先检测 `text` 是否以 `/` 开头；命中则直接查表执行，不进 `router` / `planner` / harness 排队（配合通信层关闭 `chatQueue`，保证 `/stop`、`/reset` 等急停类指令在会话繁忙时仍能立即响应）。
- **作用域隔离**：每个注册指令声明 `project`（话题内外均可用）或 `task`（必须在已绑定话题内、有 `taskId` 才可执行；话题外误发直接提示）。
- **候选分类（待定，实现编排层时按需注册）**：
  - 任务控制（`task`）：如 `/stop`、`/reset`、`/delete`、`/status`
  - 路由干预（`project` / `task`）：如 `/new`、`/attach <taskId>`、`/assign <agent>`
  - 运维诊断（`project`）：如 `/help`、`/perms`、`/outbox`
  - 飞书客户端斜杠指令菜单（`application:app_slash_command:write`）仅作前端补全，底层仍走同一套解析入口。

### 4.9 panel（Web 观察面 / 设置页 / 指令页）

三个入口共用一个内联页面（`assets.ts` 按 `location.pathname` 分支渲染）；**新手引导是叠在观察面上的一层浮层**（`guide.ts` → `/guide.css` + `/guide.js`，顶栏「🧭 引导」起（= 重新走一遍），URL 带 `?guide=1` 也起；**自动弹只在「这台机器还没有任何项目」时发生**）：

| 入口 | 接口 | 边界 |
| --- | --- | --- |
| `/` 观察面 | `GET /api/state`、`GET /api/events`（SSE）、`POST /api/channels/:id/reconnect`、`GET/POST/PUT/DELETE /api/projects*`、`GET/POST /api/pick-dir`、`GET /api/repo-info`、`POST /api/repo-init`、`POST /api/open-path`、`POST /api/restart`、`GET /api/update`、`POST /api/update/check|start|pause` | 写操作只有七类：手动重连（运维例外）、项目新建/编辑/删除（只写 `data/projects/*`）、系统目录对话框代选仓库路径（不读写配置）、仓库初始化（`git init` + 初始提交，仅本机回环、仅对非仓库/无提交目录生效）、在文件管理器打开任务 worktree（仅本机回环、仅绝对路径且存在的目录）、一键重启进程（重读 `data/*.json` 与角色提示词）、一键更新（下载整包 → 独立更新进程覆盖 → 真重启；保留 `data/`、`node_modules/`、`.git/`） |
| `/onboard` + 引导浮层 | `GET /api/onboard/state`、`POST /api/onboard/ack`、`POST /api/onboard/test-provider`、`GET /api/provider-models?provider=名字`、`GET /onboard/asset/<file>`；静态资源 `/guide.css`、`/guide.js` | 引导是**观察面上的一层浮层**（`src/panel/guide.ts`），**不是独立页面**：遮罩只压暗、目标控件处挖洞（不模糊、可点），手写抖动框 + 弯箭头指过去，配色沿用面板深色变量。`/onboard` 只把人**带回面板**（不带 `?guide=1`）；**要不要起引导由面板判断：只有「还没有任何项目」时才自动弹**（已有项目不弹，点顶栏「🧭 引导」重新走一遍，F70/F71/F72）。状态端点只读配置、**不把 `appSecret` 带出服务端**（只给 `hasSecret`）；`ack` 只写 `data/onboard.json`；截图只认白名单文件名且只本机回环。`provider-models` 向该服务商要一次 `/models`（**加模型时用来做带搜索的下拉，顺带验证连通性**；失败只回 `ok:false`，不抛错），设置页的「模型 ID」也用它。**安装不在引导里**，由启动脚本（`start(windows用户点击这个运行).bat` / `start.sh`）承担。见 [onboarding.md](onboarding.md) |
| `/settings` 设置页 | `GET /api/settings`、`PUT /api/settings` | 只读写 `data/*.json`，不下达业务动作 |
| `/help` 指令页 | 无（服务端渲染静态页） | 内容由 `flows/commands.ts` 的 `COMMANDS` 现算（`panel/help.ts`），与飞书 `/help` 同一来源 |

顶栏两个入口：`? 指令` → `/help`、`⚙ 设置` → `/settings`；各页把自己的入口换成「← 观察面」。顶栏还有个 `↻ 重启`（`POST /api/restart`，进程内 shutdown → start，重读 `data/*.json` 与角色提示词，**不重读已 import 的模块代码**）：**重启成功后页面自动刷新**（等到 `/api/state` 连续两次探通后 `location.reload()`），因为旧标签页跑的是旧 JS、界面上看不出差异，用户会以为按钮没生效；探不通时按钮还原并提示「重启超时」。用户从终端重启时没有这一步，页面顶栏仍会显示「面板已更新，当前页面仍是旧版」的兜底横幅。

顶栏还有 `↑ 更新并重启`（`docs/update.md`）：点一次开始下载（顶栏下方有进度条，按钮当场变「准备下载…」→「下载中（42%）」或「下载中（3.0 MB）」），再点暂停 / 继续；下载完自动安装并**真退出再拉起新进程**（进程内重启不会重新加载模块，所以更新走独立更新进程 `data/update/apply-<版本>.mjs`）。更新源写在 `src/update/source.ts` 的仓库坐标里（随 git 走，不落 `data/`、不进 `config`）；检查与安装前都先探测，**GitHub 优先、不通回退 Gitee**。更新包直接用 Release 自动生成的源码归档，不自己打包；最新 tag 与已安装 tag 字符串不同就是有更新（不做三段比较）。检测时机是「每次打开面板 + 每次开新任务 + 手动点」（自动检查有 60 秒地板），有新版会推一条飞书到默认项目群（同 tag 只推一次）。

**内建「软件订阅」让添加仓库不再依赖 BYOK 登记**：服务商列表恒带内建项「软件订阅」（使用 Copilot / ZCode / Codex 自己登录的订阅，不落 `config.json`），模型下拉在展开时现问对应 harness 的订阅清单（Copilot 恒含 `auto`；Codex 走 `codex debug models`）。因此 `providers` / `models[]` 为空也能创建项目；只有用户选择 BYOK 服务商时才要求该服务商与模型已登记（后端 `createProjectConfig` 返回 `invalid` 并说明原因）。

设置页布局：左列竖排分组（全局 / 服务商 / 记忆 / 编排熔断 / 飞书通信 / 执行层），右列行式条目（标签 · 控件 · 默认值与单位）。项目级设置不进设置页，留在观察面的项目卡片上。

「服务商」分组下是两段表格：

- **服务商**：名称 · 接口地址 · 协议类型 · API Key（一行四栏，名称可改）。首行「软件订阅」是内建项，接口地址与密钥由 harness 登录态决定，不可编辑、不可删除、不落盘。
- **模型**：模型 ID · 显示名称 · 供应商 · 上下文窗口（供应商下拉只列非订阅服务商；模型不能登记到「软件订阅」）。**唯一键是「供应商 + 模型 ID」**：同名模型可以在不同供应商各登记一行、各写自己的显示名（例如 teamrouter 与便宜中转商都叫 `deepseek-flash`，显示名分别写「DeepSeek（贵）/（便宜）」）。只有内建「软件订阅」时不能添加模型，页面会提示先添加一个非订阅服务商（如 teamrouter）。

`上下文窗口`（配置键 `contextLength`）= prompt + 输出的总容量上限，映射到 SDK 的 `inference.models[].maxContextWindowTokens` **与** `maxPromptTokens`（同值）。留空表示不声明、用服务商默认值。**单轮输出上限不在此设置**，全由服务商决定。

改名服务商时，保存会同步更新 `data/projects/*/project.json` 里 `models.<role>.provider` 的引用，避免启动时 provider 找不到。

项目的创建/编辑弹层里，每个 agent 的 provider 是可改下拉（默认「软件订阅」）；**harness 为 Antigravity 时 provider 锁定为「软件订阅」**（不允许自带运营商 / API key，模型来自 Antigravity 订阅内置模型与 Antigravity App 本机自定义模型插件代理，App 常驻监听 127.0.0.1:50999 时列表额外含 `custom-*` 自定义模型；后端创建/保存/切 harness 同样拒绝 BYOK）。项目**有轮次正在执行**时下拉锁定，后端也会拒绝真正发生变化的 provider 切换 —— 判据是「有没有轮次在跑」（`FlowTask.running`，来自 `RuntimeRouter.hasRunning`），停在 `waiting_user` / 空闲等用户回话的任务不算在跑、不拦人（2026-12-09 放宽：中转商挂掉时正是靠换供应商把任务救回来）。模型是真正的下拉选择：选订阅时按 `provider + harness` 现问 `/api/harness-models` 并直接列出订阅模型（Copilot 恒含 `auto`），选 BYOK 时按「当前供应商」从 `models[]` 登记表取候选，显示名取该供应商那一行的 `displayName`。

**harness 是项目级、四个角色统一（2026-12-12，2026-12-22 补编辑弹层入口）**：同一个项目的四个角色共用 `project.json` 顶层 `harness`，**不再允许分 agent 单独换**（`t23`）。换工具入口有三处：项目**新建**弹层、**编辑项目**弹层与**观察页「项目信息」**的「绑定 Harness」下拉（`POST /api/projects/<id>/harness` → `switchProjectHarnessConfig`）；三处都会把顶层 `harness` 与四个角色的 `models.<role>.harness` **一起改写**，不会出现半新半旧。新建/编辑弹层的「工具」下拉切换后会按所选工具重拉模型（切到 Antigravity 时 provider 锁定「软件订阅」并清掉不兼容的 BYOK 模型）；编辑弹层保存走 `PUT /api/projects/<id>`（`saveProjectEdit`，带 `harness` 时按项目级写回）。设置页「模型」表里新增一行的模型 ID 是**带搜索的输入框**：点开即 `GET /api/provider-models?provider=名字` 拉一次该服务商的模型清单填进 `datalist`（输入即筛，也可直接手输）—— 顺带验证服务商是否真连得上。

**运行期配置改动热生效（无需重启）**：保存项目且**供应商 / 模型 / 思考强度 / 工人 MCP 白名单**确有变化、又**没有轮次在跑**时，面板会重读该项目 `project.json` 并替换运行时内存配置、释放旧会话句柄（`onModelsChanged`；四者都只在建会话时取一次，不同步就真的不生效）；切换 harness 走同一条路（`onHarnessSwitched`）。名称、仓库路径、appId/密钥、baseBranch 等连接相关字段仍要重启进程生效 —— 项目编辑弹层保存后按「连接字段有没有真变」分别回执「已生效」/「需重启进程生效」，不再无差别提示重启。

写入规则：

1. **增量合并**：只把提交的键合并进原始 JSON，文件里其余字段（含手工加的注释性字段）原样保留。
2. **全有或全无**：任一文件校验失败则整体不写，避免半写状态。
3. **密钥打码**：`GET /api/settings` 返回首尾各 4 位的打码值；提交值等于打码串时视为未修改，不覆盖真实密钥。
4. **原子写**：`<file>.<rand>.tmp` + `rename`，不留残文件。
5. **`null` 删除键**：设置页的「恢复默认」与清空输入框都发 `null`，即从文件里删掉该键、回到代码默认。
6. **设置页写入热重载全局配置**：保存后 `panel/server.ts` 调 `onSettingsSaved`，入口重读 `data/config.json` 并替换内存 `config.global` —— 服务商与模型因此**保存即生效**（推理调用每次现读 `config.global`）；服务商改名会连带改写 `data/projects/*/project.json` 里的 `provider` 引用，这些文件也在 `written` 里，故同一个钩子按文件路径把对应项目的 `rt.project` 一并重载（**不**释放会话，设置页可能在轮次运行中保存）。`data/{orchestration,lark,harness}.json` 的模块参数在启动时已解构进 `flows` / `lark`，仍须重启进程，故页面按 payload 分别回执「服务商与模型已生效」/「运行参数需重启进程生效」。（项目弹层里的供应商/模型/思考强度/工人 MCP 是另一条路，见 §4.9：没有轮次在跑时保存即生效。）

默认值单一来源是 `config/defaults.ts`：`memory/types.ts`、`flows/circuit.ts`、`agents/worker.ts`、`lark/*` 等处的 `export const` 都从它派生，`tests/config/modules.test.ts` 断言两者一致。

## 5. 核心端口

**四个角色**：`router`（项目包工头）、`planner`（任务包工头）、`worker`（工人）、`memory`（记忆归纳）。端口只写契约，不写实现；测试全换 fake。

| 端口 | 唯一真源 | 干什么 |
| --- | --- | --- |
| `AgentRuntimePort` | `src/agents/runtime.ts` | 跑一轮：角色 + 会话键 + 工作目录 + prompt + 结构化 schema + 看门狗 → 结果。执行层的 router 结构上即满足它 |
| `AgentModelRef` | `src/agents/runtime.ts` | 角色选型：执行层种类（`copilot` / `zcode` / `codex` / `antigravity`）+ 供应商 + 模型 + 上下文长度 + 思考强度 |
| `GitPort` | `src/git/index.ts`（生产实现 `createGitPort`） | 建 / 删 worktree、合并预演（干净 / 已合过 / 冲突 / 基线有脏改动）、审批后提交、删除时中止、一轮一份快照与回退、改动清单 |
| `MemoryPort` | `src/flows/ports.ts` | 按角色渲染注入文本、统一写闸门 `commitBatch`、开单 / 结单、归纳与整桶整理（后台单写者队列） |
| `TranscriptPort` | `src/session/transcript.ts` | 任务原版会话与副作用流水：追加轮次、取最新一轮、幂等副作用登记、未完成任务清单 |
| `CommandPort` | `src/flows/ports.ts` | 跑命令：超时 + 白名单，只回尾部输出 |

`MemoryPort` / `CommandPort` 为什么不放 `domain/`：domain 层禁止依赖 `memory/` / `harness/`，而它们要引用那边的类型（见 §3）。端口在 `index.ts` 装配、注入 `flows/`。

### 5.1 通信层端口（已实现，`src/domain/ports.ts`）

```ts
interface ChannelStatusHubPort {
  getStatus(projectId: string): ProjectChannelStatus | undefined
  getAllStatuses(): ProjectChannelStatus[]
  onStatusChange(listener: (event: ChannelStatusEvent) => void): () => void
  updateStatus(projectId: string, patch: Partial<ProjectChannelStatus>): void
}

interface LarkPort extends ChannelStatusHubPort, PermissionInspectorPort {
  start(handler: (message: InboundMessage) => Promise<void>): Promise<void>
  stop(): Promise<void>
  /** Web 面板轮询：状态 + 派生健康度 ok / degraded / down */
  getChannelStates(): ChannelStateSnapshot[]
  /** Web 面板实时推送：SSE / WebSocket 数据源 */
  onChannelStateChange(listener: (event: ChannelStatusEvent) => void): () => void
  /** 手动重连：面板「重连」按钮 / 运维脚本 */
  reconnectProject(projectId: string): Promise<void>
  openTaskTopic(input: OpenTaskTopicInput): Promise<OpenTaskTopicResult>
  relayUserMessageToTask(input: RelayUserMessageToTaskInput): Promise<void>
  sendToTask(input: SendToTaskInput): Promise<void>
  send(message: OutboundMessage): Promise<void>
  sendWorkerReport(input: WorkerReportInput): Promise<void>
  askUser(input: AskUserInput): Promise<void>
  sendMergeCard(input: MergeCardInput): Promise<void>
  promoteAttachmentsToTask(...): Promise<void>
  // 另有 outbox / 权限 / 绑定查询方法，见源码
}
```

`SessionDispatchPort`（`isBusy` / `dispatch`）是 lark 层与执行层之间唯一的接触面：lark 不 import dsh。`isBusy` 只负责给入站消息打 `deliveryMode`（执行层忙 → `steer`，否则 `normal`），投递本身由 `start(handler)` 注册的业务入口完成，**一条入站消息只投递一次**；`dispatch` 只在没有注册业务入口时兜底，避免消息丢失。

## 6. 配置

`data/` 下全部 gitignore。分三层：

| 文件 | 作用 | 谁改 |
| --- | --- | --- |
| `config.json` | 端口 / 默认项目 / 服务商 / 模型登记 | 面板设置页、手改 |
| `memory.json` · `orchestration.json` · `lark.json` · `harness.json` | 各模块运行参数 | 面板设置页、手改 |
| `projects/<id>/project.json` | 项目选型与凭据 | 手工 |

以上文件都可缺失：四个模块文件缺失时用 `src/config/defaults.ts` 的默认值，不报错。`config.json` 缺失、`defaultProjectId` 为空、或它指向的 `project.json` 不存在时，入口先建好 `data/` 与最小 `config.json`，再进 **bootstrap 模式**（只起面板、自动打印/打开面板），用户可直接用「软件订阅」新建项目（**首个项目会自动成为默认项目**；纯订阅时会补最小 `config.json`），也可按「服务商 → 模型 → 新建项目」顺序配 BYOK；配好后点面板右上「↻ 重启」即可；期间不会因为没有配置文件而退出。本文档里的 key 全是占位符，真实密钥不进文档。

```jsonc
// data/config.json —— 全局唯一设置：服务商连接 + 模型登记
{
  "web": { "port": 4321, "openBrowser": "always" },
  "defaultProjectId": "<无 @ 时接管消息的项目>",
  "providers": {
    "my-provider": {
      "baseUrl": "https://api.example.com/v1",
      "type": "openai",
      "apiKey": "<REDACTED>"
    }
  },
  "models": [
    { "id": "deepseek-flash", "displayName": "DeepSeek Flash", "provider": "my-provider", "contextLength": 128000 }
  ]
}
```

- `providers` 只存连接信息（`baseUrl` / `type` / `apiKey`），**不再带模型清单**。
- `软件订阅` 是内建供应商，**不写进 `providers`**：`project.json` 里 `provider: "软件订阅"` 表示使用 harness 自己登录的订阅，`buildInference` 只产出 `subscription.model`，不注入任何 BYOK 凭证。模型清单按 harness 动态拉取（Copilot 走 SDK `listModels`，失败时仍返回 `auto`；ZCode 读已安装的 `zcode-builtin.json` 里账号套餐的模型；Codex 走 `codex debug models`；Antigravity 走 `agy models`，只支持软件订阅、无 BYOK 模型登记；Antigravity App 自定义模型插件代理（`127.0.0.1:50999`）在跑时 `agy models` / ACP 走其 `CLOUD_CODE_URL` / `--cloud_code_endpoint`，列表额外含 `custom-*` 自定义模型；Antigravity 角色即使残留 BYOK provider，`degradeInvalidProviders` 与 `buildInference` 也会强制按软件订阅处理），订阅模型**不登记进顶层 `models[]`**，设置页与保存接口都会拒绝这种登记。
- `web.openBrowser` 控制启动时是否自动打开面板：`always`（缺省，每次启动都打开）/ `bootstrap`（仅首次初始化打开）/ `never`（只打印 URL）。三种模式下都会在终端打印面板 URL。
- `models` 是顶层登记表：面板展示、`contextLength` 下发、以及「项目引用的模型是否已登记」告警（`listUnregisteredModels`）。
- **`contextLength` 真实生效**，由 `buildInference` 汇出，再由 `harness/copilot/options.ts` 映射到 SDK 的 `inference.models[].maxContextWindowTokens` **与** `maxPromptTokens`（**同值**）。两级来源，角色级覆盖模型级：
  1. `config.json` 顶层 `models[].contextLength` —— 模型级默认；
  2. `project.json models.<role>.contextLength` —— 角色级覆盖。
  两级都没写时不声明这两个字段，**用服务商 / SDK 自己的默认值**。
- **为什么必须同值写两个字段**：Copilot CLI 的上下文压缩阈值取 `max_prompt_tokens ?? max_context_window_tokens`，`max_prompt_tokens` 的默认值是 128K。只写 `maxContextWindowTokens` 的话，用户填的百万级毫无作用，压缩仍在 128K 触发。
- **单轮输出上限不可设置**，`inference.models[].maxOutputTokens` 恒不写，全交服务商决定。
- 旧键 `maxTokens` 静默忽略，不做迁移。

```jsonc
// data/projects/<id>/project.json —— 项目选型
{
  "id": "<projectId>",
  "name": "<项目名>",
  "repoPath": "<被接管仓库的绝对路径>",
  "appId": "<飞书 app id>",
  "appSecret": "<飞书 app secret>",
  "baseBranch": "main",
  "larkChatId": "<首次 bot 被拉进群时自动写入>",
  "harness": "copilot",
  "orchestration": { "detail": "full" },
  "workerMcpServers": ["<MCP server 名>"],
  "models": {
    "router":  { "provider": "my-provider", "model": "deepseek-flash", "reasoning": "low",    "tools": [] },
    "planner": { "provider": "my-provider", "model": "deepseek-flash", "reasoning": "medium", "tools": [] },
    "worker":  { "provider": "my-provider", "model": "deepseek-pro",   "reasoning": "medium", "contextLength": 200000 },
    "memory":  { "provider": "my-provider", "model": "deepseek-flash", "reasoning": "minimal" }
  }
}
```

- `providers` 全局定义一次，项目按名字引用。`type` 目前只有 `openai`（OpenAI 兼容协议）。角色引用的服务商被删掉时，启动时该角色就地退化为「软件订阅」并写回本文件 —— 一个服务商没了不该让整个项目报废。
- `harness`：项目级默认执行层，角色可用 `models.<role>.harness` 单独覆盖；换执行层不改项目结构。
- `reasoning`：5 档 `none` / `minimal` / `low` / `medium` / `high`，映射 SDK 的 `reasoningEffort`；不写则不发送，交服务商默认。
- `contextLength`：角色级覆盖全局模型登记里的值（见上）。
- `tools`：角色级工具白名单，原样下发给执行层。
- `workerMcpServers`：只有**工人**会话吃这份名单（`undefined` = 除全局禁用清单外全开；`[]` = 全禁）。包工头与记忆归纳的 MCP 恒为全禁，与此无关。
- `larkChatId`：一个项目只服务一个群，首次 bot 被拉进群时写入，之后再被拉进别的群不覆盖。
- `orchestration.detail`：播报详细度，缺省 `full`。

## 7. 执行层：Copilot CLI（v0 主力）

四个角色（工人、项目包工头、任务包工头、记忆归纳）**全部**由 Copilot CLI 承担。本项目不自研 agent 循环，也不实现任何工具。

### 7.1 已核实事实

- **无订阅、免登录。** BYOK 环境变量模式，`copilot help providers-env` 原文：「GitHub authentication isn't required」。实测 2026-11-23：`copilot -p "reply with exactly: OK"` → `OK`，`EXIT=0`，26s，43.8k token（[test/harness-byok.md](test/harness-byok.md)）。
- **env 模式一次运行只认一个 provider**，且会忽略 `providers.json`（官方帮助原文）。⇒ **换 provider = 换子进程**。
- **不认得的模型 ID 会退化。** `deepseek-flash` 不在内置模型目录 ⇒ 未显式给上限时上下文与工具支持按「safe defaults」处理（`BYOK-03` 未验证）。
- **prompt 走 stdin**，不占命令行长度。
- **跨轮复用 `--session-id`**（同一参数也能 resume 已有会话）。
- **`--agent` 不用于角色轮转。** 它同时改 system prompt 与工具面，两项都会打掉 KV 缓存（见 `AGENTS.md`「执行层约束」）。
- **包工头必须跳过自定义指令文件。** 否则子进程会读被接管仓库的 `AGENTS.md` / skills，把项目规矩灌进包工头，破坏判断独立性。工人相反：它就该读目标仓库的指令文件（施工条件一致）。
- **能力面的大小直接决定固定前缀开销。** 实测同一句 prompt：用户真实 home（7 个 MCP server + 插件）43.8k token / 26s；隔离空 home **13.9k token / 10s**，两者都返回 `OK`。
- **插件不能 per-run 禁用。** `copilot plugin disable <name>` 写入 `settings.json` 的 `enabledPlugins`，"applies to future sessions"；`--plugin-dir` 只加不减。⇒ **插件只能靠 `COPILOT_HOME` 隔离**（MCP 与 skills 不需要，见 §7.3）。
- **tools 可以 per-run 收窄**：`--available-tools`（可见集）+ `--allow-tool` / `--deny-tool`（能否执行）。非交互模式无法弹确认，缺 allow 规则时工具请求一律被拒。

### 7.2 provider 目录与进程绑定

`data/config.json` 的 `providers` 是**唯一目录**，只写语义（endpoint / key / 模型能力），不含任何 harness 私有字段。

**v0 实际落地方式：SDK 的 `inference` 选项**（`src/harness/copilot/options.ts` 的 `buildSessionOptions`），即 `providers` / `models` / `defaultProvider` 直接作为会话参数传入，并固定 `github: { capi: { enabled: false } }`。这是 per-session 配置，不需要换子进程。

下表是**早期设想的 CLI 环境变量路径，v0 不采用**，保留供 DSH 或 CLI 模式参考：

| 目录字段 | 环境变量（未采用） |
| --- | --- |
| `providers.<id>.baseUrl` | `COPILOT_PROVIDER_BASE_URL` |
| `providers.<id>.type` | `COPILOT_PROVIDER_TYPE`（目前只有 `openai`） |
| `providers.<id>.apiKey` | `COPILOT_PROVIDER_API_KEY` |
| `models.<model>.contextTokens` | `COPILOT_PROVIDER_MAX_PROMPT_TOKENS` |
| `models.<model>.maxOutputTokens` | `COPILOT_PROVIDER_MAX_OUTPUT_TOKENS` |
| `models.<role>.model` | `COPILOT_MODEL` |
| （可选）`models.<model>.wireApi` | `COPILOT_PROVIDER_WIRE_API`（`completions` / `responses`） |

`contextTokens` → `MAX_PROMPT_TOKENS` 的换算（是否扣掉输出额度）随该路径一并不采用；`tests/live/sdk-probe.ts` 里已用 SDK `inference` 跑通 BYOK 免登录。

### 7.3 能力面：单一全局 home + per-role 工具白名单

**已定（2026-11-25 实测，探针 `tests/live/home-probe.ts`）：不做 `COPILOT_HOME` 隔离。**

| 角色 | 模式 | 工具面 |
| --- | --- | --- |
| 项目包工头 / 任务包工头 / 记忆归纳 | `mode: "empty"` + `enableConfigDiscovery: true` | `addBuiltIn(只读内建：view/glob/grep/web_fetch/ask_user/task_complete/skill) + addMcp('*')` —— **内建只读，MCP 全开** |
| 工人 | `mode: "coding-agent"` | **不传 `tools` 字段**（实测等价全开，含全部 MCP） |

要点：`availableTools` 是**同一个列表**，`addBuiltIn` 与 `addMcp` 各自独立生效。所以「内建按需 + MCP 全开」是合法且唯一的表达方式。MCP 全开的理由是验收需要用网页 / blender / unity 等真实环境；收窄它会让验收能力缺失。

**包工头白名单草案（G9 已验证）：** `addBuiltIn(['view','glob','grep','web_fetch','ask_user','task_complete','skill']).addMcp('*')` —— 只读内建 + MCP 全开。要禁掉的是 `create` / `edit`（写文件）、`powershell` 系列（任意执行）、`task` / `*_agent`（子代理编排，可能绕过白名单）。VS Code 的 `search` / `read` / `web` / `vscode/*` 是编辑器侧名字，本体系没有，映射表见 [harness-capabilities.md](harness-capabilities.md) §4.1。

实测依据（同机、BYOK）：

- **MCP 配置总是从 home 读**，`mode:"empty"` 并不阻断（`mcp.listConfigured()` 返回全部 7 个 server）。
- **MCP 工具是否进上下文只由 `availableTools` 决定**：`addMcp('*')` → 25,459 token，不给 → 0 token。
- **内建与 MCP 可分开控制**（G8/G9）：`addBuiltIn(4~7 个) + addMcp('*')` → 内建固定开销约 1.5k sys + MCP 25,459 ≈ **27k** 前缀。
- **`coding-agent` 不传 `tools` 即全开**（G7：不传 `tools` 与 `addMcp('*')` 均 25,459 token）⇒ 工人不需要写 `addMcp('*')`。
- **hooks 需要 `enableConfigDiscovery: true`** 才加载；`sessionStart` / `userPromptTransformed` / `agentStop` 三类均已验证真实触发。
- **`~/.copilot/skills` 不会被任何模式自动发现**（`coding-agent` 下只出现 3 个 `builtin`）；要个人 skills 必须显式 `skills.directories` + `skills.enabled: true`。
- **MCP 工具名不支持通配前缀**：`addMcp('github-*')` 抛 `Invalid mcp tool name`，合法值只有 `*` 或精确 wire name。

| 配置项 | 落地 |
| --- | --- |
| `tools.allow` | `tools.availableTools`（`ToolSet`），per-session |
| `mcp.allow` | **不是 MCP 连接开关，是工具可见开关**：MCP 配置从 home 读，只有 `availableTools` 放行时才进上下文 |
| `plugins.allow` | 仍需 `COPILOT_HOME` 隔离 —— 这是唯一 per-run 做不到的项 |

`src/harness/copilot/home.ts` 的工具函数（`resolveHomePath` / `ensureHome` / `writeSettings` 等）保留，但 v0 **不接线**；`data/harness-homes/` 不再是设计目标。

说明：工人要「施工条件与源项目完全一致」，所以整份放开；包工头收窄的是**内建工具**（写文件、shell 这类会越权的东西），MCP 则一律全开以保留验收能力。代价是包工头前缀约 27k（G8 实测），工具总数破百，**是否落在 KV cache 友好区未确认**（`AGENTS.md` 记的门线：96 工具 / 32.7k → 95%+；167 工具 / 48.6k → 0）。

**各角色的 cwd（已定）：**

| 角色 | cwd |
| --- | --- |
| 项目包工头 | `data/projects` |
| 任务包工头 | `data/projects/<projectId>/<taskId>` |
| 工人 | `data/projects/<projectId>/<taskId>/worktree` |

理由：任务包工头在项目目录之内、工人在任务目录之内，路径本身就是坐标；工人的 worktree 里就是被接管仓库的工作副本，因此施工条件与源项目一致。

> **已处理（2026-12-11 核对源码）：** 包工头 cwd 在 `SuperAgent2.0` 仓库内部，本仓库根目录有 `AGENTS.md`，`enableConfigDiscovery: true` 一旦向上发现它，包工头的判断就会被本项目的开发规矩污染。`src/flows/spec.ts` 因此对包工头与记忆归纳一律显式设 `skipCustomInstructions: true`（不依赖默认值，§1.3 硬约束），工人则为 `false`（施工条件须与目标仓库一致）。向上发现是否真会发生仍**未验证**，但结论已不依赖它 —— 无论发现与否，这一行都盖住。

详见 [harness-capabilities.md](harness-capabilities.md) §3.5/§4。

### 7.4 为何 v0 不做 DSH

DSH 的能力面封闭、声明式、可 patch，比 Copilot 更适合做「纯净包工头」；但 v0 不做，理由是**使用习惯**：用户日常在 Copilot CLI 上工作，DSH 的交互与操作路径差异太大，现阶段切过去会拖慢真实任务验证。

DSH 的已核实事实保留在此，供 v3 接入时使用：

- SDK 面（`@deepseek-ai/dsh-sdk-client@0.0.1-rc.1` + `dsh-sdk-protocol@0.0.1-rc.1` 的 `.d.ts`）：启动 `launch{command,args,cwd,env}`；握手 `initialize{cwd,provider,model,maxTokens}`；每轮 `session/prompt{sessionId,contentBlocks}`；回程 `session.event` / `session.status` / `subagent.*`。
- **能力面不在协议里**，由 runtime 自己的 `cordis.yml`（profile）决定。插件 = bundle；「注入插件」= 换 profile 或加 patch。
- **一个 runtime = 一个 provider + 一个 model + 一个 cwd**，握手定死。
- **无 `resumeSession`、无审批通道、无逐轮取消。**
- profile 物理形态（本机实测 `~/.dsh/profiles/desktop/`）：`package.json`（`dsh.profile.bundles`）+ `cordis.yml`（入口，`[]`）+ `cordis.patch.yml`（patch 层）。
- `sdk` profile 的真实组成、patch 禁用插件的字段名：**未确认**。


## 8. 任务与合并生命周期

```mermaid
stateDiagram-v2
    [*] --> active: router 判新任务 + worktree add
    active --> active: worker 产出 → planner 派下一棒
    active --> reviewing: planner 判定完成 + 试合并
    reviewing --> active: 用户批准结单（合并成功，任务与 worktree 保留，可继续对话/再次合并）
    reviewing --> active: 用户打回
    active --> deleted: 用户删除（/delete 或面板「删除」）
    deleted --> [*]: abort + 删 worktree + 清理任务目录 + 摘绑定
```

合并细则：

1. `planner` 认为任务完成 → 决策 `proposeMerge`。
2. bot 在项目仓库对 `baseBranch` 执行 `git merge --no-ff --no-commit task/<taskId>`。
3. 结果：
   - **干净**：合并在暂存区挂起，向话题发审批卡片（批准 / 打回；删除需用户手打 `/delete`，旧 `/reject` 兼容）。
   - **冲突**：`git merge --abort`，在话题内 @用户，列出冲突文件与双方改动摘要，附同一张卡片。
4. 用户选择：
   - **批准**：完成 merge commit → **保留 `worktree/`、任务目录与话题绑定** → 任务仍可继续对话/修改并再次合并。此时 worktree 里已有基线最新改动，发现合并后有问题可直接在话题里说。
   - **删除**（话题内手打 `/delete` 或面板点「删除」）：`git merge --abort` → 删除 `worktree/` → 删除整个任务目录并摘掉话题绑定 → 任务彻底结束、无法继续对话。
   - **打回**：`git merge --abort` → 保留 worktree → 任务回到 `active`，由 `planner` 重新派活。

试合并就是预演，冲突不会留在仓库里。

## 9. 交付顺序

| 阶段 | 目标                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------ |
| v0   | 打通「@bot → `router` → `planner` → `worker`（Copilot CLI）→ 代发」；worktree 建立；合并预演与卡片 |
| v1   | 记忆闭环：`memory-agent` → op → render → 落盘；读通道下钻                                               |
| v2   | `panel/` 只读记忆与会话，写操作走同一 op 通道                                                              |
| v3   | 接入 DSH 作为第二条执行层（可选，取决于届时使用习惯）                                                     |

v0 不含 `memory/` 与 `memory-agent`，L1 先用两份手写 md。

> 上表是设计期的交付顺序，v0–v2 均已完成，当前实现进度只看 §0。

## 10. 待决定

1. **`providers.json` + `COPILOT_PROVIDERS_CONFIG` 模式是否同样免登录** —— 若免登录，一个 Copilot 进程可服务多角色，实例池 key 可不含 provider；若必须登录，则一律走 env 模式、池 key 含 provider（[test/harness-byok.md](test/harness-byok.md) `BYOK-02`，未开始）。v0 生产路径已改用 SDK 的 `inference` per-session 配置，此条只影响是否需要实例池。
2. **`contextLength` 映射到 `maxPromptTokens` 时是否需扣掉输出额度** —— 现已同值写入 `maxContextWindowTokens` / `maxPromptTokens`，是否该为输出预留额度仍未验证（`BYOK-03`）。
3. ~~`data/harness-homes/` 是否 gitignore、角色 home 是否跨项目共享~~ —— **已定：不需要 home 隔离**（单一全局 home + per-role `availableTools`，见 §7.3）。
4. **打回后是否自动 rebase** —— 推荐 `planner` 打回时先让 `worker` 把 `task/<taskId>` rebase 到最新 `baseBranch`，再返工。
5. **`raw_turn.db` 粒度** —— 已确认原始对话落 `raw_turns` 表、交接与审计决策落 `handoff_logs` 表（见 [memory.md](memory.md) §6.2）；worker 内部每轮工具调用是否入库 **未确认**（推荐不入库，只记对话原文 + 交接决策）。

## 11. 明确不做

沿用 [collaboration.md](collaboration.md) 的禁止项：不加守护、自愈、单实例锁、限流、重试队列。单人单机，出问题人工可见。

**唯一例外（用户 2026-11-23 明确要求）：飞书长连接可用性。** 已实现 SDK keepalive + 指数退避重连 + `reconnecting` 超时看门狗 + 手动重连入口，并暴露 Web 面板状态接口。理由：飞书 WS 会静默失效且不报错，不重连等于 Bot 静默丢失消息（已真实发生：`html-tools` 无响应），这不是“防护性代码”，而是通信层的基本正确性。限流、并发上限、任务级重试队列仍然不做。
