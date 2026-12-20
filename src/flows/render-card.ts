/**
 * 飞书播报卡片的排版层（纯函数，无 IO、无状态）。
 *
 * 为什么要单独一层：**排版决定读不读得下去**。工人原样输出时，改动量、验证
 * 证据、结论全混在一段文字里，用户得逐行找。这里把内容固定成固定顺序、固定
 * 样式，剩下的只由数据决定：
 *
 *   工人正文 → 本轮修改 → 验证 → 待办 → 风险 → 判定
 *
 * 其中**只有工人正文是散文**：本轮修改来自 git、验证来自门禁执行、待办与风险
 * 来自 `status.json`。凡是固定格式的都由代码渲染，工人不必记前缀也不必修措辞。
 *
 * 硬约束（都来自真机试出来的）：
 * - 飞书 CardKit 2.0 **不支持 `<span style>`**，也不支持 hex 色码，只认
 *   `<font color='枚举值'>`（`green` / `red` / `orange` / `grey`，自动适配深浅主题）。
 * - 裸 HTML 行会被 Markdown 合并成一段，所以每行前面必须带 `- ` 之类的块标记。
 * - 代码块内不着色，所以「结论」必须放在代码块**外面**。
 * - 行数统计只信 git，**不让模型自己数**。
 */

import type { ContextUsage } from '../agents/runtime.js'
import type { TaskDecision, Verdict } from '../agents/decision.js'
import type { PermissionCheckResult } from '../domain/channel-status.js'
import type { FileChangeStat } from '../git/index.js'
import type { GateOutcome, GateResultSummary } from './gate.js'

/** 播报配色（飞书 CardKit 2.0 官方颜色枚举，浅色/深色主题自动适配） */
export const CARD_COLORS = {
  /** 新增 / 全通过 / 判定通过 */
  added: 'green',
  /** 删除 / 失败 / 全没过 / 驳回 */
  removed: 'red',
  /** 风险 / 部分通过 / 警告 / 待确认 */
  warn: 'orange',
  /** 无风险 / 辅助信息 */
  muted: 'grey',
} as const

/** 判定词中文化：卡片面向用户，不出现 `PASS` / `REJECT` 这类内部枚举 */
export const VERDICT_CN: Record<Verdict, string> = {
  PASS: '通过',
  REJECT: '驳回',
  UNCERTAIN: '待你确认',
  RESTART: '重做',
}

/** 命令验证只保留最后这么多行输出 */
export const COMMAND_OUTPUT_MAX_LINES = 25

/** 命令条数达到这个数才「每条命令一个子面板」；只有一条时再套一层纯属多一次点击 */
export const COMMAND_PANEL_MIN = 2

const FENCE = '```'
const SECTION_SEPARATOR = '\n\n---\n\n'
/** 代码自有的几节要插在这些小节**之前**，保证「正文 → 修改 → 验证 → 进度/风险」顺序 */
const INSERT_BEFORE_HEADINGS = [
  '# 任务进度',
  '## 任务进度',
  '# 待办',
  '## 待办',
  '# 风险',
  '## 风险',
  '# 进度与判定',
  '## 进度与判定',
  '# 本轮修改',
  '## 本轮修改',
] as const

function paint(color: string, text: string): string {
  return `<font color='${color}'>${text}</font>`
}

/**
 * 着色开关：`enabled` 为 `false` 时退化成纯文本。
 *
 * CardKit 2.0 卡片（播报卡、合并审批卡、基线清理卡）都吃 `<font color='枚举'>`；
 * 仅在纯文本或测试关着色时传 `false`。
 */
function paintOr(enabled: boolean, color: string, text: string): string {
  return enabled ? paint(color, text) : text
}

/** 取文本最后 `max` 行（去尾部空行；超长则截尾，保留最贴结论的部分） */
export function tailLines(text: string, max = COMMAND_OUTPUT_MAX_LINES): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()
  return lines.length <= max ? lines : lines.slice(-max)
}

/** 路径拆成「文件名 + 目录（带尾斜杠）」，根目录返回空串 */
export function splitPath(path: string): { name: string; dir: string } {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  if (index < 0) return { name: normalized, dir: '' }
  return { name: normalized.slice(index + 1), dir: `${normalized.slice(0, index)}/` }
}

/** 从工人正文里抽出「文件名 → 一句话简介」映射（抽不到就当没有） */
export function extractFileSummaries(body: string): Map<string, string> {
  const summaries = new Map<string, string>()
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\*\*(.+?)\*\*/.exec(lines[index]?.trim() ?? '')
    if (!match) continue
    const name = match[1]?.trim()
    if (!name) continue
    // 简介是紧随其后的 blockquote 行（允许中间夹空行）
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const candidate = lines[cursor]?.trim() ?? ''
      if (candidate === '') continue
      if (candidate.startsWith('>')) {
        summaries.set(name, candidate.replace(/^>\s*/, '').trim())
      }
      break
    }
  }
  return summaries
}

/** 删掉工人自己写的某个 `# / ## 小节`（代码要重新渲染同一节） */
export function stripSection(body: string, title: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === `# ${title}` || trimmed === `## ${title}`) {
      skipping = true
      continue
    }
    if (skipping && /^#{1,2}\s/.test(line)) skipping = false
    if (!skipping) out.push(line)
  }
  while (out.length > 0 && out[out.length - 1]?.trim() === '') out.pop()
  return out.join('\n')
}

/** 把 `block` 插到第一个命中的小节标题之前；没有命中则追加到末尾 */
export function insertBeforeSections(body: string, block: string, headings: readonly string[]): string {
  if (!block.trim()) return body
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const index = lines.findIndex((line) => headings.includes(line.trim()))
  if (index < 0) {
    return body.trim() ? `${body.trim()}${SECTION_SEPARATOR}${block}` : block
  }
  const before = lines.slice(0, index).join('\n').trim()
  const after = lines.slice(index).join('\n').trim()
  return [before, block, after].filter((part) => part !== '').join(SECTION_SEPARATOR)
}

/**
 * 一行改动量：`- **名字** \`目录/\` +N −M`（前导 `- ` 是列表标记，缺了会被并进上一段）。
 *
 * `color` 默认 `true`（合并卡）；播报卡传 `false`，理由见 `paintOr`。
 */
export function renderFileLine(
  file: FileChangeStat,
  summary?: string,
  color = true,
): string[] {
  const { name, dir } = splitPath(file.path)
  const size = file.binary
    ? paintOr(color, CARD_COLORS.warn, '二进制')
    : [
        paintOr(color, CARD_COLORS.added, `+${file.insertions}`),
        paintOr(color, CARD_COLORS.removed, `−${file.deletions}`),
      ].join(' ')
  const head = [dir ? `**${name}** \`${dir}\`` : `**${name}**`, size].join(' ')
  const lines = [`- ${head}`]
  if (summary) {
    lines.push('', `> ${summary}`)
  }
  return lines
}

/** `61234` → `61.2K`；小数字原样，避免 `0.4K` 这种读不出来的写法；百万级用 `M`。 */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0'
  if (value < 1000) return String(Math.round(value))
  if (value >= 1_000_000) {
    const millions = value / 1_000_000
    return `${millions >= 100 ? Math.round(millions) : millions.toFixed(1).replace(/\.0$/, '')}M`
  }
  const thousands = value / 1000
  return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/, '')}K`
}

/**
 * 上下文余量一行（播报卡末尾）。
 *
 * 数字全部来自执行层上报，**不估算**：
 * - 用量与窗口都有 → `已用/上限（已用 x%，剩 y）· 建议`；
 * - 只报用量、窗口未知（如 Codex 用第三方模型且没在设置里填窗口）→ 仍出一行
 *   「已用 X 令牌（窗口未知）」并提醒去设置里补窗口，而不是整行消失；
 * - 连用量都没报（或数量非法）→ 返回 `undefined`，这一节不出现。
 *
 * 余量低于 25% 时给出「建议合并后开新任务」—— 这正是用户判断要不要开新任务的依据。
 */
export function renderContextUsageLine(usage: ContextUsage): string | undefined {
  if (!Number.isFinite(usage.tokens)) return undefined
  const tokens = Math.max(0, usage.tokens)
  const limit = usage.limit
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
    return (
      `- 🧠 已用 ${formatTokenCount(tokens)} 个令牌（窗口未知）` +
      '· 去「设置 → 模型」给这个模型补上「上下文窗口」'
    )
  }
  const percent = Math.min(100, Math.max(0, Math.round((tokens / limit) * 100)))
  const remaining = Math.max(0, limit - tokens)
  // 刚开张时四舍五入会变成「已用 0%」，写成 `<1%` 才不会被误读成没用量
  const percentText = tokens > 0 && percent === 0 ? '<1%' : `${percent}%`
  const advice = percent >= 75 ? '建议合并后开新任务' : percent >= 50 ? '留意余量' : '还很宽裕'
  return (
    `- 🧠 ${formatTokenCount(tokens)}/${formatTokenCount(limit)} 个令牌` +
    `（已用 ${percentText}，剩 ${formatTokenCount(remaining)}）· ${advice}`
  )
}

/**
 * `本轮修改 · 21 个文件 +2006 −16`（带枚举着色）。
 *
 * 文件数和总改动量提到标题：一张卡动辄二十个文件，用户先看这两个数就知道要不要展开，
 * 不必靠肉眼数列表。
 */
export function changedFilesTitle(files: readonly FileChangeStat[], color = true): string {
  const insertions = files.reduce((sum, file) => sum + file.insertions, 0)
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0)
  const added = paintOr(color, CARD_COLORS.added, `+${insertions}`)
  const removed = paintOr(color, CARD_COLORS.removed, `−${deletions}`)
  return `本轮修改 · ${files.length} 个文件 ${added} ${removed}`
}

/**
 * `## 本轮修改`。
 *
 * 每文件两行：带色的 `+N −M` 一行，加一句简介引用块。**不给全量 diff** ——
 * 一次几千行的 diff 在卡片里既刷不完也没人读，用户要的是「改了哪些、多大、
 * 干了什么」。
 */
export function renderChangedFiles(
  files: readonly FileChangeStat[],
  summaries?: ReadonlyMap<string, string>,
  color = true,
): string | undefined {
  if (files.length === 0) return undefined
  const lines = [`# ${changedFilesTitle(files, color)}`]
  for (const file of files) {
    const { name } = splitPath(file.path)
    const summary = summaries?.get(name) ?? summaries?.get(file.path)
    lines.push('', ...renderFileLine(file, summary, color))
  }
  return lines.join('\n')
}

const COLLAPSIBLE_ICON = { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' }
const DEFAULT_COLLAPSIBLE_HEADINGS: readonly string[] = [
  '# 本轮修改',
  '## 文件验证',
  '## 命令验证',
]

/** 把小节标题行转成折叠面板标题：去掉前导 `#`/`##`，并把首个主题词加粗 */
function formatCollapsibleTitle(headingLine: string): string {
  const plain = headingLine.replace(/^#{1,3}\s+/, '').trim()
  const match = /^(\S+)([\s\S]*)$/.exec(plain)
  if (!match) return plain
  return `**${match[1]}**${match[2]}`
}

/** 验证节标题含 `（passed/total）` 且存在未通过项时默认展开，其余默认收起 */
function shouldExpandPanel(headingLine: string): boolean {
  const match = /（(\d+)\/(\d+)）/.exec(headingLine)
  if (!match) return false
  const passed = Number(match[1])
  const total = Number(match[2])
  return total > 0 && passed < total
}

/**
 * 命令验证里每条命令的子面板：明细中以 `### <图标> **\`命令\`**` 起头的一节。
 *
 * 只有「命令验证」这一节会产出三级标题（由 `renderVerify` 生成），其余折叠小节的
 * 明细里没有；所以这里扫到 `### ` 一定是命令子面板。
 */
const SUB_PANEL_HEADING = /^###\s+/

/** 失败子面板默认展开：用户打开「命令验证」就是要找没通过的那条，其余收起免得翻半天 */
function isFailedSubPanel(heading: string): boolean {
  return heading.startsWith(paint(CARD_COLORS.removed, '✘')) || heading.startsWith('✘')
}

/** 把一节明细按 `### ` 标题拆成嵌套折叠面板；没有三级标题则返回 `undefined`（保持原样渲染） */
function buildSubPanels(detail: string): Record<string, unknown>[] | undefined {
  const lines = detail.split('\n')
  const starts: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (SUB_PANEL_HEADING.test(lines[index] ?? '')) starts.push(index)
  }
  if (starts.length === 0) return undefined

  const elements: Record<string, unknown>[] = []
  const lead = lines.slice(0, starts[0]).join('\n').trim()
  if (lead) elements.push({ tag: 'markdown', content: lead })
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]!
    const end = index + 1 < starts.length ? starts[index + 1]! : lines.length
    const heading = (lines[start] ?? '').replace(SUB_PANEL_HEADING, '').trim()
    const body = lines.slice(start + 1, end).join('\n').trim()
    elements.push({
      tag: 'collapsible_panel',
      expanded: isFailedSubPanel(heading),
      header: {
        title: { tag: 'markdown', content: heading },
        vertical_align: 'center',
        icon: COLLAPSIBLE_ICON,
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '5px' },
      vertical_spacing: '4px',
      padding: '6px 8px 6px 8px',
      elements: [{ tag: 'markdown', content: body }],
    })
  }
  return elements
}

/**
 * 正文 → 卡片元素数组。命中小节标题的节折成折叠面板，其余原样。
 *
 * 默认折叠「本轮修改」「文件验证」「命令验证」三节：
 * - 「本轮修改」始终默认收起；
 * - 验证节全通过默认收起，只要有失败项（`passed < total`）自动展开；
 * - 相邻两个折叠面板之间不插 `hr`（面板自带边框，连排更紧凑）；
 * - 「命令验证」里有两条以上命令时，明细再按 `### ` 标题拆成**嵌套折叠面板**，
 *   每条命令一个子面板、失败的那条默认展开（见 `buildSubPanels`）。
 */
export function renderBodyElements(
  body: string,
  collapsibleHeadings: string | readonly string[] = DEFAULT_COLLAPSIBLE_HEADINGS,
): Record<string, unknown>[] {
  const headings =
    typeof collapsibleHeadings === 'string' ? [collapsibleHeadings] : collapsibleHeadings
  const sections = body
    .split(SECTION_SEPARATOR)
    .map((section) => section.trim())
    .filter((section) => section !== '')

  const elements: Record<string, unknown>[] = []
  let prevWasCollapsible = false

  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]!
    const [first = '', ...rest] = section.split('\n')
    const detail = rest.join('\n').trim()
    const isCollapsible =
      detail !== '' && headings.some((prefix) => first.startsWith(prefix))

    const prevSection = index > 0 ? sections[index - 1] : undefined
    const isRiskAfterProgress =
      first.startsWith('## 风险') && (prevSection?.startsWith('## 任务进度') ?? false)
    const isAfterVerdict = prevSection?.startsWith('**planner 判定：') ?? false

    // 切分点就是正文里的 `---`；补回 hr，但相邻折叠面板之间、「任务进度 → 风险」之间、以及「planner 判定」下方不插 hr
    if (index > 0 && !(prevWasCollapsible && isCollapsible) && !isRiskAfterProgress && !isAfterVerdict) {
      elements.push({ tag: 'hr' })
    }

    if (!isCollapsible) {
      elements.push({ tag: 'markdown', content: section })
      prevWasCollapsible = false
      continue
    }

    elements.push({
      tag: 'collapsible_panel',
      expanded: shouldExpandPanel(first),
      header: {
        title: { tag: 'markdown', content: formatCollapsibleTitle(first) },
        vertical_align: 'center',
        icon: COLLAPSIBLE_ICON,
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '5px' },
      vertical_spacing: '8px',
      padding: '8px 8px 8px 8px',
      elements: buildSubPanels(detail) ?? [{ tag: 'markdown', content: detail }],
    })
    prevWasCollapsible = true
  }

  return elements
}

/** 验证通过比例角标：全通过绿、部分通过橙、全没过红 */
function verifyRatioBadge(passed: number, total: number, color: boolean): string {
  const badgeColor =
    passed === total
      ? CARD_COLORS.added
      : passed === 0
        ? CARD_COLORS.removed
        : CARD_COLORS.warn
  return paintOr(color, badgeColor, `（${passed}/${total}）`)
}

function renderOutcomeConclusion(outcome: GateOutcome, color = true): string {
  if (outcome.ok) {
    const code = outcome.exitCode === undefined ? '0' : String(outcome.exitCode)
    return `- ${paintOr(color, CARD_COLORS.added, `✔ 通过（exit ${code}）`)}`
  }
  if (outcome.timedOut) return `- ${paintOr(color, CARD_COLORS.removed, '✘ 超时')}`
  const code = outcome.exitCode === undefined || outcome.exitCode === null ? '未知' : String(outcome.exitCode)
  return `- ${paintOr(color, CARD_COLORS.removed, `✘ 失败（exit ${code}）`)}`
}

/** 命令子面板的标题：`<font color='green'>✔</font> **\`npm test\`**`（图标着色 + 指令代码） */
function renderCommandPanelTitle(outcome: GateOutcome, color: boolean): string {
  const icon = outcome.ok ? '✔' : '✘'
  const iconColor = outcome.ok ? CARD_COLORS.added : CARD_COLORS.removed
  const command = outcome.command ? `\`${outcome.command}\`` : '（未指定指令）'
  return `${paintOr(color, iconColor, icon)} **${command}**`
}

function renderCommandOutcome(outcome: GateOutcome, color = true, asPanel = false): string {
  const parts: string[] = []
  // 多条命令时每条单独成一个子面板（标题即指令）；只有一条时保留原来的「验证指令」行
  if (asPanel) {
    parts.push(`### ${renderCommandPanelTitle(outcome, color)}`)
  } else if (outcome.command) {
    parts.push(`**验证指令：\`${outcome.command}\`**`)
  }
  // 无输出的 gate（例如 tsc 通过时一句话不说）不生成空代码块
  const tail = outcome.outputTail ? tailLines(outcome.outputTail) : []
  if (tail.length > 0) {
    parts.push([FENCE + 'cmd', ...tail, FENCE].join('\n'))
  }
  parts.push(renderOutcomeConclusion(outcome, color))
  return parts.join('\n\n')
}

/**
 * 验证节：`### 文件验证` / `### 改动范围` / `### 命令验证` 三个子节，
 * **不套 `## 验证` 总标题**（多一层标题在飞书里看不出层级，只多一条分隔线和一次视觉跳级）。
 *
 * 标题带通过比例（`（passed/total）`）与三色状态，折成独立折叠面板后一眼可知
 * 全过/部分过/全没过；有失败项时由 `renderBodyElements` 自动展开。
 *
 * `### 改动范围` 对应 `git_diff`：范围检查失败时**必须把越界的文件名摆出来** ——
 * 它曾经完全不进卡片，于是「门禁 C5 fail」在卡面上毫无痕迹，用户只看到一片绿
 * 却被要求人工介入（`t-mxjwycc5-001` 实机如此）。
 *
 * 「命令验证」里有两条以上命令时，每条命令再折成一个**嵌套子面板**（标题即指令，
 * 失败的那条默认展开）—— 命令一多，用户不必展开整节再逐行翻找报错的那条。
 */
export function renderVerify(outcomes: readonly GateOutcome[], color = true): string | undefined {
  const files = outcomes.filter((outcome) => outcome.type === 'file_exists')
  const ranges = outcomes.filter((outcome) => outcome.type === 'git_diff')
  const commands = outcomes.filter((outcome) => outcome.type === 'command_pass')
  if (files.length === 0 && ranges.length === 0 && commands.length === 0) return undefined

  const parts: string[] = []
  if (files.length > 0) {
    const passed = files.filter((outcome) => outcome.ok).length
    const lines = [`## 文件验证 ${verifyRatioBadge(passed, files.length, color)}`]
    for (const outcome of files) {
      const mark = outcome.ok
        ? paintOr(color, CARD_COLORS.added, '✔')
        : paintOr(color, CARD_COLORS.removed, '✘')
      lines.push(`- ${mark} \`${outcome.path ?? '(未指定路径)'}\``)
    }
    parts.push(lines.join('\n'))
  }
  if (ranges.length > 0) {
    const passed = ranges.filter((outcome) => outcome.ok).length
    const lines = [`## 改动范围 ${verifyRatioBadge(passed, ranges.length, color)}`]
    for (const outcome of ranges) {
      if (outcome.ok) {
        lines.push(`- ${paintOr(color, CARD_COLORS.added, '✔')} 改动都在允许范围内`)
        continue
      }
      const files = (outcome.violations ?? []).map((file) => `\`${file}\``).join('、')
      lines.push(
        `- ${paintOr(color, CARD_COLORS.removed, '✘')} 有改动不在允许范围内：${files || '（未列出文件）'}`,
      )
    }
    parts.push(lines.join('\n'))
  }
  if (commands.length > 0) {
    const passed = commands.filter((outcome) => outcome.ok).length
    const asPanel = commands.length >= COMMAND_PANEL_MIN
    parts.push(
      [
        `## 命令验证 ${verifyRatioBadge(passed, commands.length, color)}`,
        ...commands.map((outcome) => renderCommandOutcome(outcome, color, asPanel)),
      ].join('\n\n'),
    )
  }
  return parts.join('\n\n---\n\n')
}

/** 冲突清单里的一行：有 git 统计就带上改动量，没有就只给文件名 */
function renderConflictLine(path: string, stat?: FileChangeStat, color = true): string {
  if (stat) return renderFileLine(stat, undefined, color)[0] ?? ''
  const { name, dir } = splitPath(path)
  return dir ? `- **${name}** \`${dir}\`` : `- **${name}**`
}

/** 把工人自述的多行说明整体包进引用块，避免其中一行把列表打断 */
function quoteBlock(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n')
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n')
}

/**
 * 合并审批卡的正文。
 *
 * 顺序固定：已完成 → 冲突（有则先讲）→ 本轮修改 → 验证 → 摘要。
 * 冲突块沿用 `## 本轮修改` 的同一套文件行，**逐条**列出工人动了哪个文件，
 * 而不是把 `conflict-resolution.md` 整段原文倒出来 —— 那段是散文，读不出改了哪几个文件。
 *
 * 标题、header 配色不在这里决定（header 由 `lark/` 套），本函数只产出正文。
 */
export function renderMergeCardBody(input: {
  taskId: string
  summary?: string
  changedFiles?: readonly FileChangeStat[]
  gates?: readonly GateOutcome[]
  /**
   * 文件名 → 一句话简介，来自 `changes.json`（工人显式声明）。
   *
   * **优先于 `workerText`**：文件是结构化数据，`workerText` 只是从工人正文里
   * 正则抽取的兜底（格式一偏就静默抽不到）。两个都没有时卡片只剩裸文件名。
   */
  fileSummaries?: ReadonlyMap<string, string>
  /** 工人最近一轮原文（兜底：只有在没有 `changes.json` 时才用） */
  workerText?: string
  conflictFiles?: readonly string[]
  /** 工人自述的冲突处理说明（`conflict-resolution.md`） */
  conflictNotes?: string
  /** 任务 worktree 的绝对路径（冲突块里直接摆出来，用户要进目录处理） */
  worktreePath?: string
  /** 合并前必须让用户知道的风险（例：回退失败会留半成品） */
  warnings?: readonly string[]
}): string {
  const parts: string[] = [
    `任务 \`${input.taskId}\` 已完成，请审核合并：批准只会把改动合入主线，不会删除临时工作区，任务仍可继续对话；彻底清理请用 /delete。`,
  ]
  // 风险排在最前面：用户要看完全卡才决定点哪个按钮，埋在末尾等于没说
  const warnings = input.warnings ?? []
  if (warnings.length > 0) {
    parts.push(warnings.map((text) => `**⚠️ ${text}**`).join('\n'))
  }
  const changedFiles = input.changedFiles ?? []
  const summaries =
    input.fileSummaries && input.fileSummaries.size > 0
      ? input.fileSummaries
      : input.workerText
        ? extractFileSummaries(input.workerText)
        : undefined

  const conflictFiles = input.conflictFiles ?? []
  if (conflictFiles.length > 0) {
    const notes = input.conflictNotes?.trim() ?? ''
    // 有说明 = 工人动过手；没说明 = 工人没碰。不写「已解决」：合并预演仍是冲突，
    // 说「已解决」等于替工人背书。没说明时不要叫用户进目录处理，直接指向「批准合并」。
    const head = notes
      ? '**⚠️ 存在冲突：原仓库文件与任务工作区冲突（工人已处理冲突，需在任务工作区复核）：**'
      : '**⚠️ 存在冲突：原仓库文件与任务工作区冲突。请点击「批准合并」让工人先自动修复，完成后会再次询问是否合并：**'
    const stats = new Map(changedFiles.map((file) => [file.path, file]))
    const lines = [head]
    // 冲突要在目录里处理：路径直接摆在冲突块里，不另起一段
    if (input.worktreePath) lines.push(`\`${input.worktreePath}\``)
    for (const path of conflictFiles) {
      lines.push(renderConflictLine(path, stats.get(path)))
    }
    if (notes) lines.push('', quoteBlock(notes))
    parts.push(lines.join('\n'))
  }

  const changed = renderChangedFiles(changedFiles, summaries)
  if (changed) parts.push(changed)

  const verify = renderVerify(input.gates ?? [])
  if (verify) parts.push(verify)

  const summary = input.summary?.trim() ?? ''
  if (summary) parts.push(`**摘要**：\n${summary}`)

  return parts.join(SECTION_SEPARATOR)
}

/**
 * 「基线工作区待处理」卡的正文。
 *
 * 与合并卡不同，这张卡不是审批：它只讲清楚「谁挡住了合并」和两个自助选项 ——
 * 只贴 git 原文等于把问题丢回给用户，用户要的是「我该点哪个」。
 */
export function renderBaselineCardBody(input: {
  files: readonly string[]
  detail?: string
}): string {
  const list =
    input.files.length > 0
      ? input.files.map((path) => `- \`${path}\``).join('\n')
      : '- （git 未列出文件）'
  const parts = [
    '**⚠️ 这次合并没有执行：原仓库工作区有未提交改动**（不是代码冲突）。',
    `# 会被覆盖的改动 · ${input.files.length} 个文件\n\n${list}`,
    [
      '**请选择一个处理方式**：',
      '- **提交原仓库改动并合并**：先把这些改动提交到原仓库的分支，再合并本任务。',
      '- **丢弃原仓库改动并合并**：丢弃这些未提交改动（已跟踪文件），再合并本任务。未跟踪的新文件不会被删除。',
      '',
      '你也可以自己在原仓库目录里用git提交或丢弃这些改动，然后点「提交基线改动并合并」—— 工作区已经干净时会直接合并。',
    ].join('\n'),
  ]
  const detail = input.detail?.trim()
  if (detail) parts.push(`**git 原始报错**：\n\`\`\`\n${detail}\n\`\`\``)
  return parts.join(SECTION_SEPARATOR)
}

/**
 * 一行判定：`**planner 判定：<font color='red'>驳回</font>**` —— 违背 F1 · 打回 worker · 理由。
 *
 * 判定词中文化并按结果着色，**依据条款号、去向、偏离模式原文保留** —— 那三个是追溯用的
 * 坐标，翻译或省略会让后续无法定位。
 */
export function renderVerdict(
  decision: TaskDecision,
  entryAgent?: string,
  color = true,
): string {
  const label = VERDICT_CN[decision.verdict]
  const extras: string[] = []
  let verdictColor: string = CARD_COLORS.added

  switch (decision.verdict) {
    case 'PASS':
      verdictColor = CARD_COLORS.added
      extras.push(decision.to_agent ? `交给 ${decision.to_agent}` : '提议合并')
      break
    case 'REJECT':
      verdictColor = CARD_COLORS.removed
      extras.push(`违背 ${decision.cited_fact_ids.length > 0 ? decision.cited_fact_ids.join(',') : '无'}`)
      extras.push(`打回 ${decision.to_agent ?? '工人'}`)
      break
    case 'UNCERTAIN':
      verdictColor = CARD_COLORS.warn
      break
    case 'RESTART':
      verdictColor = CARD_COLORS.removed
      extras.push(`偏离：${decision.deviation_pattern ?? '未说明'}`)
      extras.push(`重开回 ${entryAgent ?? decision.to_agent ?? '入口角色'}`)
      break
  }

  const reason = decision.reason.trim()
  if (reason) extras.push(reason)
  const tail = extras.length > 0 ? ` —— ${extras.join(' · ')}` : ''
  return `**planner 判定：${paintOr(color, verdictColor, label)}**${tail}`
}

/**
 * `## 任务进度`：已完成的 `- [x]` 在前，未完成的 `- [ ]` 在后，全空则 `- [ ] 无`。
 *
 * `done` 来自任务级 `progress.json`（代码跨轮累积），`todos` 来自本轮
 * `status.json` 的 `todos`（工人只填字符串，前缀由这里加）。
 *
 * 之所以把两者合到一节：工人填的才是「这一轮」，用户要看的是「这个任务
 * 一共走到哪了」——分开摆会让已完成条目随轮次消失。空数组**照样出这一节**：
 * 卡片模板里它有固定位置，用户扫一眼就知道「还没有进展」，而不是怀疑工人漏写。
 */
export function renderProgress(done: readonly string[], todos: readonly string[]): string {
  const lines = ['## 任务进度', '']
  if (done.length === 0 && todos.length === 0) {
    lines.push('- ⬜ 无')
    return lines.join('\n')
  }
  for (const item of done) lines.push(`- ✅ ${item}`)
  for (const item of todos) lines.push(`- ⬜ ${item}`)
  return lines.join('\n')
}

/** `## 风险`：保持正文原色，每条 `- ⚠️ ...`，空则 `- ⚠️ 无`（同 `renderProgress` 的理由） */
export function renderRisks(risks: readonly string[]): string {
  const lines = ['## 风险', '']
  if (risks.length === 0) lines.push('- ⚠️ 无')
  else for (const risk of risks) lines.push(`- ⚠️ ${risk}`)
  return lines.join('\n')
}

/**
 * 整张播报卡：工人正文 → 本轮修改 → 验证 → 任务进度 → 风险 → 判定。
 *
 * 本轮修改 / 验证两节由代码生成（数据来自 git 与门禁执行），任务进度 / 风险
 * 同样由代码渲染（数据来自 `progress.json` 与 `status.json`）。工人写过的同名
 * 小节先删掉再重渲染 —— 同一份信息出现两次比不出现更糟。
 *
 * 文件简介的**优先级与合并卡同一口径**：`changes.json`（结构化）> 从工人正文
 * 正则抽取（兜底）。原来这里只有兜底，于是同一份 `changes.json` 在合并卡上有
 * 小字、在播报卡上却是裸文件名 —— 用户看到的两张卡不一致。
 */
export function renderHandoffCard(input: {
  body: string
  decision: TaskDecision
  gate?: GateResultSummary
  entryAgent?: string
  /** 文件名 → 一句话简介，来自 `changes.json`；优先于从 `body` 正则抽取 */
  fileSummaries?: ReadonlyMap<string, string>
  /** 已完成条目，来自 `progress.json`（跨轮累积）；缺省与空数组同义 */
  done?: readonly string[]
  /** 仍未完成条目，来自本轮 `status.json`；缺省与空数组同义 */
  todos?: readonly string[]
  /** 风险条目，来自 `status.json`；缺省与空数组同义（渲染成「无」） */
  risks?: readonly string[]
  /**
   * 本棒增量改动。提供时**只列这一棒**动过的文件（空数组 = 本棒没改文件，
   * 这一节不出现）；缺省才退回 `gate.changedFiles`（任务累计口径）。
   */
  roundChanges?: readonly FileChangeStat[]
  /** 本棒结束时的上下文占用；缺省不出现「上下文余量」一节 */
  contextUsage?: ContextUsage
}): string {
  const raw = input.body.replace(/\r\n/g, '\n').trim()
  const summaries =
    input.fileSummaries && input.fileSummaries.size > 0
      ? input.fileSummaries
      : extractFileSummaries(raw)
  // 这几节由代码重渲染，工人若还写了同名小节先剥掉（其余正文原样投递）
  let body = stripSection(raw, '本轮修改')
  body = stripSection(body, '任务进度')
  body = stripSection(body, '待办')
  body = stripSection(body, '风险')

  // 播报卡已迁为 CardKit 2.0 卡片，统一使用飞书颜色枚举着色
  // 顺序：工人正文 → 任务进度 / 风险 → planner 判定 → 本轮修改 / 验证（折叠区）→ 上下文余量
  const summaryBlock = [
    renderProgress(input.done ?? [], input.todos ?? []),
    renderRisks(input.risks ?? []),
  ]
    .filter((part): part is string => Boolean(part))
    .join(SECTION_SEPARATOR)

  const detailBlock = [
    // 本棒增量优先：用户要的是「这次回复改了什么」，前几棒的结果回看旧卡片即可
    renderChangedFiles(
      input.roundChanges ?? input.gate?.changedFiles ?? [],
      summaries,
      true,
    ),
    renderVerify(input.gate?.gates ?? [], true),
  ]
    .filter((part): part is string => Boolean(part))
    .join(SECTION_SEPARATOR)

  const usageLine =
    input.contextUsage === undefined ? undefined : renderContextUsageLine(input.contextUsage)

  const merged = insertBeforeSections(body, summaryBlock, INSERT_BEFORE_HEADINGS)
  return [
    merged,
    renderVerdict(input.decision, input.entryAgent, true),
    detailBlock || undefined,
    usageLine,
  ]
    .filter((part): part is string => part !== undefined && part.trim() !== '')
    .join(SECTION_SEPARATOR)
}

/* ------------------------------------------------------------------ *
 * 权限报告（`/perms` 与权限卡共用同一份正文）
 * ------------------------------------------------------------------ */

/**
 * 权限报告：**只列确实缺的条目**（必检 scope / 事件订阅 / 卡片回调）。
 *
 * 以前把 10 几条开通项全铺出来，用户一眼看不出该补哪条、还特别占地方；
 * 现在齐全时只回一句通过，缺时才按类别列缺失项。`error` 存在时没有条目状态，
 * 只讲失败原因与下一步。
 */
export function renderPermissionReport(result: PermissionCheckResult): string {
  if (result.error !== undefined) {
    return [
      '[权限不足] 连接不上飞书，暂时没法向飞书确认应用权限，为免中途卡住，你这条消息**未处理、未建任务**。',
      '👉 建议操作：先点卡片上的「重试」再试一次；如果连点两次还是不行，请把这条消息完整拿去问问怎么解决，或者检查应用凭据和网络。',
      `错误详情（反馈排查用）：飞书权限查询失败：${result.error}`,
    ].join('\n')
  }

  const missingRequired = result.missingRequired ?? []
  const missingEvents = result.missingEvents ?? []
  const missingCallbacks = result.missingCallbacks ?? []
  const missingTotal = missingRequired.length + missingEvents.length + missingCallbacks.length

  const unknown: string[] = []
  if (result.eventsChecked === false) unknown.push('事件订阅')
  if (result.callbacksChecked === false) unknown.push('卡片回调')

  const unknownLines = unknown.length
    ? [
        '',
        `⚠ 无法自动确认${unknown.join(' / ')}状态${
          result.subscriptionsError ? `（${result.subscriptionsError}）` : ''
        }。这不影响本次建任务，请自行到 飞书开放平台 → 事件与回调 核对。`,
      ]
    : []

  if (missingTotal === 0) {
    const optional = result.missingOptional ?? []
    return [
      unknown.length === 0
        ? `权限齐全：已开通 ${result.grantedScopes.length} 项必检权限，事件与卡片回调订阅也已确认。`
        : `权限齐全：已开通 ${result.grantedScopes.length} 项必检权限。`,
      ...(optional.length
        ? ['', `可选权限未开通（不影响使用）：${optional.map((item) => item.scope).join('、')}`]
        : []),
      ...unknownLines,
    ].join('\n')
  }

  const lines: string[] = []
  const parts: string[] = []
  if (missingRequired.length) parts.push(`**${missingRequired.length}** 项必检权限`)
  if (missingEvents.length) parts.push(`**${missingEvents.length}** 项事件订阅`)
  if (missingCallbacks.length) parts.push(`**${missingCallbacks.length}** 项卡片回调`)
  lines.push(
    `[权限不足] 飞书应用缺少 ${parts.join('、')}，这条消息**未处理、未建任务**。`,
    '',
  )

  const section = (
    title: string,
    items: Array<{ key: string; description: string }>,
  ): void => {
    if (items.length === 0) return
    lines.push(`${title}（缺 ${items.length} 项）：`)
    for (const item of items) {
      lines.push(`- [ ] \`${item.key}\` ${item.description}  ← 缺失`)
    }
    lines.push('')
  }

  section('必检权限', missingRequired.map((item) => ({ key: item.scope, description: item.description })))
  section('事件订阅', missingEvents.map((item) => ({ key: item.event, description: item.description })))
  section(
    '卡片回调订阅',
    missingCallbacks.map((item) => ({ key: item.event, description: item.description })),
  )

  lines.push(
    '请到 飞书开放平台 → 应用：权限在「权限管理」开通，事件与回调在「事件与回调」添加；把上面的缺失项**一次全部补好**（改完再回来，不必逐项刷新），然后点卡片上的「重试」。',
    ...unknownLines,
  )
  return lines.join('\n')
}
