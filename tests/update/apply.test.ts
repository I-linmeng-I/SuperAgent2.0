import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

type ApplyModule = {
  applyPlan: (plan: Record<string, unknown>, deps?: Record<string, unknown>) => Promise<{ status: string }>
  copyTree: (staged: string, install: string) => Promise<string[]>
  runNpmInstall: (installDir: string, log?: (line: string) => void, timeoutMs?: number) => Promise<void>
}
const loadApply = async (): Promise<ApplyModule> =>
  (await import('../../src/update/apply.mjs')) as unknown as ApplyModule

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
}

async function setup(): Promise<{ plan: Record<string, unknown>; root: string }> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sa-apply-'))
  roots.push(root)
  const installDir = path.join(root, 'install')
  const dataDir = path.join(installDir, 'data')
  const stagedDir = path.join(dataDir, 'update', 'staged', '0.13.0')
  const backupDir = path.join(dataDir, 'update', 'backup', '0.12.0-0.13.0')
  const zipPath = path.join(dataDir, 'update', 'download', 'superagent-0.13.0.zip')

  await write(path.join(installDir, 'src', 'a.ts'), 'old a')
  await write(path.join(installDir, 'data', 'user-config.json'), '{"keep":true}')
  await write(path.join(stagedDir, 'src', 'a.ts'), 'new a')
  await write(path.join(stagedDir, 'src', 'new.ts'), 'brand new')
  await write(path.join(backupDir, 'src', 'a.ts'), 'old a')
  await write(zipPath, 'zip')

  return {
    root,
    plan: {
      dataDir,
      installDir,
      stagedDir,
      backupDir,
      zipPath,
      fromVersion: '0.12.0',
      toVersion: '0.13.0',
      toTag: 'v0.13.0',
      port: 4321,
      pid: 1,
      needsInstall: false,
    },
  }
}

const baseDeps = (overrides: Record<string, unknown> = {}) => ({
  log: () => {},
  waitForExit: async () => true,
  npmInstall: async () => {},
  kill: () => {},
  ...overrides,
})

describe('update/apply', () => {
  it('copies the staged tree over the install dir on success', async () => {
    const mod = await loadApply()
    const { plan } = await setup()

    const result = await mod.applyPlan(plan, {
      ...baseDeps(),
      startApp: async () => ({ pid: 4242 }),
      probe: async () => true,
    })

    expect(result.status).toBe('ok')
    expect(await fs.readFile(path.join(plan.installDir as string, 'src', 'a.ts'), 'utf8')).toBe('new a')
    expect(await fs.readFile(path.join(plan.installDir as string, 'src', 'new.ts'), 'utf8')).toBe('brand new')
    // 用户数据不参与覆盖
    expect(await fs.readFile(path.join(plan.installDir as string, 'data', 'user-config.json'), 'utf8')).toBe(
      '{"keep":true}',
    )
    // 临时文件清理掉
    await expect(fs.access(plan.stagedDir as string)).rejects.toThrow()
    await expect(fs.access(plan.backupDir as string)).rejects.toThrow()

    const resultFile = JSON.parse(
      await fs.readFile(path.join(plan.dataDir as string, 'update', 'result.json'), 'utf8'),
    ) as { status: string; from: string; to: string }
    expect(resultFile).toMatchObject({ status: 'ok', from: '0.12.0', to: '0.13.0' })

    // 成功后记下已安装 tag：之后检测按 tag 比，不再依赖 package.json
    const state = JSON.parse(
      await fs.readFile(path.join(plan.dataDir as string, 'update', 'state.json'), 'utf8'),
    ) as { installedTag?: string }
    expect(state.installedTag).toBe('v0.13.0')
  })

  it('rolls back to the backup when the new version never becomes healthy', async () => {
    const mod = await loadApply()
    const { plan } = await setup()
    let calls = 0
    const result = await mod.applyPlan(plan, {
      ...baseDeps(),
      startApp: async () => ({ pid: 4242 }),
      probe: async () => {
        calls += 1
        return calls > 1
      },
    })

    expect(result.status).toBe('rolled-back')
    expect(await fs.readFile(path.join(plan.installDir as string, 'src', 'a.ts'), 'utf8')).toBe('old a')
    // 新加的文件回滚时删掉，不能留下半套
    await expect(fs.access(path.join(plan.installDir as string, 'src', 'new.ts'))).rejects.toThrow()
    const resultFile = JSON.parse(
      await fs.readFile(path.join(plan.dataDir as string, 'update', 'result.json'), 'utf8'),
    ) as { status: string }
    expect(resultFile.status).toBe('rolled-back')
  })

  it('refuses to touch files when the old process never exits', async () => {
    const mod = await loadApply()
    const { plan } = await setup()
    const result = await mod.applyPlan(plan, {
      ...baseDeps(),
      waitForExit: async () => false,
    }).catch((error: unknown) => error as Error)

    expect(result).toBeInstanceOf(Error)
    expect(await fs.readFile(path.join(plan.installDir as string, 'src', 'a.ts'), 'utf8')).toBe('old a')
  })

  it('deletes files the new version dropped and keeps everything else', async () => {
    const mod = await loadApply()
    const { plan, root } = await setup()
    const installDir = plan.installDir as string
    const backupDir = plan.backupDir as string
    await write(path.join(installDir, 'src', 'old.ts'), 'old file')
    await write(path.join(backupDir, 'src', 'old.ts'), 'old file')
    await write(path.join(root, 'escape.txt'), 'outside')
    plan.removedPaths = ['src/old.ts', '../escape.txt']

    const result = await mod.applyPlan(plan, {
      ...baseDeps(),
      startApp: async () => ({ pid: 4242 }),
      probe: async () => true,
    })

    expect(result.status).toBe('ok')
    await expect(fs.access(path.join(installDir, 'src', 'old.ts'))).rejects.toThrow()
    // 越界路径被拒，用户自己的文件不动
    expect(await fs.readFile(path.join(root, 'escape.txt'), 'utf8')).toBe('outside')
    expect(
      await fs.readFile(path.join(installDir, 'data', 'user-config.json'), 'utf8'),
    ).toBe('{"keep":true}')
  })

  it('gives shell launchers an executable mode after copy', async () => {
    if (process.platform === 'win32') return
    const mod = await loadApply()
    const root = await fs.mkdtemp(path.join(tmpdir(), 'sa-exec-'))
    roots.push(root)
    const stagedDir = path.join(root, 'staged')
    const installDir = path.join(root, 'install')
    const launcher = 'start(MacOS用户点击这个运行).command'
    await write(path.join(stagedDir, launcher), '#!/bin/sh\n')
    await write(path.join(stagedDir, 'start.sh'), '#!/bin/sh\n')
    await write(path.join(stagedDir, 'README.md'), '# readme\n')
    await fs.chmod(path.join(stagedDir, launcher), 0o644)
    await fs.chmod(path.join(stagedDir, 'start.sh'), 0o644)

    await mod.copyTree(stagedDir, installDir)

    expect((await fs.stat(path.join(installDir, launcher))).mode & 0o111).toBe(0o111)
    expect((await fs.stat(path.join(installDir, 'start.sh'))).mode & 0o111).toBe(0o111)
    expect((await fs.stat(path.join(installDir, 'README.md'))).mode & 0o111).toBe(0)
  })

  it('writes the shared dependency marker after npm install succeeds', async () => {
    const mod = await loadApply()
    const root = await fs.mkdtemp(path.join(tmpdir(), 'sa-npm-marker-'))
    roots.push(root)
    const installDir = path.join(root, 'install')
    const packageJson = '{"name":"sa-update-test"}\n'
    const packageLock = '{"lockfileVersion":3,"packages":{}}\n'
    await write(path.join(installDir, 'package.json'), packageJson)
    await write(path.join(installDir, 'package-lock.json'), packageLock)
    const bin = path.join(root, 'bin')
    if (process.platform === 'win32') {
      await write(path.join(bin, 'npm.cmd'), '@echo off\r\nif not exist node_modules mkdir node_modules\r\nexit /b 0\r\n')
    } else {
      await write(path.join(bin, 'npm'), '#!/bin/sh\nmkdir -p node_modules\n')
      await fs.chmod(path.join(bin, 'npm'), 0o755)
    }
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    const originalPath = process.env[pathKey]
    process.env[pathKey] = `${bin}${path.delimiter}${originalPath ?? ''}`
    try {
      await mod.runNpmInstall(installDir, () => {})
    } finally {
      if (originalPath === undefined) delete process.env[pathKey]
      else process.env[pathKey] = originalPath
    }
    const marker = await fs.readFile(path.join(installDir, 'node_modules', '.superagent-deps-ok'), 'utf8')
    const expected = createHash('sha256').update(packageJson).update(packageLock).digest('hex')
    expect(marker).toBe(expected)
  })

  it('restores deleted files from the backup when rolling back', async () => {
    const mod = await loadApply()
    const { plan } = await setup()
    const installDir = plan.installDir as string
    const backupDir = plan.backupDir as string
    await write(path.join(installDir, 'src', 'old.ts'), 'old file')
    await write(path.join(backupDir, 'src', 'old.ts'), 'old file')
    plan.removedPaths = ['src/old.ts']
    let calls = 0

    const result = await mod.applyPlan(plan, {
      ...baseDeps(),
      startApp: async () => ({ pid: 4242 }),
      probe: async () => {
        calls += 1
        return calls > 1
      },
    })

    expect(result.status).toBe('rolled-back')
    expect(await fs.readFile(path.join(installDir, 'src', 'old.ts'), 'utf8')).toBe('old file')
  })
})
