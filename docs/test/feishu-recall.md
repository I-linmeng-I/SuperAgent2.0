# 撤回输出与撤回飞书消息（测试记录）

被测对象：`/undo`（别名 `/回退`、`/撤回`）的撤回半场 + 出站消息台账；`/stop` 只停止本轮生成/思考，是独立指令，不撤回消息、不回退文件。

- `src/lark/sent-log.ts`：发送成功才落台账（`messageId + at + sourceId`），按任务分文件。
- `src/lark/index.ts`：`LarkCommLayer.recallTaskMessages` 按「本棒快照时间 → 当前」取台账，逐条撤回。
- `src/lark/client.ts`：`recallMessage` → 飞书 `DELETE /im/v1/messages/:message_id`。
- `src/flows/inbound.ts`：回退后调用撤回，结果与回退结论分开如实播报。

## 单测 / 集成测试（离线，真实临时目录 + Fake 客户端）

| 文件 | 条目 | 覆盖 | 状态 |
| --- | --- | --- | --- |
| `tests/lark/sent-log.test.ts` | SENTLOG-01..04 | 按任务落盘、按时间取回、移除已撤回、坏行跳过、无文件不抛错 | 已验证 |
| `tests/lark/recall.test.ts` | RECALL-01..06 | 发送成功才落台账；时间窗外的消息不撤；`sourceId` 排除自己的回执；服务卡带 `service-card:` 来源键并计入 `serviceCards`；失败如实计数；未知项目 / 非法时间起点报错 | 已验证 |
| `tests/flows/stop-undo-recall.test.ts` | ORC-CMD-10 / ORC-UNDO-01..02 | `/undo`、`/回退`、`/撤回` 归一为 `/undo`；`/stop` 与 `/undo` 是两条独立指令；撤回调用参数（`since` + 排除回执）；部分失败 / 抛错 / 未接入 / 拿不到起点都不推翻回退结论 | 已验证 |
| `tests/flows/stop-undo-recall.test.ts` | ORC-STOP-SEP | `/stop` 只停止本轮输出：中止在跑的工人/审计轮次，不调用 rewind、不还原文件、不撤回消息、不停服务；空闲时如实回没有在输出的轮次 | 已验证 |
| `tests/flows/stop-undo-recall.test.ts` | ORC-UNDO-03 | **空闲时对已完成的轮次发 `/undo`**：按 `flow_effects` 里的起点回退会话、还原快照并撤回消息 | 已验证 |
| `tests/flows/stop-undo-recall.test.ts` | ORC-UNDO-04 | 本轮发过服务卡 → 按章程 `web_port` 停进程；端口无进程 / 未发服务卡 / 无端口记录 / 停进程报错都如实播报 | 已验证 |
| `tests/flows/stop-rewind.test.ts` | ORC-STOP-* | 原有会话回退 + 文件快照还原不被撤回改动破坏（走 `/undo`） | 已验证 |
| `tests/flows/notify-delivery.test.ts` | NOTIFY-SRC-01..03 | `sourceId` 从 Notifier 透传到 `sendToTask` / `askUser`；服务卡固定带 `service-card:<handoffSeq>` | 已验证 |
| `tests/flows/service-card-delivery.test.ts` | SVC-NOTIFY-01 | 服务卡原料交给通信层时带 `sourceId = service-card:<handoffSeq>`（撤回时识别服务卡） | 已验证 |
| `tests/panel/help.test.ts` | PANEL-HELP | 面板 `/help` 与飞书 `/help` 都能看到 `/stop` 的停止本轮输出说明、`/undo` 的撤回输出说明、`/回退`、`/撤回` 别名，以及蓝色停止 / 红色撤回的按钮说明 | 已验证 |
| `tests/flows/interjection.test.ts` | ORC-STEER-01..04、06 | 工人轮仍在思考时插话：先 stop（与 `/stop` 同一动作）再直接发送新消息，不回退/不撤回/不合并、不改写已有用户轮次；已 stop 的同一工人会话不重复 stop、直接正常发送；空闲 / 审计在跑不触碰；带附件与末尾工人轮次同样先 stop 再发送；stop 后发送直接进原角色块（`current_agent` 对应工人会话），不经过 router / planner 路由，planner 仅在该棒输出后常规审计；话题外消息被 router attach 到已有任务时同样先 stop 再发送，不排队等当前轮跑完 | 已验证 |
| `tests/flows/planner-format-retry.test.ts` | ABORT-01 | planner 被 `/stop` 中止（`code='aborted'`）不重试、不摘回退点，原样上抛 | 已验证 |
| `tests/harness/factory-and-router.test.ts` | wasStopped | `abort()` 后标记该会话已停止；轮次结束不清除；下一轮 `run()` 开始时自动清除 | 已验证 |
| `tests/harness/codex/session-and-client.test.ts` | CODEX-ABORT | `abort()` 后 `send()` 统一以 `aborted` 结束：子进程 SIGTERM 退出或事件流提前正常收尾都归一为 `aborted`（全 harness 一致） | 已验证 |
| `tests/harness/zcode/transport-and-session.test.ts` | ZCODE-ABORT | `abort()` 立即 reject 在跑的 `activeTurn` 并发送 `session/stop`，`send()` 以 `aborted` 结束（全 harness 一致） | 已验证 |

> 真实杀进程能力沿用 `tests/flows/port-alloc.test.ts` 的 PORT-05（真实子进程 TCP / UDP，`killPortOwner` 命中并回收）；本刀新增的是「`/undo` 在 `serviceCards > 0` 时按章程 `web_port` 调它」。

运行：

```powershell
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
node node_modules/vitest/vitest.mjs run tests/lark/sent-log.test.ts tests/lark/recall.test.ts tests/flows/stop-undo-recall.test.ts tests/flows/stop-rewind.test.ts tests/flows/notify-delivery.test.ts tests/flows/service-card-delivery.test.ts tests/panel/help.test.ts
node node_modules/vitest/vitest.mjs run tests/flows/interjection.test.ts tests/flows/planner-format-retry.test.ts tests/harness/factory-and-router.test.ts tests/flows/stop-undo-recall.test.ts tests/flows/stop-rewind.test.ts tests/harness/codex/session-and-client.test.ts tests/harness/zcode/transport-and-session.test.ts
```

真实运行结果（2026-12-16）：

```text
tests/lark/sent-log.test.ts                 4 passed
tests/lark/recall.test.ts                   6 passed
tests/flows/stop-undo-recall.test.ts       20 passed
tests/flows/stop-rewind.test.ts            21 passed
tests/flows/notify-delivery.test.ts        16 passed
tests/flows/service-card-delivery.test.ts    3 passed
tests/panel/help.test.ts                     2 passed

Test Files  7 passed (7)
     Tests  72 passed (72)

tests/flows/planner-format-retry.test.ts     7 passed
tests/harness/factory-and-router.test.ts     4 passed
tests/flows/stop-undo-recall.test.ts        20 passed
tests/flows/interjection.test.ts            11 passed
tests/flows/stop-rewind.test.ts             21 passed
tests/harness/codex/session-and-client.test.ts 10 passed
tests/harness/zcode/transport-and-session.test.ts  6 passed

Test Files  7 passed (7)
     Tests  79 passed (79)
```

最新全量离线回归（`tests/agents tests/cli tests/config tests/domain tests/flows tests/git tests/harness tests/lark tests/memory tests/panel tests/session tests/update tests/log`）：175 个测试文件、1734 条通过 + 1 条跳过（共 1735 条）。

类型检查：

```text
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
（exit 0）
```

## 真实 harness 实测：`/stop` 中止正在跑的工人轮（`tests/live/stop-probe.ts`）

`/stop` 的底层动作是 `RuntimeRouter.abort('worker:<pid>/<tid>')`。用真实 Copilot harness（`TeamRouter / deepseek-flash`，BYOK）+ 真实 `RuntimeRouter` + `runWorker` 跑一轮会连续写 8 个文件的工人任务，等第一个文件真的落盘后调用 `abort()`，核对：

- `runWorker` 是否在限定时间内以 `code='aborted'` 结束；
- 结束后 `runtime.progress()` 是否清空；
- 中止后再等 8 秒，工作区文件数是否不再增长（模型真的停住）；
- 停止后给同一会话再发一条新消息，是否正常发出并得到回复（对应「已 stop 后正常发送」）。

运行：`node node_modules/tsx/dist/cli.mjs tests/live/stop-probe.ts`（需 `data/config.json` 的真实 BYOK 凭据）。

真实输出（2026-12-16）：

```text
=== STOP 探针：真实 harness 上 abort() 是否真的停住工人轮 ===

worktree=C:\Users\linmeng\AppData\Local\Temp\stop-probe-Vqc42f
provider=TeamRouter model=deepseek-flash

触发中止：elapsed=72182ms toolCalls=2 磁盘文件=1
abort() 返回：3ms
runWorker 结果：rejected elapsedSinceAbort=6ms code=aborted message=The requested run was aborted before completion.
abort 后 runtime.progress=undefined
磁盘：abort 时 1 个 → 收尾时 1 个 → 再等 8s 后 1 个（无新增）
停止后新消息：reply="收到。" wasStopped=false

── 结论 ──
[PASS] STOP-LIVE-01 runWorker 以 code=aborted 在 abort 后 6ms 结束
[PASS] STOP-LIVE-02 abort 后 runtime.progress 为 undefined（running 已清理）
[PASS] STOP-LIVE-03 中止后再等 8 秒工作区文件数没有增长（模型已停住）
[PASS] STOP-LIVE-04 停止后同一会话正常回复 "收到。"，wasStopped=false
```

结论：真实 harness 上 `abort()` 本身生效（3ms 返回、runWorker 6ms 内以 `aborted` 结束、之后不再写文件），且停止后同一会话发新消息正常回复。此前「`/stop` 貌似没有作用」的根因在编排层：planner 审计的格式重试把 `code='aborted'` 当成格式错误又重试了一轮（`src/flows/worker-report.ts` 的 `auditRound` 已改为直接上抛）。

关于插话：按用户 2026-12-16 纠正，**不存在「撤回 + 合并重发」**。同一工人会话仍在思考时用户插话 = 先执行与 `/stop` 相同的中止，再把新消息当普通消息直接发送；已 stop（`wasStopped`）则直接正常发送。不回退会话/文件、不撤回消息、不改写已有 `raw_turns`。三个 harness 的 `abort()` 契约统一为「中止后 `send()` 立即以 `HarnessError('aborted')` 结束」：Copilot 已由真实探针实测，Codex 用 `activeAborted` 标记归一 SIGTERM/事件流收尾，ZCode 由 `abort()` 直接 reject `activeTurn`。测试由 `ABORT-01` / `ORC-STEER-01..03、06` / `CODEX-ABORT` / `ZCODE-ABORT` 钉住。

## 真实飞书实测（`tests/live/recall-probe.ts`）

运行（在仓库根执行，使用 `data/config.json` 的真实应用凭据）：

```powershell
node node_modules/tsx/dist/cli.mjs .worktrees/<pid>/<tid>/tests/live/recall-probe.ts
```

真实输出（2026-12-08，项目 `PersonalAssistant`，测试群 `oc_f831fc6197d27b868554c46e515cc49b`）：

```text
项目=PersonalAssistant 已发送 messageId=om_x100b7e47e7c21ca0ce7b7a5fb3859f1
撤回前 deleted=false
[PASS] RECALL-LIVE-01 recallMessage => {"ok":true}
[PASS] RECALL-LIVE-02 回拉 deleted=true
[PASS] RECALL-LIVE-03 重复撤回仍按成功处理 => {"ok":true}
```

结论：

- RECALL-LIVE-01：机器人可以撤回自己发出的消息（`DELETE /im/v1/messages/:message_id` 返回 `code=0`）。
- RECALL-LIVE-02：撤回后回拉该 `message_id`，飞书返回 `deleted=true`，确认消息真实消失。
- RECALL-LIVE-03：重复撤回报「已删除」按成功处理，重复点击不会把结果报成失败。

## 真实模型实测：已完成的轮次也能回退（`tests/live/undo-completed-round-probe.ts`）

模拟用户场景：第 1 棒让模型记住暗号并写文件（真实完成）；第 2 棒问暗号（证明上下文带着）；
然后按 `/undo` 的同一套 rewind + 快照还原退到第 1 棒开始前，再问暗号。

运行（在仓库根执行）：

```powershell
node node_modules/tsx/dist/cli.mjs .worktrees/<pid>/<tid>/tests/live/undo-completed-round-probe.ts
```

真实输出（2026-12-08，`deepseek-flash`）：

```text
第 1 棒（86551ms，工具 2 次）：reply="已完成。" file="undo"
[PASS] UNDO-LIVE-01 回退前第 2 棒回答="蓝鲸七号"
[PASS] UNDO-LIVE-02 outcome=success eventsRemoved=29 points=2 → 0
[PASS] UNDO-LIVE-03 快照还原=restored，undo-proof.txt 已清=true，git status=干净
[PASS] UNDO-LIVE-04 回退后第 3 棒回答="不知道"

[PASS] UNDO-LIVE 汇总：4/4 通过
```

结论：**已完成的轮次可以回退**。会话事件被真实移除（29 条、回退点 2 → 0），工作区文件按快照还原，
模型对回退前的提问不再有上下文记忆（回答「不知道」）。

## 边界（已知限制）

- 飞书只允许机器人撤回**自己发的**消息；撤回时限由企业管理员设置（常见 24 小时），超时返回 `230009`，只在结果里报「N 条未撤回」，不推翻回退。
- 用户自己发的那条提问不会消失（飞书不允许机器人撤用户消息）；回退后的结果会提示用户重新发送。
- 回退覆盖会话上下文、工作区文件与本轮飞书消息；任务级 `progress.json` / 章程里已经写入的条目不会自动回滚。
- 断网期间积压在 `outbox.jsonl` 的消息不做撤销 —— 断网时本来就发不出飞书消息（非目标）。
- 已批准合并进基线的改动撤不回来；结单后任务与话题绑定仍保留（可继续对话），`/undo` 只针对当前这一轮，不撤回已并入基线的提交；彻底结束用 `/delete`。
