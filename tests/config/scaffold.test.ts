/**
 * 首次启动的数据目录初始化（`src/config/scaffold.ts`）。
 *
 * 覆盖：建目录与最小 config.json、不覆盖已有文件、未初始化三态的判定、bootstrap web 配置的宽松读取。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ConfigNotInitializedError, loadWorkspaceConfig } from '../../src/config/global.js'
import { ensureDataScaffold, readBootstrapWebOptions } from '../../src/config/scaffold.js'
import { DEFAULT_BROWSER_OPEN_MODE, DEFAULT_WEB_PORT } from '../../src/config/defaults.js'

const createdDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-scaffold-'))
  createdDirs.push(dir)
  return dir
}

async function readConfig(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')) as Record<string, unknown>
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    await fs.rm(createdDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ensureDataScaffold', () => {
  it('空目录建出 data/projects 与最小 config.json', async () => {
    const parent = await makeTempDir()
    const dataDir = path.join(parent, 'data')

    const result = await ensureDataScaffold(dataDir)

    expect(result.createdConfig).toBe(true)
    expect(result.configPath).toBe(path.join(path.resolve(dataDir), 'config.json'))
    expect(await fs.stat(path.join(dataDir, 'projects')).then((s) => s.isDirectory())).toBe(true)
    const raw = await readConfig(dataDir)
    expect(raw.defaultProjectId).toBe('')
    expect(raw.web).toEqual({ port: DEFAULT_WEB_PORT, openBrowser: DEFAULT_BROWSER_OPEN_MODE })
  })

  it('已存在的 config.json 不覆盖', async () => {
    const dataDir = await makeTempDir()
    const original = { web: { port: 5000 }, defaultProjectId: 'demo' }
    await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify(original), 'utf8')

    const result = await ensureDataScaffold(dataDir)

    expect(result.createdConfig).toBe(false)
    expect(await readConfig(dataDir)).toEqual(original)
  })

  it('重复调用幂等', async () => {
    const dataDir = await makeTempDir()
    await ensureDataScaffold(dataDir)
    const second = await ensureDataScaffold(dataDir)
    expect(second.createdConfig).toBe(false)
  })

  it('不动已有的项目配置目录', async () => {
    const dataDir = await makeTempDir()
    const projectDir = path.join(dataDir, 'projects', 'demo')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(path.join(projectDir, 'project.json'), '{"id":"demo"}', 'utf8')

    await ensureDataScaffold(dataDir)

    expect(await fs.readFile(path.join(projectDir, 'project.json'), 'utf8')).toBe('{"id":"demo"}')
  })
})

describe('未初始化判定', () => {
  async function reasonOf(dataDir: string): Promise<string> {
    try {
      await loadWorkspaceConfig(dataDir)
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigNotInitializedError)
      return (error as ConfigNotInitializedError).reason
    }
    throw new Error('应当抛 ConfigNotInitializedError')
  }

  it('没有 config.json → missing_config', async () => {
    const dataDir = await makeTempDir()
    expect(await reasonOf(dataDir)).toBe('missing_config')
  })

  it('脚手架刚建完 → empty_default_project', async () => {
    const dataDir = await makeTempDir()
    await ensureDataScaffold(dataDir)
    expect(await reasonOf(dataDir)).toBe('empty_default_project')
  })

  it('defaultProjectId 指向不存在的项目 → missing_default_project', async () => {
    const dataDir = await makeTempDir()
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ web: { port: 4321 }, defaultProjectId: 'ghost' }),
      'utf8',
    )
    await fs.mkdir(path.join(dataDir, 'projects'), { recursive: true })
    expect(await reasonOf(dataDir)).toBe('missing_default_project')
  })

  it('JSON 语法错仍是普通错误，不当作未初始化', async () => {
    const dataDir = await makeTempDir()
    await fs.writeFile(path.join(dataDir, 'config.json'), '{ broken', 'utf8')
    await expect(loadWorkspaceConfig(dataDir)).rejects.not.toBeInstanceOf(ConfigNotInitializedError)
    await expect(loadWorkspaceConfig(dataDir)).rejects.toThrow(/Invalid JSON/)
  })

  it('带 UTF-8 BOM 的 config.json 按正常 JSON 解析', async () => {
    const dataDir = await makeTempDir()
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      `\uFEFF${JSON.stringify({ web: { port: 4321 }, defaultProjectId: 'ghost' })}`,
      'utf8',
    )
    await fs.mkdir(path.join(dataDir, 'projects'), { recursive: true })
    expect(await reasonOf(dataDir)).toBe('missing_default_project')
  })
})

describe('readBootstrapWebOptions', () => {
  it('读不到文件时回默认', async () => {
    const dataDir = await makeTempDir()
    expect(await readBootstrapWebOptions(dataDir)).toEqual({
      port: DEFAULT_WEB_PORT,
      openBrowser: DEFAULT_BROWSER_OPEN_MODE,
    })
  })

  it('坏 JSON 回默认', async () => {
    const dataDir = await makeTempDir()
    await fs.writeFile(path.join(dataDir, 'config.json'), '{ broken', 'utf8')
    expect(await readBootstrapWebOptions(dataDir)).toEqual({
      port: DEFAULT_WEB_PORT,
      openBrowser: DEFAULT_BROWSER_OPEN_MODE,
    })
  })

  it('合法值原样读取', async () => {
    const dataDir = await makeTempDir()
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ web: { port: 5001, openBrowser: 'never' } }),
      'utf8',
    )
    expect(await readBootstrapWebOptions(dataDir)).toEqual({ port: 5001, openBrowser: 'never' })
  })

  it('非法值逐项回默认', async () => {
    const dataDir = await makeTempDir()
    await fs.writeFile(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ web: { port: 99999, openBrowser: 'sometimes' } }),
      'utf8',
    )
    expect(await readBootstrapWebOptions(dataDir)).toEqual({
      port: DEFAULT_WEB_PORT,
      openBrowser: DEFAULT_BROWSER_OPEN_MODE,
    })
  })
})
