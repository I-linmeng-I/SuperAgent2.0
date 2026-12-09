# SuperAgent/memory.db 真实数据整桶整理演练报告（只读副本，未改原库）

- 模型：`TeamRouter/deepseek-flash`
- 耗时：114.1s · LLM 调用：1 次（含下钻核验 0 次）
- 结果：**34 条 → 5 条**（清出 **29** 条）

## 保留条目

- `collaboration-vs-system-mode`（`fact`）**系统运作模式不等于人机协作流程**：仓库默认那套（三层包工头、任务会话与工人会话分离）是 SuperAgent 产品自身的运转模式，不是人与 AI 的协作流程；人与 AI 怎么配合按 docs/collaboration.md，比系统模式简单得多，该区别已写入 AGENTS.md「最容易搞错的地方」第 4 条。
- `development-focus`（`fact`）**现阶段重心是打磨已完成的可用性**：功能与端到端测试已基本完成、系统已可用；现阶段不追求从零补功能，而是持续优化已有功能好不好用（例如记忆功能的 Web 展示页面仍需完善）。
- `plan-before-code`（`habit`）**改代码前必须先给方案并获确认**：本仓库以后每次改动都必须先给出方案，等用户确认后再开工，不准未确认就直接上手改代码；纯评估类请求也只做分析，不改任何代码。
- `project-position`（`fact`）**仓库既是产品也是被开发对象**：本项目采用自举定位：仓库既是产品本身，也是被持续开发的对象；后续沿现有系统继续开发与打磨，不当作新项目从头搭建。
- `requirement-supplement-normal`（`fact`）**需求在后续消息里补充是常态**：用户的需求常在后续消息里继续补充，这种补充是正常迭代，不等于需求变更或推翻原方案；收到补充时按增补处理，不必把它当成返工信号。

## 清出条目

- `add-model-provider-scope`（`fact`）**添加模型只面向非订阅服务商**：设置页添加模型时，供应商下拉只列非订阅服务商（实际只有 teamrouter）；订阅模型不在其中。若只配了「软件订阅」而没有其他服务商，「添加模型」按钮直接禁用并提示先添加一个非订阅服务商。
- `agent-provider-switch-lock`（`fact`）**每个 agent 可换供应商，有轮次在跑时锁定**：项目编辑页里每个 agent 都能切换 provider；锁判据由「有活跃任务」收窄为「有轮次在跑」（执行层 RuntimeRouter.hasRunning），前端下拉锁定与后端保存校验用同一信号，不会一个放行一个拒绝。只有真有一棒在跑时才拒绝切换并提示等这棒跑完或先发 /stop；停在 waiting_user 或空闲等回话的任务不再拦人，可直接切换保存。
- `builtin-subscription-provider`（`fact`）**内建供应商「软件订阅」为默认选项**：设置页「添加模型」和新建项目默认选中内建供应商「软件订阅」。选择它时不注入 BYOK 凭证：Copilot 保留 CAPI，ZCode 走内置账号 provider。
- `command-verification-nested-panels`（`fact`）**命令验证每条命令嵌套折叠子面板**：「命令验证」里超过一条命令时，每条命令各折成一个独立子折叠面板嵌在总面板下，子面板标题即那条命令（带 ✔/✘ 图标）。失败的那条默认展开、通过的默认收起，打开总面板直接看到报错项。只有 1 条命令时不套子面板，保持原样。
- `commit-message-format`（`fact`）**提交信息用标题与 done 系统拼装**：提交信息由统一模块拼装：首行取任务标题（缺失退回目标前 40 字），正文逐条列出任务级 progress.json 的已完成事项，末尾留任务 ID；合并提交加「合并：」前缀。用户明确要求提交信息不能只有任务 ID、看不出改了什么。
- `deviation-restart-snapshot-restore`（`fact`）**偏离回退按对应棒快照还原文件**：被判偏离时 RESTART 先重开会话，再按该棒 turn_seq 从 flow_effects 取回那一棒开工前的快照还原工作区，取对应棒而不是最近一次；还原失败不拦重开，但会带目录路径提示文件未退、合并前需确认，重开提示里注明该棒改动已撤销。
- `handoff-context-budget`（`fact`）**播报卡显示上下文余量**：播报卡末尾显示执行层上报的上下文用量，格式如「🧠 已用/上限 个令牌（已用 N%，剩 M）」并附宽裕程度提示；已用达到 75% 以上时改为建议结单开新任务；没有上报就整节不显示，不猜测。
- `handoff-diff-snapshot-baseline`（`fact`）**本轮修改以本棒开工快照作 diff 基准**：播报卡的「本轮修改」不会因为拍好每棒工作区快照就自动变成只显示本次回复的改动，必须显式接线：卡片用 diffSinceSnapshot 取 git diff <本棒开工快照树> <当前树> 作为基准。快照落盘与这次基准切换两件事都完成，卡片才只显示本棒增量。
- `handoff-round-changes`（`fact`）**播报卡本轮修改只显示本棒增量**：handoff 播报卡的「本轮修改」只列出本次回复（本棒）产生的增量改动，不把整轮任务此前各轮的改动再重复列一遍；之前的改动用户会回看之前的卡片，整轮累计展示反而看不出这次改了什么。审批用的合并卡与审计门禁证据仍按任务累计口径。
- `model-list-per-harness`（`fact`）**模型清单按当前 harness 现拉并含 auto**：添加模型时，模型下拉按当前 harness 现拉订阅清单并强制包含 auto：Copilot 走 SDK 模型列表，读取失败（未登录或未订阅）时也回退返回 auto、不再报错；ZCode 读取内置账号套餐模型。
- `model-registry-subscription-exclusion`（`fact`）**订阅模型不进模型登记表**：设置页读取模型时跳过「软件订阅」下的订阅模型，不把它们显示在模型登记表；保存接口也会拒绝把模型登记到「软件订阅」供应商并给出原因。订阅模型只能通过订阅本身使用，不单独登记。
- `model-registry-unique-key`（`fact`）**模型登记唯一键改为供应商+模型 ID**：模型登记表唯一键从「模型 ID」改为「供应商 + 模型 ID」：同一模型 id 可在不同供应商各登记一行、显示名可不同（如 deepseek-flash 在 teamrouter 与中转商各一行）；同一供应商下重复仍拒绝。项目弹层模型下拉按当前供应商取候选并显示那一行的显示名；校验按「供应商/模型」组合判定，同名模型挂两个供应商不再误报未登记。
- `model-switch-hot-reload`（`fact`）**换供应商/模型保存即生效，跑一棒时才拒绝**：无轮次在跑时保存供应商/模型即热生效：面板重读该项目配置、替换运行时内存配置并释放旧会话，下一次任务用新供应商/模型；只有在跑一棒时才拒绝切换供应商（409），提示等这棒跑完或先发 /stop。只改模型可保存但不热同步。Harness 切换的锁保持原样，仍是有活跃任务就锁，未随之放宽。面板提示「已保存 · 供应商/模型已生效，其余字段需重启进程」。
- `panel-model-picker-backfill`（`fact`）**面板 agent 模型下拉回填已保存模型**：项目编辑弹层里每个 agent 的「模型」下拉打开时会回填已保存的模型，不再默认选中该供应商登记表里的第一个模型；用户当下新选的模型仍优先。改动前打开下拉显示的是第一个模型，且在弹层里点一次「保存」会把四个角色的模型悄悄重置成第一个，现在保存不会重置。
- `panel-number-input-no-spinner`（`fact`）**面板数字输入框去掉原生上下箭头**：面板所有数字输入框去掉浏览器自带的上下调节小箭头，外观与文本框统一，避免深色界面里露出白底小方块；对面板所有数字输入统一生效（如模型登记表「上下文长度」及各整数项），键盘 ↑/↓ 仍可加减数值。
- `restart-service-scope`（`fact`）**面板重启服务只重载配置不重载代码**：面板右上「重启服务」只重读 data/*.json 与角色提示词，不会重载 .ts 代码；改了代码后必须完整重启一次 SuperAgent 进程才生效，单点重启服务不够。
- `service-card-instruction-text`（`fact`）**启动服务卡改为展示打开后的操作指引**：启动服务卡上不渲染启动命令行，改为展示「打开后这样做」：即用户打开网页后该做什么，由工人在卡片里输出。用户认为启动命令懂的人不需要、不懂的人看了也没用，操作指引才有用。
- `service-card-local-only-note`（`fact`）**服务卡需标注只能本机打开**：启动服务卡除展示地址与「打开后这样做」外，还要标注该服务只能在这台电脑上打开（⚠️ 本机限制），因为这些端口服务只在本地可访问。
- `service-start-card`（`fact`）**端口服务可在播报卡后一键启动**：工人这一棒若产出可访问的端口服务，会在播报卡之后发一张只有「启动服务」按钮的卡片；点击先结束占用该端口的旧进程，再按工人声明命令重启并确认端口可连，可反复点击（这类按钮绕过同一张卡只能点一次的去重，合并审批等卡片不受影响）。工人以 worktree 根的 service.json 声明 label/command/args 及可选 url，端口恒用本任务分配的那个，代码机械校验后才用，读完即清空。只限端口服务，未分配端口或本棒未声明服务的回合不发卡。
- `stop-restores-last-round-output`（`fact`）**/stop 完整回退含撤回本棒消息**：发送 /stop（别名 /undo、/回退）会完整回退：中止本轮、回退工人会话、按该棒开工快照还原工作区、撤回该棒快照后机器人发到任务话题的播报与服务卡等消息，最后提示重发需求。只回退本棒，退多棒要连续发送；飞书只能撤机器人自己发的消息，且受管理员撤回时限限制。
- `thinking-card-segment-labels`（`fact`）**思考过程卡子段用固定短标签**：思考过程卡折叠后的子段标题用固定短标签：推理段为「💭 思考」、工具段为「🔧 N 次工具调用」，对齐真实 Copilot 的 Finished thinking，不再把首行摘要截断着显示；外层总面板标题仍用 🧠，避免与子段标签撞脸。
- `thinking-card-segmented-style`（`fact`）**思考过程卡按分段折叠、dsh 样式渲染**：思考过程卡采用分段折叠：外层一个总折叠面板，内部按 dsh 风格一段推理一段、连续工具调用合并成一段，新段出现时旧段自动收起、只留最新一段展开。卡片最顶上的标题即该总面板的标题（如 🧠 [worker] 已思考（Xs · N 次工具调用）），外加一条彩色标题栏会重复。飞书允许折叠套折叠，本卡用「外层总面板 → 子段面板 → 文本」两层。
- `thinking-card-terminal-exit-code`（`fact`）**终端段成败的退出码来源**：终端段成败取自 Copilot CLI 在命令输出末尾合成的一行「标识=退出码」（标识名随命令变化，如 exit1/EXITCODE），展示前剥掉该行与 <shellId> 行；取不到时退回 shellExecution.exitCode，再退回 success。外层 PowerShell 自身退出码恒为 0，不能用来判成败。
- `thinking-card-terminal-format`（`fact`）**思考过程卡终端段排版与图标**：终端段成功显示「▶ **Terminal** `命令`」，失败显示「❌ **Terminal** `命令`」。飞书没有稳定的终端图标，故用向右三角 ▶。终端命令各自成段，不与 view/grep 等工具合并（标题即命令本身），非终端工具仍合并成一段并逐行列出。
- `thinking-card-terminal-output`（`fact`）**思考过程卡命令行输出只留末尾10行**：思考过程卡里命令行工具的输出只保留末尾 10 行，前面的完全不显示（不是折叠掉），命令与输出都包在代码块里。
- `thinking-card-tool-line-format`（`fact`）**思考过程卡工具调用行排版**：思考过程卡里工具调用行按「- **工具名** `目标`, 有行号时接 lines A to B」排版；读取类工具（copilot 的 view 带 view_range）显示行号区间，没有行号只显示工具名与目标，如「- **grep** `renderBodyElements`」；行号只由 copilot 适配器提取，codex/zcode 适配器只显示工具名与目标。
- `undo-requires-online-channel`（`fact`）**撤销依赖飞书通道故不做断网积压**：撤销要靠机器人往飞书发消息来完成，断网时消息发不出去，因此不实现断网期间的积压撤销，该待办已移除。
- `undo-scope-persistence`（`fact`）**已完成轮次同样可撤回但不抹掉全部痕迹**：已完成的轮次同样可以撤回：回退后工人会话不再记得该轮，工作区按本棒开工快照还原，再问上一轮内容会答不知道。但有三处不随之消失：任务级审计流水与 progress.json 已写条目保留以便追溯；本轮若已批准合并进基线，改动撤不回来；用户自己发的飞书消息本来就撤不了，结果会提示重发。
- `undo-stops-service-process`（`fact`）**撤回本棒时停掉该棒启动的服务**：撤回本棒时，若该棒发过服务启动卡，就按章程里的任务端口调 killPortOwner 停掉已启用的进程，并在播报里给出停掉的 PID；端口无进程、本轮没发卡、章程无端口记录三种情况分开如实说明，不误杀上一轮仍在跑的服务。

## `compact_bucket` 原始 JSON

```json
{
  "merges": [],
  "obsolete": [],
  "off_scope": [
    {
      "drop_key": "add-model-provider-scope",
      "reason": "添加模型的供应商范围属产品功能规格，非真实认知校准，应读代码"
    },
    {
      "drop_key": "agent-provider-switch-lock",
      "reason": "切换锁判据属代码实现改动说明，非跨任务认知误解校准"
    },
    {
      "drop_key": "builtin-subscription-provider",
      "reason": "内建供应商默认项属产品功能规格，future无关任务是噪音"
    },
    {
      "drop_key": "command-verification-nested-panels",
      "reason": "命令验证折叠面板属UI规格，非认知校准"
    },
    {
      "drop_key": "commit-message-format",
      "reason": "提交信息拼装属功能实现说明，非跨任务认知"
    },
    {
      "drop_key": "deviation-restart-snapshot-restore",
      "reason": "偏离回退还原属代码实现说明，非真实认知校准"
    },
    {
      "drop_key": "handoff-context-budget",
      "reason": "播报卡上下文余量属UI规格，非跨任务认知"
    },
    {
      "drop_key": "handoff-diff-snapshot-baseline",
      "reason": "diff基准接线属代码实现说明，应读代码库而非常驻记忆"
    },
    {
      "drop_key": "handoff-round-changes",
      "reason": "播报卡本轮改动展示属UI行为规格，非认知校准"
    },
    {
      "drop_key": "model-list-per-harness",
      "reason": "模型清单读取属产品功能规格，非跨任务认知"
    },
    {
      "drop_key": "model-registry-subscription-exclusion",
      "reason": "订阅模型排除登记属功能规格，非认知校准"
    },
    {
      "drop_key": "model-registry-unique-key",
      "reason": "登记表唯一键属功能规格与实现细节，应读代码"
    },
    {
      "drop_key": "model-switch-hot-reload",
      "reason": "热生效与锁判据属代码实现说明，非认知校准"
    },
    {
      "drop_key": "panel-model-picker-backfill",
      "reason": "模型下拉回填属前端实现修复说明，非跨任务认知"
    },
    {
      "drop_key": "panel-number-input-no-spinner",
      "reason": "数字框去箭头属UI样式规格，非认知校准"
    },
    {
      "drop_key": "restart-service-scope",
      "reason": "重启服务按钮行为属产品功能规格，非真实认知校准"
    },
    {
      "drop_key": "service-card-instruction-text",
      "reason": "启动卡文案属UI规格，非跨任务认知"
    },
    {
      "drop_key": "service-card-local-only-note",
      "reason": "本机限制标注属UI规格，非认知校准"
    },
    {
      "drop_key": "service-start-card",
      "reason": "一键启动卡属产品功能规格，应读代码库"
    },
    {
      "drop_key": "stop-restores-last-round-output",
      "reason": "/stop完整回退属产品功能规格，非认知校准"
    },
    {
      "drop_key": "thinking-card-segment-labels",
      "reason": "思考卡子段标签属UI规格，非跨任务认知"
    },
    {
      "drop_key": "thinking-card-segmented-style",
      "reason": "思考卡分段折叠属UI渲染规格，非认知校准"
    },
    {
      "drop_key": "thinking-card-terminal-exit-code",
      "reason": "退出码来源属代码实现细节，应读代码库"
    },
    {
      "drop_key": "thinking-card-terminal-format",
      "reason": "终端段排版属UI规格，非跨任务认知"
    },
    {
      "drop_key": "thinking-card-terminal-output",
      "reason": "命令输出保留末尾行属UI规格，非认知校准"
    },
    {
      "drop_key": "thinking-card-tool-line-format",
      "reason": "工具调用行排版属UI规格，非跨任务认知"
    },
    {
      "drop_key": "undo-requires-online-channel",
      "reason": "撤销依赖飞书通道属功能实现说明，非认知校准"
    },
    {
      "drop_key": "undo-scope-persistence",
      "reason": "回退范围与留存痕迹属功能行为规格，应读代码"
    },
    {
      "drop_key": "undo-stops-service-process",
      "reason": "回退停服务属功能实现说明，非跨任务认知"
    }
  ],
  "need_context": []
}
```