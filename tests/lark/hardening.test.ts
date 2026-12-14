/**
 * 连接层硬化用例（第一组）：入站异常兜底、重连防重入、绑定文件、权限缓存、开话题。
 *
 * 对应本轮修复的 L1 / L3 / L6 / L8 / L9。全部离线（Fake 客户端 + 临时目录）。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { NormalizedMessage } from '@larksuite/channel'
import { afterEach, describe, expect, it } from 'vitest'

import type { ProjectConfig } from '../../src/config/project.js'
import type { InboundMessage } from '../../src/domain/message.js'
import { LarkCommLayer, formatInboundErrorForUser, type LarkDiagnosticEvent } from '../../src/lark/index.js'
import { OPTIONAL_SCOPES, REQUIRED_SCOPES } from '../../src/lark/permissions.js'
import { TopicBindingFilePort } from '../../src/lark/topic-binding-file.js'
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

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function createComm(options: {
  grantedScopes?: string[]
  onDiagnostic?: (event: LarkDiagnosticEvent) => void
} = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-hardening-'))
  tempDirs.push(dataDir)
  const project = makeProject('proj-a')
  const fake = new FakeLarkBotClient({
    appId: project.appId,
    botOpenId: 'ou_bot_a',
    ...(options.grantedScopes ? { grantedScopes: options.grantedScopes } : {}),
  })
  const comm = new LarkCommLayer({
    projects: [project],
    defaultProjectId: project.id,
    dataDir,
    clientFactory: () => fake,
    reconnect: { baseDelayMs: 10, maxDelayMs: 20 },
    ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
  })
  return { comm, fake, project, dataDir }
}

function textMessage(overrides: Record<string, unknown> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    senderId: 'ou_user',
    chatId: 'oc_chat',
    chatMode: 'p2p',
    content: '看下这个',
    createTime: Date.now(),
    ...overrides,
  } as unknown as NormalizedMessage
}

describe('L1 入站异常兜底', () => {
  it('附件下载失败：不抛回 SDK、上报诊断、并把提示回给用户', async () => {
    const events: LarkDiagnosticEvent[] = []
    const { comm, fake } = await createComm({ onDiagnostic: (e) => events.push(e) })
    const handled: InboundMessage[] = []
    await comm.start(async (msg) => {
      handled.push(msg)
    })

    fake.resources.set('om_1:fk_bad', async () => {
      throw new Error('download boom')
    })

    await expect(
      fake.emitMessage(
        textMessage({
          resources: [{ type: 'file', fileKey: 'fk_bad' }],
        }),
      ),
    ).resolves.toBeUndefined()

    expect(handled).toHaveLength(0)
    const inboundErrors = events.filter((e) => e.kind === 'inbound-error')
    expect(inboundErrors).toHaveLength(1)
    expect((inboundErrors[0] as { error: Error }).error.message).toContain('download boom')
    expect(comm.getStatus('proj-a')?.lastError?.message).toContain('download boom')

    await waitFor(() =>
      fake.sentMessages.some((m) => typeof m.content === 'string' && m.content.includes('处理失败')),
    )

    await comm.stop()
  })

  it('业务入口抛错同样被兜住（不静默丢消息）', async () => {
    const events: LarkDiagnosticEvent[] = []
    const { comm, fake } = await createComm({ onDiagnostic: (e) => events.push(e) })
    await comm.start(async () => {
      throw new Error('handler boom')
    })

    await expect(fake.emitMessage(textMessage())).resolves.toBeUndefined()
    expect(events.some((e) => e.kind === 'inbound-error')).toBe(true)

    await comm.stop()
  })
})

describe('L3 重连防重入', () => {
  it('并发触发三次恢复只建立一次连接', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {})

    let disconnectCalls = 0
    fake.disconnect = async () => {
      disconnectCalls += 1
      // 放大 disconnect 窗口，让原实现的竞态必然暴露
      await new Promise((r) => setTimeout(r, 20))
      fake.connected = false
    }

    const before = fake.connectCalls
    await Promise.all([
      comm.reconnectProject('proj-a'),
      comm.reconnectProject('proj-a'),
      comm.reconnectProject('proj-a'),
    ])

    expect(fake.connectCalls - before).toBe(1)
    expect(disconnectCalls).toBe(1)
    expect(comm.getStatus('proj-a')?.status).toBe('connected')

    await comm.stop()
  })
})

describe('L6 绑定文件读写', () => {
  it('删一条绑定时不会误删「标题里含同名串」的另一条', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-binding-'))
    tempDirs.push(dataDir)
    const port = new TopicBindingFilePort(dataDir)

    await port.saveBinding({
      projectId: 'p',
      taskId: 't1',
      topicId: 'omt_AAA',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: '任务一',
    })
    await port.saveBinding({
      projectId: 'p',
      taskId: 't2',
      topicId: 'omt_BBB',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: '请参考 `omt_AAA` 的讨论',
    })

    await port.removeBinding('omt_AAA')

    expect(await port.getBindingByTask('p', 't1')).toBeUndefined()
    expect(await port.getBindingByTask('p', 't2')).toBeDefined()
    expect(await port.getBinding('omt_BBB')).toBeDefined()
  })

  it('并发保存两条绑定后两条都在（读-改-写串行化）', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-binding-'))
    tempDirs.push(dataDir)
    const port = new TopicBindingFilePort(dataDir)

    await Promise.all([
      port.saveBinding({ projectId: 'p', taskId: 'ta', topicId: 'omt_A', chatId: 'c', rootMessageId: 'r' }),
      port.saveBinding({ projectId: 'p', taskId: 'tb', topicId: 'omt_B', chatId: 'c', rootMessageId: 'r' }),
      port.saveBinding({ projectId: 'p', taskId: 'tc', topicId: 'omt_C', chatId: 'c', rootMessageId: 'r' }),
    ])

    // 新实例从磁盘重读，验证真正落盘而不只是内存索引
    const reloaded = new TopicBindingFilePort(dataDir)
    const all = await reloaded.listBindings('p')
    expect(all.map((b) => b.taskId).sort()).toEqual(['ta', 'tb', 'tc'])
  })

  it('invalidate() 后能读到其他写入者的改动', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-binding-'))
    tempDirs.push(dataDir)
    const first = new TopicBindingFilePort(dataDir)
    const second = new TopicBindingFilePort(dataDir)

    await first.saveBinding({ projectId: 'p', taskId: 't1', topicId: 'omt_1', chatId: 'c', rootMessageId: 'r' })
    // first 的索引已建立，此时 second 写入新条目
    await second.saveBinding({ projectId: 'p', taskId: 't2', topicId: 'omt_2', chatId: 'c', rootMessageId: 'r' })

    first.invalidate()
    expect(await first.getBinding('omt_2')).toBeDefined()
  })
})

describe('L8 权限缓存', () => {
  it('缺权限 → 缓存可失效，补权限后复查通过', async () => {
    const missing = REQUIRED_SCOPES[0]!.scope
    const partial = [
      ...REQUIRED_SCOPES.map((s) => s.scope).filter((s) => s !== missing),
      ...OPTIONAL_SCOPES.map((s) => s.scope),
    ]
    const { comm, fake } = await createComm({ grantedScopes: partial })
    await comm.start(async () => {})

    expect(comm.getStatus('proj-a')?.permissions?.ok).toBe(false)

    // 用户补完权限后，无需重启进程
    fake.grantedScopes = [
      ...REQUIRED_SCOPES.map((s) => s.scope),
      ...OPTIONAL_SCOPES.map((s) => s.scope),
    ]
    comm.invalidatePermissionCache('proj-a')
    const result = await comm.checkPermissions('proj-a')

    expect(result.ok).toBe(true)
    expect(comm.getStatus('proj-a')?.permissions?.ok).toBe(true)

    await comm.stop()
  })

  it('ensurePermissions 只缓存通过的结果：失败每次重查', async () => {
    const { comm, fake } = await createComm()
    // 启动预检先制造一个「缺一项」的失败结果
    fake.grantedScopes = REQUIRED_SCOPES.slice(1).map((s) => s.scope)
    await comm.start(async () => {})

    let calls = 0
    fake.fetchGrantedScopes = async () => {
      calls += 1
      return [...fake.grantedScopes]
    }

    // 失败 → 不缓存：补完权限必须立刻生效
    expect((await comm.ensurePermissions('proj-a')).ok).toBe(false)
    expect((await comm.ensurePermissions('proj-a')).ok).toBe(false)
    expect(calls).toBe(2)

    // 通过 → 窗口内复用，不重复打飞书
    fake.grantedScopes = [
      ...REQUIRED_SCOPES.map((s) => s.scope),
      ...OPTIONAL_SCOPES.map((s) => s.scope),
    ]
    expect((await comm.ensurePermissions('proj-a')).ok).toBe(true)
    await comm.ensurePermissions('proj-a')
    expect(calls).toBe(3)

    // 面板/卡片同源：结果里带全部条目状态
    expect(comm.getStatus('proj-a')?.permissions?.scopes.length).toBeGreaterThan(0)

    await comm.stop()
  })
})

describe('L9 开任务话题', () => {
  it('拿不到真实 thread_id 时直接失败，不写入伪造 omt_ id', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {})

    fake.replyInThread = async () => ({ messageId: 'om_reply' })
    ;(fake as unknown as { lookupMessageThreadId?: unknown }).lookupMessageThreadId = undefined

    await expect(
      comm.openTaskTopic({
        projectId: 'proj-a',
        taskId: 't1',
        chatId: 'oc_chat',
        triggerMessageId: 'om_trigger',
        initialText: '在的',
      }),
    ).rejects.toThrow(/thread_id/)

    await comm.stop()
  })

  it('replyInThread 给出 threadId 时正常建绑定', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {})

    fake.replyInThread = async () => ({ messageId: 'om_reply', threadId: 'omt_real', rootId: 'om_trigger' })

    const opened = await comm.openTaskTopic({
      projectId: 'proj-a',
      taskId: 't1',
      chatId: 'oc_chat',
      triggerMessageId: 'om_trigger',
      initialText: '在的',
    })

    expect(opened.binding.topicId).toBe('omt_real')
    expect(await comm.getTopicBinding('omt_real')).toBeDefined()

    await comm.stop()
  })

  it('开场卡片照常建话题：按钮载荷只带定位坐标，不带路径', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {})

    const sent: Array<{ card?: object; text?: string }> = []
    fake.replyInThread = async (params) => {
      sent.push(params)
      return { messageId: 'om_reply', threadId: 'omt_real', rootId: 'om_trigger' }
    }

    const opened = await comm.openTaskTopic({
      projectId: 'proj-a',
      taskId: 't1',
      chatId: 'oc_chat',
      triggerMessageId: 'om_trigger',
      initialText: '收到\n本次任务的实际目录：D:\\wt',
      initialCard: {
        projectId: 'proj-a',
        taskId: 't1',
        body: '收到',
        buttons: [{ action: 'open-worktree', label: '📂 打开工作目录', type: 'default' }],
      },
    })

    expect(opened.binding.topicId).toBe('omt_real')
    expect(sent.length).toBe(1)
    const json = JSON.stringify(sent[0]?.card)
    expect(json).toContain('"action":"open-worktree"')
    expect(json).toContain('"taskId":"t1"')
    expect(json).toContain('"projectId":"proj-a"')
    // 路径由服务端按 (projectId, taskId) 现算，卡片里不搬运可被伪造的路径
    expect(json).not.toContain('D:\\\\wt')

    await comm.stop()
  })

  it('开场卡片被拒时降级为纯文本，任务照常建话题', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {})

    const formats: string[] = []
    fake.replyInThread = async (params) => {
      formats.push(params.card ? 'card' : 'text')
      if (params.card) throw new Error('card rejected: 230001')
      return { messageId: 'om_reply', threadId: 'omt_real', rootId: 'om_trigger' }
    }

    const opened = await comm.openTaskTopic({
      projectId: 'proj-a',
      taskId: 't1',
      chatId: 'oc_chat',
      triggerMessageId: 'om_trigger',
      initialText: '收到',
      initialCard: { projectId: 'proj-a', taskId: 't1', body: '收到' },
    })

    expect(formats).toEqual(['card', 'card', 'text'])
    expect(opened.binding.topicId).toBe('omt_real')

    await comm.stop()
  })

  it('开场卡片第一次失败、1 秒后重试成功 → 不降级纯文本', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {})

    const formats: string[] = []
    fake.replyInThread = async (params) => {
      formats.push(params.card ? 'card' : 'text')
      if (formats.length === 1) throw new Error('getaddrinfo ENOTFOUND open.feishu.cn')
      return { messageId: 'om_reply', threadId: 'omt_real', rootId: 'om_trigger' }
    }

    const opened = await comm.openTaskTopic({
      projectId: 'proj-a',
      taskId: 't1',
      chatId: 'oc_chat',
      triggerMessageId: 'om_trigger',
      initialText: '收到',
      initialCard: { projectId: 'proj-a', taskId: 't1', body: '收到' },
    })

    expect(formats).toEqual(['card', 'card'])
    expect(opened.binding.topicId).toBe('omt_real')

    await comm.stop()
  })
})

describe('L10 飞书侧入站报错双层提示', () => {
  it('按错误类型给出人话行动指引，同时保留错误详情供排查', () => {
    const jsonMsg = formatInboundErrorForUser(new Error(`Unexpected token '<', "<｜DSML｜"... is not valid JSON`))
    expect(jsonMsg).toContain('原样再发一遍')
    expect(jsonMsg).toContain('错误详情（反馈排查用）')
    expect(jsonMsg).toContain('is not valid JSON')

    const authMsg = formatInboundErrorForUser(new Error('401 invalid apiKey'))
    expect(authMsg).toContain('重发一般解决不了')
    expect(authMsg).toContain('401 invalid apiKey')

    const timeoutMsg = formatInboundErrorForUser(new Error('request timed out'))
    expect(timeoutMsg).toContain('超时')
    expect(timeoutMsg).toContain('稍等几秒')
  })
})
