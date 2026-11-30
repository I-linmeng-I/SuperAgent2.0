/**
 * workflow 可用性判定与降级（docs/orchestration.md §3.3 补充）。
 *
 * 为什么需要：`parseWorkflow` 遇到缺失或结构非法的条目会静默跳过；若全部跳过，
 * `handoffTargets([])` 返回空集合，`planner` 稍后给出任何非 null 的 `to_agent`
 * 都会被 `validateTaskDecision` 拒掉，最终抛错、整个任务失败。
 *
 * 降级不是「退化成纯聊天」：审计 / 门禁 / 结单链路原样保留，只是把**角色定义**
 * 换成一条百分百跨 harness 可用的默认 workflow。
 *
 * 边界：纯函数，零 IO；不读库、不调 LLM、不发消息。
 */

import type { MemoryEntry, MemoryOp, SourceRef } from '../memory/index.js'
import { BOOTSTRAP_SCRIPT, BOOTSTRAP_WORKFLOW_TITLE } from './bootstrap.js'
import { DEFAULT_WORKER_ROLE, type WorkflowRole } from './lifecycle.js'

/** 降级原因（代码可判定，不靠模型） */
export type WorkflowFallbackReason =
  | 'empty'
  | 'no-entry'
  | 'dangling-handoff'
  | 'missing-agent-doc'

/**
 * 通用默认 workflow（百分百跨 harness）。
 *
 * `hands_off_to` **自指**而不是空数组，这是保住「多轮 + 收尾」的关键：
 * - 空数组在编排语义是「`PASS` 且不指定下一棒 = 结单」，只支持一棒；
 * - 自指让 `planner` 有两个合法出口：
 *   - `PASS` + `to_agent = <本角色>` → 继续下一棒（多轮对话）；
 *   - `PASS` + `to_agent = null` → 结单，走 `commitWorktree` + 合并卡片。
 *
 * 角色名固定 `worker`：运行时只有 `router` / `planner` / `worker` / `memory`
 * 四个角色（`harness/router.ts`），`worker` 不依赖任何 `.md` 角色块即可运行
 * （`roleBlockFor` 取不到时只是不注入角色块，会话照常）。
 */
export const UNIVERSAL_DEFAULT_WORKFLOW: WorkflowRole = {
  role: DEFAULT_WORKER_ROLE,
  isEntry: true,
  expectedOutput:
    '按用户要求完成本任务；本轮做完就在结论中说明改了哪些文件、如何验证，需要继续时说明下一步',
  handsOffTo: [DEFAULT_WORKER_ROLE],
  maxRejectRounds: 2,
}

/** 任务级「回归默认工作流」的标记值（存 `active-tasks.extra.workflow_override`） */
export const WORKFLOW_OVERRIDE_DEFAULT = 'default'

/** 通用默认 workflow 的可变副本（每次现算，避免调用方改到常量里的数组） */
export function cloneUniversalDefaultWorkflow(): WorkflowRole {
  return {
    ...UNIVERSAL_DEFAULT_WORKFLOW,
    handsOffTo: [...UNIVERSAL_DEFAULT_WORKFLOW.handsOffTo],
  }
}

/**
 * 任务级覆盖：`/default` 之后该任务一律用通用默认 workflow。
 *
 * 为什么是**任务级**而不是改项目 `workflow` 桶：桶是项目共享的，直接 supersede
 * 会把同项目其他任务的工作流一起改掉。覆盖值由 `/default` 写入章程，
 * 只有 `loadSnapshot` 读取它。
 */
export function applyWorkflowOverride(
  workflow: readonly WorkflowRole[],
  override: unknown,
): WorkflowRole[] {
  return override === WORKFLOW_OVERRIDE_DEFAULT ? [cloneUniversalDefaultWorkflow()] : [...workflow]
}

export interface ResolveWorkflowInput {
  /** `parseWorkflow` 的产物（结构非法的条目已被跳过） */
  roles: readonly WorkflowRole[]
  /**
   * 角色在仓库 `/.github/agents/<role>.md` 是否存在。
   *
   * **目录不存在时不要传**（视为该仓库不使用 agent 定义文件，跳过本项检查）。
   */
  hasAgentDoc?: (role: string) => boolean
}

export interface ResolveWorkflowResult {
  workflow: WorkflowRole[]
  /** 空数组 = 原样可用；非空 = 已换成 `UNIVERSAL_DEFAULT_WORKFLOW` */
  reasons: WorkflowFallbackReason[]
}

const REASON_LABELS: Record<WorkflowFallbackReason, string> = {
  empty: '没有可用的工作流条目',
  'no-entry': '没有入口角色（is_entry）',
  'dangling-handoff': '交接目标指向不存在的角色',
  'missing-agent-doc': '入口角色的 agent 定义文件已不存在',
}

/** 降级原因 → 人读文本（拼进通知） */
export function describeWorkflowFallback(
  reasons: readonly WorkflowFallbackReason[],
): string {
  return reasons.map((reason) => REASON_LABELS[reason]).join('；')
}

/**
 * 判定并（按需）替换 workflow。
 *
 * 四条触发条件互不排斥，全部记录，便于用户一次看清要修什么。
 */
export function resolveWorkflow(input: ResolveWorkflowInput): ResolveWorkflowResult {
  const roles = input.roles
  const reasons: WorkflowFallbackReason[] = []

  if (roles.length === 0) reasons.push('empty')

  const entry = roles.find((role) => role.isEntry)
  if (roles.length > 0 && entry === undefined) reasons.push('no-entry')

  const names = new Set(roles.map((role) => role.role))
  const dangling = roles.some((role) => role.handsOffTo.some((next) => !names.has(next)))
  if (dangling) reasons.push('dangling-handoff')

  // `.md` 只查入口角色；通用默认角色不需要角色块，查它会把正确状态误判成缺失。
  if (
    input.hasAgentDoc !== undefined &&
    entry !== undefined &&
    entry.role !== UNIVERSAL_DEFAULT_WORKFLOW.role &&
    !input.hasAgentDoc(entry.role)
  ) {
    reasons.push('missing-agent-doc')
  }

  if (reasons.length === 0) return { workflow: [...roles], reasons }
  return { workflow: [cloneUniversalDefaultWorkflow()], reasons }
}

/**
 * 该条目是否是初始化占位。
 *
 * 识别优先用稳定标记（`extra.bootstrap === true`，2026-11-29 起写入），
 * 其次是固定标题，最后才回退到「`expected_output` 等于当前剧本」——
 * 剧本改了之后旧库里存着的条目只能靠前两个认出来。
 */
export function isBootstrapPlaceholderWorkflow(
  entry: Pick<MemoryEntry, 'extra'> & { title?: string | null },
): boolean {
  if (entry.extra['bootstrap'] === true) return true
  if (entry.title === BOOTSTRAP_WORKFLOW_TITLE) return true
  return entry.extra['expected_output'] === BOOTSTRAP_SCRIPT
}

/**
 * 用**当前**剧本重写初始化占位（`supersede` 同 key，历史留档）。
 *
 * 剧本变过之后，旧任务里存着的旧剧本必须跟上，否则新开的初始化任务会继续跑旧流程。
 */
export function buildBootstrapWorkflowOp(input: {
  entryKey: string
  sourceRef: SourceRef
}): MemoryOp {
  return {
    op: 'supersede',
    bucket: 'workflow',
    entry_key: input.entryKey,
    title: BOOTSTRAP_WORKFLOW_TITLE,
    body: '初始化任务期间使用的占位角色，待用户确认后由归纳替换',
    extra: {
      role: input.entryKey,
      is_entry: true,
      bootstrap: true,
      expected_output: BOOTSTRAP_SCRIPT,
      hands_off_to: [input.entryKey],
      max_reject_rounds: 0,
    },
    reason: '初始化剧本已更新，占位条目随当前剧本重写',
    source_ref: input.sourceRef,
  }
}

/**
 * 把初始化占位换成通用默认（`supersede` 同 key，历史留档）。
 *
 * 只在**普通任务**建单时调用：初始化任务自身必须保留剧本。
 */
export function buildUniversalDefaultWorkflowOp(input: {
  entryKey: string
  sourceRef: SourceRef
}): MemoryOp {
  const def = cloneUniversalDefaultWorkflow()
  return {
    op: 'supersede',
    bucket: 'workflow',
    entry_key: input.entryKey,
    title: '单工位默认流程',
    body: '用户未定义真实工作流时的默认：一个工人可多轮继续，也可随时结单',
    extra: {
      role: def.role,
      is_entry: def.isEntry,
      expected_output: def.expectedOutput,
      hands_off_to: def.handsOffTo,
      max_reject_rounds: def.maxRejectRounds,
    },
    reason: '初始化占位已由默认单角色流程取代',
    source_ref: input.sourceRef,
  }
}
