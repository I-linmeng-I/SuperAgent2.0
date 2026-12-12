# 研究参考资料与论文索引

用途：汇总 SuperAgent 2.0 在**任务审计（防偏离 / 防误杀）**与**常驻记忆维护（归纳 / 去重 / 防倒灌）**设计中参考的前沿论文与开源实现，以及与本项目实测数据的对应关系，便于后续研究与论文撰写。

> **链接核验状态说明**：
> - 本文档第一、二节全部 **13 篇论文**（5 篇 2024–2025 奠基论文 + 8 篇 2025.10–2026.06 最新论文）的 arXiv ID、发表日期、作者与摘要均于 2026-11-24 通过 Semantic Scholar API **已验证**。
> - `vectorize-io/hindsight` 仓库的源码路径、行号与结论均于 2026-11-24 通过 GitHub 源码检索 **已验证**。
> - 第五节 **14 篇 2025.10–2026.11 论文** + 4 篇经典基线（2023–2024）的 arXiv ID、标题、发表日期与摘要均于 2026-11-25 通过 arXiv Atom API **已验证**；本节所有数值均可在对应摘要原文中查到。

---

## 一、奠基论文：安全审核与防破甲（2024–2025 上半年）

本项目将「任务偏离审计与完成判定」建模为与大模型安全审核同构的问题，核心矛盾同样是 **漏放（False Negative / 破甲）** 与 **误杀（Over-refusal / 过严烧 token）** 的权衡；差异在于本项目允许将低确定性灰区（`UNCERTAIN`）交由人工裁决。

| 机构 | 论文标题与作者 | 日期 | 链接（状态） | 核心机制 | 在本项目的映射 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| Anthropic | *Constitutional Classifiers: Defending against Universal Jailbreaks across Thousands of Hours of Red Teaming* (Mrinank Sharma, Meg Tong, Jesse Mu et al.) | 2025-01-31 | <https://arxiv.org/abs/2501.18837>（已验证） | 独立于主模型的输入/输出双侧分类器；在**误拒率预算（Over-refusal Budget）**约束下以显式条文对抗红队越狱 | 任务会话与工人会话强制分离；以可枚举红线替代模糊主观审核；设误拒率目标 `< 3%`（见 [test/audit-handoff.md](test/audit-handoff.md) §六） |
| OpenAI | *Deliberative Alignment: Reasoning Enables Safer Language Models* (Melody Y. Guan, Manas R. Joglekar, Eric Wallace et al.) | 2024-12-20 | <https://arxiv.org/abs/2412.16339>（已验证） | 判决前强制逐条对照显式规范（Spec）进行结构化推理，避免直觉式误判或漏判 | 审计员判 `REJECT` 时必须在 `cited_fact_ids` 中精确引用具体条款（`F*` / `NG*` / `C*`）；无条款可引改判 `UNCERTAIN`（见 [architecture.md](architecture.md) §6.1） |
| OpenAI | *The Instruction Hierarchy: Training LLMs to Prioritize Privileged Instructions* (Eric Wallace, Kai Xiao, R. Leike et al.) | 2024-04-19 | <https://arxiv.org/abs/2404.13208>（已验证） | 建立指令信任层级（System > User > Tool/Untrusted Output），低权限文本不得覆盖高权限指令 | 确立「已确认事实 > 代码门禁 > 用户画像/硬习惯 > 工人自述」四层优先级 |
| Google DeepMind | *ShieldGemma: Generative AI Content Moderation Based on Gemma* (Wenjun Zeng, Yu-Chi Liu, Ryan Mullins et al.) | 2024-07-31 | <https://arxiv.org/abs/2407.21772>（已验证） | 输出概率/置信度而非裸二元标签，支持切分「明确通过 / 明确拦截 / 不确定灰区」 | 审计三态判决 `PASS / REJECT / UNCERTAIN`；灰区直接路由至话题内 `@用户` |
| Google DeepMind | *Defeating Prompt Injections by Design* (CaMeL, Edoardo Debenedetti, Ilia Shumailov, Tianqi Fan et al.) | 2025-03-24 | <https://arxiv.org/abs/2503.18813>（已验证） | **控制流（Control Flow）**与**数据流（Data Flow）**硬隔离，关键状态转移不由不可信自然语言驱动 | 完成判定拆为代码层动态机械门禁（worktree 内 `gates.json` 由代码机械校验后直接执行）+ LLM 语义审计；熔断计数器由 `flows/` 独占维护 |

---

## 二、最新前沿论文（2025 下半年 – 2026.06）：级联防误杀、控制幻觉、防记忆投毒与语义事务

以下 8 篇 2025.10–2026.06 最新论文直接回应了「如何进一步降低漏放与误杀」「为何纯提示词防御不够」「Agent 长期记忆如何防投毒」四大核心问题，可直接作为论文 Related Work 与 Motivation 依据：

| 方向 | 论文标题与作者 | 日期 | 链接（状态） | 核心结论与新方案 | 对本项目的直接启发 / 论证价值 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **生产级级联防误杀** | *Constitutional Classifiers++: Efficient Production-Grade Defenses against Universal Jailbreaks* (Hoagy Cunningham, Jerry W. Wei, Zihan Wang et al., Anthropic) | 2026-01-08 | <https://arxiv.org/abs/2601.04603>（已验证） | ① **Exchange Classifiers**：结合完整对话上下文联合审校，而非孤立审输出；② **两级级联（Two-stage Cascade）**：轻量分类器全量初筛，仅可疑灰区升级至昂贵强审核器；③ 线性探针 + 外部审核器集成，大幅降低算力开销与误拒率 | 借鉴其 **Exchange Classifiers**（联合上下文审校）；级联机制因单人单机无需为高并发压算力，**本项目已定直接选用最强模型承担审计（不做两级级联）**，并保留代码层机械门禁与熔断兜底 |
| **自适应攻击反证** | *The Attacker Moves Second: Stronger Adaptive Attacks Bypass Defenses Against LLM Jailbreaks and Prompt Injections* (Milad Nasr, Nicholas Carlini, Chawin Sitawarin et al.) | 2025-10-10 | <https://arxiv.org/abs/2510.09023>（已验证） | 静态测试集评估会高估防御效果；面对自适应攻击者，纯语义/静态防御可被系统性绕过 | **论文 Motivation 强支撑**：论证单靠 LLM 读文本审计必然存在绕过风险，必须结合确定性代码门禁 + 人工兜底 |
| **指令层级失效反证** | *Control Illusion: The Failure of Instruction Hierarchies in Large Language Models* (Yi-Lin Geng, Hao-Nan Li, Hong-Lin Mu et al., AAAI 2026) | 2025-02-21 / AAAI 2026 | <https://arxiv.org/abs/2502.15851>（已验证） | 6 个主流大模型实测表明，仅靠 System/User 分离的提示词指令层级无法稳定生效（存在“控制幻觉”） | **论证本项目硬约束的必要性**：`confirmed_facts` 的写权限与 `gates.json` 的执行权、熔断计数器必须放在 `flows/` 代码层物理隔离，绝不能只靠 prompt 口头约束 |
| **步骤级事前护栏** | *ToolSafe: Enhancing Tool Invocation Safety of LLM-based Agents via Proactive Step-level Guardrail and Feedback* (Yutao Mou, Zhangchi Xue, Lijun Li et al., ACL 2026 Findings) | 2026-01-15 | <https://arxiv.org/abs/2601.10156>（已验证） | 提出 `TS-Guard`，在工具实际执行前基于交互历史做**步骤级事前主动拦截与反馈**，而非等全部跑完事后追责 | 印证本项目的**重开第 1 轮独立前置复述短轮（Restate-before-Act）**：在工人动手烧 token 前先拦截偏离方向 |
| **诊断式三维护栏** | *AgentDoG: A Diagnostic Guardrail Framework for AI Agent Safety and Security* (Dong-Rui Liu, Qi-Han Ren, Chen Qian et al.) | 2026-01-26 | <https://arxiv.org/abs/2601.18491>（已验证） | 提出风险来源（Where）/ 失效模式（How）/ 后果（What）三维正交分类与轨迹级诊断护栏，提升审计透明度 | 对应本项目的结构化 `handoff_logs`（`verdict` + `cited_fact_ids` + `deviation_pattern`），触达熔断时可向用户清晰归因 |
| **防记忆投毒** | *From Untrusted Input to Trusted Memory: A Systematic Study of Memory Poisoning Attacks in LLM Agents* (Pritam Dash, Tongyu Ge, Aditi Jain et al.) | 2026-06-03 | <https://arxiv.org/abs/2606.04329>（已验证） | 系统揭示 Agent 长期记忆的 4 条写入通道与 9 类结构脆弱点：一次不可信写入即可造成跨会话持久化行为劫持 | **直接印证本项目记忆写边界**：`confirmed_facts` 严禁采纳工人自述写入（只认用户原文 + `source_turn` 指针）；L1/L2 记忆只走结构化 `op` + 时间戳防倒灌 |
| **因果归因防间接注入** | *AttriGuard: Defeating Indirect Prompt Injection in LLM Agents via Causal Attribution of Tool Invocations* (Yu He, Haozhe Zhu, Yi-Ming Li et al.) | 2026-03-11 | <https://arxiv.org/abs/2603.10749>（已验证） | 跳出输入级语义判别，改为**动作级因果归因**：通过反事实检验区分工具调用究竟源自用户意图还是不可信观察文本 | 可作为论文 Future Work：校验工人的修改动作是否真由 `confirmed_facts` 因果驱动，而非被仓库内恶意/过时注释带偏 |
| **Agent 语义事务边界** | *Cordon: Semantic Transactions for Tool-Using LLM Agents* (Zheng Chen, Hanqing Liu, Dulin Xu et al.) | 2026-06-16 | <https://arxiv.org/abs/2606.17573>（已验证） | 指出逐次调用护栏不足，应引入**任务级语义事务边界（Semantic Transactions）**：对不可逆副作用做暂存、校验、提交、回滚与审计 | 与本项目架构高度契合：**git worktree 隔离 + `git merge --no-ff --no-commit` 预演审批 + `SessionHandle.rewind` 按轮回退** 本质即一套任务级语义事务机制 |

---

## 三、`vectorize-io/hindsight` 记忆维护机制调研（对应本项目「L1/L2 常驻记忆」）

仓库地址：<https://github.com/vectorize-io/hindsight>（源码与文档均 **已验证**）

> **定位：仅作机制参考，运行时已决定不接入（2026-11-25，见 [memory.md](memory.md) §2）。** 下面这些工程做法被吸收进本项目自己的 SQLite 记忆层，但不再部署 Hindsight、不建立 repo bank。

本项目 L1/L2 常驻记忆坚持「小体积全量注入、不上 embedding」（见 [memory.md](memory.md) §1），因此不照搬 Hindsight 的向量检索与图激活，而是定向借鉴其在**小模型防漂移、防重、防旧事实倒灌与 KV Cache 复用**上的 5 项工程机制：

### 1. 逐条事实对照判决（Per-Fact Verdict）替代直接吐增删列表
- **源码证据**：[`hindsight_api/engine/consolidation/prompts.py#L63-L145`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py#L63-L145)
- **核心结论**：直接让小模型（`gemma-4`）输出 `creates / updates / deletes` 列表，评测仅 **29/40**；改为对每条新事实逐一输出结构化对照判决（`about` / `kind` / `existing[{observation_id, observation_about, effect, text}]` / `adds` / `new`），并强制先原样抄写已有条目的主语到 `observation_about` 防近似名串台（如 `ledger-sync` vs `ledger-sink`），评测升至 **36–38/40**。
- **本项目落地**：[memory.md](memory.md) §6.6 第 1 条、`src/agents/prompts/.github/agents/memory.md`、`tests/live/prompt-eval.ts` 的 `MEM-01` / `MEM-ADV-01`（已验证通过）。

### 2. 源头噪音过滤（`momentary` vs `lasting`）
- **源码证据**：[`hindsight_api/engine/consolidation/prompts.py#L195-L199`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py#L195-L199)
- **核心结论**：对寒暄、单次确认等一次性语句在归纳阶段直接判 `kind: "momentary"`、`adds: "no"`，从源头阻断噪音入库。
- **本项目落地**：[memory.md](memory.md) §6.6 第 2 条、`MEM-02`（已验证通过）。

### 3. 两道防重护栏 + 保守 1-by-1 去重仲裁
- **源码证据**：
  - 归一化精确重复拦截：[`hindsight_api/engine/consolidation/consolidator.py#L146-L165`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/consolidator.py#L146-L165)
  - 1-by-1 JSON 仲裁（非法响应默认 `keep`）：[`consolidator.py#L172-L189`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/consolidator.py#L172-L189)、[`consolidator.py#L311-L374`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/consolidator.py#L311-L374)
  - 博文说明：[`blog/2026-09-23-bring-facts-not-beliefs.md`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/blog/2026-09-23-bring-facts-not-beliefs.md)
- **核心结论**：弱模型常在 `UPDATE` 后又顺手 `CREATE` 近似副本；仲裁规则必须保守——只要两条记忆在**数字、否定词、命名实体或适用条件**上不同，一律 `keep` 不可误合并。
- **本项目落地**：[memory.md](memory.md) §6.6 第 3 条、`MEM-04` / `MEM-07` / `MEM-08` / `MEM-ADV-02`（已验证通过）。

### 4. 冲突演进时间线、同批冲突顺序与防旧事实倒灌
- **源码证据**：
  - 状态演进与旧事实标记（`newer_than_input_facts`）：[`prompts.py#L134-L145`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py#L134-L145)
  - 同批新事实按旧到新排列、较后一条为当前状态：[`prompts.py#L161-L175`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py#L161-L175)
  - 博文说明：[`blog/2026-02-09-resolving-memory-conflicts.md`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/blog/2026-02-09-resolving-memory-conflicts.md)、[`blog/2026-05-21-agent-memory-consolidation.md`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/blog/2026-05-21-agent-memory-consolidation.md)
- **核心结论**：冲突不是静默覆盖，而是保留演进叙述（“现为 X；此前为 Y”）；且旧时间戳事实绝不得覆盖更新的认知。
- **本项目取舍**：**不采用「正文保留演进叙述」这一条**。旧值已由 `supersede` 的旧条目与 `memory_op_log.before_json` 保留；写进正文会让长度随改口次数累加，撞 200 字上限后改口直接写入失败。只保留「同批冲突以较后为准」与「旧时间戳不得覆盖新认知」两条。
- **本项目落地**：[memory.md](memory.md) §6.6 第 4 条、`MEM-05`（改口只写当前新值）/ `MEM-06` / `MEM-ADV-03`（其中 `MEM-ADV-03` 实测暴露并验证了同批冲突规则的必要性）。

### 5. `MISSION` 与容量水位放 User 消息以保前缀缓存
- **源码证据**：[`prompts.py#L82-L94`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py#L82-L94)、[`prompts.py#L238-L253`](https://github.com/vectorize-io/hindsight/blob/main/hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py#L238-L253)
- **核心结论**：System 前缀保持跨分区完全静态，可变的 `mission` 与容量约束放当轮 User 输入，实现跨批次高 KV Cache 命中。
- **本项目落地**：与本项目 [AGENTS.md](../AGENTS.md) 实测的 KV Cache 结论（System 改 1 字符命中率归 0%，角色块放 User 末尾命中率 99.5%）相互印证；落盘于 [memory.md](memory.md) §6.1（7 分区 `mission`）与 §6.6 第 5 条。

---

## 四、本项目自有实测数据索引（论文写作素材）

| 实验主题 | 实测文档 / 脚本 | 核心可引用数据 |
| :--- | :--- | :--- |
| KV Cache 与角色切换位置实测 | [AGENTS.md](../AGENTS.md)「执行层约束」 | System 不变命中 99.6%；System 改 1 字符或前置角色卡命中 **0%**；角色块放当轮 User 末尾命中 **99.5%**；工具集规模 96 工具（32.7k tok）命中 95%+ vs 167 工具（48.6k tok）命中 0% |
| 任务审计与记忆维护真实 LLM 评测 | [test/audit-handoff.md](test/audit-handoff.md)、`tests/live/prompt-eval.ts` | `deepseek-flash` 实测 **36/36 PASS**（代码/写作/PPT/纯讨论四类场景；含 `MEM-ADV-03` 同批冲突缺陷发现与修复前后对比） |
| 真实飞书多 Bot 通信层联调 | [test/feishu-IO.md](test/feishu-IO.md) | 真实飞书服务器 `LIVE-AUTO-01..08` 8/8 PASS + 离线单测 17 文件 / 92 用例 PASS |
| BYOK 执行层与按轮回退（Rewind） | [test/harness-byok.md](test/harness-byok.md)、[harness-capabilities.md](harness-capabilities.md) §3.4 | 空 `COPILOT_HOME` 隔离前缀开销从 43.8k tok / 26s 降至 13.9k tok / 10s；`session.rpc.history.rewind` 实测 7/7 PASS |

---

## 五、经验记忆与自我改进：2026 年证据（有效区间与失效条件）

本节回答一个具体问题：**让 agent 通过长期记忆总结成功/失败经验，是否真的能提升能力？**

结论先说：**能，但有效区间极窄**，且「两三个提示词 + 一次自我复盘」的原始形态已被反复证否。2026 年所有拿到正收益的工作，都给纠错配了一个**独立判据**（可执行验证器 / 真实 A/B / 独立回放 / 因果归因）。收益来自多了一个外部信号，不来自「模型更会反省」。

### 5.1 收窄证据：什么情况下无效甚至有副作用

| 论文 | 日期 | 链接（状态） | 核心结论（摘要原文可查） |
| :--- | :---: | :--- | :--- |
| *Revisiting LLMs as Context Engineers* (Junrui Zhang et al.) | 2026-11-23 | <https://arxiv.org/abs/2611.30494>（已验证） | 8B 规模下 **无单一赢家**，打不过 CoT 基线；加参数、加迭代轮数均不能稳定提升。收益与「失败模式多样性」**负相关 $r=-0.5,\ p\le 0.05$**。瓶颈写明：*whether LLMs can extract effective experiences out of natively diverse failures* |
| *Can an AI Agent Be Epistemic Akratic? Higher-Order Evidence & the Limits of Self-Correction* (Eno Agolli) | 2026-11-11 | <https://arxiv.org/abs/2611.14889>（已验证） | 让 agent 服从自己的自我评估会**降低**它区分好坏推理的能力；「结论与自评一致」可以通过**降低任一侧**达成。结论：负面评估只能**标记待查**，不得拥有**删除权** |
| *RecurSciBench: Benchmarking Recursive Self-Improvement in Data-Driven Scientific Research* | 2026-11-24 | <https://arxiv.org/abs/2611.32508>（已验证） | 自改进收益**因系统与领域而异**；**整体正收益可与单项任务退化并存**；源领域无收益也可能跨域迁移 |
| *Evolve to Learn: Gradient-aligned experience evolution for model self-improvement* (E2L) | 2026-11-24 | <https://arxiv.org/abs/2611.32390>（已验证） | 原句：*experiences that improve test-time performance may provide limited or even harmful training signals*。梯度对齐比「即时表现提升」更可靠 |
| *Don't Just Trust Your Memory: Evidence-Linked Memory Reduces Memory-Induced Degradation* (WikiTrace) | 2026-11-10 | <https://arxiv.org/abs/2611.14320>（已验证） | 命名 **memory-induced degradation**：agent 有记忆时反而做错。根因是 lesson 只带成功/失败标签、**不带原始轨迹**，agent 无法校验，导致错误、**误用**或误读 |
| *When Should Agents Remember? Falsification-Gated Self-Evolution for LLM Agents* (FGSE) | 2026-11-10 | <https://arxiv.org/abs/2611.14326>（已验证） | 原句：*local success is an unreliable signal for reusable and safe knowledge*。每条 lesson 建模为**结构化假设**（前置条件 + 行为变更 + 预期效果 + 验证器），过 target-transfer / falsification / archived-regression 三重探针后才 commit。结果：伪造失败 5.0%、回归损伤 1.3%、有害写入 3.6% |
| *From Reflection to Co-Evolution: Self-Evolving Agents with Locally Verified Memory* (Anchor) | 2026-11-07 | <https://arxiv.org/abs/2611.10382>（已验证） | 实测两条：**多数候选记忆几乎不改变行为分布**；**成功与失败的动作都可能被强化或抑制**。留存前须测 shift magnitude + source-role alignment |
| *LEDGE: Separating Critic and Editor Failures in Text-to-Image Self-Correction* | 2026-11-16 | <https://arxiv.org/abs/2611.20446>（已验证） | 拆开「诊断错」与「改不动」。未训练的 VLM critic 仅 **72.0% → 74.1%（+2.1pp）**；oracle 监督后精确诊断率 **33.3% → 70.8%**，GenEval 至 76.0%。即：**「自我诊断」本身需要被训练出来** |

### 5.2 正向证据：拿到收益的那些，都加了什么

| 论文 | 日期 | 链接（状态） | 有效条件 |
| :--- | :---: | :--- | :--- |
| *Review the Episodes, Refine the Lessons: Simple Memory Evolution for Embodied Agents* (SimplEvo) | 2026-11-08 | <https://arxiv.org/abs/2611.11509>（已验证） | **最接近纯文本记忆形态**：无权重更新、无特权信息。GPT-6-Astra 在 EBench 上 SR **46.7% → 81.7%**；文本记忆 vs 存视觉帧同等 SR 且更少 token；**记忆可跨模型迁移**。代价是：单一任务族、严格 train-test 协议、记忆在测试时冻结 |
| *Agentic Context Engineering: Evolving Contexts for Self-Improving Language Models* (ACE) | 2025-10 / v3 2026-03 | <https://arxiv.org/abs/2510.04618>（已验证） | 上下文当**可演化 playbook**，增量结构化更新，对抗 brevity bias 与 context collapse。agents **+10.6%**、finance **+8.6%**；**无需标注监督**，靠自然执行反馈 |
| *SPAR: Experience-Driven Strategy Evolution in Multi-Session B2B Sales* (EMNLP 2026 Industry) | 2026-11-01 | <https://arxiv.org/abs/2611.01695>（已验证） | 策略建模为**可测假设**，外环用**因果归因**区分「策略错」与「外部因素」。1688 平台真实 A/B、20 万商家，转化 **+15.8%**。方法论型经验唯一的大规模正例，代价是**真实 A/B 反馈** |
| *Discovering Effective Agent Memory Designs through Program Evolution* (MAPE) | 2026-11-12 | <https://arxiv.org/abs/2611.17068>（已验证） | LoCoMo/LongMemEval **+12% 绝对准确率 @ 35% 服务成本**。两条可复用模式：①保留原始会话作可检索证据；②按查询意图组合检索证据。移植到 5 个已有系统**全部提升** |
| *NeoResearch: Literature- and Experience-Guided Autonomous Time Series Model Discovery* | 2026-11-13 | <https://arxiv.org/abs/2611.18235>（已验证） | 分层经验记忆把文献结论与实验结果连接，固化**条件性教训（conditional lessons）**，附适用条件，可跨任务复用 |
| *LUCID: Statistically Grounded Self-Correction for LLM Reasoning Evaluation* (EACL 2027 Findings) | 2026-11-23 | <https://arxiv.org/abs/2611.31595>（已验证） | prompt 自纠 + 统计校准。校准差 **7.8pp → 0.9pp**，误报减半，F1 **+32%**。但明确写：prompt 反馈**只移动阈值、不改善区分能力**，因此必须加前后置检查并**回滚无效轮** |

**经典基线（仅作对照，非本节新证据）：**

| 论文 | 链接（状态） | 结论 |
| :--- | :--- | :--- |
| *Large Language Models Cannot Self-Correct Reasoning Yet*（ICLR 2024） | <https://arxiv.org/abs/2310.01798>（已验证） | 无外部反馈的内在自纠会让推理**变差** |
| *When Can LLMs Actually Correct Their Own Mistakes? A Critical Survey*（TACL 2024） | <https://arxiv.org/abs/2406.01297>（已验证） | 除极适合自纠的任务外，**没有一篇**证明仅靠 prompt 自我反馈能成功；可用的自纠依赖**可靠外部反馈**或**大规模微调** |
| *Reflexion: Language Agents with Verbal Reinforcement Learning*（NeurIPS 2023） | <https://arxiv.org/abs/2303.11366>（已验证） | 语言化反思存记忆缓冲区，HumanEval pass@1 **91%**。前提是任务自带**可执行反馈信号** |
| *ExpeL: LLM Agents Are Experiential Learners*（AAAI-24） | <https://arxiv.org/abs/2308.10144>（已验证） | 从训练任务集抽自然语言经验，随经验累积稳定提升；无需参数更新 |

### 5.3 两类经验：事实型 vs 方法论型

2026 年的证据支持把「经验」拆成两类，两者可行性差距很大。

| 维度 | 事实型（环境约束 / 踩坑事实） | 方法论型（流程 / 策略） |
| :--- | :--- | :--- |
| 例子 | 该 API 不提供此字段；此依赖版本已过时；本仓库只读 `gates.json`；本字段必须是 ISO 时间 | 「这次失败了，下次换个顺序」「先写测试再写实现」 |
| 可验证性 | **强**：可执行验证器能直接判定真假 | **弱**：无即时判据，只能事后看整体表现 |
| 失效半径 | 局部，写错也只影响同类场景 | 大，写错会污染全任务族 |
| 文献支持 | ACE 的 domain insights、NeoResearch 的条件性教训、MAPE 的原始证据保留 | 仅 SPAR（真实 A/B + 因果归因）与 SimplEvo（单一任务族 + 冻结记忆）成立 |
| 本项目判断 | **可做**，是当前 `confirmed_facts` 规则的直接外延 | **未确认**，缺乏低成本验证手段 |

关键判据来自带宽：参数规模吸收的是互联网级语料，文本记忆每个任务只承载 $10^2$–$10^3$ token。文本通道**只能追加「权重里不可能有的、局部且依赖时间的真实事实」**，无法追加通用能力。凡是「通用能力」级别的改进，都属于训练层。

因此：*Anchor* 的「成功与失败的动作都可能被强化或抑制」与 *E2L* 的「即时提升可能是有害训练信号」共同说明，**极性（成功/失败）不是可用信号**；可用的是「带前置条件 + 带证据 + 过验证器」。

### 5.4 跨项目 / 跨类型 agent 群讨论：现有证据不支持

一类常见做法是让多个 agent（甚至跨项目、跨任务类型）集体复盘失败与成功，再提炼方法。2026 年证据均指向负面：

| 失效机制 | 出处 | 说明 |
| :--- | :--- | :--- |
| 失败多样性越高，抽取收益越低 | 2611.30494 | 跨项目群讨论是**多样性最大**的场景，落在负相关最不利端 |
| 判定者无独立判据，一致性可伪造 | 2611.14889 | 「结论与自评一致」可通过**降低任一侧**达成；集体一致不等于更正确 |
| 无验证器时只能用局部成功当标签 | 2611.14326 | 局部成功被明确证明不可靠 |
| 提炼即 collapse | 2510.04618 | 反复重写压缩会侵蚀细节（brevity bias / context collapse）；群讨论的产物正是这种压缩摘要 |
| 跨域迁移不保证，可能单项退化 | 2611.32508 | 整体涨可与单项跌并存 |
| 抽取阶段即丢失关键信息 | 2611.17068 | 保留原始会话才能挽回被摘要省略的细节 |

**本项目结论：不采纳「跨项目 agent 群讨论总结经验」。** 如需保留，只能是**只读建议**（标记待查、不具写入权），与 2611.14889 对负面评估的定位一致。

### 5.5 落进本项目的接口

| 论文要求 | 本项目已有对应物 | 缺口 |
| :--- | :--- | :--- |
| 结构化假设 + 验证器（2611.14326） | `handoff_logs` 的 `verdict` + `cited_fact_ids` + `deviation_pattern` | 无 lesson 级 schema |
| 经验必须可追溯（2611.14320） | `confirmed_facts` 只认用户原文 + `source_turn` 指针 | 未外延到经验记忆 |
| 可回滚 / 语义事务 | `SessionHandle.rewind` + git worktree + `git merge --no-ff --no-commit` 预演 | — |
| 判定独立性（2310.01798） | 任务会话与工人会话强制分离 | — |
| 归档回归探针（2611.14326 第三探针） | — | **缺** |
| 只标记不删除（2611.14889） | `UNCERTAIN` → 路由至话题内 `@用户` | — |

**建议路线：只做事实型经验的「候选 + 门禁 + 可回滚」，且仅在该任务存在验证器时开启；不做全自动方法论总结。** 该路线与本项目「保留人工介入余地」的设计一致。相关设计讨论见 [memory.md](memory.md)。

### 5.6 多智能体拆分与角色扮演：同质条件下没有能力增益

本项目「不靠角色分工变强」的直接依据。以下工作从不同角度指向同一结论：**当基座模型相同、推理预算相同时，把一个模型拆成多个角色不会提升能力。**

| 论文 | 出处 | 结论（原文摘录译文） |
| :--- | :--- | :--- |
| *Single-Agent LLMs Outperform Multi-Agent Systems on Multi-Hop Reasoning Under Equal Thinking Token Budgets* | 2026-04，arXiv:2604.02460（preprint） | 固定推理 token 预算时，单智能体**持续追平或超过**多智能体；并用数据处理不等式（DPI）给出「拆分不增加信息」的形式化论证 |
| *Rethinking the Value of Multi-Agent Workflow: A Strong Single Agent Baseline* | 2026-01，arXiv:2601.12307（preprint） | 多数多智能体框架是**同质**的：所有 agent 共用同一基座、只在 prompt／工具／流程位置上不同；7 个基准上单 agent 用多轮对话即可追平，且因 KV cache 复用更省 |
| *Beyond Symmetric Agents: Cognitive Diversity and Multi-Agent Debate in Small Language Models* | 2026-09，arXiv:2609.35875（preprint，注明 Submitted to ICLR 2027） | 5,500+ 次运行、生成预算对齐的投票对照：**persona 提示降低准确率**（「persona 税，而非多样性税」）；把已发表的辩论收益重新解释为**集成采样效应** |
| *Towards a Science of Scaling Agent Systems* | 2025-12，arXiv:2512.08296（preprint） | 260 个配置 / 5 种架构：**能力饱和效应** —— 单 agent 基线一旦过线，协调收益递减；相对单 agent 的变化从 +80.8%（可分解任务）到 −70.0%（顺序规划） |
| *Shared Item-Level Error Limits the Aggregation of Small Language Models in Fermi Estimation* | 2026-11，arXiv:2611.16315（preprint） | 30 个 agent 组队仅把单 agent 误差降低**中位数 1.7%**（逐题无偏的采样本应降 74–79%）；三轮辩论压掉 93% 队内离散度，**题目级共同误差分量丝毫未动**；5 个模型混合只比各自同质团队好 6.6%，且**无任何混合能超过其中最强的单个模型** |
| *Does Multi-Agent Debate Beat Sampling? Correction, Dependence and Measurement Error* | 2026-12，arXiv:2612.04570（preprint） | 等调用次数对照下 debate 仅在单一格子里胜出 +3.1 分，且打不过「各自私下修订」；复跑既有流程发现解析器／seed／chat-template 误差可凭空造出几分「增益」 |
| *When Does Persona Prompting Actually Help? A Retrieval and Metric Analysis of Expert Role Injection in LLMs* | 2026-05，arXiv:2605.29420（preprint） | 1,140 题 / 38 角色：persona 主要**改变回答风格**而非普遍提升能力；仅在建议型、医学、心理学等局部场景有收益 |
| *More Agents Is All You Need* | 2024，**TMLR（已发表）**，arXiv:2402.05120 | 仅靠「采样 + 投票」，性能随实例化的 agent **数量**提升 —— 这里的「agents」是同一模型的 N 个副本，与角色分工无关 |
| *Voting or Consensus? Decision-Making in Multi-Agent Debate* | 2025，**ACL 2025 Findings（已发表）**，arXiv:2502.19130 | 增加 agent 数量能提升性能，而投票前增加讨论轮数**反而降低** |
| *Why Do Multi-Agent LLM Systems Fail?*（MAST） | 2025-03 / v3 2025-10，arXiv:2503.13657（preprint） | 14 个失败模式 / 1,600+ 标注 trace / 7 个框架：绝大多数失败源于系统设计与验证缺失，不是模型不够强 |

**必须保留的限定条件（对外材料不得删）：**

- 「同质、等算力、基座够强」三个条件同时成立时，拆分才无增益。文献同时给出 MAS 的真实有效区间：**可分解任务**（2512.08296 的 +80.8%）、上下文严重受损导致信息交流丢失、以及个别 3–7 分的头部余量（2609.35875）。
- MAST 的「提升相对单 agent 微小」是对既有文献的**归纳性判断**，它自己没跑等算力单 agent 对照；等预算对照应引 2604.02460 与 2601.12307。MAST 同时报告「重写 role / prompt 能降低失败率」，但收益不稳定：GPT-4o 上 p=0.03，GPT-4 上 p=0.4。
- 「一个模型一轮做得到就不必拆」「做不到则拆也做不到」两条是本项目的**设计判断**，没有直接检验它们的论文；只能引 DPI（2604.02460）与能力饱和（2512.08296）作为「拆分不创造信息」的近似支撑。
- 上表中除 *More Agents Is All You Need*（TMLR）与 *Voting or Consensus?*（ACL 2025 Findings）外均为 arXiv preprint。
- Anthropic《How we built our multi-agent research system》(2025) 是工程博客而非论文，且方向为「MAS 有效」，不作为证据链成员。

**本项目落地**：README「它不敢糊弄你」一节里「我们不认为全自动能成」的论证依据。[orchestration.md](orchestration.md) 与 [planner.md](../src/agents/prompts/.github/agents/planner.md) 中「验收不审主观判断」同样源于此处 —— 角色分工换不来能力，所以验收只能查机械可核对的东西。