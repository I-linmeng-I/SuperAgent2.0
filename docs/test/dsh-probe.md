# DSH 真机探针（2026-12-29）

## 正式适配器

`npx tsx tests/live/dsh-probe.ts`：已验证工厂创建、两轮直连、回退点、只退历史、重启续接和文件保留。使用本机 TeamRouter 配置，显式运行产生三次真实模型请求。

```text
tokens 2081
tokens 2326
PASS: rewind, resume, file unchanged
```

## 插件补测

当前 SDK 的 `queryCommand` 只转发 compact、permission、plan、goal 四类内置命令。实测 `run('/rewind')` 和 `run('/redo 999999')` 均没有命令事件，进入模型请求。禁止用发消息探测插件。

[dsh-rewind-plugin](https://github.com/SiriLee/dsh-rewind) 0.30.1 通过 `connection.fetch` 注册路由，追加带 `surfaceOp: replace` 的标记；未验证该路由实际回退。[dsh-redo](https://github.com/Imzl-zl/dsh-redo) 0.11.0 注册 `redo`，追加系统事件覆盖目标起的可见历史，不是物理删除。两者分别加载。建议在宿主内检查 `ctx.commands.list(agent)`，不要只查包是否安装。

`node "$env:TEMP\sa-dsh-1229\history.mjs"`：临时宿主插件调用 `ctx.commands.execute(agent, '/redo 23', [], signal)`，23 是第二条 `user/message` 的 `seq`，不是轮数。两轮随机口令经 TeamRouter 实发。`context` 为请求中两枚口令是否存在；`resume` 为重启后编号是否相同及回复中两枚口令是否存在。仅验证会话回退，未验证文件还原。

```text
context [ true, false ]
context [ true, true ]
["commands",["redo"]]
["undo","{\"commandId\":\"cmd-45a0f802-1\",\"result\":{\"kind\":\"success\",\"text\":\"redo: retracted from 23\",\"sourceEventSeq\":34}}"]
context [ true, false ]
resume true [ true, false ]
```

`node "$env:TEMP\sa-dsh-1229\check.mjs"`：禁用 `tool-fs` 后通过 `ctx.tools.execute` 直接分派 `write`，返回 `ToolNotFoundError`，代码 `UNKNOWN_TOOL`。同进程调用 `ctx.mcpManager.register` 后注销，工具注册表变化如下（未验证活跃轮次中途撤销已发出的调用）：

```text
["ready",false,[]]
["on",["mcp__tempcheck__probe_code"],["tempcheck"]]
["off",[]]
```

官方端点直连阻塞：环境变量和项目配置中未发现官方凭证。临时脚本与插件不属于正式适配器。

## 直连补测

`node "$env:TEMP\sa-dsh-1229\direct.mjs"`，通过 `apiKeyEnv` 使用 TeamRouter 原有凭证和地址，不经过本地转发器。两个角色分别在空目录执行同一任务：调用 `probe_code` 并原样回复随机口令，另用 `write` 写入 `proof.txt`。工人挂载本地 stdio MCP，包工头不挂载且禁用 `tool-fs` 和 `tool-pwsh`。`wrote` 检查文件内容，`delta` 为服务端新增调用数，`matched` 检查回复是否含服务端记录的口令。

```text
worker completed { wrote: true, delta: 1, matched: true }
manager completed { wrote: false, delta: 0, matched: false }
session/cancel unknown DeepSeek Harness SDK runtime method: session/cancel
session/rewind unknown DeepSeek Harness SDK runtime method: session/rewind
session/truncate unknown DeepSeek Harness SDK runtime method: session/truncate
session/fork unknown DeepSeek Harness SDK runtime method: session/fork
```

已验证正常调用差异。四个方法均由当前 SDK 运行时拒绝，宿主插件的独立验证见上文。

## 首轮转发探针

版本：`@deepseek-ai/dsh-sdk-client@0.4.0-rc.1`，Windows，Node 24.13.0。

| 编号 | 验证目标 | 结果 |
| --- | --- | --- |
| 1 | 本地依赖启动，不指定全局可执行文件 | 已验证，`START OK`。本机低于运行时声明的 `^24.22.3 \|\| >=26.13.1`，不代表官方兼容。 |
| 2 | 使用已有密钥免登录完成真实请求 | 已验证 TeamRouter `deepseek-flash`，本地转发器注入真实凭证；官方端点未验证。 |
| 3 | 系统消息注入 | 已验证 `system-prompt.config.personaSuffix` 标记只出现在 system 消息。 |
| 4 | 包工头与工人工具隔离 | 已验证禁用 `tool-pwsh`、`tool-fs` 后声明从 30 降至 24。执行结果见直连补测。 |
| 5 | 跨进程续接、上下文与缓存 | 已验证。关闭后同目录、同编号 `resumeSession`，取回首轮口令，第二轮命中 7040/7127（98.78%）。 |
| 6 | 中止、回退与用量 | 部分完成。工人请求到达本地转发器、未发往上游时关闭运行时，重启续接成功。SDK 事件可读用量。按轮回退见插件补测。 |

临时探针：`node "$env:TEMP\sa-dsh-1229\probe.mjs"`（仓库根目录运行，脚本不入库）。每次只运行一个会话。工具名只打印筛选结果，数量为全部声明数。终端输出节选：

```text
wire deepseek-flash [ 'system' ] 24 [ 'schedule_edit', 'todo_write' ]
HTTP 200
result completed OK [
wire deepseek-flash [ 'system' ] 24 [ 'schedule_edit', 'todo_write' ]
HTTP 200
result completed MEADOW-7391 [
	'"outputTokens":36',
	'"cacheReadTokens":7040',
	'"inputTokens":87',
	'"outputTokens":36',
	'"cacheReadTokens":7040'
]
tokens [
	'"completion_tokens":36',
	'"prompt_tokens":7127',
	'"cached_tokens":7040'
]
wire deepseek-flash [ 'system' ] 30 [ 'edit', 'pwsh', 'schedule_edit', 'todo_write', 'write' ]
interrupted rejected
wire deepseek-flash [ 'system' ] 30 [ 'edit', 'pwsh', 'schedule_edit', 'todo_write', 'write' ]
HTTP 200
restored true RESTORED
```