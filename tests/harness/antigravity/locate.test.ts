import { describe, expect, it } from 'vitest'

import {
  ANTIGRAVITY_INSTALL_HINT,
  resolveAntigravityLaunch,
} from '../../../src/harness/antigravity/locate.js'

describe('resolveAntigravityLaunch', () => {
  it('显式环境变量优先（ANTIGRAVITY_CLI_PATH > AGY_CLI_PATH）', () => {
    const launch = resolveAntigravityLaunch({
      platform: 'win32',
      env: {
        ANTIGRAVITY_CLI_PATH: 'D:\\Tools\\agy\\agy.exe',
        AGY_CLI_PATH: 'D:\\Other\\agy.exe',
        LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
      },
      pathExists: () => true,
      detectPathBinary: () => 'C:\\PATH\\agy.exe',
    })
    expect(launch).toEqual({ agyPath: 'D:\\Tools\\agy\\agy.exe', source: 'env' })

    const second = resolveAntigravityLaunch({
      platform: 'linux',
      env: { AGY_CLI_PATH: '/custom/agy' },
      pathExists: () => true,
      detectPathBinary: () => '/usr/bin/agy',
    })
    expect(second).toEqual({ agyPath: '/custom/agy', source: 'env' })
  })

  it('Windows 默认安装目录 %LOCALAPPDATA%\\agy\\bin\\agy.exe', () => {
    const expected = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe'
    const launch = resolveAntigravityLaunch({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      pathExists: (target) => target === expected,
      detectPathBinary: () => 'C:\\PATH\\agy.exe',
    })
    expect(launch).toEqual({ agyPath: expected, source: 'default-dir' })
  })

  it('非 Windows 默认目录 ~/.local/bin/agy', () => {
    const launch = resolveAntigravityLaunch({
      platform: 'darwin',
      env: { HOME: '/Users/u' },
      pathExists: (target) => target === '/Users/u/.local/bin/agy',
      detectPathBinary: () => '/opt/homebrew/bin/agy',
    })
    expect(launch).toEqual({ agyPath: '/Users/u/.local/bin/agy', source: 'default-dir' })
  })

  it('PATH 兜底；都找不到时给出命令名并带安装提示常量', () => {
    const fromPath = resolveAntigravityLaunch({
      platform: 'linux',
      env: { HOME: '/home/u' },
      pathExists: () => false,
      detectPathBinary: () => '/usr/local/bin/agy',
    })
    expect(fromPath).toEqual({ agyPath: '/usr/local/bin/agy', source: 'path' })

    const fallback = resolveAntigravityLaunch({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      pathExists: () => false,
      detectPathBinary: () => undefined,
    })
    expect(fallback).toEqual({ agyPath: 'agy.exe', source: 'path' })
    expect(ANTIGRAVITY_INSTALL_HINT).toContain('ANTIGRAVITY_CLI_PATH')
  })
})
