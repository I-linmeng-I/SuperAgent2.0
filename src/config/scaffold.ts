/**
 * 首次启动的数据目录初始化（`docs/framework.md` §4.1）。
 *
 * 边界：
 * - 只建目录与一份**最小** `config.json`（`defaultProjectId` 留空 = 未初始化）；
 * - 已存在的文件**一字不改**（`flag: 'wx'` 独占写，EEXIST 直接放过）；
 * - 四个模块配置文件不生成：缺失即走默认值，用户保存设置时才落盘；
 * - 不校验、不修配置，读取仍是 `config/global.ts` 的职责。
 *
 * 路径全部经 `node:path`，Windows / macOS / Linux 行为一致。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  BROWSER_OPEN_MODES,
  DEFAULT_BROWSER_OPEN_MODE,
  DEFAULT_WEB_PORT,
  type BrowserOpenMode,
} from './defaults.js'

/** 脚手架写出的 `config.json` 初始内容（`defaultProjectId` 空串 = 待用户配置） */
export const SCAFFOLD_CONFIG = {
  web: { port: DEFAULT_WEB_PORT, openBrowser: DEFAULT_BROWSER_OPEN_MODE },
  defaultProjectId: '',
} as const

export interface ScaffoldResult {
  /** 绝对路径的 data 目录 */
  dataDir: string
  configPath: string
  projectsDir: string
  /** 本次是否新建了 `config.json`（已存在为 false） */
  createdConfig: boolean
}

/** 确保 `data/` + `data/projects/` 存在，并在 `config.json` 缺失时写一份最小配置 */
export async function ensureDataScaffold(dataDir = 'data'): Promise<ScaffoldResult> {
  const root = path.resolve(dataDir)
  const projectsDir = path.join(root, 'projects')
  const configPath = path.join(root, 'config.json')

  await fs.mkdir(projectsDir, { recursive: true })

  let createdConfig = false
  try {
    await fs.writeFile(configPath, `${JSON.stringify(SCAFFOLD_CONFIG, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    })
    createdConfig = true
  } catch (error) {
    // 并发启动 / 用户刚手写好：已存在就当成功，不覆盖
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }

  return { dataDir: root, configPath, projectsDir, createdConfig }
}

/** bootstrap 模式需要的两项 web 配置（读不到就回默认） */
export interface BootstrapWebOptions {
  port: number
  openBrowser: BrowserOpenMode
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 宽松读 `config.json` 的 `web` 段。
 *
 * bootstrap 模式必须能在**配置半成品**（坏 JSON、缺字段）下起来，
 * 因此这里不抛错，按字段回默认值。
 */
export async function readBootstrapWebOptions(dataDir = 'data'): Promise<BootstrapWebOptions> {
  const fallback: BootstrapWebOptions = {
    port: DEFAULT_WEB_PORT,
    openBrowser: DEFAULT_BROWSER_OPEN_MODE,
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(await fs.readFile(path.join(path.resolve(dataDir), 'config.json'), 'utf8'))
  } catch {
    return fallback
  }
  if (!isRecord(parsed)) return fallback

  const web = isRecord(parsed.web) ? parsed.web : {}
  const port =
    typeof web.port === 'number' && Number.isInteger(web.port) && web.port >= 1 && web.port <= 65535
      ? web.port
      : DEFAULT_WEB_PORT
  const openBrowser =
    typeof web.openBrowser === 'string' &&
    (BROWSER_OPEN_MODES as readonly string[]).includes(web.openBrowser)
      ? (web.openBrowser as BrowserOpenMode)
      : DEFAULT_BROWSER_OPEN_MODE

  return { port, openBrowser }
}
