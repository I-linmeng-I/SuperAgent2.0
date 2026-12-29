import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildCreateTaskOps } from '../../src/flows/lifecycle.js'
import { FileMemoryPort } from '../../src/flows/memory-port.js'
import { TaskPortPool } from '../../src/flows/task-ports.js'
import { MemoryMaintenancePipeline } from '../../src/memory/maintenance.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

describe('跨项目端口登记', () => {
  let dataDir: string
  let store: SqliteMemoryStore
  let transcript: TaskTranscriptStore
  let memory: FileMemoryPort
  const projects = ['alpha', 'beta']
  const pool = (busy: (port: number) => boolean = () => false) =>
    new TaskPortPool(memory, projects, async (port) => busy(port))

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sa-ports-'))
    transcript = new TaskTranscriptStore(dataDir)
    store = new SqliteMemoryStore({ dataDir, transcriptReader: transcript })
    const unexpected = async (): Promise<never> => { throw new Error('端口分配不应调用模型') }
    const pipeline = new MemoryMaintenancePipeline({
      store, transcriptReader: transcript,
      agent: {
        consolidateL1: unexpected, consolidateWorkflow: unexpected,
        rollupL2: unexpected, compactBucket: unexpected,
      },
    })
    memory = new FileMemoryPort({ store, pipeline, transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(dataDir, { recursive: true, force: true })
  })

  function create(projectId: string, taskId = 'same') {
    return async (webPort: number | undefined) => {
      const turn = transcript.appendTurn(projectId, taskId, {
        sessionId: taskId, speakerRole: 'user', content: taskId,
      })
      const result = await memory.commitBatch({
        scope: 'L1', project_id: projectId, caller: 'flow', trigger_source: 'task_lifecycle',
        ops: buildCreateTaskOps({
          projectId, taskId, webPort, hasWorkflow: true, title: taskId, body: taskId,
          workerSessionId: taskId, topicId: taskId, chatId: projectId, rootMessageId: taskId,
          sourceRef: {
            kind: 'task_turn', project_id: projectId, task_id: taskId,
            turn_seq: turn.turnSeq, ts: turn.createdAt,
          },
        }),
      })
      expect(result.accepted, JSON.stringify(result)).toBe(true)
    }
  }

  const port = async (project: string, task = 'same') =>
    (await memory.readCharter(project, task))?.web_port

  it('GP-1 并发建单，即使项目间任务同名且尚未监听也独占端口', async () => {
    const ports = pool()
    await Promise.all([
      ports.assign(async (value) => {
        await new Promise((resolve) => setImmediate(resolve))
        await create('alpha')(value)
      }),
      ports.assign(create('beta')),
    ])
    expect(await port('alpha')).toBe(4400)
    expect(await port('beta')).toBe(4401)
  })

  it('GP-2 写入失败释放分配权，重启后保留登记，删除后仍跳过被占用端口', async () => {
    const ports = pool()
    await expect(ports.assign(async () => { throw new Error('拒绝写入') })).rejects.toThrow('拒绝写入')
    await ports.assign(create('alpha'))
    expect(await port('alpha')).toBe(4400)
    await pool().assign(create('beta'))
    expect(await port('beta')).toBe(4401)
    await memory.closeTask({ projectId: 'alpha', taskId: 'same', reason: '删除' })
    await pool((n) => n === 4400).assign(create('alpha', 'busy'))
    expect(await port('alpha', 'busy')).toBe(4402)
    await ports.assign(create('beta', 'reuse'))
    expect(await port('beta', 'reuse')).toBe(4400)
  })

  it('GP-3a 已有重号保留真实服务，修复后再次启动不改号', async () => {
    await create('alpha')(4400)
    await create('beta')(4400)
    await create('beta', 'other')(4401)
    await pool((n) => n === 4400).repairDuplicates(async (_, project) => project === 'beta')
    await pool().repairDuplicates(async () => false)
    expect(await port('alpha')).toBe(4402)
    expect(await port('beta')).toBe(4400)
    expect(await port('beta', 'other')).toBe(4401)
  })

  it('GP-3b 归属不明，两项目均避开旧端口', async () => {
    await create('alpha')(4400)
    await create('beta')(4400)
    await pool((n) => n === 4400).repairDuplicates(async () => false)
    expect(await port('alpha')).toBe(4401)
    expect(await port('beta')).toBe(4402)
  })

  it('GP-3c 空闲重号仅保留一份，池满时移除其余重号且保留任务', async () => {
    await create('alpha')(4400)
    await create('beta')(4400)
    await pool((n) => n !== 4400).repairDuplicates(async () => false)
    expect(await port('alpha')).toBe(4400)
    const charter = await memory.readCharter('beta', 'same')
    expect(charter?.task_id).toBe('same')
    expect(charter).not.toHaveProperty('web_port')
  })
})
