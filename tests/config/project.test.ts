/**
 * `project.json` 的 `workerMcpServers` 解析（`src/config/project.ts`）。
 *
 * 语义：未设 = 不限制（除全局禁用外全开）；`[]` 是显式值 = 本项目工人不用任何 MCP。
 * 这两者必须在解析后仍可区分，否则「无」会被当成「全部」。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { loadProjectConfig } from '../../src/config/project.js'

let dataDir: string

const base = {
  id: 'p1',
  name: '项目一',
  repoPath: '/repo/p1',
  appId: 'cli_p1',
  appSecret: 's',
  baseBranch: 'main',
  models: {
    router: { provider: 'teamorouter', model: 'm1', tools: [] },
    planner: { provider: 'teamorouter', model: 'm1', tools: [] },
    worker: { provider: 'teamorouter', model: 'm1', tools: [] },
    memory: { provider: 'teamorouter', model: 'm1', tools: [] },
  },
}

async function write(extra: Record<string, unknown>): Promise<void> {
  const dir = path.join(dataDir, 'p1')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify({ ...base, ...extra }), 'utf8')
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-project-'))
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true })
})

describe('workerMcpServers 解析', () => {
  it('未设 → undefined（= 不限制）', async () => {
    await write({})
    const project = await loadProjectConfig('p1', dataDir)
    expect(project.workerMcpServers).toBeUndefined()
  })

  it('空数组保留为 []（= 本项目工人全禁）', async () => {
    await write({ workerMcpServers: [] })
    const project = await loadProjectConfig('p1', dataDir)
    expect(project.workerMcpServers).toEqual([])
  })

  it('去空白、丢空串', async () => {
    await write({ workerMcpServers: [' github ', '', 'playwright'] })
    const project = await loadProjectConfig('p1', dataDir)
    expect(project.workerMcpServers).toEqual(['github', 'playwright'])
  })

  it('不是字符串数组 → 报错并指出字段', async () => {
    await write({ workerMcpServers: ['github', 1] })
    await expect(loadProjectConfig('p1', dataDir)).rejects.toThrow(/workerMcpServers/)
  })
})
