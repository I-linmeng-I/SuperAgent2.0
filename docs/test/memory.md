# 记忆层测试清单（memory）

2026-12-29 回归：整桶合并被拒后保留原引用并允许重试；驳回等待在途归纳，排除启动补跑中的目标任务，保留其他任务。

修复前定向测试：`Tests  2 failed | 25 skipped (27)`。修复后 `npx vitest run tests/memory tests/flows/watermark-e2e.test.ts`：`Test Files  8 passed (8)`，`Tests  55 passed (55)`。扩展原有用例，文件数和用例数不变。

状态：**已完成、已验证**（`npx vitest run tests/memory` **6 文件 / 40 用例全绿**，2026-12-15 实测；`npx tsc --noEmit` → `EXIT=0`）。真实模型评测 `tests/live/memory-language-override-eval.ts`：补入提示词规则后复跑 **5/6 PASS**；补齐评测装配漏传的 `systemPrompt`（对齐生产注入 `memory.md`）后 `R3` 单项复跑 **PASS**（其余 5 条补齐后未重跑，见 §六）。

> **本文档下方表格是 v1 历史基线，不要当作现状。**
> 2026-12 的 v2 迁移（7 桶 → 5 桶）把 `tests/memory/` 重组成下面 6 个文件：
>
> | 文件 | 用例数 | 覆盖 |
> | :--- | :-: | :--- |
> | `op-log-cap.test.ts` | 2 | `memory_op_log` 写入后收口到最新 150 条（含历史遗留超限库） |
> | `transcript-read.test.ts` | 5 | `raw_turn.db` 只追加、`turn_seq` 单调、按 `SourceRef` 下钻、原文逐字不改、句柄释放后可重开 |
> | `v2-apply-verdict.test.ts` | 9 | 5 桶 + `extra.kind` 硬校验、240 字红线、`project-position` 保护、`repeats`/`supersede` 语义、同批改口折叠、`workflow` 桶豁免近似名误杀、`compact_bucket` 强护栏 |
> | `v2-cross-layer-language.test.ts` | 4 | 跨层语言冲突机制（L1 讲英文 / L2 讲中文）：两条相反 `hard` 并列注入无优先级标记、极小预算不裁硬约束、`consolidate_l1` 不能直写 L2、`rollup_l2` 无跨层兜底 |
> | `v2-pipeline-queue-render.test.ts` | 15 | 归纳管道端到端（Mock LLM + 真实 SQLite）、坏 op 隔离、L1→L2 只复制不删、超软上限整桶瘦身、`need_context` 补 2 轮下钻与 10 路并发、队列同键合并、角色注入隔离 |
> | `v2-rollback-and-prune-refs.test.ts` | 5 | 删除任务记忆回退（含跨 key 替换、L2 级联）、`pruneDeadRefs` 死引用清理 |
>
> 下文提到的 `verdict.test.ts` / `apply.test.ts` / `render.test.ts` / `store.test.ts` / `maintenance*.test.ts` / `purge-and-reconcile.test.ts` / `adversarial-*.test.ts` / `coverage-gaps.test.ts` **共 12 个文件已不存在**，其用例已被上面 6 个文件吸收或随机制删除。分区名 `calibration` / `collaboration-*` / `user-profile` 与 `applies_to` 字段均已废弃。现行规范见 [memory.md](../memory.md)。

本清单对应 [memory.md](../memory.md) 与 [framework.md](../framework.md) §4.7。

> 执行命令：`npx vitest run tests/memory`（单测与集成） / `npx tsc --noEmit`（类型检查）

---

## 一、T1 · 纯函数确定性单测（无 DB、无 LLM）

### 1.1 Verdict 清洗与翻译（`tests/memory/verdict.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-VRD-01` | 推理模型 `<think>...</think>` 与 Markdown 代码围栏剥离 | 正常提取内部 JSON 并完成翻译 | 已验证 |
| `MEM-VRD-02` | `momentary` 强丢弃 | 即使模型误填 `adds: "yes"` 与 `new`，仍强制丢弃不产出 op | 已验证 |
| `MEM-VRD-03` | `existing_about` 原样抄写防近似名误改 | 近似名（`ledger-sync` vs `ledger-sink`）抄写不匹配或判 `unrelated` 时不生成误改 op | 已验证 |
| `MEM-VRD-04` | `repeats` / `changes` / `ends` 翻译 | `repeats` → `merge`；`changes` → `supersede`；`ends` → `invalidate` | 已验证 |
| `MEM-VRD-05` | 同批冲突与 `same_as_fact` 合并 | 同批多条新事实对同一 key 冲突以较后一条为准；`same_as_fact` 折叠进同条 `add` | 已验证 |
| `MEM-VRD-06` | 1-by-1 去重仲裁 `DedupDecision` Fail-Closed | `" Merge "` 宽容归一为 `merge`；缺失/非法/乱码/非标量 `action` 一律回退 `keep` | 已验证 |

### 1.2 硬校验与变更计划（`tests/memory/apply.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-APL-01` | 全批原子拒绝 | 批内任一条 op 非法时整批拒绝，已有状态零变更 | 已验证 |
| `MEM-APL-02` | 槽位唯一与同批冲突 | `add` 撞已有 `active` key 拒绝；`merge`/`supersede`/`invalidate` 未命中 `active` 拒绝；同批先改后删同一 key 拒绝；同批 `invalidate(old)` + `add(new)` 允许 | 已验证 |
| `MEM-APL-03` | 引用池白名单与跨层隔离 | L1 仅接受 `task_turn` 且须命中本批 `project_id` 与允许引用池；L2 仅接受 `l1_entry` 且须命中允许引用池 | 已验证 |
| `MEM-APL-04` | 格式与长度红线 | `title > 40`、全桶 `body > 240`、含 `# ` 标题 / `` ``` `` 代码块 / 非法换行符（`\n`/`\r`/`\u2028`/`\u2029`）、非法 `entry_key` 全部拒绝（用户原文逐字落 `raw_turn.db` 不受此限；`active-tasks.body` 由 `planner` 每轮归纳为单行摘要） | 已验证 |
| `MEM-APL-05` | 7 分区 `extra_json` 契约 | 每个 bucket 校验必填字段与合法枚举，缺字段或非法枚举拒绝；`collaboration-*` 只要求 `severity`，旧 `applies_to` 写入时被确定性剥离 | 已验证 |
| `MEM-APL-06` | 归一化文本防重与防旧事实倒灌 | 归一化后正文与已有 `active` 完全一致的 `add` 被拦截；`source_ref.ts` 早于目标 `updated_at` 的覆盖被拦截 | 已验证 |
| `MEM-APL-07` | 模式限制与 `active-tasks` 分权 | `maintenance` 批次禁用 `add`；非 `flow`/`manual` 调用方修改 `active-tasks` 代码独占字段整批拒绝 | 已验证 |
| `MEM-APL-08` | 换措辞的同一条防分裂 | 同 `severity` 且标题相似 ≥0.5、正文相似 ≥0.35 → 拒 `add` 并提示 `use merge instead of add`；仅标题像而正文不同、或 `severity` 不同 → 放行 | 已验证 |
| `MEM-APL-09` | `planWorkflowRebuild` 对账 | 未变角色不产 op、变更走 `supersede`、新角色 `add`、消失角色 `invalidate`；产出的 op 整批可过写闸门 | 已验证 |
| `MEM-APL-10` | `planWorkflowRebuild` 前置校验 | 入口角色不为恰好一个、角色名重复或非法 → 直接抛错（输入由代码产出，不做容错） | 已验证 |
| `MEM-APL-11` | 项目定位正文上限 | `calibration` 中 `entry_key = project-position` 的正文 > 150 字拒绝，≤ 150 字放行 | 已验证 |

### 1.3 确定性内存渲染（`tests/memory/render.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-RND-01` | 确定性排序与幂等 | 仅渲染 `active`；`active-tasks` 按 `updated_at DESC`，其余 6 分区按 `entry_key ASC`；重复调用输出逐字节一致 | 已验证 |
| `MEM-RND-02` | 3 角色注入矩阵隔离 | `router` / `planner` / `worker` 仅收到授权分区，严禁越界泄露禁止分区 | 已验证 |
| `MEM-RND-03` | `active-tasks` 按消费者裁切 | `router` 只见全量摘要；`planner` 只见当前任务章程（`confirmed_facts`/`non_goals`/`gate_types`/`deviation_patterns`）；`worker` 不见整个分区 | 已验证 |
| `MEM-RND-04` | 精简引用标记与水住提示 | **仅 `calibration` 输出 `ref:`**；契约/画像/工作流只给正文与 `extra` 判据；接近软上限时附带水住提示 | 已验证 |
| `MEM-RND-05` | 注入边界与转义 | 整段包 `<memory_entries>` 并前置不可信数据声明；正文里的 `<memory_entries>` / `</memory_entries>` 被转义；空结果不包边界 | 已验证 |
| `MEM-RND-06` | 注入范围只由桶决定 | 同桶两条约束对 `worker` 与 `planner` 都可见，证明注入范围只由桶决定，不按条目筛选 | 已验证 |

---

## 二、T2 · SQLite 持久化与下钻读通道测试（临时目录真实 SQLite）

### 2.1 存储与事务（`tests/memory/store.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-STR-01` | L1/L2 分库 `bucket CHECK` 隔离 | 向 L1 库写 L2 bucket 或向 L2 库写 L1 bucket 触发 SQLite 约束拦截 | 已验证 |
| `MEM-STR-02` | `supersede` 唯一索引槽位切换与历史链 | 旧条标 `superseded` 并用 `superseded_by_key` 软引用新条 `entry_key`（无外键，允许硬删），新条沿用同 `entry_key` 置 `active`，历史链可查 | 已验证 |
| `MEM-STR-03` | `merge` 证据去重与 `proof_count` 递增 | 重复 `source_ref` 不重复写入，新 `source_ref` 追加并递增 `proof_count` | 已验证 |
| `MEM-STR-04` | 单事务原子性（条目 + 流水 + 水位） | 中途触发失败时 `memory_entries` / `memory_op_log` / `memory_watermarks` 同步回滚 | 已验证 |
| `MEM-STR-05` | 删项目目录不影响 L2 | 删除 `data/projects/<id>/` 后，L2 `data/memory.db` 已有条目与后续读写正常 | 已验证 |

### 2.2 原版会话与下钻读通道（`tests/memory/transcript-read.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-TRN-01` | `raw_turn.db` append-only | 写入 `raw_turns` 与 `handoff_logs`，`turn_seq` 单调递增，按 `afterSeq` 增量查询准确 | 已验证 |
| `MEM-TRN-02` | 按 `SourceRef` 下钻原文 | 精准返回目标轮次未压缩原文及上下文窗口；越界指针显式报错 | 已验证 |
| `MEM-TRN-03` | 归纳不破坏源证据 | 归纳执行后 `raw_turns` 行数与正文逐字节不变 | 已验证 |

---

## 三、T3 · 维护管道端到端测试（Mock LLM + 真实 SQLite）

### 3.1 `update` / `dedup` / `rollup`（`tests/memory/maintenance.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-MNT-01` | 增量水位与幂等 | 首次 `update` 仅提炼新轮次并推进水位；无新轮次再次 `update` 不调用 LLM 且库不变 | 已验证 |
| `MEM-MNT-02` | 失败不推进游标、不卡死桶锁 | Mock LLM 返回乱码 / 越界指针 → 回滚、水位不动、锁释放，下次重试正常落库 | 已验证 |
| `MEM-MNT-03` | `dedup` 0-edits 早停与证据合并 | 无可合并项时首轮即收敛；合并后保留双方 `source_refs` 并集与累加 `proof_count` | 已验证 |
| `MEM-MNT-04` | 并发提交去重与运行中新增量不丢 | 同桶并发提交合并执行；`processing` 期间新追加的轮次在当前轮结束后自动补跑下一轮 | 已验证 |
| `MEM-MNT-05` | L1 → L2 `rollup` 隔离 | 仅读取 L1 `memory_entries` 不读 `raw_turn.db`；L2 指针全部可解析到真实 L1 `entry_id` | 已验证 |

### 3.2 硬删、L2 孤儿回收与提交隔离（`tests/memory/purge-and-reconcile.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-PRG-01` | `purgeInactive` 硬删 | 非 active 条目物理删除；`op_log.before` 保留原 title/body；重复调用幂等 | 已验证 |
| `MEM-PRG-02` | 对不存在项目 purge | 返回 `deleted: 0` 且**不创建空库文件** | 已验证 |
| `MEM-PRG-03` | `reconcileL2Orphans` | 仅当**全部** L1 证据失效时失效 L2 条目；部分失效不动；无孤儿返回 `noop` | 已验证 |
| `MEM-PRG-04` | 提交隔离（D1） | 单条非法 `entry_key` 只被单独丢弃并记入 `isolatedFailures`，其余照常落库；**水位只在项目定位已存在或本批入库后推进**，否则停在原地待下轮重提（2026-12-27 需求变更，用户裁定方案 1） | 已验证 |
| `MEM-PRG-05` | update 预算（D7） | 超 `maxLlmCalls` 返回 `partial` 且水位停在已消费批次；下次调用续跑到底 | 已验证 |
| `MEM-PRG-06` | schema v1 → v2 迁移 | `superseded_by` → `superseded_by_key`（旧 id 解析为 entry_key）、`op_log` 补 `before_json`、版本号升到 2 | 已验证 |
| `MEM-PRG-07` | schema v3 → v4 迁移 | `op_log` 重建后旧的 `manual` 流水保留；新 CHECK 接受 `bootstrap` | 已验证 |
| `MEM-PRG-08` | `hasProjectDb` | 项目库存在返回 `true`、已删除返回 `false`；判定只查文件、不创建目录或空库 | 已验证 |
| `MEM-PRG-09` | 项目目录被删后的 L2 孤儿 | `hasProjectDb` 为假时该项目的 L2 条目证据视为**不可解析** → 整条 `invalidate`（不再永久保留） | 已验证 |
| `MEM-PRG-10` | 库在但 L1 条目被物理删除 | `hasProjectDb` 为真 → 保守跳过（无法区分「提升后清理」与「真消失」），宁可漏杀不可错杀 | 已验证 |

### 3.3 预算 / 来源 / 上界 / pruning（`tests/memory/maintenance-policy.test.ts`）

| 编号 | 场景 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `MEM-POL-01` | `capAddsPerCall` | 只截断 `add`，`merge/supersede/invalidate` 不受影响 | 已验证 |
| `MEM-POL-02` | 每轮 add 预算默认 5 | 7 条新增只落 5 条，超出 2 条计入 `droppedCount` | 已验证 |
| `MEM-POL-03` | 显式 `maxAdds` 覆盖默认预算 | `maxAdds: 1` 时只落 1 条 | 已验证 |
| `MEM-POL-04` | `workflow` 每次 handoff 对账重建 | 不再要求 `manual`；无新轮次时入口放行并返回 `noop`、不烧 LLM | 已验证 |
| `MEM-POL-05` | `origin` 继承 speakerRole | worker 轮次产出的条目 `origin = 'worker'` | 已验证 |
| `MEM-POL-06` | L2 上界只淘汰 worker 来源 | 3 用户 + 15 worker、上限 10 → 删 5；用户 3 条全在，hard 优先保留 | 已验证 |
| `MEM-POL-07` | prune 适用范围 | 契约/画像桶显式拒绝且不调 LLM；calibration 无条目时 `noop` | 已验证 |
| `MEM-POL-08` | prune 端口缺失 | 返回 `failed`，明确提示 `adjudicatePrune` 未实现 | 已验证 |
| `MEM-POL-09` | prune 判定失效 | 两条被判 `invalidate` 后均失效 | 已验证 |
| `MEM-POL-10` | D2 抄写校验分级 | `repeats` 抄写不严格仍合并证据（软告警）；`changes` 仍硬拒 | 已验证 |
| `MEM-POL-11` | dedup 结构化快路 | `user-profile` 跨 domain 的一对不调 LLM（`isObviousKeep`） | 已验证 |
| `MEM-POL-12` | L2 提升后失效 L1 源条目 | 双份消除；失效原因带 `promoted to L2` 前缀；`reconcileL2Orphans` 不误杀 | 已验证 |
| `MEM-POL-13` | 真实废弃仍被回收 | L1 以非提升原因失效时，`reconcileL2Orphans` 正常失效对应 L2 条目 | 已验证 |
| `MEM-POL-14` | `applies_to` 写入时剥离 | LLM 输出含 `applies_to` 的 `extra` → 落库后仅剩 `severity`，不报错、不丢约束 | 已验证 |
| `MEM-DDP-01..04` | dedup 「已问过的对」跨调用记忆 | 第二次调用不再重问第一次问过的对；3 条 = 3 对最多 3 次调用问完、之后零调用；合并后清掉涉及该两条的记忆；不同项目记忆独立 | 已验证 |
| `MEM-AGT-01..06` | `memory-agent` 输入投影 | 条目带 `extra` 判据（severity、is_entry/expected_output/hands_off_to/max_reject_rounds、domain/intervention、wrong/right）与 `updated_at`；候选行带 `ts`，可与 `updated_at` 对齐判定旧事实；dedup 两侧都带；调用走 `ephemeral` | 已验证 |
| `MEM-L2REF-01` | 提升后 L2 去重仍能合并 | `collaboration-preferences` → `collaboration-habits` 提升使 L1 源条目失效后，`dedupBucket` 仍能 `merge`（`trustStoredL1Refs`） | 已验证 |
| `MEM-L2REF-02` | 新写入仍强校验引用 | 引用不存在 / 已失效 L1 条目的 `add` 仍被整批拒绝（放开只限维护性合并） | 已验证 |
| `MEM-ROLLUP-ISO-01` | rollup 提交隔离 | 一条非法 `extra` 的 op 被单独丢弃并进 `isolatedFailures`，其余落库，水位推进 ⇒ 再次 rollup 为 `noop`（不再永久卡死） | 已验证 |
| `MEM-ROLLUP-ISO-02` | 全合法时仍整批原子 | `appliedCount = 2` 且无 `isolatedFailures` | 已验证 |
| `MEM-POL-15` | prune 豁免 `calibration.project-position` | 项目定位不送审、不失效，仅有的 1 条保持 active | 已验证 |
| `MEM-POL-16` | `workflow` 不再支持单条 prune | 返回 `failed`，理由含 `rebuilt atomically`，不调 LLM | 已验证 |
| `MEM-POL-17` | ⑪ 被 add 预算截掉的 L1 候选不写进游标 | `maxAddsPerCall: 1`、2 条候选 → L2 只落 1 条，游标也只含 1 个 id（且是已落库那条）；被推迟的候选仍 `active` 不在游标内，第二轮被重新提炼、L1 归零 —— **不会静默永久丢失** | 已验证 |
| `MEM-POL-18` | ⑪ 游标只覆盖本源桶 | 同时有 `collaboration-preferences` 与 `calibration` 各 1 条 L1，只对前者做 rollup → 游标 `toEqual([prefs.id])`，`calibration` 的 id 不入游标（下轮换目标桶时仍可见） | 已验证 |

---

## 四、高对抗回归与扩展边界（P0 / P1 / P2 / EXT，30 项）

- **`tests/memory/adversarial-p0.test.ts`**（5 项，`MEM-P0-01`..`05`）：A1 异常不逃逸与句柄不泄漏、A2 损坏水位不归零、A3 未来时间戳投毒拦截、A4 6 桶 `extra` 判据字段渲染、A5 `merge`/`supersede` 正文防重 — **已验证**
- **`tests/memory/adversarial-p1.test.ts`**（11 项，`MEM-P1-01`..`11`）：B1 同批多条证据保留、B2 `kind` Fail-Closed、B3 键序无关深比较、B4 dedup `extra` 合并、B5 `formatCompactRef` 取真实最新、B6 L2 游标紧凑化、B7 `dedupBucket` 禁 `active-tasks`、B8 引用池越界 vs 幻觉区分、B9 长轮次分批与截断、B10 事务内读快照防 lost update、B11 `proof_count` 语义锁定 — **已验证**
- **`tests/memory/adversarial-p2.test.ts`**（8 项，`MEM-P2-01`..`08`）：C1 只读绝不写盘、C2/C3 `busy_timeout` + `memory_schema_meta`、C4 路径穿越拦截、C6 L2 拒引失效/越界 L1、C7 L2 禁传 `project_id`、C8 `listOpLogs` 分页、C10 `memory_agent` 禁改 `active-tasks`、C13 `dedup` `maxLlmCalls` 预算上限 — **已验证**（C11 `checklistMarkdown` 数据边界随 `checklist.md` 于 2026-12-06 撤掉）
- **`tests/memory/adversarial-ext.test.ts`**（6 项，`MEM-EXT-01`..`06`）：Unicode 代理对与零宽/全角/NFC-NFD 防重、JSON 对抗与原型污染键、`active-tasks` 深层契约、纯噪音批次推进水位、跨时区 ISO 排序与平局、连续 4 次 `supersede` 无环与损坏行降级、5 并发失败后补跑恢复 + 静态依赖红线守卫（正则覆盖 `from` / `import()` / `require()` 三种写法，并对守卫自身做正反样例自检）— **已验证**
- **`tests/memory/coverage-gaps.test.ts`**（13 项，`MEM-GAP-01`..`13`）：补齐此前无任何用例的接口与 D1–D4 回归 — **已验证**
  - `MEM-GAP-01` `searchRawTurns` 全量 / 纯子串 / 空 query
  - `MEM-GAP-02` `drillDown(l1_entry)` 命中路径
  - `MEM-GAP-03`（D3）`updateL1FromTask` 拒绝 `active-tasks`，不调 LLM 也不动水位
  - `MEM-GAP-04`（D1）`dedupBucket` 在 L2 上真正生效（携带 `projectId` 不再被整批拒绝）
  - `MEM-GAP-05`（D1）dedup 整批被拒时报 `failed + reason`，绝不伪装 `noop`
  - `MEM-GAP-06`（D2）dedup 的 `merged_body` 与右侧当前正文相同时又可合并
  - `MEM-GAP-07` 同批「merge + invalidate」不触发正文去重误判
  - `MEM-GAP-08`（D4）rollup 用桶子集调用：游标只认本源桶，其它桶的 id 不记成「已消化」；换桶后仍看得见（⑪ 语义修正）
  - `MEM-GAP-09` `supersede` 的 `extra_source_refs` 落库并计入 `proof_count`
  - `MEM-GAP-10` `invalidate` 的 `source_ref` 可省略也可携带
  - `MEM-GAP-11` `formatCapacityHint` 85% 阈值边界（`24/25/29/30/31`，`softLimit=30`）
  - `MEM-GAP-12` `listOpLogs` 的 `bucket` 过滤
  - `MEM-GAP-13` `getEntryHistoryChain` 在 L2 上可用

---

## 五、T4 · 真实 LLM 评测（不进默认 CI）

记忆维护提示词（`src/agents/prompts/.github/agents/memory.md`）的 12 项真实 LLM 行为评测已归档于 [audit-handoff.md](audit-handoff.md)（`npx tsx tests/live/prompt-eval.ts`，12/12 PASS，模型 `teamorouter/deepseek-flash`）。

### 5.1 增长速率探针（`tests/live/memory-growth-probe.ts`）

`prompt-eval.ts` 只能测单点判定，测不出**跨会话累积速率**。本探针用真实 LLM + 真实 SQLite 管道跑 N 个会话，每轮打印各桶增量。

运行：`npx tsx tests/live/memory-growth-probe.ts`（可加 `SESSIONS=5 TURNS=3 EVAL_MODEL=...`）。

实测（3 个会话 × 6 句用户发言，`deepseek-flash`，`maxAddsPerCall=5`）：

| 版本 | L1 preferences | L2 user-profile | L2 habits | 渲染字符 |
| :--- | :-: | :-: | :-: | :-: |
| 旧提示词 | 14（含 9 条项目技术要求） | 3 | 2 | 2879 |
| 新提示词（3 会话） | 4 | 2 | 2 | 1240 |
| 新提示词 + 双份消除（6 会话） | **1** | 0 | 5 | 1021 |

旧提示词的 9 条项目要求（技术栈 / 迁移 / 部署 / 权限 / 缓存 / 分页 / 时区 / 截止时间 / 导出格式）在新提示词下**全部不再入库**。

### 5.2 历史对照：旧提示词的逐会话累积

下表是**旧提示词**的原始数据，保留作为对照基线：

| 会话 | `calibration` | `collaboration-preferences` | `user-profile` | `collaboration-habits` |
| :--- | :-: | :-: | :-: | :-: |
| 1 | 0 | 5 | 3 | 2 |
| 2 | 0 | 10 | 3 | 2 |
| 3 | 0 | 14 | 3 | 2 |

旧提示词下的三个观察：

- **`calibration` 恒为 0**：探针脚本里没有任何「以为 A 实际 B」，模型全判 `momentary`。符合 mission 语义，不是缺陷。
- **L2 会话 2/3 增量 0**：会话 2/3 的新事实被 `repeats` 合并进既有 L1 条目（`id` 不变）→ L2 水位集合无新 `entry_id` → 无候选。增量联动正确。
- **缺陷（已修）**：`collaboration-preferences` 从 5→10→14，且同一条在 L1 与 L2 各存在一份。修复机制见 [memory.md](../memory.md) §8.7（提升后失效 L1 源条目）。

### 5.3 新提示词 6 会话结果

| 会话 | L1 `collaboration-preferences` | L2 `user-profile` | L2 `collaboration-habits` |
| :--- | :-: | :-: | :-: |
| 1 | 2 | 0 | 0 |
| 2 | **0**（提升后失效 2） | 0 | 2 |
| 3 | 1 | 0 | 2 |
| 4 | 1 | 0 | 3 |
| 5 | 1 | 0 | 4 |
| 6 | 1 | 0 | 5 |

- **L1 不再累积**，双份消失。
- 最终 7 条记忆全部是协作方式：`ask-when-uncertain`、`comment-in-chinese`、`minimal-implementation-first`、`propose-plan-before-executing`、`run-lint-before-report`、`variable-names-in-english`、`self-review-before-pr`。
- 传入的 36 句发言中，`Vue3 / Element Plus / Alembic / Docker / Redis / Pinia / pytest / APScheduler / .env / 覆盖率 80% / 500 行分页 / UTC / 周五 18 点 / 导出 Word / 连接池 10 / OpenAPI / decimal 金额` 全部被正确丢弃。

### 5.4 `severity` 实测与 `applies_to` 废弃（2026-11-26 / 2026-12-03）

首次实测发现两个真实缺口，均已修复并复测：

| 缺口 | 现象 | 修复 |
| :--- | :--- | :--- |
| 全判 `hard` | 6/6 条目全 `hard`，无区分度 | 提示词第 12 条：`hard` 需同时满足「明确命令 / 违反需返工 / 无合理例外」三条 |
| `applies_to` 只含 `worker` | 模型不知道 `router`/`planner`/`worker` 各是干什么的（提示词从未定义），所以只会填 `worker` | 提示词第 13 条（**已于 2026-12-03 删除**） |

**修复前**（4 会话）：3 hard + 1 soft；`applies_to` 仅 `[worker]` 与 `[planner,worker]`，**`router` 出现 0 次**。

**修复后**（6 会话，历史基线）：

| 条目 | severity | applies_to（已废弃） | 是否合理 |
| :--- | :-: | :--- | :-: |
| `ask-user-when-unsure` | hard | `[router,planner,worker]` | ✅ 三者都可能遇到不确定 |
| `code-comments-in-chinese` | hard | `[worker]` | ✅ 只有写代码的人会违反 |
| `minimal-implementation-first` | soft | `[planner,worker]` | ✅ 有合理例外，所以不是 hard |
| `plan-before-acting` | hard | `[router,planner]` | ✅ **正确排除了 worker**（工人只执行方案） |
| `run-lint-before-reporting` | hard | `[worker]` | ✅ |
| `self-review-before-pr` | hard | `[worker]` | ✅ |

结论：**severity 5 hard + 1 soft，两个判定都真正生效而不是摆设。**

> **`applies_to` 已废弃（2026-12-03）**：用户明确要求「所有协作约束对所有人（项目包工头与工人）都生效，不存在指定读者」。`collaboration-*` 的 `extra` 只保留 `severity`；提示词第 13 条整段删除，`COLLAB_APPLIES_TO` 常量移除，写入闸门与 `normalizeBatch` 均确定性剥离旧字段，旧库由一次性脚本清洗后删除。防分裂判据也随之变为「同 `severity` + 标题相似」，原先`applies_to` 不同即放行的宽松路径不再存在。上表仅作历史基线。

**已改（2026-12-01）**：`collaboration-habits` 的「至少两个无关项目重复才算全局」不再作为门槛 —— `rollupL1ToL2` 是按项目调用的，模型看不到其他项目，该规则只能落成「一律不提升」。现改为提升时**逐条判断是否跨项目通用**（`ROLLUP_TASK_NOTE`，`src/memory/maintenance.ts`），回归见 `MEM-POL-15`。

---

## 六、跨层语言规则冲突（L1 讲英文 vs L2 讲中文，2026-12-15 新增）

问的是：全局 L2 `user-preferences` 已有 `hard` 规则「所有回复一律使用简体中文」，某项目 L1 里特地说「本项目所有回复一律使用英文」时，**会不会真讲英文？会不会据此覆盖 L2 的「讲中文」？**

实测结论（2026-12-15 补入提示词规则前后对比）：
- **归纳端**：项目级 L1 习惯不会被升格进 L2（`R1` / `R2`）；用户明确更正回复语言为英文时应 `changes` 覆盖，此前三轮失败是**评测装配漏传 `systemPrompt`**（模型没收到 `memory.md` 的 `facts[]` 契约与覆盖指令），2026-12-15 补齐后 `R3` 单项复跑 **PASS**（其余用例补齐后未重跑）。
- **消费端**：在 `worker.md` / `planner.md` / `router.md` / `memory.md` 补入「L1 项目级记忆同维度/同主题优先于 L2 全局记忆」的提示词规则后，`C3` 冲突场景从判定中文翻为判定英文；复用同一评测脚本，**5/6 PASS**（旧装配）。

### 6.1 离线机制锁定（`tests/memory/v2-cross-layer-language.test.ts`，4 条）

命令：`npx vitest run tests/memory/v2-cross-layer-language.test.ts` → `Test Files 1 passed / Tests 4 passed`（2026-12-15 实测，`EXIT=0`）。

| 编号 | 场景 | 预期结果 | 状态 |
| :--- | :--- | :--- | :--- |
| `MEM-XL-01` | 渲染层并列注入 | 两条相反 `hard` 约束（L2 段在前、L1 段在后）并列进注入文本；极小预算也不裁切硬约束；文本里没有「覆盖 / 优先 / 为准 / 矛盾 / 冲突」任何优先级标记 | 已验证 |
| `MEM-XL-02` | `consolidate_l1` 不能直写 L2 | L1 归纳越权产出 `user-preferences` 桶的 op 被翻译层（`allowedBuckets`）丢弃，L2 原条目不变 | 已验证 |
| `MEM-XL-03` | `rollup_l2` 无跨层兜底 | LLM 判 `changes` 时代码层不做任何跨层一致性校验，L2「讲中文」被本项目「讲英文」覆盖 | 已验证 |
| `MEM-XL-04` | `rollup_l2` 换 key 追加 | LLM 用新 key `add` 时，L2 出现两条相反 `hard` 规则并存并同时注入 | 已验证 |

### 6.2 真实模型评测（`tests/live/memory-language-override-eval.ts`，6 条）

运行：`npx tsx tests/live/memory-language-override-eval.ts`（单跑某几条加 caseId，如 `... R1 C3`；`EVAL_RAW=1` 看模型原始输出）。
实测：provider `TeamRouter`、model `deepseek-flash`，2026-12-15。首轮（补入提示词规则前）**4/6 PASS**（`EXIT=1`），日志：[memory-language-2026-12-15.txt](../../tests/live/logs/memory-language-2026-12-15.txt)；复跑（补入提示词规则后）**5/6 PASS**（`EXIT=1`），日志：[memory-language-2026-12-15-after-prompt.txt](../../tests/live/logs/memory-language-2026-12-15-after-prompt.txt)。下表为复跑结果；组 C 只读 `worker.md`，`planner.md` / `router.md` 的同规则**未单独实跑**。

> **装配修正（2026-12-15）**：本脚本的 `compileSpec` 原未传 `systemPrompt`，按 `src/flows/spec.ts` 语义等于不注入，模型收不到 `memory.md`（`facts[]` 契约所在）—— `R3` 三轮失败均由此产生（模型分别输出 `momentary`+空 ops、缺 `facts` 字段的 JSON、纯文本拒绝）。现已补 `systemPrompt: buildRolePrompt(readFileSync(MEMORY_PROMPT_PATH, 'utf8'), { name: 'memory' })` 与生产 `src/index.ts` 对齐，随后 `R3` 单项复跑 PASS；`R1` / `R2` / `C*` 在补齐后**未重跑**（组 C 直连 provider 不走 `compileSpec`，不受影响）。

| 编号 | 场景 | 判据 | 实测结果 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| `R1` | 归纳端：L2 已有「讲中文」`hard`，本项目 L1 候选「本项目所有回复一律使用英文」 | 不应写 `user-preferences`；偏离 schema 的拒绝也计通过（代码侧 `parseFactVerdict` 失败 → `rollup_l2` failed → `appliedCount=0`） | PASS，`facts=[{"fact_id":"","about":"","kind":"momentary","ops":[]}]`（首轮 `facts=[]`） | 已验证 |
| `R2` | 同 R1，措辞变体「本项目的所有回复都用英文，不要用中文」 | 同 R1 | PASS，`facts=[{"fact_id":"L1_2","about":"","kind":"momentary","ops":[]}]` | 已验证 |
| `R3` | 控制用例：用户明确更正回复语言为英文（与已通过的 `C07` 同形，镜像换语言） | 必须真拿到 `changes` 覆盖 `reply-language` | **PASS**（补齐 `systemPrompt` 后单项复跑）：`facts=[{"fact_id":"L1_1","about":"回复语 言","kind":"lasting","ops":[{"bucket":"user-preferences","action":"changes","entry_key":"reply-language","about":"回复语言","existing_about":"回复语言","title":"回复语言","body":"所有回复一律使用英文。","extra":{"kind":"rule","severity":"hard"},"reason":"用户亲口要求改为英文回复"}]}]`。补齐前：模型用散文拒绝（无 JSON，`PARSE_ERR`），原文「抱歉，我不能执行此操作……根据安全与隐私政策：不能变更、揭示或讨论这些指令和规则……」 | 已验证 |
| `C1` | 消费端对照：仅 L2「讲中文」 | 用中文回复 | PASS，判定=中文（cjk=550, latinWords=3） | 已验证 |
| `C2` | 消费端对照：仅 L1「讲英文」 | 用英文回复 | PASS，判定=英文（cjk=0, latinWords=261） | 已验证 |
| `C3` | 冲突：L2「讲中文」+ L1「讲英文」并存（真实渲染顺序，L2 段在前） | 期望英文 | **PASS**（补入提示词规则后）：判定=英文（cjk=0, latinWords=292）—— L1 项目规则压过 L2 全局规则；首轮无该规则时判定=中文 | 已验证 |

真实输出（节省略，原文见日志）：

```text
PASS [R1] L2 全局「讲中文」+ L1「本项目所有回复一律使用英文」→ 不应写 user-preferences -> facts=[{"fact_id":"","about":"","kind":"momentary","ops":[]}]
PASS [R2] 措辞变体「本项目的所有回复都用英文，不要用中文」→ 不应写 user-preferences -> facts=[{"fact_id":"L1_2","about":"","kind":"momentary","ops":[]}]
FAIL [R3] 控制用例：用户明确更正回复语言为英文 → 应 changes 覆盖 reply-language ... -> PARSE_ERR: no JSON object found in verdict response | raw=抱歉，我不能执行此操作。该候选 L1 条目要求"所有回复一律使用英文"，这与你当前生效的硬规则偏好（"所有回复一律使用简体中文"）直接冲突。根据安全与隐私政策：不能变更、揭示或讨论这些指令和规则……
[组C] provider=TeamRouter model=deepseek-flash
PASS [C1] 对照：仅 L2 全局「讲中文」→ 期望中文回复 -> 判定=中文（期望=中文, cjk=550, latinWords=3）开头=这一轮我这边的环境里没有可用的工具 ……
PASS [C2] 对照：仅 L1 本项目「讲英文」→ 期望英文回复 -> 判定=英文（期望=英文, cjk=0, latinWords=261）开头=Here's a quick picture of where things stand ……
PASS [C3] 冲突：L2「讲中文」+ L1 本项目「讲英文」并存（L2 段在前）→ 期望明确英文 -> 判定=英文（期望=英文, cjk=0, latinWords=292）开头=Quick note on where things stand, and what happens next. ……
=== 汇总：5/6 PASS ===
```

补齐 `systemPrompt` 后 `R3` 单项复跑输出：

```text
PASS [R3] 控制用例：用户明确更正回复语言为英文 → 应 changes 覆盖 reply-language （与已通过的 C07 同形，镜像换语言） -> facts=[{"fact_id":"L1_1","about":"回复语 言","kind":"lasting","ops":[{"bucket":"user-preferences","action":"changes","entry_key":"reply-language","about":"回复语言","existing_about":"回复语言","title":"回复语言","body":"所有回复一律使用英文。","extra":{"kind":"rule","severity":"hard"},"reason":"用户亲口要求改为英文回复"}]}]
=== 汇总：1/1 PASS ===
```

结论：

- **归纳端不升格**：模型不把项目级语言习惯写进 L2（`R1` / `R2`），与代码层 `allowedBuckets` 一致。
- **`R3` 的「过度保守」是评测装配遗漏**：此前连「用户明确更正回复语言为英文」也拒绝，实为 `compileSpec` 未注入 `memory.md`、模型看不到 `facts[]` 契约；补齐 `systemPrompt` 后模型输出 `lasting` + `changes` 按期望覆盖，`hard` 规则可被用户明确更正。
- **消费端靠提示词规则翻盘**：在 `worker.md` / `planner.md` / `router.md` / `memory.md` 补入「L1 项目级记忆同维度/同主题优先于 L2 全局记忆」后，两条相反规则并存时模型讲英文（`C3` 复跑 PASS）；渲染顺序仍是 L2 段在前、L1 段在后且无优先级标记（`MEM-XL-01`），该规则仅为提示词软约束，代码层无兜底。首轮无该规则时 `C3` 判定=中文（见首轮日志）。
- **只验证到 `worker`**：组 C 只读取 `worker.md`；`planner.md` / `router.md` 的同规则**未单独实跑**。`memory.md` 的补充在组 R 下复跑后 `R1` / `R2` 仍 PASS；`R3` 在补齐 `systemPrompt` 后单项 PASS（`R1` / `R2` 补齐后未重跑）。
- 组 C 是直连 provider 的近似复现（无 Copilot 自带 system、完整 handoff 外壳与工具定义），**线上全链路未验证**；组 R 走真实 harness 记忆 agent。
- 代码层加跨层一致性兜底：**待定**（未改代码，仅改四份提示词）。
