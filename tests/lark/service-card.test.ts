/**
 * 「一键启动本地服务」卡片结构：只有一个启动按钮，载荷带齐启动所需的字段。
 */

import { describe, expect, it } from 'vitest'

import {
  buildServiceCard,
  buildServiceCardPayload,
  serviceUrlOf,
} from '../../src/lark/service-card.js'

type Card = Record<string, any>

function elements(card: Card): Card[] {
  return card['body']['elements'] as Card[]
}

function buttons(card: Card): Card[] {
  const out: Card[] = []
  const walk = (nodes: Card[]): void => {
    for (const node of nodes) {
      if (node['tag'] === 'button') out.push(node)
      if (Array.isArray(node['columns'])) walk(node['columns'] as Card[])
      if (Array.isArray(node['elements'])) walk(node['elements'] as Card[])
    }
  }
  walk(elements(card))
  return out
}

describe('SERVICE-CARD buildServiceCard', () => {
  const input = {
    projectId: 'p1',
    taskId: 't1',
    label: '网页预览',
    command: 'npm',
    args: ['run', 'dev', '--', '--port', '4402'],
    port: 4402,
  }

  it('SERVICE-CARD-01 标题是「任务结果准备就绪 · 服务名」，正文有地址但不展示启动命令', () => {
    const card = buildServiceCard(input)
    expect(card['schema']).toBe('2.0')
    expect(card['header']['title']['content']).toBe('任务结果准备就绪 · 网页预览')
    const text = JSON.stringify(elements(card))
    expect(text).toContain('http://127.0.0.1:4402')
    // 启动命令不再给用户看：懂的人不需要，不懂的人看了也没用
    expect(text).not.toContain('启动命令')
    expect(text).not.toContain('npm run dev')
  })

  it('SERVICE-CARD-01b 工人给了「打开后这样做」就渲染在正文', () => {
    const card = buildServiceCard({ ...input, nextSteps: '先点左边的「开始」，再看结果区有没有出现绿色勾。' })
    const text = JSON.stringify(elements(card))
    expect(text).toContain('打开后这样做')
    expect(text).toContain('先点左边的「开始」')
  })

  it('SERVICE-CARD-01c 固定标注「只能在这台电脑上打开」（服务只监听 127.0.0.1）', () => {
    const card = buildServiceCard(input)
    const text = JSON.stringify(elements(card))
    expect(text).toContain('只能在这台电脑上打开')
    expect(text).toContain('127.0.0.1')
  })

  it('SERVICE-CARD-02 只有一个「启动服务」按钮，primary', () => {
    const card = buildServiceCard(input)
    const bs = buttons(card)
    expect(bs).toHaveLength(1)
    expect(bs[0]!['text']['content']).toBe('启动服务')
    expect(bs[0]!['type']).toBe('primary')
  })

  it('SERVICE-CARD-03 按钮载荷带齐 projectId / taskId / command / args / port', () => {
    const card = buildServiceCard(input)
    const value = buttons(card)[0]!['behaviors'][0]['value']
    expect(value).toEqual({
      action: 'start-service',
      projectId: 'p1',
      taskId: 't1',
      command: 'npm',
      args: ['run', 'dev', '--', '--port', '4402'],
      port: 4402,
      label: '网页预览',
    })
  })

  it('SERVICE-CARD-04 url 缺省用端口拼，给了就用给的', () => {
    expect(serviceUrlOf({ port: 4402 })).toBe('http://127.0.0.1:4402')
    expect(serviceUrlOf({ port: 4402, url: 'http://127.0.0.1:4402/app' })).toBe(
      'http://127.0.0.1:4402/app',
    )
    expect(serviceUrlOf({})).toBeUndefined()
  })

  it('SERVICE-CARD-05 buildServiceCardPayload 可直接复用（nextSteps 不进载荷）', () => {
    const payload = buildServiceCardPayload({
      ...input,
      url: 'http://127.0.0.1:4402/app',
      nextSteps: '先点开始',
    })
    expect(payload['url']).toBe('http://127.0.0.1:4402/app')
    expect(payload['nextSteps']).toBeUndefined()
  })
})
