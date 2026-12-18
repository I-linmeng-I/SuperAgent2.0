import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const isWindows = process.platform === 'win32'
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

interface Speeds {
  official: number
  mirror: number
}

interface RunOptions extends Partial<Speeds> {
  npmFail?: boolean
}

interface Launcher {
  setup: (root: string) => Promise<void>
  run: (root: string, options?: RunOptions) => { status: number | null; output: string }
  log: (root: string) => Promise<string[]>
}

const PACKAGE_JSON = '{"name":"sa-launcher-test"}\n'
const PACKAGE_LOCK = '{"lockfileVersion":3,"packages":{}}\n'

const hashOf = (...parts: string[]): string => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest('hex')
}

const markerPath = (root: string): string => path.join(root, 'node_modules', '.superagent-deps-ok')

const envWithPath = (binDir: string, extra: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() !== 'path') env[key] = value
  }
  env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
  return { ...env, ...extra }
}

const makeRoot = async (): Promise<string> => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sa-launcher-'))
  roots.push(root)
  await fs.writeFile(path.join(root, 'package.json'), PACKAGE_JSON)
  await fs.writeFile(path.join(root, 'package-lock.json'), PACKAGE_LOCK)
  return root
}

const windowsLauncher: Launcher = {
  setup: async (root) => {
    await fs.copyFile(path.join(repoRoot, 'start(windows用户点击这个运行).bat'), path.join(root, 'start.bat'))
    const bin = path.join(root, 'bin')
    await fs.mkdir(bin)
    const writeCmd = (name: string, body: string) =>
      fs.writeFile(path.join(bin, name), body.replace(/\n/g, '\r\n'), 'utf8')
    await writeCmd(
      'npm.cmd',
      [
        '@echo off',
        'echo %*>>"%SA_NPM_LOG%"',
        'if /i "%1"=="ls" exit /b 0',
        'if /i "%1"=="install" (',
        '  if not exist node_modules mkdir node_modules',
        '  if defined SA_NPM_FAIL exit /b 1',
        '  exit /b 0',
        ')',
        'exit /b 0',
      ].join('\n'),
    )
    await writeCmd('git.cmd', '@echo off\nexit /b 0\n')
    await writeCmd('powershell.cmd', '@echo off\nexit /b 0\n')
    await writeCmd(
      'curl.cmd',
      [
        '@echo off',
        'set "SPD=%SA_CURL_OFFICIAL%"',
        'echo %* | findstr /i "npmmirror" >nul',
        'if not errorlevel 1 set "SPD=%SA_CURL_MIRROR%"',
        'if "%SPD%"=="0" (echo 000,0) else (echo 200,%SPD%)',
        'exit /b 0',
      ].join('\n'),
    )
  },
  run: (root, options = {}) => {
    const env = envWithPath(path.join(root, 'bin'), {
      SA_NPM_LOG: path.join(root, 'npm.log'),
      SA_CURL_OFFICIAL: String(options.official ?? 1000),
      SA_CURL_MIRROR: String(options.mirror ?? 1000),
    })
    if (options.npmFail) env.SA_NPM_FAIL = '1'
    const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${path.join(root, 'start.bat')}"`], {
      cwd: root,
      env,
      input: '',
      encoding: 'buffer',
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
    const decoder = new TextDecoder('gbk')
    return {
      status: result.status,
      output: `${decoder.decode(result.stdout ?? Buffer.alloc(0))}${decoder.decode(result.stderr ?? Buffer.alloc(0))}`,
    }
  },
  log: async (root) => readLog(root),
}

const posixLauncher: Launcher = {
  setup: async (root) => {
    await fs.copyFile(path.join(repoRoot, 'start.sh'), path.join(root, 'start.sh'))
    const bin = path.join(root, 'bin')
    await fs.mkdir(bin)
    const writeScript = async (name: string, lines: string[]) => {
      const file = path.join(bin, name)
      await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8')
      await fs.chmod(file, 0o755)
    }
    await writeScript('npm', [
      '#!/bin/sh',
      'echo "$*" >> "$SA_NPM_LOG"',
      'if [ "$1" = "ls" ]; then exit 0; fi',
      'if [ "$1" = "install" ]; then',
      '  mkdir -p node_modules',
      '  if [ -n "$SA_NPM_FAIL" ]; then exit 1; fi',
      'fi',
      'exit 0',
    ])
    await writeScript('git', ['#!/bin/sh', 'exit 0'])
    await writeScript('curl', [
      '#!/bin/sh',
      'url=""',
      'for arg in "$@"; do case "$arg" in http*) url="$arg" ;; esac; done',
      'speed="$SA_CURL_OFFICIAL"',
      'case "$url" in *npmmirror*) speed="$SA_CURL_MIRROR" ;; esac',
      'if [ "$speed" = "0" ]; then printf "000 0"; else printf "200 %s" "$speed"; fi',
      'exit 0',
    ])
  },
  run: (root, options = {}) => {
    const env = envWithPath(path.join(root, 'bin'), {
      SA_NPM_LOG: path.join(root, 'npm.log'),
      SA_CURL_OFFICIAL: String(options.official ?? 1000),
      SA_CURL_MIRROR: String(options.mirror ?? 1000),
    })
    if (options.npmFail) env.SA_NPM_FAIL = '1'
    const result = spawnSync('sh', [path.join(root, 'start.sh')], {
      cwd: root,
      env,
      input: '',
      encoding: 'utf8',
    })
    return {
      status: result.status,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    }
  },
  log: async (root) => readLog(root),
}

async function readLog(root: string): Promise<string[]> {
  try {
    const content = await fs.readFile(path.join(root, 'npm.log'), 'utf8')
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

const clearLog = async (root: string): Promise<void> => {
  await fs.rm(path.join(root, 'npm.log'), { force: true })
}

const launcher = isWindows ? windowsLauncher : posixLauncher

describe(`启动脚本（${isWindows ? 'Windows bat' : 'POSIX sh'}）依赖补装与镜像择优`, () => {
  it('npm ls 通过但缺少完成标记时重新安装，成功后标记存在且下次跳过', async () => {
    const root = await makeRoot()
    await launcher.setup(root)
    await fs.mkdir(path.join(root, 'node_modules'))

    const first = launcher.run(root)
    expect(first.status).toBe(0)
    const firstLog = await launcher.log(root)
    expect(firstLog.some((line) => line.startsWith('install '))).toBe(true)
    expect(await fs.readFile(markerPath(root), 'utf8')).toBe(hashOf(PACKAGE_JSON, PACKAGE_LOCK))

    await clearLog(root)
    const second = launcher.run(root)
    expect(second.status).toBe(0)
    const secondLog = await launcher.log(root)
    expect(secondLog.some((line) => line.startsWith('install '))).toBe(false)
    expect(secondLog.some((line) => line.startsWith('start'))).toBe(true)
  })

  it('package-lock.json 变化后旧标记失效并重新安装', async () => {
    const root = await makeRoot()
    await launcher.setup(root)
    expect(launcher.run(root).status).toBe(0)

    const nextLock = '{"lockfileVersion":3,"packages":{"node_modules/x":{}}}\n'
    await fs.writeFile(path.join(root, 'package-lock.json'), nextLock)
    await clearLog(root)

    const result = launcher.run(root)
    expect(result.status).toBe(0)
    expect((await launcher.log(root)).some((line) => line.startsWith('install '))).toBe(true)
    expect(await fs.readFile(markerPath(root), 'utf8')).toBe(hashOf(PACKAGE_JSON, nextLock))
  })

  it('npm install 失败时不留下完成标记，下次启动仍会补装', async () => {
    const root = await makeRoot()
    await launcher.setup(root)
    expect(launcher.run(root).status).toBe(0)

    const nextLock = '{"lockfileVersion":3,"packages":{"node_modules/y":{}}}\n'
    await fs.writeFile(path.join(root, 'package-lock.json'), nextLock)
    await clearLog(root)

    const failed = launcher.run(root, { npmFail: true })
    expect(failed.status).not.toBe(0)
    await expect(fs.access(markerPath(root))).rejects.toThrow()

    await clearLog(root)
    const retried = launcher.run(root)
    expect(retried.status).toBe(0)
    expect((await launcher.log(root)).some((line) => line.startsWith('install '))).toBe(true)
    expect(await fs.readFile(markerPath(root), 'utf8')).toBe(hashOf(PACKAGE_JSON, nextLock))
  })

  it('官方地址能通但国内镜像更快时走国内镜像', async () => {
    const root = await makeRoot()
    await launcher.setup(root)

    const result = launcher.run(root, { official: 1000, mirror: 5000 })
    expect(result.status).toBe(0)
    expect(result.output).toContain('国内镜像更快')
    const install = (await launcher.log(root)).find((line) => line.startsWith('install '))
    expect(install).toContain('--registry=https://registry.npmmirror.com/')
  })

  it('官方更快时保留官方；官方不通时切国内镜像', async () => {
    const officialRoot = await makeRoot()
    await launcher.setup(officialRoot)
    const officialRun = launcher.run(officialRoot, { official: 9000, mirror: 1000 })
    expect(officialRun.status).toBe(0)
    expect(officialRun.output).not.toContain('国内镜像更快')
    const officialInstall = (await launcher.log(officialRoot)).find((line) => line.startsWith('install '))
    expect(officialInstall).toContain('--registry=https://registry.npmjs.org/')

    const mirrorRoot = await makeRoot()
    await launcher.setup(mirrorRoot)
    const mirrorRun = launcher.run(mirrorRoot, { official: 0, mirror: 5000 })
    expect(mirrorRun.status).toBe(0)
    expect(mirrorRun.output).toContain('官方地址不通')
    const mirrorInstall = (await launcher.log(mirrorRoot)).find((line) => line.startsWith('install '))
    expect(mirrorInstall).toContain('--registry=https://registry.npmmirror.com/')
  })
})
