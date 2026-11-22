# 记忆系统

参考 `HKUDS/DeepTutor` 的结构与写法。状态：设计期（底层 Schema 已定稿，维护触发时机待定）。

## 1. 三条硬原则

1. **LLM 只提交结构化 op，SQLite 为唯一真源，渲染由代码确定性完成（不落盘 `.md`）。**
   op 集合里没有「改写文档」动作；注入 prompt 时在内存中确定性拼装文本，人工查看与编辑交给 Web 面板（可复用 DeepTutor 渲染逻辑，支持手机端）。
2. **浓缩必然失真，每条记忆都要能指回原始记录。**
   拿不准就按指针下钻到未压缩的原版会话核对，不信摘要。
3. **记忆必须小到能整份塞进 prompt。**
   体积靠「单条硬限 + 原地合并去重 + 定期瘦身」压，**不靠时间衰减或丢弃旧条目**；不上 embedding。冲突旧值标 `superseded`，失效条目标 `invalidated`，主表永不物理删除。

## 2. 与 Hindsight 的职责边界

| 层级 | 常驻记忆（SQLite） | Hindsight | 分工 |
| :--- | :--- | :--- | :--- |
| 项目包工头 | 按注入边界读取 | **关闭** | 协作契约与任务路由 |
| 任务包工头 | 按注入边界读取 | **关闭** | 接线、派活与独立审计 |
| 工人 | 按注入边界读取 | **开启**（独占 repo bank） | 代码历史、模块结构与工程经验 |

- 已移除原 L1「已完成任务」流水记忆：项目/任务包工头不需要，工人侧历史由 Hindsight 维护。
- 隔离方式：工人与包工头使用独立 DSH profile，包工头侧同时注入 `HINDSIGHT_CONFIG` 指向 `{"disabled": true}` 的配置文件（实机验证状态：**未验证**）。

## 3. 两层分区与上下文注入边界

### L2 · 全局层（跨项目，3 个分区）

| `bucket` | 中文名 | 项目包工头 | 任务包工头 | 工人 |
| :--- | :--- | :---: | :---: | :---: |
| `user-profile` | 用户画像 | 否 | **是** | 否 |
| `auditor-identity` | 审计者自我形象 | 否 | **是** | 否 |
| `collaboration-habits` | 全局协作习惯 | **是** | **是** | **是** |

### L1 · 项目层（每项目一套，4 个分区）

| `bucket` | 中文名 | 说明 | 项目包工头 | 任务包工头 | 工人 |
| :--- | :--- | :--- | :---: | :---: | :---: |
| `collaboration-preferences` | 项目协作习惯 | 用户与该项目之间的独有约定 | **是** | **是** | **是** |
| `active-tasks` | 当前活跃任务 | 每条任务的总结与当前阶段（判定新任务 vs 并入旧任务） | **是** | **是** | 否 |
| `calibration` | 项目的理解校准 | 记**理解偏差**，不是踩坑（例：以为是自然界的石头，实际是石头扫地机器人） | **是** | **是** | **是** |
| `workflow` | 项目工作流定义 | 有几个 agent、各自职责、交接链路 | 否 | **是** | 否 |

## 4. 归纳方向与读写双通道

```text
原始会话 ──归纳──> L1 项目层 ──归纳──> L2 全局层
```

- L1 从**真实会话**归纳；L2 **只从 L1 的实际记忆**归纳，不直接读原始会话。

| 通道 | 方向 | 形态 |
| :--- | :--- | :--- |
| 写 | 更新记忆 | 结构化 op → 校验后写入 L1 `projects/<projectId>/memory.db` 或 L2 `data/memory.db` |
| 读 | 核对 / 下钻 | 按指针直接读 `raw_turn.db` 未压缩原话 |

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
| `active-tasks` | 必填 | `{ "task_id": "t_01...", "session_id": "sess_...", "phase": "planning \| coding \| review \| waiting_user \| blocked", "next_step": "下一步" }` |
| `workflow` | 可选 | `{ "role": "coder", "hands_off_to": ["reviewer"] }` |
| 其余 4 个分区 | 固定 `null` | `null` |

### 6.2 任务原版会话库：`data/projects/<projectId>/<taskId>/raw_turn.db`

连接初始化开启：`PRAGMA journal_mode = WAL;`。表内**只追加（append-only），永不压缩、永不改写原文**；不耦合飞书消息 ID，统一从 LLM 侧记录。

```sql
CREATE TABLE raw_turns (
  turn_seq         INTEGER PRIMARY KEY AUTOINCREMENT, -- 任务内单调递增轮次号（即 #t12）
  session_id       TEXT NOT NULL,                     -- DSH sessionId
  speaker_role     TEXT NOT NULL CHECK (speaker_role IN ('user', 'worker')),
  worker_name      TEXT,                              -- speaker_role='worker' 时填角色名，user 时 NULL
  content          TEXT NOT NULL,                     -- 原始完整文本（未经压缩）
  attachments_json TEXT NOT NULL DEFAULT '[]',        -- [{"hash":"...","filename":"...","mime":"...","size":123}]
  created_at       TEXT NOT NULL                      -- ISO-8601 UTC
);

CREATE INDEX idx_raw_turns_session
  ON raw_turns(session_id, turn_seq);
```

### 6.3 op 协议（TypeScript 契约）

LLM 只允许输出以下 4 个原子 op；`active-tasks` 由任务状态机代码按同一协议写入（开任务 `add`、推进 `merge`、结束 `invalidate`）。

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
   - `title <= 40 字`、`body <= 200 字`，禁止换行标题（`^#+ `）和三反引号代码块（```` ``` ````）。
   - `maintenance` 瘦身批次禁用 `add`，只允许 `merge` / `supersede` / `invalidate`。
4. **事务执行顺序**：
   - 整批 op 在单个 SQLite 事务内执行并记录 `memory_op_log`。
   - `supersede` 先 `UPDATE` 旧条（`status = 'superseded'`, `superseded_by = new_id`）释放唯一索引槽位，再 `INSERT` 新条；外键延迟至提交时校验。

### 6.5 渲染规范（内存拼装注入 + Web 面板展示）

- **不落盘 `.md`**。给 LLM 注入时由纯函数从对应 L1 / L2 `memory.db` 实时查询并拼装确定性文本；Web 面板直接读 L1 / L2 `memory.db` 渲染（可复用 DeepTutor 渲染逻辑，支持查看/编辑与手机端访问）。
- **过滤**：仅输出 `status = 'active'`。
- **排序**：`active-tasks` 按 `updated_at DESC`；其余 6 个分区按 `entry_key ASC` 固定排序。
- **精简引用标记**：L1 为 `ref:<taskId>#t<turn_seq>`（多条证据展示最新一条，全量在 SQLite）；L2 为 `ref:<projectId>/<entry_id>`。

## 7. 维护与未确认

- 与 DeepTutor 一致：定期去重 + 清理失效内容；单分区 `active` 超软上限（初值 30 条，**待定**）时触发 `maintenance` 瘦身。
- 各分区的去重、维护与 L1→L2 归纳触发时机：**待定**（后续由用户给出）。
- DSH `sdk` profile 与 Hindsight 隔离配置实机效果：**未验证**。
- 常驻记忆在 DSH `sdk` 下的最佳 prompt 注入位（保 prefix cache）：**未验证**。
