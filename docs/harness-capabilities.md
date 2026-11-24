# Harness 能力表与白名单降级规则

状态：部分完成（Copilot 侧插件 / MCP / tools / 按轮回退能力均已实测；DSH 侧未实现）。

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
| `tools.allow` | **支持**。`--available-tools` 决定可见集，`--allow-tool` 决定能否执行 | 不支持 per-run：工具面由 profile 的 bundle 决定 |
| `mcp.allow` | **只能靠 `COPILOT_HOME` 隔离**。`--disable-mcp-server` 可逐条关，但默认从用户 home 继承全部 server | 不支持 per-run：由 profile 决定 |
| `plugins.allow` | **只能靠 `COPILOT_HOME` 隔离**。`copilot plugin disable <name>` 持久化到 `settings.json`，没有 per-run 开关 | 支持：`bundles` 就是白名单 |

## 3. Copilot 侧的四条实测事实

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

## 4. 因此 v0 的实现方式

每个 `(harness, role)` 组合一个独立 `COPILOT_HOME`：

```
data/harness-homes/copilot/
├─ router/      settings.json + 只装允许的插件
├─ planner/
├─ worker/
└─ memory/
```

启动时 `harness/copilot/harness.ts`：

1. `COPILOT_HOME` 指向该角色的目录。
2. 在该目录内按 `plugins.allow` / `mcp.allow` 落地：允许的写进去，不允许的不写。
3. `tools.allow` 映射成 `--available-tools` + `--allow-tool`。
4. 一律追加 `--no-custom-instructions`、`--no-auto-update`。
5. `providers.json` 也放在该 home 内（或继续走 env）。

**新 home 默认什么都没有 ⇒ fail closed 天然成立。**

## 5. 不支持的 harness 怎么办

用户在 `capabilities.<harness>` 里写了某项，而该 harness 不支持：

- **跳过，不报错，不影响启动。**
- Web 面板在该项目卡片上标一行提示，例如：
  - `dsh 不支持运行时 tools 白名单，实际能力由 profile「clean」决定`
- 不做静默忽略：提示必须可见，否则用户以为白名单生效了。

## 6. 待决定

1. `data/harness-homes/` 是否 gitignore（推荐是）。
2. 角色的 home 是否跨项目共享（推荐共享，按 role 而非按 project）。
3. 首次创建 home 时是否安装任何插件（推荐不装，全空）。
