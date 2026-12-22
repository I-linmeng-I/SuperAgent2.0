/**
 * 供应商被删除后的自动退化（`src/config/project.ts` + `src/config/global.ts`）。
 *
 * 语义：`project.json models.<role>.provider` 指向的供应商已不在 `data/config.json providers` 里时，
 * 就地退化为「软件订阅 / auto」并写回盘。不退化的话 `resolve.ts readProvider` 在建会话前抛
 * `invalid-options`，整个项目报废 —— 用户删一个 BYOK 供应商时预期是回落订阅。
 *
 * 边界（刻意不退化）：供应商仍存在但配置崩坏 → 继续由 resolve 报错暴露，不静默改成订阅。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SOFTWARE_SUBSCRIPTION_PROVIDER, SUBSCRIPTION_FALLBACK_MODEL } from '../../src/config/defaults.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import {
  degradeInvalidProviders,
  persistProviderDegradation,
  type ProjectConfig,
} from '../../src/config/project.js'
import { buildInference } from '../../src/config/resolve.js'

let dataDir: string
let projectsDir: string

const PROVIDERS = {
  TeamRouter: { baseUrl: 'https://api.example.com/v1', type: 'openai', apiKey: 'k' },
}

function role(provider: string, model = 'deepseek-flash') {
  return { provider, model, tools: [] as string[] }
}

function projectJson(id: string, providers: Record<'router' | 'planner' | 'worker' | 'memory', string>) {
  return {
    id,
    name: '项目',
    repoPath: '/repo',
    appId: `cli_${id}`,
    appSecret: 's',
    baseBranch: 'main',
    harness: 'copilot',
    note: 'keep-me',
    models: {
      router: { ...role(providers.router), contextLength: 128000 },
      planner: role(providers.planner),
      worker: role(providers.worker),
      memory: role(providers.memory),
    },
  }
}

function globalJson(defaultProjectId = 'p1', providers: unknown = PROVIDERS) {
  return { web: { port: 4321 }, defaultProjectId, providers }
}

async function writeWorkspace(config: unknown, projects: Record<string, unknown>): Promise<void> {
  await fs.mkdir(projectsDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  for (const [id, project] of Object.entries(projects)) {
    const dir = path.join(projectsDir, id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project, null, 2), 'utf8')
  }
}

async function readProjectFile(id: string): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(path.join(projectsDir, id, 'project.json'), 'utf8')) as Record<
    string,
    any
  >
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-degrade-'))
  projectsDir = path.join(dataDir, 'projects')
  await fs.mkdir(projectsDir, { recursive: true })
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true })
})

describe('degradeInvalidProviders', () => {
  it('失效供应商退化为「软件订阅 / auto」，合法与订阅角色不动', () => {
    const project = projectJson('p1', {
      router: 'LZX',
      planner: 'TeamRouter',
      worker: SOFTWARE_SUBSCRIPTION_PROVIDER,
      memory: 'LZX',
    }) as unknown as ProjectConfig
    project.models.worker.model = 'gpt-5'

    const degraded = degradeInvalidProviders([project], PROVIDERS)

    expect(degraded.map((item) => `${item.projectId}/${item.role}=${item.provider}`)).toEqual([
      'p1/router=LZX',
      'p1/memory=LZX',
    ])
    expect(project.models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(project.models.router.model).toBe(SUBSCRIPTION_FALLBACK_MODEL)
    expect(project.models.router.contextLength).toBe(128000)
    expect(project.models.memory.model).toBe(SUBSCRIPTION_FALLBACK_MODEL)
    // 合法 BYOK 原样
    expect(project.models.planner.provider).toBe('TeamRouter')
    expect(project.models.planner.model).toBe('deepseek-flash')
    // 本来就是订阅的角色，模型名不被动
    expect(project.models.worker.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(project.models.worker.model).toBe('gpt-5')
  })

  it('Antigravity 角色强制退化：即使 BYOK 供应商仍存在也不允许使用用户 key', () => {
    const project = projectJson('p1', {
      router: 'TeamRouter',
      planner: 'TeamRouter',
      worker: 'TeamRouter',
      memory: 'TeamRouter',
    }) as unknown as ProjectConfig
    // 只把 router / worker 两个角色设为 antigravity（planner / memory 仍是 copilot 的 BYOK）
    project.models.router.harness = 'antigravity'
    project.models.worker.harness = 'antigravity'

    const degraded = degradeInvalidProviders([project], PROVIDERS)

    expect(degraded.map((item) => `${item.projectId}/${item.role}=${item.provider}`)).toEqual([
      'p1/router=TeamRouter',
      'p1/worker=TeamRouter',
    ])
    expect(project.models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(project.models.worker.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(project.models.router.model).toBe('deepseek-flash')
    // 仍是 copilot 的 BYOK 角色不动
    expect(project.models.planner.provider).toBe('TeamRouter')
    expect(project.models.memory.provider).toBe('TeamRouter')
  })

  it('供应商存在但配置崩坏 → 不退化（留给 resolve 报错暴露）', () => {
    const project = projectJson('p1', {
      router: 'LZX',
      planner: 'LZX',
      worker: 'LZX',
      memory: 'LZX',
    }) as unknown as ProjectConfig

    const degraded = degradeInvalidProviders([project], { LZX: null })

    expect(degraded).toEqual([])
    expect(project.models.router.provider).toBe('LZX')
  })

  it('无 providers（config.json 缺该字段）时全部退化为订阅', () => {
    const project = projectJson('p1', {
      router: 'TeamRouter',
      planner: 'TeamRouter',
      worker: 'TeamRouter',
      memory: 'TeamRouter',
    }) as unknown as ProjectConfig

    const degraded = degradeInvalidProviders([project], undefined)

    expect(degraded).toHaveLength(4)
    expect(project.models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
  })
})

describe('loadWorkspaceConfig 启动期退化', () => {
  it('内存退化 + 写回盘，其余字段原样保留', async () => {
    await writeWorkspace(globalJson(), {
      p1: projectJson('p1', { router: 'LZX', planner: 'LZX', worker: 'LZX', memory: 'LZX' }),
    })

    const loaded = await loadWorkspaceConfig(dataDir)
    const project = loaded.projects[0]!

    expect(project.models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(project.models.router.model).toBe(SUBSCRIPTION_FALLBACK_MODEL)
    expect(project.models.router.contextLength).toBe(128000)
    expect(loaded.degraded).toHaveLength(4)

    const onDisk = await readProjectFile('p1')
    expect(onDisk.models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(onDisk.models.router.model).toBe(SUBSCRIPTION_FALLBACK_MODEL)
    expect(onDisk.models.router.contextLength).toBe(128000)
    expect(onDisk.models.router.tools).toEqual([])
    expect(onDisk.note).toBe('keep-me')
    expect(onDisk.appSecret).toBe('s')
    expect(onDisk.harness).toBe('copilot')
  })

  it('只退化失效角色，另一项目的合法配置不动盘', async () => {
    await writeWorkspace(globalJson('p1'), {
      p1: projectJson('p1', { router: 'TeamRouter', planner: 'TeamRouter', worker: 'TeamRouter', memory: 'TeamRouter' }),
      p2: projectJson('p2', { router: 'LZX', planner: 'TeamRouter', worker: 'TeamRouter', memory: 'TeamRouter' }),
    })

    const before = await fs.readFile(path.join(projectsDir, 'p1', 'project.json'), 'utf8')
    const loaded = await loadWorkspaceConfig(dataDir)

    expect(loaded.degraded?.map((item) => `${item.projectId}/${item.role}`)).toEqual(['p2/router'])
    expect(await fs.readFile(path.join(projectsDir, 'p1', 'project.json'), 'utf8')).toBe(before)
    const p2 = await readProjectFile('p2')
    expect(p2.models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(p2.models.planner.provider).toBe('TeamRouter')
  })

  it('无失效供应商时 degraded 缺省且一个字节都不改', async () => {
    await writeWorkspace(globalJson(), {
      p1: projectJson('p1', { router: 'TeamRouter', planner: 'TeamRouter', worker: 'TeamRouter', memory: 'TeamRouter' }),
    })

    const before = await fs.readFile(path.join(projectsDir, 'p1', 'project.json'), 'utf8')
    const loaded = await loadWorkspaceConfig(dataDir)

    expect(loaded.degraded).toBeUndefined()
    expect(await fs.readFile(path.join(projectsDir, 'p1', 'project.json'), 'utf8')).toBe(before)
  })

  it('带 UTF-8 BOM 的 project.json 也能退化（PowerShell 5.1 会写 BOM）', async () => {
    await writeWorkspace(globalJson(), {
      p1: projectJson('p1', { router: 'LZX', planner: 'TeamRouter', worker: 'TeamRouter', memory: 'TeamRouter' }),
    })
    const file = path.join(projectsDir, 'p1', 'project.json')
    await fs.writeFile(file, `\uFEFF${await fs.readFile(file, 'utf8')}`, 'utf8')

    const loaded = await loadWorkspaceConfig(dataDir)

    expect(loaded.projects[0]!.models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect((await readProjectFile('p1')).models.router.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
  })

  it('退化后 buildInference 产出订阅选择，不再抛 invalid-options', async () => {
    await writeWorkspace(globalJson(), {
      p1: projectJson('p1', { router: 'LZX', planner: 'LZX', worker: 'LZX', memory: 'LZX' }),
    })

    const loaded = await loadWorkspaceConfig(dataDir)
    const inference = buildInference(loaded.global, loaded.projects[0]!)

    expect(inference.subscription?.model).toBe(SUBSCRIPTION_FALLBACK_MODEL)
  })
})

describe('persistProviderDegradation', () => {
  it('只改指定角色的 provider/model，角色级其它字段与未知顶层字段保留', async () => {
    await writeWorkspace(globalJson(), {
      p1: projectJson('p1', { router: 'LZX', planner: 'LZX', worker: 'LZX', memory: 'LZX' }),
    })

    await persistProviderDegradation(
      'p1',
      [{ role: 'worker', provider: SOFTWARE_SUBSCRIPTION_PROVIDER, model: SUBSCRIPTION_FALLBACK_MODEL }],
      projectsDir,
    )

    const onDisk = await readProjectFile('p1')
    expect(onDisk.models.worker.provider).toBe(SOFTWARE_SUBSCRIPTION_PROVIDER)
    expect(onDisk.models.worker.model).toBe(SUBSCRIPTION_FALLBACK_MODEL)
    expect(onDisk.models.router.provider).toBe('LZX')
    expect(onDisk.models.router.contextLength).toBe(128000)
  })

  it('空改动不读不写（文件不存在也不报错）', async () => {
    await expect(persistProviderDegradation('nope', [], projectsDir)).resolves.toBeUndefined()
  })
})
