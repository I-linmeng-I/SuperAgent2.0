import { afterEach, describe, expect, it, vi } from 'vitest'

import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource, PanelTask } from '../../src/panel/types.js'
import type { SettleTaskInput, SettleTaskResult } from '../../src/flows/settle.js'

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

function source(overrides: Partial<PanelDataSource> = {}): PanelDataSource {
  return {
    listProjects: () => [{ id: 'p1', name: '项目一', repoPath: 'D:/repo', baseBranch: 'main' }],
    getChannelStates: () => [],
    onChannelStateChange: () => () => undefined,
    ...overrides,
  }
}

function task(taskId: string, title: string): PanelTask {
  return {
    taskId,
    title,
    phase: 'active',
    currentAgent: 'coder',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

async function start(dataSource: PanelDataSource): Promise<string> {
  server = await startPanelServer({ source: dataSource, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })
  return server.url
}

function settleResult(input: SettleTaskInput): SettleTaskResult {
  return input.mode === 'approve'
    ? { status: 'merged', message: '已合并' }
    : input.mode === 'delete' || input.mode === 'reject'
      ? { status: input.mode === 'delete' ? 'deleted' : 'rejected', message: '已删除' }
      : { status: 'card', message: '已发卡' }
}

describe('面板 active 任务 API', () => {
  it('GET /api/tasks 返回空列表与多任务，并保留任务字段', async () => {
    const listActiveTasks = vi.fn(async () => [] as PanelTask[])
    const url = await start(source({ listActiveTasks }))
    const empty = await fetch(`${url}/api/tasks?projectId=p1`)
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({ ok: true, tasks: [] })
    await server?.close()

    const tasks = [task('t1', '第一项'), task('t2', '第二项')]
    listActiveTasks.mockResolvedValue(tasks)
    server = await startPanelServer({ source: source({ listActiveTasks }), port: 0, heartbeatMs: 0 })
    const res = await fetch(`${server.url}/api/tasks?projectId=p1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, tasks })
    expect(listActiveTasks).toHaveBeenLastCalledWith('p1')
  })

  it('GET /api/tasks 校验项目与方法；未接能力与读取异常不伪成功', async () => {
    let url = await start(source())
    expect((await fetch(`${url}/api/tasks`)).status).toBe(400)
    expect((await fetch(`${url}/api/tasks?projectId=unknown`)).status).toBe(400)
    expect((await fetch(`${url}/api/tasks?projectId=p1`, { method: 'POST' })).status).toBe(405)
    expect((await fetch(`${url}/api/tasks?projectId=p1`)).status).toBe(501)
    await server?.close()

    server = await startPanelServer({
      source: source({
        listActiveTasks: async () => {
          throw new Error('记忆读取失败')
        },
      }),
      port: 0,
      heartbeatMs: 0,
    })
    url = server.url
    const failed = await fetch(`${url}/api/tasks?projectId=p1`)
    expect(failed.status).toBe(500)
    expect(await failed.json()).toMatchObject({
      ok: false,
      error: 'task_list_failed',
      message: '记忆读取失败',
      tasks: [],
    })
  })

  it.each(['approve', 'delete', 'reject'] as const)('POST settle 把 %s 原样交给共享结算服务', async (action) => {
    const settleTask = vi.fn(async (input: SettleTaskInput) => settleResult(input))
    const url = await start(source({ settleTask }))
    const res = await fetch(`${url}/api/tasks/t1/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'p1', action }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, result: settleResult({
      projectId: 'p1', taskId: 't1', mode: action, sourceId: `panel:p1/t1:${action}`,
    }) })
    expect(settleTask).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 't1',
      mode: action,
      sourceId: `panel:p1/t1:${action}`,
    })
  })

  it('POST settle 拒绝非法正文、项目、taskId、action 与方法', async () => {
    const settleTask = vi.fn(async (input: SettleTaskInput) => settleResult(input))
    const url = await start(source({ settleTask }))
    const post = (path: string, body: unknown): Promise<Response> => fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

    expect((await post('/api/tasks/t1/settle', '{bad json')).status).toBe(400)
    expect((await post('/api/tasks/t1/settle', [])).status).toBe(400)
    expect((await post('/api/tasks/t1/settle', { projectId: 'unknown', action: 'approve' })).status).toBe(400)
    expect((await post('/api/tasks//settle', { projectId: 'p1', action: 'approve' })).status).toBe(400)
    expect((await post('/api/tasks/t1/settle', { projectId: 'p1', action: 'rework' })).status).toBe(400)
    expect((await fetch(`${url}/api/tasks/t1/settle`)).status).toBe(405)
    expect(settleTask).not.toHaveBeenCalled()
  })

  it('POST settle 未接能力返回 501，业务失败返回 409，异常返回 500', async () => {
    let url = await start(source())
    const post = async (): Promise<Response> => fetch(`${url}/api/tasks/t1/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'p1', action: 'approve' }),
    })
    expect((await post()).status).toBe(501)
    await server?.close()

    const failedResult: SettleTaskResult = { status: 'failed', message: '门禁失败' }
    server = await startPanelServer({
      source: source({ settleTask: async () => failedResult }),
      port: 0,
      heartbeatMs: 0,
    })
    url = server.url
    const conflict = await post()
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toEqual({ ok: false, result: failedResult })
    await server?.close()

    server = await startPanelServer({
      source: source({
        settleTask: async () => {
          throw new Error('runtime 不可用')
        },
      }),
      port: 0,
      heartbeatMs: 0,
    })
    url = server.url
    const thrown = await post()
    expect(thrown.status).toBe(500)
    expect(await thrown.json()).toMatchObject({ ok: false, error: 'task_settle_failed', message: 'runtime 不可用' })
  })

  it('无 channel 的项目也声明任务管理能力，前端只提供合并、重开与删除', async () => {
    const url = await start(source({
      listActiveTasks: async () => [],
      settleTask: async (input) => settleResult(input),
    }))
    const state = await (await fetch(`${url}/api/state`)).json() as {
      projects: Array<{ id: string; channel?: unknown }>
      capabilities: { manageTasks: boolean }
    }
    expect(state.projects).toHaveLength(1)
    expect(state.projects[0]).not.toHaveProperty('channel')
    expect(state.capabilities.manageTasks).toBe(true)

    const js = await (await fetch(`${url}/app.js`)).text()
    expect(js.match(/card\.append\(taskControls\(row\.id\)\)/g)).toHaveLength(2)
    expect(js).toContain("el('button', 'btn', approvePending ? '合并中…' : '合并')")
    expect(js).toContain('合并会把本任务改动合并进主线；临时工作区会保留，任务仍可继续对话修改。确认合并？')
    expect(js).toContain('删除会删除本任务并清理临时工作区，任务彻底结束、无法继续对话，不可撤销。继续？')
    expect(js).toContain('已合并修改内容，临时工作区保留，仍然可继续对话。')
    expect(js).toContain('已删除任务并清理临时工作区，任务已彻底结束、无法继续对话。')
    expect(js).toContain("el('button', 'btn danger', deletePending ? '删除中…' : '删除')")
    expect(js).toContain("settleTask(projectId, task.taskId, 'delete')")
    expect(js).not.toContain('打回')
    expect(js).not.toContain('驳回')

    await server?.close()
    server = await startPanelServer({ source: source(), port: 0, heartbeatMs: 0 })
    const readOnly = await (await fetch(`${server.url}/api/state`)).json() as {
      capabilities: { manageTasks: boolean }
    }
    expect(readOnly.capabilities.manageTasks).toBe(false)
  })
})
