import { describe, expect, it, vi } from 'vitest'

import { createThinkingStreamController } from '../../src/flows/thinking-stream.js'
import {
  THINKING_CONTENT_ID,
  THINKING_PANEL_ID,
  buildCollapseThinkingPatch,
  buildThinkingCard,
  clipThinkingContent,
} from '../../src/lark/thinking-card.js'
import type { ThinkingStreamHandle } from '../../src/domain/ports.js'

describe('THINKING-CARD 卡片结构', () => {
  it('默认开启 streaming_mode 且折叠面板初始展开', () => {
    const card = buildThinkingCard({ agent: 'worker', initialContent: '正在读取…' }) as Record<
      string,
      any
    >
    expect(card.schema).toBe('2.0')
    expect(card.config.update_multi).toBe(true)
    expect(card.config.streaming_mode).toBe(true)
    const panel = card.body.elements[0]
    expect(panel.tag).toBe('collapsible_panel')
    expect(panel.element_id).toBe(THINKING_PANEL_ID)
    expect(panel.expanded).toBe(true)
    expect(panel.header.title.content).toBe('🧠 **[worker] 思考中…**')
    expect(panel.elements[0].element_id).toBe(THINKING_CONTENT_ID)
    expect(panel.elements[0].content).toBe('正在读取…')
  })

  it('收起补丁将 expanded 置为 false 并更新标题', () => {
    const patch = buildCollapseThinkingPatch('🧠 **[worker] 已思考（5s · 2 次工具调用）**') as Record<
      string,
      any
    >
    expect(patch.expanded).toBe(false)
    expect(patch.header.title.content).toContain('已思考（5s · 2 次工具调用）')
  })

  it('超长思考内容截断并保留尾部', () => {
    const text = 'A'.repeat(200) + 'TAIL'
    const clipped = clipThinkingContent(text, 60)
    expect(clipped.length).toBeLessThanOrEqual(60)
    expect(clipped.endsWith('TAIL')).toBe(true)
    expect(clipped.startsWith('…（前面思考过程已省略）')).toBe(true)
  })
})

describe('THINKING-STREAM 控制器', () => {
  it('无活动事件时不发空过程卡', async () => {
    const open = vi.fn(async () => undefined)
    const ctrl = createThinkingStreamController({ agent: 'worker', open })
    await ctrl.finish()
    expect(open).not.toHaveBeenCalled()
  })

  it('高频事件按节流合并，结束时刷出剩余内容并自动折叠', async () => {
    const updates: string[] = []
    const finishes: Array<{ header: string; finalContent?: string }> = []
    const handle: ThinkingStreamHandle = {
      update: async (content) => {
        updates.push(content)
      },
      finish: async (header, finalContent) => {
        finishes.push({ header, ...(finalContent === undefined ? {} : { finalContent }) })
      },
    }
    const open = vi.fn(async (_initial: string) => handle)
    let clock = 1_000
    const ctrl = createThinkingStreamController({
      agent: 'worker',
      open,
      throttleMs: 500,
      now: () => clock,
    })

    ctrl.onActivity({ kind: 'reasoning', text: '先看下目录结构' })
    ctrl.onActivity({ kind: 'tool', text: 'read_file src/index.ts' })
    ctrl.onActivity({ kind: 'tool', text: 'grep renderBodyElements' })

    clock = 4_200
    await ctrl.finish()

    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith('💭 先看下目录结构')
    // 节流窗口内不会每次事件都发，收口时把合并后的最终内容一并交付
    expect(updates.length).toBeLessThanOrEqual(1)
    expect(finishes).toHaveLength(1)
    expect(finishes[0]?.header).toBe('🧠 **[worker] 已思考（3s · 2 次工具调用）**')
    const lastText = finishes[0]?.finalContent ?? updates.at(-1) ?? ''
    expect(lastText).toContain('read_file src/index.ts')
    expect(lastText).toContain('grep renderBodyElements')
  })

  it('开卡或推送抛错不影响主流程，异常收口标题标「已中断」', async () => {
    const finishes: string[] = []
    const handle: ThinkingStreamHandle = {
      update: async () => {
        throw new Error('network blip')
      },
      finish: async (header) => {
        finishes.push(header)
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
    expect(finishes[0]).toContain('已中断')
  })
})
