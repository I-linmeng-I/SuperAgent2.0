# Harness 能力表与白名单降级规则

状态：部分完成（Copilot 侧插件 / MCP / tools / 按轮回退能力均已实测；Antigravity CLI 1.6.2 全角色 ACP 已适配并真机验证，见 §7；DSH 见[真机验证](test/dsh-probe.md)）。

DSH 使用随项目安装的 SDK 与 `dsh-redo`，需要 OpenAI 兼容服务商、密钥和具体模型。建议 Node `^24.22.3 || >=26.13.1`。每个打开的会话独占一个运行时，中止关闭进程，后续按原编号恢复。桥接只撤回可见对话，文件恢复仍由项目 Git 快照负责。工人在会话启动时加载允许的 MCP 服务，配置变更需重建会话。

本文档定义「一份配置」如何落到不同 harness，以及某 harness 不支持某项时怎么办。

## 1. 配置统一，能力由适配器兑现

`project.json` 里的 `capabilities` 用同一套形状描述每个角色允许什么：

```jsonc
"capabilities": {
  "copilot": {
    "router": {
      "tools":   { "allow": ["read_file", "grep_search"] },
      "mcp":     { "allow": [] },
      "plugins": { "allow": [] }
    }
  },
  "dsh": {
    "router": { "profileRef": "clean", "bundles": { "allow": [] } }
  }
}
```

语义（三个 harness 通用）：**未列出的 = 禁用**，不需要 deny 列表；`["*"]` 才表示全放；角色缺省 ⇒ fail closed。

## 2. harness 能力表（已实测）

`GitHub Copilot CLI 1.0.112`，Windows 11。

| 项 | copilot | dsh（未实现） |
| --- | --- | --- |
| `tools.allow` | **支持**。`tools.availableTools`（`ToolSet`）决定可见集；它同时是 **MCP 工具的唯一开关** | 不支持 per-run：工具面由 profile 的 bundle 决定 |
| `mcp.allow` | **不需要 home 隔离**。MCP 配置总是从 home 读；未在 `availableTools` 里放行的 MCP 工具**不进上下文**（实测见 §3.5） | 不支持 per-run：由 profile 决定 |
| `plugins.allow` | **只能靠 `COPILOT_HOME` 隔离**。`copilot plugin disable <name>` 持久化到 `settings.json`，没有 per-run 开关 | 支持：`bundles` 就是白名单 |

## 3. Copilot 侧的实测事实

### 3.1 插件可按名禁用，但不是 per-run

`copilot plugin disable --help` 原文：

> Disable an installed plugin by name. … **The change is persisted to your configuration and applies to future sessions.**

实测（隔离 home 内执行）：

```
$ copilot plugin disable computer-use
Disabled plugin "computer-use".
```

写入 `<home>/settings.json`：

```json
{
  "enabledPlugins": {
    "computer-use": false
  }
}
```

⇒ 直接对用户 home 调用会**污染用户自己的 Copilot 配置**。不可用。

### 3.2 `--plugin-dir` 只加不减

`copilot --help`：`--plugin-dir <directory>` —「Load a plugin from a local directory」。没有「排除某插件」的 per-run 参数。

### 3.3 `COPILOT_HOME` 隔离是唯一彻底做法

实测（`COPILOT_HOME` 指向空临时目录）：

| 指标 | 用户真实 home | 隔离 home |
| --- | --- | --- |
| 单轮空跑 token | 43.8k | **13.9k** |
| 单轮耗时 | 26s | **10s** |
| 结果 | `OK` / `EXIT=0` | `OK` / `EXIT=0` |
| 用户 `~/.copilot/settings.json` | 不存在（未被污染） | — |

差出的约 30k 全部来自用户 home 的 7 个 MCP server（`unityMCP` / `blender` / `comfy` / `github` / `microsoft/markitdown` / `playwright` / `unity`）与插件进 system prompt。

结论：**能力面大小直接决定固定前缀开销**，也直接影响 KV 缓存命中。这与 `AGENTS.md`「工具集规模是缓存分水岭」是同一现象。

> 后续实测（§3.5）细化了这里的推论：MCP 配置与 hooks 都从 `baseDirectory`（全局 home）照常读取，`mode:"empty"` 也不阻断；真正决定开销的是 `availableTools` 是否放开 MCP 工具。因此「唯一彻底做法是 `COPILOT_HOME` 隔离」只对**插件**成立。

### 3.4 按轮回退（rewind）只在 SDK 的 `session.rpc.history`

结论先行：**能退，但入口只在 SDK 运行时 RPC，CLI 命令行面与 `CopilotSession` 公开方法都没有。**

| 面 | 是否有 rewind / truncate | 依据 |
| --- | --- | --- |
| `copilot --help` / `copilot sessions --help` | **无** | 两个 help 全文检索无 `rewind` / `truncate` |
| `CopilotSession` 公开方法（`send` / `sendAndWait` / `getEvents` / `disconnect`…） | **无** | 类型声明里不存在 |
| `session.rpc.history.*` | **有，且运行时可用** | 实测见下表 |

`session.rpc.history` 的成员：

```
compact / truncate / listRewindPoints / previewRewind / rewind
cancelBackgroundCompaction / setCompactionConfig / abortManualCompaction
summarizeForHandoff
```

#### 3.4.1 实测结果（探针 `tests/live/rewind-probe.ts`）

环境：`@microsoft/copilot-sdk@2.0.1`，`mode: 'empty'` + `RuntimeConnection.forInProcess()`，BYOK 模型。
运行：`npx tsx tests/live/rewind-probe.ts`（可按 id 选跑，如 `npx tsx tests/live/rewind-probe.ts RW-01 RW-03`）。

| 用例 | 验证内容 | 结果 |
| --- | --- | --- |
| `RW-01` | `listRewindPoints` 只列根 user turn | **PASS** — 3 轮 → `points=3`，`fileChangeTrackingEnabled=true`，`userMessage` 为 `[只回复：一 \| 只回复：二 \| 只回复：三]` |
| `RW-02` | `previewRewind` 预检 | **PASS** — `available=true`，`fileCount=0` |
| `RW-03` | `rewind` 按轮 `conversation` 模式 | **PASS** — `outcome=success`，`eventsRemoved=10`，事件数 17→7 |
| `RW-04` | 回退后继续同一会话 | **PASS** — `sendAndWait('只回复：四')` 返回 `"四"`，`points` 1→2 |
| `RW-05` | `history.truncate` | **PASS** — `eventsRemoved=6`，事件数 12→7，`checkpointCleanupFailed=false` |
| `RW-06` | 未开 `trackFileChanges` 时的行为 | **PASS** — `points=2`，`fileChangeTrackingEnabled=false`，`outcome=success`，`eventsRemoved=11` |
| `RW-07` | **走本项目执行层** `createHarnessClient` → `SessionHandle` | **PASS** — `points=3`，`handle.rewind()` `outcome=success` `eventsRemoved=10`，回退后 `handle.send()` `timedOut=false` |

汇总：`PASS=7 FAIL=0 UNCONFIRMED=0`，`EXIT=0`。

#### 3.4.2 调用条件与坑

- **只退到「根 user turn」**。`HistoryRewindPoint` 只列根 user 消息，不能退到半轮或 assistant 中间；每个点带 `canRestoreFiles` / `fileCount` / `turnChangedFiles` / `linesAdded` / `linesRemoved` / `isAutopilotContinuation`。
- **两种模式**：`HistoryRewindMode = 'conversation'`（只退对话）| `'conversation-and-files'`（连文件一起退）。
- **文件回退需要建会话时就开**：`createSession({ filesystem: { trackFileChanges: true } })`。不开也能退对话，但 `fileCount` 为 0、拿不到文件快照（`RW-06` 已验证）。
- **`outcome` 是一组字符串，不只是成功/失败**，必须逐条处理，至少：`success` / `session-busy` / `file-change-tracking-disabled` / `unsupported-remote-session` / `files-rolled-back` / `rollback-incomplete` / `truncation-failed` / `checkpoint-cleanup-failed` / `snapshot-prune-failed`。
- **`session-busy` 是「再试一次」**，不是终态；调用前应先确认无在飞轮次。
- **`truncate` 与 `rewind` 不等价**：`truncate({ eventId })` 只砍事件、不动文件，返回 `{ eventsRemoved, checkpointCleanupFailed? }`。
- **回退后可继续同一 sessionId**（`RW-04` 已验证）⇒ 情况 1 的「原地回退」在实现上成立。
- **探针自身的坑**：`session.getEvents()` 返回 `Promise<SessionEvent[]>`，断言前必须 `await`，否则 `RW-03` / `RW-05` 会假失败。

#### 3.4.3 执行层已封装

`src/harness/copilot/session.ts` 已把 4 个 RPC 包进 `SessionHandle`，上层不再直接摸 SDK：

| 方法 | 对接 | 说明 |
| --- | --- | --- |
| `listRewindPoints()` | `rpc.history.listRewindPoints()` | 只读，不改变会话状态 |
| `previewRewind(eventId)` | `rpc.history.previewRewind({ eventId })` | 只读，返回文件预览 |
| `rewind(eventId, mode?)` | `rpc.history.rewind({ eventId, mode })` | `mode` 默认 `'conversation'` |
| `truncate(eventId)` | `rpc.history.truncate({ eventId })` | 只砍事件、不动文件 |

配套改动：`SessionSpec` 新增 `trackFileChanges?`（与 `additionalDirectories` 合并进同一 `filesystem` 块，`src/harness/copilot/options.ts`）；回退相关类型定义在 `src/harness/types.ts`，不 import SDK 类型。

封装边界：**只透传能力，不做「该不该回退」的判定** —— 偏离判定属编排层。离线单测 `tests/harness/rewind.test.ts`（REW-01..REW-09）验证封装正确性，`RW-07` 验证真实链路。

#### 3.4.4 与架构的关系

用于 [architecture.md](architecture.md) §6.3.1 的**情况 1**（用户要求纠正、任务会话未判定偏离）；情况 2 / 3 走新建 sessionId，不用本能力。
探针文件 `tests/live/rewind-probe.ts` **保留**，作为该能力的唯一可复现实证；它不在 `tsconfig.include` 内，`tsc --noEmit` 不检查。

### 3.5 全局 home 的继承矩阵（探针 `tests/live/home-probe.ts`，2026-11-25 实测）

**这一节修正 §3.3 的推论**：`COPILOT_HOME` 隔离只在「完全不给全局能力」时才是必需的；MCP 配置、hooks、个人 skills 的加载条件各不相同，且都能按需开关。实测环境 `@microsoft/copilot-sdk@2.0.1` + `forInProcess` + BYOK，home 为真实 `~/.copilot` 的复制镜像（**真实 hooks 已排除**，避免写入 Hindsight bank；换成一个自建 canary hook）。

| 用例 | 配置 | MCP 配置 | MCP 工具定义 | 个人 skills | hooks（三类都打点） | 固定前缀 |
| --- | --- | --- | --- | --- | --- | --- |
| `G1` | `empty`，白名单只给内建 | 7 个全读到 | **0** | 0 | 未加载 | 4,159 sys |
| `G1b` | `empty` + `addMcp('*')` | 7 个 | **25,459** tok | 0 | 未加载 | 4,160 sys |
| `G2` | `empty` + `enableConfigDiscovery:true` | 7 个 | 25,459 tok | **0** | **3/3 触发** | 4,160 sys |
| `G3` | `coding-agent` | 7 个 | —（工具面另算） | 3 个 builtin | 3/3 触发 | 4,624 sys |
| `G4` | `empty` + 显式 `mcp.servers` / `skills.directories` + `skills.enabled` / `hooks.directories` | 7 个 | —（白名单未放 MCP） | **3 个 custom** | 3/3 触发 | 4,666 sys |
| `G5` | `G2` 配置 + 白名单只给 `read_file` | — | **25,459 → 0** | — | — | — |
| `G6` | 白名单 `addMcp('playwright-browser_click')` | — | 只保留该工具（4,126 → **197** tok） | — | — | — |
| `G7` | `coding-agent`，不传 `tools` | 7 个 | **25,459** tok | 3 个 builtin | 3/3 | 4,624 sys |
| `G8` | `empty` + discovery + `addBuiltIn(4 个)` + `addMcp('*')`（包工头形态） | 7 个 | **25,459** tok | 0 | 3/3 | 1,455 sys |
| `G9` | `empty` + discovery + 只读内建 7 个 + `addMcp('*')`（包工头默认） | 7 个 | **25,459** tok | 0 | 3/3 | 1,585 sys |
| `G10` | `G9` + `powershell` 家族 4 个（终端全开） | 7 个 | **25,459** tok | 0 | 3/3 | 2,747 sys |

> `G8` 的合计前缀 ≈ **27k**（1,455 内建 + 25,459 MCP）。内建从全开（`addBuiltIn('*')`，约 4.2k sys）收到 4 个工具后降到 1.5k sys。

由实测得出、可直接用于设计的结论：

1. **MCP 配置总是从 `baseDirectory` 读**，`mode:"empty"` 也一样（`mcp.listConfigured()` 返回 7 个）。所以「全局 MCP」不需要隔离也不需要 `coding-agent`。**启不启动由 `mcp.disabledServers` 决定**（§4）。
2. **MCP 工具是否进模型上下文，完全由 `availableTools` 决定**（G1 = 0 tok，G1b = 25,459 tok）。`addBuiltIn` 与 `addMcp` 独立生效（G8），所以可以「内建按需 + MCP 全开」。
3. **MCP 工具名不支持通配前缀**。`addMcp('github-*')` 直接抛 `Invalid mcp tool name`；合法值是 `*` 或精确 wire name（`^[a-zA-Z0-9_-]+$`）。⇒ 按 server 收窄必须逐条枚举。
4. **hooks 需要 `enableConfigDiscovery: true`（或 `hooks.directories`）** 才加载；三类入口 `sessionStart` / `userPromptTransformed` / `agentStop` 均已验证真实触发（`canary=sessionStart,userPromptTransformed,agentStop`）。
5. **`~/.copilot/skills` 不会被任何模式自动发现**（G2、G3 都是 0 个个人 skill；G3 的 3 个是 `builtin`）。要拿个人 skills 必须显式 `skills.directories` + `skills.enabled: true`。
6. **MCP 工具定义按 server 计费悬殊**：`comfy` 15,254 tok、`blender` 4,532、`playwright` 4,126、`hindsight` 1,547。全部就绪时合计 25,459 tok。
7. **`getToolTokenBreakdown()` 与 `mcp.listConfigured()` 需要跑完一轮才 materialize**；建会话后立即调用得到空数组。服务端连接有先后，**MCP 合计值会浮动**（同一配置实测出现过 10,205 与 25,459 两个值），以全量就绪的 25,459 为准。
8. **`coding-agent` 下不传 `tools` 就是全开**（G7 与 G1b 同为 25,459 tok）⇒ 工人不需要 `addMcp('*')`，不写任何工具过滤即可。

## 4. 因此 v0 的实现方式（已定：单一全局 home）

**不做 `COPILOT_HOME` 隔离。** 所有角色共用用户真实 `~/.copilot`（`baseDirectory` 不覆盖），能力面靠工具白名单控制：

| 角色 | `mode` | `enableConfigDiscovery` | `tools` | MCP server | 结果 |
| --- | --- | --- | --- | --- | --- |
| 项目包工头 | `empty` | `true` | `addBuiltIn(按需内建)` | **全禁** | 内建按需，无 MCP |
| 任务包工头 | `empty` | `true` | 同上 | **全禁** | 同上 |
| 记忆归纳 | `empty` | `true` | 同上 | **全禁** | 同上 |
| 工人 | `coding-agent` | 不传（默认即开） | **不传 `tools`**（全开） | 按本项目 `project.json` 的 `workerMcpServers` | 与源项目施工条件一致 |

> `availableTools` 是同一个列表：`addBuiltIn` 管内建工具，`addMcp` 管 MCP 工具，两者独立。
>
> **MCP server 的启动是另一层开关**（2026-11-30 加）：`mcp.disabledServers` 决定**启不启动** server，
> 与工具白名单无关。`mcp.servers = {}` **拦不住**发现来的 server（实测仍 61.9 s），只有 `disabledServers` 有效。
> 包工头/记忆全禁、工人按白名单，由 `src/harness/mcp.ts` 的 `disabledServersFor` 计算；
> 动机是握手卡住的 stdio server 会让每次建会话多等约 60 s（实测见 [test/harness-byok.md](test/harness-byok.md)）。

附带结论：

- `data/harness-homes/` 不再需要（已从 `framework.md` §2 目录树移除）。
- `src/harness/copilot/home.ts` 保留为通用工具函数，v0 不接线。
- **插件**仍无法 per-run 控制；若将来必须禁掉某个插件，才需要引入 home 隔离。
- 不应对用户真实 home 调用 `copilot plugin disable`（会污染用户自己的 Copilot 配置）。
- `~/.copilot/skills` 不会自动加载；如需个人 skills，显式传 `skills.directories` + `skills.enabled: true`（当前未启用）。

> **已处理（2026-12-11 核对源码）：** 包工头 cwd 在 `SuperAgent2.0` 仓库内部且有 `AGENTS.md`，`enableConfigDiscovery: true` 若向上发现它就会污染包工头判断。`src/flows/spec.ts` 已对包工头与记忆归纳显式设 `skipCustomInstructions: true`（工人为 `false`）。向上发现是否真会发生仍**未验证**，但已不依赖它。

### 4.1 包工头默认白名单（已定，G9 实测）

**先说清楚命名差异**：VS Code 里的 `search` / `read` / `web` / `vscode/*` / `github.vscode-pull-request-github/*` 是**编辑器侧的工具分类名**，本体系的 SDK 里没有这些名字。SDK 内建工具只有 15 个（`client.rpc.tools.list()` 实测）：

| SDK wire name | 实际能力 | 包工头默认 |
| --- | --- | --- |
| `view` | 读文件 / 图片 / 目录 | **给** |
| `glob` | 按模式找文件 | **给** |
| `grep` | ripgrep 搜内容 | **给** |
| `web_fetch` | 抓网页转 markdown | **给** |
| `ask_user` | 向用户提问（`Isolated`） | **给** |
| `task_complete` | 声明完成（`Isolated`） | **给** |
| `skill` | 加载 skill（`Isolated`） | **给** |
| `exit_plan_mode` | 退出计划模式（`Isolated`） | 默认不给（plan 模式接入时再加） |
| `task` | **启动子代理** | **不给**（子代理不受本白名单约束，是绕过口） |
| `read_agent` / `write_agent` / `list_agents` | 后台代理编排 | **不给** |
| `create` | **新建文件（写）** | **不给** |
| `edit` | **改文件（写）** | **不给** |
| `powershell` / `list_powershell` / `read_powershell` / `stop_powershell` | **任意命令执行** | **默认不给**（见 §4.2） |

对应关系：`search` → `glob` + `grep`；`read` → `view`；`web` → `web_fetch`；`vscode/askQuestions` → `ask_user`；`agent` → `task`（**正因为它能起子代理，才不给包工头**）。`vscode/memory`、`execute/testFailure`、`github.vscode-pull-request-github/*` 在本体系**无对应物**。

**默认配置（已定）：**

```ts
addBuiltIn(['view', 'glob', 'grep', 'web_fetch', 'ask_user', 'task_complete', 'skill'])
  .addMcp('*')
```

G9 实测：内建 1,585~1,588 sys + MCP 25,459 ≈ **27k** 前缀，可建会话并完成一轮，hooks 生效。

> **这只是默认值，不是绑死。** 见 §4.3。

### 4.2 终端工具：默认不给包工头（待你最终确认）

G10 实测：把 `powershell` / `list_powershell` / `read_powershell` / `stop_powershell` 加进白名单，内建从 1,585 → **2,747 sys**（增量约 1,162 tok）。成本不高，但它是**任意命令执行**，与你「所有实操、可能影响操作的都要禁掉」的初始诉求直接冲突。

不用它也能跑 `npx tsc --noEmit` 一类的验收指令，有两条现成路径：

1. **工人跑**：工人是 `coding-agent` 全开，本来就能执行命令。
2. **机械门禁由代码跑**：`gates.json` + `gate_types`（`command_pass` / `git_diff` / `file_exists`）按设计由 `flows/` 代码执行，包工头只读 `gate_result`（见 [architecture.md](architecture.md) §6.1 原则 4「控制流与数据流隔离」）。

⇒ 建议保持默认不给；若最终仍要，只需在该角色的 `builtIn` 里加这 4 个名字，无需改代码。

### 4.3 默认值 ≠ 硬编码（硬约束）

能力面**三层**，优先级从低到高：

| 层 | 位置 | 谁能改 |
| --- | --- | --- |
| 内置默认 | 代码常量（上面的 7 个内建 + `mcp: ['*']`） | 仅开发 |
| 项目配置 | `project.json` 的 `capabilities.copilot.<role>`（`builtIn` / `custom` / `mcp`） | 用户手改 |
| 运行时覆盖 | Web 面板（v2）编辑同一份配置 | 用户在面板上改 |

规则：

- 项目配置**整体覆盖**内置默认（不是合并），避免「删不掉默认项」。
- 角色未声明 ⇒ 回落内置默认；要「什么都不给」就显式写 `{ builtIn: [], custom: [], mcp: [] }`。
- **MCP 同理**：`mcp: ['*']` 是全开，也可以写成 `['blender-*']` 之外的形式 —— 但注意 **MCP 工具名不支持通配前缀**（G6 实测，`Invalid mcp tool name`），只能写 `'*'` 或精确 wire name（如 `'playwright-browser_click'`）。
- 面板只写这份配置，不改代码常量。

### 4.4 MCP server 实测状态（探针 `tests/live/mcp-diag-probe.ts`，2026-11-26）

`addMcp('*')` 只放行**已经连上**的 server 的工具；某个 server 连不上，它的工具就不在上下文里，也不会报错，只是**静默缺失**。本机 7 个 server 实测：

| server | 传输 | 状态 | 工具 | token |
| --- | --- | --- | --- | --- |
| `blender` | stdio (`uvx`) | connected | 10 | 4,532 |
| `comfy` | stdio (`comfy-mcp.exe`) | connected | 39 | **15,254** |
| `playwright` | stdio (`cmd`) | connected | 25 | 4,126 |
| `hindsight` | stdio (`node`) | connected | 8 | 1,547 |
| `github` | http (`api.githubcopilot.com/mcp/`) | **needs-auth** | 0 | — |
| `microsoft/markitdown` | stdio (`uvx`) | **failed** | 0 | — |
| `unity` | stdio (`relay_win.exe`) | **failed** | 0 | — |

三个失效原因各不相同，**都不是本项目配置问题**：

1. **`github` → `needs-auth`**。原话：`MCP server "github" requires authentication. Sign in through your MCP client's authentication settings.` 需要 OAuth 登录一次（在 Copilot CLI / VS Code 的 MCP 授权里完成），之后工具才会出现。⇒ 若要包工头读 issue / PR，先做这次授权。
2. **`microsoft/markitdown` → 启动即崩**。`ImportError: cannot import name 'eval_type_backport'`，是 `uvx` 那个 Python 环境的依赖问题，需重装/升级该包。
3. **`unity` → 60s 超时**。`relay_win.exe` 在跑但没完成 MCP initialize handshake ⇒ Unity 编辑器没开或 relay 未连上。

排查手法（可复用）：`rpc.mcp.listConfigured()` 看 `live.status` / `live.toolsLoaded`，`rpc.mcp.list()` 看 materialized 状态，`rpc.mcp.listTools({ serverName })` 拿到具体错误文本；`session.mcp_server_status_changed` 事件能看到状态迁移（`pending` → `needs-auth`）。



## 5. 不支持的 harness 怎么办

用户在 `capabilities.<harness>` 里写了某项，而该 harness 不支持：

- **跳过，不报错，不影响启动。**
- Web 面板在该项目卡片上标一行提示，例如：
  - `dsh 不支持运行时 tools 白名单，实际能力由 profile「clean」决定`
- 不做静默忽略：提示必须可见，否则用户以为白名单生效了。

## 6. 已定事项

1. `data/harness-homes/`：**不需要**（改用单一全局 home，§4）。
2. 能力面控制：**per-role `availableTools`**；内建工具按需，**MCP 全开**；MCP 不靠 home 隔离。
3. 工人：`coding-agent` + 不传 `tools`，与源项目施工条件一致。
4. Hindsight：**v0 不接入**（见 [memory.md](memory.md) §2）。
5. 包工头默认白名单：`view` / `glob` / `grep` / `web_fetch` / `ask_user` / `task_complete` / `skill` + `mcp: ['*']`（§4.1）。
6. 终端工具：**默认不给包工头**；如需，配置里加 `powershell` 家族即可（§4.2）。
7. 默认值可被 `project.json` 与 Web 面板覆盖（§4.3）。

## 7. Antigravity（CLI 1.6.2，Windows 11，2026-12-22 实测）

适配器 `src/harness/antigravity/`。**全部角色走 ACP**（`agy acp`，stdio JSON-RPC 2.0 NDJSON）：router / planner / memory 与 worker 都走同一条会话通道，具备统一的按轮回退（`session/fork`）与 `session/load` 回退点重建。早先的 headless 线已移除 —— headless 没有 fork / 截断接口，planner 失败重打无法摘除出错轮次，因此否决。逐条证据见 [test/harness-antigravity.md](test/harness-antigravity.md)。

| 项 | 做法（已实测） |
| --- | --- |
| 进程 | `agy acp --gemini-dir <baseDirectory>/antigravity-home/gemini`（隔离用户全局 MCP / 自定义配置；登录态仍从系统钥匙串复用）；本机自定义模型插件代理在跑时追加 `--cloud_code_endpoint http://127.0.0.1:50999`；按 agent 派生独立进程 |
| 系统提示词（真 system 通道） | 默认 agent（未声明工具白名单，工人全工具）：`session/new` 的 `_meta.antigravity.systemPrompt.append`（字符串）；自定义 agent（零工具角色、复述短轮只读白名单）：隔离 `config/agents/<name>/agent.md` 正文，`excludeDefaultComponents` 映射 `replace`（planner / charter：`true`，独占 system）/ `append`（router / memory / worker：`false`）。`session/load` 续接时 system 已持久化，不再重复注入 |
| 零工具（router / planner / memory） | 自定义 agent `tools: []`（严格零工作区工具）；`replace` / `append` 由 `excludeDefaultComponents` 区分 |
| 结构化输出 | ACP 无原生 schema 参数：角色提示词本身要求 JSON，适配器 `tryParseStructuredText` 解析；失败附 rawText，交现有 `json-repair` / 强制工具调用恢复口（与 zcode 同） |
| 按轮回退 | `session/fork` + `_meta.jetbrains.air.fork.messageId`（嵌套，分支到该轮之后；适配器取前一轮实现排除式）；首轮 → `session/new` 建空会话；`session/load` 回放历史（`agent_message_chunk.messageId` = `step-N`）重建回退点；文件回退仍走 SuperAgent git 快照。planner / router / memory / worker 均可用 |
| 工具白名单 | `spec.availableTools` 声明时生成自定义 agent（映射 `view→view_file`、`glob→find_by_name`、`grep→grep_search`、`edit→replace_file_content`、`bash→run_command`）；省略 / `'*'` 用默认全工具 agent |
| 权限 | 反向请求 `session/request_permission`：`allow-all` 自动选 allow 选项，其余模式选 deny；不传 `--dangerously-skip-permissions` |
| 模型 / 思考档 | `session/set_config_option`：`model`=家族（`gemini-helium` / `gemini-4-hydrogen` 等）或代理在跑时的自定义模型（`custom-gpt-4o` 等）、`thought_level`=档位；slug 尾缀自带档位，`none` / `minimal` 落最低档 `low`；自定义模型不接受 `thought_level`，适配器对 `custom-*` 不设思考档 |
| 上下文 / 用量 | `usage_update`：`used` + `size`（免费档 1,048,576）；`session/prompt` 返回 `usage` |
| MCP / 插件 | `session/new` 传 `mcpServers: []` + 隔离 `--gemini-dir`，不挂用户全局 MCP；`listMcpServers()` 返回 `[]` |
| 鉴权 / 模型 | CLI 自身登录态（`agy login`）；模型来自 `agy models`（动态拉取；本机自定义模型插件代理在跑时追加 `CLOUD_CODE_URL=http://127.0.0.1:50999`，列表含 `custom-*` 自定义模型，见下节）；**不允许 BYOK / 用户自有运营商 API key** —— 面板、`project.json` 校验与运行时（`degradeInvalidProviders` / `buildInference`）都强制落回「软件订阅」；删会话 `agy conversations clean <id> --yes` |

### 自定义模型（本机插件代理，2026-12-22 实测）

- **规则（已落地）**：选择 Antigravity 时不允许在 SuperAgent 配置用户自有运营商 / API key；模型统一来自 Antigravity 侧（订阅内置模型 + 用户在 Antigravity App 插件里添加的自定义模型）。依赖与风险按用户确认接受：需要 Antigravity App 常驻 + 自定义模型插件（`127.0.0.1:50999`）；App 升级或插件失效时自定义模型会从列表消失并报 `model-not-found`。
  - 面板：新建/编辑弹层与新手引导里，harness 为 `antigravity` 时 provider 下拉锁定为「软件订阅」；
  - 后端：创建 / 保存 / 切 harness 接口拒绝 BYOK provider（或自动落回「软件订阅」并清空原 BYOK 模型）；
  - 运行时：`degradeInvalidProviders` 对 Antigravity 角色强制退化（即使 `config.json` 仍留着同名 provider），`buildInference` 也不会为它产出 provider 凭证。
- **App 内自定义模型的来源（实测：第三方插件本地代理，不是订阅自带）**：`~/.gemini/antigravity/custom_models.json`（`models/gpt-4o`、`models/claude-3-5-sonnet`、`models/llama3`，带 `provider` / `apiUrl` / `externalModelName`，apiKey 加密）由用户安装的自定义模型插件（`app.asar` 内 `dist/modelPatch`，标记文件 `antigravity-proxy.json` `requiredPort: 50999`）起本地代理 `127.0.0.1:50999`：拦截 `/v1internal:fetchAvailableModels` 把自定义模型合并进目录（slug：`custom-gpt-4o`、`custom-claude-3-5-sonnet-latest`、`custom-llama3`，`model: MODEL_PLACEHOLDER_M599/595/553`），并将自定义模型的生成请求翻译到 OpenAI / Anthropic / Ollama。凭证与供应商地址保存在 App 插件侧，SuperAgent 不读取、不配置。
- **CLI 接入方式（实测有效）**：`agy` 支持 `--cloud_code_endpoint <url>`（`acp` 子命令）与环境变量 `CLOUD_CODE_URL`（`agy models` / `agy acp` 均生效）。指向代理 `http://127.0.0.1:50999` 后，`agy models` 与 ACP `session/new.availableModels` / `configOptions.model` 都出现 11 个模型（8 个内置 + 3 个自定义，带显示名 `GPT-4o (OpenAI via Proxy)` / `Claude 3.5 Sonnet (Anthropic via Proxy)` / `Llama 3 (Local Ollama)`）；`session/set_config_option(model, 'custom-gpt-4o')` 等全部成功；内置模型经同一代理端点实测跑通一轮（回出 `AGY_PROXY_OK`）。
  - 探测：`local-proxy.ts` 启动会话 / 拉列表前先快速探活代理（`GET ${proxyUrl}/GetAvailableModels` 立即回 400 `Missing ls parameter`，1.5s 超时），再尽力 POST `${proxyUrl}/v1internal:fetchAvailableModels` 取目录（2s 超时；代理冷启动向上游拉目录实测约 5.7s、热态约 0.25s，超时不算代理不可用，模型列表以 `agy models` 为准）；探活失败时回退默认端点，列表只含 8 个内置模型，选中已保存的 `custom-*` 会报 `model-not-found` 并提示需要 App 与插件代理；代理地址可用 `AntigravityClientOptions.proxyUrl` 覆盖（默认 `http://127.0.0.1:50999`），测试可用 `detectProxy` 注入避免真连端口。
  - 自定义模型不接受 `thought_level`（实测传 `high` 返回 `-32602 Thinking level "high" is not offered for model ...`）：`resolveAntigravityModel` 对 `custom-*` 不拆思考档后缀、不带 `effort`，`applyAntigravityModelConfig` 对 `custom-*` 只设 `model`。
  - 供应商侧现状：本机实测 `custom-gpt-4o` / `custom-claude-3-5-sonnet-latest` 的请求到达代理后返回 `Upstream returned HTTP 401`，`custom-llama3` 超时（Ollama 11434 未运行）——链路已通，能否出字取决于 App 插件里保存的 key 与本地模型服务。
- **CLI 自带 `settings.json` `customModelsConfig`（实测，不采用）**：`~/.gemini/antigravity-cli/settings.json` 的 `customModelsConfig.customModels.<key>`（`modelName` 须为 `gemini-api://<base_url>/models/<model>` / `blade:` / `evergreen:` / `beyond-api:` 网关协议），且 `modelProvider: "gemini"` + `GEMINI_API_KEY` 才生效；实测 `agy models` 会列出 `GPT-4o`，但 ACP（带 / 不带 `--gemini-dir`）的 `availableModels` 与 `model` configOption 都不含它，`session/set_config_option(model)` 传 `gpt4` / `GPT-4o` / `models/gpt-4o` / `gpt-4o` 仍 `-32602 Unknown model ID`；且不支持 App 的 OpenAI / Anthropic / Ollama `apiUrl`。按 F11 规则本项目不接入该路径、不允许 Antigravity 角色配置 BYOK。