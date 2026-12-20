/**
 * 端口定义（docs/framework.md §5）。
 *
 * 边界：只写契约，不写实现。lark/ 实现通信层端口，测试时全换 fake。
 */

import type {
  AttachmentBundleManifest,
  InboundMessage,
  OutboundFileContent,
  OutboundFormat,
  OutboundImageContent,
  OutboundMessage,
  WorkerReport,
} from './message.js'
import type {
  ChannelStateSnapshot,
  ChannelStatusEvent,
  ChannelStatusPatch,
  PermissionCheckResult,
  ProjectChannelStatus,
} from './channel-status.js'

/**
 * 合并卡片的出口（docs/framework.md §8）。
 *
 * `commit-baseline` / `discard-baseline` 只在「基线工作区有未提交改动、git 拒绝合并」
 * 那张卡片上出现：先处理掉基线的脏改动，再合并。
 */
export type MergeAction =
  | 'approve'
  | 'delete'
  /** 旧名，等价于 `delete`（保留兼容） */
  | 'reject'
  | 'rework'
  | 'commit-baseline'
  | 'discard-baseline'

/** 合并卡片上的一个按钮；`label` 由业务层给，通信层只管排版 */
export interface MergeCardButton {
  /**
   * 回调 `value.action` 的值。
   *
   * 合并审批用 `MergeAction`，权限重试卡用 `retry-permission` —— 卡片层只负责
   * 原样回传这个令牌，不认识它的语义（语义由 `src/index.ts` 分发）。
   */
  action: string
  label: string
  type: 'primary' | 'default' | 'danger'
}

/** 回投目标：有 messageId 就回复它，没有就新发一条 */
export interface ReplyTarget {
  chatId: string
  messageId?: string
  /** 有话题时回复留在话题内 */
  threadId?: string
}

export interface WorkerReportInput {
  projectId: string
  /** 指定任务 ID 时自动路由到对应任务话题内发送 */
  taskId?: string
  target?: ReplyTarget
  report: WorkerReport
}

export interface AskUserInput {
  projectId: string
  /** 指定任务 ID 时自动路由到对应任务话题内发送 */
  taskId?: string
  target?: ReplyTarget
  /** 被 @ 的用户 open_id（ou_…） */
  userId: string
  userName?: string
  text: string
  /**
   * 正文格式，缺省 `text`。
   *
   * `markdown` 走飞书富文本（`post` + `md` 元素），保留粗体 / 列表 / 代码块；
   * `text` 会把 Markdown 原样显示成符号。
   */
  format?: 'text' | 'markdown'
  /** 出站来源键（见 `OutboundMessage.sourceId`） */
  sourceId?: string
}

export interface MergeCardInput {
  projectId: string
  target?: ReplyTarget
  /**
   * 任务 id。合并审批卡必填；**权限卡没有任务**（还没建单），此时缺省，
   * 投递目标完全由 `target` 决定。
   */
  taskId?: string
  /** 卡片标题（header 与消息摘要共用；正文不再重复一遍标题）。缺省 = 不出标题栏 */
  title?: string
  /**
   * 正文 markdown，由 `flows/render-card.ts` 的渲染函数渲染好传入。
   *
   * 冲突文件清单、工人冲突处理说明、本轮修改、验证证据、摘要都在里面 ——
   * 排版属于业务层，通信层只负责套 header 与按钮。
   *
   * 与 `elements` 二选一：给了 `elements` 就以它为准（需要折叠等元素级控制时用）。
   */
  body?: string
  /**
   * 正文元素数组，由 `renderBodyElements` 切好传入。给了就不再用 `body`。
   *
   * 通信层不认识「本轮修改」这类业务概念，哪一节该收起由 `flows/` 决定。
   */
  elements?: readonly Record<string, unknown>[]
  /** header 配色：`warning` = 有冲突 / 有阻塞（橙），缺省蓝 */
  tone?: 'info' | 'warning'
  /**
   * 按钮组。缺省 = 批准 / 打回。
   *
   * 「基线工作区待处理」卡把它换成两个自助选项、权限卡换成单个「重试」——
   * 文案属于业务层，`lark/` 只负责排版。重开与删除不提供卡片按钮，
   * 只认用户手打 `/reset` / `/delete`。
   */
  buttons?: readonly MergeCardButton[]
  /**
   * 按钮回调 `value` 的附加字段（与 `action` / `projectId` / `taskId` 合并）。
   *
   * 权限卡用它带 `token`：回调要能取回被打断的那次建单意图。
   */
  payload?: Record<string, unknown>
  /** 出站来源键（播报卡内嵌服务按钮时带 `service-card:<handoffSeq>`，撤回时据此停进程） */
  sourceId?: string
}

/** 思考过程卡的段落类型：一段推理 或 一组连续工具调用（对应 DSH 的一个 reasoning / tool 行） */
export type ThinkingSegmentKind = 'reasoning' | 'tool'

/**
 * 流式思考卡里的一个折叠段。
 *
 * 通信层把它渲染成外层总折叠面板内的一个子折叠面板；编排层只管往里写文本、
 * 改标题、收起。所有方法都是旁路：失败由通信层吞掉，绝不阻断工人执行。
 */
export interface ThinkingSegmentHandle {
  /** 流式写入本段正文（markdown，飞书按前缀差分做打字机） */
  update(content: string): Promise<void>
  /** 本段结束：更新标题为摘要并收起面板 */
  close(titleMarkdown: string): Promise<void>
  /** 只改标题、不动展开状态（终端段拿到退出码后即时改标题用） */
  retitle(titleMarkdown: string): Promise<void>
  /** 从卡片移除本段（超出体积预算时淘汰最早段落用） */
  remove(): Promise<void>
}

/** 飞书 CardKit 2.0 流式思考卡片句柄（通信层创建，编排层驱动分段与收口） */
export interface ThinkingStreamHandle {
  /**
   * 在外层总折叠面板内追加一个新的折叠段，返回它的句柄。
   *
   * 新段默认展开；旧段的收起由编排层负责（最新块展开、旧块自动收起）。
   * 追加失败返回 `undefined`（旁路，不阻断）。
   */
  appendSegment(kind: ThinkingSegmentKind, titleMarkdown: string): Promise<ThinkingSegmentHandle | undefined>
  /** 只改外层总面板标题、不动展开状态（运行中每 5 s 刷一次耗时与工具次数） */
  retitle(titleMarkdown: string): Promise<void>
  /** 结束流式：折叠外层总面板并把标题改为摘要 → 关闭 `streaming_mode` */
  finish(summaryMarkdown: string): Promise<void>
}

/** 开新任务并在原消息下建话题的输入 */
export interface OpenTaskTopicInput {
  projectId: string
  taskId: string
  chatId: string
  /** 触发新建任务的那条群消息 ID（om_…） */
  triggerMessageId: string
  /** 在新话题内发出的首条回复正文（如「在的」）；`initialCard` 存在时用作卡片发送失败后的降级文案 */
  initialText: string
  /**
   * 带交互按钮的首条卡片（建单开场：「打开工作目录」）。
   *
   * 给空数组 `buttons` 就退化成纯排版卡。发送失败时 `openTaskTopic` 自动降级回 `initialText`。
   */
  initialCard?: MergeCardInput
  title?: string
  /** 若触发消息含暂存附件，建话题后自动原子迁入该任务目录 */
  stagingAttachmentHash?: string
}

export interface OpenTaskTopicResult {
  binding: TopicBinding
  replyMessageId: string
}

/** 将话题外消息并入旧任务并在旧任务话题内复述的输入（不针对该消息建新话题） */
export interface RelayUserMessageToTaskInput {
  projectId: string
  taskId: string
  /** 用户在话题外发送的正文（已剥离 @bot 占位符） */
  text: string
  /** 若话题外消息含暂存附件，一并原子迁入旧任务目录 */
  stagingAttachmentHash?: string
}

/** 按 (projectId, taskId) 直接向对应任务话题发送任意格式消息的输入 */
export interface SendToTaskInput {
  projectId: string
  taskId: string
  format: OutboundFormat
  content: string | object | OutboundFileContent | OutboundImageContent
  updateMessageId?: string
  /** 出站来源键（见 `OutboundMessage.sourceId`） */
  sourceId?: string
}

/**
 * 撤回某任务在时间窗内发出的飞书消息（`/undo` 的回退）。
 *
 * `since` = 本轮开始前的工作区快照时间（ISO）；只撤这条之后发出的消息，
 * 因此不会碰到上一轮的播报卡。`excludeSourceIds` 用来跳过本次指令自己的回执
 * —— 回执也是本轮发出的，但不该被自己撤掉。
 */
export interface RecallTaskMessagesInput {
  projectId: string
  taskId: string
  since: string
  excludeSourceIds?: readonly string[]
}

export interface RecallTaskMessagesResult {
  /** 撤回成功（含「已被撤回」）的条数 */
  recalled: number
  /** 撤回失败的条数；不影响回退结论 */
  failed: number
  failures: Array<{ messageId: string; reason: string }>
  /**
   * 本轮选中的「启动服务」卡片数（不论撤回成功与否）。
   *
   * 大于 0 说明本轮发过服务卡，调用方据此停掉任务端口上的进程 ——
   * 卡片撤了、服务还在跑，用户会觉得「回退没回干净」。
   */
  serviceCards: number
}

/** L1 记忆 active-tasks.md 中的话题与任务绑定记录 */
export interface TopicBinding {
  projectId: string
  taskId: string
  /** 飞书话题 ID（omt_…） */
  topicId: string
  /** 所在群 chat_id（oc_…） */
  chatId?: string
  /** 话题根消息 message_id（om_…），出站回复该话题时作为 replyTo + reply_in_thread: true */
  rootMessageId?: string
  title?: string
}

/** 话题 ↔ 任务绑定持久化端口（读写 L1 memory/active-tasks.md，支持双向查询） */
export interface TopicBindingPort {
  getBinding(topicId: string): Promise<TopicBinding | undefined>
  getBindingByTask(projectId: string, taskId: string): Promise<TopicBinding | undefined>
  listBindings(projectId?: string): Promise<TopicBinding[]>
  saveBinding(binding: TopicBinding): Promise<void>
  removeBinding(topicId: string): Promise<void>
}

/** 执行层会话繁忙检测与投递端口（lark/ 不直接依赖 dsh/） */
export interface SessionDispatchPort {
  /** 检测目标 taskId 当前是否处于繁忙（DSH 正在执行中） */
  isBusy(taskId: string): Promise<boolean>
  /** 投递入站消息；若存在，则在检测到繁忙时自动以 steer 模式投递 */
  dispatch?(message: InboundMessage, options: { mode: 'normal' | 'steer' }): Promise<void>
}

/** 通道状态中心端口（供未来 Web 面板拉取快照与实时订阅） */
export interface ChannelStatusHubPort {
  getStatus(projectId: string): ProjectChannelStatus | undefined
  getAllStatuses(): ProjectChannelStatus[]
  onStatusChange(listener: (event: ChannelStatusEvent) => void): () => void
  /** `patch.lastError = null` 表示显式清除上次错误，见 `ChannelStatusPatch` */
  updateStatus(projectId: string, patch: ChannelStatusPatch): void
}

/** 应用权限检查端口（供启动自检与 Web 面板主动检查复用） */
export interface PermissionInspectorPort {
  /** 强制实时查询飞书 */
  checkPermissions(projectId: string): Promise<PermissionCheckResult>
  /**
   * 带 TTL 的查询：仍在窗口内且上次通过就直接复用，避免每条消息打一次飞书 API。
   *
   * **只缓存通过的结果**：权限刚补完必须立刻生效，失败结果每次重查。
   */
  ensurePermissions(projectId: string, maxAgeMs?: number): Promise<PermissionCheckResult>
  checkAllPermissions(): Promise<PermissionCheckResult[]>
}

/** 通信层对外主端口 */
export interface LarkPort extends ChannelStatusHubPort, PermissionInspectorPort {
  /** 订阅入口消息；连接建立后开始派发 */
  start(handler: (message: InboundMessage) => Promise<void>): Promise<void>
  stop(): Promise<void>
  /** Web 面板轮询用：所有项目 Bot 连接状态 + 健康度（ok / degraded / down） */
  getChannelStates(): ChannelStateSnapshot[]
  /** Web 面板实时推送用：订阅连接状态变化事件（SSE / WebSocket 数据源） */
  onChannelStateChange(listener: (event: ChannelStatusEvent) => void): () => void
  /** 手动触发重连（面板「重连」按钮 / 运维脚本） */
  reconnectProject(projectId: string): Promise<void>
  /** 开新任务并在原消息下建话题，返回真实 thread_id 并持久化至 L1 active-tasks.md */
  openTaskTopic(input: OpenTaskTopicInput): Promise<OpenTaskTopicResult>
  /** 话题外消息并入旧任务：不新建话题，由对应 Bot 在旧任务话题内复述 `[user] <原文>` */
  relayUserMessageToTask(input: RelayUserMessageToTaskInput): Promise<void>
  /** 按 (projectId, taskId) 自动定位对应话题并经 outbox 保序发送 */
  sendToTask(input: SendToTaskInput): Promise<void>
  /**
   * 撤回该任务在 `since` 之后发出的飞书消息（`/stop` 回退本轮产出）。
   *
   * 只撤机器人自己发的消息；超过管理员设置的撤回时限会失败并如实计入 `failed`。
   */
  recallTaskMessages(input: RecallTaskMessagesInput): Promise<RecallTaskMessagesResult>
  /** 统一出站发送接口（经 outbox 持久化保序投递；若带 taskId 自动填充对应话题坐标） */
  send(message: OutboundMessage): Promise<void>
  sendWorkerReport(input: WorkerReportInput): Promise<void>
  askUser(input: AskUserInput): Promise<void>
  sendMergeCard(input: MergeCardInput): Promise<void>
  /**
   * 失败卡片（带「重试 / 放弃」按钮）。
   *
   * `kind` 取 `harness/failures.ts` 的 `FailureKind` 字面值；这里用 `string`
   * 是为了不让领域层 import 执行层，`lark/` 负责转成强类型。
   */
  sendFailureCard(input: {
    projectId: string
    taskId: string
    title: string
    kind: string
    reason: string
    attemptNo: number
    at: number
    role?: string
  }): Promise<void>
  /** 将暂存于 _staging/attachfile/<hash>/ 的新任务附件原子迁入 <taskId>/attachfile/<hash>/ */
  promoteAttachmentsToTask(
    projectId: string,
    taskId: string,
    hash: string,
  ): Promise<AttachmentBundleManifest | undefined>
  /**
   * 删除任务时把任务从 L1 `active-tasks.md` 摘掉（按任务反查话题，找不到就什么都不做）。
   *
   * 结单（合并成功）保留绑定，任务仍可继续对话；只有删除才摘掉。
   */
  removeTaskBinding(projectId: string, taskId: string): Promise<void>
}


