/**
 * Codex CLI 跨平台动态定位。
 *
 * 严格遵循 `docs/harness-adapter-pitfalls.md` §1 优先级：
 * 1. 当前运行中的 Codex 进程目录（最高优先，覆盖环境变量）；
 * 2. 显式环境变量 `CODEX_CLI_PATH` / `CODEX_CLI`；
 * 3. 平台默认安装目录（Windows 商店版通过 Get-AppxPackage 动态解析 + 兜底路径、appserver、macOS .app、Linux）；
 * 4. `PATH` 兜底（`where` / `which`）。
 *
 * 延迟动态解析：client 不在构造期写死，用户看到缺失提示后打开 Codex 桌面端直接重试即可生效。
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { HarnessError } from '../types.js'

export interface CodexLaunchSpec {
  codexPath: string
  source: 'running-process' | 'env' | 'appx' | 'default-dir' | 'path'
}

export interface ResolveCodexLaunchOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** 测试可注入运行中进程路径，避免真查系统进程 */
  detectRunningProcessPaths?: () => string[]
  /** 测试可注入 Windows 商店版包安装目录 */
  detectWindowsAppxDirs?: () => string[]
  /** 测试可注入 PATH 查找到的可执行路径 */
  detectPathBinary?: () => string | undefined
  /** 测试可注入文件存在判定 */
  pathExists?: (target: string) => boolean
}

const KNOWN_WINDOWS_STORE_CLI =
  'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe'

function pathLibFor(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix
}

function isCodexCliBinaryName(filePath: string, platform: NodeJS.Platform): boolean {
  const name = pathLibFor(platform).basename(filePath).toLowerCase()
  return platform === 'win32' ? name === 'codex.exe' : name === 'codex'
}

/**
 * 从某条正在运行的 Codex 进程路径推导出 CLI 二进制路径。
 *
 * 既兼容直接运行的 `codex.exe` / `codex`，也兼容桌面端外壳进程（Electron / macOS `.app`）。
 */
export function deriveCodexBinaryFromProcessPath(
  rawPath: string,
  pathExists: (target: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, '')
  if (!cleaned) return undefined

  const p = pathLibFor(platform)
  const binName = platform === 'win32' ? 'codex.exe' : 'codex'

  // 1. 进程本身就是 resources/codex 或独立的 codex CLI（排除桌面端外壳根目录 Codex.exe）
  if (
    isCodexCliBinaryName(cleaned, platform) &&
    /[\\/](resources|bin|\.plugin-appserver)[\\/]/i.test(cleaned) &&
    pathExists(cleaned)
  ) {
    return cleaned
  }

  // 2. macOS .app 包：.../Codex.app/Contents/MacOS/Codex -> .../Codex.app/Contents/Resources/codex
  const macMatch = /^(.+?\.app)[\\/]Contents[\\/]/i.exec(cleaned)
  if (macMatch?.[1]) {
    const candidate = p.join(macMatch[1], 'Contents', 'Resources', 'codex')
    if (pathExists(candidate)) return candidate
  }

  // 3. Windows / Linux：从进程目录向上最多 3 层找 `resources/codex(.exe)` 或 `app/resources/codex(.exe)`
  let dir = p.dirname(cleaned)
  for (let depth = 0; depth < 3; depth += 1) {
    const candidates = [
      p.join(dir, 'resources', binName),
      p.join(dir, 'app', 'resources', binName),
    ]
    for (const candidate of candidates) {
      if (pathExists(candidate)) return candidate
    }
    const parent = p.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  // 4. 若本身名字就是 codex(.exe) 且存在（例如 PATH 或自定义目录运行），兜底返回自身
  if (isCodexCliBinaryName(cleaned, platform) && pathExists(cleaned)) {
    return cleaned
  }

  return undefined
}

/** 探测当前正在运行的 Codex 进程路径（跨平台，失败静默返回空数组）。 */
export function detectRunningCodexProcessPaths(
  platform: NodeJS.Platform = process.platform,
): string[] {
  try {
    if (platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-Process -Name Codex,codex -ErrorAction SilentlyContinue | ForEach-Object { $_.Path } | Where-Object { $_ } | Select-Object -Unique',
        ],
        { encoding: 'utf8', timeout: 3_000, windowsHide: true },
      )
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    }

    const out = execFileSync('ps', ['-ax', '-o', 'args='], {
      encoding: 'utf8',
      timeout: 2_000,
    })
    const results: string[] = []
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const appMatch = /(\/[^\s"']+?Codex\.app\/Contents\/MacOS\/[^\s"']+)/i.exec(trimmed)
      if (appMatch?.[1]) {
        results.push(appMatch[1])
        continue
      }
      const binMatch = /(\/[^\s"']+?\/codex)(?:\s|$)/i.exec(trimmed)
      if (binMatch?.[1]) {
        results.push(binMatch[1])
      }
    }
    return [...new Set(results)]
  } catch {
    return []
  }
}

/**
 * Windows 商店版包目录动态查询（避免 `WindowsApps` 不可 `readdir` 且免去版本升级写死失效）。
 */
export function detectWindowsCodexAppxDirs(
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return []
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue).InstallLocation',
      ],
      { encoding: 'utf8', timeout: 3_000, windowsHide: true },
    )
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function detectPathCodexBinary(platform: NodeJS.Platform): string | undefined {
  try {
    const cmd = platform === 'win32' ? 'where.exe' : 'which'
    const out = execFileSync(cmd, ['codex'], {
      encoding: 'utf8',
      timeout: 2_000,
      windowsHide: true,
    })
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
    return first || undefined
  } catch {
    return undefined
  }
}

function defaultCodexCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const p = pathLibFor(platform)
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  if (platform === 'win32') {
    const list = [
      KNOWN_WINDOWS_STORE_CLI,
      p.join(home, '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
      env.LOCALAPPDATA ? p.join(env.LOCALAPPDATA, 'Programs', 'Codex', 'resources', 'codex.exe') : undefined,
      env.ProgramFiles ? p.join(env.ProgramFiles, 'Codex', 'resources', 'codex.exe') : undefined,
    ].filter((item): item is string => Boolean(item))
    return [...new Set(list)]
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Codex.app/Contents/Resources/codex',
      p.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
      p.join(home, '.codex', 'plugins', '.plugin-appserver', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ]
  }
  return [
    p.join(home, '.codex', 'plugins', '.plugin-appserver', 'codex'),
    p.join(home, '.local', 'bin', 'codex'),
    '/usr/local/bin/codex',
    '/usr/bin/codex',
  ]
}

/**
 * 解析 Codex CLI 可执行路径。找不到时抛出 `HarnessError('construction')` 并给出可操作提示。
 */
export function resolveCodexLaunch(options: ResolveCodexLaunchOptions = {}): CodexLaunchSpec {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const pathExists = options.pathExists ?? existsSync
  const detectRunning =
    options.detectRunningProcessPaths ?? (() => detectRunningCodexProcessPaths(platform))
  const detectAppx =
    options.detectWindowsAppxDirs ?? (() => detectWindowsCodexAppxDirs(platform))
  const detectPath = options.detectPathBinary ?? (() => detectPathCodexBinary(platform))

  // 1. 运行中进程目录（最高优先，覆盖 env）
  for (const procPath of detectRunning()) {
    const resolved = deriveCodexBinaryFromProcessPath(procPath, pathExists, platform)
    if (resolved) {
      return { codexPath: resolved, source: 'running-process' }
    }
  }

  // 2. 显式环境变量
  const envPath = env.CODEX_CLI_PATH?.trim() || env.CODEX_CLI?.trim()
  if (envPath && pathExists(envPath)) {
    return { codexPath: envPath, source: 'env' }
  }

  // 3. Windows 商店版动态包目录
  if (platform === 'win32') {
    const p = pathLibFor('win32')
    for (const installDir of detectAppx()) {
      const candidates = [
        p.join(installDir, 'app', 'resources', 'codex.exe'),
        p.join(installDir, 'resources', 'codex.exe'),
      ]
      for (const candidate of candidates) {
        if (pathExists(candidate)) {
          return { codexPath: candidate, source: 'appx' }
        }
      }
    }
  }

  // 4. 平台默认安装目录
  for (const candidate of defaultCodexCandidates(platform, env)) {
    if (pathExists(candidate)) {
      return { codexPath: candidate, source: 'default-dir' }
    }
  }

  // 5. PATH 兜底
  const pathBin = detectPath()
  if (pathBin && pathExists(pathBin)) {
    return { codexPath: pathBin, source: 'path' }
  }

  throw new HarnessError(
    'construction',
    '未找到 Codex CLI 可执行文件。请先打开 Codex 桌面端后重试，或设置环境变量 CODEX_CLI_PATH 指向 codex 可执行路径。',
  )
}
