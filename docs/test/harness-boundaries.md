# 执行层失败边界与卡片重试测试清单（harness-boundaries）

状态：部分完成（探针 `tests/live/sdk-probe.ts` 已跑通 16 个用例；失败分类、失败卡片、重试幂等门**已实现并离线验证**；`BND-LIVE-01..06` 已在真实环境跑通且由实测暴露的**两个缺陷已修复并离线验证**〔见 §6.5〕；`BND-LIVE-07..12` 尚未接入真实飞书）。实测结果见 §六。

本清单覆盖 `src/harness/` 的**失败路径**：超时、`abort()`、`session.error`、provider 缺失、越权工具请求被拒，以及构造期失败。每个失败都必须通过飞书通信层产出一张卡片通知用户，并在卡片内提供**一键重试**。

探针脚本：`tests/live/sdk-probe.ts`（`npx tsx tests/live/sdk-probe.ts`）。逐条打印 `[PASS]` / `[FAIL]` / `[UNCONFIRMED]` / `[SKIP]`，退出码非 0 表示存在 FAIL。

> 依据 `/memories/repo/testing.md`：真实环境优先，仅当真实失败无法触发时才用最小模拟；测试项先入档，再执行并逐项用真实终端日志核对，不许猜。

---

## 一、失败分类（必须逐项构造）

| 编号 | 失败类别 | 触发方式 | 期望的领域错误 | 状态 |
| --- | --- | --- | --- | --- |
| `BND-01` | 超时 | `session.sendAndWait(prompt, timeout)` 超时 | `HarnessTimeoutError`（附 `taskId` / `sessionId` / `elapsedMs` / `timeoutMs`） | 已验证（P7：`elapsed=1013ms`，`Error: Timeout after 1000ms waiting for session.idle`） |
| `BND-02` | 主动中止 | 任务进行中调用 `session.abort()` | `HarnessAbortedError`（附 `abortReason` / `elapsedMs`） | 已验证（P8：`abortElapsed=21ms`，`sendAndWait` 抛 `The requested run was aborted before completion`） |
| `BND-03` | 运行时错误 | 订阅 `session.error` 事件 | `HarnessRuntimeError`（透传 `errorType` / `errorCode` / `statusCode` / `url` / `message`） | 已验证（P9：`errorEvents=1`，`errorType=query`，`errorCode`/`statusCode`/`url` 均 `undefined`） |
| `BND-04` | provider 缺失 | provider 未配置 / `baseUrl` 不可达 / 凭据失效 | `HarnessProviderError`（附 `providerName` / `baseUrl` / 底层 `errorCode`） | 已验证（死 `baseUrl` 见 P9；凭据失效见 P12：`errorType=authentication`、`statusCode=401`。provider 完全缺失未单独验） |
| `BND-05` | 越权工具请求被拒 | `permissions.onRequest` 返回 `{ kind: 'reject' }` | `HarnessPermissionDeniedError`（附 `toolName` / `decisionKind` / `feedback`） | 已验证（**结论反转**：P10 `handlerCalls=0`，handler 不触发；`sandbox` 才是强制边界，见 P10b） |
| `BND-06` | 构造期失败 | `createSession` / `resumeSession` 抛错（含 `mode: "empty"` 缺 `availableTools`、缺 `baseDirectory`） | `HarnessConstructionError`（附阶段标识 + 原始错误） | 已验证（P1：缺 `availableTools` 按预期抛错；P4：`capi.enabled` 未设 → 构造期抛错） |
| `BND-07` | 进程级失败 | `client.start()` 失败 / `client.stop()` 返回非空错误数组 | `HarnessLifecycleError`（附 `cleanupErrors`） | 已验证（P14：`client.stop()` 返回 `cleanupErrors=0`；`client.start()` 失败路径未构造） |

实现：`src/harness/failures.ts`（`FailureKind` / `HarnessFailure` 及 7 个具体类 / `toFailure` 分类器 / `messageOf` / `FAILURE_KIND_LABELS`）。离线测试：`tests/harness/failures.test.ts`。

**实测注意（已由 SDK 类型与源码确认，仍需运行时验证）：**

- `sendAndWait` 的 `timeout` **不中止在途 agent 工作**（`session.d.ts` 文档注释）。⇒ 超时后必须显式 `abort()`，否则任务继续烧 token。
- `session.error` 的 `data.errorCode` 是上游 provider 细粒度码（如 `user_weekly_rate_limited` / `quota_exceeded` / `billing_not_configured`），`errorType` 是粗分类。两者都要进卡片，不能只留一个。
- `mode: "empty"` 下缺 `tools.availableTools` 会在 `createSession` 期抛错（`client.js:1458-1463`），属于构造期失败，不是运行时失败。

---

## 二、失败卡片设计（CardKit 2.0）

复用 `src/lark/outbound.ts:15` 的 `buildMergeCard` 结构约定，但独立成一个失败卡片构造器，**不复用合并卡片**（语义不同，按钮语义也不同）。

实现：`src/lark/failure-card.ts`（`buildFailureCard` / `buildRetrySuccessCard`）。离线测试：`tests/lark/failure-card.test.ts`。

| 字段 | 内容 |
| --- | --- |
| `header.template` | `red` |
| `header.title` | `<失败类别中文名> · <任务标题截断 20 字>` |
| 正文块 1 | `任务`：`taskId` / `projectId` / 触发角色 |
| 正文块 2 | `原因`：领域错误消息（面向用户，不含堆栈） |
| 正文块 3 | `技术细节`：`errorType` / `errorCode` / `statusCode` / `url` / `elapsedMs`（可折叠，默认收起） |
| 正文块 4 | `时间`：ISO 8601 时间戳 + 尝试次数 |
| 按钮 | `重试`（主按钮，`primary`） / `放弃`（`default`） |

**约束：**

1. 卡片内容**不出现** API key、baseUrl 中的凭据段、完整堆栈。
2. 同一任务连续失败时**不发重复卡**：`Notifier.sendFailureCard` 按「任务 + 类别 + 尝试序号」做指纹抑制（60 s）。**当前实现不原地更新**（客户端未接 `updateCard`）：重试后仍失败会再发一张新卡，`attemptNo` 递增使旧卡自动失效。
3. `放弃` 按钮只放弃**本次重试机会**（清登记），不结单、不删任务 —— 用户随时可以再发消息继续。

接线：`src/flows/retry.ts`（`RetryRegistry` / `reportRetryableFailure` / `handleRetryCardAction`）；
卡片投递 `src/lark/outbound.ts` → `sendFailureCard`；入口分流 `src/index.ts`（入站失败 → 发卡；卡片回调 → 重试 / 放弃）。离线测试：`tests/flows/retry.test.ts`、`tests/lark/failure-card-delivery.test.ts`。

---

## 三、重试按钮回调载荷

按钮 `behaviors` 沿用 `src/lark/outbound.ts:15` 的 `callback` 形态（入站解析为 `InboundMessage.cardAction`，见 `src/domain/message.ts:64`）：

```json
{
  "action": "retry",
  "taskId": "T-2026-0001",
  "projectId": "html-tools",
  "retryKey": "T-2026-0001:2:1732"
}
```

| 字段 | 说明 |
| --- | --- |
| `action` | 固定 `retry` / `abandon` |
| `taskId` | 任务 ID |
| `projectId` | 项目 ID |
| `retryKey` | **幂等键**：`<taskId>:<attemptNo>:<epochSeconds>` |

实现：`src/domain/retry.ts`（`RetryPayload` / `parseRetryPayload` / `attemptNoOf` / `RetryGate` / `RETRY_MESSAGES`）。离线测试：`tests/domain/retry.test.ts`。

**幂等规则（实测必测）：**

1. 同一 `retryKey` 重复点击只执行一次；第二次直接回一条 ephemeral 提示「该重试已处理」。
2. `retryKey` 与当前任务的最新 `attemptNo` 不匹配时拒绝执行（防旧卡片复活已推进的任务）。
3. 重试 = 重放**整条**入站处理（`continueTask`，`recordUserTurn: false`）：不新建任务、不新建话题，但会重新走「工人 → 审计 → 播报」。只重发工人那一棒会跳过审计，产出没人审。
4. 重试结束后**再发一条文字播报**（成功）或**一张新失败卡**（仍失败，`attemptNo` 递增）。`buildRetrySuccessCard` 保留给将来接上 `updateCard` 时用。

---

## 四、实测清单（逐项构造，逐项留证）

| 编号 | 测试项 | 状态 |
| --- | --- | --- |
| `BND-LIVE-01` | 构造超时：`sendAndWait(prompt, 1000)` 对长任务，核对抛出的错误类型与 `elapsedMs`，并确认**必须显式 `abort()`** 才能停下在途工作 | 已验证（通过） |
| `BND-LIVE-02` | 构造中止：任务进行中 `abort()`，核对事件序列（`session.idle` / 中止类事件）与 `HarnessAbortedError` 字段 | 已验证（发现缺陷 A，**已修复**，见 §6.5） |
| `BND-LIVE-03` | 构造 `session.error`：把 provider `baseUrl` 指向死端口，核对 `errorType` / `errorCode` / `statusCode` / `url` 是否齐全 | 已验证（发现缺陷 B，**已修复**，见 §6.5） |
| `BND-LIVE-04` | 构造 provider 缺失：从 `data/config.json` 删掉 provider 后启动，核对 `HarnessProviderError` 且进程不崩 | 已验证（构造期拦下，见 §6.5） |
| `BND-LIVE-05` | 构造越权工具拒绝：`availableTools` 白名单剥夺 + `permissionMode: "manual"`，核对越权工具是否真被执行（`permissions.onRequest` 无接入口，见 §6.2） | 已验证（通过） |
| `BND-LIVE-06` | 构造期失败：`mode: "empty"` 缺 `tools.availableTools`，核对 `createSession` 抛错且被分类为 `HarnessConstructionError` | 已验证（通过） |
| `BND-LIVE-07` | 卡片渲染：真实发到飞书，核对 `header.template === 'red'`、四个正文块、两个按钮、无凭据泄漏 | 未开始 |
| `BND-LIVE-08` | 一键重试：真实点击 `重试` 按钮，核对回调载荷字段齐全、任务在原 `sessionId` 续接、卡片原地更新为 `green` | 未开始 |
| `BND-LIVE-09` | 重试幂等：同一 `retryKey` 连点两次，核对只执行一次且第二次收到 ephemeral 提示 | 未开始 |
| `BND-LIVE-10` | 旧卡片防复活：任务推进后点击旧卡片的 `重试`，核对被拒绝且提示当前尝试序号 | 未开始 |
| `BND-LIVE-11` | 连续失败合并：同一任务连失 3 次，核对只更新同一张卡片、不新发 | 未开始 |
| `BND-LIVE-12` | `client.stop()` 清理错误：核对非空 `cleanupErrors` 被归入 `HarnessLifecycleError` 并进卡片 | 未开始 |

---

## 五、与既有文档的关系

- 执行层整体测试清单 → [harness-byok.md](harness-byok.md)
- 飞书通信层测试清单 → [feishu-IO.md](feishu-IO.md)
- 执行层能力白名单语义 → [../harness-capabilities.md](../harness-capabilities.md)

---

## 六、实测结果（`tests/live/sdk-probe.ts`）

运行方式：`npx tsx tests/live/sdk-probe.ts [P1 P3 ...]`；`PROBE_SKIP_SLOW=1` 跳过 P5/P6/P11。
环境：Node v24.13.0 / Windows 11 / `@microsoft/copilot-sdk@2.0.1`（自带 runtime 1.0.114）/ BYOK `deepseek-flash` / `mode: "empty"` + `RuntimeConnection.forInProcess`。

### 6.1 用例结果

| 用例 | 测试项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| `P1` | `mode:"empty"` 缺 `tools.availableTools` | PASS | `createSession` 按预期抛错 |
| `P2` | `availableTools: []` 是否剥夺工具 | PASS | `toolEvents=0`，`leaked=false` |
| `P3` | BYOK 免登录跑通一轮 | PASS | `reply="收到"`，`sessionError=0` |
| `P4` | `inference.defaultProvider` 与 `github.capi.enabled` 冲突 | PASS | 构造期抛错 `inference.defaultProvider requires github.capi.enabled to be false` |
| `P5` | `enableConfigDiscovery` 是否读 `AGENTS.md` | PASS | 加 `instructions: { skipCustomInstructions: false }` 后 `reply="ZZTOP-mwtkmkmak6"` 精确命中 |
| `P5b` | 是否读 `.github/copilot-instructions.md` | PASS | 同上配置，`reply="BANANA-mwtkmcdl"` 精确命中 |
| `P6` | 逐字透传（换行/引号/反斜杠/`$变量`/`{花括号}`） | PASS | 全部原样保留 |
| `P7` | `sendAndWait` 超时 | PASS | `elapsed=1013ms`，`Error: Timeout after 1000ms waiting for session.idle` |
| `P8` | `abort()` 中止 | PASS | `abortElapsed=21ms`；事件序列含 `abort` / `agent.interrupted` / `assistant.idle` / `session.idle` |
| `P9` | 死 `baseUrl` → `session.error` | PASS | `Failed to get response from the AI model; retried 5 times (total retry wait time: 23.00 seconds)`；`errorEvents=1`；`errorType=query`；`errorCode`/`statusCode`/`url` 均 `undefined` |
| `P10` | `permissions.onRequest` 拒绝越权工具 | **FAIL** | `modeResult={"success":true,"mode":"manual"}`，但 `handlerCalls=0`、`permissionEvents=none`、`shellOutput=36`（`ls` 真的执行了） |
| `P10b` | `sandbox` 是否真拦截 | PASS | `denied=true`、`shellOutput=0`；`Cannot start sandboxed command: working directory D:\SourceCode\SuperAgent2.0 is a sandbox denied path.` |
| `P11` | `resumeSession` 复用历史 | PASS | `reply="PINEAPPLE-mwtjpb5e"` 精确命中 |
| `P12` | 凭据失效（错误 `apiKey`）→ `session.error` 形态 | PASS | `errorType=authentication`、`statusCode=401`、`errorEvents=1`；`message=Authentication failed with provider at https://api.teamorouter.com/v1 (HTTP 401)`；`errorCode=undefined` |
| `P13` | `availableTools` 精确白名单（只给 `read_file`）→ shell 是否被剥夺 | PASS | `denied=true`、`toolEvents=0`、`shellEvents=0` |
| `P14` | `client.stop()` 清理错误（BND-07） | PASS | `cleanupErrors=0` |
| `P15` | `sandbox` 是否覆盖 LLM 调用（阻断 provider 主机） | PASS | `blockedHost=api.teamorouter.com`、`covered=false`、`replied="收到"`、`errorEvents=0` |

**汇总**：`PASS=15 FAIL=1 UNCONFIRMED=0 SKIP=0`。唯一的 FAIL 是 P10 —— 它是**假设被推翻**（`onRequest` 不拦），不是脚本缺陷，结论见 §6.2。

### 6.2 权限与沙箱（关键结论，已由源码 + 运行时双重确认）

**结论：`permissions.onRequest` 在 `mode:"empty"` + in-process 配置下不是安全边界；`permissions.sandbox` 才是。**

| 事实 | 证据 |
| --- | --- |
| `permissions.mode` 生效与否需读 `session.permissionModeResult`，不读无法判断 | `types.d.ts:3618-3624` 原文：被 managed policy 拒绝时**保留原模式**，`session.permissionModeResult` 才报权威值 |
| `manual` 模式**确实应用成功** | P10 实测 `modeResult={"success":true,"mode":"manual"}` |
| 但 handler **从未被调用** | P10 实测 `handlerCalls=0`、`permissionEvents=none` |
| 原因：`permission.requested` 只在 runtime 决定要问时才发 | `dist/cjs/session.js:1108-1126`；无权限规则 ⇒ 直接放行，不问 |
| 默认 handler 语义是「交回 runtime 裁决」 | `dist/cjs/types.js:195-207`：`{ kind: "no-result" }` |
| `sandbox` 是真正的强制层 | P10b 实测：命令**根本没启动**，直接返回 denied |
| `sandbox` **不覆盖 LLM 调用** | P15 实测：`network.blockedHosts=[api.teamorouter.com]` 下模型仍正常回 `收到`，`errorEvents=0`。LLM HTTP 请求由 SDK 宿主进程发出，不经沙箱 |
| `mode:"empty"` 下**指令文件默认被跳过** | `types.d.ts:3555-3561` 原文：`skipCustomInstructions` 在 `mode="empty"` 下默认 `true`。P5/P5b 加 `instructions: { skipCustomInstructions: false }` 后立即读到 `AGENTS.md` 与 `.github/copilot-instructions.md` |

**因此安全模型按以下顺序设计，不依赖 `onRequest`：**

1. **`tools.availableTools` 白名单**（最可靠，P2 已验证剥夺生效）——按角色裁剪工具集。
2. **`permissions.sandbox`**（`enabled: true` + `userPolicy.filesystem.deniedPaths` + `network.blockedHosts` + `allowBypass: false`）——进程级硬边界，P10b 已验证。
3. **`permissions.onRequest`** 仅作「用户交互式审批」用，**不作安全边界**。

### 6.3 其他实测发现

- **`deepseek-pro` 不可用**：`400 模型 'deepseek-pro' 暂不可用`（`code=-32603`，`providerErrorType: 'model_not_available'`）。探针已自动降级到 `deepseek-flash`。
- **`availableTools` 不接受裸 `'*'`**：必须 `new ToolSet().addBuiltIn('*')`。
- **`abort()` 抛出的 `ResponseError` 若不捕获会让进程 `exit(1)`**（`vscode-jsonrpc/lib/common/connection.js:611`）。探针已加 `process.on('unhandledRejection')` 保护。
- **SDK 版本错位**：包内 `copilotCliVersion: "1.0.114"`，本机 CLI 为 1.0.112。

### 6.4 离线单元测试结果（失败分类 / 卡片 / 重试）

失败分类、失败卡片、重试幂等门三部分已落地为源码 + 离线测试，**尚未接入真实飞书**。

| 测试文件 | 覆盖内容 | 测试数 | 结果 |
| --- | --- | --- | --- |
| `tests/harness/failures.test.ts` | `BND-01..07` 七个类与 `toFailure` 分类器、`messageOf`、`FAILURE_KIND_LABELS`、`hint` 重分类 | 29 | 通过 |
| `tests/lark/failure-card.test.ts` | `header.template=red`、标题截断、四个正文块、`collapsible_panel` 默认收起、两个按钮、`retryKey` 自动生成、`redactUrl` 去凭据、成功卡片置灰 | 19 | 通过 |
| `tests/domain/retry.test.ts` | `parseRetryPayload` 合法/非法/trim、`attemptNoOf` 含 taskId 带冒号、`RetryGate` 的 `accepted`/`duplicate`/`stale`/`forget`/`size`、`RETRY_MESSAGES` 三条中文文案 | 27 | 通过 |

**DSML / 非 JSON 工具调用标记容错（2026-12-11）**：ZCode 下模型拿不到工具时会把调用意图当纯文本吐出，破坏决策 JSON 解析。

| 编号 | 断言 | 结果 |
| --- | --- | --- |
| `DSML-01` | 纯 DSML 标记（ASCII `\|` 与全角 `｜` 两种竖线）被整段剥掉；`hasToolCallMarkers` 只对带标记文本为真 | 通过 |
| `DSML-02` | 标记与决策 JSON 混排时先剥离再取 JSON，`tryParseStructuredText` 恢复成功 | 通过 |
| `DSML-03` | 纯标记输出给出「工具调用标记（DSML）」这一可读原因，而非裸 `JSON.parse` 报错 | 通过 |
| `DSML-04` | 该角色没有可用端点（`structuredRecovery(role)` 返回 `undefined`）时不调结构化恢复、直接抛原始解析错误 | 通过 |
| `DSML-05` | `buildForcedTool` 把 schema 原样当强制工具的函数参数（`name` / `parameters.required`） | 通过 |
| `DSML-06` | 恢复口**按角色**取：`RuntimeRouter` 用出错那一棒的 `role` 调用端口 | 通过 |
| `DSML-07` | `memory` 归纳格式异常时走强制工具调用恢复，带记忆提问（`mode=consolidate_l1`）与 `facts` 骨架 | 通过 |
| `DSML-RETRY-01` | 摘干净后：先 `abort` + `rewind` 出错那轮，再只补一句格式纠正重跑 | 通过 |
| `DSML-RETRY-02` | 本轮回退点与开始前相同（本轮没落点）时一步都不退，重试补整包 | 通过 |
| `DSML-RETRY-03` | 拿不到回退点时照常重试，不卡住 | 通过 |

**方案 3 在线实测（`tests/live/structured-tool-probe.ts`，真实 BYOK 端点）**：

| 编号 | 断言 | 结果 |
| --- | --- | --- |
| `ST-LIVE-01` | `tools` + `tool_choice: 'function'` 强制一次函数调用：不给任何 JSON 格式要求，仍从 `tool_calls[].function.arguments` 拿到 schema 合法参数 | PASS |
| `ST-LIVE-02` | `recoverStructuredWithApi` 端到端：给 DSML 泄漏的坏原文 + 原始提问，恢复出符合 schema 的决策 JSON | PASS |
| `ST-LIVE-03` | 记忆的 `facts[]` 嵌套骨架同样被强制工具调用接受（planner 与 memory 共用同一套机制） | PASS |

命令与结果：

```text
npx tsc --noEmit                                      → TSC_EXIT=0
npx vitest run tests/harness/json-repair.test.ts tests/flows/planner-format-retry.test.ts
  → Test Files 2 passed (2) / Tests 17 passed (17)
npx vitest run --exclude "tests/live/**"
  → Test Files 155 passed (155) / Tests 1500 passed | 1 skipped (1501) / Duration 84.04s
npx tsx <worktree>/tests/live/structured-tool-probe.ts   （cwd = 有 data/config.json 的仓库根）
  → [PASS] ST-LIVE-01 / ST-LIVE-02 / ST-LIVE-03 / 汇总：PASS=3 FAIL=0 / EXIT=0
```

文件：`tests/harness/json-repair.test.ts`（`DSML-01..07` + `repairJsonWithApi` 校验失败）、`tests/flows/planner-format-retry.test.ts`（`DSML-RETRY-01..03` + `discardPlannerRound` 退点判据）、`tests/live/structured-tool-probe.ts`（`ST-LIVE-01/02/03`）。**未验证**：真实 ZCode + `deepseek-flash` 下的端到端复现（离线用例只覆盖确定性与接线；`ST-LIVE-*` 验的是裸 HTTP 端点对 `tool_choice` 的支持）。另注：`ST-LIVE-01/02` 首跑曾出现一次 `fetch failed` 瞬态失败，复跑全绿（这正是 `completeWithTransientRetry` 存在的理由）。


**失败必须通知到人，不能就地吞掉（2026-12-01 补）**：分类器只负责「这是什么错」，能不能被用户看见取决于编排层有没有把异常接上播报。`flows/inbound.ts` 原先在指令分支末尾挂 `.catch(() => undefined)` —— `commitOps` 被拒、`abort` 失败、`restart` 失败、`readCharter` 失败全部静默，用户看到的是「发了指令，bot 毫无反应」。现在统一收口到 `reportFailure`（`src/flows/inbound.ts:230`）→ `Notifier.sendFailure`（`src/flows/notify.ts:364`）：指纹 `projectId\0taskId\0scene\0kind\0message` 做 60 s TTL 抑制、上限 64 条、最多 3 行 markdown，**自身发送失败也不再抛**（否则会把原错误淹没在二次异常里）。测试：`tests/flows/notify-delivery.test.ts` 的 `FAILVIS-01..06`（用真实 `HarnessRuntimeError` / `HarnessTimeoutError` 构造，不能拿对象字面量冒充 —— `HarnessFailure` 是抽象类）。

**下一步**：`BND-LIVE-07..12` 仍需在真实飞书下逐项构造（§四 后六行仍「未开始」）；`BND-LIVE-01..06` 已完成，结论见 §6.5；其中暴露的缺陷 A / B 已修复、已离线验证，且 `bnd-probe` 已复跑：**`PASS=7 FAIL=0 UNCONFIRMED=0 SKIP=0`，EXIT=0**，`BND-02` 由 FAIL 转 PASS。

### 6.5 `BND-LIVE-01..06` 实测结果（`tests/live/bnd-probe.ts`）

运行方式：`npx tsx tests/live/bnd-probe.ts [BND-01 ...]`；`BND_SKIP_SLOW=1` 跳过 BND-05；`PROBE_MODEL=<id>` 指定模型。
环境同 §6.1。
与 `sdk-probe.ts` 的分工：`sdk-probe.ts` 测 SDK 原生行为，本探针测**我们自己的 `src/harness/` 层**（`createClient` / `createSession` / `send` / `abort` + `toFailure()` 分类），仅在拿不到字段时回落到原生 SDK 补测。

| 用例 | 结果 | 关键证据 |
| --- | --- | --- |
| `BND-01` | PASS | `timedOut=true`、`elapsedMs=1001`、`wallMs=1001`、`text=undefined`；超时后 3s 内无新 `message` 事件（仍跑=false）；显式 `abort()` 后 `idle` 事件 1 条；`toFailure.kind=timeout` |
| `BND-02` | PASS（缺陷 A 修复后复跑转 PASS） | 复跑结果：抛 `HarnessError(aborted)`，`toFailure.kind=aborted` ⇒ 缺陷 A 修复已验证 |
| `BND-03` | PASS（信号齐全；缺陷 B 修复后复跑仍 PASS） | 我们层 `error` 事件 1 条 + 抛出 `HarnessError(unknown)`（含 `retried 5 times ... 23.00 seconds`）；原生 SDK `session.error` 的 `errorType=query`。复跑后 `errorCode` / `statusCode` / `url` **仍为 `undefined`**，已确认这三项在原生 `session.error` 里本就不存在，**不是我们层丢字段**；缺陷 B 的修复范围（`normalizeEvent` 透传）**未验证到「四字段齐全」**，因上游未提供 |
| `BND-04` | PASS | ①缺 provider：构造期抛 `HarnessError(invalid-options)`「model "deepseek-flash" 的 provider "missing-provider" 不在 providers 列表中」，`kind=construction`；②provider 在但模型不存在：上游 `400 模型 'no-such-model-bnd04' 暂不可用`，`kind=runtime`；进程存活=true |
| `BND-05` | PASS | `tool-call` 事件 **0**（越权工具未被调用）；模型把调用意图当纯文本吐出（回复含 `<|DSML| invoke name="bash">`，`泄漏原始调用标签=true`）；`toFailure(..., {toolName:'shell', decisionKind:'reject'}).kind=permission-denied` |
| `BND-06` | PASS | 构造期抛 `HarnessError(invalid-options)`「mode: "empty" 下必须显式提供 availableTools（可为空数组）」，`kind=construction` |
| `BND-STOP` | PASS | `cleanupErrors=0` |

**汇总**：`PASS=7 FAIL=0 UNCONFIRMED=0 SKIP=0`（缺陷 A 修复后复跑）。

#### 由本次实测新增的两个缺陷（均已修复）

**缺陷 A（BND-02）：中止被误分类为 `runtime`。**
`src/harness/copilot/errors.ts` 的 `classifyError` 只识别 `name === 'AbortError'`、`ABORT_CODES` 与若干网络码，不识别 SDK 的中止文案 `The requested run was aborted before completion.`，于是 `code='unknown'`；`toFailure` 第 ⑤ 步要求 `code==='aborted'` 才判 `aborted`，故落到第 ⑧ 步 `runtime`。
后果：中止在卡片上会显示为「运行时错误」，`FAILURE_KIND_LABELS.aborted` 与 `HarnessAbortedError` 实际不可达。

**缺陷 B（BND-03 / BND-04）：`HarnessProviderError` 无任何可达路径。**
`toFailure` 第 ⑥ 步要求 `code ∈ {auth, connection, model-not-found}`。实测两条真实失败路径（死端口、模型不存在）都被上游包成 **HTTP 400/`errorType=query`**，`classifyError` 归为 `unknown` ⇒ 一律 `runtime`。真实的 `401` 才可能触发 `auth`（§6.1 `P12` 已复现 `errorType=authentication` + `statusCode=401`，但那是**原生** `session.error` 字段，我们层 `normalizeEvent` 只保留 `message`，`statusCode` 已丢弃）。
后果：上游不可用 / 模型下线 / 网络故障在卡片上都显示为「运行时错误」，用户拿不到「模型服务不可用」这一层语义。

**修正状态：已完成（离线验证 + 复跑验证）。**

四处实际改动：

| 文件 | 改动 |
| --- | --- |
| `src/harness/copilot/errors.ts` | 新增 `ABORT_MESSAGES`（含 `aborted before completion` / `was aborted` / `operation aborted`，`:39`）⇒ `classifyError` 认中止文案后返回 `'aborted'`（`:106`）；新增 `MODEL_UNAVAILABLE_MESSAGES`（`:46`）与 `isUpstreamUnavailable(statusCode)`（`:49`）⇒ 上游 `400 + 模型不可用` / 5xx 归为 `'connection'`（`:114`），模型下线文案归为 `'model-not-found'`（`:116`）；`classifyError(error, hint)` 现在接受 `hint`，并从 `hint.statusCode` 取码（`:100`） |
| `src/harness/types.ts` | error 事件变体由 `{ type:'error'; message }` 扩为 `{ type:'error'; message; errorType?; errorCode?; statusCode?; url? }`，使结构化字段能透传 |
| `src/harness/copilot/session.ts` | `normalizeEvent` 补齐 `session.error` 的 `errorType` / `errorCode` / `statusCode` / `url`（不再只留 `message`） |
| `src/harness/failures.ts` | `toFailure(error, meta = {}, hint = {})` 新增第三参数 `hint`（`:252`）；自身分类为 `unknown` 时用 `hint.errorType` / `errorCode` / `statusCode` 重判，且**仅 4xx 参与**（`hint.statusCode !== undefined && hint.statusCode < 500 ? hint.statusCode : undefined`，`:271`）——5xx 视为「上游暂时不可用」，不改变归属 |

验证方式：`tests/harness/failures.test.ts` 由 28 例增至 **29 例**（新增 `hint` 重分类用例）；`npx tsc --noEmit` → `TSC_EXIT=0`；`npx vitest run tests/harness tests/lark tests/domain` → `Test Files 20 passed (20) / Tests 168 passed | 1 skipped (169)`。

遗留：无。`tests/live/bnd-probe.ts` 已复跑（`PASS=7 FAIL=0 UNCONFIRMED=0 SKIP=0`，EXIT=0）⇒ **`BND-02` 的 `aborted` 归属已验证**；**`BND-03` 的四字段齐全性**已确认为上游不提供，不属本层缺陷。

