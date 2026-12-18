# 结单保留工作区 / 删除任务（测试记录）

改动：批准合并（结单）后不再删除 worktree、任务目录与话题绑定，任务仍可继续对话和再次合并；「驳回」改为「删除」，只有点击面板「删除」或发送 `/delete`（旧 `/reject` `/驳回` 兼容）才清理 worktree、任务目录并让任务彻底无法继续。

执行命令：

```bash
npx vitest run tests/flows/merge-decision.test.ts tests/flows/settle.test.ts tests/flows/reject-command.test.ts tests/flows/control-plane.test.ts tests/flows/worktree-notice.test.ts tests/panel/tasks.test.ts
```

| 编号 | 覆盖 | 断言 | 状态 |
| --- | --- | --- | --- |
| `RET-01` | 批准合并（`MD-01` / `MD-01b` / `MD-01c` / `MD-01d`） | 只 `commitMerge` + `maintenance.onClose`；不调用 `removeWorktree` / `releaseSessions` / `closeTask` / `removeTaskBinding` / `removeTaskDir` / `removeTaskAttachments`；播报说明保留工作区、可继续对话并提示 `/delete` | 已验证 |
| `RET-02` | 重复点击与 up-to-date（`MD-07` / `MD-08`） | 已合并 / 已在基线均保留 worktree 与任务；同 sourceId 重放不碰 git、不重复播报 | 已验证 |
| `RET-03` | 删除终态（`MD-04` / `MD-10`） | `delete` 走 abortMerge → releaseSessions → removeWorktree → closeTask → 播报 → removeTaskBinding → 删任务目录；删除初始化任务仍撤销 `project-position`；旧 `reject` 兼容 | 已验证 |
| `RET-04` | 结算与面板（`SETTLE-04` / `SETTLE-05` / `tasks.test.ts`） | `settleTask` 支持 `delete` 并返回 `deleted`；面板按钮为「提交 / 重开 / 删除」，确认文案说明不可撤销且无法继续对话，API 接受 `delete`（兼容 `reject`） | 已验证 |
| `RET-05` | 指令入口（`ORC-CMD-11` / `ORC-CMD-12`） | `/delete`、`/删除` 与旧 `/reject`、`/驳回` 归一为 `delete`；任务级作用域、发起人校验、中止在跑轮次；已删除任务只回一句 | 已验证 |
| `RET-06` | 开场提示（`WTN-03`） | 建单/重开提示写 `/delete` 与「结单后临时工作区与 worktree 会保留」 | 已验证 |
| `RET-07` | 面板预览（`dev-preview`） | 预览数据源补假 active 任务与 `settleTask`，打开 `http://127.0.0.1:4401/` 可看到「删除」按钮（旧「驳回」不再出现） | 已验证 |

## 面板预览

- `PORT=4401 npx tsx src/panel/dev-preview.ts` 起在 `http://127.0.0.1:4401/`；页面「Active 任务」卡片可见「提交 / 重开 / 删除」三个按钮（playwright 读取页面快照确认，状态：已验证）。

## 未验证

- 真实飞书话题内「结单 → 继续对话 → 再次合并 → 删除」完整真机链路：**未验证**，需按 [e2e-real.md](e2e-real.md) 实机走一遍。
