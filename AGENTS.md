# AGENTS.md

给在本仓库工作的 AI agent 的说明。随设计推进更新。

## 这是什么

SuperAgent 2.0：一套「自动化工厂 / 包工头体系」。用户以「项目 + 任务」为坐标向包工头下达意图，由包工头拆解、派活、收口，而不是直接指挥单个 agent。

**当前状态：** 通信层、执行层、记忆层、编排层、Web 面板与四份角色提示词均已落地，离线用例全量通过，planner 题库在真实模型上全部通过；真机全链路（飞书里发话 → 干活 → 批准合并进主线）还没有自动化回归用例，升级靠人上手跑一遍。

实现进度、已验证 / 未验证清单只看一处 → [docs/framework.md](docs/framework.md) 的 §0；测试证据与逐条用例在 [docs/test/](docs/test/)。

**编排层开工前必读**：[docs/orchestration.md](docs/orchestration.md) §3.3「初始化任务」。新建项目后的第一个任务负责聊清「项目定位 + 工作流」（协作约定不单独成步，用户自己提到就顺带记下），它的产出完全由 `memory-agent` 常规归纳落地 —— **不要切断 `workflow` 的常规归纳**，否则初始化任务只剩一条 `assistant` 占位条目。

**技术选型（已定）：** TypeScript 实现；执行层 **v0 用 Copilot CLI**（BYOK 环境变量模式，无订阅、免登录，实测见 [docs/test/harness-byok.md](docs/test/harness-byok.md)），现已扩展出 `zcode` / `codex` / `antigravity` 三个适配器（经 `src/harness/factory.ts` 按 `HarnessKind` 选型，四个角色均可指定）。DeepSeek Harness（DSH，经官方 SDK `@deepseek-ai/dsh-sdk-client`）保留为**后续第二条实现**，v0 不做。

## 两个上游仓库

| 仓库                                      | 在本项目里扮演什么   |
| ----------------------------------------- | -------------------- |
| `zarazhangrui/lark-coding-agent-bridge` | 与飞书的通信层       |
| `HKUDS/DeepTutor`                       | 记忆系统的结构与写法 |

## 先读哪里

- 体系分层与飞书消息模型 → [docs/architecture.md](docs/architecture.md)
- 代码分层、目录、端口、执行层约束 → [docs/framework.md](docs/framework.md)
- 设计期的协作习惯与用户画像 → [docs/collaboration.md](docs/collaboration.md)
- 记忆系统 → [docs/memory.md](docs/memory.md)
- 一键更新与服务器分发 → [docs/update.md](docs/update.md)
- 研究参考与论文索引 → [docs/references.md](docs/references.md)

不要把这些文档的内容复制到别处，需要引用就链接。

## 三条最容易搞错的地方

1. **三层，不是四层。** 项目包工头 → 任务包工头 → 工人。
2. **用户只 @ 项目 bot。** 工人的产出由 bot 代为发出，形态是 `[agent 名] 我完成了，交给 agent 名2。` 工人对用户不直接可见。
3. **任务会话与工人会话必须分离。** 理由不是成本，是判断独立性：两者要在不同上下文、不同思考链下判断。合并等于让工人自己审自己。

## 会话模型

| 项            | 结论                                                                                                                                                                                                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话边界      | 一个任务 = 一个 harness session。v0 用 Copilot `--session-id` 贯穿任务生命周期，续接复用同一 id                                                                                                                                                                                                                                             |
| 任务会话定位  | **接线员 + 审计员**。零语义修改：用户的回复逐字经代码落盘后完整投递，工人需人工介入时原文直发飞书                                                                                                                                                                                                                                       |
| system prompt | 角色正文以 `mode: 'append'` 追加进会话 system（`compileSystemMessage`，`src/flows/spec.ts`）。会话与角色一一绑定（`project:` / `review:` / `charter:` / `worker:` / `memory:`），system 全程恒定 → 吃「system 不变 99.6%」档。Copilot 自带 system 保留不动（不用 `replace`）|
| 工具面        | 由 `--available-tools` / `--excluded-tools` / MCP 开关固定，一次定死的最小必要并集                                                                                                                                                                                                                                                        |
| 角色切换      | 靠**会话路由**，不靠 prompt 拼接：一个会话一个角色，不换 agent、不换工具面                                                                                                                                                                                                                                                                    |
| 角色正文内容  | 从角色 `.md` 剥离 frontmatter 与名字行，正文原文保留；不做语义改写                                                                                                                                                                                                                                                                      |
| 角色正文生产  | **零 LLM，装配层建会话时现算一次**（`buildRolePrompt`）；copilot 走真 system 通道，codex / zcode 无 system 通道，退化为「新建会话首轮拼进 prompt」                                                                                                                                                                                        |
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
- **README 里的数字是活的。** 改了测试文件、加了用例、跑了新的全量实跑、做完新的真机任务，必须当天回头改 `README.md` 里对应的数字（任务数、提交数、测试文件数、用例数、题库题数）。门面写的旧数字没人会替你发现。
- **写文档不许偷懒，每个事实只有一个家。** 实现细节进 `docs/`，测试证据进 `docs/test/`，本文件只放「干活时必须知道的规矩与入口」。不许把功能清单、变更流水、逐次修复的经过一股脑塞进本文件 —— 堆起来之后，所有人（包括 AI）读到的都是过时信息。**改了行为要回头删掉或改掉旧描述，不是只在后面追加一条新叙述**；发现过期就当场修。