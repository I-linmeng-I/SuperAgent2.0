/**
 * 执行层失败卡片构造器。
 * 设计见 docs/test/harness-boundaries.md §二。
 *
 * 边界：只负责「把失败信息渲染成 CardKit 2.0 卡片对象」，不发请求、不落盘。
 * 与 `buildMergeCard` 结构约定一致（schema 2.0 + config.summary + header + body.elements），
 * 但**独立实现**：语义不同（失败通知 vs 合并审批），按钮语义也不同。
 */

import {
  FAILURE_KIND_LABELS,
  type FailureKind,
} from '../harness/failures.js'

/** 卡片标题里任务标题的截断长度。 */
const TITLE_MAX_LENGTH = 20

/** 失败卡片构造入参。 */
export interface FailureCardInput {
  kind: FailureKind
  /** 任务标题，用于卡片标题。超长自动截断。 */
  title: string
  taskId: string
  projectId: string
  /** 触发角色名。 */
  role?: string
  /** 面向用户的原因描述。**不得**含堆栈、密钥、凭据。 */
  reason: string
  /** 技术细节，渲染进可折叠块。 */
  details?: FailureCardDetails
  /** 第几次尝试，从 1 开始。 */
  attemptNo: number
  /** 失败时间戳（毫秒）。 */
  at: number
  /** 重试幂等键。不提供时按 `taskId:attemptNo:epochSeconds` 生成。 */
  retryKey?: string
}

/** 技术细节。字段全部可选，仅渲染存在项。 */
export interface FailureCardDetails {
  errorType?: string
  errorCode?: string
  statusCode?: number
  url?: string
  elapsedMs?: number
  timeoutMs?: number
  /** provider 主机名（**不含**凭据段）。 */
  providerHost?: string
  /** 被拒的工具名。 */
  toolName?: string
  /** 构造期失败阶段标识。 */
  stage?: string
}

/** 截断到 `max` 个字符，超出补省略号。 */
function truncate(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max)}…`
}

/**
 * 抹掉 URL 里的凭据段（userinfo）与查询串。
 *
 * `https://user:pass@host/v1?key=x` → `https://host/v1`
 * 解析失败时返回 `undefined`，宁可不展示也不泄漏。
 */
export function redactUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return undefined
  }
}

/** 生成重试幂等键：`<taskId>:<attemptNo>:<epochSeconds>`。 */
export function makeRetryKey(taskId: string, attemptNo: number, at: number): string {
  return `${taskId}:${attemptNo}:${Math.floor(at / 1000)}`
}

/** 构造重试按钮回调载荷。 */
export function buildRetryPayload(input: {
  action: 'retry' | 'abandon'
  taskId: string
  projectId: string
  retryKey: string
}): Record<string, unknown> {
  return {
    action: input.action,
    taskId: input.taskId,
    projectId: input.projectId,
    retryKey: input.retryKey,
  }
}

/** 渲染技术细节为 markdown 行。全部字段缺失时返回 `undefined`。 */
function renderDetails(details: FailureCardDetails): string | undefined {
  const lines: string[] = []

  if (details.errorType) lines.push(`- 错误类型：\`${details.errorType}\``)
  if (details.errorCode) lines.push(`- 错误码：\`${details.errorCode}\``)
  if (details.statusCode !== undefined) lines.push(`- HTTP 状态：\`${details.statusCode}\``)
  if (details.url) {
    const safe = redactUrl(details.url)
    if (safe) lines.push(`- 地址：\`${safe}\``)
  }
  if (details.providerHost) lines.push(`- 服务主机：\`${details.providerHost}\``)
  if (details.elapsedMs !== undefined) lines.push(`- 耗时：\`${details.elapsedMs} ms\``)
  if (details.timeoutMs !== undefined) lines.push(`- 超时阈值：\`${details.timeoutMs} ms\``)
  if (details.toolName) lines.push(`- 工具：\`${details.toolName}\``)
  if (details.stage) lines.push(`- 失败阶段：\`${details.stage}\``)

  if (lines.length === 0) return undefined
  return lines.join('\n')
}

/**
 * 构造失败卡片。
 *
 * 结构（docs/test/harness-boundaries.md §二）：
 * - header：红色，标题 `<失败类别中文名> · <任务标题截断 20>`
 * - 正文块 1：任务（taskId / projectId / 角色）
 * - 正文块 2：原因
 * - 正文块 3：技术细节（可折叠，默认收起）
 * - 正文块 4：时间 + 尝试次数
 * - 按钮：重试（primary）/ 放弃（default）
 */
export function buildFailureCard(input: FailureCardInput): Record<string, unknown> {
  const retryKey = input.retryKey ?? makeRetryKey(input.taskId, input.attemptNo, input.at)
  const label = FAILURE_KIND_LABELS[input.kind]
  const title = `${label} · ${truncate(input.title, TITLE_MAX_LENGTH)}`

  const elements: Record<string, unknown>[] = []

  // 正文块 1：任务
  const taskLines = [`**任务**：\`${input.taskId}\``, `**项目**：\`${input.projectId}\``]
  if (input.role) taskLines.push(`**触发角色**：${input.role}`)
  elements.push({ tag: 'markdown', content: taskLines.join('\n') })

  // 正文块 2：原因
  elements.push({
    tag: 'markdown',
    content: `**原因**：\n${input.reason}`,
  })

  // 正文块 3：技术细节（可折叠，默认收起）
  const detailText = input.details ? renderDetails(input.details) : undefined
  if (detailText) {
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: { tag: 'markdown', content: '**技术细节**' },
        vertical_align: 'center',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '5px' },
      elements: [{ tag: 'markdown', content: detailText }],
    })
  }

  // 正文块 4：时间 + 尝试次数
  const iso = new Date(input.at).toISOString()
  elements.push({
    tag: 'markdown',
    content: `**时间**：\`${iso}\`\n**尝试次数**：第 ${input.attemptNo} 次`,
  })

  elements.push({ tag: 'hr' })

  // 按钮：重试（primary）/ 放弃（default）
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: 'small',
    columns: [
      {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '重试' },
            type: 'primary',
            behaviors: [
              {
                type: 'callback',
                value: buildRetryPayload({
                  action: 'retry',
                  taskId: input.taskId,
                  projectId: input.projectId,
                  retryKey,
                }),
              },
            ],
          },
        ],
      },
      {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '放弃' },
            type: 'default',
            behaviors: [
              {
                type: 'callback',
                value: buildRetryPayload({
                  action: 'abandon',
                  taskId: input.taskId,
                  projectId: input.projectId,
                  retryKey,
                }),
              },
            ],
          },
        ],
      },
    ],
  })

  return {
    schema: '2.0',
    config: {
      summary: { content: title },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      template: 'red',
    },
    body: { elements },
  }
}

/**
 * 构造「已重试成功」卡片：原地更新用，绿色，按钮置灰。
 *
 * 结构保持与失败卡片一致（同 `schema` / `config` / `header` / `body` 四段），
 * 仅换 `template`、标题与按钮状态，便于 `updateCard` 原地替换。
 */
export function buildRetrySuccessCard(input: {
  title: string
  taskId: string
  projectId: string
  at: number
  attemptNo: number
}): Record<string, unknown> {
  const title = `已重试成功 · ${truncate(input.title, TITLE_MAX_LENGTH)}`
  const iso = new Date(input.at).toISOString()

  return {
    schema: '2.0',
    config: {
      summary: { content: title },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      template: 'green',
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**任务**：\`${input.taskId}\``,
            `**项目**：\`${input.projectId}\``,
            `**时间**：\`${iso}\``,
            `**尝试次数**：第 ${input.attemptNo} 次`,
          ].join('\n'),
        },
        {
          tag: 'markdown',
          content: '**结果**：重试已成功，任务继续执行。',
        },
      ],
    },
  }
}
