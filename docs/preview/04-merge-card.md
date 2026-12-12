# 04 · 合并审批卡（CardKit 2.0 卡片）

> **何时出现**：审计放行后需要你点头合入基线时。
> **谁产出**：正文由 `src/flows/render-card.ts` → `renderMergeCardBody` 拼，外层由
> `src/lark/outbound.ts` → `buildMergeCard` 套，经 `Notifier.sendMergeCard` 发出。
> **注意**：这是**真卡片**（`schema: '2.0'`），不是 markdown 消息 —— 卡片支持 `<font color='枚举'>`、`text_size`、
> `hr`、按钮、`collapsible_panel`、header 配色。播报卡现在也是 CardKit 卡片（蓝底角色顶栏），
> 「本轮修改」「文件验证」「命令验证」三节统一做成独立折叠面板：修改默认收起，验证全过默认收起、报错自动展开；
> `## 命令验证` 里**两条以上命令**时，每条命令再套一个**子折叠面板**（标题即指令，失败的那条默认展开）。

分层的原因：`lark/` 层不认识「本轮修改」这类业务概念，只负责套 header 和按钮；
正文长什么样全在 `flows/` 里算好。所以调排版不用碰 `lark/`。

---

## 卡片外观（无冲突）

```text
┌──────────────────────────────────────────────────┐
│ 任务 T-20261201-07 待合并                          │  ← header，蓝色（有冲突时变橙色）
│                                                  │
│ 任务 `T-20261201-07` 已完成，请审核合并。            │  ← 正文首行，唯一一处说「完成」
│                                                  │
│ ────────────────────────────────────────────────  │
│                                                  │
│ # 本轮修改 · 2 个文件 +24 −0                     │  ← 折叠面板标题，默认收起
│                                                  │
│ - **average.ts** `src/util/` +24 −0              │  ← 展开后：+N 绿、−M 红
│                                                  │
│ > 新增 average()，对空数组返回 0…                  │  ← 简介（来自 changes.json）
│                                                  │
│ - **logo.png** `assets/` 二进制                   │  ← 二进制着 orange
│                                                  │
│ ## 文件验证 （1/1）                               │  ← 折叠面板，全过绿收起/失败展开
│ - ✔ `src/util/average.ts`                        │
│                                                  │
│ ## 命令验证 （1/1）                               │  ← 折叠面板，全过绿收起/失败展开
│                                                  │
│ **验证指令：`node -e check-average`**             │
│                                                  │
│   average([])=0 / average([1,2,3])=2             │  ← 代码块，最多留最后 25 行
│                                                  │
│ - ✔ 通过（exit 0）                                │  ← 结论在代码块外，才上得了色
│                                                  │
│ ────────────────────────────────────────────────  │  ← hr 元素
│ [ 批准合并 ]  [ 打回返工 ]  [ 直接驳回 ]           │
└──────────────────────────────────────────────────┘
```

**没有「任务完成审核」这类总标题，也没有 `**标题**：…` 那行。** 标题只在 header 里出现一次，
正文直接从「任务 … 已完成」开始 —— 和完整版 handoff 卡同一口径。

## 卡片外观（有冲突）

```text
┌──────────────────────────────────────────────────┐
│ 任务 T-20261201-08 待合并                          │  ← header 变橙色（tone = warning）
│                                                  │
│ 任务 `T-20261201-08` 已完成，请审核合并。            │
│                                                  │
│ ────────────────────────────────────────────────  │
│                                                  │
│ ⚠️ 存在冲突（工人已处理冲突，需在 worktree 内复核）：│  ← 冲突块排在最前
│ - **average.ts** `src/util/` +24 −0              │  ← 和「本轮修改」同一套文件行
│ - **average.test.ts** `tests/util/` +41 −0       │
│                                                  │
│ > 与 main 上的 average() 重名。保留了本分支的签名…  │  ← 工人自述，整体包成引用块
│                                                  │
│ ────────────────────────────────────────────────  │
│                                                  │
│ # 本轮修改 · 2 个文件 +65 −0                     │  ← 折叠面板，默认收起
│ …                                                │
└──────────────────────────────────────────────────┘
```

冲突块的两种开口，取决于工人在本轮有没有留下处理说明（`conflict-resolution.md` 非空）：

| 情况       | 开口原文                                                          |
| ---------- | ----------------------------------------------------------------- |
| 工人动过手 | `**⚠️ 存在冲突（工人已处理冲突，需在 worktree 内复核）：**`   |
| 工人没碰   | `**⚠️ 存在冲突（工人尚未处理冲突，需在 worktree 内解决）：**` |

> 故意不写「已解决」：合并预演此刻仍然是冲突，说「已解决」等于替工人背书。
> 「已处理」只陈述工人写了说明这件事，复核责任仍在你。

## 正文的拼接规则

顺序固定，`---` 分隔（`SECTION_SEPARATOR = '\n\n---\n\n'`）：

1. 首行：``任务 `T-…` 已完成，请审核合并。``
2. 冲突块（有 `conflictFiles` 时）
3. `# 本轮修改 · N 个文件 +X −Y`（有 `changedFiles` 时）→ 折叠面板（默认收起）
4. `## 文件验证 （passed/total）` / `## 命令验证 （passed/total）`（有对应 gate 时）→ 各自独立折叠面板（全过默认收起、有失败自动展开；相邻折叠面板间不插 `hr`）；命令验证 ≥2 条时每条命令再套一层子折叠面板
5. `**摘要**：`（有 `summary` 时）

**缺数据就整节不出现**，不留空壳标题。所以生产卡经常只有前 1、3、4 节 ——
`inbound.ts` 结单时**不传 `summary`**，`**摘要**：` 只在少数路径出现。

## 正文原始元素（准确文本）

**首行**

```markdown
任务 `T-20261201-07` 已完成，请审核合并。
```

**冲突块**（`conflictFiles` 非空时；有统计的文件行带 `+N −M`，没有就只给文件名）

```markdown
**⚠️ 存在冲突（工人尚未处理冲突，需在 worktree 内解决）：**
- **average.ts** `src/util/` <font color='green'>+24</font> <font color='red'>−0</font>
- **assets.ts** `src/panel/`
```

工人给了说明时，说明单独一段、整体包成引用块：

```markdown
> 与 main 上的 `average()` 重名。保留了本分支的签名（空数组返回 0），把 main 上的 JSDoc 合并进来。
```

**`# 本轮修改 · N 个文件 +X −Y`** —— 整节变成**默认收起**的折叠面板；标题行只放统计，
展开后每个文件一行，行下缩进一个 blockquote 放简介：

```markdown
# 本轮修改 · 2 个文件 <font color='green'>+24</font> <font color='red'>−0</font>

- **average.ts** `src/util/` <font color='green'>+24</font> <font color='red'>−0</font>

> 新增 average()，对空数组返回 0，非数字元素直接抛 TypeError

- **logo.png** `assets/` <font color='orange'>二进制</font>

> 替换为透明底版本
```

文件名 = 末段，目录 = 带尾斜杠的前缀（根目录的文件只出文件名）。
配色统一用飞书 CardKit 2.0 颜色枚举（不支持 hex）：`+N` / 全通过走 `green`、`−M` / 失败走 `red`、二进制 / 部分通过走 `orange`。

**`## 文件验证`**（`type: 'file_exists'` 的 gate；独立折叠面板，全过收起 / 有失败自动展开）

```markdown
## 文件验证 <font color='green'>（1/1）</font>
- <font color='green'>✔</font> `src/util/average.ts`
```

**`## 命令验证`**（`type: 'command_pass'` 的 gate；独立折叠面板，一条 gate 一组「指令 → 输出 → 结论」）

````markdown
## 命令验证 <font color='red'>（0/1）</font>

**验证指令：`npm run lint`**

```cmd
src/util/average.ts
  12:7  error  Unexpected any. Specify a different type
```

- <font color="#f78381">✘ 失败（exit 2）</font>
````

三种结论，都在代码块**外面**（块内不着色）：

| 情况 | 原文                                                 |
| ---- | ---------------------------------------------------- |
| 通过 | `- <font color="#5fb862">✔ 通过（exit 0）</font>` |
| 失败 | `- <font color="#f78381">✘ 失败（exit N）</font>` |
| 超时 | `- <font color="#f78381">✘ 超时</font>`           |

输出为空（例如 `tsc` 通过时一句话不说）就**不生成空代码块**，直接给结论。

**两条以上命令**时，每条命令再折成一个**嵌套子折叠面板**（`renderBodyElements` 把明细里 `### ` 起头的标题拆成子面板；标题即指令、带 ✔/✘ 图标）：

````markdown
## 命令验证 <font color='orange'>（1/2）</font>

### <font color='green'>✔</font> **`npm test`**

```cmd
 Test Files  91 passed (91)
```

- <font color='green'>✔ 通过（exit 0）</font>

### <font color='red'>✘</font> **`npm run lint`**

- <font color='red'>✘ 失败（exit 2）</font>
````

**失败的子面板默认展开**、通过的子面板默认收起；只有一条命令时退回平铺的「验证指令：`…`」行、不套子面板。

两节之间也是 `---` 分隔；**不套 `## 验证` 总标题** —— 多一层标题在飞书里看不出层级，
只多一条分隔线和一次视觉跳级。哪类 gate 没有就不出哪一节的标题。

**`**摘要**：` 段**（有 `summary` 时）

```markdown
**摘要**：
给 `util` 补上 `average()`，空数组安全；顺带补了单测与图标资源。
```

## 卡片外层结构

```
{
  schema: '2.0',
  config: { summary: { content: title } },      // 通知栏预览，直接吃 title
  header: {
    title: { tag: 'plain_text', content: title },  // ← 全卡唯一一处标题
    template: tone === 'warning' ? 'orange' : 'blue',
  },
  body: {
    elements: [
      { tag: 'markdown', content: '任务 `T-…` 已完成，请审核合并。' },
      { tag: 'hr' },
      { tag: 'collapsible_panel', expanded: false,      // ← 本轮修改节，默认收起
        header: { title: { tag: 'markdown', content: '**本轮修改** · 2 个文件 <font color=\'green\'>+24</font> <font color=\'red\'>−0</font>' }, … },
        elements: [ { tag: 'markdown', content: '<文件行…>' } ] },
      { tag: 'collapsible_panel', expanded: false,      // ← 命令验证节，全过收起 / 失败展开
        header: { title: { tag: 'markdown', content: '**命令验证** <font color=\'green\'>（1/1）</font>' }, … },
        elements: [ { tag: 'markdown', content: '<验证明细…>' } ] },
      { tag: 'hr' },
      { tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
        columns: [批准合并/primary, 打回返工/default, 直接驳回/danger] },
    ],
  },
}
```

- `title` 由 `flows/` 决定，`lark/` 原样放到 header 和 `config.summary`，**不自己拼**。
- 正文由 `flows/` 侧 `renderBodyElements` 按 `SECTION_SEPARATOR` 切成**多个**元素：
  普通节是 `markdown`，节间补 `hr`（相邻折叠面板之间、`## 任务进度` → `## 风险` 之间、`planner 判定` 下方不插 `hr`），
  `# 本轮修改`、`## 文件验证`、`## 命令验证` 各自转成 `collapsible_panel`（基线清理卡的 `# 会被覆盖的改动` 走同一条路）。
  `## 命令验证` 里两条以上命令时，该面板的 `elements` 再按 `### ` 标题拆成**嵌套** `collapsible_panel`（失败子面板 `expanded: true`）。
- 播报卡同样有蓝底角色 `title`（如 `[worker]`），通过 `buttons: []` 省略底部审批按钮；若本棒声明了端口服务，则把启动服务区直接拼在 `elements` 末尾。
- 按钮是 `column_set` 里的 `button`，`behaviors: [{ type: 'callback', value: { action, taskId, projectId } }]`。

## 每节的数据从哪来

| 节            | 数据源                                                    | 缺了会怎样                                                                    |
| ------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `+N −M`    | git numstat（`FileChangeStat`），**不由模型生成** | —                                                                            |
| 文件简介      | `changes.json`（工人显式声明，≤160 字、≤20 条）       | 回退到从工人正文里正则抽 `**文件名**` + 紧邻 `>` 行；再没有就只有裸文件名 |
| 冲突清单      | 合并预演（探一次 dry merge）                              | 无冲突则整块不出现                                                            |
| 冲突说明      | `conflict-resolution.md`                                | 退化成「工人尚未处理冲突」                                                    |
| 文件/命令验证 | `gates.json` → `GateOutcome[]`                       | 整节不出现                                                                    |
| 摘要          | `MergeCardParams.summary`                               | 整节不出现（生产结单路径就没传）                                              |

> 简介走 `changes.json` 而不是让卡片去猜：正则抽 `**文件名**` 一旦格式偏了会**静默抽空**，
> 卡片看起来正常但简介全丢。结构化声明是唯一可靠通道，`worker.md` §六 已写死要求。

## 初始化任务的合并卡

**与正式任务完全同构** —— 走同一段 `sendMergeCard` 调用、同一个 `title` 模板、同一张正文。
初始化任务没有旁路：不自动并基线，同样发卡、同样等你点「批准合并」。

差异只来自**数据**，不来自代码：

| 节              | 初始化任务       | 原因                                                              |
| --------------- | ---------------- | ----------------------------------------------------------------- |
| 首行 + 本轮修改 | 有               | 同一条 `changedFiles` 路径                                      |
| 冲突块          | 有（有冲突时）   | 同一条 `probeMerge` 预演                                        |
| 验证节          | **不出现** | 初始化剧本没有门禁 → 无 `gates.json` → `summary.gates` 为空 |
| 摘要            | 不出现           | 生产结单路径从未传 `summary`（正式任务同样没有）                |

```text
任务 T-20261201-01 待合并              ← header（template: default）
任务 `T-20261201-01` 已完成，请审核合并。

---

# 本轮修改 · 1 个文件 +8 −2

- `AGENTS.md`  +8 −2

---

[ 批准合并 ]   [ 打回返工 ]   [ 直接驳回 ]
```

要让验证节也出现，得先给初始化剧本加门禁（未做，`未确认`）；卡片本身不需要改。

## 三按钮的行为

| 按钮     | 类型    | 行为                                                                         |
| -------- | ------- | ---------------------------------------------------------------------------- |
| 批准合并 | primary | 先探一次 → 干净才真合并 → 清 worktree → 补归纳 → 关任务 → 播报          |
| 打回返工 | default | 中止合并 → 章程 `phase` 回 `active` → 自动结算重跑（**不结单**） |
| 直接驳回 | danger  | 中止合并 → 清 worktree → 补归纳 → 关任务 → 删任务目录 → 播报            |

卡片只认**建单时那个人**（`initiator_user_id`）的点击，其他人点无效。

## 点完之后回你的短回执

全部走 `Notifier.sendText`，`format: 'markdown'`，单条独立消息，不再带卡片。

**批准合并（两种）**

```text
[planner] 已合并，worktree 已清理，任务结单。改动已进基线，可以到实际仓库确认效果了。
```

```text
[planner] 该任务的改动已在基线里，无需再合并，worktree 已清理，任务结单。改动已进基线，可以到实际仓库确认效果了。
```

临时工作区被残留进程锁住、没删掉时，只把这半句换成具体目录，**不另发一张「运行时错误」卡**（`EBUSY` 原文用户看不懂，这张播报已经说清怎么办；后台清扫任务随后还会再试）：

```text
[planner] 已合并，任务临时工作区（`D:\...\.worktrees\SkiAdventure\t-mxhnfnhg-001`）没能删除，请后面手动删除，任务结单。改动已进基线，可以到实际仓库确认效果了。
```

**打回返工（两种，取决于结算通道）**

```text
[planner] 自动结算未接入；任务已回到 active，未提交、未结单。
```

```text
[planner] 自动结算未完成：<失败原因> 任务未结单。
```

**直接驳回**

```text
[planner] 已驳回，任务结单。worktree 已清理，任务目录随后清理。
```

## 点不了 / 合并失败

```text
[planner] 这张合并卡片只认任务发起人，你这次的点击没有生效。需要处理的话请让发起人来点，或让他直接跟我说。
```

```text
[planner] 合并冲突（src/panel/assets.ts）。已启动一轮自动修复；完成后会重新发合并卡片，请你再次决定。
```

```text
[planner] 冲突自动修复未完成：<失败原因> 任务未结单。
```

> 注：冲突路径会再发一张新合并卡片（`mode: 'card'`），合法文件用「、」连接；一个文件都没有时写「未列出文件」。
