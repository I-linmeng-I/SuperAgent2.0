/**
 * 任务生命周期：建单 / 结单 / 打回 / 重开（docs/orchestration.md §7.1、memory.md §6.1.1）。
 *
 * 只产 `MemoryOp[]`（`caller: 'flow'` 提交），不直接写库、不发消息。
 * `phase` / `counters` / `worker_session_id` 等字段由这里独占维护。
 */

import {
  TITLE_MAX_CHARS,
  type ActiveTaskExtra,
  type ConfirmedFact,
  type MemoryEntry,
  type MemoryOp,
  type SourceRef,
} from '../memory/index.js'
import { BOOTSTRAP_SCRIPT, BOOTSTRAP_WORKFLOW_TITLE } from './bootstrap.js'

/** 普通任务在没有 workflow 时的默认工位名（与角色块 `worker` 不同：它是业务角色名） */
export const DEFAULT_WORKER_ROLE = 'worker'

/**
 * 将自由文本规整为符合记忆硬校验的单行纯文本（去换行、代码围栏、Markdown 标题并按码点截断）。
 *
 * 用于 `active-tasks` 的展示标题与 `planner` 归纳出的单行目标摘要；
 * **绝不用于** `raw_turns` 里的用户原文。
 */
export function toSingleLineText(text: string, maxChars: number): string {
  const flat = text
    .replace(/[\r\n\v\f\x1c\x1d\x1e\x85\u2028\u2029]+/g, ' ')
    .replace(/```+/g, ' ')
    .replace(/(^|\s)#+\s/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return [...flat].slice(0, maxChars).join('')
}

/**
 * 任务标题是展示字段（飞书话题名、卡片头、活跃任务列表），必须单行纯文本。
 */
export function toTaskTitle(text: string): string {
  return toSingleLineText(text, TITLE_MAX_CHARS)
}

/** workflow 分区里的一条角色定义（`extra` 的结构化视图） */
export interface WorkflowRole {
  role: string
  isEntry: boolean
  expectedOutput: string
  handsOffTo: string[]
  maxRejectRounds: number
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** 从 `workflow` 桶的 active 条目解析角色定义；结构不合法的条目跳过 */
export function parseWorkflow(entries: readonly MemoryEntry[]): WorkflowRole[] {
  const roles: WorkflowRole[] = []
  for (const entry of entries) {
    if (entry.bucket !== 'workflow' || entry.status !== 'active') continue
    const extra = entry.extra
    const role = typeof extra.role === 'string' ? extra.role : entry.entryKey
    if (!role) continue
    roles.push({
      role,
      isEntry: extra.is_entry === true,
      expectedOutput: typeof extra.expected_output === 'string' ? extra.expected_output : '',
      handsOffTo: readStringArray(extra.hands_off_to),
      maxRejectRounds:
        typeof extra.max_reject_rounds === 'number' ? extra.max_reject_rounds : 0,
    })
  }
  return roles
}

export function entryAgentOf(roles: readonly WorkflowRole[]): string | undefined {
  return roles.find((role) => role.isEntry)?.role
}

/** workflow 允许的下一棒集合（所有角色的 `hands_off_to` 并集） */
export function handoffTargets(roles: readonly WorkflowRole[]): string[] {
  const set = new Set<string>()
  for (const role of roles) {
    set.add(role.role)
    for (const next of role.handsOffTo) set.add(next)
  }
  return [...set]
}

export interface CreateTaskInput {
  projectId: string
  taskId: string
  topicId: string
  chatId: string
  rootMessageId: string
  workerSessionId: string
  title: string
  body: string
  sourceRef: SourceRef
  /** 初始化任务：默认占位 workflow */
  bootstrap?: boolean
  /** 已有真实 workflow 时传 true，不再写默认条目 */
  hasWorkflow: boolean
  /**
   * 已有真实 workflow 时的入口角色。初始化任务的 `current_agent` 必须取它：
   * 写死 `worker` 会让章程里的当前角色不在 workflow 里，交接校验直接拒绝整条消息。
   */
  entryAgent?: string
  /** `/default` 建单：本任务忽略项目 workflow，直接用通用默认（不写 workflow 桶） */
  workflowOverride?: 'default'
  /** 建单时分配的本地网页端口（代码分配，见 `flows/port-alloc.ts`）；缺省不注入 */
  webPort?: number
  /**
   * 建单人的 `open_id`。合并决定（卡片按钮与 `/delete` 指令）只允许他触发
   * （`flows/merge-decision.ts`）。缺省 = 不校验（旧任务 / 非飞书来源）。
   */
  initiatorUserId?: string
}

/** 建单：`active-tasks` 一条 + （首次）workflow 默认条目一条 */
export function buildCreateTaskOps(input: CreateTaskInput): MemoryOp[] {
  const extra: ActiveTaskExtra = {
    task_id: input.taskId,
    topic_id: input.topicId,
    chat_id: input.chatId,
    root_message_id: input.rootMessageId,
    worker_session_id: input.workerSessionId,
    phase: 'active',
    current_agent: input.bootstrap ? (input.entryAgent ?? DEFAULT_WORKER_ROLE) : '',
    next_step: '',
    confirmed_facts: [],
    non_goals: [],
    counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
    deviation_patterns: [],
    ...(input.workflowOverride ? { workflow_override: input.workflowOverride } : {}),
    ...(input.webPort !== undefined ? { web_port: input.webPort } : {}),
    // 审批人：合并卡片的按钮只允许任务发起人点
    ...(input.initiatorUserId ? { initiator_user_id: input.initiatorUserId } : {}),
    // 初始化标记：项目未初始化期间靠它找出「唯一那个初始化任务」
    ...(input.bootstrap ? { bootstrap: true } : {}),
  }

  const ops: MemoryOp[] = [
    {
      op: 'add',
      bucket: 'active-tasks',
      entry_key: input.taskId,
      title: toTaskTitle(input.title),
      body: input.body,
      extra: { ...extra },
      source_ref: input.sourceRef,
    },
  ]

  // 覆盖任务不写 workflow 桶条目：项目真实工作流原样保留，供其他任务使用。
  if (!input.hasWorkflow && !input.workflowOverride) {
    if (input.bootstrap) {
      // 初始化任务：占位定义，真实角色等 memory-agent 从对话里归纳。
      // 角色名取 `worker` 而不是自定义名：它是四个运行时角色之一，**不需要 `.md` 角色块**
      // 也能跑，从而不会被 `resolveWorkflow` 的「入口角色定义文件丢失」判降级。
      // `hands_off_to` 自指：既允许多轮继续，也允许 `to_agent = null` 随时结单。
      ops.push({
        op: 'add',
        bucket: 'workflow',
        entry_key: DEFAULT_WORKER_ROLE,
        title: BOOTSTRAP_WORKFLOW_TITLE,
        body: '初始化任务期间使用的占位角色，待用户确认后由归纳替换',
        extra: {
          role: DEFAULT_WORKER_ROLE,
          is_entry: true,
          // 稳定标记：剧本内容会改，这个标记不会（`isBootstrapPlaceholderWorkflow` 首要判据）
          bootstrap: true,
          expected_output: BOOTSTRAP_SCRIPT,
          hands_off_to: [DEFAULT_WORKER_ROLE],
          max_reject_rounds: 0,
        },
        source_ref: input.sourceRef,
      })
    } else {
      // 普通任务尚无 workflow：给一个「单工位」定义（入口 = 唯一工人，`hands_off_to` 为空 = 一棒结单）。
      // 不能用初始化占位（`assistant` + 「先确认项目定位」）：那会让审计拿错误的 expected_output
      // 判这一棒不达标，进而把每个普通任务都判 UNCERTAIN。
      ops.push({
        op: 'add',
        bucket: 'workflow',
        entry_key: DEFAULT_WORKER_ROLE,
        title: '单工位默认流程',
        body: '用户未定义工作流时的默认：一个工人一轮做完即结单',
        extra: {
          role: DEFAULT_WORKER_ROLE,
          is_entry: true,
          expected_output:
            '按用户要求完成本任务；纯问答或讨论直接把话讲明白即可，无需改文件。如果做了改动或验证、而用户不在终端里看不清来龙去脉，就在正文里简明讲清楚；需要继续时说明下一步',
          hands_off_to: [],
          max_reject_rounds: 2,
        },
        source_ref: input.sourceRef,
      })
    }
  }

  return ops
}

export interface PatchTaskInput {
  taskId: string
  currentTitle: string
  currentBody: string
  extra: ActiveTaskExtra
  patch: Partial<ActiveTaskExtra> & { title?: string; body?: string }
  sourceRef: SourceRef
}

/** 推进任务（phase / counters / current_agent / next_step 等） */
export function buildTaskPatchOp(input: PatchTaskInput): MemoryOp {
  const { title: nextTitle, body: nextBody, ...extraPatch } = input.patch
  const nextExtra: ActiveTaskExtra = { ...input.extra, ...extraPatch }
  return {
    op: 'merge',
    bucket: 'active-tasks',
    entry_key: input.taskId,
    body: nextBody ?? input.currentBody,
    ...(nextTitle ? { title: toTaskTitle(nextTitle) } : {}),
    extra: { ...nextExtra },
    source_ref: input.sourceRef,
  }
}

export function buildCloseTaskOp(input: {
  taskId: string
  reason: string
  sourceRef?: SourceRef
}): MemoryOp {
  return {
    op: 'invalidate',
    bucket: 'active-tasks',
    entry_key: input.taskId,
    reason: input.reason.slice(0, 120),
    ...(input.sourceRef ? { source_ref: input.sourceRef } : {}),
  }
}

export interface ResetInput {
  tier: 'plain' | 'hard' | 'all'
  purgeDeviationPatterns: boolean
  taskId: string
  currentTitle: string
  currentBody: string
  extra: ActiveTaskExtra
  sourceRef: SourceRef
}

/**
 * `/reset` 对章程的作用（§4.2）。
 *
 * - `plain` / `hard`：只把 `phase` 回 `active`、计数器归零；
 * - `all`：再清 `confirmed_facts`；`purge` 才清 `deviation_patterns`。
 */
export function buildResetOps(input: ResetInput): MemoryOp[] {
  const clearedFacts: ConfirmedFact[] = input.tier === 'all' ? [] : input.extra.confirmed_facts
  const patterns =
    input.tier === 'all' && input.purgeDeviationPatterns ? [] : input.extra.deviation_patterns

  const nextExtra: ActiveTaskExtra = {
    ...input.extra,
    phase: 'active',
    counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
    confirmed_facts: clearedFacts,
    deviation_patterns: patterns,
  }

  return [
    {
      op: 'merge',
      bucket: 'active-tasks',
      entry_key: input.taskId,
      body: input.currentBody,
      extra: { ...nextExtra },
      source_ref: input.sourceRef,
    },
  ]
}
