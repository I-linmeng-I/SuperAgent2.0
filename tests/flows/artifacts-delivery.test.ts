/**
 * 产物回传与网页端口注入的接线（`flows/inbound.ts`）：
 * - 审计放行、结单时才回传 `artifacts.json` 声明的产物；
 * - 建单时分配端口并写进章程，本棒产出要求里带上 `127.0.0.1:<port>`。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { ARTIFACTS_FILE_NAME } from '../../src/domain/artifacts.js'
import { handleInbound } from '../../src/flows/inbound.js'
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
const POSITION = () => memEntry('calibration', 'project-position', { text: '自动化工厂' })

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

describe('DELIVER-01 结单（PASS + 无下一棒）才回传产物', () => {
  it('把 artifacts.json 声明的文件交给回传入口，并删掉清单本身', async () => {
    const deliverArtifacts = vi.fn(async () => undefined)
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: {
        calibration: [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
      deliverArtifacts,
    })
    seedArtifacts(h.worktree)

    await handleInbound(h.deps, msg({ taskId: TASK }))

    expect(deliverArtifacts).toHaveBeenCalledTimes(1)
    const call = deliverArtifacts.mock.calls[0]![0] as {
      projectId: string
      taskId: string
      artifacts: Array<{ fileName: string; label: string; kind: string }>
    }
    expect(call.projectId).toBe(PROJECT)
    expect(call.taskId).toBe(TASK)
    expect(call.artifacts).toHaveLength(1)
    expect(call.artifacts[0]?.fileName).toBe('短讯.txt')
    expect(call.artifacts[0]?.label).toBe('短讯')
    expect(call.artifacts[0]?.kind).toBe('file')

    // 清单不进任务分支
    expect(existsSync(join(h.worktree, ARTIFACTS_FILE_NAME))).toBe(false)
  })

  it('未结单（仍有下一棒）不回传', async () => {
    const deliverArtifacts = vi.fn(async () => undefined)
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: 'worker', action: '继续' })],
      entries: {
        calibration: [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
      workerReplies: ['第一棒完成', '第二棒完成'],
      deliverArtifacts,
    })
    seedArtifacts(h.worktree)

    await handleInbound(h.deps, msg({ taskId: TASK }))

    expect(deliverArtifacts).not.toHaveBeenCalled()
  })

  it('未接回传入口时不抛错（离线 / 未接通信层）', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: {
        calibration: [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
    })
    seedArtifacts(h.worktree)

    await expect(handleInbound(h.deps, msg({ taskId: TASK }))).resolves.toBeDefined()
  })
})

describe('DELIVER-02 网页端口：建单分配 + 注入本棒产出要求', () => {
  it('建单时把分配到的端口写进章程', async () => {
    const allocatePort = vi.fn(async () => 4411)
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: { calibration: [POSITION()] },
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
        calibration: [POSITION()],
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
        calibration: [POSITION()],
        'active-tasks': [memEntry('active-tasks', TASK, {})],
      },
    })

    await handleInbound(h.deps, msg({ taskId: TASK }))

    expect(h.workerPrompts[0]).not.toContain('127.0.0.1:')
  })
})
