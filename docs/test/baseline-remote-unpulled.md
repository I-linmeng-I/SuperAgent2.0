# 基线远端未拉取提交（测试记录）

被测对象：`src/git/index.ts`（`mergeBaseIntoWorktree` / `countRemoteUnpulled`）、`src/flows/settle.ts`、`src/flows/inbound.ts`（`settlePassedTask`）。

定案（2026-12-21）：不替用户自动拉取或解决基线远端提交。任务 worktree 只对齐**本地** `baseBranch`；远端 `origin/<base>` 有本地还没有的提交时，只检测并在合并卡 / 直连回执里明确提示用户自行处理。

## 机制

- 对齐目标恒为本地 `baseBranch`：最终 `probeMerge` / `commitMerge` 合进的就是它；本地与远端分叉时不再只合 `origin/<base>`（旧实现在分叉 + 本地 main 在任务创建后前进时会永久冲突）。
- 远端检测：`origin` 存在时 `fetch origin <base>` 后取 `git rev-list --count <base>..origin/<base>`；>0 时通过 `MergeBaseResult.remoteUnpulled` 或 `GitPort.remoteUnpulledCount` 暴露。
- 提示：合并卡 `warnings` 顶部 `⚠️`；面板 / `/submit` 直连合并成功时追加到回执 `message`。不自动 pull、不自动合并远端提交。

## 单测清单

| 文件 | 条目 | 覆盖 | 状态 |
| --- | --- | --- | --- |
| `tests/git/merge-base-into-worktree.test.ts` | GIT-REMOTE-01 | 远端有未拉取提交时不自动合入 worktree，只返回 `remoteUnpulled: 1`；本地合并仍干净成功，原仓库仍无远端文件 | 已验证 |
| `tests/git/merge-base-into-worktree.test.ts` | GIT-REMOTE-02 | 本地落后远端且远端改同一文件：只对齐本地基线（`up-to-date` + `remoteUnpulled`），合并进本地 main 干净，远端冲突留给用户拉取时处理 | 已验证 |
| `tests/git/merge-base-into-worktree.test.ts` | GIT-REMOTE-03 | 分叉 + 本地 main 在任务创建后前进：冲突回到对齐阶段（带 `remoteUnpulled`），修复后 `probeMerge` 干净、`commitMerge` 成功，不再永久卡死 | 已验证 |
| `tests/flows/settle.test.ts` | SETTLE-11a | 合并卡提醒区第一位带「基线分支 `main` 有 N 个远端未拉取提交…请自行在原始仓库拉取」 | 已验证 |
| `tests/flows/settle.test.ts` | SETTLE-11b | 面板直达合并成功回执追加同一提示 | 已验证 |
| `tests/flows/task-closure.test.ts` | CLOSE-12 | 普通 PASS 发合并卡路径也带远端未拉取提示 | 已验证 |

## 验证记录

- 定向：`vitest.cmd run tests/git/merge-base-into-worktree.test.ts tests/flows/settle.test.ts tests/flows/task-closure.test.ts` → 3 文件 63 条通过。
- 相关：`vitest.cmd run tests/flows/merge-decision.test.ts tests/flows/force-settle-command.test.ts tests/flows/orchestration-e2e-regression.test.ts tests/flows/reject-command.test.ts tests/git` → 14 文件 168 条通过。
- 全量离线：`vitest.cmd run --exclude "tests/live/**"` → 175 文件，1753 通过、1 跳过。
- 类型检查：`tsc.cmd --noEmit` → 退出码 0。

## 未覆盖

- 真实远端仓库（GitHub / 本地 bare）上的手动全链路：**未验证**。
- 远端提交与本地提交互相冲突、用户之后 `git pull` 的现场：不在本工具处理范围（按定案由用户自行处理）。
