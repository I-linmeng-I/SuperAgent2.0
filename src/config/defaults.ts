/**
 * 模块级运行参数的**契约与默认值**（零依赖、零 IO）。
 *
 * 拆出本文件而非并入 `modules.ts`：`memory/types.ts` 等底层契约文件需要引用默认值，
 * 但它们声明了「零 IO」，不能顺着 `modules.ts` 把 `node:fs` 拉进类型层。
 *
 * 各业务模块的 `export const` 常量都从这里派生 —— 这里是数值的**唯一来源**。
 */

/** L1/L2 常驻记忆的运行参数 */
export interface MemoryConfig {
  /** 单桶活跃条目软上限（达上限要求 LLM 并入而非新建） */
  bucketSoftLimit: number
  /** 每轮喂给工人的 L2 强制条目数上限 */
  l2WorkerEntryLimit: number
  /** 单次记忆更新最多新建条目数 */
  maxAddsPerCall: number
  /** 记忆更新按轮次分批的批大小 */
  maxTurnsPerBatch: number
  /** 单轮文本送入记忆归纳前的截断字符数 */
  maxTurnChars: number
  /** 单次记忆更新允许的 LLM 调用上限 */
  maxLlmCallsPerUpdate: number
  /** 单桶 prune（价值仲裁）最大迭代轮数 */
  pruneMaxIterations: number
  /** SQLite busy 等待毫秒数 */
  sqliteBusyTimeoutMs: number
}

/** 编排层运行参数 */
export interface OrchestrationConfig {
  circuit: {
    /** 任务级自动重开上限（只有 /reset 归零） */
    autoRestart: number
    /** 连续打回上限 */
    rejectStreak: number
    /** 门禁连续失败上限 */
    gateFailStreak: number
    /** 同一棒内自动续跑上限 */
    nudgeCount: number
    /** 复述短轮上限 */
    restateRound: number
  }
  worker: {
    watchdog: {
      /** 单轮耗时上限（毫秒） */
      maxElapsedMs: number
      /** 单轮工具调用次数上限 */
      maxToolCalls: number
      /** 同工具同参数连续调用上限 */
      maxIdenticalToolCalls: number
    }
    /** 看门狗中止后自动续跑次数上限 */
    nudgeLimit: number
  }
  inbound: {
    /** 单条消息驱动的内部轮数上限 */
    maxRounds: number
  }
  gate: {
    /** 门禁命令默认超时（毫秒） */
    defaultTimeoutMs: number
  }
  exec: {
    /** 命令输出保留的末尾字节数 */
    tailBytes: number
  }
}

/** 飞书通信层运行参数 */
export interface LarkConfig {
  reconnect: {
    baseDelayMs: number
    maxDelayMs: number
    /** 多久没收到任何帧即判定连接陈旧 */
    staleTimeoutMs: number
    keepaliveIntervalMs: number
  }
  dedup: {
    maxEntries: number
    sweepIntervalMs: number
    compactThreshold: number
  }
  attachments: {
    downloadConcurrency: number
    downloadTimeoutMs: number
  }
}

/** 执行层运行参数 */
export interface HarnessConfig {
  /** 单轮等待超时（毫秒）；`undefined` = 不设时限 */
  turnTimeoutMs?: number
  /** 会话空闲超时（秒）；`undefined` = 交给 SDK 默认 */
  sessionIdleTimeoutSeconds?: number
}

export interface ModuleConfigs {
  memory: MemoryConfig
  orchestration: OrchestrationConfig
  lark: LarkConfig
  harness: HarnessConfig
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  bucketSoftLimit: 30,
  l2WorkerEntryLimit: 10,
  maxAddsPerCall: 5,
  maxTurnsPerBatch: 20,
  maxTurnChars: 4000,
  maxLlmCallsPerUpdate: 50,
  pruneMaxIterations: 3,
  sqliteBusyTimeoutMs: 5000,
}

export const DEFAULT_ORCHESTRATION_CONFIG: OrchestrationConfig = {
  circuit: {
    autoRestart: 1,
    rejectStreak: 2,
    gateFailStreak: 2,
    nudgeCount: 2,
    restateRound: 1,
  },
  worker: {
    watchdog: {
      maxElapsedMs: 10 * 60 * 1000,
      maxToolCalls: 80,
      maxIdenticalToolCalls: 5,
    },
    nudgeLimit: 2,
  },
  inbound: { maxRounds: 6 },
  gate: { defaultTimeoutMs: 600_000 },
  exec: { tailBytes: 4 * 1024 },
}

export const DEFAULT_LARK_CONFIG: LarkConfig = {
  reconnect: {
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    staleTimeoutMs: 60_000,
    keepaliveIntervalMs: 15_000,
  },
  dedup: { maxEntries: 50_000, sweepIntervalMs: 5_000, compactThreshold: 1_000 },
  attachments: { downloadConcurrency: 4, downloadTimeoutMs: 60_000 },
}

export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {}

export const MODULE_CONFIG_FILES = {
  memory: 'memory.json',
  orchestration: 'orchestration.json',
  lark: 'lark.json',
  harness: 'harness.json',
} as const

export type ModuleConfigName = keyof typeof MODULE_CONFIG_FILES
