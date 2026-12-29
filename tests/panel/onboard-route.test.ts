/**
 * 新手引导的 HTTP 路由（`src/panel/server.ts`）。
 *
 * 覆盖：引导资源（挂在面板上的浮层）、状态聚合、进度记账、服务商测试、截图读取。
 * 安装**不在**向导里（由启动脚本承担），因此没有 install 端点。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource } from '../../src/panel/types.js'

let server: PanelServer | undefined
let dir: string | undefined
let assetsDir: string | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
  if (assetsDir) await rm(assetsDir, { recursive: true, force: true })
  assetsDir = undefined
})

function baseSource(): PanelDataSource {
  return {
    listProjects: () => [],
    getChannelStates: () => [],
    onChannelStateChange: () => () => {},
  }
}

async function boot(options: { dataDir?: string; assetsDir?: string } = {}): Promise<PanelServer> {
  server = await startPanelServer({
    source: baseSource(),
    port: 0,
    heartbeatMs: 0,
    minPushIntervalMs: 10,
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    ...(options.assetsDir ? { onboardAssetsDir: options.assetsDir } : {}),
    // 别在单测里真跑 git（`/api/repo-info` 用得上）
    inspectRepo: async () => ({
      path: '',
      exists: true,
      gitAvailable: true,
      isGit: true,
      isRoot: true,
      hasCommit: true,
      branches: [],
      defaultBranch: '',
    }),
  })
  return server
}

describe('/onboard 引导与状态', () => {
  it('引导挂在面板上：/onboard 只做重定向，面板页带 guide 资源', async () => {
    await boot()
    // 旧的独立引导页 → 只把人带回面板；起不起引导由面板自己判断（已经有项目就不弹，F70/F71）
    const redirect = await fetch(`${server!.url}/onboard`)
    expect(redirect.status).toBe(200)
    const redirectHtml = await redirect.text()
    expect(redirectHtml).toContain('url=/')
    expect(redirectHtml).not.toContain('guide=1')

    // 面板页引入引导的样式与脚本，并保留入口按钮
    const panelHtml = await (await fetch(`${server!.url}/`)).text()
    expect(panelHtml).toContain('/guide.css')
    expect(panelHtml).toContain('/guide.js')
    expect(panelHtml).toContain('id="onboard"')

    // 引导本体（浮层）里带每张图的说明与状态接口
    const js = await (await fetch(`${server!.url}/guide.js`)).text()
    expect(js).toContain('这里需要一张截图')
    expect(js).toContain('/api/onboard/state')
    // 中止按钮叫「取消」（不是「收起」）；必填设置没做完时「下一步」被禁用
    expect(js).toContain('>取消<')
    expect(js).not.toContain('>收起<')
    expect(js).toContain('syncNext')
    // 指路提示显示在卡片里
    expect(js).toContain('onb-point')
    // 一步都不给跳过；机器人信息走新端点检测；角色介绍收在问号提示里
    expect(js).not.toContain('跳过这一步')
    expect(js).toContain('/api/onboard/bot-info')
    expect(js).toContain('onb-q')

    const css = await fetch(`${server!.url}/guide.css`)
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toContain('text/css')
  })

  it('空目录：状态从「provider」起步，「认识这套工具」在最后', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    await boot({ dataDir: dir })
    const res = await fetch(`${server!.url}/api/onboard/state`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      steps: Array<{ id: string; done: boolean }>
      next: string
      doneCount: number
      agents: Array<{ name: string; explain: string }>
    }
    expect(body.steps.map((item) => item.id)).toEqual([
      'provider',
      'agents',
      'repo',
      'feishu',
      'permissions',
      'group',
    ])
    expect(body.next).toBe('provider')
    expect(body.doneCount).toBe(0)
    // 四个 agent 保留英文原名 + 中文解释
    expect(body.agents.map((item) => item.name)).toEqual(['router', 'planner', 'worker', 'memory'])
    expect(body.agents.every((item) => item.explain.length > 10)).toBe(true)
  })

  it('ack 落盘后状态推进；非法 lastStep 被丢弃', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    await boot({ dataDir: dir })
    const post = await fetch(`${server!.url}/api/onboard/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ welcome: true, provider: 'subscription', lastStep: 'play-now' }),
    })
    expect(post.status).toBe(200)

    const res = await fetch(`${server!.url}/api/onboard/state`)
    const body = (await res.json()) as {
      next: string
      doneCount: number
      ack: { provider?: string; lastStep?: string; welcome?: boolean }
    }
    expect(body.ack.provider).toBe('subscription')
    expect(body.ack.lastStep).toBeUndefined()
    expect(body.next).toBe('agents')
    expect(body.doneCount).toBeGreaterThanOrEqual(1)
  })

  it('不再提供 /api/onboard/install（安装归启动脚本）', async () => {
    await boot()
    const res = await fetch(`${server!.url}/api/onboard/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ component: 'git' }),
    })
    // 路由已删除：未知 POST 走服务端既有的 405（非 GET/HEAD 且未命中任何路由）
    expect(res.status).toBe(405)
  })

  it('test-provider：没这个名字 / 没有这个服务商都不抛', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    await boot({ dataDir: dir })
    const missing = await fetch(`${server!.url}/api/onboard/test-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(missing.status).toBe(400)

    const unknown = await fetch(`${server!.url}/api/onboard/test-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'nope' }),
    })
    expect(unknown.status).toBe(200)
    const body = (await unknown.json()) as { ok: boolean; message: string }
    expect(body.ok).toBe(false)
  })

  it('check-permissions：数据源不支持返回 501', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    await boot({ dataDir: dir })
    const res = await fetch(`${server!.url}/api/onboard/check-permissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(501)
  })

  it('check-permissions：无凭据 400；有凭据时回预检结果且不透出密钥', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    const result = {
      projectId: 'p1',
      appId: 'cli_x',
      ok: false,
      checkedAt: 0,
      grantedScopes: [],
      missingRequired: [],
      missingOptional: [],
      scopes: [],
      missingEvents: [],
      missingCallbacks: [],
      eventsChecked: true,
      callbacksChecked: true,
    }
    server = await startPanelServer({
      source: { ...baseSource(), checkPermissionsByCredentials: async () => result },
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
      dataDir: dir,
    })

    const noCreds = await fetch(`${server.url}/api/onboard/check-permissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(noCreds.status).toBe(400)

    await mkdir(path.join(dir, 'projects', 'p1'), { recursive: true })
    await writeFile(path.join(dir, 'config.json'), JSON.stringify({ defaultProjectId: 'p1' }), 'utf8')
    await writeFile(
      path.join(dir, 'projects', 'p1', 'project.json'),
      JSON.stringify({ id: 'p1', appId: 'cli_x', appSecret: 'SECRET_PROBE' }),
      'utf8',
    )
    const ok = await fetch(`${server.url}/api/onboard/check-permissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(ok.status).toBe(200)
    const text = await ok.text()
    expect(text).not.toContain('SECRET_PROBE')
    expect(JSON.parse(text)).toMatchObject({ ok: true, result: { appId: 'cli_x' } })
  })

  it('check-permissions：优先查这一遍正在配置的项目，不是默认项目', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    const seen: string[] = []
    const result = {
      projectId: 'p2',
      appId: '',
      ok: true,
      checkedAt: 0,
      grantedScopes: [],
      missingRequired: [],
      missingOptional: [],
      scopes: [],
      missingEvents: [],
      missingCallbacks: [],
      eventsChecked: true,
      callbacksChecked: true,
    }
    server = await startPanelServer({
      source: {
        ...baseSource(),
        checkPermissionsByCredentials: async (appId: string) => {
          seen.push(appId)
          return { ...result, appId }
        },
      },
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
      dataDir: dir,
    })
    await mkdir(path.join(dir, 'projects', 'p1'), { recursive: true })
    await mkdir(path.join(dir, 'projects', 'p2'), { recursive: true })
    await writeFile(path.join(dir, 'config.json'), JSON.stringify({ defaultProjectId: 'p1' }), 'utf8')
    await writeFile(
      path.join(dir, 'projects', 'p1', 'project.json'),
      JSON.stringify({ id: 'p1', appId: 'cli_old', appSecret: 'old' }),
      'utf8',
    )
    await writeFile(
      path.join(dir, 'projects', 'p2', 'project.json'),
      JSON.stringify({ id: 'p2', appId: 'cli_new', appSecret: 'new' }),
      'utf8',
    )
    // 引导刚建完 p2：ack 记下了它，检测就不该再查默认的 p1
    await writeFile(path.join(dir, 'onboard.json'), JSON.stringify({ projectId: 'p2' }), 'utf8')

    const res = await fetch(`${server.url}/api/onboard/check-permissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    expect(seen).toEqual(['cli_new'])

    // 请求体点名哪个 appId 就查哪个（前端刚填完机器人时用）
    await fetch(`${server.url}/api/onboard/check-permissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: 'cli_old' }),
    })
    expect(seen).toEqual(['cli_new', 'cli_old'])
  })

  it('check-permissions：数据源能给假凭据时（预览）无落盘配置也能检测', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    const seen: string[] = []
    server = await startPanelServer({
      source: {
        ...baseSource(),
        readProjectCredentials: async () => ({ appId: 'cli_preview', appSecret: 'preview' }),
        checkPermissionsByCredentials: async (appId: string) => {
          seen.push(appId)
          return {
            projectId: 'p1',
            appId,
            ok: true,
            checkedAt: 0,
            grantedScopes: [],
            missingRequired: [],
            missingOptional: [],
            scopes: [],
            missingEvents: [],
            missingCallbacks: [],
            eventsChecked: true,
            callbacksChecked: true,
          }
        },
      },
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
      dataDir: dir,
    })
    const res = await fetch(`${server.url}/api/onboard/check-permissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    expect(seen).toEqual(['cli_preview'])
  })

  it('新建项目成功后记下 ack.projectId，下一次检测才知道查哪个机器人', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    server = await startPanelServer({
      source: {
        ...baseSource(),
        createProject: async (input) => ({
          id: input.id,
          name: input.name,
          repoPath: input.repoPath,
          baseBranch: input.baseBranch,
          appId: input.appId,
          appSecret: '',
          hasSecret: true,
          harness: 'copilot',
          models: {
            router: { provider: '', model: '', harness: 'copilot', reasoning: '' },
            planner: { provider: '', model: '', harness: 'copilot', reasoning: '' },
            worker: { provider: '', model: '', harness: 'copilot', reasoning: '' },
            memory: { provider: '', model: '', harness: 'copilot', reasoning: '' },
          },
          isDefault: false,
          availableProviders: [],
          availableModels: [],
          modelEntries: [],
          availableModelsByHarness: { copilot: [], zcode: [], codex: [] },
        }),
      },
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
      dataDir: dir,
    })
    const res = await fetch(`${server.url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'newp', name: 'newp', repoPath: 'D:/x', baseBranch: 'main', appId: 'cli_new', appSecret: 's' }),
    })
    expect(res.status).toBe(200)
    const ack = JSON.parse(await readFile(path.join(dir, 'onboard.json'), 'utf8')) as { projectId?: string }
    expect(ack.projectId).toBe('newp')
  })

  it('bot-info：数据源不支持 501；缺参数 400；带凭据回名字并查重', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    await boot({ dataDir: dir })
    const json = { 'content-type': 'application/json' }
    const unsupported = await fetch(`${server!.url}/api/onboard/bot-info`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ appId: 'cli_x', appSecret: 's' }),
    })
    expect(unsupported.status).toBe(501)

    server = await startPanelServer({
      source: {
        ...baseSource(),
        checkBotCredentials: async (appId: string) => ({ appId, name: '我的机器人' }),
      },
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
      dataDir: dir,
    })

    const missing = await fetch(`${server.url}/api/onboard/bot-info`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ appId: 'cli_x' }),
    })
    expect(missing.status).toBe(400)

    const ok = await fetch(`${server.url}/api/onboard/bot-info`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ appId: 'cli_x', appSecret: 's' }),
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ ok: true, name: '我的机器人', duplicate: null })

    // 同一个 appId 已经被别的项目用了 → 回 duplicate，前端据此拦住
    await mkdir(path.join(dir, 'projects', 'p1'), { recursive: true })
    await writeFile(
      path.join(dir, 'projects', 'p1', 'project.json'),
      JSON.stringify({ id: 'p1', appId: 'cli_x' }),
      'utf8',
    )
    const dup = await fetch(`${server.url}/api/onboard/bot-info`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ appId: 'cli_x', appSecret: 's' }),
    })
    expect(await dup.json()).toMatchObject({ ok: true, duplicate: 'p1' })

    // 就是当前这个项目自己：不算重复（连续点击 / 改密码重检都能过）
    const self = await fetch(`${server.url}/api/onboard/bot-info`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ appId: 'cli_x', appSecret: 's', projectId: 'p1' }),
    })
    expect(await self.json()).toMatchObject({ ok: true, duplicate: null })

    // 别的项目（target=p2）撞上 p1 的 appId：仍然要拦
    const other = await fetch(`${server.url}/api/onboard/bot-info`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ appId: 'cli_x', appSecret: 's', projectId: 'p2' }),
    })
    expect(await other.json()).toMatchObject({ ok: true, duplicate: 'p1' })
  })

  it('provider-models：缺参数 400，服务商不存在返回 ok:false 而不是抛错', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    await boot({ dataDir: dir })

    const missing = await fetch(`${server!.url}/api/provider-models`)
    expect(missing.status).toBe(400)

    const wrongMethod = await fetch(`${server!.url}/api/provider-models?provider=nope`, { method: 'POST' })
    expect(wrongMethod.status).toBe(405)

    const unknown = await fetch(`${server!.url}/api/provider-models?provider=nope`)
    expect(unknown.status).toBe(200)
    const body = (await unknown.json()) as { ok: boolean; models: string[]; message: string }
    expect(body.ok).toBe(false)
    expect(body.models).toEqual([])
    expect(body.message).toContain('nope')
  })

  it('harness-models 失败会带上 not-installed 与 unavailable 的区分', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    let thrown = 'spawn copilot ENOENT'
    server = await startPanelServer({
      source: {
        ...baseSource(),
        readHarnessModels: async () => {
          throw new Error(thrown)
        },
      },
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
      dataDir: dir,
    })

    const missing = await fetch(`${server.url}/api/harness-models?harness=copilot`)
    expect(missing.status).toBe(502)
    expect(((await missing.json()) as { kind: string }).kind).toBe('not-installed')

    thrown = 'not logged in'
    const broken = await fetch(`${server.url}/api/harness-models?harness=copilot`)
    expect(broken.status).toBe(502)
    expect(((await broken.json()) as { kind: string }).kind).toBe('unavailable')
  })

  it('引导脚本：加模型改成带搜索的下拉，且不再分 agent 选工具', async () => {
    await boot()
    const js = await (await fetch(`${server!.url}/guide.js`)).text()
    // 加模型：向服务商要清单 + datalist 原生筛选 + 说了可以直接手输
    expect(js).toContain('/api/provider-models?provider=')
    expect(js).toContain('datalist')
    expect(js).toContain('直接手输')
    // 四个角色统一一个工具：先选、读不到订阅模型就给高亮提示 + 刷新标
    expect(js).toContain('目前支持的工具：codex、copilot(vs code)、zcode、antigravity、DSH（自定义服务商）。')
    expect(js).toContain('国内用户推荐使用zcode。')
    expect(js).toContain('onb-refresh')
    expect(js).toContain('得启动并登录才读得到模型')
    // 工具卡上不再重复「四个角色都用它」（一处说明就够，重复三遍反而糊）
    expect(js).not.toContain('四个角色都用它')
    // 不再有 per-agent 的「工具」下拉
    expect(js).not.toContain("['工具', h]")
    expect(js).not.toContain('harnessSelect')

    // 面板：项目弹层里没有 per-role harness，模型登记表的模型 ID 可搜索
    const panelJs = await (await fetch(`${server!.url}/app.js`)).text()
    expect(panelJs).not.toContain('harnessSelects')
    expect(panelJs).toContain('四个角色统一用同一个工具')
    expect(panelJs).toContain('/api/provider-models?provider=')
  })
})

describe('引导状态读取项目配置（不透出密钥）', () => {
  it('项目 appId/密钥/群齐全时相应步骤完成，且响应里没有密钥原文', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-route-'))
    await mkdir(path.join(dir, 'projects', 'p1'), { recursive: true })
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({ web: { port: 4400 }, defaultProjectId: 'p1', providers: { relay: { baseUrl: 'https://x' } }, models: [{ id: 'm1' }] }),
      'utf8',
    )
    await writeFile(
      path.join(dir, 'projects', 'p1', 'project.json'),
      JSON.stringify({ id: 'p1', appId: 'cli_x', appSecret: 'SECRET_VALUE_HERE', larkChatId: 'oc_x' }),
      'utf8',
    )
    await boot({ dataDir: dir })

    const res = await fetch(`${server!.url}/api/onboard/state`)
    const text = await res.text()
    expect(text).not.toContain('SECRET_VALUE_HERE')
    const body = JSON.parse(text) as {
      providers: string[]
      models: string[]
      project: { appId: string; hasSecret: boolean; larkChatId?: string } | null
    }
    expect(body.providers).toEqual(['relay'])
    expect(body.models).toEqual(['m1'])
    expect(body.project?.appId).toBe('cli_x')
    expect(body.project?.hasSecret).toBe(true)
    expect(body.project?.larkChatId).toBe('oc_x')
  })
})

describe('/onboard/asset', () => {
  it('白名单内且文件存在 → 200；未知名 / 缺失 → 404', async () => {
    assetsDir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-assets-'))
    await writeFile(path.join(assetsDir, 'feishu-1-entry.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await boot({ assetsDir })

    const ok = await fetch(`${server!.url}/onboard/asset/feishu-1-entry.png`)
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/png')

    const notInWhitelist = await fetch(`${server!.url}/onboard/asset/..%2f..%2fpackage.json`)
    expect(notInWhitelist.status).toBe(404)

    const plainUnknown = await fetch(`${server!.url}/onboard/asset/evil.txt`)
    expect(plainUnknown.status).toBe(404)

    const missing = await fetch(`${server!.url}/onboard/asset/feishu-5-publish.png`)
    expect(missing.status).toBe(404)
  })
})
