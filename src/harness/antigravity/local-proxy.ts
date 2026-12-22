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
 * 边界：只做本机探测（HTTP POST 目录接口），不改配置、不拉起 App。
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import type { HarnessModelInfo } from '../types.js'

/** Antigravity App 自定义模型插件代理的默认地址（插件 `antigravity-proxy.json` 固定端口 50999）。 */
export const ANTIGRAVITY_PROXY_URL = 'http://127.0.0.1:50999'

/** 探测超时：本机未起 App 时代理端口拒绝连接会立刻失败，超时只防挂死。 */
export const ANTIGRAVITY_PROXY_PROBE_TIMEOUT_MS = 1_500

/** `CLOUD_CODE_URL` 是 CLI 读取 Cloud Code 端点的环境变量（`agy models` / `agy acp` 均生效）。 */
export const ANTIGRAVITY_CLOUD_CODE_URL_ENV = 'CLOUD_CODE_URL'

export interface AntigravityLocalProxy {
  /** 归一的代理根地址（无尾斜杠），可直接传给 `--cloud_code_endpoint` / `CLOUD_CODE_URL` */
  url: string
  /** 代理目录里暴露的自定义模型（slug + 显示名） */
  models: HarnessModelInfo[]
}

export interface DetectAntigravityLocalProxyOptions {
  url?: string
  timeoutMs?: number
}

function parseProxyCatalog(body: string): HarnessModelInfo[] {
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

/**
 * 探测本机自定义模型插件代理是否在运行，并读取它合并后的模型目录。
 * 未运行 / 非 200 / 非预期 JSON / 目录为空 → 返回 `undefined`（调用方回退默认端点）。
 */
export function detectAntigravityLocalProxy(
  options: DetectAntigravityLocalProxyOptions = {},
): Promise<AntigravityLocalProxy | undefined> {
  const rawUrl = (options.url ?? ANTIGRAVITY_PROXY_URL).trim()
  if (rawUrl === '') return Promise.resolve(undefined)

  let endpoint: URL
  try {
    endpoint = new URL(rawUrl)
  } catch {
    return Promise.resolve(undefined)
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    return Promise.resolve(undefined)
  }
  endpoint.pathname = '/v1internal:fetchAvailableModels'
  endpoint.search = ''
  endpoint.hash = ''
  const url = `${endpoint.protocol}//${endpoint.host}`

  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: AntigravityLocalProxy | undefined): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }

    const requestFn = endpoint.protocol === 'https:' ? httpsRequest : httpRequest
    const req = requestFn(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '2' },
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
          if (body.length > 1_000_000) {
            req.destroy()
            finish(undefined)
          }
        })
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish(undefined)
            return
          }
          try {
            const models = parseProxyCatalog(body)
            finish(models.length > 0 ? { url, models } : undefined)
          } catch {
            finish(undefined)
          }
        })
        res.on('error', () => finish(undefined))
      },
    )
    timer = setTimeout(() => {
      req.destroy()
      finish(undefined)
    }, options.timeoutMs ?? ANTIGRAVITY_PROXY_PROBE_TIMEOUT_MS)
    timer.unref?.()
    req.on('error', () => finish(undefined))
    req.end('{}')
  })
}
