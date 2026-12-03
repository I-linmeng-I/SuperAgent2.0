/**
 * 模块配置加载与校验（`src/config/modules.ts`）。
 *
 * 覆盖三件事：
 * 1. 默认值与业务常量派生一致（防两处漂移）；
 * 2. 文件缺失 → 默认值；文件存在但字段非法 → 带文件名的错误；
 * 3. 未知字段不报错（向后兼容）。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_LARK_CONFIG,
  DEFAULT_MEMORY_CONFIG,
  DEFAULT_ORCHESTRATION_CONFIG,
} from '../../src/config/defaults.js'
import {
  loadModuleConfig,
  loadModuleConfigs,
  normalizeHarnessConfig,
  normalizeLarkConfig,
  normalizeMemoryConfig,
  normalizeOrchestrationConfig,
} from '../../src/config/modules.js'
import { CIRCUIT_LIMITS } from '../../src/flows/circuit.js'
import {
  WORKER_NUDGE_LIMIT,
  WORKER_WATCHDOG_MAX_ELAPSED_MS,
  WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
  WORKER_WATCHDOG_MAX_TOOL_CALLS,
} from '../../src/agents/worker.js'
import { DEFAULT_BUCKET_LIMITS, DEFAULT_MAX_ADDS_PER_CALL } from '../../src/memory/types.js'

let dataDir: string

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-modules-'))
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true })
})

describe('默认值单一来源', () => {
  it('业务常量与 defaults 一致', () => {
    expect(CIRCUIT_LIMITS.auto_restart).toBe(DEFAULT_ORCHESTRATION_CONFIG.circuit.autoRestart)
    expect(CIRCUIT_LIMITS.reject_streak).toBe(DEFAULT_ORCHESTRATION_CONFIG.circuit.rejectStreak)
    expect(CIRCUIT_LIMITS.gate_fail_streak).toBe(DEFAULT_ORCHESTRATION_CONFIG.circuit.gateFailStreak)
    expect(CIRCUIT_LIMITS.nudge_count).toBe(DEFAULT_ORCHESTRATION_CONFIG.circuit.nudgeCount)
    expect(CIRCUIT_LIMITS.restate_round).toBe(DEFAULT_ORCHESTRATION_CONFIG.circuit.restateRound)

    expect(WORKER_WATCHDOG_MAX_ELAPSED_MS).toBe(
      DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxElapsedMs,
    )
    expect(WORKER_WATCHDOG_MAX_TOOL_CALLS).toBe(
      DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxToolCalls,
    )
    expect(WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS).toBe(
      DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxIdenticalToolCalls,
    )
    expect(WORKER_NUDGE_LIMIT).toBe(DEFAULT_ORCHESTRATION_CONFIG.worker.nudgeLimit)

    expect(DEFAULT_BUCKET_LIMITS['project-memory'].softLimit).toBe(
      DEFAULT_MEMORY_CONFIG.projectMemorySoftLimit,
    )
    expect(DEFAULT_BUCKET_LIMITS['user-preferences'].softLimit).toBe(
      DEFAULT_MEMORY_CONFIG.userPreferencesSoftLimit,
    )
    expect(DEFAULT_BUCKET_LIMITS['auditor-identity'].softLimit).toBe(
      DEFAULT_MEMORY_CONFIG.auditorIdentitySoftLimit,
    )
    expect(DEFAULT_MAX_ADDS_PER_CALL).toBe(DEFAULT_MEMORY_CONFIG.maxAddsPerCall)
  })
})

describe('loadModuleConfig', () => {
  it('文件不存在时返回默认值且不写盘', async () => {
    const memory = await loadModuleConfig(dataDir, 'memory')
    expect(memory).toEqual(DEFAULT_MEMORY_CONFIG)
    await expect(fs.access(path.join(dataDir, 'memory.json'))).rejects.toThrow()
  })

  it('只写部分字段时，其余取默认', async () => {
    await fs.writeFile(
      path.join(dataDir, 'memory.json'),
      JSON.stringify({ maxTurnChars: 8000 }),
      'utf8',
    )
    const memory = await loadModuleConfig(dataDir, 'memory')
    expect(memory.maxTurnChars).toBe(8000)
    expect(memory.projectMemorySoftLimit).toBe(DEFAULT_MEMORY_CONFIG.projectMemorySoftLimit)
  })

  it('未知字段被忽略', async () => {
    await fs.writeFile(
      path.join(dataDir, 'lark.json'),
      JSON.stringify({ 未知: 1, dedup: { maxEntries: 100 } }),
      'utf8',
    )
    const lark = await loadModuleConfig(dataDir, 'lark')
    expect(lark.dedup.maxEntries).toBe(100)
    expect(lark.reconnect).toEqual(DEFAULT_LARK_CONFIG.reconnect)
  })

  it('空 harness.json → 全部可选字段缺省', async () => {
    await fs.writeFile(path.join(dataDir, 'harness.json'), '{}', 'utf8')
    const harness = await loadModuleConfig(dataDir, 'harness')
    expect(harness.turnTimeoutMs).toBeUndefined()
    expect(harness.sessionIdleTimeoutSeconds).toBeUndefined()
  })

  it('JSON 损坏时报错并指出文件', async () => {
    await fs.writeFile(path.join(dataDir, 'memory.json'), '{ bad', 'utf8')
    await expect(loadModuleConfig(dataDir, 'memory')).rejects.toThrow(/Invalid JSON/)
  })

  it('loadModuleConfigs 一次读四个文件', async () => {
    const configs = await loadModuleConfigs(dataDir)
    expect(configs.memory).toEqual(DEFAULT_MEMORY_CONFIG)
    expect(configs.orchestration).toEqual(DEFAULT_ORCHESTRATION_CONFIG)
    expect(configs.lark).toEqual(DEFAULT_LARK_CONFIG)
    expect(configs.harness).toEqual({})
  })
})

describe('校验', () => {
  it('整数越界抛出带字段名的错误', () => {
    expect(() => normalizeMemoryConfig({ projectMemorySoftLimit: 0 }, 'memory.json')).toThrow(
      /"projectMemorySoftLimit" in memory.json/,
    )
  })

  it('非整数抛出错误', () => {
    expect(() => normalizeMemoryConfig({ maxTurnChars: 1.5 }, 'memory.json')).toThrow(/integer/)
  })

  it('嵌套字段用点号路径报错', () => {
    expect(() =>
      normalizeOrchestrationConfig({ worker: { watchdog: { maxToolCalls: 0 } } }, 'orchestration.json'),
    ).toThrow(/"worker\.watchdog\.maxToolCalls"/)
  })

  it('非对象子节抛错', () => {
    expect(() => normalizeLarkConfig({ reconnect: 5 }, 'lark.json')).toThrow(/"reconnect"/)
  })

  it('合法覆盖值被采纳', () => {
    const config = normalizeOrchestrationConfig(
      { circuit: { autoRestart: 3 }, worker: { nudgeLimit: 5 } },
      'orchestration.json',
    )
    expect(config.circuit.autoRestart).toBe(3)
    expect(config.worker.nudgeLimit).toBe(5)
    expect(config.inbound.maxRounds).toBe(DEFAULT_ORCHESTRATION_CONFIG.inbound.maxRounds)
  })

  it('harness.disabledMcpServers：去空白、丢空串；未设时不写该字段', () => {
    expect(normalizeHarnessConfig({ disabledMcpServers: ['unity', ' playwright ', ''] })).toEqual({
      disabledMcpServers: ['unity', 'playwright'],
    })
    expect(normalizeHarnessConfig({ workerMcpServers: [] })).toEqual({})
    expect(normalizeHarnessConfig({})).toEqual({})
  })

  it('harness.disabledMcpServers 不是字符串数组 → 报错', () => {
    expect(() => normalizeHarnessConfig({ disabledMcpServers: ['unity', 1] })).toThrow(
      /"disabledMcpServers"/,
    )
    expect(() => normalizeHarnessConfig({ disabledMcpServers: 'unity' })).toThrow(
      /"disabledMcpServers"/,
    )
  })
})
