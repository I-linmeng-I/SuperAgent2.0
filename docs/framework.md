 

# 代码框架与目录设计

状态：已记录，未实现。

本文件描述 SuperAgent 2.0 的代码分层、目录结构、每个文件的职责与边界。实现前以本文件与 [architecture.md](architecture.md)、[memory.md](memory.md) 为准；三者冲突时先改文档。

## 1. 总原则

- **决策与投递分离。** 智能体（`agents/`）只产决策与产出；发消息走 `lark/`，动仓库走 `git/`。
- **执行层只有一层壳。** 智能体本体是 **DeepSeek Harness（DSH）**，本项目通过官方 SDK 以子进程方式驱动，不自研 agent 循环，也不实现任何工具。
- **IO 集中在四个包。** 飞书 `lark/`、DSH `dsh/`、git `git/`、记忆 `memory/`。
- **编排只有一层。** `flows/` 是唯一把决策与副作用串起来的地方。
- **domain 零依赖。** 纯类型与词汇，任何包都可以引用它，它不引用任何包。

这样每个文件都能单测；换掉飞书、换掉执行层、换掉模型，都不影响其他层。

## 2. 目录结构

```
SuperAgent2.0/
├─ AGENTS.md
├─ docs/
│  ├─ architecture.md
│  ├─ memory.md
│  ├─ collaboration.md
│  └─ framework.md            本文件
├─ package.json
├─ tsconfig.json
├─ src/
│  ├─ index.ts                进程入口，装配依赖，订阅飞书事件
│  ├─ config/                 两份配置的解析
│  │  ├─ global.ts            data/config.json → GlobalConfig
│  │  ├─ project.ts           data/projects/<id>/project.json → ProjectConfig
│  │  └─ resolve.ts           角色选型解析：provider + model → 可调用目标
│  │
│  ├─ domain/                 纯类型与词汇，零 IO、零依赖
│  │  ├─ coordinates.ts       Project / Task / Site 坐标
│  │  ├─ message.ts           三类消息模型 + 工人产出格式
│  │  ├─ decision.ts          决策联合类型
│  │  ├─ task-state.ts        任务状态机
│  │  └─ ports.ts             Lark / Harness / Git / MemoryStore / Transcript 端口
│  │
│  ├─ lark/                   通信层
│  │  ├─ client.ts            飞书 SDK 薄封装
│  │  ├─ inbound.ts           事件 → InboundMessage（归一化）
│  │  ├─ outbound.ts          代发工人产出 / 话题内 @用户 / 合并审批卡片
│  │  └─ routing.ts           (bot, topicId) → 坐标解析
│  │
│  ├─ agents/                 智能体，与 project.json 的 models key 同名
│  │  ├─ router.ts            项目包工头：新开 vs 并入
│  │  ├─ planner.ts           任务包工头：接线员 + 审计员
│  │  ├─ worker.ts            工人：在 worktree 里产出，角色靠角色块
│  │  ├─ roleblock.ts         agent 定义 → 角色块（一次性，入配置复用）
│  │  ├─ memory-agent.ts      待重做，见 docs/memory.md
│  │  ├─ tools.ts             工具名固定枚举 + 到 DSH 工具标识的映射
│  │  └─ prompts/
│  │     ├─ router.yml        包工头 preset：system prompt + 工具面
│  │     ├─ planner.yml       包工头 preset：system prompt + 工具面
│  │     └─ worker.yml        通用工人 preset；角色块正文来自被接管项目
│  │
│  ├─ dsh/                    DeepSeek Harness 子进程（官方 SDK）
│  │  ├─ harness.ts           DeepSeekHarness 实例：dshHome / profile / provider / model / 进程生命周期
│  │  ├─ session.ts           sessionId 存取、resumeSession、setWorkingDirectory
│  │  └─ approvals.ts         approval/request 全放行 + onUserQuestion 转发
│  │
│  ├─ git/
│  │  ├─ branch.ts            任务分支命名
│  │  ├─ worktree.ts          建 / 删任务 worktree
│  │  └─ pr.ts                推送任务分支、开 / 关 / 合并 PR
│  │
│  ├─ memory/                 记忆的写通道与存储
│  │  ├─ op.ts                MemoryOp 联合类型
│  │  ├─ apply.ts             op[] → MemoryState（纯函数）
│  │  ├─ render.ts            MemoryState → Markdown（纯函数）
│  │  ├─ store.ts             文件读写，唯一允许 touch 磁盘的地方
│  │  └─ read.ts              读通道：下钻原始会话
│  │
│  ├─ session/
│  │  └─ transcript.ts        原始会话 jsonl 追加与定位
│  │
│  ├─ flows/                  编排层，唯一有副作用的胶水
│  │  ├─ handle-inbound.ts    入口消息全链路
│  │  ├─ handle-worker-report.ts   工人产出回路上链路
│  │  └─ handle-merge-decision.ts  审批卡片回调
│  │
│  └─ panel/                  v2 才建，Web 面板
│
├─ tests/
│  ├─ agents/                决策表驱动测试（纯函数，好测）
│  ├─ memory/                op→state→render 快照测试
│  ├─ git/                   worktree / PR 场景
│  ├─ dsh/                   harness 装配与事件归一
│  └─ lark/                  inbound 归一化 + routing
│
└─ data/                      运行时，全部 gitignore
   ├─ memory/*.md             L2 全局记忆：3 个文件
   ├─ skills/*.md             包工头技能（标准 Markdown）
   ├─ config.json             全局设置：web + dsh
   └─ projects/<projectId>/
      ├─ project.json         项目设置
      ├─ memory/*.md          L1 项目记忆：5 个文件
      └─ <taskId>/
         ├─ session.jsonl     原始会话（追加写）
         └─ worktree/         该任务的 git worktree
```

## 3. 依赖规则（硬约束）

| 层          | 可 import                     | 禁止 import                 |
| ----------- | ----------------------------- | --------------------------- |
| `domain/` | 无                            | 任何东西                    |
| `config/` | domain                        | 其余全部                    |
| `dsh/`    | domain                        | agents、flows               |
| `lark/`   | domain                        | agents、dsh、git            |
| `git/`    | domain                        | lark、agents                |
| `memory/` | domain、session 的读接口      | lark、agents                |
| `agents/` | domain、config、memory 读接口 | lark、git 与 dsh 的具体实现 |
| `flows/`  | 全部                          | —                          |

单向：`flows → {agents, lark, dsh, git, memory} → domain ← config`。

智能体看不到 `lark/` 与 `git/`，决策与投递、产出与合并在类型层面就被隔开。

## 4. 每个文件的实现内容与边界

### 4.1 入口与配置

| 文件                  | 实现内容                                                                                               | 边界（不做）             |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------ |
| `index.ts`          | 读两份配置 → 实例化 lark / dsh / git / memory / session → 注入端口 → 订阅 bot 事件 → 转 `flows/` | 不写业务判断、不认识任务 |
| `config/global.ts`  | 解析 `data/config.json`：`web.port`、`dsh{home,profile,patches}`                                             | 不碰项目配置             |
| `config/project.ts` | 解析 `data/projects/<id>/project.json`：仓库、飞书凭据、GitHub token、`baseBranch`、四角色选型       | 不碰全局配置             |
| `config/resolve.ts` | 角色名 → `{provider, model, reasoningEffort, maxTokens}`；provider 不存在时报错退出                 | 不调 DSH、不调飞书       |

### 4.2 domain（纯类型）

| 文件               | 实现内容                                                                                                               | 边界                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `coordinates.ts` | `Project{id,name,botId}`、`Task{id,projectId,topicId,title}`、`Site{chatId}`；`Coordinates = {project, task?}` | 不含校验逻辑                              |
| `message.ts`     | `InboundMessage{projectId,topicId?,text,userId,at}`；`WorkerReport{agent,nextAgent,summary}`                       | 不负责解析原始事件（那是 `inbound.ts`） |
| `decision.ts`    | `ProjectDecision = attach \| create`；`TaskDecision = assign \| askUser \| proposeMerge`                              | 不含 side effect 描述                     |
| `task-state.ts`  | 任务状态：`active → reviewing → merged \| rejected \| rework`                                                        | 无 IO                                     |
| `ports.ts`       | `LarkPort`、`HarnessPort`、`GitPort`、`MemoryStorePort`、`TranscriptPort`                                        | 不写实现                                  |

### 4.3 lark（通信层）

| 文件            | 实现内容                                                                                                           | 边界                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `client.ts`   | 包飞书 SDK：收事件、发消息、开话题、拉话题历史                                                                     | 不做消息格式、不做路由     |
| `inbound.ts`  | 原始事件 → `InboundMessage`；丢弃非 @bot、非本场地群的消息                                                      | 不判定新任务 / 旧任务      |
| `outbound.ts` | `sendWorkerReport`（`[agentX] 我完成了，交给 agentY。`）、`askUser`、`sendMergeCard`（批准 / 驳回 / 打回，附 PR 网址） | 不做聚合、不做限流、不重试 |
| `routing.ts`  | `(botAppId, chatId, topicId?) → Coordinates`                                                                    | 不读记忆、不建任务         |

展示句由 `planner` 的决策直接生成，不需要反向解析工人输出。

### 4.4 agents（智能体）

| 文件                            | 实现内容                                                                                           | 边界                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `router.ts`                   | 输入入口消息 + 活跃任务清单 → `ProjectDecision`。有 topicId 直接 attach，无 topicId 走 LLM 判定 | 不执行、不建实体、不发消息、不写记忆 |
| `planner.ts`                  | **接线员 + 审计员**。输入任务 + 工人产出或用户消息 + 工作流配置 → `TaskDecision`（下一棒 / 终止工人会话 / 请求人工介入 / 提议合并） | 不改写投递内容；不亲自产出；不直接调 DSH |
| `worker.ts`                   | 在 worktree 内跑一个 DSH session，产出 `WorkerReport`。**角色由角色块决定，不换 profile / preset**     | 不合并、不改记忆、不自行决定下一棒   |
| `roleblock.ts`                | 把 agent 定义 `.md` 转成角色块：剥离 frontmatter 与名字，身份陈述改写为祈使句，带关键事实完整重述 | 不产出业务判断                       |
| `memory-agent.ts`             | **待重做**，见 [memory.md](memory.md)                                                      | —                                   |
| `tools.ts`                    | 工具名固定枚举，映射到 DSH 工具标识                                                             | 不自实现任何工具                     |
| `prompts/*.yml`               | `router` / `planner` / `worker` 三份 profile preset（system prompt + 工具面），会话创建时选定 | 不放凭据、不放渠道信息               |

角色块由 `planner` 触发 `roleblock.ts` 生产，**一次性**写入 `project.json` 后复用；只有归因为角色块本身写得不好时才重做。不用换 preset 做角色轮转，理由见 §7。

### 4.5 dsh（DeepSeek Harness 执行层）

| 文件           | 实现内容                                                                                                                                                          | 边界                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `harness.ts` | 构造 `DeepSeekHarness({ dshHome, profile: 'sdk', patches, provider, model, reasoningEffort, maxTokens })`；一个任务一个实例，任务结束 `close()` 并回收子进程 | 不做业务判断、不管重试 |
| `session.ts` | `run(prompt, { sessionId })` 的 sessionId 存取；续接用 `resumeSession(savedId)`；cwd 用 `setWorkingDirectory(worktree)`                                                 | 不拼 prompt 语义       |
| `approvals.ts`| `approvalRequests: true` 时 `onRequest` 全放行；`onUserQuestion` 把问题原文交给 `flows/` 转飞书，收到答复后回填 `{ answers }`                                 | 不替用户作答           |

`harness.ts` 的两条硬约束（由 §7 得出）：**system prompt 与工具面在一个任务内不得变化**；角色差异只通过当轮 prompt 末尾的角色块表达。

### 4.6 git（工作区与合并）

| 文件            | 实现内容                                                                                                                                      | 边界               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `branch.ts`   | 任务分支命名 `task/<taskId>`                                                                                                                | 不做 PR            |
| `worktree.ts` | `add`：从 `baseBranch` 切到 `data/projects/<id>/<taskId>/worktree`；`remove`：只删 `worktree/`，保留 `<taskId>/session.jsonl`     | 不改分支内容       |
| `pr.ts`       | 提交任务分支 → `push origin task/<taskId>` → 本地 `merge --no-ff --no-commit` 预演可合并性后立即 `abort` → 调 GitHub API 开 / 关 / 合并 PR；返回 PR 编号、网址、合并结果 | 不自行解冲突、不直接推 `baseBranch` |

### 4.7 memory（记忆的写通道与存储）

| 文件          | 实现内容                                                                            | 边界                     |
| ------------- | ----------------------------------------------------------------------------------- | ------------------------ |
| `op.ts`     | `add / revise / invalidate / merge`（**种类待定**）                         | 不含渲染                 |
| `apply.ts`  | `apply(state, ops) → state`，纯函数；去重与失效在这里发生                        | 不 touch 磁盘、不调 LLM  |
| `render.ts` | `render(state) → {L1: 5 个 md, L2: 3 个 md}`，确定性输出                         | 不读旧文件、不调 LLM     |
| `store.ts`  | 加载 / 落盘 memory 目录；`render` 结果整体覆写                                    | 不判断内容对错           |
| `read.ts`   | `read(projectId, taskId, query)` 下钻 `session.jsonl`，返回原文 + `file:line` | 不返回摘要、不引入向量库 |

归纳由 `agents/memory-agent.ts` 完成（旧版的 `distill.ts` 已取消）。记忆与其它角色一样是有工具的智能体，只多一条硬约束：它只产出 op，不产出 Markdown。

### 4.8 session / flows

| 文件                               | 实现内容                                                                           | 边界                             |
| ---------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------- |
| `session/transcript.ts`          | `append(projectId, taskId, entry)`；`locate(ref)` 供 `read.ts` 用            | 只追加，不改写                   |
| `flows/handle-inbound.ts`        | 归一化 → `router` → attach / create → `planner` → 派给 `worker` 或 @用户 | 不含判定规则本身                 |
| `flows/handle-worker-report.ts`  | 工人产出 → `planner` 取下一棒 → 代发 → 记会话                                 | 不写记忆（记忆通道待重做）     |
| `flows/handle-merge-decision.ts` | 卡片回调 → 批准（合并 PR）/ 驳回（关闭 PR）/ 打回（关闭 PR）→ 删或留 worktree → 记会话 | 不自行改判用户选择               |

## 5. 核心端口

```ts
interface HarnessPort {
  /** 同一 taskId 复用同一 session：首次创建，之后 resume */
  run(req: {
    role: 'router' | 'planner' | 'worker' | 'memory'
    taskId: string
    cwd: string
    instruction: string
    roleConfig: RoleConfig
  }): Promise<AgentRunResult>
  dispose(taskId: string): Promise<void>
}

interface GitPort {
  createWorktree(project: ProjectConfig, taskId: string): Promise<void>
  commitTaskBranch(project: ProjectConfig, taskId: string): Promise<void>
  pushTaskBranch(project: ProjectConfig, taskId: string): Promise<void>
  probeMerge(project: ProjectConfig, taskId: string): Promise<MergeProbe>
  openPullRequest(project: ProjectConfig, taskId: string, meta: PullRequestMeta): Promise<PullRequestRef>
  mergePullRequest(project: ProjectConfig, taskId: string): Promise<MergeResult>
  closePullRequest(project: ProjectConfig, taskId: string): Promise<void>
  removeWorktree(project: ProjectConfig, taskId: string): Promise<void>
}

type MergeProbe = { status: 'clean' } | { status: 'conflict'; files: string[] }
type PullRequestMeta = { title: string; body: string }
type PullRequestRef = { number: number; url: string }
type MergeResult = { status: 'merged'; sha: string } | { status: 'conflict' }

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

## 6. 配置

两份文件，全部 gitignore。本文档里的 key 全是占位符，真实密钥不进文档。

```jsonc
// data/config.json —— 全局设置
{
  "web": { "port": 4321 },
  "dsh": {
    "home": "<DSH_HOME 绝对路径，每项目一个>",
    "profile": "sdk",
    "patches": ["<本项目的 cordis patch 绝对路径>"]
  }
}
```

```jsonc
// data/projects/<id>/project.json —— 项目选型
{
  "id": "<projectId>",
  "name": "<项目名>",
  "repoPath": "<被接管的仓库绝对路径>",
  "appId": "<飞书 app id>",
  "appSecret": "<飞书 app secret>",
  "baseBranch": "main",
  "githubToken": "<GitHub PAT，repo 权限>",
  "models": {
    "router":  { "provider": "<DSH provider id>", "model": "deepseek-flash", "reasoning": "low",     "maxTokens": 8192 },
    "planner": { "provider": "<DSH provider id>", "model": "deepseek-flash", "reasoning": "medium",  "maxTokens": 8192 },
    "worker":  { "provider": "<DSH provider id>", "model": "deepseek-flash", "reasoning": "medium",  "maxTokens": 32768 },
    "memory":  { "provider": "<DSH provider id>", "model": "deepseek-flash", "reasoning": "minimal", "maxTokens": 8192 }
  }
}
```

- 模型凭据（`baseUrl` / `apiKey` / 模型目录）由 **DSH 自己的设置**管理，落在 `dsh.home` 下。本项目不另存一份，避免两处配置打架。
- `githubToken` 用于 push 任务分支与合并 PR；`owner/repo` 从 `repoPath` 的 `origin` remote 推断，不写配置。
- `reasoning` 映射到 DSH SDK 的 `reasoningEffort`，可用档位取决于 provider / model。默认只开放 `minimal` / `low` / `medium`，需要更高档时在项目配置里显式放开。
- 工具面由 profile 的 patch 决定（增删 tool 行），不在 `project.json` 里逐角色勾选。同一 profile 下所有任务共用一份工具面。
- **工人 session 内工具面恒定**，不同角色的工具面要合并成一份**最小必要并集**（见 §7.4）。不能按轮次改工具面，否则缓存归零。
- 工具可见**不等于授权**。非交互必须 `permissionMode: 'danger-full-access'` 或由 `approvals.ts` 全放行 `approval/request`；否则工具请求一律被拒，表现为「跑完、exitCode 0、文件未改」（与旧 CLI 缺 `--allow-tool` 同一症状）。
- `maxTokens` 走 SDK 启动参数，限制单次请求的输出上限。
- `memory` 角色**有工具**，与其它三个角色一致；差别只是它必须产出 op。

## 7. 执行层：DeepSeek Harness

- 所有角色由 **DSH**（[`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness)）承担。本项目通过官方 SDK `@deepseek-ai/dsh-sdk-client` 驱动 `dsh --profile sdk` 子进程，不自研 agent 循环，也不实现任何工具。
- 只用 SDK 的公开面：`DeepSeekHarness`（`run` / `resumeSession` / `session`）、`HarnessSession`（`setWorkingDirectory`），以及 `onUserQuestion` / `approvalRequests` 两个回调。
- `run()` 返回 `RunResult { sessionId, finalResponse, finishReason, events, notifications }`，本项目不再自己解析流式输出。
- 一个任务一个 `DeepSeekHarness` 实例：首次 `run()` 惰性起进程，任务结束 `close()` 回收。项目会话与任务会话各自一个实例，天然进程级隔离。
- 启动参数：`{ dshHome, profile: 'sdk', patches, provider, model, reasoningEffort, maxTokens }`。`provider` / `model` 只在这里选一次，一个任务内不再改。
- **权限必须放开。** 非交互没有审批人：默认 `workspace-write/ask` 下工具请求会被拒，表现为「跑完、文件未改」。二选一：`permissionMode: 'danger-full-access'`，或 `approvalRequests: true` + `onRequest` 处理器一律回 `allowed-once`。
- **人工提问走 `onUserQuestion`。** 工人认为事实有误时只能提问、不能自行改事实（见 [architecture.md](architecture.md) §5）。该回调就是接入口：问题原文交给 `flows/` 转投任务会话，答复回填 `{ answers }`。未接入前返回 `{ cancelled: true }`。
- `dshHome` 每项目一个，放 profile、凭据与插件；模型凭据由 DSH 自己的设置管理，本项目不另存一份。

### 7.1 会话形态（强制）

| 项 | 规则 |
|---|---|
| 会话边界 | **一个任务 = 一个 DSH session**。`sessionId` 从建任务用到任务结束；续接用 `resumeSession(savedId)` |
| 项目会话 | `cwd = data/projects/<projectId>/`，长驻 |
| 任务会话（审计者） | 独立 session，`cwd = data/projects/<projectId>/<taskId>/` |
| 工人会话 | 独立 session，`cwd = 该任务的 worktree`（`setWorkingDirectory`） |
| system prompt | 由 profile preset 固定，**一个任务内恒定** |
| 工具面 | 由 profile preset 固定，**一个任务内恒定**（取最小必要并集，见 §7.4） |
| 角色切换 | 角色块放在当轮 prompt **末尾**；不换 profile、不换 preset |

`router` / `planner` / `worker` 各有一份固定 preset（system prompt + 工具面），会话创建时选定，之后不再切换。**工人用固定的通用工人定义**，角色块正文来自被接管项目的 `.github/agents/*.md`，由 `roleblock.ts` 读出后拼进当轮 prompt，不通过换 preset 切换。

### 7.2 角色块

- 位置：当轮 prompt 的**最后一块**。
- 内容：目标 / 允许产出 / 禁止 / 交付，全部写成祈使句。
- 剥离：frontmatter、名字、身份陈述（「你是资深 X 专家」这类）。
- **不得写「上一轮角色已失效」之类否定句**。否定句会把旧角色重新拉回注意力。
- 每轮**完整自足**，靠位置覆盖，不靠否定。
- 关键事实在角色块里**完整重述**，不写编号引用（实测：重述比只给编号更稳，且 reasoning 开销更低）。

### 7.3 缓存约束（历史实测 + DSH 现状）

历史实测在 **Copilot CLI 1.0.112 + BYOK `deepseek-flash`**、历史约 2.1 万 token 下完成。换到 DSH 后这批数字**未重新验证**；结论方向与 DSH 文档一致 —— DSH 明确写「The static prefix is stable for a fixed profile, provider, model, and tool roster」。

| 改动 | cache 命中 |
|---|---|
| system 不变 | 99.6% |
| system 只改 1 个字符 | **0%** |
| 角色卡加在 system 最前面 | **0%** |
| 角色卡放在当轮 user 末尾 | 99.5% |

- **换 agent 定义不丢信息**：换掉整个 system 角色后，仍能准确答出历史正文里的内容。所以「换角色必然重新理解」不成立。
- **resume 是完整历史重发**，不是只发增量（请求体字节逐轮增长）。
- **工具集规模是缓存分水岭**：96 工具 / 32,741 tok → 命中 95%+；167 工具 / 48,611 tok → 命中 0。阈值落在两者之间，**未确认**。
- **旧角色块不干扰新角色块**：历史中累积 3 个同角色块、或 3 个不同角色块后，新角色块的格式约束仍 100% 生效（4/4）。
- **换 profile / preset 不可用于角色轮转**：两者同时改 system prompt 与工具 schema，缓存归零。这条是旧版 `--agent` 结论的等价物。

### 7.4 工具面取最小必要并集

同一 session 内工具面恒定 ⇒ 不同角色共用同一份 profile 工具面。但并集不能取全集：工具 schema 进静态前缀，规模上去缓存同样归零（§7.3）。

所以并集是**最小必要并集**：只留真正会被产出用到的工具。DSH 侧的做法是 profile patch 增删 tool 行 —— 例如 `plugin_manager`、`schedule` 这类只对编排或人机交互有用的行可以摘掉（DSH 文档也写明 `plugin_manager` 的描述与参数 schema 会占输入 token）。

### 7.5 上下文压缩：dsh-live-compact

DSH 的压缩后端可被插件接管。本项目默认装 [`dsh-live-compact`](https://github.com/Tranquillitatis-Lab/dsh-live-compact)：每轮结束后原地收短已完成的长工具输出，不调模型，不越过真实用户消息，最近 3 个已结束的工具轮留在原文；切掉的原文备份在 `~/.dsh/compaction-spine/shadow`，不默认读回。

- 安装：`dsh plugin --profile <本项目 profile> add dsh-live-compact@1.1.12`。插件 README 只列了 `headless` / `web`，`sdk` profile 是否适用**未验证**。
- 兼容窗口：`DSH >=0.2.0-rc.2 <0.3.0`。升 0.3 之前先确认插件是否跟进；DSH 处于 developer preview，破坏性变更属预期。
- 这是**我们自己选的依赖**，不再是「插件把执行层锁死」的问题：执行层已经统一在 DSH 上，插件与执行层同源。


## 8. 任务与合并生命周期

```mermaid
stateDiagram-v2
    [*] --> active: router 判新任务 + worktree add
    active --> active: worker 产出 → planner 派下一棒
    active --> reviewing: planner 判定完成 + push 分支 + 开 PR
    reviewing --> merged: 用户批准（GitHub 合并）
    reviewing --> rejected: 用户驳回（PR 关闭）
    reviewing --> active: 用户打回（PR 关闭）
    merged --> [*]: 删 worktree
    rejected --> [*]: 删 worktree
```

合并细则：

1. `planner` 认为任务完成 → 决策 `proposeMerge`。
2. bot 在任务 worktree 内提交 `task/<taskId>`，push 到 `origin`。
3. bot 本地 `git merge --no-ff --no-commit task/<taskId>` 只用于预演可合并性，探完立即 `merge --abort`，不在本地落地合并。
4. bot 调 GitHub API 以 `baseBranch` 为 base 创建 PR（标题 / 描述由 `planner` 产出），向话题发审批卡片（批准 / 驳回 / 打回），卡片带 PR 网址。
5. 用户选择：
   - **批准**：bot 调 GitHub API 合并 PR（merge commit，等价于 `--no-ff`）→ 删除 `worktree/` → 保留 `session.jsonl` → 任务入 L1 已完成。
   - **驳回**：关闭 PR → 删除 `worktree/` → 保留 `session.jsonl` → 任务标记废弃。
   - **打回**：关闭 PR → 保留 worktree → 任务回到 `active`，由 `planner` 重新派活；再次 `proposeMerge` 时重新开 PR。
6. **冲突**：预演发现冲突，或 GitHub 返回 `mergeable: false` 时，bot 不自己解冲突，直接把 PR 网址 @用户。用户在 GitHub 网页上解决并合并（手机也能操作）；bot 观察到 PR 已合并后按「批准」收口。

试合并只做预演，冲突不会留在仓库里。用户批准与合并都在 GitHub 上完成，不依赖用户回到本机。

## 9. 交付顺序

| 阶段 | 目标                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------ |
| v0   | 打通「@bot → `router` → `planner` → `worker`（DSH）→ 代发」；worktree 建立；推送分支、开 PR 与审批卡片 |
| v1   | 记忆闭环：`memory-agent` → op → render → 落盘；读通道下钻                                               |
| v2   | `panel/` 只读记忆与会话，写操作走同一 op 通道                                                              |

v0 不含 `memory/` 与 `memory-agent`，L1 先用两份手写 md。

## 10. 待决定

1. **工具标识清单** —— 需按本机 DSH 版本核对，落实到 profile patch 的 tool 行增删；同时产出对应的权限配置。
2. **缓存规模阈值** —— 已知 96 工具命中、167 工具归零，具体分界点**未确认**；工人工具面的规模上限由它决定。这两个数字来自 Copilot CLI，DSH 侧**未验证**。
3. **长历史下角色块累积的影响** —— 已验证 3~4 个角色块不干扰；更长历史**未验证**。
4. **真实强度下的事实维持** —— Copilot CLI 时代已验证：30 条干扰记录 + 6 轮无关对话后仍能按已确认事实产出。DSH 侧与更大压力下**未验证**。
5. **记忆系统全部内容** —— 见 [memory.md](memory.md)，待重做。
6. **工人输出应该含什么** —— 待重做。
7. **打回后是否自动 rebase** —— 推荐 `planner` 打回时先让 `worker` 把 `task/<taskId>` rebase 到最新 `baseBranch`，再返工。
8. **`session.jsonl` 粒度** —— DSH 自己已经维护 session log（`dshHome` 下）。本项目的 `transcript.jsonl` 只保留索引与回放所需的三类事件：用户消息 / worker 产出 / planner 决策，不复制 worker 内部每轮工具调用。两者的对账方式**未确认**。
9. **`dsh-live-compact` 在 `sdk` profile 下是否可用** —— 插件 README 只列 `headless` / `web`，**未验证**；不可用时退到哪个 profile 待定。
10. **一个任务一个 harness 进程的成本** —— 当前按「进程级隔离」设计；若冷启动或内存开销明显，可改成多 session 共用一个进程，届时需重新确认事件分区与权限。**未确认**。


## 11. 明确不做

沿用 [collaboration.md](collaboration.md) 的禁止项：不加守护、自愈、单实例锁、限流、重试队列。单人单机，出问题人工可见。
