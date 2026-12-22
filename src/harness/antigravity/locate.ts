/**
 * Antigravity CLI（`agy`）跨平台定位。
 *
 * 优先级（docs/harness-adapter-pitfalls.md §1）：
 * 1. 显式环境变量 `ANTIGRAVITY_CLI_PATH` / `AGY_CLI_PATH`；
 * 2. 平台默认安装目录（Windows `%LOCALAPPDATA%\agy\bin\agy.exe`、*nix `~/.local/bin/agy`）；
 * 3. `PATH` 兜底（`where agy` / `which agy`）。
 *
 * 延迟动态解析：client 构造期不写死路径，用户装好 CLI / 改好环境变量后直接重试即可生效。
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export interface AntigravityLaunchSpec {
  agyPath: string
  /** 追加在 agyPath 之后的固定参数（仅测试夹具用，例如 node + fake 脚本） */
  preArgs?: readonly string[]
  source: 'env' | 'default-dir' | 'path'
}

export interface ResolveAntigravityLaunchOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** 测试可注入文件存在判定 */
  pathExists?: (target: string) => boolean
  /** 测试可注入 PATH 查找结果 */
  detectPathBinary?: (env: NodeJS.ProcessEnv) => string | undefined
}

function agyBinary(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'agy.exe' : 'agy'
}

function pathLibFor(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix
}

function defaultInstallDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const p = pathLibFor(platform)
  const binName = agyBinary(platform)
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    return [
      ...(localAppData ? [p.join(localAppData, 'agy', 'bin', binName)] : []),
      p.join(home, 'AppData', 'Local', 'agy', 'bin', binName),
    ]
  }
  return [p.join(home, '.local', 'bin', binName), p.join(home, 'bin', binName)]
}

function detectPathBinary(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const name = agyBinary(platform)
    if (platform === 'win32') {
      const out = execFileSync('where.exe', [name], {
        encoding: 'utf8',
        timeout: 3_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, ...env } as NodeJS.ProcessEnv,
      })
      const first = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean)
      return first || undefined
    }
    const out = execFileSync('which', [name], { encoding: 'utf8', timeout: 2_000 })
    const first = out.trim().split(/\r?\n/)[0]?.trim()
    return first || undefined
  } catch {
    return undefined
  }
}

export function resolveAntigravityLaunch(
  options: ResolveAntigravityLaunchOptions = {},
): AntigravityLaunchSpec {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const pathExists = options.pathExists ?? existsSync

  const explicit = env.ANTIGRAVITY_CLI_PATH?.trim() || env.AGY_CLI_PATH?.trim()
  if (explicit) {
    return { agyPath: explicit, source: 'env' }
  }

  for (const candidate of defaultInstallDirs(platform, env)) {
    if (pathExists(candidate)) {
      return { agyPath: candidate, source: 'default-dir' }
    }
  }

  const fromPath = options.detectPathBinary?.(env) ?? detectPathBinary(platform, env)
  if (fromPath) {
    return { agyPath: fromPath, source: 'path' }
  }

  return { agyPath: agyBinary(platform), source: 'path' }
}

/** 未找到 CLI 时可操作的提示文案（拼进 construction 错误）。 */
export const ANTIGRAVITY_INSTALL_HINT =
  '未找到 Antigravity CLI（agy）。请先安装 Antigravity CLI（Windows 安装入口：https://antigravity.google/cli/install.ps1），' +
  '或在系统环境变量 / 启动脚本里设置 ANTIGRAVITY_CLI_PATH 指向 agy 可执行文件。'
