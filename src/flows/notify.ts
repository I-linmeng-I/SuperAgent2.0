/**
 * 用户可见文案与卡片的唯一出口（docs/orchestration.md §5 / §9.3）。
 *
 * 文案由本文件的**纯函数**确定性拼装，`lark/` 只负责投递。
 * 发送前先 `recordEffect`（同一 `effectKey` 第二次为 `duplicate`，不重复发）。
 */

import type { TaskDecision } from '../agents/decision.js'
import type { AnnounceDetail } from '../domain/gates.js'
import type { GateResultSummary } from './gate.js'
import type { CommandPort, GitPort, MemoryPort, TranscriptPort } from './ports.js'
import { computeEffectKey } from './effect-key.js'

/** 只依赖通信层里实际用到的几个方法，便于测试换 fake */
export interface NotifyLarkPort {
  sendToTask(input: {
    projectId: string
    taskId: string
    format: 'text'
    content: string
  }): Promise<void>
  askUser(input: {
    projectId: string
    taskId?: string
    userId: string
    userName?: string
    text: string
  }): Promise<void>
  sendMergeCard(input: {
    projectId: string
    taskId: string
    title: string
    summary?: string
    prUrl?: string
    conflictFiles?: string[]
  }): Promise<void>
}

const WORKER_SUMMARY_MAX = 60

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

export function formatGateSummary(gate?: GateResultSummary): string {
  if (!gate || gate.status === 'none') return '门禁 none'
  if (gate.status === 'pass') return `门禁 ${gate.passedKinds.join('+') || 'none'} pass`
  return `门禁 ${gate.failedId ?? gate.passedKinds.join('+')} fail`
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

  switch (d.verdict) {
    case 'PASS': {
      const next = d.to_agent ? `交给 ${d.to_agent}` : '提议合并'
      return compact
        ? `[planner] PASS · ${next}`
        : `[planner] 判定 PASS · 依据 ${cited} · ${next} · ${gate}`
    }
    case 'REJECT':
      // REJECT 的 reason 是用户唯一的拦截点说明，两档都保留
      return `[planner] 判定 REJECT · 违背 ${cited} · 打回 ${d.to_agent ?? '工人'} · ${d.reason}`
    case 'UNCERTAIN':
      return `[planner] 判定 UNCERTAIN · 需你确认：${d.reason}`
    case 'RESTART':
      return `[planner] 判定 RESTART · 偏离：${d.deviation_pattern ?? '未说明'} · 重开回 ${input.entryAgent ?? d.to_agent ?? '入口角色'}`
  }
}

/**
 * 一次 handoff 的合并消息：工人行 + `---` + 审计行，**一条**，不拆两条（§5）。
 */
export function formatHandoffMessage(input: {
  workerLine: string
  decision: TaskDecision
  entryAgent?: string
  gate?: GateResultSummary
  detail?: AnnounceDetail
}): string {
  return `${input.workerLine}\n---\n${formatAuditLine(input)}`
}

/** 章程变更的播报句子（单独一条，不与 handoff 合并） */
export type CharterChange =
  | { kind: 'fact-added'; id: string; text: string }
  | { kind: 'fact-updated'; id: string; text: string; previous: string }
  | { kind: 'gate-types'; types: readonly string[] }
  | { kind: 'checklist-appended'; item: string }
  | { kind: 'deviation-pattern'; pattern: string }

export function formatCharterChange(change: CharterChange): string {
  switch (change.kind) {
    case 'fact-added':
      return `[planner] 记下 ${change.id}：${change.text}`
    case 'fact-updated':
      return `[planner] ${change.id} 已更新为：${change.text}（原：${change.previous}）`
    case 'gate-types':
      return `[planner] 门禁：${change.types.join(' × ') || 'none'}（见 checklist.md）`
    case 'checklist-appended':
      return `[planner] 清单追加：${change.item}`
    case 'deviation-pattern':
      return `[planner] 偏离模式备忘：${change.pattern}`
  }
}

export interface NotifyDeps {
  lark: NotifyLarkPort
  transcript: Pick<TranscriptPort, 'recordEffect'>
  /** `/help` 等纯文本回一行时也能复用 */
}

export type SendOutcome = 'sent' | 'duplicate'

export class Notifier {
  constructor(private readonly deps: NotifyDeps) {}

  /** 合并播报（工人行 + 审计行），按 `handoff_seq` 去重 */
  async sendHandoff(input: {
    projectId: string
    taskId: string
    handoffSeq: number
    text: string
  }): Promise<SendOutcome> {
    const effectKey = computeEffectKey({
      projectId: input.projectId,
      taskId: input.taskId,
      step: 'send-handoff',
      sourceId: String(input.handoffSeq),
      ordinal: 0,
    })
    const outcome = this.deps.transcript.recordEffect(input.projectId, input.taskId, {
      effectKey,
      kind: 'send',
      payload: { handoffSeq: input.handoffSeq },
    })
    if (outcome === 'duplicate') return 'duplicate'

    await this.deps.lark.sendToTask({
      projectId: input.projectId,
      taskId: input.taskId,
      format: 'text',
      content: input.text,
    })
    return 'sent'
  }

  /** 单条文本（章程变更 / 指令回执）；`sourceId` 由调用方给出，保证可重放 */
  async sendText(input: {
    projectId: string
    taskId: string
    sourceId: string
    ordinal?: number
    text: string
  }): Promise<SendOutcome> {
    const ordinal = input.ordinal ?? 0
    const effectKey = computeEffectKey({
      projectId: input.projectId,
      taskId: input.taskId,
      step: 'charter-write',
      sourceId: input.sourceId,
      ordinal,
    })
    const outcome = this.deps.transcript.recordEffect(input.projectId, input.taskId, {
      effectKey,
      kind: 'charter-write',
      payload: { sourceId: input.sourceId, ordinal },
    })
    if (outcome === 'duplicate') return 'duplicate'

    await this.deps.lark.sendToTask({
      projectId: input.projectId,
      taskId: input.taskId,
      format: 'text',
      content: input.text,
    })
    return 'sent'
  }

  async askUser(input: {
    projectId: string
    taskId?: string
    userId: string
    userName?: string
    text: string
  }): Promise<void> {
    await this.deps.lark.askUser({
      projectId: input.projectId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      userId: input.userId,
      ...(input.userName ? { userName: input.userName } : {}),
      text: input.text,
    })
  }

  async sendMergeCard(input: {
    projectId: string
    taskId: string
    title: string
    summary?: string
    conflictFiles?: string[]
  }): Promise<void> {
    await this.deps.lark.sendMergeCard({
      projectId: input.projectId,
      taskId: input.taskId,
      title: input.title,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.conflictFiles ? { conflictFiles: input.conflictFiles } : {}),
    })
  }
}

/** 编排层装配用：把剩余端口原样带下去（避免每个 flow 文件重复声明依赖） */
export interface FlowPorts {
  runtime: import('../agents/runtime.js').AgentRuntimePort
  memory: MemoryPort
  transcript: TranscriptPort
  git: GitPort
  command: CommandPort
  notify: Notifier
}
