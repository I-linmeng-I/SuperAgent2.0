# SuperAgent 2.0

**面向软件工程与复杂任务的「自动化工厂 / 包工头体系」—— 以「项目 + 任务」为单位调度拆解、派活、门禁校验、独立审计与收口，用户只需在飞书群与话题中表达意图。**

[为什么选择](#为什么是-superagent-20) · [工程亮点](#核心优势与工程亮点) · [系统架构](#系统架构) · [八大设计支柱](#核心设计支柱) · [可读性对照实验](#对照实验与测试结果) · [快速开始](#快速开始与目录结构) · [参考文献](#参考文献与资料索引)

---

## 为什么是 SuperAgent 2.0

在飞书群聊对应「项目」、飞书话题对应「任务」（通信层借鉴 `zarazhangrui/lark-coding-agent-bridge`）的协作形态下，SuperAgent 2.0 聚焦多轮工程协作中的四个高发痛点：

- **只管目标，不逐个喊人**：用户只需在飞书群与话题中 `@` 项目机器人，由「项目包工头 → 任务包工头 → 工人」三层自动拆解、派活、验收与收口，工人对用户不直接暴露。
- **先看懂、再决定**：结构化文件通道与飞书渲染卡片把「改了什么、做到哪一步、风险是什么、下一步怎么回」分层呈现，非技术用户与新手也能快速看懂并决策。
- **独立审计与事实兜底**：审计上下文与执行上下文物理分离，状态流转、门禁校验与合并冲突判定由代码确定性执行，防止角色自述虚报或包工头越权。
- **高缓存命中与克制记忆**：同一任务复用会话与系统提示词前缀，切换角色仅在当轮输入末尾注入角色块；本地 SQLite 记忆只沉淀经过验证的高信噪比结构化条目。

---

## 核心优势与工程亮点

| 维度 | SuperAgent 2.0 做法 | 工程价值 |
| :--- | :--- | :--- |
| **输出呈现与可读性** | 飞书结构化卡片（`schema: '2.0'`）+ 跨轮累计进度 + 明确下一步选项 | 避免长文与术语堆砌，非技术用户与新手也能快速验收与回复 |
| **会话与缓存效率** | 同任务复用会话与静态系统提示词，当轮末尾动态注入角色块 | 维持高前缀缓存命中率，避免切换智能体配置导致缓存失效 |
| **审计与事实权威** | 独立审计上下文 + 已确认事实/机械门禁/代码校验优先于自述 | 降低自我合理化与「嘴上完成」，驳回附带可核对事实依据 |
| **工作区与合并安全** | 单任务 `git worktree` 隔离 + 区分真冲突与脏基线 + 发起人审批门 | 防止串改基线工作区，脏基线可自助提交或丢弃后再合并 |
| **异常与收口容错** | 慢轮看门狗、超时回退与按轮回滚 + 端口/目录残留回收 + 死信队列 | 异常或结单清理失败仍可控收口，不阻塞后续消息投递 |
| **权限与管理界面** | 工具按角色与项目开关 + 网页管理面板与设置页 | 控制工具暴露面，支持可视化观察状态与动态调整配置 |

---

## 系统架构

```mermaid
flowchart LR
  U[用户飞书群 / 话题] --> L[飞书通信层与去重发件箱]
  L --> R[项目包工头 router]
  R --> P[任务包工头 planner]
  P -->|当轮末尾注入角色块| W[独立工作区工人 worker]
  W --> G[门禁 / 变更 / 进度 / 产物文件]
  G --> P
  P -->|独立上下文审计与裁决| D[飞书结构化卡片 / 合并审批]
  P --> M[(本地 SQLite L1/L2 记忆)]
  M --> P
```

- **三层角色模型**：项目包工头（`router`）→ 任务包工头（`planner`）→ 工人（`worker`），职责边界清晰。
- **执行与记忆底座**：底层执行器采用 Copilot CLI（BYOK 模式），记忆与审计系统借鉴 `HKUDS/DeepTutor` 的结构思路与 `vectorize-io/hindsight` 的记忆巩固机制。

---

## 核心设计支柱

### 1. 提示词输出效果与飞书卡片渲染（重点优化）

系统针对长链路多轮协作中的输出可读性、信息密度与终端呈现做了专门优化，拒绝输出散乱长文、术语堆砌或未经整理的思考过程废话：

- **角色块置于当轮输入末尾**：系统提示词在一个任务周期内保持恒定，每次交接由编排层调用 `buildRoleBlock` 在当轮提示词**末尾**动态拼接目标角色块（剥离前置元信息与名称头，保留正文并前置祈使标记，零额外模型调用）。
- **结论先行、通俗易懂**：播报与交接经过专门提示词调优，自动将底层实现细节转化为非技术用户和新手也能一眼看懂的大白话说明，聚焦「改了什么、效果如何、怎么验收、下一步怎么回」。
- **飞书结构化卡片渲染（`schema: '2.0'` vs 纯 Markdown）**：最终对外呈现采用飞书卡片协议渲染结构化区块（状态色标头、自然语言摘要与回复引导、可折叠的「本轮修改」「文件验证」「命令验证」「任务进度」「风险」与「审计判定」等），支持 `full` 与 `compact` 两种详细度模式。

![飞书渲染输出卡片示例](docs/assets/rendered-card.png)

与纯 Markdown 文本相比，上图所示的渲染卡片将状态标识、阶段进展、校验明细与后续操作选项分层排版：核心结论与下一步选项直接展现在首屏，文件改动与验证细节收纳在折叠面板中，既消除了纯文本长段落的视觉淹没感，又让用户无需翻找就能直接做决定。

### 2. 结构化输出优势：随时追查进度与引导下一步

自由文本容易把已完成项、待确认项、风险与下一步建议揉成一团，导致多轮协作后难以追查当前节点。

- **跨轮累计任务进度**：工人每轮写入 `status.json`（声明本轮新增 `done` 与当前剩余 `todos` / `risks`），编排层将 `done` **跨轮累积**到任务级 `progress.json`（位于 `worktree` 之外；超过 20 条时通过轻量模型压缩至 ≤5 条，失败则截断兜底）。播报卡片统一输出 `## 任务进度`（`- [x]` 在前、`- [ ]` 在后），随时看清全局进度。
- **明确引导下一步操作**：交接卡、提问卡与合并审批卡在显眼位置给出下一步回复方式（如确认合并、按编号选方案、补充偏好或点按钮），减少来回沟通成本。
- **四类结构化回传通道同源驱动**：
  - `status.json` → `progress.json`：驱动跨轮累计进度与风险展示。
  - `changes.json`：逐文件改动简介（校验相对路径、≤160 字、≤20 条），**交接播报卡与合并审批卡共享同一份事实源**。
  - `gates.json` → `checklist.md`：工人提出验证门禁，编排代码机械校验后执行。
  - `artifacts.json`：本棒产物文件清单，校验通过后每棒结束自动投递飞书并清空清单。
  - 编排中间文件由 `src/domain/orchestration-files.ts` 统一过滤，不混入代码提交与「本轮修改」列表。

### 3. 记忆系统：为什么只记录这些内容

记忆系统基于本地 `node:sqlite`（WAL 模式，小体积全量注入，**不上向量数据库、不依赖外部记忆服务**），遵循**「低带宽记录、高信噪比、先验证再沉淀」**原则：

- **为什么要克制记录**：
  - **上下文带宽有限**：单任务文本记忆预算约 $10^2 \sim 10^3$ token，只存模型权重无法涵盖的局部、时效性事实。
  - **降低记忆退化与投毒风险**：结合 *WikiTrace*、*FGSE*、*Anchor* 与 *Memory Poisoning* 的研究结论，把未经验证的中间试错或角色自述写入长期记忆，会放大错误或引发行为漂移。
- **只记录边界受限的 L1 / L2 桶**：
  - **L1（跨任务长期层）**：仅沉淀用户画像（`user`）、审计者定位（`assistant`）与硬性协作习惯（`habits`），需满足归一化去重与跨任务晋升门槛。
  - **L2（项目与任务活跃层）**：维护协作偏好（`preferences`）、活跃任务契约（`active_task`）、校准信息（`calibration`，含豁免清理的 `project-position` 短句定位）与工作流图（`workflow`）。
- **五重防漂移与可追溯机制**：借鉴 `vectorize-io/hindsight` 的巩固思路，采用**逐条事实对照判决（Per-Fact Verdict）**代替直接输出增删列表、过滤一次性寒暄（`momentary` vs `lasting`）、执行 1-by-1 去重仲裁、同批冲突以较新者为准并防旧时间戳倒灌，并通过 `raw_turn.db`（含 `attachfile/<hash>`）、`memory_op_log` 与 `memory_watermarks` 留痕可回滚。

### 4. 缓存命中率：通过换角色块而不是换智能体

切换角色时若更换底层 `--agent` 或改动 `system prompt`，会击穿 KV Cache，增加首字延迟与 token 成本。

| 切换方式（Copilot CLI + BYOK `deepseek-flash` 实测，约 2.1 万 token 历史） | KV Cache 命中率 |
| :--- | :---: |
| `system prompt` 保持不变 | **99.6%** |
| `system prompt` 仅改动 1 个字符 | **0%** |
| 将角色卡加在 `system prompt` 最前面 | **0%** |
| **将角色块放在当轮 `user` 消息末尾（本项目方案）** | **99.5%** |

- **固定会话与系统前缀**：同一任务贯穿生命周期复用 `sessionId`，`system prompt` 与工具集一次定死；切换角色时仅在当轮输入末尾追加角色块，命中率稳定在 **99.5%**。
- **收敛工具面与冷启动开销**：工具规模从 167 个（48.6k tok，命中 0%）降至 96 个（32.7k tok）后，命中率恢复至 **95%+**；结合按角色/按项目 MCP 开关（`router` / `planner` / `memory` 全禁，工人按需开启）与空 `COPILOT_HOME` 隔离，冷启动前缀开销从 `43.8k tok / 26s` 降至 `13.9k tok / 10s`。

### 5. 自动编排任务：包工头分发

用户在飞书群（对应项目）与话题（对应任务）中 `@` 项目机器人下达意图，系统按**「项目包工头 → 任务包工头 → 工人」**三层自动拆解、分发与收口：

- **三层分工与隔离**：
  1. **项目包工头（`router`）**：结合活跃任务识别意图（新建、续接、查状态或发指令），自动绑定飞书话题。
  2. **任务包工头（`planner`）**：承担「接线员 + 审计员」，按工作流图决定下一棒角色，生成角色块并推进任务状态机。
  3. **工人（`worker`）**：在独立 `git worktree` 与分配端口（池 `4400–4499`）中执行，产出由机器人按 `[角色名] 我完成了，交给 下一角色` 转发。
- **中止回退与结单清理**：支持慢轮看门狗与自动续跑（`nudge`）；`/stop` 或 `/force-settle` 先秒回执再中止，并按 `interruptedWorkerRoundRewindPoint` 只回退被中止的那一轮，避免误删上一棒已完成产出；结单时按 `web_port` 与工作区路径回收残留进程并清理 `worktree`。

### 6. 独立审计：独立上下文保证审计效果

参考 *Cannot Self-Correct Reasoning Yet* 与 *Constitutional Classifiers*，同一上下文「自审自产」容易产生确认偏误；系统强制**任务会话（审计）与工人会话（执行）独立**：

- **独立上下文判别**：`planner` 不卷入工人的中间试错，仅对照交付物、机械门禁结果与任务契约做独立审计（真实 LLM 审计评测 **36/36 PASS**）。
- **三态判决与灰区上抛**：
  - `PASS`：满足当前阶段事实与门禁要求，推进下一棒或发起合并审批。
  - `REJECT`：存在明确违背项，必须在 `cited_fact_ids` 中引用具体条款（`F*` / `NG*` / `C*`）打回重做。
  - `UNCERTAIN`：缺乏明确条款依据或处于需求灰区时，不擅自放行或驳回，直接转交飞书话题 `@` 用户确认。
- **重开前置复述（Restate-before-Act）**：暂停恢复或偏离回退后，先走独立前置复述短轮核对事实，及时拦截方向偏离。

### 7. 只审计事实：防止包工头乱弄

针对指令层级失效（*Control Illusion*）与自适应绕过（*The Attacker Moves Second*），系统将**状态流转与事实权威锁在代码层（`src/flows/`）**，只认事实、不认自述：

- **四级事实权威（自述优先级最低）**：
  $$\text{已确认事实（用户原话 + source\_turn）} > \text{代码机械门禁（gates.json 实跑结果）} > \text{用户画像与硬习惯} > \text{工人自述}$$
  机械门禁失败或缺少对应文件改动时，不得仅凭工人自述判过。
- **代码独占控制流**：`confirmed_facts` 仅采纳用户原文与 `source_turn` 指针；熔断计数、阶段流转（`FLOW_OWNED_ACTIVE_TASK_FIELDS`）与发起人合并审批校验（`initiator_user_id`）由代码维护，不受模型自由文本影响。
- **事务级合并预演**：合并前通过 `git merge --no-ff --no-commit` 探针区分**真实代码冲突**（存在 `MERGE_HEAD` 或 `unmerged` 条目，走冲突修复轮）与**基线工作区脏阻断**（`blocked`，推送「提交基线改动并合并 / 丢弃基线改动并合并」自助卡），避免误报冲突或破坏工作区。

### 8. 工作流：结合记忆系统

工作流不硬编码在流程分支中，而是存放在 L2 `workflow` 记忆桶中，随项目与任务演进：

- **首单初始化建图（Bootstrap）**：新建项目首单围绕「项目定位 + 工作流」沟通，完成后由 `memory-agent` 将项目定位写入 `calibration.project-position`，并将角色节点、交接关系、预期产出与驳回上限归纳进 `workflow` 桶（若初始化任务被驳回，自动撤销已写入的 `project-position`）。
- **记忆驱动编排分发**：后续正式任务读取 `workflow` 桶中的节点定义校验交接、拼接角色块并约束单节点驳回次数。
- **反馈闭环与整桶对账**：任务中调整协作流程或分工时，记忆维护管道通过 `add` / `supersede` / `invalidate` 更新工作流，并在每棒交接、结单及非 `PASS` 出口触发维护，形成「**工作流记忆 → 编排分发 → 独立审计 → 记忆巩固 → 下一轮编排**」闭环。

---

## 对照实验与测试结果（`docs/test/prompt-comparison.md`）

以下对比来自 `docs/test/prompt-comparison.md` 的同题对照实验（测试时间 `2026/12/9 01:39:18`，模型 `TeamRouter/deepseek-flash`，推理强度 `reasoning=medium`）：
- **对照组 A**：无提示词优化、直接调用裸模型的原始输出。
- **实验组 B**：经 SuperAgent 2.0 角色提示词约束、机械门禁校验、独立审计与结构化卡片渲染后的完整交付输出。

> **评估重点说明**：本对照实验评估的核心是**输出效果（可读性、易懂性、信息层次感与下一步行动引导）**，即非技术用户与新手能否不费力地看懂改动并做出下一步决策。

### 可读性与易懂性对比汇总

| 测试场景 | 对照组 A（裸模型原始输出） | 实验组 B（SuperAgent 2.0 结构化输出） | 可读性与易懂性核心差异 |
| :--- | :--- | :--- | :--- |
| **场景 1：模糊许愿加功能**<br>（非技术用户想加「暗黑模式」） | 堆砌工程实现术语（CSS 变量、十六进制色号、`localStorage` 键名、`jsdom` 冒烟测试、内联脚本检查），非技术用户需要自己猜这些术语代表什么体验 | **先给大白话结论与本地预览链接**，再用三步日常操作教用户怎么亲手试效果，最后给出「直接合并 / 微调颜色或位置」的明确回复话术；技术明细全部折叠收纳 | 实验组 B **零术语门槛、层次清晰**，用户一眼看懂「做成了什么样、怎么试、怎么回」 |
| **场景 2：只报现象修 Bug**<br>（不懂技术的用户报「刷新后待办全丢了」） | 从代码数据结构讲起（把字符串数组改成 `[{text, done}]`、`try/catch` 容错、Node + stub DOM 9 项断言），读起来像开发者的自检日志 | **紧扣用户报修的两个痛点现象**逐一回应「为什么修好了」，给出「打开页面 → 加两条待办 → 刷新页面看还在不在」的直观验收步骤，并用通俗语言提醒无痕模式等边界 | 实验组 B **直接回答用户痛点**，把晦涩的存储逻辑翻译成人人可复现的验收动作 |
| **场景 3：畏手畏脚的新手求助**<br>（怕改坏现有个人主页，只敢先看方案） | 纯文字罗列方案 A/B/C 的色号、圆角像素与字号参数，新手必须在脑海里凭空想象「极简白 / 冷淡灰蓝 / 暖米色」长什么样 | **第一句话先给定心丸**（「还没动你的正式主页，随时可撤回」），并排生成三套可视化风格预览页与截图产物，最后引导用户只需回一句「选 A / 选 B / 交给你定」 | 实验组 B **消除新手焦虑、所见即所得**，把抽象参数变成直观视觉对比与一句话选择题 |

### 对照结论摘要

1. **可读性大幅提升（首屏抓重点，细节可折叠）**：实验组 B 通过飞书结构化卡片将「通俗结论 + 验收方法 + 下一步怎么回」放在最显眼位置，而将文件修改列表、门禁命令输出、任务进度清单折叠收纳，彻底告别大段纯文本刷屏。
2. **易懂性显著增强（用户语言替代开发者黑话）**：实验组 B 自动把底层代码实现翻译为用户可感知的界面变化与操作步骤，非技术用户无需理解 DOM、存储结构或测试框架即可完成验收。
3. **强行动引导（每轮都有清晰抓手）**：相比对照组 A 结束在平铺直叙的技术汇报，实验组 B 在每一轮结尾都给出了现成的回复选项，引导用户顺畅推进下一步。

---

## 快速开始与目录结构

### 环境要求

- **Node.js**：`^22.12.0 || ^24.0.0 || >=26.0.0`（使用内置 `node:sqlite`）
- **Git**：支持 `git worktree`
- **飞书应用凭证**：已开启机器人能力与长连接事件订阅的飞书自建应用（App ID / App Secret）
- **要自己先装好的工具**：工具目前支持 codex、copilot(vs code)、zcode —— 你自己装好并登录，本工具直接用你已装好的那个

### 安装与运行

**Windows（PowerShell，复制粘贴即用）：**

```powershell
.\start.bat
```

脚本会先检测缺 Git / Node / 依赖，缺什么就装什么，然后启动系统并自动打开新手引导页。

- 想先看一遍「下载安装」长什么样：`.\start.bat -mock`（三项都走一遍模拟下载，不真装）
- 直接做真实安装：`.\start.bat -real`

> 必须写 `.\start.bat`：PowerShell **不会**从当前目录加载命令，只写 `start.bat` 会报「无法将 … 识别为 cmdlet」。不需要设置任何环境变量。

**macOS / Linux：**

```bash
./start.sh          # 或双击 start.command
./start.sh -mock    # 预览安装过程
./start.sh -real    # 真实安装
```

**手动（开发用）：**

```bash
npm install
npm start
```

### 常用开发与验证命令

```bash
# 类型检查（零错误门禁）
npm run typecheck

# 运行离线单测与集成测试（排除需真实外部凭证的 live 测试）
npm run test:unit

# 运行执行层（Harness）专项测试
npm run test:harness

# 运行真实飞书 / 真实模型联调测试（需配置对应环境变量）
npm run test:live
```

### 仓库目录结构

```text
SuperAgent2.0/
├── AGENTS.md                 # 仓库协作规范与核心架构速览
├── package.json              # 依赖与脚本定义
├── data/                     # 运行时配置、去重账本、日志与各项目数据目录
├── docs/                     # 完整设计文档、预览示例与实测报告
│   ├── architecture.md       # 三层体系与飞书消息模型
│   ├── framework.md          # 代码分层、端口契约与实现进度
│   ├── memory.md             # L1/L2 SQLite 记忆系统设计
│   ├── orchestration.md      # 编排状态机、初始化任务与交接闭环
│   ├── harness-capabilities.md # 执行层能力、缓存与按轮回退实测
│   ├── references.md         # 学术论文与开源项目参考索引
│   ├── preview/              # 9 类飞书卡片渲染效果预览
│   └── test/                 # 提示词可读性对照、审计、记忆与通信实测记录
├── src/
│   ├── index.ts              # 进程入口与多项目运行时装配
│   ├── domain/               # 领域模型、端口定义、门禁与进度结构校验
│   ├── config/               # 全局与项目级配置解析、默认值单一来源
│   ├── lark/                 # 飞书通信层、卡片构建、去重与死信发件箱
│   ├── harness/              # Copilot SDK 封装、会话路由、MCP 开关与按轮回退
│   ├── agents/               # 四大角色壳（router/planner/worker/memory）与提示词
│   ├── memory/               # L1/L2 SQLite 存储、Verdict 翻译、硬校验与维护管道
│   ├── session/              # 原始轮次转录库（raw_turn.db）与附件归档
│   ├── flows/                # 核心编排流（入站路由、交接、审计、门禁、合并与结单）
│   ├── git/                  # Worktree 生命周期、合并探针与残留进程回收
│   └── panel/                # 本地 Web 观察面与动态设置页
└── tests/                    # 覆盖 domain/lark/harness/memory/flows/git/panel 的测试集
```

---

## 参考文献与资料索引（`docs/references.md`）

本项目的架构设计与工程取舍建立在以下前沿学术研究与开源实践之上（完整推导、源码行号与实测映射详见 [docs/references.md](docs/references.md)）：

### 1. 独立审计、对齐护栏与防自我合理化
- **Constitutional Classifiers**（Anthropic, `arXiv:2501.18837`）与 **Constitutional Classifiers++**（Anthropic, `arXiv:2601.04603`）：独立分类器与联合上下文审校（Exchange Classifiers），支撑任务会话与工人会话强制分离及误拒率控制。
- **Deliberative Alignment**（OpenAI, `arXiv:2412.16339`）：判决前强制对照显式条款推理，支撑审计员判 `REJECT` 时必须精确引用 `F* / NG* / C*` 事实编号。
- **Large Language Models Cannot Self-Correct Reasoning Yet**（ICLR 2024, `arXiv:2310.01798`）与 **Critical Survey on Self-Correction**（TACL 2024, `arXiv:2406.01297`）：证明无外部独立判据的内在自纠会使推理退化，确立「执行与审计必须分离 + 外部机械门禁」。
- **ShieldGemma**（Google DeepMind, `arXiv:2407.21772`）、**ToolSafe**（ACL 2026 Findings, `arXiv:2601.10156`）与 **AgentDoG**（`arXiv:2601.18491`）：支撑 `PASS / REJECT / UNCERTAIN` 三态裁决、重开前置复述（Restate-before-Act）与结构化偏离归因。

### 2. 指令层级、控制流硬隔离与语义事务
- **The Instruction Hierarchy**（OpenAI, `arXiv:2404.13208`）：确立「已确认事实 > 代码机械门禁 > 用户画像/硬习惯 > 工人自述」四级权威。
- **CaMeL: Defeating Prompt Injections by Design**（Google DeepMind, `arXiv:2503.18813`）、**Control Illusion**（AAAI 2026, `arXiv:2502.15851`）与 **The Attacker Moves Second**（`arXiv:2510.09023`）：证明仅靠提示词口头约束存在「控制幻觉」与自适应绕过风险，关键状态流转、门禁执行与熔断计数器必须锁在 `src/flows/` 代码层。
- **Cordon: Semantic Transactions for Tool-Using LLM Agents**（`arXiv:2606.17573`）与 **AttriGuard**（`arXiv:2603.10749`）：支撑 `git worktree` 隔离、`git merge --no-ff --no-commit` 预演审批与 `SessionHandle.rewind` 按轮回退的任务级语义事务边界。

### 3. 记忆系统克制记录、防投毒与巩固机制
- **From Untrusted Input to Trusted Memory**（`arXiv:2606.04329`）：揭示长期记忆写入脆弱点，支撑 `confirmed_facts` 严禁采纳工人自述、只认用户原话 + `source_turn` 指针。
- **WikiTrace**（`arXiv:2611.14320`）、**FGSE**（`arXiv:2611.14326`）、**Anchor**（`arXiv:2611.10382`）、**E2L**（`arXiv:2611.32390`）、**Epistemic Akrasia**（`arXiv:2611.14889`）与 **Revisiting LLMs as Context Engineers**（`arXiv:2611.30494`）：论证未经验证的经验积累会导致「记忆诱导退化（Memory-Induced Degradation）」，支撑本项目「低带宽高信噪比、先验证再沉淀、不做跨项目群聊泛化总结」的克制记忆路线。
- **ACE**（`arXiv:2510.04618`）、**MAPE**（`arXiv:2611.17068`）、**SimplEvo**（`arXiv:2611.11509`）、**SPAR**（`arXiv:2611.01695`）与 **LUCID**（`arXiv:2611.31595`）：支撑可演化工作流上下文、保留原始会话证据（`raw_turn.db`）与前后置校准回滚。

### 4. 核心参考开源项目与仓库内文档
- **上游与机制借鉴**：
  - [`zarazhangrui/lark-coding-agent-bridge`](https://github.com/zarazhangrui/lark-coding-agent-bridge)：飞书群聊/话题通信桥接模型。
  - [`HKUDS/DeepTutor`](https://github.com/HKUDS/DeepTutor)：分层记忆组织结构参考。
  - [`vectorize-io/hindsight`](https://github.com/vectorize-io/hindsight)：逐条事实对照判决（Per-Fact Verdict）、去重仲裁、防旧事实倒灌与 `MISSION` 置入 User 消息保缓存机制。
- **仓库内延伸阅读**：
  - 架构与编排：[AGENTS.md](AGENTS.md) · [docs/architecture.md](docs/architecture.md) · [docs/framework.md](docs/framework.md) · [docs/orchestration.md](docs/orchestration.md) · [docs/memory.md](docs/memory.md)
  - 实测与预览：[docs/test/prompt-comparison.md](docs/test/prompt-comparison.md) · [docs/test/audit-handoff.md](docs/test/audit-handoff.md) · [docs/test/memory.md](docs/test/memory.md) · [docs/test/feishu-IO.md](docs/test/feishu-IO.md) · [docs/preview/](docs/preview/)

