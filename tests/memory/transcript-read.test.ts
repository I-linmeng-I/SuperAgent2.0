import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryDrillDownError, MemoryReadChannel } from '../../src/memory/read.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

describe('session/transcript + memory/read (T2 原版会话与下钻读通道)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore
  let reader: MemoryReadChannel

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-read-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
    reader = new MemoryReadChannel(transcript, store)
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('MEM-TRN-01: raw_turn.db append-only、turn_seq 单调递增且支持 afterSeq 增量查询与 handoff_logs', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 'sess_1',
      speakerRole: 'user',
      content: '第一轮原始输入',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 'sess_1',
      speakerRole: 'worker',
      workerName: 'writer',
      content: '工人完成实现并跑通测试',
      createdAt: '2026-11-25T01:02:00.000Z',
    })
    const t3 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 'sess_1',
      speakerRole: 'user',
      content: '第三轮补充条款',
      createdAt: '2026-11-25T01:05:00.000Z',
    })

    expect([t1.turnSeq, t2.turnSeq, t3.turnSeq]).toEqual([1, 2, 3])
    expect(transcript.listTurns('proj-a', 't_1', { afterSeq: 1 }).map((t) => t.turnSeq)).toEqual([
      2, 3,
    ])

    const h1 = transcript.appendHandoffLog('proj-a', 't_1', {
      sessionId: 'sess_1',
      fromAgent: 'writer',
      toAgent: 'checker',
      verdict: 'PASS',
      action: '正常流转',
      reason: '满足 F1',
      gateResult: { command_pass: true },
      sourceTurnSeq: t2.turnSeq,
    })
    expect(h1.handoffSeq).toBe(1)
    expect(transcript.listHandoffLogs('proj-a', 't_1')).toHaveLength(1)
  })

  it('MEM-TRN-02: 按 SourceRef 精准下钻原文与上下文窗口，越界指针显式报错', () => {
    for (let i = 1; i <= 5; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 'sess_1',
        speakerRole: 'user',
        content: `原始对话第 ${i} 轮：含完整未压缩细节`,
        createdAt: `2026-11-25T01:0${i}:00.000Z`,
      })
    }

    const res = reader.drillDown(
      {
        kind: 'task_turn',
        project_id: 'proj-a',
        task_id: 't_1',
        turn_seq: 3,
        ts: '2026-11-25T01:03:00.000Z',
      },
      { windowRadius: 1 },
    )
    expect(res.kind).toBe('task_turn')
    if (res.kind === 'task_turn') {
      expect(res.target.content).toBe('原始对话第 3 轮：含完整未压缩细节')
      expect(res.contextWindow.map((t) => t.turnSeq)).toEqual([2, 3, 4])
    }

    expect(() =>
      reader.drillDown({
        kind: 'task_turn',
        project_id: 'proj-a',
        task_id: 't_1',
        turn_seq: 99,
        ts: '2026-11-25T01:09:00.000Z',
      }),
    ).toThrow(MemoryDrillDownError)
  })

  it('MEM-TRN-03: 记忆写入落库后原始 raw_turns 一字未改、一条未删', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 'sess_1',
      speakerRole: 'user',
      content: '石头指的是石头扫地机器人，不是自然界的石头。',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const beforeRaw = JSON.stringify(transcript.listTurns('proj-a', 't_1'))

    const committed = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'stone-robot',
          title: '石头指扫地机器人',
          body: '石头指的是石头扫地机器人',
          extra: { kind: 'fact', wrong: '自然界石头', right: '石头扫地机器人' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
      ],
    })
    expect(committed.accepted).toBe(true)

    const afterRaw = JSON.stringify(transcript.listTurns('proj-a', 't_1'))
    expect(afterRaw).toBe(beforeRaw)
  })

  it('MEM-TRN-05: 原始正文不受长度与换行限制，逐字落库并逐字读回', () => {
    const big = `第一行\n第二行\n\n\`\`\`\ncode\n\`\`\`\n${'长'.repeat(60_000)}`
    const rec = transcript.appendTurn('proj-a', 't_big', {
      sessionId: 's_big',
      speakerRole: 'user',
      content: big,
    })
    expect(rec.content).toBe(big)
    const back = transcript.listTurns('proj-a', 't_big')
    expect(back).toHaveLength(1)
    expect(back[0]?.content).toBe(big)
  })

  it('MEM-TRN-04: closeTask 释放单任务句柄后任务目录可删，再次写入能重开', () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 'sess_1',
      speakerRole: 'user',
      content: '第一轮',
    })
    const firstDbPath = transcript.resolveDbPath('proj-a', 't_1')

    transcript.closeTask('proj-a', 't_1')
    // 句柄已释放：Windows 上这一步才不会 EBUSY
    rmSync(join(tmpDir, 'projects', 'proj-a', 't_1'), { recursive: true, force: true })
    expect(existsSync(firstDbPath)).toBe(false)

    // 缓存已清 → 下次写入重新建库
    const again = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 'sess_2',
      speakerRole: 'user',
      content: '重新开始',
    })
    expect(again.turnSeq).toBe(1)
    // 关掉不存在的任务不抛
    expect(() => transcript.closeTask('proj-a', 't_missing')).not.toThrow()
  })
})
