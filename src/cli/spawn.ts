/**
 * Copilot CLI 子进程：唯一启动 `copilot` 的地方。
 *
 * 参数依据（本机实测）：
 * - `copilot --help`：`--output-format json`（JSONL）、`--available-tools`、`--allow-tool`、
 *   `--allow-all-tools`、`--agent`、`--add-dir`、`--model`、`--reasoning-effort`、
 *   `--session-id`、`--usage-output-file`、`--disable-builtin-mcps`
 * - `copilot --help` 的 reasoning 取值：`none|minimal|low|medium|high|xhigh|max`，
 *   且 `supported levels depend on the model`
 * - `copilot help permissions`：`--available-tools` 只决定「模型能看见哪些工具」；
 *   授权是另一套 `--allow-tool kind(argument)` 规则。非交互模式无法弹确认，
 *   没有匹配的 allow 规则时工具请求一律被拒 —— 这就是「跑完、exitCode 0、文件没改」的成因。
 * - `copilot help parallel-work`：`prompt given with -i, -p or piped stdin` ⇒ 指令走 stdin，
 *   避开 Windows 32767 字符命令行上限，也不经过 shell。
 * - `copilot help providers-env`：BYOK 用 `COPILOT_PROVIDER_*`；显式设置
 *   `COPILOT_PROVIDERS_CONFIG` 会覆盖这些变量，所以必须先清掉父进程残留。
 * - 自定义 agent：`--agent <name>` + `--add-dir <dir>` 加载 `<dir>/.github/agents`。
 *   `--add-dir` 的相对路径按子进程 cwd 解析，而 cwd 是会话目录，所以必须给绝对路径。
 *   **worker 例外**：工人的 agent 属于被接管的项目（在 worktree 内），不加载包工头定义。
 *
 * 边界（docs/framework.md §4.5）：不做业务判断、不重试、不发消息、不碰 git。
 */

import { spawn, type ChildProcess } from 'node:child_process'
// 用命名空间导入，避免依赖 esModuleInterop 配置
import * as fs from 'node:fs'
import * as path from 'node:path'

import { createJsonlParser, type AgentRunResult } from './parse.js'

export type Role = 'router' | 'planner' | 'worker' | 'memory'

/** `copilot --help` 的完整取值；实际可用档位取决于模型 */
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type Reasoning = (typeof REASONING_LEVELS)[number]

/**
 * 项目级默认三档（docs/framework.md §6）。CLI 支持 7 档，但 project.json 默认只开放这三档，
 * 需要更高档时由项目配置显式放开。校验在 config/project.ts，类型层不拦。
 */
export const PROJECT_DEFAULT_REASONING: readonly Reasoning[] = ['minimal', 'low', 'medium']

/** 配置层错误：参数不可能跑通时在启动子进程前就抛，而不是让它静默跑成空结果 */
export class CliConfigError extends Error {
  readonly role: Role | undefined

  constructor(message: string, role?: Role) {
    super(message)
    this.name = 'CliConfigError'
    this.role = role
  }
}

/** 全局 providers 里的一个供应商（OpenAI 兼容协议） */
export interface ProviderConfig {
  baseUrl: string
  type: 'openai' | 'azure' | 'anthropic' | 'google'
  apiKey?: string
}

/**
 * 已解析的角色选型（config/resolve.ts 的产物）。
 * 字段来自 project.json 的 models key + providers 展开。
 */
export interface RoleConfig {
  provider: ProviderConfig
  model: string
  reasoning: Reasoning
  /**
   * 模型能看见的工具（`--available-tools`）。空数组 = 不加该参数，即可见全部。
   * 注意：可见不等于可用，授权看 `allowRules`。
   */
  tools: string[]
  /**
   * `--allow-tool` 规则，写法见 `copilot help permissions`：`write`、`read`、`shell(git:*)`。
   * 非交互模式下缺规则 ⇒ 所有工具请求被拒，因此 buildArgs 会直接报错而不是静默跑空。
   */
  allowRules: string[]
  /** 显式放开所有工具（`--allow-all-tools`）。只在沙箱边界已确认时使用 */
  allowAll?: boolean
  /**
   * 自定义 agent 名（`--agent`）。定义文件在包工头 agents 目录内，
   * 或 worker 时在被接管项目自己的 `.github/agents/`。
   */
  agent?: { name: string }
}

export interface CliRunRequest {
  role: Role
  /**
   * 子进程工作目录 = 会话目录，不是仓库根：
   * 项目会话 `data/projects/<projectId>/`，任务会话 `data/projects/<projectId>/<taskId>`；
   * worker 自己的 worktree 才是它的 cwd。
   */
  cwd: string
  /** 指令正文。经 stdin 传入，不受命令行长度限制 */
  instruction: string
  roleConfig: RoleConfig
  /** 复用同一会话（返工、跨轮记忆），对应 `--session-id` */
  sessionId?: string
  /** 可执行文件名覆盖，默认为本机 copilot */
  executable?: string
  /**
   * 包工头 agent 定义根目录覆盖，默认为仓库根的 `src/agents/prompts`。
   * worker 忽略此字段：它不加载任何包工头定义。
   */
  agentsDir?: string
  /** 超时即杀进程树；不重试。超时会在结果里标 timedOut */
  timeoutMs?: number
  /** 传 `--usage-output-file`，便于事后看用量 */
  usageFile?: string
}

/** 端口定义，后续随 domain/ports.ts 落地时上移 */
export interface CliPort {
  run(request: CliRunRequest): Promise<AgentRunResult>
}

/** 子进程启动签名；测试接缝用，默认实现即 node:child_process.spawn */
export type SpawnImpl = (
  command: string,
  args: readonly string[],
  options: Parameters<typeof spawn>[2],
) => ChildProcess

/** 进程树终止签名；测试接缝用，默认实现见 defaultTerminateTree */
export type TerminateImpl = (child: ChildProcess, force: boolean) => void

export interface CliPortOptions {
  executable?: string
  /** 测试接缝：替换子进程启动。生产不传 */
  spawnImpl?: SpawnImpl
  /** 测试接缝：替换进程树终止。生产不传 */
  terminateImpl?: TerminateImpl
}

/** 包工头 agent 定义根目录，相对仓库根。其下需有 `.github/agents/` */
export const FOREMAN_AGENTS_SUBPATH = 'src/agents/prompts'

let cachedForemanAgentsDir: string | undefined

/** 从当前模块向上找含 package.json 的目录，dev（src/）与构建后（dist/）都能命中 */
function findRepoRoot(start: string): string {
  let dir = start
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) {
      throw new CliConfigError(`从 ${start} 向上找不到 package.json，无法定位仓库根`)
    }
    dir = parent
  }
}

/**
 * 包工头 agent 目录的绝对路径。
 * 必须是绝对路径：`--add-dir` 的相对路径按子进程 cwd（会话目录）解析，会失效。
 */
export function resolveForemanAgentsDir(): string {
  if (cachedForemanAgentsDir !== undefined) return cachedForemanAgentsDir
  const dir = path.join(findRepoRoot(import.meta.dirname), FOREMAN_AGENTS_SUBPATH)
  const agentsDir = path.join(dir, '.github', 'agents')
  if (!fs.existsSync(dir)) {
    throw new CliConfigError(
      `包工头 agent 目录不存在：${dir}（应包含 ${agentsDir}）`,
    )
  }
  cachedForemanAgentsDir = dir
  return dir
}

/**
 * 拼装 CLI 参数。
 * 不传 `-C`：工作目录由 spawn 的 cwd 选项给，避免路径参与 shell 解析。
 * 不传 `-p`：指令走 stdin，见文件头说明。
 */
export function buildArgs(request: CliRunRequest): string[] {
  const config = request.roleConfig
  const reasoning = config.reasoning

  if (!REASONING_LEVELS.includes(reasoning)) {
    throw new CliConfigError(
      `未知 reasoning 档位 "${String(reasoning)}"，可选：${REASONING_LEVELS.join('/')}`,
      request.role,
    )
  }

  // 非交互模式没有 allow 规则就什么都跑不动，这会在上层表现为「工人什么都没改」
  if (config.tools.length > 0 && config.allowRules.length === 0 && config.allowAll !== true) {
    throw new CliConfigError(
      `角色 ${request.role} 限制了可用工具，却没有一条 allow 规则：非交互模式会拒绝所有工具请求` +
        `（表现为跑完、exitCode 0、文件未改）。请补 allowRules，或显式设 allowAll=true`,
      request.role,
    )
  }

  const args: string[] = [
    '--output-format',
    'json',
    '--no-color',
    '--no-auto-update',
    '--no-ask-user',
    // 内置 MCP 会拖慢启动并扩大工具面；本项目不需要
    '--disable-builtin-mcps',
    '--model',
    config.model,
    '--reasoning-effort',
    reasoning,
  ]

  if (config.tools.length > 0) args.push('--available-tools', ...config.tools)
  for (const rule of config.allowRules) args.push('--allow-tool', rule)
  if (config.allowAll === true) args.push('--allow-all-tools')

  const agent = config.agent
  if (agent !== undefined) {
    args.push('--agent', agent.name)
    // worker 的 agent 在目标项目 / worktree 内，绝不能把包工头定义载进来
    if (request.role !== 'worker') {
      args.push('--add-dir', request.agentsDir ?? resolveForemanAgentsDir())
    }
  }

  if (request.sessionId !== undefined) args.push('--session-id', request.sessionId)
  if (request.usageFile !== undefined) args.push('--usage-output-file', request.usageFile)

  return args
}

/**
 * 每次运行前清空所有 provider 相关变量，再按角色写入。
 * 原因（`copilot help providers-env`）：父进程残留的 `COPILOT_PROVIDER_API_KEY` 会被复用，
 * 而 `COPILOT_PROVIDERS_CONFIG` 指定文件时「a file named there wins over the variables」，
 * 会让 BYOK 整个被绕过。两者都必须是本角色自己的值或不存在。
 */
const PROVIDER_ENV_KEYS = [
  'COPILOT_PROVIDERS_CONFIG',
  'COPILOT_PROVIDER_BASE_URL',
  'COPILOT_PROVIDER_TYPE',
  'COPILOT_PROVIDER_API_KEY',
  'COPILOT_PROVIDER_API_KEY_COMMAND',
  'COPILOT_PROVIDER_BEARER_TOKEN',
  'COPILOT_PROVIDER_WIRE_API',
  'COPILOT_PROVIDER_TRANSPORT',
  'COPILOT_PROVIDER_AZURE_API_VERSION',
  'COPILOT_PROVIDER_HEADERS',
  'COPILOT_PROVIDER_MODEL_ID',
  'COPILOT_PROVIDER_WIRE_MODEL',
  'COPILOT_PROVIDER_MAX_PROMPT_TOKENS',
  'COPILOT_PROVIDER_MAX_OUTPUT_TOKENS',
  'COPILOT_PROVIDER_VISION',
  'COPILOT_MODEL',
] as const

export function buildEnv(
  config: RoleConfig,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of PROVIDER_ENV_KEYS) delete env[key]

  env.COPILOT_PROVIDER_BASE_URL = config.provider.baseUrl
  env.COPILOT_PROVIDER_TYPE = config.provider.type
  env.COPILOT_MODEL = config.model
  if (config.provider.apiKey !== undefined) {
    env.COPILOT_PROVIDER_API_KEY = config.provider.apiKey
  }
  return env
}

interface ResolvedExecutable {
  command: string
  preArgs: string[]
}

/**
 * Windows 上 `copilot` 是 npm 的 .cmd / .ps1 垫片，Node 无 shell 启动不了。
 * 所以走 `node <npm-loader.js>` 直启：argv 不经 shell，指令与路径都不会被二次拆分。
 * 找不到 loader 就报错，不退回 shell —— shell 会把 argv 拼成一条命令串，多行 prompt 会在第一个换行处断掉。
 */
function resolveExecutable(override?: string): ResolvedExecutable {
  if (override !== undefined && override.length > 0) {
    return { command: override, preArgs: [] }
  }
  if (process.platform !== 'win32') {
    return { command: 'copilot', preArgs: [] }
  }

  const npmRoot = process.env.APPDATA ?? ''
  const loader =
    npmRoot.length > 0
      ? path.join(npmRoot, 'npm', 'node_modules', '@github', 'copilot', 'npm-loader.js')
      : ''
  if (loader.length === 0 || !fs.existsSync(loader)) {
    throw new CliConfigError(
      `找不到 copilot 的 npm loader（${loader.length > 0 ? loader : 'APPDATA 未设置'}）。` +
        `请安装 @github/copilot，或用 executable 指定一个 node 可直接执行的文件`,
    )
  }
  return { command: process.execPath, preArgs: [loader] }
}

/** cwd 不存在时报错信息就只有一个 ENOENT，这里提前给出可读原因 */
function assertDirectory(dir: string, role: Role): void {
  let stat: fs.Stats
  try {
    stat = fs.statSync(dir)
  } catch {
    throw new CliConfigError(`角色 ${role} 的工作目录不存在：${dir}`, role)
  }
  if (!stat.isDirectory()) {
    throw new CliConfigError(`角色 ${role} 的工作目录不是目录：${dir}`, role)
  }
}

/** stderr 捕获上限，避免长任务刷日志吃满内存 */
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024
/** SIGTERM 无效时的升级间隔。Windows 上 taskkill 已带 /F，这里主要给 POSIX 用 */
const KILL_GRACE_MS = 3000

/** 杀进程树：copilot 自己会起子进程，只杀直接子进程会留下孤儿让 close 永不触发 */
export function defaultTerminateTree(child: ChildProcess, force: boolean): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM')
  } catch {
    // 已经退出
  }
}

export function createCliPort(options: CliPortOptions = {}): CliPort {
  const spawnChild: SpawnImpl = options.spawnImpl ?? spawn
  const terminate: TerminateImpl = options.terminateImpl ?? defaultTerminateTree

  return {
    run(request: CliRunRequest): Promise<AgentRunResult> {
      assertDirectory(request.cwd, request.role)
      const resolved = resolveExecutable(request.executable ?? options.executable)
      const args = [...resolved.preArgs, ...buildArgs(request)]
      const env = buildEnv(request.roleConfig)

      return new Promise<AgentRunResult>((resolve, reject) => {
        const child = spawnChild(resolved.command, args, {
          cwd: request.cwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })

        const parser = createJsonlParser()
        const stderrParts: string[] = []
        let stderrBytes = 0
        let stderrTruncated = false
        let timedOut = false
        let timeoutTimer: NodeJS.Timeout | undefined
        let escalationTimer: NodeJS.Timeout | undefined

        const clearTimers = (): void => {
          if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
          if (escalationTimer !== undefined) clearTimeout(escalationTimer)
        }

        child.stdout?.setEncoding('utf8')
        child.stderr?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => parser.push(chunk))
        child.stderr?.on('data', (chunk: string) => {
          if (stderrTruncated) return
          const bytes = Buffer.byteLength(chunk, 'utf8')
          if (stderrBytes + bytes > MAX_CAPTURE_BYTES) {
            stderrParts.push(chunk.slice(0, MAX_CAPTURE_BYTES - stderrBytes))
            stderrParts.push(`\n[stderr 超过 ${MAX_CAPTURE_BYTES} 字节，后续被截断]`)
            stderrBytes = MAX_CAPTURE_BYTES
            stderrTruncated = true
            return
          }
          stderrBytes += bytes
          stderrParts.push(chunk)
        })

        // 指令走 stdin：不受命令行长度限制，也不经过 shell
        child.stdin?.on('error', () => {
          // 子进程提前退出时的 EPIPE；结果由 close 事件负责
        })
        child.stdin?.end(request.instruction, 'utf8')

        if (request.timeoutMs !== undefined) {
          timeoutTimer = setTimeout(() => {
            timedOut = true
            terminate(child, false)
            escalationTimer = setTimeout(() => terminate(child, true), KILL_GRACE_MS)
          }, request.timeoutMs)
        }

        child.on('error', (error) => {
          clearTimers()
          reject(error)
        })

        child.on('close', (code, signal) => {
          clearTimers()
          try {
            resolve(
              parser.finish({
                exitCode: code,
                signal,
                timedOut,
                stderr: stderrParts.join(''),
              }),
            )
          } catch (error) {
            reject(error)
          }
        })
      })
    },
  }
}
