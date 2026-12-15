# 每棒工作区快照与中止还原（测试记录）

被测对象：`src/git/snapshot.ts` + `GitPort.snapshotWorktree / restoreRoundSnapshot / restoreSnapshotFrom`。
定位：**harness 中立、纯 git** —— 中止一轮后的文件回退不依赖 Copilot 的 `trackFileChanges`，换 ZCode / DSH 同样成立。

## 机制（一句话版）

- 生成：临时 `GIT_INDEX_FILE` ← `read-tree HEAD` → `add -A` → `write-tree` → `commit-tree`（父提交 = 当时 HEAD）；同时记录当时的未跟踪文件集合。工作区与真实 index 都不动。
- 落盘：快照写进 worktree 的 gitdir（`superagent/round-snapshot.json`），**生成即落盘**（2026-12-08 修断线：只生成不落盘时 `restoreRoundSnapshot` 永远 `no-snapshot`）。
- 还原：`git restore --source=<快照提交> --worktree -- .` 还原已跟踪路径；再删除「快照之后新出现」的未跟踪文件。被 `.gitignore` 忽略的文件不进出快照。

## 单测（真实临时仓库，不 mock git）

| 文件 | 条目 | 覆盖 | 状态 |
| --- | --- | --- | --- |
| `tests/git/snapshot.test.ts` | SNAP-01..05 | 生成不动工作区/index、非仓库目录报错、tracked 还原 + 只删快照后新增的未跟踪文件 + 忽略文件不动、落盘即消费、无快照不报错 | 已验证 |
| `tests/git/snapshot.test.ts` | SNAP-10..11 | `diffNumstatSince` 相对快照树只算本棒改动（改/删/新增/开工前未跟踪只算增量），无改动返回空 | 已验证 |
| `tests/git/snapshot.test.ts` | SNAP-12 | **断线回归**：生产端口 `snapshotWorktree` 落盘，`restoreRoundSnapshot` 能真还原并消费 | 已验证 |
| `tests/git/snapshot.test.ts` | SNAP-13 | 按**指定那一棒**还原（不是最近一次），并清掉落盘记录；快照对象来自 `flow_effects`，不依赖落盘记录 | 已验证 |
| `tests/flows/stop-rewind.test.ts` | STOP-* | `/stop`：会话回退 + 文件还原两半各自降级 | 已验证 |
| `tests/flows/settle.test.ts` | SETTLE-* | `/force-settle`：中止轮不落 `raw_turns`，按会话侧最后回退点定位 | 已验证 |
| `tests/flows/restart-branch.test.ts` | RESTART-05/06 | 偏离重开在 fork 之后还原**对应棒**快照；还原失败不拦重开但要通知到人 | 已验证 |

运行：`npx vitest run tests/git/snapshot.test.ts tests/flows/stop-rewind.test.ts tests/flows/settle.test.ts tests/flows/restart-branch.test.ts`

## 真实模型 live 探针

`npx tsx .worktrees/<pid>/<tid>/tests/live/snapshot-restore-probe.ts`（需真实 BYOK 凭据，在仓库根执行）

真实输出（2026-12-08，`deepseek-flash`）：

```
第 1 棒（真实模型，89589ms，工具 5 次）
  tracked.txt="v2\n" made.txt="a\r\nb\r\nc\r\n"
  本棒增量统计：made.txt +3 −0，tracked.txt +1 −1
  还原结果：restored，tracked.txt="v1\n"，made.txt 已删=true，ignored.log 保留=true

第 2 棒：6000ms 后 abort（中途打断真实模型）
  abort 前磁盘：tracked.txt="v1\n" aborted.txt 存在=true；本轮结束方式=抛错（预期 aborted）
  还原后：tracked.txt="v1\n"，aborted.txt 已删=true，git status=干净

[PASS] SNP-01 快照落盘=true，还原=restored，tracked.txt="v1\n"，本棒新文件已清=true，忽略文件未被碰=true，git status=干净
[PASS] SNP-03 增量只含本棒动过的文件：made.txt、tracked.txt（ignored.log 不应出现）
[PASS] SNP-02 中止前后对比：abort 前 tracked.txt="v1\n"、aborted.txt=已创建；还原后 tracked.txt="v1\n"、aborted.txt 已清=true、忽略文件未被碰=true、git status=干净
```

结论：真实模型 + 真实 abort 之后，工作区可退回到本棒开工前的状态（逐内容核对，`git status` 干净）。这一块只依赖 git，因此同样适用于后续 harness。

## 边界（未验证 / 已知限制）

- 「按某历史棒还原」需要该棒的 `flow_effects` 快照记录仍在（重启后从 `raw_turn.db` 读得到，但已消费/被裁剪的历史棒拿不到）。
- 只处理工作区文件：不改 index、不动被忽略文件、不做跨 worktree 操作。
- 还原后的会话历史由 `/undo`、`/force-settle`、`RESTART` 各自的会话侧逻辑负责，两半互不阻塞。
- `/undo` 现在还会撤回本轮飞书消息（出站台账 + `recallMessage`），但那部分不依赖快照，见 [feishu-recall.md](feishu-recall.md)。`/stop` 只停止本轮输出，不回退文件。
