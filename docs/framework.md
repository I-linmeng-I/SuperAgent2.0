 

# 代码框架与目录设计

状态：设计已确认；**通信层（`src/lark/` + `src/config/` + `src/domain/`）、执行层 Copilot 封装（`src/harness/`）、记忆层与原版会话（`src/memory/` + `src/session/`）及智能体基础/提示词（`src/agents/{capability,role-block}.ts` + `planner.md`/`memory.md`）已落地并验证**，其余层未实现。

本文件描述 SuperAgent 2.0 的代码分层、目录结构、每个文件的职责与边界。实现前以本文件与 [architecture.md](architecture.md)、[memory.md](memory.md) 为准；三者冲突时先改文档。

## 0. 实现进度

| 层 | 状态 | 证据 |
| --- | --- | --- |
| `src/lark/` 通信层 | 已完成、已验证 | 单测 11 文件 / 53 用例；真实飞书 LIVE-AUTO-01..08 全绿，见 [test/feishu-IO.md](test/feishu-IO.md) |
| `src/config/` 配置解析 | 已完成、已验证 | `tests/lark/config.test.ts` 5 用例 |
| `src/domain/` 纯类型 | 部分完成 | 已有：`errors.ts`（含 `HarnessError`）、`coordinates.ts`、`message.ts`、`channel-status.ts`、`retry.ts`、通信层端口（`ports.ts`）；未建：`decision.ts`、`task-state.ts`、编排层端口 |
| `src/agents/` 四个智能体 | 部分完成、已验证（基础与提示词） | `capability.ts` + `role-block.ts` 单测通过；`planner.md` / `memory.md` 真实 LLM 评测 36/36 PASS（[test/audit-handoff.md](test/audit-handoff.md)）；业务壳（`router/planner/worker/memory-agent`）未建 |
| `src/harness/` 执行层 | 部分完成、已验证 | `npx tsc --noEmit` → `EXIT=0`；已含 `src/harness/{types,failures}.ts` + `src/harness/copilot/{index,client,session,options,home,errors}.ts`（含 Rewind 封装）；单测 `tests/harness/` 9 个文件 / 97 用例通过（`harness/router.ts` 未建）；失败分类与卡片见 [test/harness-boundaries.md](test/harness-boundaries.md) §6.4；能力面继承矩阵见 [harness-capabilities.md](harness-capabilities.md) §3.5（探针 `tests/live/home-probe.ts` 10/10 PASS，2026-11-26） |
| `src/memory/`、`src/session/` 记忆与原版会话 | 已完成、已验证（待 `flows/` 接入） | `npx tsc --noEmit` → `EXIT=0`；`npx vitest run tests/memory` 10 文件 / 60 用例全绿（含 P0/P1/P2 与 6 类扩展高对抗回归），见 [test/memory.md](test/memory.md) |
| `src/flows/` 编排层、`src/git/` | 未开始 | — |
| `src/panel/` Web 面板 | 未开始（接口已预留） | 通信层已提供 `getChannelStates()` / `onChannelStateChange()` / `reconnectProject()` |

## 1. 总原则

- **决策与投递分离。** 四个智能体（`agents/`）只产决策与产出；发消息走 `lark/`，动仓库走 `git/`。
- **执行层只有一层壳。** 智能体本体是 **Copilot CLI** 子进程（v0），本项目不自研 agent 循环，也不实现任何工具。DSH 作为后续第二条实现，经 `harness/router` 接入。
- **IO 集中在四个包。** 飞书 `lark/`、执行层 `harness/`、git `git/`、记忆 `memory/`。
- **编排只有一层。** `flows/` 是唯一把决策与副作用串起来的地方。
- **domain 零依赖。** 纯类型与词汇，任何包都可以引用它，它不引用任何包。

这样每个文件都能单测；换掉飞书、换掉 CLI、换掉模型，都不影响其他层。

## 2. 目录结构

> 标注「已实现」的目录是当前真实代码；其余为计划目标。运行时产物（`attachfile/`、`outbox.jsonl`、`_staging/`）由通信层实际生成。

```
SuperAgent2.0/
├─ AGENTS.md
├─ docs/
│  ├─ architecture.md
│  ├─ memory.md
│  ├─ collaboration.md
│  ├─ framework.md            本文件
│  ├─ harness-capabilities.md 执行层能力面与按轮回退说明
│  ├─ references.md           研究参考与前沿论文索引
│  └─ test/                   各模块测试清单与实测证据
├─ package.json
├─ tsconfig.json
├─ src/
│  ├─ index.ts                进程入口，装配依赖，订阅飞书事件
│  ├─ config/                 两份配置的解析（已实现）
│  │  ├─ global.ts            data/config.json → GlobalConfig
│  │  ├─ project.ts           data/projects/<id>/project.json → ProjectConfig
│  │  └─ resolve.ts           角色选型解析：provider + model → 可调用目标（未建）
│  │
│  ├─ domain/                 纯类型与词汇，零 IO、零依赖（已实现）
│  │  ├─ errors.ts            跨层错误基类 HarnessError + 错误码（形状，不含文案）
│  │  ├─ coordinates.ts       Project / Task / Site 坐标
│  │  ├─ message.ts           三类消息模型 + 附件清单 + 工人产出格式
│  │  ├─ channel-status.ts    连接状态 / 权限预检 / 状态事件模型
│  │  ├─ retry.ts             失败卡片重试载荷 + 幂等门（纯逻辑）
│  │  ├─ decision.ts          决策联合类型（未建）
│  │  ├─ task-state.ts        任务状态机（未建）
│  │  └─ ports.ts             通信层端口（已实现）；AgentRuntime / Git / MemoryStore / Transcript 端口（未建）
│  │
│  ├─ lark/                   通信层（已实现）
│  │  ├─ index.ts             LarkCommLayer 总装配：多 Bot 连接、重连、权限、路由、队列
│  │  ├─ client.ts            飞书 SDK 薄封装（含 keepalive）
│  │  ├─ inbound.ts           原始事件 → InboundMessage（归一化 + 附件抽取）
│  │  ├─ outbound.ts          代发工人产出 / 话题内 @用户 / 合并审批卡片
│  │  ├─ routing.ts           (bot, topicId) → 坐标解析
│  │  ├─ attachments.ts       附件下载屏障 / 校验 / ZIP 安全 / 暂存迁入 / 突发聚合
│  │  ├─ outbox.ts            持久化 FIFO 离线出站队列
│  │  ├─ dedup.ts             事件去重（消息 + 卡片回调）
│  │  ├─ permissions.ts       应用权限预检（10 必检 + 2 可选）
│  │  ├─ status-hub.ts        通道状态中心（快照 + 变更事件）
│  │  ├─ failure-card.ts      执行层失败卡片渲染（消费 harness/failures.ts 的类型与常量）
│  │  └─ topic-binding-file.ts 话题绑定 ↔ L1 active-tasks.md 双向索引
│  │
│  ├─ agents/                 四个智能体（基础模块与 planner/memory 提示词已实现）
│  │  ├─ capability.ts        角色能力面声明与校验（已实现）
│  │  ├─ role-block.ts        角色 Markdown → 末尾祈使句角色块（已实现）
│  │  ├─ router.ts            项目包工头：新开 vs 并入（未建）
│  │  ├─ planner.ts           任务包工头：下一棒 / 提议合并（未建）
│  │  ├─ worker.ts            工人：在 worktree 里产出（未建）
│  │  ├─ memory-agent.ts      记忆归纳：会话 → L1，L1 → L2（未建）
│  │  └─ prompts/.github/agents/
│  │     ├─ router.md         未建
│  │     ├─ planner.md        已实现并实测校准
│  │     ├─ worker.md         未建
│  │     └─ memory.md         已实现并实测校准
│  ├─ harness/                 执行层：按角色选 harness，再选实例
  │  ├─ types.ts              SessionEvent / 会话规格与回退类型（error 事件已含 errorType/errorCode/statusCode/url）
  │  ├─ failures.ts           FailureKind / 7 个具体错误类 / toFailure（含 hint 重分类）/ messageOf
  │  ├─ copilot/              Copilot CLI 子进程（v0 主力，已实现）
  │  │  ├─ index.ts           对外出口
  │  │  ├─ client.ts          CopilotClient 构造与生命周期
  │  │  ├─ session.ts         建/恢复会话、`--session-id` 复用、`normalizeEvent`（补齐 session.error 字段）、角色块
  │  │  ├─ options.ts         SessionOptions 解析与校验（mode/availableTools/filesystem 等）
  │  │  ├─ home.ts            每角色 `COPILOT_HOME` 工具函数（v0 不接线，见 §7.3）
  │  │  └─ errors.ts          `classifyError` 16 步分类 + 中止 / 模型不可用 / 上游不可用识别
  │  └─ dsh/                  DeepSeek Harness（后续，v0 不建）
  │
  │  待建：`harness/router.ts`（role + provider/model/cwd → runtime 实例；sessionKey → sessionId）
│  │
│  ├─ git/
│  │  ├─ branch.ts            任务分支命名
│  │  ├─ worktree.ts          建 / 删任务 worktree
│  │  └─ merge.ts             --no-ff 预演、commit、abort
│  │
│  ├─ memory/                 记忆的写通道、存储与维护管道（已实现）
│  │  ├─ index.ts             统一对外出口
│  │  ├─ types.ts             MemoryOp / SourceRef / FactVerdict / DedupDecision / Watermark 类型
│  │  ├─ schema.ts            L1/L2 SQLite 建表（WAL + FK + busy_timeout + bucket CHECK + memory_schema_meta + memory_watermarks）
│  │  ├─ verdict.ts           LLM 判决清洗（去 <think>）+ Fail-Closed 翻译为 MemoryOp[]（纯函数）
│  │  ├─ apply.ts             全批原子硬校验 + 全写操作防重/防倒灌/分权校验 → 变更计划（纯函数）
│  │  ├─ render.ts            按角色注入矩阵确定性拼装内存 prompt 文本（含 extra 判据字段，不落盘 .md）
│  │  ├─ store.ts             L1/L2 SQLite 单事务落库 + 审计流水 + 水位游标 + 只读不建库 + 路径校验
│  │  ├─ read.ts              读通道：按 SourceRef 下钻 raw_turn.db 原文
│  │  └─ maintenance.ts       维护管道：update（分批截断）/ dedup（预算上限）/ rollup（游标紧凑化）
│  │
│  ├─ session/                原版会话存储（已实现）
│  │  └─ transcript.ts        任务原版会话与交接记录（SQLite raw_turn.db）追加、只读不建库与路径校验
│  │
│  ├─ flows/                  编排层，唯一有副作用的胶水
│  │  ├─ commands.ts          斜杠指令解析与注册表（控制面短路，不进 LLM）
│  │  ├─ handle-inbound.ts    入口消息全链路
│  │  ├─ handle-worker-report.ts   工人产出回路上链路
│  │  └─ handle-merge-decision.ts  审批卡片回调
│  │
│  └─ panel/                  v2 才建，Web 面板
│
├─ tests/
│  ├─ domain/                retry 等纯逻辑测试
│  ├─ harness/               执行层封装测试（client/session/options/home/errors/failures/rewind/capability/role-block）
│  ├─ memory/                op→state→render 快照测试 + 高对抗回归
│  ├─ lark/                  通信层单测（inbound / routing / outbox / 附件 / 重连等）
│  ├─ agents/                决策表驱动测试（未建）
│  ├─ git/                   worktree / merge 场景（未建）
│  └─ live/                  真实环境探针（飞书 / SDK / rewind / 提示词评测）
│
└─ data/                      运行时，全部 gitignore
   ├─ memory.db               L2 全局记忆真源（SQLite，3 个分区，见 memory.md）
   ├─ skills/*.md             包工头技能（标准 Markdown）
   ├─ config.json             全局设置：web + defaultProjectId + providers
   ├─ harness-homes/          **v0 不使用**（方案改为单一全局 home，见 §7.3）
   └─ projects/<projectId>/
      ├─ project.json         项目设置
      ├─ outbox.jsonl         持久化 FIFO 离线出站队列（通信层生成）
      ├─ memory.db            L1 项目记忆真源（SQLite，4 个分区；当前通信层临时写 memory/active-tasks.md）
      ├─ _staging/attachfile/<hash>/   新任务尚未分配 taskId 时的附件暂存
      └─ <taskId>/
         ├─ raw_turn.db       原始会话与交接记录（SQLite，追加写，见 memory.md §6.2）
         ├─ checklist.md      动态验收/测试清单（由 flows/ 锁定写入，对工人只读，机械门禁唯一真源）
         ├─ attachfile/<hash>/ 入站附件 + manifest.json
         └─ worktree/         该任务的 git worktree
```

## 3. 依赖规则（硬约束）

| 层          | 可 import                     | 禁止 import                 |
| ----------- | ----------------------------- | --------------------------- |
| `domain/` | 无                            | 任何东西                    |
| `config/` | domain                        | 其余全部                    |
| `harness/` | domain                        | agents、flows               |
| `lark/`   | domain、`harness/failures.ts` 的纯类型与常量 | agents、dsh、git、harness 的具体实现（`harness/copilot/` 等） |
| `git/`    | domain                        | lark、agents                |
| `memory/` | domain、session 的读接口      | lark、agents                |
| `agents/` | domain、config、memory 读接口 | lark、git 与 dsh 的具体实现 |
| `flows/`  | 全部                          | —                          |

单向：`flows → {agents, lark, dsh, git, memory} → domain ← config`。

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

> **面板端口可被环境变量覆盖**：`src/index.ts` 的 `resolvePanelPort()` 按 `PANEL_PORT` > `SUPERAGENT_PORT` > `PORT` 覆盖 `web.port`（非法值忽略），便于同一台机器并行跑多个实例 —— 例如在任务工作区里测新手引导时，避开真机占着的 4321。与 `src/panel/dev-preview.ts` 同一套口径。

### 4.2 domain（纯类型）

| 文件               | 实现内容                                                                                                               | 边界                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `errors.ts` | `HarnessError`（`code` + `message` + `cause`）与 `HarnessErrorCode`；**只统一形状，不含任何文案** | 不 import 任何东西；不管分类、不管重试 |
| `coordinates.ts` | `Project{id,name,botId}`、`Task{id,projectId,topicId,title}`、`Site{chatId}`；`Coordinates = {project, task?}` | 不含校验逻辑                              |
| `message.ts`     | `InboundMessage{projectId,topicId?,text,userId,at,attachments,quoted}`；`WorkerReport{agent,nextAgent,summary}`；附件清单类型 | 不负责解析原始事件（那是 `inbound.ts`） |
| `channel-status.ts` | `BotConnectionStatus`、`BotWsState`、`ChannelHealth`、`ProjectChannelStatus`、`ChannelStateSnapshot`、`ChannelStatusEvent`、`PermissionCheckResult` | 零 IO；只描述形状 |
| `retry.ts`（已有） | `RetryAction`、`RetryPayload{action,taskId,projectId,retryKey}`、`parseRetryPayload`：失败卡片重试载荷与幂等门 | 纯逻辑；不 import 飞书 SDK、不做 IO；重试动作由调用方执行 |
| `decision.ts`（**未建**） | `ProjectDecision = attach \| create`；`TaskDecision = assign \| askUser \| restartWorker \| proposeMerge`（含审计三态 `PASS \| REJECT \| UNCERTAIN`，见 [architecture.md](architecture.md) §6） | 不含 side effect 描述 |
| `task-state.ts`（**未建**） | 任务状态：`active → reviewing → merged \| rejected \| rework`                                                        | 无 IO                                     |
| `ports.ts`（部分） | 已实现：通信层端口（`LarkPort` / `TopicBindingPort` / `SessionDispatchPort` / `ChannelStatusHubPort` / `PermissionInspectorPort` 等）。**未建**：`AgentRuntimePort` / `GitPort` / `MemoryStorePort` / `TranscriptPort`（随 `flows/` 落地） | 不写实现 |

### 4.3 lark（通信层）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `index.ts` | `LarkCommLayer` 总装配：多项目 Bot 并发连接（两阶段：先全部 connect，再绑事件/权限/排空队列）、连接监督器（指数退避重连 + `reconnecting` 超时看门狗）、`getChannelStates` / `onChannelStateChange` / `reconnectProject`、`openTaskTopic`、`relayUserMessageToTask`、`sendToTask` | 不含业务判定，不认识任务语义 |
| `client.ts` | 包飞书 SDK：`connect` / `disconnect` / `sendMessage`（文本·Markdown·卡片+原地更新·文件·图片）/ `replyInThread` / `downloadResource` / `downloadDriveFile` / `fetchRawMessage` / `lookupMessageThreadId` / `fetchGrantedScopes`；`keepalive` 探活；每 Bot 独立缓存 | 不做消息格式编排、不做路由 |
| `inbound.ts` | 原始事件 → `InboundMessage`；过滤 bot / 应用 / `cli_` 发送者；去重；突发附件聚合；路由；卡片展开；剥离 `@_user_N` | 不判定新任务 / 旧任务 |
| `outbound.ts` | `send`、`sendToTask`（按 `(projectId,taskId)` 定位话题）、`sendWorkerReport`（`[agentX] 我完成了，交给 agentY。`）、`askUser`、`sendMergeCard`（批准 / 驳回 / 打回） | 不做聚合、不做限流；重试由 outbox 承担 |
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
| 手动重连 | `reconnectProject(projectId)`，供面板按钮与运维脚本 |
| 状态拉取 | `getChannelStates(): ChannelStateSnapshot[]`，含 `status` / `wsState` / `health` / `reconnectAttempts` / `nextReconnectAt` / `lastInboundAt` / `pendingOutboxCount` / `lastError` / `permissions` |
| 状态推送 | `onChannelStateChange(listener)`，事件类型 `status_changed` / `outbox_changed` / `permission_alert`，可直接做 SSE / WebSocket 数据源 |

**飞书平台约束（实测）：** 同一 App 只能保有一条长连接，第二个进程会顶掉第一个。禁止同时运行两个同 App 的探针或 Bot 实例。

### 4.4 agents（四个智能体）

| 文件                            | 实现内容                                                                                           | 边界                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `router.ts`（**未建**） | 输入入口消息 + 活跃任务清单 → `ProjectDecision`。有 topicId 直接 attach，无 topicId 走 LLM 判定 | 不执行、不建实体、不发消息、不写记忆 |
| `planner.ts`（**未建**） | 输入任务 + 工人产出或用户消息 + L1 工作流 → `TaskDecision`。判定完成时产出 `proposeMerge`     | 不亲自产出、不直接调 harness             |
| `worker.ts`（**未建**） | 输入指令 + worktree 路径 → 在 worktree 内跑 Copilot CLI，收集产出为 `WorkerReport`              | 不合并、不改记忆                     |
| `memory-agent.ts`（**未建**） | 会话 → `MemoryOp[]`；L1 → L2 `MemoryOp[]`。有工具，走 Copilot CLI                            | **不直接写 Markdown**          |
| `capability.ts`（已有） | 角色能力面声明 → `ToolSet`：`builtIn` / `custom` / `mcp` 三类，顺序固定；未声明时返回空集（fail closed） | 不自实现任何工具；不建会话、不发消息 |
| `role-block.ts`（已有） | 角色 Markdown → 末尾角色块：剥 frontmatter + 剥名字行 + 前置祈使标记；**不改写身份陈述正文**。零 LLM、纯确定变换，由编排层每次 handoff 现算，不缓存 | 不写入 `systemMessage`；不碰 SDK |
| `prompts/.github/agents/*.md` | 四段角色块，注入当轮 prompt 末尾（见 AGENTS.md「会话模型」）               | 不放凭据、不放渠道信息               |

### 4.5 harness（执行层）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `router.ts`（**未建**） | 按 `models.<role>.harness` + provider/model/cwd 复用或新建 runtime；`sessionKey → sessionId` | 不做业务判断 |
| `types.ts`（已有） | `ProviderSpec` / `ModelSpec` / `InferenceSpec`；`SystemMessageSpec` / `PermissionMode`；`TurnOptions` / `TurnResult`；`HarnessEvent` 联合；`SessionSpec` / `SessionHandle`；`HarnessClientOptions` / `HarnessClient`；回退类型 `RewindMode` / `RewindOutcome` / `RewindPoint` / `RewindPoints` / `RewindPreview` / `RewindResult` / `TruncateResult`；错误基类从 `domain/errors.ts` 重导出 | 不做分类、不做重试 |
| `failures.ts`（已有） | `FailureKind` + 7 个具体错误类 + `FailureHint` + `toFailure`（第三参 `hint`，仅 4xx 参与重分类）+ `FAILURE_KIND_LABELS` | 不做重试 |
| `copilot/index.ts`（已有） | 对外出口 `createHarnessClient` | — |
| `copilot/client.ts`（已有） | `CopilotClientHandle` + `createClient`：CopilotClient 构造与生命周期 | 不做业务判断 |
| `copilot/session.ts`（已有） | `createSession` / `resumeSession` / `normalizeEvent`、`--session-id` 复用、事件归一（补齐 `session.error` 的结构化字段）、噪声事件过滤；**按轮回退封装** `listRewindPoints` / `previewRewind` / `rewind` / `truncate`（透传 `session.rpc.history.*`，不做偏离判定） | 不做增量续接；不做「该不该回退」的判定 |
| `copilot/options.ts`（已有） | `buildSessionOptions` / `toToolArray` / `validateInference` / `validateSessionName`：把 `SessionSpec` 编译成 SDK 的 `SessionOptions`；`additionalDirectories` 与 `trackFileChanges` 合并进同一 `filesystem` 块 | — |
| `copilot/home.ts`（已有） | `resolveHomePath` / `validateHomePath` / `ensureHome` / `writeSettings` / `readSettings` / `cleanHome`：`COPILOT_HOME` 目录工具函数。**v0 不接线**（方案改为单一全局 home，见 §7.3） | 不装插件 |
| `copilot/errors.ts`（已有） | `classifyError` / `toHarnessError` / `messageOf` / `ErrorHint`：错误分类与中止、模型不可用、上游不可用识别 | 不做重试 |
| `dsh/`（**未建**） | v0 不建，见 §7.4 | — |

环境变量注入（`COPILOT_PROVIDER_*` / `COPILOT_MODEL`，见 §7.2）、prompt 走 stdin、流式输出解析：**未实现**。早期设想的单一 `copilot/harness.ts` 已按职责拆成上述文件。

> **实现状态：** `src/harness/` 已实现并通过 `npx tsc --noEmit`（`EXIT=0`）与 `tests/harness/` 9 个用例文件（含 `rewind.test.ts`，见 §0）。`harness/router.ts` 未建。

### 4.6 git（工作区与合并）

| 文件            | 实现内容                                                                                                                                      | 边界               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `branch.ts`   | 任务分支命名 `task/<taskId>`                                                                                                                | 不做合并           |
| `worktree.ts` | `add`：从 `baseBranch` 切到 `data/projects/<id>/<taskId>/worktree`；`remove`：只删 `worktree/`，保留 `<taskId>/raw_turn.db`     | 不合并不改分支内容 |
| `merge.ts`    | `merge --no-ff --no-commit` 预演；干净则挂起等审批；冲突则 `merge --abort` 并返回冲突文件清单；批准后 `commit`；驳回 / 打回时 `abort` | 不自行决定冲突解法 |

### 4.7 memory（记忆的写通道、存储与维护管道，已实现）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `index.ts` | 记忆层统一对外出口 | 纯重导出，零逻辑 |
| `types.ts` | `MemoryOp` / `MemoryOpBatch` / `SourceRef` / `FactVerdict` / `DedupDecision` / `BucketMission` / `Watermark` 与 `MemoryAgentPort` | 纯类型，零 IO |
| `schema.ts` | L1/L2 SQLite 初始化（`WAL` + `foreign_keys` + `busy_timeout=5000` + `memory_schema_meta` + 按库附加 `bucket CHECK` + `memory_watermarks`） | 只负责 DDL，不含业务逻辑 |
| `verdict.ts` | 剥离 `<think>` 与代码围栏、解析 `FactVerdict` / `DedupDecision`、`kind` Fail-Closed（仅 `'lasting'` 放行）、近似名校验、同批多证据保留、1-by-1 仲裁 Fail-Closed 默认 `keep` | 纯函数，不碰磁盘、不调 LLM |
| `apply.ts` | 全批原子硬校验（槽位唯一、7 分区 `extra_json` 与深层契约、原型污染防护、NFKC+零宽归一化全写操作防重、引用池白名单、时间戳防倒灌、`maintenance` 禁 `add`、`active-tasks` 三方分权与键序无关深比较）→ 确定性变更计划 | 纯函数，不碰磁盘、不调 LLM |
| `render.ts` | 确定性内存拼装（按 3 角色注入矩阵过滤、输出 6 桶 `extra` 判据字段、`active-tasks` 按 UTC epoch 排序与消费者裁切、`checklistMarkdown` 数据边界隔离、`ref:` 取真实最新、容量水位提示） | 纯函数，不落盘 `.md`、不调 LLM |
| `store.ts` | 唯一碰 `memory.db` 的 IO 层：异常全收敛、初始化失败关句柄、`BEGIN IMMEDIATE` 内读快照、单事务写入条目+审计+游标、只读不建库、路径穿越拦截、L1 真实时间戳核验、L2 `active` 状态与来源桶校验、`listOpLogs` 分页 | 不判断语义对错、不调 LLM |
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
| `flows/handle-merge-decision.ts` | 卡片回调 → 批准 / 驳回 / 打回 → 调 `git` → 删或留 worktree → 记会话          | 不自行改判用户选择               |

#### 指令控制设计（`flows/commands.ts`，具体清单待定）

- **零侵入通信层**：`lark/` 不感知业务指令，只剥离 `@_user_N` 占位符并将干净的 `InboundMessage`（含 `text`、`projectId`、`topicId`、`taskId`）通过 `start(handler)` 交出。未来 Web 面板也可共用同一套指令注册表。
- **控制面短路**：`flows/handle-inbound.ts` 入口先检测 `text` 是否以 `/` 开头；命中则直接查表执行，不进 `router` / `planner` / harness 排队（配合通信层关闭 `chatQueue`，保证 `/stop`、`/reset` 等急停类指令在会话繁忙时仍能立即响应）。
- **作用域隔离**：每个注册指令声明 `project`（话题内外均可用）或 `task`（必须在已绑定话题内、有 `taskId` 才可执行；话题外误发直接提示）。
- **候选分类（待定，实现编排层时按需注册）**：
  - 任务控制（`task`）：如 `/stop`、`/reset`、`/status`
  - 路由干预（`project` / `task`）：如 `/new`、`/attach <taskId>`、`/assign <agent>`
  - 运维诊断（`project`）：如 `/help`、`/perms`、`/outbox`
  - 飞书客户端斜杠指令菜单（`application:app_slash_command:write`）仅作前端补全，底层仍走同一套解析入口。

### 4.9 panel（Web 观察面 / 设置页 / 指令页）

三个入口共用一个内联页面（`assets.ts` 按 `location.pathname` 分支渲染）；**新手引导是叠在观察面上的一层浮层**（`guide.ts` → `/guide.css` + `/guide.js`，顶栏「🧭 引导」起（= 重新走一遍），URL 带 `?guide=1` 也起；**自动弹只在「这台机器还没有任何项目」时发生**）：

| 入口 | 接口 | 边界 |
| --- | --- | --- |
| `/` 观察面 | `GET /api/state`、`GET /api/events`（SSE）、`POST /api/channels/:id/reconnect`、`GET/POST/PUT/DELETE /api/projects*`、`GET/POST /api/pick-dir`、`GET /api/repo-info`、`POST /api/repo-init`、`POST /api/open-path`、`POST /api/restart` | 写操作只有六类：手动重连（运维例外）、项目新建/编辑/删除（只写 `data/projects/*`）、系统目录对话框代选仓库路径（不读写配置）、仓库初始化（`git init` + 初始提交，仅本机回环、仅对非仓库/无提交目录生效）、在文件管理器打开任务 worktree（仅本机回环、仅绝对路径且存在的目录）、一键重启进程（重读 `data/*.json` 与角色提示词） |
| `/onboard` + 引导浮层 | `GET /api/onboard/state`、`POST /api/onboard/ack`、`POST /api/onboard/test-provider`、`GET /api/provider-models?provider=名字`、`GET /onboard/asset/<file>`；静态资源 `/guide.css`、`/guide.js` | 引导是**观察面上的一层浮层**（`src/panel/guide.ts`），**不是独立页面**：遮罩只压暗、目标控件处挖洞（不模糊、可点），手写抖动框 + 弯箭头指过去，配色沿用面板深色变量。`/onboard` 只把人**带回面板**（不带 `?guide=1`）；**要不要起引导由面板判断：只有「还没有任何项目」时才自动弹**（已有项目不弹，点顶栏「🧭 引导」重新走一遍，F70/F71/F72）。状态端点只读配置、**不把 `appSecret` 带出服务端**（只给 `hasSecret`）；`ack` 只写 `data/onboard.json`；截图只认白名单文件名且只本机回环。`provider-models` 向该服务商要一次 `/models`（**加模型时用来做带搜索的下拉，顺带验证连通性**；失败只回 `ok:false`，不抛错），设置页的「模型 ID」也用它。**安装不在引导里**，由 `start.bat`/`start.sh` 承担。见 [onboarding.md](onboarding.md) |
| `/settings` 设置页 | `GET /api/settings`、`PUT /api/settings` | 只读写 `data/*.json`，不下达业务动作 |
| `/help` 指令页 | 无（服务端渲染静态页） | 内容由 `flows/commands.ts` 的 `COMMANDS` 现算（`panel/help.ts`），与飞书 `/help` 同一来源 |

顶栏两个入口：`? 指令` → `/help`、`⚙ 设置` → `/settings`；各页把自己的入口换成「← 观察面」。

**内建「软件订阅」让添加仓库不再依赖 BYOK 登记**：服务商列表恒带内建项「软件订阅」（使用 Copilot / ZCode / Codex 自己登录的订阅，不落 `config.json`），模型下拉在展开时现问对应 harness 的订阅清单（Copilot 恒含 `auto`；Codex 走 `codex debug models`）。因此 `providers` / `models[]` 为空也能创建项目；只有用户选择 BYOK 服务商时才要求该服务商与模型已登记（后端 `createProjectConfig` 返回 `invalid` 并说明原因）。

设置页布局：左列竖排分组（全局 / 服务商 / 记忆 / 编排熔断 / 飞书通信 / 执行层），右列行式条目（标签 · 控件 · 默认值与单位）。项目级设置不进设置页，留在观察面的项目卡片上。

「服务商」分组下是两段表格：

- **服务商**：名称 · 接口地址 · 协议类型 · API Key（一行四栏，名称可改）。首行「软件订阅」是内建项，接口地址与密钥由 harness 登录态决定，不可编辑、不可删除、不落盘。
- **模型**：模型 ID · 显示名称 · 供应商 · 上下文窗口（供应商下拉只列非订阅服务商；模型不能登记到「软件订阅」）。**唯一键是「供应商 + 模型 ID」**：同名模型可以在不同供应商各登记一行、各写自己的显示名（例如 teamrouter 与便宜中转商都叫 `deepseek-flash`，显示名分别写「DeepSeek（贵）/（便宜）」）。只有内建「软件订阅」时不能添加模型，页面会提示先添加一个非订阅服务商（如 teamrouter）。

`上下文窗口`（配置键 `contextLength`）= prompt + 输出的总容量上限，映射到 SDK 的 `inference.models[].maxContextWindowTokens` **与** `maxPromptTokens`（同值）。留空表示不声明、用服务商默认值。**单轮输出上限不在此设置**，全由服务商决定。

改名服务商时，保存会同步更新 `data/projects/*/project.json` 里 `models.<role>.provider` 的引用，避免启动时 provider 找不到。

项目的创建/编辑弹层里，每个 agent 的 provider 是可改下拉（默认「软件订阅」）；项目**有轮次正在执行**时下拉锁定，后端也会拒绝真正发生变化的 provider 切换 —— 判据是「有没有轮次在跑」（`FlowTask.running`，来自 `RuntimeRouter.hasRunning`），停在 `waiting_user` / 空闲等用户回话的任务不算在跑、不拦人（2026-12-09 放宽：中转商挂掉时正是靠换供应商把任务救回来）。模型是真正的下拉选择：选订阅时按 `provider + harness` 现问 `/api/harness-models` 并直接列出订阅模型（Copilot 恒含 `auto`），选 BYOK 时按「当前供应商」从 `models[]` 登记表取候选，显示名取该供应商那一行的 `displayName`。

**harness 是项目级、四个角色统一（2026-12-12）**：同一个项目的四个角色共用 `project.json` 顶层 `harness`，**不再允许分 agent 单独换**（`t23`）。换工具的唯一入口是**观察页「项目信息」**那一处的「绑定 Harness」下拉（`POST /api/projects/<id>/harness` → `switchProjectHarnessConfig`），它会把顶层 `harness` 与四个角色的 `models.<role>.harness` **一起改写**，不会出现半新半旧。因此项目**新建**弹层只有一个「工具（四个角色统一）」选择项，**编辑**弹层只留各角色的 provider / 模型 / 思考强度（`models.<role>.harness` 由项目级值决定，保存时按项目级写回）。设置页「模型」表里新增一行的模型 ID 是**带搜索的输入框**：点开即 `GET /api/provider-models?provider=名字` 拉一次该服务商的模型清单填进 `datalist`（输入即筛，也可直接手输）—— 顺带验证服务商是否真连得上。

**供应商/模型改动热生效（无需重启）**：保存项目且模型配置确有变化、又**没有轮次在跑**时，面板会重读该项目 `project.json` 并替换运行时内存配置、释放旧会话句柄；切换 harness 走同一条路。名称、仓库路径、appId 等其它字段仍要重启进程生效。

写入规则：

1. **增量合并**：只把提交的键合并进原始 JSON，文件里其余字段（含手工加的注释性字段）原样保留。
2. **全有或全无**：任一文件校验失败则整体不写，避免半写状态。
3. **密钥打码**：`GET /api/settings` 返回首尾各 4 位的打码值；提交值等于打码串时视为未修改，不覆盖真实密钥。
4. **原子写**：`<file>.<rand>.tmp` + `rename`，不留残文件。
5. **`null` 删除键**：设置页的「恢复默认」与清空输入框都发 `null`，即从文件里删掉该键、回到代码默认。
6. **设置页写入不热重载**：设置页配置只在进程启动时读一次，保存后页面提示「需重启进程生效」。（项目弹层里的供应商/模型是例外，见 §4.6：没有轮次在跑时保存即生效。）

默认值单一来源是 `config/defaults.ts`：`memory/types.ts`、`flows/circuit.ts`、`agents/worker.ts`、`lark/*` 等处的 `export const` 都从它派生，`tests/config/modules.test.ts` 断言两者一致。

## 5. 核心端口

```ts
/** 角色选型：harness + provider + model；provider 指向 data/config.json 的 providers 目录 */
type ModelRef = { harness: 'copilot' | 'dsh'; provider: string; model: string; maxTokens?: number }

interface AgentRuntimePort {
  run(req: {
    role: 'router' | 'planner' | 'worker' | 'memory'
    /** 会话键：任务 id 或项目 id；同一键复用同一 sessionId */
    sessionKey: string
    cwd: string
    instruction: string
    model: ModelRef
  }): Promise<AgentRunResult>
}

interface GitPort {
  createWorktree(project: ProjectConfig, taskId: string): Promise<void>
  probeMerge(project: ProjectConfig, taskId: string): Promise<MergeProbe>
  commitMerge(project: ProjectConfig, taskId: string): Promise<void>
  abortMerge(project: ProjectConfig): Promise<void>
  removeWorktree(project: ProjectConfig, taskId: string): Promise<void>
}

type MergeProbe = { status: 'clean' } | { status: 'conflict'; files: string[] }

interface MemoryStorePort {
  activeTasks(projectId: string): Promise<TaskSummary[]>
  workflow(projectId: string): Promise<AgentSpec[]>
}

interface TranscriptPort {
  append(projectId: string, taskId: string, entry: Entry): Promise<void>
  read(projectId: string, taskId: string, query?: string): Promise<TranscriptHit[]>
}
```

端口在 `index.ts` 装配、注入 `flows/`。测试时全换 fake。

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
// data/config.json —— 全局唯一设置：供应商目录
{
  "web": { "port": 4321 },
  "defaultProjectId": "<无 @ 时接管消息的项目>",
  "providers": {
    "teamorouter": {
      "baseUrl": "https://api.teamorouter.com/v1",
      "type": "openai",
      "apiKey": "<REDACTED>",
      "models": {
        "deepseek-flash": { "contextTokens": 128000, "maxOutputTokens": 16384 },
        "deepseek-pro":   { "contextTokens": 200000, "maxOutputTokens": 32768 }
      }
    }
  }
}
```

- `providers` 只存连接信息（`baseUrl` / `type` / `apiKey`），**不再带模型清单**。
- `软件订阅` 是内建供应商，**不写进 `providers`**：`project.json` 里 `provider: "软件订阅"` 表示使用 harness 自己登录的订阅，`buildInference` 只产出 `subscription.model`，不注入任何 BYOK 凭证。模型清单按 harness 动态拉取（Copilot 走 SDK `listModels`，失败时仍返回 `auto`；ZCode 读已安装的 `zcode-builtin.json` 里账号套餐的模型；Codex 走 `codex debug models`），订阅模型**不登记进顶层 `models[]`**，设置页与保存接口都会拒绝这种登记。
- `web.openBrowser` 控制启动时是否自动打开面板：`bootstrap`（缺省，仅首次初始化打开）/ `always`（每次）/ `never`（只打印 URL）。两个模式下都会在终端打印面板 URL。
  - `models` 是顶层登记表：面板展示、`contextLength` 下发、以及「项目引用的模型是否已登记」告警（`listUnregisteredModels`）。
  - **`contextLength` 真实生效**，由 `buildInference` 汇出，再由 `harness/copilot/options.ts` 映射到 SDK 的 `inference.models[].maxContextWindowTokens` **与** `maxPromptTokens`（**同值**）。两级来源，角色级覆盖模型级：
    1. `config.json` 顶层 `models[].contextLength` —— 模型级默认；
    2. `project.json models.<role>.contextLength` —— 角色级覆盖。
    两级都没写时不声明这两个字段，**用服务商 / SDK 自己的默认值**。
  - **为什么必须同值写两个字段**：Copilot CLI 的上下文压缩阈值取 `max_prompt_tokens ?? max_context_window_tokens`，`max_prompt_tokens` 的默认值是 128K。只写 `maxContextWindowTokens` 的话，用户填的百万级毫无作用，压缩仍在 128K 触发。
  - **单轮输出上限不可设置**，`inference.models[].maxOutputTokens` 恒不写，全交服务商决定。
  - 旧键 `maxTokens` 静默忽略，不做迁移。
- 旧格式 `providers.<name>.models`（字符串数组）仍可读：面板打开时派生为模型行，保存后写成新的顶层 `models`。

> **实现状态（勿误读）：** 以上 `providers` 形态是 harness 落地时的目标形态。当前 `src/config/global.ts` 只强校验 `defaultProjectId`（必须存在且指向合法项目），`web.port` 缺省 4321，`providers` 原样透传**未做校验**；实际 `data/config.json` 里 `providers.teamorouter.models` 现在是字符串数组。`contextTokens` / `maxOutputTokens` 的映射（`BYOK-03`）未实现。

```jsonc
// data/projects/<id>/project.json —— 项目选型
{
  "id": "<projectId>",
  "name": "<项目名>",
  "repoPath": "<被接管仓库的绝对路径>",
  "appId": "<飞书 app id>",
  "appSecret": "<飞书 app secret>",
  "baseBranch": "main",
  "models": {
    "router":  { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "low" },
    "planner": { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "medium" },
    "worker":  { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-pro",   "reasoning": "medium" },
    "memory":  { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "minimal" }
  },
  "capabilities": {
    "copilot": {
      "router":  { "tools": { "allow": ["read_file", "grep_search"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } },
      "planner": { "tools": { "allow": ["read_file", "grep_search"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } },
      "worker":  { "tools": { "allow": ["*"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } },
      "memory":  { "tools": { "allow": ["read_file", "write"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } }
    }
  }
}
```

- `providers` 全局定义一次，项目按名字引用。`type` 目前只有 `openai`（OpenAI 兼容协议）。
- `models.<role>.harness` 决定走哪个执行层；换 harness 不改项目结构。
- `reasoning`：Copilot CLI 支持 7 档（`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，实际可用档位取决于模型），映射到 `--reasoning-effort`。`project.json` 默认只开放 `minimal` / `low` / `medium`。
- `capabilities`：per harness × per role 的**全 allow-list**（未列出 = 禁用，`["*"]` 才全放，角色缺省 fail closed）。各 harness 能否兑现、不支持时如何降级，见 [harness-capabilities.md](harness-capabilities.md)。
- `memory` 角色**有工具**，与其它三个角色一致；差别只是它必须产出 op。

> **实现状态（勿误读）：** 当前 `src/config/project.ts` 只强校验 `id` / `name` / `repoPath` / `appId` / `appSecret` / `baseBranch` 与四个角色存在；`models.<role>` 实际只用 `provider` / `model` / `reasoning` / `maxTokens` / `tools`（`RoleConfig`）。**`harness` 字段与上文的 `capabilities` 块都未实现**；`reasoning` 与 `tools` 已落地。`tools` 现为字符串数组，实际 `data/projects/html-tools/project.json` 中四个角色均为 `[]`。执行层选型目前由 `harness/router` 的默认逻辑决定，不在配置里。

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
    reviewing --> merged: 用户批准
    reviewing --> rejected: 用户驳回
    reviewing --> active: 用户打回
    merged --> [*]: commit + 删 worktree
    rejected --> [*]: abort + 删 worktree
```

合并细则：

1. `planner` 认为任务完成 → 决策 `proposeMerge`。
2. bot 在项目仓库对 `baseBranch` 执行 `git merge --no-ff --no-commit task/<taskId>`。
3. 结果：
   - **干净**：合并在暂存区挂起，向话题发审批卡片（批准 / 驳回 / 打回）。
   - **冲突**：`git merge --abort`，在话题内 @用户，列出冲突文件与双方改动摘要，附同一张卡片。
4. 用户选择：
   - **批准**：完成 merge commit → 删除 `worktree/` → 保留 `raw_turn.db` → 任务结单。
   - **驳回**：`git merge --abort` → 删除 `worktree/` → 保留 `raw_turn.db` → 任务标记废弃。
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

> **已完成的子集：** ① 通信层「@bot → 归一化 → 路由 → 话题绑定 → 代发 / 附件」已实现并真实联调（[test/feishu-IO.md](test/feishu-IO.md)）；② 执行层 `src/harness/copilot/`（含失败分类与 Rewind 封装）与 `src/agents/{capability,role-block}.ts` 已实现并通过 9 个单测文件；③ 记忆层 `src/memory/` 与原版会话 `src/session/transcript.ts` 已实现并通过 10 文件 / 60 用例测试（[test/memory.md](test/memory.md)）；④ `planner.md` / `memory.md` 提示词已落盘并通过 36/36 真实 LLM 评测（[test/audit-handoff.md](test/audit-handoff.md)）。尚未开始的是 `harness/router.ts`、`router` / `planner` / `worker` / `memory-agent` 业务壳、`flows/` 编排、worktree 与合并预演。

## 10. 待决定

1. **`providers.json` 模式是否同样免登录** —— 若免登录，一个 Copilot 进程可服务多角色，实例池 key 可不含 provider；若必须登录，则一律走 env 模式、池 key 含 provider（[test/harness-byok.md](test/harness-byok.md) `BYOK-02`）。
2. **`contextTokens` 与 `MAX_PROMPT_TOKENS` 的换算** —— 是否需扣掉输出额度（`BYOK-03`）。
3. ~~`data/harness-homes/` 是否 gitignore、角色 home 是否跨项目共享~~ —— **已定：不需要 home 隔离**（单一全局 home + per-role `availableTools`，见 §7.3）。
4. **打回后是否自动 rebase** —— 推荐 `planner` 打回时先让 `worker` 把 `task/<taskId>` rebase 到最新 `baseBranch`，再返工。
5. **`raw_turn.db` 粒度** —— 已确认原始对话落 `raw_turns` 表、交接与审计决策落 `handoff_logs` 表（见 [memory.md](memory.md) §6.2）；worker 内部每轮工具调用是否入库 **未确认**（推荐不入库，只记对话原文 + 交接决策）。

## 11. 明确不做

沿用 [collaboration.md](collaboration.md) 的禁止项：不加守护、自愈、单实例锁、限流、重试队列。单人单机，出问题人工可见。

**唯一例外（用户 2026-11-23 明确要求）：飞书长连接可用性。** 已实现 SDK keepalive + 指数退避重连 + `reconnecting` 超时看门狗 + 手动重连入口，并暴露 Web 面板状态接口。理由：飞书 WS 会静默失效且不报错，不重连等于 Bot 静默丢失消息（已真实发生：`html-tools` 无响应），这不是“防护性代码”，而是通信层的基本正确性。限流、并发上限、任务级重试队列仍然不做。
