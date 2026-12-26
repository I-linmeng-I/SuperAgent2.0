/**
 * 针对性复现测试：
 * 1) project-position 与 workflow 在同一轮 consolidateL1 中非互斥，可一次提交同时入库。
 * 2) 复现 RuaCat/t-my33a54z-004 场景：
 *    - Turn 3 工人同时给出项目定位与工作流，Turn 7 用户复述定位并回复「完全正确。」；
 *    - 若 consolidateL1 漏提但 extractProjectPosition 兜底正常，则两者可一同入库；
 *    - 若 consolidateL1 漏提且 extractProjectPosition 失败/返回空/被丢弃/抛错，
 *      仍会提交 workflow 并无条件推进水位线到 maxSeq（8），导致后续无法自动补提。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MemoryMaintenancePipeline,
  PROJECT_POSITION_ENTRY_KEY,
  SqliteMemoryStore,
  type MemoryAgentPort,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

let dataDir: string
let store: SqliteMemoryStore
let transcript: TaskTranscriptStore

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sa2-pos-wf-'))
  transcript = new TaskTranscriptStore(dataDir)
  store = new SqliteMemoryStore({ dataDir, transcriptReader: transcript })
})

afterEach(() => {
  vi.restoreAllMocks()
  store.closeAll()
  transcript.closeAll()
  rmSync(dataDir, { recursive: true, force: true })
})

function stubAgent(over: Partial<MemoryAgentPort> = {}): MemoryAgentPort {
  return {
    consolidateL1: vi.fn(async () => '{"facts":[]}'),
    consolidateWorkflow: vi.fn(async () => '{"facts":[]}'),
    rollupL2: vi.fn(async () => '{"facts":[]}'),
    compactBucket: vi.fn(async () => '{"merges":[],"obsolete":[]}'),
    ...over,
  }
}

function seedBootstrapPlaceholder(projectId: string): void {
  store.commitBatch({
    scope: 'L1',
    project_id: projectId,
    trigger_source: 'bootstrap',
    caller: 'runtime',
    ops: [
      {
        op: 'add',
        bucket: 'workflow',
        entry_key: 'worker',
        title: '默认工人占位',
        body: '初始化前临时占位。',
        extra: { role: 'worker', is_entry: true, bootstrap: true },
        source_refs: [{ kind: 'manual', note: 'seed' }],
      },
    ],
  })
}

function seedRuacat004Conversation(projectId: string, taskId: string): void {
  const turns = [
    { role: 'user' as const, content: '你好。' },
    { role: 'user' as const, content: '请继续' },
    {
      role: 'worker' as const,
      workerName: 'worker',
      content: '项目定位：用 TypeScript 开发的飞书自动化多 Agent 协作平台。\n工作流：plan → coder → reviewer。',
    },
    { role: 'user' as const, content: '请继续' },
    {
      role: 'worker' as const,
      workerName: 'worker',
      content: '请确认以下项目定位与工作流：\n项目定位：飞书自动化多 Agent 协作平台。\n工作流：plan → coder → reviewer。',
    },
    {
      role: 'worker' as const,
      workerName: 'worker',
      content: '已更新 AGENTS.md。',
    },
    {
      role: 'user' as const,
      content: '项目定位：飞书自动化多 Agent 协作平台，支持多角色协作。完全正确。',
    },
    {
      role: 'worker' as const,
      workerName: 'worker',
      content: '好的，初始化收尾完成。',
    },
  ]

  for (const t of turns) {
    transcript.appendTurn(projectId, taskId, {
      sessionId: 's-ruacat-004',
      speakerRole: t.role,
      ...(t.workerName ? { workerName: t.workerName } : {}),
      content: t.content,
    })
  }
}

function makeWorkflowVerdict(factId: string): string {
  return JSON.stringify({
    facts: [
      {
        fact_id: factId,
        about: '工作流定义',
        kind: 'lasting',
        ops: [
          {
            bucket: 'workflow',
            action: 'add',
            entry_key: 'plan',
            title: '规划',
            body: '负责拆解需求。',
            extra: { role: 'plan', is_entry: true, hands_off_to: ['coder'], max_reject_rounds: 3 },
          },
          {
            bucket: 'workflow',
            action: 'add',
            entry_key: 'coder',
            title: '编码',
            body: '负责实现代码。',
            extra: { role: 'coder', is_entry: false, hands_off_to: ['reviewer'], max_reject_rounds: 3 },
          },
          {
            bucket: 'workflow',
            action: 'add',
            entry_key: 'reviewer',
            title: '审查',
            body: '负责审查代码。',
            extra: { role: 'reviewer', is_entry: false, hands_off_to: [], max_reject_rounds: 3 },
          },
        ],
      },
    ],
  })
}

function makePositionVerdict(factId: string): string {
  return JSON.stringify({
    facts: [
      {
        fact_id: factId,
        about: '项目定位',
        kind: 'lasting',
        ops: [
          {
            bucket: 'project-memory',
            action: 'add',
            entry_key: PROJECT_POSITION_ENTRY_KEY,
            title: '项目定位',
            body: '飞书自动化多 Agent 协作平台，支持多角色协作。',
            extra: { kind: 'fact', wrong: '无', right: '飞书自动化多 Agent 协作平台' },
          },
        ],
      },
    ],
  })
}

describe('project-position 与 workflow 并发产出及水位线行为', () => {
  it('单条消息同时包含项目定位和工作流时，一次 consolidateL1 可同时写入两者', async () => {
    const projectId = 'p-both'
    const taskId = 't-both-001'
    seedBootstrapPlaceholder(projectId)

    transcript.appendTurn(projectId, taskId, {
      sessionId: 's1',
      speakerRole: 'user',
      content: '本项目是飞书多 Agent 协作平台；工作流固定为 plan → coder → reviewer。',
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateL1: vi.fn(async ({ candidates }) =>
          makePositionVerdict(candidates[0]!.factId),
        ),
        consolidateWorkflow: vi.fn(async ({ candidates }) =>
          makeWorkflowVerdict(candidates[0]!.factId),
        ),
      }),
    })

    const res = await pipeline.consolidateL1({
      projectId,
      taskId,
      triggerSource: 'bootstrap',
    })

    expect(res.status).toBe('completed')
    const pm = store.listActiveEntries('L1', projectId, 'project-memory')
    const wf = store.listActiveEntries('L1', projectId, 'workflow')
    expect(pm.some((e) => e.entryKey === PROJECT_POSITION_ENTRY_KEY)).toBe(true)
    expect(wf.map((e) => e.entryKey)).toEqual(expect.arrayContaining(['plan', 'coder', 'reviewer']))
  })

  it('RuaCat/t-my33a54z-004 复现：consolidateL1 漏提但兜底正常时，与 workflow 一同入库', async () => {
    const projectId = 'RuaCat'
    const taskId = 't-my33a54z-004'
    seedBootstrapPlaceholder(projectId)
    seedRuacat004Conversation(projectId, taskId)

    const extractProjectPosition = vi.fn(async ({ candidates }) => {
      const turn7 = candidates.find((c) => c.sourceRef.kind === 'task_turn' && c.sourceRef.turn_seq === 7)
      return makePositionVerdict(turn7!.factId)
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateL1: vi.fn(async () => '{"facts":[]}'),
        extractProjectPosition,
        consolidateWorkflow: vi.fn(async ({ candidates }) => {
          const turn7 = candidates.find((c) => c.sourceRef.kind === 'task_turn' && c.sourceRef.turn_seq === 7)
          return makeWorkflowVerdict(turn7!.factId)
        }),
      }),
    })

    const res = await pipeline.consolidateL1({
      projectId,
      taskId,
      triggerSource: 'bootstrap',
    })

    expect(res.status).toBe('completed')
    expect(extractProjectPosition).toHaveBeenCalledOnce()
    const pm = store.listActiveEntries('L1', projectId, 'project-memory')
    const wf = store.listActiveEntries('L1', projectId, 'workflow')
    expect(pm.some((e) => e.entryKey === PROJECT_POSITION_ENTRY_KEY)).toBe(true)
    expect(wf.map((e) => e.entryKey)).toEqual(expect.arrayContaining(['plan', 'coder', 'reviewer']))
  })

  it.each([
    {
      label: '返回空 facts',
      fallback: async () => '{"facts":[]}',
    },
    {
      label: '返回非法 JSON（解析失败）',
      fallback: async () => 'not-json',
    },
    {
      label: '返回无法命中的 fact_id（被丢弃）',
      fallback: async () => makePositionVerdict('F999'),
    },
    {
      label: '抛出异常',
      fallback: async () => {
        throw new Error('simulated LLM failure')
      },
    },
  ])(
    'RuaCat/t-my33a54z-004 方案1验证：extractProjectPosition 兜底 $label 时，workflow 入库且水位不推进到 8，再次执行会重试补提',
    async ({ fallback }) => {
      const projectId = 'RuaCat'
      const taskId = 't-my33a54z-004'
      seedBootstrapPlaceholder(projectId)
      seedRuacat004Conversation(projectId, taskId)

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const extractProjectPosition = vi.fn(fallback)
      const pipeline = new MemoryMaintenancePipeline({
        store,
        transcriptReader: transcript,
        agent: stubAgent({
          consolidateL1: vi.fn(async () => '{"facts":[]}'),
          extractProjectPosition,
          consolidateWorkflow: vi.fn(async ({ candidates }) => {
            const turn7 = candidates.find(
              (c) => c.sourceRef.kind === 'task_turn' && c.sourceRef.turn_seq === 7,
            )
            return makeWorkflowVerdict(turn7!.factId)
          }),
        }),
      })

      const res = await pipeline.consolidateL1({
        projectId,
        taskId,
        triggerSource: 'bootstrap',
      })

      expect(res.status).toBe('completed')
      expect(extractProjectPosition).toHaveBeenCalledOnce()

      const pm = store.listActiveEntries('L1', projectId, 'project-memory')
      const wf = store.listActiveEntries('L1', projectId, 'workflow')
      expect(pm.some((e) => e.entryKey === PROJECT_POSITION_ENTRY_KEY)).toBe(false)
      expect(wf.map((e) => e.entryKey)).toEqual(expect.arrayContaining(['plan', 'coder', 'reviewer']))

      // 方案 1 生效：project-position 缺失时水位不推进到 8
      const wm = store.getWatermark('L1', 'project-memory', taskId, projectId)
      expect(wm?.cvrs0rValue).not.toBe('8')

      // 再次执行 consolidateL1：因水位未到 8，会重新调用 extractProjectPosition 补提
      const res2 = await pipeline.consolidateL1({
        projectId,
        taskId,
        triggerSource: 'bootstrap',
      })
      expect(res2.status).toBe('completed')
      expect(extractProjectPosition).toHaveBeenCalledTimes(2)
      warnSpy.mockRestore()
    },
  )

  it('RuaCat/t-my3aqyry-005 复现：project-position 进入 pmOps 但单条校验被拒时，不推进水位线并打印 warn 日志', async () => {
    const projectId = 'RuaCat'
    const taskId = 't-my3aqyry-005'
    seedBootstrapPlaceholder(projectId)
    seedRuacat004Conversation(projectId, taskId)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const invalidPositionVerdict = (factId: string) =>
      JSON.stringify({
        facts: [
          {
            fact_id: factId,
            about: '项目定位',
            kind: 'lasting',
            ops: [
              {
                bucket: 'project-memory',
                action: 'add',
                entry_key: PROJECT_POSITION_ENTRY_KEY,
                title: '项目定位',
                body: '飞书自动化多 Agent 协作平台，支持多角色协作。',
                // 缺少 extra.wrong / extra.right，会被 apply.ts 单条校验拒绝
                extra: { kind: 'fact' },
              },
            ],
          },
        ],
      })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateL1: vi.fn(async ({ candidates }) => {
          const turn7 = candidates.find(
            (c) => c.sourceRef.kind === 'task_turn' && c.sourceRef.turn_seq === 7,
          )
          return invalidPositionVerdict(turn7!.factId)
        }),
        consolidateWorkflow: vi.fn(async ({ candidates }) => {
          const turn7 = candidates.find(
            (c) => c.sourceRef.kind === 'task_turn' && c.sourceRef.turn_seq === 7,
          )
          return makeWorkflowVerdict(turn7!.factId)
        }),
      }),
    })

    const res = await pipeline.consolidateL1({
      projectId,
      taskId,
      triggerSource: 'bootstrap',
    })

    expect(res.status).toBe('completed')
    // 正常的 workflow op 仍应隔离保留入库
    const wf = store.listActiveEntries('L1', projectId, 'workflow')
    expect(wf.map((e) => e.entryKey)).toEqual(expect.arrayContaining(['plan', 'coder', 'reviewer']))
    // project-position 未入库
    const pm = store.listActiveEntries('L1', projectId, 'project-memory')
    expect(pm.some((e) => e.entryKey === PROJECT_POSITION_ENTRY_KEY)).toBe(false)
    // 关键断言：水位线不能被推进
    const wm = store.getWatermark('L1', 'project-memory', taskId, projectId)
    expect(wm).toBeUndefined()
    // 关键断言：isolation 失败必须输出 console.warn
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`${PROJECT_POSITION_ENTRY_KEY}`),
    )
    warnSpy.mockRestore()
  })
})
