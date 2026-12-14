import AdmZip from 'adm-zip'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createUpdateService } from '../../src/update/index.js'
import type { ApplyPlan, UpdateView } from '../../src/update/types.js'

const CURRENT = '0.12.0'
const NEXT = '0.13.0'

class FakeServer {
  readonly manifestUrl = 'https://dl.example.com/superagent/latest.json'
  readonly requests: Array<{ range?: string }> = []
  constructor(
    readonly zipBytes: Uint8Array,
    private readonly options: { slow?: boolean; sha?: string; omitPackage?: boolean } = {},
  ) {}

  manifest(): Record<string, unknown> {
    return {
      version: NEXT,
      notes: '修了什么',
      package: {
        url: `superagent-${NEXT}.zip`,
        sha256: this.options.sha ?? sha256(this.zipBytes),
        ...(this.options.omitPackage ? {} : { size: this.zipBytes.length }),
      },
    }
  }

  fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url.endsWith('/latest.json')) {
      return new Response(JSON.stringify(this.manifest()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('.zip')) {
      const headers = new Headers(init?.headers)
      const range = headers.get('range') ?? undefined
      this.requests.push({ ...(range ? { range } : {}) })
      const start = range ? Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0) : 0
      const body = this.zipBytes.subarray(start)
      const status = start > 0 ? 206 : 200
      const responseHeaders = { 'content-length': String(body.length) }
      if (!this.options.slow) return new Response(body, { status, headers: responseHeaders })
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const chunkSize = Math.max(1, Math.ceil(body.length / 4))
          for (let offset = 0; offset < body.length; offset += chunkSize) {
            if (controller.desiredSize === null) break
            await new Promise((resolve) => setTimeout(resolve, 60))
            try {
              controller.enqueue(body.slice(offset, offset + chunkSize))
            } catch {
              break
            }
          }
          try {
            controller.close()
          } catch {
            /* 已被取消 */
          }
        },
      })
      return new Response(stream, { status, headers: responseHeaders })
    }
    throw new Error(`unexpected url ${url}`)
  }) as unknown as typeof fetch
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function buildZip(): { bytes: Uint8Array; packageJson: string } {
  const zip = new AdmZip()
  const packageJson = JSON.stringify({ name: 'superagent', version: NEXT })
  zip.addFile('src/index.ts', Buffer.from('export const version = "0.13.0"\n'))
  zip.addFile('package.json', Buffer.from(packageJson))
  zip.addFile('data/should-not-copy.txt', Buffer.from('nope'))
  return { bytes: new Uint8Array(zip.toBuffer()), packageJson }
}

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

async function setup(options: { packageJson?: string } = {}): Promise<{
  root: string
  dataDir: string
  installDir: string
}> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sa-update-'))
  roots.push(root)
  const installDir = path.join(root, 'install')
  const dataDir = path.join(installDir, 'data')
  await fs.mkdir(path.join(installDir, 'src'), { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(
    path.join(installDir, 'package.json'),
    options.packageJson ?? JSON.stringify({ name: 'superagent', version: CURRENT }),
  )
  await fs.writeFile(path.join(installDir, 'src', 'index.ts'), 'old code')
  return { root, dataDir, installDir }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() >= deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function service(
  dirs: { dataDir: string; installDir: string },
  server: FakeServer,
  overrides: {
    notify?: (view: UpdateView) => Promise<void> | void
    launchUpdater?: (plan: ApplyPlan, planPath: string) => Promise<void>
    exitProcess?: () => Promise<void>
    currentVersion?: string
  } = {},
) {
  return createUpdateService({
    dataDir: dirs.dataDir,
    installDir: dirs.installDir,
    currentVersion: overrides.currentVersion ?? CURRENT,
    panelPort: 4321,
    fetchImpl: server.fetch,
    resolveManifestUrl: async () => server.manifestUrl,
    assertCleanInstall: async () => ({ ok: true }),
    now: () => Date.UTC(2026, 11, 14, 12, 0, 0),
    ...(overrides.notify ? { notify: overrides.notify } : {}),
    ...(overrides.launchUpdater ? { launchUpdater: overrides.launchUpdater } : {}),
    ...(overrides.exitProcess ? { exitProcess: overrides.exitProcess } : {}),
  })
}

describe('update/service', () => {
  it('detects a newer version and notifies Feishu once per version', async () => {
    const dirs = await setup()
    const zip = buildZip()
    const server = new FakeServer(zip.bytes)
    let notified = 0
    const update = await service(dirs, server, {
      notify: () => {
        notified += 1
      },
    })

    const first = await update.check()
    expect(first.configured).toBe(true)
    expect(first.latest).toBe(NEXT)
    expect(first.available).toBe(true)
    expect(notified).toBe(1)

    await update.check()
    expect(notified).toBe(1)

    const stored = JSON.parse(
      await fs.readFile(path.join(dirs.dataDir, 'update', 'state.json'), 'utf8'),
    ) as { notifiedVersion?: string }
    expect(stored.notifiedVersion).toBe(NEXT)
  })

  it('does not offer an update when the server version is the same or older', async () => {
    const dirs = await setup()
    const zip = buildZip()
    const server = new FakeServer(zip.bytes)
    const update = await service(dirs, server, { currentVersion: NEXT })
    const view = await update.check()
    expect(view.available).toBe(false)
  })

  it('reports unconfigured when no manifest url is set', async () => {
    const dirs = await setup()
    const server = new FakeServer(buildZip().bytes)
    const update = await createUpdateService({
      dataDir: dirs.dataDir,
      installDir: dirs.installDir,
      currentVersion: CURRENT,
      panelPort: 4321,
      fetchImpl: server.fetch,
      resolveManifestUrl: async () => undefined,
    })
    const view = await update.check()
    expect(view.configured).toBe(false)
    expect(view.available).toBe(false)
  })

  it('downloads, verifies, stages, backs up and hands off to the updater', async () => {
    const zip = buildZip()
    const dirs = await setup({ packageJson: zip.packageJson })
    const server = new FakeServer(zip.bytes)
    let plan: ApplyPlan | undefined
    let planPath = ''
    let exited = false
    const update = await service(dirs, server, {
      launchUpdater: async (value, file) => {
        plan = value
        planPath = file
      },
      exitProcess: async () => {
        exited = true
      },
    })

    await update.check()
    await update.start()
    await waitFor(() => exited)

    expect(plan?.toVersion).toBe(NEXT)
    expect(plan?.needsInstall).toBe(false)
    expect(plan?.pid).toBe(process.pid)
    expect(planPath).toBeTruthy()

    // 只解压白名单内的文件：data/ 下的东西不能进暂存区
    const staged = plan!.stagedDir
    expect(await fs.readFile(path.join(staged, 'src', 'index.ts'), 'utf8')).toContain('0.13.0')
    await expect(fs.access(path.join(staged, 'data', 'should-not-copy.txt'))).rejects.toThrow()

    // 旧文件已备份（回滚依据）
    expect(await fs.readFile(path.join(plan!.backupDir, 'src', 'index.ts'), 'utf8')).toBe('old code')

    // 交给更新进程的脚本与计划都落盘了
    const updateDir = path.join(dirs.dataDir, 'update')
    await fs.access(path.join(updateDir, 'plan.json'))
    await fs.access(path.join(updateDir, `apply-${NEXT}.mjs`))
  })

  it('pauses mid-download and resumes from the partial file', async () => {
    const zip = buildZip()
    const dirs = await setup({ packageJson: zip.packageJson })
    const server = new FakeServer(zip.bytes, { slow: true })
    let exited = false
    const update = await service(dirs, server, {
      launchUpdater: async () => {},
      exitProcess: async () => {
        exited = true
      },
    })

    await update.check()
    await update.start()
    await waitFor(() => update.view().received > 0)
    update.pause()
    expect(update.view().phase).toBe('paused')
    const partial = update.view().received
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThan(zip.bytes.length)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(update.view().received).toBe(partial)

    await update.start()
    await waitFor(() => exited)
    // 续传走 Range
    expect(server.requests.some((request) => request.range !== undefined)).toBe(true)
  })

  it('marks a failed manifest fetch as a check error', async () => {
    const dirs = await setup()
    const update = await createUpdateService({
      dataDir: dirs.dataDir,
      installDir: dirs.installDir,
      currentVersion: CURRENT,
      panelPort: 4321,
      fetchImpl: (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
      resolveManifestUrl: async () => 'https://dl.example.com/superagent/latest.json',
    })
    const view = await update.check()
    expect(view.phase).toBe('error')
    expect(view.errorStage).toBe('check')
    expect(view.error).toContain('offline')
  })

  it('deletes the download and reports an error when sha256 mismatches', async () => {
    const zip = buildZip()
    const dirs = await setup({ packageJson: zip.packageJson })
    const server = new FakeServer(zip.bytes, { sha: 'b'.repeat(64) })
    const update = await service(dirs, server, {
      launchUpdater: async () => {
        throw new Error('不该走到安装')
      },
      exitProcess: async () => {},
    })

    await update.check()
    await update.start()
    await waitFor(() => update.view().phase === 'error')
    expect(update.view().error).toMatch(/sha256/)
    expect(update.view().errorStage).toBe('download')
    const downloadDir = path.join(dirs.dataDir, 'update', 'download')
    const files = await fs.readdir(downloadDir).catch(() => [] as string[])
    expect(files).toEqual([])
  })
})
