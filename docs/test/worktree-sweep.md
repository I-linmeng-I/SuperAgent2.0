# 死 worktree 兜底清扫（测试记录）

被测对象：`src/flows/worktree-sweep.ts`（`createDeadWorktreeSweeper`）。
定位：结单清理失败后的**兜底**——只收残留目录与孤儿分支，不改任何业务结论。

## 机制（一句话版）

- 触发：删除任务（`/delete` 或面板「删除」经 `closeTask`）、进程启动（`maintainOnStartup`）、面板手动刷新（`GET /api/state`）。结单（批准合并）保留 `active-tasks` 条目与 worktree，不会被清扫。
- 残留目录，判据三条同时成立才删：项目已知 / `taskId` 不在 `active-tasks` / 目录 mtime 超过 12h。
- 孤儿分支（目录已被删掉、只剩 `task/<taskId>` 挂在仓库里）同口径：枚举 `refs/heads/task/` → 排除有目录的 / 在 `active-tasks` 的 / 最后一次提交不足 12h 的 → `git branch -D`。
- 删除目录复用 `GitPort.removeWorktree`（杀占用进程 + 退避重试 + `worktree prune` + 删分支 + `rm -rf`）。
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
| `tests/flows/worktree-sweep.test.ts` | WS-07 | 目录早删了、只剩孤儿分支 → 直接删分支（证明没走目录路径） | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-08 | 目录还在的任务不重复删分支（交给 `removeWorktree` 顺带删） | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-09 | 分支最后一次提交太新 → 跳过（建单竞态窗口内） | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-10 | 仍在 `active-tasks` 里的分支不动 | 已验证 |
| `tests/flows/worktree-sweep.test.ts` | WS-11 | 分支删不掉（仍被占用）→ 记 `failed`，不抛错 | 已验证 |
| `tests/git/task-branch.test.ts` | GIT-TB-01 | 解析 `for-each-ref`（`%09` 分隔、unix 秒 → 毫秒） | 已验证 |
| `tests/git/task-branch.test.ts` | GIT-TB-02 | 空输出 / 非 `task/` 前缀 / 空 taskId / 时间非数字一律跳过 | 已验证 |
| `tests/git/task-branch.test.ts` | GIT-TB-03 | `for-each-ref` 失败 code≠0 → 抛 `HarnessError` | 已验证 |
| `tests/git/task-branch.test.ts` | GIT-TB-04 | `deleteTaskBranch` 用 `branch -D`，成功返回 `true` | 已验证 |
| `tests/git/task-branch.test.ts` | GIT-TB-05 | 分支被别的 worktree 占用 → 返回 `false`，不抛 | 已验证 |
| `tests/git/task-branch.test.ts` | GIT-TB-06 | git 进程起不来（ENOENT）→ 返回 `false`，不抛 | 已验证 |

运行：`npx vitest run tests/flows/worktree-sweep.test.ts tests/git/task-branch.test.ts`

结果（2026-12-14）：17 tests passed。

## 未覆盖

- 面板 `GET /api/state` → `sweepDeadWorktrees` 的接线没有单测（`server.ts` 无 HTTP 测试骨架，本次未新增）。
- 真实 Windows 占用进程释放（`reapProcessesUnder` 按命令行匹配）的现场验证：**未验证**，沿用既有的 `removeWorktree` 实现。
- 12h 年龄门槛在真实任务节奏下的表现：**未验证**（只有单测里的假时钟）。
- 孤儿分支清扫的真机效果（仓库里现存的一长串 `task/*` 是否被真实清掉）：**未验证**，需要重启进程触发一轮 `maintainOnStartup` 或等一次删除任务后再看 `git branch`。
