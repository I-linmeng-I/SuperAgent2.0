import { describe, it, expect, vi } from 'vitest'
import { Router } from '../../src/lark/routing.js'
import type { TopicBindingPort } from '../../src/domain/ports.js'

describe('routing', () => {
  it('routes to bound task if topicId matches', async () => {
    const bindings: TopicBindingPort = {
      getBinding: vi.fn().mockResolvedValue({ projectId: 'proj1', taskId: 'task1', topicId: 'topic1' }),
      getBindingByTask: vi.fn().mockResolvedValue(undefined),
      listBindings: vi.fn().mockResolvedValue([]),
      saveBinding: vi.fn().mockResolvedValue(undefined),
      removeBinding: vi.fn().mockResolvedValue(undefined)
    }
    const router = new Router('default-proj', new Map([['bot1', 'proj1']]), bindings)
    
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

  it('routes to default project if no mentions and no bindings', async () => {
    const bindings: TopicBindingPort = {
      getBinding: vi.fn().mockResolvedValue(undefined),
      getBindingByTask: vi.fn().mockResolvedValue(undefined),
      listBindings: vi.fn().mockResolvedValue([]),
      saveBinding: vi.fn().mockResolvedValue(undefined),
      removeBinding: vi.fn().mockResolvedValue(undefined)
    }
    const router = new Router('default-proj', new Map([['bot_def', 'default-proj']]), bindings)
    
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
    const bindings: TopicBindingPort = {
      getBinding: vi.fn().mockResolvedValue(undefined),
      getBindingByTask: vi.fn().mockResolvedValue(undefined),
      listBindings: vi.fn().mockResolvedValue([]),
      saveBinding: vi.fn().mockResolvedValue(undefined),
      removeBinding: vi.fn().mockResolvedValue(undefined)
    }
    const router = new Router('default-proj', new Map([['bot_def', 'default-proj'], ['bot1', 'proj1']]), bindings)
    
    const decision = await router.route({
      receiverProjectId: 'proj1',
      receiverBotOpenId: 'bot1',
      mentions: [],
      mentionedBot: false,
      chatMode: 'group'
    })
    
    expect(decision).toBeNull()
  })

  it('routes to mentioned project', async () => {
    const bindings: TopicBindingPort = {
      getBinding: vi.fn().mockResolvedValue(undefined),
      getBindingByTask: vi.fn().mockResolvedValue(undefined),
      listBindings: vi.fn().mockResolvedValue([]),
      saveBinding: vi.fn().mockResolvedValue(undefined),
      removeBinding: vi.fn().mockResolvedValue(undefined)
    }
    const router = new Router('default-proj', new Map([['bot_def', 'default-proj'], ['bot1', 'proj1']]), bindings)
    
    const decision = await router.route({
      receiverProjectId: 'proj1',
      receiverBotOpenId: 'bot1',
      mentions: [],
      mentionedBot: true,
      chatMode: 'group'
    })
    
    expect(decision).toEqual({
      projectId: 'proj1',
      isDefaultRoute: false
    })
  })
})
