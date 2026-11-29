import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectConfig } from '../../src/config/project.js'
import { LarkCommLayer } from '../../src/lark/index.js'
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

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timeout')
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('lark 连接监督器（自动重连）', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  async function createComm(
    fake: FakeLarkBotClient,
    options: { reconnect?: { baseDelayMs?: number; maxDelayMs?: number; staleTimeoutMs?: number } } = {},
  ) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-reconnect-'))
    tempDirs.push(dataDir)
    const project = makeProject('proj-a')
    const comm = new LarkCommLayer({
      projects: [project],
      defaultProjectId: project.id,
      dataDir,
      clientFactory: () => fake,
      reconnect: {
        baseDelayMs: 10,
        maxDelayMs: 20,
        ...options.reconnect,
      },
    })
    return comm
  }

  it('首次连接失败后按退避自动重连并恢复为 connected', async () => {
    const fake = new FakeLarkBotClient({
      appId: 'cli_proj-a',
      botOpenId: 'ou_bot_a',
      failConnect: new Error('ws handshake failed'),
    })
    const comm = await createComm(fake)

    await comm.start(async () => {})

    const failed = comm.getStatus('proj-a')
    expect(failed?.status).toBe('error')
    expect(failed?.reconnectAttempts).toBeGreaterThan(0)
    expect(failed?.lastError?.message).toBe('ws handshake failed')
    expect(comm.getChannelStates()[0]?.health).toBe('down')

    fake.failConnect = null
    await waitFor(() => comm.getStatus('proj-a')?.status === 'connected')

    const recovered = comm.getStatus('proj-a')
    expect(recovered?.reconnectAttempts).toBe(0)
    expect(recovered?.nextReconnectAt).toBeNull()
    expect(recovered?.lastError).toBeUndefined()
    expect(comm.getChannelStates()[0]?.health).toBe('ok')

    await comm.stop()
  })

  it('握手进行中手动重连会等待同一轮，不静默返回', async () => {
    const fake = new FakeLarkBotClient({
      appId: 'cli_proj-a',
      botOpenId: 'ou_bot_a',
      connectDelayMs: 80,
    })
    const comm = await createComm(fake)

    const starting = comm.start(async () => {})
    // start() 的首轮握手正在进行，此时点「重连」
    await comm.reconnectProject('proj-a')
    await starting

    // 只应有一轮握手：没有额外 connect，也没有被 disconnect 打断
    expect(fake.connectCalls).toBe(1)
    expect(comm.getStatus('proj-a')?.status).toBe('connected')

    await comm.stop()
  })

  it('连接成功后再发生 error 事件会自动重连', async () => {
    const fake = new FakeLarkBotClient({ appId: 'cli_proj-a', botOpenId: 'ou_bot_a' })
    const comm = await createComm(fake)

    await comm.start(async () => {})
    expect(comm.getStatus('proj-a')?.status).toBe('connected')
    const callsBefore = fake.connectCalls

    fake.emitError(new Error('ws crashed'))
    expect(comm.getStatus('proj-a')?.status).toBe('error')

    await waitFor(() => comm.getStatus('proj-a')?.status === 'connected')
    expect(fake.connectCalls).toBeGreaterThan(callsBefore)

    await comm.stop()
  })

  it('reconnecting 超时看门狗会主动断开并重连', async () => {
    const fake = new FakeLarkBotClient({ appId: 'cli_proj-a', botOpenId: 'ou_bot_a' })
    const comm = await createComm(fake, { reconnect: { staleTimeoutMs: 20 } })

    await comm.start(async () => {})
    const callsBefore = fake.connectCalls

    fake.emitReconnecting()
    expect(comm.getStatus('proj-a')?.status).toBe('reconnecting')

    await waitFor(() => fake.connectCalls > callsBefore)
    await waitFor(() => comm.getStatus('proj-a')?.status === 'connected')

    await comm.stop()
  })

  it('手动 reconnectProject 可直接重建连接', async () => {
    const fake = new FakeLarkBotClient({ appId: 'cli_proj-a', botOpenId: 'ou_bot_a' })
    const comm = await createComm(fake)

    await comm.start(async () => {})
    const callsBefore = fake.connectCalls

    await comm.reconnectProject('proj-a')

    expect(fake.connectCalls).toBeGreaterThan(callsBefore)
    expect(comm.getStatus('proj-a')?.status).toBe('connected')

    await comm.stop()
  })

  it('stop() 后不再继续重连', async () => {
    const fake = new FakeLarkBotClient({
      appId: 'cli_proj-a',
      botOpenId: 'ou_bot_a',
      failConnect: new Error('down'),
    })
    const comm = await createComm(fake)

    await comm.start(async () => {})
    await comm.stop()

    const callsAtStop = fake.connectCalls
    await new Promise((r) => setTimeout(r, 150))

    expect(fake.connectCalls).toBe(callsAtStop)
    expect(comm.getStatus('proj-a')?.status).toBe('disconnected')
  })
})
