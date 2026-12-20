# 合并保留工作区 / 删除任务（测试记录）

改动：批准合并后不再删除 worktree、任务目录与话题绑定，任务仍可继续对话和再次合并；「驳回」改为「删除」，只有点击面板「删除」或发送 `/delete`（旧 `/reject` `/驳回` 兼容）才清理 worktree、任务目录并让任务彻底无法继续。合并指令为 `/submit`（旧 `/force-settle` 兼容）；面板按钮为「合并 / 重开 / 删除」，只要未点删除，合并多少次任务都留在 Active 任务列表里。

执行命令：

```bash
npx vitest run tests/flows/merge-decision.test.ts tests/flows/settle.test.ts tests/flows/reject-command.test.ts tests/flows/force-settle-command.test.ts tests/flows/merge-card-body.test.ts tests/flows/control-plane.test.ts tests/flows/worktree-notice.test.ts tests/panel/tasks.test.ts
```

| 编号 | 覆盖 | 断言 | 状态 |
| --- | --- | --- | --- |
| `RET-01` | 批准合并（`MD-01` / `MD-01b` / `MD-01c` / `MD-01d`） | 只 `commitMerge` + `maintenance.onClose`；不调用 `removeWorktree` / `releaseSessions` / `closeTask` / `removeTaskBinding` / `removeTaskDir` / `removeTaskAttachments`；播报使用「已合并修改，改动已合并进原始仓库…临时工作区保留，任务仍可继续对话…」（`MD-01`/`MD-07`/`MD-12`） | 已验证 |
| `RET-02` | 重复点击与 up-to-date（`MD-07` / `MD-08`） | 已合并 / 已在基线均保留 worktree 与任务；播报「该任务的改动已并进原始仓库了，无需再次合并…临时工作区已保留，任务仍可继续对话…」；同 sourceId 重放不碰 git、不重复播报 | 已验证 |
| `RET-03` | 删除终态（`MD-04` / `MD-10`） | `delete` 走 abortMerge → releaseSessions → removeWorktree → closeTask → 播报 → removeTaskBinding → 删任务目录；删除初始化任务仍撤销 `project-position`；旧 `reject` 兼容 | 已验证 |
| `RET-04` | 结算与面板（`SETTLE-04` / `SETTLE-05` / `tasks.test.ts`） | `settleTask` 支持 `delete` 并返回 `deleted`；面板按钮为「合并 / 合并中… / 重开 / 删除」，确认文案与结果文案按用户审核稿，API 接受 `delete`（兼容 `reject`） | 已验证 |
| `RET-05` | 指令入口（`ORC-CMD-11` / `ORC-CMD-12` / `ORC-CMD-13`） | `/submit`（旧 `/force-settle` 兼容）是任务级合并指令，`/delete`、`/删除` 与旧 `/reject`、`/驳回` 归一为 `delete`；任务级作用域、发起人校验、中止在跑轮次；已删除任务只回一句 | 已验证 |
| `RET-06` | 开场提示（`WTN-03` / `WTN-09`） | 建单/重开提示写「合并(`/submit`)」与「删除(`/delete`)」，合并后临时工作区保留、任务可继续对话；面板按钮写「合并 / 重开 / 删除」 | 已验证 |
| `RET-07` | 面板预览（`dev-preview`） | 预览数据源补假 active 任务与 `settleTask`，打开 `http://127.0.0.1:4401/` 可看到「合并 / 重开 / 删除」按钮（playwright 读取页面快照确认，状态：已验证） | 已验证 |
| `RET-08` | 合并卡片与冲突文案（`CARD-BODY-01..07` / `MD-02`） | 卡片标题「任务 `<id>` 待合并修改」；正文首句说明批准不删工作区、可继续对话；冲突块与冲突播报按审核稿；摘要说明批准后可继续聊天、彻底结束用 `/delete` | 已验证 |
| `RET-09` | 任务列表保留 | 合并后不调用 `closeTask` / `removeTaskBinding`，`active-tasks` 仍保留该任务；`REG-08` 验证合并后仍在 active 列表、只有 `delete` 后才移除 | 已验证 |
| `RET-10` | 审核稿收尾文案 | 删除回执写「正在删除任务并清理临时工作区」；熔断卡放弃提示、启动服务已删除提示、合并冲突重试提示按用户最终稿；指令页顶部补充合并/删除说明；角色提示词同步新语义 | 已验证 |

## 面板预览

- `PORT=4401 node ../../../node_modules/tsx/dist/cli.mjs src/panel/dev-preview.ts` 起在 `http://127.0.0.1:4401/`；页面「Active 任务」卡片可见「合并 / 重开 / 删除」三个按钮（playwright 读取页面快照确认，状态：已验证）。

## 未验证

- 真实飞书话题内「合并 → 继续对话 → 再次合并 → 删除」完整真机链路：**未验证**，需按 [e2e-real.md](e2e-real.md) 实机走一遍。
