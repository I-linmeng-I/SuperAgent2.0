/**
 * 按目录回收残留进程（删 worktree 前的兜底）。
 *
 * `src/flows/port-alloc.ts` 的 `killTaskPortOwner` 只检查章程登记的 `web_port`：工人把
 * dev server 起在别的端口、或起的是不监听端口的后台进程，就抓不到它，而它的 cwd
 * 停在 worktree 里 —— Windows 上那个目录从此删不掉。这里按 worktree 绝对路径去匹配
 * 进程命令行兜底（`node <wt>\server.js`、`npm exec ... <wt>` 这类都命中）。
 *
 * 放在 git 层是因为 `removeWorktree` 要调它，而 `src/git/` 不得反向依赖 `src/flows/`。
 */

import { execFile } from 'node:child_process'
import { resolve } from 'node:path'

/** 注入型执行器：返回 stdout，失败由调用方 `.catch` 吞掉 */
export type ReapExec = (file: string, args: readonly string[]) => Promise<string>

function defaultExec(file: string, args: readonly string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile(file, [...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) fail(error)
      else done(stdout)
    })
  })
}

const LIST_COMMAND =
  'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ' +
  'Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress'

/**
 * 杀掉命令行里出现 `dir` 的进程（连同子进程），返回命中的 PID。
 *
 * 只在 Windows 需要：POSIX 允许删除仍被当作 cwd 的目录，锁不住。
 *
 * shortcut: 命令行不含路径的形态（`Start-Process -WorkingDirectory <wt> node server.js`）
 * 匹配不到，要覆盖须读进程 PEB 取 cwd（`NtQueryInformationProcess` + `ReadProcessMemory`）。
 * 这类残留不阻断结单，由结单侧降级为告警。
 */
export async function reapProcessesUnder(
  dir: string,
  exec: ReapExec = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<number[]> {
  if (platform !== 'win32') return []
  const pids = await windowsProcessesUnder(dir, exec)
  for (const pid of pids) {
    await exec('taskkill', ['/T', '/F', '/PID', String(pid)]).catch(() => '')
  }
  return pids
}

/** 只查询，不终止进程。供端口回收和历史重号检查复用相同的路径边界。 */
export async function windowsProcessesUnder(
  dir: string,
  exec: ReapExec = defaultExec,
): Promise<number[]> {
  const out = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', LIST_COMMAND])
    .catch(() => '')
  const needle = absolutePath(dir).toLowerCase().replace(/\//g, '\\')
  const pids: number[] = []
  for (const row of parseRows(out)) {
    if (row.pid === process.pid) continue
    if (!mentions(row.commandLine, needle)) continue
    if (!pids.includes(row.pid)) pids.push(row.pid)
  }
  return pids
}

/** 命中必须落在路径边界上，否则 `...\t-abc-1` 会把隔壁 `...\t-abc-10` 的进程一起杀掉 */
function mentions(commandLine: string, needle: string): boolean {
  const text = commandLine.toLowerCase().replace(/\//g, '\\')
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const next = text[at + needle.length]
    if (next === undefined || next === '\\' || next === '"' || next === "'" || next === ' ') return true
  }
  return false
}

/** `ConvertTo-Json` 在只有一条结果时输出对象、多条时输出数组，两种都要认 */
function parseRows(out: string): { pid: number; commandLine: string }[] {
  const text = out.trim()
  if (!text) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const rows: { pid: number; commandLine: string }[] = []
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    const record = item as { ProcessId?: unknown; CommandLine?: unknown }
    const pid = Number(record.ProcessId)
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (typeof record.CommandLine !== 'string') continue
    rows.push({ pid, commandLine: record.CommandLine })
  }
  return rows
}

/** 路径尾巴上的分隔符要去掉，否则 `...\task\` 匹配不到 `...\task\server.js` */
function absolutePath(value: string): string {
  return resolve(value).replace(/[\\/]+$/, '')
}
