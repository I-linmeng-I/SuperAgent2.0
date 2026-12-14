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
  /** `project-memory`（L1）活跃条目软上限（超过触发单次整桶整理） */
  projectMemorySoftLimit: number
  /** `user-preferences`（L2）活跃条目软上限（超过触发单次整桶整理） */
  userPreferencesSoftLimit: number
  /** `auditor-identity`（L2）活跃条目软上限（超过触发单次整桶整理） */
  auditorIdentitySoftLimit: number
  /** 单次记忆更新最多新建条目数 */
  maxAddsPerCall: number
  /** 记忆更新按轮次分批的批大小 */
  maxTurnsPerBatch: number
  /** 单轮文本送入记忆归纳前的截断字符数 */
  maxTurnChars: number
  /** 单次记忆更新允许的 LLM 调用上限 */
  maxLlmCallsPerUpdate: number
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
    /**
     * 长轮进度播报间隔（**分钟**）；`0` = 关闭。
     *
     * 一轮动辄一小时，用户在此之前完全看不到过程（只能手发 `/status` 采样）。
     * 播报只读执行层的运行中快照，不落库、不进任何会话历史。
     */
    progressEveryMinutes: number
    /** 播报里附带的思考链末尾字数（0 = 不附） */
    progressReasoningChars: number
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
  /**
   * **所有会话**统一禁用的 MCP server 名（`~/.copilot/mcp-config.json` 里的键）。
   *
   * 为什么需要：任何一个**握手卡住**的 stdio server（典型：Unity relay 在编辑器
   * 没开时不自报 ready）会让**每次建会话**多等约 60 秒，与 `enableConfigDiscovery`
   * 无关，也不是模型/思考强度的问题。实测见 `docs/test/harness-byok.md`。
   *
   * 注意：`mcp.servers = {}` 拦不住发现来的 server，只有 `disabledServers` 有效。
   * 空/未设 = 不额外禁用。
   */
  disabledMcpServers?: string[]
}

export interface ModuleConfigs {
  memory: MemoryConfig
  orchestration: OrchestrationConfig
  lark: LarkConfig
  harness: HarnessConfig
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  projectMemorySoftLimit: 160,
  userPreferencesSoftLimit: 100,
  auditorIdentitySoftLimit: 50,
  maxAddsPerCall: 10,
  maxTurnsPerBatch: 20,
  maxTurnChars: 3000,
  maxLlmCallsPerUpdate: 20,
  sqliteBusyTimeoutMs: 5000,
}

export const DEFAULT_ORCHESTRATION_CONFIG: OrchestrationConfig = {
  circuit: {
    autoRestart: 1,
    /**
     * 连续打回上限：达到即挂起并请用户定（重开 / 驳回 / 继续说）。
     *
     * 取 3 是实测出来的：很多打回是历史遗留的门禁没修干净，第一遍修了一部分、
     * 第二遍才收敛；卡在 2 会把本来再修一次就好的活推给人。
     */
    rejectStreak: 3,
    gateFailStreak: 2,
    // 必须 ≥ `worker.nudgeLimit`：本棒没 stalled 时也会把 nudgeCount 交给熔断判，
    // 两边不一致会让「续跑到第 3 次」被熔断提前误杀。
    nudgeCount: 3,
    restateRound: 1,
  },
  worker: {
    watchdog: {
      // 真实任务一小时起步，10 分钟会把正常轮次反复掐断 → 只留硬止损。
      maxElapsedMs: 60 * 60 * 1000,
      maxToolCalls: 200,
      maxIdenticalToolCalls: 5,
    },
    nudgeLimit: 3,
    progressEveryMinutes: 10,
    progressReasoningChars: 300,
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

/**
 * 诊断日志（`data/logs/`）的运行参数。
 *
 * 只承载「错误 / 未捕获异常」这类事后排查必需的信息，不是访问日志：
 * 正常流程不写，所以量很小。上限由轮转保证 —— 总占用 ≤ `maxFileBytes × maxFiles`。
 *
 * 不并入 `ModuleConfigs`：它不影响任何业务流程，也不进面板设置页；
 * 覆盖入口是 `data/logs.json`（可选，缺省用本文件默认值）。
 */
export interface LogConfig {
  /** 相对 `data/` 的子目录 */
  dir: string
  /** 单个文件的大小上限（字节），超过即轮转 */
  maxFileBytes: number
  /** 保留的文件数（含当前文件）；1 = 永不轮转、每次清空重写 */
  maxFiles: number
}

export const DEFAULT_LOG_CONFIG: LogConfig = {
  dir: 'logs',
  maxFileBytes: 1024 * 1024,
  maxFiles: 5,
}

export const LOG_CONFIG_FILE = 'logs.json'


export const MODULE_CONFIG_FILES = {
  memory: 'memory.json',
  orchestration: 'orchestration.json',
  lark: 'lark.json',
  harness: 'harness.json',
} as const

export type ModuleConfigName = keyof typeof MODULE_CONFIG_FILES

// ---------------------------------------------------------------------------
// 全局配置（`data/config.json`）的默认值
// ---------------------------------------------------------------------------

/** 面板默认端口（`web.port` 缺失时） */
export const DEFAULT_WEB_PORT = 4321

/**
 * 网页类任务分配端口的起始值（含）。
 *
 * 从 4400 起、避开面板端口：多任务并行时每个任务拿一个独立端口写进章程，
 * 工人照着监听，用户在飞书里点 `http://127.0.0.1:<port>`。
 * 池子满（100 个）就退回「不注入端口」，任务照常跑。
 */
export const TASK_WEB_PORT_START = 4400

/** 网页类任务分配端口的结束值（含） */
export const TASK_WEB_PORT_END = 4499

/**
 * 启动时是否自动打开面板：
 * - `bootstrap`：仅首次初始化（配置未就绪）时打开
 * - `always`：每次启动都打开
 * - `never`：都不打开，只打印 URL
 */
export const BROWSER_OPEN_MODES = ['bootstrap', 'always', 'never'] as const
export type BrowserOpenMode = (typeof BROWSER_OPEN_MODES)[number]

/** 默认：仅首次初始化时自动打开 */
export const DEFAULT_BROWSER_OPEN_MODE: BrowserOpenMode = 'bootstrap'

/**
 * 内建的「软件订阅」供应商名。
 *
 * 它不对应 `data/config.json providers` 里的 BYOK 条目，而是让会话直接使用
 * harness 自己登录的订阅（Copilot / ZCode / Codex）。模型清单按 harness 动态拉取，
 * 因此不写进 `models[]` 登记表。
 */
export const SOFTWARE_SUBSCRIPTION_PROVIDER = '软件订阅'

/**
 * 角色指向的 BYOK 供应商被删除后退化用的模型。
 *
 * `auto` 是 Copilot 订阅的通用默认（`panel/assets.ts` 与 `panel/projects.ts` 同源）。
 */
export const SUBSCRIPTION_FALLBACK_MODEL = 'auto'

export function isSoftwareSubscriptionProvider(name: unknown): boolean {
  return name === SOFTWARE_SUBSCRIPTION_PROVIDER
}

/** 非法值一律退回默认：`config.json` 是手改入口，不因为它启动失败 */
export function normalizeBrowserOpenMode(value: unknown): BrowserOpenMode {
  return typeof value === 'string' && (BROWSER_OPEN_MODES as readonly string[]).includes(value)
    ? (value as BrowserOpenMode)
    : DEFAULT_BROWSER_OPEN_MODE
}

/**
 * 归一化面板端口。
 *
 * 必须是 1–65535 的整数；越界 / 小数 / 非数字一律退回默认。
 * 只做 `typeof === 'number'` 不够：`net.listen(99999)` 会同步抛
 * `ERR_SOCKET_BAD_PORT`，面板直接起不来且没有降级。
 */
export function normalizeWebPort(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
    ? value
    : DEFAULT_WEB_PORT
}
