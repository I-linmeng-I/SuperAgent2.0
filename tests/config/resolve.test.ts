/**
 * `buildInference` 的 contextLength 接线（`src/config/resolve.ts`）。
 *
 * 验证两级来源与优先级：
 * 1. `data/config.json` 顶层 `models[].contextLength` —— 模型级默认；
 * 2. `project.json models.<role>.contextLength` —— 角色级覆盖。
 *
 * 单轮输出上限不在此列：`buildInference` 永不产出 maxOutputTokens。
 */

import { describe, expect, it } from 'vitest'

import { buildInference, listUnregisteredModels } from '../../src/config/resolve.js'
import type { GlobalConfig } from '../../src/config/global.js'
import type { ProjectConfig } from '../../src/config/project.js'

function globalConfig(models?: unknown): GlobalConfig {
  return {
    web: { port: 4321 },
    defaultProjectId: 'demo',
    providers: {
      teamorouter: { baseUrl: 'https://api.example.com/v1', type: 'openai', apiKey: 'k' },
    },
    ...(models === undefined ? {} : { models }),
  } as GlobalConfig
}

function project(contextLength?: number): ProjectConfig {
  const role = {
    provider: 'teamorouter',
    model: 'deepseek-flash',
    ...(contextLength === undefined ? {} : { contextLength }),
  }
  return {
    id: 'demo',
    name: 'Demo',
    repoPath: '/repo',
    appId: 'cli_x',
    appSecret: 's',
    baseBranch: 'main',
    models: { router: role, planner: role, worker: role, memory: role },
  }
}

describe('buildInference contextLength', () => {
  it('登记表的 contextLength 原样写入 ModelSpec.contextLength', () => {
    const inference = buildInference(
      globalConfig([{ id: 'deepseek-flash', provider: 'teamorouter', contextLength: 384_000 }]),
      project(),
      ['worker'],
    )
    expect(inference.models[0]).toMatchObject({
      id: 'deepseek-flash',
      contextLength: 384_000,
    })
    expect(inference.models[0]!.maxOutputTokens).toBeUndefined()
  })

  it('角色级 contextLength 覆盖登记值', () => {
    const inference = buildInference(
      globalConfig([{ id: 'deepseek-flash', provider: 'teamorouter', contextLength: 384_000 }]),
      project(8192),
      ['worker'],
    )
    expect(inference.models[0]!.contextLength).toBe(8192)
  })

  it('两级都没有时不写 contextLength（交给 provider 默认）', () => {
    const inference = buildInference(globalConfig([]), project(), ['worker'])
    expect(inference.models[0]!.contextLength).toBeUndefined()
    expect(inference.models[0]!.maxOutputTokens).toBeUndefined()
  })

  it('登记表的 displayName 进入模型名', () => {
    const inference = buildInference(
      globalConfig([{ id: 'deepseek-flash', provider: 'teamorouter', displayName: 'DeepSeek Flash' }]),
      project(),
      ['worker'],
    )
    expect(inference.models[0]!.name).toBe('DeepSeek Flash')
  })

  it('同一模型被多角色用、覆盖值冲突时取更小的', () => {
    const base = project()
    const projectWithConflict: ProjectConfig = {
      ...base,
      models: {
        router: { provider: 'teamorouter', model: 'deepseek-flash', contextLength: 16_000 },
        planner: { provider: 'teamorouter', model: 'deepseek-flash', contextLength: 4_000 },
        worker: { provider: 'teamorouter', model: 'deepseek-flash' },
        memory: { provider: 'teamorouter', model: 'deepseek-flash' },
      },
    }
    const inference = buildInference(globalConfig([]), projectWithConflict, [
      'router',
      'planner',
      'worker',
      'memory',
    ])
    expect(inference.models).toHaveLength(1)
    expect(inference.models[0]!.contextLength).toBe(4_000)
  })

  it('非法登记值被忽略（不写字段、不抛错）', () => {
    const inference = buildInference(
      globalConfig([{ id: 'deepseek-flash', provider: 'teamorouter', contextLength: -1 }]),
      project(),
      ['worker'],
    )
    expect(inference.models[0]!.contextLength).toBeUndefined()
    expect(inference.models[0]!.maxOutputTokens).toBeUndefined()
  })
})

describe('buildInference reasoningEffort', () => {
  const roleWith = (reasoning?: 'none' | 'minimal' | 'low' | 'medium' | 'high') => ({
    provider: 'teamorouter',
    model: 'deepseek-flash',
    ...(reasoning === undefined ? {} : { reasoning }),
  })

  it('角色 reasoning 写进模型规格', () => {
    const base = project()
    const withReasoning: ProjectConfig = {
      ...base,
      models: {
        router: roleWith('none'),
        planner: roleWith('low'),
        worker: roleWith('medium'),
        memory: roleWith('minimal'),
      },
    }

    const none = buildInference(globalConfig([]), withReasoning, ['router'])
    expect(none.models[0]!.reasoningEffort).toBe('none')

    const medium = buildInference(globalConfig([]), withReasoning, ['worker'])
    expect(medium.models[0]!.reasoningEffort).toBe('medium')
  })

  it('未设 reasoning 时不写该字段（≠ 不思考，交给 provider 默认）', () => {
    const base = project()
    const noReasoning: ProjectConfig = {
      ...base,
      models: {
        router: roleWith(),
        planner: roleWith(),
        worker: roleWith(),
        memory: roleWith(),
      },
    }
    const inference = buildInference(globalConfig([]), noReasoning, ['worker'])
    expect(inference.models[0]!.reasoningEffort).toBeUndefined()
  })
})

describe('listUnregisteredModels', () => {
  it('顶层登记表优先', () => {
    const missing = listUnregisteredModels(
      globalConfig([{ id: 'other-model', provider: 'teamorouter' }]),
      project(),
    )
    expect(missing).toEqual(['router:teamorouter/deepseek-flash', 'planner:teamorouter/deepseek-flash', 'worker:teamorouter/deepseek-flash', 'memory:teamorouter/deepseek-flash'])
  })

  it('顶层无登记表时回退旧格式 providers.models', () => {
    const global: GlobalConfig = {
      ...globalConfig(),
      providers: {
        teamorouter: {
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'k',
          models: ['deepseek-pro'],
        },
      },
    }
    const missing = listUnregisteredModels(global, project())
    expect(missing).toHaveLength(4)
  })
})
