# AGENTS.md

给在本仓库工作的 AI agent 的说明。随设计推进更新。

## 这是什么

SuperAgent 2.0：一套「自动化工厂 / 包工头体系」。用户以「项目 + 任务」为坐标向包工头下达意图，由包工头拆解、派活、收口，而不是直接指挥单个 agent。

**当前状态：设计期。** 只有文档，没有实现代码。动代码前先对齐 `docs/`。

**技术选型（已定）：** TypeScript 实现；后续做一个 Web 面板来操控这套体系。

## 三个上游仓库

| 仓库                                      | 在本项目里扮演什么   |
| ----------------------------------------- | -------------------- |
| `zarazhangrui/lark-coding-agent-bridge` | 与飞书的通信层       |
| `HKUDS/DeepTutor`                       | 记忆系统的结构与写法 |

## 先读哪里

- 体系分层与飞书消息模型 → [docs/architecture.md](docs/architecture.md)
- 记忆系统（L1/L2、op、去重） → [docs/memory.md](docs/memory.md)
- 设计期的协作习惯 → [docs/collaboration.md](docs/collaboration.md)

不要把这些文档的内容复制到别处，需要引用就链接。

## 三条最容易搞错的地方

1. **三层，不是四层。** 项目包工头 → 任务包工头 → 工人。
2. **用户只 @ 项目 bot。** 工人的产出由 bot 代为发出，形态是 `[agent 名] 我完成了，交给 agent 名2。` 工人对用户不直接可见。
3. **记忆的读和写是两条通道。** 写 = 提交结构化 op，Markdown 由代码渲染；读 = 下钻到原始会话。混在一起会丢信息。


## 技能库

技能通过 Windows junction 挂在 `.agents/skills/`，**不复制文件**。源在 `D:\SourceCode\skills`，`git pull` 该目录即同步到本项目。按需读 `.agents/skills/<名字>/SKILL.md`，不需要时不要预读。

`ste-zh`（输出风格）**强制保留**，清理时不要删。

**工程流程** —— 来自 `skills` 插件仓库，短小可组合，覆盖同一领域时优先于 catalog：

| 技能                                              | 用途                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `tdd`                                           | 测试先行                                                                           |
| `code-review`                                   | 提交前自查                                                                         |
| `diagnosing-bugs`                               | 定位缺陷                                                                           |
| `domain-modeling`                               | 领域建模                                                                           |
| `codebase-design`                               | 模块边界与结构                                                                     |
| `research`                                      | 调研外部方案                                                                       |
| `prototype`                                     | 快速验证可行性                                                                     |
| `to-spec` / `implement` / `grill-with-docs` | 需求→规格→实现，以及设计文档对辩。**三者需用户显式调用**，模型不能自动触发 |

**TypeScript / Node** —— 来自 catalog（`agent-skills-hub`）：

| 技能                               | 用途                         |
| ---------------------------------- | ---------------------------- |
| `typescript-expert`              | 类型建模、构建、工具链       |
| `nodejs-backend-patterns`        | 后端服务结构                 |
| `api-design-principles`          | 面板/桥接层 API 设计         |
| `javascript-testing-patterns`    | Vitest / Jest 测试           |
| `verification-before-completion` | 声明完成前必须跑验证并贴输出 |

**多 agent 与记忆（本项目核心域）**：

| 技能                     | 用途                 |
| ------------------------ | -------------------- |
| `multi-agent-patterns` | 编排层级、路由结构   |
| `agent-memory-systems` | 记忆的存储与检索结构 |

**Web 面板与设计**：

| 技能                      | 用途                                       |
| ------------------------- | ------------------------------------------ |
| `hallmark`              | 设计权威：新页面、改版、视觉审计           |
| `ui-ux-pro-max`         | 设计决策：配色、字体、dashboard/admin 形态 |
| `tailwind-patterns`     | Tailwind v4 用法与 token 架构              |
| `react-patterns`        | React 组件与状态                           |
| `web-design-guidelines` | UI 代码复审                                |
| `accessibility-audit`   | WCAG 合规审计                              |
| `playwright-skill`      | 浏览器自动化与端到端验证                   |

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
