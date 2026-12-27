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

interface RunOptions {
  npm?: Speeds
  node?: Speeds
  git?: Speeds
  npmFail?: boolean
  mock?: boolean
  minimalPath?: boolean
}

interface SetupOptions {
  missingTools?: boolean
  darwin?: boolean
}

interface Launcher {
  setup: (root: string, options?: SetupOptions) => Promise<void>
  run: (root: string, options?: RunOptions) => { status: number | null; output: string }
  log: (root: string) => Promise<string[]>
  downloads: (root: string) => Promise<string[]>
}

const PACKAGE_JSON = '{"name":"sa-launcher-test"}\n'
const PACKAGE_LOCK = '{"lockfileVersion":3,"packages":{}}\n'

const hashOf = (...parts: string[]): string => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest('hex')
}

const markerPath = (root: string): string => path.join(root, 'node_modules', '.superagent-deps-ok')

const nodeFolder =
  process.platform === 'win32'
    ? `node-v24.24.0-win-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
    : `node-v24.24.0-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`

const envWithPath = (binDir: string, extra: Record<string, string>, basePath?: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() !== 'path') env[key] = value
  }
  env.PATH = `${binDir}${path.delimiter}${basePath ?? process.env.PATH ?? ''}`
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
  setup: async (root, options = {}) => {
    await fs.copyFile(path.join(repoRoot, 'start(windows用户点击这个运行).bat'), path.join(root, 'start.bat'))
    const bin = path.join(root, 'bin')
    await fs.mkdir(bin)
    const writeCmd = (name: string, body: string) =>
      fs.writeFile(path.join(bin, name), body.replace(/\n/g, '\r\n'), 'utf8')
    const npmStub = [
      '@echo off',
      'echo %*>>"%SA_NPM_LOG%"',
      'if /i "%1"=="ls" exit /b 0',
      'if /i "%1"=="install" (',
      '  if not exist node_modules mkdir node_modules',
      '  if defined SA_NPM_FAIL exit /b 1',
      '  exit /b 0',
      ')',
      'exit /b 0',
    ]
    await writeCmd('npm.cmd', npmStub.join('\n'))
    await writeCmd('npm-runtime.cmd', npmStub.join('\n'))
    if (!options.missingTools) await writeCmd('git.cmd', '@echo off\nexit /b 0\n')
    await writeCmd(
      'powershell.cmd',
      [
        '@echo off',
        'echo %* | findstr /i "Expand-Archive" >nul',
        'if errorlevel 1 exit /b 0',
        'set "DEST="',
        'for /f "tokens=4 delims=\'" %%D in ("%*") do set "DEST=%%D"',
        'if not defined DEST exit /b 0',
        'echo "%DEST%" | findstr /i /c:"\\node" >nul',
        'if not errorlevel 1 (',
        '  mkdir "%DEST%\\%SA_NODE_FOLDER%" >nul 2>nul',
        '  copy /Y "%SA_REAL_NODE%" "%DEST%\\%SA_NODE_FOLDER%\\node.exe" >nul',
        '  copy /Y "%SA_RUNTIME_NPM_STUB%" "%DEST%\\%SA_NODE_FOLDER%\\npm.cmd" >nul',
        '  exit /b 0',
        ')',
        'echo "%DEST%" | findstr /i /c:"\\git" >nul',
        'if not errorlevel 1 (',
        '  mkdir "%DEST%\\cmd" >nul 2>nul',
        '  copy /Y "%SA_REAL_NODE%" "%DEST%\\cmd\\git.exe" >nul',
        '  exit /b 0',
        ')',
        'exit /b 0',
      ].join('\n'),
    )
    await writeCmd(
      'curl.cmd',
      [
        '@echo off',
        'echo %* | findstr /i "http_code" >nul',
        'if not errorlevel 1 goto speedMode',
        'echo %*>>"%SA_DOWNLOAD_LOG%"',
        'set "OUT="',
        ':outLoop',
        'if "%~1"=="" goto outDone',
        'if /i "%~1"=="-o" (',
        '  set "OUT=%~2"',
        '  shift',
        ')',
        'shift',
        'goto outLoop',
        ':outDone',
        'if not defined OUT exit /b 0',
        'if /i "%OUT%"=="NUL" exit /b 0',
        'echo fake>"%OUT%"',
        'exit /b 0',
        ':speedMode',
        'echo %* | findstr /i "npmmirror" >nul',
        'if not errorlevel 1 goto mirrorSpeed',
        'echo %* | findstr /i "nodejs.org" >nul',
        'if not errorlevel 1 (set "SPD=%SA_NODE_OFFICIAL%" & goto speedChosen)',
        'echo %* | findstr /i "git-for-windows" >nul',
        'if not errorlevel 1 (set "SPD=%SA_GIT_OFFICIAL%" & goto speedChosen)',
        'set "SPD=%SA_NPM_OFFICIAL%"',
        'goto speedChosen',
        ':mirrorSpeed',
        'echo %* | findstr /i "binary/node" >nul',
        'if not errorlevel 1 (set "SPD=%SA_NODE_MIRROR%" & goto speedChosen)',
        'echo %* | findstr /i "git-for-windows" >nul',
        'if not errorlevel 1 (set "SPD=%SA_GIT_MIRROR%" & goto speedChosen)',
        'set "SPD=%SA_NPM_MIRROR%"',
        ':speedChosen',
        'if "%SPD%"=="0" (echo 000,0) else (echo 200,%SPD%)',
        'exit /b 0',
      ].join('\n'),
    )
  },
  run: (root, options = {}) => {
    const npm = options.npm ?? { official: 1000, mirror: 1000 }
    const node = options.node ?? { official: 1000, mirror: 1000 }
    const git = options.git ?? { official: 1000, mirror: 1000 }
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    const basePath = options.minimalPath ? `${systemRoot}\\System32;${systemRoot}` : undefined
    const env = envWithPath(
      path.join(root, 'bin'),
      {
        SA_NPM_LOG: path.join(root, 'npm.log'),
        SA_DOWNLOAD_LOG: path.join(root, 'download.log'),
        SA_NPM_OFFICIAL: String(npm.official),
        SA_NPM_MIRROR: String(npm.mirror),
        SA_NODE_OFFICIAL: String(node.official),
        SA_NODE_MIRROR: String(node.mirror),
        SA_GIT_OFFICIAL: String(git.official),
        SA_GIT_MIRROR: String(git.mirror),
        SA_REAL_NODE: process.execPath,
        SA_RUNTIME_NPM_STUB: path.join(root, 'bin', 'npm-runtime.cmd'),
        SA_NODE_FOLDER: nodeFolder,
      },
      basePath,
    )
    if (options.npmFail) env.SA_NPM_FAIL = '1'
    const args = ['/d', '/s', '/c', `"${path.join(root, 'start.bat')}"${options.mock ? ' -mock' : ''}`]
    const result = spawnSync('cmd.exe', args, {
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
  downloads: async (root) => readDownloadLog(root),
}

const posixLauncher: Launcher = {
  setup: async (root, options = {}) => {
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
    await writeScript('git', ['#!/bin/sh', options.missingTools ? 'exit 1' : 'exit 0'])
    if (options.darwin) {
      await writeScript('uname', ['#!/bin/sh', 'echo Darwin'])
      await writeScript('xattr', ['#!/bin/sh', 'echo "$*" >> "$SA_XATTR_LOG"', 'exit 0'])
    }
    if (options.missingTools) {
      await writeScript('node', ['#!/bin/sh', 'exit 1'])
      await writeScript('cc', ['#!/bin/sh', 'exit 0'])
      await writeScript('tar', [
        '#!/bin/sh',
        'dest=""',
        'prev=""',
        'for arg in "$@"; do',
        '  if [ "$prev" = "-C" ]; then dest="$arg"; fi',
        '  prev="$arg"',
        'done',
        '[ -n "$dest" ] || exit 0',
        'bin="$(dirname "$0")"',
        'case "$dest" in',
        '  */git-src) mkdir -p "$dest/git-2.56.1" ;;',
        '  */node)',
        '    mkdir -p "$dest/$SA_TEST_NODE_FOLDER/bin"',
        '    cp "$bin/runtime-node" "$dest/$SA_TEST_NODE_FOLDER/bin/node"',
        '    cp "$bin/npm" "$dest/$SA_TEST_NODE_FOLDER/bin/npm"',
        '    chmod +x "$dest/$SA_TEST_NODE_FOLDER/bin/node" "$dest/$SA_TEST_NODE_FOLDER/bin/npm"',
        '    ;;',
        'esac',
        'exit 0',
      ])
      await writeScript('runtime-node', [
        '#!/bin/sh',
        'if [ "$1" = "-e" ]; then',
        '  case "$2" in',
        '    *process.versions.node*) exit 0 ;;',
        '  esac',
        'fi',
        'exit 0',
      ])
      await writeScript('make', [
        '#!/bin/sh',
        'prefix=""',
        'for arg in "$@"; do case "$arg" in prefix=*) prefix="${arg#prefix=}" ;; esac; done',
        'if [ -n "$prefix" ]; then',
        '  mkdir -p "$prefix/bin"',
        '  printf "#!/bin/sh\\nexit 0\\n" > "$prefix/bin/git"',
        '  chmod +x "$prefix/bin/git"',
        'fi',
        'exit 0',
      ])
    }
    await writeScript('curl', [
      '#!/bin/sh',
      'out=""',
      'url=""',
      'speed_mode=0',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -w) speed_mode=1; shift ;;',
      '    -o) out="$2"; shift 2 ;;',
      '    http*) url="$1"; shift ;;',
      '    *) shift ;;',
      '  esac',
      'done',
      'if [ "$speed_mode" = "0" ]; then',
      '  printf "%s\\n" "$url" >> "$SA_DOWNLOAD_LOG"',
      '  if [ -n "$out" ] && [ "$out" != "/dev/null" ]; then printf "fake" > "$out"; fi',
      '  exit 0',
      'fi',
      'speed="$SA_NPM_OFFICIAL"',
      'case "$url" in',
      '  *npmmirror.com/-/binary/node*) speed="$SA_NODE_MIRROR" ;;',
      '  *gitee.com/mirrors/git*) speed="$SA_GIT_MIRROR" ;;',
      '  *npmmirror.com*) speed="$SA_NPM_MIRROR" ;;',
      '  *nodejs.org*) speed="$SA_NODE_OFFICIAL" ;;',
      '  *github.com/git/*|*git-scm.com*) speed="$SA_GIT_OFFICIAL" ;;',
      'esac',
      'if [ "$speed" = "0" ]; then printf "000 0"; else printf "200 %s" "$speed"; fi',
      'exit 0',
    ])
  },
  run: (root, options = {}) => {
    const npm = options.npm ?? { official: 1000, mirror: 1000 }
    const node = options.node ?? { official: 1000, mirror: 1000 }
    const git = options.git ?? { official: 1000, mirror: 1000 }
    const env = envWithPath(path.join(root, 'bin'), {
      SA_NPM_LOG: path.join(root, 'npm.log'),
      SA_DOWNLOAD_LOG: path.join(root, 'download.log'),
      SA_XATTR_LOG: path.join(root, 'xattr.log'),
      SA_NPM_OFFICIAL: String(npm.official),
      SA_NPM_MIRROR: String(npm.mirror),
      SA_NODE_OFFICIAL: String(node.official),
      SA_NODE_MIRROR: String(node.mirror),
      SA_GIT_OFFICIAL: String(git.official),
      SA_GIT_MIRROR: String(git.mirror),
      SA_TEST_NODE_FOLDER: nodeFolder,
    })
    if (options.npmFail) env.SA_NPM_FAIL = '1'
    const args = [path.join(root, 'start.sh'), ...(options.mock ? ['-mock'] : [])]
    const result = spawnSync('sh', args, {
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
  downloads: async (root) => readDownloadLog(root),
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

async function readDownloadLog(root: string): Promise<string[]> {
  try {
    const content = await fs.readFile(path.join(root, 'download.log'), 'utf8')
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

    const result = launcher.run(root, { npm: { official: 1000, mirror: 5000 } })
    expect(result.status).toBe(0)
    expect(result.output).toContain('国内镜像更快')
    const install = (await launcher.log(root)).find((line) => line.startsWith('install '))
    expect(install).toContain('--registry=https://registry.npmmirror.com/')
  })

  it('官方更快时保留官方；官方不通时切国内镜像', async () => {
    const officialRoot = await makeRoot()
    await launcher.setup(officialRoot)
    const officialRun = launcher.run(officialRoot, { npm: { official: 9000, mirror: 1000 } })
    expect(officialRun.status).toBe(0)
    expect(officialRun.output).not.toContain('国内镜像更快')
    const officialInstall = (await launcher.log(officialRoot)).find((line) => line.startsWith('install '))
    expect(officialInstall).toContain('--registry=https://registry.npmjs.org/')

    const mirrorRoot = await makeRoot()
    await launcher.setup(mirrorRoot)
    const mirrorRun = launcher.run(mirrorRoot, { npm: { official: 0, mirror: 5000 } })
    expect(mirrorRun.status).toBe(0)
    expect(mirrorRun.output).toContain('官方地址不通')
    const mirrorInstall = (await launcher.log(mirrorRoot)).find((line) => line.startsWith('install '))
    expect(mirrorInstall).toContain('--registry=https://registry.npmmirror.com/')
  })

  it('Git 与 Node 同样按实测速度选源，不默认直连官方', async () => {
    const root = await makeRoot()
    await launcher.setup(root)
    const result = launcher.run(root, {
      mock: true,
      git: { official: 9000, mirror: 1000 },
      node: { official: 1000, mirror: 5000 },
      npm: { official: 0, mirror: 5000 },
    })
    expect(result.status).toBe(0)
    const officialGit = isWindows ? 'https://git-scm.com/download/win' : 'https://git-scm.com/downloads'
    expect(result.output).toContain(`下载地址：${officialGit}`)
    expect(result.output).not.toContain('git-for-windows/')
    expect(result.output).toContain('下载地址：https://registry.npmmirror.com/-/binary/node/（国内镜像更快，已自动切换）')
    expect(result.output).toContain('从这里取包：https://registry.npmmirror.com/（官方地址不通，已自动换国内镜像）')
  })

  it('Git 与 Node 真正从测速选中的下载源下载并安装到本地运行时', async () => {
    const root = await makeRoot()
    await launcher.setup(root, { missingTools: true })
    const result = launcher.run(root, {
      minimalPath: true,
      git: { official: 9000, mirror: 1000 },
      node: { official: 1000, mirror: 5000 },
      npm: { official: 9000, mirror: 1000 },
    })
    expect(result.status).toBe(0)

    const downloads = await launcher.downloads(root)
    const gitDownload = downloads.find((line) => /MinGit|github\.com\/git\/git/.test(line))
    expect(gitDownload).toBeDefined()
    expect(gitDownload).toContain('github.com')
    expect(gitDownload).not.toContain('npmmirror.com')
    expect(gitDownload).not.toContain('gitee.com')

    const nodeDownload = downloads.find((line) => line.includes('node-v24.24.0-'))
    expect(nodeDownload).toBeDefined()
    expect(nodeDownload).toContain('registry.npmmirror.com/-/binary/node/')

    const runtimeGit = isWindows ? '.runtime/git/cmd/git.exe' : '.runtime/git/bin/git'
    const runtimeNode = isWindows
      ? `.runtime/node/${nodeFolder}/node.exe`
      : `.runtime/node/${nodeFolder}/bin/node`
    await expect(fs.access(path.join(root, runtimeGit))).resolves.toBeUndefined()
    await expect(fs.access(path.join(root, runtimeNode))).resolves.toBeUndefined()
  })

  it.skipIf(isWindows)('macOS 启动时先清掉 com.apple.quarantine 隔离属性', async () => {
    const root = await makeRoot()
    await launcher.setup(root, { darwin: true })
    const result = launcher.run(root, { mock: true })
    expect(result.status).toBe(0)
    const log = await fs.readFile(path.join(root, 'xattr.log'), 'utf8')
    expect(log).toMatch(/-dr com\.apple\.quarantine .*sa-launcher-/)
  })
})
