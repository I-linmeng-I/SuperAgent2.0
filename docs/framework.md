 

# 代码框架与目录设计

状态：设计已确认；**通信层（`src/lark/` + `src/config/` + `src/domain/`）、执行层 Copilot 封装（`src/harness/`）、记忆层与原版会话（`src/memory/` + `src/session/`）、智能体基础/提示词（`src/agents/{capability,role-block}.ts` + `planner.md`/`memory.md`）、编排层（`src/flows/` + `src/git/` + `config/resolve.ts` + `src/index.ts`）与 Web 面板（`src/panel/`）已落地并通过离线验证**；尚未跑过真实飞书 + 真实模型的端到端用例。

本文件描述 SuperAgent 2.0 的代码分层、目录结构、每个文件的职责与边界。实现前以本文件与 [architecture.md](architecture.md)、[memory.md](memory.md) 为准；三者冲突时先改文档。

## 0. 实现进度

| 层 | 状态 | 证据 |
| --- | --- | --- |
| `src/lark/` 通信层 | 已完成、已验证 | 单测 17 文件 / 92 用例（含 `bot-added` 单群绑定、`dedup` 查/记分离、`outbox` 死信）；真实飞书 LIVE-AUTO-01..08 全绿，见 [test/feishu-IO.md](test/feishu-IO.md) |
| `src/config/` 配置解析 | 已完成、已验证 | `tests/lark/config.test.ts` 4 用例 + `tests/config/scaffold.test.ts` 12 用例（首次启动 bootstrap 判定、脚手架不覆盖） |
| `src/domain/` 纯类型 | 部分完成 | 已有：`errors.ts`（含 `HarnessError`）、`message.ts`、`channel-status.ts`、`retry.ts`、`gates.ts`（`gates.json` 类型与机械上限 / 播报详细度）、`status.ts`（`status.json` 类型与机械上限：`done` / `todos` / `risks`）、`progress.ts`（任务级 `progress.json` 快照与合并上限）、`artifacts.ts`（`artifacts.json` 类型与上限、图片扩展名）、`service.ts`（`service.json` 类型 / 机械上限 / 启动卡片回调载荷校验）、通信层端口（`ports.ts`）；未建：`task-state.ts`（已在 `flows/` 实现，见 §4.2） |
| `src/agents/` 四个智能体 | 部分完成、已验证（基础 + 提示词 + 业务壳） | `capability.ts` + `role-block.ts` 单测通过；`planner.md` / `memory.md` 真实 LLM 评测 36/36 PASS（[test/audit-handoff.md](test/audit-handoff.md)）；四份提示词（`router` / `planner` / `worker` / `memory`）已落盘；业务壳 `router` / `planner` / `worker` / `memory-agent` + `runtime.ts` / `schema.ts` / `decision.ts` 已实现，决策校验单测在 `tests/agents/decision.test.ts` |
| `src/harness/` 执行层 | 部分完成、已验证 | `npx tsc --noEmit` → `EXIT=0`；已含 `src/harness/{types,failures,router}.ts` + `src/harness/copilot/{index,client,session,options,home,errors}.ts`（含 Rewind 封装）；单测 `tests/harness/` 11 个文件 / 134 用例通过（133 通过 + 1 跳过）；`router.ts` 的 `sessionKey → sessionId` / 双 client / rewind 透传由 `tests/flows/router.test.ts` 覆盖；失败分类与卡片见 [test/harness-boundaries.md](test/harness-boundaries.md) §6.4；能力面继承矩阵见 [harness-capabilities.md](harness-capabilities.md) §3.5（探针 `tests/live/home-probe.ts` 10/10 PASS，2026-11-26） |
| `src/memory/`、`src/session/` 记忆与原版会话 | 已完成、已验证（已随 `flows/` 接入） | `npx tsc --noEmit` → `EXIT=0`；`npx vitest run tests/memory` 13 文件 / 108 用例全绿（含 P0/P1/P2 与 6 类扩展高对抗回归）；已含项目定位固定键 `project-position`、schema v4（`bootstrap` 触发源）；`workflow` 只由 LLM 归纳维护（对账函数 `planWorkflowRebuild` 已于 2026-11-28 废弃）；`raw_turn.db` 已含 `flow_effects` 幂等表与 `listUnfinishedTasks`，见 [test/memory.md](test/memory.md) |
| `src/flows/` 编排层、`src/git/` | 部分完成（S0–S3）、已验证（离线） | `npx tsc --noEmit` → `EXIT=0`；`npx vitest run --exclude 'tests/live/**'` → 91 文件 / 830 用例（829 通过 + 1 跳过）全绿。已建：`flows/{ports,spec,effect-key,charter,charter-sync,deviation,commands,circuit,handoff,gate,gates-file,artifacts-file,status-file,service-file,service-run,service-action,port-alloc,exec,lifecycle,director,notify,maintenance,memory-port,worker-report,inbound,merge-decision,task-state,index}.ts`、`git/index.ts`、`config/resolve.ts`、`config/task-verbose.ts`、`src/index.ts`；已接线：§9.2 看门狗+自动续跑（三触发维度）、`/stop` 工人会话回退、`/perms` `/outbox` `/verbose` `/default`（任务级回归默认工作流）、结单前记忆兜底维护、**结单链路**（审计包同时带用户原话 + 工人产出、`update_charter` 经 `charter-sync.ts` 接线、非 PASS 出口也跑记忆维护、用户回话重置 `phase`、初始化任务与正式任务同构结单：同样发合并卡、同样等批准）、任务阶段状态机断言、`calibration` 自动 prune + 面板手动入口、**门禁由工人 `gates.json` 提出 → 代码机械校验 → 直接执行**、**产物回传**（工人声明 `artifacts.json` → 机械校验 → **每棒结束**就经 `Notifier.sendArtifact` 发飞书）、**「启动服务」卡片**（工人声明 `service.json` → 播报卡后附一键重开按钮 → 点击先杀旧监听者再 detached 起服务）、**网页端口建单分配**（`port-alloc.ts` 写进章程并注入本棒产出要求）、`detail: full|compact` 播报、**指令写回保留任务正文**（`/stop` `/reset` `/default` 经 `currentTaskBody`）、**合并幂等不靠退出码**（`up-to-date` 一等结果）、**R5 批准按钮只认建单时那个人**、**指令落地失败也要通知到人**（`Notifier.sendFailure`，60 s 去重）、**工人 `sessionId` 由执行层自己落回章程**；未验证：真实飞书 + 真实模型全链路（见 [test/e2e-real.md](test/e2e-real.md)） |
| `src/panel/` Web 面板 | 部分完成、已验证（观察面 + 设置页 + 指令页） | `npx tsc --noEmit` → `EXIT=0`；`npx vitest run tests/panel tests/git` 18 文件 / 216 用例通过。已实现 `server.ts`（静态页 + `GET /api/state` + `GET /api/events` SSE + `POST /api/channels/:projectId/reconnect` + `GET/PUT /api/settings` + `GET/POST/PUT/DELETE /api/projects*` + `GET/POST /api/pick-dir` + `GET /api/repo-info` + `POST /api/repo-init` + `POST /api/open-path` + `POST /api/restart` + `/help`）、`snapshot.ts`（纯投影与汇总 + `capabilities.{reconnect,editProjects,createProject,manageTasks,restart,openPath}`）、`settings.ts`（字段描述 / 密钥打码读取 / 增量原子写）、`help.ts`（指令页，从 `flows/commands.ts` 现算，不维护第二份清单）、`pick-dir.ts`（系统目录对话框：macOS `osascript` / Windows `FolderBrowserDialog` / Linux `zenity`·`kdialog`，后端只拉起对话框、不读写配置；**Windows 路径以 base64(UTF-8) 回传** —— 控制台代码页会把中文路径替换成 `?`，只能走字节）、`types.ts`（面板自有数据源契约，不引用 `ports.ts`）、`dev-preview.ts`（假数据预览，`npx tsx src/panel/dev-preview.ts`）。**仓库路径一栏先定路径再给分支**：`inspectRepo` 列出本地分支并由前端渲染 base 分支下拉（默认选当前分支）；不是仓库 / 没有提交时可在面板直接 `initRepo`（`git init` + 初始提交 + 分支名）。**设置页只读写 `data/*.json`**，不下达任何业务动作；指令入口仍只有飞书。**新建项目的首个项目会自动写进 `config.json.defaultProjectId`**（为空时；已有值不覆盖），省掉引导期手动选默认。数据源不提供某项能力时接口返回 501 且前端隐藏对应按钮 |

## 1. 总原则

- **决策与投递分离。** 四个智能体（`agents/`）只产决策与产出；发消息走 `lark/`，动仓库走 `git/`。
- **执行层只有一层壳。** 智能体本体是 **Copilot CLI** 子进程（v0），本项目不自研 agent 循环，也不实现任何工具。DSH 作为后续第二条实现，经 `harness/router` 接入。
- **IO 集中在四个包。** 飞书 `lark/`、执行层 `harness/`、git `git/`、记忆 `memory/`。
- **编排只有一层。** `flows/` 是唯一把决策与副作用串起来的地方。
- **domain 零依赖。** 纯类型与词汇，任何包都可以引用它，它不引用任何包。

这样每个文件都能单测；换掉飞书、换掉 CLI、换掉模型，都不影响其他层。

## 2. 目录结构

> 标注「已实现」的目录是当前真实代码；其余为计划目标。运行时产物（`attachfile/`、`outbox.jsonl`、`_staging/`）由通信层实际生成。

```
SuperAgent2.0/
├─ AGENTS.md
├─ docs/
│  ├─ architecture.md
│  ├─ memory.md
│  ├─ orchestration.md        编排层设计（边界 / 架构 / 阶段 / 测试条目）
│  ├─ collaboration.md
│  ├─ framework.md            本文件
│  ├─ harness-capabilities.md 执行层能力面与按轮回退说明
│  ├─ references.md           研究参考与前沿论文索引
│  └─ test/                   各模块测试清单与实测证据
├─ package.json
├─ tsconfig.json
├─ src/
│  ├─ index.ts                进程入口，装配依赖，订阅飞书事件；配置未就绪时转 bootstrap 模式
│  ├─ cli/                    进程级小工具：按平台打开浏览器（已实现）
│  ├─ config/                 两份配置的解析（已实现）
│  │  ├─ global.ts            data/config.json → GlobalConfig
│  │  ├─ scaffold.ts          首次启动：建 data/ + 最小 config.json（已实现）
│  │  ├─ project.ts           data/projects/<id>/project.json → ProjectConfig
│  │  └─ resolve.ts           角色选型解析：provider + model → 可调用目标（已实现）
│  │
│  ├─ domain/                 纯类型与词汇，零 IO、零依赖（已实现）
│  │  ├─ errors.ts            跨层错误基类 HarnessError + 错误码（形状，不含文案）
│  │  ├─ message.ts           三类消息模型 + 附件清单 + 工人产出格式
│  │  ├─ channel-status.ts    连接状态 / 权限预检 / 状态事件模型
│  │  ├─ retry.ts             失败卡片重试载荷 + 幂等门（纯逻辑）
│  │  ├─ decision.ts          决策联合类型（已实现，实际位置 `src/agents/decision.ts`）
│  │  ├─ task-state.ts        任务阶段词表与转移断言（`active` / `reviewing` / `waiting_user` / `blocked`）
│  │  └─ ports.ts             通信层端口（已实现）；执行层端口见 `agents/runtime.ts`、编排端口见 `flows/ports.ts`
│  │
│  ├─ lark/                   通信层（已实现）
│  │  ├─ index.ts             LarkCommLayer 总装配：多 Bot 连接、重连、权限、路由、队列
│  │  ├─ client.ts            飞书 SDK 薄封装（含 keepalive）
│  │  ├─ inbound.ts           原始事件 → InboundMessage（归一化 + 附件抽取）
│  │  ├─ outbound.ts          代发工人产出 / 话题内 @用户 / 合并审批卡片
│  │  ├─ routing.ts           (bot, topicId) → 坐标解析
│  │  ├─ attachments.ts       附件下载屏障 / 校验 / ZIP 安全 / 暂存迁入 / 突发聚合
│  │  ├─ outbox.ts            持久化 FIFO 离线出站队列
│  │  ├─ dedup.ts             事件去重（消息 + 卡片回调）
│  │  ├─ permissions.ts       应用权限预检（10 必检 + 2 可选 scope，另检事件 / 卡片回调订阅）
│  │  ├─ status-hub.ts        通道状态中心（快照 + 变更事件）
│  │  ├─ failure-card.ts      执行层失败卡片渲染（消费 harness/failures.ts 的类型与常量）
│  │  └─ topic-binding-file.ts 话题绑定 ↔ L1 active-tasks.md 双向索引
│  │
│  ├─ agents/                 四个智能体（均已实现）
│  │  ├─ capability.ts        角色能力面声明与校验（已实现）
│  │  ├─ role-block.ts        角色 Markdown → 末尾祈使句角色块（已实现）
│  │  ├─ router.ts            项目包工头：新开 vs 并入（已实现）
│  │  ├─ planner.ts           任务包工头：下一棒 / 提议合并（已实现）
│  │  ├─ worker.ts            工人：在 worktree 里产出（已实现，含 §9.2 自动续跑）
│  │  ├─ memory-agent.ts      记忆归纳：会话 → L1，L1 → L2（已实现）
│  │  └─ prompts/.github/agents/
│  │     ├─ router.md         已落盘（未做实测校准）
│  │     ├─ planner.md        已实现并实测校准
│  │     ├─ worker.md         已落盘（未做实测校准）
│  │     └─ memory.md         已实现并实测校准
│  ├─ harness/                 执行层：按角色选 harness，再选实例
  │  ├─ types.ts              SessionEvent / 会话规格与回退类型（error 事件已含 errorType/errorCode/statusCode/url）
  │  ├─ failures.ts           FailureKind / 7 个具体错误类 / toFailure（含 hint 重分类）/ messageOf
  │  ├─ copilot/              Copilot CLI 子进程（v0 主力，已实现）
  │  │  ├─ index.ts           对外出口
  │  │  ├─ client.ts          CopilotClient 构造与生命周期
  │  │  ├─ session.ts         建/恢复会话、`--session-id` 复用、`normalizeEvent`（补齐 session.error 字段）、角色块
  │  │  ├─ options.ts         SessionOptions 解析与校验（mode/availableTools/filesystem 等）
  │  │  ├─ home.ts            每角色 `COPILOT_HOME` 工具函数（v0 不接线，见 §7.3）
  │  │  └─ errors.ts          `classifyError` 16 步分类 + 中止 / 模型不可用 / 上游不可用识别
  │  ├─ dsh/                  DeepSeek Harness（后续，v0 不建）
  │  └─ router.ts            角色 → client / 会话（sessionKey→sessionId、双 client、rewind 透传）
  │
│  │
│  ├─ git/
│  │  ├─ branch.ts            任务分支命名
│  │  ├─ worktree.ts          建 / 删任务 worktree
│  │  └─ merge.ts             --no-ff 预演、commit、abort
│  │
│  ├─ memory/                 记忆的写通道、存储与维护管道（已实现）
│  │  ├─ index.ts             统一对外出口
│  │  ├─ types.ts             MemoryOp / SourceRef / FactVerdict / DedupDecision / Watermark 类型
│  │  ├─ schema.ts            L1/L2 SQLite 建表（WAL + FK + busy_timeout + bucket CHECK + memory_schema_meta + memory_watermarks）
│  │  ├─ verdict.ts           LLM 判决清洗（去 <think>）+ Fail-Closed 翻译为 MemoryOp[]（纯函数）
│  │  ├─ apply.ts             全批原子硬校验 + 全写操作防重/防倒灌/分权校验 → 变更计划（纯函数）
│  │  ├─ render.ts            按角色注入矩阵确定性拼装内存 prompt 文本（含 extra 判据字段，不落盘 .md）
│  │  ├─ store.ts             L1/L2 SQLite 单事务落库 + 审计流水 + 水位游标 + 只读不建库 + 路径校验
│  │  ├─ read.ts              读通道：按 SourceRef 下钻 raw_turn.db 原文
│  │  └─ maintenance.ts       维护管道：update（分批截断）/ dedup（预算上限）/ rollup（游标紧凑化）
│  │
│  ├─ session/                原版会话存储（已实现）
│  │  ├─ transcript.ts        任务原版会话与交接记录（SQLite raw_turn.db）追加、flow_effects 幂等表、崩溃续跑扫描
│  │  └─ session-registry.ts  sessionKey → sessionId 追加式登记（data/projects/<id>/sessions.db）
│  │
│  ├─ flows/                  编排层，唯一有副作用的胶水（S0 已落地，其余待建）
│  │  ├─ ports.ts              编排端口（AgentRuntime / Command / Git / Memory / Transcript）
│  │  ├─ spec.ts               SessionSpec 编译（四角色 × 字段，§6.2 表）
│  │  ├─ effect-key.ts         副作用幂等键 sha256(五段) + step 闭集
│  │  ├─ index.ts             装配端口、注册 handler、启停维护队列
│  │  ├─ commands.ts          斜杠指令解析与注册表（控制面短路，不进 LLM）
│  │  ├─ director.ts          任务级 FIFO、轮锁、幂等执行、崩溃续跑
│  │  ├─ inbound.ts           入口消息全链路
│  │  ├─ worker-report.ts     工人产出回路上链路
│  │  ├─ merge-decision.ts    审批卡片回调
│  │  ├─ handoff.ts           交接包拼装（纯函数）+ 角色块
│  │  ├─ gate.ts              门禁执行与结果结构
│  │  ├─ gates-file.ts       `gates.json` 读写 + 机械校验（命令由工人提出）
│  │  ├─ status-file.ts      `status.json` 读写 + 机械校验（本轮完成 / 待办 / 风险由工人填）
│  │  ├─ progress-file.ts    任务级 `progress.json` 跨轮累积 + 超限合并（裸 HTTP，降级截断）
│  │  ├─ artifacts-file.ts   `artifacts.json` 读写 + 机械校验（产物由工人声明）
│  │  ├─ port-alloc.ts       网页类任务本地端口分配（池 4400–4499，排除已占）
│  │  ├─ worktree-notice.ts  「本次任务的实际目录」提示句（建单 / 各回执统一尾部追加）
│  │  ├─ pending-create.ts   被权限闸门挡下的建单意图（权限卡「重试」接着原来那次开工）
│  │  ├─ task-state.ts       任务阶段词表与转移断言
│  │  ├─ exec.ts              CommandPort 实现（spawn / 超时 / 白名单）
│  │  ├─ circuit.ts           熔断计数器与三情况分流（纯函数）
│  │  ├─ deviation.ts         rewind / restart / 复述短轮 / nudge
│  │  ├─ charter.ts           active-tasks 的 flow 字段与分权校验
│  │  ├─ lifecycle.ts         create / review / merged / rejected / rework / reset
│  │  ├─ notify.ts            用户可见文案与卡片的唯一出口
│  │  └─ maintenance.ts       记忆维护触发调度
│  │
│  └─ panel/                  Web 面板（观察面 + 设置页 + 指令页，已实现）
│     ├─ types.ts             PanelDataSource / PanelSnapshot 契约（自持，不依赖 ports.ts）
│     ├─ snapshot.ts          通道快照 → 面板快照（纯函数：健康度派生、项目合并、汇总）
│     ├─ settings.ts          设置页读写：字段描述表、密钥打码、增量合并（保留未知字段）、原子写
│     ├─ help.ts              指令页：从 flows/commands.ts 的 COMMANDS 现算 HTML
│     ├─ projects.ts          项目新建/编辑/删除（只写 data/projects/*，写后需重启；首个项目自动设默认）
│     ├─ pick-dir.ts          系统目录对话框（macOS osascript / Windows FolderBrowserDialog / Linux zenity·kdialog）
│     ├─ open-path.ts         在系统文件管理器打开任务 worktree（仅回环、仅存在的目录，execFile 传 argv）
│     ├─ server.ts            静态页 + /api/state + /api/events（SSE）+ 重连 + /api/projects* + /api/pick-dir + /api/restart + /api/settings + /help
│     ├─ assets.ts            HTML / CSS / JS（内联为 TS 字符串，免打包）
│     ├─ index.ts             对外出口 + createPanelDataSource（白名单投影，不外泄 appSecret）
│     └─ dev-preview.ts       假数据本地预览
│
├─ tests/
│  ├─ domain/                retry 等纯逻辑测试
│  ├─ harness/               执行层封装测试（client/session/options/home/errors/failures/rewind/capability/role-block）
│  ├─ memory/                op→state→render 快照测试 + 高对抗回归
│  ├─ lark/                  通信层单测（inbound / routing / outbox / 附件 / 重连等）
│  ├─ agents/                决策表驱动测试（部分：在 `tests/flows/` 覆盖，未单独建目录）
│  ├─ git/                   worktree / merge 场景（已实现，`src/git/index.ts`）
│  └─ live/                  真实环境探针（飞书 / SDK / rewind / 提示词评测）
│
├─ .worktrees/<projectId>/<taskId>/   任务 git worktree（与 data/ 平级，gitignore）
│
└─ data/                      运行时，全部 gitignore

   ├─ memory.db               L2 全局记忆真源（SQLite，3 个分区，见 memory.md）
   ├─ skills/*.md             包工头技能（标准 Markdown）
   ├─ config.json             全局：web + defaultProjectId + providers + models（模型登记）
   ├─ memory.json             记忆运行参数（软上限 / 注入上限 / 批量 / 截断），缺省走代码默认
   ├─ orchestration.json      熔断上限 / 看门狗 / 续跑 / 轮数 / 门禁超时 / 输出保留
   ├─ lark.json               重连退避 / 去重表 / 附件下载
   ├─ harness.json            单轮超时 / 会话空闲超时 / 全局统一禁用的 MCP server（均可选，缺省 = 不干预）
   ├─ harness-homes/          **v0 不使用**（方案改为单一全局 home，见 §7.3）
   └─ projects/<projectId>/
      ├─ project.json         项目设置
      ├─ outbox.jsonl         持久化 FIFO 离线出站队列（通信层生成）
      ├─ memory.db            L1 项目记忆真源（SQLite，4 个分区；当前通信层临时写 memory/active-tasks.md）
      ├─ _staging/attachfile/<hash>/   新任务尚未分配 taskId 时的附件暂存
      └─ <taskId>/
         ├─ raw_turn.db       原始会话与交接记录（SQLite，追加写，见 memory.md §6.2）
         ├─ progress.json     任务级累积进度（done / todos，跨轮保留）
         ├─ attachfile/<hash>/ 入站附件 + manifest.json
```

## 3. 依赖规则（硬约束）

| 层          | 可 import                     | 禁止 import                 |
| ----------- | ----------------------------- | --------------------------- |
| `domain/` | 无                            | 任何东西                    |
| `config/` | domain                        | 其余全部                    |
| `harness/` | domain                        | agents、flows               |
| `lark/`   | domain、`harness/failures.ts` 的纯类型与常量 | agents、dsh、git、harness 的具体实现（`harness/copilot/` 等） |
| `git/`    | domain                        | lark、agents                |
| `memory/` | domain、session 的读接口      | lark、agents                |
| `agents/` | domain、config、memory 读接口 | lark、git 与 dsh 的具体实现 |
| `flows/`  | 全部                          | —                          |

单向：`flows → {agents, lark, dsh, git, memory} → domain ← config`。

智能体看不到 `lark/` 与 `git/`，决策与投递、产出与合并在类型层面就被隔开。

**错误基类的分层（2026-11-25 定）：** `HarnessError` 与 `HarnessErrorCode` 属于跨层通用形状，放在 `domain/errors.ts`，agents / memory / harness / lark 都可以引用；`src/harness/types.ts` 仅重导出以兼容旧路径。**报错文本由抛出方各自维护**，不集中；各 harness 的失败分类与文案仍留在自己的 `failures.ts`（见下）。

`lark/` 触达 `harness/` 只允许一种形态：**失败文案**。`src/lark/failure-card.ts` 消费 `src/harness/failures.ts` 的 `FailureKind`（类型）与 `FAILURE_KIND_LABELS`（常量）来渲染失败卡片。

理由：各 harness 的错误码与文案本就不一致（v0 的 Copilot、后续的 DSH 各有各的分类），文案必须由各自的 harness 自己拥有，下沉到 `domain/` 会强行统一它们。`failures.ts` 是 harness 层的失败词汇表，纯类型 + 纯常量、零 IO、不 import 任何 SDK；lark 只读取它拼文案，不 import 任何 harness 实现（`harness/copilot/`）。

## 4. 每个文件的实现内容与边界

### 4.1 入口与配置

| 文件                  | 实现内容                                                                                               | 边界（不做）             |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------ |
| `index.ts`          | 读两份配置 → 实例化 lark / harness / git / memory / session → 注入端口 → 订阅 bot 事件 → 转 `flows/`。启动前先 `ensureDataScaffold`；捕获 `ConfigNotInitializedError` 后中转 bootstrap 模式（只起面板、不连飞书，等用户配完重启） | 不写业务判断、不认识任务 |
| `config/global.ts`  | 解析 `data/config.json`：强校验 `defaultProjectId`（必须指向合法项目），确定 `web.port`（缺省 4321）与 `web.openBrowser`（缺省 `bootstrap`）；`providers` 原样透传不校验。**「缺失 / 空 defaultProjectId / 指向不存在的项目」抛 `ConfigNotInitializedError`（供入口转 bootstrap），JSON 语法错等真问题仍抛普通 `Error`** | 不碰项目配置 |
| `config/scaffold.ts` | `ensureDataScaffold`：建 `data/` + `data/projects/`，`config.json` 缺失时写一份最小骨架（`defaultProjectId` 空串），已存在不覆盖（`flag: 'wx'`）；`readBootstrapWebOptions` 宽松读 `web` 段（坏 JSON / 非法值回默认，保证 bootstrap 能起来） | 不校验、不修配置（读取仍归 `global.ts`） |
| `config/project.ts` | 解析 `data/projects/<id>/project.json`：强校验 `id` / `name` / `repoPath` / `appId` / `appSecret` / `baseBranch` 与四角色；`githubToken` / `larkChatId` 可缺省；`saveProjectLarkChatId` 在 `botAdded` 首次绑定时只写该字段、保留其余内容 | 不碰全局配置             |
| `config/resolve.ts` | 角色名 → `{provider, model, reasoningEffort, contextLength}`；provider 不存在时报错退出                 | 不调 DSH、不调飞书       |
| `config/defaults.ts` | 四个模块配置的**契约与默认值**（零依赖、零 IO）。业务层的 `export const` 常量全部从这里派生，防两处数值漂移 | 不读盘、不校验 |
| `config/modules.ts` | 解析 `data/{memory,orchestration,lark,harness}.json`：文件缺失用默认值（不写盘），字段类型/范围非法报错并指出文件与字段，未知字段忽略 | 不写盘（写盘在 `panel/settings.ts`） |

### 4.2 domain（纯类型）

| 文件               | 实现内容                                                                                                               | 边界                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `errors.ts` | `HarnessError`（`code` + `message` + `cause`）与 `HarnessErrorCode`；**只统一形状，不含任何文案** | 不 import 任何东西；不管分类、不管重试 |
| `message.ts`     | `InboundMessage{projectId,topicId?,text,userId,at,attachments,quoted}`；`WorkerReport{agent,nextAgent,summary}`；附件清单类型 | 不负责解析原始事件（那是 `inbound.ts`） |
| `channel-status.ts` | `BotConnectionStatus`、`BotWsState`、`ChannelHealth`、`ProjectChannelStatus`、`ChannelStateSnapshot`、`ChannelStatusEvent`、`PermissionCheckResult` | 零 IO；只描述形状 |
| `retry.ts`（已有） | `RetryAction`、`RetryPayload{action,taskId,projectId,retryKey}`、`parseRetryPayload`：失败卡片重试载荷与幂等门 | 纯逻辑；不 import 飞书 SDK、不做 IO；重试动作由调用方执行 |
| `decision.ts`（已实现，位置 `src/agents/decision.ts`） | `ProjectDecision = attach \| create`；`TaskDecision = assign \| askUser \| restartWorker \| proposeMerge`（含审计三态 `PASS \| REJECT \| UNCERTAIN`，见 [architecture.md](architecture.md) §6） | 不含 side effect 描述 |
| `task-state.ts`（已实现，位置 `src/flows/task-state.ts`） | 阶段词表 `active \| reviewing \| waiting_user \| blocked` + `canTransition` / `checkPhaseTransition`。**只加断言，不改语义**：非法转移保留原阶段并记一行 `handoff_logs`（`action = '非法阶段转移'`）。结单不走 phase（= `active-tasks` 条目 `invalidate`）                                                        | 无 IO                                     |
| `ports.ts`（部分） | 已实现：通信层端口（`LarkPort` / `TopicBindingPort` / `SessionDispatchPort` / `ChannelStatusHubPort` / `PermissionInspectorPort` 等）；其余端口已落在 `agents/runtime.ts`（`AgentRuntimePort`）与 `flows/ports.ts`（`GitPort` / `MemoryPort` / `TranscriptPort` / `CommandPort`） | 不写实现 |

### 4.3 lark（通信层）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `index.ts` | `LarkCommLayer` 总装配：多项目 Bot 并发连接（两阶段：先全部 connect，再绑事件/权限/排空队列）、连接监督器（指数退避重连 + `reconnecting` 超时看门狗）、`getChannelStates` / `onChannelStateChange` / `reconnectProject`、`openTaskTopic`、`relayUserMessageToTask`、`sendToTask`、`botAdded` 单群绑定（首次写 `project.json.larkChatId`，第二个群拒绝，业务回调 `onBotAdded`） | 不含业务判定，不认识任务语义 |
| `client.ts` | 包飞书 SDK：`connect` / `disconnect` / `sendMessage`（文本·Markdown·卡片+原地更新·文件·图片）/ `replyInThread` / `downloadResource` / `downloadDriveFile` / `fetchRawMessage` / `lookupMessageThreadId` / `fetchGrantedScopes` / `onBotAdded`（`im.chat.member.bot.added_v1`）；`keepalive` 探活；每 Bot 独立缓存 | 不做消息格式编排、不做路由 |
| `inbound.ts` | 原始事件 → `InboundMessage`；过滤 bot / 应用 / `cli_` 发送者；去重；突发附件聚合；路由；卡片展开；剥离 `@_user_N` | 不判定新任务 / 旧任务 |
| `outbound.ts` | `send`、`sendToTask`（按 `(projectId,taskId)` 定位话题）、`sendWorkerReport`（`[agentX] 我完成了，交给 agentY。`）、`askUser`、`sendMergeCard`（默认批准 / 驳回 / 打回，按钮组可由 `flows/` 覆盖） | 不做聚合、不做限流；重试由 outbox 承担 |
| `routing.ts` | 三条确定性规则：① 已绑定话题 → 只归该绑定项目（带 taskId）；② 被本 Bot 自身 @（`mentionedBot` 或 mentions 命中自身 openId）→ 本项目，@ 他人一律返回 null；③ 无 @ 且未绑定 → 仅 `defaultProjectId` 接管 | 不读记忆、不建任务、无跨 Bot 猜测 |
| `attachments.ts` | 5 类来源统一下载到 `.tmp` 屏障目录，尺寸 + SHA-256 校验，`.zip` 安全解压（越界 `../` / 绝对路径 / 加密 / 损坏 → 回退原文件），解压子文件分别入账 `attachments-index.jsonl`，下载前按 `(sourceMessageId, fileKey)` 跳过已下载文件、下载后按 `sha256` 同任务去重，写 `manifest.json` 并原子 rename 到 `attachments/<message-id>/`；`_staging` → 任务目录原子迁入 + 启动清理超 24h 孤儿；`BurstAttachmentBuffer` 5 分钟窗口按 `chat::thread::sender` 聚合且拦截己方出站 `messageId` | 不判断内容对错 |
| `outbox.ts` | 每项目 `data/projects/<id>/outbox.jsonl` 持久化 FIFO；断开暂停、连接成功自动排空；失败暂停并落盘；**连续失败 `maxAttempts`（默认 5）次的毒消息移入 `<outbox>.dead.jsonl` 死信**（5 分钟衰减窗口内计数，不阻塞后续条目） | 不做业务顺序决策 |
| `dedup.ts` | 消息与卡片回调 token 去重，TTL 可配；**入站消息收到即占位**（`isSeen` 后立即 `markSeen`）：同一条重复送达直接丢弃，避免两条并发进入业务层、把工人驱动两遍。失败**不撤销占位** —— 失败会发失败卡片（带「重试 / 放弃」）或文字播报，用户可主动重试，比「靠重复送达碰运气」可靠（`isDuplicate` 保留为判+记的兼容写法） | 不记忆业务状态 |
| `permissions.ts` | 权限预检：10 项必检 + 2 项可选 scope，另检必检事件（`im.message.receive_v1` / `im.chat.member.bot.added_v1`）与卡片回调（`card.action.trigger`）；结果里仍带 `scopes` 全部条目，但面板与权限卡**只展示缺失项**；订阅查询分两条路（安装列表拿事件+回调 / 应用版本只拿事件），拿不到标 `checked=false` 当未知、不误判缺失；scope 查询异常落为 `error` | 不自动申请权限 |
| `status-hub.ts` | 通道状态快照读写；`status_changed` / `outbox_changed` / `permission_alert` 事件广播；重连与 WS 细节变化也广播，无重复广播 | 不渲染 UI |
| `failure-card.ts` | 执行层失败卡片渲染（`buildFailureCard`）与 `redactUrl` 凭据抹除；消费 `harness/failures.ts` 的 `FailureKind` 与 `FAILURE_KIND_LABELS` | 不发请求、不落盘；只读 harness 的纯类型与常量，不 import harness 实现 |
| `topic-binding-file.ts` | 绑定写入 L1 `memory/active-tasks.md`，启动时全量扫描重建 `topicId ↔ (projectId, taskId)` 双向索引 | 不改写记忆正文语义 |

展示句由 `planner` 的决策直接生成，不需要反向解析工人输出。

#### 判重与死信：两条语义修正（2026-12-01）

**① 去重必须「先判、后记」，不能一步做完。** 飞书的投递契约是 **at-least-once**：
同一 `messageId` / 卡片 token 会重复到达。`Dedup.isDuplicate` 把「判断」和「记账」
合在一次调用里，于是**记账发生在业务处理之前** —— 只要下游（建任务、写记忆、发消息）
在中间抛错、或进程在那时重启，这条消息就已经被标成「见过」，重投回来直接被丢掉，
结果是**静默丢消息**，且没有任何日志能说明它去了哪。现在拆成两半：

```ts
if (dedup.isSeen(id)) return;   // 只读，不写
// ……业务处理，成功之后……
dedup.markSeen(id);             // 记账
```

`isDuplicate` 保留为兼容写法（判 + 记），新代码一律用 `isSeen` / `markSeen`。
代价是失败消息会被重投一次、业务代码必须**幂等**——而这正是 `flow_effects`（§11.2
orchestration.md）负责的事。测试：`tests/lark/dedup-retry.test.ts`。

**② 出站队列需要死信出口，否则一条坏消息会卡死整个项目。** `outbox.ts` 是 FIFO：
某条消息若被飞书永久拒绝（卡片结构非法、接收方被移出群、`chat_id` 失效），重试永远
不会成功，而它**排在队头**，后面所有消息（包括 `/status` 查询结果、失败卡片）都发不
出去。现在**同一条目连续失败 `maxAttempts` 次（默认 5）** 即移入
`data/projects/<id>/outbox.dead.jsonl`（一行：`at` / `attempts` / `error` / 原 `entry`），
队列迁回下一条。两个细节决定了它不会误伤正常运行：

- **衰减窗口**（`deadLetterDecayMs`，默认 5 分钟）：两次失败间隔超过窗口就重新计数。
  长时间断网的条目每次重连只失败一次，不该被算成毒消息——网络回来后它本来能发出去。
- **死信写失败不阻塞**：`appendFile` 抛错也照样把条目移出队列（磁盘问题不该变成队头阻塞）。

死信文件**只追加、不自动清理**，由人查看。测试：`tests/lark/outbox-dead-letter.test.ts`。

#### 附件来源（5 类，已实现并真实验证）

1. **突发聚合**：同一发送者在窗口内先发的独立附件消息。
2. **当前消息自身资源**：`file` / `image` / `video` / `media` / `audio` / `post` 富文本内嵌图。
3. **合并转发（`merge_forward`）**：`fetchRawMessage` 拉子消息。**子消息的 `file_key` 是转发时的新拷贝，必须用合并转发容器消息 ID 下载**，否则返回 `234003 File not in msg`。
4. **引用回复**：`replyToMessageId` 指向的父消息资源（单文件或合并转发）。
5. **云空间链接**：文本中的 `drive:file:download` token。

**消息链接不可用（已取证）：** `applink.feishu.cn/client/message/link/open?token=` 的 token 是不透明二进制，开放平台无解析接口；当 `message_id` 调用返回 `99992354`。用户要让 Bot 取旧文件，只能引用回复 / 合并转发 / 贴云空间链接。

#### 连接可用性与 Web 面板接口（已实现）

| 机制 | 实现 |
| --- | --- |
| SDK keepalive 探活 | `RealLarkBotClient` 构造时 `keepalive:{enabled,intervalMs:15000,onUnrecoverable}`，不可恢复时上报连接失败 |
| 指数退避重连 | 1s → 2s → 4s → … → 30s 上限（`reconnect.baseDelayMs` / `maxDelayMs`）；成功后计数归零并自动排空 outbox |
| 停滞看门狗 | 处于 `reconnecting` 超过 `staleTimeoutMs`（默认 60s）未恢复 → 主动断开重连 |
| 手动重连 | `reconnectProject(projectId)`，供面板按钮与运维脚本 |
| 状态拉取 | `getChannelStates(): ChannelStateSnapshot[]`，含 `status` / `wsState` / `health` / `reconnectAttempts` / `nextReconnectAt` / `lastInboundAt` / `pendingOutboxCount` / `lastError` / `permissions` |
| 状态推送 | `onChannelStateChange(listener)`，事件类型 `status_changed` / `outbox_changed` / `permission_alert`，可直接做 SSE / WebSocket 数据源 |

**飞书平台约束（实测）：** 同一 App 只能保有一条长连接，第二个进程会顶掉第一个。禁止同时运行两个同 App 的探针或 Bot 实例。

#### 面板静态资源版本（已实现）

进程重启后面板 JS 会换，但**已经打开的标签页还在跑旧脚本**，界面上看不出任何差异（「下拉里少一项」这种最难发现，2026-11-29 实测踩过）。做法：`/` 返回的 HTML 里给 `/app.js`、`/app.css` 拼上 `?v=<sha1(PANEL_JS+PANEL_CSS) 前 10 位>`；页面每 15 s 取一次首页 HTML 比对自身 `?v=`，不一致就在底部弹「面板已更新，点击刷新」。`no-store` 只能防浏览器缓存，防不住已加载的文档，所以这条自检必须留在页面上。

### 4.4 agents（四个智能体）

| 文件                            | 实现内容                                                                                           | 边界                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `router.ts`（已实现） | 输入入口消息 + 活跃任务清单 → `ProjectDecision`。有 topicId 直接 attach，无 topicId 走 LLM 判定 | 不执行、不建实体、不发消息、不写记忆 |
| `planner.ts`（已实现） | 输入任务 + 工人产出或用户消息 + L1 工作流 → `TaskDecision`。判定完成时产出 `proposeMerge`。**不产出也不判定门禁**（只读 `gate_result`）     | 不亲自产出、不直接调 harness、无工具读源码             |
| `worker.ts`（已实现） | 输入指令 + worktree 路径 → 在 worktree 内跑 Copilot CLI，收集产出为 `WorkerReport`；含 §9.2 自动续跑；**在 `gates.json` 里提出本任务的验收门禁** | 不合并、不改记忆、不 push / 不建 PR                     |
| `memory-agent.ts`（已实现） | 会话 → `MemoryOp[]`；L1 → L2 `MemoryOp[]`。有工具，走 Copilot CLI                            | **不直接写 Markdown**          |
| `capability.ts`（已有） | 角色能力面声明 → `ToolSet`：`builtIn` / `custom` / `mcp` 三类，顺序固定；未声明时返回空集（fail closed） | 不自实现任何工具；不建会话、不发消息 |
| `role-block.ts`（已有） | 角色 Markdown → 末尾角色块：剥 frontmatter + 剥名字行 + 前置祈使标记；**不改写身份陈述正文**。零 LLM、纯确定变换，由编排层每次 handoff 现算，不缓存 | 不写入 `systemMessage`；不碰 SDK |
| `prompts/.github/agents/*.md` | 四段角色块，注入当轮 prompt 末尾（见 AGENTS.md「会话模型」）               | 不放凭据、不放渠道信息               |

### 4.5 harness（执行层）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `router.ts`（已建，S0） | 按 `models.<role>.harness` + provider/model/cwd 复用或新建 runtime；`sessionKey → sessionId` | 不做业务判断 |
| `types.ts`（已有） | `ProviderSpec` / `ModelSpec` / `InferenceSpec`；`SystemMessageSpec` / `PermissionMode`；`TurnOptions` / `TurnResult`；`NO_LIMIT_TIMEOUT_MS`（未指定超时 = 24h 硬顶）；`HarnessEvent` 联合；`SessionSpec` / `SessionHandle`；`HarnessClientOptions` / `HarnessClient`；回退类型 `RewindMode` / `RewindOutcome` / `RewindPoint` / `RewindPoints` / `RewindPreview` / `RewindResult` / `TruncateResult`；错误基类从 `domain/errors.ts` 重导出 | 不做分类、不做重试 |
| `failures.ts`（已有） | `FailureKind` + 7 个具体错误类 + `FailureHint` + `toFailure`（第三参 `hint`，仅 4xx 参与重分类）+ `FAILURE_KIND_LABELS` | 不做重试 |
| `copilot/index.ts`（已有） | 对外出口 `createHarnessClient` | — |
| `copilot/client.ts`（已有） | `CopilotClientHandle` + `createClient`：CopilotClient 构造与生命周期 | 不做业务判断 |
| `copilot/session.ts`（已有） | `createSession` / `resumeSession` / `normalizeEvent`、`--session-id` 复用、事件归一（补齐 `session.error` 的结构化字段）、噪声事件过滤；**按轮回退封装** `listRewindPoints` / `previewRewind` / `rewind` / `truncate`（透传 `session.rpc.history.*`，不做偏离判定） | 不做增量续接；不做「该不该回退」的判定 |
| `copilot/options.ts`（已有） | `buildSessionOptions` / `toToolArray` / `validateInference` / `validateSessionName`：把 `SessionSpec` 编译成 SDK 的 `SessionOptions`；`additionalDirectories` 与 `trackFileChanges` 合并进同一 `filesystem` 块 | — |
| `copilot/home.ts`（已有） | `resolveHomePath` / `validateHomePath` / `ensureHome` / `writeSettings` / `readSettings` / `cleanHome`：`COPILOT_HOME` 目录工具函数。**v0 不接线**（方案改为单一全局 home，见 §7.3） | 不装插件 |
| `copilot/errors.ts`（已有） | `classifyError` / `toHarnessError` / `messageOf` / `ErrorHint`：错误分类与中止、模型不可用、上游不可用识别 | 不做重试 |
| `dsh/`（**未建**） | v0 不建，见 §7.4 | — |

环境变量注入（`COPILOT_PROVIDER_*` / `COPILOT_MODEL`，见 §7.2）、prompt 走 stdin、流式输出解析：**未实现**。早期设想的单一 `copilot/harness.ts` 已按职责拆成上述文件。

> **实现状态：** `src/harness/` 已实现并通过 `npx tsc --noEmit`（`EXIT=0`）与 `tests/harness/` 9 个用例文件（含 `rewind.test.ts`，见 §0）。`harness/router.ts` 已建（S0），单测在 `tests/flows/router.test.ts`。

### 4.6 git（工作区与合并）

| 文件            | 实现内容                                                                                                                                      | 边界               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `branch.ts`   | 任务分支命名 `task/<taskId>`                                                                                                                | 不做合并           |
| `worktree.ts` | `add`：从 `baseBranch` 切到 `.worktrees/<id>/<taskId>`（与 `data/` 平级）；`remove`：只删该 worktree，保留 `<taskId>/raw_turn.db` | 不合并不改分支内容 |
| `merge.ts`    | `probeMerge`：`merge --no-ff --no-commit` 预演，**干净与冲突都** `merge --abort`（不留暂存区）；`commitMerge`：原子 `merge --no-ff -m`，返回 `{status:'merged'}` 或 `{status:'conflict', files}` | 不自行决定冲突解法 |

**git 是硬前置，不是可选能力。** v0 的全部任务隔离都建立在 `git worktree` 上（一个任务 = 一条 `task/<taskId>` 分支 + 一个 worktree），仓库不可用就没有「任务」这个概念。因此**建项目 / 改项目时就要拒掉**，不能等到建单才炸。

**提交信息用「标题系统 + done 系统」**（2026-12-07）：原先合并提交只写 `Merge task/<taskId>`、工人分支只写 `task(<taskId>): <动作>`，`git log` 里除了任务 ID 看不出干了什么。现在由 `flows/commit-message.ts` 统一拼装 —— 首行章程 `title`（缺失退回 `body` 前 40 字，再退回 `任务 <taskId>`），正文逐条列任务级 `progress.json` 的 `done`，末行 `任务：<taskId>` 便于反查；合并提交在标题前加 `合并：` 前缀，与任务分支上的普通提交区分。`progress.json` **只在结单终态删除**（结算「只发卡」不删），这样发卡后的合并提交仍能带 done；面板批准路径另由结算流水线把拼好的信息经 `MergeDecisionInput.commitMessage` 透传给 `commitMerge`（`tests/flows/commit-message.test.ts`、`tests/flows/settle.test.ts` SETTLE-08、`tests/flows/merge-decision.test.ts` MD-12）。

校验器 `checkRepoReady`（`src/git/index.ts`）逐项判定，失败时给出 `RepoProblem` 与可复制执行的修复命令：

| `RepoProblem` | 含义 | 下发修复命令 |
| --- | --- | --- |
| `git-missing` | `git --version` 跑不通 | — （先装 git） |
| `path-missing` | `repoPath` 指向的目录不存在 | — |
| `not-a-repo` | 目录存在但不是 git 仓库 | `git init` + 首次提交 + `branch -M <baseBranch>` |
| `nested-repo` | 该目录在**另一个**仓库内部 | 同上 |
| `no-base-branch` | 仓库还没有任何提交（`HEAD` 不可解析），或 `baseBranch` 无法解析成 commit | 无提交时同上；有提交时 `branch --list` + `branch <baseBranch>` |

- **为什么 `nested-repo` 要单独拒**：git 命令一律以 `cwd = repoPath` 执行。目录若只是外层仓库的子目录，命令照样成功，但 worktree 与提交会落进**外层仓库** —— 静默污染别人的库。这种「能跑但不能用」必须在这里拦掉。
- **只校验会变的部分**：改项目时仅当 `repoPath` 或 `baseBranch` 真的变了才校验，否则仓库临时不可用会挡住改 appSecret / 换模型这类无关操作。
- **错误码 `repo_invalid`**：面板返回 400 + `{ code, message, fix[] }`，页面渲染成命令块 +「复制命令」按钮。校验器纯函数式注入 `GitRunner`，单测不需要真仓库（`tests/git/repo-check.test.ts`）。同一栏还有 `inspectRepo`（分支清单 / 默认分支）与 `initRepo`（`git init` + 初始提交）：路径定下后 base 分支才以**下拉**出现；「不是仓库 / 没有提交」时按钮就地补好，不必先去终端敲命令（`tests/git/repo-inspect.test.ts`、`tests/panel/repo-route.test.ts`）。
- **建单侧兜底**：即便如此，`createWorktree` 仍然可能失败（磁盘满、分支被占）。这条失败会经 `reportFailure` 转到 `Notifier.sendFailure`（场景「建单时创建任务 worktree」），不会静默。

### 4.7 memory（记忆的写通道、存储与维护管道，已实现）

| 文件 | 实现内容 | 边界 |
| --- | --- | --- |
| `index.ts` | 记忆层统一对外出口 | 纯重导出，零逻辑 |
| `types.ts` | `MemoryOp` / `MemoryOpBatch` / `SourceRef` / `FactVerdict` / `DedupDecision` / `BucketMission` / `Watermark` 与 `MemoryAgentPort` | 纯类型，零 IO |
| `schema.ts` | L1/L2 SQLite 初始化（`WAL` + `foreign_keys` + `busy_timeout=5000` + `memory_schema_meta` + 按库附加 `bucket CHECK` + `memory_watermarks`） | 只负责 DDL，不含业务逻辑 |
| `verdict.ts` | 剥离 `<think>` 与代码围栏、解析 `FactVerdict` / `DedupDecision`、`kind` Fail-Closed（仅 `'lasting'` 放行）、近似名校验、同批多证据保留、1-by-1 仲裁 Fail-Closed 默认 `keep` | 纯函数，不碰磁盘、不调 LLM |
| `apply.ts` | 全批原子硬校验（槽位唯一、7 分区 `extra_json` 与深层契约、原型污染防护、NFKC+零宽归一化全写操作防重、引用池白名单、时间戳防倒灌、`maintenance` 禁 `add`、`active-tasks` 三方分权与键序无关深比较）→ 确定性变更计划；含 `bodyMaxCharsFor`（项目定位 150 字） | 纯函数，不碰磁盘、不调 LLM |
| `render.ts` | 确定性内存拼装（按 3 角色注入矩阵过滤、输出 6 桶 `extra` 判据字段、`active-tasks` 按 UTC epoch 排序与消费者裁切、`ref:` 取真实最新、容量水位提示） | 纯函数，不落盘 `.md`、不调 LLM |
| `store.ts` | 唯一碰 `memory.db` 的 IO 层：异常全收敛、初始化失败关句柄、`BEGIN IMMEDIATE` 内读快照、单事务写入条目+审计+游标、只读不建库、路径穿越拦截、L1 真实时间戳核验、L2 `active` 状态与来源桶校验、`listOpLogs` 分页 | 不判断语义对错、不调 LLM |
| `read.ts` | 按 `SourceRef` 下钻 `raw_turn.db` / L1 条目返回原文与上下文窗口 | 只读不写、不返回摘要、不引入向量库 |
| `maintenance.ts` | 编排 `update`（分批 + 截断 + 损坏游标不归零）/ `dedup`（禁 `active-tasks` + `maxLlmCalls` 预算 + `extra` 合并 + 0-edits 早停）/ `rollup(L1→L2)`（仅读 L1 + 游标紧凑化）；同桶串行防重入且 `processing` 后新增量不丢 | 不碰飞书/git，LLM 通过注入端口调用 |

归纳推理由 `agents/memory-agent.ts` 承载，记忆层通过 `MemoryAgentPort` 注入调用；硬约束不变：模型只产出结构化判决 JSON，不产出 Markdown，不直接写库。测试清单与实测证据见 [test/memory.md](test/memory.md)。

### 4.8 session / flows

| 文件                               | 实现内容                                                                           | 边界                             |
| ---------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------- |
| `session/transcript.ts`          | `append(projectId, taskId, entry)`；`locate(ref)` 供 `read.ts` 用；`recordEffect` / `listUnfinishedTasks`（`flow_effects`）            | 只追加，不改写                   |
| `flows/commands.ts` | 斜杠指令统一解析（`/cmd [args]`）与 `CommandRegistry` 注册表；`/stop` 双会话回退、`/reset` 三档重开 | 控制面短路，不进 LLM；不耦合飞书 |
| `flows/inbound.ts` | 归一化 → 指令拦截（命中则短路）→ **建单前飞书权限闸门**（不通过发「重试」卡，不建任务）→ `router` → attach / create → `planner` → 派给 `worker` 或 @用户 | 不含判定规则本身 |
| `flows/worker-report.ts` | 工人产出 → 门禁 → `planner` 审计 → 派下一棒 / 打回 / 重开 / 转人工 | 不修改 L1（归 `memory-agent`） |
| `flows/merge-decision.ts` | 卡片回调 → 批准 / 驳回 / 打回（另有基线自助卡的两个出口：提交 / 丢弃基线改动后合并）→ 调 `git` → 删或留 worktree → 记会话 | 不自行改判用户选择 |

其余编排文件（`director` / `handoff` / `gate` / `exec` / `circuit` / `deviation` / `charter` / `lifecycle` / `notify` / `maintenance`）的职责与边界见 [orchestration.md](orchestration.md) §1–§2，本文不再重复。

#### 指令控制设计（`flows/commands.ts`，具体清单待定）

- **零侵入通信层**：`lark/` 不感知业务指令，只剥离 `@_user_N` 占位符并将干净的 `InboundMessage`（含 `text`、`projectId`、`topicId`、`taskId`）通过 `start(handler)` 交出。未来 Web 面板也可共用同一套指令注册表。
- **控制面短路**：`flows/inbound.ts` 入口先检测 `text` 是否以 `/` 开头；命中则直接查表执行，不进 `router` / `planner` / harness 排队（配合通信层关闭 `chatQueue`，保证 `/stop`、`/reset` 等急停类指令在会话繁忙时仍能立即响应）。
- **作用域隔离**：每个注册指令声明 `project`（话题内外均可用）或 `task`（必须在已绑定话题内、有 `taskId` 才可执行；话题外误发直接提示）。
- **候选分类（待定，实现编排层时按需注册）**：
  - 任务控制（`task`）：`/stop`、`/reset`、`/status`、`/verbose on|off`
  - 路由干预（`project` / `task`）：如 `/new`、`/attach <taskId>`、`/assign <agent>`
  - 运维诊断（`project`）：如 `/help`、`/perms`、`/outbox`
  - 飞书客户端斜杠指令菜单（`application:app_slash_command:write`）仅作前端补全，底层仍走同一套解析入口。

### 4.9 panel（Web 观察面 / 设置页 / 指令页）

三个入口共用一个内联页面（`assets.ts` 按 `location.pathname` 分支渲染）：

| 入口 | 接口 | 边界 |
| --- | --- | --- |
| `/` 观察面 | `GET /api/state`、`GET /api/events`（SSE）、`POST /api/channels/:id/reconnect`、`GET/POST/PUT/DELETE /api/projects*`、`GET/POST /api/pick-dir`、`GET /api/repo-info`、`POST /api/repo-init`、`POST /api/open-path`、`POST /api/restart` | 写操作只有六类：手动重连（运维例外）、项目新建/编辑/删除（只写 `data/projects/*`）、系统目录对话框代选仓库路径（不读写配置）、仓库初始化（`git init` + 初始提交，仅本机回环、仅对非仓库/无提交目录生效）、在文件管理器打开任务 worktree（仅本机回环、仅绝对路径且存在的目录）、一键重启进程（重读 `data/*.json` 与角色提示词） |
| `/settings` 设置页 | `GET /api/settings`、`PUT /api/settings` | 只读写 `data/*.json`，不下达业务动作 |
| `/help` 指令页 | 无（服务端渲染静态页） | 内容由 `flows/commands.ts` 的 `COMMANDS` 现算（`panel/help.ts`），与飞书 `/help` 同一来源 |

顶栏两个入口：`? 指令` → `/help`、`⚙ 设置` → `/settings`；各页把自己的入口换成「← 观察面」。

**「添加仓库」先过服务商/模型这道闸**：观察面加载时向 `GET /api/project-defaults` 问一次 `providers` / `models` 登记情况，任一为空就把添加卡片渲染成琥珀色的「先设置服务商与模型，再添加仓库」，点击直达 `/settings?tab=providers`（设置页按该参数直接打开「服务商」分组）；直接打开创建弹层也会被同一判定换成引导按钮。后端同样拦：`createProjectConfig` 在 `config.json` 的 `providers` 或 `models[]` 为空时返回 `invalid`，不写 `project.json`。

设置页布局：左列竖排分组（全局 / 服务商 / 记忆 / 编排熔断 / 飞书通信 / 执行层），右列行式条目（标签 · 控件 · 默认值与单位）。项目级设置不进设置页，留在观察面的项目卡片上。

「服务商」分组下是两段表格：

- **服务商**：名称 · 接口地址 · 协议类型 · API Key（一行四栏，名称可改）。
- **模型**：模型 ID · 显示名称 · 供应商 · 上下文窗口（供应商下拉取自上面的服务商）。

`上下文窗口`（配置键 `contextLength`）= prompt + 输出的总容量上限，映射到 SDK 的 `inference.models[].maxContextWindowTokens` **与** `maxPromptTokens`（同值）。留空表示不声明、用服务商默认值。**单轮输出上限不在此设置**，全由服务商决定。

改名服务商时，保存会同步更新 `data/projects/*/project.json` 里 `models.<role>.provider` 的引用，避免启动时 provider 找不到。

写入规则：

1. **增量合并**：只把提交的键合并进原始 JSON，文件里其余字段（含手工加的注释性字段）原样保留。
2. **全有或全无**：任一文件校验失败则整体不写，避免半写状态。
3. **密钥打码**：`GET /api/settings` 返回首尾各 4 位的打码值；提交值等于打码串时视为未修改，不覆盖真实密钥。
4. **原子写**：`<file>.<rand>.tmp` + `rename`，不留残文件。
5. **`null` 删除键**：设置页的「恢复默认」与清空输入框都发 `null`，即从文件里删掉该键、回到代码默认。
6. **不热重载**：配置只在进程启动时读一次，保存后页面提示「需重启进程生效」。

默认值单一来源是 `config/defaults.ts`：`memory/types.ts`、`flows/circuit.ts`、`agents/worker.ts`、`lark/*` 等处的 `export const` 都从它派生，`tests/config/modules.test.ts` 断言两者一致。

## 5. 核心端口

```ts
/** 角色选型：harness + provider + model；provider 指向 data/config.json 的 providers 目录 */
type ModelRef = { harness: 'copilot' | 'dsh'; provider: string; model: string; contextLength?: number }

interface AgentRuntimePort {
  run(req: {
    role: 'router' | 'planner' | 'worker' | 'memory'
    /** 会话键：任务 id 或项目 id；同一键复用同一 sessionId */
    sessionKey: string
    cwd: string
    instruction: string
    model: ModelRef
  }): Promise<AgentRunResult>
}

interface GitPort {
  createWorktree(project: ProjectConfig, taskId: string): Promise<void>
  /** 试合并：干净与冲突**都** `merge --abort`，不留暂存区（否则 `commitMerge` 非原子） */
  probeMerge(project: ProjectConfig, taskId: string): Promise<MergeProbe>
  /** 原子 `merge --no-ff -m`：并发下也可能撞冲突，返回冲突而非抛错 */
  commitMerge(project: ProjectConfig, taskId: string): Promise<MergeCommitResult>
  abortMerge(project: ProjectConfig): Promise<void>
  removeWorktree(project: ProjectConfig, taskId: string): Promise<void>
}

type MergeProbe = { status: 'clean' } | { status: 'conflict'; files: string[] }
type MergeCommitResult = { status: 'merged' } | { status: 'conflict'; files: string[] }

interface MemoryStorePort {
  activeTasks(projectId: string): Promise<TaskSummary[]>
  workflow(projectId: string): Promise<AgentSpec[]>
}

interface TranscriptPort {
  append(projectId: string, taskId: string, entry: Entry): Promise<void>
  read(projectId: string, taskId: string, query?: string): Promise<TranscriptHit[]>
}
```

端口在 `index.ts` 装配、注入 `flows/`。测试时全换 fake。

### 5.1 通信层端口（已实现，`src/domain/ports.ts`）

```ts
interface ChannelStatusHubPort {
  getStatus(projectId: string): ProjectChannelStatus | undefined
  getAllStatuses(): ProjectChannelStatus[]
  onStatusChange(listener: (event: ChannelStatusEvent) => void): () => void
  updateStatus(projectId: string, patch: Partial<ProjectChannelStatus>): void
}

interface LarkPort extends ChannelStatusHubPort, PermissionInspectorPort {
  start(handler: (message: InboundMessage) => Promise<void>): Promise<void>
  stop(): Promise<void>
  /** Web 面板轮询：状态 + 派生健康度 ok / degraded / down */
  getChannelStates(): ChannelStateSnapshot[]
  /** Web 面板实时推送：SSE / WebSocket 数据源 */
  onChannelStateChange(listener: (event: ChannelStatusEvent) => void): () => void
  /** 手动重连：面板「重连」按钮 / 运维脚本 */
  reconnectProject(projectId: string): Promise<void>
  openTaskTopic(input: OpenTaskTopicInput): Promise<OpenTaskTopicResult>
  relayUserMessageToTask(input: RelayUserMessageToTaskInput): Promise<void>
  sendToTask(input: SendToTaskInput): Promise<void>
  send(message: OutboundMessage): Promise<void>
  sendWorkerReport(input: WorkerReportInput): Promise<void>
  askUser(input: AskUserInput): Promise<void>
  sendMergeCard(input: MergeCardInput): Promise<void>
  promoteAttachmentsToTask(...): Promise<void>
  // 另有 outbox / 权限 / 绑定查询方法，见源码
}
```

`SessionDispatchPort`（`isBusy` / `dispatch`）是 lark 层与执行层之间唯一的接触面：lark 不 import dsh。`isBusy` 只负责给入站消息打 `deliveryMode`（执行层忙 → `steer`，否则 `normal`），投递本身由 `start(handler)` 注册的业务入口完成，**一条入站消息只投递一次**；`dispatch` 只在没有注册业务入口时兜底，避免消息丢失。

## 6. 配置

`data/` 下全部 gitignore。分三层：

| 文件 | 作用 | 谁改 |
| --- | --- | --- |
| `config.json` | 端口 / 默认项目 / 服务商 / 模型登记 | 面板设置页、手改 |
| `memory.json` · `orchestration.json` · `lark.json` · `harness.json` | 各模块运行参数 | 面板设置页、手改 |
| `projects/<id>/project.json` | 项目选型与凭据 | 手工 |

以上文件都可缺失：四个模块文件缺失时用 `src/config/defaults.ts` 的默认值，不报错。`config.json` 缺失、`defaultProjectId` 为空、或它指向的 `project.json` 不存在时，入口先建好 `data/` 与最小 `config.json`，再进 **bootstrap 模式**（只起面板、自动打印/打开面板），用户在面板里按「服务商 → 模型 → 新建项目」顺序配完（**首个项目会自动成为默认项目**，不需要再去设置页选；只在要换默认时才去改）后，点面板右上「↻ 重启」即可；期间不会因为没有配置文件而退出。本文档里的 key 全是占位符，真实密钥不进文档。

```jsonc
// data/config.json —— 全局：端口 / 打开面板策略 / 默认项目 / 服务商 / 模型登记
{
  "web": { "port": 4321, "openBrowser": "bootstrap" },
  "defaultProjectId": "<无 @ 时接管消息的项目>",
  "providers": {
    "teamorouter": {
      "baseUrl": "https://api.teamorouter.com/v1",
      "type": "openai",
      "apiKey": "<REDACTED>"
    }
  },
  "models": [
    { "id": "deepseek-flash", "displayName": "DeepSeek Flash", "provider": "teamorouter", "contextLength": 384000 },
    { "id": "deepseek-pro", "displayName": "DeepSeek Pro", "provider": "teamorouter" }
  ]
}
```

- `providers` 只存连接信息（`baseUrl` / `type` / `apiKey`），**不再带模型清单**。
- `web.openBrowser` 控制启动时是否自动打开面板：`bootstrap`（缺省，仅首次初始化打开）/ `always`（每次）/ `never`（只打印 URL）。两个模式下都会在终端打印面板 URL。
  - `models` 是顶层登记表：面板展示、`contextLength` 下发、以及「项目引用的模型是否已登记」告警（`listUnregisteredModels`）。
  - **`contextLength` 真实生效**，由 `buildInference` 汇出，再由 `harness/copilot/options.ts` 映射到 SDK 的 `inference.models[].maxContextWindowTokens` **与** `maxPromptTokens`（**同值**）。两级来源，角色级覆盖模型级：
    1. `config.json` 顶层 `models[].contextLength` —— 模型级默认；
    2. `project.json models.<role>.contextLength` —— 角色级覆盖。
    两级都没写时不声明这两个字段，**用服务商 / SDK 自己的默认值**。
  - **为什么必须同值写两个字段**：Copilot CLI 的上下文压缩阈值取 `max_prompt_tokens ?? max_context_window_tokens`，`max_prompt_tokens` 的默认值是 128K。只写 `maxContextWindowTokens` 的话，用户填的百万级毫无作用，压缩仍在 128K 触发。
  - **单轮输出上限不可设置**，`inference.models[].maxOutputTokens` 恒不写，全交服务商决定。
  - 旧键 `maxTokens` 静默忽略，不做迁移。
- 旧格式 `providers.<name>.models`（字符串数组）仍可读：面板打开时派生为模型行，保存后写成新的顶层 `models`。

> **实现状态（勿误读）：** `providers` 目前**未做启动期校验**（`config/global.ts` 只强校验 `defaultProjectId` 与 `web.port`）。`providers.<name>.models` 里的 `contextTokens` 映射（`BYOK-03`）未实现；上下文窗口已改为由顶层 `models[].contextLength` 声明（见上），`providers.<name>.models` 里的同名字段不读。

```jsonc
// data/projects/<id>/project.json —— 项目选型
{
  "id": "<projectId>",
  "name": "<项目名>",
  "repoPath": "<被接管仓库的绝对路径，必须是 git 仓库根目录>",
  "appId": "<飞书 app id>",
  "appSecret": "<飞书 app secret>",
  "baseBranch": "main",
  "larkChatId": "<oc_…>",
  "models": {
    "router":  { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "low" },
    "planner": { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "medium" },
    "worker":  { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-pro",   "reasoning": "medium" },
    "memory":  { "harness": "copilot", "provider": "teamorouter", "model": "deepseek-flash", "reasoning": "minimal" }
  },
  "capabilities": {
    "copilot": {
      "router":  { "tools": { "allow": ["read_file", "grep_search"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } },
      "planner": { "tools": { "allow": ["read_file", "grep_search"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } },
      "worker":  { "tools": { "allow": ["*"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } },
      "memory":  { "tools": { "allow": ["read_file", "write"] }, "mcp": { "allow": [] }, "plugins": { "allow": [] } }
    }
  }
}
```

- `providers` 全局定义一次，项目按名字引用。`type` 目前只有 `openai`（OpenAI 兼容协议）。
- `larkChatId`：本项目绑定的唯一飞书群。首次由 bot 被拉进群时经 `botAdded` 事件写入（`saveProjectLarkChatId`）；已有值时其他群一律拒绝。缺省时表示尚未绑定。
- `models.<role>.harness` 决定走哪个执行层；换 harness 不改项目结构。
- `reasoning`：Copilot CLI 支持 7 档（`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，实际可用档位取决于模型）。本项目走 BYOK，映射到 SDK 的 `inference.reasoningEffort`（**不是** CLI 的 `--reasoning-effort`）；`project.json` 与面板白名单当前开放 `none` / `minimal` / `low` / `medium` / `high`，`none` = 不思考。不写该字段 = 不发送，交给 provider 默认（**不等于**不思考）。
- `capabilities`：per harness × per role 的**全 allow-list**（未列出 = 禁用，`["*"]` 才全放，角色缺省 fail closed）。各 harness 能否兑现、不支持时如何降级，见 [harness-capabilities.md](harness-capabilities.md)。
- `memory` 角色**有工具**，与其它三个角色一致；差别只是它必须产出 op。

> **实现状态（勿误读）：** 当前 `src/config/project.ts` 只强校验 `id` / `name` / `repoPath` / `appId` / `appSecret` / `baseBranch` 与四个角色存在；**仓库可用性（非 git / 非仓库根 / `baseBranch` 不可解析）不在 `config/project.ts` 里判**，而在面板建 / 改项目时经 `checkRepoReady` 硬校验并返回 `repo_invalid`，见 §4.6；`models.<role>` 实际只用 `provider` / `model` / `reasoning` / `contextLength` / `tools`（`RoleConfig`）。**`harness` 字段与上文的 `capabilities` 块都未实现**；`reasoning` 与 `tools` 已落地。`reasoning` 经 `config/resolve.ts` → `ModelSpec.reasoningEffort` → `harness/copilot/options.ts` 写进会话选项，同时在模型级声明 `capabilities.supports.reasoningEffort = true`（BYOK 模型不声明的话 SDK 会丢掉这个值）。链路已实测（`none` / `minimal` / `high` 均被 provider 接受，且**不**是单轮耗时主因，冷启动才是 —— 见 [test/harness-byok.md](test/harness-byok.md)）。`tools` 现为字符串数组，实际 `data/projects/html-tools/project.json` 中四个角色均为 `[]`。执行层选型目前由 `harness/router` 的默认逻辑决定，不在配置里。

另有一个已落地的可选块：

```jsonc
"orchestration": { "detail": "full" }   // full | compact
```

- **门禁命令不来自配置。** 由工人在 worktree 里写 `gates.json`，代码机械校验后直接执行（详见 [orchestration.md](orchestration.md) §8.0）。曾短暂存在 `gates.presets`（用户配命令清单），**已删除**：用户也不一定知道本仓库有哪些可用命令，且它同时诱导工人与 planner 去迎合清单。
- `orchestration.detail` 写 `notable` 会报错并说明原因（该模式已否决，见 orchestration.md §5.1）。

## 7. 执行层：Copilot CLI（v0 主力）

四个角色（工人、项目包工头、任务包工头、记忆归纳）**全部**由 Copilot CLI 承担。本项目不自研 agent 循环，也不实现任何工具。

### 7.1 已核实事实

- **无订阅、免登录。** BYOK 环境变量模式，`copilot help providers-env` 原文：「GitHub authentication isn't required」。实测 2026-11-23：`copilot -p "reply with exactly: OK"` → `OK`，`EXIT=0`，26s，43.8k token（[test/harness-byok.md](test/harness-byok.md)）。
- **env 模式一次运行只认一个 provider**，且会忽略 `providers.json`（官方帮助原文）。⇒ **换 provider = 换子进程**。
- **不认得的模型 ID 会退化。** `deepseek-flash` 不在内置模型目录 ⇒ 未显式给上限时上下文与工具支持按「safe defaults」处理（`BYOK-03` 未验证）。
- **prompt 走 stdin**，不占命令行长度。
- **跨轮复用 `--session-id`**（同一参数也能 resume 已有会话）。
- **`--agent` 不用于角色轮转。** 它同时改 system prompt 与工具面，两项都会打掉 KV 缓存（见 `AGENTS.md`「执行层约束」）。
- **包工头必须跳过自定义指令文件。** 否则子进程会读被接管仓库的 `AGENTS.md` / skills，把项目规矩灌进包工头，破坏判断独立性。工人相反：它就该读目标仓库的指令文件（施工条件一致）。
- **能力面的大小直接决定固定前缀开销。** 实测同一句 prompt：用户真实 home（7 个 MCP server + 插件）43.8k token / 26s；隔离空 home **13.9k token / 10s**，两者都返回 `OK`。
- **插件不能 per-run 禁用。** `copilot plugin disable <name>` 写入 `settings.json` 的 `enabledPlugins`，"applies to future sessions"；`--plugin-dir` 只加不减。⇒ **插件只能靠 `COPILOT_HOME` 隔离**（MCP 与 skills 不需要，见 §7.3）。
- **tools 可以 per-run 收窄**：`--available-tools`（可见集）+ `--allow-tool` / `--deny-tool`（能否执行）。非交互模式无法弹确认，缺 allow 规则时工具请求一律被拒。

### 7.2 provider 目录与进程绑定

`data/config.json` 的 `providers` 是**唯一目录**，只写语义（endpoint / key / 模型能力），不含任何 harness 私有字段。

**v0 实际落地方式：SDK 的 `inference` 选项**（`src/harness/copilot/options.ts` 的 `buildSessionOptions`），即 `providers` / `models` / `defaultProvider` 直接作为会话参数传入，并固定 `github: { capi: { enabled: false } }`。这是 per-session 配置，不需要换子进程。

下表是**早期设想的 CLI 环境变量路径，v0 不采用**，保留供 DSH 或 CLI 模式参考：

| 目录字段 | 环境变量（未采用） |
| --- | --- |
| `providers.<id>.baseUrl` | `COPILOT_PROVIDER_BASE_URL` |
| `providers.<id>.type` | `COPILOT_PROVIDER_TYPE`（目前只有 `openai`） |
| `providers.<id>.apiKey` | `COPILOT_PROVIDER_API_KEY` |
| `models.<model>.contextLength` | `COPILOT_PROVIDER_MAX_PROMPT_TOKENS`（同一值也须写 `..._MAX_CONTEXT_WINDOW_TOKENS`，见 §4.1） |
| （无）单轮输出上限 | 不映射：v0 起即不下发 `maxOutputTokens`，全交服务商 |
| `models.<role>.model` | `COPILOT_MODEL` |
| （可选）`models.<model>.wireApi` | `COPILOT_PROVIDER_WIRE_API`（`completions` / `responses`） |

`contextLength` → `MAX_PROMPT_TOKENS` 的换算（是否扣掉输出额度）随该路径一并不采用；`tests/live/sdk-probe.ts` 里已用 SDK `inference` 跑通 BYOK 免登录。

### 7.3 能力面：单一全局 home + per-role 工具白名单

**已定（2026-11-25 实测，探针 `tests/live/home-probe.ts`）：不做 `COPILOT_HOME` 隔离。**

| 角色 | 模式 | 工具面 |
| --- | --- | --- |
| 项目包工头 / 任务包工头 / 记忆归纳 | `mode: "empty"` + `enableConfigDiscovery: true` | `addBuiltIn(只读内建：view/glob/grep/web_fetch/ask_user/task_complete/skill) + addMcp('*')` —— **内建只读，MCP 全开** |
| 工人 | `mode: "coding-agent"` | **不传 `tools` 字段**（实测等价全开，含全部 MCP） |

要点：`availableTools` 是**同一个列表**，`addBuiltIn` 与 `addMcp` 各自独立生效。所以「内建按需 + MCP 全开」是合法且唯一的表达方式。MCP 全开的理由是验收需要用网页 / blender / unity 等真实环境；收窄它会让验收能力缺失。

**包工头白名单草案（G9 已验证）：** `addBuiltIn(['view','glob','grep','web_fetch','ask_user','task_complete','skill']).addMcp('*')` —— 只读内建 + MCP 全开。要禁掉的是 `create` / `edit`（写文件）、`powershell` 系列（任意执行）、`task` / `*_agent`（子代理编排，可能绕过白名单）。VS Code 的 `search` / `read` / `web` / `vscode/*` 是编辑器侧名字，本体系没有，映射表见 [harness-capabilities.md](harness-capabilities.md) §4.1。

实测依据（同机、BYOK）：

- **MCP 配置总是从 home 读**，`mode:"empty"` 并不阻断（`mcp.listConfigured()` 返回全部 7 个 server）。
- **MCP 工具是否进上下文只由 `availableTools` 决定**：`addMcp('*')` → 25,459 token，不给 → 0 token。
- **内建与 MCP 可分开控制**（G8/G9）：`addBuiltIn(4~7 个) + addMcp('*')` → 内建固定开销约 1.5k sys + MCP 25,459 ≈ **27k** 前缀。
- **`coding-agent` 不传 `tools` 即全开**（G7：不传 `tools` 与 `addMcp('*')` 均 25,459 token）⇒ 工人不需要写 `addMcp('*')`。
- **hooks 需要 `enableConfigDiscovery: true`** 才加载；`sessionStart` / `userPromptTransformed` / `agentStop` 三类均已验证真实触发。
- **`~/.copilot/skills` 不会被任何模式自动发现**（`coding-agent` 下只出现 3 个 `builtin`）；要个人 skills 必须显式 `skills.directories` + `skills.enabled: true`。
- **MCP 工具名不支持通配前缀**：`addMcp('github-*')` 抛 `Invalid mcp tool name`，合法值只有 `*` 或精确 wire name。

| 配置项 | 落地 |
| --- | --- |
| `tools.allow` | `tools.availableTools`（`ToolSet`），per-session |
| `mcp.allow` | **不是 MCP 连接开关，是工具可见开关**：MCP 配置从 home 读，只有 `availableTools` 放行时才进上下文 |
| `plugins.allow` | 仍需 `COPILOT_HOME` 隔离 —— 这是唯一 per-run 做不到的项 |

`src/harness/copilot/home.ts` 的工具函数（`resolveHomePath` / `ensureHome` / `writeSettings` 等）保留，但 v0 **不接线**；`data/harness-homes/` 不再是设计目标。

说明：工人要「施工条件与源项目完全一致」，所以整份放开；包工头收窄的是**内建工具**（写文件、shell 这类会越权的东西），MCP 则一律全开以保留验收能力。代价是包工头前缀约 27k（G8 实测），工具总数破百，**是否落在 KV cache 友好区未确认**（`AGENTS.md` 记的门线：96 工具 / 32.7k → 95%+；167 工具 / 48.6k → 0）。

**各角色的 cwd（已定）：**

| 角色 | cwd |
| --- | --- |
| 项目包工头 | `data/projects` |
| 任务包工头 | `data/projects/<projectId>/<taskId>` |
| 工人 | `.worktrees/<projectId>/<taskId>` |

理由：任务包工头在项目目录之内、工人在 worktree 目录之内，路径本身就是坐标；工人的 worktree 里就是被接管仓库的工作副本，因此施工条件与源项目一致。

**worktree 不放在任务目录下（2026-11-27 定）**：放在 `.worktrees/<projectId>/<taskId>`，与 `data/` 平级。两个理由：① 任务目录只存 `raw_turn.db` / `progress.json` / 附件这类运行产物，不放第三份源码副本；② 任务包工头的 cwd 是 `data/projects/<projectId>/<taskId>`，其 `glob` / `grep` 默认搜索根就在该目录，worktree 移走后它**默认搜索不到源码**，审计输入面自然收窄（[architecture.md](architecture.md) §2.2 要求它只读章程与工人产出）。

> **未确认（开写实现前必须先测）：** 包工头 cwd 为 `data/projects`，它位于 `SuperAgent2.0` 仓库内，该仓库根目录有 `AGENTS.md`。`enableConfigDiscovery: true` 是否会向上发现并注入这份文件 **未验证**（G2 探针的 cwd 是临时目录，没覆盖这个情形）。若会，包工头必须额外显式 `instructions: { skipCustomInstructions: true }`，否则包工头的判断会被本项目的开发规矩污染。

详见 [harness-capabilities.md](harness-capabilities.md) §3.5/§4。

### 7.4 为何 v0 不做 DSH

DSH 的能力面封闭、声明式、可 patch，比 Copilot 更适合做「纯净包工头」；但 v0 不做，理由是**使用习惯**：用户日常在 Copilot CLI 上工作，DSH 的交互与操作路径差异太大，现阶段切过去会拖慢真实任务验证。

DSH 的已核实事实保留在此，供 v3 接入时使用：

- SDK 面（`@deepseek-ai/dsh-sdk-client@0.0.1-rc.1` + `dsh-sdk-protocol@0.0.1-rc.1` 的 `.d.ts`）：启动 `launch{command,args,cwd,env}`；握手 `initialize{cwd,provider,model,maxTokens}`；每轮 `session/prompt{sessionId,contentBlocks}`；回程 `session.event` / `session.status` / `subagent.*`。
- **能力面不在协议里**，由 runtime 自己的 `cordis.yml`（profile）决定。插件 = bundle；「注入插件」= 换 profile 或加 patch。
- **一个 runtime = 一个 provider + 一个 model + 一个 cwd**，握手定死。
- **无 `resumeSession`、无审批通道、无逐轮取消。**
- profile 物理形态（本机实测 `~/.dsh/profiles/desktop/`）：`package.json`（`dsh.profile.bundles`）+ `cordis.yml`（入口，`[]`）+ `cordis.patch.yml`（patch 层）。
- `sdk` profile 的真实组成、patch 禁用插件的字段名：**未确认**。


## 8. 任务与合并生命周期

```mermaid
stateDiagram-v2
    [*] --> active: router 判新任务 + worktree add
    active --> active: worker 产出 → planner 派下一棒
    active --> reviewing: planner 判定完成 + 试合并
    reviewing --> merged: 用户批准 + commitMerge 干净
    reviewing --> active: 用户批准但 commitMerge 撞冲突 / 用户打回
    reviewing --> rejected: 用户驳回
    merged --> [*]: 删 worktree
    rejected --> [*]: 删 worktree
```

合并细则（2026-12-01 改为原子合并，见 [orchestration.md](orchestration.md) §7.1.1）：

1. `planner` 认为任务完成 → 决策 `proposeMerge`。
2. bot 在项目仓库对 `baseBranch` 执行 `probeMerge`（`git merge --no-ff --no-commit task/<taskId>`），**无论干净还是冲突都立刻 `git merge --abort`** —— 预演不留暂存区。
3. 结果：
   - **干净**：向话题发审批卡片（批准 / 驳回 / 打回），仓库里没有任何挂起的合并。
   - **冲突**：发同一张卡片，带 `conflictFiles`（以及工人自述的 `conflictNotes`）。
4. 用户选择：
   - **批准**：`commitMerge` 原子执行 `git merge --no-ff -m` → 干净则删 `worktree/`、保留 `raw_turn.db`、任务结单；**并发撞冲突则返回 `conflict`**，转冲突回路（提示一句 + 退回 `active`，工人自行解冲突 → 重跑门禁 → 重新提交 → 重发卡片）。
   - **驳回**：删 `worktree/` → 保留 `raw_turn.db` → 任务标记废弃。
   - **打回**：保留 worktree → 任务回到 `active`，由 `planner` 重新派活。

预演只是预演，冲突不会留在仓库里；真正的合并是单条原子命令，因此不存在「挂起态被别的任务破坏」的窗口。

**幂等不能靠退出码（2026-12-01 补）**：`git merge` 对「Already up to date」也返回 0，若用退出码判断成功，重复批准会把「什么都没发生」当成一次成功合并，再叠一次重复的结单播报。因此：

- `probeMerge` 返回三态 `clean | conflict | up-to-date`——用 `MERGE_HEAD` 是否存在区分「真合并」与「已经合过了」，**`up-to-date` 是一等结果**而不是 `clean` 的近似。
- `commitMerge` 比较合并前后的 `HEAD`：HEAD 未变即为 `up-to-date`，**不写 `merge-commit` 账、也不再发成功卡片**。
- `worktree-remove` 容忍 `ENOENT`（重复删除/目录已不在），并且无论删没删都跑一次 `git worktree prune`，清掉 `.git/worktrees` 里的残留登记。

## 9. 交付顺序

| 阶段 | 目标                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------ |
| v0   | 打通「@bot → `router` → `planner` → `worker`（Copilot CLI）→ 代发」；worktree 建立；合并预演与卡片 |
| v1   | 记忆闭环：`memory-agent` → op → render → 落盘；读通道下钻                                               |
| v2   | `panel/` 只读记忆与会话，写操作走同一 op 通道                                                              |
| v3   | 接入 DSH 作为第二条执行层（可选，取决于届时使用习惯）                                                     |

v0 不含 `memory/` 与 `memory-agent`，L1 先用两份手写 md。

> **已完成的子集：** ① 通信层「@bot → 归一化 → 路由 → 话题绑定 → 代发 / 附件」已实现并真实联调，含 `botAdded` 单群绑定（[test/feishu-IO.md](test/feishu-IO.md)）；② 执行层 `src/harness/copilot/`（含失败分类与 Rewind 封装）与 `src/agents/{capability,role-block}.ts` 已实现并通过 11 个单测文件；③ 记忆层 `src/memory/` 与原版会话 `src/session/transcript.ts` 已实现并通过 13 文件 / 108 用例测试（[test/memory.md](test/memory.md)）；④ `planner.md` / `memory.md` 提示词已落盘并通过 36/36 真实 LLM 评测（[test/audit-handoff.md](test/audit-handoff.md)）；⑤ 智能体业务壳（`router` / `planner` / `worker` / `memory-agent`）、`flows/` 编排、`git/` worktree 与合并预演、`harness/router.ts` 均已落地并通过离线测试（`npx vitest run --exclude "tests/live/**"` → 91 文件 / 830 用例），真实飞书 + 真实模型端到端仍为「未验证」。

## 10. 待决定

1. **`providers.json` 模式是否同样免登录** —— 若免登录，一个 Copilot 进程可服务多角色，实例池 key 可不含 provider；若必须登录，则一律走 env 模式、池 key 含 provider（[test/harness-byok.md](test/harness-byok.md) `BYOK-02`）。
2. **`contextTokens` 与 `MAX_PROMPT_TOKENS` 的换算** —— 是否需扣掉输出额度（`BYOK-03`）。
3. ~~`data/harness-homes/` 是否 gitignore、角色 home 是否跨项目共享~~ —— **已定：不需要 home 隔离**（单一全局 home + per-role `availableTools`，见 §7.3）。
4. **打回后是否自动 rebase** —— 推荐 `planner` 打回时先让 `worker` 把 `task/<taskId>` rebase 到最新 `baseBranch`，再返工。
5. **`raw_turn.db` 粒度** —— 已确认原始对话落 `raw_turns` 表、交接与审计决策落 `handoff_logs` 表（见 [memory.md](memory.md) §6.2）；worker 内部每轮工具调用是否入库 **未确认**（推荐不入库，只记对话原文 + 交接决策）。

## 11. 明确不做

沿用 [collaboration.md](collaboration.md) 的禁止项：不加守护、自愈、单实例锁、限流、重试队列。单人单机，出问题人工可见。

**唯一例外（用户 2026-11-23 明确要求）：飞书长连接可用性。** 已实现 SDK keepalive + 指数退避重连 + `reconnecting` 超时看门狗 + 手动重连入口，并暴露 Web 面板状态接口。理由：飞书 WS 会静默失效且不报错，不重连等于 Bot 静默丢失消息（已真实发生：`html-tools` 无响应），这不是“防护性代码”，而是通信层的基本正确性。限流、并发上限、任务级重试队列仍然不做。
