# 记忆系统

参考 `HKUDS/DeepTutor` 的结构与写法。状态：设计期（底层 Schema 已定稿，维护触发时机待定）。

> **实现状态：** 记忆层代码（`src/memory/`、`src/session/`）未实现，本文件描述的是目标设计。唯一例外：通信层为了能在重启后恢复话题绑定，已直接把绑定写入 L1 `data/projects/<id>/memory/active-tasks.md`（见 [framework.md](framework.md) §4.3 `topic-binding-file.ts`）。这是**临时落盘**，与下面第 1 条原则（不落盘 `.md`）冲突；等 `memory/` 的 op 通道落地后应收敛为 `active-tasks` 的 `add` / `merge` / `invalidate` op。

## 1. 三条硬原则

1. **LLM 只提交结构化 op，SQLite 为唯一真源，渲染由代码确定性完成（不落盘 `.md`）。**
   op 集合里没有「改写文档」动作；注入 prompt 时在内存中确定性拼装文本，人工查看与编辑交给 Web 面板（可复用 DeepTutor 渲染逻辑，支持手机端）。
2. **浓缩必然失真，每条记忆都要能指回原始记录。**
   拿不准就按指针下钻到未压缩的原版会话核对，不信摘要。
3. **记忆必须小到能整份塞进 prompt。**
   体积靠「单条硬限 + 原地合并去重 + 定期瘦身」压，**不靠时间衰减或丢弃旧条目**；不上 embedding。冲突旧值标 `superseded`，失效条目标 `invalidated`，主表永不物理删除。

## 2. 与 Hindsight 的职责边界

| 层级       | 常驻记忆（SQLite） | Hindsight                        | 分工                         |
| :--------- | :----------------- | :------------------------------- | :--------------------------- |
| 项目包工头 | 按注入边界读取     | **关闭**                   | 协作契约与任务路由           |
| 任务包工头 | 按注入边界读取     | **关闭**                   | 接线、派活与独立审计         |
| 工人       | 按注入边界读取     | **开启**（独占 repo bank） | 代码历史、模块结构与工程经验 |

- 已移除原 L1「已完成任务」流水记忆：项目/任务包工头不需要，工人侧历史由 Hindsight 维护。
- 隔离方式：v0（Copilot CLI）通过每角色独立 `COPILOT_HOME` 实现插件/MCP 隔离，包工头侧不加载 Hindsight 插件（见 [harness-capabilities.md](harness-capabilities.md) §4）；v3 接入 DSH 时改用独立 DSH profile + `HINDSIGHT_CONFIG` 禁用配置（DSH 侧实机效果 **未验证**）。

## 3. 两层分区与上下文注入边界

### L2 · 全局层（跨项目，3 个分区）

| `bucket`               | 中文名         |  项目包工头  |  任务包工头  |     工人     |
| :----------------------- | :------------- | :----------: | :----------: | :----------: |
| `user-profile`         | 用户画像       |      否      | **是** |      否      |
| `auditor-identity`     | 审计者自我形象 |      否      | **是** |      否      |
| `collaboration-habits` | 全局协作习惯   | **是** | **是** | **是** |

### L1 · 项目层（每项目一套，4 个分区）

| `bucket`                    | 中文名         | 说明                                                                           |  项目包工头  |  任务包工头  |     工人     |
| :---------------------------- | :------------- | :----------------------------------------------------------------------------- | :----------: | :----------: | :----------: |
| `collaboration-preferences` | 项目协作习惯   | 用户与该项目之间的独有约定                                                     | **是** | **是** | **是** |
| `active-tasks`              | 当前活跃任务   | **任务章程 `task-charter`**（每条任务一份）：目标 + 已确认条款清单 + 当前阶段 / 下一棒。**双用途** —— ①项目包工头据它判定新任务 vs 并入旧任务、并决定下一棒；②任务包工头据它做审计的逐条条款对照。工人的「本任务条款」经交接包注入，不读整个分区。字段级设计已定稿（见 §6.1.1）                           | **是** | **是** |      否      |
| `calibration`               | 项目的理解校准 | 记**理解偏差**，不是踩坑（例：以为是自然界的石头，实际是石头扫地机器人） | **是** | **是** | **是** |
| `workflow`                  | 项目工作流定义 | 有几个 agent、各自职责、交接链路                                               |      否      | **是** |      否      |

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
data/
├── memory.db                            # L2 全局记忆真源（3 个分区 + op 审计流水）
└── projects/
    └── <projectId>/
        ├── memory.db                    # L1 项目记忆真源（4 个分区 + op 审计流水）
        └── <taskId>/
            ├── raw_turn.db              # 本次任务原版会话（不压缩，只追加）
            ├── worktree/                # 该任务的 git worktree
            └── attachfile/              # 原始会话附件（按内容 hash 命名）
                └── <hash>
```

## 6. 常驻层结构化 Schema

### 6.1 常驻记忆库：`data/memory.db`（L2）与 `data/projects/<projectId>/memory.db`（L1）

两份库共用同一套表结构（差异仅在 `bucket` 允许枚举值）；连接初始化开启：`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`。

```sql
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
  superseded_by      TEXT REFERENCES memory_entries(id) DEFERRABLE INITIALLY DEFERRED,
  invalidated_reason TEXT,
  proof_count        INTEGER NOT NULL DEFAULT 1 CHECK (proof_count >= 1),
  source_refs_json   TEXT NOT NULL,                 -- 非空 JSON 数组，强追溯指针
  created_at         TEXT NOT NULL,                 -- ISO-8601 UTC
  updated_at         TEXT NOT NULL,                 -- ISO-8601 UTC

  CHECK (status <> 'superseded'  OR superseded_by IS NOT NULL),
  CHECK (status <> 'invalidated' OR invalidated_reason IS NOT NULL)
);

-- 硬约束：同一 (bucket, entry_key) 下，active 条目最多 1 条
CREATE UNIQUE INDEX idx_memory_active_slot
  ON memory_entries(bucket, entry_key)
  WHERE status = 'active';

-- 确定性渲染查询索引
CREATE INDEX idx_memory_render
  ON memory_entries(bucket, status, entry_key);

-- 2. op 审计流水表（只追加，用于排错与回放）
CREATE TABLE memory_op_log (
  op_id             TEXT PRIMARY KEY,               -- ULID
  batch_id          TEXT NOT NULL,                  -- 同一次提炼/变更批次 ID
  bucket            TEXT NOT NULL,
  op_type           TEXT NOT NULL CHECK (op_type IN ('add', 'merge', 'supersede', 'invalidate')),
  entry_key         TEXT NOT NULL,
  affected_entry_id TEXT,
  trigger_source    TEXT NOT NULL CHECK (trigger_source IN (
    'task_lifecycle', 'task_close', 'maintenance', 'l2_rollup', 'manual'
  )),
  payload_json      TEXT NOT NULL,                  -- 原始 op JSON
  created_at        TEXT NOT NULL                   -- ISO-8601 UTC
);

CREATE INDEX idx_memory_op_log_lookup
  ON memory_op_log(bucket, created_at);
```

建表时由代码按库类型附加 `bucket CHECK` 约束（L1 库限定 4 个 L1 bucket，L2 库限定 3 个 L2 bucket）。

**`extra_json` 分区契约：**

| `bucket` | 是否必填 | JSON 结构 |
| :--- | :---: | :--- |
| `calibration` | 必填 | `{ "wrong": "原误解", "right": "正确理解" }` |
| `active-tasks` | 必填 | 见下方 §6.1.1（任务章程，含路由坐标、已确认事实 `confirmed_facts`、非目标 `non_goals`、门禁类型、熔断计数与偏离模式） |
| `workflow` | 必填 | `{ "role": "writer", "is_entry": true, "expected_output": "本棒产出要求", "hands_off_to": ["checker"], "max_reject_rounds": 2 }` |
| `user-profile` | 必填 | `{ "domain": "领域名", "intervention": "must_ask \| auto_decide \| info" }` |
| `collaboration-habits` | 必填 | `{ "severity": "hard \| soft", "applies_to": ["router", "planner", "worker"] }` |
| `collaboration-preferences` | 必填 | `{ "severity": "hard \| soft", "applies_to": ["router", "planner", "worker"] }` |
| `auditor-identity` | 必填 | `{ "kind": "redline \| boundary \| calibration" }` |

> 说明：`collaboration-habits` / `collaboration-preferences` 中仅 `severity = "hard"` 条目可被审计员作为 `REJECT` 引用条款，`soft` 仅作风格引导、禁止单独触发打回。`user-profile` 中 `intervention = "must_ask"` 直接触发灰区 `UNCERTAIN` @ 用户，`auto_decide` 授权自主决断。

**7 分区 `mission` 定义（注入 `memory-agent` 的 User 消息，防跨分区串味）：**

| 层级 | `bucket` | 记什么 | 禁止记什么 |
| :--- | :--- | :--- | :--- |
| L1 | `active-tasks` | 任务目标、进展、用户确认的事实与非目标、门禁类型、偏离模式 | 工人自述未经用户确认的猜测、已完成/废弃任务（结单即 `invalidate`） |
| L1 | `calibration` | 概念/术语/意图误解（以为 A，实际 B） | 代码报错踩坑、调试过程、工具用法（归 Hindsight） |
| L1 | `workflow` | 本项目各工人角色、入口标识、产出要求、交接链路与打回上限 | 单个任务的临时状态或具体需求 |
| L1 | `collaboration-preferences` | 仅适用于本项目的独有协作约定（标明 `hard` / `soft`） | 跨项目通用习惯（归 L2）、一次性任务要求 |
| L2 | `user-profile` | 用户跨项目的能力边界、决策偏好（`must_ask` / `auto_decide` / `info`） | 单个项目的业务细节或一次性情绪 |
| L2 | `collaboration-habits` | 跨项目通用的协作硬红线与沟通风格（标明 `hard` / `soft`） | 单项目专属约定（归 L1）、项目代码规范 |
| L2 | `auditor-identity` | 审计员硬红线、能力边界、用户 Override 后提炼的审计自省校准 | 具体业务知识或项目代码事实 |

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
  "checklist_path": "data/projects/<id>/<taskId>/checklist.md",
  "counters": {
    "auto_restart": 0,
    "reject_streak": 0,
    "gate_fail_streak": 0
  },
  "deviation_patterns": []
}
```

**字段维护权分离（硬边界）：**

| 字段组 | 维护方 | 约束 |
| :--- | :--- | :--- |
| `task_id` / `topic_id` / `chat_id` / `root_message_id` / `worker_session_id` / `phase` / `current_agent` / `checklist_path` / `counters` | **`flows/` 代码独占** | LLM 无权修改；建任务、每次 handoff、重开、门禁失败、结单（`invalidate`）时由代码原子更新 |
| `title` / `body` / `confirmed_facts` / `non_goals` / `gate_types` / `next_step` / `deviation_patterns` | **任务会话（`planner`）经结构化增量 op 维护** | `confirmed_facts` 仅允许从**用户消息 / 人工 Override**提炼并附 `source_turn` 指针（供 `REJECT` 按 `F1/F2` 精确引用），严禁采纳工人自述写入；用户改口时旧条款标 `superseded`，不静默删除 |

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
  verdict           TEXT NOT NULL CHECK (verdict IN ('PASS', 'REJECT', 'UNCERTAIN', 'RESTART')),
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
      extra?: Record<string, unknown>;
      source_ref: SourceRef;
    }
  | {
      op: 'merge';
      bucket: MemoryBucket;
      entry_key: string;        // 必须命中现有 active 条目
      title?: string;           // 可选精炼
      body: string;             // 合并后的精炼全文（<= 200 字）
      extra?: Record<string, unknown>;
      source_ref: SourceRef;    // 追加进 source_refs_json（按值去重），proof_count += 1
    }
  | {
      op: 'supersede';
      bucket: MemoryBucket;
      entry_key: string;        // 必须命中现有 active 条目；旧条标 superseded，新条沿用同 key
      title: string;
      body: string;
      extra?: Record<string, unknown>;
      reason: string;           // 推翻旧认知的原因
      source_ref: SourceRef;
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
  project_id?: string;          // L1 必填，L2 省略
  trigger_source: 'task_lifecycle' | 'task_close' | 'maintenance' | 'l2_rollup' | 'manual';
  ops: MemoryOp[];              // 允许空数组
}
```

### 6.4 代码层硬校验与事务规则

1. **槽位唯一与防 key 漂移**：
   - 调用 LLM 产 op 前，代码先注入当前 `bucket` 全部 `active` 条目的 `(entry_key, title, body)`。
   - `add` 命中已有 `active` 的 `entry_key` → 拒绝（必须改走 `merge` 或 `supersede`）。
   - `merge` / `supersede` / `invalidate` 未命中 `active` 的 `entry_key` → 拒绝。
   - 重命名 `entry_key` 拆成同批 `invalidate(old_key)` + `add(new_key)`。
2. **层级与溯源校验**：
   - `scope = 'L1'`：`source_ref.kind` 必须为 `'task_turn'`，且 `project_id` 与批次一致、目标 `raw_turn.db` 中存在该 `turn_seq`。
   - `scope = 'L2'`：`source_ref.kind` 必须为 `'l1_entry'`，写入时校验 `data/projects/<project_id>/memory.db` 的 `memory_entries` 中存在该 `id`（分库无跨库外键，后续删项目目录不影响 L2 已落盘条目）。
3. **防格式污染与防膨胀**：
   - `title <= 40 字`、`body <= 200 字`，禁止换行标题（`^#+ `）和三反引号代码块（`` ``` ``）。
   - `maintenance` 瘦身批次禁用 `add`，只允许 `merge` / `supersede` / `invalidate`。
4. **事务执行顺序**：
   - 整批 op 在单个 SQLite 事务内执行并记录 `memory_op_log`。
   - `supersede` 先 `UPDATE` 旧条（`status = 'superseded'`, `superseded_by = new_id`）释放唯一索引槽位，再 `INSERT` 新条；外键延迟至提交时校验。

### 6.5 渲染规范（内存拼装注入 + Web 面板展示）

- **不落盘 `.md`**。给 LLM 注入时由纯函数从对应 L1 / L2 `memory.db` 实时查询并拼装确定性文本；Web 面板直接读 L1 / L2 `memory.db` 渲染（可复用 DeepTutor 渲染逻辑，支持查看/编辑与手机端访问）。
- **过滤**：仅输出 `status = 'active'`。
- **排序**：`active-tasks` 按 `updated_at DESC`；其余 6 个分区按 `entry_key ASC` 固定排序。
- **按消费者裁切渲染（`active-tasks`）**：
  - 注入**项目包工头（`router`）**：只渲染所有 `active` 任务的 `task_id + title + body + phase`（低 token，专供路由）。
  - 注入**任务包工头（`planner`）**：只渲染**当前任务**的 `body + confirmed_facts(F1..Fn) + non_goals + gate_types + deviation_patterns`，并拼上 `<taskId>/checklist.md` 原文。
- **精简引用标记**：L1 为 `ref:<taskId>#t<turn_seq>`（多条证据展示最新一条，全量在 SQLite）；L2 为 `ref:<projectId>/<entry_id>`。

### 6.6 归纳与维护规范（借鉴 `vectorize-io/hindsight`）

针对快模型（如 `deepseek-flash`）在 L1/L2 记忆维护中易出现的漏合并、误改近似条目、重复创建与旧事实倒灌问题，`memory-agent` 与 `apply.ts` 遵循以下 5 条规范（不上 embedding，保持全量小体积常驻）：

1. **逐条事实对照判决（Per-Fact Verdict）**：
   - `memory-agent` 不直接裸吐最终 `add / merge / supersede / invalidate` 列表，而是先对每条新候选事实输出结构化对照判决：`{ about, kind, existing: [{ entry_key, existing_about, effect: "unrelated" | "repeats" | "changes" | "ends", merged_body }], adds, new }`，再由代码确定性翻译为 4 种 `MemoryOp`。
   - 强制模型先把已有条目的主语原样抄写到 `existing_about` 再与 `about` 比对，防止近似名张冠李戴。
2. **源头噪音过滤（`momentary` vs `lasting`）**：
   - 提炼阶段先判定候选事实属于 `momentary`（寒暄、单次临时调试、一次性确认）还是 `lasting`（可跨轮复用的偏好/规则/校准）；`momentary` 直接丢弃不入库。
3. **两道防重护栏 + 保守 1-by-1 去重仲裁**：
   - 代码层（`apply.ts`）拦截归一化文本与已有 `active` 条目或同批 `merge` 结果完全一致的重复 `add`。
   - `maintenance` 瘦身合并近重复条目时，采用聚焦 1-by-1 JSON 仲裁（`merge` / `keep`，解析失败默认 `keep`），明文禁止合并**数字、否定词、命名实体或适用条件不同**的条目。
4. **冲突演进保留时间线 + 时间戳防倒灌**：
   - 状态变更或改口时，正文保留演进关系（如“现为 X；此前为 Y”），旧条目经 `supersede` 保留历史。
   - 写入校验禁止旧 `turn_seq` / 更早时间戳的来源覆盖 `updated_at` 更新的 `active` 条目。
5. **按分区配置 `mission` + 容量水位放 User 消息（保 KV Cache）**：
   - 通用归纳规则放静态 System 前缀；各 `bucket` 的专属 `mission`（记什么 / 禁止记什么）与当前容量水位提示（如 `28/30` 触发优先合并或淘汰）放当轮 User 输入，避免打断前缀缓存。

## 7. 维护与未确认

- 与 DeepTutor 一致：定期去重 + 清理失效内容；单分区 `active` 超软上限（初值 30 条，**待定**）时触发 `maintenance` 瘦身。
- 各分区的去重、维护与 L1→L2 归纳触发时机：**待定**（后续由用户给出）。
- v3（DSH）专项待验证项（v0 走 Copilot CLI，不阻塞当前开发）：
  - DSH `sdk` profile 与 Hindsight 隔离配置实机效果：**未验证**。
  - 常驻记忆在 DSH `sdk` 下的最佳 prompt 注入位（保 prefix cache）：**未验证**。
