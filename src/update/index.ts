/**
 * 一键更新：检测（Release 最新 tag）→ 下载（源码归档）→ 安装并重启。
 *
 * 几条硬约定：
 * - **源先 GitHub，探测不通再 Gitee**（`tryGithub` 失败/超时才回退；GitHub 正常返回
 *   404 表示「还没发 Release」，不拿 Gitee 的旧版本冒充）。
 * - **不自己打包**：直接下 Release 自动生成的源码归档 zip（GitHub `zipball_url` /
 *   Gitee `archive/refs/tags/<tag>.zip`）。
 * - **不比对三段版本**：最新 tag 去掉 `v` 与「已安装 tag」字符串不同，就是有更新。
 * - **检查前、安装前都重新探测一次**；下载失败再试另一个源的同一 tag。
 * - 覆盖范围严格按 `paths.ts` 白名单，`data/`、`node_modules/`、`.git/` 永不碰。
 *
 * 发版方式与排错见 `docs/update.md`。
 */

import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import AdmZip from 'adm-zip'

import { UPDATE_MANAGED_PATHS, isUpdatablePath } from './paths.js'
import { MANIFEST_FILE, planRemovals, readReleaseManifest } from './release-manifest.js'
import {
  UPDATE_SOURCE,
  giteeArchiveUrl,
  giteeLatestReleaseApiUrl,
  githubArchiveUrl,
  githubLatestReleaseApiUrl,
  type UpdateSource,
} from './source.js'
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

/** 拉 Release 的超时：GitHub 慢的时候不能把面板卡住 */
const RELEASE_TIMEOUT_MS = 10_000

/** 自动检查的最小间隔：未登录的 GitHub / Gitee 都是 60 次/小时，面板反复刷新不该打光额度 */
const AUTO_CHECK_INTERVAL_MS = 60_000

const USER_AGENT = 'SuperAgent-Updater'

export type CleanCheck = { ok: true } | { ok: false; reason: string }

export interface UpdateServiceOptions {
  dataDir: string
  /** 安装目录；缺省按本文件位置推回源码树根 */
  installDir?: string
  /** 本机版本；缺省读安装目录的 `package.json` */
  currentVersion?: string
  /** 面板端口（更新器探活用） */
  panelPort: number
  /** 发布仓坐标；缺省 `UPDATE_SOURCE`，测试可换 */
  source?: UpdateSource
  fetchImpl?: typeof fetch
  now?: () => number
  /** 发现新 tag 时调用一次（飞书推送），同一个 tag 只推一次 */
  notify?: (view: UpdateView) => Promise<void> | void
  /** 拉起外部更新进程；缺省用当前 Node 跑 `apply.mjs` */
  launchUpdater?: (plan: ApplyPlan, planPath: string) => Promise<void>
  /** 关停服务并退出当前进程；缺省 `process.exit(0)` */
  exitProcess?: () => Promise<void>
  /** 覆盖前的安全检查；缺省：安装目录是 git 仓库且工作区脏就拒绝 */
  assertCleanInstall?: () => Promise<CleanCheck>
}

/** 落盘的小状态：已安装 tag、已通知 tag、GitHub 上见过的最新 tag */
export interface UpdateState {
  installedTag?: string
  notifiedTag?: string
  /**
   * GitHub 上见过的最新 tag。
   *
   * GitHub 暂时连不上、只能回退 Gitee 时，用它挡住「Gitee 记得更新，版本更旧」的降级：
   * Gitee 的 tag 和它不一致就不提供更新。
   */
  knownLatestTag?: string
}

export class UpdateService implements PanelUpdateController {
  private readonly dataDir: string
  private readonly installDir: string
  private readonly currentVersion: string
  private readonly source: UpdateSource
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number

  private phase: UpdatePhase = 'idle'
  private manifest: UpdateManifest | undefined
  private received = 0
  private total: number | undefined
  private error: string | undefined
  private errorStage: UpdateErrorStage | undefined
  private checkedAt: number | undefined
  private downloadVersion: string | undefined
  private installedTagValue: string | undefined
  private applying = false
  private abort: AbortController | undefined
  private downloadTask: Promise<void> | undefined
  private checkTask: Promise<UpdateView> | undefined

  constructor(private readonly options: UpdateServiceOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.installDir = path.resolve(options.installDir ?? DEFAULT_INSTALL_DIR)
    this.currentVersion = options.currentVersion ?? '0.0.0'
    this.source = options.source ?? UPDATE_SOURCE
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => Date.now())
  }

  view(): UpdateView {
    return {
      configured: true,
      current: this.currentVersion,
      ...(this.manifest ? { latest: this.manifest.version } : {}),
      available: this.manifest !== undefined,
      ...(this.manifest?.notes ? { notes: this.manifest.notes } : {}),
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

  async check(options: { force?: boolean } = {}): Promise<UpdateView> {
    if (this.checkTask) return this.checkTask
    if (this.phase === 'downloading' || this.phase === 'applying') return this.view()
    // 自动检查有 60 秒地板；手动点按钮带 force，永远真查。
    if (
      !options.force &&
      this.checkedAt !== undefined &&
      this.phase !== 'error' &&
      this.phase !== 'paused' &&
      this.now() - this.checkedAt < AUTO_CHECK_INTERVAL_MS
    ) {
      return this.view()
    }
    this.checkTask = this.runCheck().finally(() => {
      this.checkTask = undefined
    })
    return this.checkTask
  }

  async start(): Promise<UpdateView> {
    if (this.applying || this.phase === 'downloading') return this.view()
    // 上一段下载若还在收尾（暂停后立刻点继续），先等它彻底结束
    if (this.downloadTask) await this.downloadTask.catch(() => undefined)

    // 「安装之前 ping 一下」：重新探测源，GitHub 不通就换 Gitee
    const fresh = await this.resolveRelease()
    if (fresh === 'down') {
      this.fail('download', 'GitHub 和 Gitee 现在都连不上，稍后再试')
      return this.view()
    }
    if (!fresh) {
      this.fail('download', '两个源都没有可用的 Release')
      return this.view()
    }
    if (typeof fresh === 'object' && 'stale' in fresh) {
      this.fail(
        'download',
        `Gitee 上的版本落后于已知最新 ${fresh.stale}，GitHub 暂时连不上；稍后再试`,
      )
      return this.view()
    }
    if (this.manifest && this.manifest.version !== fresh.version) {
      // 检测之后源变了（例如 GitHub 掉线、Gitee 是另一个版本）：不偷偷换版本，要求重新检查
      this.manifest = undefined
      this.fail('download', '更新源在检测后换了一个版本（GitHub 不可用时会回退 Gitee），请重新检查')
      return this.view()
    }
    this.manifest = fresh
    if (fresh.version === (await this.installedTag())) {
      this.clearError()
      this.manifest = undefined
      this.phase = 'idle'
      return this.view()
    }

    const clean = await (this.options.assertCleanInstall ?? (() => assertCleanInstall(this.installDir)))()
    if (!clean.ok) {
      this.fail('download', clean.reason)
      return this.view()
    }

    this.clearError()
    this.downloadVersion = fresh.version
    this.received = 0
    this.total = undefined
    this.phase = 'downloading'
    const abort = new AbortController()
    this.abort = abort
    const task: Promise<void> = this.runDownload(fresh, abort)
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
  // 检测：GitHub 优先，探测不通再 Gitee
  // ---------------------------------------------------------------------------

  private async runCheck(): Promise<UpdateView> {
    this.phase = 'checking'
    try {
      const release = await this.resolveRelease()
      this.checkedAt = this.now()
      if (release === 'down') {
        this.manifest = undefined
        this.fail('check', 'GitHub 和 Gitee 现在都连不上')
        return this.view()
      }
      if (release && typeof release === 'object' && 'stale' in release) {
        this.manifest = undefined
        this.fail(
          'check',
          `Gitee 上的版本落后于已知最新 ${release.stale}，GitHub 暂时连不上；稍后再试（不提供降级）`,
        )
        return this.view()
      }
      if (!release) {
        this.manifest = undefined
        this.phase = 'idle'
        this.clearError()
        return this.view()
      }
      this.manifest = release
      const installed = await this.installedTag()
      const available = release.version !== installed
      if (!available) this.manifest = undefined
      this.clearError()
      this.phase = 'idle'
      if (available) await this.notifyOnce()
      return this.view()
    } catch (error: unknown) {
      this.fail('check', errorMessage(error))
      this.checkedAt = this.now()
      return this.view()
    }
  }

  /**
   * 解析最新 Release。
   *
   * - `UpdateManifest`：拿到了
   * - `undefined`：源可用，但没有 Release（或只有 prerelease）
   * - `'down'`：两个源都探测不通
   * - `{ stale }`：GitHub 不通，Gitee 的 tag 又落后于 GitHub 上见过的最新版本（不提供降级）
   */
  private async resolveRelease(): Promise<UpdateManifest | 'down' | { stale: string } | undefined> {
    const github = await this.tryGithub()
    if (github !== 'down') return github
    const gitee = await this.tryGitee()
    if (gitee && gitee !== 'down') {
      const state = await readUpdateState(this.dataDir)
      if (state.knownLatestTag && normalizeTag(state.knownLatestTag) !== gitee.version) {
        return { stale: state.knownLatestTag }
      }
    }
    return gitee
  }

  private async tryGithub(): Promise<UpdateManifest | 'down' | undefined> {
    let response: Response
    try {
      response = await this.fetchImpl(githubLatestReleaseApiUrl(this.source), {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': USER_AGENT,
          'cache-control': 'no-cache',
        },
        signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
      })
    } catch {
      // 网络不通 / 超时 / 被墙：交给 Gitee
      return 'down'
    }
    // 404 = 仓库在、但没发过 Release。这是「没有更新」，不是「源不可用」，
    // 不能拿 Gitee 上可能更旧的版本冒充新版本。
    if (response.status === 404) return undefined
    if (!response.ok) return 'down'
    let parsed: ParsedRelease
    try {
      parsed = parseGithubRelease(await response.json())
    } catch {
      return undefined
    }
    if (parsed.prerelease) return undefined
    // 记下 GitHub 见过的最新 tag：GitHub 掉线时用它判断 Gitee 是不是已经落后
    await writeUpdateState(this.dataDir, { knownLatestTag: parsed.tag }).catch(() => undefined)
    return {
      tag: parsed.tag,
      version: parsed.version,
      ...(parsed.notes ? { notes: parsed.notes } : {}),
      zipUrl: parsed.zipUrl ?? githubArchiveUrl(parsed.tag, this.source),
      fallbackZipUrl: giteeArchiveUrl(parsed.tag, this.source),
      source: 'github',
    }
  }

  private async tryGitee(): Promise<UpdateManifest | 'down' | undefined> {
    let response: Response
    try {
      response = await this.fetchImpl(giteeLatestReleaseApiUrl(this.source), {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
      })
    } catch {
      return 'down'
    }
    if (response.status === 404) return undefined
    if (!response.ok) return 'down'
    let parsed: ParsedRelease
    try {
      parsed = parseGiteeRelease(await response.json())
    } catch {
      return undefined
    }
    if (parsed.prerelease) return undefined
    return {
      tag: parsed.tag,
      version: parsed.version,
      ...(parsed.notes ? { notes: parsed.notes } : {}),
      zipUrl: parsed.zipUrl ?? giteeArchiveUrl(parsed.tag, this.source),
      fallbackZipUrl: githubArchiveUrl(parsed.tag, this.source),
      source: 'gitee',
    }
  }

  /** 同一个 tag 只推一次飞书：靠 `data/update/state.json` 记已通知 tag */
  private async notifyOnce(): Promise<void> {
    const manifest = this.manifest
    if (!manifest) return
    const state = await readUpdateState(this.dataDir)
    if (state.notifiedTag && normalizeTag(state.notifiedTag) === manifest.version) return
    try {
      await this.options.notify?.(this.view())
    } catch (error: unknown) {
      // 推送失败不挡检测：下一次检测会重试
      console.warn('[update] 飞书推送失败（忽略）', errorMessage(error))
      return
    }
    await writeUpdateState(this.dataDir, { notifiedTag: manifest.tag }).catch(() => undefined)
  }

  private async installedTag(): Promise<string> {
    if (this.installedTagValue === undefined) {
      const state = await readUpdateState(this.dataDir)
      this.installedTagValue = normalizeTag(state.installedTag ?? this.currentVersion)
    }
    return this.installedTagValue
  }

  // ---------------------------------------------------------------------------
  // 下载（源码归档；两个源都不支持断点，暂停后继续从头下）
  // ---------------------------------------------------------------------------

  private async runDownload(manifest: UpdateManifest, abort: AbortController): Promise<void> {
    const file = this.downloadFile(manifest.version)
    const candidates = [manifest.zipUrl, manifest.fallbackZipUrl].filter(
      (url): url is string => typeof url === 'string' && url.length > 0,
    )
    let lastError: unknown
    for (const [index, url] of candidates.entries()) {
      try {
        await this.downloadOne(url, file, abort)
        await this.apply(manifest, file)
        return
      } catch (error: unknown) {
        if (isAbortError(error)) throw error
        lastError = error
        // 主源下载失败：换另一个源的同一 tag 再试一次
        if (index === candidates.length - 1) break
        console.warn(`[update] 下载失败，换备用源：${errorMessage(error)}`)
        this.received = 0
        this.total = undefined
      }
    }
    await fs.rm(file, { force: true }).catch(() => undefined)
    throw lastError ?? new Error('下载失败')
  }

  private async downloadOne(url: string, file: string, abort: AbortController): Promise<void> {
    const target = assertHttpUrl(url)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const response = await this.fetchImpl(target, {
      headers: {
        accept: 'application/zip, application/octet-stream',
        'user-agent': USER_AGENT,
        'cache-control': 'no-cache',
      },
      signal: abort.signal,
    })
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
    this.received = 0
    const length = Number(response.headers.get('content-length') ?? '')
    this.total = Number.isFinite(length) && length > 0 ? length : undefined

    const handle = await fs.open(file, 'w')
    let paused = false
    try {
      const reader = response.body?.getReader()
      if (!reader) throw new Error('下载响应没有正文')
      for (;;) {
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
    if (paused) throw abortError()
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
      // 下载下来的归档坏了 / 解压失败：删掉，别让下一次继续用坏包
      await fs.rm(zipPath, { force: true }).catch(() => undefined)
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

    // Release 的源码归档外层还有一个根目录（`owner-repo-sha/` 或 `repo-tag/`），先剥掉。
    // 只剥「所有条目共用的唯一首段」，避免把 `src/` 这种正常目录当壳剥掉。
    const zip = new AdmZip(zipPath)
    const files = zip.getEntries().filter((entry) => !entry.isDirectory)
    const names = files.map((entry) => entry.entryName.replace(/\\/g, '/'))
    const roots = new Set(names.map((name) => name.split('/')[0] ?? ''))
    const stripRoot =
      roots.size === 1 && names.every((name) => name.includes('/')) ? `${[...roots][0]}/` : ''

    let extracted = 0
    for (const [index, entry] of files.entries()) {
      const name = names[index] ?? ''
      const relative = stripRoot && name.startsWith(stripRoot) ? name.slice(stripRoot.length) : name
      if (!isUpdatablePath(relative)) continue
      const target = path.join(stagedDir, relative)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, entry.getData())
      extracted += 1
    }
    if (extracted === 0) throw new Error('源码归档里没有可覆盖的文件，请检查 Release 的 tag')

    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(
      this.dataDir,
      'update',
      'backup',
      `${safeSegment(this.currentVersion)}-${safeSegment(manifest.version)}-${stamp}`,
    )
    await fs.mkdir(backupDir, { recursive: true })
    for (const rel of UPDATE_MANAGED_PATHS) await copyManaged(this.installDir, rel, backupDir)

    // 依赖有没有变看 lock 文件：只改了 package.json 的 version 不该重装一遍依赖
    const needsInstall = await dependenciesChanged(stagedDir, this.installDir)

    // 旧清单在安装目录、新清单随归档解压到了 stagedDir；两者都在才删「已消失」的托管文件
    const previousManifest = await readReleaseManifest(path.join(this.installDir, MANIFEST_FILE))
    const nextManifest = await readReleaseManifest(path.join(stagedDir, MANIFEST_FILE))
    const removedPaths = await planRemovals({
      installDir: this.installDir,
      stagedDir,
      ...(previousManifest ? { previous: previousManifest } : {}),
      ...(nextManifest ? { next: nextManifest } : {}),
    })

    const plan: ApplyPlan = {
      dataDir: this.dataDir,
      installDir: this.installDir,
      stagedDir,
      backupDir,
      zipPath,
      fromVersion: this.currentVersion,
      toVersion: manifest.version,
      toTag: manifest.tag,
      port: this.options.panelPort,
      pid: process.pid,
      needsInstall,
      removedPaths,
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
// 解析与纯函数（导出给测试）
// ---------------------------------------------------------------------------

export interface ParsedRelease {
  tag: string
  version: string
  notes?: string
  prerelease: boolean
  /** GitHub 用 zipball_url；Gitee 用归档附件（没有就按 tag 拼） */
  zipUrl?: string
  assets: Array<{ name: string; url: string }>
}

export async function readCurrentVersion(installDir: string): Promise<string> {
  try {
    const raw = await fs.readFile(path.join(installDir, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** tag 去掉前缀 `v` 后就是版本；不做三段比较 */
export function normalizeTag(value: string): string {
  return value.trim().replace(/^v/i, '')
}

export function parseGithubRelease(raw: unknown): ParsedRelease {
  const record = asRecord(raw, 'GitHub Release')
  const tag = stringField(record, 'tag_name')
  if (!tag) throw new Error('GitHub Release 缺少 tag_name')
  const body = typeof record.body === 'string' ? record.body.trim() : ''
  const zipUrl = typeof record.zipball_url === 'string' ? record.zipball_url.trim() : ''
  return {
    tag,
    version: normalizeTag(tag),
    ...(body ? { notes: truncate(body, 600) } : {}),
    prerelease: record.prerelease === true,
    ...(zipUrl ? { zipUrl } : {}),
    assets: readAssets(record.assets),
  }
}

export function parseGiteeRelease(raw: unknown): ParsedRelease {
  const record = asRecord(raw, 'Gitee Release')
  const tag = stringField(record, 'tag_name')
  if (!tag) throw new Error('Gitee Release 缺少 tag_name')
  const body = typeof record.body === 'string' ? record.body.trim() : ''
  const assets = readAssets(record.assets)
  const archive = pickGiteeArchive(assets)
  return {
    tag,
    version: normalizeTag(tag),
    ...(body ? { notes: truncate(body, 600) } : {}),
    prerelease: record.prerelease === true,
    ...(archive ? { zipUrl: archive } : {}),
    assets,
  }
}

/** Gitee 的源码归档附件：`.../archive/refs/tags/<tag>.zip` */
export function pickGiteeArchive(
  assets: readonly { name: string; url: string }[],
): string | undefined {
  return assets.find(
    (asset) => asset.url.includes('/archive/refs/tags/') && asset.name.toLowerCase().endsWith('.zip'),
  )?.url
}

/** 只认 http/https 的绝对下载地址 */
export function assertHttpUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`下载地址不合法：${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`下载地址必须是 http/https：${url.toString()}`)
  }
  return url.toString()
}

export async function readUpdateState(dataDir: string): Promise<UpdateState> {
  try {
    const raw = await fs.readFile(path.join(dataDir, 'update', 'state.json'), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>
    return {
      ...(typeof parsed.installedTag === 'string' && parsed.installedTag.trim()
        ? { installedTag: parsed.installedTag.trim() }
        : {}),
      ...(typeof parsed.notifiedTag === 'string' && parsed.notifiedTag.trim()
        ? { notifiedTag: parsed.notifiedTag.trim() }
        : {}),
      ...(typeof parsed.knownLatestTag === 'string' && parsed.knownLatestTag.trim()
        ? { knownLatestTag: parsed.knownLatestTag.trim() }
        : {}),
    }
  } catch {
    return {}
  }
}

export async function writeUpdateState(
  dataDir: string,
  patch: Partial<UpdateState>,
): Promise<void> {
  const state = { ...(await readUpdateState(dataDir)), ...patch }
  const dir = path.join(dataDir, 'update')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

function readAssets(raw: unknown): Array<{ name: string; url: string }> {
  if (!Array.isArray(raw)) return []
  const assets: Array<{ name: string; url: string }> = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const url = typeof item.browser_download_url === 'string' ? item.browser_download_url.trim() : ''
    if (name && url) assets.push({ name, url })
  }
  return assets
}

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 不是 JSON 对象`)
  }
  return raw as Record<string, unknown>
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`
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

async function dependenciesChanged(stagedDir: string, installDir: string): Promise<boolean> {
  const stagedLock = await readMaybe(path.join(stagedDir, 'package-lock.json'))
  const installLock = await readMaybe(path.join(installDir, 'package-lock.json'))
  if (stagedLock && installLock) return !stagedLock.equals(installLock)
  return filesDiffer(
    path.join(stagedDir, 'package.json'),
    path.join(installDir, 'package.json'),
  )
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

function abortError(): Error {
  const error = new Error('已暂停')
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
