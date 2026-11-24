import { describe, it, expect, vi } from 'vitest'
import { createIsolatedMemoryCache, RealLarkBotClient } from '../../src/lark/client.js'
import { Router } from '../../src/lark/routing.js'
import type { TopicBindingPort } from '../../src/domain/ports.js'

function bindingsStub(binding?: {
  projectId: string
  taskId: string
  topicId: string
}): TopicBindingPort {
  return {
    getBinding: vi.fn().mockResolvedValue(binding),
    getBindingByTask: vi.fn().mockResolvedValue(undefined),
    listBindings: vi.fn().mockResolvedValue([]),
    saveBinding: vi.fn().mockResolvedValue(undefined),
    removeBinding: vi.fn().mockResolvedValue(undefined)
  } as unknown as TopicBindingPort
}

describe('routing', () => {
  it('routes to bound task if topicId matches', async () => {
    const router = new Router(
      'default-proj',
      bindingsStub({ projectId: 'proj1', taskId: 'task1', topicId: 'topic1' })
    )

    const decision = await router.route({
      receiverProjectId: 'proj1',
      receiverBotOpenId: 'bot1',
      topicId: 'topic1',
      mentions: [],
      mentionedBot: false,
      chatMode: 'topic'
    })

    expect(decision).toEqual({
      projectId: 'proj1',
      taskId: 'task1',
      isDefaultRoute: false
    })
  })

  it('topic binding wins over @ another bot', async () => {
    const router = new Router(
      'default-proj',
      bindingsStub({ projectId: 'proj1', taskId: 'task1', topicId: 'topic1' })
    )

    const decision = await router.route({
      receiverProjectId: 'proj1',
      receiverBotOpenId: 'bot1',
      topicId: 'topic1',
      mentions: [{ openId: 'bot_def', name: 'default-bot', isBot: true }],
      mentionedBot: false,
      chatMode: 'topic'
    })

    expect(decision).toEqual({
      projectId: 'proj1',
      taskId: 'task1',
      isDefaultRoute: false
    })
  })

  it('ignores bound topic belonging to another project', async () => {
    const router = new Router(
      'default-proj',
      bindingsStub({ projectId: 'proj1', taskId: 'task1', topicId: 'topic1' })
    )

    const decision = await router.route({
      receiverProjectId: 'default-proj',
      receiverBotOpenId: 'bot_def',
      topicId: 'topic1',
      mentions: [],
      mentionedBot: false,
      chatMode: 'topic'
    })

    expect(decision).toBeNull()
  })

  it('routes to default project if no mentions and no bindings', async () => {
    const router = new Router('default-proj', bindingsStub())

    const decision = await router.route({
      receiverProjectId: 'default-proj',
      receiverBotOpenId: 'bot_def',
      mentions: [],
      mentionedBot: false,
      chatMode: 'group'
    })

    expect(decision).toEqual({
      projectId: 'default-proj',
      isDefaultRoute: true
    })
  })

  it('ignores if receiver is not the default project for non-mentions', async () => {
    const router = new Router('default-proj', bindingsStub())

    const decision = await router.route({
      receiverProjectId: 'proj1',
      receiverBotOpenId: 'bot1',
      mentions: [],
      mentionedBot: false,
      chatMode: 'group'
    })

    expect(decision).toBeNull()
  })

  it('routes to the bot that was mentioned', async () => {
    const router = new Router('default-proj', bindingsStub())

    const decision = await router.route({
      receiverProjectId: 'proj1',
      receiverBotOpenId: 'bot1',
      mentions: [{ openId: 'bot1', name: '猪猪「原初的存在」', isBot: true }],
      mentionedBot: true,
      chatMode: 'group'
    })

    expect(decision).toEqual({
      projectId: 'proj1',
      isDefaultRoute: false
    })
  })

  it('never lets the default bot answer a message that @ someone else', async () => {
    const router = new Router('default-proj', bindingsStub())

    const decision = await router.route({
      receiverProjectId: 'default-proj',
      receiverBotOpenId: 'bot_def',
      mentions: [{ openId: 'bot_other_app_view', name: '猪猪「原初的存在」', isBot: true }],
      mentionedBot: false,
      chatMode: 'group'
    })

    expect(decision).toBeNull()
  })

  it('never lets a non-default bot claim a message that @ someone else', async () => {
    const router = new Router('default-proj', bindingsStub())

    const decision = await router.route({
      receiverProjectId: 'proj1',
      receiverBotOpenId: 'bot1',
      mentions: [{ openId: 'someone_else', name: '队友', isBot: false }],
      mentionedBot: false,
      chatMode: 'group'
    })

    expect(decision).toBeNull()
  })

  it('isolates per-bot memory caches across instances and respects expiry', async () => {
    const cacheA = createIsolatedMemoryCache()
    const cacheB = createIsolatedMemoryCache()

    await cacheA.set('om_same_msg', '1', Date.now() + 60_000, { namespace: 'channel:seen' })
    expect(await cacheA.get('om_same_msg', { namespace: 'channel:seen' })).toBe('1')
    expect(await cacheB.get('om_same_msg', { namespace: 'channel:seen' })).toBeUndefined()

    await cacheA.set('om_expired', '1', Date.now() - 1, { namespace: 'channel:seen' })
    expect(await cacheA.get('om_expired', { namespace: 'channel:seen' })).toBeUndefined()
  })

  it('gives each RealLarkBotClient an isolated SDK cache so multi-bot dedup never collides', () => {
    const clientA = new RealLarkBotClient({ appId: 'cli_a', appSecret: 'sec_a' })
    const clientB = new RealLarkBotClient({ appId: 'cli_b', appSecret: 'sec_b' })

    const safetyA = (clientA.rawChannel as unknown as { safety?: { seenCache?: { cache?: unknown } } }).safety
    const safetyB = (clientB.rawChannel as unknown as { safety?: { seenCache?: { cache?: unknown } } }).safety

    expect(safetyA?.seenCache?.cache).toBeDefined()
    expect(safetyB?.seenCache?.cache).toBeDefined()
    expect(safetyA?.seenCache?.cache).not.toBe(safetyB?.seenCache?.cache)
  })
})
