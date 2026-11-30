/**
 * 诊断日志落盘（`data/logs/app.log`）。
 *
 * 为什么需要：控制台是唯一证据源。2026-11-30 实测，用户报「这条消息没被处理」，
 * 唯一能查的就是那行 `[inbound] 处理失败` —— 一旦滚出终端就永远丢了。
 *
 * **有界**：按大小轮转（`app.log` → `app.1.log` → …），保留 `maxFiles` 个文件，
 * 总占用 ≤ `maxFileBytes × maxFiles`。`maxFiles = 1` 时每次清空重写（只有最新）。
 *
 * 边界：同步写（崩溃瞬间也要留证据，异步流会丢尾巴）；只写错误与未捕获异常，
 * 正常流程不写。日志失败绝不打断主流程。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DEFAULT_LOG_CONFIG, LOG_CONFIG_FILE, type LogConfig } from '../config/defaults.js'

export type LogLevel = 'error' | 'warn' | 'info'

export interface LogEntry {
  level: LogLevel
  /** 来源模块，如 `inbound` / `process` / `lark` */
  source: string
  message: string
  /** 附加字段（projectId / taskId / stack 等），原样进 JSON 行 */
  detail?: Record<string, unknown>
}

export interface LogSink {
  readonly dir: string
  readonly filePath: string
  /** 写一行 JSON；任何 IO 失败都被吞掉 */
  write(entry: LogEntry): void
}

export interface LogSinkOptions extends Partial<LogConfig> {
  /** `data/` 目录（相对 cwd 或绝对路径） */
  dataDir: string
  now?: () => Date
}

/**
 * 错误归一化成可序列化字段。
 *
 * `JSON.stringify(new Error(...))` 得到 `{}`，所以必须显式取 name / message / stack。
 */
export function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      ...(error.stack ? { stack: error.stack } : {}),
      ...(error.cause === undefined ? {} : { cause: serializeError(error.cause) }),
    }
  }
  return { errorValue: typeof error === 'string' ? error : safeString(error) }
}

function safeString(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** 读 `data/logs.json`；文件缺失 / 非法都退回默认，不让日志配置挡住启动 */
export function readLogConfig(dataDir: string): LogConfig {
  const path = join(dataDir, LOG_CONFIG_FILE)
  if (!existsSync(path)) return DEFAULT_LOG_CONFIG
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_LOG_CONFIG
    const root = raw as Record<string, unknown>
    return {
      dir: typeof root.dir === 'string' && root.dir.trim() ? root.dir.trim() : DEFAULT_LOG_CONFIG.dir,
      maxFileBytes: isPositiveInt(root.maxFileBytes)
        ? root.maxFileBytes
        : DEFAULT_LOG_CONFIG.maxFileBytes,
      maxFiles: isPositiveInt(root.maxFiles) ? root.maxFiles : DEFAULT_LOG_CONFIG.maxFiles,
    }
  } catch {
    return DEFAULT_LOG_CONFIG
  }
}

export function createLogSink(options: LogSinkOptions): LogSink {
  const dir = join(options.dataDir, options.dir ?? DEFAULT_LOG_CONFIG.dir)
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_LOG_CONFIG.maxFileBytes
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_LOG_CONFIG.maxFiles)
  const now = options.now ?? (() => new Date())
  const filePath = join(dir, 'app.log')

  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // 目录建不出来也不打断启动；write 会自行吞掉失败
  }

  /** 超过上限才动文件：正常情况每次只 stat 一次 */
  const rotateIfNeeded = (): void => {
    if (!existsSync(filePath)) return
    try {
      if (statSync(filePath).size < maxFileBytes) return
      if (maxFiles <= 1) {
        writeFileSync(filePath, '', 'utf8')
        return
      }
      // 删最旧，再把 app.N-1 … app.1 依次后移，最后当前文件变 app.1
      rmSync(join(dir, `app.${maxFiles - 1}.log`), { force: true })
      for (let i = maxFiles - 2; i >= 1; i -= 1) {
        const from = join(dir, `app.${i}.log`)
        if (existsSync(from)) renameSync(from, join(dir, `app.${i + 1}.log`))
      }
      renameSync(filePath, join(dir, 'app.1.log'))
    } catch {
      // 轮转失败不影响本次追加（最多是文件暂时超一点）
    }
  }

  return {
    dir,
    filePath,
    write(entry) {
      try {
        rotateIfNeeded()
        const line = JSON.stringify({
          ts: now().toISOString(),
          level: entry.level,
          source: entry.source,
          message: entry.message,
          ...entry.detail,
        })
        appendFileSync(filePath, `${line}\n`, 'utf8')
      } catch {
        // 日志失败绝不打断主流程
      }
    },
  }
}

/** 按 dataDir 缓存的进程级 sink（全局 handler 与业务代码共用同一个） */
const sinks = new Map<string, LogSink>()

export function getProcessLog(dataDir: string): LogSink {
  const cached = sinks.get(dataDir)
  if (cached) return cached
  const sink = createLogSink({ dataDir, ...readLogConfig(dataDir) })
  sinks.set(dataDir, sink)
  return sink
}
