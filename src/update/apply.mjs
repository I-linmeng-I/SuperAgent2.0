/**
 * 一键更新的安装器（由主进程在退出前拉起，**不依赖任何 npm 包**）。
 *
 * 顺序：等旧进程退出 → 覆盖文件 → 需要时 npm install → 启动新版本 → 探活。
 * 探活失败就整套回滚到旧文件、重装依赖、把旧版本拉起来 —— 用户最坏也只是「更新没成」，
 * 不会停在一个起不来的版本上。
 *
 * 这个文件会被复制到 `data/update/apply-<版本>.mjs` 再执行：它自己就在被覆盖的
 * `src/` 里，复制出来才不会被自己替换掉。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const WAIT_EXIT_MS = 60_000
const NPM_INSTALL_MS = 15 * 60_000
const HEALTH_MS = 120_000

export function createLogger(stream = process.stdout) {
  return (line) => {
    stream.write(`[${new Date().toISOString()}] ${line}\n`)
  }
}

export async function applyPlan(plan, deps = {}) {
  const log = deps.log ?? createLogger()
  const waitForExit = deps.waitForExit ?? (() => waitPidGone(plan.pid, WAIT_EXIT_MS))
  const copy = deps.copy ?? copyTree
  const restore = deps.restore ?? restoreBackup
  const npmInstall = deps.npmInstall ?? runNpmInstall
  const startApp = deps.startApp ?? startAppProcess
  const probe = deps.probe ?? probeHealth
  const kill = deps.kill ?? killTree

  log(`更新开始：${plan.fromVersion} → ${plan.toVersion}（pid ${plan.pid}）`)
  if (!existsSync(plan.stagedDir)) throw new Error(`暂存目录不存在：${plan.stagedDir}`)

  if (!(await waitForExit())) {
    throw new Error('旧进程 60 秒内没有退出，放弃覆盖（文件可能仍被占用）')
  }
  log('旧进程已退出，开始覆盖文件')

  let started
  let added = []
  try {
    added = await copy(plan.stagedDir, plan.installDir, log)
    log(`覆盖完成：${added.length} 个文件`)
    await removeObsolete(plan, log)
    if (plan.needsInstall) {
      log('依赖清单有变化，执行 npm install')
      await npmInstall(plan.installDir, log, NPM_INSTALL_MS)
    }
    started = await startApp(plan, log)
    log(`新进程已拉起（pid ${started?.pid ?? '?'}），探活中`)
    if (!(await probe(plan.port, HEALTH_MS))) throw new Error('新版本 120 秒内没有探活成功')
    log('新版本探活成功')
    await recordInstalledTag(plan, log)
    await writeResult(plan, { status: 'ok', message: '更新完成' }, log)
    await cleanup(plan, log)
    return { status: 'ok' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`更新失败：${message}，开始回滚`)
    if (started?.pid) kill(started.pid, log)
    await restore(plan.backupDir, plan.installDir, added, log)
    if (plan.needsInstall) {
      await npmInstall(plan.installDir, log, NPM_INSTALL_MS).catch((installError) => {
        log(`回滚后 npm install 失败：${installError instanceof Error ? installError.message : installError}`)
      })
    }
    const rolledBack = await startApp(plan, log).catch((startError) => {
      log(`回滚后启动失败：${startError instanceof Error ? startError.message : startError}`)
      return undefined
    })
    const healthy = rolledBack ? await probe(plan.port, HEALTH_MS) : false
    await writeResult(
      plan,
      {
        status: healthy ? 'rolled-back' : 'failed',
        message: healthy ? `更新失败已回滚：${message}` : `更新失败且回滚后仍未起来：${message}`,
      },
      log,
    )
    return { status: healthy ? 'rolled-back' : 'failed' }
  }
}

/** 把暂存目录整套复制进安装目录，返回**新增**的相对路径（回滚时删掉） */
export async function copyTree(stagedDir, installDir, log = () => {}) {
  const added = []
  const walk = async (relative) => {
    const sourceDir = path.join(stagedDir, relative)
    for (const entry of await fs.readdir(sourceDir, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name
      const source = path.join(stagedDir, child)
      const target = path.join(installDir, child)
      if (entry.isDirectory()) {
        await fs.mkdir(target, { recursive: true })
        await walk(child)
        continue
      }
      if (!entry.isFile()) continue
      const existed = existsSync(target)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await copyFileWithRetry(source, target, log)
      if (!existed) added.push(child)
    }
  }
  await walk('')
  return added
}

/**
 * 删除新版本已经删掉的旧托管文件（`plan.removedPaths`）。
 * 路径再校验一次：只认相对路径，不带 `..` / 盘符 / 根路径。
 */
export async function removeObsolete(plan, log = () => {}) {
  const removed = []
  for (const relative of plan.removedPaths ?? []) {
    if (!isSafeRelative(relative)) {
      log(`跳过不安全的删除路径：${relative}`)
      continue
    }
    const target = path.join(plan.installDir, relative)
    if (!existsSync(target)) continue
    await fs.rm(target, { force: true }).catch(() => undefined)
    removed.push(relative)
    await pruneEmptyParents(plan.installDir, path.dirname(target))
  }
  if (removed.length > 0) log(`删除旧版本文件：${removed.length} 个`)
  return removed
}

function isSafeRelative(relative) {
  if (typeof relative !== 'string') return false
  const normalized = relative.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false
  return !normalized.split('/').includes('..')
}

/** 删掉旧文件后留下的空目录一并收走，但不碰安装目录本身 */
async function pruneEmptyParents(installDir, startDir) {
  let current = startDir
  for (;;) {
    const relative = path.relative(installDir, current)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return
    try {
      await fs.rmdir(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}

export async function restoreBackup(backupDir, installDir, added, log = () => {}) {
  const walk = async (relative) => {
    const sourceDir = path.join(backupDir, relative)
    for (const entry of await fs.readdir(sourceDir, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name
      const target = path.join(installDir, child)
      if (entry.isDirectory()) {
        await fs.mkdir(target, { recursive: true })
        await walk(child)
        continue
      }
      if (!entry.isFile()) continue
      await fs.mkdir(path.dirname(target), { recursive: true })
      await copyFileWithRetry(path.join(backupDir, child), target, log)
    }
  }
  await walk('')
  for (const relative of added) {
    await fs.rm(path.join(installDir, relative), { force: true }).catch(() => undefined)
  }
  log('旧文件已还原')
}

export async function runNpmInstall(installDir, log = () => {}, timeoutMs = NPM_INSTALL_MS) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const code = await runCommand(command, ['install', '--no-audit', '--no-fund'], installDir, log, timeoutMs)
  if (code !== 0) throw new Error(`npm install 退出码 ${code}`)
  await writeDepsMarker(installDir, log)
}

/** 与启动脚本共用：npm install 成功后写入完成标记，启动脚本据此判断依赖是否真的装全 */
async function writeDepsMarker(installDir, log = () => {}) {
  try {
    const hash = createHash('sha256')
    for (const name of ['package.json', 'package-lock.json']) {
      try {
        hash.update(await fs.readFile(path.join(installDir, name)))
      } catch {
        /* 文件不存在则跳过，与启动脚本保持一致 */
      }
    }
    const marker = path.join(installDir, 'node_modules', '.superagent-deps-ok')
    await fs.writeFile(marker, hash.digest('hex'))
  } catch (error) {
    log(`写依赖标记失败（忽略）：${error instanceof Error ? error.message : error}`)
  }
}

export async function startAppProcess(plan, log = () => {}) {
  const logPath = path.join(plan.dataDir, 'update', 'app.log')
  await fs.mkdir(path.dirname(logPath), { recursive: true })
  const fd = await fs.open(logPath, 'a')
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: plan.installDir,
      detached: true,
      stdio: ['ignore', fd.fd, fd.fd],
      windowsHide: true,
      env: process.env,
    })
    child.unref()
    await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('spawn', () => resolve())
    })
    log(`已启动：${process.execPath} --import tsx src/index.ts（日志 ${logPath}）`)
    return child
  } finally {
    await fd.close()
  }
}

export function probeHealth(port, timeoutMs = HEALTH_MS) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const attempt = () => {
      const request = http.get(
        { host: '127.0.0.1', port, path: '/api/state', timeout: 2500 },
        (response) => {
          response.resume()
          if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
            resolve(true)
            return
          }
          retry()
        },
      )
      request.on('timeout', () => request.destroy())
      request.on('error', retry)
    }
    const retry = () => {
      if (Date.now() >= deadline) {
        resolve(false)
        return
      }
      setTimeout(attempt, 1000)
    }
    attempt()
  })
}

export function killTree(pid, log = () => {}) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      process.kill(-pid, 'SIGKILL')
    }
    log(`已结束进程 ${pid}`)
  } catch (error) {
    log(`结束进程 ${pid} 失败：${error instanceof Error ? error.message : error}`)
  }
}

async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!isAlive(pid)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

/** macOS / Linux 的启动脚本必须有可执行位，否则双击 .command 会失败 */
function needsExecutable(target) {
  if (process.platform === 'win32') return false
  const lower = target.toLowerCase()
  return lower.endsWith('.sh') || lower.endsWith('.command')
}

async function copyFileWithRetry(source, target, log) {
  let lastError
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.copyFile(source, target)
      if (needsExecutable(target)) await fs.chmod(target, 0o755)
      return
    } catch (error) {
      lastError = error
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error?.code)) throw error
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  log(`复制失败：${source} → ${target}`)
  throw lastError
}

function runCommand(command, args, cwd, log, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32',
      env: process.env,
    })
    child.stdout?.on('data', (chunk) => log(`npm: ${String(chunk).trimEnd()}`))
    child.stderr?.on('data', (chunk) => log(`npm: ${String(chunk).trimEnd()}`))
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${command} 超过 ${Math.round(timeoutMs / 60000)} 分钟未完成`))
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve(code ?? 1)
    })
  })
}

/**
 * 更新成功后把「已安装 tag」写进 `data/update/state.json`。
 *
 * 之后检测就按这个 tag 比，不再依赖 `package.json` 的 version —— 发版忘了 bump
 * 版本号也不会导致同一版反复提示更新。
 */
async function recordInstalledTag(plan, log) {
  try {
    const file = path.join(plan.dataDir, 'update', 'state.json')
    let state = {}
    try {
      state = JSON.parse(await fs.readFile(file, 'utf8'))
    } catch {
      /* 还没有状态文件 */
    }
    state.installedTag = plan.toTag ?? plan.toVersion
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch (error) {
    log(`写 installedTag 失败（忽略）：${error instanceof Error ? error.message : error}`)
  }
}

async function writeResult(plan, result, log) {
  try {
    const dir = path.join(plan.dataDir, 'update')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
      path.join(dir, 'result.json'),
      `${JSON.stringify({ ...result, from: plan.fromVersion, to: plan.toVersion, at: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    )
  } catch (error) {
    log(`写结果文件失败（忽略）：${error instanceof Error ? error.message : error}`)
  }
}

async function cleanup(plan, log) {
  await fs.rm(plan.stagedDir, { recursive: true, force: true }).catch(() => undefined)
  await fs.rm(plan.backupDir, { recursive: true, force: true }).catch(() => undefined)
  await fs.rm(plan.zipPath, { force: true }).catch(() => undefined)
  log('临时文件已清理')
}

async function main() {
  const log = createLogger()
  const planPath = process.argv[2]
  if (!planPath) throw new Error('缺少 plan.json 路径')
  const plan = JSON.parse(await fs.readFile(planPath, 'utf8'))
  const result = await applyPlan(plan, { log })
  log(`结束：${result.status}`)
  process.exitCode = result.status === 'ok' ? 0 : 1
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  main().catch((error) => {
    console.error(`[${new Date().toISOString()}] 更新器异常：${error instanceof Error ? error.stack : error}`)
    process.exitCode = 1
  })
}
