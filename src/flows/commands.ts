/**
 * 斜杠指令的控制面解析（docs/orchestration.md §4）。
 *
 * 纯函数：不读配置、不发消息、不调 LLM。
 * 命中即由 `inbound.ts` 短路，不进 router / planner / harness 队列。
 */

export type CommandScope = 'project' | 'task' | 'any'

/** 作用域的中文说法（`/help` 与面板 `/help` 页共用，避免两套口径） */
export const COMMAND_SCOPE_LABELS: Readonly<Record<CommandScope, string>> = {
  project: '项目级（话题内外都能用）',
  task: '任务内（必须在任务话题里发）',
  any: '任意',
}

export interface CommandSpec {
  name: string
  /** 等价叫法（如 `/回退`、`/撤回` 都落到 `/undo`）；解析时归一为 `name` */
  aliases?: readonly string[]
  scope: CommandScope
  description: string
  /** 参数部分（不含指令名），如 `[plain|hard|all] [purge]`；缺省表示不带参数 */
  usage?: string
  /** 使用上的坑 / 已知缺陷，`/help` 原文带出 */
  note?: string
}

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: 'stop',
    scope: 'task',
    description: '停止本轮输出：立刻停住生成/思考，不撤回已发消息、不回退文件',
  },
  {
    name: 'undo',
    aliases: ['回退', '撤回'],
    scope: 'task',
    description: '撤回输出：中止并回退本轮，还原文件、撤回本轮飞书消息，然后提示你重新发送',
  },
  {
    name: 'submit',
    scope: 'task',
    description:
      '发送合并卡片；点卡片上的「批准合并」后，改动合并回原仓库。合并后临时工作区会保留，任务仍可继续对话。',
  },
  {
    name: 'reset',
    scope: 'task',
    usage: '[plain|hard|all] [purge]',
    description: '重开任务（换新会话；all 清已确认事实，purge 再清偏离模式）',
  },
  {
    name: 'delete',
    aliases: ['删除'],
    scope: 'task',
    description: '删除并清理临时工作区（不可撤销）。任务彻底结束、无法继续对话。',
  },
  { name: 'reinit', scope: 'task', description: '重置初始化状态，下一条消息重新进入初始化' },
  {
    name: 'status',
    scope: 'task',
    description: '章程 + 运行时（在跑/空闲）+ 最近一轮 + 最近交接是否已播报',
  },
  { name: 'help', scope: 'any', description: '指令清单' },
  { name: 'perms', scope: 'project', description: '飞书权限预检' },
  { name: 'outbox', scope: 'project', description: '出站队列积压' },
  {
    name: 'verbose',
    scope: 'task',
    usage: 'on|off',
    description: '临时覆盖播报详细度（on 完整 / off 精简），不写配置',
  },
  {
    name: 'default',
    scope: 'any',
    usage: '[这一轮要做的事]',
    description:
      '本任务改用默认单角色工作流（跳过项目自定义工作流）；后面的文字作为这一轮输入。话题内改当前任务，话题外新建任务',
  },
]

export interface ParsedCommand {
  name: string
  args: string[]
  /** 指令名之后的原文（保留内部空格；`/stop`、`/undo` 这类无参指令为空串） */
  rest: string
  raw: string
}

/** 去掉 `/stop@bot` 这类 @ 后缀（通信层已剥离占位符，但手工输入可能带） */
function stripMention(token: string): string {
  const at = token.indexOf('@')
  return at >= 0 ? token.slice(0, at) : token
}

/**
 * 非 `/` 开头返回 undefined（表示「不是指令」）。
 *
 * `rest` 保留指令名之后的**原文**（含内部换行与空格）：`/default 请算 1+1`
 * 的 `args` 是 `['请算', '1+1']`，但投递给工人的必须是原文，不能重新拼。
 */
export function parseCommand(text: string): ParsedCommand | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return undefined
  const raw = trimmed
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed.slice(1))
  if (!match) return undefined
  const head = match[1]!
  const rest = (match[2] ?? '').trim()
  return {
    name: stripMention(head).toLowerCase(),
    args: rest ? rest.split(/\s+/).filter(Boolean) : [],
    rest,
    raw,
  }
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
 * 旧指令名的兼容映射（只做解析，不列进 `/help`）。
 *
 * 「驳回」已改名为「删除」、`/force-settle` 改名为 `/submit`；老用户输入旧名时
 * 照常落到新指令，不因为改名就让老习惯失效。
 */
const LEGACY_COMMAND_ALIASES: Readonly<Record<string, string>> = {
  reject: 'delete',
  驳回: 'delete',
  'force-settle': 'submit',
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
  const canonical = LEGACY_COMMAND_ALIASES[cmd.name] ?? cmd.name
  const spec = COMMANDS.find(
    (item) => item.name === canonical || item.aliases?.includes(canonical),
  )
  if (!spec) return { kind: 'unknown', cmd }
  if (spec.scope === 'task' && !ctx.hasTask) {
    return { kind: 'scope-violation', cmd, spec }
  }
  // 别名归一为正式指令名：下游（`handleCommand`）只认 `switch` 里的那一套
  return { kind: 'ok', cmd: { ...cmd, name: spec.name }, spec }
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

/** `/help` 正文（话题内外同一条；纯文本，不加 Markdown 表格） */
export function helpText(): string {
  const scopeLegend = '作用域：project = 项目级（话题内外都能用）· task = 任务内（在任务话题里发）· any = 任意'
  return [
    '可用指令：',
    ...COMMANDS.map((c) => {
      const signature = c.usage ? `/${c.name} ${c.usage}` : `/${c.name}`
      const alias = c.aliases?.length
        ? `（别名 ${c.aliases.map((item) => `/${item}`).join('、')}）`
        : ''
      const note = c.note ? `\n   ⚠ ${c.note}` : ''
      return `${signature}${alias} — ${c.description}（${c.scope}）${note}`
    }),
    '',
    scopeLegend,
  ].join('\n')
}
