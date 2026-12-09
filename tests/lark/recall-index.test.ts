/**
 * `RecallIndex`：撤回语义所需的内存索引。
 *
 * 飞书撤回事件只带 `message_id` / `chat_id`，没有话题也没有任务，所以「撤回的是不是
 * 话题内最后一条用户消息」只能靠入站时登记、撤回时反查。这里只测索引本身的三态判定
 * 与自我保护（TTL、上限、分组隔离）。
 */

import { describe, expect, it } from 'vitest'

import { RecallIndex, type RecalledUserMessage } from '../../src/lark/recall-index.js'

function note(index: RecallIndex, messageId: string, extra: Partial<RecalledUserMessage> = {}) {
  index.note({
    messageId,
    projectId: 'p1',
    chatId: 'c1',
    at: Date.now(),
    ...extra,
  })
}

describe('RecallIndex', () => {
  it('RI-01 最后一条撤回 → wasLast 为 true，且指针被清空', () => {
    const index = new RecallIndex()
    note(index, 'm1', { topicId: 't1' })
    note(index, 'm2', { topicId: 't1' })

    const consumed = index.consume('m2')
    expect(consumed?.wasLast).toBe(true)
    expect(consumed?.record.messageId).toBe('m2')

    // 再撤回更早的一条不会被当成「最后一条」，否则会触发第二次回滚
    expect(index.consume('m1')?.wasLast).toBe(false)
  })

  it('RI-02 中间消息撤回 → wasLast 为 false', () => {
    const index = new RecallIndex()
    note(index, 'm1', { topicId: 't1' })
    note(index, 'm2', { topicId: 't1' })

    expect(index.consume('m1')?.wasLast).toBe(false)
    // 中间消息被撤回不影响「最后一条」的判定
    expect(index.consume('m2')?.wasLast).toBe(true)
  })

  it('RI-03 未登记的消息：consume 返回 undefined，但仍记为已撤回', () => {
    const index = new RecallIndex()

    expect(index.consume('unknown')).toBeUndefined()
    // bot 自己发的消息不在索引里，入站侧仍要靠它拦住迟到的同一条事件
    expect(index.isRecalled('unknown')).toBe(true)
  })

  it('RI-04 clearThread 之后同范围不再判为最后一条', () => {
    const index = new RecallIndex()
    note(index, 'm1', { topicId: 't1' })

    index.clearThread({ projectId: 'p1', chatId: 'c1', topicId: 't1' })

    expect(index.consume('m1')?.wasLast).toBe(false)
  })

  it('RI-05 话题与群（无 topicId）分组互不干扰', () => {
    const index = new RecallIndex()
    note(index, 'm1', { topicId: 't1' })
    note(index, 'm2')
    note(index, 'm3')

    expect(index.consume('m2')?.wasLast).toBe(false)
    expect(index.consume('m3')?.wasLast).toBe(true)
    expect(index.consume('m1')?.wasLast).toBe(true)
  })

  it('RI-06 超过 TTL 的登记不再被反查到', () => {
    const index = new RecallIndex({ ttlMs: 10 })
    index.note({ messageId: 'm1', projectId: 'p1', chatId: 'c1', at: Date.now() - 1_000 })

    expect(index.consume('m1')).toBeUndefined()
  })

  it('RI-07 超过 maxEntries 时丢最老的登记', () => {
    const index = new RecallIndex({ maxEntries: 2 })
    note(index, 'm1', { topicId: 't1' })
    note(index, 'm2', { topicId: 't1' })
    note(index, 'm3', { topicId: 't1' })

    expect(index.consume('m1')).toBeUndefined()
    expect(index.consume('m3')?.wasLast).toBe(true)
  })
})
