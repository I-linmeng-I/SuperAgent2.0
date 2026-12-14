/**
 * `SessionSpec` 编译（docs/orchestration.md §6.2）。
 *
 * `flows/` 不直接写 SDK 选项，四个角色的会话规格全部经这里生成。
 *
 * 最容易踩的一条：`availableTools` 的「省略」与「空数组」在两种 client mode 下语义相反 ——
 * `empty`（包工头/记忆）里 `[]` 就是零工具，`coding-agent`（工人）里省略才是全开。
 * 因此工人要全开时必须**省略**该字段（`AGENTS.md`「执行层约束」）。
 *
 * 边界：纯函数，零 IO；不建会话、不判断该不该建。
 */

import { HarnessError } from '../domain/errors.js'
import type { SessionSpec, SystemMessageMode, SystemMessageSpec } from '../harness/types.js'
import type { Role } from './ports.js'

/**
 * 复述短轮（Restate-before-Act）允许的只读工具集（§7.2）。
 *
 * 必须是 **SDK 的真实内建 wire name**（`view` / `glob` / `grep`，见
 * docs/harness-capabilities.md §4.1）。写成 `read_file` / `grep_search` / `list_dir`
 * 这类编辑器侧名字时运行时一个也不会匹配 —— 等价于零工具，复述轮连文件都读不到。
 */
export const RESTATE_READONLY_TOOLS = ['view', 'glob', 'grep'] as const

export interface SessionCwd {
  /** 包工头（`router`）与记忆归纳（`memory`）的 cwd：`data/projects` */
  projectRoot: string
  /** 任务包工头（`planner`）的 cwd：`data/projects/<pid>/<tid>` */
  taskRoot?: string
  /** 工人（`worker`）的 cwd：`.worktrees/<pid>/<tid>` */
  worktreeRoot?: string
}

export interface CompileSessionSpecInput {
  role: Role
  cwd: SessionCwd
  /** `project.json models.<role>.tools` 原样 */
  tools?: readonly string[]
  /** 已确定的会话 id；未确定时省略，由运行时生成 */
  sessionId?: string
  /** 工人复述短轮：工具面收窄为只读 */
  restate?: boolean
  /**
   * 本会话禁用的 MCP server（由 `harness/mcp.ts` 的 `disabledServersFor` 算好）。
   *
   * 政策：`router` / `planner` / `memory` 全禁；`worker` 按 `harness.json` 的
   * `workerMcpServers` 白名单。卡住的 stdio server 会让每次建会话多等约 60 秒
   * （实测见 `docs/test/harness-byok.md`）。
   */
  disabledMcpServers?: readonly string[]
  /**
   * 角色提示词正文，作为会话 system 注入（`append` 模式：追加在 SDK 原 system 之后）。
   *
   * 由装配层（`src/index.ts` 的 `compileSpec`）按会话角色算好传入，`flows/` 不做映射。
   * 省略 = 不注入（保持 SDK 原 system）。
   *
   * 为什么不写进当轮 prompt：system 恒定才能吃满 KV cache（实测 system 不变 99.6%，
   * 混入 user 消息后每次重算），且 system 层的指令权重高于 user 消息。
   */
  systemPrompt?: string
}

function requirePath(value: string | undefined, field: keyof SessionCwd, role: Role): string {
  if (!value || !value.trim()) {
    throw new HarnessError('invalid-options', `role "${role}" requires cwd.${field}`)
  }
  return value
}

/**
 * 工人的工具面：
 * - 未声明 / 空数组 / 含 `*` → **省略**（`coding-agent` 下省略 = 全开）
 * - 具体清单 → 原样使用
 */
function compileWorkerTools(tools: readonly string[] | undefined): string[] | undefined {
  if (!tools || tools.length === 0) return undefined
  if (tools.includes('*')) return undefined
  return [...tools]
}

/**
 * 角色提示词 → `systemMessage`。
 *
 * `planner` 用 `replace`（**独占** system）：它是零工具的纯裁决者，SDK 原 system 里的
 * 工具使用规范对它全是噪音，实测会把「你只负责裁决」稀释成「你可以去核实」——
 * `tests/live/planner-replay-mergecard.ts` 回放证实：同一份落盘输入，正文放 system（独占）
 * 得 `UNCERTAIN + 人工介入`，放 user 末尾得 `PASS + to_agent=null`（弹合并卡）。
 *
 * 其余角色用 `append`：SDK 原 system 里有工具使用规范、环境上下文与安全策略，
 * 全替换会一并丢掉。追加后 system 仍全程恒定，缓存命中不受影响。
 */
function compileSystemMessage(
  systemPrompt: string | undefined,
  mode: SystemMessageMode,
): {
  systemMessage?: SystemMessageSpec
} {
  if (!systemPrompt || systemPrompt.trim() === '') return {}
  return { systemMessage: { mode, content: systemPrompt } }
}

export function compileSessionSpec(input: CompileSessionSpecInput): SessionSpec {
  const { role } = input
  const system = compileSystemMessage(input.systemPrompt, role === 'planner' ? 'replace' : 'append')

  if (role === 'worker') {
    const workingDirectory = requirePath(input.cwd.worktreeRoot, 'worktreeRoot', role)
    const availableTools = input.restate
      ? [...RESTATE_READONLY_TOOLS]
      : compileWorkerTools(input.tools)

    return {
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      workingDirectory,
      // 工人读目标仓库自己的指令文件：施工条件一致（§1.3）
      skipCustomInstructions: false,
      // 文件回退走 git 快照（`git/snapshot.ts`），不再依赖 harness 的文件还原；
      // 保留捕获仅为兼容旧会话的 rewind 预览。
      trackFileChanges: true,
      enableConfigDiscovery: true,
      // 工人必须能落盘：`assisted` 的「自动批准可接受请求」需要**客户端**裁决，
      // 而我们是 headless 会话（没有审批人），SDK 一律当拒绝 —— 2026-11-30 实测：
      // 工人在 initialization 里写 README / gates.json 全被拒，任务永远产不出东西。
      // 边界不靠审批模式，靠 `availableTools` 白名单 + worktree 隔离 + 门禁（git_diff）。
      permissionMode: 'allow-all',
      ...(input.disabledMcpServers && input.disabledMcpServers.length > 0
        ? { disabledMcpServers: [...input.disabledMcpServers] }
        : {}),
      ...(availableTools ? { availableTools } : {}),
      ...system,
    }
  }

  const workingDirectory =
    role === 'planner'
      ? requirePath(input.cwd.taskRoot, 'taskRoot', role)
      : requirePath(input.cwd.projectRoot, 'projectRoot', role)

  return {
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    workingDirectory,
    // 包工头与记忆归纳必须显式跳过自定义指令文件，不依赖默认值（§1.3 硬约束）
    skipCustomInstructions: true,
    trackFileChanges: false,
    enableConfigDiscovery: true,
    // headless：没有审批人，`assisted` 下所有请求一律被拒（见 worker 分支说明）
    permissionMode: 'allow-all',
    ...(input.disabledMcpServers && input.disabledMcpServers.length > 0
      ? { disabledMcpServers: [...input.disabledMcpServers] }
      : {}),
    // 包工头零工具是刻意的：输入全由交接包注入。要放开就在 project.json 里显式填。
    availableTools: [...(input.tools ?? [])],
    ...system,
  }
}
