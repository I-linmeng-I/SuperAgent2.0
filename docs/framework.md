 

# 代码框架与目录设计

状态：已记录，未实现。

本文件描述 SuperAgent 2.0 的代码分层、目录结构、每个文件的职责与边界。实现前以本文件与 [architecture.md](architecture.md)、[memory.md](memory.md) 为准；三者冲突时先改文档。

## 1. 总原则

- **决策与投递分离。** 智能体（`agents/`）只产决策与产出；发消息走 `lark/`，动仓库走 `git/`。
- **执行层只有一层壳。** 智能体本体是 Copilot CLI 子进程，本项目不自研 agent 循环，也不实现任何工具。
- **IO 集中在四个包。** 飞书 `lark/`、CLI `cli/`、git `git/`、记忆 `memory/`。
- **编排只有一层。** `flows/` 是唯一把决策与副作用串起来的地方。
- **domain 零依赖。** 纯类型与词汇，任何包都可以引用它，它不引用任何包。

这样每个文件都能单测；换掉飞书、换掉 CLI、换掉模型，都不影响其他层。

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
│  │  └─ ports.ts             Lark / Cli / Git / MemoryStore / Transcript 端口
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
│  │  ├─ tools.ts             工具固定枚举 + 到 Copilot CLI 参数的映射
│  │  └─ prompts/.github/agents/
│  │     ├─ router.md
│  │     ├─ planner.md
│  │     └─ worker.md         通用工人定义；角色块正文来自被接管项目
│  │
│  ├─ cli/                    Copilot CLI 子进程
│  │  ├─ spawn.ts             spawn + stdin + cwd + 工具白名单 + 模型选型 + 思考强度
│  │  └─ parse.ts             流式输出归一为结构化结果
│  │
│  ├─ git/
│  │  ├─ branch.ts            任务分支命名
│  │  ├─ worktree.ts          建 / 删任务 worktree
│  │  └─ merge.ts             --no-ff 预演、commit、abort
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
│  ├─ git/                   worktree / merge 场景
│  └─ lark/                  inbound 归一化 + routing
│
└─ data/                      运行时，全部 gitignore
   ├─ memory/*.md             L2 全局记忆：3 个文件
   ├─ skills/*.md             包工头技能（标准 Markdown）
   ├─ config.json             全局设置：web + providers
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
| `cli/`    | domain                        | agents、flows               |
| `lark/`   | domain                        | agents、cli、git            |
| `git/`    | domain                        | lark、agents                |
| `memory/` | domain、session 的读接口      | lark、agents                |
| `agents/` | domain、config、memory 读接口 | lark、git 与 cli 的具体实现 |
| `flows/`  | 全部                          | —                          |

单向：`flows → {agents, lark, cli, git, memory} → domain ← config`。

智能体看不到 `lark/` 与 `git/`，决策与投递、产出与合并在类型层面就被隔开。

## 4. 每个文件的实现内容与边界

### 4.1 入口与配置

| 文件                  | 实现内容                                                                                               | 边界（不做）             |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------ |
| `index.ts`          | 读两份配置 → 实例化 lark / cli / git / memory / session → 注入端口 → 订阅 bot 事件 → 转 `flows/` | 不写业务判断、不认识任务 |
| `config/global.ts`  | 解析 `data/config.json`：`web.port`、`providers{baseUrl,type,apiKey,models[]}`                   | 不碰项目配置             |
| `config/project.ts` | 解析 `data/projects/<id>/project.json`：仓库、飞书凭据、`baseBranch`、四角色选型                   | 不碰全局配置             |
| `config/resolve.ts` | 角色名 → `{baseUrl, apiKey, model, reasoning, tools}`；provider 名不存在时报错退出                  | 不调 CLI、不调飞书       |

### 4.2 domain（纯类型）

| 文件               | 实现内容                                                                                                               | 边界                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `coordinates.ts` | `Project{id,name,botId}`、`Task{id,projectId,topicId,title}`、`Site{chatId}`；`Coordinates = {project, task?}` | 不含校验逻辑                              |
| `message.ts`     | `InboundMessage{projectId,topicId?,text,userId,at}`；`WorkerReport{agent,nextAgent,summary}`                       | 不负责解析原始事件（那是 `inbound.ts`） |
| `decision.ts`    | `ProjectDecision = attach \| create`；`TaskDecision = assign \| askUser \| proposeMerge`                              | 不含 side effect 描述                     |
| `task-state.ts`  | 任务状态：`active → reviewing → merged \| rejected \| rework`                                                        | 无 IO                                     |
| `ports.ts`       | `LarkPort`、`CliPort`、`GitPort`、`MemoryStorePort`、`TranscriptPort`                                        | 不写实现                                  |

### 4.3 lark（通信层）

| 文件            | 实现内容                                                                                                           | 边界                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `client.ts`   | 包飞书 SDK：收事件、发消息、开话题、拉话题历史                                                                     | 不做消息格式、不做路由     |
| `inbound.ts`  | 原始事件 → `InboundMessage`；丢弃非 @bot、非本场地群的消息                                                      | 不判定新任务 / 旧任务      |
| `outbound.ts` | `sendWorkerReport`（`[agentX] 我完成了，交给 agentY。`）、`askUser`、`sendMergeCard`（批准 / 驳回 / 打回） | 不做聚合、不做限流、不重试 |
| `routing.ts`  | `(botAppId, chatId, topicId?) → Coordinates`                                                                    | 不读记忆、不建任务         |

展示句由 `planner` 的决策直接生成，不需要反向解析工人输出。

### 4.4 agents（智能体）

| 文件                            | 实现内容                                                                                           | 边界                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `router.ts`                   | 输入入口消息 + 活跃任务清单 → `ProjectDecision`。有 topicId 直接 attach，无 topicId 走 LLM 判定 | 不执行、不建实体、不发消息、不写记忆 |
| `planner.ts`                  | **接线员 + 审计员**。输入任务 + 工人产出或用户消息 + 工作流配置 → `TaskDecision`（下一棒 / 终止工人会话 / 请求人工介入 / 提议合并） | 不改写投递内容；不亲自产出；不直接调 CLI |
| `worker.ts`                   | 在 worktree 内跑 Copilot CLI，产出 `WorkerReport`。**角色由角色块决定，不用 `--agent`**     | 不合并、不改记忆、不自行决定下一棒   |
| `roleblock.ts`                | 把 agent 定义 `.md` 转成角色块：剥离 frontmatter 与名字，身份陈述改写为祈使句，带关键事实完整重述 | 不产出业务判断                       |
| `memory-agent.ts`             | **待重做**，见 [memory.md](memory.md)                                                      | —                                   |
| `tools.ts`                    | 工具固定枚举，映射到 Copilot CLI 参数                                                             | 不自实现任何工具                     |
| `prompts/.github/agents/*.md` | 仅 `router` / `planner` 走 `--agent` 加载；**工人不加载任何包工头定义**               | 不放凭据、不放渠道信息               |

角色块由 `planner` 触发 `roleblock.ts` 生产，**一次性**写入 `project.json` 后复用；只有归因为角色块本身写得不好时才重做。不用 `--agent` 做角色轮转，理由见 §7。

### 4.5 cli（Copilot CLI 执行层）

| 文件         | 实现内容                                                                                                                                                                                                     | 边界                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| `spawn.ts` | 启动 `copilot` 子进程：cwd = 会话目录（项目会话 `data/projects/<id>/`，任务会话用该任务的 worktree）、模型、reasoning、工具可见集与 allow 规则；指令走 stdin；**跨轮复用同一任务的 `--session-id`** | 不做业务判断、不管重试 |
| `parse.ts` | CLI 流式输出 → 结构化结果（文本 + 工具调用 + 错误事件 + `timedOut`）；有事件但无文本时抛错                                                                                                                | 不解析展示句格式       |

`spawn.ts` 的两条硬约束（由 §7 实测得出）：**system prompt 与工具集在一个任务内不得变化**；角色差异只通过指令末尾的角色块表达。

### 4.6 git（工作区与合并）

| 文件            | 实现内容                                                                                                                                      | 边界               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `branch.ts`   | 任务分支命名 `task/<taskId>`                                                                                                                | 不做合并           |
| `worktree.ts` | `add`：从 `baseBranch` 切到 `data/projects/<id>/<taskId>/worktree`；`remove`：只删 `worktree/`，保留 `<taskId>/session.jsonl`     | 不合并不改分支内容 |
| `merge.ts`    | `merge --no-ff --no-commit` 预演；干净则挂起等审批；冲突则 `merge --abort` 并返回冲突文件清单；批准后 `commit`；驳回 / 打回时 `abort` | 不自行决定冲突解法 |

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
| `flows/handle-merge-decision.ts` | 卡片回调 → 批准 / 驳回 / 打回 → 调 `git` → 删或留 worktree → 记会话          | 不自行改判用户选择               |

## 5. 核心端口

```ts
interface CliPort {
  run(req: {
    role: 'router' | 'planner' | 'worker' | 'memory'
    cwd: string
    instruction: string
    roleConfig: RoleConfig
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

## 6. 配置

两份文件，全部 gitignore。本文档里的 key 全是占位符，真实密钥不进文档。

```jsonc
// data/config.json —— 全局唯一设置：供应商目录
{
  "web": { "port": 4321 },
  "providers": {
    "teamorouter": {
      "baseUrl": "https://api.teamorouter.com/v1",
      "type": "openai",
      "apiKey": "<REDACTED>",
      "models": ["deepseek-pro", "deepseek-flash"]
    }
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
  "models": {
    "router":  { "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "low",     "tools": ["<tool>"] },
    "planner": { "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "medium",  "tools": ["<tool>"] },
    "worker":  { "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "medium",  "tools": ["<tool>"] },
    "memory":  { "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "minimal", "tools": ["<tool>"] }
  }
}
```

- `providers` 全局定义一次，项目按名字引用。`type` 目前只有 `openai`（OpenAI 兼容协议）。
- `reasoning`：CLI 支持 7 档（`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，见 `copilot --help`，实际可用档位取决于模型）。`project.json` 默认只开放 `minimal` / `low` / `medium` 三档，需要更高档时在项目配置里显式放开。
- `tools` 是固定枚举，取值即 Copilot CLI 的工具标识（`--available-tools`）。同一套代码，不同项目可给同一角色不同的工具面。
- **工人会话内工具集恒定**，不同角色的工具面要合并成一份**最小必要并集**写入 `worker.tools`（见 §7.4）。不能按轮次改工具集，否则缓存归零。
- `tools` 只决定模型「看得见哪些工具」，**不等于授权**。非交互模式无法弹确认，还必须有 `--allow-tool` 规则（`spawn.ts` 的 `allowRules`）。缺规则时工具请求一律被拒，表现为「跑完、exitCode 0、文件未改」。
- `memory` 角色**有工具**，与其它三个角色一致；差别只是它必须产出 op。

## 7. 执行层：Copilot CLI

- 所有角色全部由 Copilot CLI 承担，本项目不自研 agent 循环，也不实现任何工具。
- 工具集 = 固定枚举（`agents/tools.ts`），在 `project.json` 按角色勾选。
- 具体枚举标识符清单 **未确认**：实现时以本机 `copilot` 版本的工具名为准，逐个核对后写入 `tools.ts`。
- **指令走 stdin**（`copilot help parallel-work`：`prompt given with -i, -p or piped stdin`），不占命令行长度；子进程不经 shell，Windows 上以 `node <npm-loader.js>` 直启。
- 跨轮复用会话用 `--session-id`；`COPILOT_PROVIDER_*` 与 `COPILOT_PROVIDERS_CONFIG` 每次运行前清空父进程残留，避免 BYOK 被别处的配置文件覆盖。
- **第三方 `baseUrl`：已验证**（`copilot help providers-local`）。CLI 支持 BYOK，provider `type: "openai"` + `baseUrl`，走 `providers.json`（可用 `COPILOT_PROVIDERS_CONFIG` 指定文件）；单次运行可用 `COPILOT_PROVIDER_BASE_URL` + `COPILOT_MODEL` 覆盖，apiKey 可选。`cli/spawn.ts` 负责将其转成 CLI 可读形式。

### 7.1 会话形态（强制）

| 项 | 规则 |
|---|---|
| 会话边界 | **一个任务 = 一个工人会话**。`--session-id` 从建任务用到任务结束 |
| 项目会话 | `cwd = data/projects/<projectId>/`，长驻 |
| 任务会话（审计者） | 独立会话，`cwd = data/projects/<projectId>/<taskId>/` |
| 工人会话 | `cwd = 该任务的 worktree` |
| system prompt | **一个任务内恒定**，永不重写 |
| 工具集 | **一个任务内恒定**，取最小必要并集，见 §7.4 |
| 角色切换 | 角色块放在当轮 user 指令**末尾**；不使用 `--agent` 做轮转 |

`--add-dir` 指向 `src/agents/prompts` 的绝对路径（相对路径按子进程 cwd 解析，cwd 是会话目录，会失效）。`router` / `planner` 用包工头定义；**工人用一份固定的通用工人定义**，角色块正文来自被接管项目的 `.github/agents/*.md`，由 `roleblock.ts` 读出后拼进指令，不通过 `--agent` 切换。

### 7.2 角色块

- 位置：当轮 user 消息的**最后一块**。
- 内容：目标 / 允许产出 / 禁止 / 交付，全部写成祈使句。
- 剥离：frontmatter、名字、身份陈述（「你是资深 X 专家」这类）。
- **不得写「上一轮角色已失效」之类否定句**。否定句会把旧角色重新拉回注意力。
- 每轮**完整自足**，靠位置覆盖，不靠否定。
- 关键事实在角色块里**完整重述**，不写编号引用（实测：重述比只给编号更稳，且 reasoning 开销更低）。

### 7.3 实测约束（已验证）

实测环境：Copilot CLI 1.0.112 + BYOK `deepseek-flash`，历史约 2.1 万 token。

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
- **`--agent` 不可用于角色轮转**：它同时改 system prompt 与工具集，两项都会把缓存打到 0。

### 7.4 工具集取最小并集

工人会话内工具集恒定 ⇒ 不同角色的工具必须取并集。但并集不能取全集：超过某个规模后缓存恒为 0（§7.3）。

所以并集是**最小必要并集**：只留真正会被产出用到的工具，剔除只属于编排、记忆写入等角色的工具。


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
   - **批准**：完成 merge commit → 删除 `worktree/` → 保留 `session.jsonl` → 任务入 L1 已完成。
   - **驳回**：`git merge --abort` → 删除 `worktree/` → 保留 `session.jsonl` → 任务标记废弃。
   - **打回**：`git merge --abort` → 保留 worktree → 任务回到 `active`，由 `planner` 重新派活。

试合并就是预演，冲突不会留在仓库里。

## 9. 交付顺序

| 阶段 | 目标                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------ |
| v0   | 打通「@bot → `router` → `planner` → `worker`（Copilot CLI）→ 代发」；worktree 建立；合并预演与卡片 |
| v1   | 记忆闭环：`memory-agent` → op → render → 落盘；读通道下钻                                               |
| v2   | `panel/` 只读记忆与会话，写操作走同一 op 通道                                                              |

v0 不含 `memory/` 与 `memory-agent`，L1 先用两份手写 md。

## 10. 待决定

1. **`tools` 枚举标识符清单** —— 需按本机 Copilot CLI 版本核对后固化；同时要产出对应的 `allowRules`。
2. **缓存规模阈值** —— 已知 96 工具命中、167 工具归零，具体分界点**未确认**；工人工具并集的规模上限由它决定。
3. **长历史下角色块累积的影响** —— 已验证 3~4 个角色块不干扰；更长历史**未验证**。
4. **真实强度下的事实维持** —— 已验证：30 条干扰记录 + 6 轮无关对话后仍能按已确认事实产出。真实场景（上百条干扰、连续多轮错误推理）**未验证**。
5. **记忆系统全部内容** —— 见 [memory.md](memory.md)，待重做。
6. **工人输出应该含什么** —— 待重做。
7. **打回后是否自动 rebase** —— 推荐 `planner` 打回时先让 `worker` 把 `task/<taskId>` rebase 到最新 `baseBranch`，再返工。
8. **`session.jsonl` 粒度** —— 推荐只记「用户消息 / worker 产出 / planner 决策」三类，不记 worker 内部每轮工具调用。


## 11. 明确不做

沿用 [collaboration.md](collaboration.md) 的禁止项：不加守护、自愈、单实例锁、限流、重试队列。单人单机，出问题人工可见。
