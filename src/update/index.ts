/**
 * 一键更新：检测（版本清单）→ 下载（可暂停 / 续传）→ 安装并重启。
 *
 * 设计取舍：
 * - **检测只看版本号**，不看 git 提交：解压安装的目录没有 `.git`，git fetch 在国内也不稳。
 * - **安装一律走整包 zip**：一份包跨平台，不维护增量；解压在进程内完成并严格按白名单过滤，
 *   覆盖与重启交给独立更新进程（`apply.mjs`），这样正在运行的代码和依赖不会自己覆盖自己。
 * - **下载完先落盘再退出**：下载失败时用户只是白等，不会停服。
 *
 * 服务器侧要放什么、清单怎么写，见 `docs/update.md`。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, existsSync, openSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import AdmZip from 'adm-zip'

import { UPDATE_MANAGED_PATHS, isUpdatablePath } from './paths.js'
import type {
  ApplyPlan,
  PanelUpdateController,
  UpdateErrorStage,
  UpdateManifest,
  UpdatePhase,
  UpdateView,
} from './types.js'

/** 从 `src/update/index.ts` 推回安装目录（程序源码树根） */
export const DEFAULT_INSTALL_DIR = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))

/** 面板默认等待多久算「清单拉取失败」 */
const MANIFEST_TIMEOUT_MS = 15_000

export type CleanCheck = { ok: true } | { ok: false; reason: string }

export interface UpdateServiceOptions {
  dataDir: string
  /** 安装目录；缺省按本文件位置推回源码树根 */
  installDir?: string
  /** 本机版本；缺省读安装目录的 `package.json` */
  currentVersion?: string
  /** 面板端口（更新器探活用） */
  panelPort: number
  fetchImpl?: typeof fetch
  now?: () => number
  /** 首次检测到某个新版本时调用一次（飞书推送），同一版本只推一次 */
  notify?: (view: UpdateView) => Promise<void> | void
  /** 拉起外部更新进程；缺省用当前 Node 跑 `apply.mjs` */
  launchUpdater?: (plan: ApplyPlan, planPath: string) => Promise<void>
  /** 关停服务并退出当前进程；缺省 `process.exit(0)` */
  exitProcess?: () => Promise<void>
  /** 读清单地址；缺省读 `data/config.json` 的 `update.manifestUrl` */
  resolveManifestUrl?: () => Promise<string | undefined>
  /** 覆盖前的安全检查；缺省：安装目录是 git 仓库且工作区脏就拒绝 */
  assertCleanInstall?: () => Promise<CleanCheck>
}

export class UpdateService implements PanelUpdateController {
  private readonly dataDir: string
  private readonly installDir: string
  private readonly currentVersion: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number

  private phase: UpdatePhase = 'idle'
  private manifest: UpdateManifest | undefined
  private manifestUrl: string | undefined
  private received = 0
  private total: number | undefined
  private error: string | undefined
  private errorStage: UpdateErrorStage | undefined
  private checkedAt: number | undefined
  private downloadVersion: string | undefined
  private notifiedVersion: string | undefined
  private notifiedLoaded = false
  private applying = false
  private abort: AbortController | undefined
  private downloadTask: Promise<void> | undefined
  private checkTask: Promise<UpdateView> | undefined

  constructor(private readonly options: UpdateServiceOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.installDir = path.resolve(options.installDir ?? DEFAULT_INSTALL_DIR)
    this.currentVersion = options.currentVersion ?? '0.0.0'
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => Date.now())
  }

  view(): UpdateView {
    return {
      configured: this.manifestUrl !== undefined,
      current: this.currentVersion,
      ...(this.manifest ? { latest: this.manifest.version } : {}),
      available:
        this.manifest !== undefined && compareVersions(this.manifest.version, this.currentVersion) > 0,
      ...(this.manifest?.notes ? { notes: this.manifest.notes } : {}),
      ...(this.manifest?.publishedAt ? { publishedAt: this.manifest.publishedAt } : {}),
      phase: this.phase,
      received: this.received,
      ...(this.total !== undefined ? { total: this.total } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.errorStage ? { errorStage: this.errorStage } : {}),
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
    }
  }

  private fail(stage: UpdateErrorStage, message: string): void {
    this.phase = 'error'
    this.error = message
    this.errorStage = stage
  }

  private clearError(): void {
    this.error = undefined
    this.errorStage = undefined
  }

  async check(): Promise<UpdateView> {
    if (this.checkTask) return this.checkTask
    this.checkTask = this.runCheck().finally(() => {
      this.checkTask = undefined
    })
    return this.checkTask
  }

  async start(): Promise<UpdateView> {
    if (this.applying || this.phase === 'downloading') return this.view()
    // 上一段下载若还在收尾（暂停后立刻点继续），先等它彻底结束，
    // 否则它的 finally 会把新的 AbortController 清掉。
    if (this.downloadTask) await this.downloadTask.catch(() => undefined)
    const manifest = this.manifest
    if (!manifest) {
      this.fail('download', '还没有检测到新版本，先点一次检查更新')
      return this.view()
    }
    if (!isUpdatablePackage(manifest)) {
      this.fail('download', '更新清单里的包校验信息不完整（缺 sha256）')
      return this.view()
    }
    const clean = await (this.options.assertCleanInstall ?? (() => assertCleanInstall(this.installDir)))()
    if (!clean.ok) {
      this.fail('download', clean.reason)
      return this.view()
    }
    this.clearError()
    this.downloadVersion = manifest.version
    const partial = await statSize(this.downloadFile(manifest.version))
    this.received = partial
    this.total = manifest.package.size ?? (partial > 0 ? undefined : this.total)
    this.phase = 'downloading'
    const abort = new AbortController()
    this.abort = abort
    const task: Promise<void> = this.runDownload(manifest, abort)
      .catch((error: unknown) => {
        if (isAbortError(error)) {
          this.phase = 'paused'
          return
        }
        this.fail('download', errorMessage(error))
      })
      .finally(() => {
        if (this.abort === abort) this.abort = undefined
        if (this.downloadTask === task) this.downloadTask = undefined
      })
    this.downloadTask = task
    return this.view()
  }

  pause(): UpdateView {
    if (this.phase === 'downloading') {
      this.phase = 'paused'
      this.abort?.abort()
    }
    return this.view()
  }

  // ---------------------------------------------------------------------------
  // 检测
  // ---------------------------------------------------------------------------

  private async runCheck(): Promise<UpdateView> {
    const busy = this.phase === 'downloading' || this.applying
    if (!busy) this.phase = 'checking'
    try {
      const url = await (
        this.options.resolveManifestUrl ?? (() => readConfiguredManifestUrl(this.dataDir))
      )()
      this.manifestUrl = url
      if (!url) {
        if (!busy) this.phase = 'idle'
        this.manifest = undefined
        this.clearError()
        return this.view()
      }
      const response = await this.fetchImpl(url, {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`更新清单返回 HTTP ${response.status}`)
      const manifest = parseManifest(await response.json())
      const changed = this.downloadVersion !== manifest.version
      this.manifest = manifest
      this.checkedAt = this.now()
      this.clearError()
      if (this.phase === 'paused' && changed) {
        this.phase = 'idle'
        this.received = 0
        this.total = undefined
      } else if (!busy && this.phase !== 'paused') {
        this.phase = 'idle'
      }
      if (compareVersions(manifest.version, this.currentVersion) > 0) await this.notifyOnce()
      return this.view()
    } catch (error: unknown) {
      if (!busy) this.fail('check', errorMessage(error))
      this.checkedAt = this.now()
      return this.view()
    }
  }

  /** 同一版本只推一次飞书：靠 `data/update/state.json` 记已通知版本 */
  private async notifyOnce(): Promise<void> {
    const manifest = this.manifest
    if (!manifest) return
    if (!this.notifiedLoaded) {
      this.notifiedLoaded = true
      this.notifiedVersion = await readNotifiedVersion(this.dataDir)
    }
    if (this.notifiedVersion === manifest.version) return
    this.notifiedVersion = manifest.version
    try {
      await this.options.notify?.(this.view())
    } catch (error: unknown) {
      // 推送失败不挡检测：下一次检测会重试（写盘在推送之后）
      this.notifiedVersion = undefined
      console.warn('[update] 飞书推送失败（忽略）', errorMessage(error))
      return
    }
    await writeNotifiedVersion(this.dataDir, manifest.version).catch(() => undefined)
  }

  // ---------------------------------------------------------------------------
  // 下载（可暂停 / 续传，下完自动安装）
  // ---------------------------------------------------------------------------

  private async runDownload(manifest: UpdateManifest, abort: AbortController): Promise<void> {
    const file = this.downloadFile(manifest.version)
    await fs.mkdir(path.dirname(file), { recursive: true })
    let offset = await statSize(file)
    if (manifest.package.size !== undefined && offset > manifest.package.size) {
      await fs.rm(file, { force: true })
      offset = 0
    }
    this.received = offset
    const base = this.manifestUrl
    if (!base) throw new Error('更新清单地址不见了，请重新检测')
    const target = resolvePackageUrl(manifest.package.url, base)
    const headers: Record<string, string> = {
      accept: 'application/octet-stream',
      'cache-control': 'no-cache',
    }
    if (offset > 0) headers.range = `bytes=${offset}-`
    let response = await this.fetchImpl(target, { headers, signal: abort.signal })
    if (response.status === 416) {
      // 服务器认为断点已越过末尾：文件是坏的，从头来
      await fs.rm(file, { force: true })
      offset = 0
      this.received = 0
      delete headers.range
      response = await this.fetchImpl(target, { headers, signal: abort.signal })
    }
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
    if (offset > 0 && response.status !== 206) {
      // 服务器不支持 Range：只能丢掉断点重下
      offset = 0
      this.received = 0
    }
    let total = manifest.package.size
    if (total === undefined) {
      const length = Number(response.headers.get('content-length') ?? '')
      if (Number.isFinite(length) && length > 0) total = offset + length
    }
    this.total = total

    const handle = await fs.open(file, offset > 0 ? 'a' : 'w')
    let paused = false
    try {
      const reader = response.body?.getReader()
      if (!reader) throw new Error('下载响应没有正文')
      for (;;) {
        // 暂停除了 abort 之外再看一眼状态：不同实现取消流的时机不一样，
        // 这里多一道保险，保证暂停后不再往文件里写。
        if (this.phase !== 'downloading') {
          paused = true
          await reader.cancel().catch(() => undefined)
          break
        }
        const { done, value } = await reader.read()
        if (this.phase !== 'downloading') {
          paused = true
          await reader.cancel().catch(() => undefined)
          break
        }
        if (done) break
        if (!value) continue
        await handle.write(Buffer.from(value))
        this.received += value.length
      }
    } finally {
      await handle.close()
    }
    if (paused) return

    const expected = manifest.package.sha256.trim().toLowerCase()
    const actual = await sha256File(file)
    if (actual !== expected) {
      await fs.rm(file, { force: true })
      this.received = 0
      throw new Error('下载包校验失败（sha256 不一致），已删除，请重试')
    }

    await this.apply(manifest, file)
  }

  // ---------------------------------------------------------------------------
  // 安装：解压 + 备份 + 交给外部更新进程，然后退出
  // ---------------------------------------------------------------------------

  private async apply(manifest: UpdateManifest, zipPath: string): Promise<void> {
    if (this.applying) return
    this.applying = true
    this.phase = 'applying'
    try {
      const { plan, planPath } = await this.prepareApply(manifest, zipPath)
      const launch = this.options.launchUpdater ?? ((p: ApplyPlan, file: string) => this.launchUpdater(p, file))
      await launch(plan, planPath)
      await (this.options.exitProcess ?? (() => exitForUpdate()))()
    } catch (error: unknown) {
      this.applying = false
      this.fail('apply', errorMessage(error))
    }
  }

  private async prepareApply(
    manifest: UpdateManifest,
    zipPath: string,
  ): Promise<{ plan: ApplyPlan; planPath: string }> {
    const stagedDir = path.join(this.dataDir, 'update', 'staged', safeSegment(manifest.version))
    await fs.rm(stagedDir, { recursive: true, force: true })
    await fs.mkdir(stagedDir, { recursive: true })

    const zip = new AdmZip(zipPath)
    let extracted = 0
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue
      const name = entry.entryName.replace(/\\/g, '/')
      if (!isUpdatablePath(name)) continue
      const target = path.join(stagedDir, name)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, entry.getData())
      extracted += 1
    }
    if (extracted === 0) throw new Error('更新包里没有可覆盖的文件，请检查打包内容')

    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(
      this.dataDir,
      'update',
      'backup',
      `${safeSegment(this.currentVersion)}-${safeSegment(manifest.version)}-${stamp}`,
    )
    await fs.mkdir(backupDir, { recursive: true })
    for (const rel of UPDATE_MANAGED_PATHS) await copyManaged(this.installDir, rel, backupDir)

    const needsInstall =
      (await filesDiffer(
        path.join(stagedDir, 'package.json'),
        path.join(this.installDir, 'package.json'),
      )) ||
      (await filesDiffer(
        path.join(stagedDir, 'package-lock.json'),
        path.join(this.installDir, 'package-lock.json'),
      ))

    const plan: ApplyPlan = {
      dataDir: this.dataDir,
      installDir: this.installDir,
      stagedDir,
      backupDir,
      zipPath,
      fromVersion: this.currentVersion,
      toVersion: manifest.version,
      port: this.options.panelPort,
      pid: process.pid,
      needsInstall,
    }
    const updateDir = path.join(this.dataDir, 'update')
    await fs.mkdir(updateDir, { recursive: true })
    const planPath = path.join(updateDir, 'plan.json')
    await fs.writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
    await fs.copyFile(this.applyScriptPath(), path.join(updateDir, `apply-${safeSegment(manifest.version)}.mjs`))
    return { plan, planPath }
  }

  private applyScriptPath(): string {
    return fileURLToPath(new URL('./apply.mjs', import.meta.url))
  }

  /** 默认更新进程：独立、脱离当前进程，日志落 `data/update/apply-<版本>.log` */
  private async launchUpdater(plan: ApplyPlan, planPath: string): Promise<void> {
    const script = path.join(this.dataDir, 'update', `apply-${safeSegment(plan.toVersion)}.mjs`)
    if (!existsSync(script)) throw new Error(`更新器脚本不存在：${script}`)
    const logFd = openSync(path.join(this.dataDir, 'update', `apply-${safeSegment(plan.toVersion)}.log`), 'a')
    try {
      const child = spawn(process.execPath, [script, planPath], {
        cwd: plan.installDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      })
      child.unref()
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('spawn', () => resolve())
      })
    } finally {
      closeSync(logFd)
    }
  }

  private downloadFile(version: string): string {
    return path.join(this.dataDir, 'update', 'download', `superagent-${safeSegment(version)}.zip`)
  }
}

/** 建服务：本机版本缺省从安装目录的 `package.json` 读 */
export async function createUpdateService(
  options: UpdateServiceOptions,
): Promise<UpdateService> {
  const installDir = path.resolve(options.installDir ?? DEFAULT_INSTALL_DIR)
  const currentVersion = options.currentVersion ?? (await readCurrentVersion(installDir))
  return new UpdateService({ ...options, installDir, currentVersion })
}

// ---------------------------------------------------------------------------
// 纯函数与小工具（导出给测试）
// ---------------------------------------------------------------------------

export async function readCurrentVersion(installDir: string): Promise<string> {
  try {
    const raw = await fs.readFile(path.join(installDir, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** 三段数字比较；解析不了的一律视为「不比对方新」，避免误报更新 */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a)
  const right = versionParts(b)
  if (!left || !right) return 0
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const x = left[index] ?? 0
    const y = right[index] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function versionParts(value: string): number[] | undefined {
  const matched = /^v?(\d+(?:\.\d+)*)/i.exec(value.trim())
  if (!matched?.[1]) return undefined
  return matched[1].split('.').map((part) => Number(part))
}

export function parseManifest(raw: unknown): UpdateManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('更新清单不是 JSON 对象')
  }
  const record = raw as Record<string, unknown>
  const version = typeof record.version === 'string' ? record.version.trim() : ''
  if (!version) throw new Error('更新清单缺少 version')
  const pkg = record.package
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new Error('更新清单缺少 package')
  }
  const fields = pkg as Record<string, unknown>
  const url = typeof fields.url === 'string' ? fields.url.trim() : ''
  if (!url) throw new Error('更新清单缺少 package.url')
  const sha256 = typeof fields.sha256 === 'string' ? fields.sha256.trim() : ''
  if (!/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new Error('更新清单的 package.sha256 必须是 64 位十六进制')
  }
  const size =
    typeof fields.size === 'number' && Number.isFinite(fields.size) && fields.size > 0
      ? fields.size
      : undefined
  const notes = typeof record.notes === 'string' ? record.notes.trim() : ''
  const publishedAt = typeof record.publishedAt === 'string' ? record.publishedAt.trim() : ''
  return {
    version,
    ...(notes ? { notes } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    package: { url, sha256, ...(size !== undefined ? { size } : {}) },
  }
}

/** 相对地址按清单地址解析；只认 http/https */
export function resolvePackageUrl(packageUrl: string, manifestUrl: string): string {
  let resolved: URL
  try {
    resolved = new URL(packageUrl, manifestUrl)
  } catch {
    throw new Error(`更新包地址不合法：${packageUrl}`)
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error(`更新包地址必须是 http/https：${resolved.toString()}`)
  }
  return resolved.toString()
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve())
  })
  return hash.digest('hex')
}

/** 读 `data/config.json` 的 `update.manifestUrl`；读不到 / 非 http(s) = 未配置 */
export async function readConfiguredManifestUrl(dataDir: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as { update?: { manifestUrl?: unknown } }
    const value = parsed.update?.manifestUrl
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) return undefined
    return trimmed
  } catch {
    return undefined
  }
}

async function assertCleanInstall(installDir: string): Promise<CleanCheck> {
  if (!existsSync(path.join(installDir, '.git'))) return { ok: true }
  const result = await new Promise<{ code: number | null; out: string; failed?: string }>((resolve) => {
    const child = spawn('git', ['-C', installDir, 'status', '--porcelain'], { windowsHide: true })
    let out = ''
    child.stdout?.on('data', (chunk) => {
      out += String(chunk)
    })
    child.once('error', (error) => resolve({ code: null, out: '', failed: error.message }))
    child.once('close', (code) => resolve({ code, out }))
  })
  // git 不可用就不拦：解压安装的用户本来就没有 .git，这条只是给开发机的保险
  if (result.failed || result.code !== 0) return { ok: true }
  if (result.out.trim()) {
    return {
      ok: false,
      reason: '安装目录是 git 仓库且有未提交的改动：面板更新会直接覆盖它们。请先提交 / 还原，或手动 git pull。',
    }
  }
  return { ok: true }
}

function exitForUpdate(): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      process.exit(0)
    }, 300)
    timer.unref?.()
    resolve()
  })
}

async function statSize(file: string): Promise<number> {
  try {
    const stat = await fs.stat(file)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

async function filesDiffer(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([readMaybe(a), readMaybe(b)])
  if (!left || !right) return left !== right
  return !left.equals(right)
}

async function readMaybe(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file)
  } catch {
    return undefined
  }
}

async function copyManaged(sourceRoot: string, relative: string, targetRoot: string): Promise<void> {
  const absolute = path.join(sourceRoot, relative)
  let stat
  try {
    stat = await fs.stat(absolute)
  } catch {
    return
  }
  if (stat.isDirectory()) {
    for (const entry of await fs.readdir(absolute)) {
      await copyManaged(sourceRoot, `${relative}/${entry}`, targetRoot)
    }
    return
  }
  if (!stat.isFile()) return
  const target = path.join(targetRoot, relative)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.copyFile(absolute, target)
}

function safeSegment(value: string): string {
  return value.replace(/[^0-9A-Za-z._-]/g, '-')
}

function isUpdatablePackage(manifest: UpdateManifest): boolean {
  return /^[0-9a-f]{64}$/i.test(manifest.package.sha256.trim())
}

async function readNotifiedVersion(dataDir: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(dataDir, 'update', 'state.json'), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as { notifiedVersion?: unknown }
    return typeof parsed.notifiedVersion === 'string' ? parsed.notifiedVersion : undefined
  } catch {
    return undefined
  }
}

async function writeNotifiedVersion(dataDir: string, version: string): Promise<void> {
  const dir = path.join(dataDir, 'update')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, 'state.json'),
    `${JSON.stringify({ notifiedVersion: version }, null, 2)}\n`,
    'utf8',
  )
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
