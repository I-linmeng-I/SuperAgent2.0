/**
 * 流式思考过程卡（CardKit 2.0 `streaming_mode` + `collapsible_panel`）。
 *
 * 形态（对齐 DSH 的分段渲染）：
 * - 外层是一个**总折叠面板** `think_panel`，标题即卡片标题
 *   （运行中 `🧠 [worker] 思考中…`，结束后 `🧠 [worker] 已思考（Xs · N 次工具调用）`）；
 * - 内层按事件顺序**动态追加**若干子折叠段：一段推理 = 一段、连续工具调用合并成一段；
 *   最新段展开、旧段收起（由 `flows/thinking-stream.ts` 驱动）；
 * - 卡片底部挂「停止本轮输出」（蓝色，`/stop`）与「撤回输出」（红色，`/undo`）两个按钮，本轮跑着的时候用户不用手打指令；
 * - 结束后收起外层总面板、移除取消按钮并关闭 `streaming_mode`，最终播报仍另发一张新卡以触发通知。
 */

import type { ThinkingSegmentKind } from '../domain/ports.js'

export const THINKING_PANEL_ID = 'think_panel'

/** 思考卡底部操作按钮容器的元素 id（收口时按它整块删除） */
export const THINKING_CANCEL_ELEMENT_ID = 'think_cancel'

/** 单卡体积上限 30KB；单段正文只保留最近 2400 字，防单段撑爆 */
export const THINKING_SEGMENT_TEXT_MAX_CHARS = 2_400

/**
 * 子段的元素 id（全局唯一、字母开头、≤20 字符）。
 *
 * 面板与面板内正文各一个 id：流式写入要指定正文元素，收起/删除要指定面板元素。
 */
export function thinkingSegmentIds(seq: number): { panel: string; body: string } {
  return { panel: `tseg${seq}`, body: `tseg${seq}md` }
}

/** 格式化耗时（如 `3s` / `1m12s`） */
export function formatThinkingDuration(elapsedMs: number): string {
  const sec = Math.max(1, Math.round(elapsedMs / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m${rem}s` : `${min}m`
}

/**
 * 构造外层总折叠面板标题（也是卡片的标题行）。
 *
 * 运行中也带耗时与工具次数（由控制器每 5 s 刷一次），让用户不用等收口就知道跑了多久；
 * 还没有数字时退回 `思考中…`（开卡瞬间只有一个空标题）。
 */
export function formatThinkingHeader(input: {
  agent?: string
  done: boolean
  elapsedMs?: number
  toolCalls?: number
  failed?: boolean
}): string {
  const who = input.agent ? `[${input.agent}] ` : ''
  const parts: string[] = []
  if (input.elapsedMs !== undefined) parts.push(formatThinkingDuration(input.elapsedMs))
  if (input.toolCalls !== undefined && input.toolCalls > 0) {
    parts.push(`${input.toolCalls} 次工具调用`)
  }
  if (!input.done) {
    return parts.length > 0 ? `🧠 **${who}思考中（${parts.join(' · ')}）**` : `🧠 **${who}思考中…**`
  }
  const suffix = parts.length > 0 ? `（${parts.join(' · ')}）` : ''
  const verb = input.failed ? '已中断' : '已思考'
  return `🧠 **${who}${verb}${suffix}**`
}

/** 推理段标题：运行中「思考中…」、结束后固定「思考」（对齐真实 Copilot 的 Finished thinking） */
export function formatReasoningSegmentTitle(input: { done: boolean }): string {
  return input.done ? '💭 思考' : '💭 思考中…'
}

/** 工具段标题：运行中「调用工具中…」、结束后用次数 */
export function formatToolSegmentTitle(input: { done: boolean; count: number }): string {
  if (!input.done) return '🔧 调用工具中…'
  return `🔧 ${input.count} 次工具调用`
}

/**
 * 终端（shell 命令）段标题：`▶ **Terminal** \`cmd\``；运行时报告执行失败时 `❌ **Terminal** \`cmd\``。
 *
 * 飞书图标库没有稳定的「终端」图标，退回向右指的启动三角 `▶`。命令里的反引号会
 * 破坏行内代码，替换成单引号。**不显示退出码** —— 命令退出码不稳定，见 `stripShellMarkers`。
 */
export function formatTerminalTitle(input: { command: string; failed?: boolean }): string {
  const command = input.command.replace(/`/g, "'").trim() || '…'
  const head = input.failed === true ? '❌' : '▶'
  return `${head} **Terminal** \`${command}\``
}

/** 终端段正文保留的输出行数（前面的完全不显示，不是折叠） */
export const TERMINAL_OUTPUT_LINES = 10

/** 终端段正文：只留输出末尾 `maxLines` 行，包成代码块；空输出返回空串 */
export function formatTerminalOutput(
  output: string,
  maxLines: number = TERMINAL_OUTPUT_LINES,
): string {
  const lines = output.replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()
  if (lines.length === 0) return ''
  // 输出里出现 ``` 会提前闭合代码块，插一个零宽空格拆开
  const tail = lines.slice(-maxLines).map((line) => line.replace(/```/g, '`\u200b``'))
  return `\`\`\`\n${tail.join('\n')}\n\`\`\``
}

/**
 * 工具调用行：`- **工具名** \`目标\`[, lines A to B]`。
 *
 * 目标（路径 / 命令 / 模式）与目标名相同时省略；没有行范围就只写目标。
 */
export function formatToolLine(input: {
  name: string
  target?: string
  lineFrom?: number
  lineTo?: number
}): string {
  const target = input.target?.trim() ?? ''
  const targetPart = target === '' || target === input.name ? '' : ` \`${target}\``
  const linesPart =
    input.lineFrom === undefined
      ? ''
      : input.lineTo !== undefined && input.lineTo !== input.lineFrom
        ? `, lines ${input.lineFrom} to ${input.lineTo}`
        : `, line ${input.lineFrom}`
  return `- **${input.name}**${targetPart}${linesPart}`
}

function buildThinkingButton(input: {
  projectId: string
  taskId: string
  action: 'cancel-round' | 'undo-round'
  text: string
  type: 'primary' | 'danger'
}): Record<string, unknown> {
  return {
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: input.text },
        type: input.type,
        behaviors: [
          {
            type: 'callback',
            value: {
              action: input.action,
              projectId: input.projectId,
              taskId: input.taskId,
            },
          },
        ],
      },
    ],
  }
}

/**
 * 思考卡底部的两个操作按钮：
 * - 「停止本轮输出」（蓝色 `primary`）等价于发 `/stop`：只停止生成/思考，不撤回消息、不回退文件；
 * - 「撤回输出」（红色 `danger`）等价于发 `/undo`：中止并回退文件、撤回本轮飞书消息。
 *
 * 只在思考卡存在期间可见：卡片收口时通信层按 `THINKING_CANCEL_ELEMENT_ID` 整块删除。
 */
export function buildThinkingActionButtons(input: {
  projectId: string
  taskId: string
}): Record<string, unknown> {
  return {
    tag: 'column_set',
    element_id: THINKING_CANCEL_ELEMENT_ID,
    flex_mode: 'none',
    horizontal_spacing: 'small',
    columns: [
      buildThinkingButton({
        projectId: input.projectId,
        taskId: input.taskId,
        action: 'cancel-round',
        text: '停止本轮输出',
        type: 'primary',
      }),
      buildThinkingButton({
        projectId: input.projectId,
        taskId: input.taskId,
        action: 'undo-round',
        text: '撤回输出',
        type: 'danger',
      }),
    ],
  }
}

/** 构造初始流式思考卡片（CardKit 2.0，`streaming_mode: true`，外层总面板默认展开、内层为空） */
export function buildThinkingCard(input: {
  projectId: string
  taskId: string
  agent?: string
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
          elements: [],
        },
        buildThinkingActionButtons({ projectId: input.projectId, taskId: input.taskId }),
      ],
    },
  }
}

/** 构造追加到外层总面板里的一个子折叠段（内含一个空 markdown，供流式写入） */
export function buildThinkingSegment(input: {
  seq: number
  kind: ThinkingSegmentKind
  titleMarkdown: string
  expanded: boolean
}): Record<string, unknown> {
  const { panel, body } = thinkingSegmentIds(input.seq)
  return {
    tag: 'collapsible_panel',
    element_id: panel,
    expanded: input.expanded,
    header: {
      title: { tag: 'markdown', content: input.titleMarkdown },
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
    vertical_spacing: '4px',
    padding: '6px 8px 6px 8px',
    elements: [{ tag: 'markdown', element_id: body, content: '' }],
  }
}

/** 构造收起面板 / 改标题的 `partial_element` JSON 对象（外层总面板与子段通用） */
export function buildCollapseThinkingPatch(headerMarkdown: string): Record<string, unknown> {
  return {
    expanded: false,
    header: {
      title: { tag: 'markdown', content: headerMarkdown },
    },
  }
}

/** 只改标题、不动展开状态的 `partial_element`（终端段拿到退出码后即时改标题用） */
export function buildTitleThinkingPatch(titleMarkdown: string): Record<string, unknown> {
  return {
    header: {
      title: { tag: 'markdown', content: titleMarkdown },
    },
  }
}

/** 截断过长段落文本，保留尾部并在开头标注省略 */
export function clipThinkingContent(
  text: string,
  maxChars = THINKING_SEGMENT_TEXT_MAX_CHARS,
): string {
  if (text.length <= maxChars) return text
  const prefix = '…（前面内容已省略）\n\n'
  const keep = Math.max(0, maxChars - prefix.length)
  return `${prefix}${text.slice(text.length - keep)}`
}
