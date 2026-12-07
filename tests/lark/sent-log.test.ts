/**
 * SENTLOG-01..04：出站消息台账（`src/lark/sent-log.ts`）。
 *
 * 台账是 `/stop` 撤回本轮消息的唯一依据：只记发送成功的消息，按任务分文件落盘。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { SentMessageLog } from '../../src/lark/sent-log.js'

const roots: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-sent-log-'))
  roots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Windows 句柄可能仍占用；清理失败不影响结论
    }
  }
})

describe('SENTLOG 出站消息台账', () => {
  it('SENTLOG-01 按任务落盘，list 能按顺序取回', async () => {
    const dataDir = makeDataDir()
    const log = new SentMessageLog(dataDir)

    await log.record('p1', { messageId: 'om_1', at: 1000, taskId: 't1', format: 'card' })
    await log.record('p1', {
      messageId: 'om_2',
      at: 2000,
      taskId: 't1',
      sourceId: 'stop-ack:om_x',
      format: 'markdown',
    })
    await log.record('p1', { messageId: 'om_3', at: 3000, taskId: 't2' })

    expect(await log.list('p1', 't1')).toEqual([
      { messageId: 'om_1', at: 1000, taskId: 't1', format: 'card' },
      {
        messageId: 'om_2',
        at: 2000,
        taskId: 't1',
        sourceId: 'stop-ack:om_x',
        format: 'markdown',
      },
    ])
    expect(await log.list('p1', 't2')).toHaveLength(1)
    expect(readFileSync(log.filePath('p1', 't1'), 'utf8')).toContain('om_1')
  })

  it('SENTLOG-02 移除已撤回消息，未命中的消息保持原样', async () => {
    const dataDir = makeDataDir()
    const log = new SentMessageLog(dataDir)
    await log.record('p1', { messageId: 'om_1', at: 1, taskId: 't1' })
    await log.record('p1', { messageId: 'om_2', at: 2, taskId: 't1' })

    await log.remove('p1', 't1', new Set(['om_1', 'om_missing']))

    expect((await log.list('p1', 't1')).map((r) => r.messageId)).toEqual(['om_2'])
  })

  it('SENTLOG-03 坏行跳过，不让一行损坏作废整份台账', async () => {
    const dataDir = makeDataDir()
    const log = new SentMessageLog(dataDir)
    await log.record('p1', { messageId: 'om_1', at: 1, taskId: 't1' })

    const file = log.filePath('p1', 't1')
    writeFileSync(
      file,
      `${readFileSync(file, 'utf8')}{not-json}\n${JSON.stringify({ messageId: '', at: 2 })}\n`,
      'utf8',
    )

    expect((await log.list('p1', 't1')).map((r) => r.messageId)).toEqual(['om_1'])
  })

  it('SENTLOG-04 没有台账文件时返回空数组，不抛错', async () => {
    const log = new SentMessageLog(makeDataDir())
    expect(await log.list('p1', 'never')).toEqual([])
    await expect(log.remove('p1', 'never', new Set(['om_1']))).resolves.toBeUndefined()
  })
})
