import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { loadWorkspaceConfig } from '../../src/config/global.js'

const createdDirs: string[] = []

async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-config-test-'))
  createdDirs.push(dir)
  return dir
}

function makeProjectJson(id: string, appId: string) {
  return {
    id,
    name: `Project ${id}`,
    repoPath: `/tmp/repos/${id}`,
    appId,
    appSecret: `sec_${id}`,
    baseBranch: 'main',
    models: {
      router: { provider: 'p', model: 'm' },
      planner: { provider: 'p', model: 'm' },
      worker: { provider: 'p', model: 'm' },
      memory: { provider: 'p', model: 'm' },
    },
  }
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('config', () => {
  it('loads valid workspace config with multiple projects and defaultProjectId', async () => {
    const tmpDir = await makeTempWorkspace()
    await fs.writeFile(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ web: { port: 4321 }, defaultProjectId: 'default-bot' }),
    )

    for (const [id, appId] of [
      ['default-bot', 'cli_default_1'],
      ['proj-a', 'cli_proj_a'],
    ] as const) {
      const pDir = path.join(tmpDir, 'projects', id)
      await fs.mkdir(pDir, { recursive: true })
      await fs.writeFile(path.join(pDir, 'project.json'), JSON.stringify(makeProjectJson(id, appId)))
    }

    const loaded = await loadWorkspaceConfig(tmpDir)
    expect(loaded.global.web.port).toBe(4321)
    expect(loaded.global.defaultProjectId).toBe('default-bot')
    expect(loaded.defaultProject.id).toBe('default-bot')
    expect(loaded.projects.map((p) => p.id).sort()).toEqual(['default-bot', 'proj-a'])
  })

  it('throws when defaultProjectId is missing', async () => {
    const tmpDir = await makeTempWorkspace()
    await fs.writeFile(path.join(tmpDir, 'config.json'), JSON.stringify({ web: { port: 4321 } }))
    await expect(loadWorkspaceConfig(tmpDir)).rejects.toThrow(/defaultProjectId/i)
  })

  it('throws when defaultProjectId points to a non-existent project', async () => {
    const tmpDir = await makeTempWorkspace()
    await fs.writeFile(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ web: { port: 4321 }, defaultProjectId: 'ghost-project' }),
    )
    await fs.mkdir(path.join(tmpDir, 'projects'), { recursive: true })
    await expect(loadWorkspaceConfig(tmpDir)).rejects.toThrow(/ghost-project/)
  })

  it('throws when two projects share the same Lark appId', async () => {
    const tmpDir = await makeTempWorkspace()
    await fs.writeFile(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ web: { port: 4321 }, defaultProjectId: 'proj-1' }),
    )
    for (const id of ['proj-1', 'proj-2']) {
      const pDir = path.join(tmpDir, 'projects', id)
      await fs.mkdir(pDir, { recursive: true })
      await fs.writeFile(path.join(pDir, 'project.json'), JSON.stringify(makeProjectJson(id, 'cli_duplicate')))
    }

    await expect(loadWorkspaceConfig(tmpDir)).rejects.toThrow(/Duplicate Lark appId/i)
  })

  it('loads the real workspace data/ config with html-tools and default-assistant', async () => {
    const loaded = await loadWorkspaceConfig(path.resolve('data'))
    expect(loaded.global.defaultProjectId).toBe('default-assistant')
    expect(loaded.defaultProject.appId).toBe('cli_ab8b4f7cc6b8dd09')
    expect(loaded.projects.map((p) => p.id).sort()).toEqual(['default-assistant', 'html-tools'])
  })
})
