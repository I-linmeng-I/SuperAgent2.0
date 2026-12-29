/**
 * 用户可见文案与卡片的唯一出口（docs/orchestration.md §5 / §9.3）。
 *
 * 文案由本文件的**纯函数**确定性拼装，`lark/` 只负责投递。
 *
 * **投递语义 = at-least-once**（§11.2 注）：先 `getEffect` 查账 → 发送 → `recordEffect` 记账。
 * 顺序反过来（先记账再发）是 at-most-once：一旦 `send` 抛错，账已记下，重试被当
 * `duplicate` 跳过 —— 消息**永久丢失**，用户看到的是「机器人没反应」。
 * 宁可崩溃后重发一条，不可静默丢一条。
 */

import type { ContextUsage } from '../agents/runtime.js'
import type { TaskDecision } from '../agents/decision.js'
import type { MergeCardInput, ReplyTarget, ThinkingStreamHandle } from '../domain/ports.js'
import type { OutboundFileContent, OutboundFormat, OutboundImageContent } from '../domain/message.js'
import type { AnnounceDetail } from '../domain/gates.js'
import { FAILURE_KIND_LABELS, type FailureKind, type HarnessFailure } from '../harness/failures.js'
import type { FileChangeStat } from '../git/index.js'
import {
  buildServiceElements,
  buildUndoRoundButtonColumn,
  type ServiceCardInput,
} from '../lark/service-card.js'
import { formatThinkingHeader } from '../lark/thinking-card.js'
import type { GateOutcome, GateResultSummary } from './gate.js'
import type { TranscriptPort } from './ports.js'
import { computeEffectKey } from './effect-key.js'
import {
  VERDICT_CN,
  renderBaselineCardBody,
  renderBodyElements,
  renderContextUsageLine,
  renderHandoffCard,
  renderMergeCardBody,
} from './render-card.js'

/** `sendFailure` 的入参。 */
export interface FailureReport {
  projectId: string
  taskId: string
  /** 失败场景描述（面向用户的中文短语，例：`/undo 中止工人`） */
  scene: string
  failure: HarnessFailure
  /**
   * 提供时改用 `@用户` 通道：失败是**要人处理**的事，不 @ 就等于发进群里没人看。
   * 缺省沿用任务话题投递（无 @）。
   */
  mention?: { userId: string; userName?: string }
}

/**
 * 合并审批卡的入参：**业务数据进，正文由本层渲染**。
 *
 * 与 `MergeCardInput`（`domain/ports.ts`）的区别：那个是渲染完的壳（`body` +
 * `tone`），这里放渲染前的原料（改动量、门禁结果、工人原文）。
 */
export interface MergeCardParams {
  projectId: string
  taskId: string
  title: string
  summary?: string
  /** 预演冲突时的文件清单；干净合并时为空 */
  conflictFiles?: readonly string[]
  /** 工人自述的冲突处理说明（`conflict-resolution.md`） */
  conflictNotes?: string
  /** 本轮改动量（读自 git numstat） */
  changedFiles?: readonly FileChangeStat[]
  /** 门禁结果（用来出「文件验证」「命令验证」） */
  gates?: readonly GateOutcome[]
  /**
   * 文件名 → 一句话简介，来自 `changes.json`。
   *
   * 比 `workerText` 可靠：那是从工人正文里正则抽的，格式一偏就静默抽不到。
   */
  fileSummaries?: ReadonlyMap<string, string>
  /** 工人最近一轮原文（兜底：没有 `fileSummaries` 时才用） */
  workerText?: string
  /** 任务 worktree 绝对路径：冲突块里直接摆出来，用户要进目录处理 */
  worktreePath?: string
  /** 合并前必须让用户知道的风险（例：回退失败会留半成品）。逐条加 ⚠️ 渲染 */
  warnings?: readonly string[]
}

/** 只依赖通信层里实际用到的几个方法，便于测试换 fake */
export interface NotifyLarkPort {
  sendToTask(input: {
    projectId: string
    taskId: string
    format: OutboundFormat
    content: string | object | OutboundFileContent | OutboundImageContent
    /** 出站来源键（`/undo` 撤回本轮时排除自己的回执） */
    sourceId?: string
  }): Promise<void>
  askUser(input: {
    projectId: string
    taskId?: string
    target?: ReplyTarget
    userId: string
    userName?: string
    text: string
    /** 缺省 `text`；`markdown` 走飞书富文本（保留粗体 / 列表 / 代码块） */
    format?: 'text' | 'markdown'
    /** 出站来源键（`/undo` 撤回本轮时排除自己的回执） */
    sourceId?: string
  }): Promise<void>
  sendMergeCard(input: MergeCardInput): Promise<void>
  /**
   * 「一键启动本地服务」卡片（只有一个启动按钮）。
   *
   * 卡片构造留在 `lark/`（`buildServiceCard`），`flows/` 只给原料 ——
   * 与合并卡同一条口径：通信层不认识业务概念。
   */
  sendServiceCard(input: {
    projectId: string
    taskId: string
    label: string
    command: string
    args: readonly string[]
    port?: number
    url?: string
    /** 出站来源键（`service-card:<handoffSeq>`）；撤回时识别服务卡并停进程 */
    sourceId?: string
  }): Promise<void>
  /**
   * 失败卡片（带「重试 / 放弃」按钮）。
   *
   * 卡片构造留在 `lark/` 层（`buildFailureCard`），`flows/` 只给原料 ——
   * 与合并卡同一条口径：通信层不认识业务概念。
   */
  sendFailureCard(input: {
    projectId: string
    taskId: string
    title: string
    kind: FailureKind
    reason: string
    attemptNo: number
    at: number
    role?: string
  }): Promise<void>
  /** 可选：打开 CardKit 2.0 流式思考过程卡（缺省则编排层自动退回定时进度播报） */
  openThinkingStream?(input: {
    projectId: string
    taskId: string
    agent?: string
  }): Promise<ThinkingStreamHandle | undefined>
}

/** 工人摘要（`compact` 档一行）的字数上限 */
export const WORKER_SUMMARY_MAX = 60

/**
 * 工人原文在播报里的上限。
 *
 * 用户要靠它判断 `PASS` 对不对，所以远大于 60 字摘要；上限只防单条撑爆消息。
 */
export const WORKER_BLOCK_MAX = 4000

export function clip(text: string, max: number): string {
  const chars = [...text.trim()]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`
}

/**
 * 工人行（与 `src/lark/outbound.ts` 的 `sendWorkerReport` 模板一致，不另造一套）：
 * `[writer] 我完成了：改完 outbox 重排，交给 checker。`
 *
 * `summary` 必须由调用方传入**已带「我完成了：」前缀**的文本；
 * 这里只在缺前缀时补上，并对 60 字做截断。
 */
export function formatWorkerLine(input: {
  agent: string
  nextAgent: string
  summary: string
}): string {
  const body = input.summary.trim().startsWith('我完成了')
    ? input.summary.trim()
    : `我完成了：${input.summary.trim()}`
  return `[${input.agent}] ${clip(body, WORKER_SUMMARY_MAX)}，交给 ${input.nextAgent}。`
}

/**
 * 工人原文块：保留换行与 Markdown，只把角色名放到首行。
 *
 * 与 `formatWorkerLine` 的分工：那个是 `compact` 档的一行摘要，这个是 `full` 档的原文。
 * 用户要靠原文判断审计判得对不对 —— 一句 60 字摘要做不到这件事。
 */
export function formatWorkerBlock(input: {
  agent: string
  text: string
  max?: number
}): string {
  const max = input.max ?? WORKER_BLOCK_MAX
  const chars = [...input.text.trim()]
  const body =
    chars.length <= max
      ? chars.join('')
      : `${chars.slice(0, max).join('')}\n\n[…已截断，完整原文见 raw_turn.db]`
  return `# [${input.agent}]\n\n${body}`
}

export function formatGateSummary(gate?: GateResultSummary): string {
  if (!gate || gate.status === 'none') return '检查项 none'
  if (gate.status === 'pass') return `检查项 ${gate.passedKinds.join('+') || 'none'} 通过`
  return `检查项 ${gate.failedId ?? gate.passedKinds.join('+')} 未通过`
}

/**
 * 审计行（四种 `verdict` 模板见 §5）。
 *
 * `compact` 只留「判定词 + 去向」，**仍然每棒都发**：工人对用户不可见，
 * 交接消息是唯一窗口，按棒合并播报会让这几棒的产出彻底消失（已否决 `notable`）。
 */
export function formatAuditLine(input: {
  decision: TaskDecision
  entryAgent?: string
  gate?: GateResultSummary
  detail?: AnnounceDetail
}): string {
  const d = input.decision
  const cited = d.cited_fact_ids.length > 0 ? d.cited_fact_ids.join(',') : '无'
  const gate = formatGateSummary(input.gate)
  const compact = input.detail === 'compact'
  // 判定词面向用户，两档都中文化（`VERDICT_CN` 与排版卡同一份表）
  const label = VERDICT_CN[d.verdict]

  switch (d.verdict) {
    case 'PASS': {
      const next = d.to_agent ? `交给 ${d.to_agent}` : '提议合并'
      return compact
        ? `[planner] ${label} · ${next}`
        : `[planner] 判定 ${label} · 依据 ${cited} · ${next} · ${gate}`
    }
    case 'REJECT':
      // REJECT 的 reason 是用户唯一的拦截点说明，两档都保留
      return `[planner] 判定 ${label} · 违背 ${cited} · 打回 ${d.to_agent ?? '工人'} · ${d.reason}`
    case 'UNCERTAIN':
      return `[planner] 判定 ${label} · 需你确认：${d.reason}`
    case 'RESTART':
      return `[planner] 判定 ${label} · 偏离：${d.deviation_pattern ?? '未说明'} · 重开回 ${input.entryAgent ?? d.to_agent ?? '入口角色'}`
  }
}

/**
 * 一次 handoff 的合并消息：**一条**，不拆两条（§5）。
 *
 * `full` 档走排版卡（`renderHandoffCard`）：工人正文 → 本轮修改 → 验证 → 任务进度 → 风险 → 判定。
 * 改动量与验证证据由代码生成，工人原文只提供叙述部分。
 *
 * `compact` 档只留「一行去向」，不铺排版：用户自己会切档，长播报连他自己都会跳过。
 *
 * `workerBlock` / `workerText` 提供时用**工人原文**代替 60 字摘要：
 * 用户要靠原文判断审计结论对不对，摘要只用于 `compact` 档。
 */
export function formatHandoffMessage(input: {
  workerLine: string
  decision: TaskDecision
  entryAgent?: string
  gate?: GateResultSummary
  detail?: AnnounceDetail
  /** 工人原文块（`formatWorkerBlock` 的产物）；提供时优先于 `workerLine` */
  workerBlock?: string
  /** 工人原文（未包装，可自带 `[角色]` 前缀）；与 `workerBlock` 二选一 */
  workerText?: string
  /** 文件名 → 一句话简介，来自 `changes.json`；透传给播报卡的「本轮修改」 */
  fileSummaries?: ReadonlyMap<string, string>
  /**
   * 本棒增量改动（相对开工快照）。播报卡「本轮修改」优先用它；
   * 缺省才退回 `gate.changedFiles`（任务累计口径）。
   */
  roundChanges?: readonly FileChangeStat[]
  /** 本棒结束时的上下文占用；缺省不显示 */
  contextUsage?: ContextUsage
  /** 已完成条目，来自任务级 `progress.json`；由代码渲染成 `## 任务进度` 的 `-[x]` */
  done?: readonly string[]
  /** 仍未完成条目，来自本轮 `status.json`；由代码渲染成 `## 任务进度` 的 `-[ ]` */
  todos?: readonly string[]
  /** 风险条目，来自 `status.json`；由代码渲染成 `## 风险` */
  risks?: readonly string[]
}): string {
  const head = input.workerBlock ?? input.workerText ?? input.workerLine
  if (input.detail === 'compact') {
    // 紧凑档也带上上下文余量：它决定用户要不要结单，不能因为选了短播报就看不到。
    const usage =
      input.contextUsage === undefined
        ? undefined
        : renderContextUsageLine(input.contextUsage)
    return [`${head}\n---\n${formatAuditLine(input)}`, usage ?? ''].filter(Boolean).join('\n')
  }
  return renderHandoffCard({
    body: head,
    decision: input.decision,
    ...(input.gate ? { gate: input.gate } : {}),
    ...(input.entryAgent ? { entryAgent: input.entryAgent } : {}),
    ...(input.fileSummaries ? { fileSummaries: input.fileSummaries } : {}),
    ...(input.done ? { done: input.done } : {}),
    ...(input.todos ? { todos: input.todos } : {}),
    ...(input.risks ? { risks: input.risks } : {}),
    ...(input.roundChanges ? { roundChanges: input.roundChanges } : {}),
    ...(input.contextUsage ? { contextUsage: input.contextUsage } : {}),
  })
}

export interface NotifyDeps {
  lark: NotifyLarkPort
  /** `getEffect` 用于「发送前查账」；`recordEffect` 用于「发送后记账」 */
  transcript: Pick<TranscriptPort, 'recordEffect' | 'getEffect'>
  /** `/help` 等纯文本回一行时也能复用 */
}

export type SendOutcome = 'sent' | 'duplicate'

/** 失败播报的同一指纹抑制窗口（毫秒）。重试风暴下不刷屏。 */
const FAILURE_REPORT_TTL_MS = 60_000
/** 失败指纹缓存上限（超出清空重来，失败通知不需要精确的 LRU） */
const FAILURE_REPORT_MAX = 64
/** 播报里的原因文本截断长度 */
const FAILURE_REASON_MAX = 300

/**
 * 按执行层失败类别给出面向普通用户的行动指引。
 * 目的：消除「甩一坨报错让人抓瞎」，让用户一眼知道该重发、等一会，还是截图找管理员。
 */
function failureAdviceForUser(failure: HarnessFailure): string {
  const msg = failure.message || ''
  if (/is not valid JSON|Unexpected token|JSON/i.test(msg)) {
    return '刚才 AI 回复格式出了点小岔子，你可以把上一句话原样再发一遍；如果反复出现，请截图发给管理员。'
  }
  switch (failure.kind) {
    case 'timeout':
      return '这次处理耗时过长超时了，你可以稍等几秒把刚才的要求再发一遍，或拆成更小一步来提。'
    case 'aborted':
      return '本轮执行已被中途打断；如果想继续，直接再发一句说明即可。'
    case 'provider':
      return '后台模型服务暂时连不上或配置异常，重发一般解决不了，请把这条消息截图发给管理员处理。'
    case 'permission-denied':
      return '执行所需的操作权限被拦下了，请把这条消息截图发给管理员检查权限配置。'
    case 'construction':
      return '后台任务配置有误导致没法启动，重发一般解决不了，请把这条消息截图发给管理员检查。'
    case 'lifecycle':
      return '后台会话状态异常，可以先试着再发一遍消息，或发 `/reset` 重开会话；不行请截图找管理员。'
    case 'runtime':
    default:
      return '系统刚才临时出了点故障（已有进度不受影响），可以先原样再试一次；如果还不行，请截图发给管理员。'
  }
}

/** 顶栏已显示角色名（如 `[worker]`）时，剥掉正文首行重复的 `# [worker]` 或 `## [worker]` */
function stripDuplicateHeading(text: string, title?: string): string {
  if (!title) return text
  const normalized = text.replace(/\r\n/g, '\n')
  for (const prefix of [`# ${title.trim()}`, `## ${title.trim()}`]) {
    if (!normalized.startsWith(prefix)) continue
    const rest = normalized.slice(prefix.length)
    if (rest !== '' && !rest.startsWith('\n')) continue
    return rest.replace(/^\n+/, '')
  }
  return text
}

/** 占位卡记录：已开好的卡 + 起算时间 + 刷秒数的定时器 */
interface ThinkingHold {
  handle: ThinkingStreamHandle
  startedAt: number
  /** 工人接管后由思考流控制器接手刷标题，这里清掉 */
  heartbeat?: ReturnType<typeof setInterval>
}

/** 占位卡的键：不同项目的 `taskId` 可能重名，不能只用 taskId */
function thinkingHoldKey(projectId: string, taskId: string): string {
  return `${projectId}/${taskId}`
}

export class Notifier {
  /** 失败指纹 → 上次播报时间。`sendFailure` 专用，不落盘（进程重启重新开始抑制无妨）。 */
  private readonly failureReports = new Map<string, number>()
  /**
   * 「已收到」占位卡：`projectId + taskId` → 已开好的思考卡。
   *
   * 用户消息送达后到工人真正开口之间，执行层要起会话、拉起 MCP 子进程（几十秒一片空白），
   * 这期间没有任何一条消息能让用户知道「收到了、在干活」。占位卡就填这一段：
   * 工人那一棒第一次活动时把它接管过去接着往上写（用户看到的是一条卡从头长到尾），
   * 本轮没走到工人就结束（秒回 / 抛错）时就地折叠成「已思考」。
   */
  private readonly thinkingHolds = new Map<string, ThinkingHold>()

  constructor(private readonly deps: NotifyDeps) {}

  /**
   * 合并播报（工人行 + 审计行 + 可选服务启动区），按 `handoff_seq` 去重。
   *
   * 走 CardKit 2.0 卡片投递：
   * - `title` 提供时显示蓝底角色顶栏（如 `[worker]`），并自动剥掉正文首行同名 `## [worker]`；
   * - `mention` 提供时置顶 `<at id=...></at>`，不另发第二条消息；
   * - `service` 提供时把「一键启动本地服务」区直接拼在卡尾，并挂 `service-card:<handoffSeq>` 来源键供撤回停进程。
   */
  async sendHandoff(input: {
    projectId: string
    taskId: string
    handoffSeq: number
    text: string
    /** 卡片顶栏标题（如 `[worker]`）；缺省则无顶栏 */
    title?: string
    mention?: { userId: string; userName?: string }
    /** 本棒声明的可运行本地服务；提供时直接内嵌在播报卡末尾 */
    service?: Omit<ServiceCardInput, 'projectId' | 'taskId' | 'sourceId'>
  }): Promise<SendOutcome> {
    const effectKey = computeEffectKey({
      projectId: input.projectId,
      taskId: input.taskId,
      step: 'send-handoff',
      sourceId: String(input.handoffSeq),
      ordinal: 0,
    })
    // 查 → 发 → 记（at-least-once）：见文件头注释
    if (this.deps.transcript.getEffect(input.projectId, input.taskId, effectKey)) {
      return 'duplicate'
    }

    const bodyText = stripDuplicateHeading(input.text, input.title).replace(
      /!?\[[^\]\r\n]*\]\(((?:\.{1,2}[\\/]|[a-z]:[\\/]|file:\/\/|\/(?!\/))[^()\r\n]+)\)/gi,
      (link, path: string) => {
        const name = path.split(/[\\/]/).pop()
        return name ? `\`${name}\`` : link
      },
    )
    const undoColumn = buildUndoRoundButtonColumn({
      projectId: input.projectId,
      taskId: input.taskId,
    })
    const actionElements: Record<string, unknown>[] = input.service
      ? [
          { tag: 'hr' },
          ...buildServiceElements(
            {
              projectId: input.projectId,
              taskId: input.taskId,
              ...input.service,
            },
            { embedded: true, extraButtonColumns: [undoColumn] },
          ),
        ]
      : [
          { tag: 'hr' },
          {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: 'small',
            columns: [undoColumn],
          },
        ]

    // 播报走 CardKit 2.0 卡片：折叠面板、枚举着色、服务按钮与撤回按钮都在同一张卡里完成
    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      taskId: input.taskId,
      ...(input.title ? { title: input.title } : {}),
      buttons: [],
      ...(input.service ? { sourceId: `service-card:${input.handoffSeq}` } : {}),
      elements: [
        ...(input.mention ? [{ tag: 'markdown', content: `<at id=${input.mention.userId}></at>` }] : []),
        ...renderBodyElements(bodyText),
        ...actionElements,
      ],
    })
    this.markEffect(input.projectId, input.taskId, effectKey, 'send', {
      handoffSeq: input.handoffSeq,
    })
    return 'sent'
  }

  /**
   * 单条文本（章程变更 / 指令回执）；`sourceId` 由调用方给出，保证可重放。
   *
   * `mention` 提供时改用 `@用户` 通道投递**同一条**文本 —— 指令结果、结单结论这类
   * 「要人看一眼」的播报不 @ 就沉在话题里。
   */
  async sendText(input: {
    projectId: string
    taskId: string
    sourceId: string
    ordinal?: number
    text: string
    mention?: { userId: string; userName?: string }
  }): Promise<SendOutcome> {
    const ordinal = input.ordinal ?? 0
    const effectKey = computeEffectKey({
      projectId: input.projectId,
      taskId: input.taskId,
      step: 'charter-write',
      sourceId: input.sourceId,
      ordinal,
    })
    if (this.deps.transcript.getEffect(input.projectId, input.taskId, effectKey)) {
      return 'duplicate'
    }

    if (input.mention) {
      await this.deps.lark.askUser({
        projectId: input.projectId,
        taskId: input.taskId,
        userId: input.mention.userId,
        ...(input.mention.userName === undefined ? {} : { userName: input.mention.userName }),
        text: input.text,
        format: 'markdown',
        sourceId: input.sourceId,
      })
    } else {
      await this.deps.lark.sendToTask({
        projectId: input.projectId,
        taskId: input.taskId,
        format: 'markdown',
        content: input.text,
        sourceId: input.sourceId,
      })
    }
    this.markEffect(input.projectId, input.taskId, effectKey, 'charter-write', {
      sourceId: input.sourceId,
      ordinal,
    })
    return 'sent'
  }

  /**
   * 长轮进度播报（每 N 分钟一条，见 docs/orchestration.md §9.2）。
   *
   * 刻意**不查账不记账**：进度播报丢一条无所谓，重复发才是坏事；而崩溃重启时
   * 本轮早已不在，账本对这里没有价值。也刻意不支持 `mention` —— @ 会把每 5 分钟
   * 一条的进度推到手机通知上，比现在还吵。
   *
   * 发送失败一律吞掉：播报是旁路信息，绝不能因为它把这一棒判成失败。
   */
  async sendProgress(input: { projectId: string; taskId: string; text: string }): Promise<void> {
    try {
      await this.deps.lark.sendToTask({
        projectId: input.projectId,
        taskId: input.taskId,
        format: 'markdown',
        content: input.text,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[progress] 播报发送失败（忽略） task=${input.taskId}: ${message}`)
    }
  }

  /** 是否支持流式思考过程卡（通信层实现了 `openThinkingStream` 即启用） */
  supportsThinkingStream(): boolean {
    return typeof this.deps.lark.openThinkingStream === 'function'
  }

  /** 打开一张流式思考过程卡；未启用或失败返回 `undefined` */
  async openThinkingStream(input: {
    projectId: string
    taskId: string
    agent?: string
  }): Promise<ThinkingStreamHandle | undefined> {
    // 占位卡还挂着：直接交给工人接着写，用户看到的是一条卡从「收到」长到「思考过程」
    const key = thinkingHoldKey(input.projectId, input.taskId)
    const hold = this.thinkingHolds.get(key)
    if (hold) {
      this.thinkingHolds.delete(key)
      this.stopHoldHeartbeat(hold)
      return hold.handle
    }
    if (!this.deps.lark.openThinkingStream) return undefined
    try {
      return await this.deps.lark.openThinkingStream(input)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[thinking-stream] 开卡失败（忽略） task=${input.taskId}: ${message}`)
      return undefined
    }
  }

  /**
   * 先开一张「🧠 思考中…」占位卡，顶着执行层冷启动。
   *
   * 建单提示（含 worktree 路径）由调用方先发，占位卡排在它之后，时序上不抢。
   * 同一任务若还挂着上一轮没接管的旧卡（异常退出留下的），先就地收口，不挂两张。
   */
  async holdThinking(input: { projectId: string; taskId: string; agent?: string }): Promise<void> {
    if (this.thinkingHolds.has(thinkingHoldKey(input.projectId, input.taskId))) {
      await this.dropThinkingHold(input)
    }
    const handle = await this.openThinkingStream(input)
    if (!handle) return
    const hold: ThinkingHold = { handle, startedAt: Date.now() }
    this.thinkingHolds.set(thinkingHoldKey(input.projectId, input.taskId), hold)
    // 秒数得走：不动的「思考中…」和卡住没区别
    hold.heartbeat = setInterval(() => {
      const elapsedMs = Math.max(0, Date.now() - hold.startedAt)
      void handle
        .retitle(formatThinkingHeader({ ...(input.agent ? { agent: input.agent } : {}), done: false, elapsedMs }))
        .catch(() => undefined)
    }, 5_000)
    hold.heartbeat.unref?.()
  }

  /** 占位卡已顶了多少毫秒；没有占位卡返回 `undefined`（工人据此把计时接上，秒数不倒退） */
  thinkingHoldElapsedMs(projectId: string, taskId: string): number | undefined {
    const hold = this.thinkingHolds.get(thinkingHoldKey(projectId, taskId))
    return hold === undefined ? undefined : Math.max(0, Date.now() - hold.startedAt)
  }

  /** 本轮没走到工人就结束（秒回 / 抛错）：把占位卡就地折叠成「已思考」 */
  async dropThinkingHold(input: { projectId: string; taskId: string }): Promise<void> {
    const key = thinkingHoldKey(input.projectId, input.taskId)
    const hold = this.thinkingHolds.get(key)
    if (!hold) return
    this.thinkingHolds.delete(key)
    this.stopHoldHeartbeat(hold)
    const title = formatThinkingHeader({
      done: true,
      elapsedMs: Math.max(0, Date.now() - hold.startedAt),
    })
    try {
      await hold.handle.finish(title)
    } catch (error) {
      // 收口失败只是卡片停在「思考中」，不改写本轮结论
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[thinking-stream] 占位卡收口失败（忽略） task=${input.taskId}: ${message}`)
    }
  }

  private stopHoldHeartbeat(hold: ThinkingHold): void {
    if (hold.heartbeat === undefined) return
    clearInterval(hold.heartbeat)
    hold.heartbeat = undefined
  }

  /**
   * 旁路信息（按钮回执等）：同样**不查账不记账**，发送失败吞掉。
   *
   * 与 `sendProgress` 的区别只在日志前缀与语义 —— 点击回执不能因投递失败把
   * 一次已经发生的操作报成失败。
   */
  async sendNotice(input: { projectId: string; taskId: string; text: string }): Promise<void> {
    try {
      await this.deps.lark.sendToTask({
        projectId: input.projectId,
        taskId: input.taskId,
        format: 'markdown',
        content: input.text,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[notice] 播报发送失败（忽略） task=${input.taskId}: ${message}`)
    }
  }

  /**
   * 「一键启动本地服务」独立卡片：每棒最多一张，按 `handoffSeq` 幂等。
   *
   * 注：正常播报已通过 `sendHandoff({ service })` 内嵌在同一张卡片里；本方法保留
   * 供独立重发或测试调用。
   */
  async sendServiceCard(input: {
    projectId: string
    taskId: string
    handoffSeq: number
    label: string
    command: string
    args: readonly string[]
    port?: number
    url?: string
  }): Promise<SendOutcome> {
    const effectKey = computeEffectKey({
      projectId: input.projectId,
      taskId: input.taskId,
      step: 'send-service',
      sourceId: String(input.handoffSeq),
      ordinal: 0,
    })
    if (this.deps.transcript.getEffect(input.projectId, input.taskId, effectKey)) {
      return 'duplicate'
    }
    await this.deps.lark.sendServiceCard({
      projectId: input.projectId,
      taskId: input.taskId,
      label: input.label,
      command: input.command,
      args: input.args,
      ...(input.port === undefined ? {} : { port: input.port }),
      ...(input.url === undefined ? {} : { url: input.url }),
      sourceId: `service-card:${input.handoffSeq}`,
    })
    this.markEffect(input.projectId, input.taskId, effectKey, 'send', {
      handoffSeq: input.handoffSeq,
    })
    return 'sent'
  }

  /**
   * 产物回传：审计放行后由编排层调用，把工人声明的文件发到任务话题。
   *
   * `kind = 'image'` 走飞书图片通道（内联预览），其余走文件通道。
   * 幂等键按「同一来源 + 序号」去重，崩溃续跑不会重复发。
   */
  async sendArtifact(input: {
    projectId: string
    taskId: string
    sourceId: string
    ordinal?: number
    filePath: string
    fileName: string
    kind: 'file' | 'image'
  }): Promise<SendOutcome> {
    const ordinal = input.ordinal ?? 0
    const effectKey = computeEffectKey({
      projectId: input.projectId,
      taskId: input.taskId,
      step: 'send-artifact',
      sourceId: input.sourceId,
      ordinal,
    })
    if (this.deps.transcript.getEffect(input.projectId, input.taskId, effectKey)) {
      return 'duplicate'
    }

    if (input.kind === 'image') {
      await this.deps.lark.sendToTask({
        projectId: input.projectId,
        taskId: input.taskId,
        format: 'image',
        content: { filePath: input.filePath },
      })
    } else {
      await this.deps.lark.sendToTask({
        projectId: input.projectId,
        taskId: input.taskId,
        format: 'file',
        content: { filePath: input.filePath, fileName: input.fileName },
      })
    }
    this.markEffect(input.projectId, input.taskId, effectKey, 'send', {
      sourceId: input.sourceId,
      ordinal,
      fileName: input.fileName,
    })
    return 'sent'
  }

  /**
   * 执行层 / 编排层失败播报。
   *
   * **刻意不走 `recordEffect`**：失败通知描述的是「这一次尝试的结果」，不是
   * 「应当只发生一次的副作用」。记账会让重放时的通知被 `duplicate` 吞掉，
   * 于是失败重新变成不可见 —— 正是本方法要修的那个缺陷。
   * 抑制改按**失败指纹**（任务 + 场景 + 类别 + 消息）在内存里做：同一指纹
   * `FAILURE_REPORT_TTL_MS` 内只发一次，避免重试风暴刷屏。
   *
   * 投递失败**不再抛错**（否则失败的通知会二次失败并掩盖原始错误）；
   * 只把投递异常吞掉，原始失败已由调用方记在 `console` / 任务流水里。
   */
  async sendFailure(input: FailureReport): Promise<void> {
    const key = `${input.projectId}\u0000${input.taskId}\u0000${input.scene}\u0000${input.failure.kind}\u0000${input.failure.message}`
    const now = Date.now()
    const last = this.failureReports.get(key)
    if (last !== undefined && now - last < FAILURE_REPORT_TTL_MS) return
    if (this.failureReports.size >= FAILURE_REPORT_MAX) this.failureReports.clear()
    this.failureReports.set(key, now)

    const label = FAILURE_KIND_LABELS[input.failure.kind]
    const reason =
      input.failure.message.length > FAILURE_REASON_MAX
        ? `${input.failure.message.slice(0, FAILURE_REASON_MAX)}…`
        : input.failure.message
    const advice = failureAdviceForUser(input.failure)
    const lines = [
      `**⚠️ ${label}**（${input.scene}）`,
      `任务：\`${input.taskId}\`　项目：\`${input.projectId}\``,
      `👉 建议操作：${advice}`,
      `错误详情（反馈排查用）：${reason}`,
    ]
    const content = lines.join('\n')
    try {
      if (input.mention) {
        await this.deps.lark.askUser({
          projectId: input.projectId,
          taskId: input.taskId,
          userId: input.mention.userId,
          ...(input.mention.userName === undefined ? {} : { userName: input.mention.userName }),
          text: content,
          format: 'markdown',
        })
      } else {
        await this.deps.lark.sendToTask({
          projectId: input.projectId,
          taskId: input.taskId,
          format: 'markdown',
          content,
        })
      }
    } catch {
      // 通知本身就是最后一道兜底，不能再抛（见方法注释）
    }
  }

  /**
   * 发失败卡片（带「重试 / 放弃」）。
   *
   * 与 `sendFailure` 的分工：那条是**不可重试**失败的纯文字播报；这条用于
   * 「已登记可重放」的失败，用户点「重试」就重放同一次入站处理。
   *
   * 去重沿用失败指纹（任务 + 类别 + 尝试序号）：同一次失败只发一张卡。
   * 投递失败同样只吞掉 —— 失败通知不能再二次失败。
   */
  async sendFailureCard(input: {
    projectId: string
    taskId: string
    title: string
    kind: FailureKind
    reason: string
    attemptNo: number
    role?: string
  }): Promise<void> {
    const key = `card\u0000${input.projectId}\u0000${input.taskId}\u0000${input.kind}\u0000${input.attemptNo}`
    const now = Date.now()
    const last = this.failureReports.get(key)
    if (last !== undefined && now - last < FAILURE_REPORT_TTL_MS) return
    if (this.failureReports.size >= FAILURE_REPORT_MAX) this.failureReports.clear()
    this.failureReports.set(key, now)

    try {
      await this.deps.lark.sendFailureCard({
        projectId: input.projectId,
        taskId: input.taskId,
        title: input.title,
        kind: input.kind,
        reason: input.reason,
        attemptNo: input.attemptNo,
        at: now,
        ...(input.role ? { role: input.role } : {}),
      })
    } catch {
      // 见方法注释：通知是最后一道兜底，不能再抛
    }
  }

  /** 发送成功后记账。`recordEffect` 抛错不应让已发出的消息被当成失败。 */
  private markEffect(
    projectId: string,
    taskId: string,
    effectKey: string,
    kind: 'send' | 'charter-write',
    payload: Record<string, unknown>,
  ): void {
    try {
      this.deps.transcript.recordEffect(projectId, taskId, { effectKey, kind, payload })
    } catch {
      // 记账失败 = 下次可能重发一条，优于把已成功发出的消息报成失败
    }
  }

  async askUser(input: {
    projectId: string
    taskId?: string
    target?: ReplyTarget
    userId: string
    userName?: string
    text: string
    format?: 'text' | 'markdown'
  }): Promise<void> {
    await this.deps.lark.askUser({
      projectId: input.projectId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.target ? { target: input.target } : {}),
      userId: input.userId,
      ...(input.userName ? { userName: input.userName } : {}),
      text: input.text,
      ...(input.format === undefined ? {} : { format: input.format }),
    })
  }

  /**
   * 发合并审批卡。
   *
   * 正文在这里现算（`renderMergeCardBody`），通信层只拿到套好 header 所需的
   * `title` / `tone` / `elements` —— `lark/` 不认识「本轮修改」「门禁」这些业务概念。
   */
  async sendMergeCard(input: MergeCardParams): Promise<void> {
    const body = renderMergeCardBody({
      taskId: input.taskId,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.changedFiles ? { changedFiles: input.changedFiles } : {}),
      ...(input.gates ? { gates: input.gates } : {}),
      ...(input.fileSummaries ? { fileSummaries: input.fileSummaries } : {}),
      ...(input.workerText ? { workerText: input.workerText } : {}),
      ...(input.conflictFiles ? { conflictFiles: input.conflictFiles } : {}),
      ...(input.conflictNotes ? { conflictNotes: input.conflictNotes } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      ...(input.warnings ? { warnings: input.warnings } : {}),
    })

    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      taskId: input.taskId,
      title: input.title,
      body,
      elements: renderBodyElements(body),
      ...(input.conflictFiles && input.conflictFiles.length > 0 ? { tone: 'warning' as const } : {}),
    })
  }

  /**
   * 权限卡：建单前的权限闸门用它把「缺什么」一次列全，只给一个「重试」按钮。
   *
   * 此时**还没有任务**（不建单正是闸门的目的），投递目标只能显式给 —— 直接回复
   * 触发的那条用户消息。按钮回传 `{ action: 'retry-permission', token }`，由
   * `src/index.ts` 分发给 `retryPermissionCreate`。
   */
  async sendPermissionCard(input: {
    projectId: string
    target: ReplyTarget
    title: string
    body: string
    token: string
  }): Promise<void> {
    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      target: input.target,
      title: input.title,
      body: input.body,
      tone: 'warning',
      buttons: [{ action: 'retry-permission', label: '重试', type: 'primary' }],
      payload: { token: input.token },
    })
  }

  /**
   * 熔断卡：自动化停下、请用户定去向。
   *
   * **不放「重开 / 删除」按钮**：两者都会销毁会话或清理工作区，且飞书不方便做
   * 二次确认。执行权只在用户手里，但入口改为话题内手打 `/reset` / `/delete`
   * —— 用户打字本身即确认。卡片只负责把情况说清楚。
   * 「想接着说」也不加按钮 —— 用户在话题里照常发消息就等于选它。
   */
  async sendHaltCard(input: {
    projectId: string
    taskId: string
    body: string
    mention?: { userId: string; userName?: string }
  }): Promise<void> {
    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      taskId: input.taskId,
      title: '自动化已暂停：等你定去向',
      body: input.body,
      elements: renderBodyElements(input.body),
      tone: 'warning',
      buttons: [],
      ...(input.mention
        ? { mention: { userId: input.mention.userId, ...(input.mention.userName ? { userName: input.mention.userName } : {}) } }
        : {}),
    })
  }

  /**
   * 与建单开场同规格的目录卡（`/reset` 用）：标题栏写开场句，正文 markdown，
   * 只带一个「打开工作目录」按钮。
   */
  async sendWorktreeCard(input: {
    projectId: string
    taskId: string
    title: string
    body: string
  }): Promise<void> {
    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      taskId: input.taskId,
      title: input.title,
      body: input.body,
      buttons: [{ action: 'open-worktree', label: '📂 打开工作目录', type: 'default' }],
    })
  }

  /**
   * `/status` 状态卡：正文按 markdown 渲染，按钮一键打开任务工作目录。
   *
   * 与 `sendText` 同一条幂等口径（同一 `sourceId` 重放返回 duplicate）；
   * `mention` 提供时在正文顶部 `<at id=...></at>`，不另发一条文本。
   */
  async sendStatusCard(input: {
    projectId: string
    taskId: string
    sourceId: string
    text: string
    mention?: { userId: string; userName?: string }
  }): Promise<SendOutcome> {
    const effectKey = computeEffectKey({
      projectId: input.projectId,
      taskId: input.taskId,
      step: 'charter-write',
      sourceId: input.sourceId,
      ordinal: 0,
    })
    if (this.deps.transcript.getEffect(input.projectId, input.taskId, effectKey)) {
      return 'duplicate'
    }

    const body = input.mention
      ? `<at id=${input.mention.userId}></at>\n\n${input.text}`
      : input.text
    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      taskId: input.taskId,
      title: '任务状态',
      body,
      buttons: [{ action: 'open-worktree', label: '📂 打开工作目录', type: 'default' }],
      sourceId: input.sourceId,
    })
    this.markEffect(input.projectId, input.taskId, effectKey, 'charter-write', {
      sourceId: input.sourceId,
      ordinal: 0,
    })
    return 'sent'
  }

  /**
   * 发「基线工作区待处理」卡：git 因基线脏拒绝合并时，让用户选提交还是丢弃。
   *
   * 不是审批卡 —— 按钮换成两个自助选项，回复同一个任务，点了就继续合并。
   */
  async sendBaselineCard(input: {
    projectId: string
    taskId: string
    files: readonly string[]
    detail?: string
  }): Promise<void> {
    const body = renderBaselineCardBody({
      files: input.files,
      ...(input.detail ? { detail: input.detail } : {}),
    })
    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      taskId: input.taskId,
      title: `任务 ${input.taskId} 待合并：基线工作区有未提交改动`,
      body,
      elements: renderBodyElements(body, '# 会被覆盖的改动'),
      tone: 'warning',
      buttons: [
        { action: 'commit-baseline', label: '提交基线改动并合并', type: 'primary' },
        { action: 'discard-baseline', label: '丢弃基线改动并合并', type: 'danger' },
      ],
    })
  }
}
