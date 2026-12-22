/**
 * 面板项目编辑 / 删除（`src/panel/projects.ts`）。
 *
 * 覆盖：
 * - 读视图：`appSecret` 打码、`isDefault` 标记、可选 provider / model 来源。
 * - 写：逐字段校验、`reasoning` 白名单、`appId` 跨项目查重、`appSecret` 空串=不改、保留未知字段。
 * - 仓库硬校验：不是仓库 / 在别的仓库里 / base 分支不存在 → `repo_invalid` 且带 `fix` 命令。
 * - 删：默认项目拒绝、不存在拒绝、只删配置目录不动仓库。
 * - HTTP：504/404/403/409/400 语义与 `capabilities.editProjects`。
 *
 * 仓库夹具是**真 git 仓库**（`git init` + 一次空提交 + `dev` 分支），不 mock：
 * 被测的正是「这台机器上的 git 到底认不认这个目录」。
 */

import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  ProjectEditError,
  createProjectConfig,
  deleteProjectConfig,
  readProjectCreateDefaults,
  readProjectEditView,
  saveProjectEdit,
} from '../../src/panel/projects.js'
import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource } from '../../src/panel/types.js'
import { buildSnapshot } from '../../src/panel/snapshot.js'

const SECRET = 'iEzWZ1IejZPrNbCDXNh1zbf6tKgU5pvY'

let dataDir: string
let repoDir: string

/** 在 `cwd` 跑一条真 git 命令（测试夹具专用） */
function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true })
}

/** 造一个可用的仓库夹具：`main` 有提交，另有 `dev` 分支 */
function initRepo(dir: string): void {
  git(dir, ['init'])
  // 老版本 git 没有 `init -b`，直接改 HEAD 指向更稳
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  git(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init'])
  git(dir, ['branch', 'dev'])
}

async function writeProject(id: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const dir = path.join(dataDir, 'projects', id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, 'project.json'),
    `${JSON.stringify(
      {
        id,
        name: `项目 ${id}`,
        repoPath: repoDir,
        appId: `cli_${id}`,
        appSecret: SECRET,
        baseBranch: 'main',
        models: {
          router: { provider: 'teamorouter', model: 'deepseek-flash', reasoning: 'low', tools: [] },
          planner: { provider: 'teamorouter', model: 'deepseek-flash', reasoning: 'medium', tools: [] },
          worker: { provider: 'teamorouter', model: 'deepseek-flash', reasoning: 'medium', tools: [] },
          memory: { provider: 'teamorouter', model: 'deepseek-flash', reasoning: 'minimal', tools: [] },
        },
        customUnknownField: { kept: true },
        ...overrides,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
}

async function readRaw(id: string): Promise<Record<string, unknown>> {
  const text = await fs.readFile(path.join(dataDir, 'projects', id, 'project.json'), 'utf8')
  return JSON.parse(text) as Record<string, unknown>
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-projects-'))
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-repo-'))
  initRepo(repoDir)
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    `${JSON.stringify(
      {
        web: { port: 4321 },
        defaultProjectId: 'p1',
        providers: { teamorouter: { baseUrl: 'https://x/v1', type: 'openai', apiKey: 'sk-abcdefgh12345678' } },
        models: [
          { id: 'deepseek-flash', displayName: 'Flash', provider: 'teamorouter' },
          { id: 'deepseek-pro', displayName: 'Pro', provider: 'teamorouter' },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  await writeProject('p1')
  await writeProject('p2', { appId: 'cli_p2_other' })
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true })
  await fs.rm(repoDir, { recursive: true, force: true })
})

describe('readProjectEditView', () => {
  it('打码密钥并标记默认项目', async () => {
    const view = await readProjectEditView(dataDir, 'p1')
    expect(view.hasSecret).toBe(true)
    expect(view.appSecret).not.toBe(SECRET)
    expect(view.appSecret).toContain('…')
    expect(view.isDefault).toBe(true)
    expect(view.models.worker.model).toBe('deepseek-flash')
    expect(view.models.memory.reasoning).toBe('minimal')
    expect(view.availableProviders).toEqual(['软件订阅', 'teamorouter'])
    expect(view.availableModels).toEqual(['deepseek-flash', 'deepseek-pro'])
    expect(view.modelEntries).toEqual([
      { id: 'deepseek-flash', provider: 'teamorouter', displayName: 'Flash' },
      { id: 'deepseek-pro', provider: 'teamorouter', displayName: 'Pro' },
    ])
  })

  it('项目不存在时报 not_found', async () => {
    await expect(readProjectEditView(dataDir, 'nope')).rejects.toMatchObject({ code: 'not_found' })
  })

  it('拒绝路径穿越的项目 id', async () => {
    await expect(readProjectEditView(dataDir, '../etc')).rejects.toMatchObject({ code: 'invalid' })
  })
})

describe('saveProjectEdit', () => {
  it('按 patch 改字段并保留未知字段与 tools', async () => {
    const view = await saveProjectEdit(dataDir, 'p2', {
      name: '新名字',
      baseBranch: 'dev',
      models: { worker: { model: 'deepseek-pro', reasoning: 'high' } },
    })
    expect(view.name).toBe('新名字')
    expect(view.baseBranch).toBe('dev')
    expect(view.models.worker).toEqual({
      provider: 'teamorouter',
      model: 'deepseek-pro',
      harness: 'copilot',
      reasoning: 'high',
    })

    const raw = await readRaw('p2')
    expect(raw.customUnknownField).toEqual({ kept: true })
    const models = raw.models as Record<string, Record<string, unknown>>
    expect(models.worker!.tools).toEqual([])
    expect(models.planner!.reasoning).toBe('medium')
  })

  it('appSecret 留空不改，打码回显也不改，明文才写入', async () => {
    await saveProjectEdit(dataDir, 'p2', { appSecret: '' })
    expect((await readRaw('p2')).appSecret).toBe(SECRET)

    const view = await readProjectEditView(dataDir, 'p2')
    await saveProjectEdit(dataDir, 'p2', { appSecret: view.appSecret })
    expect((await readRaw('p2')).appSecret).toBe(SECRET)

    await saveProjectEdit(dataDir, 'p2', { appSecret: 'new-secret-value' })
    expect((await readRaw('p2')).appSecret).toBe('new-secret-value')
  })

  it('把某个 agent 切到「软件订阅」并保存', async () => {
    const view = await saveProjectEdit(dataDir, 'p2', {
      models: { worker: { provider: '软件订阅', model: 'auto' } },
    })
    expect(view.models.worker.provider).toBe('软件订阅')
    expect(view.models.worker.model).toBe('auto')
    const raw = await readRaw('p2')
    expect((raw.models as Record<string, Record<string, unknown>>).worker).toMatchObject({
      provider: '软件订阅',
      model: 'auto',
    })
  })

  it('Antigravity 不允许配置 BYOK 运营商；切到 Antigravity 时强制落回「软件订阅」', async () => {
    // 显式把 Antigravity 角色配成 BYOK 供应商 → 拒绝且不写盘
    await expect(
      saveProjectEdit(dataDir, 'p2', {
        harness: 'antigravity',
        models: {
          worker: { harness: 'antigravity', provider: 'teamorouter', model: 'deepseek-flash' },
        },
      }),
    ).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('Antigravity') })
    expect((await readRaw('p2')).harness).toBeUndefined()

    // 只切 harness（不带 provider）：历史 BYOK provider 被强制改成软件订阅
    const view = await saveProjectEdit(dataDir, 'p2', { harness: 'antigravity' })
    expect(view.harness).toBe('antigravity')
    expect(view.models.worker.provider).toBe('软件订阅')
    const raw = await readRaw('p2')
    expect((raw.models as Record<string, Record<string, unknown>>).worker).toMatchObject({
      harness: 'antigravity',
      provider: '软件订阅',
    })

    // 用软件订阅 + Antigravity 模型保存 → 通过
    const saved = await saveProjectEdit(dataDir, 'p2', {
      models: { worker: { provider: '软件订阅', model: 'gemini-helium-high' } },
    })
    expect(saved.models.worker).toMatchObject({
      provider: '软件订阅',
      model: 'gemini-helium-high',
      harness: 'antigravity',
    })
  })

  it('读取手改的 Antigravity + BYOK 项目时按软件订阅呈现', async () => {
    await writeProject('p3', { harness: 'antigravity' })
    const view = await readProjectEditView(dataDir, 'p3')
    expect(view.harness).toBe('antigravity')
    expect(view.models.router.provider).toBe('软件订阅')
    expect(view.models.worker.provider).toBe('软件订阅')
  })

  it('切到不存在的服务商整体拒绝且不写盘', async () => {
    await expect(
      saveProjectEdit(dataDir, 'p2', {
        name: '改了名',
        models: { worker: { provider: '不存在', model: 'x' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid' })
    expect((await readRaw('p2')).name).toBe('项目 p2')
  })

  it('reasoning 空串表示删除该项', async () => {
    await saveProjectEdit(dataDir, 'p2', { models: { router: { reasoning: '' } } })
    const models = (await readRaw('p2')).models as Record<string, Record<string, unknown>>
    expect(models.router!.reasoning).toBeUndefined()
  })

  it('reasoning 非法值整体拒绝且不写盘', async () => {
    await expect(
      saveProjectEdit(dataDir, 'p2', {
        name: '改了名',
        models: { router: { reasoning: 'ultra' as never } },
      }),
    ).rejects.toMatchObject({ code: 'invalid' })
    expect((await readRaw('p2')).name).toBe('项目 p2')
  })

  it('appId 与其他项目冲突时拒绝', async () => {
    await expect(saveProjectEdit(dataDir, 'p2', { appId: 'cli_p1' })).rejects.toMatchObject({
      code: 'conflict',
    })
    expect((await readRaw('p2')).appId).toBe('cli_p2_other')
  })

  it('必填字段为空时拒绝', async () => {
    await expect(saveProjectEdit(dataDir, 'p2', { name: '   ' })).rejects.toMatchObject({
      code: 'invalid',
    })
  })

  it('workerMcpServers：数组写入并去空白，null 删键，非法值拒绝', async () => {
    const saved = await saveProjectEdit(dataDir, 'p2', {
      workerMcpServers: [' github ', 'playwright', ''],
    })
    expect(saved.workerMcpServers).toEqual(['github', 'playwright'])
    expect((await readRaw('p2')).workerMcpServers).toEqual(['github', 'playwright'])

    // 空数组是显式值（= 本项目工人全禁），必须落盘
    const empty = await saveProjectEdit(dataDir, 'p2', { workerMcpServers: [] })
    expect(empty.workerMcpServers).toEqual([])

    const cleared = await saveProjectEdit(dataDir, 'p2', { workerMcpServers: null })
    expect(cleared.workerMcpServers).toBeUndefined()
    expect('workerMcpServers' in (await readRaw('p2'))).toBe(false)

    await expect(
      saveProjectEdit(dataDir, 'p2', { workerMcpServers: ['ok', 1] as never }),
    ).rejects.toMatchObject({ code: 'invalid' })
  })
})

describe('createProjectConfig', () => {
  const baseInput = {
    id: 'p3',
    name: '新项目',
    repoPath: '',
    baseBranch: 'main',
    appId: 'cli_p3',
    appSecret: 'secret-p3',
  }
  beforeEach(() => {
    // repoPath 只能用运行时实际路径，模块顶层取不到
    baseInput.repoPath = repoDir
  })

  async function patchConfig(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const configPath = path.join(dataDir, 'config.json')
    const current = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>
    const next = { ...current, ...patch }
    await fs.writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    return next
  }

  it('defaultProjectId 为空时把新项目设为默认，其他字段原样保留', async () => {
    const before = await patchConfig({ defaultProjectId: '' })
    const view = await createProjectConfig(dataDir, baseInput)
    expect(view.isDefault).toBe(true)

    const after = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect(after.defaultProjectId).toBe('p3')
    expect(after.models).toEqual(before.models)
    expect(after.providers).toEqual(before.providers)
  })

  it('已有默认项目时不覆盖', async () => {
    const view = await createProjectConfig(dataDir, baseInput)
    expect(view.isDefault).toBe(false)
    const after = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect(after.defaultProjectId).toBe('p1')
  })

  it('写完整配置，模型按登记表解析 provider', async () => {
    const view = await createProjectConfig(dataDir, {
      ...baseInput,
      models: { worker: { model: 'deepseek-pro', reasoning: 'high' } },
    })
    expect(view.id).toBe('p3')
    expect(view.hasSecret).toBe(true)
    // 未指定的角色回退到首个登记模型，且不写 reasoning
    expect(view.models.router).toEqual({
      provider: 'teamorouter',
      model: 'deepseek-flash',
      harness: 'copilot',
      reasoning: '',
    })
    expect(view.models.worker).toEqual({
      provider: 'teamorouter',
      model: 'deepseek-pro',
      harness: 'copilot',
      reasoning: 'high',
    })

    const raw = await readRaw('p3')
    expect(raw.appSecret).toBe('secret-p3')
    expect((raw.models as Record<string, Record<string, unknown>>).router).toMatchObject({
      provider: 'teamorouter',
      model: 'deepseek-flash',
      tools: [],
    })
    expect((raw.models as Record<string, Record<string, unknown>>).router!.reasoning).toBeUndefined()
  })

  it('id 已存在报 conflict', async () => {
    await expect(createProjectConfig(dataDir, { ...baseInput, id: 'p2' })).rejects.toMatchObject({
      code: 'conflict',
    })
  })

  it('appId 与其他项目重复报 conflict', async () => {
    await expect(
      createProjectConfig(dataDir, { ...baseInput, appId: 'cli_p1' }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(fs.access(path.join(dataDir, 'projects', 'p3'))).rejects.toThrow()
  })

  it('项目名称与其他项目重复报 conflict（同名两个项目认不出谁是谁）', async () => {
    const existing = JSON.parse(
      await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8'),
    ) as { name: string }
    await expect(
      createProjectConfig(dataDir, { ...baseInput, name: existing.name }),
    ).rejects.toMatchObject({ code: 'conflict' })
  })

  it('改名撞上别的项目名称也报 conflict', async () => {
    const existing = JSON.parse(
      await fs.readFile(path.join(dataDir, 'projects', 'p1', 'project.json'), 'utf8'),
    ) as { name: string }
    await expect(saveProjectEdit(dataDir, 'p2', { name: existing.name })).rejects.toMatchObject({
      code: 'conflict',
    })
  })

  it('Antigravity 项目只接受软件订阅：带 BYOK 运营商创建被拒，订阅模型可创建', async () => {
    await expect(
      createProjectConfig(dataDir, {
        ...baseInput,
        harness: 'antigravity',
        models: { worker: { provider: 'teamorouter', model: 'deepseek-flash' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('Antigravity') })

    // 不带 provider、只带订阅模型 → 自动落软件订阅
    const view = await createProjectConfig(dataDir, {
      ...baseInput,
      id: 'p4',
      appId: 'cli_p4',
      harness: 'antigravity',
      models: {
        router: { model: 'gemini-helium-high' },
        planner: { model: 'gemini-helium-high' },
        worker: { model: 'gemini-helium-high' },
        memory: { model: 'gemini-helium-high' },
      },
    })
    expect(view.harness).toBe('antigravity')
    expect(view.models.worker).toMatchObject({
      provider: '软件订阅',
      model: 'gemini-helium-high',
      harness: 'antigravity',
    })
  })

  it('未配置 BYOK 服务商时仍可用「软件订阅」创建', async () => {
    await patchConfig({ providers: {} })
    const view = await createProjectConfig(dataDir, {
      ...baseInput,
      models: {
        router: { provider: '软件订阅', model: 'auto' },
        planner: { provider: '软件订阅', model: 'auto' },
        worker: { provider: '软件订阅', model: 'auto' },
        memory: { provider: '软件订阅', model: 'auto' },
      },
    })
    expect(view.models.worker.provider).toBe('软件订阅')
    expect(view.models.worker.model).toBe('auto')
  })

  it('必填为空 / id 非法 / 模型未登记报 invalid', async () => {
    await expect(createProjectConfig(dataDir, { ...baseInput, appSecret: ' ' })).rejects.toMatchObject({
      code: 'invalid',
    })
    await expect(createProjectConfig(dataDir, { ...baseInput, id: '../etc' })).rejects.toMatchObject({
      code: 'invalid',
    })
    await expect(
      createProjectConfig(dataDir, {
        ...baseInput,
        models: { router: { model: 'not-registered' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid' })
    await expect(
      createProjectConfig(dataDir, {
        ...baseInput,
        models: { router: { provider: '不存在的服务商', model: 'x' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid' })
  })

  it('readProjectCreateDefaults 返回 provider 与模型明细', async () => {
    const defaults = await readProjectCreateDefaults(dataDir)
    expect(defaults.availableProviders).toEqual(['软件订阅', 'teamorouter'])
    expect(defaults.availableModels).toEqual(['deepseek-flash', 'deepseek-pro'])
    expect(defaults.modelEntries).toEqual([
      { id: 'deepseek-flash', provider: 'teamorouter', displayName: 'Flash' },
      { id: 'deepseek-pro', provider: 'teamorouter', displayName: 'Pro' },
    ])
  })

  it('同一模型 id 挂在两个供应商下时，项目选型按「供应商 + 模型」定位', async () => {
    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    raw.providers.cheap = { baseUrl: 'https://cheap/v1', type: 'openai', apiKey: 'sk-cheap' }
    raw.models.push({ id: 'deepseek-flash', displayName: 'DeepSeek（便宜）', provider: 'cheap' })
    await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify(raw, null, 2), 'utf8')

    const view = await createProjectConfig(dataDir, {
      ...baseInput,
      models: {
        router: { provider: 'cheap', model: 'deepseek-flash' },
        planner: { provider: 'cheap', model: 'deepseek-flash' },
        worker: { provider: 'cheap', model: 'deepseek-flash' },
        memory: { provider: 'cheap', model: 'deepseek-flash' },
      },
    })
    expect(view.models.worker.provider).toBe('cheap')
    expect(view.models.worker.model).toBe('deepseek-flash')
    // 同名 id 的两个供应商都留在候选里，各自带自己的显示名
    expect(view.modelEntries.filter((entry) => entry.id === 'deepseek-flash')).toEqual([
      { id: 'deepseek-flash', provider: 'teamorouter', displayName: 'Flash' },
      { id: 'deepseek-flash', provider: 'cheap', displayName: 'DeepSeek（便宜）' },
    ])
  })

  it('不是 git 仓库就拒绝创建，并给出 git init 修复命令', async () => {
    const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-plain-'))
    try {
      const error = await createProjectConfig(dataDir, { ...baseInput, repoPath: plain }).catch(
        (err: unknown) => err as ProjectEditError,
      )
      expect(error).toBeInstanceOf(ProjectEditError)
      expect(error.code).toBe('repo_invalid')
      expect(error.message).toContain('不是 git 仓库')
      expect(error.fix?.[0]).toContain('init')
      // 拒绝即不落盘
      await expect(fs.access(path.join(dataDir, 'projects', 'p3'))).rejects.toThrow()
    } finally {
      await fs.rm(plain, { recursive: true, force: true })
    }
  })

  it('路径在另一个仓库内部（子目录）也拒绝', async () => {
    const nested = path.join(repoDir, 'packages', 'inner')
    await fs.mkdir(nested, { recursive: true })
    const error = await createProjectConfig(dataDir, { ...baseInput, repoPath: nested }).catch(
      (err: unknown) => err as ProjectEditError,
    )
    expect(error).toBeInstanceOf(ProjectEditError)
    expect(error.code).toBe('repo_invalid')
    expect(error.message).toContain('另一个 git 仓库')
    await expect(fs.access(path.join(dataDir, 'projects', 'p3'))).rejects.toThrow()
  })

  it('base 分支不存在就拒绝，并给出建分支命令', async () => {
    const error = await createProjectConfig(dataDir, {
      ...baseInput,
      baseBranch: 'release-9',
    }).catch((err: unknown) => err as ProjectEditError)
    expect(error).toBeInstanceOf(ProjectEditError)
    expect(error.code).toBe('repo_invalid')
    expect(error.message).toContain('release-9')
    expect(error.fix?.some((cmd) => cmd.includes('branch release-9'))).toBe(true)
  })

  it('路径不存在就拒绝', async () => {
    const error = await createProjectConfig(dataDir, {
      ...baseInput,
      repoPath: path.join(repoDir, 'no-such-dir'),
    }).catch((err: unknown) => err as ProjectEditError)
    expect(error.code).toBe('repo_invalid')
    expect(error.message).toContain('不存在')
  })
})

describe('saveProjectEdit 的仓库校验', () => {
  it('改到非 git 目录就拒绝，且配置文件不变', async () => {
    const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-plain-'))
    try {
      const before = await readRaw('p2')
      await expect(
        saveProjectEdit(dataDir, 'p2', { repoPath: plain }),
      ).rejects.toMatchObject({ code: 'repo_invalid' })
      expect(await readRaw('p2')).toEqual(before)
    } finally {
      await fs.rm(plain, { recursive: true, force: true })
    }
  })

  it('仓库绑定没变时不校验（改名字不被坏仓库路线挡住）', async () => {
    await writeProject('p2', { repoPath: path.join(repoDir, 'ghost') })
    const view = await saveProjectEdit(dataDir, 'p2', { name: '只改名' })
    expect(view.name).toBe('只改名')
  })
})

describe('deleteProjectConfig', () => {
  it('默认项目拒绝删除', async () => {
    await expect(deleteProjectConfig(dataDir, 'p1')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(fs.access(path.join(dataDir, 'projects', 'p1', 'project.json'))).resolves.toBeUndefined()
  })

  it('删除配置目录但不动仓库目录', async () => {
    await deleteProjectConfig(dataDir, 'p2')
    await expect(fs.access(path.join(dataDir, 'projects', 'p2'))).rejects.toThrow()
    await expect(fs.access(repoDir)).resolves.toBeUndefined()
  })

  it('不存在的项目报 not_found', async () => {
    await expect(deleteProjectConfig(dataDir, 'ghost')).rejects.toBeInstanceOf(ProjectEditError)
  })
})

describe('panel API', () => {
  let server: PanelServer | undefined
  const infos = [
    { id: 'p1', name: '项目 p1', repoPath: '/repo/p1', baseBranch: 'main' },
    { id: 'p2', name: '项目 p2', repoPath: '/repo/p2', baseBranch: 'main' },
  ]

  beforeEach(() => {
    server = undefined
  })

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  function makeSource(): PanelDataSource {
    return {
      listProjects: () => infos,
      getChannelStates: () => [],
      onChannelStateChange: () => () => {},
      readProject: (id) => readProjectEditView(dataDir, id),
      saveProject: (id, patch) => saveProjectEdit(dataDir, id, patch),
      deleteProject: (id) => deleteProjectConfig(dataDir, id),
      readProjectDefaults: () => readProjectCreateDefaults(dataDir),
      createProject: (input) => createProjectConfig(dataDir, input),
    }
  }

  it('capabilities.editProjects 随数据源能力变化', () => {
    const base = {
      listProjects: () => infos,
      getChannelStates: () => [],
      onChannelStateChange: () => () => {},
    }
    expect(buildSnapshot(base as PanelDataSource).capabilities.editProjects).toBe(false)
    expect(buildSnapshot(makeSource()).capabilities.editProjects).toBe(true)
    expect(buildSnapshot(base as PanelDataSource).capabilities.createProject).toBe(false)
    expect(buildSnapshot(makeSource()).capabilities.createProject).toBe(true)
  })

  it('POST /api/projects 新建，GET /api/project-defaults 提供默认模型', async () => {
    server = await startPanelServer({
      source: makeSource(),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const defaultsRes = await fetch(`${server.url}/api/project-defaults`)
    expect(defaultsRes.status).toBe(200)
    const defaults = (await defaultsRes.json()) as Record<string, unknown>
    expect(defaults.availableModels).toEqual(['deepseek-flash', 'deepseek-pro'])

    const payload = {
      id: 'p3',
      name: '新建项目',
      repoPath: repoDir,
      baseBranch: 'main',
      appId: 'cli_p3',
      appSecret: 'secret-p3',
    }
    const created = await fetch(`${server.url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    expect(created.status).toBe(200)
    const body = (await created.json()) as { ok: boolean; restartRequired: boolean }
    expect(body.ok).toBe(true)
    expect(body.restartRequired).toBe(true)
    await expect(
      fs.access(path.join(dataDir, 'projects', 'p3', 'project.json')),
    ).resolves.toBeUndefined()

    const dup = await fetch(`${server.url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    expect(dup.status).toBe(409)
  })

  it('GET / PUT / DELETE 全流程', async () => {
    server = await startPanelServer({
      source: makeSource(),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const got = await fetch(`${server.url}/api/projects/p2`)
    expect(got.status).toBe(200)
    const view = (await got.json()) as Record<string, unknown>
    expect(view.id).toBe('p2')
    expect(view.appSecret).not.toBe(SECRET)

    const put = await fetch(`${server.url}/api/projects/p2`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '改名了',
        models: { memory: { model: 'deepseek-pro', reasoning: 'low' } },
      }),
    })
    expect(put.status).toBe(200)
    const putBody = (await put.json()) as { ok: boolean; restartRequired: boolean }
    expect(putBody.ok).toBe(true)
    expect(putBody.restartRequired).toBe(true)

    const del = await fetch(`${server.url}/api/projects/p2`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    await expect(fs.access(path.join(dataDir, 'projects', 'p2'))).rejects.toThrow()
  })

  it('错误映射：404 / 403 / 409 / 400 / 501', async () => {
    server = await startPanelServer({
      source: makeSource(),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    expect((await fetch(`${server.url}/api/projects/ghost`)).status).toBe(404)
    expect((await fetch(`${server.url}/api/projects/p1`, { method: 'DELETE' })).status).toBe(403)

    const conflict = await fetch(`${server.url}/api/projects/p2`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: 'cli_p1' }),
    })
    expect(conflict.status).toBe(409)

    const invalid = await fetch(`${server.url}/api/projects/p2`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: { router: { reasoning: 'ultra' } } }),
    })
    expect(invalid.status).toBe(400)

    await server.close()
    server = await startPanelServer({
      source: {
        listProjects: () => infos,
        getChannelStates: () => [],
        onChannelStateChange: () => () => {},
      },
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })
    expect((await fetch(`${server.url}/api/projects/p1`)).status).toBe(501)
    expect((await fetch(`${server.url}/api/projects/p1`, { method: 'DELETE' })).status).toBe(501)
    expect((await fetch(`${server.url}/api/projects`, { method: 'POST', body: '{}' })).status).toBe(501)
    expect((await fetch(`${server.url}/api/project-defaults`)).status).toBe(501)
  })
})
