/**
 * Antigravity 本机自定义模型插件代理探测。
 *
 * 用户在 Antigravity App 里安装的自定义模型插件会在本机起一个 HTTP 代理，
 * 拦截 Cloud Code 目录请求（`/v1internal:fetchAvailableModels`）把自定义模型合并进
 * 模型列表，并把自定义模型的生成请求翻译到插件里配置的供应商。
 *
 * `agy` CLI 支持 `--cloud_code_endpoint <url>` / 环境变量 `CLOUD_CODE_URL` 指向该代理，
 * 走代理后 ACP 的 `session/new.availableModels` 与 `session/set_config_option(model)`
 * 都会自然包含自定义模型（如 `custom-gpt-4o`）。代理默认监听 `127.0.0.1:50999`。
 *
 * 探测分两步：先用代理无需上游就会立即回 400 `Missing ls parameter` 的
 * `/GetAvailableModels` 快速探活（冷启动也不会卡在上游拉目录），再尽力拉一次目录
 * （只用于返回模型元数据，超时不代表代理不可用）。
 *
 * 边界：只做本机探测（HTTP 请求），不改配置、不拉起 App。
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import type { HarnessModelInfo } from '../types.js'

/** Antigravity App 自定义模型插件代理的默认地址（插件 `antigravity-proxy.json` 固定端口 50999）。 */
export const ANTIGRAVITY_PROXY_URL = 'http://127.0.0.1:50999'

/** 快速探活超时：本机未起 App 时代理端口拒绝连接会立刻失败，超时只防挂死。 */
export const ANTIGRAVITY_PROXY_PROBE_TIMEOUT_MS = 1_500

/** 尽力拉代理目录的超时（代理会先向上游拉目录再合并，冷启动实测约 5.7s，热态约 0.25s）。 */
export const ANTIGRAVITY_PROXY_CATALOG_TIMEOUT_MS = 2_000

/** `CLOUD_CODE_URL` 是 CLI 读取 Cloud Code 端点的环境变量（`agy models` / `agy acp` 均生效）。 */
export const ANTIGRAVITY_CLOUD_CODE_URL_ENV = 'CLOUD_CODE_URL'

export interface AntigravityLocalProxy {
  /** 归一的代理根地址（无尾斜杠），可直接传给 `--cloud_code_endpoint` / `CLOUD_CODE_URL` */
  url: string
  /** 代理目录里暴露的自定义模型（尽力获取；拉目录超时/失败时为空数组，以 `agy models` 结果为准） */
  models: HarnessModelInfo[]
}

export interface DetectAntigravityLocalProxyOptions {
  url?: string
  /** 快速探活超时（毫秒），缺省 1.5s */
  timeoutMs?: number
  /** 拉目录超时（毫秒），缺省 2s */
  catalogTimeoutMs?: number
}

/** 解析代理 `/v1internal:fetchAvailableModels` 的 `models` 映射（跳过空 slug）。 */
export function parseAntigravityProxyCatalog(body: string): HarnessModelInfo[] {
  const parsed = JSON.parse(body) as { models?: Record<string, { displayName?: unknown }> }
  const models: HarnessModelInfo[] = []
  for (const [id, value] of Object.entries(parsed.models ?? {})) {
    const slug = id.trim()
    if (slug === '') continue
    const name = typeof value?.displayName === 'string' ? value.displayName.trim() : ''
    models.push(name === '' ? { id: slug } : { id: slug, name })
  }
  return models
}

interface ProxyHttpResponse {
  statusCode: number
  body: string
}

function requestProxy(
  endpoint: URL,
  method: 'GET' | 'POST',
  pathname: string,
  body: string | undefined,
  timeoutMs: number,
): Promise<ProxyHttpResponse | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: ProxyHttpResponse | undefined): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }

    const target = new URL(endpoint.href)
    target.pathname = pathname
    target.search = ''
    target.hash = ''
    const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest
    const headers: Record<string, string> = {}
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = String(Buffer.byteLength(body))
    }
    const req = requestFn(target, { method, headers }, (res) => {
      let responseBody = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        responseBody += chunk
        if (responseBody.length > 1_000_000) {
          req.destroy()
          finish(undefined)
        }
      })
      res.on('end', () => finish({ statusCode: res.statusCode ?? 0, body: responseBody }))
      res.on('error', () => finish(undefined))
    })
    timer = setTimeout(() => {
      req.destroy()
      finish(undefined)
    }, timeoutMs)
    timer.unref?.()
    req.on('error', () => finish(undefined))
    req.end(body)
  })
}

/**
 * 探测本机自定义模型插件代理是否在运行，并尽力读取它合并后的模型目录。
 * 未运行 / 非代理响应 → 返回 `undefined`（调用方回退默认端点）。
 */
export async function detectAntigravityLocalProxy(
  options: DetectAntigravityLocalProxyOptions = {},
): Promise<AntigravityLocalProxy | undefined> {
  const rawUrl = (options.url ?? ANTIGRAVITY_PROXY_URL).trim()
  if (rawUrl === '') return undefined

  let endpoint: URL
  try {
    endpoint = new URL(rawUrl)
  } catch {
    return undefined
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    return undefined
  }
  const url = `${endpoint.protocol}//${endpoint.host}`

  // 快速探活：插件代理对不带 ls 参数的 /GetAvailableModels 立即回 400 Missing ls parameter
  const ping = await requestProxy(
    endpoint,
    'GET',
    '/GetAvailableModels',
    undefined,
    options.timeoutMs ?? ANTIGRAVITY_PROXY_PROBE_TIMEOUT_MS,
  )
  if (!ping || ping.statusCode !== 400 || !ping.body.includes('Missing ls parameter')) {
    return undefined
  }

  // 目录仅作尽力补充：代理还在但上游慢时超时，不把代理判成不可用
  let models: HarnessModelInfo[] = []
  const catalog = await requestProxy(
    endpoint,
    'POST',
    '/v1internal:fetchAvailableModels',
    '{}',
    options.catalogTimeoutMs ?? ANTIGRAVITY_PROXY_CATALOG_TIMEOUT_MS,
  )
  if (catalog?.statusCode === 200) {
    try {
      models = parseAntigravityProxyCatalog(catalog.body)
    } catch {
      models = []
    }
  }
  return { url, models }
}
