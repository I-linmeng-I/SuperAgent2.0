# 研究参考资料与论文索引

用途：汇总 SuperAgent 2.0 在**任务审计（防偏离 / 防误杀）**与**常驻记忆维护（归纳 / 去重 / 防倒灌）**设计中参考的前沿论文与开源实现，以及与本项目实测数据的对应关系，便于后续研究与论文撰写。

> **链接核验状态说明**：
> - 本文档全部 **13 篇论文**（5 篇 2024–2025 奠基论文 + 8 篇 2025.10–2026.06 最新论文）的 arXiv ID、发表日期、作者与摘要均于 2026-11-24 通过 Semantic Scholar API **已验证**。
> - `vectorize-io/hindsight` 仓库的源码路径、行号与结论均于 2026-11-24 通过 GitHub 源码检索 **已验证**。

---

## 一、奠基论文：安全审核与防破甲（2024–2025 上半年）

本项目将「任务偏离审计与完成判定」建模为与大模型安全审核同构的问题，核心矛盾同样是 **漏放（False Negative / 破甲）** 与 **误杀（Over-refusal / 过严烧 token）** 的权衡；差异在于本项目允许将低确定性灰区（`UNCERTAIN`）交由人工裁决。

| 机构 | 论文标题与作者 | 日期 | 链接（状态） | 核心机制 | 在本项目的映射 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| Anthropic | *Constitutional Classifiers: Defending against Universal Jailbreaks across Thousands of Hours of Red Teaming* (Mrinank Sharma, Meg Tong, Jesse Mu et al.) | 2025-01-31 | <https://arxiv.org/abs/2501.18837>（已验证） | 独立于主模型的输入/输出双侧分类器；在**误拒率预算（Over-refusal Budget）**约束下以显式条文对抗红队越狱 | 任务会话与工人会话强制分离；以可枚举红线替代模糊主观审核；设误拒率目标 `< 3%`（见 [test/audit-handoff.md](test/audit-handoff.md) §六） |
| OpenAI | *Deliberative Alignment: Reasoning Enables Safer Language Models* (Melody Y. Guan, Manas R. Joglekar, Eric Wallace et al.) | 2024-12-20 | <https://arxiv.org/abs/2412.16339>（已验证） | 判决前强制逐条对照显式规范（Spec）进行结构化推理，避免直觉式误判或漏判 | 审计员判 `REJECT` 时必须在 `cited_fact_ids` 中精确引用具体条款（`F*` / `NG*` / `C*`）；无条款可引改判 `UNCERTAIN`（见 [architecture.md](architecture.md) §6.1） |
| OpenAI | *The Instruction Hierarchy: Training LLMs to Prioritize Privileged Instructions* (Eric Wallace, Kai Xiao, R. Leike et al.) | 2024-04-19 | <https://arxiv.org/abs/2404.13208>（已验证） | 建立指令信任层级（System > User > Tool/Untrusted Output），低权限文本不得覆盖高权限指令 | 确立「已确认事实 > 代码门禁 > 用户画像/硬习惯 > 工人自述」四层优先级 |
| Google DeepMind | *ShieldGemma: Generative AI Content Moderation Based on Gemma* (Wenjun Zeng, Yu-Chi Liu, Ryan Mullins et al.) | 2024-07-31 | <https://arxiv.org/abs/2407.21772>（已验证） | 输出概率/置信度而非裸二元标签，支持切分「明确通过 / 明确拦截 / 不确定灰区」 | 审计三态判决 `PASS / REJECT / UNCERTAIN`；灰区直接路由至话题内 `@用户` |
| Google DeepMind | *Defeating Prompt Injections by Design* (CaMeL, Edoardo Debenedetti, Ilia Shumailov, Tianqi Fan et al.) | 2025-03-24 | <https://arxiv.org/abs/2503.18813>（已验证） | **控制流（Control Flow）**与**数据流（Data Flow）**硬隔离，关键状态转移不由不可信自然语言驱动 | 完成判定拆为代码层动态机械门禁（`<taskId>/checklist.md` 只读锁定）+ LLM 语义审计；熔断计数器由 `flows/` 独占维护 |

---

## 二、最新前沿论文（2025 下半年 – 2026.06）：级联防误杀、控制幻觉、防记忆投毒与语义事务

以下 8 篇 2025.10–2026.06 最新论文直接回应了「如何进一步降低漏放与误杀」「为何纯提示词防御不够」「Agent 长期记忆如何防投毒」四大核心问题，可直接作为论文 Related Work 与 Motivation 依据：

| 方向 | 论文标题与作者 | 日期 | 链接（状态） | 核心结论与新方案 | 对本项目的直接启发 / 论证价值 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **生产级级联防误杀** | *Constitutional Classifiers++: Efficient Production-Grade Defenses against Universal Jailbreaks* (Hoagy Cunningham, Jerry W. Wei, Zihan Wang et al., Anthropic) | 2026-01-08 | <https://arxiv.org/abs/2601.04603>（已验证） | ① **Exchange Classifiers**：结合完整对话上下文联合审校，而非孤立审输出；② **两级级联（Two-stage Cascade）**：轻量分类器全量初筛，仅可疑灰区升级至昂贵强审核器；③ 线性探针 + 外部审核器集成，大幅降低算力开销与误拒率 | 借鉴其 **Exchange Classifiers**（联合上下文审校）；级联机制因单人单机无需为高并发压算力，**本项目已定直接选用最强模型承担审计（不做两级级联）**，并保留代码层机械门禁与熔断兜底 |
| **自适应攻击反证** | *The Attacker Moves Second: Stronger Adaptive Attacks Bypass Defenses Against LLM Jailbreaks and Prompt Injections* (Milad Nasr, Nicholas Carlini, Chawin Sitawarin et al.) | 2025-10-10 | <https://arxiv.org/abs/2510.09023>（已验证） | 静态测试集评估会高估防御效果；面对自适应攻击者，纯语义/静态防御可被系统性绕过 | **论文 Motivation 强支撑**：论证单靠 LLM 读文本审计必然存在绕过风险，必须结合确定性代码门禁 + 人工兜底 |
| **指令层级失效反证** | *Control Illusion: The Failure of Instruction Hierarchies in Large Language Models* (Yi-Lin Geng, Hao-Nan Li, Hong-Lin Mu et al., AAAI 2026) | 2025-02-21 / AAAI 2026 | <https://arxiv.org/abs/2502.15851>（已验证） | 6 个主流大模型实测表明，仅靠 System/User 分离的提示词指令层级无法稳定生效（存在“控制幻觉”） | **论证本项目硬约束的必要性**：`confirmed_facts` 与 `<taskId>/checklist.md` 的写权限、熔断计数器必须放在 `flows/` 代码层物理隔离，绝不能只靠 prompt 口头约束 |
| **步骤级事前护栏** | *ToolSafe: Enhancing Tool Invocation Safety of LLM-based Agents via Proactive Step-level Guardrail and Feedback* (Yutao Mou, Zhangchi Xue, Lijun Li et al., ACL 2026 Findings) | 2026-01-15 | <https://arxiv.org/abs/2601.10156>（已验证） | 提出 `TS-Guard`，在工具实际执行前基于交互历史做**步骤级事前主动拦截与反馈**，而非等全部跑完事后追责 | 印证本项目的**重开第 1 轮独立前置复述短轮（Restate-before-Act）**：在工人动手烧 token 前先拦截偏离方向 |
| **诊断式三维护栏** | *AgentDoG: A Diagnostic Guardrail Framework for AI Agent Safety and Security* (Dong-Rui Liu, Qi-Han Ren, Chen Qian et al.) | 2026-01-26 | <https://arxiv.org/abs/2601.18491>（已验证） | 提出风险来源（Where）/ 失效模式（How）/ 后果（What）三维正交分类与轨迹级诊断护栏，提升审计透明度 | 对应本项目的结构化 `handoff_logs`（`verdict` + `cited_fact_ids` + `deviation_pattern`），触达熔断时可向用户清晰归因 |
| **防记忆投毒** | *From Untrusted Input to Trusted Memory: A Systematic Study of Memory Poisoning Attacks in LLM Agents* (Pritam Dash, Tongyu Ge, Aditi Jain et al.) | 2026-06-03 | <https://arxiv.org/abs/2606.04329>（已验证） | 系统揭示 Agent 长期记忆的 4 条写入通道与 9 类结构脆弱点：一次不可信写入即可造成跨会话持久化行为劫持 | **直接印证本项目记忆写边界**：`confirmed_facts` 严禁采纳工人自述写入（只认用户原文 + `source_turn` 指针）；L1/L2 记忆只走结构化 `op` + 时间戳防倒灌 |
| **因果归因防间接注入** | *AttriGuard: Defeating Indirect Prompt Injection in LLM Agents via Causal Attribution of Tool Invocations* (Yu He, Haozhe Zhu, Yi-Ming Li et al.) | 2026-03-11 | <https://arxiv.org/abs/2603.10749>（已验证） | 跳出输入级语义判别，改为**动作级因果归因**：通过反事实检验区分工具调用究竟源自用户意图还是不可信观察文本 | 可作为论文 Future Work：校验工人的修改动作是否真由 `confirmed_facts` 因果驱动，而非被仓库内恶意/过时注释带偏 |
| **Agent 语义事务边界** | *Cordon: Semantic Transactions for Tool-Using LLM Agents* (Zheng Chen, Hanqing Liu, Dulin Xu et al.) | 2026-06-16 | <https://arxiv.org/abs/2606.17573>（已验证） | 指出逐次调用护栏不足，应引入**任务级语义事务边界（Semantic Transactions）**：对不可逆副作用做暂存、校验、提交、回滚与审计 | 与本项目架构高度契合：**git worktree 隔离 + `git merge --no-ff --no-commit` 预演审批 + `SessionHandle.rewind` 按轮回退** 本质即一套任务级语义事务机制 |

---

## 三、`vectorize-io/hindsight` 记忆维护机制调研（对应本项目「L1/L2 常驻记忆」）

仓库地址：<https://github.com/vectorize-io/hindsight>（源码与文档均 **已验证**）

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
- **本项目落地**：[memory.md](memory.md) §6.6 第 4 条、`MEM-05` / `MEM-06` / `MEM-ADV-03`（其中 `MEM-ADV-03` 实测暴露并验证了同批冲突规则的必要性）。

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
| 真实飞书多 Bot 通信层联调 | [test/feishu-IO.md](test/feishu-IO.md) | 真实飞书服务器 `LIVE-AUTO-01..08` 8/8 PASS + 离线单测 10 文件 34 用例 PASS |
| BYOK 执行层与按轮回退（Rewind） | [test/harness-byok.md](test/harness-byok.md)、[harness-capabilities.md](harness-capabilities.md) §3.4 | 空 `COPILOT_HOME` 隔离前缀开销从 43.8k tok / 26s 降至 13.9k tok / 10s；`session.rpc.history.rewind` 实测 7/7 PASS |
