import { describe, expect, it, vi } from 'vitest'

import { createThinkingStreamController } from '../../src/flows/thinking-stream.js'
import {
  THINKING_CANCEL_ELEMENT_ID,
  THINKING_PANEL_ID,
  buildCollapseThinkingPatch,
  buildThinkingCard,
  buildThinkingSegment,
  clipThinkingContent,
  formatTerminalOutput,
  formatTerminalTitle,
  formatToolLine,
  thinkingSegmentIds,
} from '../../src/lark/thinking-card.js'
import type {
  ThinkingSegmentHandle,
  ThinkingSegmentKind,
  ThinkingStreamHandle,
} from '../../src/domain/ports.js'

describe('THINKING-CARD 卡片结构', () => {
  it('外层总面板默认展开、内层为空，标题为「思考中」', () => {
    const card = buildThinkingCard({
      projectId: 'p1',
      taskId: 't1',
      agent: 'worker',
    }) as Record<string, any>
    expect(card.schema).toBe('2.0')
    expect(card.config.update_multi).toBe(true)
    expect(card.config.streaming_mode).toBe(true)
    const panel = card.body.elements[0]
    expect(panel.tag).toBe('collapsible_panel')
    expect(panel.element_id).toBe(THINKING_PANEL_ID)
    expect(panel.expanded).toBe(true)
    expect(panel.header.title.content).toBe('🧠 **[worker] 思考中…**')
    expect(panel.elements).toEqual([])
  })

  it('底部挂「停止本轮输出」（蓝）与「撤回输出」（红）两个按钮，载荷带 projectId / taskId', () => {
    const card = buildThinkingCard({ projectId: 'p1', taskId: 't1' }) as Record<string, any>
    const actions = card.body.elements[1]
    expect(actions.tag).toBe('column_set')
    expect(actions.element_id).toBe(THINKING_CANCEL_ELEMENT_ID)
    expect(actions.columns).toHaveLength(2)
    const stopButton = actions.columns[0].elements[0]
    expect(stopButton.tag).toBe('button')
    expect(stopButton.text.content).toBe('停止本轮输出')
    expect(stopButton.type).toBe('primary')
    expect(stopButton.behaviors[0].value).toEqual({
      action: 'cancel-round',
      projectId: 'p1',
      taskId: 't1',
    })
    const undoButton = actions.columns[1].elements[0]
    expect(undoButton.tag).toBe('button')
    expect(undoButton.text.content).toBe('撤回输出')
    expect(undoButton.type).toBe('danger')
    expect(undoButton.behaviors[0].value).toEqual({
      action: 'undo-round',
      projectId: 'p1',
      taskId: 't1',
    })
  })

  it('子折叠段嵌在外层面板内，含一个可流式写入的空 markdown', () => {
    const { panel, body } = thinkingSegmentIds(3)
    const seg = buildThinkingSegment({
      seq: 3,
      kind: 'reasoning',
      titleMarkdown: '💭 思考中…',
      expanded: true,
    }) as Record<string, any>
    expect(seg.tag).toBe('collapsible_panel')
    expect(seg.element_id).toBe(panel)
    expect(seg.expanded).toBe(true)
    expect(seg.header.title.content).toBe('💭 思考中…')
    expect(seg.elements[0].element_id).toBe(body)
    expect(seg.elements[0].content).toBe('')
  })

  it('收起补丁将 expanded 置为 false 并更新标题', () => {
    const patch = buildCollapseThinkingPatch('🧠 **[worker] 已思考（5s · 2 次工具调用）**') as Record<
      string,
      any
    >
    expect(patch.expanded).toBe(false)
    expect(patch.header.title.content).toContain('已思考（5s · 2 次工具调用）')
  })

  it('工具行按「**工具名** 目标, lines A to B」排版', () => {
    expect(formatToolLine({ name: 'view', target: 'ports.ts', lineFrom: 120, lineTo: 200 })).toBe(
      '- **view** `ports.ts`, lines 120 to 200',
    )
    expect(formatToolLine({ name: 'view', target: 'ports.ts', lineFrom: 42 })).toBe(
      '- **view** `ports.ts`, line 42',
    )
    expect(formatToolLine({ name: 'glob', target: '**/x.ts' })).toBe('- **glob** `**/x.ts`')
    expect(formatToolLine({ name: 'powershell' })).toBe('- **powershell**')
  })

  it('终端标题：默认 ▶、运行时报告失败才 ❌，都不带退出码', () => {
    expect(formatTerminalTitle({ command: 'npm run typecheck' })).toBe(
      '▶ **Terminal** `npm run typecheck`',
    )
    expect(formatTerminalTitle({ command: 'npm t', failed: true })).toBe('❌ **Terminal** `npm t`')
  })

  it('终端输出只保留末尾 10 行，前面的完全不显示', () => {
    const output = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n')
    const block = formatTerminalOutput(output)
    expect(block.startsWith('```\nline 16')).toBe(true)
    expect(block).toContain('line 25')
    expect(block).not.toContain('line 15')
    expect(block.endsWith('\n```')).toBe(true)
    expect(formatTerminalOutput('   \n\n')).toBe('')
  })

  it('超长段落文本截断并保留尾部', () => {
    const text = 'A'.repeat(200) + 'TAIL'
    const clipped = clipThinkingContent(text, 60)
    expect(clipped.length).toBeLessThanOrEqual(60)
    expect(clipped.endsWith('TAIL')).toBe(true)
    expect(clipped.startsWith('…（前面内容已省略）')).toBe(true)
  })
})

describe('THINKING-STREAM 控制器', () => {
  interface FakeSegment {
    kind: ThinkingSegmentKind
    title: string
    updates: string[]
    closedTitle?: string
    retitles: string[]
    removed: boolean
  }

  function fakeHandle(): {
    handle: ThinkingStreamHandle
    segments: FakeSegment[]
    summaries: string[]
    headerTitles: string[]
  } {
    const segments: FakeSegment[] = []
    const summaries: string[] = []
    const headerTitles: string[] = []
    const handle: ThinkingStreamHandle = {
      async appendSegment(kind, title): Promise<ThinkingSegmentHandle | undefined> {
        const rec: FakeSegment = { kind, title, updates: [], retitles: [], removed: false }
        segments.push(rec)
        return {
          async update(content: string): Promise<void> {
            rec.updates.push(content)
          },
          async close(titleMd: string): Promise<void> {
            rec.closedTitle = titleMd
          },
          async retitle(titleMd: string): Promise<void> {
            rec.retitles.push(titleMd)
          },
          async remove(): Promise<void> {
            rec.removed = true
          },
        }
      },
      async retitle(title: string): Promise<void> {
        headerTitles.push(title)
      },
      async finish(summary: string): Promise<void> {
        summaries.push(summary)
      },
    }
    return { handle, segments, summaries, headerTitles }
  }

  it('无活动事件时不发空过程卡', async () => {
    const open = vi.fn(async () => undefined)
    const ctrl = createThinkingStreamController({ agent: 'worker', open })
    await ctrl.finish()
    expect(open).not.toHaveBeenCalled()
  })

  it('按 DSH 方式分段：推理一段、连续工具合并一段、旧段收起', async () => {
    const { handle, segments, summaries } = fakeHandle()
    const open = vi.fn(async () => handle)
    let clock = 1_000
    const ctrl = createThinkingStreamController({
      agent: 'worker',
      open,
      throttleMs: 10_000,
      now: () => clock,
    })

    ctrl.onActivity({ kind: 'reasoning', text: '先看目录结构' })
    ctrl.onActivity({ kind: 'tool', text: 'src/index.ts', toolName: 'view', lineFrom: 120, lineTo: 200 })
    ctrl.onActivity({ kind: 'tool', text: 'renderBodyElements', toolName: 'grep' })
    ctrl.onActivity({ kind: 'reasoning', text: '确认了顺序问题' })

    clock = 4_200
    await ctrl.finish()

    expect(open).toHaveBeenCalledTimes(1)
    expect(segments).toHaveLength(3)
    expect(segments.map((s) => s.kind)).toEqual(['reasoning', 'tool', 'reasoning'])
    // 连续工具调用合并进同一段，并按「**工具名** 目标, lines A to B」排版
    expect(segments[1]?.updates.at(-1)).toContain('- **view** `src/index.ts`, lines 120 to 200')
    expect(segments[1]?.updates.at(-1)).toContain('- **grep** `renderBodyElements`')
    // 旧段在下一段出现时收起，标题用固定短标签 / 次数
    expect(segments[0]?.closedTitle).toBe('💭 思考')
    expect(segments[1]?.closedTitle).toBe('🔧 2 次工具调用')
    expect(segments[2]?.closedTitle).toBe('💭 思考')
    // 外层总面板标题 = 耗时 + 工具次数
    expect(summaries[0]).toBe('🧠 **[worker] 已思考（3s · 2 次工具调用）**')
  })

  it('终端命令各自成段：标题是命令，正文是输出尾行，失败时即时改红叉并带 exit', async () => {
    const { handle, segments, summaries } = fakeHandle()
    const open = vi.fn(async () => handle)
    let clock = 1_000
    const ctrl = createThinkingStreamController({
      agent: 'worker',
      open,
      throttleMs: 10_000,
      now: () => clock,
    })

    ctrl.onActivity({ kind: 'reasoning', text: '先跑一下类型检查' })
    ctrl.onActivity({ kind: 'tool', text: 'npm run typecheck', toolName: 'powershell', shell: true })
    ctrl.onActivity({
      kind: 'tool-result',
      text: 'npm run typecheck',
      toolName: 'powershell',
      command: 'npm run typecheck',
      ok: false,
      output: 'src/a.ts(1,2): error TS1',
    })

    clock = 4_200
    await ctrl.finish()

    expect(segments).toHaveLength(2)
    expect(segments[1]?.title).toBe('▶ **Terminal** `npm run typecheck`')
    // 运行时报告失败 → 不等收口，立即改标题（不带退出码）
    expect(segments[1]?.retitles.at(-1)).toBe('❌ **Terminal** `npm run typecheck`')
    // 正文只放纯输出
    expect(segments[1]?.updates.at(-1)).toBe('```\nsrc/a.ts(1,2): error TS1\n```')
    expect(segments[1]?.closedTitle).toBe('❌ **Terminal** `npm run typecheck`')
    expect(summaries[0]).toBe('🧠 **[worker] 已思考（3s · 1 次工具调用）**')
  })

  it('运行中每 5 s 刷新外层标题（带耗时与工具次数）', async () => {
    const { handle, headerTitles } = fakeHandle()
    let clock = 1_000
    vi.useFakeTimers()
    try {
      const ctrl = createThinkingStreamController({
        agent: 'worker',
        open: async () => handle,
        throttleMs: 10_000,
        now: () => clock,
      })
      ctrl.onActivity({ kind: 'tool', text: 'npm test', toolName: 'powershell', shell: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(headerTitles).toHaveLength(0)

      clock = 6_000
      await vi.advanceTimersByTimeAsync(5_000)
      expect(headerTitles.at(-1)).toBe('🧠 **[worker] 思考中（5s · 1 次工具调用）**')

      clock = 11_000
      await vi.advanceTimersByTimeAsync(5_000)
      expect(headerTitles.at(-1)).toBe('🧠 **[worker] 思考中（10s · 1 次工具调用）**')

      clock = 12_000
      await ctrl.finish()
      // 收口后心跳停掉，不再轴标题
      const count = headerTitles.length
      await vi.advanceTimersByTimeAsync(10_000)
      expect(headerTitles).toHaveLength(count)
    } finally {
      vi.useRealTimers()
    }
  })

  it('开卡或推送抛错不影响主流程，异常收口标题标「已中断」', async () => {
    const summaries: string[] = []
    const handle: ThinkingStreamHandle = {
      async appendSegment(): Promise<ThinkingSegmentHandle | undefined> {
        throw new Error('network blip')
      },
      async retitle(): Promise<void> {
        // 补充：外层 retitle 在端口上是必选，本用例不关心
      },
      async finish(summary: string): Promise<void> {
        summaries.push(summary)
      },
    }
    const ctrl = createThinkingStreamController({
      agent: 'worker',
      open: async () => handle,
      throttleMs: 0,
      now: () => 5_000,
    })

    ctrl.onActivity({ kind: 'reasoning', text: '分析中' })
    ctrl.onActivity({ kind: 'tool', text: 'npm test' })
    await expect(ctrl.finish({ failed: true })).resolves.toBeUndefined()
    expect(summaries[0]).toContain('已中断')
  })
})
