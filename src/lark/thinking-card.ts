/**
 * 流式思考过程卡（CardKit 2.0 `streaming_mode` + `collapsible_panel`）。
 *
 * 形态：
 * - 运行中：默认展开（`expanded: true`），面板内 `markdown` 元素持续流式打印思考与工具调用；
 * - 结束后：通过 `cardElement.patch` 自动折叠（`expanded: false`）并把标题更新为耗时与工具次数，
 *   再通过 `card.settings` 关闭 `streaming_mode`，最终播报仍另发一张新卡以触发通知。
 */

export const THINKING_PANEL_ID = 'think_panel'
export const THINKING_CONTENT_ID = 'think_md'

/** 单卡体积上限 30KB；留足余量，思考文本只保留最近 8000 字 */
export const THINKING_TEXT_MAX_CHARS = 8_000

/** 格式化耗时（如 `3s` / `1m12s`） */
export function formatThinkingDuration(elapsedMs: number): string {
  const sec = Math.max(1, Math.round(elapsedMs / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m${rem}s` : `${min}m`
}

/** 构造折叠面板标题 */
export function formatThinkingHeader(input: {
  agent?: string
  done: boolean
  elapsedMs?: number
  toolCalls?: number
  failed?: boolean
}): string {
  const who = input.agent ? `[${input.agent}] ` : ''
  if (!input.done) return `🧠 **${who}思考中…**`
  const parts: string[] = []
  if (input.elapsedMs !== undefined) parts.push(formatThinkingDuration(input.elapsedMs))
  if (input.toolCalls !== undefined && input.toolCalls > 0) {
    parts.push(`${input.toolCalls} 次工具调用`)
  }
  const suffix = parts.length > 0 ? `（${parts.join(' · ')}）` : ''
  const verb = input.failed ? '已中断' : '已思考'
  return `🧠 **${who}${verb}${suffix}**`
}

/** 构造初始流式思考卡片（CardKit 2.0，`streaming_mode: true`，默认展开） */
export function buildThinkingCard(input: {
  agent?: string
  initialContent: string
}): Record<string, unknown> {
  const title = formatThinkingHeader({
    ...(input.agent ? { agent: input.agent } : {}),
    done: false,
  })
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      streaming_mode: true,
      streaming_config: {
        print_frequency_ms: { default: 50 },
        print_step: { default: 2 },
        print_strategy: 'fast',
      },
    },
    body: {
      direction: 'vertical',
      padding: '8px 12px 8px 12px',
      elements: [
        {
          tag: 'collapsible_panel',
          element_id: THINKING_PANEL_ID,
          expanded: true,
          header: {
            title: { tag: 'markdown', content: title },
            vertical_align: 'center',
            icon: {
              tag: 'standard_icon',
              token: 'down-small-ccm_outlined',
              size: '16px 16px',
            },
            icon_position: 'right',
            icon_expanded_angle: -180,
          },
          border: { color: 'grey', corner_radius: '5px' },
          vertical_spacing: '8px',
          padding: '8px 8px 8px 8px',
          elements: [
            {
              tag: 'markdown',
              element_id: THINKING_CONTENT_ID,
              content: input.initialContent,
            },
          ],
        },
      ],
    },
  }
}

/** 构造结束时收起面板的 `partial_element` JSON 对象 */
export function buildCollapseThinkingPatch(headerMarkdown: string): Record<string, unknown> {
  return {
    expanded: false,
    header: {
      title: { tag: 'markdown', content: headerMarkdown },
    },
  }
}

/** 截断过长思考文本，保留尾部并在开头标注省略 */
export function clipThinkingContent(text: string, maxChars = THINKING_TEXT_MAX_CHARS): string {
  if (text.length <= maxChars) return text
  const prefix = '…（前面思考过程已省略）\n\n'
  const keep = Math.max(0, maxChars - prefix.length)
  return `${prefix}${text.slice(text.length - keep)}`
}
