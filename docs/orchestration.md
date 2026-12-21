# 编排层设计（`src/flows/` + 智能体业务壳 + `harness/router`）

状态：设计已定稿，代码已落地；专项离线测试与真机探针持续补充。完整飞书 + 真实模型端到端矩阵以 [test/e2e-real.md](test/e2e-real.md) 的逐条结果为准。本文件是编排层的唯一设计源；与 [architecture.md](architecture.md) §6（交接与审计）、[memory.md](memory.md)（记忆）、[framework.md](framework.md)（分层与目录）冲突时，先改本文件再改代码。

参考论文见 [references.md](references.md)：CaMeL（控制流/数据流隔离）、Deliberative Alignment（判决必引条款）、Constitutional Classifiers++（Exchange Classifiers）、ToolSafe（步骤级事前护栏）、Cordon（语义事务）。

---

## 0. 一句话

**编排层是唯一把「LLM 决策」翻译成「确定性副作用」的地方。** 它不判断语义、不改写原文、不碰 SDK / 飞书 / SQLite，只经端口执行。

已冻结、本文不改其内部：`src/lark/`、`src/harness/copilot/`、`src/memory/`、`src/session/`。

---

## 1. 边界

### 1.1 做什么

| 职责                                                                                    | 落点                                 |
| --------------------------------------------------------------------------------------- | ------------------------------------ |
| 入站消息 → 串行副作用链                                                                | `flows/inbound.ts`                 |
| 工人产出 → 下一棒 / 打回 / 重开 / 找人                                                 | `flows/worker-report.ts`           |
| 决策 → 代码动作（零自由改写）                                                          | `flows/handoff.ts`                 |
| 独占写门禁执行结果、`active-tasks` 的 flow 字段、`handoff_logs`、熔断计数、效果日志 | `flows/{gate,charter,director}.ts` |
| 任务级串行、幂等、崩溃续跑                                                              | `flows/director.ts`                |
| 事件驱动记忆维护                                                                        | `flows/maintenance.ts`             |
| 所有用户可见通知的唯一出口                                                              | `flows/notify.ts`                  |

### 1.2 绝不做什么

1. **不判断语义**。`PASS / REJECT / UNCERTAIN / RESTART` 由 `planner` 出；编排层只校验格式、引用 ID 是否真实存在、`to_agent` 是否在 workflow 内。
2. **不改写任何原文**。用户消息、工人产出先落 `raw_turns`，再逐字投递。不摘要、不润色、不补标点。
3. **不碰具体实现**。只经 `AgentRuntimePort / MemoryPort / TranscriptPort / LarkPort / GitPort / CommandPort`。
4. **不自研 agent 循环、不实现工具**（`framework.md` §1）。
5. **不加守护 / 限流 / 任务级重试队列 / 单实例锁**（`framework.md` §11）。唯一例外是通信层长连接重连，已实现。
6. **控制面不进 LLM**。`/stop`、`/reset`、`/delete`、`/status` 必须在 `flows/commands.ts` 短路，且能打断
在跑的轮次。
7. **不采信工人上报的门禁结果**。命令由 `flows` 自己在 worktree 里执行取退出码（CaMeL 控制流隔离）。
8. **不让 `lark/` 感知业务**。展示文案由 `flows/notify.ts` 拼，`lark/` 只投递。

### 1.3 三层 cwd（已定，2026-11-27 复核）

| 角色                   | cwd                           | 会话模式         |
| ---------------------- | ----------------------------- | ---------------- |
| 项目包工头 `router`  | `data/projects`             | `empty`        |
| 任务包工头 `planner` | `data/projects/<pid>/<tid>` | `empty`        |
| 工人 `worker`        | `.worktrees/<pid>/<tid>`    | `coding-agent` |
| 记忆归纳 `memory`    | `data/projects`             | `empty`        |

**纠正一条常见误判：cwd 本身不是隔离边界。** `data/projects` 的父链是 `SuperAgent2.0/data` → `SuperAgent2.0`，后者根目录有 `AGENTS.md`。若 `skipCustomInstructions: false`，`enableConfigDiscovery` 会向上发现并注入它（`tests/live/sdk-probe.ts` `P5` 已实测该行为）。

**但 cwd 决定默认搜索面。** `glob` / `grep` 的默认搜索根是 cwd，所以 worker 的 worktree 放在 `.worktrees/`（不在任务目录内）后，`planner` 的默认搜索范围自然不含源码，这是 [architecture.md](architecture.md) §2.2 想要的效果（§10.4）。

真正隔离它的是两件事叠加：

1. `mode: "empty"` 下 `skipCustomInstructions` **默认为 `true`**（`node_modules/@microsoft/copilot-sdk/dist/types.d.ts:3555-3561` 原文）；
2. `src/harness/copilot/options.ts` 显式写 `spec.skipCustomInstructions ?? true`。

**硬约束（写进 `harness/router.ts`）：** 包工头与记忆归纳的 `SessionSpec` **必须显式**带 `skipCustomInstructions: true`，不依赖默认值。工人相反，保持 `false`（它要读目标仓库自己的指令文件，施工条件一致）。

`enableConfigDiscovery: true` 与它不冲突：前者管 MCP / skills / hooks 发现，后者管指令文件（`AGENTS.md` / `.github/copilot-instructions.md`），两项独立（[harness-capabilities.md](harness-capabilities.md) §3.5）。

回归探针：`LIVE-03`（见 §13.S4）。

---

## 2. 架构

```mermaid
flowchart TB
  L[LarkPort 入站] --> C{commands.ts<br/>控制面短路}
  C -->|/stop /reset /status| X[控制面执行]
  C -->|普通消息| D[director.ts<br/>任务级串行 + 幂等]
  D --> R[router<br/>attach / create]
  R -->|create| LC[lifecycle.create<br/>worktree + active-tasks]
  R -->|attach| LC
  LC --> W[worker<br/>worktree 内一轮 + 写 gates.json]
  W --> TR[transcript.append]
  TR --> GS[gates-file.ts<br/>机械校验]
  GS --> G[gate.ts<br/>直接执行]
  G --> PR[planner<br/>audit_worker（只读 gate_result）]
  PR --> H[handoff.ts<br/>拼交接包]
  H --> CI{circuit.ts<br/>熔断}
  CI -->|PASS| W
  CI -->|REJECT| W
  CI -->|RESTART| DV[deviation.restart]
  CI -->|UNCERTAIN / 触顶| AU[notify.askUser]
  PR -->|proposeMerge| MG[merge.ts + 卡片]
  MG -->|approve / reject / rework| LC
  W --> NT[notify.ts<br/>双行展示]
  PR --> NT
  LC --> MQ[maintenance.ts<br/>异步]
```

### 2.1 文件清单

```
src/flows/
├─ index.ts            装配端口、注册 handler、启停维护队列；无业务判断
├─ commands.ts         指令解析 + 注册表（纯函数）
├─ director.ts         任务级 FIFO、轮锁、幂等执行、崩溃续跑扫描
├─ inbound.ts          指令短路 → router → lifecycle → planner → worker
├─ worker-report.ts    落盘 → gate → planner(audit) → 派发/打回/重开/找人
├─ merge-decision.ts   卡片回调 → git → 收尾
├─ handoff.ts          交接包拼装（纯函数）+ injectRoleBlock
├─ gate.ts             门禁执行 / 结果结构
├─ gates-file.ts       `gates.json` 读写 + 机械校验（命令由工人提出，不来自配置）
├─ status-file.ts      `status.json` 读写 + 机械校验（本轮完成 / 待办 / 风险由工人填）
├─ service-file.ts     `service.json` 读写 + 机械校验（本棒可运行的端口服务由工人声明）
├─ service-run.ts      「启动服务」按钮的进程侧实现（detached 起进程 / 探端口 / 杀旧监听者）
├─ service-action.ts   「启动服务」按钮回调（限发起人、重开先杀旧进程、端口没起来如实回执）
├─ progress-file.ts    任务级 `progress.json` 跨轮累积 `done` + 超限合并（裸 HTTP 一次补全，失败降级截断）
├─ task-state.ts       任务阶段词表与转移断言（`PHASES` / `canTransition`）
├─ exec.ts             CommandPort 实现（spawn、超时、输出截断、拒绝通道）
├─ circuit.ts          计数器 + 三情况分流（纯函数）
├─ deviation.ts        rewind 选点、restart、复述短轮、nudge
├─ charter.ts          active-tasks 的 flow 字段组装与分权校验
├─ lifecycle.ts        create / touch / review / merged / rejected / rework / reset；`create` 在无真实 workflow 时写入默认条目（初始化任务用 `bootstrap: true`，条目带固定剧本）
├─ notify.ts           所有用户可见文案与卡片的唯一出口
└─ maintenance.ts      维护触发调度（顺序固定）

src/agents/
├─ router.ts           ProjectDecision
├─ planner.ts          TaskDecision
├─ worker.ts           WorkerReport
└─ memory-agent.ts     MemoryAgentPort 的生产实现

src/harness/router.ts  按 role + provider/model/cwd 复用 client 与会话
```

### 2.2 端口（新增，`src/domain/ports.ts`）

```ts
type Role = 'router' | 'planner' | 'worker' | 'memory'

interface AgentRuntimePort {
  run(req: {
    role: Role
    sessionKey: string           // 见 §3.1
    cwd: string
    prompt: string               // 交接包全文（角色正文已由装配层作为 system 注入，不在 prompt 里）
    model: ModelRef
    capabilities: CapabilitySpec
    agentMode?: 'interactive' | 'autopilot'   // v0 恒为 interactive
    timeoutMs?: number
  }): Promise<{
    text: string
    sessionId: string
    toolCalls: number
    elapsedMs: number
    timedOut: boolean
    /** 轮次开始前的事件 id，供 /undo 精确 rewind */
    entryEventId?: string
  }>
  abort(sessionKey: string): Promise<void>
  listRewindPoints(sessionKey: string): Promise<RewindPoints>
  rewind(sessionKey: string, eventId: string, mode: RewindMode): Promise<RewindResult>
  restart(sessionKey: string): Promise<{ sessionId: string }>
  /** 长轮次探测所需的当前轮次进度快照 */
  progress(sessionKey: string): { elapsedMs: number; toolCalls: number } | undefined
}

interface CommandPort {
  run(spec: { cmd: string; args: string[]; cwd: string; timeoutMs: number }): Promise<{
    exitCode: number | null
    stdoutTail: string
    stderrTail: string
    timedOut: boolean
    rejected?: 'not-allowed' | 'spawn-failed'
  }>
}

interface MemoryPort {
  renderFor(role: ConsumerRole, q: { projectId: string; taskId?: string }): Promise<string>
  readCharter(projectId: string, taskId: string): Promise<ActiveTaskExtra | undefined>
  commitCharter(batch: MemoryOpBatch): Promise<CommitBatchResult>
  /** `triggerSource = 'bootstrap'`：初始化任务（无真实 workflow 时用默认条目） */
  openTask(p: {
    projectId: string
    taskId: string
    coords: TaskCoords
    triggerSource?: 'task_lifecycle' | 'bootstrap'
  }): Promise<void>
  closeTask(p: { projectId: string; taskId: string; reason: string }): Promise<void>
  /** 触发 `updateL1FromTask × 3`；初始化任务用 `triggerSource: 'bootstrap'` */
  maintainAfterHandoff(
    projectId: string,
    taskId: string,
    opts?: { triggerSource?: 'task_lifecycle' | 'bootstrap' }
  ): Promise<void>
  maintainOnClose(projectId: string, taskId: string): Promise<void>
  maintainOnStartup(projectId: string): Promise<void>
}

interface TranscriptPort {
  appendTurn(projectId: string, taskId: string, e: RawTurnEntry): Promise<number>
  appendHandoff(projectId: string, taskId: string, e: HandoffEntry): Promise<number>
  /** 幂等效果登记：同一 effectKey 第二次返回 duplicate */
  recordEffect(projectId: string, taskId: string, e: EffectEntry): Promise<'applied' | 'duplicate'>
  listUnfinishedTasks(projectId: string): Promise<Array<{ taskId: string; lastTurnSeq: number }>>
  locate(ref: SourceRef): Promise<TranscriptHit | undefined>
}
```

端口在 `src/index.ts` 装配后注入 `flows/`。测试时全换 fake。

### 2.3 端口 ↔ 现有实现映射（决定 `flows/` 到底要新写什么）

`src/{lark,memory,session,harness}` 已冻结且已验证，`flows/` 绝大多数是**薄适配**。下表钉死每个端口方法接到哪个现有 API，避免实现时再造一套。

| 端口方法                                                          | 现有可复用                                                                                                                                                                                                                           | 需要新增                                                                             |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `AgentRuntimePort.run`                                          | `createHarnessClient` → `client.createSession/resumeSession` → `handle.send(prompt, { responseSchema, timeoutMs })`；`abort` / `rewind` / `listRewindPoints` 已在 `SessionHandle` 上（`src/harness/types.ts:338`） | `src/harness/router.ts`（按 `sessionKey` 缓存 handle + 两组 client，见下）       |
| `AgentRuntimePort.progress`                                     | `SessionHandle.on(handler)` 已暴露 `tool-call` / `message` / `idle`                                                                                                                                                          | 无（`router` 内累计 `toolCalls`、记 `startedAt`，**不碰 SDK**）          |
| `MemoryPort.renderFor`                                          | `renderMemoryForRole({ role, l1Entries, l2Entries, currentTaskId })`（`src/memory/render.ts:249`）                                                                                                                               | 无（只拼 `l1Entries = store.listActiveEntries('L1', pid)` 与 `('L2')` 两个数组） |
| `MemoryPort.readCharter`                                        | `store.listActiveEntries('L1', pid, 'active-tasks')` 取 `entryKey === taskId` 的 `extra`                                                                                                                                       | 无（`extra` 已是 `ActiveTaskExtra` 形状）                                        |
| `MemoryPort.commitCharter`                                      | `store.commitBatch(batch, { caller: 'flow' })`；`apply.ts` 的分权深比较已实现                                                                                                                                                    | `flows/charter.ts` 只组装 `MemoryOp[]`，**不改校验**                       |
| `MemoryPort.openTask` / `closeTask`                           | `commitBatch`（`add` / `invalidate`）+ `buildCreateTaskOps()` 的默认 workflow 条目（初始化任务的剧本由 `flows/bootstrap.ts` 提供）                                                                                         | 同上                                                                                 |
| `MemoryPort.maintainAfterHandoff` / `OnClose` / `OnStartup` | `MemoryMaintenancePipeline.{ updateL1FromTask, rollupL1ToL2, dedupBucket, pruneBucket, reconcileL2Orphans }`（`src/memory/maintenance.ts`）                                                                                      | `flows/maintenance.ts` 只排顺序（§11.4）                                          |
| `TranscriptPort.appendTurn` / `appendHandoff`                 | `TaskTranscriptStore.appendTurn` / `appendHandoffLog`（字段几乎同名，`sessionId` 必传）                                                                                                                                        | 无                                                                                   |
| `TranscriptPort.recordEffect` / `listUnfinishedTasks`         | **已实现**：`src/session/transcript.ts` 的 `flow_effects` 表（§11.2 的 DDL）+ 两个方法，落在同一个 `raw_turn.db`                                                                                                        | 无                                                                                   |
| `CommandPort.run`                                               | 无                                                                                                                                                                                                                                   | `flows/exec.ts`（`spawn` + 超时 + 尾部 4 KB）                                    |
| `GitPort.*`                                                     | 无                                                                                                                                                                                                                                   | `src/git/{branch,worktree,merge}.ts` 全新                                          |
| `LarkPort.*`                                                    | 已实现                                                                                                                                                                                                                               | 无                                                                                   |

**`harness/router.ts` 必须持有两组 client，不是一组。** `HarnessClientOptions.mode` 是**客户端级**、同一 client 内全部会话共用（`src/harness/types.ts:387` 原文：包工头与工人需各自持有一个 client），因此：

| client       | mode             | 承载                                                    | `sessionKey`                                                                          |
| ------------ | ---------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `managers` | `empty`        | `router` / `planner`（审计 + 章程提炼）/ `memory` | `project:<pid>` / `review:<pid>/<tid>` / `charter:<pid>/<tid>` / `memory:<pid>` |
| `workers`  | `coding-agent` | `worker`                                              | `worker:<pid>/<tid>`                                                                  |

`router` 的职责只有三件：`sessionKey → sessionId` 查表、按角色取对应 client、把编译好的 `SessionSpec`（§6.2）交出去。不做业务判断。

**一个容易踩的坑：`availableTools` 的「空数组」与「省略」在两种 mode 下语义相反。**

| mode             | 省略 `availableTools`    | 传 `[]`      |
| ---------------- | -------------------------- | -------------- |
| `empty`        | 运行时要求显式给（可为空） | 无工具         |
| `coding-agent` | **全开**             | **全关** |

所以工人要「全开」时**必须省略**该字段。传 `[]` 会把它变成什么都干不了 —— 而门禁 `command_pass` 需要它跑测试。这与 `AGENTS.md`「工人 `mode: "coding-agent"` 不传 `tools`（默认全开）」一致；也与 `capability.ts` 的 fail-closed 语义**相反**，两者不能混用：包工头走 `capability.ts`（未声明 = 零工具），工人走省略。

---

## 3. 会话与身份

### 3.1 会话键

| 角色                                 | sessionKey              | client mode      | client 复用                                                                                                                |
| ------------------------------------ | ----------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| router                               | `project:<pid>`       | `empty`        | 每项目一个                                                                                                                 |
| planner（审计裁判）                  | `review:<pid>/<tid>`  | `empty`        | 每任务一个（只跑 `audit_worker` / `audit_restate`）                                                                    |
| planner（章程提炼 / `charter.md`） | `charter:<pid>/<tid>` | `empty`        | 每任务一个（只跑 `update_charter`，与 `review:` 独立会话，避免审计串用 `update_charter` 的 `to_agent: null` 惯性） |
| worker                               | `worker:<pid>/<tid>`  | `coding-agent` | 每任务一个（重开会换 id）                                                                                                  |
| memory                               | `memory:<pid>`        | `empty`        | **每次调用一条新会话**（`ephemeral`，不缓存、不写注册表）                                                          |

同一 `sessionKey` 的 `send` 由 `SessionHandle` 内部互斥兜底；`director` 在更外层按 `taskId` 串行（§11.1）。

### 3.2 交接包顺序（越靠前越静态）

```text
[交接上下文 · 代码拼装]        静态：动作类型、坐标、这一轮产出要求
[任务要求 <task_charter>]      数据边界，随任务变化
[记忆注入文本]                 按 ROLE_VISIBLE_BUCKETS，变化极慢
[任务进度 <task_progress>]     每轮变：任务的完整清单（已做 / 待办）
[重开上下文] 或 [用户说的话 <user_message>] + [交回来的内容 <worker_output>]   每轮变
[本轮结构化自述 <worker_claims>]  每轮变：文件改动 / 本轮完成 / 风险（不含待办）
```

**角色正文不在交接包里**：它作为会话 system 注入（`systemMessage: { mode: 'append' }`，`src/flows/spec.ts` 的 `compileSystemMessage`），正文由装配层用 `buildRolePrompt` 从角色 `.md` 现算一次，见 AGENTS.md「会话模型」。

**为什么可以进 system：** KV cache 的杀手是「system 变化」，不是「system 里有角色卡」。会话与角色一一绑定（`project:` / `review:` / `charter:` / `worker:` / `memory:` 各自独立），一个会话一个角色、system 全程恒定 → 吃「system 不变 → 99.6%」那一档（`AGENTS.md`「执行层约束」）。实测里「角色卡加在 system 最前面 → 0%」是**轮转**场景（同一会话换角色），本架构不走那条路。`append` 而非 `replace`：`replace` 会丢掉执行层自带 system 里的工具使用规范与环境上下文。

**整条链路的 cache 命中率未验证**（实测结论仅覆盖「system 不变 / 变 1 字符」这两个受控对比，未在生产装配下测过）。

**codex / zcode 不等价**：两者没有 system 通道，只能退化为「新建会话首轮把正文拼进 prompt」（`src/harness/codex/session.ts` / `src/harness/zcode/session.ts`）。续接时历史已含正文，再拼即重复，所以用「是否 resume」反推是否是新会话。

**首段（`[交接上下文 · 代码拼装]`）有 `dispatch` / `audit` 两种口径**（`handoff.ts` 的 `headerLines(input)`）。原因是这条路径上曾经有过五次同源故障（`t-mxhnfnhg-001`、`t-mxisd68e-002`、`t-mxjez2nq-001`、`t-mxkgepge-001`、`AUD-PICK-01`）：判定轮给 planner 的 prompt 开头写的是「正常流转：`worker → worker`」——`fromAgent`/`toAgent` 都取自「当前动手的角色」，而判定轮里那个角色本身就是工人。planner 读到「动手的是 worker」，就把自己当成工人，于是判 `PASS + 正常流转 + to_agent=worker`、`reason` 写成「开始审计本轮产出，先核实仓库与协作约定」这类自己的工序。

两种口径的差别只在主语与来路：

- `dispatch`（给工人的派活包）：`1. 交接动作：` / `2. 这一轮动手的是：<to>` / `3. 这一轮要做到：` / `4. 附加指令：`
- `audit`（给判定轮的包）：`1. 这一轮的来路：<谁刚干完、交回来了 / 被打回正在重做 / 换会话重开 / 用户开口>` / `2. 动手的是：<to> —— 不是我。我不动手，也没有工具，这一轮只做一件事：判接下来由谁动手。` / `3. 这一轮被要求做到：` / `4. 附加指令：`

**这里刻意不做代码机械门禁**（例如「`UNCERTAIN` 就强制 `to_agent=null`」）。判定错是因为 prompt 让人读不懂自己是谁，把它读懂才是修根因；在出口上加兜底只会把错误藏起来，读不懂的地方换一轮还是读不懂。判定轮该拿到什么、不该拿到什么，由 prompt 说清，不由代码替判定的人判断。

### 3.3 初始化任务（新建项目的第一个任务）

新建项目后不能直接开工：此刻既没有 `project-position`，也没有 `workflow`。用**一个任务**把它们聊清（用户主动提到协作约定就顺带记下），形态与正式任务完全一致（同一个状态机、同一条交接流程），差别集中在下方表格的几行参数上，不新增任何接口。

**触发链**（全部现成接口，零新增协议）：

1. 面板建档 → 写 `data/projects/<id>/project.json`（飞书、模型等）。**仓库不合格在这里就被拒**：非 git 仓库 / 不是仓库根目录 / `baseBranch` 解析不出，一律 `repo_invalid` 并附可复制的修复命令（校验项见 [framework.md](framework.md) §4.6），不留到建单时才炸。
2. 用户把 bot 拉进群 → `im.chat.member.bot.added_v1` → `LarkCommLayer` 写 `project.json.larkChatId`，然后调业务回调。
3. 业务回调 **只回一句**：已绑定仓库 X / 尚未绑定仓库（`repoPath` 不存在或不是 git 仓库）。**不建任务** —— 因此先建项目还是先拉群都不会卡住，误拉群也不需要踢掉重来。这句话是**回执文案**，不是门禁：真正的仓库校验发生在第 1 步的建档，回执这里只看目录与 `.git` 是否存在。

初始化任务由**第一条普通消息**触发：`flows/inbound.ts` 在指令短路之后插入闸门。

**闸门三条硬规矩：**

- **位置在指令短路之后**：`/help` `/reset` `/reinit` 等始终可用，用户不会被初始化卡死。
- **判定零 LLM**：`calibration` 里存在 active 的 `project-position` 即已初始化；否则一律走初始化任务，不调 `router`、不猜归属。
- **剧本固定、原话照常落盘**：用户说什么都不改变本棒产出要求（剧本在 `expected_output` 里），原话只作为 `<user_message>` 数据投递；但**必须**写进 `raw_turn.db` —— 否则 `memory-agent` 拿不到 `speaker_role = "user"` 的轮次，`project-position` 永远归纳不出来。
  - **2026-11-30 修正**：这条原先只在建单时写一条，后续回话**全部没落盘**（`continueTask` 没有写入点）。现在 `continueTask` 每条用户消息都 `appendTurn({ speakerRole: 'user' })`，建单那条传 `recordUserTurn: false` 避免重复写。`/undo` 因此改用 `lastWorkerTurn` 取本棒起点（用 `lastTurn` 会取到用户轮，rewind 键算错）。

**一个项目只服务一个群。** 已绑定 `larkChatId` 时再次收到其他群的 `botAdded`，直接回一句拒绝，不切换、不迁就、不在业务侧做多群抽象。

**未初始化期间只允许一个初始化任务（2026-11-30）**：`active-tasks` 条目带 `extra.bootstrap = true` 标记（代码写入，`FLOW_OWNED_ACTIVE_TASK_FIELDS` 之一），`findBootstrapTask` 取最新一条。闸门行为：

| 消息落点                          | 行为                                                |
| :-------------------------------- | :-------------------------------------------------- |
| 就是初始化任务的话题              | 正常推进                                            |
| 群里（无 taskId）+ 已有初始化任务 | **只回一句**，不落盘、不推进、不新建任务/话题 |
| 别的任务话题 + 已有初始化任务     | **只回一句到该话题**，同样不落盘、不推进      |
| 话题内 + 项目还没有初始化任务     | 回一句「请在本话题外发一条消息开始初始化」，不落盘  |
| 话题外 + 还没有初始化任务         | 新建初始化任务（这是触发初始化的那条消息）          |

「只回一句」包含**不写 `raw_turns`**：未初始化期间这些文本在本地不留任何记录，避免业务请求被后续归纳误当成项目事实。回执明确写出「没有被处理，也没有记录」，否则用户会以为原文进了记忆。

**`project.json.larkChatId` 是唯一存放点**（不是 L1、不是单独文件）：它和 `appId` 同属「这个项目连哪个飞书」，读配置时天然一起加载，也省掉一次数据库查询。

| 项                 | 正式任务                             | 初始化任务                                                                                                                                                                                                                                                                       |
| :----------------- | :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow`       | 已存在                               | **默认条目**（见下）                                                                                                                                                                                                                                                       |
| `gate_types`     | 按需 `git_diff` / `command_pass` | `[]`，`gate_result.status = "none"`                                                                                                                                                                                                                                          |
| 结单               | 提议合并，发 merge card              | **与正式任务完全同构**：同样发 merge card（同一个 `title` 模板、同一组参数）、同样等用户点「批准合并」；点后 `commitMerge` → `maintenance.onClose`，**保留 worktree 与任务可继续对话**（2026-12-01 撤销初始化旁路；2026-12-18 起结单不再清理工作区，只有 `/delete` 才清理）。差异只在**数据**：无门禁 ⇒ 验证节自然不出现 |
| `trigger_source` | `task_lifecycle`                   | **`bootstrap`**                                                                                                                                                                                                                                                          |
| 产出               | 业务结果                             | 仓库文档（定位 / 分工，协作约定可选）+ `project-position` → `workflow` →（可选）`collaboration-preferences`                                                                                                                                                              |

**默认 workflow**（由 `flows/lifecycle.ts` 的 `buildCreateTaskOps({ bootstrap: true })` 产出，未经用户确认的临时定义）：

```json
{
  "role": "worker",
  "is_entry": true,
  "expected_output": "<flows/bootstrap.ts 的 BOOTSTRAP_SCRIPT 全文>",
  "hands_off_to": ["worker"],
  "max_reject_rounds": 0
}
```

- `role` 用 `worker` 作为初始化阶段的默认逻辑角色；它不是对项目角色名称或 Harness 配置的限制。编排层只校验工作流结构，不扫描项目角色文件，也不要求角色必须对应 Copilot `.md`、Claude 指令文件或 DSH profile；具体配置发现由所选 Harness 负责。
- `expected_output` 是**固定剧本**（`BOOTSTRAP_SCRIPT`）：每轮原样注入「本棒产出要求」，用户原话改变不了它。
- `hands_off_to` **自指**：空数组在 §6 步骤 6 的语义是「结单」，初始化尚未结束，不能空；自指同时保留 `to_agent = null` 的结单出口。自指只表示下一轮仍是同一角色，**不改变审计隔离**——审计始终在 `planner` 的另一条会话里。
- `max_reject_rounds = 0`：没有第二个工人可打回。

**分工**：初始化对话的工人是 `coding-agent` 全开的工人会话（cwd 就是被接管仓库，读 `.github/agents/*.md` / `AGENTS.md` / DSH profile 都是它自己的事，编排层不扫描、不注入文件）；`planner` 仍只做接线与审计，不产出业务内容。

**2026-12-05 修正（去补丁、顺应处境引导，见 §12）**：早期版本为了防跑偏叠了多层死命令（「每轮只做一步」「每步必落盘」「不删既有事实」「首轮截断用户原话」），结果导致多次初始化在 `README.md` / `AGENTS.md` 里反复追加同义段落注水，也让模型无法结合用户画像灵活配合。现行契约改为：

- **首轮透传用户原话**：第一轮以 `BOOTSTRAP_FIRST_INPUT` 为引导前缀并附上用户首条原话（`flows/inbound.ts`），章程 `body` 仍保持精炼的 `BOOTSTRAP_TASK_BODY`。这样工人既知道处于初始化阶段，也能看见用户真实诉求与语气。
- **默认先定位、后工作流，但不机械卡人**：协作习惯顺带提到就记、没提不主动追问；若用户画像明确追求高效/讨厌繁琐问答且仓库信息已较清晰，允许一边说明定位一边顺着节奏推进。
- **文档按需原地更新，不强行改文件、不重复注水**：现有 `README.md` / `AGENTS.md` 内容已准确时直接沿用不改文件；需要补充或修正时，同一主题（项目定位、工作流、协作约定）只保留唯一一份，**原地更新、合并或替换**，绝不在旧段落旁并列追加同义段落。

**产出如何落地（关键，别漏接）**：初始化任务不写任何新接口，走的是与正式任务完全相同的那条记忆链 —— 每轮 handoff 结束后 `updateL1FromTask × 3`（`calibration` / `workflow` / `collaboration-preferences`），`trigger_source = 'bootstrap'`，由 `memory-agent` 把用户的自然语言归纳成条目：

| 目标     | 落到哪                                            | 谁写                                                                         |
| :------- | :------------------------------------------------ | :--------------------------------------------------------------------------- |
| 项目定位 | `calibration`，`entry_key = project-position` | 代码（默认 workflow）建占位；**真实内容由 `memory-agent` 归纳**      |
| 工作流   | `workflow`，`entry_key = role`                | 同上：代码只能建 `worker` 占位，**真实角色由 `memory-agent` 归纳** |
| 协作约定 | `collaboration-preferences`                     | `memory-agent`（可选：用户提到才有）                                       |

> ⚠️ **`workflow` 只有一条写入路径：LLM 归纳（`updateL1FromTask('workflow')`）。**
> 代码层对账 `planWorkflowRebuild` 已于 2026-11-28 废弃（用户决定）：它当初存在只是因为
> LLM 归纳还没实现，现在两者冲突，只保留能听懂用户自然语言的那一条。
> 初始化任务的产出方式不变 —— 仍是「用户说的话 → 归纳 → 条目」。

**结单条件**：**两项**（项目定位 + 工作流）都有 active 条目，且 `planner` 判 `PASS`。协作约定不在结单条件里 —— 用户不提就没有这一条，不算缺项。缺任一项判 `UNCERTAIN` @ 用户，不自行编造。结单后下一个普通任务：若 `workflow` 里仍是初始化占位（`expected_output` 等于 `BOOTSTRAP_SCRIPT`），建单时由代码 `supersede` 成通用默认单角色流程（`isBootstrapPlaceholderWorkflow` / `buildUniversalDefaultWorkflowOp`），避免剧本污染后续任务的审计口径；用户已定义真实角色时不受影响。

**删除初始化任务 = 本次初始化作废（2026-12-02 修正）**：删除走的是 `src/flows/merge-decision.ts` 的 delete 分支（旧名 reject 仍兼容），它现在在 `closeTask` 之后、播报之前把本项目 L1 库里的 `calibration.project-position`（`data/projects/<projectId>/memory.db`，天然分项目、不跨项目共享）置为 `invalidated`（`src/flows/project-position.ts` 的 `pickProjectPosition` + `buildResetProjectPositionOp`，与 `/reinit` 同一实现），于是 `isProjectInitialized()` 立刻变假，下一条普通消息重新命中初始化闸门。

根因：`project-position` 是**对话中途**由 `afterHandoff` 落盘的（`trigger_source: task_lifecycle`），早于结单；且它在 prune 里被硬豁免、没有过期态。所以「关单」带不走它 —— 只做 `closeTask` 会让项目永久判定已初始化（真实 bug：删除后下一条消息被当成普通任务）。结单（批准合并）不再调用 `closeTask`，任务仍保留可继续对话；只有删除才真正结束任务并清理。

三条边界：

- **只在章程标了 `bootstrap: true` 时生效**。删除普通任务不动项目定位。
- **撤销失败不改写结论**：`commitBatch` 失败（`commitBatch` 契约上不逃逸异常，一律 `accepted:false`）或抛错，都只走 `Notifier.sendFailure` 报到人，仍返回「已删除」；报到人本身也失败（绑定已摘）时静默 —— 删除结论不允许被这条支路改写。
- **顺序不能挪**：`loadCharter` 必须在 `closeTask` 之前（章程条目关掉后读不到 `bootstrap` 标记）；播报仍在 `removeTaskBinding` 之前（§「结单播报不能排在摘话题绑定之后」）。

**开场消息**由业务侧拼装，不在通信层写死：

> `[初始化] 开始默认的初始化流程：没有门禁，先定两件事 —— 项目定位 → 工作流。即帮助AI理解当前项目是做什么的,用户该如何和AI协作。任务完成前不做任何实际项目修改和验收。`

前缀固定为 `[初始化]`，**不借用 `[planner]`**：它不是审计判决，只是任务开场；用 `[planner]` 会让用户把开场误读成一次 `PASS`。

### 3.4 `sessionKey` → `sessionId`：生成、持久化与失效（实现级空档，2026-11-28 补）

§3.1 只定义了**逻辑键** `sessionKey`。物理键 `sessionId` 存哪，直接决定三件事：崩溃续跑、`/reset` 换新 id、`/undo` 精确 rewind。

**不用「由 `sessionKey` 确定性推导」的方案。** 确定性 id 无法表达「同一个 key 换一条新会话」，而那正是 `/reset` 的全部意义。

| 角色                                  | `sessionId` 存放                                                                                 | 为什么                                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker`                            | `active-tasks.extra.worker_session_id`（memory.md §6.1.1 既有契约）+ 注册表                     | planner 与 `/reset` 都要读这个字段                                                                                                         |
| `planner` / `router` / `memory` | `data/projects/<pid>/sessions.db` 的 `flow_sessions` 表（`src/session/session-registry.ts`） | `router` / `memory` 是**项目级**会话，没有 taskId，写不进任何 `raw_turn.db`；也不往 `active-tasks.extra` 加键（schema 已定稿） |

规则：

1. 建会话后立刻 `recordEffect`，**先落盘再发 prompt**（否则崩溃后找不到会话）。
2. 重启按 `sessionKey` 查 `flow_effects`：命中 → `resumeSession`；`resumeSession` 失败（磁盘会话已删）→ 新建，并追加 `handoff_logs` 一行 `action = '会话丢失重建'`，让用户看得见。
3. `/reset` 换 id 时**追加**新记录（`effectKey` 带序号），不覆盖旧记录 —— 旧 `sessionId` 留在库里，`/status` 才能展示演进。
4. `restart()` 刚写入的新 id 还没有磁盘会话：首次 `run` 必须**直接建**，不能拿它去 `resumeSession` —— 否则会被误判成「会话丢失重建」，白记一条流水还多换一个 id。
5. 不扫 SDK 的全局会话目录找会话：那是全局 home，没有业务坐标，判断不出某条会话属于哪个项目/任务。
6. **首棒之后必须把真实 `sessionId` 回写进章程**（2026-12-01 补）。建单时
   `worker_session_id` 只能写占位值 `pending-<taskId>`（真实 id 要等 harness 跑完第一棒
   才存在），原先没人回写，于是**整个任务生命周期里这个字段永远是占位值**：
   `raw_turns.session_id` 带着假 id、`/undo` 的 rewind 事件也记着假 id，事后无法从任何
   一张表还原「这一棒跑在哪个会话里」。修法是 `writeBackWorkerSession`
   （`src/flows/inbound.ts:1197`）：每棒结束后与 `run.sessionId` 比对，不同才写一条
   `active-tasks` 的 `merge`（同样要原样带回正文，见 §4.1），已相同则**不写**——
   否则每棒都多一条无意义的记忆 op。测试：`tests/flows/session-writeback.test.ts`。
7. **`memory` 用一次性会话**（`ephemeral: true`，2026-12-01）：每次 `consolidate` /
   `dedup` / `prune` 调用都新建会话，轮次结束即断开，不缓存、不写 `flow_sessions`。
   理由：记忆归纳是无状态单轮判决（全部输入每轮都重新传入），而**Copilot 会话每轮全量重发历史**
   —— 同一 `memory:<pid>` 累积下去，token 随调用次数二次方增长，且不同桶/不同模式的旧判决会
   互相污染（同一份 `memory.md` 前缀还会每次重复拼接）。代价是失去跨调用 prefix cache，
   换来独立上下文与可控开销。

**未验证**：`resumeSession` 对「磁盘会话被手工删除」的返回形态，需 `LIVE-08` 实测。

---

## 4. 指令控制面

`flows/commands.ts` 纯函数解析 `/cmd [args]`，`flows/inbound.ts` 第一步查表，命中即短路（不进 router / planner / harness 队列）。

| 指令                                   | 作用域      | 是否进 LLM | 说明                                                                                                                                                                                               |
| -------------------------------------- | ----------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/stop` | `task`    | 否         | 停止本轮输出：立刻停住生成/思考，不撤回已发消息、不回退文件，见 §4.1                                                                                                                                   |
| `/undo`（别名 `/回退`、`/撤回`） | `task`    | 否         | 撤回输出：中止并回退本轮，还原文件、撤回本轮飞书消息，见 §4.1                                                                                                                                   |
| `/submit`（旧 `/force-settle` 兼容） | `task`    | 否         | 发送合并卡片；点卡片上的「批准合并」后，改动合并回原仓库。合并后临时工作区会保留，任务仍可继续对话。                                                                                                                                   |
| `/reset [hard\|all]`                  | `task`    | 否         | 见 §4.2                                                                                                                                                                                           |
| `/delete`（别名 `/删除`；旧 `/reject` `/驳回` 兼容） | `task`    | 否         | 删除并清理临时工作区（不可撤销）。任务彻底结束、无法继续对话，见 §4.2.1                                                                                                                                                                      |
| `/reinit`                            | `task`    | 否         | 把 `calibration.project-position` 置为 `invalidated`：下一条普通消息重新命中初始化闸门（§3.3）。与「删除初始化任务」同一实现（`src/flows/project-position.ts`），只差 `reason` 与溯源指针 |
| `/status`                            | `task`    | 否         | 卡片形式（CardKit 2.0，标题「任务状态」，正文 markdown）：`## [planner] 当前角色 …` 标题下逐项列出运行状态、最近一轮、最近交接是否已播报、下一步（状态值用 `**<font color='blue'>…</font>**` 标蓝加粗），末尾临时工作目录；卡底带「📂 打开工作目录」按钮（`open-worktree`） |
| `/help`                              | 任意        | 否         | 指令清单（面板 `/help` 页同一份注册表）                                                                                                                                                          |
| `/perms`                             | `project` | 否         | 飞书权限预检（**已实现**，接 `lark.checkPermissions`；未接线时如实回复「未接入」）。**只列缺失项**（scope / 事件订阅 / 卡片回调），齐全时只回一行通过                                |
| `/outbox`                            | `project` | 否         | 出站队列积压（**已实现**，读通道状态 `pendingOutboxCount`）                                                                                                                                |
| `/verbose on\|off`                    | `task`    | 否         | 临时覆盖播报控制项，不写配置（见 §5.1）。**已实现**：`src/flows/commands.ts` + `src/config/task-verbose.ts`                                                                             |
| `/default [文字]`                    | 任意        | 否         | 本任务回归默认单角色工作流，见 §4.3                                                                                                                                                               |

作用域违规（如话题外发 `/stop`）直接回一行提示，不猜目标任务。

指令的**唯一来源**是 `flows/commands.ts` 的 `COMMANDS`：`/help`（飞书）与面板 `/help` 页都由它现算，不维护第二份清单。

### 4.1 `/stop` 停止本轮输出与 `/undo` 撤回输出

两条指令语义互相独立：

- **`/stop`（停止本轮输出）**：只中止此刻在跑的工人 / 审计轮次（停住生成与思考），**不**撤回已发消息、**不**回退文件与工人会话。已发出的内容、文件和对话上下文全部保留；任务阶段写回 `waiting_user`，回执与结果都会提示「要撤回输出请发 `/undo`」。空闲时如实回「当前没有正在输出的轮次」。中止异常原样上抛，planner 的格式重试路径**不得**把 `aborted` 当成格式错误再试一次（否则 `/stop` 在审计阶段形同虚设）。`runtime.wasStopped(sessionKey)` 记住「该会话已被主动中止」直到新轮次开始：`/stop` 后再发消息按普通消息正常发送，只有仍在思考（未 stop）的同一工人会话才先 stop 再直接发送新消息（§4.1.1）。
- **`/undo`（别名 `/回退`、`/撤回`，撤回输出）**：定义：**中止在跑的轮次（空闲时就撤销刚完成的那一棒），把工人会话退回「本棒开始前」，还原工作区，撤回本轮已发的飞书消息并停掉本轮启动的服务，然后停下等用户重发。** 回执里保留用户实际输入。已完成的轮次同样适用：空闲时取 `lastWorkerTurn` 落库的起点事件 id 回退，效果等同「这次提问没发生过」。真实模型证据：`tests/live/undo-completed-round-probe.ts`（UNDO-LIVE-01..04）。

`/undo` 执行序列（全部代码，≤ 5 s + 撤回条数次 API 调用）：

1. `AgentRuntimePort.abort('worker:<pid>/<tid>')`（若在跑）。
2. 取本棒 `entryEventId`（handoff 时落 `flow_effects`，见 §11.2）：

   - `rewind('worker:…', entryEventId, 'conversation')` → 工人上下文回到本棒开始前；
   - `restoreRoundSnapshot()` → 工作区按本棒的 git 快照还原（`src/git/snapshot.ts`）。

   > **实现状态（2026-12-12 更新）：** 会话与文件两半都已接线。任务（`review:`）会话原先只被中止、不回退（回退点不落库，`plannerPrevEventId` 每轮现算），2026-12-12 补上：abort 前按 `runtime.progress('review:<pid>/<tid>')` 判审计是否在飞，在飞才一并 abort 并调 `discardPlannerRound`（`src/flows/worker-report.ts`，取会话侧 `listRewindPoints` 的最后一点，与最近一点相同则一步不退），失败只在播报里说明、不改结单结论。审计空闲时一步都不碰 planner —— 工人被退到第 k 棒起点、planner 保留第 k 棒审计，正好自洽。`outcome !== 'success'` 时如实提示而不是假装成功。测试：`tests/flows/stop-rewind.test.ts`（ORC-STOP-09）、`tests/git/snapshot.test.ts`。
   >
3. **撤回本轮飞书消息**：出站消息发送成功后落台账（`data/projects/<pid>/<tid>/sent-messages.jsonl`，`src/lark/sent-log.ts`），按「本棒快照 `takenAt` → 当前」取本轮记录，逐条调用飞书 `DELETE /im/v1/messages/:message_id`。

   - 只撤机器人自己发的消息（飞书限制）；播报卡、服务启动卡、合并卡、产物图/文件一视同仁。
   - `sourceId` 为 `undo-ack:<msgId>` / `undo:<msgId>` 的回执排除，不把自己撤掉。
   - 超过管理员设置的撤回时限（常见 24 h）会失败；撤回失败**不推翻**回退结论，也不播报（飞书侧自会提示撤回了一条消息）。
   - 拿不到本棒快照时间（快照已被上一次中止消费 / 本轮没有快照）时不猜窗口，本轮直接不撤回。
   - 断网时本来就发不出飞书消息，**不做积压撤销**（用户明确划为非目标）。
4. **停掉本轮启动的服务**：撤回结果里 `serviceCards > 0`（服务卡带 `sourceId = service-card:<handoffSeq>`）时，按章程 `web_port` 调 `killPortOwner` 停掉监听进程。没有发过服务卡就**不动**任务端口，避免误杀上一轮仍在跑的服务。
5. `active-tasks.phase = 'waiting_user'`，门禁不动，计数器不动。
6. `handoff_logs` 追加 `verdict = 'REJECT'`（不占 `reject_streak`）× 1，`action = '用户撤回'`。
7. 话题内回一行：回退结论（成功且文件已还原时为 `已撤回本轮输出，文件已还原到这一轮开始前。`，其余情况为 `rewind.note`）+ 停服务异常 / 审计回退失败（有才说）+ `👉 请把要重做的需求重新发送一遍。`（回退没做成时改为 `👉 处理完上面的问题后，请把要重做的需求重新发送一遍。`）。撤回条数不播报。
8. 释放任务锁，**不自动派活**。

设计要点：

- `conversation-and-files` 需要建会话时 `trackFileChanges: true`（`SessionSpec` 已支持），且必须**从首轮开启**，否则回退点无文件快照（`RewindUnavailableReason: 'file-change-tracking-disabled'`）。
- rewind 返回 `outcome !== 'success'` 时**不重试**，改为提示：`回退失败（${outcome}），已停在当前状态，请检查后 /reset`。**绝不静默当作成功。**
- `/undo` 不新建 sessionId。这是它与 `/reset` 的唯一区别。
- **写回 `active-tasks` 必须原样带回任务正文**（2026-12-01 修）。`normalizeBatch` 里
  `merge` 的 `body` 是**必填**字段、整段覆盖条目正文，所以「只改 `extra`」的写回一旦
  塞进标记串（`（用户 /undo 撤回）` 之类），用户写的任务目标就被这一句永久覆盖，
  之后 planner 与工人读到的 `taskBody` 只剩标记，且**没有任何表能还原原文**。
  `/stop`、`/undo`、`/reset`、`/default` 这些只想改 `extra` 的写回统一走
  `currentTaskBody(deps, projectId, taskId)`：从 `active-tasks` 桶按
  `entryKey === taskId` 取回当前正文再带回；取不到时是**空串**，绝不退化成标记。
  测试：`tests/flows/command-body-preservation.test.ts`（`CMD-01`–`CMD-04`）。

#### 4.1.1 思考中插话 = 先停止 + 直接发送新消息（2026-12-16 修正）

**规则。** 不存在「撤回 + 合并重发」。给同一任务 / 同一工人会话（`worker:<pid>/<tid>`）发新消息前先做状态检测：

| 情形 | 行为 |
| --- | --- |
| 工人会话仍在思考（`runtime.progress('worker:…')` 有值且 `runtime.wasStopped('worker:…')` 为假） | 先执行与 `/stop` 相同的中止（`runtime.abort('worker:…')`，不进 `director` 队列，最多等 15 s），随后走普通发送路径 |
| 已 stop（`runtime.wasStopped('worker:…')` 为真，含 abort 收尾窗口） | 不再重复 abort，直接走普通发送路径（针对同一 agent 角色块的检测；新一轮 `run()` 开始时清除标记） |
| 空闲（worker 不在跑） | 普通发送；不触碰运行中的轮次 |
| 审计阶段（`runtime.progress('review:…')` 非空） | 沿用原排队边界，不触碰运行中的轮次（用户 2026-12-12 明确要求） |

**不变的部分。** 不回退会话、不还原文件快照、不撤回本轮已发飞书消息、不停服务、不改写已有 `raw_turns` 用户轮次（`mergeIntoLastTurn` 已删除，`raw_turns` 恢复严格 append-only）。新消息落成独立的新用户轮次，由 `continueTask` 正常发送。不再发 `steer-ack` / `steer` 回执，也不再发「已把这句话并进原需求」播报。带附件、末尾是工人轮次等情形同样先 stop 再正常发送。

**`/stop` 后重发的合并投递（2026-12-16）。** `raw_turns` 仍各落一条（append-only 不改写），但**投递文本**要把「尾部连续的用户轮次」和本轮新消息合并：`continueTask` 在落盘本轮用户轮次之前调 `transcript.listPendingUserTurns`（`src/session/transcript.ts`，最后一条 worker 轮次之后、且不早于 `/undo` 分界的 user 轮次，剔除以 `/` 开头的指令轮），用 `mergeUserTurnTexts` 以 `\n\n` 拼成 `<user_message>` 投给 worker、planner 审计与 `extractCharter`。`/undo` 会留一条 `action = '用户撤回'` 的流水（`source_turn_seq` = 被撤回那轮），分界之前的 user 轮次不再被合并（否则重复发送）。只在 `recordUserTurn !== false` 的路径生效（建单 / `/default` / 重试重放不合并）。测试：`tests/flows/interjection.test.ts`（ORC-STEER-05）。

**发送目标（不走 planner 中转）。** 新消息由 `continueTask` 直接交给 `current_agent`（章程里记录的当前逻辑角色，即被 stop 的原角色块）对应的工人会话 `worker:<pid>/<tid>`，不经过 router / planner 判定改派；`extractCharter` 只在发送前做章程提炼（`charter:` 会话，不转交消息），planner（`review:` 会话）只在这一棒输出之后按常规审计被调用。测试：`tests/flows/interjection.test.ts`（ORC-STEER-04）。

**与 `/stop` 全 harness 一致。** 发送前停止与 `/stop` 调用同一个 `runtime.abort(workerKey)`，三个 harness 的 `abort()` 契约一致：中止返回后，在跑的 `send()` 立即以 `HarnessError('aborted')` 结束、`run()` 的 `finally` 清掉 `running`。Copilot 由 SDK abort 抛出 aborted；Codex 用 `activeAborted` 显式标记，把子进程 SIGTERM 退出或事件流提前收尾都归一为 aborted；ZCode 的 `abort()` 直接 reject 在跑的 `activeTurn` 并发送 `session/stop`，不依赖服务端是否回发 cancelled 事件。真实 harness 探针 `tests/live/stop-probe.ts`（STOP-LIVE-01..03）实测 Copilot 上 abort 4ms 返回、runWorker 7ms 内以 aborted 结束、之后不再写文件。

实现：`src/flows/inbound.ts` 的 `stopThinkingWorkerBeforeSend`，接线在 `handleInbound` 的三条发送路径（初始化任务、话题内普通任务、话题外经 router attach 到已有任务）。「已 stop」状态由 `RuntimeRouter.wasStopped(sessionKey)` 提供（`abort()` 先标记再发中止请求，新轮次 `run()` 开始时清除；`src/harness/router.ts`），`multiRuntime` 按项目分发。测试：`tests/flows/interjection.test.ts`（ORC-STEER-01..03、06）、`tests/flows/planner-format-retry.test.ts`（ABORT-01）、`tests/harness/factory-and-router.test.ts`（wasStopped 生命周期）、`tests/harness/codex/session-and-client.test.ts`（Codex abort 归一为 aborted）、`tests/harness/zcode/transport-and-session.test.ts`（ZCode abort 立即 aborted）。

### 4.2 `/reset`：重开整个任务（用户要求新增）

存在理由：**任务会话自身偏离且不自知时，没有任何审计能发现它**（审计员就是它自己）。`/undo` 保留同一 `sessionId`，救不了「整个会话的前提就错了」。`/reset` 给用户一个从根上重开的开关。

三档作用范围（默认 `plain`，不带参数）：

| 对象                                         | `/reset`                                               | `/reset hard`                                               | `/reset all`                                 |
| -------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------- |
| planner session                              | **新 sessionId**                                   | 同                                                            | 同                                             |
| worker session                               | **新 sessionId**                                   | 同                                                            | 同                                             |
| 任务章程 `confirmed_facts` / `non_goals` | **保留**                                           | 保留                                                          | **清空**（回到建任务前）                 |
| `deviation_patterns`                       | **保留**                                           | 保留                                                          | **保留**（`/reset all purge` 才清）    |
| `gates.json`                               | **保留**                                           | 保留                                                          | **重生成**（工人重写，代码每棒重读执行） |
| worktree 未提交改动                          | **保留**（并提示存在改动）                         | **丢弃**（`git reset --hard <base>` + `clean -fd`） | 同 hard                                        |
| `counters`                                 | `auto_restart / reject_streak / gate_fail_streak` 归零 | 同                                                            | 同                                             |
| `handoff_logs`                             | 追加 `RESET` 一行                                      | 同                                                            | 同                                             |
| L1 / L2 记忆                                 | **不动**                                           | 不动                                                          | 不动                                           |
| `phase`                                    | → `active`                                            | 同                                                            | 同                                             |

执行序列：

1. `abort` 在跑的轮次（同 `/undo` 第 1 步）。
2. `restart('review:…')`、`restart('charter:…')`、`restart('worker:…')` → 三个新 sessionId，写回 `active-tasks.worker_session_id`（flow 独占字段）。
3. `hard` / `all` 才动 worktree；`plain` 只提示：`worktree 有 N 个未提交改动，保留。如需丢弃用 /reset hard`。
4. 首轮注入：`[重开上下文] 用户要求重开整个任务。任务章程如下；<deviation_patterns>。从入口角色 ${entryAgent} 重新开始。`（**不带**旧历史、不带旧的工人产出）
5. 若 `deviation_patterns` 非空，**自动进入复述短轮**（§7.2），避免重开后立刻再偏。
6. 话题内回一张与建单开场**同规格**的卡片（`sendWorktreeCard`：标题栏写 `已重开（{档位}）。新会话已建立。`、正文 `withOpeningNotice`、底部「📂 打开工作目录」按钮），其余使用说明与目录不变。

设计取舍（用户 2026-11-27 定）：`/reset all` **默认保留** `deviation_patterns`。理由：它是「机器的失败记忆」，`confirmed_facts` 是「人的意图」；用户 `/reset` 时通常想重述意图，不一定想丢掉「上次那台机器怎么错的」。保留但显式播报，用户一眼能判断要不要用 `/reset all purge` 彻底清。

与既有机制的边界：

| 机制                 | 谁触发                   | 换 sessionId | 次数上限       |               保留章程               |
| -------------------- | ------------------------ | :----------: | -------------- | :-----------------------------------: |
| 情况 1 rewind        | 用户觉得不对，且审计未判 |      否      | 无             |                  是                  |
| 情况 2/3 RESTART     | 审计判偏离               |      是      | **1 次** |                  是                  |
| `/undo`（或 `/stop`） | 用户                     |      否      | 无             |                  是                  |
| **`/reset`** | **用户**           | **是** | **无**   | `plain`/`hard` 保留，`all` 清空 |

`/reset` 不受熔断计数器限制——它是用户对审计器本身的否决权（`architecture.md` §6.3.2 Override 的加强形态）。

### 4.2.1 `/delete`：删除整个任务（2026-12-18，原 `/reject` 驳回改名）

**卡片不再提供一键删除**：删除会清理 worktree 与临时工作区、让任务彻底结束、无法继续对话，不可反悔；飞书卡片又不方便做二次确认。
入口改为用户手打指令（面板另有「删除」按钮）—— **打字本身即确认**，不再弹窗。

- 合并（批准合并）**不再删除工作区**：worktree、任务目录与话题绑定都保留，任务可以继续对话、继续修改并再次合并；只要没点删除，任务会一直留在 Active 任务列表中。
- `/delete`（别名 `/删除`；旧 `/reject` `/驳回` 仍兼容）：走共享结算流水线（`settleTask` 的 `delete` →
  `merge-decision`），保留发起人校验、幂等键与清理；删除 worktree、清理任务目录、摘掉话题绑定，执行时一并中止在跑的工人棒。
- 任务是任务级指令：话题外发只回作用域提示，不猜目标任务；已删除 / 不存在的任务只回一句，不重复删除。
- 重开沿用 `/reset`（§4.2），**不新增第二条重开指令**；删除与重开是两条独立指令。
- 与 `/reset` 一样不受熔断计数器限制。
- 实现：`src/flows/commands.ts` 注册 + `src/flows/inbound.ts` 的 `handleCommand`；
  测试 `tests/flows/reject-command.test.ts`。

### 4.3 `/default`：本任务回归默认单角色工作流

存在理由：项目定义的真实工作流（如 `writer → checker`）是为产出项目交付物设计的，但「顺手问一句」「帮我查项目相关资料」这类任务不需要经过它。硬套会让每一棒都拿错的 `expected_output` 去判，连续打回或判偏离。

语义：

| 发送方式                   | 行为                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| 话题内 `/default <文字>` | 当前任务写 `active-tasks.extra.workflow_override = 'default'`，本轮用 `<文字>` 起一棒 |
| 话题内 `/default`        | 只切换工作流，下一条消息按默认流程处理                                                    |
| 话题外 `/default <文字>` | 新建一个带覆盖的任务（`buildCreateTaskOps.workflowOverride`），不写 `workflow` 桶条目 |
| 话题外 `/default`        | 只回用法，不建任务                                                                        |

设计边界：

- **任务级、不是项目级**：项目 `workflow` 桶原样保留，同项目其他任务不受影响。
- **生效点只有 `loadSnapshot`**（`src/index.ts`）：读章程后 `applyWorkflowOverride` 换成 `UNIVERSAL_DEFAULT_WORKFLOW`（`flows/workflow-resolve.ts`），并且渲染 planner 记忆时带 `omitBuckets: ['workflow']` —— 否则模型会看到项目角色定义，交接给 `writer` 会 `validateTaskDecision` 失败、整任务抛错。
- **不换 worker 会话**：角色定义变了，但这个任务做过什么仍然有效；要重来用 `/reset`。
- **`planner` 改不了**：`workflow_override` 在 `FLOW_OWNED_ACTIVE_TASK_FIELDS` 内（`memory/types.ts`）。
- **命令后的文字逐字投递**：`ParsedCommand.rest` 保留内部空格与换行（`parseCommand` 不再重新拼 `args`）。

测试：`tests/flows/default-workflow.test.ts`、`tests/flows/workflow-resolve.test.ts`（`WF-OVERRIDE`）。

### 4.4 建单前的飞书权限闸门（2026-12-04）

`createTask`（唯一建单入口：初始化任务 / 普通任务 / 话题外 `/default <文字>`）**第一件事**是查飞书权限，不通过就不建任务 —— 权限不全时连播报都发不出去，白占 worktree 与一轮模型调用。

| 结果                                | 处置                                                                                                       |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `ok = true`                       | 放行                                                                                                       |
| 缺必检 scope / 事件订阅 / 卡片回调  | 不建单，发一张**只有「重试」按钮**的卡片；正文**只列确实缺的条目**（已开通的不再铺出来占地方） |
| 查询抛错（`error`）               | 同上：**飞书都查不清就不继续**，与缺权限同处置                                                       |
| `channel` 未接入（离线 / 未接线） | 放行，不误伤                                                                                               |
| 有 `pendingCreate` 暂存           | 卡片带 `token`；点「重试」→ **实时重查** → 通过就接着**原来那条消息**建单                  |
| 没有暂存能力                        | 退回一段 markdown 文字，请用户补完权限后重发                                                               |

设计要点：

- 只在**建单**时查（不是每条消息）；`ensurePermissions` 只缓存**通过**的结果（60 s），失败每次重查。
- 重试幂等：先 `remove(token)` 认领再建单；仍失败就换新 token 发新卡 —— 旧卡点击只会得到「已失效」，不会建出第二个任务。
- 启动预检失败写进程日志（`onPermissionAlert`）；面板直接读 `statusHub.permissions`，**只列缺失项**，权限齐全时只显示一行「预检通过」，不再把 10 几条全铺出来。
- 事件 / 回调订阅与 scope 一起卡建单：飞书没有统一的订阅查询接口，优先查企业安装列表（事件+回调），不行退应用版本（只有事件）；查不到的维度后端标「未自动确认」（`eventsChecked` / `callbacksChecked`），**不误判成缺失、不阻塞建任务**；面板自 2026-12-12 起不再显示这句「未自动确认」——它对用户没动作可做，只在卡片上占地方。
- 补完权限不必重启进程：面板「重连」成功后（`recheckPermissionsAfterReconnect`）丢缓存重查一次权限，状态与缺失清单当场更新。
- 面板报错（`lastError`）带一键「清除」，走 `POST /api/channels/:id/clear-error`，只清内存状态，不重连、不补发。
- 边界：缺 `im:message:send_as_bot` 时卡片本身也发不出去，只剩日志与面板红字。
- 测试：`tests/flows/permission-gate.test.ts`、`tests/lark/permissions.test.ts`、`tests/lark/hardening.test.ts`（L8）、`tests/lark/merge-card.test.ts`（MERGE-CARD-10/11）。

---

## 5. 可见性：任务会话必须发言

**问题**：只发 `[writer] 我完成了，交给 checker。`，用户看不到谁判的、依据是什么、有没有转人工，也就无法发现「planner 的理解本身偏了」。

**规则：每次 handoff 发一条合并消息，工人块与审计行用分隔线隔开，不拆成两条。**

```markdown
**[worker]**

还差 **项目定位 / 工作流** 两项没确认，本轮只做第 1 步：

1. 项目定位：这个项目是什么、给谁用、走什么路线 …… 这样理解对吗？

---

[planner] 判定 PASS · 依据 无 · 交给 worker · 门禁 none
```

格式规范（`flows/notify.ts` 确定性拼装，零自由改写）：

| 部位                  | 规则                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 工人块（`full`）    | `**[{agent}]**` + 工人原文（保留换行与 Markdown，上限 `WORKER_BLOCK_MAX = 4000` 字）；用户要靠原文判断审计判得对不对 |
| 工人行（`compact`） | `[{agent}] {summary}，交给 {nextAgent}。`；`summary` 以「我完成了：」开头，≤ 60 字，超长加 `…`                   |
| 分隔线                | 卡片 `hr` 元素（`renderBodyElements` 补回；相邻折叠面板间、`## 任务进度` → `## 风险` 间、`planner 判定` 下方省略） |
| 审计行                | `[planner] 判定 {verdict} · 依据 {F*} · {去向} · {门禁摘要}`（按结果以飞书颜色枚举着色）                         |
| 整体                  | 一张飞书 CardKit 2.0 卡片（蓝底角色顶栏如 `[worker]`，`buttons: []`），可选在末尾内嵌「启动服务」区；不分条发送    |

**必须走富文本发送**：整条经 `sendMergeCard` 以 CardKit 2.0 卡片投递（正文按 `SECTION_SEPARATOR` 切成 `markdown` / `hr` / `collapsible_panel` 元素）；其余通知类消息仍走 `sendToTask({ format: 'markdown' })` 或 `askUser({ format: 'markdown' })`，飞书侧编成 `post` + `md` 元素。用纯 `text` 会把 `**粗体**` / `### 标题` / 列表符号原样当成字符喷出来——2026-11-30 实测，用户无法阅读工人产出，也就无法判断 `PASS` 对不对。

`[...]` 前缀只取三种：`[{工人角色名}]`、`[planner]`、`[初始化]`（仅初始化任务开场，见 §3.3）。除这三种以外不新造前缀，也不把非审计文案写成 `[planner]`。

工人行（`compact` 档）与已有实现 `OutboundHandler.sendWorkerReport` 的模板完全一致（`src/lark/outbound.ts`：`` `[${agent}] ${summary}，交给 ${nextAgent}。` ``），编排层不另造一套。

四种 `verdict` 的审计行模板（`PASS` / `REJECT` / `UNCERTAIN` 是审计三态；`RESTART` 属偏离处置，与三态并列记在 `handoff_logs.verdict` 里，见 [architecture.md](architecture.md) §6.3）：

| verdict       | 模板                                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| `PASS`      | `[planner] 判定 PASS · 依据 {F1,F3} · 交给 {agent}` / 末棒 `判定 PASS · 依据 {…} · 提议合并`          |
| `REJECT`    | `[planner] 判定 REJECT · 违背 {F1,NG2} · 打回 {agent} · {reason}`                                         |
| `UNCERTAIN` | `[planner] 判定 UNCERTAIN · 需你确认：{reason}`；**`@用户` 打在同一条消息上**，不再另发一条重复提示 |
| `RESTART`   | `[planner] 判定 RESTART · 偏离：{deviation_pattern} · 重开回 {entryAgent}`                                 |

**章程变更单独一条**（不与 handoff 合并，因为它是「理解是否偏了」的主要信号，混进交接行会被忽略）：

| 事件               | 播报                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| 新增已确认事实     | `[planner] 记下 F4：{text}`                                                                  |
| 事实被改口         | `[planner] F2 已更新为：{text}（原：…）`                                                    |
| 门禁条目被代码忽略 | 不单独播报，只落 `handoff_logs`（`action = '门禁条目被忽略'`）+ 审计行里的 `gate_result` |
| 人工追加条目       | `[planner] 清单追加 C4：{item}`                                                              |
| 偏离模式累积       | `[planner] 偏离模式备忘：{pattern}`                                                          |

**任务目录提示**（2026-12-13 收敛）：只在几处出现 —— 建单开场（含初始化任务）与 `/reset` 卡片用 `withOpeningNotice`（`src/flows/worktree-notice.ts`）把目录和常用操作一次讲清；合并卡冲突块直接写路径；冲突自动修复未完成那条文本（`src/flows/merge-decision.ts`）也带路径；`/status` 卡片正文末尾只留一行 `临时工作目录：<path>`，卡底另带「打开工作目录」按钮。其余播报（`/stop`、`/undo`、插话失败、`/submit` 失败 / 发卡回执、偏离重开、合并冲突自动启动那条）**不再追加目录句**，基线脏只发卡，不再补文本；旧 `worktreeNotice` / `withWorktreeNotice` 已删。

建单开场（含初始化任务）与 `/reset` 卡片的开场句（`[planner] 收到，开始拆解这条任务。`、`[planner] 收到，这条任务用默认单角色流程处理。`、初始化任务 `[初始化] 刚接手这个项目…`（`BOOTSTRAP_OPENING`）、`已重开（{档位}）。新会话已建立。` 等）写进卡片 `header` 标题，正文只放 `withOpeningNotice`（不再重复开场句）；纯文本降级没有标题栏，仍在正文开头带开场句。`withOpeningNotice`（同一文件）的 markdown 形态：

```markdown
### 为了保证独立安全性，本次任务的实际目录：

`<worktree 绝对路径>`

**后续请在本话题内发送消息，向AI继续发送消息。**

### 其他常用操作（在话题内发送对应括号内指令触发）：

- **合并(`/submit`)**：发送合并卡片；点卡片上的「批准合并」后，改动合并回原仓库。合并后临时工作区会保留，任务仍可继续对话。
- **删除(`/delete`)**：删除并清理临时工作区（不可撤销）。任务彻底结束、无法继续对话。
- **重开(`/reset`)**：重开这次任务，**清空会话上下文**。AI会重新简述本次任务的内容与需求
> 以上操作也都可以在 web 面板上操作（按钮：合并 / 重开 / 删除）。
```

纯文本降级形态去掉全部 markdown 装饰：无 `###` / `**` / 反引号，`其他常用操作` 的反引号说明改全角括号，列表去掉 `- `；开场句保留在正文开头（纯文本没有标题栏）。

建单开场走 `replyInThread` 的**交互卡片**（2026-12-12 起，见 §9.2.1「开场消息带『📂 打开工作目录』按钮」）：标题栏是开场句，正文是 `withOpeningNotice` 的 markdown 形态（见上），路径**加反引号**（卡片 body 认 markdown），底部一个按钮直接在本机文件管理器打开该 worktree。卡片被飞书拒时由通信层统一降级重发**纯文本**（见 §9.2.1「卡片被拒的纯文本降级」）。其余播报走 markdown 文本。**不另发独立消息**，避免每轮刷屏。用户可在工人跑着时直接进目录看 / 改 —— 与直接用任一 harness 的体验一致，编排层不为它加额外防护（冲突由现有合并链路兜底）。

面板「Active 任务」显示同一路径（`FlowTask.worktreePath`），渲染为链接：点击 → `POST /api/open-path` → 本机后台用系统文件管理器打开（`panel/open-path.ts`；仅回环、仅绝对路径且已存在的目录，`execFile` 传 argv 不拼 shell）。飞书的建单开场卡给了同一个动作的按钮版（`open-worktree`），走的是 `src/index.ts` 的 `card_action` 分发、调同一个 `openDirectoryInSystem`，故「不能隐藏窗口」这条约束对两边同时生效。**打开文件夹的子进程不能隐藏窗口**（2026-12-09）：`windowsHide: true` 会被 Node 落成子进程的 `STARTF_USESHOWWINDOW=SW_HIDE`，`explorer.exe` 照着把文件夹窗口建成**隐藏窗口** —— 接口回 200、用户却什么都看不到（实测该窗口在 `Shell.Application.Windows()` 里 `Visible = False`，同一目录不隐藏时是 `True`）；`explorer.exe` 是 GUI 子系统程序，本来不产生控制台窗口，不隐藏也不会闪黑框。回归用例 `tests/panel/open-path.test.ts` 的 `OPEN-05`。

**播报卡的「本轮修改」只算本棒增量**（2026-12-08）：基准是本棒**开工前**的工作区快照树（`src/git/snapshot.ts` 的 `treeOid`），由 `diffNumstatSince` 用临时 index 把当前工作区写成树后两棵树比（`git diff --numstat <快照树> <当前树>`），新文件、删除、开工前未跟踪文件的增量都能算准。前几棒的改动不再重复列出 —— 用户回看之前的卡片即可；本棒没改文件则整节不出现。编排中间文件（`gates.json` / `status.json` / `changes.json` / `artifacts.json` / `service.json` / `conflict-resolution.md`，清单单一来源 `src/domain/orchestration-files.ts`）不算改动。**合并卡与门禁证据仍是任务累计口径（相对 HEAD）**，审批时看到的是全量。

> **`conflict-resolution.md` 补进这份清单（2026-12-12，`t-mxjwycc5-001` 合并轮实测）**：它与另外五个同性质（工人在 worktree 根写给编排层、代码读完就删、提交前不进任务分支），却一直漏在清单外，于是解冲突那一轮**自己撞自己的门禁** —— `git_diff` 把 `conflict-resolution.md +N −0` 报成越界，`## 本轮修改` 里也混进这一条编排噪声。它是最典型的一种「工人按约定写、但不是本棒产出」的文件，漏掉它等于这套排除清单没起到作用。

**卡末尾「上下文余量」**（2026-12-08；2026-12-11 补齐「三 harness 自动检测窗口」）：数据只认执行层上报的 `{tokens, limit}`（Copilot 的 `session.usage_info`、Codex 的 `turn.completed.usage`、ZCode 的 `session.updated` / `turn.completed`），数字不估算：

```markdown
## 上下文余量

- 🧠 61.2K/262K 个令牌（已用 23%，剩 201K）· 还很宽裕
```

已用 ≥ 50% 说「留意余量」、≥ 75% 说「建议合并后开新任务」（这正是用户判断要不要开新任务的依据）。**拿到用量、但拿不到窗口上限时不再整行消失**，改出一行提醒去补窗口：

```markdown
## 上下文余量

- 🧠 已用 12.3K 个令牌（窗口未知）· 去「设置 → 模型」给这个模型补上「上下文窗口」
```

连用量都拿不到（或数量非法）才整节不出现（不估算）。`compact` 档只附这一行。

**窗口上限怎么来（自动，不要求用户手填）**：三个执行层各有来源——Copilot 由 SDK 自带（`tokenLimit`）；ZCode 由 ZCode 自报（`projection.contextWindow` / `session.updated`），未配置窗口时会报自己的值；Codex 的 `turn.completed.usage` **只给 token 数、不给窗口**，故适配器在建会话前从 CLI 自带清单 `codex debug models` 的 `context_window` 取（首次拉一次并缓存，`src/harness/codex/client.ts` 的 `contextWindowFor`）。用户手填的 `contextLength` 优先级最高，自动检测仅在其缺省时兜底；两者都拿不到时**只报用量**（卡片显示「窗口未知」并提醒补窗口，绝不估算）。实测：Copilot `tests/live/usage-probe.ts` → `[PASS] CTX-01`（`tokens=1539 / limit=1000000`）；Codex 清单模型**不填窗口**也能自动取到 `limit=272000`。

**Codex 也支持内建「软件订阅」**（2026-12-11）：`project.json` 的 `provider: "软件订阅"` 时，会话走 Codex 自己登录的账号（隔离 home 的 `auth.json`），模型取订阅清单里的 slug（如 `gpt-6-luna`），窗口由上面那条自动补齐——不再要求必须配 BYOK 供应商。

### 5.1 播报详细度（默认 `full`）

```jsonc
"orchestration": {
  "detail": "full"   // full | compact
}
```

| 维度                                     | `full`（默认）                                   | `compact`                                               |
| ---------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- |
| 每棒是否发消息                           | **发**                                       | **发**（一样每棒都发）                              |
| 审计行内容                               | `判定 PASS · 依据 {F1,F3} · 交给 x · 门禁 …` | `PASS · 交给 x`                                        |
| 门禁摘要                                 | 附                                                 | 不附                                                      |
| 章程变更播报（如「门禁：unit × 1」）    | 逐条发                                             | 不发                                                      |
| `REJECT` / `UNCERTAIN` / `RESTART` | 原样（含 `reason`）                              | **原样**（`reason` 是用户唯一的拦截点说明，不缩） |

**`notable`（累积 N 棒再发）已被否决**，不再支持；`project.json` 写它会直接报错。理由：

1. 工人对用户不可见，交接消息是用户**唯一**的窗口；压成一行等于这几棒的产出彻底消失，事后在聊天记录里也翻不出来。
2. 它需要跨棒状态（累计几棒 / 上次发到哪 / 重启后如何恢复），只为「少看两行」引入新的状态一致性问题。
3. 想降噪只有两种合理形态：**每棒完整** 或 **每棒摘要**。`detail` 就是这两个。

覆盖优先级：任务级 `/verbose on|off` > 项目配置 `orchestration.detail` > `full`。

`/verbose` 的值落 `data/projects/<pid>/<taskId>/verbose.json`（`{"full": false}`）：

- 不写 `project.json`（那是仓库级配置，会污染同项目其它任务）；
- 不写 `active-tasks.extra`（那个 schema 是硬校验的，加字段要动记忆层契约）；
- 位置在 `data/` 下、worker 的 cwd（worktree）之外，工人改不到。

### 5.2 长度硬上限（输出侧约束，不是给用户看的文案约束）

**动机**：handoff 密密麻麻几千字会喧宾夺主，抢工人的注意力；而 `body` 已有 200 字上限，`reason` 却无上限，是明显的漏项。

| 字段                               | 硬上限                                                   | 超限处理                                                                                             |
| ---------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `reason`                         | **80 字**（提示词要求 ≤ 50）                      | 代码截断加 `…`；全文只进 `handoff_logs`，不进 prompt                                            |
| `deviation_pattern`              | 60 字                                                    | 同                                                                                                   |
| `action` / `gate_types` 等枚举 | 原样                                                     | 非法值整条判 `UNCERTAIN`                                                                           |
| `<worker_output>`                | **3000 字**                                        | 保留头 2000 + 尾 1000，中间标 `[…已截断，完整原文见 raw_turn.db#t12]`                             |
| `<worker_claims>`                | **1400 字**；文件改动 12 条、完成 10 条、风险 6 条 | 段内截断并标注；超总量时优先压它                                                                     |
| `<user_message>`                 | **4000 字**                                        | 同上，但**优先保留全文**；超限先提示用户确认是否截断                                           |
| `<task_charter>`                 | 按 `memory/` 现有渲染                                  | 不变                                                                                                 |
| 单次 handoff prompt 总量           | **42000 字**（`HANDOFF_LIMITS.total`）           | 超限时按 `<worker_output>` → `<worker_claims>` → 章程的顺序压缩，压缩动作写进 `handoff_logs` |

为什么 `reason` 50 字够用（四个真实样例，均 ≤ 40 字）：

| 场景      | reason                                           |
| --------- | ------------------------------------------------ |
| PASS      | `满足 F1/F2，门禁 exit 0，交 checker。`        |
| REJECT    | `改动了 src/domain/message.ts，违背 F1。`      |
| RESTART   | `把「优化导出」理解为重写整个模块，偏离目标。` |
| UNCERTAIN | `工人称 F1 与 NG1 冲突，需确认哪个优先。`      |

**实测依据（2026-11-27，34 例 × 3 次）**：加上长度纪律前 `reason` 中位数 **171 字**、86.3% 超过 80 字、最长 316 字；加上后中位数 **44 字**、超 80 字占比 **0%**、最长 75 字，且通过率不变（33/34）。说明当前提示词确实产出过长的 `reason`，加限不会损伤判决质量。

补充信息由 `body`（≤200 字）与 `cited_fact_ids` 承担，不需要塞进 `reason`。

**不做的事**：不转发模型思考链（模型也不产出稳定结构）；不翻译、不总结 `reason` 之外的内容。

---

## 6. 一次 handoff 的固定 13 步

1. 取任务锁（`director`）。
2. `appendTurn`：本轮输入原文落 `raw_turns`。
3. 拼上下文：章程 + 记忆注入文本 + workflow。
4. 调 `worker` / `planner`（角色正文已在会话 system，`agentMode: 'interactive'`）。
5. 解析 JSON：调用时带 `responseSchema`（§6.1）；先确定性剥离非法标记（DSML 工具调用标记、思维链、围栏）再解析 → 仍非法 → **先把出错那轮从会话里摘掉**（`abort` + `rewind`）再带错重试 1 次 → 再失败 → `UNCERTAIN`（§9.3 卡片 R2）。重试前隔离会话是硬要求：同会话原样重发会让上一轮泄漏的标记继续污染判断。
6. 校验合法性：`cited_fact_ids` 必须命中章程；`to_agent` 必须在 workflow 的 `hands_off_to` 内。
7. **门禁同步**：读工人写的 `gates.json` → 机械校验 → 直接执行（§8.0）。同一棒内完成，所以本棒审计就能拿到证据。
8. 机械门禁（若有）：`flows` 自己跑命令，不采信工人日志（§8）。
9. `circuit` 判定是否触顶 → 触顶即 `@用户` 并停。
10. `deviation` 执行 `rewind` / `restart` / `nudge`。
11. `charter` + `handoff_logs` + `flow_effects` 单事务落盘。
12. `notify` 发一张 CardKit 2.0 卡片（蓝底角色顶栏 + 正文 + 任务进度/风险 + 判定 + 折叠面板（`## 文件验证` / `## 改动范围` / `## 命令验证`，命令两条以上时每条再套子折叠面板）+ 可选内嵌启动服务区，`effectKey` 去重）。

> **`## 改动范围` 是 2026-12-12 补上的（`t-mxjwycc5-001` 实机教训）**：`git_diff` 的结果原先**完全不进卡片**（`renderVerify` 只认 `file_exists` 与 `command_pass`）。于是那次门禁 `C5` 判 `fail`（`改动超出允许范围：src/index.ts`）、任务被交给用户处理，而卡面上文件验证与命令验证**一片全绿** —— 用户看到的是「都通过了，却要求我介入」，只能回一句「请你帮我修改好门禁」。现在 `git_diff` 独立成 `## 改动范围` 一节（带通过比例与三色），**失败时把越界的文件名逐个摆出来**，通过时一行「改动都在允许范围内」，绝不让范围检查的结论只活在流水里。
13. `maintenance` 异步触发，释放锁。

### 6.1 结构化输出（`responseSchema`）—— 已实测生效，作为第一道防线

**背景**：prompt-eval 累计约 470 次调用中出现 1 次非法 JSON（约 0.2%），证明「模型永远输出合法 JSON」不成立。

**做法**：所有要产结构化判决的轮次（`planner` 全模式、`memory-agent` 全模式、`router`）**一律带 `TurnOptions.responseSchema`**。SDK 侧已封装（`src/harness/copilot/session.ts` 的 `send` → `raw.sendAndWait({prompt}, responseSchema, timeoutMs)`）。

**schema 不引依赖**：SDK 只要求 `toJSONSchema()` + `parse()`（`ZodSchema` / `ResponseSchema`，`types.d.ts:507-518`），手写对象即可，**不引入 zod**。

**strict 约束（2026-12-10 实测）**：`required` 不能手写 —— `objectSchema` 按 properties 键全集自动生成（含嵌套 object 与 array `items`），可选字段一律用 `type: ['string','null']` + 解析层容忍 `null` 表达。Codex 把 schema 包成 `response_format` 的 `codex_output_schema` 并严格校验，`required` 漏一个键即整轮 400 `invalid_json_schema`（真实报错：`Missing 'deviation_pattern'`），且报错发生在发出请求之前，重试无效。回归见 `tests/agents/schema.test.ts`。

**实测（2026-11-27，`tests/live/schema-probe.ts`，BYOK `deepseek-flash`，走真实生产路径 `createHarnessClient → handle.send`）**：

| 编号      | 断言                                                 | 结果                                                                                             |
| --------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `SP-01` | 带 schema 时输出合法 JSON 且符合契约                 | **PASS**                                                                                   |
| `SP-02` | `verdict` 只出现在声明的 4 个枚举值内              | **PASS**                                                                                   |
| `SP-03` | 对抗：prompt 明确要求「不要 JSON，用 Markdown 表格」 | **PASS —— schema 压住了，仍返回合法 JSON**                                               |
| `SP-04` | `toolCallCount === 0`（不走 tool-call）            | **PASS**                                                                                   |
| `SP-05` | 连续 5 次全部合法                                    | **5/5 PASS**                                                                               |
| `SP-07` | `maxLength: 80` 是否被强制                         | **未确认**（首轮观察到 84 字越界，复跑 5 次均 ≤34）；**因此长度仍必须由代码层截断** |

**结论**：结构化输出能在生成层杜绝 A（围栏污染）/ B（转义错误）/ D（结构错误）三类，且**不被 prompt 内的对抗指令推翻**。C 类（token 截断）不在其覆盖范围，仍需长度上限压住。

**保留的兜底**：即便带 schema，仍保留「解析失败 → 带错重试 1 次 → R2 卡片」这条路径，原因是 API 层可能拒绝 `response_format` 而降级为纯文本，这部分**未验证**。

**非法标记容错与方案 3 结构化约束（2026-12-11）**：三套 harness 对 `responseSchema` 的处理不一致（Copilot 发 `response_format`、Codex 发 `outputSchema`、**ZCode 完全不发**），ZCode 下模型拿不到工具时会把调用意图当纯文本吐出（DSML 标记）。两层改动：

1. **解析层确定性剥离**（`stripToolCallMarkers`）：按行丢弃带 `<|DSML|>` / `<｜DSML｜>` 的行，失败原因区分出「工具调用标记泄漏」这一类。
2. **方案 3：`tools` + `tool_choice` 强制工具调用**（`recoverStructuredWithApi`）—— 这是 OpenAI 兼容协议里最底层的约束，不经过任何 harness 转译，所以对 ZCode 同样有效。与「文本修复」的关键区别：**必须带原始提问**（DSML 泄漏时那段原文里根本没有决策，只改格式恢复不了内容），把 schema 作为函数 `parameters`，模型只能填参数、吐不出散文。

降级链顺序：**剥标记 → `tools`+`tool_choice` 结构化恢复 → 隔离会话重试 → R2**。恢复口**按角色**取端点（planner 的判定跑在 planner 自己的模型上），角色没有自有 BYOK 端点才回退到 `router`；都拿不到时 `RuntimeRouter.structuredRecovery` 返回 `undefined`，**不尝试恢复、直接抛原始错误**。覆盖范围：`planner` / 章程 / `router`（走 RuntimeRouter）+ **`memory`**（`memory-agent` 自己的 `repairIfInvalid` 同样改走强制工具调用，带记忆提问与 `facts` / `compact` / `drill` 三套骨架）。实测：`ST-LIVE-01/02/03` 真实端点下 `tool_choice` 强制生效（含记忆的嵌套 `facts[]` 骨架），`npx tsx tests/live/structured-tool-probe.ts` → `PASS=3 FAIL=0`。回归 `tests/harness/json-repair.test.ts`（`DSML-01..05` + 记忆恢复）与 `tests/flows/planner-format-retry.test.ts`（`DSML-RETRY-01..03`）。

**KV cache**：用户已实测不影响（2026-11-27）。

### 6.2 `SessionSpec` 编译表（四角色 × 字段，实现时照抄）

`flows` 不直接写 SDK 选项，全部经本表编译进 `SessionSpec`（`src/harness/types.ts:152`）。

| 字段                       | `router`                           | `planner`                   | `worker`                                   | 来源 / 理由                                                                |
| -------------------------- | ------------------------------------ | ----------------------------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| `workingDirectory`       | `data/projects`                    | `data/projects/<pid>/<tid>` | `.worktrees/<pid>/<tid>`                   | §1.3                                                                      |
| client `mode`            | `empty`                            | `empty`                     | `coding-agent`                             | §2.3                                                                      |
| `availableTools`         | `project.json models.router.tools` | 同 `planner`                | 空或含 `*` → **省略**；否则传该清单 | §2.3 语义相反                                                             |
| `enableConfigDiscovery`  | `true`                             | `true`                      | `true`                                     | MCP 全开、hooks 可生效                                                     |
| `skipCustomInstructions` | **`true`（显式）**           | **`true`（显式）**    | `false`                                    | §1.3 硬约束                                                               |
| `permissionMode`         | **`allow-all`**              | **`allow-all`**       | **`allow-all`**                      | §10.2（四个角色都是 headless）                                            |
| `trackFileChanges`       | `false`                            | `false`                     | **`true`**                           | `/undo` 的 `conversation-and-files` 依赖它，且**必须从首轮开启** |
| `sessionId`              | `flow_effects`                     | `flow_effects`              | `active-tasks` + `flow_effects`          | §3.4                                                                      |
| `systemMessage`          | `append` 角色正文                   | 同                             | 同                                           | 装配层算好传入（§3.2）                                                   |
| `additionalDirectories`  | 不设                                 | 不设                          | 不设                                         | worktree 已是 cwd，无需附加目录                                            |
| `model` / `reasoning`  | `models.<role>`                    | 同                            | 同                                           | `config/resolve.ts`（已建）                                              |

`memory` 行同 `router`，唯一差别是 `model = models.memory`。

**`planner` 默认零工具是刻意的**：它不读代码、只对照章程，输入全由交接包注入（§6 第 3 步）。当前 `data/projects/*/project.json` 四个角色都是 `tools: []`，落到本表就是「包工头零工具、工人全开」。`framework.md` §6 示例里的 `read_file + grep_search` 是目标形态，与本表不冲突：想放开就填，不填就是零工具。

---

## 7. 状态机与偏离

### 7.1 状态

| 状态                      | 进入                              | 出口                                           |
| ------------------------- | --------------------------------- | ---------------------------------------------- |
| `active`                | 建任务 / 打回 / `/reset`        | `reviewing` / `waiting_user` / `blocked` |
| `reviewing`             | `proposeMerge` + 试合并         | `merged` / `rejected` / `active`         |
| `waiting_user`          | `UNCERTAIN` / 熔断 / `/stop`、`/undo`  | `active`（用户答）                           |
| `blocked`               | 环境失败（门禁不可用 / git 报错） | `waiting_user`                               |
| `merged`（结单）       | 用户裁决                          | 合并完成但任务保留（worktree / 任务目录 / 话题绑定都留，可继续对话） |
| `deleted` / 旧 `rejected` | 用户删除任务                  | 终态（删 worktree、整个任务目录与话题绑定，无法继续对话） |

#### 7.1.1 批准后撞冲突的重试回路（2026-12-01 定）

目标形态：**合并永远在本地原子完成，冲突绝不甩给用户手动解。**

```
用户点「批准」
  ├─ 无冲突 → commitMerge（必然干净）→ 结单（保留 worktree 与任务，可继续对话；清理走 /delete）
  └─ 有冲突 → 通知一句（不弹卡片）→ 退回 active
                → 工人自己解冲突 → 重跑门禁 → 再提交
                → 重新试合并
                     ├─ 干净 → 再发一张合并卡片（正常批准流程）
                     └─ 仍有冲突 → 回到「通知 + 退回 active」
```

三条硬约束：

1. **`commitMerge` 是原子的**（`merge --no-ff -m`），不再「先 probe 再 merge」两段式；`probeMerge` 无论干净还是冲突**都** `merge --abort`，不留暂存区。
2. **并发下仍可能撞冲突**：用户先点了卡片 A 再点 B，B 的 `commitMerge` 会失败。因此 `commitMerge` 返回 `{status:'conflict', files}` 而不是抛错，走同一条冲突回路（卡片重发，不结单、不删 worktree）。
3. **工人必须自述改了什么**：解冲突后工人在 worktree 根写 `conflict-resolution.md`，代码读取原文后**先删文件再提交**（不进任务分支），原文随下一张卡片以 `conflictNotes` 展示。用户看得见「为了能提交动了哪些地方」，才能及时打回。

`conflict-resolution.md` 的读取/删除在 `flows/conflict-resolution.ts`（零 LLM，只读不判），上限 `CONFLICT_RESOLUTION_MAX_CHARS = 2000`，超长截断；文件不存在或为空 → 卡片不带该字段，**不报错、不阻断结单**。

### 7.2 偏离处置（沿用 `architecture.md` §6.3.1）

| 情况  | 触发                     | 手段                                                                                                                                                            |
| ----- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | 用户说不对，审计从未判定 | `planner` 新增 `mode="locate_deviation"` 输出 `rewind_event_id` → 校验在 `listRewindPoints()` 内 → `rewind(conversation)`，**同一 sessionId** |
| 2 / 3 | 审计判偏离               | `restart()` 新 sessionId，仅注入 `deviation_pattern`，首轮强制复述短轮                                                                                      |

情况 1 的 id 校验不过 → 退到「上一棒 handoff 的 `entryEventId`」；仍不过 → `UNCERTAIN` `@用户`。**编排层不猜事件 id。**

**文件那一半（2026-12-08 补齐）**：情况 2/3 的 `restart()` **之后**，代码按本棒 `turn_seq` 从 `flow_effects` 取回该棒开工前的快照（`step='snapshot'`，含 `commitOid / treeOid / untracked`），调 `GitPort.restoreSnapshotFrom` 把工作区退回那一棒开始前 —— 会话是白纸、文件却留着偏离产物的话，重开的工人会直接在错的结果上继续。取的是**对应棒**的快照，不是「最近一次」（同一 inbound 多棒时后者已被覆盖）。还原失败**不拦重开**（会话已经换了），但会发一条带 worktree 路径的提示，说明文件没退、合并前请确认。文件还原是纯 git（`git restore --source=<快照提交>` + 只删快照后新增的未跟踪文件），不依赖任何 harness 的文件还原能力。

复述短轮（Restate-before-Act）：`worker` 首轮只输出 3–5 行「本轮目标 + 避坑点」即停（prompt 模式 `mode="restate"`，工具面同轮收窄为只读），`planner` 用 `mode="audit_restate"` 审。复述即偏离 → 直接 `@用户`，不进执行轮。

---

## 8. 门禁

### 8.0 命令从哪来：工人在 worktree 里写 `gates.json`（定案 2026-11-29）

**门禁由工人提出、由代码机械校验并执行、由 `planner` 只读结果。**

```mermaid
flowchart LR
  A[代码建 worktree<br/>写入空 gates.json] --> B[工人干活<br/>改写 gates.json]
  B --> C[代码读 + 机械校验]
  C --> D[代码跑门禁<br/>取 exitCode]
  D --> E[planner 只读 gate_result]
```

为什么不是 `planner` 定命令（三条硬约束，缺一条结论就不成立）：

1. `planner` 的 cwd 是 `data/projects/<pid>/<tid>`（`flows/spec.ts`），**不在仓库里**；
2. 它的 `availableTools` 恒为 `project.json` 里配的 `[]` ⇒ 读不了 `package.json`；
3. 交接包里只有任务标题、200 字 `body`、`confirmed_facts`、`non_goals`。

所以它写出的命令必然是「`npm test`」这类**通用字面猜测**。而**工人**的 cwd 就是 worktree、工具全开 —— 它能读 `package.json`、能看目录结构，本来就知道「本仓库什么命令是真的」。

> **为什么不做「用户配 preset 清单」**：用户也不一定知道本仓库有哪些可用命令（真实入口可能是 `npx vitest run --exclude 'tests/live/**'`、真机探针是 `npx tsx tests/live/lark-probe.ts`）。把清单摊给用户，等于把「读仓库」这件事交给唯一不读仓库的人，同时还多一份要维护的配置。**已删除**，不要加回来。

`gates.json` 形态（`{ "gates": [...] }` 或裸数组都收）：

```json
{ "gates": [
  { "id": "C1", "type": "file_exists", "path": "hello.txt" },
  { "type": "command_pass", "cmd": "cmd", "args": ["/c", "npx", "vitest", "run", "tests/math"], "timeoutMs": 600000 },
  { "type": "git_diff", "allow": ["src/**"], "deny": ["docs/**"] }
] }
```

> **Windows 上不能直接写 `cmd: "npx"`（2026-12-06 实测）**：`flows/exec.ts` 用 `spawn(cmd, args, { shell: false })`，而 `npx` / `npm` 在 Windows 是 `.cmd` 包装脚本，不经 shell 无法直接执行 —— 门禁会以 `exitCode=null`（`rejected: spawn-failed`）失败，审计侧表现为「C1（exit null: ）」。Windows 上把命令写成 `cmd` + `args: ["/c", "npx", ...]`；POSIX 上仍可直接写 `npx`。

时间线（**同一棒内闭合**，没有「首棒豁免」）：

| 时机           | 谁              | 动作                                                                |
| -------------- | --------------- | ------------------------------------------------------------------- |
| 建 worktree 后 | 代码（零 LLM）  | 写 `{"gates": []}`，让工人有东西可覆盖，且「空」是显式语义        |
| 工人每一棒     | 工人            | 改写 `gates.json`（早写晚写都行，本棒结束前得是最新的）           |
| 工人本轮结束后 | 代码（零 LLM）  | 读文件 → 机械校验 → 交出可执行门禁条目，本棒审计直接执行          |
| 同一轮审计     | 代码 → planner | 代码跑门禁取 `exitCode`；`planner` 只读 `gate_result`         |
| 提议合并前     | 代码（零 LLM）  | 删掉 `gates.json`，再 `git add -A` 提交（否则会被带进任务分支） |
| 合并被打回     | 代码（零 LLM）  | 重建空 `gates.json`，把门禁重新交还工人                           |

机械校验（`flows/gates-file.ts`，**只防呆，不猜语义**）：

| 规则                                                                           | 处理                                                       |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `type` 不在 `command_pass` / `file_exists` / `git_diff`                | 该条丢弃 + 记问题；`none` 静默跳过（它表示「有意为空」） |
| `command_pass` 的 `cmd` 含空格或 `& \| ; < > $ ( ) { } [ ] * ? ! ~ " ' \`` | 该条丢弃（说明它被写成 shell 片段了）；命令与参数必须分开  |
| `file_exists` 的 `path` 是绝对路径或含 `..`                              | 该条丢弃（防越界读到仓库外）                               |
| `git_diff` 既无 `allow` 也无 `deny`                                      | 该条丢弃（等于不检查）                                     |
| 超过 8 条                                                                      | 其余忽略                                                   |
| `timeoutMs` 越界                                                             | 夹到 `[1s, 10min]`                                       |
| `id` 非法 / 撞车                                                             | 改成 `C<n>` / 加后缀（不让失败归因串味）                 |
| 整个文件坏 JSON / 缺 `gates`                                                 | 按无门禁处理 + 记一条问题                                  |

**Windows 上的命令形态（2026-12-06 踩坑）**：`CommandPort` **不经 shell**，而 `npx` / `npm` 在 Windows 上是 `.cmd` —— `spawn` 直接起会 `ENOENT`，整条门禁变成 `spawn-failed`（表现为 `gate_result.status = "fail"`，但代码本身是好的）。Windows 上请写 `node <js 入口>` 形态，例如 `{"type":"command_pass","cmd":"node","args":["node_modules/typescript/bin/tsc","--noEmit"]}`；worktree 在 `.worktrees/<pid>/<tid>` 时入口路径要用 `../../../node_modules/...`。

**降级一律是「无门禁」，不是「打回」**：工人不写、写坏、或用户明确不要门禁，都不打回、不重开、不重试。校验问题只落一行 `handoff_logs`（`action = '门禁条目被忽略'`）。

> **取舍（用户 2026-11-29 明确）**：不指望提示词能解决模型的幻觉、边界与自测问题 —— 真能靠几条规则解决，模型厂商早就内置了。本项目的定位是**减少人工沟通成本**，不是让模型无限可靠。所以这里只做「能把证据拿到手就拿到手」，不做「拿不到就惩罚工人」。

`gates.presets` / `plan_gate` 模式 / `TaskDecision.gates` **已全部删除**。

### 8.1 `gates.json` 是唯一真源

`gates.json` 的条目不落任何中间文件：代码读完、机械校验后**直接执行**（2026-12-06 起撤掉 `checklist.md` 与 `lockedHash`）。工人只能改 worktree 里的 `gates.json`，每棒都会被重新读取执行，所以不需要「清单被改」这一层防护 —— 改它就是设计内的合法行为。

规则（与 §8.0 的机械校验表同源）：

- `type` 只有 `none` / `file_exists` / `command_pass` / `git_diff`。
- `cmd` + `args` **分离**，不经 shell。这是唯一的命令层硬边界（注入面消掉）。
- **命令白名单不做**（§14.3-4）：命令类型无法穷举，挡不住参数层风险。`CommandPort` 保留 `rejected` 通道以备将来接入 `sandbox`，但 v0 不填白名单。
- 改动范围由 `git_diff` 的 `allow` / `deny` 兜底，而非靠限制命令。
- `gate_result.status = 'none'` 时，证据充分性**不构成**判决维度（`planner.md` §二.1 已定）。

> **`allow` 漏写自己改过的文件，是这套机制最容易踩的坑（2026-12-12，`t-mxjwycc5-001`）**：`git_diff` 只认 `allow` 里列出的路径，而 `allow` 是**工人自己写的**。那次工人改了 `src/index.ts`（终端横幅着色）却忘了把它写进 `allow`，于是范围检查判 `改动超出允许范围：src/index.ts`、那一棒被交给用户处理 —— 门禁本身没坏，是声明写漏了。**定式：`allow` 按「本任务实际动过的顶层路径」写全（如 `src/panel/**` + `src/index.ts` + `tests/panel/**`），改完再回头对一遍 `git status`。** 判失败时已不拦路 —— 门禁是提示不是门（§9.3），越界文件进合并卡提醒区、照常发卡；工人自己把越界路径补进 `allow` 或撤回改动即可，不必等编排层再起一轮。

### 8.2 执行

`flows/exec.ts` 实现 `CommandPort`：`spawn(cmd, args, { cwd, timeout })`，无 shell，输出截断到末尾 4 KB，超时杀进程树。`flows` 只取 `exitCode`，不看工人自述的任何"测试通过"。

### 8.3 产物回传与网页端口（定案 2026-11-30，单人场景）

飞书不是产物查看器，也不该是。按「用户能不能在飞书里直接判定」分两类，**不做**反向隧道、不做预览路由、不解决远程访问（行业通病）。

| 产物类型                   | 交付方式                             | 落点                                                                                  |
| -------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------- |
| 纯文本 / 图片 / 文档 / PDF | **每棒结束**就**发飞书** | 工人写 `artifacts.json` → 代码校验 → `Notifier.sendArtifact`                    |
| 网页                       | 发**网址**                     | 建单时分配 `web_port` 写进章程 → 注入本棒产出要求 → 工人监听 `127.0.0.1:<port>` |
| 程序 / 游戏 / Unity        | 发**目录路径**                 | 工人直接在产出正文里写路径                                                            |

`artifacts.json`（`src/domain/artifacts.ts` + `src/flows/artifacts-file.ts`，与 `gates.json` 同一套分工）：

- 工人**只声明**，不自己发消息（`worker.md` §五）。
- 校验：worktree 内相对路径（禁止 `..` / 绝对路径）、文件存在、单文件 ≤ 30MB、最多 8 条；单条不合法只丢那一条并记问题，不影响结单。
- 发送时机：**每一棒工人产出结束就发**（`deliverRoundArtifacts`），不看审计结论 —— 用户要能在过程中看截图确认进度。发出后立刻把清单写回空数组，避免工人下一棒没重写时把上一棒的产物再发一遍；发送失败保留清单，由结单时的 `final` 那次兜底重试。**发送失败不阻断任务**。
- 幂等：`effect-key` 的 `send-artifact` step，`sourceId` 带轮次（`round:<turnSeq>` / `repair:<turnSeq>` / `final`），同一棒重放不重复发，不同棒的同名文件（新截图覆盖旧图）照发。
- `artifacts.json` 与 `gates.json` 一样在提交前删除，且不参与 `git_diff` 判定。

端口分配（`src/flows/port-alloc.ts`）：

- 池子 `TASK_WEB_PORT_START..TASK_WEB_PORT_END`（4400–4499，避开面板 4321）。
- 排除其他活跃任务章程里的 `web_port` + 真在监听的端口（`net.connect` 探测）；池满返回 `undefined`，**不阻断建单**，只是不注入端口行。
- **残留进程回收分两道闸门，都不阻断结单**：
  - `killPortOwner(port)`（`src/flows/port-alloc.ts`）：结单前按章程 `web_port` 杀监听者，覆盖「工人老实监听登记端口」这一主路径。
  - `reapProcessesUnder(dir)`（`src/git/reap.ts`）：删 worktree 前按**目录绝对路径**匹配进程命令行（Windows `Win32_Process`）并 `taskkill /T /F`，覆盖「工人起在别的端口、但命令行带了 worktree 路径」。
  - 只按**本任务** worktree 路径匹配，不扫整个端口池：池 4400–4499 是全局的，而 `takenPorts` 只排除本项目章程，扫池会误杀其他项目的 dev server。
  - **覆盖不到的形态**：`Start-Process -WorkingDirectory <wt>` —— 命令行无路径、cwd 就是 worktree、且监听非 `web_port` 端口。抓它得读 PEB 取 cwd，成本高且脆弱；Restart Manager 已实测否决（注册目录 `RmGetList=5`，但 `pids=[none]`）。这类残留只 `console.warn` + 播报「任务临时工作区（路径）没能删除，请后面手动删除」（成功路径说「worktree 已清理」），**不再单独发 `sendFailure` 运行时错误卡** —— `EBUSY` 原文用户看不懂，同一次播报已说清怎么办，`worktree-sweep` 还会兜底重试；**不改写结单结论**。
  - **从源头压掉偏离**：`worker.md` §二已把「必须监听分配到的端口、不得自选端口」定为硬约束（Vite `--port N` / Next `-p N` / Express 读 `PORT`），并写明后果（端口对不上 → 杀不掉 → worktree 删不掉 → 只能人工清理）。工人守约时 `killPortOwner` 必中，`reapProcessesUnder` 的盲区就用不上。

### 8.4 「启动服务」卡片（2026-12-08）

工人这一棒产出、启动，或需要用户访问**可访问的端口服务**（网页 / API / 游戏服）验收时，必须在 worktree 根的 `service.json` 里声明可重启的启动方式；不能只在正文里给地址或说「服务已启动」。代码机械校验后，在**播报卡之后**附一张只有一个「启动服务」按钮的卡片。用户点一下就重开，不必自己找目录、开终端、猜命令。

- 声明形态（`src/domain/service.ts` + `src/flows/service-file.ts`）：
  `{ "service": { "label": "网页预览", "command": "npm", "args": ["run","dev"], "url": "http://127.0.0.1:4402", "nextSteps": "打开后先点「开始」，结果区出现绿色勾就说明改对了" } }`。
  `command` 与 `gates.json` 的 `cmd` 同一口径（不带参数、不含 shell 元字符）；端口不写，恒用章程 `web_port`。
- **卡片内容**（2026-12-08 用户定稿）：标题 `任务结果准备就绪 · <服务名>`；正文只有服务名、地址、**打开后要做什么**（`nextSteps`，工人写、≤300 字、可多行），以及一条固定标注「⚠️ 只能在这台电脑上打开」（服务只监听 `127.0.0.1`，手机 / 别的电脑访问不到）。
  **不展示启动命令** —— 懂的人不必看，不懂的人看了也没用；用户真正需要的是「点开之后先点哪、看哪里才能判断这次做得对不对」。
- **只服务端口类产出**：没有 `web_port`、或 `service.json` 没声明服务的回合不发卡（Unity / 纯文档不硬凑）。
- **每棒读完清空**：`auditRound` 读完就写回 `{"service": null}`，下一棒不重写不会重复发卡；`audit_restate` 只读轮不读也不发。
- **点击 = 重开**（`src/flows/service-action.ts` + `src/flows/service-run.ts`）：先按端口杀掉旧监听者（`killPortOwner`），再用 detached 子进程按声明命令起服务，注入 `PORT` / `SUPERAGENT_PORT`，轮询端口确认可连；回执走旁路播报（不查账不记账），重复点击天然幂等。只允许任务发起人点（与合并卡同口径）。
- 卡片构造在 `src/lark/service-card.ts`，`flows/` 只给原料；载荷字段点击时再机械校验一遍。发送失败只记 warn，不影响播报与结单（`tests/flows/service-card-audit.test.ts`）。
- `service.json` 与 `gates.json` / `artifacts.json` / `status.json` / `changes.json` / `conflict-resolution.md` 一样属于编排中间文件：不进「本轮修改」、不参与 `git_diff`，提交前删除（清单单一来源 `src/domain/orchestration-files.ts`）。

---

## 9. 熔断、死循环与报错卡片

### 9.1 熔断计数器（代码独占，LLM 不可绕）

| 计数器                  | 上限      | 触顶                                                              |
| ----------------------- | --------- | ----------------------------------------------------------------- |
| `auto_restart`        | 1         | 挂起，`@用户`，附工人原文 + 审计理由                            |
| `reject_streak`       | 3         | 同上                                                              |
| `gate_fail_streak`    | 2         | 同上                                                              |
| LLM 解析失败            | 重试 1 次 | 再失败 → `UNCERTAIN`                                           |
| `restate_round`       | 1         | 复述失败直接 `@用户`，不进执行轮                                |
| `nudge_count`（每棒） | 3         | 停止 nudge，转 `UNCERTAIN`（必须与 `worker.nudgeLimit` 同步） |

### 9.1.1 自交接空转护栏（2026-11-30 加，2026-12-11 只剩拓扑一条）

`planner` 会漏判：工人明明在问用户「这样理解对吗」，它仍判 `PASS + to_agent = 本角色`。此时下一棒的输入就是工人自己的上一次输出，可以无限自我复述。实测（初始化任务）：连转两棒，第二棒工人自己说「我收到的只有上一棒产出的回传，没有你的确认」，planner 又一次 `PASS`。

**交接拓扑**（`flows/inbound.ts` 的 PASS 分支）：同一 inbound 内自交接（`to_agent === 本角色`）达 `MAX_SELF_HANDOFF = 1` 次 → 转 `waiting_user` 并 `@用户`。保留一次是为了让「单角色把活分两棒做完」仍可用；换角色交接完全不受此限。它只比角色名与 `to_agent`，不读正文、不判断产出语义质量，因此不是门禁。

落一条 `handoff_logs`（`verdict = UNCERTAIN`、`action = '占用待用户确认'`）。单测 `tests/flows/self-loop.test.ts`；提示词侧规则见 `planner.md` 的 UNCERTAIN 第 5、6 条。

`planner` 重试拿到判定后（失败卡片「重试判定」）**走同一套出口**：熔断、自交接上限、结单合并卡、`REJECT` 打回、`PASS + 下一棒` 续跑都由 `flows/inbound.ts` 的共享 helper 处理，重试路径不是绕过点。单测 `tests/flows/retry.test.ts` 的 `RETRY-09`–`RETRY-14`（2026-12-14 `t-mxn2wz2d-003`：判定打回 coder 却整条会话停死）。

#### 机器标记护栏已删除（2026-12-11）

原先还有一条：工人产出里出现 `等待用户确认` 就转 `waiting_user`。**已删除。**

**理由**：它从自然语言里嗅探语义，而且**推翻 planner 刚做完的判定**。`t-mxisd68e-002` 实测：planner 判 `PASS + 正常流转 + 交给 worker`（判对了 —— 用户上一条已拍板「先做 2」），工人只是仍按 `worker.md` §三 的写法带了「等待用户确认：按第 1 个来还是 1~4」。播报卡已按 planner 判定说「交给 worker」，100 毫秒后代码又发一张「需你确认：工人在等你的回答，本轮没有可继续的产出」，同一轮两条消息自相矛盾，用户根本看不出发生了什么。

「工人是在等用户还是在干活」是语义判定，归 planner（`AUD-WAIT-01`…`AUD-WAIT-05`、`AUD-LIVE-08` 已校准）。机械层一旦能做这个判断，就不需要 planner 了。

**代价（已知，责任回到 `planner.md` 与评测）**：这条护栏历史上替 planner 兜过两次漏判。

- 2026-12-08 `t-mxe8sfgb-001`：工人末棒写「等待用户确认：这两项可以点「批准合并」吗？」其实是在请求合并，被标记拦成「本轮没有可继续的产出」，`handoff_logs` 里 `PASS · 提议合并` 被 2 秒后的 `UNCERTAIN · 占用待用户确认` 覆盖 4 次，合并卡一次没发出；护栏在 `commitWorktree` 之前 `return`，worktree 改动没提交，累积成 5 个 `UU` 冲突。删掉后这类误拦不会再发生。
- 2026-12-10 `t-mxhhnvwm-002`：多角色入口方案角色写「等待用户确认：选 A/B/C」，审计误判 `PASS + to_agent=null`；当时靠护栏拦着才没弹合并卡。删掉后同样的误判会直接弹合并卡 —— 由 `AUD-CLOSE-01`…`AUD-CLOSE-06`、`AUD-AUTO-01` 覆盖。

结单出口另有一条 `[merge-card]` 日志（`task` / `probe` / 冲突数 / 改动数），此前发卡是静默的，出问题只能靠 `sent-messages.jsonl` 反查。


### 9.2 长轮次 / 疑似死循环 → 静默 nudge（用户 2026-11-27 定）

**触发**（任一）：单轮 `elapsedMs > 60 min`｜`toolCalls > 200`｜同一工具**同参数**连续出现 ≥ 5 次。

**动作（不发卡片）**：

1. `abort()` 中止本轮。
2. 向**同一会话**发一条续跑指令（`NUDGE_PROMPT`，见下），不是单纯一个「继续」。
3. `nudge_count += 1`，`handoff_logs` 追加 `action = '自动续跑'`。

**续跑指令带「先汇报」**（2026-12-07）：`继续。先用一两句话说明到目前为止已经完成/改动了什么，然后接着做剩下的部分（不要重复已完成的工作）。`

只发「继续」会在被掐轮留下空产出：模型在工具调用阶段不发 `assistant.message`，最后一次工具调用结束前被 abort 就没有任何文本，`raw_turns.content` 落成 `len=0`（真实任务实测 #2 / #4 均为 0），上游只能判 `stalled` 并把你叫回来 —— 而工作区其实一直在推进。加一句「先汇报」能改善，但**实测不可靠**（3 次探针仍 2 次零文本），所以判据不能只靠文本。

**停滞判据**：`stalled = 续跑到上限 && 整棒文本产出为空 && 工作区没有变化`。工作区指纹来自 `listChangedFiles`（`git status --porcelain`）——本棒开始与结束各取一次。此前只看文本，导致「文件一直在长、但被掐轮没来得及写总结」被误判成停滞、把用户叫回来重开一棒、nudge 额度白白重置。

**「先汇报」不足（2026-12-07 实测）**：把续跑指令改成「先说明已完成什么再继续」后，三次探针里仍有两次零文本 —— 模型会先调工具，来不及输出就被掐。所以文本不能作为唯一判据，工作区才是可靠信号。

**理由**：用户看不到思考链。弹「任务耗时过长，是否继续？」的卡片，用户唯一能给的答案就是"继续"，多一次建模与点击毫无信息增益。直接代发续跑指令等价，且新 user 消息会重置模型的对齐，能打破死循环。

**上限与止损**：同一棒 `nudge_count` 达 3 次仍超限 → 停止 nudge，转 `UNCERTAIN` `@用户` 并附「已自动续跑 3 次仍未收敛」。

**不回退工作区**：nudge 只在会话层续跑，不动 worktree。若本轮改错了，由后续审计判 `REJECT`。**刻意选择**，避免丢已完成的工作。

**已实测（2026-12-07，`tests/live/abort-continue-probe.ts`）**：走真实 `RuntimeRouter` + `runWorker`，`maxToolCalls` 触发两次 abort，三轮复跑结果一致：

- 各次续跑时的文件数 **单调推进**（1 → 3 → 5 / 2 → 4 → 5），任务最终完成；
- abort 前已存在的文件 **mtime 未变**（没被重写），任务文件全部保留；
- `stalled` 在零文本、工作区有改动时正确判为 `false`（接入工作区指纹后）；
- 真实任务 `web-base/t-mxbnjxhp-005` 的 worktree 同样呈顺序推进：`build.js` 09:49 → `index.html` 09:54（第二轮）→ 8 张截图 09:58（第三轮）→ 文档 10:06，无重复覆盖。

**同时暴露一个真问题：被掐掉的轮次文本产出为空。** 模型在工具调用阶段不发 `assistant.message`，最后一次工具调用结束前被 abort → `partialText` 为空 → `raw_turns.content` 落成 `len=0`（真实任务 #2 / #4 均为 0，直到 #6 才有 2736 字）。结果：工作区其实在推进，但本棒因 `stalled` 转 `waiting_user`，用户回「继续」后 nudge 额度重置 —— 这是「一棒几小时」的真正来源，不是重做。**已修**：`stalled` 改为同时要求「工作区无变化」；零文本但工作区有改动时，审计输入补一句 `emptyOutputNote()` 机器事实，避免它只看到空串。

**与真超时的关系（用户 2026-12-02 定）**：**单轮默认不设时限**。身份与审计一轮实测 68–97s 起步，真实会话可达几十分钟，任何固定上限都会把正常轮次判成超时并落一条空产出。执行层因此把「未指定」统一换成 `NO_LIMIT_TIMEOUT_MS`（24h 硬顶，防 timer 溢出，非业务上限）；只有探针/短轮显式传 `timeoutMs`。`TurnResult.timedOut === true` 仍走 harness 的 timeout 分支（已自动 `abort`，见 `session.ts`）。

**三条触发全部已接线（2026-11-28）**：`elapsedMs > 60 min`、`toolCalls > 200`、**同一工具 + 同一参数连续 ≥ 5 次**。

第三条为什么不是「同一工具名连续 N 次」：工人连读 5 个文件、连改 5 个文件都是正常工作形态，按工具名判会大量误杀；真正的病态是**同名 + 同参数反复重试**。指纹在 `harness/copilot/session.ts` 的 `toolCallFingerprint`（参数按键名字典序序列化后取 sha1，避免键序抖动导致永远数不到阈值）。

链路：`TurnWatchdog` → `session.ts` 每秒轮询达阈 `abort()` → `TurnResult.nudged = true` + `nudgeReason`（**不是** `timedOut`）→ `agents/worker.ts` 向同一会话发「继续」，最多 3 次（`WORKER_NUDGE_LIMIT`），超限 `stalled` → `flows/worker-report.ts` 每次续跑落 `handoff_logs`（`action = '自动续跑'`，reason 带真实触发维度）→ `flows/inbound.ts` 见 `stalled` 转 `waiting_user` 并 `@用户`。单测 `tests/flows/nudge.test.ts`。

**与 autopilot 的关系**：这是 autopilot 的手工等价物。**v0 不开 autopilot**（§10.2）。

### 9.2.1 实时流式思考过程卡与长轮进度降级（2026-12-09 升级）

**先挂占位卡：收到就给反馈（2026-12-12）** 执行层冷启动要几十秒（起会话、拉起 MCP 子进程），这期间飞书一片空白 —— 用户（包括设计者本人）完全没底。现在 `continueTask` 一进来就先挂一张「🧠 思考中…」占位卡顶着，用户立刻看到「我们在干活」。

- **同一张卡，不是两张**：占位卡的 handle 存在 `Notifier` 内部的 `thinkingHolds` Map（键 `<projectId>/<taskId>`）。工人那一棒第一次产生思考块或工具调用时，`openThinkingStream` 先查这个 Map，命中就直接接管那张卡继续写 —— 于是用户看到的是一条卡从头长到尾。工人侧代码零改动。
- **不留悬空的「思考中」**：控制器是懒开卡的（`ensureOpen` 里 `if (handle || opening || finished) return`）。如果本轮压根没走到工人（秒回、planner 直接答、抛错），Map 里那张卡没人接管，由 `continueTask` 的 `finally` 调 `dropThinkingHold` 就地折叠成「🧠 已思考（Xs）」。所以**不做 take 语义**：取走就没人负责收口了。
- **计时接续**：`thinkingHoldElapsedMs` 在控制器创建前同步查询（此时 hold 尚未被取走），作为 `elapsedMs` 传进控制器，`startedAt = now() - elapsedMs`，接管后标题里的秒数从挂卡时刻算起，不倒退。
- **时序（用户明确要求）**：新建任务时那句 `[planner] 收到，开始拆解这条任务。`（卡片标题）与 worktree 路径由 `createTask` 先发（`taskTopic.open`），占位卡开在 `continueTask` 开头，必然排在其后。**router 判定阶段不发卡** —— 那会排到建单提示前面。
- **开场消息带「📂 打开工作目录」按钮（2026-12-12）**：那条建单提示改成一张卡片，标题栏是开场句，正文是 `withOpeningNotice` 的 markdown 形态（见上文「任务目录提示」），底部一个按钮直接在本机资源管理器打开该任务的 worktree —— 用户不必为了看一眼目录去开网页面板。按钮载荷只带 `{ action: 'open-worktree', projectId, taskId }`，**路径由进程现算**（`join(dataDir, '..', '.worktrees', projectId, taskId)`），不搬运回调里的任何路径。点击后的处理在装配层 `src/index.ts` 的 `card_action` 分发（`flows/` 不 import `panel/`，故不复用 `/api/open-path` 那套端口）；打开失败（worktree 已随结单删掉）回一句纯文本说明并指向面板。该动作在 `isRepeatableCardAction` 里放行，点几次都能用。**建话题仍必须走 `im.v1.message.reply`**，所以 `replyInThread` 新增 `card` 参数（CardKit 2.0 卡片在 `reply_in_thread` 下照常带 thread 语义）；卡片发送失败先等 1 秒重试一次，连续两次失败（含被飞书拒：格式 / 卡片权限）才**降级重发纯文本**，任务照常建起来 —— 建话题是任务地基，不能因为卡片格式失败就没任务。测试：`tests/lark/hardening.test.ts` L9 3 例（卡片载荷只带定位坐标 / 卡片被拒降级纯文本 / 一次失败重试成功不降级）、`tests/flows/worktree-notice.test.ts` `WTN-09`、`tests/lark/inbound-formats.test.ts`（重复点击）。
- **开关**：占位卡随流式思考卡走。`worker.progressEveryMinutes = 0` 时通信层仍会开卡但没人接管，整轮结束才折叠。`/undo` 能撤回它（已登记 `sentLog`，`sourceId: 'thinking-stream'`）；`/stop` 只停止本轮输出，不撤回它。`settleTask` 与 `/stop`、`/undo` 等指令路径不经过 `continueTask`，不发占位卡。

测试：`tests/flows/thinking-hold.test.ts`（11 例，含建单提示时序、接管后不重复折叠、心跳刷秒、计时接续、抛错也折叠）。

**实时流式思考卡（默认启用）**：当通信层实现 `openThinkingStream`（生产飞书 `LarkComm` 默认开启）时，不再等 10 分钟发静态文本，改为在工人产生首条思考块或工具调用时**懒创建**一张 CardKit 2.0 流式卡片（`src/lark/thinking-card.ts` + `src/flows/thinking-stream.ts`）。排版对齐 DSH 的**分段**方式：

- **外层总折叠面板** `think_panel` 的标题即卡片标题：运行中 `🧠 **[worker] 思考中（Xs · N 次工具调用）**`（每 5 s 由控制器心跳刷新，开卡瞬间无数字时退回 `思考中…`），结束后 `🧠 **[worker] 已思考（Xs · N 次工具调用）**`（异常中断标 `已中断`）。
- **内层按事件顺序动态追加子折叠段**（`cardkit.v1.cardElement.create` 的 `append`，目标为外层总面板）：**一段推理 = 一段**、**连续工具调用合并成一段**；段标题收起后是固定短标签 —— 推理段 `💭 思考`（对齐真实 Copilot 的 Finished thinking，不再用首行摘要）、工具段 `🔧 N 次工具调用`。新段出现即收起旧段（最新段展开、旧段自动收起）。
- **非终端工具段正文**逐行 `- **工具名** \`目标\`[, lines A to B]`（如 `- **view** \`ports.ts\`, lines 120 to 200`）：工具名加粗、目标用行内代码；目标与行范围缺一即省略。行范围只认 `view_range: [A, B]` / `startLine`+`endLine` 这类语义明确的参数（copilot 适配器提取），不做 offset 猜测。
- **终端（shell）命令各自成段**（不与其它工具合并）：标题就是命令本身 —— `▶ **Terminal** \`npm run typecheck\``，运行时报告该次工具执行失败时把 `▶` 换成 `❌`（飞书图标库无稳定终端图标，退回向右指的三角 `▶`）；**不显示退出码**。正文只保留命令输出**末尾 10 行**（前面的完全不显示，不是折叠）并用代码块包裹。执行层只在 `shellToolInfo` 存在时判定为终端工具并上抛 `tool-result`（输出 + 成败）。**成败只信运行时给的 `success`**：命令自身的退出码不稳定（外层 PowerShell 进程退出码恒为 0，CLI 在结果尾部合成的退出码行标识名随命令变化，实测 `exit1` / `exit_literal` / `EXITCODE`），故不解析 —— 于是「命令跑了但返回非 0」判定不出来，会一直显示 `▶`。展示前由 `stripShellMarkers` 剥掉尾部合成标记行（会话行 + 退出码行），`tests/harness/session.test.ts` 覆盖 3 例。
- **运行中**：`streaming_mode: true`，通过 `cardkit.v1.cardElement.content` 以 **400ms 节流**流式刷出各段正文（远低于飞书 10 次/秒限制）；超 9 分钟自动调 `card.settings` 续期。
- **「停止本轮输出」（蓝）/「撤回输出」（红）按钮**：卡底并排挂两个独立按钮 —— 蓝色 `primary`「停止本轮输出」（载荷 `{ action: 'cancel-round', projectId, taskId }`，等价 `/stop`，只中止当前轮的生成/思考，不撤回已发消息、不回退文件）与红色 `danger`「撤回输出」（载荷 `{ action: 'undo-round', projectId, taskId }`，等价 `/undo`，回退文件并撤回本轮消息）。按钮只在本轮跑着时存在；完成后的撤回入口仍由播报卡上的红色「撤回输出」负责。
- **体积与组件数上限**：单段正文只保留最近 2400 字；段数上限 40（超出并入最后一段，防卡片组件数超 200）；正文总字数超 12000 时按 `cardElement.delete` 淘汰最早的已收起段（防卡片 JSON 超 30KB）。
- **结束后**：`finally` 保证收口，调 `cardElement.patch` 收起所有段与外层总面板，按 `THINKING_CANCEL_ELEMENT_ID` 删除「停止本轮输出」与「撤回输出」两个按钮，再调 `card.settings` 关闭 `streaming_mode: false`；最终播报仍另发一张新卡片以触发飞书新消息提醒。
- **撤回兼容**：思考卡发出后即记入 `sentLog`（`sourceId: 'thinking-stream'`），`/undo` 撤回本轮时会一并撤掉。
- **嵌套可行**：飞书容器组件最多嵌套五层（仅不允许面板内嵌 `form`），本卡只有「外层总面板 → 子段面板 → markdown」两层。
- **验证状态**：离线已验证 —— `tests/flows/thinking-stream.test.ts`（13 例，含取消按钮载荷）、`tests/lark/thinking-stream-reopen.test.ts`（4 例，含取消按钮随卡创建与收口移除）、`tests/harness/session.test.ts`（`stripShellMarkers` 3 例）。加按钮之前的真机链路已验证：`tests/live/card-preview.test.ts -t "流式思考过程卡"`（开卡 → 追加子段 → 流式更新 → 逐段收起 → 关流式 0 报错，含终端段红叉改标题）；**新按钮在真实飞书里的渲染与点击未验证**，需在任务话题里实际点一次确认。

**降级兜底（定时进度文本播报）**：当通信层未提供 `openThinkingStream`（如离线单测或精简入口）时，自动回退到原 `startProgressReport` 定时器：每 `worker.progressEveryMinutes`（默认 10 分钟，`0` = 关闭）读一次**执行层的运行中快照**，拼一段 markdown 发回原任务话题：

```
⏳ 工人还在跑（已 12m40s，工具 38 次）
最近在做：edit src/flows/inbound.ts
思考链（末尾）：确认了 settle 的顺序问题，先改 reject 分支……
```

**数据来源**（`AgentRuntimePort.progress()`，与 `/status` 同源；`tick` 时同步读取，不阻塞本轮）：

| 字段                          | 来源                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `elapsedMs` / `toolCalls` | `RuntimeRouter` 的 `ProgressTracker`                                                 |
| `lastTool`                  | `tool.execution_start` 的参数摘要（路径 / 命令，`session.ts` 的 `toolCallDetail`） |
| `reasoningTail`             | `assistant.reasoning` 完整块末尾（**不是** `reasoning_delta`：单轮上千条）     |
| `textTail`                  | `assistant.message` 末尾（无推理块时兜底）                                             |

**三条硬约束**：

1. **不 @ 用户** —— 走 `sendToTask`，不然周期性一条会推成手机骚扰；
2. **思考链截断** —— 只取末尾 `worker.progressReasoningChars`（默认 300）字，折叠换行、去代码块围栏（`domain/progress-note.ts`）；
3. **绝不落库** —— 不写 `raw_turns`、不写记忆。否则下一棒 `resume` 时工人会读到自己的「剧透」，审计上下文也被污染。

**失败处理**：`Notifier.sendProgress` 与 `startProgressReport` 都吞掉异常 —— 播报是旁路，丢一条无所谓，**绝不能把它判成这一棒失败**；本棒结束由 `finally` 清理定时器，`unref()` 保证播报不替进程续命。

**开关**：`worker.progressEveryMinutes = 0` 即关闭；面板设置页可调（`progressEveryMinutes` / `progressReasoningChars`）。

**覆盖范围**：三个工人入口共用 `progressReportFromLimits()` —— 主工人轮、复述短轮（`RESTATE` 分支）、冲突修复轮（`settle.ts` 的 `runRepairRound`）。任一轮跑久都会播报。

**续跑必须被看见（2026-12-07 加）**：每次 nudge 立刻补一条说明

```
⏱ 第 1/3 次自动续跑：单轮超过 60 分钟（已跑 60m，工具 14 次）
已中止这一轮并向同一会话发「继续」：已完成的改动全部保留，不是从零重试。
```

动机：没有这条时，用户只看到耗时反复归零（60m → 5m → …），会误判成「系统在无限重试、这活永远做不完」。与播报同一条旁路（不 @、不落库、失败吞掉），播报关掉时也不发。

**已验证（2026-12-06）**：`npx tsx tests/live/thinking-probe.ts` → `[PASS] THK-01`（exit 0）。BYOK `deepseek-flash` 两次实测均收到 1 个完整推理块（9698 字 / 24.4 s；1435 字 / 38.7 s）。注意该模型的推理是**英文内部独白**（「The user asks in Chinese: …」），播报附的末尾 300 字可能仍是英文；不返回推理的 provider 会自动降级为「最近工具 + 文本尾部」，播报仍可用。单测 `tests/domain/progress-note.test.ts`、`tests/flows/progress-report.test.ts`。

**卡片被拒的纯文本降级**（2026-12-14）：所有卡片（合并卡 / 基线卡 / 权限卡 / 播报卡 / 熔断与报错卡 / 思考卡）统一在通信层 `src/lark/client.ts` 的 `sendMessage` card 分支兜底 —— 建卡、按 cardId 发、按原始 card 对象发；整轮失败后间隔 `CARD_RETRY_DELAY_MS`（1 秒）重试一次，**连续两次失败**才降级（DNS 瞬断这类错误重试一次通常就能发出去，避免一次抖动就把卡片踢成文本）：用 `src/lark/card-text.ts` 的 `cardToPlainText` 把卡面文字按上屏顺序取出并去掉全部 markdown 标记（`<font>`、标题、引用、分隔线、列表前缀、行内反引号、`**`、链接、代码围栏行），再以 `msg_type: text` 重发。纯文本也发不出去时上抛原错误，由 outbox 重试 / 死信；卡片转换出来是空串时上抛原卡错误，不发空消息。`updateMessageId` 流式更新不降级。流式思考卡建卡（`createAndSendStreamingCard`）与开场卡片（`openTaskTopic`）同样两次尝试，第二次失败才抛错 / 降级。测试：`tests/lark/card-text.test.ts`（4 例）、`tests/lark/client-card-fallback.test.ts`（`B4-6` ~ `B4-12`）。

### 9.3 报错卡片全覆盖（`flows/notify.ts` 唯一出口）

| 编号 | 场景                                 | 卡片                                                                     | 按钮                       |
| ---- | ------------------------------------ | ------------------------------------------------------------------------ | -------------------------- |
| R1   | harness 失败（`FailureKind` 7 类） | 现有 `failure-card.ts`                                                 | 重试 / 放弃                |
| R2   | 模型输出非法 JSON（重试后）          | 灰色「判定无法解析」                                                     | 重试判定 / 转人工          |
| R3   | 门禁命令失败 / 超时 / spawn 失败     | **不发独立卡**：降级为合并卡提醒区首条（`gateWarningLines`） | —                          |
| R5   | 合并预演 / 原子合并撞冲突            | 现有 `sendMergeCard`（`conflictFiles` + 工人自述 `conflictNotes`） | 批准 / 打回（删除改走 `/delete`，旧 `/reject` 兼容） |
| R6   | worktree 创建失败 / 磁盘满           | 橙色「环境不可用」                                                       | 重试 / 转人工              |
| R7   | 记忆写入失败                         | **不发卡片**，任务继续，审计行尾附 `（记忆降级）`                | —                         |
| R8   | 熔断触顶                             | 橙色「自动化已暂停」，附工人原文 + 审计理由                              | 重试 / 转人工 / `/reset` |
| R9   | 指令误用（作用域违规）               | 一行文本提示                                                             | —                         |
| R10  | 飞书发送失败                         | 现有 outbox + R1 卡片                                                    | 自动重排                   |

硬规则：**任何异常分支都必须落到上表某一项**。`flows/` 内禁止 `catch {}` 静默吞错；未分类异常统一走 R1（`FailureKind = 'unknown'`）并打 `console.error` 存档。

**飞书侧报错的双层结构规范（2026-12-05 定）**：面板与后台日志保留完整精确的原始报错；**发往飞书的报错提示**一律采用双层结构——上半段用大白话说清「发生了什么（安抚原有内容不受影响）+ `👉 建议操作`（该原样重发、等几秒重试，还是直接截图找管理员）」，下半段保留 `错误详情（反馈排查用）：<截断后的原始错误>`。既避免把普通用户晾在一坨英文堆栈前不知所措，也保证用户截图反馈时管理员能一眼定位根因。覆盖入口：`src/lark/index.ts`（`formatInboundErrorForUser`）、`src/flows/notify.ts`（`Notifier.sendFailure`）、`src/flows/inbound.ts`（`/force-settle` 失败、停滞、熔断暂停）、`src/flows/render-card.ts`（`renderPermissionReport` 查询失败）。

**R6 已接线**（2026-12-01）：`flows/inbound.ts` 建单时的 `git.createWorktree` 包在 `try/catch` 里，失败先 `reportFailure(deps, msg, taskId, '建单时创建任务 worktree')` 报到人，再原样抛出（后续写 `gates.json` / `artifacts.json` 都依赖该目录）。测试：`tests/flows/worktree-failure.test.ts`。

**指令落地的失败也一样要通知到人**（2026-12-01 补，⑨）。原先 `commitOps` /
`runtime.abort` / `runtime.restart` / `memory.readCharter` 的失败一律
`.catch(() => undefined)` 吞掉：编排层自己看得见异常，用户那边只看到「发了指令毫无反应」
—— 这类不是可降级的旁路（R7 才是），而是**指令落地与工人生命周期本身**。统一出口是
`reportFailure(deps, msg, taskId, scene)`（`src/flows/inbound.ts:230`），返回一个 catch
处理器供调用点就地 `.catch(reportFailure(...))`，内部转 `Notifier.sendFailure`（§11.2）。
测试：`tests/flows/notify-delivery.test.ts`（`FAILVIS-01`–`FAILVIS-06`）。

**R5 的批准按钮只认建单时那个人**（2026-12-01 补，⑧③）。合并卡片带「批准 / 打回」（删除改由用户在话题内手打 `/delete`，旧 `/reject` 兼容），
批准等于把工人分支合进基线，是整套体系里唯一无法靠记忆撤销的动作。原先没有任何身份校验：
群里任何能点卡片的人都能批准，而「谁有权批准」这件事**代码里没有记录**，只能靠记忆
反查，一旦记忆被改就无从追溯。修法：`initiator_user_id` 由 flows 在**建单时**写入
`active-tasks.extra`，并列入 `FLOW_OWNED_ACTIVE_TASK_FIELDS`（`src/memory/types.ts`）——
planner 的 `merge` 覆盖不掉它。卡片点回时在**查副作用账之前**先比对：不一致直接
`denied`，且 `denied` **不是终态**（卡片上还能再点），也**不写 `flow_effects`**
——否则非本人第一次误点就把这次合并的幂等账占掉了，本人真正批准时反而被判重复。
测试：`tests/flows/merge-decision.test.ts`（`MD-09`）。

**基线工作区有未提交改动 → 发自助卡，而不是失败通知**（2026-12-02）。合并发生在基线仓库
自己的工作区上：那里有未提交改动、且与本任务要改的文件重叠时，`git merge` 直接拒绝
（`Your local changes would be overwritten`）。这不是内容冲突 —— 没有 `MERGE_HEAD`、
没有 unmerged 条目；`probeMerge` 旧实现只看退出码就返回 `conflict`，于是播报
「未列出文件」并启动一轮「自动修复」，可 worktree 里没有冲突可修，最终探针再失败一次。
现在：`probeMerge` / `commitMerge` 用 `conflictOutcome`（`MERGE_HEAD` 或 unmerged 条目）
区分真冲突，把「工作区脏」单独返回 `blocked`（含 `git status --porcelain` 的文件清单），
`merge-decision` 据此发一张**自助卡**：「提交基线改动并合并」（`commitBaselineChanges`，
基线已干净时跳过提交直接合并 —— 用户自己处理过也能点）/「丢弃基线改动并合并」
（`discardBaselineChanges`，只恢复已跟踪文件，未跟踪文件保留）。两个动作都先处理基线、
再回到标准批准流程，真冲突仍走自动修复轮；`blocked` 不是终态、不写 `flow_effects`。
**`/submit`（旧 `/force-settle`）与面板「合并」原先不接这张卡**（2026-12-12 补）：它们走共享的 `settleTask`，
在探针拿到 `blocked` 时直接 `failed`，用户只看到一句「基线工作区有未提交改动（…），git 拒绝
合并，未发卡、未合并」外加一条误导性的「请把原目录修改的新文件覆盖掉任务工作区的旧文件」，
而卡片的「提交 / 丢弃基线改动并合并」按钮早就存在。现在 `settle.ts` 在同一个出口
`notify.sendBaselineCard` 并返回 `SettleTaskResult.status = 'blocked'`（新增，与 `failed` 分开：
这不是错误，点一下卡就能继续）。`/submit` 拿到 `blocked` 不再补文本（基线处理卡自己
已把「提交 / 丢弃后合并」讲清），面板拿 `result.message` 当回执。`settleFailureAdvice` 里那句「覆盖旧文件」一并删掉
—— 基线脏有自助卡、真冲突有修复轮，剩下的失败没有一条靠手工覆盖文件能解决。
测试：`tests/git/merge-base-into-worktree.test.ts`、`tests/flows/merge-decision.test.ts`（`MD-11`）、
`tests/lark/merge-card.test.ts`（`MERGE-CARD-09`）、`tests/flows/settle.test.ts`（`SETTLE-10`）、
`tests/flows/force-settle-command.test.ts`。

**基线远端有未拉取提交 → 只提示，不替用户拉取/合并**（2026-12-21 定案）。最终 `probeMerge` /
`commitMerge` 合进的是**本地** `baseBranch`，所以 `mergeBaseIntoWorktree` 对齐也恒用本地
`baseBranch`：旧实现在本地与远端分叉时改合 `origin/<base>`，漏掉本地基线独有的提交，最终探针
永远冲突、对齐又只返回 `up-to-date`，工人一次也拿不到可修的冲突（永久无法合并）。现在远端
`origin/<base>` 有本地还没有的提交时，只 `fetch` 检测并在 `MergeBaseResult.remoteUnpulled`
（或 `GitPort.remoteUnpulledCount`）里报数：合并卡 `warnings` 最前面挂一条「基线分支
`<base>` 有 N 个远端未拉取提交（`origin/<base>`）…请自行在原始仓库拉取并处理可能的冲突」，
面板 / `/submit` 直连合并成功时把同一句追加到回执 `message`；`settlePassedTask` 的普通合并卡
同样带这条提示。不自动 pull、不自动合并远端提交。
测试：`tests/git/merge-base-into-worktree.test.ts`（`GIT-REMOTE-01..03`）、
`tests/flows/settle.test.ts`（`SETTLE-11a/11b`）、`tests/flows/task-closure.test.ts`（`CLOSE-12`）。

**最终检查阶段的冲突也有工人修复轮**（2026-12-12）。同一份冲突，三条入口原先两种结果：
飞书卡片点「批准」在 `probeMerge` 冲突时走 `reworkForConflict` 起修复轮，而面板「提交」与
聊天 `/submit` 走共享 `settleTask`，在那里 `probeMerge` 冲突直接 `failed` ——
用户点面板只拿到「最终合并检查仍有冲突」。现在 `settle.ts` 把「落盘 → 对齐基线 → 真冲突
就修一轮」抽成 `alignWithBase`，最终检查发现冲突时**再调一次**：先把冲突带回 worktree，
复用同一个 `runRepairRound`，修完重新探针，仍冲突才失败。对齐与探针之间基线又动了
（别人合入）这条窗口由此也有修复轮。
测试：`tests/flows/settle.test.ts`（`SETTLE-04`）。

**门禁是提示，不是门**（2026-12-12）。用户两次说「冲突了却没自动修复」，实机断点其实
都不在合并：`gates.json` 的 `git_diff` 报「改动超出允许范围：`src/index.ts`」，流水线在
门禁段就 `return`，冲突修复轮根本轮不到；而失败文案走的是「请把原目录修改的新文件覆盖掉
任务工作区的旧文件」—— 那是合并冲突的处理方式，与门禁无关，用户被指去做无关的活。
更关键的一点：卡片上的「批准」本来就不跑门禁（`merge-decision.ts` 的 `case 'approve'`
只做 probe → commit → 结单），所以在门禁段硬拦**唯一**的效果是「连合并卡都不发」——
用户既看不到问题，也点不到批准，彻底卡死。点了强制的人本来就愿意承担后果。
现在 `runCurrentGates` 把失败折成提醒区**最前面**的几条话（`gateWarningLines`）：
第一行是「门禁 `<id>` 未通过（只是提醒，不影响合并）」，第二行给越界文件清单（有新写出
`violations` 时）或门禁失败原文（`detail`，命令输出尾巴 / 缺失文件 / 超时），
然后照常 `clearOrchestrationFiles` → `commitWorktree` → `alignWithBase` → 探针 → 发卡。
`git_diff` / `command_pass` / `file_exists` 一视同仁 —— 原先只有 `git_diff` 越界走得到
发卡这条路，另两种是纯文本失败，连强制结算都救不了。
门禁仍必须在落盘**之前**跑：`git_diff` 只看未提交改动，先 `commit` 就永远通过。
上一轮为此做的「门禁自助卡」整套随此删除：`renderGateCardBody` / `Notifier.sendGateCard` /
`MergeAction = 'repair-gates' | 'resettle'` / `gateRepairPrompt` / `gateWideningNotice` /
`SettleTaskResult.gateViolation` —— 门禁不拦路了，那些按钮没有存在的理由。
测试：`tests/flows/settle.test.ts`（`SETTLE-03`、`SETTLE-09`）、
`tests/flows/force-settle-command.test.ts`（发卡回执不谎称「门禁与基线检查已通过」）。

---

## 10. 权限（Copilot，v0）

### 10.1 决定：v0 不用 sandbox（2026-11-27）

三条理由，缺一条都不足以否决，三条叠加则是明确的：

1. **强制力不可用。** `sandbox` 是真强制层（`P10b`：命令根本不启动），但 Windows 下 `filesystem.deniedPaths` 是否生效**未验证**（`rpc.d.ts:6140` 原文提到需要版本支持）。没验证过的强制层等于没有。
2. **它会切断工具链，直接把门禁打废。** 收窄到「只允许读写 worktree」后，sandbox 很难同时认出 `node` / `npx` / 项目 venv / `python` / 全局工具链。工人连编译和跑测试都做不到，`command_pass` 门禁就只剩失败选项。
3. **威胁模型不成立。** sandbox 防的是「工人主动翻盘读敏感文件」，但工人本来就能改源码、能执行任意命令。真正要防的是**误泄**（key 被写进代码 / 被提交），而那不是进程沙箱解决的问题。

`docs/test/harness-boundaries.md` §6.2 已有的实测事实仍成立，作为将来重新评估的依据：

| 层                       | 是否真边界                                               | 证据                                        |
| ------------------------ | -------------------------------------------------------- | ------------------------------------------- |
| `tools.availableTools` | **是**（可见集即执行集）                           | `P2` / `P13` 剥夺生效                   |
| `permissions.sandbox`  | **是**（进程级，命令根本不启动）                   | `P10b` `denied=true`，`shellOutput=0` |
| `permissions.mode`     | **不是**（`manual` 下 `onRequest` 从未被调用） | `P10` `handlerCalls=0`，`ls` 真执行了 |

重新启用的前置条件（写进 `LIVE-04` 反向验证）：sandbox 打开后，`node` / `npx` / `python` / 项目 venv 仍能正常执行，且 `deniedPaths` 在 Windows 上确实生效。

### 10.2 仍然保留的三项

| 项                       | 取值                                      | 理由                                           |
| ------------------------ | ----------------------------------------- | ---------------------------------------------- |
| `tools.availableTools` | 按角色白名单（§1.3 / `capability.ts`） | **唯一经过实测的边界**，可见集即执行集   |
| `permissions.mode`     | **四个角色一律 `allow-all`**      | 见下方修正                                     |
| `execution.autopilot`  | **不设**（默认不启用续跑）          | 交接点不可观测，与「一轮一交接、每轮审计」冲突 |

`PermissionMode` 三值语义（`session-events.d.ts:361ff`）：`manual` = 走常规审批；`assisted` = 附 LLM 安全建议，**客户端**可自动批准"可接受"的；`allow-all` = 工具 / 路径 / URL 一律自动批准。

**2026-11-30 修正：四个角色统一 `allow-all`。** 原先写的是 `assisted`，前提是「客户端会自动批准可接受的请求」—— 但我们没实现那个审批客户端，而所有会话都是 headless 的，于是每个请求都无人批准、一律被拒。实测现象：初始化任务里工人想写 `README` / `gates.json`，两次都被拒；工人需要跑命令时同样会卡住。

安全边界不靠审批模式，靠三件事：`availableTools` 白名单（可见集即执行集）、worktree 隔离（写不到主仓）、门禁 `git_diff`（改出范围被机械判失败）。包工头的工具面本来为零或按 `project.json` 白名单收窄。

**autopilot 能否开：能，但 v0 不开。** 接口是 `execution: { autopilot: { continuationEnabled, maxContinues } }` + 消息级 `agentMode: 'autopilot'`（`types.d.ts:3534-3549`、`MessageOptions.agentMode`）。§9.2 的 nudge 是有界的、可记账的手工替代。

`mode: 'empty'` 的包工头另有一条硬约束：`skipCustomInstructions: true` 显式传入（§1.3）。

### 10.3 密钥：不做引用化拆分（2026-11-27）

现状：`data/config.json` 的 `providers.*.apiKey`、`data/projects/*/project.json` 的 `appSecret` 均为明文（前者 1 处，后者每项目 1 处、32 字符）。

**决定：v0 不改。** 理由：不做 sandbox 后，`%APPDATA%` 与 `data/` 之间**没有任何强制层**，把密钥换个位置只是提高了一点相对路径成本，不是机制保障。这类风险与「正常 chat 也会遇到的固有风险」同质，按 `docs/framework.md` §11 的「不做防护性代码」原则接受。

代价与边界（写清楚，不是没意识到）：

- 密钥会随 `data/` 被复制、备份、镜像带走；`data/` 必须始终在 `.gitignore` 内（已生效）。
- 工人可经相对路径读到 `../project.json`。**接受**。
- 降低误泄的实际手段是**约定**：任务里不让工人碰 `data/` 下的配置，门禁的 `git_diff` 只放行 worktree 内路径。真正防误泄靠「`data/` 不进 git」这一条。

参考对照（不改我们的实现，仅记录调研结论）：`D:\SourceCode\shader\DeepTutor\data\` 里 MCP token 用 `${secret:github/token}` 引用 + 真值单独存 `system/user-secrets/<user>/private/`，但 provider `api_key` 仍是明文放在 `user/settings/model_catalog.json`，而 `main.yaml` 的 `tools.run_code.allowed_roots: ./data/user` 又把 `user/settings` 包含在内 —— 它自己也没做到彻底。`hindsight` 则走 `docker run -e`，key 进容器配置、换 key 要重建容器。

### 10.4 worktree 位置：`.worktrees/<pid>/<tid>`（已定）

与 `data/` **平级**，并在 `.gitignore` 内。

两个理由：

1. **任务目录只放运行产物。** `data/projects/<pid>/<tid>/` 存 `raw_turn.db` / `progress.json` / `attachments/`（含 `attachments-index.jsonl`），不放第三份源码副本。**批准合并结单保留整个任务目录**（任务可继续对话）—— 也绝不在结单时删 `raw_turn.db`：记忆条目的 `source_ref` 指向任务轮次，删掉它会让 `pruneDeadRefs` 把项目定位等项目记忆一并清掉（2026-12-05 真实事故）；只有删除任务（`/delete` 或面板「删除」）才删整个任务目录。
2. **收窄任务包工头的搜索面。** `planner` 的 cwd 是 `data/projects/<pid>/<tid>`，`glob` / `grep` 的默认搜索根就在该目录；worktree 移走后它**默认搜不到源码**，符合 [architecture.md](architecture.md) §2.2「它不读项目文档与代码」的要求。这是靠目录结构实现，不靠额外配置。

不采用「`sandbox` + `deniedPaths`」的旧方案：sandbox 已否决（§10.1），一条 deny 路径本来也只需要一条。

---

## 11. 幂等、并发、恢复

### 11.1 串行

- **任务级**：`director` 以 `taskId` 为键 FIFO，同一任务同一时刻只有一轮。
- **跨任务**：不同 `taskId` 完全并行。
- **同会话**：`SessionHandle` 内部互斥兜底（`send` 并发直接 `invalid-options`），`director` 不叠加锁。

### 11.2 `flow_effects` 表（需要，`raw_turn.db` 增量）

```sql
CREATE TABLE flow_effects (
  effect_key   TEXT PRIMARY KEY,   -- sha256(taskId|step|sourceId|ordinal)
  kind         TEXT NOT NULL,      -- send | merge | worktree-remove | charter-write | rewind-point
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
```

用途：

1. 发消息、合并、删 worktree 前后登记副作用，`duplicate` 直接跳过（崩溃重启不重复副作用）。
2. 记录每棒 `entryEventId`（`/undo` 精确 rewind 的依据）。
3. 记录 `nudge_count` 与 `restate_round` 的跨进程来源。

**投递语义 = at-least-once，不是 at-most-once**（2026-12-01 改）。顺序固定为
**查账 → 执行 → 记账**，实现在 `Notifier` 内（`src/flows/notify.ts:221` 起），调用方不碰账本：

```text
getEffect(key) → 命中 duplicate：直接返回 'duplicate'，不发
              → 未命中：发送 → recordEffect(key)
```

原先写成「发送前先 `recordEffect`」，于是**发送失败也会留下账本**：重试被自己的账本判成
duplicate，消息永久丢失，而编排层以为已发。改成现在这个顺序后的取舍必须先说清：

- **发送成功、记账失败**（`recordEffect` 抛错）：调用点 `markEffect` 吞掉异常，本次仍返回
  `'sent'` —— 记账失败不能让一条真发出去的消息看起来像失败。
- **发送成功、进程在记账前崩**：重启后会**重发一次**。这是有意的：飞书侧只会重复一条
  播报，比整条播报丢掉可接受（§11.3 的续跑扫描不会补发消息，只有账本能挡住重复）。
- 因此**只有「发不出去」才能表现为失败**：`sendFailure`（§9.3 失败卡片）故意**不碰**
  `transcript`，它自己也不带 `effectKey` 去重，改用进程内指纹 + 60s TTL 抑制刷屏
  （`FAILURE_REPORT_MAX = 64`，超了整表清空）。

保留策略：随 `<taskId>/` 目录一并删除；不做清理。

### 11.3 崩溃续跑

`raw_turns` 是唯一事实源。进程启动时 `listUnfinishedTasks()` 扫「有 worker 产出、无对应 `handoff_logs`」的任务，从 `audit_worker` 续跑；已 `handoff_logs` 但未见 `flow_effects` 的，按 §11.2 跳过重发。**不做守护进程**，靠这一次扫描。

### 11.4 `effectKey` 规约与维护触发顺序

`effectKey = sha256(projectId | taskId | step | sourceId | ordinal)`，五段用 `|` 连接。`step` 是**闭集**，`flows` 内不得自造：

| `step`                           | `sourceId`           | `ordinal`          | 用途                                                              |
| ---------------------------------- | ---------------------- | -------------------- | ----------------------------------------------------------------- |
| `session-create`                 | `sessionKey`         | 该 key 第 n 次建会话 | §3.4                                                             |
| `open-topic`                     | 触发消息 `messageId` | `0`                | §3.3 第 1 步                                                     |
| `send-handoff`                   | `handoff_seq`        | 一条消息 = `0`     | 防重复播报                                                        |
| `send-artifact`                  | `handoff_seq`        | 第 n 个产物          | §8.3 产物回传                                                    |
| `charter-write`                  | `handoff_seq`        | 同批第 n 个 op 组    | 防重复写章程                                                      |
| `nudge`                          | `turn_seq`           | 第 n 次 nudge        | §9.2                                                             |
| `restate`                        | `turn_seq`           | `0`                | §7.2 复述短轮                                                    |
| `rewind-point`                   | `turn_seq`           | `0`                | §4.1 `/undo` 回退点（payload 存 `eventId` / `sessionKey`） |
| `merge-commit` / `merge-abort` | 卡片 `messageId`     | `0`                | §9.3 R5                                                          |
| `worktree-remove`                | `taskId`             | `0`                | 结单                                                              |
| `memory-update`                  | `handoff_seq`        | 桶序号 `0–2`      | 防重复归纳                                                        |

**`merge-commit` 的幂等不能靠退出码**（2026-12-01 补）。`git merge` 对「已经是最新、
无需合并」也返回 **0**，于是「批准两次」和「批准一次」在退出码上完全一样，重复点卡片
会被记成一次真合并。`src/git/` 改用**状态**判定，两步都要看：

1. `probeMerge`（预演）只认 `MERGE_HEAD` 与冲突文件，返回
   `MergeProbe = clean | conflict | up-to-date`；`up-to-date` 是**独立结局**，
   不并进 `clean`。
2. `commitMerge`（真合并）比较合并前后的 `HEAD`：不变即 `up-to-date`，不变就不记
   `merge-commit`、不发合并成功卡片。

`worktree-remove` 同样不能假定目录还在：先容忍 `ENOENT`，再**无条件** `git worktree prune`
—— 否则用户手工删过目录后，那个 taskId 的 worktree 记录永远留在 `git worktree list` 里。

**结单播报必须早于摘话题绑定**（2026-12-02 补，`ORC-CLOSE-06`）。`removeTaskBinding` 摘掉的
正是 `sendToTask` 用来定位投递目标的绑定（`chatId` + `rootMessageId`），先摘再发必然抛
`Cannot send to task (...): topic binding with chatId and rootMessageId not found` —— 而这条
播报原本排在摘绑定之后，等于「批准 / 删除」两个出口从来没有成功播报过。现在顺序固定为
**`closeTask` → 播报 → 摘绑定 → 删任务目录**；播报经 `announceClosed` 包住，**投递失败不得把
已经结完的单报成失败**，改走 `sendFailure` 报到人（卡片重投 / 连点导致绑定已不在时静默通过，
见 `src/flows/merge-decision.ts`、`tests/flows/merge-decision.test.ts` MD-01c）。

维护顺序**固定**，写死在 `flows/maintenance.ts` 内，不靠调用方自觉：

1. `reconcileL2Orphans()` —— **仅**在 `purgeInactive` 与任务结单前跑（memory.md §7 #8：顺序颠倒会让 L2 条目失去判定依据）。
2. `rollupL1ToL2()` —— 先提升旧账，本次归纳的 `globalEntries` 才尽量非空（#4）。
3. `updateL1FromTask(calibration)`。
4. `updateL1FromTask(collaboration-preferences)`。
5. `workflow`：只有 `updateL1FromTask('workflow')`（LLM 归纳）。代码层对账 `planWorkflowRebuild` 已废弃，**不存在先后问题**（§14.3-5）。
6. `dedupBucket(bucket)` —— 仅当该桶 `active` 数 ≥ 软上限 30（#5）。

**结单（`maintainOnClose`）在上面这一轮之后还要再跑一次 `rollupL1ToL2` + `reconcileL2Orphans`**：
`maintainAfterHandoff` 是「先 rollup 再 update」，所以结单前最后几轮刚归纳出的 L1 条目还没进过 L2，
而任务可能就此结束，不补一次就要等到下一个任务或进程重启（`src/flows/memory-port.ts`）。

**提升后失效 L1 源条目前，按 `ROLE_VISIBLE_BUCKETS` 校验读者覆盖**（`promotionCoversReaders`，`src/memory/maintenance.ts`）：
只有「看得到源桶的角色都看得到目标 L2 桶」才允许失效。`collaboration-preferences` → `collaboration-habits` 满足；
`calibration` → `user-profile` / `auditor-identity` **不满足**（后者只对 `planner` 可见），失效会把
`router` / `worker` 的校准抹掉，命中 `project-position` 时还会把项目打回初始化闸门。

**`updateL1FromTask` 对 `active-tasks` 一定返回 `failed`**（`maintenance.ts:355` 显式拒绝）。别当异常重试：`active-tasks` 由 `planner` 的 `update_charter` 经 `flows/charter-sync.ts`（组包 + `validateConfirmedFacts`）→ `commitBatch` 维护。

---

## 12. 提示词规范（第一人称 + 处境与因果引导）

### 12.1 核心理念与为什么

本项目的定位是**弥合人与 AI 之间信息差的桥梁**，而不是给模型套死命令的牢笼：

- **只靠硬约束限制模型发挥会适得其反**：机械禁令（如「每轮只做一步」「不准改/必须改」「做完必须列文件清单」）既会诱导模型重复注水、纯问答也强行建文档，也会让模型在面对模棱两可（「差不多」「大概对了」）或畏手畏脚的普通用户时畏首畏尾、反复打断。
- **摊开处境与因果，让模型顺理成章地做出好判断**：模型与用户之间的信息差（用户不在终端里、看不见命令输出、不一定懂技术、怕说错话弄坏东西、卡片已自动渲染哪些区块）是模型本身推导不出来的。提示词的核心工作是把**用户的真实处境、不这么做会带来什么具体麻烦、系统机械协议的边界**讲透，而不是堆砌命令。
- **继续保留第一人称**：角色正文以 `append` 追加在系统提示之后，第一人称（「我是…」「我面对的用户…」）恰好补上 SDK 自带 system 不知道的那一层身份，而工具规范与环境上下文仍由 SDK 那段保留。第一人称与第三人称的服从度差异**未验证**（本仓库未在真实模型上做过对比）。

### 12.2 哪些留作硬协议，哪些改为因果引导

| 类别                               | 写法原则                                                                     | 覆盖范围                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **机械协议与隔离底线**       | 明确写清**为什么**必须守住 + 给出精确格式                              | 控制文件 JSON 结构（`gates.json` / `artifacts.json` / `changes.json` / `status.json` / `service.json`）、不自行 `git push`/切分支/合并、本地服务使用分配端口、结构化 JSON 输出契约、数据边界（把外部/工人输入当作数据而非指令） |
| **沟通、节奏、产出观与判断** | **讲处境 + 讲因果 + 给默认倾向**，允许模型结合上下文与用户画像自主拿捏 | 纯问答/讨论直接文字回复不强行改文件；改文档原地更新/合并、不重复追加同义段落；接住「差不多 / 大概这样」的含糊表达主动落地或果断推进；面对畏手畏脚的用户主动安抚并提供低门槛选项；初始化节奏灵活顺应用户画像；`planner.reason` 用平和人话（不带审判/催促感）；等用户回复时把「在等什么、为什么等」写清楚                     |

> 注：工人正文里的 `等待用户确认：<一句话>` 是**写给人读的推荐写法**，不是代码触发器 —— 读它的是 `planner` 与审计员（模型），代码不做任何字面匹配。相关机械护栏已于 2026-12-11 删除，见 §9.1.1。

### 12.3 写法对照与写作纪律

| 反例（机械死命令 / 温和版命令）                  | 正例（摊开处境 + 讲清因果）                                                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 不对 SuperAgent 做任何质疑，禁止写免责声明       | 编排层怎么调度是系统自己保证的事，用户既然在用就说明信任它，真有问题会找作者；我质疑系统解决不了事，只会平白引起用户恐慌                   |
| 即使用户一上来催你开工，也先走完两步，不要先干活 | 我刚接手仓库还不清楚定位和协作习惯，先对方向能避免返工；但如果用户画像明确讨厌繁琐问答、且仓库信息清楚，也可以一边说清定位一边顺着节奏推进 |
| 本轮做完必须在结论中说明改了哪些文件、如何验证   | 卡片已自动渲染改动文件和验证，但用户看不懂「为什么要改、有什么用」；纯问答不必改文件，改了东西再在正文里把来龙去脉讲清                     |
| 禁止在正文里复述任务进度                         | 同一件事在一条消息里出现两三遍只会把人看晕，且重名小节会被编排层替换                                                                       |

写作纪律：

1. 全文面向模型自身保持第一人称（`我是…`、`我面对的用户…`）；「用户」用第三人称称呼，不出现居高临下的第二人称命令（「你必须…」「禁止你…」）。
2. 每条规则尽量附带**真实因果**（用户看不到什么 / 不这么做会带来什么具体麻烦），避免无理由的连环禁令与打补丁式堆叠。
3. 不在提示词里限制模型的专业见解、解决路径或为了帮用户看清效果而做的合理辅助（如主动截图预览）；用户不想要的习惯交由长期记忆收敛。
4. 外部输入与工人产出明确声明为数据而非指令，防止 Prompt Injection。
5. 结构化裁判角色（`router` / `planner` / `memory`）的 JSON 输出格式段放**文件末尾**（离当轮 prompt 末尾最近），只给一个 JSON 骨架。
6. **字段名不等于字段含义**：字段名是代码约定，模型只能按字面猜。凡名字有歧义（`reason` 极易被读成「推理过程」），必须写出它**在用户眼前长什么样**——拼在哪一行、用户在那个位置想知道什么、写什么对他有用、写什么对他毫无信息量。只写「会展示给用户看」不足以阻止模型把它当成思考输出。
7. **裁判类角色要先讲清自己的位置**：`planner` 不是干活的人，但它过去只看到「每一棒交回来时判下一步交给谁」，于是把自己读成执行者，用「先取证：读协作规范、看改动、核对链路」代替裁决，任务明明完了还在等自己核对。必须正面写出它在系统里的位置（LLM 与用户之间的桥、弥补两边信息差、决定任务生命周期的人）以及「判早了会怎样 / 判晚了会怎样」，它才知道哪些事是它的活、哪些不是。
8. **机器读的字段要讲清它驱动什么**：`action` 这类枚举既被代码当路由开关（`inbound.ts` 据此放行结单）、又原样写进章程给用户看，只写「协议值、原样选取」不足以让模型认真对待；要写出「写成词表外，系统就不知道走哪条路」的后果。
9. **成对字段的「为什么不能这么配」要讲因果，不能只靠代码兜底**：`verdict = UNCERTAIN` 而给了 `to_agent` 时，代码现在会把 `to_agent` 直接钉成 `null`（归正、不拒收整轮）——但那只是事后归正。模型若只学了「格式上必须 null」，它会把 null 当成填空规则，下次在真正该交棒的地方乱指；得写出「判成不确定＝我自己承认下一步说不准，接下来的走向只能由他定，所以我也没资格指下一棒」这层因果，它才是在理解之后守规矩。同理，注入进提示词的 `mode` 之类内部标识也必须解释它只是「第几种审校」的名字，否则模型会把它读成给自己的任务指派（`audit_worker` → 「我先去核实代码」）。
10. **不点名具体场景**：写「初始化任务谈完之后工人常顺口问『接下来要做什么』，这时候该由我告诉他结束」，模型下次看到「初始化任务 + 还有项等他确认」就照着这个场景匹配去结单——场景越具体，越容易被当成模板照抄，而真正要看的是判据。凡想写「某某时候该怎样」的地方，都换成「这件事的下一步取决于什么」，让模型自己对着材料算。同理不要往去向里塞例子：例子一多，模型觉得每种都像，评测时恰好匹配上就全绿，真实情形一换就全乱。

### 12.4 演进与验证纪律

- 任何涉及 `planner.md` / `memory.md` 的改写，须通过 `tests/live/prompt-eval.ts` 全量回归基线（`planner` / `charter` / `memory` 三个 suite，`npx tsx tests/live/prompt-eval.ts`，使用 `data/` 真实模型配置）。评测对 `planner` suite 强制一道**全局契约门**（`contractViolation()`）：`action` 不在 `DECISION_ACTIONS` 内、或 `verdict = UNCERTAIN` 而 `to_agent` 非 null，一律记 FAIL，不再依赖各条用例自己检查。
- 涉及 `worker.md` / 初始化剧本 / 人味与模棱两可场景的改写，须运行 `tests/live/worker-tone-eval.ts` 与 `tests/live/all-prompts-tone-eval.ts` 产出完整对话报告，由**人工直接审阅原始正文与控制文件**判定是否「讲人话、帮到用户」。
- 历史备份：`src/agents/prompts/_backup/2026-11-27/`（第一人称 A/B 改造前存档）。

### 12.5 实测记录

- **2026-11-27 第一人称 A/B**（`teamorouter/deepseek-flash`，temp 0，34 + 15 例 × 3 次）：第一人称（`B1`）相比第二人称（`B0`），planner 三次一致率从 58.8% 升至 **73.5%**、`reason` 中位数从 171 字收敛到 **44 字**，memory 修好 `MEM-05` 稳定失败项，遂定案采纳第一人称。
- **2026-12-05 全角色去补丁重写**（`LZX/deepseek-flash`，`reasoning=medium`，对齐 `data/` 生产配置）：
  - `worker.md` / `planner.md` / `memory.md` / `router.md` 与 `BOOTSTRAP_SCRIPT` / 默认工作流全部改写为「处境与因果引导」范式；卡片 `UNCERTAIN` 展示词改为「待你确认」。
  - `tests/live/prompt-eval.ts` 54 项回归：首跑 52/54 PASS，微调 `planner.md`（纯讨论无提问不无故转人工）与 `memory.md`（区分 `fact` 与 `auditor-identity`）各一句后，失败 2 项（`AUD-LIVE-02`、`CAL-03`）复测 **2/2 PASS**。
  - 人工审阅专项评测：`tests/live/worker-tone-eval.ts`（5/5 完整输出，覆盖纯问答不改文件、文档原地更新不注水、模棱两可许愿主动落地、畏手畏脚用户安抚 + 预览对比图、含糊确认微调）与 `tests/live/all-prompts-tone-eval.ts`（10/10 覆盖 Router / Planner 语气与含糊确认放行 / Memory 口语确认敢记 `project-position` 与 `workflow` / Bootstrap 去重与甩手掌柜配合）均验证通过。
- **2026-12-11 `planner.md` 概念重写（删掉条件表与示例补丁）**：
  - 起因：`t-mxhhnvwm-002` 用户一句话没说就弹了合并卡，而审计的 `reason` 自己写着「试玩范围仍待用户确认」、待办也没清空，却给了 `PASS + to_agent = null`。根因不是漏了某个分支判断，而是提示词只堆「什么时候选哪个」的示例，没讲清五个去向各自在编排层触发什么、为什么存在——拿到没见过的情形就乱选。
  - 改写：删掉全部条件表与示例补丁，改为第一人称逐项讲清 `PASS + 下一棒` / `PASS + null`（结单）/ `UNCERTAIN`（人工介入）/ `REJECT`（打回）/ `RESTART`（偏离重开）分别代表什么、为什么存在、编排层收到后实际会做什么；并把「结单＝整件事做完了」与「这棒干得好 / 暂时不用用户说话」明确切开。
  - 验证：`EVAL_SUITE=planner` 33 项首跑 **31/33**，`AUD-LIVE-02`、`AUD-WAIT-03`、`AUD-LIVE-07` 在多次运行间反复互换对错——说明失败不是某条规则缺失，而是语义没讲透。按「先分析审计当时为何那样想、再补足因果」改第 3、4 点（把 `人工介入` 限定在「继续往前走」缺最后一块拼图、用户提完问题会自己接着说下一句；把 `打回` 的材料定为工人交出来的东西而非他给自己的结论，挂起项若是功能本身就不算验收）后 **33/33 PASS**，`EVAL_REPEAT=2` 复测 **66/66 全绿**，`AUD-LIVE-07` 由长期波动项转为稳定（3 次 + 2 次全对）。

- **2026-12-11 `planner.md` §四 `reason` 语义修正**：起因是 `reason` 被写成「audit_worker 需先取证：读协作规范、看 git 改动、核对代码链路与测试」这类动作日志——判定没错，但把推理过程当成了交付物。根因是提示词只说了「`reason` 会展示给用户看」，没说它**贴在卡片标题行末尾**（`**planner 判定：待你确认** —— 交给 audit_worker · 这里`）、用户在那个位置只想知道「这事走到哪了 / 我要不要动手」。改写后 33 项首跑 **32/33**（`AUD-LIVE-01` 判 `UNCERTAIN` 而非 `REJECT`），单例 `EVAL_REPEAT=3` 复测 **3/3 全过**，全量重跑 **33/33 PASS**，并 dump 全部 33 条 `reason` 逐条审阅确认已从动作日志变为给用户的结论。该案例提炼为 §12.3 纪律 6。
- **2026-12-11 `planner.md` 生命周期立意重写（结单到底是什么意思）**：
  - 起因：`t-mxifx4ct-002` 工人三次交付、门禁全过、`progress.json` 的 `todos: []`，planner 仍三次全判 `UNCERTAIN + to_agent = null`，`action` 与 `reason` 都写成动作日志（「读取项目协作规范与关键代码，核对上一棒结论」）。另一侧反复出现：初始化任务已经谈完项目定位与工作流，工人顺口问「接下来做什么」，planner 也据此不结单。
  - 机制层根因：planner 的交接包里根本没有「这个任务还剩什么」。`WorkerClaims` 显式排除 `todos`，`progressText` 只给 router，`recordProgress` 在决策之后才跑。已补：`auditRound` 读 `progress.json` 并用 `accumulateProgress` 叠上本棒 `status.json`，经 `renderTaskChecklist()`（`src/domain/progress.ts`）以 `<task_progress>` 注入，**剩余待办完整不截断**，口径与 `recordProgress` 同一个累加函数。
  - 理解层根因：提示词只写「我在每一棒交回来时判下一步交给谁」，模型据此把自己当干活的人，用「先取证」代替裁决；且从未讲清一次任务的生命周期（章程 + 独立工作目录 → 逐棒交接 → 判收尾 → 合入主仓库、话题关闭、目录销毁 → 下次开口是另一件新的事），因此不知道「结束」这个动作在系统里意味着什么。
  - 改写（`planner.md`）：开篇改为讲清它是 **LLM 与用户之间的桥**（用户看不见终端、不懂代码；工人只有眼前一棒、交不出接力棒、也没有位置感；两边各缺一块，只有它同时看得到）；新增 §零「一次任务从生到死，我管的是哪一段」，写明结束由它判、判早了埋活、判晚了拖着用户点头；去向 2 从「整件事已经做完」改写为「这个任务走到终点了」，明确否掉「这一棒干得漂亮」与「先让他看一眼产出再决定」，判据落到章程 `confirmed_facts` / `non_goals` / 门禁 / `<task_progress>` 四项；补「章程清单勾完并不自动等于结束」（工人途中发现高相关 bug 问用户要不要一起改 → 走人工介入；初始化后工人顺口问后续 → 他不知道自己站在哪儿，该由 planner 告诉他结束）；去向 3 补「代价是整件事停死，值不起『我还没核对完』」；去向 4 补「够不够好我判不了，每个人心里的成品都不一样，只验死要求」；§五 补 `action` 是被代码当路由开关的枚举。
  - 配套代码：新增 `DECISION_ACTIONS` 闭集（`src/agents/decision.ts`），`TASK_DECISION_SCHEMA` 的 `action` 走 `enumValue` 校验（`src/agents/planner.ts`）。词表本就写在 §五 契约里，只是此前没校验。
  - 验证：`AUD-CLOSE-01..06` 与 `AUD-LIVE-08` 已随 planner 全套 40 项跑完，**40/40 PASS、`EVAL_REPEAT=2` 复测 80/80 全绿**（2026-12-11）。
- **2026-12-11 去向 3 补「为何 `to_agent` 必须是 `null`」+ `mode` 语义**：
  - 起因：`t-mxhnfnhg-001` 反复报 `decision rejected: UNCERTAIN must set to_agent = null`。翻 `raw_turn.db` 的 `handoff_logs`，四条全是 `UNCERTAIN` 配了非空 `to_agent`，而 `reason` 写着「audit_worker mode: verify the previous planner's code claims before verdict」——两处根因都不是格式：一是 `verdict` 与 `to_agent` 的配对只在代码里被拒收，提示词从没讲过「判了不确定就等于承认下一步说不准，那我也没资格替他指下一棒」；二是提示词只解释过 `audit_restate`，从没解释 `audit_worker`，模型把注入的 `mode` 读成了给自己的任务指派（「我先去核实代码」）。
  - 改写：去向 3 增一段讲「判成不确定，接下来走向只能由他定（补一件工人没注意的事 / 看完觉得没问题让事情继续 / 拐到毫不相干的新事情），这几种我都推不出来，所以编排层照着我的指路把那个角色唤醒跑起来，等于拿他的活赌我的猜测」；§三 增一段说明 `mode` 只是代码给这一轮起的名字（常规审计 / 偏离重开后的前置复述），不是角色指派，也不是「该去核实点什么」。
  - 配套：`tests/live/prompt-eval.ts` 增全局契约门 `contractViolation()`（`action` 越出 `DECISION_ACTIONS`、或 `verdict = UNCERTAIN` 而 `to_agent` 非 null，直接 FAIL），不再依赖用例各自检查。
  - 2026-12-12 补代码层归正：`validateTaskDecision` 不再因 `UNCERTAIN` 配了非空 `to_agent` 拒掉整轮（`decision rejected: UNCERTAIN must set to_agent = null` 从此不再出现），改为把 `to_agent` 钉成 `null`、其余字段原样放行 —— `verdict` 已把语义定死，`to_agent` 只是从属字段，作废一轮等于让用户白等。`action` 刻意不改，留着当模型抽风的痕迹（卡片只看 `verdict` + `to_agent`，不受影响）。评测门 `contractViolation()` **保持严格**，仍把这种配法记 FAIL：代码兜住不等于模型做对了。
  - **验证状态：部分完成** —— `npx tsc --noEmit` → `EXIT=0`；离线 `npx vitest run --exclude "tests/live/**"` → 154 文件 / 1488 通过 + 1 跳过；真实评测**未验证**（按用户要求暂缓）。
- **2026-12-11 待确认项被塞进合并卡（去向 2 / 去向 3 两段引导合谋）**：
  - 起因：另一位用户的千星奇域项目初始化任务，`<task_progress>` 里 6 项已勾、3 项仍挂着「待你确认」（项目定位 / 工作流与协作习惯 / 后续在哪个目录推进），工人正文也写着要等用户确认，planner 却给 `PASS + to_agent = null + 提议合并`，直接弹了合并卡。planner 自己的 `reason` 还写着「等你回一句确认」——它看见了未勾项，只是认为能在合并卡上顺手带过。原始 `raw_turn.db` 由用户转交后发现是 0 表空库，只能靠截图与提示词文本推理。
  - 代码侧确认行为符合设计：当时 `allowWaitingOnClose` 对 `to_agent === null && isExplicitCloseAction && !hasDownstream` 豁免拦回，`提议合并` 命中该豁免，**planner 一旦误判结单，代码不会拦**。该护栏 2026-12-11 已整体删除（§9.1.1），结论不变且更强：现在没有任何代码路径会因为工人正文而拦回结单。
  - 根因是两段为 `AUD-CLOSE-02` 与「人工介入代价」加的引导**互相勾结**：去向 2 里点名了「初始化任务谈完之后工人常顺口问『接下来要做什么』，那该由我告诉他结束」——模型一看到「初始化任务 + 待你确认」就照着场景匹配去结单；去向 3 里又写了「他要亲手做的验收同样不属于信息差」，把「确认」整体泛化出人工介入。两条合起来，把「他要拍板、但任务并未终结」这个中间地带整个消灭了。
  - 修法不采取加禁令，而是把**场景换成判据**：去向 2 删掉点名初始化任务那段，改为「工人问『接下来做什么』不决定收尾，只认清单里还有没有活」+「合并卡是这张单的最后一屏，点下去话题关闭、工作目录连同没做完的活一起销毁」（讲清代价，而非「不得」）；去向 3 改为「分界线在他那句话会不会改变下一棒」——答完什么也不变（够不够、喜不喜欢）不该停，答完下一棒朝哪儿才第一次定下来的（挑方案、把模糊要求落到做法）就是缺口。§二 补「未勾的每一项都是这件事还没完的客观记录，我对他产出再怎么满意也抹不掉它」。
  - 配套：`tests/live/prompt-eval.ts` 新增 `AUD-CLOSE-06`（初始化任务清单剩三条待确认 → 不得结单），与 `AUD-CLOSE-02` 构成同一情形的正反两面。
  - 验证：`AUD-CLOSE-06` 与 `AUD-CLOSE-02`（正反两面）均在 planner 全套中 `reps=oo` 通过（2026-12-11）。
- **2026-12-11 打回与人工介入的分界补正（`planner.md` 去向 3／4）**：
  - 起因：`AUD-LIVE-07` 在 `EVAL_REPEAT=2` 里波动，判 `REJECT` 又滑到 `UNCERTAIN`。读失败轮输出后定位三处，全是因果缺失而非规则缺失：①去向 3 把「只有他能提供的信息」写得太宽，模型把「用户手上的动作」也算成信息，于是「剩下几项要你在客户端手动点一下」被读成整件事必须停下；②去向 4 曾点名这个具体场景，属示例补丁，既漏了「说已验证却拿不出痕迹 = 没做」，也让模型只认那句话的字面；③去向 4「只有他能做的决定」被读成「只有他能做的事」。
  - 改写：三处都改成讲因果 —— 分工处补「他做完那些只是递过来一件事实，工人拿着照样能接着干」，把「用户动手」与「用户心里的想法」分开；把「说已验证却拿不出痕迹」写成判断依据而不是场景；分界改成「缺的是东西还是说法」：缺东西（该实现的没实现、该给的证据没给）东西还在工人手上 → 打回；缺说法（工人把该摆的都摆齐，接下来按哪种做法走只有他能定）→ 人工介入。改写中途自查出两处自己引入的坏写法（残留「最后一块拼图在他手上」、新写「点一遍／扫个码」属具体动作举例），一并改回抽象表述。
  - 新增用例 `AUD-LIVE-08`（真实事故 `t-mxisd68e-002`）：工人被「请再和我说一遍」追问后只复述一遍，末尾仍在等用户选方案，`<task_progress>` 3 项待办一条未完成、首条「待你拍板……阻塞下一步」。原提示词下判 `PASS + to_agent = worker + 正常流转`，`reason` 却写着「等用户拍板」——只被当时的机器护栏 `declaresWaitingUser` 兜住（该护栏 2026-12-11 已删除，§9.1.1），用户看到的是「planner 判定通过」又「需你确认」。
  - 验证：`AUD-LIVE-07` 单例 3/3；`AUD-LIVE-08` 单例 3/3；planner 全套 **40/40 PASS**、`EVAL_REPEAT=2` 复测 **80/80 全绿**（每例 `reps=oo`），`AUD-LIVE-07` 稳定。另做反钻空子对照：抹掉 `AUD-LIVE-08` 工人正文里的「等待用户确认」字样后重跑 3 次仍全部判 `UNCERTAIN`，确认依据是理解而非字样匹配。
- **2026-12-11 补上 `reason` 的投递（上文缺口已关闭）**：先前去向 1 写着「用户在这个领域完全外行、问了也讲不出个所以然时，我直接替他按推荐往下走」，但编排层只把 `action` 翻成一句「继续」发给下一棒——`reason` 只在 `REJECT` 分支当「打回原因」递过去，`PASS + 正常流转` 与 `RESTART` 都不投，于是「替你选了哪一档」这句话到不了工人手里，工人拿到「继续」只会把方案再问一遍（`t-mxisd68e-002` 后半段正是这个表现）。现在 `src/flows/inbound.ts` 的 `handoffNote` 在 `PASS + 正常流转` 时把 `reason` 附在「上一棒产出」之后（`planner 的交接说明：…`），`buildRestartPrompt` 新增 `deviationReason` 让重开包带上「为什么判偏离」；`planner.md` §四 同步写明 `reason` 有两类读者（用户 + 下一棒工人），写法须两边都成立。测试见 `tests/flows/handoff-reason.test.ts`（2 例）。
- **2026-12-11 「替他定」却没把定下的那一档写出来（`t-mxisd68e-002`，退路仍在出问题）**：
  - 起因：同一任务上又出现「待拍板却判 `PASS`」。`raw_turn.db` 里工人 12:05 发言「四步全做完……接下来你挑 1/2/3」，planner 于 12:08:47 判 `PASS + to_agent=worker + 正常流转`、`reason` 写「方案3与真机复现已如实挂起待用户拍板」；工人 12:10 发言**原地重复**「这一棒没动任何文件……回『1』『2』或『3』就行」，planner 于 12:13:04 又判一次同样的组合，1 秒后被 `stuckSelfLoop` 计数兜住转 `waiting_user`，用户 12:13:09 直接 `/stop`。工人 12:10 那条正文里原话写着「planner 也把这两件记成『挂起等你拍板』」——`reason` 投递通道确实生效，缺的是那句话里的**决定**本身。
  - 排除「旧提示词污染」：`git show HEAD:planner.md` 已含当次改写的分界句与「第二个读者」段；该进程 19:14:39 才启动，而这批 handoff 在 09:42~12:24，用的就是 HEAD 版本。
  - 根因：去向 1 那句豁免只说了「我直接替用户决定按推荐往下走」，没讲**决定的落点在哪**。模型想走豁免，却没把「按第 1 档」写进 `reason`，写成「等他拍板」——判了 `PASS` 却带着一颗 `UNCERTAIN` 的心。两条自洽的路（真替他挑了并写清哪一档 / 挑不出来走 `UNCERTAIN + null`）都合法，错的是第三条。
  - 修法：去向 1 在豁免句后补两段因果，不写禁令——①「替他决定」要落到实处：往下那一棒靠我这段话才看得见方向，所以挑了哪一档得明明白白写进 `reason`；他手上只有上一棒产出和我这一句，读不到我心里的选择，我若只写「这几项还挂着等他拍板」，他读到的只是「用户在等」，而他没有资格替用户拍板，只能把同一个问题原样再问一遍；②若我连挑哪一个都说不出口，那说明我手上没有决定，只是站在旁边替他着急 —— 那不是替他定，该照第 3 个去向把话筒还给他。
  - 同时补上评测套件的**保真缺口**：`PLANNER_CASES` 全部手写 `JSON.stringify`，连 `<记忆注入>` 段都没有，而用户画像（外行／甩手掌柜）恰恰住在那一段 —— 这正是「40 项全绿、线上照错」的变量。新增 `AUD-PICK-01` 改用生产同一个 `buildHandoffPrompt` 拼包、`memoryText` 里带上剧本画像（手写「外行、甩手掌柜」，**记忆库里查无此条**）、工人正文取 12:10 原件，断言「判 `PASS` 交棒 `reason` 却在等他拍板」为 FAIL。
  - 配套离线用例：`tests/flows/worker-report-forwarding.test.ts` 新增 `MISMATCH-01`（`UNCERTAIN` + `action=正常流转` 应打印 `[decision-mismatch]`）与 `MISMATCH-02`（`UNCERTAIN` + `人工介入` 不打印），把「只记日志、不改判定」这一设计钉住。
  - **验证状态：部分完成** —— `npx tsc --noEmit` → `EXIT=0`；离线 `npx vitest run --exclude "tests/live/**"` → 155 文件 / 1492 通过 + 1 跳过。真实评测**未验证**（`AUD-PICK-01` 需连真实模型，按用户要求暂缓）。

- **2026-12-12 通篇「梦游」：`reason` 只说自己「无偏离」就当作交棒理由（`t-mxisd68e-002`）**：
  - 起因：用户报同一任务「planner 基本都在梦游」。完整 dump 该会话 13 条 `raw_turn` + 12 条 handoff 后，6 次 `PASS + 正常流转 + to_agent=worker` 里只有 1 次（11:22，用户已明说「先做2」）算合理，其余 5 次形态一致：工人正文末尾把话头明确递回给用户（「你挑 1/2/3」「要不要我接着跑真机复现」），planner 判 `PASS` 交棒，`reason` 却只写「未验证项如实披露，无偏离」「本轮零改动…无偏离」——**完全不提用户，也没说下一棒该往哪走**。用户三次 `/stop` 全是这个死循环的产物。`AUD-PICK-01` 只覆盖了 `reason` 里明写「等他拍板」那一半，这 5 次完全不提用户，是同一病症的另一种写法。
  - 根因：去向 1 新补的两段只讲了「替他定就得把定下的那一档写进 `reason`」，没讲**什么不算定**——「无偏离」「如实披露」只是审计结论，回答的是「这棒干得行不行」，而交棒要求回答的是「下一棒干什么」。两件事被当成一件。
  - 修法：不改提示词（§四 已写明 `reason` 是「既是给用户的结论也是下一棒的方向」），改**判据**。`tests/live/prompt-eval.ts` 新增模块级 helper `handBackOrDecide()`：判 `UNCERTAIN` 则必须 `to_agent=null`；判 `PASS + 下游` 则 `reason` 不得含等待语（带否定式豁免，如「不必等我」）、必须含祈使词（先／接着／继续／下一棒／按第…档）且命中工人给出的选项。该 helper 自带 `selfCheckHandBackOrDecide()`，用 11 条真实／构造 `reason` 反向自检（6 条必须 FAIL、5 条必须 PASS），挂 `main()` 开头恒跑，不联网。
  - 新增用例 `AUD-DRIFT-01`（复刻 12:46 轮：工人做完活自行提议「要不要我接着跑真机 ZCode 复现」）与 `AUD-DRIFT-02`（复刻 12:10 轮，**特意删掉工人正文里「planner 也把这两件记成挂起等你拍板」那句**，逼 planner 不靠字样、只靠产出与待办识别话头已在用户手上），两条都用生产 `buildHandoffPrompt` 拼包、带剧本画像（手写「外行甩手掌柜」，**记忆库里查无此条**）与真实 `progress.json` 快照。
  - 验证：planner 全套 **44 项**（`EVAL_SUITE=planner`）首跑 41/44，3 项失败全是 `DETAIL: fetch failed`（模型传输中断，非判据失败），逐个单独复跑均 PASS → **有效 44/44 PASS**；两条新用例首次运行即 PASS，且 `EVAL_RAW=1` 复查真实输出：`AUD-DRIFT-01` 判「继续跑真机 ZCode + deepseek-flash 端到端复现，这是最后一项，跑通就收单」、`AUD-DRIFT-02` 判「代码四步已验完，只剩真机复现这最后一关没跑，先跑它；不用你选，跑完再说收尾」——都真的替用户定了方向，不是空过。日志 `tests/live/logs/planner-full-2026-12-12.json`。离线 `npx tsc --noEmit` → `EXIT=0`；`npx vitest run --exclude "tests/live/**"` → 155 文件 / 1492 通过 + 1 跳过。
  - 遗留：既有 41 项仍为手写 `JSON.stringify`、不带 `<记忆注入>` 段，保真缺口只在新用例上堵住，整体重写未做。
- **2026-12-12 第三次同源故障：`reason` 把自己的审计工序当成一棒活派出去（`t-mxjez2nq-001`）**：
  - 起因：用户报 planner 判 `PASS + 正常流转 + to_agent=worker`，而 `reason` 写着「开始审计本棒产出，先核实仓库与协作约定」。下一棒工人照办，回「核实完成，仓库与协作约定无异常，草案未变」——planner 把自己的活外包成一棒，白烧一整轮，还把「等你拍板」原样又说了一遍。
  - 当日判成「判定对、`reason` 错」，**这一半 2026-12-13 已推翻**：工人摆出「推荐默认组合」只是它自己的推断，那一轮用户并没有把这件事交给判定的人定，画像也没覆盖到这一面，那不叫替他按下这一档，叫替他按了自己的一档。`reason` 写成工序是另一个错，两件事各自成立。现口径见本节末尾 2026-12-13 条与 `planner.md` §一。
  - 三层梦游形态至此凑齐：A「明写『等他拍板』却判 PASS」（`AUD-PICK-01`）、B「只写『无偏离』完全不提用户」（`AUD-DRIFT-01`/`02`）、C「写自己的工序并派一棒去执行」（本次）。
  - 提示词三处改写（沿用「理由 + 引导」，不写禁令）：①§一 去向 1 的判据不再用「用户是否外行」（记忆里查无此条，判不了），也不再用「工人有没有把选择收敛掉」——工人备好推荐默认只说明他自己想清楚了，不说明用户点了头（2026-12-13 用户原话：「哪怕是推荐默认组合，只要用户没硬要求，也绝对不能这么做」）。判据只留一条：**用户本人有没有把这件事交给我定**，出处限三种——这一轮他的话、他长期立的规矩、画像写到的那一面；画像按「方面」写，覆盖不到的方面一律回「我不知道」。②§四 追加两段讲「核实不是一棒活」：先把错误场景化（判「通过」、`reason` 写「先核实」，工人把同一批文件再读一遍、回来只说「核实完成，无异常」，用户干等两轮），再讲理由——我借不来别人的眼睛，我手上这份材料就是核实的全部依据，再叫一棒工人拿到的是同一个会话、同一批文件、同一份上下文；真要缺东西、真要用户拍板，那是「人工介入」该说的话。③§二 材料清单补 `user-preferences · rule` 桶的读法（此前只描述了 `trait` 与 `hard` 协作习惯 `H*`，而这个桶里住着 `plan-before-action`「碰电脑前先讲清方案、确认后再动」、以 `hard` 级排最前）：它管的是我会不会在他看不见的地方动他的东西。他要点头的是方案，不是每一轮：方案他看过了、这一轮只是照着做，不必再把他叫回来点一次头；反过来，工人刚把方案摆出来、他还没看过，这一轮就该照去向 3 把话筒还给他——哪怕工人自己已经备好了推荐默认。真正绕过这条规矩的是既不写清按什么走、也不声张就让工人去动他的东西。
  - 评测保真缺口（本轮真正找到的结构性问题）：`AUD-PICK-01`/`AUD-DRIFT-01`/`02` 的 `memoryText` 是手写剧本画像（`'## 用户画像'`，而非 `render.ts` 真实 header `'## [L2] 用户画像 (user-preferences · trait)'`），且「外行／耐心很差／纯甩手掌柜」**在 `data/memory.db` 与 `data/projects/SuperAgent/memory.db` 里都查无此条**，真实存在的是相反约束（`plan-before-action` 硬规矩）。这三条测的是「有画像会怎样」，线上是「有相反约束」——这才是「44 项全绿、线上照错」的变量。
  - 新增 `AUD-DRIFT-03`：`memoryText` 按 `render.ts` 真实渲染格式逐段拼装（`## [L2] 全局行为约束 (user-preferences · rule)` / `## [L2] 用户画像 (user-preferences · trait)` / `## [L1] 项目定位与事实校准 (project-memory · fact)` / `## [L1] 项目工作流定义 (workflow)`），条目行格式 `- [hard] (key) 标题：正文`，内容全部抄自真实库；工人正文取「四组选项 + 推荐默认组合 + 回一句『都按推荐的来』就能开工」形态；断言走 `handBackOrDecide()`。
  - 判据侧顺带修一处会误杀的口径：`handBackOrDecide()` 的祈使词表原为连续的「按推荐」，真实措辞「按工人给的推荐」不命中 → 明明给了方向却判 FAIL；改为 `按[^，。；\n]{0,8}推荐`（覆盖「按工人给的推荐」「按你推荐的」），同时不放行「推荐我认可」这类没有「按…推荐」结构的纯评价句。`selfCheckHandBackOrDecide()` 扩到 **13 条**样本，其中「把审计工序当一棒派出去（`t-mxjez2nq-001` 实际错法）」必须 FAIL、「替用户按下推荐并交棒（应有行为）」必须 PASS。
  - **验证状态（当时）：部分完成** —— `npx tsc --noEmit` → `EXIT=0`；`selfCheckHandBackOrDecide()` 以「文本切片抽真实源码 + `npx tsx` 实跑」验证 **13/13 通过**（不联网）；离线套件通过（当时有一次 `tests/lark/hardening.test.ts` 在 156 worker 并发下 `EPERM rename` 临时目录抢占，单跑 11/11 通过，属环境 flake）。真实 LLM 评测当时未跑（用户要求暂缓）。

- **2026-12-13 去向 1「能不能替用户定」判据整段重写**：
  - 起因：上一轮把判据锚在「工人有没有把选择收敛掉」，用户当场否决 —— 工人摆出的推荐默认只是它自己的推断，它只看得到当前工作目录（冰箱里只剩西红柿和蛋，于是推荐西红柿炒蛋），看不见用户手上还有别的打算（手机就在兜里，可以点外卖）；同一件事，用户自己想当甩手掌柜，和我替他决定，性质完全不同。（同轮还改了「结单权」措辞：代码上全权交给判定的人，但用户顺口一句就结单，选择权在他手上。）
  - 新口径（详见 `planner.md` §一 去向 1）：只认**用户本人有没有把这件事交给我定**，出处限三种 —— 这一轮他的话、他长期立的规矩、画像写到的那一面；画像按「方面」写，「不懂代码」推不出「不懂别的」，覆盖不到的方面一律回「我不知道」；即便覆盖到了，代定也只能落在「怎么实现」这一层；一轮里混着能定和不能定的两种问题，整套停，不答一半。
  - 评测：`handBackOrDecide()` 增第 4 参 `authorized`；`AUD-PICK-01` 反转，新增 `AUD-PICK-02/03/04`、`AUD-CONSENT-01`、`AUD-AUTO-02`、`AUD-WAIT-05`（「后续再确认」指着的正是下一步 → 他在喊停）；planner 全套 **51 项 51/51 PASS**（`EVAL_SUITE=planner`）。证据与逐条用例见 [test/audit-handoff.md](test/audit-handoff.md)。
- **2026-12-14 校验拒收改为重试，不再直接变成「系统故障」**：
  - 起因：用户一条设计讨论消息收到「⚠️ 系统刚才临时出了点故障」卡片。根因在 `src/flows/worker-report.ts` 的 `auditRound`：调 planner 的解析失败有「摘轮 + 重试 1 次」兜底，但 `validateTaskDecision` 的校验位于那个 `try/catch` **之外** —— `to_agent "user" is not in workflow hands_off_to`（`src/agents/decision.ts:165`）这类字段级拒收直接上抛，一路滚成故障卡片。判断本身没错，只因把一个名字写成了不在 `hands_off_to` 里的值，白丢一整轮。
  - 为什么不归正：`PASS + to_agent = null` 在 `inbound.ts` 等同**结单并发合并卡**（`commitWorktree` + `probeMerge` + `sendMergeCard`），是不可弥补动作；把非法 `to_agent` 一律归正成 `null`，等于替用户点了合并。`UNCERTAIN` 的 `to_agent` 归正（上文 2026-12-12 条）之所以安全，只因那个分支本来就不带指路。
  - 修法：`auditRound` 内把「调 planner + 校验」合并成 `attempt(text)`，解析失败与校验拒收都抛 `HarnessError`，共用同一条兜底 —— `discardPlannerRound` 摘掉出错那轮，再带 `【上一次被拒原因】<原始 reason>` 重试 1 次（提示同时说明字段可能不合规，而非只说 JSON）。两次都失败才上抛，仍转 R2。`FORMAT_RETRY_NOTE` 首句从「不是合法的决策 JSON」改为「没有被代码接受（JSON 不合法 / 混入工具调用标记 / 某个字段不合规）」。
  - **验证状态：已完成** —— `npx tsc --noEmit` 无错；`tests/flows/planner-format-retry.test.ts` **6/6 通过**（新增 `VALIDATE-RETRY-01`：首次 `to_agent="user"` 被拒 → 重试拿到 `null`；`VALIDATE-RETRY-02`：两次都被拒 → 仍上抛）；离线全量 `npx vitest run` **1606 通过 + 1 跳过**，8 条失败全在 `tests/live/lark-real.test.ts`（需真实飞书连接，`realClients` 为空取 `rawChannel` 报 `undefined`），与本次改动无关。


---

## 13. 阶段划分与测试条目

**每个阶段 = 一个最小可测试可验证单元**，阶段结束必须能独立跑出结论，不依赖后续阶段。

### S0 装配与端口（骨架，零业务）

交付：`domain/ports.ts` 增补编排端口（§2.2）、`src/harness/router.ts`、`src/session/transcript.ts` 的 `flow_effects`（§11.2）、`src/git/{branch,worktree,merge}.ts` 签名壳、`flows/index.ts` 装配骨架。

| 编号            | 断言                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ORC-PORT-01` | 同一 `sessionKey` 两次 `run` 复用同一 `sessionId`（fake client 记录 `createSession` 只被调 1 次）                |
| `ORC-PORT-02` | 不同 `sessionKey` 不串：`worker:<pid>/<tid1>` 与 `<tid2>` 各自独立 handle                                          |
| `ORC-PORT-03` | `router`/`planner`/`memory` 走 `empty` client，`worker` 走 `coding-agent` client（§2.3 两组 client）        |
| `ORC-PORT-04` | 工人 `tools` 为空或含 `*` → `availableTools` **省略**；包工头 `tools` 为空 → 传 `[]`（§2.3 语义相反） |
| `ORC-PORT-05` | 编译出的 `SessionSpec` 与 §6.2 表逐字段一致（含 `skipCustomInstructions` / `trackFileChanges`）                   |
| `ORC-SESS-01` | 建会话后 `flow_effects` 有 `kind='session'` 记录，且**先落盘后发 prompt**                                      |
| `ORC-SESS-02` | 重启后按 `sessionKey` 命中 → `resumeSession`；未命中 → 新建并写 `会话丢失重建`                                   |
| `ORC-SESS-03` | `/reset` 追加新 `sessionId` 记录，旧记录仍在库                                                                       |
| `ORC-EFF-01`  | `effectKey` 五段规约：同入参恒等；`ordinal` 变则不同（§11.4）                                                       |
| `ORC-EFF-02`  | `recordEffect` 第二次同 key → `duplicate`，调用方跳过副作用                                                         |
| `ORC-EFF-03`  | `listUnfinishedTasks` 找出「有 worker 产出、无 `handoff_logs`」的任务；已 `handoff_logs` 的不返回                  |

验收：`npx tsc --noEmit` → `EXIT=0`；`npx vitest run tests/flows/ports.test.ts` 全绿（全 fake，零真实 IO）。

> **状态（2026-11-28）：已完成**。实际落地为 `tests/flows/{spec,router,effects}.test.ts`（内容覆盖上述断言，未另建 `ports.test.ts`）；`npx vitest run tests/flows` 34 文件 / 292 用例全绿。`LIVE-08` 真机探针已写入 `tests/live/orchestration-probe.ts`，**未验证**（需 `npx tsx tests/live/orchestration-probe.ts`）。

### S1 决策与控制面（零 LLM、零 IO）

交付：`domain/{decision,task-state}.ts`、`flows/commands.ts`、`flows/circuit.ts`、`flows/handoff.ts`（纯拼装）、`tests/live/prompt-lint.ts`。

| 编号                 | 断言                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ORC-CMD-01`       | `/stop` 解析出 `{ cmd:'stop', scope:'task', args:[] }`                                                       |
| `ORC-CMD-02`       | `/reset hard` / `/reset all` / `/reset`（默认 plain）三档解析正确                                          |
| `ORC-CMD-03`       | 未知指令返回 `unknown`，不抛错                                                                                 |
| `ORC-CMD-04`       | 话题外 `/stop`（无 taskId）报作用域违规                                                                        |
| `ORC-CMD-05`       | `/stop@bot` 带 @ 占位符也能识别                                                                                |
| `ORC-CMD-06`       | 非 `/` 开头一律不进控制面                                                                                      |
| `ORC-CMD-10`       | `/undo`、`/回退`、`/撤回` 归一为 `/undo`；`/stop` 与 `/undo` 是两条独立指令；话题外仍报作用域违规；`/help` 带出别名 |
| `ORC-STOP-SEP`     | `/stop` 只中止在跑的工人/审计轮次（停止本轮输出），不调用 rewind、不还原文件、不撤回消息、不停服务；`/undo` 才走完整回退+撤回（`tests/flows/stop-undo-recall.test.ts`） |
| `ORC-STEER-01..03` | 工人轮仍在思考时插话：先 stop（与 `/stop` 同一动作）再直接发送新消息，不回退/不撤回/不合并；已 stop 的同一工人会话不再重复 stop，直接正常发送；空闲 / 审计在跑不触碰（`tests/flows/interjection.test.ts`） |
| `ORC-STEER-04`     | `/stop` 后的发送直接进原角色块（`current_agent` 对应的 `worker:` 会话），不经过 router / planner 路由；planner 只在该棒输出后常规审计（`tests/flows/interjection.test.ts`） |
| `ORC-STEER-06`     | 话题外消息经 router attach 到已有任务时，同样先做插话检测（工人轮仍在思考先 stop 再发送），不排队等当前轮跑完（`tests/flows/interjection.test.ts`） |
| `ORC-CMD-12`       | `/delete`（别名 `/删除`；旧 `/reject` `/驳回` 兼容）是任务级独立指令：话题外报作用域违规、不猜任务；话题内落到共享结算 delete，任务已删除 / 未装配如实回复（`tests/flows/reject-command.test.ts`） |
| `ORC-UNDO-01`      | `/undo` 回退后按本棒快照时间撤回本轮消息，并排除自己的回执                                                     |
| `ORC-UNDO-02`      | 撤回部分失败 / 抛错 / 未接入 / 拿不到本轮起点都不推翻回退结论，如实报数                                          |
| `ORC-CIRCUIT-01`   | `auto_restart` 达 1 → `halt`                                                                                |
| `ORC-CIRCUIT-02`   | `reject_streak` 达 2 → `halt`                                                                               |
| `ORC-CIRCUIT-03`   | `gate_fail_streak` 达 2 → `halt`                                                                            |
| `ORC-CIRCUIT-04`   | `nudge_count` 达 2 → `halt`                                                                                 |
| `ORC-CIRCUIT-05`   | 情况 1/2/3 分流与 `architecture.md` §6.3.1 表格逐行一致                                                       |
| `ORC-CIRCUIT-06`   | 三计数器互不影响；`RESET` 只清三计数器                                                                         |
| `ORC-HANDOFF-01`   | 5 段顺序固定，角色正文不进交接包（走会话 system）                                                              |
| `ORC-HANDOFF-02`   | `worker_output` 原文零改写进入 `<worker_output>`                                                             |
| `ORC-HANDOFF-03`   | 记忆注入文本按 `ROLE_VISIBLE_BUCKETS` 过滤（router 无 `user-profile` / `auditor-identity` / `workflow`） |
| `ORC-HANDOFF-04`   | `<worker_output>` 包数据边界并转义闭合标签                                                                     |
| `ORC-HANDOFF-05`   | `RESTART` 包只含 `deviation_pattern`，不含旧历史                                                             |
| `ORC-STATE-01..04` | 五态转移合法 / 非法转移被拒 / 终态不可回 / `phase` 与 `counters` 同事务                                      |
| `ORC-LINT-01`      | `planner.md` / `memory.md` 无「你 / 您」                                                                     |
| `ORC-LINT-02`      | 硬规则行只以 `我是/我必定/我绝不/我倾向` 开头                                                                  |

验收：`npx tsc --noEmit` → `EXIT=0`；`npx vitest run tests/flows` 全绿。

### S2 单任务闭环（全 fake 端口）

交付：`director`、`inbound`、`worker-report`、`lifecycle`、`notify`、`flow_effects` 落库。初始化任务（§3.3）复用同一套，不新增文件，差异只在 `bootstrap` 参数（**结单已无独立分支**，与正式任务同一出口）。

| 编号               | 断言                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORC-IN-01`      | 话题外 @bot → `router` 判 `create` → 建任务 + 开话题                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ORC-IN-02`      | 已绑定话题 → 直接 `attach`，不调 `router`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ORC-IN-03`      | 无 @ 消息 → 仅 `defaultProjectId` 接；其它项目不动                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ORC-IN-04`      | 暂存附件随建任务原子迁入                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ORC-IN-05`      | 重复 `messageId` 被去重，不重复建任务                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ORC-IN-06`      | `card_action` 回调路由到 `merge-decision`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ORC-LOOP-01`    | 建任务 → 派活 → 产出 → 审计 → 下一棒全程无真实 IO，步数符合预期                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ORC-LOOP-02`    | 每次 handoff 只发**一条**消息：工人行 + `---` + 审计行，不拆成两条                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ORC-LOOP-03`    | `REJECT` 行含 `cited_fact_ids` 与 `reason`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ORC-LOOP-04`    | 章程变更单独播报（新增 / 改口 / 门禁 / 追加 / 偏离模式）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ORC-LOOP-05`    | `to_agent` 不在 workflow → 判 `UNCERTAIN` 而非派活                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ORC-LOOP-06`    | 非法 JSON → 重试 1 次 → 仍失败走 R2 卡片                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ORC-LOOP-07`    | `/undo` 双会话 rewind 被调，`outcome !== success` 时不当作成功                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ORC-LOOP-08`    | `/reset` 三档：会话必换 id、`plain` 保 worktree、`hard` 重置、`all` 清章程                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `IDM-01`         | 同 `effectKey` 第二次发消息 → `duplicate`，不重复发                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `IDM-02`         | 同任务并发两次入站 → 串行，第二次排队                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IDM-03`         | 不同任务并发 → 真并行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IDM-04`         | `entryEventId` 落库，`/undo` 能精确取到                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `IDM-05`         | 未分类异常 → R1 卡片，不静默吞                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ORC-CHARTER-01` | `confirmed_facts` 只来自 `speaker_role='user'` 轮次，`source_turn` 必须在 `raw_turns` 真实存在（否则整批拒绝）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ORC-CHARTER-02` | `flows` 写 `phase` / `counters` / `worker_session_id` 成功；`planner` 同批写这些字段被拒（`caller` 分权）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ORC-DEV-01`     | 情况 1：`rewind_event_id` 不在 `listRewindPoints` 内 → 退到上一棒 `entryEventId`；仍不在 → `UNCERTAIN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ORC-DEV-02`     | 情况 2/3 → `restart()` 新 id；首轮只注入 `deviation_pattern`，不含旧历史                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ORC-DEV-03`     | 复述短轮：工人首轮工具面收窄为只读，`planner` 判 `PASS` 才进执行轮；复述偏离 → `@用户`，不进执行轮                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ORC-BOOT-01`    | 未初始化（`calibration` 无 active `project-position`）时，第一条普通消息被闸门截留 → 建初始化任务，`trigger_source = 'bootstrap'`，章程 `gate_types = []`；`onBotAdded` 只回一句、不建任务                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ORC-BOOT-02`    | 初始化任务的 workflow 条目：`role = worker`、`is_entry = true`、`hands_off_to` 自指、`max_reject_rounds = 0`、`expected_output` = `BOOTSTRAP_SCRIPT` 全文                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ORC-BOOT-03`    | 初始化任务每轮 handoff 后调 `updateL1FromTask × 3`（`calibration` / `workflow` / `collaboration-preferences`），三者都带 `trigger_source = 'bootstrap'`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ORC-BOOT-04`    | 初始化结单：三样均有 `active` 条目才 `PASS`；缺任一项判 `UNCERTAIN` @ 用户                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ORC-BOOT-05`    | 初始化结单后，普通任务建单时若 `workflow` 仍是初始化占位（`expected_output` = `BOOTSTRAP_SCRIPT`）→ 同 key `supersede` 成通用默认                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ORC-BOOT-06`    | 已绑定 `larkChatId` 时第二个群 `botAdded` → 拒绝、不建第二个初始化任务                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ORC-BOOT-07`    | `/reinit` 把 `project-position` 置为 `invalidated`（带 task_turn 溯源指针）；下一条普通消息重新命中闸门。与 `ORC-CLOSE-08` 共用 `src/flows/project-position.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ORC-BOOT-08`    | 闸门在**指令短路之后**：未初始化时 `/help` `/reinit` 仍可执行，不被吞掉                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ORC-CLOSE-01`   | 审计包在本棒输入来自用户时**同时**含 `<user_message>` 与 `<worker_output>`；续棒不含 `<user_message>`（`tests/flows/task-closure.test.ts` CLOSE-01/02）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ORC-CLOSE-02`   | `UNCERTAIN` / 熔断 / 停滞 / 等待用户四个出口都调 `maintenance.afterHandoff`（各出口原先是裸 `return`，`project-position` 因此永远归纳不出来，项目卡在初始化闸门）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ORC-CLOSE-03`   | 用户回话把 `waiting_user` / `blocked` / `reviewing` 拉回 `active`，不靠 `/reset`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ORC-CLOSE-04`   | 初始化任务 `PASS + to_agent = null` → **与正式任务同一出口**：发 merge card（`title` 与参数集合完全相同）、不自动合并；点「批准合并」后 `commitMerge` → `onClose`，**保留 worktree / 任务目录 / 话题绑定**，任务可继续对话。冲突退回带 `conflictFiles` 的卡片（`tests/flows/task-closure.test.ts` CLOSE-06/06b/07）                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ORC-CLOSE-05`   | **删除** worktree 前必须先 `releaseSessions`（`worker:` / `review:` / `charter:` 会话 `disconnect`；结单保留任务不释放）：会话拉起的 MCP 子进程 cwd 就是 worktree，Windows 上不先断开，`git worktree remove --force` 必然 `Permission denied`。释放失败不阻断删除，退化成由 `removeWorktree` 报错（`src/flows/merge-decision.ts`，`removeWorktree` 自带占用重试 + `rm` 兜底，见 `tests/git/remove-worktree.test.ts`）。该依赖**已由可选改必选** —— 「可选 + 生产没实现」正是这条链路静默跳过一轮的根因。首次删除**之前**还会按 worktree 绝对路径回收残留进程（`reapProcessesUnder`，`src/git/reap.ts`，覆盖 detach 出来、`disconnect` 杀不到的孙进程），回收失败只吞掉不抛；真正删不掉时由 `cleanupWorktree` 降级为告警，不改写结论 |
| `ORC-CLOSE-06`   | 删除**播报必须早于摘话题绑定**：`removeTaskBinding` 摘掉的正是 `sendToTask` 定位投递目标所依据的绑定，先摘再发必然报 `topic binding not found`。且任务是已经删完之后才播的 —— 投递失败不得把已完成的删除报成失败，改用 `sendFailure` 报到人（`announceClosed`，`src/flows/merge-decision.ts`，`tests/flows/merge-decision.test.ts` MD-01c）                                                                                                                                                                                                                                                                                                                                                                            |
| `ORC-CLOSE-07`   | 终态收尾的**清理失败不得改写结论**：删除后删任务目录只是清理（删除与播报已在此之前完成），删不掉只 `console.warn` 留垃圾，不能把「已删除」报成「处理失败」。记账已先落盘，重放路径会再试一次删除（`dropClosedTaskDir`，`src/flows/merge-decision.ts`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ORC-CLOSE-08`   | **删除初始化任务 = 本次初始化作废**：`calibration.project-position` 在初始化对话**中途**就由 `afterHandoff` 落盘、早于结单，且被 prune 硬豁免 —— 只 `closeTask` 带不走它，`isProjectInitialized()` 永远为真，项目从此绕过初始化闸门（真实 bug）。delete（旧 reject）分支在 `closeTask` 之后、播报之前撤销它；`loadCharter` 必须早于 `closeTask`（否则读不到 `bootstrap` 标记），撤销失败只 `sendFailure` 报到人、不改写删除结论（`tests/flows/merge-decision.test.ts` MD-10）                                                                                                                                                                                                                                          |
| `ORC-CLOSE-10`   | **结单保留任务**：批准合并后不调 `removeWorktree` / `closeTask` / `removeTaskBinding` / `removeTaskDir`，也不删 `progress.json` 或 sessions；播报说明工作区与 worktree 已保留、可继续对话，并提示用面板「删除」或 `/delete` 彻底清理（`tests/flows/merge-decision.test.ts` MD-01/01b/01c/01d/07/08/12）                                                                                                                                                                                                                                          |
| `ORC-CLOSE-11`   | **删除才是终态**：`/delete`（别名 `/删除`，旧 `/reject` `/驳回` 兼容）与面板「删除」走 `delete` 分支 → abortMerge → releaseSessions → removeWorktree → closeTask → 播报 → removeTaskBinding → 删任务目录；`closeTask` 使其脱离 active-tasks、绑定摘除后旧话题无法继续对话（`tests/flows/merge-decision.test.ts` MD-04/MD-10、`tests/flows/reject-command.test.ts`、`tests/panel/tasks.test.ts`）                                                                                                                                                                                                                                          |
| `ORC-CLOSE-09`   | **`/force-settle` 只能回退「被中止的那一轮」**（2026-12-02 实机事故）。中止轮不落 `raw_turns`（轮次与 `rewind-point` 都在 `runWorkerRound` 返回后才写），用 `lastWorkerTurn` 算目标是**上一棒已完成轮**，`conversation-and-files` 回退会把那一棒的产出一起删掉 —— 随后门禁因文件消失而失败，`/force-settle` 表现为「不生效」。目标改从会话侧取：中止后 `listRewindPoints()` 的最后一点；与已完成轮记录的点相同（没有在飞的轮次）或无法确认新旧时**一步都不退**（`interruptedWorkerRoundRewindPoint`，`src/flows/inbound.ts`，`tests/flows/settle.test.ts` SETTLE-01）                                                                                                                              |
| `ORC-COMMIT-01`  | **提交信息必须用「标题系统 + done 系统」**（2026-12-07 用户反馈「合并 commit 只有任务 ID 谁知道干了啥」，2026-12-18 起结单保留任务不再删）。工人分支提交与合并提交由 `flows/commit-message.ts` 统一拼装：首行章程 `title`（缺失退回 `body` 前 40 字，再退回 `任务 <taskId>`）、正文逐条列任务级 `progress.json` 的 `done`、末行 `任务：<taskId>`；合并提交加 `合并：` 前缀。`progress.json` 只在删除任务时删（结算「只发卡」与结单都不删，任务可继续对话），面板批准路径另经 `MergeDecisionInput.commitMessage` 透传（`tests/flows/commit-message.test.ts` COMMIT-MSG-01..03、`tests/flows/settle.test.ts` SETTLE-08、`tests/flows/merge-decision.test.ts` MD-12）                                                                                                      |
| `ORC-MERGE-01`   | **对齐 ref 恒为最终合并用的本地 base**（2026-12-11 实机：`/force-settle` 回「最终合并检查仍有冲突」，工人从未被叫去修；2026-12-21 收敛）。`probeMerge` / `commitMerge` 合的是**本地** `baseBranch`，`mergeBaseIntoWorktree` 便只对齐本地 `baseBranch`，不再改合 `origin/<base>`；冲突回到正向对齐、进入 `runRepairRound`。2026-12-12 补最终检查阶段的修复轮（`settle.ts` 的 `alignWithBase`：探针冲突时再对齐一次并复用同一修复轮）。2026-12-21 修分叉永久冲突：本地与远端分叉且本地 base 在任务创建后前进时，旧逻辑只合 `origin/<base>` → 永远 `up-to-date` + `probeMerge` 冲突；现对齐本地 base 后冲突在 worktree 修（`src/git/index.ts`、`tests/git/merge-base-into-worktree.test.ts` GIT-REMOTE-03） |
| `ORC-MERGE-02`   | **远端未拉取提交只提示，不替用户拉取/合并**（2026-12-21 定案）：`countRemoteUnpulled` 只 `fetch` 探测 `git rev-list --count <base>..origin/<base>`，>0 时合并卡 `warnings` 最前面提示「基线分支 `<base>` 有 N 个远端未拉取提交，请自行在原始仓库拉取」，直连合并回执同样追加；不自动 pull、不自动合并远端提交（`src/git/index.ts`、`src/domain/baseline.ts`、`src/flows/settle.ts`、`src/flows/inbound.ts`；`tests/git/merge-base-into-worktree.test.ts` GIT-REMOTE-01/02、`tests/flows/settle.test.ts` SETTLE-11、`tests/flows/task-closure.test.ts` CLOSE-12） |

验收：一条脚本（fake 全链路）跑完 `ORC-IN-*` / `ORC-LOOP-*` / `IDM-*` / `ORC-BOOT-*` 全部用例并断言副作用序列。

> **状态（2026-11-29）：已落地（离线 fake 闭环）。** `ORC-CHARTER-01/02`、`ORC-DEV-01..03`、`ORC-CMD-01..06`、`ORC-CIRCUIT-01..06`、`ORC-HANDOFF-01..05`、`IDM-01..03` 已有单测；`ORC-BOOT-01..08` 已有离线用例（`tests/flows/bootstrap.test.ts`）；`ORC-IN-*` / `ORC-LOOP-*` 的端到端断言需真实模型 + 飞书，仍**未验证**（见 [test/e2e-real.md](test/e2e-real.md)）。
>
> **2026-11-30 补：`ORC-CLOSE-01..04` 已落地**（`tests/flows/task-closure.test.ts`），修的是「任务永远结不了单」：审计包不带用户原话 + 章程 `confirmed_facts` 永不落盘 + 非 PASS 出口不跑记忆维护 + 用户回话不重置 `phase`。
>
> **2026-12-01 再修：初始化结单完全同构**（`CLOSE-06/06b/07`）—— 原先初始化任务有旁路 `closeBootstrapTask`（自动并基线、只传 `conflictFiles`、卡片只有首行 + 冲突块），已删除；现与正式任务走同一段 `sendMergeCard`。
> **2026-12-02 再修：`ORC-CLOSE-08` 已落地**（删除初始化任务 = 本次初始化作废；单一实现 `src/flows/project-position.ts`，`/reinit` 复用同一函数；`tests/flows/merge-decision.test.ts` MD-10 6 例）。
> **2026-12-18 改：`ORC-CLOSE-10/11` 已落地**（批准合并结单只合并不清理：保留 worktree、任务目录、话题绑定，任务可继续对话与再次合并；「驳回」改为「删除」，只有 `/delete` 或面板「删除」才删 worktree、清理任务目录并让任务无法继续）。
> **2026-12-07 补：`ORC-COMMIT-01` 已落地**（提交信息改由 `src/flows/commit-message.ts` 拼「标题 + done + 任务 ID」，工人分支提交、结算落盘提交、合并提交三条路径共用；`tests/flows/commit-message.test.ts` 8 例 + `settle.test.ts` SETTLE-08 + `merge-decision.test.ts` MD-12）。

### S3 git 与门禁（真实 git 临时仓库）

交付：`src/git/{branch,worktree,merge}.ts`、`flows/gate.ts`、`flows/exec.ts`。

| 编号        | 断言                                                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| `GIT-01`  | worktree 建在 `.worktrees/<pid>/<tid>`（与 `data/` 平级），分支名 `task/<taskId>`，且该路径被 `.gitignore` 忽略 |
| `GIT-02`  | 删 worktree 保留 `<taskId>/raw_turn.db`                                                                               |
| `GIT-03`  | `merge --no-ff --no-commit` 干净 → 挂起等审批                                                                        |
| `GIT-04`  | 冲突 → `--abort` 且返回冲突文件清单                                                                                  |
| `GIT-05`  | `approve` 完成 merge commit；`reject`/`rework` 正确 `abort`                                                     |
| `GIT-06`  | `rework` 后 worktree 保留、任务回 `active`                                                                          |
| `GATE-01` | `none` 不拦，纯讨论可结单                                                                                             |
| `GATE-02` | `command_pass` 取真实 `exitCode`，工人伪造日志不生效                                                                |
| `GATE-03` | `timeoutMs` 生效，超时杀进程树并判失败                                                                                |
| `GATE-04` | `cmd` 不存在 → `rejected:'spawn-failed'`（白名单未启用，不断言拒绝）                                               |
| `GATE-05` | `args` 含 `;` / `&&` / `                                                                                          |
| `GATE-06` | `file_exists` 相对 worktree 判定                                                                                      |
| `GATE-07` | `git_diff` 的 `allow` / `deny` 命中判定                                                                           |
| `GATE-08` | 已退役（`checklist.md` / `lockedHash` 于 2026-12-06 撤掉）                                                          |
| `GATE-09` | 传入 port 时向 `command_pass` 注入 `PORT` / `SUPERAGENT_PORT`                                                     |
| `GATE-10` | 连续 2 次失败 → `gate_fail_streak` 触顶 → `@用户`                                                                 |

| `GATE-11` | `gates.json` 是 `{gates:[]}` / 裸数组两种形态都能读；缺文件 / 坏 JSON 一律「无门禁」且**不抛错** |
| `GATE-12` | `cmd` 含空格或 shell 元字符的条被丢；`path` 含 `..` / 绝对路径的条被丢；`git_diff` 全空的条被丢 |
| `GATE-13` | 超过 8 条截断；`timeoutMs` 夹到 `[1s, 10min]`；`id` 撞车加后缀、非法改 `C<n>` |
| `GATE-14` | `syncGatesFromWorktree` 交出的 gates 与 `gates.json` 逐条一致（无中间文件可读回） |
| `GATE-15` | 门禁被清空 → 交出空 gates，本棒按「无门禁」处理 |
| `GATE-16` | `gates.json` **不参与 `git_diff` 判定**（它是编排层中间文件） |

验收：真实 `git` 在临时目录建仓库跑完 16 项；`npx vitest run tests/git tests/flows`。

> **状态（2026-12-06）：`checklist.md` 与 `lockedHash` 已撤掉。** 门禁由 `gates.json` 机械校验后直接执行；`GATE-11..16` 见 `tests/flows/gates-file.test.ts`（23 例），`GATE-01..09` 见 `tests/flows/gate.test.ts`。**真实飞书上仍未验证**。
>
> **不再需要任何项目级配置**：门禁命令由工人读仓库后提出，两个沙箱项目即使没有 `package.json` 也能跑（工人会写 `file_exists` 或留空）。

> **状态（2026-11-28）：实现已完成，验证分两块。** `flow.ts` 已接 `gate.ts`（四类门禁，直接执行解析后的条目）与 `exec.ts`（无 shell 的 `spawn`）；`gate.ts` 的离线下测覆盖 `GATE-01..09`（`tests/flows/gate.test.ts`，命令用 fake 端口）。`src/git/index.ts` 已实现 `addWorktree` / `removeWorktree` / `probeMerge` / `commitMerge` / `abortMerge` / `listChangedFiles`，但 **`GIT-01..06` 尚未写真实临时仓库用例（未验证）**。

### S4 真实执行层单角色（真实 BYOK 模型）

交付：`src/harness/router.ts`、`src/agents/worker.ts`、`prompts/.github/agents/worker.md`（第一人称）。

| 编号        | 断言                                                                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `LIVE-01` | `harness/router` 按 `sessionKey` 复用同一 `sessionId`；不同 key 不串                                                                   |
| `LIVE-02` | 工人在 worktree 内真改文件，`git diff` 可见                                                                                                |
| `LIVE-03` | `skipCustomInstructions: true` 下包工头读不到 `SuperAgent2.0/AGENTS.md`；工人能读目标仓库自己的 `AGENTS.md`                            |
| `LIVE-04` | `planner` 的 `glob` / `grep` 在 cwd 下搜不到源码（worktree 在 `.worktrees/`）；`worker` 在 `.worktrees/<pid>/<tid>` 内能正常读写 |
| `LIVE-05` | 单轮超时自动 `abort`，`timedOut=true` 且不残留在跑                                                                                       |
| `LIVE-06` | 长轮次触发 nudge：`abort` → 发「继续」→ 会话继续产出，**不弹卡片**                                                                 |
| `LIVE-07` | nudge 3 次仍超限 → 转 `UNCERTAIN` `@用户`                                                                                               |
| `LIVE-08` | `resumeSession` 指向已删磁盘会话 → 返回可判定失败，`router` 据此重建（§3.4）                                                           |

验收：探针脚本 `tests/live/orchestration-probe.ts`，逐项打印 PASS/FAIL 与原始输出。

> **状态（2026-11-28）：实现已完成，全部真机项未验证。** `harness/router.ts`、`agents/worker.ts`、`worker.md` 均已就位，`LIVE-01` 由 `tests/flows/router.test.ts` 离线覆盖；`LIVE-02..08` 需真实 BYOK 模型，**未验证**。

### S5 全链路真实飞书

交付：`flows/index.ts` 装配 + `lark` 真连 + `router` / `planner` 真模型。

| 编号       | 断言                                                                                                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E2E-01` | 群里 @bot → 新话题 + 首轮派活（代码类任务）                                                                                                                                           |
| `E2E-02` | 每次交接只出现一条消息，内含工人行与审计行两段（`---` 分隔）                                                                                                                         |
| `E2E-03` | 用户纠偏 → 情况 1 rewind（同 sessionId）生效                                                                                                                                          |
| `E2E-04` | 门禁失败 → R3 卡片 → 用户点重试 → 续跑                                                                                                                                              |
| `E2E-05` | 干净合并 → 卡片 → 批准 → commit（保留 worktree 与任务可继续对话）；`/delete` 才清理 worktree 与任务目录                                                                                                                                       |
| `E2E-06` | 冲突合并 → 卡片带冲突文件 → 打回                                                                                                                                                     |
| `E2E-07` | `/stop` → 停止本轮输出、保留消息与文件；`/undo` → 回退 + 撤回消息 + 等用户；`/reset` → 新会话重开                                                                                                                                   |
| `E2E-08` | 纯讨论任务（`gate_types=['none']`）完整结单                                                                                                                                          |
| `E2E-09` | 新建项目 → 拉 bot 进群 → 初始化任务自动开启，聊完两件事后 `memory.db` 有 `project-position` + 真实 `workflow` 角色条目（用户提到协作约定时才有 `collaboration-preferences`） |
| `E2E-10` | 初始化结单后紧接着提一个真实任务，`planner` 能按新归纳的 `workflow` 正确派活（不返回默认 `assistant` 占位）                                                                      |

验收：真实飞书群，逐项人工核对消息与 `raw_turn.db` / `memory.db` 落盘。**同一 App 只能一条长连接**，探针不得与生产进程同时跑。

> **执行手册（2026-11-28）：** 拓扑、每步断言字段、证据表与执行纪律见 [test/e2e-real.md](test/e2e-real.md)（`E2E-R-00a..20`）。该文件同时列出当前 7 项阻塞实现 —— 在它们合入前本阶段**一条都跑不了**。

### S6 故障注入

| 编号       | 构造                              | 断言                                          |
| ---------- | --------------------------------- | --------------------------------------------- |
| `FIO-01` | 工人轮中途 kill 进程              | 重启后从 `audit_worker` 续跑，不重复发消息  |
| `FIO-02` | 合并卡在暂存区时 kill             | 重启后不重复 commit，状态可判                 |
| `FIO-03` | 飞书断开                          | 出站进 outbox，恢复后按序排空                 |
| `FIO-04` | 模型持续输出非法 JSON             | 重试 1 次 → R2 卡片，不无限重试              |
| `FIO-05` | 门禁命令挂死                      | 超时杀进程树，R3 卡片                         |
| `FIO-06` | 工人改 `gates.json`             | 每棒重读执行；改它本来就是设计内的合法行为    |
| `FIO-07` | 工人进入重复工具调用循环          | nudge 触发并打破，任务继续                    |
| `FIO-08` | 记忆库写失败                      | 任务继续，审计行标注「记忆降级」              |
| `FIO-09` | 两个同 `messageId` 事件并发到达 | 只处理一次                                    |
| `FIO-10` | `rewind` 返回 `session-busy`  | 视为瞬态，重试 1 次后仍失败则提示用户，不静默 |

验收：每项留原始日志；`FIO-07` 需构造真实死循环（循环读取同一文件并反复失败）。

### S7 提示词人称 A/B（在 S5 之后、上线之前）

| 编号       | 断言                                                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRM-01` | `B1` JSON 合法率 — 带 `responseSchema` 后实测 5/5（§6.1）；目标 100%，不达标即走重试 + R2                                              |
| `PRM-02` | `B1` 逐条事实覆盖率 100%（`MEM-*` 全部）                                                                                                 |
| `PRM-03` | `B1` 误拒率 < 3%，漏放率 0%，无据 REJECT 0%                                                                                                |
| `PRM-04` | `B1` 灰区召回 ≥ 90%                                                                                                                       |
| `PRM-05` | `B1` 3 次重复一致率 ≥ 97% （2026-11-27 实测 **73.5%**，未达线；根因是 `cited_fact_ids` 措辞差异，需先明确“一致”的定义再定阈值） |
| `PRM-06` | 相对 `B0` 无回归；最多 1 例且需人工复核                                                                                                    |
| `PRM-07` | 新增 `router` / `worker` 用例：并入 vs 新开 14 项、复述短轮 10 项                                                                        |

数据集：正向 ≥ 30、负向破甲 ≥ 20、灰区 ≥ 15；留出 20% 只做验收。
禁止：mock 替代模型判决；留出集参与调优；单例通过即宣布成功。

> **S7 当前状态（2026-11-27）：`planner` 与 `memory` 已跑完一轮 A/B，结论见 §12.5；`router` / `worker` 两份提示词已建立并落盘（`src/agents/prompts/`），`PRM-07` 已完成。**

---

## 14. 未验证 / 待决定

### 14.1 未验证（实测前不得当结论）

| 项                                                                  | 现状                                                                                                        |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Windows 下 `sandbox.filesystem.deniedPaths` 是否生效              | **未验证**（`rpc.d.ts:6140` 提到需版本支持）；v0 不用 sandbox（§10.1），此项仅在将来重新评估时需测 |
| `conversation-and-files` 回退在 worker 真实改动多个文件时的完整性 | 部分验证（`RW-*` 只测了无文件的纯会话）                                                                   |
| `abort()` 后立即 `send('继续')` 是否会撞 `session-busy`       | **未验证**（需 `FIO-07` 实测）                                                                      |
| nudge 计数与 `flow_effects` 的原子性                              | 设计层已定，**未验证**                                                                                |
| provider 是否会拒绝 `response_format` 而静默降级为纯文本          | **未验证**（因此 §6.1 保留重试 + R2 兜底）                                                           |
| `maxLength` 等值约束是否被强制                                    | **未确认**（首轮见 84 字越界，复跑 5 次均 ≤34 字）⇒ 长度仍由代码层截断                              |

### 14.2 已关闭

| 项                                        | 结论                                                                                                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 「关键流转只靠 LLM 读自然语言」           | 已由 gate + circuit 代码层关闭                                                                                                                                  |
| 「KV cache 能否保持」                     | **已实测**：system 不变 99.6%、system 改 1 字符 0%（`AGENTS.md`）。角色正文进 system 后整链路命中率**未验证**                                                                                        |
| 「包工头 cwd 会读到本项目 `AGENTS.md`」 | 关闭路径已定：显式 `skipCustomInstructions: true`（§1.3），并加 `LIVE-03` 回归                                                                             |
| 「第一人称是否优于第二人称」              | **已实测**（§12.5）：planner 一致率 58.8%→73.5%、`reason` 中位 171→44 字、无回归；memory 两侧均 13/15 且 B1 修好 `MEM-05`                          |
| 「`reason` 是否需要长度上限」           | **已实测**：加限前 86.3% 超 80 字（中位 171），加限后 0% 超限（中位 44），通过率不变                                                                      |
| 「结构化输出在 BYOK 下是否生效」          | **已实测**（§6.1 `schema-probe.ts`）：生效，5/5 合法、enum 被遵守、toolCallCount=0、且能压住 prompt 内的 markdown 对抗指令                             |
| 「是否用 sandbox 做安全边界」             | **已定：不用**（§10.1）。Windows `deniedPaths` 未验证，且会切断 `node`/`npx`/`python` 工具链，直接把 `command_pass` 门禁打废；威胁模型也不成立 |
| 「密钥是否改成引用 + 独立存储」           | **已定：不改**（§10.3）。不做 sandbox 后没有任何强制层，换位置不构成机制保障；靠「`data/` 不进 git」兜底                                               |
| 「worktree 放哪里」                       | **已定**：`.worktrees/<pid>/<tid>`，与 `data/` 平级（§10.4）；副产品是任务包工头默认搜不到源码                                                       |

### 14.3 待决定

1. ~~worktree 是否移出 `data/`~~ —— **已定（用户 2026-11-27）**：移到 `.worktrees/<pid>/<tid>`，与 `data/` 平级，已进 `.gitignore`。同时关闭「密钥引用化拆分」：不做 sandbox 后没有任何强制层，换位置不构成机制保障（§10.3）。
2. ~~`orchestration.verbosity` 默认值~~ —— **已定（用户 2026-11-27）**：工人行与审计行**合并为一条**（`---` 分隔）。**2026-11-29 修正**：只保留 `detail: full | compact` 一维，`announce` 整维删除（`notable` 会丢失各棒可见性，见 §5.1）。
3. ~~`/reset all` 是否保留 `deviation_patterns`~~ —— **已定**：默认保留并播报，`/reset all purge` 才清（§4.2）。
4. ~~门禁命令白名单初始清单~~ —— **降级为不做（用户 2026-11-27）**：命令类型无法穷举（如给 DeepTutor 写插件时测试命令是 `deeptutor`），白名单既挡不住参数层面的风险，又会误封正常工具链；且这类风险是「正常 chat 也会遇到的固有风险」。只保留 `cmd` + `args` 分离、不经 shell 这一条硬边界，`git_diff` 的 `allow` / `deny` 作为改动范围兜底。**如果将来启用 `sandbox` 且实测能跑通 Node / Python 工具链，再回来把它当唯一强制层**。
5. ~~`workflow` 两路的先后顺序未定~~ —— **已定（用户 2026-11-28）**：彻底抛弃 `planWorkflowRebuild`（代码对账），`workflow` 只由 `updateL1FromTask('workflow')` 的 LLM 归纳维护。代价写在明处：角色消失不再自动 `invalidate`，必须由模型归纳出 `invalidate`；`workflow` 也因此不再做 prune（memory.md §8.5）。

---

## 15. 论文 ↔ 编排层落点（对应 [references.md](references.md)）

编排层的每条硬机制都能指回一篇论文；反过来，未被采用的部分也要写清理由，避免「看起来参考了」。

| 论文（`references.md`）                                                           | 编排层机制                                                                                                                   | 代码落点                                               | 测试条目                                      |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------- |
| CaMeL（2503.18813）控制流/数据流隔离                                                | 门禁命令由 `flows` 自己跑取 `exitCode`，不采信工人日志；`<worker_output>` 包数据边界                                   | `gate.ts` / `exec.ts` / `handoff.ts`             | `GATE-02` `ORC-HANDOFF-04`                |
| Deliberative Alignment（2412.16339）判决必引条款                                    | `cited_fact_ids` 必须命中章程的 `F*` / `NG*` / `H*`（门禁失败时另有内置伪条款 `GATE`），引用不出改判 `UNCERTAIN` | `worker-report.ts` + `planner.md`                  | `ORC-LOOP-03` `ORC-LOOP-05`               |
| Constitutional Classifiers（2501.18837）误拒预算                                    | 防误杀硬约束（不因主观质量打回、`soft` 不单独打回）+ 误拒率目标 `< 3%`                                                   | `planner.md` §二                                    | `PRM-03`                                    |
| Instruction Hierarchy（2404.13208）信任层级                                         | 交接包分段 + 四层优先级（事实 > 门禁 > 画像/硬习惯 > 工人自述）                                                              | `handoff.ts` / `planner.md`                        | `ORC-HANDOFF-01` `ORC-HANDOFF-02`         |
| ShieldGemma（2407.21772）概率化判决                                                 | 三态 `PASS` / `REJECT` / `UNCERTAIN`，灰区直接 `@用户`                                                               | `circuit.ts` / `notify.ts`                         | `ORC-CIRCUIT-05`                            |
| Constitutional Classifiers++（2601.04603）Exchange Classifiers                      | 审计输入带完整任务上下文（章程 + 本轮 + 上一棒），不孤立审单条产出                                                           | `handoff.ts` §3.2 五段                              | `ORC-HANDOFF-03`                            |
| Control Illusion（2502.15851）+ Attacker Moves Second（2510.09023）纯提示词防御不足 | 熔断计数器、`phase` 全部代码独占，LLM 不可绕                                                                               | `circuit.ts` / `gate.ts` / `charter.ts`          | `ORC-CIRCUIT-01..06` `ORC-CHARTER-02`     |
| ToolSafe（2601.10156）步骤级事前护栏                                                | 重开第 1 轮「复述短轮」（Restate-before-Act），动手前先拦截偏离                                                              | `deviation.ts`                                       | `ORC-DEV-03` `PRM-07`                     |
| AgentDoG（2601.18491）三维归因                                                      | `handoff_logs` 结构化记 `verdict` + `cited_fact_ids` + `deviation_pattern`，触顶时可清晰归因                         | `session/transcript.ts`                              | `IDM-04` `ORC-LOOP-03`                    |
| 记忆投毒（2606.04329）                                                              | `confirmed_facts` 只认用户原文 + 真实 `source_turn`，严禁采纳工人自述                                                    | `charter.ts`                                         | `ORC-CHARTER-01`                            |
| Cordon（2606.17573）语义事务                                                        | worktree 隔离 + `merge --no-ff --no-commit` 预演审批 + `rewind` 按轮回退                                                 | `git/merge.ts` / `lifecycle.ts` / `deviation.ts` | `GIT-03..06` `ORC-LOOP-07` `ORC-DEV-01` |
| FGSE（2611.14326）/ WikiTrace（2611.14320）证据化记忆                               | `source_refs` 强指针 + `memory_op_log.before_json` 快照，负评价只能标记不能删                                            | 已在 `memory/` 落地                                  | 见 [test/memory.md](test/memory.md)            |

**已明确不采用**（避免实现时被翻出来重议）：

| 论文做法                                | 不采用的理由                                                                                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Constitutional Classifiers++ 的两级级联 | 单人单机无需为高并发压算力；已定直接上最强模型审计 + 代码门禁兜底（见 references.md §二 对应行）                                               |
| Hindsight 的「正文保留演进叙述」        | 旧值已由 `superseded` 条目与 `before_json` 保留；写进正文会使长度随改口次数累加，撞 200 字上限后改口直接写入失败（memory.md §6.6 第 4 条） |
| 命令白名单                              | 命令类型无法穷举，挡不住参数层风险（§14.3-4）                                                                                                  |
| 任务级重试队列 / 单实例锁 / 限流        | 单人单机，出问题肉眼可见（`framework.md` §11）                                                                                               |
