/**
 * 面板设置读写（`src/panel/settings.ts`）。
 *
 * 覆盖：打码回显、增量合并（保留未知字段）、非法值整体拒绝、原子写不留临时文件。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readSettings, saveSettings, maskSecret, getPath, setPath } from '../../src/panel/settings.js'
import { DEFAULT_MEMORY_CONFIG } from '../../src/config/defaults.js'

const REAL_KEY = 'sk-teamo-f203db831daf79ccdba7c147632eaac72d0f96795e940d90'

let dataDir: string

async function writeBaseConfig(extra: Record<string, unknown> = {}): Promise<void> {
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      web: { port: 4321 },
      defaultProjectId: 'demo',
      providers: {
        teamorouter: {
          baseUrl: 'https://api.example.com/v1',
          type: 'openai',
          apiKey: REAL_KEY,
          models: ['m1', 'm2'],
        },
      },
      ...extra,
    }),
    'utf8',
  )
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-settings-'))
  await writeBaseConfig()
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true })
})

describe('maskSecret', () => {
  it('保留首尾各 4 位', () => {
    expect(maskSecret(REAL_KEY)).toBe('sk-t…0d90')
  })
  it('短串整串打码', () => {
    expect(maskSecret('short')).toBe('••••••')
  })
  it('空串返回空串', () => {
    expect(maskSecret('')).toBe('')
  })
})

describe('readSettings', () => {
  it('缺失模块文件时展示默认值', async () => {
    const view = await readSettings(dataDir)
    const memory = view.sections.find((s) => s.id === 'memory')!
    const softLimit = memory.fields.find((f) => f.path === 'projectMemorySoftLimit')!
    expect(softLimit.value).toBe(DEFAULT_MEMORY_CONFIG.projectMemorySoftLimit)
    expect(softLimit.defaultValue).toBe(DEFAULT_MEMORY_CONFIG.projectMemorySoftLimit)
    expect(softLimit.explicit).toBe(false)
  })

  it('密钥打码回显，旧格式 models 派生为模型列表', async () => {
    const view = await readSettings(dataDir)
    expect(view.providers.map((provider) => provider.name)).toEqual(['软件订阅', 'teamorouter'])
    expect(view.providers[0]!.builtIn).toBe(true)
    expect(view.providers[1]!.apiKey).toBe('sk-t…0d90')
    expect(view.models).toEqual([
      { id: 'm1', displayName: 'm1', provider: 'teamorouter' },
      { id: 'm2', displayName: 'm2', provider: 'teamorouter' },
    ])
  })

  it('模块文件存在时标记 explicit', async () => {
    await fs.writeFile(path.join(dataDir, 'memory.json'), JSON.stringify({ maxTurnChars: 9000 }), 'utf8')
    const view = await readSettings(dataDir)
    const memory = view.sections.find((s) => s.id === 'memory')!
    const field = memory.fields.find((f) => f.path === 'maxTurnChars')!
    expect(field.value).toBe(9000)
    expect(field.explicit).toBe(true)
    expect(view.pristine).toBe(false)
  })

  it('没有项目目录时项目列表为空，字段类型为 project', async () => {
    const view = await readSettings(dataDir)
    expect(view.projects).toEqual([])
    const global = view.sections.find((s) => s.id === 'global')!
    const field = global.fields.find((f) => f.path === 'defaultProjectId')!
    expect(field.kind).toBe('project')
    expect(field.value).toBe('demo')
  })

  it('启动时打开面板：未设置时默认 bootstrap', async () => {
    const view = await readSettings(dataDir)
    const global = view.sections.find((s) => s.id === 'global')!
    const field = global.fields.find((f) => f.path === 'web.openBrowser')!
    expect(field.kind).toBe('enum')
    expect(field.value).toBe('bootstrap')
    expect(field.defaultValue).toBe('bootstrap')
    expect(field.options).toEqual(['bootstrap', 'always', 'never'])
  })

  it('项目列表按目录 id 排序，缺 project.json 的目录不进列表', async () => {
    const write = async (id: string, name: string): Promise<void> => {
      const dir = path.join(dataDir, 'projects', id)
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(
        path.join(dir, 'project.json'),
        JSON.stringify({ id, name, repoPath: '/r', appId: 'a', appSecret: 's', baseBranch: 'main' }),
        'utf8',
      )
    }
    await write('proj-b', 'B 项目')
    await write('proj-a', 'A 项目')
    await fs.mkdir(path.join(dataDir, 'projects', '垃圾目录'), { recursive: true })

    const view = await readSettings(dataDir)
    expect(view.projects).toEqual([
      { id: 'proj-a', name: 'A 项目' },
      { id: 'proj-b', name: 'B 项目' },
    ])
  })
})

describe('saveSettings', () => {
  it('只写显式字段，其余不进文件', async () => {
    const result = await saveSettings(dataDir, {
      sections: { memory: { maxTurnChars: 8000 } },
    })
    expect(result.written).toContain('memory.json')
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'memory.json'), 'utf8')) as Record<string, unknown>
    expect(raw).toEqual({ maxTurnChars: 8000 })
  })

  it('保留文件里的未知字段', async () => {
    await fs.writeFile(
      path.join(dataDir, 'memory.json'),
      JSON.stringify({ 手工注释: 'keep me', bucketSoftLimit: 40 }),
      'utf8',
    )
    await saveSettings(dataDir, { sections: { memory: { maxTurnChars: 6000 } } })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'memory.json'), 'utf8')) as Record<string, unknown>
    expect(raw['手工注释']).toBe('keep me')
    expect(raw.bucketSoftLimit).toBe(40)
    expect(raw.maxTurnChars).toBe(6000)
  })

  it('非法值整体拒绝，不留下部分写入', async () => {
    await expect(
      saveSettings(dataDir, {
        sections: { memory: { maxTurnChars: 10 }, lark: { 'dedup.maxEntries': 5 } },
      }),
    ).rejects.toThrow(/maxTurnChars/)
    await expect(fs.access(path.join(dataDir, 'lark.json'))).rejects.toThrow()
    await expect(fs.access(path.join(dataDir, 'memory.json'))).rejects.toThrow()
  })

  it('嵌套路径可以写入', async () => {
    await saveSettings(dataDir, {
      sections: { orchestration: { 'worker.watchdog.maxToolCalls': 120 } },
    })
    const raw = JSON.parse(
      await fs.readFile(path.join(dataDir, 'orchestration.json'), 'utf8'),
    ) as Record<string, any>
    expect(raw.worker.watchdog.maxToolCalls).toBe(120)
  })

  it('null 删除该键（回到默认）', async () => {
    await fs.writeFile(path.join(dataDir, 'memory.json'), JSON.stringify({ maxTurnChars: 9000 }), 'utf8')
    await saveSettings(dataDir, { sections: { memory: { maxTurnChars: null } } })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'memory.json'), 'utf8')) as Record<string, unknown>
    expect(raw.maxTurnChars).toBeUndefined()
  })

  const baseProvider = {
    name: 'teamorouter',
    originalName: 'teamorouter',
    baseUrl: 'https://api.example.com/v1',
    type: 'openai',
    apiKey: 'sk-t…0d90',
  }

  it('提交打码回显不会覆盖真实密钥', async () => {
    await saveSettings(dataDir, { providers: [baseProvider] })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.providers.teamorouter.apiKey).toBe(REAL_KEY)
  })

  it('提交新密钥会覆盖', async () => {
    await saveSettings(dataDir, {
      providers: [{ ...baseProvider, apiKey: 'sk-new-key-123456' }],
    })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.providers.teamorouter.apiKey).toBe('sk-new-key-123456')
  })

  it('空 apiKey 表示不修改', async () => {
    await saveSettings(dataDir, { providers: [{ ...baseProvider, apiKey: '' }] })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.providers.teamorouter.apiKey).toBe(REAL_KEY)
  })

  it('内建「软件订阅」不落盘', async () => {
    await saveSettings(dataDir, {
      providers: [
        baseProvider,
        { name: '软件订阅', originalName: '软件订阅', baseUrl: '', type: 'subscription', apiKey: '' },
      ],
    })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.providers['软件订阅']).toBeUndefined()
    expect(raw.providers.teamorouter.apiKey).toBe(REAL_KEY)
  })

  it('模型不能登记到「软件订阅」', async () => {
    await expect(
      saveSettings(dataDir, {
        providers: [baseProvider],
        models: [{ id: 'auto', displayName: 'Auto', provider: '软件订阅' }],
      }),
    ).rejects.toThrow(/不能登记到/)
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.models).toBeUndefined()
  })

  it('改服务商名字保留原密钥', async () => {
    await saveSettings(dataDir, {
      providers: [{ ...baseProvider, name: 'renamed', originalName: 'teamorouter' }],
    })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.providers.renamed.apiKey).toBe(REAL_KEY)
    expect(raw.providers.teamorouter).toBeUndefined()
  })

  it('改服务商名同步项目配置里的 provider 引用', async () => {
    const projectsDir = path.join(dataDir, 'projects', 'demo')
    await fs.mkdir(projectsDir, { recursive: true })
    await fs.writeFile(
      path.join(projectsDir, 'project.json'),
      JSON.stringify({
        id: 'demo',
        name: 'Demo',
        repoPath: '/repo',
        appId: 'cli_x',
        appSecret: 's',
        baseBranch: 'main',
        models: {
          router: { provider: 'teamorouter', model: 'm1' },
          planner: { provider: 'other', model: 'm2' },
        },
      }),
      'utf8',
    )

    await saveSettings(dataDir, {
      providers: [{ ...baseProvider, name: 'renamed', originalName: 'teamorouter' }],
    })

    const project = JSON.parse(
      await fs.readFile(path.join(projectsDir, 'project.json'), 'utf8'),
    ) as Record<string, any>
    expect(project.models.router.provider).toBe('renamed')
    expect(project.models.planner.provider).toBe('other')
    expect(project.name).toBe('Demo')
  })

  it('不在数组里的服务商被删除', async () => {
    await saveSettings(dataDir, { providers: [] })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.providers.teamorouter).toBeUndefined()
  })

  it('服务商名称重复被拒绝', async () => {
    await expect(
      saveSettings(dataDir, { providers: [baseProvider, { ...baseProvider }] }),
    ).rejects.toThrow(/重复/)
  })

  it('模型写入顶层 models 数组', async () => {
    await saveSettings(dataDir, {
      providers: [baseProvider],
      models: [
        { id: 'deepseek-flash', displayName: 'DeepSeek Flash', provider: 'teamorouter', contextLength: 384000 },
        { id: 'deepseek-pro', displayName: 'DeepSeek Pro', provider: 'teamorouter', contextLength: '' },
      ],
    })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.models).toEqual([
      { id: 'deepseek-flash', displayName: 'DeepSeek Flash', provider: 'teamorouter', contextLength: 384000 },
      { id: 'deepseek-pro', displayName: 'DeepSeek Pro', provider: 'teamorouter' },
    ])
    expect(raw.providers.teamorouter.models).toBeUndefined()
  })

  it('模型指向不存在的服务商被拒绝', async () => {
    await expect(
      saveSettings(dataDir, {
        providers: [baseProvider],
        models: [{ id: 'x', provider: 'ghost' }],
      }),
    ).rejects.toThrow(/不存在的服务商/)
  })

  it('同一服务商下模型 ID 重复被拒绝', async () => {
    await expect(
      saveSettings(dataDir, {
        providers: [baseProvider],
        models: [
          { id: 'x', provider: 'teamorouter' },
          { id: 'x', provider: 'teamorouter' },
        ],
      }),
    ).rejects.toThrow(/重复/)
  })

  it('同一模型 ID 可挂在两个服务商下，各带自己的显示名', async () => {
    await saveSettings(dataDir, {
      providers: [
        baseProvider,
        { name: 'cheap', originalName: 'cheap', baseUrl: 'https://cheap.example.com/v1', type: 'openai', apiKey: 'sk-cheap-key-0001' },
      ],
      models: [
        { id: 'deepseek-flash', displayName: 'DeepSeek（贵）', provider: 'teamorouter' },
        { id: 'deepseek-flash', displayName: 'DeepSeek（便宜）', provider: 'cheap' },
      ],
    })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.models).toEqual([
      { id: 'deepseek-flash', displayName: 'DeepSeek（贵）', provider: 'teamorouter' },
      { id: 'deepseek-flash', displayName: 'DeepSeek（便宜）', provider: 'cheap' },
    ])
    const view = await readSettings(dataDir)
    expect(view.models.map((model) => `${model.provider}/${model.id}:${model.displayName}`)).toEqual([
      'teamorouter/deepseek-flash:DeepSeek（贵）',
      'cheap/deepseek-flash:DeepSeek（便宜）',
    ])
  })

  it('不认识的节 id 被忽略而非报错', async () => {
    const result = await saveSettings(dataDir, { sections: { 不存在: { a: 1 } } })
    expect(result.ignoredSections).toEqual(['不存在'])
  })

  it('原子写不留下 .tmp 文件', async () => {
    await saveSettings(dataDir, { sections: { memory: { maxTurnChars: 7000 } } })
    const entries = await fs.readdir(dataDir)
    expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('首次初始化：defaultProjectId 为空串也能保存其他全局项', async () => {
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ web: { port: 4321 }, defaultProjectId: '' }),
      'utf8',
    )
    await saveSettings(dataDir, { sections: { global: { 'web.port': 4400 } } })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.web.port).toBe(4400)
    expect(raw.defaultProjectId).toBe('')
  })

  it('web.openBrowser 只接受白名单值', async () => {
    await saveSettings(dataDir, { sections: { global: { 'web.openBrowser': 'always' } } })
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, any>
    expect(raw.web.openBrowser).toBe('always')

    await expect(
      saveSettings(dataDir, { sections: { global: { 'web.openBrowser': 'sometimes' } } }),
    ).rejects.toThrow(/openBrowser/)
  })
})

describe('路径工具', () => {
  it('getPath 跨层取不到时返回 undefined', () => {
    expect(getPath({ a: { b: 1 } }, 'a.b')).toBe(1)
    expect(getPath({ a: 1 }, 'a.b')).toBeUndefined()
  })

  it('setPath 自动建中间层', () => {
    const root: Record<string, unknown> = {}
    setPath(root, 'a.b.c', 3)
    expect(root).toEqual({ a: { b: { c: 3 } } })
  })
})

describe('harness 的 MCP 字段', () => {
  it('只有「所有会话统一禁用」，没有按项目的白名单（那个在项目编辑里）', async () => {
    const view = await readSettings(dataDir)
    const harness = view.sections.find((s) => s.id === 'harness')!

    const global = harness.fields.find((f) => f.path === 'disabledMcpServers')!
    expect(global.kind).toBe('stringList')
    expect(harness.fields.some((f) => f.path === 'workerMcpServers')).toBe(false)
  })

  it('统一禁用名单写进 harness.json，空数组保留为显式值', async () => {
    await saveSettings(dataDir, { sections: { harness: { disabledMcpServers: ['unity'] } } })
    const raw = JSON.parse(
      await fs.readFile(path.join(dataDir, 'harness.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(raw.disabledMcpServers).toEqual(['unity'])

    await saveSettings(dataDir, { sections: { harness: { disabledMcpServers: [] } } })
    const empty = JSON.parse(
      await fs.readFile(path.join(dataDir, 'harness.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(empty.disabledMcpServers).toEqual([])
  })
})
