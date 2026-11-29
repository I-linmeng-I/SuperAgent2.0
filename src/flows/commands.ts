/**
 * 斜杠指令的控制面解析（docs/orchestration.md §4）。
 *
 * 纯函数：不读配置、不发消息、不调 LLM。
 * 命中即由 `inbound.ts` 短路，不进 router / planner / harness 队列。
 */

export type CommandScope = 'project' | 'task' | 'any'

export interface CommandSpec {
  name: string
  scope: CommandScope
  description: string
}

export const COMMANDS: readonly CommandSpec[] = [
  { name: 'stop', scope: 'task', description: '中止并回退到本轮开始前' },
  { name: 'reset', scope: 'task', description: '重开任务（plain | hard | all）' },
  { name: 'reinit', scope: 'task', description: '重置初始化状态，下一条消息重新进入初始化' },
  { name: 'status', scope: 'any', description: '阶段 / 当前棒 / 计数器 / 未结事项' },
  { name: 'help', scope: 'any', description: '指令清单' },
  { name: 'perms', scope: 'project', description: '飞书权限预检' },
  { name: 'outbox', scope: 'project', description: '出站队列积压' },
  { name: 'verbose', scope: 'task', description: '临时覆盖播报控制项 on | off' },
]

export interface ParsedCommand {
  name: string
  args: string[]
  raw: string
}

/** 去掉 `/stop@bot` 这类 @ 后缀（通信层已剥离占位符，但手工输入可能带） */
function stripMention(token: string): string {
  const at = token.indexOf('@')
  return at >= 0 ? token.slice(0, at) : token
}

/** 非 `/` 开头返回 undefined（表示「不是指令」） */
export function parseCommand(text: string): ParsedCommand | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return undefined
  const raw = trimmed
  const parts = trimmed.slice(1).split(/\s+/).filter(Boolean)
  const head = parts[0]
  if (!head) return undefined
  return { name: stripMention(head).toLowerCase(), args: parts.slice(1), raw }
}

export type CommandResolution =
  | { kind: 'ok'; cmd: ParsedCommand; spec: CommandSpec }
  | { kind: 'unknown'; cmd: ParsedCommand }
  | { kind: 'scope-violation'; cmd: ParsedCommand; spec: CommandSpec }

export interface CommandContext {
  /** 当前消息是否落在已绑定话题内（有 taskId） */
  hasTask: boolean
}

/**
 * 查表并校验作用域。
 *
 * `task` 指令在话题外发 → `scope-violation`（回一行提示，不猜目标任务）；
 * `project` 指令话题内外都能用。
 */
export function resolveCommand(
  text: string,
  ctx: CommandContext,
): CommandResolution | undefined {
  const cmd = parseCommand(text)
  if (!cmd) return undefined
  const spec = COMMANDS.find((item) => item.name === cmd.name)
  if (!spec) return { kind: 'unknown', cmd }
  if (spec.scope === 'task' && !ctx.hasTask) {
    return { kind: 'scope-violation', cmd, spec }
  }
  return { kind: 'ok', cmd, spec }
}

export type ResetTier = 'plain' | 'hard' | 'all'

export interface ResetRequest {
  tier: ResetTier
  /** `/reset all purge` 才清偏离模式 */
  purgeDeviationPatterns: boolean
}

/** 解析 `/reset [hard|all] [purge]` */
export function parseResetArgs(args: readonly string[]): ResetRequest {
  let tier: ResetTier = 'plain'
  let purge = false
  for (const arg of args) {
    const value = arg.toLowerCase()
    if (value === 'hard' || value === 'all' || value === 'plain') {
      tier = value
      continue
    }
    if (value === 'purge') purge = true
  }
  return { tier, purgeDeviationPatterns: purge }
}

export function helpText(): string {
  return [
    '可用指令：',
    ...COMMANDS.map((c) => `/${c.name} — ${c.description}（${c.scope}）`),
  ].join('\n')
}
