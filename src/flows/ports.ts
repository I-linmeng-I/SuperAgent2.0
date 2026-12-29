/**
 * 编排层端口（docs/orchestration.md §2.2）。
 *
 * 为什么不在 `src/domain/ports.ts`：domain 层禁止依赖 `memory/` / `harness/`
 * （framework.md §3），而这些端口要引用它们的类型。`flows/` 可以依赖全部，
 * 所以编排端口定义在这里，`domain/ports.ts` 保持只装通信层端口。
 *
 * 边界：只写契约，不写实现。测试时全换 fake。
 */

import type {
  ActiveTaskExtra,
  CandidateFact,
  CommitBatchResult,
  CompactBucketResult,
  ConsumerRole,
  MemoryBucket,
  MemoryEntry,
  MemoryOpBatch,
} from '../memory/index.js'
import type {
  AppendHandoffLogInput,
  AppendRawTurnInput,
  EffectEntry,
  HandoffLogRecord,
  RawTurnRecord,
  UnfinishedTask,
} from '../session/transcript.js'
import type { FileChangeStat } from '../git/index.js'
import type { SnapshotRestoreResult, WorktreeSnapshot } from '../git/snapshot.js'

/** 四个角色（§3.1） */
export type {
  AgentModelRef,
  AgentRunRequest,
  AgentRunResult,
  AgentRuntimePort,
  Role,
} from '../agents/runtime.js'

export interface CommandResult {
  exitCode: number | null
  stdoutTail: string
  stderrTail: string
  timedOut: boolean
  /** 未启用白名单时只有 `spawn-failed` 会出现（§8.1） */
  rejected?: 'not-allowed' | 'spawn-failed'
}

export interface CommandPort {
  run(spec: {
    cmd: string
    args: string[]
    cwd: string
    timeoutMs: number
    /** 追加注入到子进程的环境变量（与 `process.env` 合并，同名覆盖） */
    env?: Record<string, string>
  }): Promise<CommandResult>
}

/**
 * 合并预演结果。
 *
 * `up-to-date` = 分支已经全在基线里（重复点击 / 用户手动合过）。
 * 不能并成 `clean`：两者后续动作一样但要收紧的开关不同 —— `clean` 还要真的合，
 * `up-to-date` 直接结单，再把 `clean` 当成可合合会让重复点击报错。
 */
export type MergeProbe =
  | { status: 'clean' }
  | { status: 'up-to-date' }
  | { status: 'conflict'; files: string[] }
  /** 基线工作区有未提交改动，git 拒绝合并（不是内容冲突），需用户先提交或丢弃 */
  | { status: 'blocked'; files: string[]; detail: string }

/**
 * 原子合并的结果。冲突不抛错：并发下「预演时干净、提交时冲突」是正常竞态，
 * 由上层把任务打回工人自行解决，而不是让整个卡片回调崩掉。
 *
 * `up-to-date` = 命令成功但 HEAD 未动（已合过），不是「刚合完」。
 */
export type MergeCommitResult =
  | { status: 'merged' }
  | { status: 'up-to-date' }
  | { status: 'conflict'; files: string[] }
  | { status: 'blocked'; files: string[]; detail: string }

/**
 * 把基线合入任务 worktree 的结果。
 *
 * `worktree-dirty` = **任务 worktree 自己**有未提交 / 未跟踪改动（工人产出的素材、
 * `.DS_Store` 被系统改写等），git 拒绝合并 —— 不是内容冲突，也不是基线脏。
 * 上层先 `commitWorktree` 落盘再重试；仍脏说明有进程在持续写盘，如实报错。
 */
export type MergeBaseResult = (
  | Exclude<MergeProbe, { status: 'blocked' }>
  | { status: 'worktree-dirty'; files: string[]; detail: string }
) & { remoteUnpulled?: number; reason?: string }

export interface GitPort {
  createWorktree(projectId: string, taskId: string, baseBranch: string): Promise<string>
  /** 在 worktree 里提交本任务全部改动（预演合并前必须调，否则 task 分支为空） */
  commitWorktree(projectId: string, taskId: string, message: string, options?: { deferPendingMerge: boolean }): Promise<boolean>
  /** 把 base 合入任务 worktree；冲突时保留 MERGE_HEAD 与未合并文件，交给工人解决。 */
  mergeBaseIntoWorktree(
    projectId: string,
    taskId: string,
    baseBranch: string,
    repairedFiles?: readonly string[],
  ): Promise<MergeBaseResult>
  /** 远端 base 上本地还没拉取的提交数（只 fetch 探测，不合并）；无 origin 返回 0 */
  remoteUnpulledCount(projectId: string, baseBranch: string): Promise<number>
  probeMerge(projectId: string, taskId: string): Promise<MergeProbe>
  /**
   * 原子合并任务分支。
   *
   * `message` 由编排层按「任务标题 + 已完成事项」拼好（`flows/commit-message.ts`）；
   * 缺省时 git 层退化为 `Merge task/<taskId>`，只用于测试 / 旧调用方。
   */
  commitMerge(
    projectId: string,
    taskId: string,
    message?: string,
  ): Promise<MergeCommitResult>
  /** 提交基线工作区的未提交改动（「提交基线改动并合并」）；已经干净返回 false */
  commitBaselineChanges(projectId: string, message: string): Promise<boolean>
  /** 丢弃基线工作区的未提交改动（「丢弃基线改动并合并」）；已经干净返回 false */
  discardBaselineChanges(projectId: string): Promise<boolean>
  abortMerge(projectId: string): Promise<void>
  removeWorktree(projectId: string, taskId: string): Promise<void>
  /**
   * 本棒开始前的工作区快照（临时 index，不动工作区与当前 index）。
   *
   * 失败抛错：调用方（工人轮次）应降级为「本轮没有文件回退能力」，不能因此不开工。
   */
  snapshotWorktree(projectId: string, taskId: string): Promise<WorktreeSnapshot>
  /**
   * 相对本棒开工快照树的逐文件改动。
   *
   * 播报卡「本轮修改」只显示本棒增量就靠它；拿不到时上游退回任务累计口径。
   */
  diffSinceSnapshot(
    projectId: string,
    taskId: string,
    baseTreeOid: string,
  ): Promise<FileChangeStat[]>
  /** 还原最近一次快照（成功即消费）；没有快照返回 `no-snapshot`，还原失败抛错 */
  restoreRoundSnapshot(projectId: string, taskId: string): Promise<SnapshotRestoreResult>
  /** 还原指定快照（`flow_effects` 里记下的那一棒）；偏离重开在 fork 之后调它 */
  restoreSnapshotFrom(
    projectId: string,
    taskId: string,
    snapshot: WorktreeSnapshot,
  ): Promise<{ removedFiles: string[] }>
  /** 丢弃本棒快照（不还原） */
  clearRoundSnapshot(projectId: string, taskId: string): Promise<void>
}

export interface MemoryPort {
  /**
   * 按 `ROLE_VISIBLE_BUCKETS` 渲染注入文本（memory/render.ts）。
   *
   * `omitBuckets` 用于任务级覆盖：`/default` 后不再向模型展示项目 `workflow` 桶，
   * 否则「记忆里写着 writer/checker，校验只认 worker」会互相矛盾。
   */
  renderFor(
    role: ConsumerRole,
    q: {
      projectId: string
      taskId?: string
      omitBuckets?: readonly MemoryBucket[]
    },
  ): Promise<string>
  /** 读当前任务章程（`active-tasks` 中 `entryKey === taskId` 的 `extra`） */
  readCharter(projectId: string, taskId: string): Promise<ActiveTaskExtra | undefined>
  listActive(
    scope: 'L1' | 'L2',
    projectId: string | undefined,
    bucket?: string,
  ): Promise<MemoryEntry[]>
  /** 统一写闸门：`caller` 决定分权（`flow` / `planner` / `memory_agent` / `manual`） */
  commitBatch(batch: MemoryOpBatch): Promise<CommitBatchResult>
  /** 从原始轮次提炼候选事实（供 memory-agent 归纳，不改库） */
  candidatesFor(projectId: string, taskId: string, afterSeq: number): Promise<CandidateFact[]>
  openTask(p: {
    projectId: string
    taskId: string
    triggerSource?: 'task_lifecycle' | 'bootstrap'
  }): Promise<void>
  closeTask(p: { projectId: string; taskId: string; reason: string }): Promise<void>
  /** 异步入队增量归纳（后台单写者队列，非阻塞） */
  maintainAfterHandoff(
    projectId: string,
    taskId: string,
    opts?: { triggerSource?: 'task_lifecycle' | 'bootstrap' },
  ): Promise<void>
  maintainOnClose(projectId: string, taskId: string): Promise<void>
  /**
   * 任务被用户删除时立刻撤销该任务产生的记忆（并恢复被其覆盖的旧条、级联更新 L2）。
   *
   * `watermark` 有值（合并过的任务）：只回退 `turn_seq > watermark` 的证据，水位
   * 以下保留；缺省时全量回退（旧行为）。
   */
  maintainOnReject?(projectId: string, taskId: string, watermark?: number): Promise<void>
  maintainOnStartup(projectId: string): Promise<void>
  /** 手动触发整桶整理（面板/运维用） */
  compactBucket(p: {
    scope: 'L1' | 'L2'
    projectId?: string
    bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
    force?: boolean
  }): Promise<CompactBucketResult>
}

/**
 * 任务原版会话与副作用流水（`src/session/transcript.ts`）。
 *
 * 读通道的 `locate(ref)` 下钻由 `memory/read.ts` 直接用，不经此端口。
 */
export interface TranscriptPort {
  appendTurn(projectId: string, taskId: string, e: AppendRawTurnInput): RawTurnRecord
  appendHandoff(projectId: string, taskId: string, e: AppendHandoffLogInput): HandoffLogRecord
  /** 最新一轮（构造 L1 `sourceRef` 时必须用它，不得自己拼时间戳） */
  lastTurn(projectId: string, taskId: string): RawTurnRecord | undefined
  /** 最新一条**工人**轮次（`/stop` 重算 rewind-point 键时必须用它） */
  lastWorkerTurn(projectId: string, taskId: string): RawTurnRecord | undefined
  /** 最新一条交接（`/status` 判断「有 handoff 无播报」用）；没有返回 undefined */
  lastHandoff(projectId: string, taskId: string): HandoffLogRecord | undefined
  /** 交接流水全量（升序）；`/undo` 的 `action = '用户撤回'` 用它划合并分界 */
  listHandoffLogs(projectId: string, taskId: string): HandoffLogRecord[]
  /**
   * 尾部「连续的用户轮次」（最后一条 worker 轮次之后的全部 user 轮次）。
   *
   * `/stop` 后重发：这些轮次从未被处理过，投递时要和本轮新消息合在一起给
   * worker / planner 看（`raw_turns` 仍各落一条，不改写历史）。
   * `/undo` 分界之后的不计：被撤回的那条不能再被合并进来。
   */
  listPendingUserTurns(projectId: string, taskId: string): RawTurnRecord[]
  /**
   * 合并水位：`handoff_logs` 里 `verdict = 'PASS'` 的最大 `source_turn_seq`，
   * 没有则退化为 `MAX(raw_turns.turn_seq)`。用于合并结单打水位、删除结单按水位裁剪。
   */
  mergedTurnSeq(projectId: string, taskId: string): number | undefined
  /** 按水位裁剪 `raw_turns` / `handoff_logs`（水位以下保留） */
  pruneTurnsAfter(
    projectId: string,
    taskId: string,
    watermark: number,
  ): { turnsDeleted: number; handoffDeleted: number }
  /** 该任务是否合并过（`flow_effects` 里有 `merge` + `outcome: merged`）；水位文件丢失时的兜底 */
  hasMergedEffect(projectId: string, taskId: string): boolean
  /** 幂等副作用登记：同一 `effectKey` 第二次返回 `duplicate` */
  recordEffect(projectId: string, taskId: string, e: EffectEntry): 'applied' | 'duplicate'
  /** 读一条副作用（`/stop` 靠它取本棒起点事件 id；不存在返回 undefined） */
  getEffect(
    projectId: string,
    taskId: string,
    effectKey: string,
  ): { kind: string; payload: Record<string, unknown>; createdAt: string } | undefined
  listUnfinishedTasks(projectId: string): UnfinishedTask[]
}
