# Codex 接入实测（第 0 步：边界确认）

状态：部分完成（CLI 边界已实测；适配器未写）。
探针：`tests/live/codex-probe.ts`。该脚本已通过 `npx tsc --noEmit`，但**整体运行未执行**（环境权限审查拦截了 `npx tsx`）；下表的每个结果均由等价的手工单例命令取得，参数与脚本一致。
记录时间：2026-12-08。

注意：`@openai/codex-sdk` 未能安装（`npm install` 被环境权限审查阻断），本次全部经商店版 CLI 实测。SDK 只是同一 CLI 的封装，事件与参数语义一致。

## 1. 环境

| 项 | 值 |
| --- | --- |
| OS | Windows 11 |
| CLI | `codex-cli 0.174.0-alpha.17`（商店版，不在 `PATH`） |
| CLI 路径 | `C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\codex.exe` |
| Node | v24.13.0 |
| 鉴权 | 复用 `~/.codex/auth.json`（ChatGPT 登录）；未使用 API key |

`C:\Program Files\WindowsApps` 不可枚举（`EPERM`），CLI 路径必须显式给出。

## 2. 用例与实测结果

| 用例 | 内容 | 结果 |
| --- | --- | --- |
| CX-01 | 冷启动耗时与 `--json` 事件流 | 已验证 |
| CX-02 | `--ignore-user-config` 的副作用（反向用例） | 已验证 |
| CX-03 | `exec resume` 上下文保真 | 已验证 |
| CX-04 | read-only 是否硬边界 | 已验证 |
| CX-05 | workspace-write 能否落盘 | 已验证 |
| CX-06 | `--output-schema` 原生结构化输出 | 已验证 |
| CX-07 | MCP 清单枚举 | 部分完成（仅确认 CLI 有该子命令） |
| CX-08 | 保留沙箱时能否去掉 MCP | 已验证（不能） |

### CX-01 冷启动与事件流

命令要点：`exec --json --skip-git-repo-check --sandbox read-only --config approval_policy="never" -C <tmp> "只回复 OK。"`

- 耗时 **36 087 ms**（含用户 home 的 MCP 启动等待与 14–30k 上下文注入）。
- 事件序列：`thread.started`（带 `thread_id`）→ `turn.started` → `item.started`/`item.completed` → `turn.completed`。
- `turn.completed.usage` 字段齐全：`input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens`、`reasoning_output_tokens`。
- 命令类事件 `item.type = "command_execution"`，字段：`command`、`aggregated_output`、`exit_code`、`status`（`in_progress` / `completed` / `failed`）。

### CX-02 `--ignore-user-config` 会破坏 Windows 沙箱（反向用例）

| 组合 | 命令执行结果 |
| --- | --- |
| 保留用户 config | `command_execution` 正常，`exit_code=0` |
| `--ignore-user-config` | 一律 `blocked by policy`，仅读命令也拦 |

原因：用户 `config.toml` 的 `[windows] sandbox = "elevated"` 被一起丢掉，Windows 上没有可用沙箱实现。

**结论：不能把 `--ignore-user-config` 当作 home 隔离手段。** 隔离必须走独立 `CODEX_HOME` + 自带 `config.toml`，并显式提供凭证。

### CX-03 `exec resume` 上下文保真

- 第一轮 `thread_id=01a25529-b71f-75e0-ad01-735026c405dd`，记住 `BLUE-WHALE-77`。
- 第二轮 `exec ... resume <id> "刚才的暗号是什么？"` 返回 `BLUE-WHALE-77`，`thread.started` 回显同一 `thread_id`。
- `resume` 的沙箱/目录参数必须放在 `resume` **之前**；放在 `SESSION_ID` 之后会报 `unexpected argument`。

### CX-04 read-only 是硬边界

命令要点：`--sandbox read-only` + `approval_policy="never"`，要求改写 `seed.txt`。

- `command_execution` 实际执行，`exit_code=1`。
- 输出：`Set-Content: Access to the path '...\seed.txt' is denied.`
- 文件内容保持 `READONLY_ORIGINAL` 未变。

**结论：写入被文件系统拒绝，不依赖审批拒绝。** 包工头"不可写"由 OS 保证。

### CX-05 workspace-write 可落盘

命令要点：`--sandbox workspace-write` + `approval_policy="never"`，要求改写 `seed.txt`。

- `command_execution` `exit_code=0`，回读输出 `HELLO_WRITE_OK`。
- 磁盘内容确认为 `HELLO_WRITE_OK`。

### CX-06 原生结构化输出

命令要点：`--output-schema <schema.json>`，schema 约束 `{answer: number}`。

- 最终消息为纯 JSON `{"answer":42}`，无代码围栏。
- 不需要 `json-repair.ts` 兜底（仍可保留作为失败路径）。

### CX-07 MCP 枚举

- `codex mcp list --json` 子命令存在，可替代 `listMcpServers()`。
- 实际输出结构未验证（两次调用均被环境权限审查拦下，不是 CLI 报错）。

### CX-08 无法在保留沙箱的前提下去掉 MCP

命令要点：`--config 'mcp_servers={}'` + 保留用户 config + read-only。

- `unityMCP` **仍被加载**，仍报 `MCP server unavailable ... startup still pending`。
- 输入 token 15 493，与未加该参数时同量级。

**结论：`mcp_servers={}` 覆盖不掉用户在 `config.toml` 里定义的 server。** 在 Windows 上，"保留沙箱"与"不注入 MCP"不能同时靠命令行成立——`--ignore-user-config` 能去 MCP 但会连沙箱一起丢掉（CX-02）。要同时满足，必须给 Codex 独立 `CODEX_HOME`（只写 `[windows] sandbox = "elevated"`，不写 `mcp_servers` 与 `hooks.json`）。

## 3. 本次实测暴露的成本问题

| 现象 | 数值 |
| --- | --- |
| 最小对话的输入 token | 13 440 – 31 206 |
| 其中缓存命中 | 0 – 27 520 |
| 用户 home 的 `hooks.json` 被加载 | 是（`clamping SessionEnd hook timeout to 3s`） |
| 用户 home 的 MCP（`unityMCP`）被加载 | 是（启动超时仅 WARN，不阻塞回合） |
| 单次最小对话耗时 | 36 s 起 |

`--ignore-user-config` 不会关掉 `hooks.json`；hooks 走 `--dangerously-bypass-hook-trust` 之外无法在命令行关闭。

## 4. 结论

接入 Codex 的可行参数组合：

```
codex exec --json --skip-git-repo-check
  --sandbox <read-only|workspace-write>
  --config approval_policy="never"
  -C <workdir>
```

- 会话续接用 `exec resume <thread_id>`，`thread_id` 取自 `thread.started`。
- 删除会话（`deleteSession`）：删除 `CODEX_HOME/sessions` 下对应 rollout 文件，需实测确认命名规则。
- 回退：按既定方案用 `src/git/snapshot.ts`，不依赖 Harness。

未确认项：

1. 独立 `CODEX_HOME` 下如何提供凭证（复制 `auth.json` 被环境权限拒绝；可用 `CODEX_API_KEY`）。
2. `codex mcp list --json` 的真实输出结构。
3. 自有 `config.toml` 的最小可用字段集（尤其 `[windows] sandbox` 在独立 home 下的取值）。
4. 多会话并发：`codex exec` 每次都是新进程，进程内多 thread 的可行性只在 SDK（app-server）路径下成立，本次未测。
