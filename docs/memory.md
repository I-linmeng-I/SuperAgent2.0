# 记忆系统

参考 `HKUDS/DeepTutor` 与 `vectorize-io/hindsight` 的记忆维护机制。状态：**核心层已实现并验证**（`src/memory/` + `src/session/transcript.ts`，13 个测试文件 / 108 用例全绿，见 [test/memory.md](test/memory.md)；业务编排接入与维护触发时机已随 `flows/` 落地）。

> **实现与收敛说明：** 记忆层核心代码（`src/memory/{index,types,schema,verdict,apply,render,store,read,maintenance}.ts` 与 `src/session/transcript.ts`）已基于 Node 内置 `node:sqlite` 落地并验证。通信层目前仍保留临时方案将话题绑定写入 `data/projects/<id>/memory/active-tasks.md`（见 [framework.md](framework.md) §4.3 `topic-binding-file.ts`）；待 `flows/` 编排层接入后统一收敛为走 `SqliteMemoryStore.commitBatch` 的 `active-tasks` op。

## 1. 三条硬原则

1. **LLM 只提交结构化 op，SQLite 为唯一真源，渲染由代码确定性完成（不落盘 `.md`）。**
   op 集合里没有「改写文档」动作；注入 prompt 时在内存中确定性拼装文本，人工查看与编辑交给 Web 面板（可复用 DeepTutor 渲染逻辑，支持手机端）。
2. **浓缩必然失真，每条记忆都要能指回原始记录。**
   拿不准就按指针下钻到未压缩的原版会话核对，不信摘要。
3. **记忆必须小到能整份塞进 prompt。**
   体积靠「单条硬限 + 原地合并去重 + 定期瘦身 + 失效即物理删除」压，**不靠时间衰减或丢弃旧条目**；不上 embedding。冲突旧值与失效条目**直接物理删除**（`purgeInactive`），正文经 `memory_op_log.before_json` 快照可还原。删除原因：错误内眹一旦留在库里，任何「已标注」都只是约定，而删除是机制。

## 2. 不接入 Hindsight（2026-11-25 决定）

| 层级       | 常驻记忆（SQLite） | 外部记忆（Hindsight） | 分工                                   |
| :--------- | :----------------- | :-------------------- | :------------------------------------- |
| 项目包工头 | 按注入边界读取     | **不接入**      | 协作契约与任务路由                     |
| 任务包工头 | 按注入边界读取     | **不接入**      | 接线、派活与独立审计                   |
| 工人       | 按注入边界读取     | **不接入**      | 仓库自身（git + 项目文档）承担代码历史 |

决定理由：

- Hindsight 的记忆单位是「一个 git 仓库一个 bank」，与本项目的「项目 / 任务 / 工人 cwd 三层分离」不自洽：要让它落对 bank，得额外造一个 `data` 仓库当记忆载体，等于为了记忆引入一个假的仓库身份。
- 包工头与工人的 cwd 不同（`data/projects` / `data/projects/<id>/<taskId>` / `.worktrees/<id>/<taskId>`），bank 归属会随目录漂移，排查成本高于收益。
- 常驻记忆本来就只该装「契约级」内容（任务章程、协作习惯、校准），这类内容已由本节以外的 SQLite 层完整覆盖。

相应地：

- 已移除原 L1「已完成任务」流水记忆：项目/任务包工头不需要；工人的代码历史直接读被接管仓库自身，不另建副本。
- **不需要**为记忆做 `COPILOT_HOME` 隔离，也不需要 `data/.git`。能力面控制见 [harness-capabilities.md](harness-capabilities.md) §4。
- `HKUDS/DeepTutor` 与 `vectorize-io/hindsight` 仍作为**机制参考**保留在 [references.md](references.md)（防重、防倒灌、KV cache 复用等工程做法），但不作为运行时依赖。

## 3. 两层分区与上下文注入边界

> **注入是固定的、全条目的。** 范围只由下表决定，`ROLE_VISIBLE_BUCKETS` 钉死。
> 桶内**所有 `active` 条目全量注入**，绝不按 `severity` / `origin` 做筛选。
> 协作约束一律对读者全量适用，不按角色标注（`applies_to` 已废弃）。
> 因为 `router` 判定归属时需要理解用户怎么协作，所以两个 `collaboration-*` 桶对 `router` 也可见。
> 唯一例外：`active-tasks` 对 `planner` 只渲染当前任务那份（见 §6.5）。

### L2 · 全局层（跨项目，3 个分区）

| `bucket`               | 中文名         |  项目包工头  |  任务包工头  |     工人     |
| :----------------------- | :------------- | :----------: | :----------: | :----------: |
| `user-profile`         | 用户画像       |      否      | **是** |      否      |
| `auditor-identity`     | 审计者自我形象 |      否      | **是** |      否      |
| `collaboration-habits` | 全局协作习惯   | **是** | **是** | **是** |

### L1 · 项目层（每项目一套，4 个分区）

| `bucket`                    | 中文名         | 说明                                                                                                                                                                                                                                                                                               |  项目包工头  |  任务包工头  |     工人     |
| :---------------------------- | :------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------: | :----------: | :----------: |
| `collaboration-preferences` | 项目协作习惯   | 用户与该项目之间的独有约定                                                                                                                                                                                                                                                                         | **是** | **是** | **是** |
| `active-tasks`              | 当前活跃任务   | **任务章程 `task-charter`**（每条任务一份）：目标 + 已确认条款清单 + 当前阶段 / 下一棒。**双用途** —— ①项目包工头据它判定新任务 vs 并入旧任务、并决定下一棒；②任务包工头据它做审计的逐条条款对照。工人的「本任务条款」经交接包注入，不读整个分区。字段级设计已定稿（见 §6.1.1） | **是** | **是** |      否      |
| `calibration`               | 项目的理解校准 | 记**理解偏差**，不是踩坑（例：以为是自然界的石头，实际是石头扫地机器人）；另含一条固定 `entry_key = project-position` 的**项目定位**（见 §6.1.2）                                                                                                                                                                                                                     | **是** | **是** | **是** |
| `workflow`                  | 项目工作流定义 | 有几个 agent、各自职责、交接链路。每次 handoff 对账重建（见 §8.3）                                                                                                                                                                                                                                                                   |      否      | **是** |      否      |

## 4. 归纳方向与读写双通道

```text
原始会话 ──归纳──> L1 项目层 ──归纳──> L2 全局层
```

- L1 从**真实会话**归纳；L2 **只从 L1 的实际记忆**归纳，不直接读原始会话。

| 通道 | 方向        | 形态                                                                                   |
| :--- | :---------- | :------------------------------------------------------------------------------------- |
| 写   | 更新记忆    | 结构化 op → 校验后写入 L1 `projects/<projectId>/memory.db` 或 L2 `data/memory.db` |
| 读   | 核对 / 下钻 | 按指针直接读 `raw_turn.db` 未压缩原话                                                |

**不要合并这两条通道。** 下钻是读，op 是写；混在一起会丢信息。

## 5. 存储布局（全 SQLite，L1/L2 分库，不落盘 `.md`）

L1 按项目独立建库：删项目时直接删除 `data/projects/<projectId>/` 目录即可彻底清理，不影响全局 L2 记忆，也避免跨项目写锁竞争。

```text
.worktrees/                              # 任务 git worktree（与 data/ 平级，gitignore）
└── <projectId>/
    └── <taskId>/                        # 被接管仓库的工作副本

data/
├── memory.db                            # L2 全局记忆真源（3 个分区 + op 审计流水）
└── projects/
    └── <projectId>/
        ├── memory.db                    # L1 项目记忆真源（4 个分区 + op 审计流水）
        └── <taskId>/
            ├── raw_turn.db              # 本次任务原版会话（不压缩，只追加）
            └── attachfile/              # 原始会话附件（按内容 hash 命名）
                └── <hash>
```

## 6. 常驻层结构化 Schema

### 6.1 常驻记忆库：`data/memory.db`（L2）与 `data/projects/<projectId>/memory.db`（L1）

两份库共用同一套表结构（差异仅在 `bucket` 允许枚举值）；连接初始化开启：`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`。只读查询走 `openExistingDb`，访问不存在的项目绝不创建空库文件。

```sql
-- 0. Schema 版本元表（便于后续演进迁移）
CREATE TABLE memory_schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 1. 常驻记忆条目主表
-- L1 库允许的 bucket: 'collaboration-preferences', 'calibration', 'active-tasks', 'workflow'
-- L2 库允许的 bucket: 'user-profile', 'collaboration-habits', 'auditor-identity'
CREATE TABLE memory_entries (
  id                 TEXT PRIMARY KEY,              -- ULID，如 'mem_01J...'
  bucket             TEXT NOT NULL,
  entry_key          TEXT NOT NULL,                 -- 规范化槽位键（kebab-case）
  title              TEXT NOT NULL,                 -- <= 40 字，一句话概括
  body               TEXT NOT NULL,                 -- <= 200 字，纯文本结论（禁止 Markdown 标题/代码块）
  extra_json         TEXT,                          -- 分区特有扩展字段（JSON，按 bucket 校验）
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'superseded', 'invalidated')),
  superseded_by_key  TEXT,                          -- 软引用：下一版的 entry_key（不存 id、无外键，允许硬删）
  invalidated_reason TEXT,
  proof_count        INTEGER NOT NULL DEFAULT 1 CHECK (proof_count >= 1),
  source_refs_json   TEXT NOT NULL,                 -- 非空 JSON 数组，强追溯指针
  origin             TEXT NOT NULL DEFAULT 'user'    -- 'user' 用户亲口确认；'worker' 工人叙述
                     CHECK (origin IN ('user', 'worker')),
  created_at         TEXT NOT NULL,                 -- ISO-8601 UTC
  updated_at         TEXT NOT NULL,                 -- ISO-8601 UTC

  CHECK (status <> 'superseded'  OR superseded_by_key IS NOT NULL),
  CHECK (status <> 'invalidated' OR invalidated_reason IS NOT NULL)
);

-- 硬约束：同一 (bucket, entry_key) 下，active 条目最多 1 条
CREATE UNIQUE INDEX idx_memory_active_slot
  ON memory_entries(bucket, entry_key)
  WHERE status = 'active';

-- 确定性渲染查询索引
CREATE INDEX idx_memory_render
  ON memory_entries(bucket, status, entry_key);

-- 2. op 审计流水表（只追加、按库只保留最新 150 条，用于排错与回放）
CREATE TABLE memory_op_log (
  op_id             TEXT PRIMARY KEY,               -- ULID
  batch_id          TEXT NOT NULL,                  -- 同一次提炼/变更批次 ID
  bucket            TEXT NOT NULL,
  op_type           TEXT NOT NULL CHECK (op_type IN ('add', 'merge', 'supersede', 'invalidate')),
  entry_key         TEXT NOT NULL,
  affected_entry_id TEXT,
  trigger_source    TEXT NOT NULL CHECK (trigger_source IN (
    'task_lifecycle', 'task_close', 'maintenance', 'l2_rollup', 'manual', 'bootstrap'
  )),
  payload_json      TEXT NOT NULL,                  -- 原始 op JSON
  before_json       TEXT,                           -- 变更前被影响条目的完整快照（硬删后还原正文）
  created_at        TEXT NOT NULL                   -- ISO-8601 UTC
);

CREATE INDEX idx_memory_op_log_lookup
  ON memory_op_log(bucket, created_at);

-- 上限：每个库（L1 项目库 / L2 全局库）只保留最新 150 条（`MAX_OP_LOG_ROWS`），
-- 每次写入（`commitBatch` / `restoreSnapshotAsActive`）与打开库时裁剪更旧的流水；
-- 历史遗留的超限库在打开时收口一次。删除的页进 freelist 复用，但不做 VACUUM 回缩。

-- 3. 增量归纳水位游标表（与条目、流水同事务推进，替代 sidecar meta.json）
-- L1 库：source_key = task_id，cursor_value = 最后成功归纳的 turn_seq（十进制字符串）
-- L2 库：source_key = project_id，cursor_value = JSON 已见 L1 entry_id / op_id 快照
CREATE TABLE memory_watermarks (
  bucket       TEXT NOT NULL,
  source_key   TEXT NOT NULL,
  cursor_value TEXT NOT NULL,
  updated_at   TEXT NOT NULL,                       -- ISO-8601 UTC
  PRIMARY KEY (bucket, source_key)
);
```

建表时由代码按库类型附加 `bucket CHECK` 约束（L1 库限定 4 个 L1 bucket，L2 库限定 3 个 L2 bucket）。

**`extra_json` 分区契约：**

| `bucket`                    | 是否必填 | JSON 结构                                                                                                                          |
| :---------------------------- | :------: | :--------------------------------------------------------------------------------------------------------------------------------- |
| `calibration`               |   必填   | `{ "wrong": "原误解", "right": "正确理解" }`；项目定位（`entry_key = project-position`）首次建档填 `wrong = "项目定位尚未成文"`，正文上限 150 字（比通用 200 更严，因为它注入三个角色） |
| `active-tasks`              |   必填   | 见下方 §6.1.1（任务章程，含路由坐标、已确认事实 `confirmed_facts`、非目标 `non_goals`、门禁类型、熔断计数与偏离模式）         |
| `workflow`                  |   必填   | `{ "role": "writer", "is_entry": true, "expected_output": "本棒产出要求", "hands_off_to": ["checker"], "max_reject_rounds": 2 }`。`entry_key = role`；整桶只由 `updateL1FromTask('workflow')` 的 LLM 归纳维护（见 §8.3） |
| `user-profile`              |   必填   | `{ "domain": "领域名", "intervention": "must_ask \| auto_decide \| info" }`                                                        |
| `collaboration-habits`      |   必填   | `{ "severity": "hard \| soft" }`                                                   |
| `collaboration-preferences` |   必填   | `{ "severity": "hard \| soft" }`                                                   |
| `auditor-identity`          |   必填   | `{ "kind": "redline \| boundary \| calibration" }`                                                                                 |

> 说明：`collaboration-habits` / `collaboration-preferences` 中仅 `severity = "hard"` 条目可被审计员作为 `REJECT` 引用条款，`soft` 仅作风格引导、禁止单独触发打回。`user-profile` 中 `intervention = "must_ask"` 直接触发灰区 `UNCERTAIN` @ 用户，`auto_decide` 授权自主决断。

**7 分区 `mission` 定义（注入 `memory-agent` 的 User 消息，防跨分区串味）：**

| 层级 | `bucket`                    | 记什么                                                                      | 禁止记什么                                                           |
| :--- | :---------------------------- | :-------------------------------------------------------------------------- | :------------------------------------------------------------------- |
| L1   | `active-tasks`              | 任务目标、进展、用户确认的事实与非目标、门禁类型、偏离模式                  | 工人自述未经用户确认的猜测、已完成/废弃任务（结单即 `invalidate`） |
| L1   | `calibration`               | 概念/术语/意图误解（以为 A，实际 B）；以及项目定位的**当前口径**（固定 `entry_key = project-position`，只留一条，改口径走 `supersede`）                                        | 代码报错踩坑、调试过程、工具用法；工人自述未经用户确认的猜测与自我评价；把项目定位写成验收标准、任务清单或技术栈罗列                                     |
| L1   | `workflow`                  | 本项目各工人角色、入口标识、产出要求、交接链路与打回上限。每次 handoff 整桶对账重建：新角色 `add`、内容变化 `supersede`、消失的角色 `invalidate`                    | 从单轮任务要求外推的流程变更（用户未明示或未确认时不得改动任何条目）；单个任务的临时状态或具体需求；未经用户确认的工人自述                                       |
| L1   | `collaboration-preferences` | 本项目独有的**协作方式**（沟通语气、确认边界、汇报流程、反馈形式）；每条一个 facet，用户明确说过（标明 `hard` / `soft`） | **项目技术要求**（技术栈/依赖/组件库/数据库与迁移/部署与容器化/缓存/代码风格与 lint/字段与接口格式/时间与日志格式/导出格式/业务规则与数值阈值/功能取舍）——归工人会话的项目知识库；跨项目通用习惯（归 L2）；一次性任务要求；工人自述；行为推测 |
| L2   | `user-profile`              | 用户亲口陈述的**描述性**事实与倾向：专长、能力边界、希望被询问还是自主决定（`must_ask` / `auto_decide` / `info`）。**写不成行为指令** | 任何可执行的行为约束（归 `collaboration-habits`，两桶互斥）；项目业务细节、技术选型、代码规范；临时情绪；推测性评价；单次行为外推 |
| L2   | `collaboration-habits`      | 跨项目通用的**可执行行为约束**与沟通风格：语气、确认流程、汇报时机、禁忌动作（标明 `hard` / `soft`）。须能写成「每次都要 / 每次都不要」；是否跨项目通用由提升时**逐条判断**，不以出现过的项目数为门槛 | 描述性倾向（归 `user-profile`，两桶互斥）；单项目专属约定（归 L1）；技术选型、代码规范、业务规则；工人自述 |
| L2   | `auditor-identity`          | 审计员硬红线、能力边界、用户 Override 后提炼的审计自省校准。必须是「我该怎么审」的规则 | 具体业务知识、项目代码事实、某次打回的具体内容；对用户技术水平的评价 |

> **`severity` 判定规则**（提示词第 12 条，防「全判 hard」）：`hard` 需同时满足「用户明确下过命令」「违反后需返工」「无合理例外」三条；任一条不满足即 `soft`；拿不准判 `soft`。理由：误判 `hard` 会让审计员据此无据打回（见 §6.1 末尾说明），代价高于误判 `soft`。
>
> **`applies_to` 已废弃**（2026-12-03）：协作约束不再区分读者，`collaboration-*` 只保留 `severity`。所有约束对 `router` / `planner` / `worker` 一体适用；旧数据由一次性清洗移除，写入闸门（`stripDeprecatedExtra`）也会确定性剥离。历史实测基线见 [test/memory.md](test/memory.md) §5.4。

#### 6.1.1 `active-tasks`（任务章程）细化契约与分权维护

`active-tasks` 同时承担项目包工头的**任务路由**与任务包工头的**偏离审计锚点**（即任务章程），`entry_key = task_id`：

- `title`（<= 40 字）：任务一句话标题。
- `body`（<= 200 字）：任务核心目标 + 当前阶段一句话进展（供项目包工头快速路由）。
- `extra_json`（必填，JSON 结构）：

```json
{
  "task_id": "t_01...",
  "topic_id": "omt_...",
  "chat_id": "oc_...",
  "root_message_id": "om_...",
  "worker_session_id": "sess_...",
  "phase": "active | reviewing | waiting_user | blocked",
  "current_agent": "writer",
  "next_step": "等待 checker 复核",
  "confirmed_facts": [
    { "id": "F1", "text": "只改 src/lark/，不改 src/domain/", "source_turn": 1, "status": "active" }
  ],
  "non_goals": ["不做本地 git merge", "不加任务级重试队列"],
  "gate_types": ["git_diff", "command_pass"],
  "counters": {
    "auto_restart": 0,
    "reject_streak": 0,
    "gate_fail_streak": 0
  },
  "deviation_patterns": []
}
```

**字段维护权分离（硬边界）：**

| 字段组                                                                                                                                                     | 维护方                                                | 约束                                                                                                                                                                                                    |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `task_id` / `topic_id` / `chat_id` / `root_message_id` / `worker_session_id` / `phase` / `current_agent` / `counters` / **`gate_types`** | **`flows/` 代码独占**                         | LLM 无权修改；建任务、每次 handoff、重开、门禁失败、结单（`invalidate`）时由代码原子更新。`gate_types` 由代码按**实际解析出的 `gates.json`** 反推（工人提出、代码校验）                                                                                                              |
| `title` / `body` / `confirmed_facts` / `non_goals` / `next_step` / `deviation_patterns`                                       | **任务会话（`planner`）经结构化增量 op 维护** | `confirmed_facts` 仅允许从**用户消息 / 人工 Override**提炼并附 `source_turn` 指针（供 `REJECT` 按 `F1/F2` 精确引用），严禁采纳工人自述写入；用户改口时旧条款标 `superseded`，不静默删除 |

#### 6.1.2 `calibration.project-position`（项目定位）

项目定位就是「这个项目是什么、走什么路线、为什么这么定」，用来让 router / planner / worker 三个角色都能读懂任务里的名词。它**不是**任务章程的一部分，也不是验收标准。

| 项 | 规则 |
| :--- | :--- |
| 位置 | L1 `calibration`，`entry_key` 固定为 `project-position`（`PROJECT_POSITION_ENTRY_KEY`） |
| 条数 | **永远只有 1 条 active**。口径变化用 `supersede` 覆盖同 key，旧条目转 `superseded`，不新增第二条 |
| `extra` | `{ "wrong": "旧口径", "right": "新口径" }`；首次建档填 `wrong = "项目定位尚未成文"` |
| 长度 | 正文 ≤ **150 字**（`PROJECT_POSITION_MAX_CHARS`，比通用 200 更严） |
| prune | **豁免**：`pruneBucket` 扫描时直接跳过该 `entry_key`（代码层，已在 `maintenance.ts` 实现） |
| 建立时机 | 初始化任务（`trigger_source = 'bootstrap'`）与用户对话后归纳；之后每次 handoff 由 `updateL1FromTask`（`calibration`）持续修正 |
| 审计边界 | 定位**永不进入** `cited_fact_ids`。`REJECT` 只能引章程的 `F*` / `NG*`，不得因「与定位不符」打回 |

为什么放在 `calibration` 而不是 `project.json`：定位会被反复微调（例如「先走 DSH」→「v0 走 Copilot」、「不做 push」→「本地合并」），这与「以为 A，实际 B」是同一种修订语义，且 `calibration` 天然对三个角色注入、自带 `supersede` 历史与审计流水。放进静态配置则每次改都要改文件、重启、重连。

### 6.2 任务原版会话库：`data/projects/<projectId>/<taskId>/raw_turn.db`

连接初始化开启：`PRAGMA journal_mode = WAL;`。表内**只追加（append-only），永不压缩、永不改写原文**；不耦合飞书消息 ID，统一从 LLM 侧记录。

```sql
-- 1. 原始对话轮次表
CREATE TABLE raw_turns (
  turn_seq         INTEGER PRIMARY KEY AUTOINCREMENT, -- 任务内单调递增轮次号（即 #t12）
  session_id       TEXT NOT NULL,                     -- 执行层 sessionId
  speaker_role     TEXT NOT NULL CHECK (speaker_role IN ('user', 'worker')),
  worker_name      TEXT,                              -- speaker_role='worker' 时填角色名，user 时 NULL
  content          TEXT NOT NULL,                     -- 原始完整文本（未经压缩）
  attachments_json TEXT NOT NULL DEFAULT '[]',        -- [{"hash":"...","filename":"...","mime":"...","size":123}]
  created_at       TEXT NOT NULL                      -- ISO-8601 UTC
);

CREATE INDEX idx_raw_turns_session
  ON raw_turns(session_id, turn_seq);

-- 2. 交接与审计决策流水表（只追加，见 architecture.md §6）
CREATE TABLE handoff_logs (
  handoff_seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        TEXT NOT NULL,                    -- 当前工人 sessionId（重开后会切换）
  from_agent        TEXT,                             -- 上一棒角色名（首轮为 NULL）
  to_agent          TEXT,                             -- 下一棒角色名（转人工/结单为 NULL）
  verdict           TEXT NOT NULL CHECK (verdict IN ('PASS', 'REJECT', 'UNCERTAIN', 'RESTART')),  -- 前三是审计三态，RESTART 属偏离处置
  action            TEXT NOT NULL,                    -- 正常流转 / 打回修改 / 偏离重开 / 人工介入 / 提议合并
  reason            TEXT NOT NULL,                    -- 结构化理由（REJECT 时必须引用任务章程中的已确认条款）
  deviation_pattern TEXT,                             -- RESTART 时记录偏离模式备忘
  gate_result_json  TEXT,                             -- 动态机械门禁执行结果（无门禁时 NULL）
  source_turn_seq   INTEGER REFERENCES raw_turns(turn_seq),
  created_at        TEXT NOT NULL                     -- ISO-8601 UTC
);

CREATE INDEX idx_handoff_logs_session
  ON handoff_logs(session_id, handoff_seq);
```

### 6.3 op 协议（TypeScript 契约）

LLM 只允许输出以下 4 个原子 op；`active-tasks` 由任务状态机代码按同一协议写入（开任务 `add`、推进 `merge`、结束 `invalidate`）。

> **当前实际格式（未收敛）：** `active-tasks.md` 现由通信层写入，每条是一条单行条目，字段为 `taskId` / `topicId` / `chatId` / `rootMessageId` / `title`，**不含** §6.1.1 目标 schema 里的 `worker_session_id` / `phase` / `confirmed_facts` / `non_goals` / `gate_types` / `counters` 等任务章程字段。待 `memory/` 与 `flows/` 落地后统一收敛到 §6.1.1。

```ts
export type MemoryScope = 'L1' | 'L2';

export type L1Bucket =
  | 'collaboration-preferences'
  | 'calibration'
  | 'active-tasks'
  | 'workflow';

export type L2Bucket =
  | 'user-profile'
  | 'collaboration-habits'
  | 'auditor-identity';

export type MemoryBucket = L1Bucket | L2Bucket;

/** 追溯指针：L1 仅指向 task_turn；L2 仅指向 l1_entry */
export type SourceRef =
  | {
      kind: 'task_turn';
      project_id: string;
      task_id: string;
      turn_seq: number;
      ts: string;
    }
  | {
      kind: 'l1_entry';
      project_id: string;
      entry_id: string;
    };

export type MemoryOp =
  | {
      op: 'add';
      bucket: MemoryBucket;
      entry_key: string;        // 正则：^[a-z0-9][a-z0-9-]{1,48}$
      title: string;            // <= 40 字
      body: string;             // <= 200 字，纯文本
      extra: Record<string, unknown>;
      source_ref: SourceRef;
      extra_source_refs?: SourceRef[]; // 同批折叠多条事实时保留其余证据
    }
  | {
      op: 'merge';
      bucket: MemoryBucket;
      entry_key: string;        // 必须命中现有 active 条目
      title?: string;           // 可选精炼
      body: string;             // 合并后的精炼全文（<= 200 字）
      extra?: Record<string, unknown>;
      source_ref: SourceRef;    // 追加进 source_refs_json（按值去重），proof_count 累加新增数
      extra_source_refs?: SourceRef[]; // dedup 合并或同批复述时保留其余证据
    }
  | {
      op: 'supersede';
      bucket: MemoryBucket;
      entry_key: string;        // 必须命中现有 active 条目；旧条标 superseded，新条沿用同 key
      title: string;
      body: string;
      extra: Record<string, unknown>;
      reason: string;           // 推翻旧认知的原因
      source_ref: SourceRef;
      extra_source_refs?: SourceRef[];
    }
  | {
      op: 'invalidate';
      bucket: MemoryBucket;
      entry_key: string;        // 必须命中现有 active 条目
      reason: string;           // 失效原因（规则废弃 / 任务完结）
      source_ref?: SourceRef;
    };

export interface MemoryOpBatch {
  scope: MemoryScope;
  project_id?: string;          // L1 必填，L2 禁止传入
  trigger_source: 'task_lifecycle' | 'task_close' | 'maintenance' | 'l2_rollup' | 'manual' | 'bootstrap';
  caller?: 'flow' | 'planner' | 'memory_agent' | 'manual'; // 缺省 'memory_agent'
  ops: MemoryOp[];              // 允许空数组（纯噪音批次仍推进水位）
}
```

### 6.4 代码层硬校验与事务规则

1. **槽位唯一与防 key 漂移**：
   - 调用 LLM 产 op 前，代码先注入当前 `bucket` 全部 `active` 条目的 `(entry_key, title, body)`。
   - `add` 命中已有 `active` 的 `entry_key` → 拒绝（必须改走 `merge` 或 `supersede`）。
   - `merge` / `supersede` / `invalidate` 未命中 `active` 的 `entry_key` → 拒绝。
   - 同批内对同一 `(bucket, entry_key)` 冲突操作（如先 `merge` 后 `invalidate` / 重复 `add`）→ 整批拒绝。
   - 重命名 `entry_key` 拆成同批 `invalidate(old_key)` + `add(new_key)`。
2. **层级与溯源校验**：
   - `scope = 'L1'`：`source_ref.kind` 必须为 `'task_turn'`，且 `project_id` 与批次一致、目标 `raw_turn.db` 中存在该 `turn_seq` 且 `source_ref.ts` 与真实 `created_at` 一致（防未来时间戳投毒）；提炼批次还需命中本批允许引用池。
   - `scope = 'L2'`：**禁止携带 `project_id`**（违者整批拒绝，不再静默忽略）；`source_ref.kind` 必须为 `'l1_entry'`，写入时校验 `data/projects/<project_id>/memory.db` 中存在该 `id`、状态为 `active` 且属于允许来源桶（分库无跨库外键，后续删项目目录不影响 L2 已落盘条目）。`dedupBucket` 在 L2 上运行时也必须遵守这条——它内部向 `commitBatch` 传递的 `project_id` 固定为 `undefined`。
3. **防格式污染、防膨胀与三方分权**：
   - `title <= 40 字`、`body <= 240 字`（按 Unicode 码点计数），禁止换行标题（`^#+ `）、三反引号代码块（`` ``` ``）、非法换行符（`\n`/`\r`/`\u2028`/`\u2029` 等）与原型污染键（`__proto__`/`constructor`/`prototype`）。**用户原文不进 `active-tasks.body`**：用户每轮发言逐字落 `raw_turn.db`（不限长度与换行）；`active-tasks.body` 建单先填单行标题占位，随后每轮由独立章程会话（`charter:<pid>/<tid>`、`charter.md`）在 `update_charter` 中结合会话上下文独立归纳当前核心目标（单行 ≤240 字，切题直接覆盖旧目标，主题明显切换时同步更新 `title`），与其余记忆桶共用同一套单行摘要硬校验（2026-12-04 收口；2026-12-08 与 `review:` 审计会话解耦）。
   - 归一化正文防重（NFKC + 剥离零宽字符 + 空白折叠 + 小写）覆盖 `add` / `merge` / `supersede` 全写操作；比较时**排除同批内即将被 `invalidate` 的槽位**（否则 dedup 的 `merge(left) + invalidate(right)` 会因合并结果与 right 当前正文相同而被整批误拒）。- **例外：`active-tasks` 与 `workflow` 不参与正文防重**（`KEY_IDENTITY_BUCKETS`）。它们的身份是显式键（`taskId` / 角色名）而不是正文：用户把同一句话再发一次会开两个任务，多个角色的占位说明正文也天然相同。2026-11-29 曾因这条误拦导致章程写入被拒，而 `flows/` 当时忽略了 `accepted: false`，最终报出与真实原因无关的 `task "..." has no charter`；现在 `commitOps` 遇到拒绝会直接抛出带 `reason` 的错误。   - `maintenance` 瘦身批次禁用 `add`，且 `dedupBucket` 禁止对 `active-tasks` 执行并受 `maxLlmCalls` 预算上限保护；`dedupBucket` 的提交被拒时必须返回 `failed + reason`，不得伪装成 `noop`。
   - `updateL1FromTask` 入口直接拒绝 `bucket = 'active-tasks'`（该分区由 `flows/` 独占维护）。否则 LLM 有输出时整批被拒、下次重试再烧一次调用；LLM 无输出时空 `ops` 分支会把未归纳的轮次错误标为已消费。
   - 调用方显式声明 `caller`（缺省 `'memory_agent'`）：`memory_agent` 禁止修改 `active-tasks`；`planner` 仅可维护非独占字段（嵌套对象键序无关深比较）；`flow` / `manual` 独占路由坐标、`phase`、`current_agent`、`counters` 及建单/结单。
4. **两阶段分离与事务执行顺序**：
   - LLM 调用与 1-by-1 去重仲裁全在事务外完成；落库时在 `BEGIN IMMEDIATE` 事务内读取最新 `active` 快照并原子执行整批 op + `memory_op_log` + `memory_watermarks` 游标推进，任一步失败整批回滚且游标绝不前移；损坏游标显式失败绝不静默归零。
   - `supersede` 先 `UPDATE` 旧条（`status = 'superseded'`, `superseded_by_key = 新条 entry_key`）释放唯一索引槽位，再 `INSERT` 新条；同 key 变迁故无需外键；新版本 `proof_count` 从本批证据数起算。
   - 同一分区的并发维护串行化：锁键为 `L1::<projectId>::<bucket>::<taskId>`（`update`）、`<scope>::<projectId|_global>::<bucket>::dedup`（瘦身）与 `L2::_global::<targetBucket>::<projectId>`（rollup），**三者互不互斥**。已有 `pending` 任务时合并提交；若当前正在 `processing`，期间新增数据在当前轮结束后自动补跑下一轮，绝不吞增量。跨锁键、跨连接的写入一致性由 `BEGIN IMMEDIATE` + 事务内读快照保证（不依赖锁键）。
   - **L2 游标语义**：`memory_watermarks.cursor_value` 存的是「本项目全部 L1 桶中仍 `active` 的 entry_id 集合」。用来源桶子集调用 rollup 时，游标仍向全量收敛，避免把其它桶的 id 删掉后引发重复送审。

### 6.5 渲染规范（内存拼装注入 + Web 面板展示）

- **不落盘 `.md`**。给 LLM 注入时由纯函数从对应 L1 / L2 `memory.db` 实时查询并拼装确定性文本；Web 面板直接读 L1 / L2 `memory.db` 渲染（可复用 DeepTutor 渲染逻辑，支持查看/编辑与手机端访问）。
- **过滤**：仅输出 `status = 'active'`。
- **排序**：`active-tasks` 按真实 UTC epoch 降序（同毫秒按 `entry_key ASC`）；其余 6 个分区按 `entry_key ASC` 固定排序。
- **判据字段显式输出**：6 个非任务桶均渲染 `extra` 判据字段（`wrong/right`、`role/hands_off_to/max_reject_rounds`、`severity`、`domain/intervention`、`kind`），确保 `hard/soft` 与 `must_ask/auto_decide` 在 prompt 中生效。
- **按消费者裁切渲染（`active-tasks`）**：
  - 注入**项目包工头（`router`）**：只渲染所有 `active` 任务的 `task_id + title + body + phase`（低 token，专供路由）。
  - 注入**任务包工头（`planner`）**：只渲染**当前任务**的 `body + confirmed_facts(F1..Fn) + non_goals + gate_types + deviation_patterns`；工人的文件改动 / 本轮完成 / 风险另由交接包的 `<worker_claims>` 段注入（不含待办）。
- **精简引用标记**：**仅 `calibration` 渲染追溯指针**（`ref:<taskId>#t<turn_seq>` / `ref:<projectId>/<entry_id>`）。
  契约/画像/工作流是约定与描述，模型只需看结论，给 ref 只增体积。判据字段（`extra`）**全部保留**，
  否则模型无法知道哪条是 `hard` 红线、哪条要求 `must_ask`。

### 6.6 归纳与维护规范（机制借鉴 `vectorize-io/hindsight`，不部署它）

针对快模型（如 `deepseek-flash`）在 L1/L2 记忆维护中易出现的漏合并、误改近似条目、重复创建与旧事实倒灌问题，`memory-agent` 与 `apply.ts` 遵循以下 5 条规范（不上 embedding，保持全量小体积常驻）：

1. **逐条事实对照判决（Per-Fact Verdict）**：
   - `memory-agent` 不直接裸吐最终 `add / merge / supersede / invalidate` 列表，而是先对每条新候选事实输出结构化对照判决：`{ about, kind, existing: [{ entry_key, existing_about, effect: "unrelated" | "repeats" | "changes" | "ends", merged_body }], adds, new }`，再由代码确定性翻译为 4 种 `MemoryOp`。
   - 强制模型先把已有条目的主语原样抄写到 `existing_about` 再与 `about` 比对，防止近似名张冠李戴。
2. **源头噪音过滤（`momentary` vs `lasting`）**：
   - 提炼阶段先判定候选事实属于 `momentary`（寒暄、单次临时调试、一次性确认）还是 `lasting`（可跨轮复用的偏好/规则/校准）；`momentary` 直接丢弃不入库。
3. **两道防重护栏 + 保守 1-by-1 去重仲裁**：
   - 代码层（`apply.ts`）拦截归一化文本与已有 `active` 条目或同批 `merge` 结果完全一致的重复 `add`。
   - `maintenance` 瘦身合并近重复条目时，采用聚焦 1-by-1 JSON 仲裁（`merge` / `keep`，解析失败默认 `keep`），明文禁止合并**数字、否定词、命名实体或适用条件不同**的条目。
4. **改口只写当前值 + 时间戳防倒灌**：
   - 状态变更或改口时，`merged_body` **只写当前生效的新值**，不写「现为 X；此前为 Y」。旧值由 `supersede` 后的旧条目（`superseded` 状态、不再注入）与 `memory_op_log.before_json` 完整保留；正文重复只会让长度随改口次数累积，撞 200 字上限后改口写入被拒 —— 比丢历史更糟。
   - 写入校验禁止旧 `turn_seq` / 更早时间戳的来源覆盖 `updated_at` 更新的 `active` 条目。
5. **按分区配置 `mission` + 容量水位放 User 消息（保 KV Cache）**：
   - 通用归纳规则放静态 System 前缀；各 `bucket` 的专属 `mission`（记什么 / 禁止记什么）与当前容量水位提示（如 `28/30` 触发优先合并或淘汰）放当轮 User 输入，避免打断前缀缓存。
   - **判据字段随条目一并投影**（`renderEntryLine`，`src/agents/memory-agent.ts`）：每条 existing 条目除 `key | title | body` 外，还带 `extra` 的判据键（`wrong/right`、`role/is_entry/expected_output/hands_off_to/max_reject_rounds`、`domain/intervention`、`severity`、`kind`）与 `updated_at`。
     不投影的话 §6.6 #3 的「severity / intervention 不同必判 keep」、§8.3 的 workflow 对账、#4 的「旧事实不得覆盖新认知」都没有判定依据，规则形同虚设。
     走**代码投影**而不是放开 DB 读取：`memory` 角色 `mode: "empty"` 下没有 SQLite 工具（内建只有 `view`/`glob`/`grep` 等，`view` 读 `.db` 只会拿到二进制），放开 `powershell` 等于把任意命令执行交给一个纯文本判决角色。
   - **候选事实行带 `ts`**（`renderCandidates`）：与 existing 行的 `updated_at` 对齐，模型才能判断「候选是否早于已有认知」并落实 §6.6 #4 的防倒灌规则；代码层 `checkNotOlderThanExisting` 仍作硬兜底。

## 7. 维护点、硬删与未确认

### 7.1 维护点（事件驱动，不用定时器）

三个维护函数都是**幂等**的（只处理水位之后的增量），所以「多触发无害、漏触发下次补」。触发策略因此不需要精确，只需要覆盖面。

| # | 事件 | 动作 | 分区 | 幂等依据 |
| :- | :--- | :--- | :--- | :--- |
| 1 | 每次 handoff 成功后 | `updateL1FromTask` × 3；`workflow` 那一路由 LLM 归纳（角色消失需模型给出 `invalidate`） | `calibration` / `collaboration-preferences` / `workflow` | L1 水位 = 最后归纳的 `turn_seq` |
| 2 | 任务结单 | `closeTask` 原子 `invalidate` 该 `active-tasks` 条目，**紧接着硬删该桶失效条目**（invalidate → purge 同一次调用内完成） | `active-tasks` | 状态机，非 LLM；重复结单被 `apply.ts` 判 `accepted:false` 但不报错，purge 仍清残留 |
| 3 | 任务结单（兜底） | 再做一次 #1，消费结单前最后几轮 | 同 #1 | 同 #1 |
| 4 | 每次 `update` **之前** | 先 `rollupL1ToL2`，使本次归纳的 `globalEntries` 尽量非空 | L2 对应桶 | L2 水位 = 已见 L1 entry_id 集合 |
| 5 | #1 返回后 | `active` 数 ≥ 软上限 30 → `dedupBucket`；**L1 三个桶与 L2 三个桶都跑**（L2 批次不带 `project_id`） | 该桶 | 见 §7.4，dedup 本身不幂等 |
| 6 | 打开项目（进程启动） | 扫全项目 × 全桶水位，补跑 #1 / #4，并跑 `reconcileL2Orphans` → 硬删三个 L1 桶的失效条目 | 全量 | 同一套水位；崩溃/断电残留只有这里能收 |
| 7 | Web 面板 | `manual` | 任意 | 同 #1 |
| 8 | 每次 `purgeInactive` 之前 | 先 `reconcileL2Orphans`，否则 L2 会保留「源已死但自身 active」的条目 | L2 | 纯代码判定 |
| 9 | 新建项目、bot 被拉进群（`botAdded`） | 写 `project.json.larkChatId` → 建初始化任务（`trigger_source = 'bootstrap'`）；初始化任务期间同样每轮 handoff 跑 #1 | `calibration`（`project-position`）/ `workflow` / `collaboration-preferences` | 任务内轮次水位；重复事件由 `dedup` 拦住 |

**#6 是「保证触发」的真正答案**：#3 是唯一不依赖重启的兜底，#6 保证即使 #3 漏了，重启后也会收敛。**#8 的次序不能颠倒** —— 先 reconcile 再 purge，否则 L2 条目会失去判定依据。

**硬删覆盖的桶**（`L1_PURGE_BUCKETS`，`flows/memory-port.ts`）：`active-tasks` / `calibration` / `collaboration-preferences`。`workflow` **不在此列** —— 它整桶对账重建，失效条目由重建路径自行消化，且重建需要旧条目做对照，提前硬删会丢掉对照基准。

**并发安全**：同一 `(scope, project, bucket, key)` 的并发提交由 `enqueueForBucket` 串行化 + pending 合并。

**接线状态（2026-11-30 校正，2026-12-01 补齐硬删）**：上表 1–8 已有生产调用方 —— #1/#5 由 `flows/inbound.ts` 调 `maintenance.afterHandoff`，**四个出口都调**（`PASS + 有下一棒` / `UNCERTAIN` / 熔断触顶 / 停滞止损 / 转人工等待）；2026-11-30 之前只有第一条路调，其余裸 `return`，导致初始化任务每轮都判 `UNCERTAIN` 时 `project-position` 永远归纳不出来、项目卡死在初始化闸门里。#2/#3 由 `flows/merge-decision.ts` 在结单前调 `maintenance.onClose`（先补归纳再 `closeTask`），初始化任务的自动结单同样经 `onClose`；#4/#5/#8 在 `flows/memory-port.ts` 的 `maintainAfterHandoff` / `maintainOnClose` 内部固定顺序执行；#6 由 `flows/index.ts` 的 `startup()` 调 `maintenance.onStartup`。**#7（面板手动触发）仍无入口**。

**2026-12-01 补齐的硬删接线**：`closeTask` 在 `invalidate` 之后立刻 `purgeInactive` 该桶（#2 的 purge 不再滞后一轮）；`maintainOnClose` 与 `maintainOnStartup` 都按 `L1_PURGE_BUCKETS` 硬删三个桶，不再只清 `active-tasks`；`maintainAfterHandoff` 对 L2 三个桶也跑 `dedupBucket`。此前 `calibration` / `collaboration-preferences` 的失效条目从不物理删除，与 §7.2「失效即硬删」的口径不符。#9（初始化任务）已实现：由 `flows/inbound.ts` 的闸门在**第一条普通消息**上建单（`onBotAdded` 只回一句、不建任务），2026-11-29 已有离线用例（`tests/flows/bootstrap.test.ts`），**尚未真机验证**。

### 7.2 硬删策略

- `purgeInactive(scope, { projectId?, bucket?, vacuum? })`：物理 `DELETE` 所有非 `active` 条目，无时间窗。`VACUUM` 只在显式传 `vacuum: true` 且确实删到行时执行；db 不存在时返回 `{deleted: 0}` 不报错。
- **调用点**（`flows/memory-port.ts`）：`closeTask`（`invalidate` 之后立刻 purge 该桶）、`maintainOnClose`（reconcile 之后按 `L1_PURGE_BUCKETS` 逐桶 purge）、`maintainOnStartup`（同上）。三处都先 `reconcileL2Orphans` 再 purge，次序不可颠倒。
- 正文可还原：`memory_op_log.before_json` 存变更前条目完整快照（`add` 为 `null`）。
- **还原窗口只有最近 150 条流水**（2026-12-07 定：流水再多只占空间）：`before_json` 随旧流水一起被裁掉，跨越 150 条流水的驳回回退拿不到快照，该条目保持原状态不自动恢复。
- 代价（已接受）：`getEntryHistoryChain` 的演进链会断裂，追溯改走 `memory_op_log`；L2 的 `l1_entry` 证据指针可能指向已删条目 —— 这与「删项目目录」的既有后果同质。
- 因此 `superseded_by` 由 id 外键改为 `superseded_by_key` 软引用；schema v1 → v2 自动迁移（`initializeMemoryDb` 内重建表）。

### 7.3 L1 → L2 的「减」通道

`reconcileL2Orphans()`（纯代码、零 LLM）：一条 L2 条目的**全部** `l1_entry` 证据都不可解析或非 `active` 时，整条 `invalidate`；部分证据失效不动（保守）。补上了「rollup 只增不减」的缺口。

**「不可解析」的两档口径（2026-12-01 补齐）**：

| L1 证据查不到时 | 判定 | 理由 |
| --- | --- | --- |
| 该项目 `memory.db` **已不存在**（`hasProjectDb` 为假，项目被删） | **不可解析** → 可失效 | 源库整体消失，L2 条目已无任何依据，留着就是永久孤儿 |
| 库还在、`entry_id` 查不到，但 `memory_op_log` 里有它的 `invalidate` 记录且原因带 `PROMOTION_INVALIDATION_PREFIX` | **视为活着** | 只是被提升后清理掉了，L2 那份就是要保留的 |
| 库还在、`entry_id` 查不到，`op_log` 的失效原因是其它 | **可失效** | 真的被废弃 / 淘汰了，证据已死 |
| 库还在、`entry_id` 查不到，`op_log` 里没有任何失效记录（手工改库 / 旧数据） | **保守跳过** | 无从判断，宁可漏杀不可错杀 |

判定只用 `hasProjectDb` 看文件是否存在（**不创建目录、不建空库**），并用 `findLastInvalidationReason`
从 `memory_op_log` 还原失效原因 —— 这张表只追加（每库保留最新 150 条）、**不随 `purgeInactive` 消失**，是区分
「提升后清理」与「真废弃」的唯一依据（2026-12-01 补齐：此前一律保守跳过，导致 L2 在正常路径下永远清不掉）。
失效记录若已被 150 条上限裁掉，该档判定退化为「保守跳过」，属可接受代价。

### 7.4 提交隔离与预算

- **提交隔离**（`commitWithIsolation`）：整批原子优先；被拒且 op > 1 条时逐条提交，坏 op 记入 `isolatedFailures` 并单独丢弃，其余落库，水位照常推进。**整批原子与「不被一条坏 op 永久卡住」不可兼得，选择后者。**
  - **接入范围（2026-12-01 校验）**：`updateL1FromTask`、`rollupL1ToL2`、`reconcileL2Orphans`、`pruneBucket` 走隔离。
  - **`dedupBucket` 刻意不接**：它的两个 op 是 `merge(left)` + `invalidate(right)`，**语义上必须同生同灭**。隔离后会变成「merge 失败但 invalidate 成功」→ 右边那条被删而内容没并进左边，**真数据丢失**。所以这里保持整批原子，被拒的对记入 `askedDedupPairs` 不再重问（避免无限重烧），失败原因经 `rejectedReasons` 上报。
  - **rollup 为什么必须接**：整批回滚会把水位一起回滚，下一轮又拿到同一批候选、模型大概率再给同一条坏 op ⇒ 该项目的提升永久卡死。现在坏 op 单独丢弃并出现在 `isolatedFailures` 里，其余照常落库、水位照常推进。
- **L2 合并的存量引用**（`CommitBatchOptions.trustStoredL1Refs`）：`dedupBucket` 合并时把条目里**已有的** `source_refs` 原样搬到结果上，这不是新声明的证据，因此不再重验 `l1_entry` 的存在性 / `active` / 来源桶。
  - 不放开就是真 bug：`collaboration-preferences` → `collaboration-habits` 提升后 L1 源条目被标 `promoted to L2` 并硬删，于是该桶每个合并都被 `L2 source_ref ... is not active` 整批拒绝，**去重永远生效不了**（`MEM-L2REF-01` 覆盖）。
  - 边界：只影响维护性合并；`add` / `supersede` 等新写入仍走完整强校验（`MEM-L2REF-02`）。
- **`applies_to` 已废弃**（2026-12-03）：协作约束一律对读者全量适用，`collaboration-*` 只保留 `severity`。写入闸门（`apply.ts` 的 `stripDeprecatedExtra`）确定性剥离旧字段，`maintenance.normalizeBatch` 同步清理，合并时只取更严格 `severity`。
- **预算**：`updateL1FromTask` 新增 `maxLlmCalls`（默认 50）；耗尽时返回 `status: 'partial'`，水位停在已消费批次，剩余轮次留待下次触发。
- **同批同槽冲突**（`verdict.ts`）：同一 fact 既判 `repeats` 又给同名 `new` → 只并证据不覆盖；同批多条事实各自新建同名条目 → 后胜前。两种都不再触发整批拒绝。
- **工人自述**：工人轮次可作为项目事实与工作流的上下文，但未经用户确认的猜测不得入库。若用户在下一轮以「可以」「确认」「对」「大概对了」等短句明确确认工人紧邻上一轮提出的具体方案（工作流**或**项目定位等 `project-memory` 事实），归纳时必须同时提供两轮上下文 —— 维护批次是逐轮触发的，工人方案轮那一批（纯工人轮）不进 LLM，代码据此在用户短确认批次里补入紧邻工人轮（`maintenance.confirmedPriorContext`）；`workflow` op 的来源指针指向用户确认轮次。初始化任务（`trigger_source = 'bootstrap'`）期间纯工人轮批次同样要归纳，否则只出现在工人轮里的定位会被水位越过、永远补不回来。

### 7.5 未确认 / 待讨论

- **pruning（低价值淘汰）的适用范围与提问方式：已定（2026-11-28）**。只用于 `calibration`；`collaboration-*` / `user-profile` / `auditor-identity` 等契约画像桶一律拒绝（没有「过期」维度），`workflow` 也拒绝（整桶对账重建），`calibration` 里的 `project-position` 代码层直接豁免。问法是桶专属的（「这条误解是否已被后续对话推翻或细化」），**禁止**问「还有没有价值」。触发：`calibration` 的 `active` 数达软上限时，在 `maintainAfterHandoff` 里跟 dedup 同一时机自动跑一次；手动入口只在 `Flows.pruneBucket`（面板/运维），**不提供聊天指令**。
  - 已修的历史缺陷：提示词要求模型输出 `prune`，而 `verdict.parsePruneDecision` 只认 `invalidate` ⇒ 淘汰永远静默不生效。现两处统一为 `invalidate`（解析器同时兼容 `prune` 别名）。
- 多主题轮次的候选粒度（一轮 = 一候选 vs 一轮拆多事实）：**待定**。现状：`runUpdateL1Once` 把每个 turn 映射成一个 `CandidateFact`（`fact_id = F<turnSeq>`），单轮文本按 `maxTurnChars`（默认 4000 字）截断；一轮里若包含两个长期事实，只能靠判决里的 `new[]` 数组拆成多条，模型看不到「拆几块」的显式指令。要彻底改需要额外一次分段调用。
- 契约类桶的机制适配（如 `formatCapacityHint` 里的「淘汰」措辞）：**待定**。
- 渲染的跨桶总量上限（`planner` 可见 7 桶 × 30 条）：**待定，已量化**。实测（`renderMemoryForRole`，标题 40 + 正文 200 字满编）：`planner` 10 条/桶 = 17,891 字，**30 条/桶 = 52,419 字**，50 条/桶 = 86,779 字（`worker` 约为其 1/2，`router` 约 2/3）。`bucketSoftLimit = 30` 只触发 dedup、不封顶，因此理论上可达 5 万字级别，而交接包还要叠加章程、工人产出（≤3000 字）与角色块。可选修法：渲染层按桶优先级设总字数预算（如 12,000 字）超出就从最不关键的桶整条裁切并标注「已截断」；或在 §8.2 的「用户来源不淘汰」上叠加每桶硬上限。
- ~~去重的跨次记忆（`keptPairs` 每次调用重置）~~ —— **已做（2026-12-01）**：改为按 `(scope, projectId, bucket)` 跨调用记忆，见 §7.6。
- ~~`dedupBucket` / `rollup` 尚未接入 `commitWithIsolation`~~ —— **已校验（2026-12-01）**：`rollupL1ToL2` 已接入（`MEM-ROLLUP-ISO-01`）；`dedupBucket` 确认**不应**接入（`merge` + `invalidate` 必须原子），改用 `trustStoredL1Refs` 修掉根因，见 §7.4。

### 7.6 已知取舍（不是缺陷，但要知道）

- **每桶独立水位**：同一段对话会被 3 个 L1 桶各送审一次，LLM 成本约 3x。换来的是每桶 prompt 只带本桶 `active` 条目，判决更准。**有意保留。**
- **两条时间轴**：`add` / `supersede` 的 `createdAt` 取来源轮次时间，`invalidate` 的 `updatedAt` 取墙钟时间；`active-tasks` 按 `updatedAt` 排序、历史链按 `createdAt` 排序，两者不可直接比较。
- **渲染只给 1 条指针**：`formatCompactRef` 只输出最新一条 `ref:`，`proof_count` 可能远大于 1；要全量证据得读库。
- **去重覆盖**：`dedupBucket` 的「已问过的对」按 `(scope, projectId, bucket)` **跨调用记忆**（`askedDedupPairs`，2026-12-01）。此前它是单次调用的局部变量，于是每次从 `i=0` 重问前段对：30 条桶（435 对）在 `maxLlmCalls` 默认 50 下一次只覆盖约 11%，且**后段永远轮不到**。现在每次调用从上次停下的位置往后推进，`ceil(对数/预算)` 次调用即可全覆盖，全部问过之后不再烧调用。`isObviousKeep` 仍把「结构化上必然不同」的对前移到代码层；合并成功后清掉涉及该两条的记录（正文已变，旧 `keep` 结论不再可信），单桶集合超过 5000 对时整桶重来。进程重启后清空 = 再问一遍。
- **记忆归纳用一次性会话**（2026-12-01）：每次 `consolidate` / `dedup` / `prune` 都是新会话（`ephemeral`），不累积历史。换来独立上下文与可控 token（Copilot 会每轮全量重发历史，累积会让成本二次方增长）；代价是失去跨调用 prefix cache，每轮重新付一次静态前缀。
- **L2 提升不改调用次数**：提升口径改成「逐条判断是否跨项目通用」后，仍复用 `rollupL1ToL2` 既有的一次 `consolidate`，候选本身就是一条 L1 条目，不额外增加 LLM 调用。

## 8. 来源分区与体积上限（2026-11-26 定稿）

### 8.1 `origin`：谁能被淘汰

条目新增 `origin` 字段（schema v3）：

- L1：继承 `CandidateFact.speakerRole`（`worker` 轮次产出的条目为 `worker`）。
- L2：继承其 L1 证据的 `origin`（`rollup` 时映射为候选的 `speakerRole`）。
- 合并方向保守：已有 `user` 或本批证据含 `user` → 保持 `user`，不降级。

### 8.2 契约/画像桶：用户来源永不淘汰

4 个桶：`collaboration-habits`、`collaboration-preferences`、`user-profile`、`auditor-identity`。

| 来源 | 是否受限 | 说明 |
| :--- | :--- | :--- |
| `user` | **不限条数、永不淘汰** | 「必须讲中文」这类约定不会因为久未提及而失效 |
| `worker` | **每桶上限 10 条**（`L2_WORKER_ENTRY_LIMIT`） | 超出按 `hard` 优先 → `proof_count` 降序 → `updated_at` 降序保留，其余失效后硬删 |

总长度 = 用户条目数 + 10，不设其他上限。执行点：`SqliteMemoryStore.enforceWorkerBound`，由 `rollupL1ToL2` 完成后调用；渲染层 `applyL2WorkerLimit` 是同序的安全网。

### 8.3 `workflow`：每次 handoff 由 LLM 归纳维护

`workflow` 是**固定的一组条目**，不是「只增不删」的历史。每次 handoff 后由 `updateL1FromTask`（`bucket = 'workflow'`）参与归纳，口径固定为：

| 情况 | op |
| :--- | :--- |
| 新角色 | `add` |
| 已有角色但内容变了 | `supersede` |
| 角色已不存在 | `invalidate` |
| 内容完全未变 | 不产 op（`updated_at` 不动） |

**只有一条写入路径：`memory-agent` 常规归纳（LLM）。**

| 路径 | 状态 |
| :--- | :--- |
| `memory-agent` 常规归纳（LLM） | **唯一路径**。初始化任务、后续用户明示调整全走它 |
| `planWorkflowRebuild`（纯代码对账） | **已废弃**（用户 2026-11-28）。当初存在的原因只是 LLM 归纳还没落地 |

整个 `ops` 必须放进**同一批次**提交，由 `apply.ts` 的单事务语义保证「要么批量生效，要么一条不动」。

> ⚠️ **废弃对账的代价（写清楚，不是没意识到）**：角色消失不再有代码保底，必须靠模型归纳出 `invalidate`；Web 面板将来的「整桶编辑」需要自己组 op（目前面板只读，未受影响）。换来的是：`workflow` 只剩一条能听懂用户自然语言的写入通道，不再出现「代码建的条目与 LLM 建的条目打架」。

**防抖硬约束**：只能依据用户**明示或明确确认**的流程调整归纳。用户某轮只说「这次先让 checker 看完再动手」，属单轮任务要求，不得改写 `expected_output` 或 `hands_off_to`。工人先提出具体方案、用户紧接着以「可以」「确认」「对」「没问题」等短句确认时，视为用户确立该方案；短确认只有在与紧邻的工人方案一并提供给归纳器时才成立，来源指针必须指向用户确认轮次。未经确认的工人自述仍不得入库。

**无默认工作流的场景**：新建项目的初始化任务由 `buildCreateTaskOps({ bootstrap: true })` 生成一条占位条目（`role = 'worker'`、`is_entry = true`、`hands_off_to` 自指、`max_reject_rounds = 0`、`expected_output` = 固定剧本 `BOOTSTRAP_SCRIPT`），用户确认后再被真实定义取代。这条默认条目由 `flows/` 组一条普通 `add` 写入，不经对账函数。自指只表示「下一轮仍是同一角色」，不改变「审计在 planner 会话」的隔离。

### 8.4 每轮新建预算

`DEFAULT_MAX_ADDS_PER_CALL = 5`。`capAddsPerCall` 只截断 `add`，`merge/supersede/invalidate` 不占预算。L1 与 L2 的 `consolidate` 都受此约束。

### 8.5 pruning 的适用范围

| bucket | 可 prune | 问法 |
| :--- | :-: | :--- |
| `active-tasks` | 否 | 结单即 `invalidate`（状态机，代码执行） |
| `calibration` | 是（**跳过 `project-position`**） | 「这条误解是否已被后续对话推翻或细化？」 |
| `workflow` | 否 | 角色消失由 LLM 归纳出 `invalidate`；`planWorkflowRebuild` 已废弃（2026-11-28） |
| 契约/画像 4 桶 | **否** | 入口直接拒绝：不存在「价值」维度，问它只会全 keep 或误删 |

`pruneBucket` 通过可选端口方法 `adjudicatePrune` 调用 LLM；端口未实现时显式返回 `failed`，不伪装 `noop`。问法是桶专属的，**禁止**使用「是否还有复用价值」这类通用问法。

### 8.6 项目层避重与 L2 跨桶互斥

**项目层避重**：L1 `collaboration-preferences` 归纳时会把 L2 `collaboration-habits` 的 `active` 条目作为 `globalEntries` 一并送审，提示词要求「语义等价则不在本项目重复建条」。

**L2 跨桶互斥**（两个桶不得记同一件事）：

| bucket | 只收什么 | 判据 |
| :--- | :--- | :--- |
| `collaboration-habits` | 可执行行为约束 | 能改写成「每次都要 / 每次都不要」的祈使句 |
| `user-profile` | 描述性事实与倾向 | 写不成行为指令 |

例：「最小实现优先」能写成「每次都不要提前抽象」→ 只进 habits，profile 不得重复。

### 8.7 L1/L2 双份：已修复

**机制**：`rollupL1ToL2` 成功后，被 L2 条目实际引用的 L1 源条目会被 `invalidate`，`invalidated_reason` 以 `PROMOTION_INVALIDATION_PREFIX`（`"promoted to L2 "`）开头。于是只剩 L2 那一份继续渲染。

> **只对「读者集合被覆盖」的路径生效**（`promotionCoversReaders`，`src/memory/maintenance.ts`）：
> 只有看得到源桶的角色**都**看得到目标 L2 桶时才失效。`collaboration-preferences` → `collaboration-habits` 满足；
> `calibration` → `user-profile` / `auditor-identity` 不满足（两个 L2 桶只对 `planner` 可见），
> 失效会让 `router` / `worker` 永久丢掉这条校准，命中 `project-position` 时还会把项目打回初始化闸门。

**两项关键约束**：

1. 只失效**本次送审且确实被 L2 引用了**的 L1 条目；判 `unrelated` / `momentary` 的不动。
2. `reconcileL2Orphans` 把带该前缀的失效视为「活着」（它就是要保留的那份）；对**已物理删除**的 L1 引用，改用 `memory_op_log` 里的失效原因判定（带前缀 = 提升后清理、其它原因 = 真废弃、无记录 = 保守跳过，见 §7.3）。

**实测**（6 个会话，`tests/live/memory-growth-probe.ts`）：

| 会话 | L1 `collaboration-preferences` | L2 `collaboration-habits` |
| :--- | :-: | :-: |
| 1 | 2 | 0 |
| 2 | **0**（提升后失效 2） | 2 |
| 3–6 | 1 | 3 → **5**（每次提升后失效 1） |

L1 不再累积，双份消失。渲染全文 1021 字符（≈511 token）。

## 9. v3（DSH）待验证项

v0 走 Copilot CLI，不阻塞当前开发：

- 常驻记忆在 DSH `sdk` 下的最佳 prompt 注入位（保 prefix cache）：**未验证**。
- DSH 的能力面控制（profile / bundle）能否等价于 per-role `availableTools`：**未验证**。
