/**
 * 「启动服务」按钮回调：只服务可运行端口服务、只认发起人、重开先杀旧进程、
 * 端口没起来如实回一句「还没连上」。
 */

import { describe, expect, it, vi } from 'vitest'

import { handleServiceCardAction, type ServiceActionDeps } from '../../src/flows/service-action.js'
import type { ServiceRunnerPort } from '../../src/flows/service-run.js'
import { charterFixture } from './inbound-harness.js'

const TASK = 't1'

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'start-service',
    projectId: 'p1',
    taskId: TASK,
    command: 'npm',
    args: ['run', 'dev'],
    port: 4402,
    label: '网页预览',
    ...over,
  }
}

function makeRunner(over: Partial<ServiceRunnerPort> = {}): ServiceRunnerPort & {
  start: ReturnType<typeof vi.fn>
  killOwner: ReturnType<typeof vi.fn>
  waitListening: ReturnType<typeof vi.fn>
} {
  return {
    worktreeExists: () => true,
    isListening: async () => false,
    killOwner: vi.fn(async () => undefined),
    start: vi.fn(async () => ({ started: true, pid: 1234 })),
    waitListening: vi.fn(async () => true),
    ...over,
  } as ServiceRunnerPort & {
    start: ReturnType<typeof vi.fn>
    killOwner: ReturnType<typeof vi.fn>
    waitListening: ReturnType<typeof vi.fn>
  }
}

function makeDeps(over: {
  charter?: ReturnType<typeof charterFixture> | undefined
  runner?: ServiceRunnerPort
} = {}): {
  deps: ServiceActionDeps
  notices: string[]
} {
  const notices: string[] = []
  const deps: ServiceActionDeps = {
    memory: {
      readCharter: vi.fn(async () => ('charter' in over ? over.charter : charterFixture({ web_port: 4402 }))),
    },
    worktreePathFor: () => '/tmp/worktree',
    notify: {
      sendNotice: vi.fn(async (input: { text: string }) => {
        notices.push(input.text)
      }),
    },
    runner: over.runner ?? makeRunner(),
  }
  return { deps, notices }
}

describe('SVC-ACTION handleServiceCardAction', () => {
  it('SVC-ACTION-01 正常启动：用载荷里的命令，回执带地址', async () => {
    const runner = makeRunner()
    const { deps, notices } = makeDeps({ runner })

    const outcome = await handleServiceCardAction(deps, { projectId: 'p1', value: payload() })

    expect(outcome).toBe('started')
    expect(runner.start).toHaveBeenCalledWith({
      command: 'npm',
      args: ['run', 'dev'],
      cwd: '/tmp/worktree',
      port: 4402,
    })
    expect(notices.join('\n')).toContain('http://127.0.0.1:4402')
  })

  it('SVC-ACTION-02 端口已被监听 → 先杀旧监听者再启动（重开语义）', async () => {
    const runner = makeRunner({ isListening: async () => true })
    const { deps } = makeDeps({ runner })

    expect(await handleServiceCardAction(deps, { projectId: 'p1', value: payload() })).toBe('started')
    expect(runner.killOwner).toHaveBeenCalledWith(4402, '/tmp/worktree')
    expect(runner.start).toHaveBeenCalledTimes(1)
  })

  it('SVC-ACTION-03 任务已删除（读不到章程）→ closed，不启动', async () => {
    const runner = makeRunner()
    const { deps, notices } = makeDeps({ charter: undefined, runner })

    expect(await handleServiceCardAction(deps, { projectId: 'p1', value: payload() })).toBe('closed')
    expect(runner.start).not.toHaveBeenCalled()
    expect(notices.join()).toContain('删除')
  })

  it('SVC-ACTION-04 worktree 已清理 → closed，不启动', async () => {
    const runner = makeRunner({ worktreeExists: () => false })
    const { deps } = makeDeps({ runner })

    expect(await handleServiceCardAction(deps, { projectId: 'p1', value: payload() })).toBe('closed')
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('SVC-ACTION-05 不是发起人 → denied，不启动', async () => {
    const runner = makeRunner()
    const { deps } = makeDeps({
      charter: charterFixture({ web_port: 4402, initiator_user_id: 'u-owner' }),
      runner,
    })

    expect(
      await handleServiceCardAction(deps, {
        projectId: 'p1',
        value: payload(),
        operatorId: 'u-intruder',
      }),
    ).toBe('denied')
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('SVC-ACTION-06 卡片端口与章程不一致（过期卡）→ ignored', async () => {
    const runner = makeRunner()
    const { deps } = makeDeps({
      charter: charterFixture({ web_port: 4403 }),
      runner,
    })

    expect(
      await handleServiceCardAction(deps, { projectId: 'p1', value: payload({ port: 4402 }) }),
    ).toBe('ignored')
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('GP-4 跨项目、缺端口和已释放的旧卡都不能回收或启动服务', async () => {
    const runner = makeRunner({ isListening: async () => true })
    const { deps } = makeDeps({ runner })
    const released = makeDeps({ runner, charter: charterFixture({ web_port: undefined }) })
    for (const [target, value] of [
      [deps, payload({ projectId: 'p2' })],
      [deps, payload({ port: undefined })],
      [released.deps, payload()],
    ] as const) {
      expect(await handleServiceCardAction(target, { projectId: 'p1', value })).toBe('ignored')
    }
    expect(runner.killOwner).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('GP-5 无法确认监听者归属时停止重启，避免把其他服务当成本任务', async () => {
    const runner = makeRunner({
      isListening: async () => true,
      killOwner: async () => { throw new Error('无法确认归属') },
    })
    const { deps, notices } = makeDeps({ runner })
    expect(await handleServiceCardAction(deps, { projectId: 'p1', value: payload() })).toBe('start-failed')
    expect(notices.join()).toContain('无法确认归属')
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('SVC-ACTION-07 命令没起来 → start-failed，回执说明原因', async () => {
    const runner = makeRunner({
      start: vi.fn(async () => ({ started: false, detail: 'spawn npm ENOENT' })),
    })
    const { deps, notices } = makeDeps({ runner })

    expect(await handleServiceCardAction(deps, { projectId: 'p1', value: payload() })).toBe(
      'start-failed',
    )
    expect(notices.join()).toContain('没能启动')
  })

  it('SVC-ACTION-08 命令发出但端口没起来 → start-failed，提示稍后再试', async () => {
    const runner = makeRunner({ waitListening: vi.fn(async () => false) })
    const { deps, notices } = makeDeps({ runner })

    expect(await handleServiceCardAction(deps, { projectId: 'p1', value: payload() })).toBe(
      'start-failed',
    )
    expect(notices.join()).toContain('还没能连上')
  })

  it('SVC-ACTION-09 非法载荷 → ignored，什么都不做', async () => {
    const runner = makeRunner()
    const { deps, notices } = makeDeps({ runner })

    expect(
      await handleServiceCardAction(deps, { projectId: 'p1', value: { action: 'nope' } }),
    ).toBe('ignored')
    expect(runner.start).not.toHaveBeenCalled()
    expect(notices).toHaveLength(0)
  })
})
