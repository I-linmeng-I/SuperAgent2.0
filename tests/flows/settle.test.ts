import { describe, expect, it, vi } from 'vitest'

import { computeEffectKey } from '../../src/flows/effect-key.js'
import { createSettleTask, REWIND_FAILED_NOTICE, type SettleTaskResult } from '../../src/flows/settle.js'
import type { TaskSnapshot } from '../../src/flows/worker-report.js'
import type { RewindPoint } from '../../src/harness/types.js'
import {
  makeInboundHarness,
  PROJECT,
  TASK,
  type InboundHarness,
} from './inbound-harness.js'

function fixture(configure?: (harness: InboundHarness) => void) {
  const harness = makeInboundHarness({ decisions: [] })
  configure?.(harness)
  const decide = vi.fn(async () => ({ outcome: 'merged' as const, taskClosed: true }))
  const settle = createSettleTask({ ...harness.deps, decide })
  return { harness, decide, settle }
}

function seedRewindPoint(harness: InboundHarness, turnSeq = 7, eventId = 'evt_before_worker') {
  harness.deps.transcript.recordEffect(PROJECT, TASK, {
    effectKey: computeEffectKey({
      projectId: PROJECT,
      taskId: TASK,
      step: 'rewind-point',
      sourceId: String(turnSeq),
      ordinal: 0,
    }),
    kind: 'rewind-point',
    payload: { eventId },
  })
}

function rewindPoint(eventId: string): RewindPoint {
  return {
    eventId,
    userMessage: '',
    timestamp: '2026-01-01T00:00:00.000Z',
    canRestoreFiles: true,
    fileCount: 1,
    turnChangedFiles: true,
    linesAdded: 1,
    linesRemoved: 0,
    isAutopilotContinuation: false,
  }
}

function seedSessionPoints(harness: InboundHarness, ...eventIds: string[]): void {
  vi.mocked(harness.deps.runtime.listRewindPoints).mockResolvedValue({
    fileChangeTrackingEnabled: true,
    points: eventIds.map(rewindPoint),
  })
}

describe('SETTLE-01 强制结算先立即中止，再进入任务串行队列', () => {
  it('abort 不等待 director；无工人轮次时合法跳过 rewind', async () => {
    const { harness, settle } = fixture()
    const events: string[] = []
    vi.mocked(harness.deps.runtime.abort).mockImplementation(async () => {
      events.push('abort')
    })
    harness.deps.director.run = async (_taskId, fn) => {
      events.push('director')
      return fn()
    }

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_force',
      abortWorker: true,
      rewindLatestWorker: true,
    })

    expect(result.status).toBe('card')
    expect(events.slice(0, 2)).toEqual(['abort', 'director'])
    expect(harness.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(harness.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(harness.git.mergeBaseIntoWorktree).toHaveBeenCalledWith(PROJECT, TASK, 'main')
    expect(harness.notify.sendMergeCard).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `任务 ${TASK} 待合并修改`,
        summary:
          '已完成与原始仓库的冲突检查，请决定是否批准合并（批准后仍可继续聊天；彻底结束任务请用 /delete）。',
      }),
    )
  })

  it('回退目标是被中止的那一轮（会话里最新的回退点），不是上一棒已完成轮', async () => {
    const { harness, settle } = fixture()
    harness.deps.transcript.lastWorkerTurn = () => ({
      turnSeq: 7,
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    seedRewindPoint(harness, 7, 'evt_before_worker')
    seedSessionPoints(harness, 'evt_before_worker', 'evt_aborted_round')

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_force',
      abortWorker: true,
      rewindLatestWorker: true,
    })

    expect(result.status).toBe('card')
    expect(harness.deps.runtime.rewind).toHaveBeenCalledWith(
      PROJECT,
      `worker:${PROJECT}/${TASK}`,
      'evt_aborted_round',
      'conversation',
    )
  })

  it('最新回退点就是上一棒记录的点（没有在飞的轮次）：不回退，保护已完成轮的产出', async () => {
    const { harness, settle } = fixture()
    harness.deps.transcript.lastWorkerTurn = () => ({
      turnSeq: 7,
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    seedRewindPoint(harness, 7, 'evt_before_worker')
    seedSessionPoints(harness, 'evt_before_worker')

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_force',
      abortWorker: true,
      rewindLatestWorker: true,
    })

    expect(result.status).toBe('card')
    expect(harness.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(harness.git.commitWorktree).toHaveBeenCalled()
  })

  it('已完成的轮次没记回退点：无法确认新旧，宁可不退，照常结算', async () => {
    const { harness, settle } = fixture()
    harness.deps.transcript.lastWorkerTurn = () => ({
      turnSeq: 7,
      sessionId: 's-worker',
      speakerRole: 'worker',
      workerName: null,
      content: '',
      attachments: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    seedSessionPoints(harness, 'evt_some_round')

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_force',
      abortWorker: true,
      rewindLatestWorker: true,
    })

    expect(result.status).toBe('card')
    expect(harness.deps.runtime.rewind).not.toHaveBeenCalled()
  })

  it('回退失败：继续结算，并在合并卡上提醒可能留有半成品', async () => {
    const { harness, settle } = fixture()
    vi.mocked(harness.deps.runtime.rewind).mockResolvedValue({
      outcome: 'session-busy',
      restoredFiles: [],
      skippedFiles: [],
    })
    seedSessionPoints(harness, 'evt_aborted_round')

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_force',
      abortWorker: true,
      rewindLatestWorker: true,
    })

    // 回退失败不再一票否决：abort 返回只代表请求发出，会话可能仍在收尾。
    expect(result.status).toBe('card')
    expect(harness.git.mergeBaseIntoWorktree).toHaveBeenCalled()
    expect(harness.notify.sendMergeCard).toHaveBeenCalledWith(
      expect.objectContaining({ warnings: [REWIND_FAILED_NOTICE] }),
    )
  })

  it('abort 挂起超过 15 秒：不再等，继续结算', async () => {
    vi.useFakeTimers()
    try {
      const { harness, settle } = fixture()
      vi.mocked(harness.deps.runtime.abort).mockImplementation(() => new Promise(() => {}))

      const pending = settle({
        projectId: PROJECT,
        taskId: TASK,
        mode: 'card',
        sourceId: 'om_force',
        abortWorker: true,
        rewindLatestWorker: true,
      })
      await vi.advanceTimersByTimeAsync(15_000)
      const result = await pending

      expect(result.status).toBe('card')
      expect(harness.git.mergeBaseIntoWorktree).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('SETTLE-02 基线冲突最多自动修复一轮', () => {
  it('一轮解决：驱动工人、重新同步门禁、提交并发卡；不 abort / rewind', async () => {
    const { harness, settle } = fixture()
    harness.git.mergeBaseIntoWorktree
      .mockResolvedValueOnce({ status: 'conflict', files: ['src/a.ts'] })
      .mockResolvedValueOnce({ status: 'clean' })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'merge-conflict:om_card',
      conflictFiles: ['src/a.ts'],
    })

    expect(result).toEqual({
      status: 'card',
      message: '已重新发送合并卡片，请再次决定。',
    })
    expect(harness.workerPrompts).toHaveLength(1)
    expect(harness.workerPrompts[0]).toContain('src/a.ts')
    expect(harness.workerPrompts[0]).toContain('不要回退任务成果')
    expect(harness.workerPrompts[0]).toContain('暂存和提交由编排层负责')
    expect(harness.git.mergeBaseIntoWorktree).toHaveBeenLastCalledWith(PROJECT, TASK, 'main', ['src/a.ts'])
    expect(harness.deps.runtime.abort).not.toHaveBeenCalled()
    expect(harness.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(harness.git.mergeBaseIntoWorktree).toHaveBeenCalledTimes(2)
    expect(harness.git.commitWorktree).toHaveBeenCalledWith(
      PROJECT,
      TASK,
      '任务\n\n任务：' + TASK,
    )
    expect(harness.notify.sendMergeCard).toHaveBeenCalledTimes(1)
  })

  it('一轮后仍冲突：失败，不提交、不发卡', async () => {
    const { harness, settle } = fixture()
    harness.git.mergeBaseIntoWorktree.mockResolvedValue({
      status: 'conflict',
      files: ['src/a.ts'],
    })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('failed')
    expect(result.message).toContain('一轮修复后仍有冲突')
    expect(harness.workerPrompts).toHaveLength(1)
    // 落盘发生在合并之前（worktree 脏会被 git merge 拒绝），所以失败路径也有一次；
    // 「不提交」指的是修复后不再补提交，任务分支没有多出来的东西。
    expect(harness.git.commitWorktree).toHaveBeenCalledTimes(1)
    expect(harness.notify.sendMergeCard).not.toHaveBeenCalled()
  })

  it('修复轮超时：失败，不再做第二次合并或提交', async () => {
    const { harness, settle } = fixture((current) => {
      current.deps.limits = { nudgeLimit: 0 }
      current.deps.runtime.run = vi.fn(async () => ({
        text: '',
        sessionId: 's-worker',
        toolCalls: 0,
        elapsedMs: 10,
        timedOut: true,
      }))
    })
    harness.git.mergeBaseIntoWorktree.mockResolvedValue({
      status: 'conflict',
      files: ['src/a.ts'],
    })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('failed')
    expect(result.message).toContain('timed out')
    expect(harness.git.mergeBaseIntoWorktree).toHaveBeenCalledTimes(1)
    // 同上：那次是合并前的落盘，修复轮之后没有再提交。
    expect(harness.git.commitWorktree).toHaveBeenCalledTimes(1)
  })
})

describe('SETTLE-03 修复后重读 gates.json 并执行门禁', () => {
  function seedGates(worktree: string, id: string): Promise<void> {
    return import('node:fs/promises').then((fs) =>
      fs.writeFile(
        `${worktree}/gates.json`,
        JSON.stringify({ gates: [{ id, type: 'command_pass', cmd: 'node', args: ['--version'] }] }),
        'utf8',
      ),
    )
  }

  it('使用 worktree 里最新的 gates.json，不复用修复前状态', async () => {
    const runGate = vi.fn(async () => ({
      status: 'pass' as const,
      passedKinds: ['command_pass' as const],
    }))
    const { harness, settle } = fixture((current) => {
      current.deps.runGate = runGate
    })
    await seedGates(harness.worktree, 'new_gate')
    harness.git.mergeBaseIntoWorktree
      .mockResolvedValueOnce({ status: 'conflict', files: ['a.ts'] })
      .mockResolvedValueOnce({ status: 'clean' })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('card')
    expect(runGate).toHaveBeenCalledTimes(1)
    expect(runGate.mock.calls[0]?.[0].gates[0]?.id).toBe('new_gate')
  })

  it('命令门禁失败：照常落盘、照常发卡，失败写进提醒区最前面', async () => {
    const { harness, settle } = fixture((current) => {
      current.deps.runGate = vi.fn(async () => ({
        status: 'fail' as const,
        passedKinds: [],
        failedId: 'build',
        detail: 'exit 1: boom',
      }))
    })
    await seedGates(harness.worktree, 'build')

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    // 门禁只提示不拦路：拦下来用户连合并卡都看不见（卡片「批准」本来就不跑门禁）
    expect(result.status).toBe('card')
    expect(harness.git.commitWorktree).toHaveBeenCalledTimes(1)
    const card = harness.notify.sendMergeCard.mock.calls[0]?.[0] as {
      warnings?: string[]
    }
    expect(card.warnings?.[0]).toContain('门禁 `build` 未通过')
    expect(card.warnings?.[0]).toContain('不影响合并')
    expect(card.warnings?.join('\n')).toContain('exit 1: boom')
  })

  it('有门禁但无执行器：失败，不静默绕过', async () => {
    const { harness, settle } = fixture((current) => {
      current.deps.runGate = undefined
    })
    await seedGates(harness.worktree, 'build')

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('failed')
    expect(result.message).toContain('门禁执行器未接入')
    expect(harness.git.commitWorktree).not.toHaveBeenCalled()
  })
})
describe('SETTLE-04 最终探针与三种出口', () => {
  it('提交后最终 probe 冲突：再对齐一次 → 起修复轮 → 重探干净才发卡', async () => {
    // 对齐与探针之间基线又动了（别人合入）。冲突还留在基线侧，
    // 不先合回 worktree 工人那一轮没有可修的东西 —— 面板「提交」原先就在这里直接失败。
    const { harness, decide, settle } = fixture()
    harness.git.mergeBaseIntoWorktree
      .mockResolvedValueOnce({ status: 'clean' })
      .mockResolvedValueOnce({ status: 'conflict', files: ['late.ts'] })
      .mockResolvedValueOnce({ status: 'clean' })
    harness.git.probeMerge
      .mockResolvedValueOnce({ status: 'conflict', files: ['late.ts'] })
      .mockResolvedValueOnce({ status: 'clean' })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('card')
    expect(harness.workerPrompts).toHaveLength(1)
    expect(harness.workerPrompts[0]).toContain('late.ts')
    expect(harness.git.mergeBaseIntoWorktree).toHaveBeenCalledTimes(3)
    expect(harness.git.probeMerge).toHaveBeenCalledTimes(2)
    expect(harness.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(decide).not.toHaveBeenCalled()
  })

  it('最终检查的修复轮也没解决：失败，不发卡、不做最终决定', async () => {
    const { harness, decide, settle } = fixture()
    harness.git.mergeBaseIntoWorktree
      .mockResolvedValueOnce({ status: 'clean' })
      .mockResolvedValue({ status: 'conflict', files: ['late.ts'] })
    harness.git.probeMerge.mockResolvedValue({ status: 'conflict', files: ['late.ts'] })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('failed')
    expect(result.message).toContain('late.ts')
    expect(harness.workerPrompts).toHaveLength(1)
    expect(harness.git.probeMerge).toHaveBeenCalledTimes(1)
    expect(harness.notify.sendMergeCard).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
  })

  it.each([
    { mode: 'approve' as const, outcome: 'merged' as const, status: 'merged' as const },
    { mode: 'delete' as const, outcome: 'deleted' as const, status: 'deleted' as const },
    { mode: 'reject' as const, outcome: 'rejected' as const, status: 'rejected' as const },
  ])('$mode：先完成同一结算流水线，再做最终决定', async ({ mode, outcome, status }) => {
    const { harness, decide, settle } = fixture()
    decide.mockResolvedValue({ outcome, taskClosed: true })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode,
      sourceId: `panel:${PROJECT}/${TASK}:${mode}`,
      operatorId: 'u1',
    })

    expect(result.status).toBe(status)
    expect(result.message).toBe(
      mode === 'approve'
        ? '已合并修改内容，临时工作区保留，仍然可继续对话。'
        : '已删除任务并清理临时工作区，任务已彻底结束、无法继续对话。',
    )
    const expected = {
      projectId: PROJECT,
      taskId: TASK,
      action: mode,
      sourceId: `panel:${PROJECT}/${TASK}:${mode}`,
      operatorId: 'u1',
    }
    // 批准要带着拼好的合并提交信息下去；驳回不做提交，不该多带字段。
    if (mode === 'approve') {
      expect(decide).toHaveBeenCalledWith({
        ...expected,
        commitMessage: expect.any(String),
      })
    } else {
      expect(decide).toHaveBeenCalledWith(expected)
    }
    expect(harness.notify.sendMergeCard).not.toHaveBeenCalled()
  })

  it.each([
    { outcome: 'denied' as const, message: '只有任务发起人' },
    { outcome: 'conflict' as const, message: '原始仓库再次变化' },
  ])('direct 决定为 $outcome：映射失败，不伪造成结单', async ({ outcome, message }) => {
    const { decide, settle } = fixture()
    decide.mockResolvedValue({ outcome, taskClosed: false })

    const result: SettleTaskResult = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'approve',
      sourceId: 'panel:decision',
    })

    expect(result.status).toBe('failed')
    expect(result.message).toContain(message)
  })
})

describe('SETTLE-05 删除（旧名驳回）是彻底结束，与基线无关', () => {
  it.each([
    { mode: 'delete' as const, outcome: 'deleted' as const, status: 'deleted' as const },
    { mode: 'reject' as const, outcome: 'rejected' as const, status: 'rejected' as const },
  ])(
    '$mode：不跑门禁、不提交、不合并、不探针 —— 门禁执行器未接入也能$mode',
    async ({ mode, outcome, status }) => {
      // 默认 fixture 没接门禁执行器：card/approve 会因「门禁执行器未接入」失败，
      // 删除却能直接结束任务，正好证明它完全不碰这条流水线。
      const { harness, decide, settle } = fixture()
      decide.mockResolvedValue({ outcome, taskClosed: true })

      const result = await settle({
        projectId: PROJECT,
        taskId: TASK,
        mode,
        sourceId: `panel:${mode}`,
      })

      expect(result.status).toBe(status)
      expect(harness.git.commitWorktree).not.toHaveBeenCalled()
      expect(harness.git.mergeBaseIntoWorktree).not.toHaveBeenCalled()
      expect(harness.git.probeMerge).not.toHaveBeenCalled()
      expect(decide).toHaveBeenCalledTimes(1)
    },
  )
})

describe('SETTLE-06 任务目录自己脏挡住合并：落盘后重试一次', () => {
  it('第一次合并返回 worktree-dirty → 再提交一次 → 重试合并成功 → 发卡', async () => {
    const { harness, settle } = fixture()
    harness.git.mergeBaseIntoWorktree
      .mockResolvedValueOnce({ status: 'worktree-dirty', files: ['asset.txt'], detail: 'dirty' })
      .mockResolvedValue({ status: 'clean' })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('card')
    // 一次是合并前的常规落盘，一次是重试前补提交 —— 不是死循环。
    expect(harness.git.commitWorktree).toHaveBeenCalledTimes(2)
    expect(harness.git.mergeBaseIntoWorktree).toHaveBeenCalledTimes(2)
    expect(harness.notify.sendMergeCard).toHaveBeenCalledTimes(1)
  })

  it('重试后仍 worktree-dirty → 失败，不发卡', async () => {
    const { harness, settle } = fixture()
    harness.git.mergeBaseIntoWorktree.mockResolvedValue({
      status: 'worktree-dirty',
      files: ['asset.txt'],
      detail: 'dirty',
    })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('failed')
    expect(result.message).toContain('未提交改动')
    expect(result.message).toContain('asset.txt')
    expect(harness.notify.sendMergeCard).not.toHaveBeenCalled()
  })
})

describe('SETTLE-08 提交信息用任务标题与已完成事项（2026-12-07）', () => {
  function seedCommitMessageSource(harness: InboundHarness) {
    harness.deps.loadSnapshot = async () =>
      ({
        charter: {} as TaskSnapshot['charter'],
        taskTitle: '修复合并提交可读性',
        taskBody: '让 git 历史看得出干了什么',
        workflow: [],
        memoryText: '',
      }) as TaskSnapshot
    const progress = {
      read: vi.fn(async () => ({ done: ['接了标题系统', '接了 done 系统'], todos: [] })),
      write: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    }
    harness.deps.progress = progress
    return progress
  }

  it('落盘提交用标题 + done；done 在 progress.json 被删之前读出来', async () => {
    const { harness, settle } = fixture((current) => {
      seedCommitMessageSource(current)
    })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('card')
    const message = harness.git.commitWorktree.mock.calls[0]?.[2] as string
    expect(message.split('\n')[0]).toBe('修复合并提交可读性')
    expect(message).toContain('- 接了标题系统')
    expect(message).toContain('- 接了 done 系统')
    expect(message).toContain(`任务：${TASK}`)

    const progress = harness.deps.progress as unknown as {
      read: ReturnType<typeof vi.fn>
      remove: ReturnType<typeof vi.fn>
    }
    expect(progress.read).toHaveBeenCalled()
    // 只发卡不结单：progress.json 必须留着，之后的合并提交还要用它拼 done。
    expect(progress.remove).not.toHaveBeenCalled()
  })

  it('面板批准：拼好的信息随 decide 传下去，合并提交同样可读', async () => {
    const harness = makeInboundHarness({ decisions: [] })
    seedCommitMessageSource(harness)
    const decide = vi.fn(async () => ({ outcome: 'merged' as const, taskClosed: true }))
    const settle = createSettleTask({ ...harness.deps, decide })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'approve',
      sourceId: 'panel:approve',
    })

    expect(result.status).toBe('merged')
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'approve',
        commitMessage: expect.stringContaining('- 接了标题系统'),
      }),
    )
  })
})

describe('SETTLE-11 基线远端有未拉取提交：只提示不自动拉取（2026-12-21）', () => {
  it('合并卡提醒区带上远端未拉取提示', async () => {
    const { harness, settle } = fixture()
    harness.git.mergeBaseIntoWorktree.mockResolvedValueOnce({
      status: 'clean',
      remoteUnpulled: 2,
    })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('card')
    const card = harness.notify.sendMergeCard.mock.calls[0]?.[0] as { warnings?: string[] }
    expect(card.warnings?.[0]).toContain('基线分支 `main` 有 2 个远端未拉取提交')
    expect(card.warnings?.[0]).toContain('请自行在原始仓库拉取')
  })

  it('直达合并成功也把远端未拉取提示写进回执', async () => {
    const { harness, settle } = fixture()
    harness.git.mergeBaseIntoWorktree.mockResolvedValueOnce({
      status: 'clean',
      remoteUnpulled: 1,
    })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'approve',
      sourceId: 'panel:approve',
      operatorId: 'u1',
    })

    expect(result.status).toBe('merged')
    expect(result.message).toContain('基线分支 `main` 有 1 个远端未拉取提交')
  })
})

describe('SETTLE-09 门禁只提醒不拦路：失败照样出合并卡（2026-12-12）', () => {
  const VIOLATING = {
    status: 'fail' as const,
    passedKinds: [],
    failedId: 'diff',
    detail: '改动超出允许范围：src/index.ts',
    violations: ['src/index.ts'],
    gates: [{ id: 'diff', type: 'git_diff' as const, ok: false, violations: ['src/index.ts'] }],
  }

  function seedGitDiff(worktree: string): Promise<void> {
    return import('node:fs/promises').then((fs) =>
      fs.writeFile(
        `${worktree}/gates.json`,
        JSON.stringify({ gates: [{ id: 'diff', type: 'git_diff', allow: ['src/flows/'] }] }),
        'utf8',
      ),
    )
  }

  it('git_diff 越界：不起修复轮，照常提交发卡，越界清单在提醒区最前面', async () => {
    const { harness, settle } = fixture((current) => {
      current.deps.runGate = vi.fn(async () => VIOLATING)
    })
    await seedGitDiff(harness.worktree)

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('card')
    // 没人点过按钮，就不能替他起修复轮
    expect(harness.workerPrompts).toHaveLength(0)
    expect(harness.git.commitWorktree).toHaveBeenCalledTimes(1)
    const card = harness.notify.sendMergeCard.mock.calls[0]?.[0] as { warnings?: string[] }
    expect(card.warnings?.[0]).toBe('门禁 `diff` 未通过（只是提醒，不影响合并）')
    expect(card.warnings?.[1]).toBe('- 超出允许范围的改动：src/index.ts')
  })

  it('门禁失败不耽误冲突修复：基线还冲突时照样起修复轮，卡上两件事都写', async () => {
    const { harness, settle } = fixture((current) => {
      current.deps.runGate = vi.fn(async () => VIOLATING)
    })
    await seedGitDiff(harness.worktree)
    harness.git.mergeBaseIntoWorktree
      .mockResolvedValueOnce({ status: 'conflict', files: ['a.ts'] })
      .mockResolvedValueOnce({ status: 'clean' })

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_card',
    })

    expect(result.status).toBe('card')
    expect(harness.workerPrompts).toHaveLength(1)
    const card = harness.notify.sendMergeCard.mock.calls[0]?.[0] as { warnings?: string[] }
    expect(card.warnings?.[0]).toContain('门禁 `diff` 未通过')
  })
})
describe('SETTLE-10 基线脏不是失败：发基线自助卡（2026-12-12）', () => {
  const DIRTY = { status: 'blocked' as const, files: ['AGENTS.md'], detail: 'Your local changes would be overwritten' }

  it('探针说基线脏：发「提交 / 丢弃基线」卡，不 failed、不发合并卡、不结单', async () => {
    const { harness, decide, settle } = fixture()
    harness.git.probeMerge.mockResolvedValue(DIRTY)

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_force_settle',
    })

    expect(result.status).toBe('blocked')
    expect(result.message).toContain('AGENTS.md')
    expect(harness.notify.sendBaselineCard).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      files: ['AGENTS.md'],
      detail: 'Your local changes would be overwritten',
    })
    expect(harness.notify.sendMergeCard).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
  })

  it('面板「提交」遇到基线脏：同样发卡，返回 blocked 而不是失败', async () => {
    const { harness, decide, settle } = fixture()
    harness.git.probeMerge.mockResolvedValue(DIRTY)

    const result = await settle({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'approve',
      sourceId: 'panel:approve',
    })

    // 卡片在 settle 这一层就发了，不必等到 merge-decision
    expect(result.status).toBe('blocked')
    expect(harness.notify.sendBaselineCard).toHaveBeenCalledTimes(1)
    expect(decide).not.toHaveBeenCalled()
  })

  it('对齐与探针之间基线又脏了（merge-decision 已发卡）：返回 blocked，不再报失败文案', async () => {
    const { harness, settle } = fixture()
    harness.git.probeMerge.mockResolvedValue({ status: 'clean' as const })
    const decide = vi.fn(async () => ({ outcome: 'blocked' as const, taskClosed: false }))

    const result = await createSettleTask({ ...harness.deps, decide })({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'approve',
      sourceId: 'panel:approve',
    })

    expect(result.status).toBe('blocked')
    expect(result.message).toContain('基线处理')
    // 卡由 merge-decision 的 announceBlocked 发，settle 不重复发
    expect(harness.notify.sendBaselineCard).not.toHaveBeenCalled()
  })
})
