 

# 代码框架与目录设计

状态：已记录，未实现。

本文件描述 SuperAgent 2.0 的代码分层、目录结构、每个文件的职责与边界。实现前以本文件与 [architecture.md](architecture.md)、[memory.md](memory.md) 为准；三者冲突时先改文档。

## 1. 总原则

- **决策与投递分离。** 四个智能体（`agents/`）只产决策与产出；发消息走 `lark/`，动仓库走 `git/`。
- **执行层只有一层壳。** 智能体本体是 DeepSeek Harness 子进程（官方 SDK `@deepseek-ai/dsh-sdk-client`），本项目不自研 agent 循环，也不实现任何工具。
- **IO 集中在四个包。** 飞书 `lark/`、执行层 `harness/`、git `git/`、记忆 `memory/`。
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
│  ├─ agents/                 四个智能体，与 project.json 的 models key 同名
│  │  ├─ router.ts            项目包工头：新开 vs 并入
│  │  ├─ planner.ts           任务包工头：下一棒 / 提议合并
│  │  ├─ worker.ts            工人：在 worktree 里产出
│  │  ├─ memory-agent.ts      记忆归纳：会话 → L1，L1 → L2
│  │  ├─ tools.ts             角色声明：role → 能力面 / 模型（由 harness/router 兑现）
│  │  └─ prompts/.github/agents/
│  │     ├─ router.md
│  │     ├─ planner.md
│  │     ├─ worker.md
│  │     └─ memory.md
│  ├─ harness/                   不同的harness（后续扩展）
│  │  ├─ router/                 根据全局设置分流到不同的harness。
│  │  └─ dsh/                    DeepSeek Harness 子进程（官方 SDK）
│  │  	 ├─ harness.ts           DeepSeekHarness 实例：launch / provider / model / maxTokens / 生命周期
│  │  	 ├─ session.ts           sessionId 复用（SDK 无 resumeSession；cwd 在握手时固定）
│  │  	 └─ approvals.ts         审批策略写进 profile patch（SDK 无 server→client 请求）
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
| `harness/` | domain                        | agents、flows               |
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
| `index.ts`          | 读两份配置 → 实例化 lark / harness / git / memory / session → 注入端口 → 订阅 bot 事件 → 转 `flows/` | 不写业务判断、不认识任务 |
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
| `ports.ts`       | `LarkPort`、`AgentRuntimePort`、`GitPort`、`MemoryStorePort`、`TranscriptPort`                                        | 不写实现                                  |

### 4.3 lark（通信层）

| 文件            | 实现内容                                                                                                           | 边界                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `client.ts`   | 包飞书 SDK：收事件、发消息、开话题、拉话题历史                                                                     | 不做消息格式、不做路由     |
| `inbound.ts`  | 原始事件 → `InboundMessage`；丢弃非 @bot、非本场地群的消息                                                      | 不判定新任务 / 旧任务      |
| `outbound.ts` | `sendWorkerReport`（`[agentX] 我完成了，交给 agentY。`）、`askUser`、`sendMergeCard`（批准 / 驳回 / 打回） | 不做聚合、不做限流、不重试 |
| `routing.ts`  | `(botAppId, chatId, topicId?) → Coordinates`                                                                    | 不读记忆、不建任务         |

展示句由 `planner` 的决策直接生成，不需要反向解析工人输出。

### 4.4 agents（四个智能体）

| 文件                            | 实现内容                                                                                           | 边界                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `router.ts`                   | 输入入口消息 + 活跃任务清单 → `ProjectDecision`。有 topicId 直接 attach，无 topicId 走 LLM 判定 | 不执行、不建实体、不发消息、不写记忆 |
| `planner.ts`                  | 输入任务 + 工人产出或用户消息 + L1 工作流 → `TaskDecision`。判定完成时产出 `proposeMerge`     | 不亲自产出、不直接调 harness             |
| `worker.ts`                   | 输入指令 + worktree 路径 → 在 worktree 内跑 DSH，收集产出为 `WorkerReport`              | 不合并、不改记忆                     |
| `memory-agent.ts`             | 会话 → `MemoryOp[]`；L1 → L2 `MemoryOp[]`。有工具，走 DSH                            | **不直接写 Markdown**          |
| `tools.ts`                    | 角色能力面声明（DSH 下由 profile 决定，见 §7）；`memory` 角色同样声明                             | 不自实现任何工具                     |
| `prompts/.github/agents/*.md` | 四段角色块，注入当轮 prompt 末尾（见 AGENTS.md「会话模型」）               | 不放凭据、不放渠道信息               |

### 4.5 harness/dsh（DeepSeek Harness 执行层）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `harness.ts` | 组装 `DeepSeekHarness`：`launch{command,args,cwd,env}` + `provider` / `model` / `maxTokens`；一个实例一个 runtime 子进程 | 不做业务判断、不管重试 |
| `session.ts` | `sessionId` 作会话键；`harness.session(id)` 取句柄，未知 id 由运行时惰性创建；通知按会话树收集 | 不实现 resume（SDK 无此 API） |
| `approvals.ts` | 审批策略写在 profile patch 里（SDK 无 server→client 请求，客户端接不到审批） | 不转发审批 |

事件解析（`session.event` / `session.status` / `subagent.*` → 文本 + 工具事件 + `timedOut`）放在 `harness.ts` 内，不单独成文件：SDK 只给这一条流。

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
| `flows/handle-worker-report.ts`  | 工人产出 → `planner` 取下一棒 → 代发 → 记会话                                 | 不修改 L1（归 `memory-agent`） |
| `flows/handle-merge-decision.ts` | 卡片回调 → 批准 / 驳回 / 打回 → 调 `git` → 删或留 worktree → 记会话          | 不自行改判用户选择               |

## 5. 核心端口

```ts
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
- `reasoning`：DSH 侧暂无与 Copilot 7 档一一对应的档位，**未确认**；文档先按「不暴露」处理，需要时再加。
- `tools` 在 DSH 下**不是 per-run 参数**：SDK 握手只带 `cwd` / `provider` / `model` / `maxTokens`，工具面由 profile 决定。角色差异要靠不同 profile（或 patch）实现，`project.json` 的 `tools` 字段 **待定**。
- `memory` 角色**有工具**，与其它三个角色一致；差别只是它必须产出 op。

## 7. 执行层：DeepSeek Harness（官方 SDK）

- 四个角色全部由 DSH 承担，本项目不自研 agent 循环，也不实现任何工具。
- **已核实的 SDK 面**（`@deepseek-ai/dsh-sdk-client@0.0.1-rc.1` + `@deepseek-ai/dsh-sdk-protocol@0.0.1-rc.1` 的 `.d.ts`）：
  - 启动：`launch{command,args,cwd,env,requestTimeoutMs,…}`，子进程惰性启动，一个实例拥有一个 runtime。
  - 握手 `initialize`：只有 `cwd` / `provider` / `model` / `maxTokens` 四项。
  - 每轮 `session/prompt`：`{sessionId, contentBlocks}`。
  - 回程通知：`session.event` / `session.status` / `subagent.started` / `subagent.finished`。
  - 关闭：`shutdown` → stdin-EOF → SIGTERM → SIGKILL。
- **能力面不在协议里。** 工具集、系统提示词、权限/审批、插件、记忆，全部由 runtime 自己的 `cordis.yml`（即 profile）决定。SDK 描述原话：spawn 出来的 runtime 「是一个完整 harness，其组成由自己的 `cordis.yml` 决定」。
- **一个 runtime = 一个 provider + 一个 model + 一个 cwd。** `provider` / `model` 在握手时定死，「作用于 SDK 创建的每个 agent」；`cwd` 记录在会话 header，同样固定。角色或任务需要不同模型、不同 cwd 时，只能是不同 runtime 实例。
- **无 `resumeSession`。** 续接就是复用同一 `sessionId`；未知 id 由运行时惰性创建。
- **无审批通道。** 协议明确「server→client 请求是未使用的功能，服务器从不发送」。审批全放行只能写进 profile patch 的配置层，客户端接不到 `approval/request`。
- **无逐轮取消。** 放弃一轮只能关掉 runtime。
- **profile 的物理形态**（本机实测 `~/.dsh/profiles/desktop/`）：`package.json`（`dsh.profile.bundles` 列插件 + 依赖）、`cordis.yml`（入口，默认 `[]`）、`cordis.patch.yml`（patch 层，按 `id` 覆盖 config / 禁用 / 插入）、pnpm workspace。**插件 = bundle；「注入插件」= 换 profile 或加 patch。**
- **`sdk` profile 的真实组成未确认。** 本机 `~/.dsh/profiles/` 下只有 `desktop`，`sdk` 由 CLI 内置解析；实现时用 `dsh --help` 与实跑确认它组合了哪些 bundle。
- **`--patch` 覆盖层写法未确认。** `cordis.patch.yml` 头部写的是「each bundle …, then cordis.patch.yml, then any `--patch` overlays」，可用来在不复制 node_modules 的前提下禁用用户已装插件；具体禁用语法待实测。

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
| v0   | 打通「@bot → `router` → `planner` → `worker`（DSH）→ 代发」；worktree 建立；合并预演与卡片 |
| v1   | 记忆闭环：`memory-agent` → op → render → 落盘；读通道下钻                                               |
| v2   | `panel/` 只读记忆与会话，写操作走同一 op 通道                                                              |

v0 不含 `memory/` 与 `memory-agent`，L1 先用两份手写 md。

## 10. 待决定

1. **`sdk` profile 的真实组成** —— 它包含哪些 bundle、是否已内建 `dsh-jsonrpc`，需实跑确认。
2. **patch 禁用插件的语法** —— `cordis.patch.yml` 按 `id` 禁用的字段名待实测；这决定「纯净 profile」是不复制 node_modules 就能做到，还是必须自带一份。
3. **op 种类与 id 生成** —— 推荐 4 种 op + 单调序号 id。[memory.md](memory.md) 标为未确认。
4. **打回后是否自动 rebase** —— 推荐 `planner` 打回时先让 `worker` 把 `task/<taskId>` rebase 到最新 `baseBranch`，再返工。
5. **`session.jsonl` 粒度** —— 推荐只记「用户消息 / worker 最终产出 / planner 决策」三类，不记 worker 内部每轮工具调用。

## 11. 明确不做

沿用 [collaboration.md](collaboration.md) 的禁止项：不加守护、自愈、单实例锁、限流、重试队列。单人单机，出问题人工可见。
