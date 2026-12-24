/**
 * 合并水位：`watermark.json` 读写 + `transcript` 的 `mergedTurnSeq` / `pruneTurnsAfter`。
 *
 * 水位语义（用户 2026-12-24 定）：合并成功记一笔「当时走到第几轮」；之后 `/delete`
 * 只裁掉水位之后的轮次与记忆证据，水位以下保留 —— 否则一 delete 就把记忆全删光。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createWatermarkStore } from '../../src/flows/watermark-file.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

describe('WM-01 watermark.json 读写', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-wm-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('写入后读回；不存在时返回 undefined 不抛错', async () => {
    const store = createWatermarkStore(tmpDir)
    expect(await store.read('proj-wm', 't_1')).toBeUndefined()

    await store.write('proj-wm', 't_1', { mergedTurnSeq: 7 })
    expect(await store.read('proj-wm', 't_1')).toEqual({ mergedTurnSeq: 7 })
  })

  it('目录不存在时 write 自行创建', async () => {
    const store = createWatermarkStore(tmpDir)
    await expect(store.write('proj-wm', 't_missing', { mergedTurnSeq: 3 })).resolves.toBeUndefined()
    expect(await store.read('proj-wm', 't_missing')).toEqual({ mergedTurnSeq: 3 })
  })

  it('remove 后读回 undefined；不存在也算成功', async () => {
    const store = createWatermarkStore(tmpDir)
    await store.write('proj-wm', 't_2', { mergedTurnSeq: 5 })
    await store.remove('proj-wm', 't_2')
    expect(await store.read('proj-wm', 't_2')).toBeUndefined()
    await expect(store.remove('proj-wm', 't_2')).resolves.toBeUndefined()
  })

  it('损坏的 JSON / 非法字段一律按「没有水位」处理', async () => {
    const store = createWatermarkStore(tmpDir)
    const { promises: fs } = await import('node:fs')
    const dir = join(tmpDir, 'projects', 'proj-wm', 't_3')
    await fs.mkdir(dir, { recursive: true })

    await fs.writeFile(join(dir, 'watermark.json'), '{ not json', 'utf8')
    expect(await store.read('proj-wm', 't_3')).toBeUndefined()

    await fs.writeFile(join(dir, 'watermark.json'), JSON.stringify({ mergedTurnSeq: 'x' }), 'utf8')
    expect(await store.read('proj-wm', 't_3')).toBeUndefined()

    await fs.writeFile(join(dir, 'watermark.json'), JSON.stringify({ mergedTurnSeq: -1 }), 'utf8')
    expect(await store.read('proj-wm', 't_3')).toBeUndefined()
  })
})

describe('WM-02 transcript.mergedTurnSeq / pruneTurnsAfter', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-wm-trn-'))
    transcript = new TaskTranscriptStore(tmpDir)
  })

  afterEach(() => {
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function seed(): void {
    for (let i = 1; i <= 5; i += 1) {
      transcript.appendTurn('proj-w', 't_1', {
        sessionId: 'sess_w',
        speakerRole: i % 2 === 1 ? 'user' : 'worker',
        content: `第 ${i} 轮`,
      })
    }
    transcript.appendHandoffLog('proj-w', 't_1', {
      sessionId: 'sess_w',
      verdict: 'PASS',
      action: '流转',
      reason: '通过',
      sourceTurnSeq: 2,
    })
    transcript.appendHandoffLog('proj-w', 't_1', {
      sessionId: 'sess_w',
      verdict: 'PASS',
      action: '流转',
      reason: '通过',
      sourceTurnSeq: 4,
    })
    transcript.appendHandoffLog('proj-w', 't_1', {
      sessionId: 'sess_w',
      verdict: 'UNCERTAIN',
      action: '继续',
      reason: '待定',
      sourceTurnSeq: 5,
    })
  }

  it('mergedTurnSeq 取 PASS 的最大 source_turn_seq（不是 UNCERTAIN 的那轮）', () => {
    seed()
    expect(transcript.mergedTurnSeq('proj-w', 't_1')).toBe(4)
  })

  it('没有 PASS 记录时退化为 MAX(turn_seq)', () => {
    for (let i = 1; i <= 3; i += 1) {
      transcript.appendTurn('proj-w', 't_2', {
        sessionId: 'sess_w2',
        speakerRole: 'user',
        content: `第 ${i} 轮`,
      })
    }
    expect(transcript.mergedTurnSeq('proj-w', 't_2')).toBe(3)
  })

  it('任务库不存在 / 没有任何轮次时返回 undefined', () => {
    expect(transcript.mergedTurnSeq('proj-w', 't_none')).toBeUndefined()
  })

  it('pruneTurnsAfter 删掉水位之后的轮次与指向它们的交接记录，水位以下不动', () => {
    seed()
    const pruned = transcript.pruneTurnsAfter('proj-w', 't_1', 4)

    expect(pruned).toEqual({ turnsDeleted: 1, handoffDeleted: 1 })
    const left = transcript.listTurns('proj-w', 't_1')
    expect(left.map((t) => t.turnSeq)).toEqual([1, 2, 3, 4])
    expect(left[3]?.content).toBe('第 4 轮')
    // 水位以上的交接（sourceTurnSeq=5）连带删掉；水位以下的 PASS 记录还在
    expect(transcript.listHandoffLogs('proj-w', 't_1').map((h) => h.sourceTurnSeq)).toEqual([
      2, 4,
    ])
  })

  it('pruneTurnsAfter 对不存在的任务库静默返回 0', () => {
    expect(transcript.pruneTurnsAfter('proj-w', 't_none', 3)).toEqual({
      turnsDeleted: 0,
      handoffDeleted: 0,
    })
  })
})
