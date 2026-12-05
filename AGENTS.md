# AGENTS.md

给在本仓库工作的 AI agent 的说明。随设计推进更新。

## 这是什么

SuperAgent 2.0：一套「自动化工厂 / 包工头体系」。用户以「项目 + 任务」为坐标向包工头下达意图，由包工头拆解、派活、收口，而不是直接指挥单个 agent。

**玩法：自举（2026-12-05 用户确认）。** 本仓库既是产品也是被开发对象——用 SuperAgent 开发 SuperAgent 自身。核心功能与测试用例已基本齐备，后续重心从「能不能用」转向「好不好用」：功能开发、体验优化、补齐缺失界面（例：记忆系统已完成，Web 端记忆显示页面尚不可用）。

**当前状态：通信层、执行层（Copilot 封装）、记忆层（`src/memory/` + `src/session/`）已落地并验证，审计与记忆提示词已完成实测校准。**

- `src/lark/` + `src/config/` + `src/domain/` 已实现并通过真实飞书联调（[docs/test/feishu-IO.md](docs/test/feishu-IO.md)）；含 `botAdded` 单群绑定（首次写 `project.json.larkChatId`，第二个群直接拒绝）。
- `src/harness/`（Copilot SDK 2.0.1 封装、失败分类、Rewind 封装）与 `src/agents/{capability,role-block}.ts` 已实现并通过单测（`tests/harness/` 11 个文件 / 134 用例（133 通过 + 1 跳过））；`harness/router.ts` 已建，`sessionKey → sessionId` / 双 client / rewind 透传由 `tests/flows/router.test.ts` 覆盖。
- `src/memory/`（L1/L2 SQLite 常驻记忆、Verdict 翻译、硬校验、渲染与维护管道）与 `src/session/transcript.ts`（`raw_turn.db`）已实现并通过单测与高对抗测试（`tests/memory/` 13 文件 / 108 用例，[docs/test/memory.md](docs/test/memory.md)）；已含项目定位固定键 `project-position`、`workflow` 整桶对账重建、schema v4（`bootstrap` 触发源）；生产流程接线已随 `flows/` 落地。
- `planner.md` 与 `memory.md` 提示词历史上通过真实 LLM 评测 36/36 PASS（[docs/test/audit-handoff.md](docs/test/audit-handoff.md)）；2026-12-03 修订 planner 对用户已结束当前阶段、下一步由既定流程确定时的判定，`AUD-WAIT-01..04` 三轮共 12/12 PASS。planner 全套 35 项 × 3 次为 33/35，`AUD-RESTART-01a` 为已知边界波动、单独复测 3/3 PASS；`AUD-LIVE-07` 单独复测 2/3 PASS，完整回归未全绿。Memory 本次未重跑，详见测试文档及 [真实评测结果](tests/live/logs/planner-wait-scenarios-2026-12-03.json)。
- 智能体业务壳（`router/planner/worker/memory-agent`）、四份角色提示词、编排（`src/flows/` 全套）、`src/git/`、`config/resolve.ts`、进程入口 `src/index.ts` 已落地并通过离线测试（`npx tsc --noEmit` → `EXIT=0`，`npx vitest run --exclude "tests/live/**"` → 109 文件 / 1150 用例（1133 通过 + 3 跳过 + 14 失败；这 14 例是**本机环境**问题、与代码无关：`tests/git/repo-inspect.test.ts` 7 例、`tests/panel/projects.test.ts` 6 例（`/var/folders` 临时目录被判为「在另一个 git 仓库内」）、`tests/lark/config.test.ts` 1 例（读真实 `data/config.json`），`git stash` 后基线同样失败）；`tests/live/lark-real.test.ts` 需真实飞书，离线环境必失败，默认排除）；含 §9.2 慢轮看门狗与自动续跑（`tests/flows/nudge.test.ts`，三触发维度）与 `/stop` 工人会话回退（`tests/flows/stop-rewind.test.ts`；**2026-12-03 起先回执再中止**：`stop-ack:<messageId>` 在 abort / 排队 / 回退之前发出，abort 15 s 超时后不再等 —— 否则任一 RPC 僵死时用户只看到「发了指令毫无反应」）、**强制结算只回退「被中止的那一轮」（2026-12-02）**：中止轮不落 `raw_turns`，按 `lastWorkerTurn` 回退会退到上一棒已完成轮的起点、把那棒产出一起删掉（实机把 `AGENTS.md` / `package.json` / `public/` / `server/` 全删了，门禁随即因文件消失而失败，`/force-settle` 表现为「不生效」）；目标改取会话侧 `listRewindPoints()` 的最后一点，与已完成轮记录的点相同（空闲）或无法确认新旧时**一步都不退**（`interruptedWorkerRoundRewindPoint`，`src/flows/inbound.ts`），`/stop` 同源修正（`tests/flows/settle.test.ts`、`tests/flows/stop-rewind.test.ts`）、任务阶段状态机断言（`tests/flows/task-state.test.ts`）、`calibration` 自动 prune（`tests/flows/prune-trigger.test.ts`）、**门禁由工人 `gates.json` 提出 → 代码机械校验 → `checklist.md`**（`tests/flows/gates-file.test.ts`）、**产物回传通道**（工人写 `artifacts.json` → 代码校验 → **每棒结束就发飞书**，发完清空清单；`src/flows/artifacts-file.ts` + `Notifier.sendArtifact`，见 `tests/flows/artifacts-file.test.ts`、`tests/flows/artifacts-delivery.test.ts`）、**逐文件简介通道**（工人写 `changes.json` 声明「每个文件改了什么」→ 代码校验（worktree 相对路径、≤160 字、≤20 条）→ **两张卡同源**：合并卡经 `MergeCardParams` 进 `renderMergeCardBody`（**不进 `MergeCardInput`** —— `lark/` 层不得认识业务概念），播报卡经 `fileSummaries` 进 `renderHandoffCard` 并**优先于**从工人正文正则抽的简介，`src/domain/changes.ts` + `src/flows/changes-file.ts`；**任务进度通道**（工人写 `status.json` 的 `done` = 本棒新做完、`todos` / `risks` = 当前剩余快照 → 代码把 `done` **跨轮累积**进**任务级** `progress.json`（在 worktree 之外，不进「本轮修改」）→ 超 20 条时用**裸 HTTP** 打项目默认角色 `models.router` 的 `/chat/completions` 压成 ≤5 条（提示词自写两句、不传 reasoning、格式错只重试一次，失败降级截断保留最近 5 条且**永不抛错**）→ 播报卡统一渲染 `## 任务进度`（`- [x]` 在前、`- [ ]` 在后，两节恒出），`src/domain/status.ts` + `src/domain/progress.ts` + `src/flows/status-file.ts` + `src/flows/progress-file.ts`，见 `tests/flows/status-file.test.ts`、`tests/flows/progress-file.test.ts`、`tests/flows/render-card.test.ts`、`tests/flows/handoff-notify.test.ts`；**只读轮（`audit_restate`）不接 progress**）、编排中间文件（`gates.json`/`artifacts.json`/`changes.json`/`status.json`）一律不进「本轮修改」，判定单一来源在 `src/domain/orchestration-files.ts`，见 `tests/flows/changes-file.test.ts`、`tests/flows/merge-card-body.test.ts`、`tests/flows/render-card.test.ts`、`tests/domain/orchestration-files.test.ts`）、**网页端口建单分配**（`src/flows/port-alloc.ts`，池 4400–4499，排除其他任务已登记与真在监听的端口，见 `tests/flows/port-alloc.test.ts`）、播报详细度 `full|compact`（`tests/flows/announce-detail.test.ts`）、**结单链路补齐**（审计包带上用户原话、`update_charter` 接线 `src/flows/charter-sync.ts`、非 PASS 出口也跑记忆维护、用户回话把 `phase` 拉回 `active`、**初始化任务与正式任务完全同构**（撤销 `closeBootstrapTask` 旁路：同样发合并卡、同样等用户点「批准合并」，卡片参数集合相同；验证节缺席只因初始化剧本无门禁，`tests/flows/task-closure.test.ts` 13 例 + `tests/flows/charter-sync.test.ts` 6 例）、**Web 面板观察面 + 设置页**（`/settings` 读写 `data/{memory,orchestration,lark,harness}.json`，字段描述与默认值单一来源在 `src/config/defaults.ts`，见 `tests/panel/settings.test.ts`、`tests/config/modules.test.ts`；观察面写操作含项目新建/编辑/删除、仓库路径调**系统目录对话框**代选并在选完后才给 base 分支下拉（`panel/pick-dir.ts`，Windows 用 `FolderBrowserDialog` + 1×1 置顶 owner 防置底，路径以 base64(UTF-8) 回传避开控制台代码页；分支清单与 `git init` + 初始提交来自 `src/git/` 的 `inspectRepo` / `initRepo`，`tests/git/repo-inspect.test.ts`）、右上**「↻ 重启」**（`POST /api/restart` → `restartService`，能力位 `capabilities.restart`；只重读 `data/*.json` 与角色提示词，**不重载模块代码**）；`createProjectConfig` 在 `config.json.defaultProjectId` 为空时把新建项目自动设为默认，已有值不覆盖，见 `tests/panel/projects.test.ts`、`tests/panel/snapshot.test.ts`）、**MCP 按角色开关**（`src/harness/mcp.ts`：`router`/`planner`/`memory` 全禁、工人按**本项目** `project.json` 的 `workerMcpServers`（面板「编辑项目」里勾选，`tests/panel/projects.test.ts`）、全局统一禁用留在 `harness.json` 的 `disabledMcpServers`；面板打开设置页/项目弹层时向 harness 调 `rpc.mcp.discover` 拉清单，`tests/harness/mcp.test.ts`、`tests/panel/mcp-route.test.ts`，动机见 [docs/test/harness-byok.md](docs/test/harness-byok.md)）、**投递与判重的语义修正（2026-12-01）**：`dedup` 拆成 `isSeen`/`markSeen`（先判重、业务成功才记，见 `tests/lark/dedup-retry.test.ts` 5 例）、`outbox` 达 `maxAttempts` 后写 `<outbox>.dead.jsonl` 死信而不阻塞后继（`tests/lark/outbox-dead-letter.test.ts` 4 例）、`Notifier` 改成 at-least-once（`getEffect` 查账 → 发送 → `recordEffect`，`tests/flows/notify-delivery.test.ts` 10 例）、**合并幂等不靠退出码**（`up-to-date` 一等结果 + `MERGE_HEAD`/HEAD 比对，X）、**merge 被拒 ≠ 冲突，且「基线脏」有自助卡（2026-12-02）**：`probeMerge` / `commitMerge` 原先只要 `git merge` 退出码非 0 就返回 `conflict`，而基线工作区有未提交改动（`Your local changes would be overwritten`）、ref 不存在同样退出非 0 且既无 `MERGE_HEAD` 也无 unmerged 条目 —— 于是播成「合并冲突（未列出文件）」并启动一轮「自动修复」，可 worktree 里根本没有冲突（`mergeBaseIntoWorktree` 干净）故修复轮不触发，最终探针再因同因失败，用户看到的就是「瞬间仍冲突、自动修复没起作用」；现在只有 `MERGE_HEAD` 或 unmerged 条目才算冲突（`conflictOutcome`），「工作区脏」单独返回 `blocked`（附 `git status --porcelain` 文件清单），其余抛 `HarnessError`；`merge-decision` 收到 `blocked` 发**自助卡**（`Notifier.sendBaselineCard` → `renderBaselineCardBody`，`MergeCardInput.buttons` 覆盖默认三按钮）：「提交基线改动并合并」（`commitBaselineChanges`，已干净则跳过提交直接合并，故用户自己处理过也能点）/「丢弃基线改动并合并」（`discardBaselineChanges`，只恢复已跟踪文件、未跟踪文件保留），两个新 `MergeAction` 先处理基线再递归走标准批准流程（真冲突仍进自动修复轮），`blocked` 非终态、不写 `flow_effects`（`tests/git/merge-base-into-worktree.test.ts` 9 例、`tests/flows/merge-decision.test.ts` MD-11 5 例、`tests/lark/merge-card.test.ts` MERGE-CARD-09、`tests/flows/merge-card-body.test.ts` CARD-BODY-08）、**结算顺序修正：驳回不碰 git、先落盘再对齐基线、任务目录脏单独分类（2026-12-05）**：面板点「驳回」原先也走完整结算流水线，第一步就 `mergeBaseIntoWorktree`，而任务 worktree 里 `artifacts.json` / `changes.json` / `gates.json` / `status.json` 尚未提交、工人下载的素材又与用户自己提交到 main 的同名素材撞车，`git merge` 直接拒绝（`Your local changes ... would be overwritten by merge`）；`mergeBaseIntoWorktree` 当时只有「冲突 / 基线脏」两种分类，于是抛 `HarnessError`，用户看到的是「操作失败：git merge origin/main into worktree failed」。三处一起改：①`settle` 开头 `mode === 'reject'` 直接 `finishDecision` —— 作废与基线无关，不读编排文件、不跑门禁、不提交、不合并；②门禁**前移**到 `commitWorktree` 之前（`git_diff` 门禁只看得见未提交改动，落盘后再跑形同虚设），顺序固定为「跑门禁 → 删编排中间文件 → 落盘 → 对齐基线」，冲突修复轮同构（重读编排文件 → 再删 → 再落盘）；③`mergeBaseIntoWorktree` 新增 `worktree-dirty`（`files` + `detail`，取自 `git status --porcelain`；无 `MERGE_HEAD`、无 unmerged 条目），上层再 `commitWorktree` 一次并重试合并，仍脏才 `failed` 并列出挡路文件，不再抛裸错；`src/flows/ports.ts` 的 `GitPort.mergeBaseIntoWorktree` 同步为 `MergeBaseResult`（`tests/flows/settle.test.ts` SETTLE-05 / SETTLE-06、`tests/git/merge-base-into-worktree.test.ts` 新增一例）、**R5 批准按钮只认建单时那个人**（`initiator_user_id` + `FLOW_OWNED_ACTIVE_TASK_FIELDS`）、**指令写回必须原样带回任务正文**（`currentTaskBody`，`tests/flows/command-body-preservation.test.ts` 4 例）、**`active-tasks` 目标归 `planner` 动态归纳、用户原文仅落 `raw_turn.db`（2026-12-04）**：建单不再把用户原文直接塞进 `active-tasks.body`（原先既会因多行/超长/代码块触发记忆硬校验被拒，又会在多轮切题后死绑首轮原文）；现在用户原文逐字落 `raw_turns`（不限长度与换行，`MEM-TRN-05`），建单 `body` 先填单行标题占位（`toTaskTitle`），随后每轮用户发言后由 `planner` 在 `update_charter` 结合会话上下文独立归纳当前目标覆盖 `body`（单行 ≤240 字，切题可选更新 `title`，`confirmed_facts.source_turn` 省略时自动回填当轮用户轮次），`memory/apply.ts` 全桶恢复统一单行 ≤240 字硬校验，测试见 `tests/memory/v2-apply-verdict.test.ts`、`tests/flows/charter-sync.test.ts`、`tests/flows/lifecycle.test.ts`、`tests/flows/orchestration-e2e-regression.test.ts` REG-07）、**指令落地失败也要通知到人**（`Notifier.sendFailure`，60 s 去重）、**建单前的飞书权限闸门（2026-12-04）**：`createTask`（初始化任务 / 普通任务 / 话题外 `/default <文字>` 的唯一入口）第一步查权限 —— 缺必检 scope **或查询失败**都不建任务（不建话题 / worktree / 轮次），改发一张**只有「重试」按钮**的卡片，正文一次列全必检 + 可选条目的开通状态（`PermissionCheckResult.scopes`，面板与 `/perms` 同源）；卡片带 `token` 落 `data/projects/<pid>/pending-create.json`（`src/flows/pending-create.ts`），点「重试」→ 实时重查 → 通过就接着**原消息**建单，仍失败换新 token 再发新卡（旧卡失效，防重复建单），见 `tests/flows/permission-gate.test.ts`、`tests/lark/permissions.test.ts`、`tests/lark/hardening.test.ts` L8；启动预检失败已接 `onPermissionAlert` 落进程日志、**建单开场与所有会动 worktree 的回执（`/reset` `/status` `/stop` `/force-settle` 失败、合并冲突播报与合并卡冲突块）尾部统一追加「本次任务的实际目录」提示句**（纯函数 `src/flows/worktree-notice.ts`；建单开场走纯文本故不加反引号），用户可直接进 worktree 看 / 改 —— 与原生 harness 体验一致，不另加防护（`tests/flows/worktree-notice.test.ts`）、**工人 `sessionId` 由执行层自己生成并落回章程**（`writeBackWorkerSession`，`tests/flows/session-writeback.test.ts` 3 例）、**L2 游标只记「这一轮真的消化过」且只认本源桶**（被预算截掉的候选不写进游标，`MEM-POL-17`/`MEM-POL-18`）、**结单删 worktree 不再要用户手动删（2026-12-02）**：`AgentRuntimePort.release` 由**可选改必选** —— 可选时编排层写的是 `release?.()`，生产入口 `multiRuntime` 没实现它，于是一路静默跳过：工人/审计会话永不 `disconnect`，SDK 拉起的 MCP 子进程（cwd 就是 worktree）常驻，Windows 上 `git worktree remove --force` 必然 `Permission denied`；现在 `src/index.ts` 的 `multiRuntime` 补齐了 `release`（与 `abort` 同走 `eachRuntime`：`sessionKey` 内嵌 projectId，各项目 router 无 slot 时空操作，故遍历即可），`removeWorktree` 对占用/权限类失败先做 5 次退避重试（约 4.5 s，等 `disconnect` 的异步杀进程跑完）再 `worktree prune` + `fs.rm` 兜底，兜底也失败且目录真残留才抛 `HarnessError`，非占用类 git 失败仍立刻抛（`tests/git/remove-worktree.test.ts` 9 例，含真子进程占 cwd 的 `GIT-RW-08`；真机探针 `tests/live/worktree-release-probe.ts`）、**工人 detach 的后台进程也会锁目录（2026-12-02）**：工人用 shell 工具起的 dev server 是 `Start-Process` detach 出来的孙进程，`disconnect` 杀不到，cwd 停在 worktree —— 主程序退出后目录仍报 `EBUSY`，合并/驳回也删不掉；现在结单前按章程 `web_port` 杀掉监听者（`killPortOwner`，`src/flows/port-alloc.ts`），删 worktree 前再按**目录绝对路径**匹配进程命令行回收残留（`reapProcessesUnder`，`src/git/reap.ts`：覆盖「起在别的端口、但命令行带了 worktree 路径」；只按**本任务**路径匹配，不扫全局端口池 —— 池 4400–4499 是全局的、而 `takenPorts` 只排除本项目章程，扫池会误杀其他项目的 dev server；路径边界只校验后边界，避免 `task-1` 误杀 `task-10`；`Start-Process -WorkingDirectory` 型命令行无路径、cwd 就是 worktree，要抓它得读 PEB，成本高且脆弱，且 Restart Manager 已实测否决 —— 注册目录 `RmGetList=5` 但 `pids=[none]` —— 故降级为告警），仍删不掉则降级为 `sendFailure` 告警 + 播报「请手动删除」，不再让整次合并决策失败（`cleanupWorktree`，`tests/flows/merge-decision.test.ts` MD-01d 2 例、`tests/flows/port-alloc.test.ts` PORT-04 4 例、`tests/git/reap.test.ts` 8 例）、**工人必须监听编排层分配的端口（2026-12-02）**：`worker.md` §二 新增硬约束 —— 网页/常驻服务类产出必须监听产出要求里那句「本任务已分配本地端口 N」给的端口，不得自选、不得因默认端口被占就换（Vite `--port N` / Next `-p N` / Express 读 `PORT`），并写明后果（端口对不上 → 进程杀不掉 → worktree 删不掉）。动机：`killPortOwner` 只认端口号、确定性命中，`reapProcessesUnder` 靠命令行路径匹配、有 `Start-Process -WorkingDirectory` 盲区，守约即绕过盲区。**本次改动无需重跑评测** —— `tests/live/prompt-eval.ts` 只加载 `planner.md` / `memory.md`（`const sys = c.suite === 'planner' ? ...`），`worker.md` 本无评测基线（`docs/framework.md` 标「未做实测校准」），故 36/36 PASS 不受影响；`worker.md` 整体仍为 `未验证`）；**结单播报不能排在摘话题绑定之后（2026-12-02）**：`removeTaskBinding` 摘掉的正是 `Notifier.sendText` → `sendToTask` 定位投递目标所依据的话题绑定，而「批准合并」与「驳回」两个终态出口原先把摘绑定写在播报之前 —— 于是结单链路自接线以来**从未成功播报过**，点卡片必报 `Cannot send to task (...): topic binding with chatId and rootMessageId not found`；现在顺序固定为 `closeTask` → 播报 → 摘绑定 → 删任务目录，播报经 `announceClosed` 包住（任务已经结完才播，投递失败不得把结单报成失败，改走 `Notifier.sendFailure` 报到人；卡片重投 / 连点导致绑定已不在时静默通过），测试 fake 也改成「摘绑定后 `sendText` 必失败」以忠实模拟该依赖，`tests/flows/merge-decision.test.ts` 34 例）；**终态清理失败不得改写结论（2026-12-02）**：驳回后删任务目录只是清理 —— 结单与播报已在此前完成，删不掉（进程占用 / 重启）现在只 `console.warn`，不再把「已驳回」报成「合并决策处理失败」；记账已先落盘，重放路径会再试一次删除（`dropRejectedTaskDir`，`ORC-CLOSE-07`）；**驳回初始化任务 = 本次初始化作废（2026-12-02）**：`calibration.project-position` 在初始化对话中途就由 `afterHandoff` 落盘、且被 prune 硬豁免，只关单带不走它 —— 于是驳回初始化任务后项目永久判定已初始化、下一条消息被当普通任务处理（真实 bug）；现在 reject 分支在 `closeTask` 之后、播报之前撤销它，单一实现 `src/flows/project-position.ts`（`/reinit` 复用同一函数），只在章程 `bootstrap: true` 时生效、撤销失败只 `sendFailure` 报到人而不改写结单结论（`ORC-CLOSE-08`，`tests/flows/merge-decision.test.ts` MD-10 6 例）；**尚未跑过任何真实飞书 + 真实模型的端到端用例**，执行手册见 [docs/test/e2e-real.md](docs/test/e2e-real.md)。实现进度表见 [docs/framework.md](docs/framework.md) §0。动代码前先对齐 `docs/`。

**编排层开工前必读**：[docs/orchestration.md](docs/orchestration.md) §3.3「初始化任务」。新建项目后的第一个任务负责聊清「项目定位 + 工作流」（协作约定不单独成步，用户自己提到就顺带记下），它的产出完全由 `memory-agent` 常规归纳落地 —— **不要切断 `workflow` 的常规归纳**，否则初始化任务只剩一条 `assistant` 占位条目。

**技术选型（已定）：** TypeScript 实现；执行层 **v0 用 Copilot CLI**（BYOK 环境变量模式，无订阅、免登录，实测见 [docs/test/harness-byok.md](docs/test/harness-byok.md)），四个角色全部走它。DeepSeek Harness（DSH，经官方 SDK `@deepseek-ai/dsh-sdk-client`）保留为**后续第二条实现**，v0 不做。后续做一个 Web 面板来操控这套体系。

## 两个上游仓库

| 仓库                                      | 在本项目里扮演什么   |
| ----------------------------------------- | -------------------- |
| `zarazhangrui/lark-coding-agent-bridge` | 与飞书的通信层       |
| `HKUDS/DeepTutor`                       | 记忆系统的结构与写法 |

## 先读哪里

- 体系分层与飞书消息模型 → [docs/architecture.md](docs/architecture.md)
- 代码分层、目录、端口、执行层约束 → [docs/framework.md](docs/framework.md)
- 人机协作方式与用户画像（你和我在这个仓库里怎么配合）→ [docs/collaboration.md](docs/collaboration.md)
- 记忆系统 → [docs/memory.md](docs/memory.md)
- 研究参考与论文索引 → [docs/references.md](docs/references.md)

不要把这些文档的内容复制到别处，需要引用就链接。

## 四条最容易搞错的地方

1. **三层，不是四层。** 项目包工头 → 任务包工头 → 工人。
2. **用户只 @ 项目 bot。** 工人的产出由 bot 代为发出，形态是 `[agent 名] 我完成了，交给 agent 名2。` 工人对用户不直接可见。
3. **任务会话与工人会话必须分离。** 理由不是成本，是判断独立性：两者要在不同上下文、不同思考链下判断。合并等于让工人自己审自己。
4. **两套流程别混。** 前三条是 SuperAgent **系统自身**的运转模式（产品本身）；人 ↔ agent 在这个仓库里的开发协作走 [docs/collaboration.md](docs/collaboration.md)，比那套简单得多：单人、先方案再动手、一次只改一项、做完就停。

## 会话模型

| 项            | 结论                                                                                                                                                                                                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话边界      | 一个任务 = 一个 harness session。v0 用 Copilot `--session-id` 贯穿任务生命周期，续接复用同一 id                                                                                                                                                                                                                                             |
| 任务会话定位  | **接线员 + 审计员**。零语义修改：用户的回复逐字经代码落盘后完整投递，工人需人工介入时原文直发飞书                                                                                                                                                                                                                                       |
| system prompt | 由 Copilot 自身决定，一个任务内不变；角色切换只靠当轮 prompt 末尾的角色块                                                                                                                                                                                                                                                                     |
| 工具面        | 由 `--available-tools` / `--excluded-tools` / MCP 开关固定，一次定死的最小必要并集                                                                                                                                                                                                                                                        |
| 角色切换      | 角色块放当轮 prompt **末尾**；不换 agent、不换工具面                                                                                                                                                                                                                                                                                    |
| 角色块内容    | 从目标 agent 的 `.md` 剥离 frontmatter 与名字行，正文原文保留，前置祈使语气标记；不做语义改写                                                                                                                                                                                                                                                |
| 角色块生产    | **零 LLM，编排层每次 handoff 现算**（`buildRoleBlock`）；不缓存、不落盘、不经任务会话                                                                                                                                                                                                                                                          |
| 偏离处置      | 三情况分流：**情况 1**（用户觉得不对，任务会话未交接）→ 对现有任务会话调 `SessionHandle.rewind`（底层 `session.rpc.history.rewind`）退到偏离点，**不新建 sessionId**；**情况 2 / 3**（工人偏离，任务会话判定出 / 未判定出）→ **新建 sessionId**。判定依据见 [docs/architecture.md](docs/architecture.md) §6.3.1 |

## 执行层约束

**实测（Copilot CLI 1.0.112 + BYOK `deepseek-flash`，历史约 2.1 万 token）：** 下表数字来自 Copilot CLI 本身，v0 走的就是这条路径，换到 DSH 后需重新验证。

| 改动                     | cache 命中   |
| ------------------------ | ------------ |
| system 不变              | 99.6%        |
| system 只改 1 个字符     | **0%** |
| 角色卡加在 system 最前面 | **0%** |
| 角色卡放在当轮 user 末尾 | 99.5%        |

- **换 agent 定义不丢信息**：换掉整个 system 角色后，仍能准确答出历史正文里的内容。
- **resume 是完整历史重发**，不是只发增量（请求体字节逐轮增长）。
- **工具集规模是缓存分水岭**：96 工具 / 32,741 tok → 命中 95%+；167 工具 / 48,611 tok → 命中 0。阈值落在两者之间，**未确认**。
- **`--agent` 不可用于角色轮转**：它同时改 system prompt 与工具集，两项都会把缓存打到 0。DSH 里的等价物是 profile / preset，同样不可用于轮转。
- **按轮回退底层只在 SDK 的 `session.rpc.history`，执行层已封装**：CLI 命令行面与 `CopilotSession` 公开方法均无 `rewind`；`rewind` / `truncate` / `previewRewind` / `listRewindPoints` 都在 `session.rpc.history.*`，现已包进 `SessionHandle`（同名 4 方法，`src/harness/copilot/session.ts`），上层不再直接调 SDK。文件回滚需建会话时 `trackFileChanges: true`（`SessionSpec`）。实测 7/7 PASS（`tests/live/rewind-probe.ts`，含 1 条走执行层）。离线封装单测见 `tests/harness/rewind.test.ts`。文档见 [docs/harness-capabilities.md](docs/harness-capabilities.md) §3.4。
- **能力面不靠 `COPILOT_HOME` 隔离**：单一全局 home；包工头 `mode: "empty"` + `enableConfigDiscovery: true` + `addBuiltIn(按需) + addMcp('*')`（内建按需、MCP 全开），工人 `mode: "coding-agent"` 不传 `tools`（默认全开）。实测 10/10 见 [docs/harness-capabilities.md](docs/harness-capabilities.md) §3.5。

## Output Style

**默认生效，无需触发。** 对用户的每条回复按 `.agents/skills/ste-zh/SKILL.md` 的规则写：

- 关键信息先行，一句一事，短句
- 状态词固定：已完成 / 部分完成 / 未开始 / 进行中 / 已验证 / 未验证 / 失败 / 跳过 / 阻塞 / 未确认
- 如实写验证状态；未执行的检查写「未验证」
- 不叙述过程，证据写 `路径:行号` 或完整命令
- 待决定事项列编号选项，推荐项第一

只管**对话回复**。代码、注释、commit message、写入项目的文件不受约束。

用户说「停止 ste」或「stop ste」后才恢复默认写法。

## 约定

- 中文。
- 状态词只用：已完成 / 部分完成 / 未开始 / 进行中 / 已验证 / 未验证 / 失败 / 跳过 / 阻塞 / 未确认。
- 未确认的设计不要写成定论，标 `未确认` 或 `待定`。
- 方案先确认，再动手改文件。
