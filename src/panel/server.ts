/**
 * Web 面板服务。
 *
 * 两端职责：
 * - **观察面**（`/`）：静态页 + `GET /api/state` 首屏快照 + `GET /api/events` SSE 推送，只读；
 *   写入口只有运维动作：手动重连、项目配置的新建/编辑/删除、系统目录挑选、仓库初始化、
 *   一键重启进程。
 * - **设置页**（`/settings`）：`GET/PUT /api/settings`，只读写配置文件，不下达任何业务动作。
 *
 * 默认只绑 `127.0.0.1`，不做鉴权；要暴露到局域网请自行加反代与鉴权。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { PANEL_CSS, PANEL_HTML, PANEL_JS } from './assets.js'
import { GUIDE_CSS, GUIDE_JS } from './guide.js'
import {
  AGENT_EXPLANATIONS,
  FEISHU_OPEN_PLATFORM_URL,
  HARNESS_DOWNLOADS,
  ONBOARD_CALLBACKS,
  ONBOARD_EVENTS,
  ONBOARD_ROLES,
  ONBOARD_SCREENSHOTS,
  ONBOARD_SCOPES,
  REASONING_INFO,
  RECOMMENDED_REASONING,
  deriveOnboardState,
  normalizeStepId,
  readOnboardAck,
  writeOnboardAck,
  type OnboardAck,
  type OnboardSignals,
} from './onboard.js'
import { COMMANDS_HELP_MARKER, renderCommandsHelp } from './help.js'
import {
  detectDirPicker,
  isLoopbackAddress,
  pickDirectory,
  type DirPickResult,
  type DirPickerStatus,
} from './pick-dir.js'
import { ProjectEditError, findProjectUsingAppId, readProjectCredentials, type ProjectCreateInput, type ProjectEditPatch } from './projects.js'
import { readSettings, saveSettings, type SaveSettingsResult, type SettingsPatch } from './settings.js'
import { buildSnapshot } from './snapshot.js'
import {
  createGitRunner,
  initRepo,
  inspectRepo,
  type RepoInitResult,
  type RepoInspection,
} from '../git/index.js'
import type { PanelDataSource } from './types.js'

export interface PanelServerOptions {
  source: PanelDataSource
  /** 监听端口，`0` 表示随机可用端口（测试用）。缺省 4321 */
  port?: number
  /** 监听地址，缺省 `127.0.0.1` */
  host?: string
  /** 配置目录（设置页读写目标）。缺省 `data` */
  dataDir?: string
  /** SSE 心跳注释间隔（毫秒），`<= 0` 关闭。缺省 25000 */
  heartbeatMs?: number
  /** 状态变更到推送的最小间隔（毫秒），抑制事件风暴。缺省 120 */
  minPushIntervalMs?: number
  /** 目录选择能力探测。缺省走系统实现（`pick-dir.ts` 的 `detectDirPicker`） */
  detectDirPicker?: () => DirPickerStatus
  /** 拉起系统目录选择窗口。缺省走系统实现（`pick-dir.ts` 的 `pickDirectory`） */
  pickDirectory?: (options?: { initialDir?: string }) => Promise<DirPickResult>
  /** 只读探测仓库（分支清单 / 默认分支）。缺省走真 git */
  inspectRepo?: (target: string) => Promise<RepoInspection>
  /** 初始化仓库（git init + 初始提交）。缺省走真 git */
  initRepo?: (input: { path: string; baseBranch?: string }) => Promise<RepoInitResult>
  /**
   * 新手引导的截图目录（`docs/assets/onboarding/`）。缺省按仓库根推导；
   * 用户把截图丢进该目录后，`/onboard/asset/<file>` 即可直接呈现。
   */
  onboardAssetsDir?: string
  /**
   * 设置页保存后的热生效钩子（可选）。
   *
   * 服务商与模型是进程内现读的，保存后重新装载即可生效；其它运行参数启动时已进内存，
   * 仍需重启。所以钩子只负责「要不要重读」，由调用方按 `written` 自行判断。
   */
  onSettingsSaved?: (saved: SaveSettingsResult) => Promise<void> | void
}

export interface PanelServer {
  readonly port: number
  readonly url: string
  /** 当前 SSE 连接数（诊断用） */
  readonly clientCount: number
  close(): Promise<void>
}

/** 角色说明随项目视图一起下发：面板角色表的问号与引导页共用同一份文案 */
const AGENT_EXPLAIN_LIST = ONBOARD_ROLES.map((role) => AGENT_EXPLANATIONS[role])

/**
 * 静态资源内容指纹。
 *
 * 同样是「进程重启后旧标签页还在跑旧 JS」，`no-store` 只能防浏览器缓存，
 * 防不住已经加载的文档。把指纹拼进 URL，页面就能自检「我是不是旧版」（`assets.ts`
 * 的 `watchAssetVersion`）。
 */
const ASSET_VERSION = createHash('sha1')
  .update(PANEL_JS)
  .update(PANEL_CSS)
  .update(GUIDE_JS)
  .update(GUIDE_CSS)
  .digest('hex')
  .slice(0, 10)

const VERSIONED_HTML = PANEL_HTML.replace('/app.css"', `/app.css?v=${ASSET_VERSION}"`).replace(
  '/app.js"',
  `/app.js?v=${ASSET_VERSION}"`,
)
  .replace('/guide.css"', `/guide.css?v=${ASSET_VERSION}"`)
  .replace('/guide.js"', `/guide.js?v=${ASSET_VERSION}"`)

/**
 * 旧的独立引导页 `/onboard`：现在是**面板上的浮层引导**（`guide.ts`），
 * 这个地址只负责把人带回面板，避免旧链接 / 收藏失效。
 *
 * 这里**不再**带 `?guide=1`：首启时面板自己就会弹引导（没有项目才弹），
 * 而已经建好项目的机器再被这个地址强制弹一次开场卡，等于在人家干活时盖一层（F70/F71）。
 */
const ONBOARD_REDIRECT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>SuperAgent 面板</title>
<meta http-equiv="refresh" content="0;url=/" />
</head>
<body style="font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;padding:40px;line-height:1.6">
正在打开面板… 若没有自动跳转，点这里：<a style="color:#58a6ff" href="/">打开面板</a>
</body>
</html>
`

/** 指令页：占位处换成注册表现算的表格（不手抄第二份清单） */
const VERSIONED_HELP_HTML = VERSIONED_HTML.replace(COMMANDS_HELP_MARKER, renderCommandsHelp())

const STATIC: Record<string, { type: string; body: string }> = {
  '/': { type: 'text/html; charset=utf-8', body: VERSIONED_HTML },
  '/index.html': { type: 'text/html; charset=utf-8', body: VERSIONED_HTML },
  '/onboard': { type: 'text/html; charset=utf-8', body: ONBOARD_REDIRECT_HTML },
  '/settings': { type: 'text/html; charset=utf-8', body: VERSIONED_HTML },
  '/help': { type: 'text/html; charset=utf-8', body: VERSIONED_HELP_HTML },
  '/app.css': { type: 'text/css; charset=utf-8', body: PANEL_CSS },
  '/app.js': { type: 'text/javascript; charset=utf-8', body: PANEL_JS },
  '/guide.css': { type: 'text/css; charset=utf-8', body: GUIDE_CSS },
  '/guide.js': { type: 'text/javascript; charset=utf-8', body: GUIDE_JS },
}

/** 读请求体并解析 JSON；空体视为 `{}` */
function readJsonBody(req: IncomingMessage, limitBytes = 1_000_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(new Error('payload_too_large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        reject(new Error('invalid_json'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function writeSse(res: ServerResponse, payload: unknown): void {
  res.write(`event: snapshot\ndata: ${JSON.stringify(payload)}\n\n`)
}

/**
 * 项目编辑错误 → HTTP 语义（404 / 403 / 409 / 400）
 *
 * `repo_invalid` 走 400，并额外带上 `fix[]`（可复制执行的修复命令），
 * 前端把命令原样列出来，用户不用自己猜 `git init` 该在哪跑。
 */
function sendProjectError(res: ServerResponse, error: unknown): void {
  if (error instanceof ProjectEditError) {
    const status =
      error.code === 'not_found'
        ? 404
        : error.code === 'forbidden'
          ? 403
          : error.code === 'conflict'
            ? 409
            : 400
    sendJson(res, status, {
      ok: false,
      error: error.code,
      message: error.message,
      ...(error.fix ? { fix: error.fix } : {}),
    })
    return
  }
  sendJson(res, 500, {
    ok: false,
    error: 'project_edit_failed',
    message: error instanceof Error ? error.message : String(error),
  })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读 JSON 文件；不存在 / 坏掉都返回 `undefined`（引导状态不该因半个坏文件打不开） */
async function readJsonIfExists(filePath: string): Promise<unknown> {
  try {
    return JSON.parse((await fs.readFile(filePath, 'utf8')).replace(/^\uFEFF/, '')) as unknown
  } catch {
    return undefined
  }
}

/** 从磁盘配置里收集引导判定所需的「事实」（只读，不写任何东西） */
async function collectOnboardFacts(dataDir: string, ack: OnboardAck): Promise<{
  signals: OnboardSignals
  providerNames: string[]
  modelIds: string[]
  modelIdsByProvider: Record<string, string[]>
  projectIds: string[]
  /** 这一遍引导正在配置的项目（`ack.projectId` 有效时优先，否则退回默认项目） */
  guideProjectId: string
}> {
  const config = await readJsonIfExists(path.join(dataDir, 'config.json'))
  const root = isPlainRecord(config) ? config : {}
  const providersObj = isPlainRecord(root.providers) ? root.providers : {}
  const providerNames = Object.keys(providersObj)
  const modelIds: string[] = []
  const modelIdsByProvider: Record<string, string[]> = {}
  if (Array.isArray(root.models)) {
    for (const item of root.models) {
      if (!isPlainRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue
      const id = item.id.trim()
      modelIds.push(id)
      const owner = typeof item.provider === 'string' ? item.provider.trim() : ''
      if (owner) (modelIdsByProvider[owner] ??= []).push(id)
    }
  }
  const defaultProjectId = typeof root.defaultProjectId === 'string' ? root.defaultProjectId.trim() : ''

  let projectIds: string[] = []
  try {
    const entries = await fs.readdir(path.join(dataDir, 'projects'), { withFileTypes: true })
    projectIds = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    projectIds = []
  }

  let project: OnboardSignals['project']
  // 多项目时「当前项目」优先看 ack：引导刚建的那个通常不是默认项目。
  // ack 指向已删除的项目时静默退回默认项目，别把引导卡死。
  const guideProjectId =
    ack.projectId && projectIds.includes(ack.projectId) ? ack.projectId : defaultProjectId
  if (guideProjectId) {
    const pj = await readJsonIfExists(path.join(dataDir, 'projects', guideProjectId, 'project.json'))
    if (isPlainRecord(pj)) {
      const larkChatId = typeof pj.larkChatId === 'string' && pj.larkChatId.trim() ? pj.larkChatId.trim() : undefined
      project = {
        appId: typeof pj.appId === 'string' ? pj.appId : '',
        hasSecret: typeof pj.appSecret === 'string' && pj.appSecret.trim() !== '',
        larkChatId,
      }
    }
  }

  return {
    signals: { ack, providers: providerNames.length, models: modelIds.length, projects: projectIds.length, defaultProjectId, project },
    providerNames,
    modelIds,
    modelIdsByProvider,
    projectIds,
    guideProjectId,
  }
}

/**
 * 读默认项目的飞书凭据（`appId` / `appSecret`）。
 *
 * 只给引导权限预检兜底：凭据不出服务端，只把预检结果交给前端。
 */
async function readDefaultProjectCredentials(
  dataDir: string,
): Promise<{ appId: string; appSecret: string } | undefined> {
  const config = await readJsonIfExists(path.join(dataDir, 'config.json'))
  const root = isPlainRecord(config) ? config : {}
  const projectId = typeof root.defaultProjectId === 'string' ? root.defaultProjectId.trim() : ''
  if (!projectId) return undefined
  return readProjectCredentials(dataDir, projectId)
}

/** 取某个 BYOK 服务商的接口地址与密钥 */
async function readProviderEndpoint(
  dataDir: string,
  name: string,
): Promise<{ baseUrl: string; apiKey: string } | { error: string }> {
  const config = await readJsonIfExists(path.join(dataDir, 'config.json'))
  const root = isPlainRecord(config) ? config : {}
  const providersObj = isPlainRecord(root.providers) ? root.providers : {}
  const entry = isPlainRecord(providersObj[name]) ? (providersObj[name] as Record<string, unknown>) : undefined
  if (!entry) return { error: `没找到名为 "${name}" 的服务商` }
  const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.replace(/\/+$/, '') : ''
  const apiKey = typeof entry.apiKey === 'string' ? entry.apiKey : ''
  if (!baseUrl) return { error: '这个服务商没有填接口地址' }
  return { baseUrl, apiKey }
}

/** `/models` 的候选地址（baseUrl 常自带 /v1，别重复拼） */
function providerModelCandidates(baseUrl: string): string[] {
  const list = [`${baseUrl}/models`]
  if (!/\/v1$/.test(baseUrl)) list.push(`${baseUrl}/v1/models`)
  return list
}

/**
 * 向 BYOK 服务商要一次模型清单（顺带验证它连不连得上）。
 *
 * 给「加模型」的带搜索下拉栏用：用户输入几个字母就能筛，不用凭记忆敲全名。
 */
async function fetchProviderModels(
  dataDir: string,
  name: string,
): Promise<{ ok: boolean; models: string[]; message: string }> {
  const endpoint = await readProviderEndpoint(dataDir, name)
  if ('error' in endpoint) return { ok: false, models: [], message: endpoint.error }

  let lastError = ''
  for (const target of providerModelCandidates(endpoint.baseUrl)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await fetch(target, {
        headers: endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {},
        signal: controller.signal,
      })
      clearTimeout(timer)
      if (response.ok) {
        const body = (await response.json().catch(() => undefined)) as unknown
        const rows = Array.isArray((body as { data?: unknown })?.data)
          ? ((body as { data: unknown[] }).data)
          : Array.isArray((body as { models?: unknown })?.models)
            ? ((body as { models: unknown[] }).models)
            : []
        const models = rows
          .map((row) => {
            if (typeof row === 'string') return row
            if (isPlainRecord(row)) {
              if (typeof row.id === 'string') return row.id
              if (typeof row.name === 'string') return row.name
            }
            return ''
          })
          .filter((id): id is string => id !== '')
        return {
          ok: true,
          models,
          message: models.length > 0 ? `连通 ${target}` : `${target} 没返回模型清单`,
        }
      }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, models: [], message: `接口拒绝了这个 API Key（HTTP ${response.status}）` }
      }
      lastError = `HTTP ${response.status} @ ${target}`
    } catch (error) {
      clearTimeout(timer)
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return { ok: false, models: [], message: `没能连上：${lastError || '无响应'}` }
}

/** 尽力而为地测一下 BYOK 服务商是否连通（拿它自己的 `/models` 探一次） */
async function testProviderConnection(
  dataDir: string,
  name: string,
): Promise<{ ok: boolean; message: string }> {
  const endpoint = await readProviderEndpoint(dataDir, name)
  if ('error' in endpoint) return { ok: false, message: endpoint.error }

  let lastError = ''
  for (const target of providerModelCandidates(endpoint.baseUrl)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await fetch(target, {
        headers: endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {},
        signal: controller.signal,
      })
      clearTimeout(timer)
      if (response.ok) return { ok: true, message: `连通 ${target}` }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, message: `接口拒绝了这个 API Key（HTTP ${response.status}）` }
      }
      lastError = `HTTP ${response.status} @ ${target}`
    } catch (error) {
      clearTimeout(timer)
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return { ok: false, message: `没能连上：${lastError || '无响应'}` }
}

export async function startPanelServer(options: PanelServerOptions): Promise<PanelServer> {
  const { source } = options
  const host = options.host ?? '127.0.0.1'
  const dataDir = options.dataDir ?? 'data'
  /** 引导截图目录：缺省 `docs/assets/onboarding/`（用户把截图丢进去即可被向导读到） */
  const onboardAssetsDir =
    options.onboardAssetsDir ?? path.join(path.dirname(path.resolve(dataDir)), 'docs', 'assets', 'onboarding')
  const heartbeatMs = options.heartbeatMs ?? 25_000
  const minPushIntervalMs = options.minPushIntervalMs ?? 120

  const detectPicker = options.detectDirPicker ?? ((): DirPickerStatus => detectDirPicker())
  const pickDir =
    options.pickDirectory ??
    ((pickOptions: { initialDir?: string } = {}): Promise<DirPickResult> =>
      pickDirectory(pickOptions))
  /** 同时只允许一个原生窗口：两个窗口叠在一起时用户分不清哪个对应哪次请求 */
  let picking = false
  const inspectRepoImpl =
    options.inspectRepo ??
    ((target: string): Promise<RepoInspection> =>
      inspectRepo(createGitRunner(), { path: target, probeCwd: dataDir }))
  const initRepoImpl =
    options.initRepo ??
    ((input: { path: string; baseBranch?: string }): Promise<RepoInitResult> =>
      initRepo(createGitRunner(), { ...input, probeCwd: dataDir }))
  /** 比对路径用：Windows 大小写不敏感，尾斜杠不算区别 */
  const pathKey = (p: string): string => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
  /** 同时只允许一次初始化动作（git init + 初始提交不该并发） */
  let repoInitializing = false

  const clients = new Set<ServerResponse>()
  let heartbeat: NodeJS.Timeout | undefined
  let pushTimer: NodeJS.Timeout | undefined
  let pushPending = false
  let closed = false
  /** 已受理重启请求：第二次点击直接 409，不菜两次关停 */
  let restartRequested = false

  const broadcast = (): void => {
    pushPending = false
    if (clients.size === 0) return
    const frame = JSON.stringify(buildSnapshot(source))
    for (const res of clients) {
      try {
        res.write(`event: snapshot\ndata: ${frame}\n\n`)
      } catch {
        clients.delete(res)
      }
    }
  }

  /** 抑制事件风暴：窗口期内多次变更合并为一次推送 */
  const scheduleBroadcast = (): void => {
    if (pushPending || closed) return
    pushPending = true
    pushTimer = setTimeout(() => {
      pushTimer = undefined
      if (!closed) broadcast()
    }, minPushIntervalMs)
    pushTimer.unref?.()
  }

  const unsubscribe = source.onChannelStateChange(() => scheduleBroadcast())

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET'
    const requestUrl = new URL(req.url ?? '/', 'http://localhost')
    const url = requestUrl.pathname

    // active 任务查询与直接结算：与聊天、卡片共用 flows.settleTask，不另造 Git 流程。
    if (url === '/api/tasks') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const projectId = requestUrl.searchParams.get('projectId')?.trim() ?? ''
      if (!projectId || !source.listProjects().some((project) => project.id === projectId)) {
        sendJson(res, 400, { ok: false, error: 'bad_project_id', message: 'projectId 无效' })
        return
      }
      if (typeof source.listActiveTasks !== 'function') {
        sendJson(res, 501, { ok: false, error: 'task_list_not_supported', tasks: [] })
        return
      }
      try {
        sendJson(res, 200, { ok: true, tasks: await source.listActiveTasks(projectId) })
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          error: 'task_list_failed',
          message: error instanceof Error ? error.message : String(error),
          tasks: [],
        })
      }
      return
    }

    const taskSettleMatch = /^\/api\/tasks\/([^/]*)\/settle$/.exec(url)
    if (taskSettleMatch) {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      let taskId: string
      try {
        taskId = decodeURIComponent(taskSettleMatch[1] ?? '')
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad_task_id', message: 'taskId 无法解码' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_body',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
        return
      }
      const projectId = typeof (body as { projectId?: unknown }).projectId === 'string'
        ? (body as { projectId: string }).projectId.trim()
        : ''
      const action = (body as { action?: unknown }).action
      if (!taskId || !projectId || !source.listProjects().some((project) => project.id === projectId)) {
        sendJson(res, 400, { ok: false, error: 'bad_task_coordinates', message: 'projectId 或 taskId 无效' })
        return
      }
      if (action === 'restart') {
        if (typeof source.restartTask !== 'function') {
          sendJson(res, 501, { ok: false, error: 'task_restart_not_supported' })
          return
        }
        try {
          const result = await source.restartTask({ projectId, taskId })
          sendJson(res, 200, { ok: true, result })
        } catch (error: unknown) {
          sendJson(res, 500, {
            ok: false,
            error: 'task_restart_failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }
      if (action !== 'approve' && action !== 'delete' && action !== 'reject') {
        sendJson(res, 400, { ok: false, error: 'bad_action', message: 'action 只能是 approve、delete（旧 reject）或 restart' })
        return
      }
      if (typeof source.settleTask !== 'function') {
        sendJson(res, 501, { ok: false, error: 'task_settle_not_supported' })
        return
      }
      try {
        const result = await source.settleTask({
          projectId,
          taskId,
          mode: action,
          sourceId: `panel:${projectId}/${taskId}:${action}`,
        })
        sendJson(res, result.status === 'failed' ? 409 : 200, {
          ok: result.status !== 'failed',
          result,
        })
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          error: 'task_settle_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    // 设置页读写（只碰配置文件，不下达业务动作）
    if (url === '/api/settings') {
      if (method === 'GET' || method === 'HEAD') {
        try {
          const view = await readSettings(dataDir)
          sendJson(res, 200, view)
        } catch (error: unknown) {
          sendJson(res, 500, {
            error: 'read_failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }
      if (method === 'PUT' || method === 'POST') {
        try {
          const body = await readJsonBody(req)
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
            return
          }
          const result = await saveSettings(dataDir, body as SettingsPatch)
          // 服务商/模型已落盘，先在进程内热生效再把回执给前端（钩子内部自己兜错）
          await options.onSettingsSaved?.(result)
          sendJson(res, 200, result)
        } catch (error: unknown) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_settings',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }
      sendJson(res, 405, { error: 'method_not_allowed' })
      return
    }

    // ------------------------------------------------------------------
    // 新手引导（docs/onboarding.md）：状态聚合、进度记账、模拟安装、服务商测试
    // ------------------------------------------------------------------
    if (url === '/api/onboard/state') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      try {
        const ack = await readOnboardAck(dataDir)
        const facts = await collectOnboardFacts(dataDir, ack)
        const channel = source
          .getChannelStates()
          .find((state) => state.projectId === facts.guideProjectId)
        // 权限那一步「做完没有」：用户点过检测通过（ack）或通道侧实时检查已通过，两者取或
        const permissionsOk = ack.permissionsOk === true || channel?.permissions?.ok === true
        const derived = deriveOnboardState({ ...facts.signals, permissionsOk })
        sendJson(res, 200, {
          generatedAt: Date.now(),
          steps: derived.steps,
          next: derived.next,
          doneCount: derived.doneCount,
          ack,
          agents: ONBOARD_ROLES.map((role) => ({
            ...AGENT_EXPLANATIONS[role],
            recommendedReasoning: RECOMMENDED_REASONING[role],
          })),
          reasoning: REASONING_INFO,
          harnessDefault: 'copilot',
          harnessDownloads: HARNESS_DOWNLOADS,
          screenshots: ONBOARD_SCREENSHOTS,
          feishuUrl: FEISHU_OPEN_PLATFORM_URL,
          permissions: {
            scopes: ONBOARD_SCOPES,
            events: ONBOARD_EVENTS,
            callbacks: ONBOARD_CALLBACKS,
          },
          providers: facts.providerNames,
          models: facts.modelIds,
          modelsByProvider: facts.modelIdsByProvider,
          projects: facts.projectIds,
          defaultProjectId: facts.signals.defaultProjectId,
          guideProjectId: facts.guideProjectId,
          selfPath: path.resolve('.'),
          project: facts.signals.project ?? null,
          permissionStatus: channel?.permissions ?? null,
        })
      } catch (error: unknown) {
        sendJson(res, 500, {
          error: 'onboard_state_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    if (url === '/api/onboard/ack') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: error instanceof Error ? error.message : String(error) })
        return
      }
      if (!isPlainRecord(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
        return
      }
      const patch: Record<string, unknown> = { ...body }
      const step = normalizeStepId(patch.lastStep)
      if (step) patch.lastStep = step
      else delete patch.lastStep
      try {
        const ack = await writeOnboardAck(dataDir, patch as Partial<OnboardAck>)
        sendJson(res, 200, { ok: true, ack })
      } catch (error: unknown) {
        sendJson(res, 500, { ok: false, error: 'onboard_ack_failed', message: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    // 向 BYOK 服务商要模型清单：给「加模型」的带搜索下拉栏用（顺带验证连通性）
    if (url === '/api/provider-models') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const provider = (requestUrl.searchParams.get('provider') ?? '').trim()
      if (!provider) {
        sendJson(res, 400, { ok: false, models: [], message: '缺少 provider' })
        return
      }
      try {
        sendJson(res, 200, await fetchProviderModels(dataDir, provider))
      } catch (error: unknown) {
        sendJson(res, 200, { ok: false, models: [], message: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    if (url === '/api/onboard/test-provider') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: error instanceof Error ? error.message : String(error) })
        return
      }
      const name = isPlainRecord(body) && typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '缺少 name' })
        return
      }
      try {
        sendJson(res, 200, await testProviderConnection(dataDir, name))
      } catch (error: unknown) {
        sendJson(res, 200, { ok: false, message: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    // 引导第二步：用项目凭据直接预检飞书权限，只把「还缺的」告诉用户（凭据不出服务端）
    if (url === '/api/onboard/check-permissions') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const check = source.checkPermissionsByCredentials
      if (!check) {
        sendJson(res, 501, { ok: false, error: 'not_supported', message: '当前数据源不支持权限预检' })
        return
      }
      let body: unknown = {}
      try {
        body = await readJsonBody(req)
      } catch {
        // 没带请求体也算正常：按「当前项目 / 默认项目」查
        body = {}
      }
      const record = isPlainRecord(body) ? body : {}
      const bodyAppId = typeof record.appId === 'string' ? record.appId.trim() : ''
      const bodyProjectId = typeof record.projectId === 'string' ? record.projectId.trim() : ''

      // 查「当前这个机器人」而不是永远查默认项目：后来加的仓库通常不是默认项目。
      let projectId = bodyProjectId
      let creds: { appId: string; appSecret: string } | undefined
      if (bodyAppId) {
        const byApp = await findProjectUsingAppId(dataDir, bodyAppId, '')
        if (byApp) {
          projectId = byApp
          creds = await readProjectCredentials(dataDir, byApp)
        }
      }
      if (!projectId) {
        const ack = await readOnboardAck(dataDir)
        const facts = await collectOnboardFacts(dataDir, ack)
        projectId = facts.guideProjectId
      }
      if (!creds && projectId) creds = await readProjectCredentials(dataDir, projectId)
      if (!creds && source.readProjectCredentials) {
        creds = await source.readProjectCredentials(projectId).catch(() => undefined)
      }
      if (!creds) creds = await readDefaultProjectCredentials(dataDir)
      if (!creds) {
        sendJson(res, 400, {
          ok: false,
          error: 'no_credentials',
          message: '还没填好 App ID 与 App Secret，请先在上一步创建机器人。',
        })
        return
      }
      try {
        sendJson(res, 200, { ok: true, result: await check(creds.appId, creds.appSecret) })
      } catch (error: unknown) {
        sendJson(res, 200, { ok: false, message: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    // 引导第 4 步「检测机器人信息」：用填进来的凭据探一次应用名，兼作凭据校验与「同机器人查重」
    if (url === '/api/onboard/bot-info') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: error instanceof Error ? error.message : String(error) })
        return
      }
      const record = isPlainRecord(body) ? body : {}
      const appId = typeof record.appId === 'string' ? record.appId.trim() : ''
      const appSecret = typeof record.appSecret === 'string' ? record.appSecret.trim() : ''
      // 只跟「别的项目」查重：请求体带 projectId 时排除自己，避免同一项目重复点击被误判占用
      const projectId = typeof record.projectId === 'string' ? record.projectId.trim() : ''
      if (!appId || !appSecret) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: 'App ID 与 App Secret 都要填。' })
        return
      }
      const check = source.checkBotCredentials
      if (!check) {
        sendJson(res, 501, { ok: false, error: 'not_supported', message: '当前数据源不支持机器人信息检测' })
        return
      }
      try {
        const info = await check(appId, appSecret)
        const duplicate = await findProjectUsingAppId(dataDir, appId, projectId)
        sendJson(res, 200, { ok: true, name: info.name, duplicate: duplicate ?? null })
      } catch (error: unknown) {
        sendJson(res, 200, { ok: false, message: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    // 引导截图：只允许白名单里的文件名，只本机回环可读
    const onboardAssetMatch = /^\/onboard\/asset\/(.+)$/.exec(url)
    if (onboardAssetMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'loopback_only' })
        return
      }
      let file = ''
      try {
        file = decodeURIComponent(onboardAssetMatch[1] ?? '')
      } catch {
        file = ''
      }
      const allowed = ONBOARD_SCREENSHOTS.some((shot) => shot.file === file)
      if (!allowed) {
        sendJson(res, 404, { error: 'not_found' })
        return
      }
      try {
        const bytes = await fs.readFile(path.join(onboardAssetsDir, file))
        const type = file.endsWith('.png')
          ? 'image/png'
          : file.endsWith('.jpg') || file.endsWith('.jpeg')
            ? 'image/jpeg'
            : file.endsWith('.webp')
              ? 'image/webp'
              : file.endsWith('.gif')
                ? 'image/gif'
                : 'application/octet-stream'
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': bytes.length })
        res.end(method === 'HEAD' ? undefined : bytes)
      } catch {
        sendJson(res, 404, { error: 'not_found' })
      }
      return
    }

    // 在系统文件管理器里打开任务 worktree（面板「Active 任务」里的路径链接）。
    // 会在服务所在机器上弹窗口，因此限本机回环；路径校验在 open-path.ts 里做。
    if (url === '/api/open-path') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, {
          ok: false,
          error: 'loopback_only',
          message: '打开文件夹只允许本机访问（远程会在服务所在机器上弹窗口）',
        })
        return
      }
      if (!source.openPath) {
        sendJson(res, 501, { ok: false, error: 'open_path_not_supported' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_body',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
        return
      }
      const rawPath = (body as { path?: unknown }).path
      const target = typeof rawPath === 'string' ? rawPath.trim() : ''
      if (target === '') {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '缺少 path' })
        return
      }
      try {
        const result = await source.openPath(target)
        if (!result.ok) {
          sendJson(res, 400, { ok: false, error: 'open_path_failed', message: result.reason })
          return
        }
        sendJson(res, 200, { ok: true })
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          error: 'open_path_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    // 系统目录选择：浏览器拿不到文件夹完整路径，由本机后台拉起原生对话框代选。
    // GET 只做能力探测（无副作用，任何来源都放行）；POST 才弹窗，限本机回环。
    if (url === '/api/pick-dir') {
      if (method === 'GET' || method === 'HEAD') {
        const status = detectPicker()
        sendJson(res, 200, {
          ok: true,
          available: status.available,
          platform: status.platform,
          ...(status.reason ? { reason: status.reason } : {}),
        })
        return
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, {
          ok: false,
          error: 'loopback_only',
          message: '目录选择只允许本机访问（远程会在服务所在机器上弹窗）',
        })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_body',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
        return
      }
      const status = detectPicker()
      if (!status.available) {
        sendJson(res, 501, {
          ok: false,
          error: 'dir_picker_unavailable',
          message: status.reason ?? '系统目录选择不可用',
        })
        return
      }
      if (picking) {
        sendJson(res, 409, {
          ok: false,
          error: 'picker_busy',
          message: '已有一个目录选择窗口打开',
        })
        return
      }
      const rawInitial = (body as { initialDir?: unknown }).initialDir
      const initialDir = typeof rawInitial === 'string' ? rawInitial.trim() : ''
      picking = true
      try {
        sendJson(res, 200, await pickDir(initialDir ? { initialDir } : {}))
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          error: 'pick_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        picking = false
      }
      return
    }

    // 仓库探测：路径定下来之后才知道有哪些分支（面板据此渲染 base 分支下拉）。
    // 会读本机文件系统，因此只允许回环访问。
    if (url === '/api/repo-info') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'loopback_only', message: '仓库探测只允许本机访问' })
        return
      }
      const target = (requestUrl.searchParams.get('path') ?? '').trim()
      if (!target) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '缺少 path' })
        return
      }
      try {
        const repo = await inspectRepoImpl(target)
        // 已经作为某个项目的工作仓库用着了，就别让第二个项目再挂同一个文件夹
        const key = pathKey(target)
        const hit = source.listProjects().find((project) => project.repoPath && pathKey(project.repoPath) === key)
        sendJson(res, 200, {
          ok: true,
          repo: hit ? { ...repo, occupiedBy: { id: hit.id, name: hit.name } } : repo,
        })
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          error: 'repo_inspect_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    // 初始化仓库：不是 git 或还没有提交时，面板可以直接补好（只允许本机触发）
    if (url === '/api/repo-init') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'loopback_only', message: '仓库初始化只允许本机触发' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_body',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
        return
      }
      if (repoInitializing) {
        sendJson(res, 409, { ok: false, error: 'repo_init_busy', message: '已有一次初始化在执行' })
        return
      }
      const rawPath = (body as { path?: unknown }).path
      const rawBranch = (body as { baseBranch?: unknown }).baseBranch
      const path = typeof rawPath === 'string' ? rawPath.trim() : ''
      if (!path) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '缺少 path' })
        return
      }
      const baseBranch = typeof rawBranch === 'string' ? rawBranch.trim() : undefined
      repoInitializing = true
      try {
        const result = await initRepoImpl(baseBranch ? { path, baseBranch } : { path })
        sendJson(res, result.ok ? 200 : 400, result)
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          steps: [],
          error: 'repo_init_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        repoInitializing = false
      }
      return
    }

    // MCP server 清单：直接问 harness（设置页打开时拉一次）。
    // 未注入数据源时返回 501，前端退化手填。
    if (url === '/api/mcp-servers') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const readMcp = source.readMcpServers
      if (typeof readMcp !== 'function') {
        sendJson(res, 501, { ok: false, error: 'mcp_list_not_supported', servers: [] })
        return
      }
      try {
        sendJson(res, 200, { ok: true, servers: await readMcp.call(source) })
      } catch (error: unknown) {
        sendJson(res, 502, {
          ok: false,
          error: 'mcp_list_failed',
          message: error instanceof Error ? error.message : String(error),
          servers: [],
        })
      }
      return
    }

    // 某个 harness 的软件订阅模型：模型下拉打开时现问，不落配置。
    if (url === '/api/harness-models') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const readModels = source.readHarnessModels
      if (typeof readModels !== 'function') {
        sendJson(res, 501, { ok: false, error: 'harness_models_not_supported', models: [] })
        return
      }
      const harness = requestUrl.searchParams.get('harness')?.trim() ?? ''
      // 联合收窄后正好是 HarnessKind，别在这里再维护一份 harness 名单
      if (
        harness !== 'copilot' &&
        harness !== 'zcode' &&
        harness !== 'codex' &&
        harness !== 'antigravity' && harness !== 'dsh'
      ) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_harness',
          message: 'harness 只能是 copilot、zcode、codex、antigravity 或 dsh',
          models: [],
        })
        return
      }
      try {
        sendJson(res, 200, {
          ok: true,
          harness,
          models: await readModels.call(source, harness),
        })
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        // 引导页要区分「工具没装」（停在这一步）和「装了但没登录 / 取不到订阅模型」（按用户要求也算存在）
        sendJson(res, 502, {
          ok: false,
          error: 'harness_models_failed',
          message,
          kind: /ENOENT|not found|未找到|no such file|cannot find/i.test(message) ? 'not-installed' : 'unavailable',
          models: [],
        })
      }
      return
    }

    // 新建项目表单的前置上下文（可选 provider / 模型），只读配置文件。
    if (url === '/api/project-defaults') {      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const readDefaults = source.readProjectDefaults
      if (typeof readDefaults !== 'function') {
        sendJson(res, 501, { ok: false, error: 'project_create_not_supported' })
        return
      }
      try {
        const defaults = await readDefaults.call(source)
        sendJson(res, 200, { ...defaults, agents: AGENT_EXPLAIN_LIST })
      } catch (error: unknown) {
        sendProjectError(res, error)
      }
      return
    }

    // 新建项目：绑定一个已有仓库路径，只写 data/projects/{id}/project.json，需重启生效。
    if (url === '/api/projects') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const createProject = source.createProject
      if (typeof createProject !== 'function') {
        sendJson(res, 501, { ok: false, error: 'project_create_not_supported' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_body',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
        return
      }
      try {
        const view = await createProject.call(source, body as ProjectCreateInput)
        // 记下「引导当前在给哪个项目配机器人」：多项目时权限检测必须查这个
        await writeOnboardAck(dataDir, { projectId: view.id }).catch(() => {})
        scheduleBroadcast()
        sendJson(res, 200, { ok: true, project: view, restartRequired: true })
      } catch (error: unknown) {
        sendProjectError(res, error)
      }
      return
    }

    // 项目绑定 harness 切换（仅在无活跃任务时允许，写盘并热切换）
    const projectHarnessMatch = /^\/api\/projects\/([^/]+)\/harness$/.exec(url)
    if (projectHarnessMatch) {
      if (method !== 'POST' && method !== 'PUT') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      let projectId: string
      try {
        projectId = decodeURIComponent(projectHarnessMatch[1] ?? '')
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad_project_id', message: '项目 id 无法解码' })
        return
      }
      const switchHarness = source.switchProjectHarness
      if (typeof switchHarness !== 'function') {
        sendJson(res, 501, { ok: false, error: 'harness_switch_not_supported' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_body',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
        return
      }
      const harness = (body as { harness?: unknown }).harness
      if (
        harness !== 'copilot' &&
        harness !== 'zcode' &&
        harness !== 'codex' &&
        harness !== 'antigravity' && harness !== 'dsh'
      ) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_harness',
          message: 'harness 只能是 copilot、zcode、codex、antigravity 或 dsh',
        })
        return
      }
      try {
        const view = await switchHarness.call(source, projectId, harness)
        scheduleBroadcast()
        sendJson(res, 200, { ok: true, project: view, restartRequired: false })
      } catch (error: unknown) {
        sendProjectError(res, error)
      }
      return
    }

    // 项目编辑 / 删除：只写 data/projects/{id}/project.json，需重启进程生效。
    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(url)
    if (projectMatch) {
      const raw = projectMatch[1] ?? ''
      let projectId: string
      try {
        projectId = decodeURIComponent(raw)
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad_project_id', message: '项目 id 无法解码' })
        return
      }

      const readProject = source.readProject
      const saveProject = source.saveProject
      const removeProject = source.deleteProject

      if (method === 'GET' || method === 'HEAD') {
        if (typeof readProject !== 'function') {
          sendJson(res, 501, { ok: false, error: 'project_edit_not_supported' })
          return
        }
        try {
          const view = await readProject.call(source, projectId)
          sendJson(res, 200, { ...view, agents: AGENT_EXPLAIN_LIST })
        } catch (error: unknown) {
          sendProjectError(res, error)
        }
        return
      }

      if (method === 'PUT' || method === 'POST') {
        if (typeof saveProject !== 'function') {
          sendJson(res, 501, { ok: false, error: 'project_edit_not_supported' })
          return
        }
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_body',
            message: error instanceof Error ? error.message : String(error),
          })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' })
          return
        }
        try {
          const view = await saveProject.call(source, projectId, body as ProjectEditPatch)
          scheduleBroadcast()
          sendJson(res, 200, { ok: true, project: view, restartRequired: true })
        } catch (error: unknown) {
          sendProjectError(res, error)
        }
        return
      }

      if (method === 'DELETE') {
        if (typeof removeProject !== 'function') {
          sendJson(res, 501, { ok: false, error: 'project_edit_not_supported' })
          return
        }
        try {
          await removeProject.call(source, projectId)
          scheduleBroadcast()
          sendJson(res, 200, { ok: true, projectId, restartRequired: true })
        } catch (error: unknown) {
          sendProjectError(res, error)
        }
        return
      }

      sendJson(res, 405, { error: 'method_not_allowed' })
      return
    }

    // 手动重连（运维例外，不是业务控制面）
    const reconnectMatch = /^\/api\/channels\/([^/]+)\/reconnect$/.exec(url)
    if (reconnectMatch) {
      const raw = reconnectMatch[1] ?? ''
      let projectId: string
      try {
        projectId = decodeURIComponent(raw)
      } catch {
        sendJson(res, 400, { error: 'bad_project_id' })
        return
      }

      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const reconnect = source.reconnect
      if (typeof reconnect !== 'function') {
        sendJson(res, 501, { error: 'reconnect_not_supported' })
        return
      }
      const known =
        source.listProjects().some((project) => project.id === projectId) ||
        source.getChannelStates().some((channel) => channel.projectId === projectId)
      if (!known) {
        sendJson(res, 404, { error: 'unknown_project', projectId })
        return
      }

      void reconnect
        .call(source, projectId)
        .then(() => {
          sendJson(res, 200, { ok: true, projectId })
        })
        .catch((error: unknown) => {
          sendJson(res, 500, {
            ok: false,
            projectId,
            error: 'reconnect_failed',
            message: error instanceof Error ? error.message : String(error),
          })
        })
      return
    }

    // 清除通道报错：只动内存里的 lastError，不重连、不补发、不建任务
    const clearErrorMatch = /^\/api\/channels\/([^/]+)\/clear-error$/.exec(url)
    if (clearErrorMatch) {
      const raw = clearErrorMatch[1] ?? ''
      let projectId: string
      try {
        projectId = decodeURIComponent(raw)
      } catch {
        sendJson(res, 400, { error: 'bad_project_id' })
        return
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const clear = source.clearChannelError
      if (typeof clear !== 'function') {
        sendJson(res, 501, { ok: false, error: 'clear_error_not_supported' })
        return
      }
      if (!source.getChannelStates().some((channel) => channel.projectId === projectId)) {
        sendJson(res, 404, { ok: false, error: 'unknown_project', projectId })
        return
      }
      clear.call(source, projectId)
      sendJson(res, 200, { ok: true, projectId })
      return
    }

    // 一键更新：GET 读当前视图；POST check / start / pause。
    // 「下载完自动安装并重启」在 UpdateService 内部完成，这里只负责触发与回执。
    if (url === '/api/update') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      if (!source.update) {
        sendJson(res, 501, { ok: false, error: 'update_not_supported', message: '当前数据源未接入更新能力' })
        return
      }
      sendJson(res, 200, { ok: true, update: source.update.view() })
      return
    }
    if (url === '/api/update/check' || url === '/api/update/start' || url === '/api/update/pause') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const update = source.update
      if (!update) {
        sendJson(res, 501, { ok: false, error: 'update_not_supported', message: '当前数据源未接入更新能力' })
        return
      }
      try {
        const force = requestUrl.searchParams.get('force') === '1'
        const view =
          url === '/api/update/check'
            ? await update.check({ force })
            : url === '/api/update/start'
              ? await update.start()
              : update.pause()
        sendJson(res, 200, { ok: true, update: view })
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          error: 'update_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    // 一键重启：进程内 shutdown → start，重新读磁盘上的配置与角色提示词。
    // 先回 202 再动手：关停会立即掉这条连接，响应必须已经出网。
    if (url === '/api/restart') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }
      const restart = source.restartService
      if (typeof restart !== 'function') {
        sendJson(res, 501, { ok: false, error: 'restart_not_supported', message: '当前数据源未接入重启能力' })
        return
      }
      if (restartRequested) {
        sendJson(res, 409, { ok: false, error: 'restart_in_progress', message: '重启已在进行中' })
        return
      }
      restartRequested = true
      sendJson(res, 202, { ok: true, restarting: true })
      setTimeout(() => {
        void restart().catch((error: unknown) => {
          console.error('[panel] 重启失败', error)
        })
      }, 50)
      return
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' })
      return
    }

    const asset = STATIC[url]
    if (asset) {
      res.writeHead(200, {
        'content-type': asset.type,
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(asset.body),
      })
      res.end(method === 'HEAD' ? undefined : asset.body)
      return
    }

    if (url === '/api/state') {
      // 手动刷新即顺手扫一遍死 worktree（单飞、点火即忘，不阻塞响应）
      source.sweepDeadWorktrees?.()
      sendJson(res, 200, buildSnapshot(source))
      return
    }

    if (url === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write('retry: 3000\n\n')
      writeSse(res, buildSnapshot(source))
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }

    sendJson(res, 404, { error: 'not_found' })
  })

  if (heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      for (const res of clients) {
        try {
          res.write(': ping\n\n')
        } catch {
          clients.delete(res)
        }
      }
    }, heartbeatMs)
    heartbeat.unref?.()
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 4321, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : (options.port ?? 4321)

  return {
    port,
    url: `http://${host}:${port}`,
    get clientCount() {
      return clients.size
    },
    close: async () => {
      closed = true
      unsubscribe()
      if (pushTimer) clearTimeout(pushTimer)
      if (heartbeat) clearInterval(heartbeat)
      for (const res of clients) res.destroy()
      clients.clear()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}
