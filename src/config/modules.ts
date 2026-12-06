/**
 * 模块级运行参数的加载与校验（docs/framework.md §4.1）。
 *
 * 四个文件与 `data/config.json` 并列，分别承载各模块的可调参数：
 *
 * | 文件                      | 承载                         |
 * | ------------------------- | ---------------------------- |
 * | `data/memory.json`        | L1/L2 记忆上限与批量          |
 * | `data/orchestration.json` | 熔断上限、看门狗、续跑、执行  |
 * | `data/lark.json`          | 重连退避、去重、附件下载      |
 * | `data/harness.json`       | 单轮超时、会话空闲超时、MCP 启用清单 |
 *
 * 契约与默认值在 `defaults.ts`（零 IO），本文件只负责读盘与校验。
 * 边界：只读；不写盘（写盘在 `panel/settings.ts`）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_HARNESS_CONFIG,
  DEFAULT_LARK_CONFIG,
  DEFAULT_MEMORY_CONFIG,
  DEFAULT_ORCHESTRATION_CONFIG,
  MODULE_CONFIG_FILES,
  type HarnessConfig,
  type LarkConfig,
  type MemoryConfig,
  type ModuleConfigName,
  type ModuleConfigs,
  type OrchestrationConfig,
} from './defaults.js'

export * from './defaults.js'

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'object') return 'object'
  if (typeof value === 'string') return JSON.stringify(value)
  return String(value)
}

function invalid(source: string, field: string, expected: string, got: unknown): Error {
  return new Error(`Invalid "${field}" in ${source}: must be ${expected} (got ${describe(got)})`)
}

function readObject(raw: unknown, field: string, source: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid(source, field, 'an object', raw)
  }
  return raw as Record<string, unknown>
}

function readInt(
  input: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
  source: string,
  prefix = '',
): number {
  const raw = input[key]
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw invalid(source, `${prefix}${key}`, `an integer in [${min}, ${max}]`, raw)
  }
  return raw
}

function readOptionalInt(
  input: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  source: string,
  prefix = '',
): number | undefined {
  const raw = input[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw invalid(source, `${prefix}${key}`, `an integer in [${min}, ${max}]`, raw)
  }
  return raw
}

/** 字符串数组（去空、不重排）；未设返回 `undefined`，空数组返回 `[]`。 */
function readOptionalStringList(
  input: Record<string, unknown>,
  key: string,
  source: string,
): string[] | undefined {
  const raw = input[key]
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw invalid(source, key, 'an array of strings', raw)
  }
  return (raw as string[]).map((item) => item.trim()).filter(Boolean)
}

/** 未知字段不报错、原样忽略（便于手工加注释性字段与向后兼容） */
export function normalizeMemoryConfig(raw: unknown, source: string = MODULE_CONFIG_FILES.memory): MemoryConfig {
  const root = readObject(raw, '<root>', source)
  return {
    projectMemorySoftLimit: readInt(
      root,
      'projectMemorySoftLimit',
      DEFAULT_MEMORY_CONFIG.projectMemorySoftLimit,
      1,
      10_000,
      source,
    ),
    userPreferencesSoftLimit: readInt(
      root,
      'userPreferencesSoftLimit',
      DEFAULT_MEMORY_CONFIG.userPreferencesSoftLimit,
      1,
      10_000,
      source,
    ),
    auditorIdentitySoftLimit: readInt(
      root,
      'auditorIdentitySoftLimit',
      DEFAULT_MEMORY_CONFIG.auditorIdentitySoftLimit,
      1,
      10_000,
      source,
    ),
    maxAddsPerCall: readInt(root, 'maxAddsPerCall', DEFAULT_MEMORY_CONFIG.maxAddsPerCall, 1, 100, source),
    maxTurnsPerBatch: readInt(
      root,
      'maxTurnsPerBatch',
      DEFAULT_MEMORY_CONFIG.maxTurnsPerBatch,
      1,
      1_000,
      source,
    ),
    maxTurnChars: readInt(root, 'maxTurnChars', DEFAULT_MEMORY_CONFIG.maxTurnChars, 64, 100_000, source),
    maxLlmCallsPerUpdate: readInt(
      root,
      'maxLlmCallsPerUpdate',
      DEFAULT_MEMORY_CONFIG.maxLlmCallsPerUpdate,
      1,
      1_000,
      source,
    ),
    sqliteBusyTimeoutMs: readInt(
      root,
      'sqliteBusyTimeoutMs',
      DEFAULT_MEMORY_CONFIG.sqliteBusyTimeoutMs,
      0,
      120_000,
      source,
    ),
  }
}

export function normalizeOrchestrationConfig(
  raw: unknown,
  source: string = MODULE_CONFIG_FILES.orchestration,
): OrchestrationConfig {
  const root = readObject(raw, '<root>', source)
  const circuit = readObject(root.circuit, 'circuit', source)
  const worker = readObject(root.worker, 'worker', source)
  const watchdog = readObject(worker.watchdog, 'worker.watchdog', source)
  const inbound = readObject(root.inbound, 'inbound', source)
  const gate = readObject(root.gate, 'gate', source)
  const exec = readObject(root.exec, 'exec', source)

  return {
    circuit: {
      autoRestart: readInt(circuit, 'autoRestart', DEFAULT_ORCHESTRATION_CONFIG.circuit.autoRestart, 0, 100, source, 'circuit.'),
      rejectStreak: readInt(circuit, 'rejectStreak', DEFAULT_ORCHESTRATION_CONFIG.circuit.rejectStreak, 1, 100, source, 'circuit.'),
      gateFailStreak: readInt(circuit, 'gateFailStreak', DEFAULT_ORCHESTRATION_CONFIG.circuit.gateFailStreak, 1, 100, source, 'circuit.'),
      nudgeCount: readInt(circuit, 'nudgeCount', DEFAULT_ORCHESTRATION_CONFIG.circuit.nudgeCount, 0, 100, source, 'circuit.'),
      restateRound: readInt(circuit, 'restateRound', DEFAULT_ORCHESTRATION_CONFIG.circuit.restateRound, 0, 100, source, 'circuit.'),
    },
    worker: {
      watchdog: {
        maxElapsedMs: readInt(watchdog, 'maxElapsedMs', DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxElapsedMs, 1_000, 86_400_000, source, 'worker.watchdog.'),
        maxToolCalls: readInt(watchdog, 'maxToolCalls', DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxToolCalls, 1, 10_000, source, 'worker.watchdog.'),
        maxIdenticalToolCalls: readInt(watchdog, 'maxIdenticalToolCalls', DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxIdenticalToolCalls, 1, 1_000, source, 'worker.watchdog.'),
      },
      nudgeLimit: readInt(worker, 'nudgeLimit', DEFAULT_ORCHESTRATION_CONFIG.worker.nudgeLimit, 0, 100, source, 'worker.'),
      progressEveryMinutes: readInt(worker, 'progressEveryMinutes', DEFAULT_ORCHESTRATION_CONFIG.worker.progressEveryMinutes, 0, 1_440, source, 'worker.'),
      progressReasoningChars: readInt(worker, 'progressReasoningChars', DEFAULT_ORCHESTRATION_CONFIG.worker.progressReasoningChars, 0, 4_000, source, 'worker.'),
    },
    inbound: {
      maxRounds: readInt(inbound, 'maxRounds', DEFAULT_ORCHESTRATION_CONFIG.inbound.maxRounds, 1, 1_000, source, 'inbound.'),
    },
    gate: {
      defaultTimeoutMs: readInt(gate, 'defaultTimeoutMs', DEFAULT_ORCHESTRATION_CONFIG.gate.defaultTimeoutMs, 1_000, 86_400_000, source, 'gate.'),
    },
    exec: {
      tailBytes: readInt(exec, 'tailBytes', DEFAULT_ORCHESTRATION_CONFIG.exec.tailBytes, 256, 1_048_576, source, 'exec.'),
    },
  }
}

export function normalizeLarkConfig(raw: unknown, source: string = MODULE_CONFIG_FILES.lark): LarkConfig {
  const root = readObject(raw, '<root>', source)
  const reconnect = readObject(root.reconnect, 'reconnect', source)
  const dedup = readObject(root.dedup, 'dedup', source)
  const attachments = readObject(root.attachments, 'attachments', source)

  return {
    reconnect: {
      baseDelayMs: readInt(reconnect, 'baseDelayMs', DEFAULT_LARK_CONFIG.reconnect.baseDelayMs, 0, 600_000, source, 'reconnect.'),
      maxDelayMs: readInt(reconnect, 'maxDelayMs', DEFAULT_LARK_CONFIG.reconnect.maxDelayMs, 0, 3_600_000, source, 'reconnect.'),
      staleTimeoutMs: readInt(reconnect, 'staleTimeoutMs', DEFAULT_LARK_CONFIG.reconnect.staleTimeoutMs, 0, 3_600_000, source, 'reconnect.'),
      keepaliveIntervalMs: readInt(reconnect, 'keepaliveIntervalMs', DEFAULT_LARK_CONFIG.reconnect.keepaliveIntervalMs, 0, 600_000, source, 'reconnect.'),
    },
    dedup: {
      maxEntries: readInt(dedup, 'maxEntries', DEFAULT_LARK_CONFIG.dedup.maxEntries, 1, 10_000_000, source, 'dedup.'),
      sweepIntervalMs: readInt(dedup, 'sweepIntervalMs', DEFAULT_LARK_CONFIG.dedup.sweepIntervalMs, 0, 600_000, source, 'dedup.'),
      compactThreshold: readInt(dedup, 'compactThreshold', DEFAULT_LARK_CONFIG.dedup.compactThreshold, 1, 1_000_000, source, 'dedup.'),
    },
    attachments: {
      downloadConcurrency: readInt(attachments, 'downloadConcurrency', DEFAULT_LARK_CONFIG.attachments.downloadConcurrency, 1, 64, source, 'attachments.'),
      downloadTimeoutMs: readInt(attachments, 'downloadTimeoutMs', DEFAULT_LARK_CONFIG.attachments.downloadTimeoutMs, 0, 600_000, source, 'attachments.'),
    },
  }
}

export function normalizeHarnessConfig(raw: unknown, source: string = MODULE_CONFIG_FILES.harness): HarnessConfig {
  const root = readObject(raw, '<root>', source)
  const turnTimeoutMs = readOptionalInt(root, 'turnTimeoutMs', 1_000, 86_400_000, source)
  const sessionIdleTimeoutSeconds = readOptionalInt(root, 'sessionIdleTimeoutSeconds', 0, 86_400, source)
  const disabledMcpServers = readOptionalStringList(root, 'disabledMcpServers', source)
  return {
    ...(turnTimeoutMs === undefined ? {} : { turnTimeoutMs }),
    ...(sessionIdleTimeoutSeconds === undefined ? {} : { sessionIdleTimeoutSeconds }),
    ...(disabledMcpServers === undefined ? {} : { disabledMcpServers }),
  }
}

// ---------------------------------------------------------------------------
// 加载
// ---------------------------------------------------------------------------

const NORMALIZERS: { [K in ModuleConfigName]: (raw: unknown, source: string) => ModuleConfigs[K] } = {
  memory: normalizeMemoryConfig,
  orchestration: normalizeOrchestrationConfig,
  lark: normalizeLarkConfig,
  harness: normalizeHarnessConfig,
}

export function moduleConfigPath(dataDir: string, name: ModuleConfigName): string {
  return path.join(dataDir, MODULE_CONFIG_FILES[name])
}

/**
 * 读单个模块配置。
 *
 * 文件不存在 → 返回默认值（**不写盘**，避免启动时凭空产生文件）；
 * 文件存在但 JSON 坏或字段非法 → 抛错并指出文件与字段。
 */
export async function loadModuleConfig<K extends ModuleConfigName>(
  dataDir: string,
  name: K,
): Promise<ModuleConfigs[K]> {
  const filePath = moduleConfigPath(dataDir, name)
  let text: string
  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return NORMALIZERS[name]({}, filePath) as ModuleConfigs[K]
    }
    throw new Error(
      `Failed to read module config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let parsed: unknown
  try {
    // 与 global.ts 保持一致：Windows 工具（PowerShell 5.1）会写出 UTF-8 BOM。
    parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
  } catch (error) {
    throw new Error(
      `Invalid JSON in module config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return NORMALIZERS[name](parsed, filePath) as ModuleConfigs[K]
}

export async function loadModuleConfigs(dataDir = 'data'): Promise<ModuleConfigs> {
  const [memory, orchestration, lark, harness] = await Promise.all([
    loadModuleConfig(dataDir, 'memory'),
    loadModuleConfig(dataDir, 'orchestration'),
    loadModuleConfig(dataDir, 'lark'),
    loadModuleConfig(dataDir, 'harness'),
  ])
  return { memory, orchestration, lark, harness }
}
