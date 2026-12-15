import AdmZip from 'adm-zip'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createUpdateService } from '../../src/update/index.js'
import type { ApplyPlan, UpdateView } from '../../src/update/types.js'

const CURRENT = '0.12.13'
const NEXT = '0.13.0'
const GH_API = 'https://api.github.com/repos/I-linmeng-I/SuperAgent2.0/releases/latest'
const GT_API = 'https://gitee.com/api/v5/repos/I-linmeng-I/SuperAgent2.0/releases/latest'
const GH_ZIP = `https://api.github.com/repos/I-linmeng-I/SuperAgent2.0/zipball/v${NEXT}`
const GT_ZIP = `https://gitee.com/I-linmeng-I/SuperAgent2.0/archive/refs/tags/v${NEXT}.zip`
const ROOT = 'I-linmeng-I-SuperAgent2.0-abc123'
const LOCK = '{"lockfileVersion":3}\n'

type Mode = 'ok' | 'down' | '404' | '403'

class FakeSources {
  readonly requests: Array<{ kind: 'github-api' | 'gitee-api' | 'github-zip' | 'gitee-zip' }> = []
  github: Mode = 'ok'
  gitee: Mode = 'ok'
  githubTag = `v${NEXT}`
  giteeTag = `v${NEXT}`
  githubZipFails = false
  giteeHasArchiveAsset = true
  slow = false

  constructor(readonly zipBytes: Uint8Array) {}

  private zip(): Response {
    const headers = { 'content-length': String(this.zipBytes.length), 'content-type': 'application/zip' }
    if (!this.slow) return new Response(this.zipBytes, { status: 200, headers })
    const body = this.zipBytes
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const chunkSize = Math.max(1, Math.ceil(body.length / 5))
        for (let offset = 0; offset < body.length; offset += chunkSize) {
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
    return new Response(stream, { status: 200, headers })
  }

  fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input)
    if (url === GH_API) {
      this.requests.push({ kind: 'github-api' })
      if (this.github === 'down') throw new Error('github unreachable')
      if (this.github === '404') return new Response('{"message":"Not Found"}', { status: 404 })
      if (this.github === '403') return new Response('{"message":"rate limited"}', { status: 403 })
      return new Response(
        JSON.stringify({
          tag_name: this.githubTag,
          prerelease: false,
          body: 'GitHub 上的更新说明',
          zipball_url: GH_ZIP,
          assets: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === GT_API) {
      this.requests.push({ kind: 'gitee-api' })
      if (this.gitee === 'down') throw new Error('gitee unreachable')
      if (this.gitee === '404') return new Response('{"message":"Not Found"}', { status: 404 })
      if (this.gitee === '403') return new Response('{}', { status: 403 })
      return new Response(
        JSON.stringify({
          tag_name: this.giteeTag,
          prerelease: false,
          body: 'Gitee 上的更新说明',
          assets: this.giteeHasArchiveAsset
            ? [
                {
                  name: `${this.giteeTag}.zip`,
                  browser_download_url: `https://gitee.com/I-linmeng-I/SuperAgent2.0/archive/refs/tags/${this.giteeTag}.zip`,
                },
              ]
            : [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === GH_ZIP) {
      this.requests.push({ kind: 'github-zip' })
      if (this.githubZipFails) throw new Error('codeload blocked')
      return this.zip()
    }
    if (url === GT_ZIP) {
      this.requests.push({ kind: 'gitee-zip' })
      return this.zip()
    }
    throw new Error(`unexpected url ${url}`)
  }) as unknown as typeof fetch
}

function buildZip(options: { manifest?: Record<string, string> } = {}): {
  bytes: Uint8Array
  packageJson: string
} {
  const zip = new AdmZip()
  const packageJson = JSON.stringify({ name: 'superagent', version: NEXT })
  zip.addFile(`${ROOT}/src/index.ts`, Buffer.from('export const version = "0.13.0"\n'))
  zip.addFile(`${ROOT}/src/new.ts`, Buffer.from('brand new\n'))
  zip.addFile(`${ROOT}/package.json`, Buffer.from(packageJson))
  zip.addFile(`${ROOT}/package-lock.json`, Buffer.from(LOCK))
  zip.addFile(`${ROOT}/data/should-not-copy.txt`, Buffer.from('nope'))
  zip.addFile(`${ROOT}/README.md`, Buffer.from('# readme'))
  if (options.manifest) {
    zip.addFile(
      `${ROOT}/update-manifest.json`,
      Buffer.from(JSON.stringify({ files: options.manifest })),
    )
  }
  return { bytes: new Uint8Array(zip.toBuffer()), packageJson }
}

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

async function setup(): Promise<{ dataDir: string; installDir: string }> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sa-update-'))
  roots.push(root)
  const installDir = path.join(root, 'install')
  const dataDir = path.join(installDir, 'data')
  await fs.mkdir(path.join(installDir, 'src'), { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(
    path.join(installDir, 'package.json'),
    JSON.stringify({ name: 'superagent', version: CURRENT }),
  )
  await fs.writeFile(path.join(installDir, 'package-lock.json'), LOCK)
  await fs.writeFile(path.join(installDir, 'src', 'index.ts'), 'old code')
  return { dataDir, installDir }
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
  server: FakeSources,
  overrides: {
    notify?: (view: UpdateView) => Promise<void> | void
    launchUpdater?: (plan: ApplyPlan, planPath: string) => Promise<void>
    exitProcess?: () => Promise<void>
    fetchImpl?: typeof fetch
  } = {},
) {
  return createUpdateService({
    dataDir: dirs.dataDir,
    installDir: dirs.installDir,
    currentVersion: CURRENT,
    panelPort: 4321,
    fetchImpl: overrides.fetchImpl ?? server.fetch,
    now: () => Date.UTC(2026, 11, 15, 8, 0, 0),
    ...(overrides.notify ? { notify: overrides.notify } : {}),
    ...(overrides.launchUpdater ? { launchUpdater: overrides.launchUpdater } : {}),
    ...(overrides.exitProcess ? { exitProcess: overrides.exitProcess } : {}),
  })
}

describe('update/service', () => {
  it('reads the latest tag from GitHub and notifies Feishu once per tag', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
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
    expect(first.notes).toBe('GitHub 上的更新说明')
    expect(notified).toBe(1)
    // GitHub 正常时不碰 Gitee
    expect(server.requests.filter((request) => request.kind === 'gitee-api')).toHaveLength(0)

    await update.check({ force: true })
    expect(notified).toBe(1)

    const state = JSON.parse(
      await fs.readFile(path.join(dirs.dataDir, 'update', 'state.json'), 'utf8'),
    ) as { notifiedTag?: string }
    expect(state.notifiedTag).toBe(`v${NEXT}`)
  })

  it('treats the same tag as up to date (string equality, not semver)', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    await fs.mkdir(path.join(dirs.dataDir, 'update'), { recursive: true })
    await fs.writeFile(
      path.join(dirs.dataDir, 'update', 'state.json'),
      JSON.stringify({ installedTag: `v${NEXT}` }),
    )
    const update = await service(dirs, server)
    const view = await update.check()
    expect(view.available).toBe(false)
    expect(view.latest).toBeUndefined()
  })

  it('falls back to Gitee when GitHub is unreachable or rate-limited', async () => {
    for (const mode of ['down', '403'] as const) {
      const dirs = await setup()
      const server = new FakeSources(buildZip().bytes)
      server.github = mode
      server.giteeTag = `v${NEXT}`
      const update = await service(dirs, server)
      const view = await update.check()
      expect(view.available, mode).toBe(true)
      expect(view.latest).toBe(NEXT)
      expect(view.notes).toBe('Gitee 上的更新说明')
    }
  })

  it('does not fall back to Gitee when GitHub simply has no Release', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    server.github = '404'
    const update = await service(dirs, server)
    const view = await update.check()
    expect(view.available).toBe(false)
    expect(view.phase).toBe('idle')
    expect(server.requests.filter((request) => request.kind === 'gitee-api')).toHaveLength(0)
  })

  it('reports a check error when both providers are unreachable', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    server.github = 'down'
    server.gitee = 'down'
    const update = await service(dirs, server)
    const view = await update.check()
    expect(view.phase).toBe('error')
    expect(view.errorStage).toBe('check')
    expect(view.error).toMatch(/连不上/)
  })

  it('throttles automatic checks but honours forced checks', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    const update = await service(dirs, server)

    await update.check()
    await update.check()
    expect(server.requests.filter((request) => request.kind === 'github-api')).toHaveLength(1)

    await update.check({ force: true })
    expect(server.requests.filter((request) => request.kind === 'github-api')).toHaveLength(2)
  })

  it('downloads the source archive, strips its root folder and hands off to the updater', async () => {
    const zip = buildZip()
    const dirs = await setup()
    const server = new FakeSources(zip.bytes)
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
    expect(plan?.toTag).toBe(`v${NEXT}`)
    // package-lock 没变：不重装依赖
    expect(plan?.needsInstall).toBe(false)
    expect(planPath).toBeTruthy()

    // 归档外层的 `owner-repo-sha/` 被剥掉，白名单外的 data/ 被丢掉
    const staged = plan!.stagedDir
    expect(await fs.readFile(path.join(staged, 'src', 'index.ts'), 'utf8')).toContain('0.13.0')
    expect(await fs.readFile(path.join(staged, 'src', 'new.ts'), 'utf8')).toBe('brand new\n')
    await expect(fs.access(path.join(staged, 'data', 'should-not-copy.txt'))).rejects.toThrow()

    expect(await fs.readFile(path.join(plan!.backupDir, 'src', 'index.ts'), 'utf8')).toBe('old code')
    const updateDir = path.join(dirs.dataDir, 'update')
    await fs.access(path.join(updateDir, 'plan.json'))
    await fs.access(path.join(updateDir, `apply-${NEXT}.mjs`))
    expect(server.requests.some((request) => request.kind === 'github-zip')).toBe(true)
  })

  it('updates a git install through the same archive flow, even with uncommitted changes', async () => {
    const dirs = await setup()
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: dirs.installDir, stdio: 'ignore', windowsHide: true })
    git(['init', '-q'])
    git(['add', '-A'])
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'])
    await fs.writeFile(path.join(dirs.installDir, 'src', 'index.ts'), 'user local edit')

    const server = new FakeSources(buildZip().bytes)
    let exited = false
    const update = await service(dirs, server, {
      launchUpdater: async () => {},
      exitProcess: async () => {
        exited = true
      },
    })

    await update.check()
    const started = await update.start()
    // 有 .git、有未提交改动也照样开始下载，不提示提交 / 还原
    expect(started.phase).toBe('downloading')
    await waitFor(() => exited)
    expect(server.requests.some((request) => request.kind === 'github-zip')).toBe(true)
  })

  it('falls back to the Gitee archive when the GitHub download fails', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    server.githubZipFails = true
    let exited = false
    const update = await service(dirs, server, {
      launchUpdater: async () => {},
      exitProcess: async () => {
        exited = true
      },
    })
    await update.check()
    await update.start()
    await waitFor(() => exited)
    expect(server.requests.some((request) => request.kind === 'github-zip')).toBe(true)
    expect(server.requests.some((request) => request.kind === 'gitee-zip')).toBe(true)
  })

  it('uses Gitee as the main source when GitHub is down, and builds the archive url from the tag', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    server.github = 'down'
    server.giteeHasArchiveAsset = false
    let exited = false
    const update = await service(dirs, server, {
      launchUpdater: async () => {},
      exitProcess: async () => {
        exited = true
      },
    })
    await update.check()
    await update.start()
    await waitFor(() => exited)
    // 检查一次 + 安装前再探测一次（「安装之前 ping 一下」）
    expect(server.requests.filter((request) => request.kind === 'gitee-api')).toHaveLength(2)
    expect(server.requests.some((request) => request.kind === 'gitee-zip')).toBe(true)
  })

  it('refuses to install if the source switched to a different version after the check', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    const update = await service(dirs, server)
    await update.check()
    expect(update.view().latest).toBe(NEXT)

    // 检测后 GitHub 掉线，Gitee 还停在旧版本：拒绝安装，不偷偷降级
    server.github = 'down'
    server.giteeTag = 'v0.12.0'
    const view = await update.start()
    expect(view.phase).toBe('error')
    expect(view.error).toMatch(/落后|换了一个版本/)
  })

  it('does not offer a Gitee downgrade when Gitee lags behind the last GitHub tag', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    const update = await service(dirs, server)
    await update.check()
    expect(update.view().latest).toBe(NEXT)
    const stateAfter = JSON.parse(
      await fs.readFile(path.join(dirs.dataDir, 'update', 'state.json'), 'utf8'),
    ) as { knownLatestTag?: string }
    expect(stateAfter.knownLatestTag).toBe(`v${NEXT}`)

    server.github = 'down'
    server.giteeTag = 'v0.12.0'
    const view = await update.check({ force: true })
    expect(view.available).toBe(false)
    expect(view.phase).toBe('error')
    expect(view.error).toMatch(/落后/)
  })

  it('pauses mid-download and restarts from zero on resume (no Range support)', async () => {
    const dirs = await setup()
    const server = new FakeSources(buildZip().bytes)
    server.slow = true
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
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(update.view().received).toBe(partial)

    await update.start()
    expect(update.view().received).toBe(0)
    await waitFor(() => exited)
    expect(server.requests.filter((request) => request.kind === 'github-zip')).toHaveLength(2)
  })

  it('plans removal of managed files the new version dropped, but keeps user-modified ones', async () => {
    const dirs = await setup()
    const oldHash = createHash('sha256').update('old file').digest('hex')
    await fs.writeFile(path.join(dirs.installDir, 'src', 'old.ts'), 'old file')
    await fs.writeFile(path.join(dirs.installDir, 'src', 'user-edited.ts'), 'changed by user')
    await fs.writeFile(
      path.join(dirs.installDir, 'update-manifest.json'),
      JSON.stringify({
        files: {
          'src/old.ts': oldHash,
          'src/user-edited.ts': createHash('sha256').update('the original').digest('hex'),
        },
      }),
    )
    const zip = buildZip({ manifest: { 'src/new.ts': 'new-hash' } })
    const server = new FakeSources(zip.bytes)
    let plan: ApplyPlan | undefined
    let exited = false
    const update = await service(dirs, server, {
      launchUpdater: async (value) => {
        plan = value
      },
      exitProcess: async () => {
        exited = true
      },
    })

    await update.check()
    await update.start()
    await waitFor(() => exited)

    expect(plan?.removedPaths).toEqual(['src/old.ts'])
    await fs.access(path.join(plan!.stagedDir, 'update-manifest.json'))
  })
})
