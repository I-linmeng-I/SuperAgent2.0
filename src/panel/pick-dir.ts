/**
 * 系统「选择文件夹」对话框（跨平台，仅本机可用）。
 *
 * 为什么需要它：浏览器出于安全限制拿不到「文件夹的完整路径」，网页自带的文件选择控件
 * 只给文件、不给目录。面板后台服务就在用户本机，因此由它拉起系统自带的对话框，
 * 把选中的完整路径回传给页面。
 *
 * 平台命令：
 * - macOS：`osascript` 的 `choose folder`（系统自带，恒可用）
 * - Windows：PowerShell 的 `System.Windows.Forms.FolderBrowserDialog`（系统自带，恒可用）
 * - Linux：`zenity --file-selection --directory`，退回 `kdialog --getexistingdirectory`
 *   （两者都可能没装，探测不到就报不可用，前端退化手填）
 *
 * 硬边界：只调系统命令，不读任何配置、不写盘。是否允许调用由 `server.ts` 用回环地址判定。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

/** 对话框最长驻留时间；超时按失败处理（用户一直不关窗口时兜底） */
const DIALOG_TIMEOUT_MS = 30 * 60_000

export type DirPickResult = { ok: true; path: string } | { ok: false; cancelled: true }

export interface DirPickerStatus {
  available: boolean
  /** 归一化后的平台标识 */
  platform: 'macos' | 'windows' | 'linux' | 'other'
  /** 不可用原因（给前端提示用） */
  reason?: string
}

/** 一次对话框调用的命令描述（纯数据，便于单测） */
export interface DirPickerSpec {
  command: string
  args: string[]
  /** 解析 stdout：未选中（取消）返回 `null` */
  parse: (stdout: string) => string | null
  /**
   * 先解码原始 stdout 再交给 `parse`。
   *
   * Windows 用 base64(UTF-8)：PowerShell 的 stdout 走控制台代码页（中文系统上是 GBK），
   * 中文路径在子进程里就被替换成 `?`，之后无论怎么解码都救不回来 —— 只能走字节。
   */
  decodeStdout?: (raw: string) => string
  /** 非零退出码是否等价于「用户取消」（macOS / Linux 是；Windows 恒为 0） */
  cancelOnNonZero: boolean
}

export interface DirPickerDeps {
  platform?: NodeJS.Platform
  /** 判断 PATH 里是否有某个可执行文件（测试注入） */
  hasBinary?: (bin: string) => boolean
  /** 执行命令并取回 stdout / 退出码（测试注入，避免真的弹窗） */
  run?: (command: string, args: string[]) => Promise<{ stdout: string; code: number }>
}

/** 是否回环地址：目录选择只允许本机请求，否则会在服务器所在机器上弹窗 */
export function isLoopbackAddress(address: string | undefined | null): boolean {
  if (!address) return false
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address.startsWith('127.')
  )
}

/** 在 PATH 里找可执行文件（同步，只用于启动时探测一次） */
export function whichSync(bin: string, envPath = process.env.PATH ?? ''): boolean {
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      if (existsSync(path.join(dir, bin + ext))) return true
    }
  }
  return false
}

/** 探测当前平台是否支持系统目录选择 */
export function detectDirPicker(
  platform: NodeJS.Platform = process.platform,
  hasBinary: (bin: string) => boolean = whichSync,
): DirPickerStatus {
  if (platform === 'darwin') return { available: true, platform: 'macos' }
  if (platform === 'win32') return { available: true, platform: 'windows' }
  if (platform === 'linux') {
    if (hasBinary('zenity') || hasBinary('kdialog')) return { available: true, platform: 'linux' }
    return {
      available: false,
      platform: 'linux',
      reason: '未找到 zenity 或 kdialog，请手动填写路径',
    }
  }
  return {
    available: false,
    platform: 'other',
    reason: '当前系统不支持系统目录选择，请手动填写路径',
  }
}

/** AppleScript 字符串转义 */
function escapeAppleScript(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** PowerShell 单引号字符串转义（内部单引号写两遍） */
function escapePowerShell(value: string): string {
  return value.replace(/'/g, "''")
}

/** 去掉尾部分隔符；盘符根（`C:\`）与 `/` 原样保留 */
function normalizePickedPath(raw: string): string | null {
  const trimmed = raw.replace(/\r?\n$/, '').trim()
  if (!trimmed) return null
  if (/^[A-Za-z]:[\\/]$/.test(trimmed)) return trimmed
  if (trimmed === '/') return trimmed
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped || trimmed
}

const MAC_PROMPT = '选择项目仓库目录'
const LINUX_TITLE = '选择项目仓库目录'

function buildMacSpec(initialDir?: string): DirPickerSpec {
  const base = initialDir
    ? `choose folder with prompt "${MAC_PROMPT}" default location (POSIX file "${escapeAppleScript(initialDir)}")`
    : `choose folder with prompt "${MAC_PROMPT}"`
  return {
    command: 'osascript',
    args: ['-e', `POSIX path of (${base})`],
    parse: normalizePickedPath,
    cancelOnNonZero: true,
  }
}

/**
 * Windows 的路径以 base64(UTF-8) 回传。
 *
 * PowerShell 的 stdout 走控制台代码页：中文系统上是 GBK，路径里的非 ANSI 字符
 * 在这一步就被替换成 `?`（已实测：`D:\test_output\1_PDFsam_…（Ωk）` 回来是问号）。
 * 编码改成 UTF-8 也只在部分句柄下生效，所以干脆让脚本输出 `ToBase64String(...)`，
 * 由 Node 端按字节还原 —— 与代码页彻底无关。
 */
function decodeBase64Utf8(raw: string): string {
  const compact = raw.replace(/\s+/g, '')
  if (!compact) return ''
  // 脚本异常时可能吐明文：不是纯 base64 就原样交给 parse，别解出垃圾
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return raw
  return Buffer.from(compact, 'base64').toString('utf8')
}

function buildWindowsSpec(initialDir?: string): DirPickerSpec {
  // 优先用「现代文件浏览器」形态（OpenFileDialog 选文件夹的通行做法）：带面包屑、左侧
  // 侧栏、搜索框，比 FolderBrowserDialog 那棵老树直观得多（用户 2026-12-12 要求）。
  // 1x1 置顶窗体当 owner：不给 owner 时对话框会弹到浏览器窗口后面，用户以为「点了没反应」。
  const title = escapePowerShell(LINUX_TITLE)
  const placeholder = '选择这个文件夹'
  const lines = [
    'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.ShowInTaskbar = $false',
    '$owner.TopMost = $true',
    '$owner.FormBorderStyle = 0',
    '$owner.Width = 1',
    '$owner.Height = 1',
    '$owner.Show()',
    '$d = New-Object System.Windows.Forms.OpenFileDialog',
    `$d.Title = '${title}'`,
    '$d.ValidateNames = $false',
    '$d.CheckFileExists = $false',
    '$d.CheckPathExists = $true',
    `$d.FileName = '${placeholder}'`,
    `$d.Filter = '文件夹|*.${'none'}'`,
  ]
  if (initialDir) lines.push(`$d.InitialDirectory = '${escapePowerShell(initialDir)}'`)
  lines.push(
    "$p = ''",
    'if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $p = $d.FileName }',
    // 用户在某个文件夹里点了「打开」→ FileName 是「<该文件夹>\选择这个文件夹」，去掉末段
    "$picked = ''",
    'if ($p -and (Test-Path -LiteralPath $p -PathType Container)) { $picked = $p } elseif ($p) { $picked = Split-Path -Parent $p }',
    '$owner.Close()',
    // base64(UTF-8) 回传：绕开控制台代码页对中文路径的破坏
    '[Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($picked)))',
  )
  return {
    command: 'powershell',
    args: ['-NoProfile', '-STA', '-Command', lines.join('; ')],
    parse: normalizePickedPath,
    decodeStdout: decodeBase64Utf8,
    cancelOnNonZero: false,
  }
}

function buildZenitySpec(initialDir?: string): DirPickerSpec {
  const args = ['--file-selection', '--directory', '--title', LINUX_TITLE]
  if (initialDir) args.push(`--filename=${initialDir}${path.sep}`)
  return {
    command: 'zenity',
    args,
    parse: normalizePickedPath,
    cancelOnNonZero: true,
  }
}

function buildKdialogSpec(initialDir?: string): DirPickerSpec {
  return {
    command: 'kdialog',
    args: ['--getexistingdirectory', initialDir ?? '.', '--title', LINUX_TITLE],
    parse: normalizePickedPath,
    cancelOnNonZero: true,
  }
}

/** 按平台构造命令描述；不支持时返回 `null` */
export function buildDirPickerSpec(
  platform: NodeJS.Platform,
  initialDir?: string,
  hasBinary: (bin: string) => boolean = whichSync,
): DirPickerSpec | null {
  const dir = initialDir?.trim() || undefined
  if (platform === 'darwin') return buildMacSpec(dir)
  if (platform === 'win32') return buildWindowsSpec(dir)
  if (platform === 'linux') {
    if (hasBinary('zenity')) return buildZenitySpec(dir)
    if (hasBinary('kdialog')) return buildKdialogSpec(dir)
    return null
  }
  return null
}

/** 执行命令，区分「非零退出」与「真的起不来」 */
function runCommand(command: string, args: string[]): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: DIALOG_TIMEOUT_MS, maxBuffer: 1_000_000, windowsHide: true },
      (error, stdout) => {
        if (!error) {
          resolve({ stdout: String(stdout ?? ''), code: 0 })
          return
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean }
        if (err.killed) {
          reject(new Error('目录选择窗口超时或已终止'))
          return
        }
        // 非零退出码是数字；ENOENT / EACCES 之类是字符串，属于真的失败
        if (typeof err.code === 'number') {
          resolve({ stdout: String(stdout ?? ''), code: err.code })
          return
        }
        reject(error)
      },
    )
  })
}

/**
 * 拉起系统目录选择窗口。
 *
 * 返回值三态：选中（`ok: true` + `path`）、取消（`ok: false, cancelled: true`）、失败（抛错）。
 */
export async function pickDirectory(
  options: { initialDir?: string } = {},
  deps: DirPickerDeps = {},
): Promise<DirPickResult> {
  const platform = deps.platform ?? process.platform
  const hasBinary = deps.hasBinary ?? whichSync
  const run = deps.run ?? runCommand

  const status = detectDirPicker(platform, hasBinary)
  if (!status.available) throw new Error(status.reason ?? '系统目录选择不可用')

  const spec = buildDirPickerSpec(platform, options.initialDir, hasBinary)
  if (!spec) throw new Error(status.reason ?? '系统目录选择不可用')

  const { stdout, code } = await run(spec.command, spec.args)
  if (code !== 0) {
    if (spec.cancelOnNonZero) return { ok: false, cancelled: true }
    throw new Error(`目录选择失败（退出码 ${code}）`)
  }

  const decoded = spec.decodeStdout ? spec.decodeStdout(stdout) : stdout
  const picked = spec.parse(decoded)
  return picked ? { ok: true, path: picked } : { ok: false, cancelled: true }
}
