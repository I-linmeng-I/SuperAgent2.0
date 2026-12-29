/**
 * 编排层装配（docs/orchestration.md §2.1 `flows/index.ts`）。
 *
 * 只做「把端口接成可调用的 handler」，不含业务判断。
 * 进程入口 `src/index.ts` 负责真正的 IO 构造。
 */

import type { InboundMessage } from '../domain/message.js'
import type { MergeAction, MergeCardInput, ReplyTarget } from '../domain/ports.js'

import { createMaintenanceScheduler, type MaintenanceScheduler } from './maintenance.js'
import {
  handleInbound,
  handleRecalledUserMessage,
  restartTask as runRestartTask,
  retryPermissionCreate,
  type InboundDeps,
  type InboundOutcome,
  type RecalledUserMessageInput,
} from './inbound.js'
import {
  handleMergeDecision,
  type MergeDecisionInput,
  type MergeDecisionResult,
} from './merge-decision.js'
import { Notifier, type NotifyLarkPort } from './notify.js'
import { TaskDirector } from './director.js'
import { FileMemoryPort } from './memory-port.js'
import { runGates, type GateResultSummary, type GateRunInput } from './gate.js'
import type { CommandPort, GitPort, MemoryPort, TranscriptPort } from './ports.js'
import type { FileChangeStat } from '../git/index.js'
import type { AnnounceDetail } from '../domain/gates.js'
import { checkPhaseTransition } from './task-state.js'
import type { AgentRuntimePort } from '../agents/runtime.js'
import type { CompactBucketResult, MemoryBucket } from '../memory/index.js'
import type { TaskSnapshot } from './worker-report.js'
import {
  createSettleTask,
  type SettleTaskInput,
  type SettleTaskResult,
} from './settle.js'
import type { MergeDecisionDeps } from './merge-decision.js'
import { killTaskPortOwner } from './port-alloc.js'
import {
  handleRetryCardAction,
  reportRetryableFailure,
  RetryRegistry,
  type RetryCardOutcome,
} from './retry.js'
import { RetryGate } from '../domain/retry.js'
import type { FailureKind } from '../harness/failures.js'
import { handleServiceCardAction, type ServiceCardOutcome } from './service-action.js'
import type { WatermarkStore } from './watermark-file.js'

export interface FlowsOptions {
  taskPorts: InboundDeps['taskPorts']
  runtime: AgentRuntimePort
  memory: MemoryPort
  transcript: TranscriptPort
  git: GitPort
  command: CommandPort
  lark: NotifyLarkPort
  /** 任务快照（章程 + workflow + 注入文本） */
  loadSnapshot: (projectId: string, taskId: string) => Promise<TaskSnapshot>
  /** 任务级进度存取（`progress.json`，落在任务目录、worktree 之外） */
  progress?: InboundDeps['progress']
  /** 裸 HTTP 补全（已完成条目超限时合并用） */
  chatCompletion?: InboundDeps['chatCompletion']
  worktreePathFor: (projectId: string, taskId: string) => string
  /**
   * 工具面：按**任务所属项目**解析，而不是永远取全局默认项目。
   *
   * 多项目同跑时用错项目的 `models[role].tools`，等于给这一棒发了另一套工具：
   * 既可能多给写权限，也可能缺掉必需的工具。
   */
  toolsFor(
    projectId: string,
    role: 'router' | 'planner' | 'worker' | 'memory',
  ): readonly string[] | undefined
  roleBlockFor: (agent: string) => string | undefined
  /** router 判定的角色块（`router.md`）；缺省时 router 只看得到一句产出要求 */
  routerRoleBlock?: InboundDeps['routerRoleBlock']
  /** 通信层只读状态（`/perms` `/outbox`）；缺省时指令如实回复「未接入」 */
  channel?: InboundDeps['channel']
  /** `/stop` 撤回服务启动卡时停掉任务端口上的进程；缺省 = 停止服务未接入 */
  killServicePort?: InboundDeps['killServicePort']
  /** 被权限闸门挡下的建单意图（权限卡「重试」用）；缺省 = 只能回文字让用户重发 */
  pendingCreate?: InboundDeps['pendingCreate']
  /** 播报详细度：任务级 `/verbose` > 项目配置 > `full` */
  detailFor?: (projectId: string, taskId: string) => Promise<AnnounceDetail>
  /** `/verbose on|off` 的写入口 */
  setTaskVerbose?: (projectId: string, taskId: string, on: boolean) => Promise<void>
  /**
   * 用户轮次的章程提炼入口（`update_charter`，见 `flows/charter-sync.ts`）。
   *
   * 缺省 = 不提炼；**生产必须接上**，否则章程 `confirmed_facts` 永远为空，
   * planner 的 `REJECT` 无从引用条款，只剩 `PASS` / `UNCERTAIN` 两条路。
   */
  extractCharter?: InboundDeps['extractCharter']
  /** 合并被打回时重建空 `gates.json`，让工人重写门禁 */
  resetGatesFile?: (projectId: string, taskId: string) => Promise<void>
  /** 删除任务时删整个任务目录（`raw_turn.db` / `progress.json` / `attachments/` 全清） */
  removeTaskDir?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 合并水位读写（`data/projects/<pid>/<tid>/watermark.json`）。
   *
   * 合并成功写水位 → 删除时只裁掉水位之后的轮次；没有水位才整份删目录。
   * 缺省时按旧行为：删除总是全删。
   */
  watermark?: WatermarkStore
  /** `/delete` 有水位时清空累积态的 `changes.json` / `progress.json`（无轮次粒度） */
  clearTaskChanges?: (projectId: string, taskId: string) => Promise<void>
  /** @deprecated 结单不再删附件（任务保留、可继续对话）；保留字段仅为装配兼容。 */
  removeTaskAttachments?: (projectId: string, taskId: string) => Promise<void>
  /** 将建单前暂存的附件原子迁入任务目录并入账（ORC-IN-04） */
  promoteAttachments?: InboundDeps['promoteAttachments']
  /**
   * 删除任务时把任务从 L1 `active-tasks.md` 摘掉。
   *
   * 结单保留绑定（任务可继续对话）；只有删除才摘掉。
   */
  removeTaskBinding?: (projectId: string, taskId: string) => Promise<void>
  /** 任务话题的建/并入（生产实现接 `lark.openTaskTopic` / `relayUserMessageToTask`） */
  taskTopic: {
    open(input: {
      projectId: string
      taskId: string
      chatId: string
      triggerMessageId: string
      initialText: string
      initialCard?: MergeCardInput
      title?: string
    }): Promise<{ topicId: string; rootMessageId: string }>
    relay(input: { projectId: string; taskId: string; text: string }): Promise<void>
  }
  baseBranchFor: (projectId: string) => string
  newTaskId?: () => string
  /** 新任务建好后点火即忘地跑一次更新检查（有新版则推飞书）；缺省 = 不检查 */
  onTaskStarted?: () => void
  now?: () => string
  /** 门禁是否启用（关闭时按 `none` 处理） */
  enableGates?: boolean
  /** git 层提供：worktree 相对 HEAD 的变更文件（供 `git_diff` 门禁） */
  listChangedFiles?: (worktreePath: string) => Promise<string[]>
  /** git 层提供：逐文件改动统计（`git/index.ts` 的 `diffNumstat`），供播报「本轮修改」 */
  diffStat?: (worktreePath: string) => Promise<FileChangeStat[]>
  maxRounds?: number
  /** 编排运行参数（来自 `data/orchestration.json`） */
  limits?: InboundDeps['limits']
  /** 门禁命令默认超时（毫秒），缺省取 `orchestration.json` 的 `gate.defaultTimeoutMs` */
  gateDefaultTimeoutMs?: number
}

export interface FlowTask {
  taskId: string
  title: string
  phase: string
  currentAgent: string
  updatedAt: string
  /** 任务 worktree 绝对路径（面板 Active 任务里一键打开） */
  worktreePath: string
  /**
   * 该项目此刻有没有轮次在跑（面板据此放开供应商/模型切换）。
   *
   * 是**项目级**事实，展开到每条任务上，因为面板是按项目取任务列表的；
   * 缺省（未提供）视为「没有轮次在跑」。
   */
  running?: boolean
}

export interface Flows {
  handleInbound(msg: InboundMessage): Promise<InboundOutcome>
  /** 权限卡「重试」：重新校验权限，通过就接着被挡下的那次建单开工 */
  retryPermissionCreate(input: {
    projectId: string
    token: string
    target: ReplyTarget
    operatorId?: string
  }): Promise<InboundOutcome>
  handleMergeDecision(input: MergeDecisionInput): Promise<MergeDecisionResult>
  /** 面板与 `/force-settle` 共用的结算流水线。 */
  settleTask(input: SettleTaskInput): Promise<SettleTaskResult>
  /** 面板任务列表只读 L1，不读取或拼装 Git 状态。 */
  listActiveTasks(projectId: string): Promise<FlowTask[]>
  /** 进程启动时的补跑（每项目调一次） */
  startup(projectIds: readonly string[]): Promise<void>
  /** 手动触发整桶整理（面板/运维用） */
  compactBucket(p: {
    scope: 'L1' | 'L2'
    projectId?: string
    bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
    force?: boolean
  }): Promise<CompactBucketResult>
  director: TaskDirector
  /** 可重试失败登记处（`src/index.ts` 用它判断「要不要发失败卡片」） */
  retryRegistry: RetryRegistry
  /** 发失败卡片（带「重试 / 放弃」）：只在已登记可重放的失败上生效 */
  reportRetryableFailure(input: {
    projectId: string
    taskId: string
    kind: FailureKind
    reason: string
    title?: string
    role?: string
  }): Promise<void>
  /** 处理失败卡片上的「重试 / 放弃」 */
  handleRetryCardAction(input: {
    projectId: string
    value: unknown
    messageId: string
  }): Promise<RetryCardOutcome>
  /** 处理播报卡后的「启动服务」按钮 */
  handleServiceCardAction(input: {
    projectId: string
    value: unknown
    operatorId?: string
  }): Promise<ServiceCardOutcome>
  /** 用户撤回了话题内最后一条用户消息 = 撤回（与 `/undo` 同一条流水线） */
  handleRecalledUserMessage(input: RecalledUserMessageInput): Promise<void>
  /** 任务的话题根消息被撤回 = 用户彻底不要了，直接删除任务并清理工作区 */
  abandonTask(input: { projectId: string; taskId: string }): Promise<void>
  /** 面板上的「重开任务」：与 `/reset` 同一条流水线，只是没有飞书消息可回 */
  restartTask(input: { projectId: string; taskId: string }): Promise<{ message: string }>
}

let taskCounter = 0

function defaultTaskId(): string {
  taskCounter = (taskCounter + 1) % 1_000_000
  // `entry_key` 正则只允许 `[a-z0-9-]`（禁止下划线），否则 active-tasks 整批被拒
  return `t-${Date.now().toString(36)}-${taskCounter.toString(36).padStart(3, '0')}`
}

export function createFlows(options: FlowsOptions): Flows {
  const notify = new Notifier({ lark: options.lark, transcript: options.transcript })
  const director = new TaskDirector()
  // 可重试失败：登记「哪一次入站调用失败了」+ 卡片回调的幂等门（进程内）
  const retryRegistry = new RetryRegistry()
  const retryGate = new RetryGate()
  const maintenance: MaintenanceScheduler = createMaintenanceScheduler({
    memory: options.memory,
    onDegraded: (info) => {
      console.error(`[maintenance] degraded project=${info.projectId} task=${info.taskId ?? '-'}`, info.error)
    },
  })

  const runGate = options.enableGates === false
    ? undefined
    : async (input: GateRunInput): Promise<GateResultSummary> => {
        if (!options.listChangedFiles) {
          throw new Error('gate: listChangedFiles is required for git_diff')
        }
        return runGates(
          {
            command: options.command,
            listChangedFiles: options.listChangedFiles,
            ...(options.gateDefaultTimeoutMs !== undefined
              ? { defaultTimeoutMs: options.gateDefaultTimeoutMs }
              : {}),
            ...(options.diffStat ? { diffStat: options.diffStat } : {}),
          },
          input,
        )
      }

  const deps: InboundDeps = {
    taskPorts: options.taskPorts,
    runtime: options.runtime,
    memory: options.memory,
    transcript: options.transcript,
    git: options.git,
    ...(options.listChangedFiles ? { listChangedFiles: options.listChangedFiles } : {}),
    command: options.command,
    notify,
    director,
    maintenance,
    retryRegistry,
    // 每棒结束、结单时回传工人声明的产物（`artifacts.json`）：发送统一走 Notifier，
    // 幂等键带轮次，崩溃续跑不会重复发；不同棒的同名文件（新截图覆盖旧图）照发。
    deliverArtifacts: async (input) => {
      for (const [index, artifact] of input.artifacts.entries()) {
        await notify.sendArtifact({
          projectId: input.projectId,
          taskId: input.taskId,
          sourceId: `${input.sourceId}:${artifact.relativePath}`,
          ordinal: index,
          filePath: artifact.absolutePath,
          fileName: artifact.fileName,
          kind: artifact.kind,
        })
      }
    },
    loadSnapshot: options.loadSnapshot,
    ...(options.progress ? { progress: options.progress } : {}),
    ...(options.chatCompletion ? { chatCompletion: options.chatCompletion } : {}),
    worktreePathFor: options.worktreePathFor,
    commitOps: async (_projectId, _taskId, ops) => {
      const result = await options.memory.commitBatch({
        scope: 'L1',
        project_id: _projectId,
        trigger_source: 'task_lifecycle',
        caller: 'flow',
        ops,
      })
      // 记忆层校验失败会返回 `accepted: false` 而不是抛错。
      // 这里必须抛：否则写入被拒后流程继续跑，下游只会报出与真实原因无关的
      // `task "..." has no charter`（2026-11-29 实测）。
      if (!result.accepted) {
        throw new Error(
          `记忆写入被拒（project=${_projectId} task=${_taskId}）：${result.reason}`,
        )
      }
    },
    ...(runGate ? { runGate } : {}),
    // 合并卡的「本轮修改」在无门禁时也要有改动量，所以这里单独转发
    ...(options.diffStat ? { diffStat: options.diffStat } : {}),
    ...(options.extractCharter ? { extractCharter: options.extractCharter } : {}),
    taskTopic: options.taskTopic,
    baseBranchFor: options.baseBranchFor,
    toolsFor: options.toolsFor,
    roleBlockFor: options.roleBlockFor,
    ...(options.routerRoleBlock ? { routerRoleBlock: options.routerRoleBlock } : {}),
    ...(options.channel ? { channel: options.channel } : {}),
    ...(options.killServicePort ? { killServicePort: options.killServicePort } : {}),
    ...(options.pendingCreate ? { pendingCreate: options.pendingCreate } : {}),
    ...(options.promoteAttachments ? { promoteAttachments: options.promoteAttachments } : {}),
    ...(options.detailFor ? { detailFor: options.detailFor } : {}),
    ...(options.setTaskVerbose ? { setTaskVerbose: options.setTaskVerbose } : {}),
    newTaskId: options.newTaskId ?? defaultTaskId,
    ...(options.onTaskStarted ? { onTaskStarted: options.onTaskStarted } : {}),
    now: options.now ?? (() => new Date().toISOString()),
    ...(options.maxRounds !== undefined ? { maxRounds: options.maxRounds } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  }

  const mergeDeps: MergeDecisionDeps = {
    git: options.git,
    memory: options.memory,
    transcript: options.transcript,
    notify,
    maintenance,
    worktreePathFor: options.worktreePathFor,
    // 删除任务删 worktree / 任务目录前先释放该任务的常驻会话：工人会话的 MCP 子进程
    // cwd 就是 worktree，Windows 上不先断开，`git worktree remove --force` 照样被拒。
    // 结单（批准合并）保留 worktree 与任务，不释放会话，方便继续对话。
    releaseSessions: async (projectId, taskId) => {
      await options.runtime.release(`worker:${projectId}/${taskId}`)
      await options.runtime.release(`review:${projectId}/${taskId}`)
      await options.runtime.release(`charter:${projectId}/${taskId}`)
      // 后台服务可能在会话断开后继续运行，只回收属于本任务的监听进程。
      const port = await options.memory
        .readCharter(projectId, taskId)
        .then((charter) => charter?.web_port)
        .catch(() => undefined)
      if (typeof port === 'number') {
        await killTaskPortOwner(port, options.worktreePathFor(projectId, taskId))
          .catch((error) => console.warn('[task-port]', error))
      }
    },
          ...(options.resetGatesFile ? { resetGatesFile: options.resetGatesFile } : {}),
          ...(options.removeTaskDir ? { removeTaskDir: options.removeTaskDir } : {}),
          ...(options.watermark ? { watermark: options.watermark } : {}),
          ...(options.clearTaskChanges ? { clearTaskChanges: options.clearTaskChanges } : {}),
          ...(options.removeTaskAttachments
            ? { removeTaskAttachments: options.removeTaskAttachments }
            : {}),
          ...(options.removeTaskBinding ? { removeTaskBinding: options.removeTaskBinding } : {}),
          loadCharter: (projectId, taskId) => options.memory.readCharter(projectId, taskId),
          // 合并提交信息要任务标题（loadSnapshot）与已完成事项（progress）。
          loadSnapshot: options.loadSnapshot,
          ...(options.progress ? { progress: options.progress } : {}),
          patchCharter: async (projectId, taskId, patch) => {
            const charter = await options.memory.readCharter(projectId, taskId)
            const lastTurn = options.transcript.lastTurn(projectId, taskId)
            if (!charter || !lastTurn) return
            // `merge` 必须带 body，但合并审批打回只该改阶段 —— 正文原样带回，
            // 否则一次打回就把用户的任务目标永久改成一句标记。
            const activeEntries = await options.memory.listActive('L1', projectId, 'active-tasks')
            const taskBody =
              activeEntries.find((entry) => entry.entryKey === taskId)?.body ?? ''
            // 阶段转移守卫（docs/framework.md §4.2）：非法就不写 phase，只记一行流水
            const extra: Record<string, unknown> = { ...charter, ...patch }
            if (patch.phase !== undefined) {
              const check = checkPhaseTransition(charter.phase, patch.phase)
              extra['phase'] = check.phase
              if (!check.ok) {
                options.transcript.appendHandoff(projectId, taskId, {
                  sessionId: charter.worker_session_id,
                  fromAgent: null,
                  toAgent: null,
                  verdict: 'UNCERTAIN',
                  action: '非法阶段转移',
                  reason: check.reason ?? `phase ${charter.phase} → ${String(patch.phase)} 非法`,
                  sourceTurnSeq: lastTurn.turnSeq,
                })
              }
            }
            await options.memory.commitBatch({
              scope: 'L1',
              project_id: projectId,
              trigger_source: 'task_lifecycle',
              caller: 'flow',
              ops: [
                {
                  op: 'merge',
                  bucket: 'active-tasks',
                  entry_key: taskId,
                  body: taskBody,
                  extra,
                  source_ref: {
                    kind: 'task_turn',
                    project_id: projectId,
                    task_id: taskId,
                    turn_seq: lastTurn.turnSeq,
                    ts: lastTurn.createdAt,
                  },
                },
              ],
            })
    },
  }

  // direct 决定不带 settleConflict：面板已经跑完共享流水线，最终决定若遇并发
  // 冲突必须如实失败，不能在 decide 内再次进入结算。
  const directDecision = (input: MergeDecisionInput): Promise<MergeDecisionResult> =>
    handleMergeDecision(mergeDeps, input)
  const settleTask = createSettleTask({ ...deps, decide: directDecision })
  deps.settleTask = settleTask

  /**
   * 话题根消息没了 = 用户彻底抛弃这个任务：直接删除任务并清理工作区。
   *
   * 只处理还活着的任务 —— 撤回事件与发送失败兜底（230011）可能同时到，
   * 先到的那个删完，后到的这里就查不到了。
   */
  const abandonTask = async (input: { projectId: string; taskId: string }): Promise<void> => {
    const active = await options.memory.listActive('L1', input.projectId, 'active-tasks')
    if (!active.some((entry) => entry.entryKey === input.taskId)) return
    await directDecision({
      projectId: input.projectId,
      taskId: input.taskId,
      action: 'delete',
      sourceId: `anchor-gone:${input.taskId}`,
    })
  }

  return {
    director,
    settleTask,
    retryRegistry,
    reportRetryableFailure: (input) => reportRetryableFailure({ notify, retryRegistry }, input),
    handleRetryCardAction: (input) =>
      handleRetryCardAction({ ...deps, notify, retryRegistry, retryGate }, input),
    handleServiceCardAction: (input) =>
      handleServiceCardAction(
        { memory: options.memory, worktreePathFor: options.worktreePathFor, notify },
        input,
      ),
    handleInbound: (msg) => handleInbound(deps, msg),
    handleRecalledUserMessage: (input) => handleRecalledUserMessage(deps, input),
    abandonTask,
    restartTask: async (input) => {
      // 面板没有飞书消息可回，合成一条最小入站消息只为走同一条流水线
      // （`notify` 只按 projectId / taskId 投递，不依赖 chatId）
      const msg: InboundMessage = {
        kind: 'card_action',
        projectId: input.projectId,
        taskId: input.taskId,
        isDefaultRoute: false,
        text: '',
        attachments: [],
        userId: 'panel',
        at: Date.now(),
        chatId: '',
        messageId: `panel-restart:${input.projectId}/${input.taskId}:${Date.now()}`,
        chatMode: 'topic',
        mentionedBot: false,
        deliveryMode: 'normal',
      }
      const result = await runRestartTask(deps, msg, input.taskId)
      return { message: result.message }
    },
    retryPermissionCreate: (input) => retryPermissionCreate(deps, input),
    compactBucket: (p) => options.memory.compactBucket(p),
    listActiveTasks: async (projectId) => {
      const entries = await options.memory.listActive('L1', projectId, 'active-tasks')
      return entries.map((entry) => ({
        taskId: entry.entryKey,
        title: entry.title || entry.entryKey,
        phase: typeof entry.extra['phase'] === 'string' ? entry.extra['phase'] : 'active',
        currentAgent:
          typeof entry.extra['current_agent'] === 'string'
            ? entry.extra['current_agent']
            : '',
        updatedAt: entry.updatedAt,
        // 面板「Active 任务」里显示为可点链接（系统文件管理器打开）
        worktreePath: options.worktreePathFor(projectId, entry.entryKey),
      }))
    },
    handleMergeDecision: (input) =>
      handleMergeDecision({ ...mergeDeps, settleConflict: settleTask }, input),
    async startup(projectIds) {
      for (const projectId of projectIds) {
        await maintenance.onStartup(projectId)
      }
    },
  }
}

export { FileMemoryPort }
export type { MergeAction }
