import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectConfig } from '../../src/config/project.js'
import { LarkCommLayer } from '../../src/lark/index.js'
import { REQUIRED_SCOPES } from '../../src/lark/permissions.js'
import { FakeLarkBotClient } from './fake-client.js'

function makeProject(id: string): ProjectConfig {
  const role = { provider: 'fake', model: 'fake-model' }
  return {
    id,
    name: id,
    repoPath: `/tmp/${id}`,
    appId: `cli_${id}`,
    appSecret: `secret_${id}`,
    baseBranch: 'main',
    models: { router: role, planner: role, worker: role, memory: role },
  }
}

describe('lark 手动重连后重查权限', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('补完权限后点重连即可更新状态，无需重启进程', async () => {
    // 先只给一条无关权限，必缺 required
    const fake = new FakeLarkBotClient({
      appId: 'cli_proj-a',
      botOpenId: 'ou_bot_a',
      grantedScopes: [],
    })
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-reconnect-perm-'))
    tempDirs.push(dataDir)
    const project = makeProject('proj-a')
    const comm = new LarkCommLayer({
      projects: [project],
      defaultProjectId: project.id,
      dataDir,
      clientFactory: () => fake,
      reconnect: { baseDelayMs: 10, maxDelayMs: 20 },
    })

    await comm.start(async () => {})
    expect(comm.getStatus('proj-a')?.permissions?.ok).toBe(false)

    // 用户去开放平台补完权限，回来点「重连」
    fake.grantedScopes = REQUIRED_SCOPES.map((s) => s.scope)
    await comm.reconnectProject('proj-a')

    expect(comm.getStatus('proj-a')?.permissions?.ok).toBe(true)
    expect(comm.getStatus('proj-a')?.status).toBe('connected')

    await comm.stop()
  })
})
