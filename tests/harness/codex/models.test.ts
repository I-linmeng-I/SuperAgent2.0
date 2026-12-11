import { describe, expect, it } from 'vitest'

import {
  createCodexClient,
  parseCodexDebugModels,
  parseCodexModelWindows,
} from '../../../src/harness/codex/client.js'

/** `codex debug models` 实测输出裁剪版：含 hide 项、priority 乱序、display_name 与重复 slug */
const debugModelsJson = JSON.stringify({
  models: [
    { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6 Luna', visibility: 'list', priority: 40 },
    { slug: 'gpt-reserve', display_name: 'Reserve', visibility: 'hide', priority: 1 },
    { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'list', priority: 20 },
    { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna (dup)', visibility: 'list', priority: 20 },
    { slug: 'codex-auto-review', display_name: 'Auto Review', visibility: 'hide', priority: 5 },
  ],
})

describe('parseCodexDebugModels', () => {
  it('过滤 hide、按 priority 升序、映射 display_name 并去重', () => {
    expect(parseCodexDebugModels(debugModelsJson)).toEqual([
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
    ])
  })

  it('缺 display_name 时只给 id', () => {
    const raw = JSON.stringify({ models: [{ slug: 'm1', visibility: 'list', priority: 1 }] })
    expect(parseCodexDebugModels(raw)).toEqual([{ id: 'm1' }])
  })

  it('非 JSON / 缺 models / models 非数组一律返回空数组', () => {
    expect(parseCodexDebugModels('not json')).toEqual([])
    expect(parseCodexDebugModels('{}')).toEqual([])
    expect(parseCodexDebugModels(JSON.stringify({ models: {} }))).toEqual([])
  })

  it('忽略无 slug 或非对象条目', () => {
    const raw = JSON.stringify({ models: [null, 'x', { visibility: 'list' }, { slug: 'ok', visibility: 'list' }] })
    expect(parseCodexDebugModels(raw)).toEqual([{ id: 'ok' }])
  })
})

describe('parseCodexModelWindows', () => {
  it('取 slug → context_window，忽略缺窗口 / 非正数 / 非数字 / 缺 slug / 非对象', () => {
    const raw = JSON.stringify({
      models: [
        { slug: 'gpt-6-luna', context_window: 272_000 },
        { slug: 'gpt-5.6-luna', context_window: 272_000 },
        { slug: 'no-window' },
        { slug: 'zero', context_window: 0 },
        { slug: 'negative', context_window: -1 },
        { slug: 'stringy', context_window: '999' },
        { context_window: 123 },
        null,
        'x',
      ],
    })
    expect([...parseCodexModelWindows(raw)]).toEqual([
      ['gpt-6-luna', 272_000],
      ['gpt-5.6-luna', 272_000],
    ])
  })

  it('非 JSON / 缺 models / models 非数组一律返回空表', () => {
    expect(parseCodexModelWindows('not json').size).toBe(0)
    expect(parseCodexModelWindows('{}').size).toBe(0)
    expect(parseCodexModelWindows(JSON.stringify({ models: {} })).size).toBe(0)
  })
})

describe('codex listSubscriptionModels', () => {
  const makeClient = (execModels: (codexPath: string) => Promise<string>) =>
    createCodexClient({
      baseDirectory: '/fake/root',
      launch: { codexPath: '/fake/codex', source: 'env' },
      execModels,
    })

  it('把 codexPath 交给注入执行器并解析结果', async () => {
    let received: string | undefined
    const client = makeClient(async (codexPath) => {
      received = codexPath
      return debugModelsJson
    })
    expect(await client.listSubscriptionModels?.()).toEqual([
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
    ])
    expect(received).toBe('/fake/codex')
  })

  it('执行器抛错时返回空数组，不阻断面板', async () => {
    const client = makeClient(async () => {
      throw new Error('codex not logged in')
    })
    expect(await client.listSubscriptionModels?.()).toEqual([])
  })
})
