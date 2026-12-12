/**
 * 引导浮层的**真实渲染**冒烟测试（happy-dom）。
 *
 * 为什么需要它：引导的 UI 全在一段 JS 字符串里（`src/panel/guide.ts` 的 `GUIDE_JS`），
 * 类型检查与字符串断言都看不出「某一步根本画不出选项」这类运行时问题 —— 用户在
 * 真机上就撞到过「第 3 步连工具选项都没有」。这里用真实 DOM 跑一遍关键步骤。
 */

// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'

import { GUIDE_JS } from '../../src/panel/guide.js'
import {
  AGENT_EXPLANATIONS,
  ONBOARD_CALLBACKS,
  ONBOARD_EVENTS,
  ONBOARD_ROLES,
  ONBOARD_SCREENSHOTS,
  ONBOARD_SCOPES,
  ONBOARD_STEPS,
  REASONING_INFO,
  RECOMMENDED_REASONING,
} from '../../src/panel/onboard.js'

function statePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: 0,
    steps: ONBOARD_STEPS.map((step) => ({
      id: step.id,
      title: step.title,
      goal: step.goal,
      optional: step.optional,
      done: false,
    })),
    next: 'agents',
    doneCount: 0,
    ack: {},
    agents: ONBOARD_ROLES.map((role) => ({
      ...AGENT_EXPLANATIONS[role],
      recommendedReasoning: RECOMMENDED_REASONING[role],
    })),
    reasoning: REASONING_INFO,
    harnessDefault: 'copilot',
    screenshots: ONBOARD_SCREENSHOTS,
    permissions: { scopes: ONBOARD_SCOPES, events: ONBOARD_EVENTS, callbacks: ONBOARD_CALLBACKS },
    providers: [],
    models: [],
    modelsByProvider: {},
    projects: [],
    defaultProjectId: '',
    selfPath: '/self',
    project: null,
    permissionStatus: null,
    ...over,
  }
}

interface GuideHandle {
  start(step?: string): Promise<unknown>
  stop(): void
}

/** 让微任务与宏任务都跑完（fetch 假实现 + 渲染都在 promise 链上） */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function bootGuide(step = 'agents', over: Record<string, unknown> = {}): Promise<GuideHandle> {
  const guide = install(over)
  await guide.start(step)
  await flush()
  return guide
}

/** 只加载引导脚本、不主动 start —— 用来验证「打开面板时会不会自动弹」(F70/F71) */
async function bootRaw(over: Record<string, unknown> = {}): Promise<void> {
  install(over)
  await flush()
}

function install(over: Record<string, unknown> = {}): GuideHandle {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url)
      const payload = u.includes('/api/harness-models')
        ? { models: [{ id: 'auto' }, { id: 'deepseek-flash' }] }
        : u.includes('/api/onboard/check-permissions')
          ? // 权限一律答「都齐了」：引导现在必须当场查一次才放行，不吃上一次的记账
            { ok: true, result: { scopes: [] } }
          : statePayload(over)
      return { ok: true, status: 200, json: async () => payload } as unknown as Response
    }),
  )
  document.body.innerHTML = ''
  delete (window as unknown as Record<string, unknown>)['__onboardGuide']
  new Function(GUIDE_JS)()
  return (window as unknown as { __onboardGuide: GuideHandle }).__onboardGuide
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('引导浮层的真实渲染', () => {
  it('「四个角色」这一步一定画得出三个工具选项', async () => {
    await bootGuide()
    expect(document.querySelectorAll('.onb-opt').length).toBe(3)
    const text = document.body.textContent ?? ''
    expect(text).toContain('copilot(vs code)')
    expect(text).toContain('zcode')
    expect(text).toContain('codex')
  })

  it('选中工具后才展开四个角色卡，名字右边带问号、介绍默认收起', async () => {
    await bootGuide()
    const card = document.querySelectorAll('.onb-opt')[1] as HTMLElement | undefined
    expect(card).toBeTruthy()
    card!.click()
    await flush()
    expect(document.querySelectorAll('.onb-agent').length).toBe(4)
    expect(document.querySelectorAll('.onb-q').length).toBe(4)
    // 介绍只走原生 tooltip（悬停提示），不再在卡片里就地展开 —— 展开会把问号顶上去、hover 就丢了
    const q = document.querySelector('.onb-q') as HTMLElement | null
    expect((q?.getAttribute('title') ?? '').length).toBeGreaterThan(10)
    expect(document.querySelector('.onb-agent-expl')).toBeNull()
  })

  it('「创建机器人」这一步有「检测机器人信息」按钮', async () => {
    await bootGuide('feishu')
    const buttons = Array.from(document.querySelectorAll('.onb-btn')).map((node) => node.textContent)
    expect(buttons).toContain('检测机器人信息')
  })

  it('整条引导里没有「跳过这一步」', async () => {
    await bootGuide('repo')
    expect(document.body.textContent ?? '').not.toContain('跳过这一步')
  })

  it('补权限那一步：通过之后也要有蓝色刷新键（F51 的回归）', async () => {
    await bootGuide('permissions', { ack: { permissionsOk: true } })
    expect(document.querySelectorAll('.onb-refresh').length).toBeGreaterThan(0)
  })

  it('已经有项目时：不再自动弹开场引导；没有项目时才弹（F70/F71）', async () => {
    // 有项目 → 不弹（defaultProjectId 可能是空的，仍算「已经有项目」）
    await bootRaw({ projects: ['p1'], defaultProjectId: '', next: 'group' })
    expect((document.querySelector('.onb-layer') as HTMLElement).hidden).toBe(true)
    // 没有项目 → 自动弹（且落在 next 那一步）
    await bootRaw({ projects: [], defaultProjectId: '', next: 'repo' })
    expect((document.querySelector('.onb-layer') as HTMLElement).hidden).toBe(false)
  })

  it('URL 带 ?guide=1：也从第 1 步起来，不落在最后一步（F73）', async () => {
    const happy = (window as unknown as { happyDOM?: { setURL?: (u: string) => void } }).happyDOM
    happy?.setURL?.('http://localhost:3000/?guide=1')
    // next=null = 该做的都做完了；老书签/旧跳转带着 ?guide=1 回来时最容易落到第 6 步
    await bootRaw({ projects: ['p1'], defaultProjectId: 'p1', next: null })
    await flush()
    await flush()
    const layer = document.querySelector('.onb-layer') as HTMLElement
    expect(layer.hidden).toBe(false)
    expect(document.getElementById('onb-title')?.textContent).toBe('配置服务商与模型')
    expect(document.getElementById('onb-count')?.textContent).toBe('第 1 / 6 步')
    happy?.setURL?.('http://localhost:3000/')
  })

  it('点「引导」重新走一遍：从第一步开始（F72）', async () => {
    const guide = await bootGuide('repo', { projects: ['p1'], defaultProjectId: 'p1' })
    await guide.start()
    await flush()
    expect(document.getElementById('onb-title')?.textContent).toBe('配置服务商与模型')
    expect(document.getElementById('onb-count')?.textContent).toBe('第 1 / 6 步')
  })

  it('服务商那一步：列已保存的服务商、选中的带高光、右边有小加号（F40）', async () => {
    await bootGuide('provider', {
      ack: { provider: 'byok' },
      providers: ['服务商甲', '服务商乙'],
      modelsByProvider: { 服务商甲: ['deepseek-flash'] },
      models: ['deepseek-flash'],
    })
    expect(document.querySelectorAll('.onb-prov-row').length).toBe(2)
    expect(document.querySelectorAll('.onb-prov-row.sel').length).toBe(1)
    expect(document.querySelector('.onb-prov-row.sel')?.textContent).toBe('服务商甲')
    expect(document.querySelector('.onb-add-prov')).toBeTruthy()
    // 点第二个 → 它变成选中的那个
    const rows = document.querySelectorAll('.onb-prov-row')
    ;(rows[1] as HTMLElement).click()
    expect(document.querySelector('.onb-prov-row.sel')?.textContent).toBe('服务商乙')
  })
})
