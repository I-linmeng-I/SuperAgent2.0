# AGENTS.md

给在本仓库工作的 AI agent 的说明。随设计推进更新。

## 这是什么

SuperAgent 2.0：一套「自动化工厂 / 包工头体系」。用户以「项目 + 任务」为坐标向包工头下达意图，由包工头拆解、派活、收口，而不是直接指挥单个 agent。

**当前状态：设计期。** 只有文档，没有实现代码。动代码前先对齐 `docs/`。

**技术选型（已定）：** TypeScript 实现；执行层用 **DeepSeek Harness（DSH）**，经官方 SDK `@deepseek-ai/dsh-sdk-client` 启动 `dsh --profile sdk` 子进程；后续做一个 Web 面板来操控这套体系。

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

不要把这些文档的内容复制到别处，需要引用就链接。

## 三条最容易搞错的地方

1. **三层，不是四层。** 项目包工头 → 任务包工头 → 工人。
2. **用户只 @ 项目 bot。** 工人的产出由 bot 代为发出，形态是 `[agent 名] 我完成了，交给 agent 名2。` 工人对用户不直接可见。
3. **任务会话与工人会话必须分离。** 理由不是成本，是判断独立性：两者要在不同上下文、不同思考链下判断。合并等于让工人自己审自己。


## 会话模型

| 项 | 结论 |
|---|---|
| 会话边界 | 一个任务 = 一个 DSH session，`sessionId` 贯穿任务生命周期，续接复用同一个 `sessionId`（SDK 无 `resumeSession` 方法） |
| 任务会话定位 | **接线员 + 审计员**。零语义修改：用户的回复逐字经代码落盘后完整投递，工人需人工介入时原文直发飞书 |
| system prompt | 由 profile preset 固定，一个任务内不变 |
| 工具面 | 由 profile preset 固定，一次定死的最小必要并集 |
| 角色切换 | 角色块放当轮 prompt **末尾**；不换 profile、不换 preset |
| 角色块内容 | 从目标 agent 的 `.md` 剥离 frontmatter 与名字，身份陈述改写为祈使句，带关键事实的完整重述 |
| 角色块生产 | 任务会话生产，一次性，写入项目配置复用 |

## 执行层约束

**历史实测（Copilot CLI 1.0.112 + BYOK `deepseek-flash`，历史约 2.1 万 token）：** 下表数字来自 CLI，换到 DSH 后**未重新验证**；方向与 DSH 文档「The static prefix is stable for a fixed profile, provider, model, and tool roster」一致。

| 改动 | cache 命中 |
|---|---|
| system 不变 | 99.6% |
| system 只改 1 个字符 | **0%** |
| 角色卡加在 system 最前面 | **0%** |
| 角色卡放在当轮 user 末尾 | 99.5% |

- **换 agent 定义不丢信息**：换掉整个 system 角色后，仍能准确答出历史正文里的内容。
- **resume 是完整历史重发**，不是只发增量（请求体字节逐轮增长）。
- **工具集规模是缓存分水岭**：96 工具 / 32,741 tok → 命中 95%+；167 工具 / 48,611 tok → 命中 0。阈值落在两者之间，**未确认**。
- **`--agent` 不可用于角色轮转**：它同时改 system prompt 与工具集，两项都会把缓存打到 0。DSH 里的等价物是 profile / preset，同样不可用于轮转。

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
