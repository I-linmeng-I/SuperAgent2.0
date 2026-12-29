/**
 * 驳回任务记忆回退（rollbackTaskMemories）与幽灵引用清理（pruneDeadRefs）端到端测试。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MemoryMaintenancePipeline,
  SqliteMemoryStore,
  type MemoryAgentPort,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
import { FileMemoryPort } from '../../src/flows/memory-port.js'

let dataDir: string
let store: SqliteMemoryStore
let transcript: TaskTranscriptStore

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sa2-mem-rollback-'))
  transcript = new TaskTranscriptStore(dataDir)
  store = new SqliteMemoryStore({ dataDir, transcriptReader: transcript })
})

afterEach(() => {
  store.closeAll()
  transcript.closeAll()
  rmSync(dataDir, { recursive: true, force: true })
})

function stubAgent(): MemoryAgentPort {
  return {
    consolidateL1: vi.fn(async () => '{"facts":[]}'),
    consolidateWorkflow: vi.fn(async () => '{"facts":[]}'),
    rollupL2: vi.fn(async () => '{"facts":[]}'),
    compactBucket: vi.fn(async () => '{"merges":[],"obsolete":[]}'),
  }
}

describe('rollbackTaskMemories（方案 1：驳回任务立刻回退 + before_json 恢复 + L2 级联）', () => {
  it('驳回任务：独有条目删除、多任务共有条目 proofCount 减 1、被 supersede 覆盖的旧条自动恢复、L2 级联减量/删除', () => {
    const tGood = transcript.appendTurn('p1', 't-good', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '注释用英文，回复简短',
      createdAt: '2026-12-03T10:00:00.000Z',
    })
    const tBad = transcript.appendTurn('p1', 't-bad', {
      sessionId: 's2',
      speakerRole: 'user',
      content: '改成中文注释，回复简短，再加一条仅限本任务的坏规则',
      createdAt: '2026-12-03T10:05:00.000Z',
    })
    const tOtherProj = transcript.appendTurn('p2', 't-p2', {
      sessionId: 's3',
      speakerRole: 'user',
      content: '跨项目也用简短回复',
      createdAt: '2026-12-03T10:01:00.000Z',
    })

    // 1. 好任务落两条 L1（comment-lang=英文、concise=简短）
    const c1 = store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'comment-lang',
          title: '注释用英文',
          body: '所有代码注释使用英文。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-good',
            turn_seq: tGood.turnSeq,
            ts: tGood.createdAt,
          },
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'concise',
          title: '回复简短',
          body: '对话回复尽量简短。',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-good',
            turn_seq: tGood.turnSeq,
            ts: tGood.createdAt,
          },
        },
      ],
    })
    expect(c1.accepted).toBe(true)

    // 2. 坏任务 t-bad：supersede comment-lang 成中文、merge concise 增强、add bad-only
    const c2 = store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'supersede',
          bucket: 'project-memory',
          entry_key: 'comment-lang',
          title: '注释用中文',
          body: '所有代码注释使用中文。',
          extra: { kind: 'habit', severity: 'hard' },
          reason: '改用中文',
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-bad',
            turn_seq: tBad.turnSeq,
            ts: tBad.createdAt,
          },
        },
        {
          op: 'merge',
          bucket: 'project-memory',
          entry_key: 'concise',
          body: '对话回复尽量简短。',
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-bad',
            turn_seq: tBad.turnSeq,
            ts: tBad.createdAt,
          },
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'bad-only',
          title: '坏任务独有规则',
          body: '只出现在坏任务里的错误规则。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-bad',
            turn_seq: tBad.turnSeq,
            ts: tBad.createdAt,
          },
        },
      ],
    })
    expect(c2.accepted).toBe(true)

    // 模拟之前已经 purgeInactive 物理删掉了旧的 superseded 行，确保恢复真正靠 memory_op_log.before_json
    store.purgeInactive('L1', { projectId: 'p1', bucket: 'project-memory' })

    const l1BadOnly = store
      .listActiveEntries('L1', 'p1', 'project-memory')
      .find((e) => e.entryKey === 'bad-only')!
    const l1Zh = store
      .listActiveEntries('L1', 'p1', 'project-memory')
      .find((e) => e.entryKey === 'comment-lang')!

    // 3. p2 也落一条 L1，用于构造 L2 双源引用（验证减 1 不删）
    store.commitBatch({
      scope: 'L1',
      project_id: 'p2',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'zh-p2',
          title: 'p2 中文注释',
          body: 'p2 也用中文注释。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p2',
            task_id: 't-p2',
            turn_seq: tOtherProj.turnSeq,
            ts: tOtherProj.createdAt,
          },
        },
      ],
    })
    const l1P2 = store.listActiveEntries('L1', 'p2', 'project-memory')[0]!

    // 4. L2：一条仅由 bad-only 支撑（应归 0 删除），一条由 l1Zh + l1P2 共同支撑（应 proofCount 2 -> 1）
    const cL2 = store.commitBatch({
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'user-preferences',
          entry_key: 'bad-global',
          title: '错误全局规则',
          body: '只由坏任务支撑的全局规则。',
          extra: { kind: 'rule', severity: 'hard' },
          source_ref: { kind: 'l1_entry', project_id: 'p1', entry_id: l1BadOnly.id },
        },
        {
          op: 'add',
          bucket: 'user-preferences',
          entry_key: 'shared-zh',
          title: '双项目中文注释',
          body: '多项目共享的中文注释规则。',
          extra: { kind: 'rule', severity: 'hard' },
          source_ref: { kind: 'l1_entry', project_id: 'p1', entry_id: l1Zh.id },
          extra_source_refs: [{ kind: 'l1_entry', project_id: 'p2', entry_id: l1P2.id }],
        },
      ],
    })
    expect(cL2.accepted).toBe(true)

    // 5. 执行驳回回退
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent(),
    })
    const rb = pipeline.rollbackTaskMemories('p1', 't-bad')

    expect(rb.l1Decremented).toBe(1) // concise: 2 -> 1
    expect(rb.l1Deleted).toBe(2) // comment-lang(中文) + bad-only
    expect(rb.l1Restored).toBe(1) // comment-lang(英文) 从 before_json 恢复
    expect(rb.l2Decremented).toBe(1) // shared-zh: 2 -> 1
    expect(rb.l2Deleted).toBe(1) // bad-global: 1 -> 0 删除

    const l1After = store.listActiveEntries('L1', 'p1', 'project-memory')
    expect(l1After.map((e) => e.entryKey).sort()).toEqual(['comment-lang', 'concise'])
    const restoredLang = l1After.find((e) => e.entryKey === 'comment-lang')!
    expect(restoredLang.body).toBe('所有代码注释使用英文。')
    expect(restoredLang.proofCount).toBe(1)
    const conciseAfter = l1After.find((e) => e.entryKey === 'concise')!
    expect(conciseAfter.proofCount).toBe(1)

    const l2After = store.listActiveEntries('L2', undefined, 'user-preferences')
    expect(l2After.map((e) => e.entryKey)).toEqual(['shared-zh'])
    expect(l2After[0]!.proofCount).toBe(1)
  })

  it('跨 key 替换（workflow ends worker + add custom）驳回后自动删除 custom 并从 before_json 恢复 worker', () => {
    const tGood = transcript.appendTurn('p1', 't-good', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '默认单角色 worker',
      createdAt: '2026-12-03T10:00:00.000Z',
    })
    const tBad = transcript.appendTurn('p1', 't-bad', {
      sessionId: 's2',
      speakerRole: 'user',
      content: '改成 custom 角色',
      createdAt: '2026-12-03T10:05:00.000Z',
    })

    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'workflow',
          entry_key: 'worker',
          title: '默认工人',
          body: '通用单角色流程',
          extra: {
            role: 'worker',
            is_entry: true,
            expected_output: '完成任务',
            hands_off_to: ['worker'],
            max_reject_rounds: 2,
          },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-good',
            turn_seq: tGood.turnSeq,
            ts: tGood.createdAt,
          },
        },
      ],
    })

    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'invalidate',
          bucket: 'workflow',
          entry_key: 'worker',
          reason: '替换为 custom',
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-bad',
            turn_seq: tBad.turnSeq,
            ts: tBad.createdAt,
          },
        },
        {
          op: 'add',
          bucket: 'workflow',
          entry_key: 'custom',
          title: '自定义角色',
          body: '自定义流程',
          extra: {
            role: 'custom',
            is_entry: true,
            expected_output: '自定义产出',
            hands_off_to: ['custom'],
            max_reject_rounds: 2,
          },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-bad',
            turn_seq: tBad.turnSeq,
            ts: tBad.createdAt,
          },
        },
      ],
    })
    store.purgeInactive('L1', { projectId: 'p1', bucket: 'workflow' })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent(),
    })
    const rb = pipeline.rollbackTaskMemories('p1', 't-bad')
    expect(rb.l1Deleted).toBe(1)
    expect(rb.l1Restored).toBe(1)

    const wfAfter = store.listActiveEntries('L1', 'p1', 'workflow')
    expect(wfAfter.map((e) => e.entryKey)).toEqual(['worker'])
  })
})

describe('pruneDeadRefs（方案 2：手动删 L1 或丢失 raw_turn.db 后自动清理死引用）', () => {
  it('手动删除 L1 条目后，pruneDeadRefs 自动把 L2 对应 proofCount 减 1，归 0 即删', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '注释一律中文',
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'zh-manual',
          title: '注释一律中文',
          body: '所有注释必须中文。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't1',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
      ],
    })
    const l1 = store.listActiveEntries('L1', 'p1', 'project-memory')[0]!

    store.commitBatch({
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'user-preferences',
          entry_key: 'zh-global',
          title: '全局中文注释',
          body: '所有注释必须中文。',
          extra: { kind: 'rule', severity: 'hard' },
          source_ref: { kind: 'l1_entry', project_id: 'p1', entry_id: l1.id },
        },
      ],
    })

    // 用户手动删了 L1（忘了删 L2）
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [{ op: 'invalidate', bucket: 'project-memory', entry_key: 'zh-manual', reason: '手工删掉' }],
    })
    store.purgeInactive('L1', { projectId: 'p1', bucket: 'project-memory' })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent(),
    })
    const pruned = pipeline.pruneDeadRefs('p1')
    expect(pruned.l2Deleted).toBe(1)
    expect(store.listActiveEntries('L2', undefined, 'user-preferences')).toHaveLength(0)
  })

  /*
   * 回归护栏（2026-12-05 事故）：批准合并曾误删整个任务目录，raw_turn.db 随之消失，
   * pruneDeadRefs 把所有 task_turn 引用判成死引用，连 project-position 一起
   * invalidate + 物理删除，项目被判回未初始化 → 反复重初始化。
   * project-position 现在免疫幽灵引用清理；其余条目照常清。
   */
  it('raw_turn.db 丢失时 project-position 不被清理，普通条目仍按死引用删除', () => {
    const turn = transcript.appendTurn('p1', 't-vanished', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '这是订单系统；另外回复一律简短',
    })
    const ref = {
      kind: 'task_turn' as const,
      project_id: 'p1',
      task_id: 't-vanished',
      turn_seq: turn.turnSeq,
      ts: turn.createdAt,
    }
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'project-position',
          title: '项目定位',
          body: '电商订单系统',
          extra: { kind: 'fact', wrong: '未定义', right: '电商订单系统' },
          source_ref: ref,
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'short-reply',
          title: '回复简短',
          body: '回复一律简短。',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: ref,
        },
      ],
    })

    // 模拟整个任务目录被删（raw_turn.db 消失）
    transcript.closeTask('p1', 't-vanished')
    rmSync(join(dataDir, 'projects', 'p1', 't-vanished'), { recursive: true, force: true })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent(),
    })
    pipeline.pruneDeadRefs('p1')

    const activeKeys = store
      .listActiveEntries('L1', 'p1', 'project-memory')
      .map((e) => e.entryKey)
    expect(activeKeys).toContain('project-position')
    expect(activeKeys).not.toContain('short-reply')
  })

  it('FileMemoryPort.maintainOnReject 取消排队归纳作业并立刻回退记忆', async () => {
    const tBad = transcript.appendTurn('p1', 't-bad', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '坏任务里的记忆',
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'temp-bad',
          title: '错误规则',
          body: '不该留下来的规则。',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-bad',
            turn_seq: tBad.turnSeq,
            ts: tBad.createdAt,
          },
        },
      ],
    })

    const agent = stubAgent()
    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })
    const port = new FileMemoryPort({ store, pipeline, transcript, closeDrainTimeoutMs: 1 })
    const rollback = vi.spyOn(pipeline, 'rollbackTaskMemories')
    const original = pipeline.consolidateL1.bind(pipeline)
    const consolidate = vi.spyOn(pipeline, 'consolidateL1')
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    consolidate.mockImplementationOnce(async (input) => {
      await blocked
      return original(input)
    })
    vi.spyOn(transcript, 'listUnfinishedTasks').mockReturnValueOnce([
      { taskId: 'busy', lastTurnSeq: 1 }, { taskId: 't-bad', lastTurnSeq: 1 },
    ]).mockReturnValueOnce([
      { taskId: 't-bad', lastTurnSeq: 1 }, { taskId: 'other', lastTurnSeq: 1 },
    ])
    await port.maintainOnStartup('p1')
    await port.maintainOnStartup('p1')
    const rejected = port.maintainOnReject('p1', 't-bad')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const early = rollback.mock.calls.length
    release()
    await rejected
    await port.drainQueue()
    expect(early).toBe(0)
    expect(consolidate.mock.calls.map(([input]) => input.taskId)).toEqual(['busy', 'other'])
    expect(store.listActiveEntries('L1', 'p1', 'project-memory')).toHaveLength(0)
    expect(agent.consolidateL1).not.toHaveBeenCalled()
  })
})
