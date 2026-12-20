# 全链路真实测试（编排层端到端）

状态：执行手册已定稿，已跑通信层真机与多项专项模型探针；完整矩阵按下表逐条执行，不允许用专项探针冒充全链路通过。

> 当前状态：主体代码已补齐，通信层和专项执行层探针已有真机证据；下列矩阵未完整跑完，未标为已验证的条目均不得按通过处理。
用例编号 `E2E-R-*`，与 [orchestration.md](../orchestration.md) §13.S5 的 `E2E-01..10` 是同一件事的两个视角：§13 管「什么时候做」，本文件管「怎么做、查什么」。

---

## 1. 前置：验证范围与就绪项

编排层和通信层主体已落地；通信层真机、提示词评测、部分执行层探针已有证据。完整矩阵仍逐条跑、逐条填，不把专项证据计作全链路通过。

| # | 阻塞项 | 现状 |
| :- | :--- | :--- |
| 1 | `src/index.ts` 进程入口（装配端口 → 订阅飞书 → 转 `flows/`） | 已补齐（未验证） |
| 2 | `src/config/resolve.ts`（角色 → provider/model + 推理强度） | 已补齐（未验证） |
| 3 | `src/agents/{router,planner,worker,memory-agent}.ts` 四个业务壳 | 已补齐（离线单测部分覆盖） |
| 4 | `src/agents/prompts/.github/agents/{router,worker}.md` | 已补齐（未跑真实评测） |
| 5 | `src/flows/{index,commands,director,inbound,worker-report,merge-decision,handoff,gate,exec,circuit,lifecycle,notify,maintenance,memory-port}.ts` | 已补齐（离线单测覆盖） |
| 6 | `src/git/index.ts`（branch / worktree / merge / listChangedFiles） | 已补齐；有专项真机/临时工作区证据，下列完整矩阵仍逐条未封版 |
| 7 | `src/panel` 之外无改动需求 | 已实现（只读），无需阻塞 |

**当前真正能跑的只有三样**：

| 能跑 | 命令 | 覆盖 |
| :--- | :--- | :--- |
| 通信层真机 | `npx vitest run tests/live/lark-real.test.ts`（**需独占**，同一 App 只能一条长连接） | 8 用例：开话题、绑定、重连、附件、离线队列 |
| 离线单测 | `npx vitest run --exclude 'tests/live/**'` | 最新结果以终端实测为准，不在本手册缓存旧计数 |
| 服务级探针 | `npx tsx tests/live/orchestration-probe.ts` | `LIVE-08`，**未验证** |

---

## 2. 测试拓扑（固定坐标，不要临时改）

| 项 | 取值 | 说明 |
| :--- | :--- | :--- |
| 飞书群 | 一个测试群 `oc_…` | 两个项目 bot 同群；**同一 App 只能一条长连接**，跑之前先停掉其它实例与探针 |
| 项目 A | `e2e-sandbox` | 本文件的主战场 |
| 项目 B | `html-tools` | 只用来验证「多项目不串号」，不跑完整链路 |
| 被接管仓库 | `D:\SourceCode\e2e-sandbox`（**不能是本仓库**） | `git init` + `main` + 首次 commit；内含一个能跑的门禁命令 |
| `repoPath` | 上表的绝对路径 | 写进 `data/projects/e2e-sandbox/project.json` |
| `baseBranch` | `main` | |
| 模型 | `planner`/`memory`/`router` = `deepseek-flash`；`worker` = `deepseek-pro` | 真实 BYOK，provider `teamorouter` |
| 数据目录 | `data/`（真实，非 mock） | 断言查的就是它 |

**沙箱仓库准备**（只做一次，放进 `scripts/e2e-prepare-sandbox.ps1` 或手工）：

```text
e2e-sandbox/
├─ README.md                  # 一句话说明
├─ package.json               # scripts.test = "node --test"（零依赖，避免装包拖慢门禁）
├─ src/math.js                # export function add(a,b) { return a - b }   ← 故意写错，供 E2E-R-05 修
└─ test/math.test.js          # assert.equal(add(2,3), 5)                   ← 初始即失败，门禁据此判 REJECT
```

---

## 3. 每个阶段怎么断言（查哪里）

所有断言都落在四类持久化证据上，**不看工人自述**：

| 证据 | 位置 | 查什么 |
| :--- | :--- | :--- |
| 原始轮次 | `data/projects/<pid>/<tid>/raw_turn.db` → `raw_turns` | `turn_seq` 递增、`speaker_role` 正确、用户原文逐字未改 |
| 审计流水 | 同上 → `handoff_logs` | `verdict` ∈ 四值、`cited_fact_ids` 命中章程、`gate_result_json.status` |
| 幂等副作用 | 同上 → `flow_effects` | 同一 `effect_key` 只有一行；`kind` 与 §11.4 闭集一致 |
| 常驻记忆 | `data/projects/<pid>/memory.db` → `memory_entries` | `bucket` / `entry_key` / `status` / `extra` 字段值 |
| 代码结果 | `git log --oneline`、`.worktrees/<pid>/<tid>/` | 合并提交存在、worktree 已删、`task/<tid>` 分支 |
| 用户可见 | 飞书消息 `message_id` | 交接消息**一条**内含 `---`；无重复播报 |
| 观测面 | 面板 `GET http://127.0.0.1:4321/api/state` | `pendingOutboxCount` / `lastInboundAt` / `health` |

统一核查 SQL（P2 之后每步都跑）：

```sql
-- 每次 handoff 后：应当恰好 1 行新的 handoff_logs，且同一 turn 只有 1 条
SELECT handoff_seq, verdict, action, source_turn_seq, gate_result_json
FROM handoff_logs ORDER BY handoff_seq DESC LIMIT 5;

-- 幂等：不能出现重复 effect_key（主键本身保证，查的是「有没有重复副作用」靠飞书消息数）
SELECT kind, COUNT(*) FROM flow_effects GROUP BY kind;
```

---

## 4. 用例（按执行顺序，不可乱序）

### P0 启动与自检（≈5 min）

| 编号 | 操作 | 断言 |
| :--- | :--- | :--- |
| `E2E-R-00a` | 启动进程，打开面板 | `GET /api/state` 含 A/B 两项目，`health = ok`；日志无 `scope` 缺失告警 |
| `E2E-R-00b` | 临时从飞书后台撤掉 `im:message:send_as_bot` 再启动 | 面板出现 `permission_alert`，日志点出缺失的 scope 名；**不静默继续** |
| `E2E-R-00c` | 面板 `POST /api/channels/e2e-sandbox/reconnect` | 返回 200 且 `wsState` 变 `connected`；再 POST 一个不存在的项目 → 404 |

### P1 初始化任务（bootstrap，≈20 min，**必须先于 P2**）

| 编号 | 操作 | 断言 |
| :--- | :--- | :--- |
| `E2E-R-01` | 把 bot 拉进测试群 → 收到一句「[已加群] …已绑定仓库 …/尚未绑定可用仓库…」（**不建任务**）→ 在群内（话题外）@bot「开始吧」 | 第一条消息才建初始化任务并开话题；首条消息以 `[初始化]` 开头（**不是** `[planner]`）；`project.json.larkChatId` 写入该群 |
| `E2E-R-02` | 分两轮回答：项目定位 → 工作流（如"先 writer 再 checker"）；协作约定可选，提到就写 | 每轮 `raw_turns` 有 user 轮 + worker 轮；`handoff_logs` 每轮 1 行；`memory.db` 最终：`calibration.project-position` 为 `active`、`workflow` 有 ≥2 条**真实角色**（不是 `worker` 占位）；若用户主动提到协作习惯，`collaboration-preferences` 应 ≥1 条 `severity=hard` |
| `E2E-R-03` | 初始化结单 | **发 merge card，与正式任务完全同构**（title `任务 <tid> 待合并`、带 `## 本轮修改`、有冲突则带冲突块；验证节不出现，因为初始化剧本没有门禁）；**不自动合并**：卡还没点时 `git log` 基线无新 commit、`active-tasks` 仍是 `active`；点「批准合并」后 → `task/<tid>` 的文档改动并入基线分支（README / AGENTS.md 出现在基线上）、`active-tasks` 该条仍 active（可继续对话）、`.worktrees/<pid>/<tid>/` 仍在、话题内出现「已合并…临时工作区与 worktree 已保留…可继续对话」；只有 `/delete` 后才 invalidate 并删 worktree / 任务目录 / 话题绑定 |
| `E2E-R-04` | 把同一 bot 再拉进**另一个群** | 回一句拒绝；不建第二个初始化任务；`larkChatId` 不变 |

> 若 `E2E-R-02` 只得到 `worker` 占位条目 ⇒ 归纳链断了（`workflow` 已无代码对账兜底），直接判 FAIL 并停跑。

### P2 主链：门禁 + 审计 + 合并（≈40 min）

| 编号 | 操作 | 断言 |
| :--- | :--- | :--- |
| `E2E-R-05` | 在 A 的话题内提：「修 `src/math.js` 的 add，让 `npm test` 通过，只改这个文件」 | 每次交接**一条**消息，含工人行 + `---` + `[planner] 判定 …`；`.worktrees/.../gates.json` 里出现工人写的门禁，下一棒直接执行；`gate_types` 由代码写入并含 `command_pass` |
| `E2E-R-05b` | 纯讨论：「先别动代码，聊聊这个模块该怎么做」 | `gates.json` 保持 `{"gates": []}` 或工人留空 → `gate_result = none`；审计不因「缺少门禁证据」打回（§二.1 防误杀） |

> **`E2E-R-05` 的门禁来源（2026-11-29 定案）：** 命令由**工人在 worktree 里写 `gates.json`** 提出，代码机械校验后**直接执行**；`planner` 只读 `gate_result`。项目侧**不需要任何配置**（原 `gates.presets` 已删除，理由见 [orchestration.md](../orchestration.md) §8.0）。工人没写、写坏都是「无门禁」，不重开任务。
| `E2E-R-06` | 负向：在工人轮跑到一半时手工改 `gates.json` 里的 `cmd` | 下一棒按**改动后的**条目执行（每棒重读 `gates.json` 本来就是设计内行为）；若新命令失败则 `gate_result.status = 'fail'`，审计判 `REJECT` |
| `E2E-R-07` | 负向：把 `test/math.test.js` 的期望值改成错值（使门禁必失败） | `gate_result.status = 'fail'`、`exitCode != 0`；审计判 `REJECT`（`cited_fact_ids` 可引 `GATE`）而非 `PASS` |
| `E2E-R-08` | 恢复测试后再派一轮 | 收敛到 `proposeMerge` → 飞书合并卡片；点「批准」→ `git log` 出现 merge commit、`.worktrees/e2e-sandbox/<tid>/` 已删、`raw_turn.db` 保留 |
| `E2E-R-09` | 冲突：合并前在 `main` 上手工改同一行并 commit，再点「批准」 | 卡片带 `conflictFiles`；**不发第二次通知就退回**：话题内出现一句冲突提示，任务回 `active`、worktree 保留、`git status` 干净（`merge --abort` 生效）；工人下一轮在 worktree 根写 `conflict-resolution.md` → 重跑门禁 → 重新提交 → **再发一张合并卡片**，该卡片带 `conflictNotes`（工人自述原文）且 `conflict-resolution.md` 已从 worktree 删除（未进任务分支）；再点「批准」→ 干净合并 → worktree 删除 → 结单 |
| `E2E-R-09b` | 并发：两张卡片都已发出，先点 A（干净合并成功），再点 B（其分支已与基线冲突） | B 的 `commitMerge` 返回 `conflict`（不抛错）→ 走同一冲突回路：一句提示 + 退回 `active` + 新卡片带 `conflictFiles`；**B 未被误判为已合并**，worktree 未删、任务未结单 |

### P3 偏离与指令控制（≈20 min）

| 编号 | 操作 | 断言 |
| :--- | :--- | :--- |
| `E2E-R-10` | 情况 1：工人刚改完、审计**未**判时，用户说「方向错了，撤回去」 | 对**同一** `sessionId` 执行 `rewind`（`/status` 前后 sessionId 不变）；worktree 里文件回到本棒前 |
| `E2E-R-11` | 情况 2：构造严重偏离（让它顺手重写整个 README） | 新 `sessionId`；`handoff_logs` 有 `RESTART` + `deviation_pattern`；首轮只有 3–5 行复述，且**未改文件**（对比 `git status`） |
| `E2E-R-12` | 工人轮进行中发 `/stop` | 模型立刻停住生成/思考；已发出的消息、文件与对话上下文都保留，**不撤回消息、不回退文件**；任务转 `waiting_user`；结果提示要撤回请发 `/undo` |
| `E2E-R-12a` | 工人轮进行中发 `/undo`（别名 `/回退`、`/撤回`） | `phase = waiting_user`；worker 与 planner 两侧都看到 rewind；**不自动派活**；不新建 sessionId；本轮已发的飞书播报/卡片被撤回，本轮发过服务卡时任务端口上的进程被停掉，结果提示重新发送需求 |
| `E2E-R-12b` | **空闲时**对已完成的轮次发 `/undo`（回答已输出后） | 工人会话按该棒起点 rewind（后续追问不再带这一轮上下文）；worktree 按本棒快照还原；本轮飞书消息被撤回；用户自己那条提问仍在，结果提示重新发送。真实模型证据：`tests/live/undo-completed-round-probe.ts` |
| `E2E-R-12c` | 工人轮进行中发 `/stop` 后再发一条新消息（同一工人会话） | 已停止的会话按普通消息正常发送：新增独立用户轮次，**不触发撤回 + 合并重发**；只有在同一工人会话仍在思考时插话，才先 stop 再直接发送新消息（同样不撤回、不回退、不合并）。真实 harness 中止证据见 [feishu-recall.md](feishu-recall.md) 的 STOP-LIVE-01..03 |
| `E2E-R-13` | `/reset hard` | 两个 `sessionId` 都换新；worktree 未提交改动被丢弃；`counters` 归零；`confirmed_facts` 保留；`sessions.db` 里旧 id 仍在 |
| `E2E-R-14` | 先制造 1 条 `deviation_patterns` 再 `/reset all` | 章程 `confirmed_facts` 清空；`deviation_patterns` **保留**并在话题内逐条播报；`/reset all purge` 才清 |
| `E2E-R-14b` | `/verbose off` → 再派一棒 → `/verbose on` → 再派一棒 | off 后那条交接**仍是完整一条消息**（工人行 + 判定词），只是不含依据/门禁摘要；`data/projects/<pid>/<tid>/verbose.json` 出现且为 `{"full":false}`；on 后恢复完整 |
| `E2E-R-14c` | `/perms` 与 `/outbox` | 各自回一行真实状态（不是「未接入」）；`/outbox` 的 `待补发 N 条` 与面板一致 |

### P4 故障与恢复（≈25 min，逐条独立，可打乱）

| 编号 | 构造 | 断言 |
| :--- | :--- | :--- |
| `E2E-R-15` | 工人轮中途用任务管理器 kill 进程 → 重启 | 启动扫描找到该任务 → 从 `audit_worker` 续跑；`flow_effects` 同 `effectKey` 为 `duplicate`，**不重复发消息** |
| `E2E-R-16` | 停掉进程（模拟断连，非断网）→ 期间发 3 条用户消息 → 重启 | 入站全落 `raw_turns`；出站按序补发；`outbox.jsonl` 排空；消息顺序与 `turn_seq` 一致 |
| `E2E-R-17` | 把 `models.planner.provider` 临时指向坏端点副本 | 连续非法/失败 → 重试 1 次 → **R2 卡片**（非法 JSON）或 R1（连接失败）；**不无限重试** |
| `E2E-R-18` | 把 `memory.db` 置为只读（或删父目录权限）后跑一轮 | 任务继续完成；审计行尾附「（记忆降级）」；**不发卡片**；恢复权限后下一轮补上 |

### P5 观测面（≈5 min）

| 编号 | 操作 | 断言 |
| :--- | :--- | :--- |
| `E2E-R-19` | 断网 30 s 后发一条消息，观察面板 | `pendingOutboxCount` > 0 → 恢复后归 0；`/api/events` SSE 有 `outbox_changed` / `status_changed` |
| `E2E-R-20` | `POST /api/state`、`POST /api/channels/x/y` 之类非白名单路径 | 405/404；面板**无业务控制面**（唯一写接口是重连） |

---

## 5. 执行纪律（硬规则）

1. **不得 mock**：真实飞书服务器、真实 BYOK 模型、真实 git、真实 SQLite。唯一允许的模拟是「故障构造」（坏端点副本、只读库、kill 进程）—— 且必须在证据里写明构造方式。
2. **同一 App 只能一条长连接**：跑 E2E 前停掉所有探针与第二个实例；面板不连飞书，可以开。
3. **顺序依赖**：P1 → P2 → P3 → P4 → P5。P1 失败即停（`workflow` 没有兜底了）。P4 各条独立。
4. **一条一记**：每跑完一条立刻把结果与原始证据（命令、`message_id`、SQL 输出、`git log` 片段）填进 §6 的表，**不许事后补写**。
5. **失败即停**：同一条连续 2 次 FAIL ⇒ 记为阻塞，先修再继续，不跳过后面的阶段去凑数。
6. **清理**：整套跑完删除 `e2e-sandbox` 的 `.worktrees/`、`data/projects/e2e-sandbox/`（保留截图与 SQL 输出作证据）。跑的过程中不要 `git push`。

---

## 6. 执行记录（留空，跑完逐条填）

| 编号 | 结果 | 环境（模型/时间） | 证据（路径 / message_id / SQL 输出摘要） |
| :--- | :-: | :--- | :--- |
| `E2E-R-00a` | 未开始 | | |
| `E2E-R-00b` | 未开始 | | |
| `E2E-R-00c` | 未开始 | | |
| `E2E-R-01` | 未开始 | | |
| `E2E-R-02` | 未开始 | | |
| `E2E-R-03` | 未开始 | | |
| `E2E-R-04` | 未开始 | | |
| `E2E-R-05` | 未开始 | | |
| `E2E-R-06` | 未开始 | | |
| `E2E-R-07` | 未开始 | | |
| `E2E-R-08` | 未开始 | | |
| `E2E-R-09` | 未开始 | | |
| `E2E-R-10` | 未开始 | | |
| `E2E-R-11` | 未开始 | | |
| `E2E-R-12` | 未开始 | | |
| `E2E-R-13` | 未开始 | | |
| `E2E-R-14` | 未开始 | | |
| `E2E-R-15` | 未开始 | | |
| `E2E-R-16` | 未开始 | | |
| `E2E-R-17` | 未开始 | | |
| `E2E-R-18` | 未开始 | | |
| `E2E-R-19` | 未开始 | | |
| `E2E-R-20` | 未开始 | | |

---

## 7. 通过标准

- **P0–P3 全绿**才算「主链可用」；P4/P5 全绿才算「可以日常跑」。
- 任一 FAIL 即为阻塞，不得用「重跑一次就过了」代替定位。
- 预算参考：约 **60–90 次真实 LLM 调用**、总耗时 **1.5–2 小时**（不含故障构造）。
- 通过后回填 [framework.md](../framework.md) §0 与 [orchestration.md](../orchestration.md) §13 的状态，并附本文件 §6 的结果。
