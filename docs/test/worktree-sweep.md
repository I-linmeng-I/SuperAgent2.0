# 死 worktree 兜底清扫（测试记录）

被测对象：`src/flows/worktree-sweep.ts`（`createDeadWorktreeSweeper`）。
定位：结单清理失败后的**兜底**——只收残留目录，不改任何业务结论。

## 机制（一句话版）

- 触发：任务结单（批准/驳回都经 `closeTask`）、进程启动（`maintainOnStartup`）、面板手动刷新（`GET /api/state`）。
- 判据三条同时成立才删：项目已知 / `taskId` 不在 `active-tasks` / 目录 mtime 超过 12h。
- 删除复用 `GitPort.removeWorktree`（杀占用进程 + 退避重试 + `worktree prune` + `rm -rf`）。
- 单飞：同一时刻只跑一轮，后来的触发直接丢弃；删不掉下次再试。

## 单测（真实临时目录，不 mock fs）

| 文件 | 条目 | 覆盖 | 状态 |
| --- | --- | --- | --- |
| `tests/flows/worktree-sweep.test.ts` | WS-01 | 无 active 记录 + 超龄 → 删除；空的项目目录一并删掉 | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-02 | 仍在 `active-tasks` 里 → 不动（哪怕目录很旧） | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-03 | 目录太新（建单竞态窗口内）→ 跳过 | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-04 | 单条删除抛错 → 记 `failed` 并继续处理下一条 | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-05 | 未知项目目录一律跳过（宁漏不误删） | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-06 | 单飞：已有一轮在跑时第二次 `sweep` 返回空、不重复删除 | 已验证 |

运行：`npx vitest run tests/flows/worktree-sweep.test.ts`

结果（2026-12-08）：6 tests passed。

## 未覆盖

- 面板 `GET /api/state` → `sweepDeadWorktrees` 的接线没有单测（`server.ts` 无 HTTP 测试骨架，本次未新增）。
- 真实 Windows 占用进程释放（`reapProcessesUnder` 按命令行匹配）的现场验证：**未验证**，沿用既有的 `removeWorktree` 实现。
- 12h 年龄门槛在真实任务节奏下的表现：**未验证**（只有单测里的假时钟）。
