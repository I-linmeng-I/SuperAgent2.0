/**
 * 进程入口（docs/framework.md §4.1）。
 *
 * 读两份配置 → 构造四类 IO → 注入端口 → 订阅飞书事件 → 转 `flows/`。
 * 不写业务判断、不认识任务语义。
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { buildRoleBlock } from './agents/role-block.js'
import { createMemoryAgent } from './agents/memory-agent.js'
import type { AgentRuntimePort, Role } from './agents/runtime.js'
import { loadWorkspaceConfig, type LoadedWorkspaceConfig } from './config/global.js'
import { loadModuleConfigs } from './config/modules.js'
import type { ProjectConfig } from './config/project.js'
import { readTaskVerbose, writeTaskVerbose } from './config/task-verbose.js'
import { buildInference } from './config/resolve.js'
import { createFlows, type Flows } from './flows/index.js'
import { createCommandPort } from './flows/exec.js'
import { FileMemoryPort } from './flows/memory-port.js'
import { parseWorkflow } from './flows/lifecycle.js'
import { resolveWorkflow } from './flows/workflow-resolve.js'
import { buildBotAddedMessage } from './flows/bootstrap.js'
import { compileSessionSpec } from './flows/spec.js'
import type { TaskSnapshot } from './flows/worker-report.js'
import { createHarnessClient } from './harness/copilot/index.js'
import { RuntimeRouter } from './harness/router.js'
import { parseChecklist } from './flows/gate.js'
import { resetGatesFile } from './flows/gates-file.js'
import type { GitPort, MemoryPort } from './flows/ports.js'
import { LarkCommLayer } from './lark/index.js'
import { createPanelDataSource, startPanelServer, type PanelServer } from './panel/index.js'
import { MemoryMaintenancePipeline } from './memory/maintenance.js'
import { SqliteMemoryStore } from './memory/store.js'
import { ProjectSessionRegistry } from './session/session-registry.js'
import { TaskTranscriptStore } from './session/transcript.js'
import { createGitPort, createGitRunner, listChangedFiles } from './git/index.js'

const DATA_DIR = 'data'
const AGENTS_DIR = join('src', 'agents', 'prompts', '.github', 'agents')

/**
 * 全局 Copilot home。
 *
 * 不做 `COPILOT_HOME` 隔离（harness-capabilities.md §4）：MCP / skills 从真实 home 读，
 * 能力面靠 `availableTools` 白名单控制。指到空目录会让包工头失去全部已配能力。
 */
const COPILOT_HOME = join(homedir(), '.copilot')

function splitSessionKey(sessionKey: string): { projectId: string; taskId?: string } {
  const [, rest = ''] = sessionKey.split(':')
  const [projectId = '', taskId] = rest.split('/')
  return { projectId, ...(taskId ? { taskId } : {}) }
}

async function readPrompt(agent: string): Promise<string | undefined> {
  const path = join(resolve(AGENTS_DIR), `${agent}.md`)
  if (!existsSync(path)) return undefined
  return readFile(path, 'utf8')
}

interface ProjectRuntime {
  project: ProjectConfig
  memoryStore: SqliteMemoryStore
  memory: FileMemoryPort
  manager: ReturnType<typeof createHarnessClient>
  worker: ReturnType<typeof createHarnessClient>
  runtime: RuntimeRouter
}

export async function start(dataDirInput: string = DATA_DIR): Promise<{
  flows: Flows
  lark: LarkCommLayer
  panel?: PanelServer
  shutdown: () => Promise<void>
}> {
  // 必须绝对：`SessionSpec.workingDirectory` 不接受相对路径（SDK 构造会话前就拒绝），
  // 且 `.worktrees` 与 repoPath 的相对拼接会落到错误位置。
  const dataDir = resolve(dataDirInput)
  const config: LoadedWorkspaceConfig = await loadWorkspaceConfig(dataDirInput)
  const modules = await loadModuleConfigs(dataDir)
  const transcript = new TaskTranscriptStore(dataDir)
  const registry = new ProjectSessionRegistry(dataDir)
  const command = createCommandPort({ maxTailBytes: modules.orchestration.exec.tailBytes })
  const gitRunner = createGitRunner()

  const roleBlocks = new Map<string, string>()
  for (const agent of ['router', 'planner', 'worker']) {
    const markdown = await readPrompt(agent)
    if (markdown) roleBlocks.set(agent, buildRoleBlock(markdown, { name: agent }))
  }

  const runtimes = new Map<string, ProjectRuntime>()
  for (const project of config.projects) {
    const memoryStore = new SqliteMemoryStore({
      dataDir,
      transcriptReader: transcript,
      busyTimeoutMs: modules.memory.sqliteBusyTimeoutMs,
    })
    const harnessOptions = {
      baseDirectory: COPILOT_HOME,
      ...(modules.harness.sessionIdleTimeoutSeconds !== undefined
        ? { sessionIdleTimeoutSeconds: modules.harness.sessionIdleTimeoutSeconds }
        : {}),
    }
    const manager = createHarnessClient({ ...harnessOptions, mode: 'empty' })
    const worker = createHarnessClient({ ...harnessOptions, mode: 'coding-agent' })

    const runtime = new RuntimeRouter({
      managers: manager,
      workers: worker,
      registry,
      inferenceFor: (role) => buildInference(config.global, project, [role as Role]),
      compileSpec: (req, sessionId) => {
        const { taskId } = splitSessionKey(req.sessionKey)
        const worktreeRoot = taskId
          ? join(dataDir, '..', '.worktrees', project.id, taskId)
          : undefined
        const taskRoot = taskId ? join(dataDir, 'projects', project.id, taskId) : undefined
        return compileSessionSpec({
          role: req.role,
          cwd: {
            projectRoot: join(dataDir, 'projects'),
            ...(taskRoot ? { taskRoot } : {}),
            ...(worktreeRoot ? { worktreeRoot } : {}),
          },
          ...(req.tools ? { tools: req.tools } : {}),
          ...(sessionId ? { sessionId } : {}),
        })
      },
      onSessionLost: (req, previous) => {
        console.warn(`[router] session lost key=${req.sessionKey} previous=${previous}，将重建`)
      },
    })

    const agent = createMemoryAgent({
      runtime,
      projectId: project.id,
      ...(await readPrompt('memory').then((markdown) =>
        markdown ? { promptMarkdown: markdown } : {},
      )),
    })
    const pipeline = new MemoryMaintenancePipeline({
      store: memoryStore,
      transcriptReader: transcript,
      agent,
      softLimit: modules.memory.bucketSoftLimit,
      l2WorkerEntryLimit: modules.memory.l2WorkerEntryLimit,
      maxAddsPerCall: modules.memory.maxAddsPerCall,
      maxTurnsPerBatch: modules.memory.maxTurnsPerBatch,
      maxTurnChars: modules.memory.maxTurnChars,
      maxLlmCallsPerUpdate: modules.memory.maxLlmCallsPerUpdate,
    })
    const memory = new FileMemoryPort({ store: memoryStore, pipeline, transcript })

    runtimes.set(project.id, { project, memoryStore, memory, manager, worker, runtime })
  }

  const primary = runtimes.get(config.defaultProject.id) ?? [...runtimes.values()][0]
  if (!primary) throw new Error('no project configured')

  /**
   * 按 `projectId` 分发到各自项目的端口。
   *
   * 编排层是按消息携带的项目坐标工作的（`flows/inbound.ts` 全程透传 `msg.projectId`），
   * 而 `createFlows` 只接收一组端口。这两个分发器把「多项目」收敛回单组端口，
   * 避免把第一个项目的记忆库/git 用到第二个项目上。
   */
  const resolveProject = (projectId: string): ProjectRuntime => {
    const rt = runtimes.get(projectId)
    if (!rt) throw new Error(`unknown project "${projectId}"`)
    return rt
  }

  const multiRuntime: AgentRuntimePort = {
    run: (req) => resolveProject(req.projectId).runtime.run(req),
    abort: (sessionKey) => primary.runtime.abort(sessionKey),
    listRewindPoints: (projectId, sessionKey) =>
      resolveProject(projectId).runtime.listRewindPoints(projectId, sessionKey),
    rewind: (projectId, sessionKey, eventId, mode) =>
      resolveProject(projectId).runtime.rewind(projectId, sessionKey, eventId, mode),
    restart: (projectId, sessionKey) =>
      resolveProject(projectId).runtime.restart(projectId, sessionKey),
    progress: (sessionKey) => {
      for (const rt of runtimes.values()) {
        const value = rt.runtime.progress(sessionKey)
        if (value) return value
      }
      return undefined
    },
  }

  const multiMemory: MemoryPort = {
    renderFor: (role, q) => resolveProject(q.projectId).memory.renderFor(role, q),
    readCharter: (projectId, taskId) => resolveProject(projectId).memory.readCharter(projectId, taskId),
    listActive: (scope, projectId, bucket) =>
      resolveProject(projectId ?? primary.project.id).memory.listActive(scope, projectId, bucket),
    commitBatch: (batch) =>
      resolveProject(batch.project_id ?? primary.project.id).memory.commitBatch(batch),
    candidatesFor: (projectId, taskId, afterSeq) =>
      resolveProject(projectId).memory.candidatesFor(projectId, taskId, afterSeq),
    openTask: (p) => resolveProject(p.projectId).memory.openTask(p),
    closeTask: (p) => resolveProject(p.projectId).memory.closeTask(p),
    maintainAfterHandoff: (projectId, taskId, opts) =>
      resolveProject(projectId).memory.maintainAfterHandoff(projectId, taskId, opts),
    maintainOnClose: (projectId, taskId) =>
      resolveProject(projectId).memory.maintainOnClose(projectId, taskId),
    maintainOnStartup: (projectId) => resolveProject(projectId).memory.maintainOnStartup(projectId),
    pruneBucket: (p) =>
      resolveProject(p.projectId ?? primary.project.id).memory.pruneBucket(p),
  }

  const readChecklist = async (projectId: string, taskId: string): Promise<string | undefined> => {
    const path = join(dataDir, 'projects', projectId, taskId, 'checklist.md')
    if (!existsSync(path)) return undefined
    return readFile(path, 'utf8')
  }

  const writeChecklist = async (
    projectId: string,
    taskId: string,
    content: string,
  ): Promise<void> => {
    const path = join(dataDir, 'projects', projectId, taskId, 'checklist.md')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, 'utf8')
  }

  /** 门禁被清空时删清单：留着会一直跑上一轮的命令 */
  const removeChecklist = async (projectId: string, taskId: string): Promise<void> => {
    const path = join(dataDir, 'projects', projectId, taskId, 'checklist.md')
    await rm(path, { force: true })
  }

  const loadSnapshot = async (projectId: string, taskId: string): Promise<TaskSnapshot> => {
    const rt = runtimes.get(projectId)
    if (!rt) throw new Error(`unknown project "${projectId}"`)
    const entries = await rt.memory.listActive('L1', projectId, 'active-tasks')
    const entry = entries.find((item) => item.entryKey === taskId)
    const charter = await rt.memory.readCharter(projectId, taskId)
    if (!charter) throw new Error(`task "${taskId}" has no charter`)
    // workflow 不可用时降级为通用默认（原因交给编排层通知用户）：
    // 若在这里不处理，`handoffTargets([])` 为空会让 planner 的每个非 null 交接都被拒。
    const parsedWorkflow = parseWorkflow(await rt.memory.listActive('L1', projectId, 'workflow'))
    const agentsDir = join(rt.project.repoPath, '.github', 'agents')
    const resolved = resolveWorkflow({
      roles: parsedWorkflow,
      // 目录不存在 = 该仓库不使用 agent 定义文件，跳过 `.md` 检查（防误判）
      ...(existsSync(agentsDir)
        ? { hasAgentDoc: (role: string) => existsSync(join(agentsDir, `${role}.md`)) }
        : {}),
    })
    const checklistMarkdown = await readChecklist(projectId, taskId)
    const memoryText = await rt.memory.renderFor('planner', {
      projectId,
      taskId,
      ...(checklistMarkdown ? { checklistMarkdown } : {}),
    })
    return {
      charter,
      taskTitle: entry?.title ?? '',
      taskBody: entry?.body ?? '',
      workflow: resolved.workflow,
      ...(resolved.reasons.length > 0 ? { workflowFallback: resolved.reasons } : {}),
      memoryText,
      ...(checklistMarkdown
        ? { checklistMarkdown, checklist: parseChecklist(checklistMarkdown) }
        : {}),
    }
  }

  // 通信层先构造（构造不连网），编排层要拿它开话题 / 发消息
  const lark = new LarkCommLayer({
    projects: config.projects,
    defaultProjectId: config.global.defaultProjectId,
    dataDir,
    reconnect: {
      baseDelayMs: modules.lark.reconnect.baseDelayMs,
      maxDelayMs: modules.lark.reconnect.maxDelayMs,
      staleTimeoutMs: modules.lark.reconnect.staleTimeoutMs,
      keepaliveIntervalMs: modules.lark.reconnect.keepaliveIntervalMs,
    },
    dedupOptions: {
      maxEntries: modules.lark.dedup.maxEntries,
      sweepIntervalMs: modules.lark.dedup.sweepIntervalMs,
      compactThreshold: modules.lark.dedup.compactThreshold,
    },
    attachmentConcurrency: modules.lark.attachments.downloadConcurrency,
    attachmentTimeoutMs: modules.lark.attachments.downloadTimeoutMs,
  })

  const flows = createFlows({
    runtime: multiRuntime,
    memory: multiMemory,
    transcript,
    git: createGitPort({
      runner: gitRunner,
      dataRoot: dataDir,
      repoPathFor: (projectId) => runtimes.get(projectId)?.project.repoPath ?? primary.project.repoPath,
    }),
    command,
    lark: {
      sendToTask: (input) => lark.sendToTask(input),
      askUser: (input) => lark.askUser(input),
      sendMergeCard: (input) => lark.sendMergeCard(input),
    },
    loadSnapshot,
    readChecklist,
    writeChecklist,
    removeChecklist,
    checkpointPath: (projectId, taskId) =>
      join(dataDir, 'projects', projectId, taskId, 'checklist.md'),
    worktreePathFor: (projectId, taskId) =>
      join(dataDir, '..', '.worktrees', projectId, taskId),
    toolsFor: (role) =>
      runtimes.get(config.global.defaultProjectId)?.project.models[role]?.tools ??
      primary.project.models[role]?.tools,
    roleBlockFor: (agent) => roleBlocks.get(agent),
    channel: {
      permissions: (projectId) => lark.checkPermissions(projectId),
      status: (projectId) => lark.getStatus(projectId),
    },
    // 门禁由工人在 worktree 里写 gates.json，代码机械校验后编译成 checklist.md
    // 任务级 /verbose 覆盖 > 项目配置 orchestration.detail > full
    detailFor: async (projectId, taskId) => {
      const override = await readTaskVerbose(dataDir, projectId, taskId)
      if (override) return override.full ? 'full' : 'compact'
      return resolveProject(projectId).project.orchestration?.detail ?? 'full'
    },
    setTaskVerbose: (projectId, taskId, on) =>
      writeTaskVerbose(dataDir, projectId, taskId, { full: on }),
    // 合并被打回：重建空 gates.json，让工人重写门禁
    resetGatesFile: (projectId, taskId) =>
      resetGatesFile(join(dataDir, '..', '.worktrees', projectId, taskId)),
    taskTopic: {
      async open(input) {
        const result = await lark.openTaskTopic({
          projectId: input.projectId,
          taskId: input.taskId,
          chatId: input.chatId,
          triggerMessageId: input.triggerMessageId,
          initialText: input.initialText,
          ...(input.title ? { title: input.title } : {}),
        })
        return {
          topicId: result.binding.topicId,
          rootMessageId: result.binding.rootMessageId ?? input.triggerMessageId,
        }
      },
      async relay(input) {
        await lark.relayUserMessageToTask({
          projectId: input.projectId,
          taskId: input.taskId,
          text: input.text,
        })
      },
    },
    baseBranchFor: (projectId) =>
      runtimes.get(projectId)?.project.baseBranch ?? primary.project.baseBranch,
    listChangedFiles: (worktreePath) => listChangedFiles(gitRunner, worktreePath),
    maxRounds: modules.orchestration.inbound.maxRounds,
    gateDefaultTimeoutMs: modules.orchestration.gate.defaultTimeoutMs,
    limits: {
      circuit: {
        auto_restart: modules.orchestration.circuit.autoRestart,
        reject_streak: modules.orchestration.circuit.rejectStreak,
        gate_fail_streak: modules.orchestration.circuit.gateFailStreak,
        nudge_count: modules.orchestration.circuit.nudgeCount,
        restate_round: modules.orchestration.circuit.restateRound,
      },
      watchdog: modules.orchestration.worker.watchdog,
      nudgeLimit: modules.orchestration.worker.nudgeLimit,
      ...(modules.harness.turnTimeoutMs !== undefined
        ? { turnTimeoutMs: modules.harness.turnTimeoutMs }
        : {}),
    },
  })

  const panel = await startPanelServer({
    source: createPanelDataSource(lark, config.projects, { dataDir }),
    port: config.global.web.port,
    dataDir,
  }).catch((error: unknown) => {
    console.warn('[panel] 启动失败（继续运行）：', error)
    return undefined
  })

  await lark.start(
    async (message) => {
      console.log(
        `[inbound] project=${message.projectId} kind=${message.kind} topic=${message.topicId ?? '-'} ` +
          `task=${message.taskId ?? '-'} default=${String(message.isDefaultRoute)} text=${message.text.slice(0, 40)}`,
      )
      if (message.kind === 'card_action') {
        const value = message.cardAction?.value as
          | { action?: unknown; taskId?: unknown }
          | undefined
        const action = value?.action
        if (
          (action === 'approve' || action === 'reject' || action === 'rework') &&
          typeof value?.taskId === 'string'
        ) {
          await flows.handleMergeDecision({
            projectId: message.projectId,
            taskId: value.taskId,
            action,
          })
        }
        return
      }
      try {
        const outcome = await flows.handleInbound(message)
        console.log(`[inbound] 处理结果 ${outcome.kind}${outcome.taskId ? ` task=${outcome.taskId}` : ''}`)
      } catch (error) {
        console.error('[inbound] 处理失败', error)
        throw error
      }
    },
    {
      /**
       * bot 被拉进群：只回一句（绑定到哪个仓库 / 还没绑定仓库）。
       *
       * 不建任务、不认 `larkChatId` 以外的状态：初始化任务由第一条普通消息触发
       * （`inbound` 的初始化闸门），这样用户先建项目还是先拉群都不会卡住。
       */
      onBotAdded: async (ctx) => {
        const rt = runtimes.get(ctx.projectId)
        const repoPath = rt?.project.repoPath ?? primary.project.repoPath
        const repoReady = existsSync(repoPath) && existsSync(join(repoPath, '.git'))
        try {
          await lark.send({
            projectId: ctx.projectId,
            chatId: ctx.chatId,
            format: 'text',
            content: buildBotAddedMessage({
              projectName: rt?.project.name ?? ctx.projectId,
              repoName: basename(repoPath),
              repoReady,
            }),
          })
        } catch (error) {
          console.error('[botAdded] 回执发送失败', error)
        }
      },
    },
  )

  await flows.startup(config.projects.map((project) => project.id))

  return {
    flows,
    lark,
    ...(panel ? { panel } : {}),
    shutdown: async () => {
      await panel?.close()
      await lark.stop()
      for (const rt of runtimes.values()) {
        await rt.runtime.dispose()
        await rt.manager.stop()
        await rt.worker.stop()
        rt.memoryStore.closeAll()
      }
      transcript.closeAll()
      registry.closeAll()
    },
  }
}

void start().catch((error: unknown) => {
  console.error('[superagent] 启动失败', error)
  process.exitCode = 1
})
