# AGENTS.md

给在本仓库工作的 AI agent 的说明。

## 项目

SuperAgent 2.0 是「项目 + 任务」坐标上的自动化工厂 / 包工头体系。
本仓库既是产品，也是被开发对象；人机协作规则见 [docs/collaboration.md](docs/collaboration.md)。

## 必读文档

- 体系与消息模型：[docs/architecture.md](docs/architecture.md)
- 代码分层与目录：[docs/framework.md](docs/framework.md)
- 编排设计与验收：[docs/orchestration.md](docs/orchestration.md)
- 记忆系统：[docs/memory.md](docs/memory.md)
- 协作方式：[docs/collaboration.md](docs/collaboration.md)
- 研究参考：[docs/references.md](docs/references.md)
- 测试证据：[docs/test/](docs/test/)

文档冲突时，先改对应设计文档，再改代码。
实现细节、事故复盘、已完成修复不要堆进本文件；分别写入架构、编排、执行层或测试文档。

## 当前边界

- 三层是「项目包工头 → 任务包工头 → 工人」，不是四层。
- 用户只与项目 bot 和任务话题交互；工人产出由 bot 转发。
- 一个任务一个 harness session；任务会话和工人会话必须分离。
- 角色切换只放在当轮 prompt 末尾，不靠 `--agent` 或切换 system prompt。
- 飞书通信、Copilot 执行、记忆、git、编排分别由 `src/lark/`、`src/harness/`、`src/memory/`、`src/git/`、`src/flows/` 承担。
- 真实飞书通信已联调；完整飞书 + 真实模型端到端矩阵以 [docs/test/e2e-real.md](docs/test/e2e-real.md) 为准。

## 执行约束

- 动代码前先对齐本节对应文档。
- 方案先确认，再改多个文件；一次只改一个独立问题。
- 不做未被要求的重构、抽象、配置和兼容分支。
- 数据、用户原文、会话历史、git 工作区不得静默丢失。
- Bug 修复先找所有调用方，再修根因。
- 真实外部连接必须实测，不用 Mock 冒充飞书、模型或 git 通过。
- 宣称通过前，先执行对应测试并保留真实日志或证据。
- 测试完成后更新对应 `docs/test/` 条目，不在本文件堆时间线。

## 回复格式

- 中文。
- 关键信息先行，一句一事，短句。
- 状态词只用：已完成 / 部分完成 / 未开始 / 进行中 / 已验证 / 未验证 / 失败 / 跳过 / 阻塞 / 未确认。
- 如实写验证状态；未执行的检查写「未验证」。
- 证据写文件链接、行号或完整命令，不叙述过程。
- 待决定事项列编号选项，推荐项第一。
