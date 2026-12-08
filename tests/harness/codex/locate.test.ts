import { describe, expect, it } from 'vitest'

import {
  deriveCodexBinaryFromProcessPath,
  resolveCodexLaunch,
} from '../../../src/harness/codex/locate.js'
import { expectHarnessError } from '../helpers.js'

describe('codex 跨平台动态定位', () => {
  it('优先从运行中进程目录解析，覆盖环境变量', () => {
    const runningBin = 'C:\\CustomCodex\\app\\resources\\codex.exe'
    const envBin = 'C:\\WrongEnv\\codex.exe'
    const existing = new Set([runningBin, envBin])

    const spec = resolveCodexLaunch({
      platform: 'win32',
      env: { CODEX_CLI_PATH: envBin },
      detectRunningProcessPaths: () => ['C:\\CustomCodex\\Codex.exe'],
      detectWindowsAppxDirs: () => [],
      detectPathBinary: () => undefined,
      pathExists: (p) => existing.has(p),
    })

    expect(spec).toEqual({ codexPath: runningBin, source: 'running-process' })
  })

  it('macOS .app 进程路径推导 Contents/Resources/codex', () => {
    const target = '/Applications/Codex.app/Contents/Resources/codex'
    const resolved = deriveCodexBinaryFromProcessPath(
      '/Applications/Codex.app/Contents/MacOS/Codex',
      (p) => p === target,
      'darwin',
    )
    expect(resolved).toBe(target)
  })

  it('无运行进程时按 env → appx → default-dir → path 顺序回退', () => {
    const appxBin = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_99\\app\\resources\\codex.exe'
    const fromAppx = resolveCodexLaunch({
      platform: 'win32',
      env: {},
      detectRunningProcessPaths: () => [],
      detectWindowsAppxDirs: () => ['C:\\Program Files\\WindowsApps\\OpenAI.Codex_99'],
      detectPathBinary: () => undefined,
      pathExists: (p) => p === appxBin,
    })
    expect(fromAppx).toEqual({ codexPath: appxBin, source: 'appx' })

    const pathBin = '/opt/custom/bin/codex'
    const fromPath = resolveCodexLaunch({
      platform: 'linux',
      env: {},
      detectRunningProcessPaths: () => [],
      detectPathBinary: () => pathBin,
      pathExists: (p) => p === pathBin,
    })
    expect(fromPath).toEqual({ codexPath: pathBin, source: 'path' })
  })

  it('全部找不到时抛出 construction 并给出可操作提示', () => {
    const err = expectHarnessError(
      () =>
        resolveCodexLaunch({
          platform: 'win32',
          env: {},
          detectRunningProcessPaths: () => [],
          detectWindowsAppxDirs: () => [],
          detectPathBinary: () => undefined,
          pathExists: () => false,
        }),
      'construction',
    )
    expect(err.message).toContain('CODEX_CLI_PATH')
  })
})
