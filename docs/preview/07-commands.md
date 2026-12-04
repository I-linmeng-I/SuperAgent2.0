# 07 · 斜杠指令回执

> **何时出现**：用户每发一条 `/xxx`。全部短路处理，不进 router / planner / harness。
> **谁产出**：`src/flows/inbound.ts` 的 `handleCommand`；文案常量与 `/help` 在 `src/flows/commands.ts`。
> **形态**：`sendText` = markdown 短消息（`**加粗**`、`- 列表` 会渲染）；
> `askUser` = `@你` + 文本，**默认 `format: 'text'`（加粗/列表不渲染，符号原样显示）**。
> **没有一条是指令卡** —— 所有回执都是普通消息。

---

## `/help`（完整原文）

```text
可用指令：
/stop — 中止并回退到本轮开始前（task）
/force-settle — 中止当前轮次，自动修复基线冲突并重跑门禁后发送合并卡片（task）
/reset [plain|hard|all] [purge] — 重开任务（换新会话；all 清已确认事实，purge 再清偏离模式）（task）
/reinit — 重置初始化状态，下一条消息重新进入初始化（task）
/status — 章程 + 运行时（在跑/空闲）+ 最近一轮 + 最近交接是否已播报（task）
/help — 指令清单（any）
/perms — 飞书权限预检（project）
/outbox — 出站队列积压（project）
/verbose on|off — 临时覆盖播报详细度（on 完整 / off 精简），不写配置（task）
/default [这一轮要做的事] — 本任务改用默认单角色工作流（跳过项目自定义工作流）；后面的文字作为这一轮输入。话题内改当前任务，话题外新建任务（any）

作用域：project = 项目级（话题内外都能用）· task = 任务内（在任务话题里发）· any = 任意
```

带 `note` 的指令会多一行缩进告警（`⚠ …`）。

## `/status`

```text
[planner] 阶段 active · 当前 worker · 计数器 restart 0 / reject 0 / gate 0
运行：工人进行中（2m14s，工具调用 37 次）
最近一轮：#12 worker(worker) · 2026-12-01T14:22:31.000Z
最近交接：#11 PASS / handoff — 已播报
下一步：等用户回答 Ping 选 A 还是 B
```

变体：

```text
[planner] 该任务还没有章程。
```

```text
运行：审计进行中（41s，工具调用 6 次）
运行：空闲（没有在跑的会话）
最近交接：#11 PASS / handoff — **未播报**（交接已落库但没发出去，链路断了）
```

## `/perms`

```text
[权限正常] 飞书应用必检权限已全部开通。

必检权限（10/10 已开通）：
- [x] `im:message:readonly` 获取单聊、群组消息
…

可选权限（1/2 已开通）：
- [x] `drive:file:readonly` 查看云空间中文件元数据
- [ ] `drive:file:download` 下载云空间文件  ← 缺失
```

```text
[权限不足] 飞书应用缺少 **2** 项必检权限，这条消息**未处理、未建任务**。

必检权限（8/10 已开通）：
- [x] `im:message:readonly` 获取单聊、群组消息
- [ ] `im:message.p2p_msg:readonly` 读取用户发给机器人的单聊消息  ← 缺失
…

请到 飞书开放平台 → 应用 → 权限管理 把上面的缺失项**一次全部开通**（改完再回来，不必逐项刷新），然后点卡片上的「重试」。
```

```text
[权限不足] 飞书权限查询失败：<原因>

为避免在无法确认权限时开工，这条消息**未处理、未建任务**。
请检查应用凭据与网络后点卡片上的「重试」。
```

```text
权限预检未接入（通信层未提供只读状态端口）。
```

## `/outbox`

```text
通道 connected · 待补发 0 条 · 连续重连 0 次
```

```text
通道 reconnecting · 待补发 3 条 · 连续重连 2 次 · 最近错误 socket hang up
出站队列查询未接入（通信层未提供只读状态端口）。
```

## `/verbose on|off`

```text
已切到完整播报（每棒附门禁摘要与章程变更）。
已切到精简播报（每棒只发工人行 + 判定词；仍每棒都发）。
用法：/verbose on|off（on = 每棒完整播报；off = 每棒只发工人行 + 判定词）
播报控制项未接入（缺少任务级覆盖的写入口）。
```

## `/reset`

```text
已重开（plain）。新会话已建立。
```

## `/reinit`

```text
已重置初始化状态。下一条消息会重新进入初始化（项目定位 → 工作流）。
当前项目尚未初始化，无需重置。
```

## `/default`

```text
已切到默认单角色工作流（worker，可多轮继续也可直接结单）。本轮用你这句输入开始。
已切到默认单角色工作流（worker）。下一条消息按默认流程处理。
用法：/default <这一轮要做的事>。话题内发 = 当前任务改用默认工作流；话题外发 = 新建一个用默认工作流的任务。
```

## `/force-settle`

```text
强制结算失败：<原因>
```

## `/stop`

回退结论 5 种见 `06-restart.md` §4。

## 出错路径

```text
未知指令 /foo。
<整份 helpText>
```

```text
/stop 只能在任务话题内使用。
```

```text
/foo 已登记但尚未实现。
<整份 helpText>
```
