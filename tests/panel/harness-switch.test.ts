import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createPanelDataSource,
  readProjectCreateDefaults,
  readProjectEditView,
  startPanelServer,
  type PanelServer,
} from '../../src/panel/index.js'
import type { FlowTask } from '../../src/flows/index.js'

let dataDir: string
let server: PanelServer | undefined

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-harness-'))
  await fs.mkdir(path.join(dataDir, 'projects', 'p1'), { recursive: true })
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify(
      {
        defaultProjectId: 'p1',
        providers: {
          openaiP: { type: 'openai', baseUrl: 'https://oa.test/v1', apiKey: 'k1' },
          anthropicP: { type: 'anthropic', baseUrl: 'https://an.test', apiKey: 'k2' },
          azureP: { type: 'azure', baseUrl: 'https://az.test', apiKey: 'k3' },
        },
        models: [
          { id: 'm-openai', provider: 'openaiP' },
          { id: 'm-claude', provider: 'anthropicP' },
          { id: 'm-azure', provider: 'azureP' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  )
  await fs.writeFile(
    path.join(dataDir, 'projects', 'p1', 'project.json'),
    JSON.stringify(
      {
        id: 'p1',
        name: 'Project 1',
        repoPath: '/repo',
        baseBranch: 'main',
        appId: 'cli_1',
        appSecret: 'sec_1',
        models: {
          router: { provider: 'openaiP', model: 'm-openai', tools: [] },
          planner: { provider: 'openaiP', model: 'm-openai', tools: [] },
          worker: { provider: 'openaiP', model: 'm-openai', tools: [] },
          memory: { provider: 'openaiP', model: 'm-openai', tools: [] },
        },
      },
      null,
      2,
    ),
    'utf8',
  )
})

afterEach(async () => {
  await server?.close()
  server = undefined
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
})

describe('panel harness 切换与模型分流', () => {
  it('availableModelsByHarness 为 zcode 过滤掉 azure/google，为 codex 仅保留 openai，copilot 保留全部', async () => {
    const defaults = await readProjectCreateDefaults(dataDir)
    expect(defaults.availableModelsByHarness.copilot).toEqual(['m-openai', 'm-claude', 'm-azure'])
    expect(defaults.availableModelsByHarness.zcode).toEqual(['m-openai', 'm-claude'])
    expect(defaults.availableModelsByHarness.codex).toEqual(['m-openai'])

    const view = await readProjectEditView(dataDir, 'p1')
    expect(view.harness).toBe('copilot')
    expect(view.availableModelsByHarness.zcode).toEqual(['m-openai', 'm-claude'])
    expect(view.availableModelsByHarness.codex).toEqual(['m-openai'])
  })

  it('POST /api/projects/:id/harness：无活跃任务时切换成功并热同步，有活跃任务时 409 拒绝', async () => {    let activeTasks: FlowTask[] = []
    const onHarnessSwitched = vi.fn(async () => {})

    const source = createPanelDataSource(
      { getChannelStates: () => [], onChannelStateChange: () => () => {} },
      [{ id: 'p1', name: 'Project 1', repoPath: '/repo', baseBranch: 'main', harness: 'copilot' }],
      {
        dataDir,
        listActiveTasks: async () => activeTasks,
        onHarnessSwitched,
      },
    )
    server = await startPanelServer({ source, port: 0, dataDir })

    // 1. 无活跃任务：切换为 zcode 成功
    const okRes = await fetch(`${server.url}/api/projects/p1/harness`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness: 'zcode' }),
    })
    expect(okRes.status).toBe(200)
    const okJson = (await okRes.json()) as { ok: boolean; project: { harness: string } }
    expect(okJson.ok).toBe(true)
    expect(okJson.project.harness).toBe('zcode')
    expect(onHarnessSwitched).toHaveBeenCalledWith('p1', 'zcode')

    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8'),
    ) as { harness: string; models: Record<string, { harness: string }> }
    expect(persisted.harness).toBe('zcode')
    expect(persisted.models.worker!.harness).toBe('zcode')

    // 1b. 无活跃任务：切换为 codex 成功
    const codexRes = await fetch(`${server.url}/api/projects/p1/harness`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness: 'codex' }),
    })
    expect(codexRes.status).toBe(200)
    const codexJson = (await codexRes.json()) as { ok: boolean; project: { harness: string } }
    expect(codexJson.ok).toBe(true)
    expect(codexJson.project.harness).toBe('codex')
    expect(onHarnessSwitched).toHaveBeenCalledWith('p1', 'codex')

    // 2. 有活跃任务：拒绝切换并返回 409
    activeTasks = [
      {
        projectId: 'p1',
        taskId: 't-1',
        title: 'active',
        phase: 'active',
        currentAgent: 'worker',
        worktreePath: '/wt',
        branch: 'task/t-1',
      },
    ]
    const blockedRes = await fetch(`${server.url}/api/projects/p1/harness`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness: 'copilot' }),
    })
    expect(blockedRes.status).toBe(409)
    expect(onHarnessSwitched).toHaveBeenCalledTimes(2)

    // 3. 非法 harness 返回 400
    const badRes = await fetch(`${server.url}/api/projects/p1/harness`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness: 'invalid' }),
    })
    expect(badRes.status).toBe(400)
  })

  it('切到 Antigravity：provider 强制落回软件订阅；PUT 指定 BYOK provider 被 400 拒绝', async () => {
    const source = createPanelDataSource(
      { getChannelStates: () => [], onChannelStateChange: () => () => {} },
      [{ id: 'p1', name: 'Project 1', repoPath: '/repo', baseBranch: 'main', harness: 'copilot' }],
      { dataDir, listActiveTasks: async () => [] },
    )
    server = await startPanelServer({ source, port: 0, dataDir })

    const res = await fetch(`${server.url}/api/projects/p1/harness`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness: 'antigravity' }),
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      project: { harness: string; models: Record<string, { provider: string; model: string }> }
    }
    expect(json.project.harness).toBe('antigravity')
    expect(json.project.models.worker!.provider).toBe('软件订阅')
    // 原 BYOK 模型不属于 Antigravity 订阅列表，切过去时清空让用户重选
    expect(json.project.models.worker!.model).toBe('')

    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8'),
    ) as { harness: string; models: Record<string, { provider: string; model: string; harness: string }> }
    expect(persisted.harness).toBe('antigravity')
    expect(persisted.models.worker!.harness).toBe('antigravity')
    expect(persisted.models.worker!.provider).toBe('软件订阅')

    // 试图给 Antigravity 角色配 BYOK provider → 400 且不落盘
    const bad = await fetch(`${server.url}/api/projects/p1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        models: {
          worker: { harness: 'antigravity', provider: 'openaiP', model: 'm-openai' },
        },
      }),
    })
    expect(bad.status).toBe(400)
    const badJson = (await bad.json()) as { message?: string }
    expect(badJson.message).toContain('Antigravity')
    expect(
      JSON.parse(await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8')).models
        .worker.provider,
    ).toBe('软件订阅')
  })

  it('PUT /api/projects/:id 带 harness=antigravity（编辑项目弹层保存）：写盘切到 Antigravity 并落回软件订阅', async () => {
    const source = createPanelDataSource(
      { getChannelStates: () => [], onChannelStateChange: () => () => {} },
      [{ id: 'p1', name: 'Project 1', repoPath: '/repo', baseBranch: 'main', harness: 'copilot' }],
      { dataDir, listActiveTasks: async () => [] },
    )
    server = await startPanelServer({ source, port: 0, dataDir })

    const roles = ['router', 'planner', 'worker', 'memory']
    const models = Object.fromEntries(
      roles.map((role) => [
        role,
        { harness: 'antigravity', provider: '软件订阅', model: 'gemini-helium-high', reasoning: '' },
      ]),
    )
    const res = await fetch(`${server.url}/api/projects/p1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness: 'antigravity', models }),
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      project: {
        harness: string
        models: Record<string, { provider: string; model: string; harness: string }>
      }
    }
    expect(json.ok).toBe(true)
    expect(json.project.harness).toBe('antigravity')
    expect(json.project.models.worker).toMatchObject({
      harness: 'antigravity',
      provider: '软件订阅',
      model: 'gemini-helium-high',
    })

    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8'),
    ) as { harness: string; models: Record<string, { provider: string; model: string; harness: string }> }
    expect(persisted.harness).toBe('antigravity')
    expect(persisted.models.worker).toMatchObject({
      harness: 'antigravity',
      provider: '软件订阅',
      model: 'gemini-helium-high',
    })
  })
})

describe('面板供应商/模型改动热生效', () => {
  const patchBody = (provider: string, model: string): string =>
    JSON.stringify({
      models: {
        router: { provider, model },
        planner: { provider, model },
        worker: { provider, model },
        memory: { provider, model },
      },
    })

  function sourceWith(onModelsChanged: () => Promise<void>, activeTasks: () => FlowTask[]) {
    return createPanelDataSource(
      { getChannelStates: () => [], onChannelStateChange: () => () => {} },
      [{ id: 'p1', name: 'Project 1', repoPath: '/repo', baseBranch: 'main', harness: 'copilot' }],
      { dataDir, listActiveTasks: async () => activeTasks(), onModelsChanged },
    )
  }

  it('无活跃任务时换供应商/模型 → 保存成功并触发运行时热同步', async () => {
    const onModelsChanged = vi.fn(async () => {})
    server = await startPanelServer({ source: sourceWith(onModelsChanged, () => []), port: 0, dataDir })

    const res = await fetch(`${server.url}/api/projects/p1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: patchBody('anthropicP', 'm-claude'),
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; project: { models: { worker: { provider: string; model: string } } } }
    expect(json.project.models.worker.provider).toBe('anthropicP')
    expect(json.project.models.worker.model).toBe('m-claude')
    expect(onModelsChanged).toHaveBeenCalledWith('p1')

    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8'),
    ) as { models: Record<string, { provider: string; model: string }> }
    expect(persisted.models.worker!.provider).toBe('anthropicP')
  })

  it('有轮次在跑时换供应商 → 409 拒绝且不触发热同步', async () => {
    const onModelsChanged = vi.fn(async () => {})
    const activeTasks: FlowTask[] = [
      {
        projectId: 'p1',
        taskId: 't-1',
        title: 'active',
        phase: 'active',
        currentAgent: 'worker',
        worktreePath: '/wt',
        branch: 'task/t-1',
        running: true,
      },
    ]
    server = await startPanelServer({
      source: sourceWith(onModelsChanged, () => activeTasks),
      port: 0,
      dataDir,
    })

    const res = await fetch(`${server.url}/api/projects/p1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: patchBody('anthropicP', 'm-claude'),
    })
    expect(res.status).toBe(409)
    expect(onModelsChanged).not.toHaveBeenCalled()
  })

  it('有轮次在跑时只换模型（供应商不变）→ 允许保存，但不热同步', async () => {
    const onModelsChanged = vi.fn(async () => {})
    const activeTasks: FlowTask[] = [
      {
        projectId: 'p1',
        taskId: 't-1',
        title: 'active',
        phase: 'active',
        currentAgent: 'worker',
        worktreePath: '/wt',
        branch: 'task/t-1',
        running: true,
      },
    ]
    server = await startPanelServer({
      source: sourceWith(onModelsChanged, () => activeTasks),
      port: 0,
      dataDir,
    })

    const res = await fetch(`${server.url}/api/projects/p1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: patchBody('openaiP', 'm-azure'),
    })
    expect(res.status).toBe(200)
    expect(onModelsChanged).not.toHaveBeenCalled()
  })

  it('任务停在 waiting_user（没有轮次在跑）→ 换供应商也允许，并触发热同步', async () => {
    const onModelsChanged = vi.fn(async () => {})
    const parked: FlowTask[] = [
      {
        projectId: 'p1',
        taskId: 't-1',
        title: '卡在等用户',
        phase: 'waiting_user',
        currentAgent: 'planner',
        updatedAt: '2026-01-01T00:00:00.000Z',
        worktreePath: '/wt',
        branch: 'task/t-1',
        running: false,
      },
    ]
    server = await startPanelServer({
      source: sourceWith(onModelsChanged, () => parked),
      port: 0,
      dataDir,
    })

    const res = await fetch(`${server.url}/api/projects/p1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: patchBody('anthropicP', 'm-claude'),
    })
    expect(res.status).toBe(200)
    expect(onModelsChanged).toHaveBeenCalledWith('p1')

    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8'),
    ) as { models: Record<string, { provider: string }> }
    expect(persisted.models.worker!.provider).toBe('anthropicP')
  })
})
