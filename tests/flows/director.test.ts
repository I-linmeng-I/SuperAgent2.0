/**
 * IDM-02 / IDM-03：任务级串行、跨任务并行（docs/orchestration.md §11.1）。
 */

import { describe, expect, it } from 'vitest'

import { TaskDirector } from '../../src/flows/director.js'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('TaskDirector', () => {
  it('IDM-02 同任务两次调用串行执行', async () => {
    const director = new TaskDirector()
    const order: string[] = []

    const first = director.run('t1', async () => {
      order.push('a-start')
      await sleep(20)
      order.push('a-end')
      return 'a'
    })
    expect(director.isBusy('t1')).toBe(true)
    const second = director.run('t1', async () => {
      order.push('b-start')
      order.push('b-end')
      return 'b'
    })

    expect(await first).toBe('a')
    expect(await second).toBe('b')
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end'])
    expect(director.isBusy('t1')).toBe(false)
  })

  it('IDM-03 不同任务互不阻塞', async () => {
    const director = new TaskDirector()
    const order: string[] = []

    const slow = director.run('t1', async () => {
      order.push('t1-start')
      await sleep(30)
      order.push('t1-end')
    })
    const fast = director.run('t2', async () => {
      order.push('t2')
    })

    await fast
    expect(order).toContain('t2')
    expect(order).not.toContain('t1-end')
    await slow
  })

  it('前序失败不阻断后续', async () => {
    const director = new TaskDirector()
    const first = director.run('t1', async () => {
      throw new Error('boom')
    })
    const second = director.run('t1', async () => 'ok')

    await expect(first).rejects.toThrow('boom')
    await expect(second).resolves.toBe('ok')
  })
})
