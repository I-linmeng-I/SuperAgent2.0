# Copilot 连接层测试方案（40 条）

状态：已完成（40 条用例全部通过；vitest 实际报告 55 个测试，含 1 条联网）

被测对象：`src/harness/`（通用 Copilot 会话连接层）+ `src/agents/role-block.ts` / `src/agents/capability.ts`（提示词拼装层）。
设计依据：`docs/framework.md` §4.5。
**不测**：业务编排、飞书卡片、git 合并、记忆系统。

## 职责边界（前置约定）

| 层 | 职责 | 不做什么 |
| --- | --- | --- |
| `src/harness/` | 通用 Copilot 会话连接：客户端生命周期、会话创建/复用、选项装配、错误映射、HOME 隔离 | 不感知「角色」概念；不拼装提示词；不做业务判断 |
| `src/agents/` | 角色正文生成（`role-block.ts` 的 `buildRolePrompt`）、能力面 → 工具集（`capability.ts`） | 不碰 SDK 客户端生命周期；不决定注入位置 |

> 角色正文走 `systemMessage` 的 **`append`** 模式（装配层 `compileSystemMessage`）。会话与角色一一绑定、system 全程恒定 → 吃「system 不变」缓存档。不用 `replace`：它会替掉 SDK 自带 system 里的工具使用规范与环境上下文。

## 测试分层

| 层 | 数量 | 是否联网 | 默认执行 |
| --- | --- | --- | --- |
| 纯单元（离线） | 34 | 否 | 是 |
| 会话生命周期（本地 runtime） | 5 | 否 | 是 |
| 真实模型（需要 BYOK） | 1 | 是 | 否，`HARNESS_LIVE=1` 才跑 |

> 离线用例失败即失败；联网用例默认 `skip`，显式开启后失败即失败。**不允许用 mock 伪造联网结果**（见 `/memories/repo/testing.md`）。

## 用例总表

### A. OPT 选项构造（8 条，离线）

| 编号 | 用例 | 断言 |
| --- | --- | --- |
| OPT-01 | `mode: "empty"` 下不给 `availableTools` | 抛 `HarnessError`，`code = 'invalid-options'` |
| OPT-02 | `availableTools` 传 `ToolSet` 实例 | 转成 `string[]`，元素与 `toArray()` 一致 |
| OPT-03 | `availableTools` 传裸 `string[]` | 原样透传，不重排 |
| OPT-04 | `availableTools` + `excludedTools` 同时给 | 两者都保留，互不覆盖 |
| OPT-05 | BYOK 单 provider 单模型 | 产出 `inference.providers/models/defaultProvider` 三件套 |
| OPT-06 | BYOK 缺 `defaultProvider` | 抛 `HarnessError`，`code = 'invalid-options'` |
| OPT-07 | `defaultProvider` 指向不存在的 provider | 抛 `HarnessError`，`code = 'invalid-options'` |
| OPT-08 | provider 缺 `baseUrl` | 抛 `HarnessError`，`code = 'invalid-options'` |

### B. ERR 错误映射（7 条，离线）

| 编号 | 用例 | 断言 |
| --- | --- | --- |
| ERR-01 | 认证失败（`statusCode: 401` / `code: 'authentication'`） | `code = 'auth'` |
| ERR-02 | 超时（`code: 'ETIMEDOUT'` / message 含 `timeout`） | `code = 'timeout'` |
| ERR-03 | 主动中止（`AbortError` / `code: 'ABORT_ERR'`） | `code = 'aborted'` |
| ERR-04 | 连接失败（`ECONNREFUSED` / `ENOTFOUND`） | `code = 'connection'` |
| ERR-05 | 模型不存在（`statusCode: 404` / message 含 `model`） | `code = 'model-not-found'` |
| ERR-06 | 未知错误 | `code = 'unknown'`，原始 message 保留 |
| ERR-07 | 抛出非 `Error`（字符串 / `null`） | 包装成 `HarnessError`，`code = 'unknown'`，`cause` 保留原值 |

### C. HOME 隔离（6 条，离线）

| 编号 | 用例 | 断言 |
| --- | --- | --- |
| HOME-01 | 创建隔离目录 | 目录存在且可写 |
| HOME-02 | 重复创建同一目录 | 幂等，不抛错 |
| HOME-03 | 目录路径含角色名 | 路径片段与给定名字一致 |
| HOME-04 | 写入 `settings.json` 后读取 | 内容逐字一致 |
| HOME-05 | 清理目录 | 目录及其子项全部删除 |
| HOME-06 | 非法路径（空字符串 / 含 NUL） | 抛 `HarnessError`，`code = 'invalid-options'` |

### D. CLI 客户端生命周期（6 条，离线）

| 编号 | 用例 | 断言 |
| --- | --- | --- |
| CLI-01 | 构造客户端（`mode: "empty"` + `forInProcess`） | 实例存在，`stop()` 可调用 |
| CLI-02 | 构造选项里放 `env` | 抛错（SDK 不支持客户端级 `env`） |
| CLI-03 | 构造选项里放 `workingDirectory` | 抛错（SDK 不支持客户端级 `workingDirectory`） |
| CLI-04 | `stop()` 返回值 | 是 `Error[]`，正常路径长度为 0 |
| CLI-05 | `stop()` 幂等 | 连续调用两次不抛错 |
| CLI-06 | `[Symbol.asyncDispose]()` | 等价 `stop()`，不抛错 |

### E. SES 会话（7 条，4 条离线 + 2 条本地 runtime + 1 条联网）

| 编号 | 用例 | 断言 | 联网 |
| --- | --- | --- | --- |
| SES-01 | 创建会话（`availableTools: []`） | 返回 `SessionHandle`，`sessionId` 非空 | 否 |
| SES-02 | `on()` 订阅 | 返回函数类型，可调用 | 否 |
| SES-03 | `name` 为空字符串 | 抛 `HarnessError`，`code = 'invalid-options'` | 否 |
| SES-04 | `name` 超过 100 UTF-16 units | 抛 `HarnessError`，`code = 'invalid-options'` | 否 |
| SES-05 | `name` 含双引号 | 抛 `HarnessError`，`code = 'invalid-options'` | 否 |
| SES-06 | 同一 `sessionId` 二次创建 | 复用同一会话，不新建 | 否 |
| SES-07 | `abort()` 后会话仍可用 | 可继续发新消息 | **是** |

### F. ROLE 角色块（4 条，离线）

| 编号 | 用例 | 断言 |
| --- | --- | --- |
| ROLE-01 | 剥离 YAML frontmatter | 输出不含 `---` 包围块 |
| ROLE-02 | 剥离名字行 | 输出不含 agent 名标题行 |
| ROLE-03 | 身份陈述改祈使句 | 原文 `你是 X` → 输出 `你是 X` 保留但整体转为祈使语气标记 |
| ROLE-04 | 空输入 | 抛 `HarnessError`，`code = 'invalid-options'` |

### G. CAP 能力面（2 条，离线）

| 编号 | 用例 | 断言 |
| --- | --- | --- |
| CAP-01 | `capabilities` → `ToolSet` | 产出的 `toArray()` 与声明一致 |
| CAP-02 | 角色缺省 `capabilities` | fail closed，产出空集 |

### H. REW 按轮回退封装（9 条，离线）

| 编号 | 用例 | 断言 |
| --- | --- | --- |
| REW-01 | `SessionHandle` 暴露 4 个回退方法 | `listRewindPoints` / `previewRewind` / `rewind` / `truncate` 均为 function |
| REW-02 | `listRewindPoints()` 透传 | 返回值与上游相等，但 `points` 是拷贝（`not.toBe`） |
| REW-03 | `previewRewind(eventId)` 透传 | 请求体 `{ eventId }`，`files` 为拷贝 |
| REW-04 | `rewind(eventId)` 默认模式 | 请求体 `mode = 'conversation'` |
| REW-05 | `rewind(eventId, 'conversation-and-files')` | `mode` 透传，`skippedFiles` / `error` 不丢 |
| REW-06 | `truncate(eventId)` 透传 | 请求体 `{ eventId }`，`checkpointCleanupFailed` 保留 |
| REW-07 | 空 `eventId` | 抛 `HarnessError`，`code = 'invalid-options'`，且不触达上游 |
| REW-08 | 上游抛错 | 包成 `HarnessError`（`code = 'connection'`，`cause` 指原错）；已是则原样透出 |
| REW-09 | `trackFileChanges` 与 `additionalDirectories` 共存 | 两者合并进同一 `filesystem` 块，不互相覆盖 |

> 本章只验证「封装正确」，不验证 SDK 能力本身。真实能力由 `tests/live/rewind-probe.ts` 的 RW-01..RW-07 覆盖。

## 汇总

| 分组 | 条数 | 离线 | 联网 |
| --- | --- | --- | --- |
| OPT | 8 | 8 | 0 |
| ERR | 7 | 7 | 0 |
| HOME | 6 | 6 | 0 |
| CLI | 6 | 6 | 0 |
| SES | 7 | 6 | 1 |
| ROLE | 4 | 4 | 0 |
| CAP | 2 | 2 | 0 |
| REW | 9 | 9 | 0 |
| **合计** | **49** | **48** | **1** |

> 注：SES-06 走本地 runtime（不联网），SES-07 需要真实模型。

## 执行方式

```powershell
npm run test:harness
```

联网用例：

```powershell
$env:HARNESS_LIVE = '1'; npm run test:harness
```

> `HARNESS_LIVE` 在 PowerShell 会话里是粘的：设过之后同会话内一直有效。跑离线前先清空，否则 SES-07 会被当成联网用例执行。
>
> ```powershell
> $env:HARNESS_LIVE = ''; npm run test:harness
> ```

## 结果回填

执行后在本节逐条写入真实终端结果。

### 实测结论

- 离线：`npx vitest run tests/harness` → **9 files passed，97 passed | 1 skipped（98）**。
- 联网：`$env:HARNESS_LIVE = '1'; npx vitest run tests/harness` → **7 files passed，55 passed（55）**。
- 无 mock 伪造联网结果；失败全部来自真实 runtime 行为与源码缺陷，修的是生产代码。

| 编号 | 状态 | 证据 |
| --- | --- | --- |
| OPT-01 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| OPT-02 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| OPT-03 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| OPT-04 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| OPT-05 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| OPT-06 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| OPT-07 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| OPT-08 | 已验证 | `tests/harness/options.test.ts` · 通过 |
| ERR-01 | 已验证 | `tests/harness/errors.test.ts` · 通过 |
| ERR-02 | 已验证 | `tests/harness/errors.test.ts` · 通过 |
| ERR-03 | 已验证 | `tests/harness/errors.test.ts` · 通过 |
| ERR-04 | 已验证 | `tests/harness/errors.test.ts` · 通过 |
| ERR-05 | 已验证 | `tests/harness/errors.test.ts` · 通过 |
| ERR-06 | 已验证 | `tests/harness/errors.test.ts` · 通过 |
| ERR-07 | 已验证 | `tests/harness/errors.test.ts` · 通过 |
| HOME-01 | 已验证 | `tests/harness/home.test.ts` · 通过 |
| HOME-02 | 已验证 | `tests/harness/home.test.ts` · 通过 |
| HOME-03 | 已验证 | `tests/harness/home.test.ts` · 通过 |
| HOME-04 | 已验证 | `tests/harness/home.test.ts` · 通过 |
| HOME-05 | 已验证 | `tests/harness/home.test.ts` · 通过 |
| HOME-06 | 已验证 | `tests/harness/home.test.ts` · 通过 |
| CLI-01 | 已验证 | `tests/harness/client.test.ts` · 通过 |
| CLI-02 | 已验证 | `tests/harness/client.test.ts` · 通过 |
| CLI-03 | 已验证 | `tests/harness/client.test.ts` · 通过 |
| CLI-04 | 已验证 | `tests/harness/client.test.ts` · 通过 |
| CLI-05 | 已验证 | `tests/harness/client.test.ts` · 通过 |
| CLI-06 | 已验证 | `tests/harness/client.test.ts` · 通过 |
| SES-01 | 已验证 | `tests/harness/session.test.ts` · 通过（本地 runtime） |
| SES-02 | 已验证 | `tests/harness/session.test.ts` · 通过（本地 runtime） |
| SES-03 | 已验证 | `tests/harness/session.test.ts` · 通过 |
| SES-04 | 已验证 | `tests/harness/session.test.ts` · 通过 |
| SES-05 | 已验证 | `tests/harness/session.test.ts` · 通过 |
| SES-06 | 已验证 | `tests/harness/session.test.ts` · 通过（本地 runtime） |
| SES-07 | 已验证 | `tests/harness/session.test.ts` · 通过（真实联网） |
| ROLE-01 | 已验证 | `tests/harness/role-block.test.ts` · 通过 |
| ROLE-02 | 已验证 | `tests/harness/role-block.test.ts` · 通过 |
| ROLE-03 | 已验证 | `tests/harness/role-block.test.ts` · 通过 |
| ROLE-04 | 已验证 | `tests/harness/role-block.test.ts` · 通过 |
| CAP-01 | 已验证 | `tests/harness/capability.test.ts` · 通过 |
| CAP-02 | 已验证 | `tests/harness/capability.test.ts` · 通过 |
| REW-01 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-02 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-03 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-04 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-05 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-06 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-07 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-08 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |
| REW-09 | 已验证 | `tests/harness/rewind.test.ts` · 通过 |

### 回退能力的真实证据

REW 只证明封装正确。SDK 能力本身由 `npx tsx tests/live/rewind-probe.ts` 证明：

```
PASS=7 FAIL=0 UNCONFIRMED=0
RW-01 points=3 trackingEnabled=true
RW-02 available=true fileCount=0
RW-03 outcome=success eventsRemoved=10 before=17 after=7
RW-04 回退后可再发，points 1 → 2
RW-05 eventsRemoved=6 before=12 after=7 checkpointCleanupFailed=false
RW-06 tracking=false outcome=success eventsRemoved=11
RW-07 走 SessionHandle：points=3 outcome=success eventsRemoved=10，回退后 timedOut=false
```

RW-07 是唯一走本项目执行层（`createHarnessClient` → `SessionHandle`）的用例，其余直接打 `session.rpc.history`。

### 实测暴露的两条实现约束

1. **BYOK 会话必须显式关闭内置 Copilot 模型后端**。`inference.defaultProvider` 受 `github.capi.enabled` 门控，不关闭时 `session.create` 直接失败（`inference.defaultProvider requires github.capi.enabled to be false`）。修法：`buildSessionOptions` 恒输出 `github: { capi: { enabled: false } }`。本项目无 GitHub 订阅，恒为关闭。
2. **关闭 CAPI 后必须显式给 `model`**。否则 runtime 报 `A model selection is required when the built-in Copilot model backend is disabled.`。修法：`SessionSpec` 增 `model?: string`；`buildSessionOptions` 取 `spec.model ?? inference.models[0]?.id`，两者皆无则抛 `invalid-options`。`model` 是 `SessionOptionsBase` 顶层字段（`types.d.ts:2289-2292`）。

联网用例的凭证从 `data/config.json` 读（`tests/harness/helpers.ts` 的 `liveInference()`），不写死、不伪造。

## 与既有文档的关系

- `docs/test/harness-boundaries.md`：边界与失败卡片（BND-01..07、BND-LIVE-01..12）。本文档只测连接层本身。
- `docs/test/harness-byok.md`：BYOK 环境变量路线实测。本文档走 SDK 路线，不走 CLI 环境变量。
- `docs/framework.md` §4.5：本层设计。**该节仍按 CLI 子进程路线描述，需按 SDK 路线重写**（待办）。
