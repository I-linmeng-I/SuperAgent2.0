/**
 * 产物回传与网页端口注入的接线（`flows/inbound.ts`）：
 * - 每棒结束就回传 `artifacts.json` 声明的产物（用户靠截图确认进度，不等合并）；
 * - 建单时分配端口并写进章程，本棒产出要求里带上 `127.0.0.1:<port>`。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { ARTIFACTS_FILE_NAME } from '../../src/domain/artifacts.js'
import { deliverRoundArtifacts, handleInbound } from '../../src/flows/inbound.js'
import { PROJECT, TASK, decisionFixture, makeInboundHarness, memEntry } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '帮我写一篇短讯',
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_2',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    ...over,
  }
}

/** 项目已初始化（否则消息会被初始化闸门拦下，不推进任何一棒） */
const POSITION = () => memEntry('project-memory', 'project-position', { text: '自动化工厂' })

/** 在 worktree 里铺一个真实文件 + 指向它的 `artifacts.json` */
function seedArtifacts(worktree: string): void {
  mkdirSync(join(worktree, 'out'), { recursive: true })
  writeFileSync(join(worktree, 'out', '短讯.txt'), '正文')
  writeFileSync(
    join(worktree, ARTIFACTS_FILE_NAME),
    JSON.stringify({ artifacts: [{ path: 'out/短讯.txt', label: '短讯' }] }),
    'utf8',
  )
}

describe('DELIVER-01 每棒结束就回传产物', () => {
  it('把 artifacts.json 声明的文件交给回传入口，并删掉清单本身', async () => {
    const deliverArtifacts = vi.fn(async () => undefined)
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: {
        'project-memory': [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
      deliverArtifacts,
    })
    seedArtifacts(h.worktree)

    await handleInbound(h.deps, msg({ taskId: TASK }))

    // 只在「本棒结束」发一次：结单的 final 读到的是已清空的清单
    expect(deliverArtifacts).toHaveBeenCalledTimes(1)
    const call = deliverArtifacts.mock.calls[0]![0] as {
      projectId: string
      taskId: string
      sourceId: string
      artifacts: Array<{ fileName: string; label: string; kind: string }>
    }
    expect(call.projectId).toBe(PROJECT)
    expect(call.taskId).toBe(TASK)
    expect(call.sourceId).toMatch(/^round:/)
    expect(call.artifacts).toHaveLength(1)
    expect(call.artifacts[0]?.fileName).toBe('短讯.txt')
    expect(call.artifacts[0]?.label).toBe('短讯')
    expect(call.artifacts[0]?.kind).toBe('file')

    // 清单不进任务分支
    expect(existsSync(join(h.worktree, ARTIFACTS_FILE_NAME))).toBe(false)
  })

  it('仍有下一棒时，这一棒结束就回传', async () => {
    const deliverArtifacts = vi.fn(async () => undefined)
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: null, action: '结单' }),
      ],
      entries: {
        'project-memory': [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
      workerReplies: ['第一棒完成', '第二棒完成'],
      deliverArtifacts,
    })
    seedArtifacts(h.worktree)

    await handleInbound(h.deps, msg({ taskId: TASK }))

    // 第二棒没有重写清单，不能把第一棒的产物再发一遍
    expect(deliverArtifacts).toHaveBeenCalledTimes(1)
  })

  it('未接回传入口时不抛错（离线 / 未接通信层）', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: {
        'project-memory': [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
    })
    seedArtifacts(h.worktree)

    await expect(handleInbound(h.deps, msg({ taskId: TASK }))).resolves.toBeDefined()
  })
})

describe('DELIVER-04 每一棒都回传', () => {
  it('每一棒都各发各的产物（两棒 = 两次回传，轮次不同）', async () => {
    const deliverArtifacts = vi.fn(async () => undefined)
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: null, action: '结单' }),
      ],
      entries: {
        'project-memory': [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
      workerReplies: ['第一棒完成', '第二棒完成'],
      deliverArtifacts,
      onWorkerRound: (round, worktree) => {
        mkdirSync(join(worktree, 'out'), { recursive: true })
        const fileName = `shot-${round}.png`
        writeFileSync(join(worktree, 'out', fileName), `第 ${round} 棒截图`)
        writeFileSync(
          join(worktree, ARTIFACTS_FILE_NAME),
          JSON.stringify({ artifacts: [{ path: `out/${fileName}` }] }),
          'utf8',
        )
      },
    })

    await handleInbound(h.deps, msg({ taskId: TASK }))

    expect(deliverArtifacts).toHaveBeenCalledTimes(2)
    const sourceIds = deliverArtifacts.mock.calls.map(
      (call) => (call[0] as { sourceId: string }).sourceId,
    )
    expect(sourceIds[0]).toMatch(/^round:/)
    expect(sourceIds[1]).toMatch(/^round:/)
    expect(sourceIds[0]).not.toBe(sourceIds[1])
    const first = deliverArtifacts.mock.calls[0]![0] as {
      artifacts: Array<{ fileName: string }>
    }
    const second = deliverArtifacts.mock.calls[1]![0] as {
      artifacts: Array<{ fileName: string }>
    }
    expect(first.artifacts[0]?.fileName).toBe('shot-1.png')
    expect(second.artifacts[0]?.fileName).toBe('shot-2.png')
  })
})

describe('DELIVER-03 发出后清空清单，发送失败保留', () => {
  function worktreeWithArtifacts(): string {
    const worktree = mkdtempSync(join(tmpdir(), 'sa-artifacts-'))
    seedArtifacts(worktree)
    return worktree
  }

  it('发送成功后写回空数组，下一棒不重写就不再发', async () => {
    const worktree = worktreeWithArtifacts()
    const deliverArtifacts = vi.fn(async () => undefined)

    await deliverRoundArtifacts({ deliverArtifacts }, PROJECT, TASK, worktree, 'round:2')
    expect(deliverArtifacts).toHaveBeenCalledTimes(1)
    expect(
      JSON.parse(readFileSync(join(worktree, ARTIFACTS_FILE_NAME), 'utf8')),
    ).toEqual({ artifacts: [] })

    await deliverRoundArtifacts({ deliverArtifacts }, PROJECT, TASK, worktree, 'round:3')
    expect(deliverArtifacts).toHaveBeenCalledTimes(1)
  })

  it('发送失败时保留清单，留给结单的 final 兜底', async () => {
    const worktree = worktreeWithArtifacts()
    const deliverArtifacts = vi.fn(async () => {
      throw new Error('lark down')
    })

    await deliverRoundArtifacts({ deliverArtifacts }, PROJECT, TASK, worktree, 'round:2')

    const raw = readFileSync(join(worktree, ARTIFACTS_FILE_NAME), 'utf8')
    expect(JSON.parse(raw).artifacts).toHaveLength(1)
  })
})

describe('DELIVER-02 网页端口：建单分配 + 注入本棒产出要求', () => {
  it('建单时把分配到的端口写进章程', async () => {
    const allocatePort = vi.fn(async () => 4411)
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: { 'project-memory': [POSITION()] },
      allocatePort,
    })

    await handleInbound(h.deps, msg())

    expect(allocatePort).toHaveBeenCalledTimes(1)
    const createOp = h.ops.find(
      (op) => op.bucket === 'active-tasks' && op.op === 'add',
    ) as { extra?: Record<string, unknown> } | undefined
    expect(createOp?.extra?.['web_port']).toBe(4411)
  })

  it('章程带端口时，工人 prompt 里出现 127.0.0.1:<port>', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: {
        'project-memory': [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
      charter: { web_port: 4455 },
    })

    await handleInbound(h.deps, msg({ taskId: TASK }))

    expect(h.workerPrompts).toHaveLength(1)
    expect(h.workerPrompts[0]).toContain('127.0.0.1:4455')
  })

  it('没分配到端口（池满）时不注入端口行', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: {
        'project-memory': [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
    })

    await handleInbound(h.deps, msg({ taskId: TASK }))

    expect(h.workerPrompts[0]).not.toContain('127.0.0.1:')
  })
})

