/**
 * `gates.json` 的纯类型与机械上限（零 IO）—— docs/orchestration.md §8.0。
 *
 * **门禁由工人在 worktree 里写、由代码机械校验、由代码执行。**
 * `planner` 既不产出命令，也不判断「门禁够不够」：它读不到源码，判不了；
 * 而且指望提示词约束住模型本来就不可靠（详见 §8.0 的取舍说明）。
 */

/** 工人写门禁的文件名（worktree 根）；`git_diff` 判定时恒排除它 */
export const GATES_FILE_NAME = 'gates.json'

/** 门禁类型闭集。`none` 不写进文件：空数组就代表无门禁。 */
export type GateKind = 'command_pass' | 'file_exists' | 'git_diff'

export const GATE_KINDS: readonly GateKind[] = ['command_pass', 'file_exists', 'git_diff']

/** 工人写进 `gates.json` 的单条门禁（字段与 `flows/gate.ts` 的 `GateSpec` 一致） */
export interface GateSpecConfig {
  /** 门禁条目 id；缺省由代码补 `C1..Cn` */
  id?: string
  type: GateKind
  /** `command_pass` */
  cmd?: string
  args?: string[]
  /** `worktree`（默认）或绝对路径 */
  cwd?: string
  timeoutMs?: number
  /** `file_exists`：相对 worktree 的路径 */
  path?: string
  /** `git_diff` */
  allow?: string[]
  deny?: string[]
}

/** 文件形态：`{ "gates": [...] }` 或裸数组都收（少一种格式错误就少一次返工） */
export interface GatesFile {
  gates: GateSpecConfig[]
}

/**
 * 机械上限（防工人乱写）。
 *
 * 这些都是**防呆**而不是「解决模型不可靠」：越界的单条被丢掉并记问题，
 * 不拒绝整份文件，也不因此重开任务（那样只会烧钱）。
 */
export const GATES_FILE_LIMITS = {
  /** 单个任务最多几条门禁 */
  maxGates: 8,
  /** 单条命令超时上限（毫秒） */
  maxTimeoutMs: 10 * 60 * 1000,
  /** 单条命令超时下限（毫秒）—— 太小必然误判失败 */
  minTimeoutMs: 1_000,
  /** 记问题的条数上限，防止一个大文件刷爆流水 */
  maxProblems: 12,
} as const

/**
 * 播报详细度。
 *
 * - `full`：工人行 + 审计行 + 门禁摘要 + 章程变更逐条
 * - `compact`：仍**每棒都发**，但只发工人行 + 判定词
 *
 * 没有任何「累积 N 棒再发」的模式：工人对用户不可见，交接消息是唯一窗口，
 * 合并就会让这几棒的产出彻底消失。
 */
export type AnnounceDetail = 'full' | 'compact'
