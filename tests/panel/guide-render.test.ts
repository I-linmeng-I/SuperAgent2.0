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
  HARNESS_DOWNLOADS,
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
    harnessDownloads: HARNESS_DOWNLOADS,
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

async function bootGuide(
  step = 'agents',
  over: Record<string, unknown> = {},
  permissionResult?: Record<string, unknown>,
): Promise<GuideHandle> {
  const guide = install(over, permissionResult)
  await guide.start(step)
  await flush()
  return guide
}

/** 只加载引导脚本、不主动 start —— 用来验证「打开面板时会不会自动弹」(F70/F71) */
async function bootRaw(over: Record<string, unknown> = {}): Promise<void> {
  install(over)
  await flush()
}

function install(
  over: Record<string, unknown> = {},
  permissionResult?: Record<string, unknown>,
): GuideHandle {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url)
      const payload = u.includes('/api/harness-models')
        ? u.includes('harness=antigravity')
          ? { models: [{ id: 'gemini-helium-high' }, { id: 'gemini-helium-low' }] }
          : { models: [{ id: 'auto' }, { id: 'deepseek-flash' }] }
        : u.includes('/api/onboard/check-permissions')
          ? // 权限一律答「都齐了」：引导现在必须当场查一次才放行，不吃上一次的记账
            { ok: true, result: permissionResult ?? { scopes: [] } }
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
  it('「四个角色」这一步一定画得出四个工具选项', async () => {
    await bootGuide()
    expect(document.querySelectorAll('.onb-opt').length).toBe(4)
    const text = document.body.textContent ?? ''
    expect(text).toContain('copilot(vs code)')
    expect(text).toContain('zcode')
    expect(text).toContain('codex')
    expect(text).toContain('Antigravity')
  })

  it('选中工具后才展开四个角色卡，名字右边带问号、介绍默认收起', async () => {    await bootGuide()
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

  it('「创建机器人」这一步：App ID / Secret 输入框和检测按钮排在图片教程上方', async () => {
    await bootGuide('feishu')
    const body = document.getElementById('onb-body') as HTMLElement
    const idInput = body.querySelector('input[placeholder="cli_ 开头的 App ID"]') as HTMLElement | null
    const detect = Array.from(body.querySelectorAll('.onb-btn')).find(
      (node) => node.textContent === '检测机器人信息',
    ) as HTMLElement | undefined
    const shots = body.querySelector('.onb-shots') as HTMLElement | null
    expect(idInput).toBeTruthy()
    expect(detect).toBeTruthy()
    expect(shots).toBeTruthy()
    // querySelectorAll 按文档顺序返回：输入框 → 检测按钮 → 截图教程
    const ordered = Array.from(body.querySelectorAll('.onb-field input, .onb-btn, .onb-shots'))
    expect(ordered.indexOf(idInput!)).toBeGreaterThanOrEqual(0)
    expect(ordered.indexOf(detect!)).toBeGreaterThan(ordered.indexOf(idInput!))
    expect(ordered.indexOf(shots!)).toBeGreaterThan(ordered.indexOf(detect!))
  })

  it('同一项目重复点「检测机器人信息」：带 projectId 查重不误报，并把新密码写回已有项目', async () => {
    let created = false
    const botBodies: Array<Record<string, unknown>> = []
    const posts: Array<Record<string, unknown>> = []
    const puts: Array<Record<string, unknown>> = []
    const respond = (payload: unknown): Response =>
      ({ ok: true, status: 200, json: async () => payload }) as unknown as Response
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (u.includes('/api/onboard/state')) {
          return respond(
            statePayload({
              projects: created ? ['demo'] : [],
              guideProjectId: created ? 'demo' : '',
              project: created ? { appId: 'cli_x', hasSecret: true } : null,
              next: 'feishu',
            }),
          )
        }
        if (u.includes('/api/onboard/ack')) return respond({ ok: true })
        if (u.includes('/api/repo-info')) {
          return respond({
            repo: { exists: true, isGit: true, isRoot: true, hasCommit: true, defaultBranch: 'main' },
          })
        }
        if (u.includes('/api/onboard/bot-info')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          botBodies.push(body)
          // 不排除当前项目（projectId=demo）时，就会误报成被自己占用
          const duplicate = created && body.projectId !== 'demo' ? 'demo' : null
          return respond({ ok: true, name: '我的机器人', duplicate })
        }
        if (u.endsWith('/api/projects') && method === 'POST') {
          posts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          created = true
          return respond({ ok: true, project: { id: 'demo' } })
        }
        if (u.endsWith('/api/projects/demo') && method === 'PUT') {
          puts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          created = true
          return respond({ ok: true, project: { id: 'demo' } })
        }
        return respond(statePayload())
      }),
    )
    document.body.innerHTML = ''
    delete (window as unknown as Record<string, unknown>)['__onboardGuide']
    new Function(GUIDE_JS)()
    const guide = (window as unknown as { __onboardGuide: GuideHandle }).__onboardGuide

    await guide.start('repo')
    await flush()
    const pathInput = document.querySelector('#onb-body input') as HTMLInputElement
    pathInput.value = 'D:/repos/demo'
    pathInput.dispatchEvent(new Event('change'))
    await flush()
    await flush()
    const next = Array.from(document.querySelectorAll('#onb-foot button')).find(
      (node) => (node.textContent ?? '').includes('下一步'),
    ) as HTMLButtonElement
    expect(next.disabled).toBe(false)
    next.click()
    await flush()

    const fillAndDetect = async (secret: string) => {
      const inputs = Array.from(document.querySelectorAll('#onb-body input')) as HTMLInputElement[]
      const id = inputs.find((node) => node.placeholder.startsWith('cli_'))!
      const sec = inputs.find((node) => node.placeholder === 'App Secret')!
      id.value = 'cli_x'
      sec.value = secret
      const detect = Array.from(document.querySelectorAll('#onb-body button')).find(
        (node) => node.textContent === '检测机器人信息',
      ) as HTMLButtonElement
      detect.click()
      for (let i = 0; i < 6; i++) await flush()
    }

    await fillAndDetect('secret-1')
    expect(posts).toHaveLength(1)
    expect(botBodies[0]?.projectId).toBe('demo')
    const nextAfterCreate = Array.from(document.querySelectorAll('#onb-foot button')).find(
      (node) => (node.textContent ?? '').includes('下一步'),
    ) as HTMLButtonElement
    expect(nextAfterCreate.disabled).toBe(false)

    // 再点一次（改密码）：不能报「已经用在项目上了」，而是 PUT 更新已有项目
    await fillAndDetect('secret-2')
    expect(botBodies[1]?.projectId).toBe('demo')
    expect(document.body.textContent).not.toContain('已经用在项目')
    expect(posts).toHaveLength(1)
    expect(puts).toEqual([{ appId: 'cli_x', appSecret: 'secret-2' }])
  })

  it('整条引导里没有「跳过这一步」', async () => {
    await bootGuide('repo')
    expect(document.body.textContent ?? '').not.toContain('跳过这一步')
  })

  it('补权限那一步：通过之后也要有蓝色刷新键（F51 的回归）', async () => {
    await bootGuide('permissions', { ack: { permissionsOk: true } })
    expect(document.querySelectorAll('.onb-refresh').length).toBeGreaterThan(0)
  })

  it('补权限那一步：顶部给出发飞书开发者后台的入口，新窗口打开', async () => {
    await bootGuide('permissions')
    const point = document.querySelector('.onb-point') as HTMLElement | null
    expect(point?.textContent).toContain('先打开飞书开发者后台')
    const link = point?.querySelector('a') as HTMLAnchorElement | null
    expect(link?.getAttribute('href')).toBe('https://open.feishu.cn/app')
    expect(link?.getAttribute('target')).toBe('_blank')
  })

  it('权限查询失败时不能谎报「都齐了」，只显示原因并可重试', async () => {
    await bootGuide('permissions', {}, {
      scopes: [],
      error: 'Feishu application.get failed: code=99991672',
    })
    const text = document.body.textContent ?? ''
    expect(text).toContain('没查成')
    expect(text).not.toContain('✓ 权限都齐了。')
    expect(text).toContain('重新检测')
  })

  it('「创建机器人」这一步把「企业级飞书账号」标红', async () => {
    await bootGuide('feishu')
    const goal = document.getElementById('onb-goal') as HTMLElement
    const red = goal.querySelector('.onb-red-strong') as HTMLElement | null
    expect(red?.textContent).toBe('企业级飞书账号')
  })

  it('权限/事件有缺失时，提示「开通后点右侧重新检测」与发布版本', async () => {
    await bootGuide('permissions', {}, {
      ok: false,
      scopes: [],
      eventsChecked: true,
      callbacksChecked: true,
      missingEvents: [{ event: 'im.message.recalled_v1', description: '消息撤回（用户撤回首条消息 = 回滚本任务）', required: true }],
      missingCallbacks: [],
    })
    const text = document.body.textContent ?? ''
    expect(text).toContain('开通 / 订阅后点右侧的 ↻ 重新检测')
    expect(text).toContain('版本管理与发布')
  })

  it('事件 / 回调能检测时只列缺的，不再把整份清单甩给用户', async () => {
    await bootGuide('permissions', {}, {
      ok: false,
      scopes: [],
      eventsChecked: true,
      callbacksChecked: true,
      missingEvents: [{ event: 'im.message.recalled_v1', description: '消息撤回（用户撤回首条消息 = 回滚本任务）', required: true }],
      missingCallbacks: [{ event: 'card.action.trigger', description: '卡片回传交互（批准/打回、重试等按钮点击）', required: true }],
    })
    const text = document.body.textContent ?? ''
    expect(text).toContain('消息撤回')
    expect(text).toContain('卡片回传交互')
    // 不在缺失列表里的条目不该再出现在「人工确认」清单里
    expect(text).not.toContain('接收消息（机器人对话的基础）')
    expect(text).not.toContain('机器人进群（首次绑定项目群依赖它）')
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

  it('URL 带 ?guide=permissions：直接落到补权限那一步（预览/排障用）', async () => {
    const happy = (window as unknown as { happyDOM?: { setURL?: (u: string) => void } }).happyDOM
    happy?.setURL?.('http://localhost:3000/?guide=permissions')
    await bootRaw({ projects: ['p1'], defaultProjectId: 'p1', next: null })
    await flush()
    await flush()
    expect(document.getElementById('onb-title')?.textContent).toBe('给机器人开权限、订事件')
    expect(document.getElementById('onb-count')?.textContent).toBe('第 5 / 6 步')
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

  it('工具这一步：标题先问「请先选择一个AI工具」，选定后才换回配模型的标题', async () => {
    await bootGuide()
    const title = () => document.getElementById('onb-title')?.textContent
    expect(title()).toBe('请先选择一个AI工具')
    ;(document.querySelectorAll('.onb-opt')[0] as HTMLElement).click()
    await flush()
    expect(title()).toBe('给本软件的角色配置模型')
  })

  it('工具选项仍是一行两个：下载按钮在选项左边，不占掉整个卡片宽度', async () => {
    await bootGuide()
    await flush()
    const opts = document.getElementById('onb-harness-opts') as HTMLElement
    // 两列网格靠 CSS 决定，这里只确认没有被改成单列、行也不是整行铺满
    expect(opts.className).not.toContain('onb-harness-list')
    expect(document.querySelectorAll('.onb-opt-row').length).toBe(4)
    for (const row of Array.from(document.querySelectorAll('.onb-opt-row'))) {
      expect(row.firstElementChild?.classList.contains('onb-dl')).toBe(true)
    }
    const links = Array.from(document.querySelectorAll('.onb-opt-row .onb-dl')) as HTMLAnchorElement[]
    expect(links.length).toBe(4)
    // 四个地址各指各的工具，且都在新窗口打开
    expect(new Set(links.map((link) => link.getAttribute('href'))).size).toBe(4)
    for (const link of links) expect(link.getAttribute('target')).toBe('_blank')
    expect(links[1]!.getAttribute('href')).toBe('https://zcode.z.ai/cn')
    expect(links[3]!.getAttribute('href')).toBe('https://antigravity.google/download')
  })

  it('Antigravity 不走 BYOK：即使服务商步骤选了 byok，模型列表与 provider 也按软件订阅来', async () => {
    await bootGuide('agents', {
      ack: { provider: 'byok' },
      providers: ['MyProvider'],
      modelsByProvider: { MyProvider: ['byok-model'] },
    })
    // 四个工具卡：copilot / zcode / codex / antigravity
    const cards = document.querySelectorAll('.onb-opt')
    ;(cards[3] as HTMLElement).click()
    await flush()
    await flush()
    const modelSelects = Array.from(document.querySelectorAll('.onb-agent select')) as HTMLSelectElement[]
    // 每个角色卡两个 select（模型 + 思考强度），取模型 select
    const modelOptions = Array.from(modelSelects[0]!.options).map((o) => o.value)
    expect(modelOptions).toEqual(['gemini-helium-high', 'gemini-helium-low'])
    expect(modelOptions).not.toContain('byok-model')
    expect(modelOptions).not.toContain('auto')
  })

  it('工具这一步的说明：蓝字推荐句写在按钮上方那行，不在工具卡里', async () => {
    await bootGuide()
    const note = document.querySelector('.onb-body .onb-note') as HTMLElement | null
    expect(note?.textContent).toContain('目前支持的工具：codex、copilot(vs code)、zcode、antigravity、DSH（自定义服务商）。')
    const blue = note?.querySelector('.onb-note-blue') as HTMLElement | null
    expect(blue?.textContent).toBe('国内用户推荐使用zcode。')
    // 卡片里不再重复这句（换推荐时只改上面一行）
    expect(document.querySelector('.onb-opt-row .onb-rec')).toBeNull()
  })
})
