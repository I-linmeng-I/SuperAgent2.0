/**
 * 编排层端到端回归测试（真实 createFlows + 真实 git worktree + 真实 SQLite 记忆与流水 + 真实门禁执行）。
 *
 * 覆盖 6 条真实跨模块闭环：
 * 1. 首轮用户输入先提炼章程 → 工人违规时 planner 首轮即可合法引用 F* / NG* 判 REJECT，打回携带原因与条款；
 * 2. 门禁失败（gate_result=fail）时 planner 引用清单条目 C* 判 REJECT 合法通过，且下一棒工人收到门禁失败输出；
 * 3. 多角色拓扑校验：PASS 越级跳转被拒，合法下游流转 + 批准合并落进基线；
 * 4. 偏离 RESTART → 偏离模式落进章程 → 复述短轮 → 正式执行 PASS 正常发合并卡（不被 restate_round 误杀）；
 * 5. 合并卡片点「打回（rework）」不重发旧卡、重置门禁并回 active，等用户回复修改意见后再驱动工人；
 * 6. 记忆维护真实闭环：初始化对话后 afterHandoff 归纳出 project-position 与硬红线，后续任务自动解锁并按角色可见性隔离渲染。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

import { afterEach, describe, expect, it } from 'vitest'

import AdmZip from 'adm-zip'
import { AttachmentService } from '../../src/lark/attachments.js'
import { createFlows } from '../../src/flows/index.js'
import { createCommandPort } from '../../src/flows/exec.js'
import { FileMemoryPort } from '../../src/flows/memory-port.js'
import { parseWorkflow } from '../../src/flows/lifecycle.js'
import { applyWorkflowOverride, resolveWorkflow } from '../../src/flows/workflow-resolve.js'
import { parseChecklist } from '../../src/flows/gate.js'
import { resetGatesFile } from '../../src/flows/gates-file.js'
import { extractCharterUpdate } from '../../src/flows/charter-sync.js'
import { createProgressStore } from '../../src/flows/progress-file.js'
import { createGitPort, createGitRunner, diffNumstat, listChangedFiles } from '../../src/git/index.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import { MemoryMaintenancePipeline } from '../../src/memory/maintenance.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
import type { AgentRuntimePort, RuntimeRunRequest, RuntimeRunResult } from '../../src/agents/runtime.js'
import type { NotifyLarkPort } from '../../src/flows/notify.js'
import type { InboundMessage } from '../../src/domain/message.js'
import type { MemoryAgentPort } from '../../src/memory/maintenance.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
})

function initGitRepo(repoPath: string): void {
  mkdirSync(repoPath, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoPath })
  writeFileSync(join(repoPath, 'README.md'), '# Repo\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: repoPath })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoPath })
}

interface E2EOptions {
  initialized?: boolean
  workflow?: Array<{
    role: string
    is_entry: boolean
    expected_output: string
    hands_off_to: string[]
    max_reject_rounds: number
  }>
  memoryAgent?: MemoryAgentPort
  handler: (req: RuntimeRunRequest, worktreePath: string) => Promise<string>
}

async function createE2ESandbox(options: E2EOptions) {
  const root = mkdtempSync(join(tmpdir(), 'sa2-e2e-reg-'))
  const repoPath = join(root, 'repo')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  initGitRepo(repoPath)

  const projectId = 'proj-e2e'
  const transcript = new TaskTranscriptStore(dataDir)
  const store = new SqliteMemoryStore({ dataDir, transcriptReader: transcript })

  const noopMemoryAgent: MemoryAgentPort = options.memoryAgent ?? {
    consolidateL1: async () => JSON.stringify({ facts: [] }),
    consolidateWorkflow: async () => JSON.stringify({ facts: [] }),
    rollupL2: async () => JSON.stringify({ facts: [] }),
    compactBucket: async () => JSON.stringify({ merges: [], obsolete: [] }),
  }

  const pipeline = new MemoryMaintenancePipeline({
    store,
    transcriptReader: transcript,
    agent: noopMemoryAgent,
  })
  const memory = new FileMemoryPort({ store, pipeline, transcript })

  cleanups.push(() => {
    try {
      store.close()
    } catch {}
    try {
      transcript.closeAll()
    } catch {}
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  })

  if (options.initialized !== false) {
    const seedTurn = transcript.appendTurn(projectId, 'seed', {
      sessionId: 'seed-s',
      speakerRole: 'user',
      content: '项目初始化定位与工作流',
    })
    const ref = {
      kind: 'task_turn' as const,
      project_id: projectId,
      task_id: 'seed',
      turn_seq: seedTurn.turnSeq,
      ts: seedTurn.createdAt,
    }
    const ops: Array<Record<string, unknown>> = [
      {
        op: 'add',
        bucket: 'project-memory',
        entry_key: 'project-position',
        title: '项目定位',
        body: '端到端测试项目',
        extra: { kind: 'fact', wrong: '未知', right: '端到端测试项目' },
        source_ref: ref,
      },
    ]
    for (const wf of options.workflow ?? []) {
      ops.push({
        op: 'add',
        bucket: 'workflow',
        entry_key: wf.role,
        title: wf.role,
        body: wf.expected_output,
        extra: wf,
        source_ref: ref,
      })
    }
    const res = await memory.commitBatch({
      scope: 'L1',
      project_id: projectId,
      trigger_source: 'bootstrap',
      caller: 'flow',
      ops: ops as never,
    })
    if (!res.accepted) throw new Error(`seed failed: ${res.reason}`)
  }

  const gitRunner = createGitRunner()
  const git = createGitPort({ runner: gitRunner, dataRoot: dataDir, repoPathFor: () => repoPath })
  const worktreePathFor = (pid: string, tid: string) => join(dataDir, '..', '.worktrees', pid, tid)

  const runs: Array<{ role: string; restate: boolean; prompt: string }> = []
  const cards: Array<{ taskId: string; title: string }> = []
  const asks: Array<{ taskId?: string; text: string }> = []
  const notices: Array<{ taskId: string; text: string }> = []
  const sessions = new Map<string, string>()
  let seq = 0

  const runtime: AgentRuntimePort = {
    async run(req: RuntimeRunRequest): Promise<RuntimeRunResult> {
      seq += 1
      const sid = sessions.get(req.sessionKey) ?? `sess-${req.role}-${seq}`
      sessions.set(req.sessionKey, sid)
      const [, rest = ''] = req.sessionKey.split(':')
      const [, tid = ''] = rest.split('/')
      const wt = tid ? worktreePathFor(req.projectId, tid) : repoPath
      runs.push({ role: req.role, restate: req.restate === true, prompt: req.prompt })
      const text = await options.handler(req, wt)
      return {
        text,
        sessionId: sid,
        toolCalls: 1,
        elapsedMs: 5,
        timedOut: false,
        entryEventId: `evt-${seq}`,
      }
    },
    async abort() {},
    async release() {},
    async listRewindPoints() {
      return { points: [{ eventId: `evt-${seq}`, label: 'latest' }] }
    },
    async rewind() {
      return { outcome: 'success' }
    },
    async restart(_pid, key) {
      seq += 1
      const sid = `sess-restarted-${seq}`
      sessions.set(key, sid)
      return { sessionId: sid }
    },
    progress() {
      return undefined
    },
  }

  const lark: NotifyLarkPort = {
    async sendToTask(input) {
      notices.push({ taskId: input.taskId, text: String(input.content) })
    },
    async askUser(input) {
      asks.push({ ...(input.taskId ? { taskId: input.taskId } : {}), text: input.text })
    },
    async sendMergeCard(input) {
      cards.push({ taskId: input.taskId, title: input.title })
    },
  }

  const checklistPath = (pid: string, tid: string) => join(dataDir, 'projects', pid, tid, 'checklist.md')
  const readChecklist = async (pid: string, tid: string) => {
    const p = checklistPath(pid, tid)
    return existsSync(p) ? readFileSync(p, 'utf8') : undefined
  }
  const writeChecklist = async (pid: string, tid: string, content: string) => {
    const p = checklistPath(pid, tid)
    mkdirSync(join(dataDir, 'projects', pid, tid), { recursive: true })
    writeFileSync(p, content, 'utf8')
  }
  const removeChecklist = async (pid: string, tid: string) => {
    const p = checklistPath(pid, tid)
    if (existsSync(p)) rmSync(p, { force: true })
  }

  const attachmentsService = new AttachmentService(dataDir)
  const flows = createFlows({
    runtime,
    memory,
    transcript,
    git,
    command: createCommandPort(),
    lark,
    loadSnapshot: async (pid, tid) => {
      const entries = await memory.listActive('L1', pid, 'active-tasks')
      const entry = entries.find((e) => e.entryKey === tid)
      const charter = await memory.readCharter(pid, tid)
      if (!charter) throw new Error(`task "${tid}" has no charter`)
      const parsed = parseWorkflow(await memory.listActive('L1', pid, 'workflow'))
      const resolved = resolveWorkflow({ roles: parsed })
      const workflow = applyWorkflowOverride(resolved.workflow, charter.workflow_override)
      const checklistMarkdown = await readChecklist(pid, tid)
      const memoryText = await memory.renderFor('planner', {
        projectId: pid,
        taskId: tid,
        ...(checklistMarkdown ? { checklistMarkdown } : {}),
      })
      const workerMemoryText = await memory.renderFor('worker', { projectId: pid })
      return {
        charter,
        taskTitle: entry?.title ?? '',
        taskBody: entry?.body ?? '',
        workflow,
        ...(resolved.reasons.length > 0 ? { workflowFallback: resolved.reasons } : {}),
        memoryText,
        workerMemoryText,
        ...(checklistMarkdown ? { checklistMarkdown, checklist: parseChecklist(checklistMarkdown) } : {}),
      }
    },
    readChecklist,
    writeChecklist,
    removeChecklist,
    progress: createProgressStore((pid, tid) => join(dataDir, 'projects', pid, tid)),
    checkpointPath: checklistPath,
    worktreePathFor,
    toolsFor: () => undefined,
    roleBlockFor: (agent) => `[role:${agent}]`,
    extractCharter: (request) =>
      extractCharterUpdate(
        { runtime, listTurns: (pid, tid) => transcript.listTurns(pid, tid) },
        request,
      ),
    resetGatesFile: (pid, tid) => resetGatesFile(worktreePathFor(pid, tid)),
    removeTaskDir: async (pid, tid) => {
      transcript.closeTask(pid, tid)
      rmSync(join(dataDir, 'projects', pid, tid), { recursive: true, force: true })
    },
    removeTaskAttachments: async (pid, tid) => {
      rmSync(join(dataDir, 'projects', pid, tid, 'attachments'), { recursive: true, force: true })
    },
    promoteAttachments: (pid, tid, msgId) =>
      attachmentsService.promoteAttachmentsToTask(pid, tid, msgId),
    taskTopic: {
      async open(input) {
        return { topicId: `topic-${input.taskId}`, rootMessageId: `root-${input.taskId}` }
      },
      async relay() {},
    },
    baseBranchFor: () => 'main',
    listChangedFiles: (wt) => listChangedFiles(gitRunner, wt),
    diffStat: (wt) => diffNumstat(gitRunner, wt),
  })

  let msgCount = 0
  const sendUser = (
    text: string,
    taskId?: string,
    extra?: { messageId?: string; attachments?: InboundMessage['attachments']; attachmentBundle?: InboundMessage['attachmentBundle'] },
  ) => {
    msgCount += 1
    const msg: InboundMessage = {
      kind: 'message',
      projectId,
      isDefaultRoute: false,
      chatId: 'chat-1',
      messageId: extra?.messageId ?? `msg-${msgCount}`,
      userId: 'user-1',
      senderName: '测试用户',
      chatMode: 'group',
      mentionedBot: true,
      deliveryMode: 'normal',
      at: Date.now(),
      text,
      attachments: extra?.attachments ?? [],
      ...(extra?.attachmentBundle ? { attachmentBundle: extra.attachmentBundle } : {}),
      ...(taskId ? { taskId } : {}),
    }
    return flows.handleInbound(msg)
  }

  return { projectId, dataDir, repoPath, flows, memory, store, transcript, attachmentsService, runs, cards, asks, notices, sendUser }
}

describe('编排层端到端硬漏洞回归与记忆闭环', () => {
  it('REG-01 首轮先提炼章程 → 工人与审计均立即看见 F1，首轮违规判 REJECT 后工人收到打回原因并改对', async () => {
    let workerCall = 0
    const sb = await createE2ESandbox({
      handler: async (req, wt) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '创建目标文件' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({
            verdict: 'PASS',
            action: '更新章程',
            to_agent: null,
            cited_fact_ids: [],
            reason: '提炼用户约束',
            charter: {
              confirmed_facts: [{ id: 'F1', text: '必须创建 app.txt 且不改 README.md', source_turn: 1, status: 'active' }],
              non_goals: ['修改 README.md'],
            },
          })
        }
        if (req.role === 'worker') {
          workerCall += 1
          if (workerCall === 1) return '我改了 README.md，忘了建 app.txt。'
          writeFileSync(join(wt, 'app.txt'), 'ok\n', 'utf8')
          return '已按打回要求创建 app.txt。'
        }
        if (workerCall === 1) {
          return JSON.stringify({
            verdict: 'REJECT',
            action: '打回修改',
            to_agent: 'worker',
            cited_fact_ids: ['F1'],
            reason: '违反 F1：未创建 app.txt',
          })
        }
        return JSON.stringify({
          verdict: 'PASS',
          action: '提议合并',
          to_agent: null,
          cited_fact_ids: [],
          reason: '已满足 F1',
        })
      },
    })

    const out = await sb.sendUser('帮我建 app.txt，绝对不要改 README.md')
    expect(out.kind).toBe('created')
    expect(workerCall).toBe(2)
    expect(sb.cards).toHaveLength(1)

    // 第一棒工人与第一棒审计都已看到 F1
    const workerRuns = sb.runs.filter((r) => r.role === 'worker')
    expect(workerRuns[0]?.prompt).toContain('F1: 必须创建 app.txt 且不改 README.md')
    // 第二棒工人收到的是打回指令而非「上一棒产出」
    expect(workerRuns[1]?.prompt).toContain('审计打回要求修改')
    expect(workerRuns[1]?.prompt).toContain('违反 F1')
  })

  it('REG-02 门禁失败时 planner 引用清单条目 C1 判 REJECT 合法放行，工人收到门禁失败明细并修复', async () => {
    let workerCall = 0
    const sb = await createE2ESandbox({
      handler: async (req, wt) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '门禁修复' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({ verdict: 'PASS', action: '更新章程', to_agent: null, cited_fact_ids: [], reason: 'ok' })
        }
        if (req.role === 'worker') {
          workerCall += 1
          writeFileSync(
            join(wt, 'gates.json'),
            JSON.stringify({ gates: [{ id: 'C1', type: 'file_exists', path: 'target.txt' }] }),
            'utf8',
          )
          if (workerCall === 1) return '第一棒漏建 target.txt。'
          writeFileSync(join(wt, 'target.txt'), 'done\n', 'utf8')
          return '已补建 target.txt。'
        }
        if (workerCall === 1) {
          return JSON.stringify({
            verdict: 'REJECT',
            action: '打回修改',
            to_agent: 'worker',
            cited_fact_ids: ['C1'],
            reason: 'C1 门禁失败：缺 target.txt',
          })
        }
        return JSON.stringify({
          verdict: 'PASS',
          action: '提议合并',
          to_agent: null,
          cited_fact_ids: [],
          reason: 'C1 门禁已通过',
        })
      },
    })

    await sb.sendUser('创建 target.txt')
    expect(workerCall).toBe(2)
    expect(sb.cards).toHaveLength(1)
    const workerRuns = sb.runs.filter((r) => r.role === 'worker')
    expect(workerRuns[1]?.prompt).toContain('门禁失败：C1')
  })

  it('REG-03 多角色拓扑校验：PASS 越级跳转被拒，合法流转并合并进基线', async () => {
    const workflow = [
      { role: 'designer', is_entry: true, expected_output: '出方案', hands_off_to: ['coder'], max_reject_rounds: 2 },
      { role: 'coder', is_entry: false, expected_output: '写代码', hands_off_to: ['reviewer'], max_reject_rounds: 2 },
      { role: 'reviewer', is_entry: false, expected_output: '做审查', hands_off_to: ['coder'], max_reject_rounds: 2 },
    ]

    // 越级跳转：designer 直接 PASS 给 reviewer（不在 designer.hands_off_to 中）→ 必拒
    const sbInvalid = await createE2ESandbox({
      workflow,
      handler: async (req) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '拓扑越级测试' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({ verdict: 'PASS', action: '更新章程', to_agent: null, cited_fact_ids: [], reason: 'ok' })
        }
        if (req.role === 'worker') return '设计完成'
        return JSON.stringify({
          verdict: 'PASS',
          action: '正常流转',
          to_agent: 'reviewer',
          cited_fact_ids: [],
          reason: '跳过 coder 直接给 reviewer',
        })
      },
    })
    await expect(sbInvalid.sendUser('做个新模块')).rejects.toThrow(/not in workflow hands_off_to/)

    // 合法链路：designer → coder → reviewer → approve
    let step = 0
    const sbValid = await createE2ESandbox({
      workflow,
      handler: async (req, wt) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '三角色串联' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({ verdict: 'PASS', action: '更新章程', to_agent: null, cited_fact_ids: [], reason: 'ok' })
        }
        if (req.role === 'worker') {
          step += 1
          if (step === 2) writeFileSync(join(wt, 'feature.ts'), 'export const ok = true\n', 'utf8')
          return `第 ${step} 棒完成`
        }
        if (step === 1) {
          return JSON.stringify({ verdict: 'PASS', action: '正常流转', to_agent: 'coder', cited_fact_ids: [], reason: '交 coder' })
        }
        if (step === 2) {
          return JSON.stringify({ verdict: 'PASS', action: '正常流转', to_agent: 'reviewer', cited_fact_ids: [], reason: '交 reviewer' })
        }
        return JSON.stringify({ verdict: 'PASS', action: '提议合并', to_agent: null, cited_fact_ids: [], reason: '可合并' })
      },
    })
    const out = await sbValid.sendUser('实现 feature.ts')
    expect(step).toBe(3)
    expect(sbValid.cards).toHaveLength(1)
    const merged = await sbValid.flows.handleMergeDecision({
      projectId: sbValid.projectId,
      taskId: out.taskId!,
      action: 'approve',
      operatorId: 'user-1',
      sourceId: 'card-approve',
    })
    expect(merged.outcome).toBe('merged')
    expect(existsSync(join(sbValid.repoPath, 'feature.ts'))).toBe(true)
  })

  it('REG-04 偏离 RESTART → 偏离模式落进章程 → 复述通过 → 正式执行 PASS 正常发合并卡', async () => {
    let workerStep = 0
    const sb = await createE2ESandbox({
      handler: async (req, wt) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '偏离恢复' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({ verdict: 'PASS', action: '更新章程', to_agent: null, cited_fact_ids: [], reason: 'ok' })
        }
        if (req.role === 'worker') {
          workerStep += 1
          if (workerStep === 1) return '我重写了无关目录'
          if (req.restate) return '本轮目标：只建 helper.ts；避坑点：不动其他目录'
          writeFileSync(join(wt, 'helper.ts'), 'export const h = 1\n', 'utf8')
          return '已建 helper.ts'
        }
        if (req.prompt.includes('mode=audit_restate')) {
          return JSON.stringify({ verdict: 'PASS', action: '复述通过', to_agent: 'worker', cited_fact_ids: [], reason: '复述准确' })
        }
        if (workerStep === 1) {
          return JSON.stringify({
            verdict: 'RESTART',
            action: '偏离重开',
            to_agent: 'worker',
            cited_fact_ids: [],
            reason: '严重偏离范围',
            deviation_pattern: '禁止改动无关目录',
          })
        }
        return JSON.stringify({ verdict: 'PASS', action: '提议合并', to_agent: null, cited_fact_ids: [], reason: '完成' })
      },
    })

    const out = await sb.sendUser('新建 helper.ts')
    const charter = await sb.memory.readCharter(sb.projectId, out.taskId!)
    expect(charter?.deviation_patterns).toContain('禁止改动无关目录')
    expect(sb.asks).toHaveLength(0)
    expect(sb.cards).toHaveLength(1)
  })

  it('REG-05 合并卡片点「打回（rework）」不重发旧卡、重置门禁并等待用户回复后再返工', async () => {
    let workerStep = 0
    const sb = await createE2ESandbox({
      handler: async (req, wt) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '卡片打回' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({ verdict: 'PASS', action: '更新章程', to_agent: null, cited_fact_ids: [], reason: 'ok' })
        }
        if (req.role === 'worker') {
          workerStep += 1
          writeFileSync(join(wt, 'doc.txt'), `v${workerStep}\n`, 'utf8')
          return `产出 v${workerStep}`
        }
        return JSON.stringify({ verdict: 'PASS', action: '提议合并', to_agent: null, cited_fact_ids: [], reason: '完成' })
      },
    })

    const out = await sb.sendUser('写 doc.txt')
    expect(sb.cards).toHaveLength(1)
    expect(workerStep).toBe(1)

    const rework = await sb.flows.handleMergeDecision({
      projectId: sb.projectId,
      taskId: out.taskId!,
      action: 'rework',
      operatorId: 'user-1',
      sourceId: 'card-rework',
    })
    expect(rework).toEqual({ outcome: 'rework', taskClosed: false })
    // 点打回时不重发旧卡，也不空跑工人
    expect(sb.cards).toHaveLength(1)
    expect(workerStep).toBe(1)

    // 用户回复修改意见后，才驱动工人返工并重新发卡
    await sb.sendUser('改成 v2 吧', out.taskId)
    expect(workerStep).toBe(2)
    expect(sb.cards).toHaveLength(2)
  })

  it('REG-06 记忆真实起作用：初始化归纳产出 project-position + 硬协作习惯 + 用户画像，跨任务生效且角色隔离', async () => {
    const sb = await createE2ESandbox({
      initialized: false,
      memoryAgent: {
        consolidateL1: async (ctx) => {
          const facts: Array<Record<string, unknown>> = []
          for (const cand of ctx.candidates) {
            if (cand.role !== 'user') continue
            const ops: Array<Record<string, unknown>> = []
            if (
              cand.text.includes('订单系统') &&
              !ctx.activeProjectMemory.some((e) => e.entryKey === 'project-position')
            ) {
              ops.push({
                bucket: 'project-memory',
                action: 'add',
                entry_key: 'project-position',
                about: '项目定位',
                title: '项目定位',
                body: '这是一个面向电商的订单系统。',
                extra: { kind: 'fact', wrong: '未定义', right: '电商订单系统' },
              })
            }
            if (
              cand.text.includes('禁止提交 console.log') &&
              !ctx.activeProjectMemory.some((e) => e.entryKey === 'no-console-log')
            ) {
              ops.push({
                bucket: 'project-memory',
                action: 'add',
                entry_key: 'no-console-log',
                about: '代码规范',
                title: '禁止残留 console.log',
                body: '代码里绝不允许残留 console.log。',
                extra: { kind: 'habit', severity: 'hard' },
              })
            }
            if (ops.length > 0) {
              facts.push({ fact_id: cand.factId, about: '项目定位与硬规范', kind: 'lasting', ops })
            }
          }
          return JSON.stringify({ facts })
        },
        consolidateWorkflow: async () => JSON.stringify({ facts: [] }),
        rollupL2: async (ctx) => {
          const facts: Array<Record<string, unknown>> = []
          for (const cand of ctx.candidates) {
            if (
              cand.text.includes('console.log') &&
              !ctx.activeUserPreferences.some((e) => e.entryKey === 'strict-code-review')
            ) {
              facts.push({
                fact_id: cand.factId,
                about: '用户代码审查严格度画像',
                kind: 'lasting',
                ops: [
                  {
                    bucket: 'user-preferences',
                    action: 'add',
                    entry_key: 'strict-code-review',
                    about: '代码规范偏好',
                    title: '代码洁癖',
                    body: '对日志残留与无关改动零容忍。',
                    extra: { kind: 'trait', domain: 'code-style', intervention: 'must_ask' },
                  },
                ],
              })
            }
          }
          return JSON.stringify({ facts })
        },
        compactBucket: async () => JSON.stringify({ merges: [], obsolete: [] }),
      },
      handler: async (req, wt) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '正式需求' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({ verdict: 'PASS', action: '更新章程', to_agent: null, cited_fact_ids: [], reason: 'ok' })
        }
        if (req.role === 'worker') {
          if (req.prompt.includes('初始化')) {
            return '等待用户确认：项目定位确认是电商订单系统吗？'
          }
          writeFileSync(join(wt, 'order.ts'), 'export const order = 1\n', 'utf8')
          return '已实现 order.ts，无 console.log。'
        }
        if (req.prompt.includes('初始化')) {
          return JSON.stringify({ verdict: 'UNCERTAIN', action: '人工介入', to_agent: null, reason: '等待用户确认定位' })
        }
        return JSON.stringify({ verdict: 'PASS', action: '提议合并', to_agent: null, cited_fact_ids: [], reason: '符合硬习惯' })
      },
    })

    // 1) 未初始化：首条消息进入初始化任务
    const boot = await sb.sendUser('开始初始化')
    expect(boot.kind).toBe('created')

    // 2) 用户在初始化话题里确认定位并给出硬协作习惯 → 触发 afterHandoff 后台异步归纳 L1
    await sb.sendUser('对，这是电商订单系统；另外记住一条硬规范：禁止提交 console.log', boot.taskId)
    await sb.memory.drainQueue()

    // 3) 校验 L1 记忆确实落库：project-position 与 hard habit 已成 active
    const activeMem = await sb.memory.listActive('L1', sb.projectId, 'project-memory')
    expect(activeMem.some((e) => e.entryKey === 'project-position')).toBe(true)
    expect(activeMem.some((e) => e.entryKey === 'no-console-log' && e.extra['severity'] === 'hard')).toBe(true)

    // 3.5) 模拟初始化任务结单（onClose 触发 L1 → L2 rollup），验证用户画像 L2 落库
    await sb.memory.maintainOnClose(sb.projectId, boot.taskId!)
    const activeL2 = await sb.memory.listActive('L2', undefined, 'user-preferences')
    expect(activeL2.some((e) => e.entryKey === 'strict-code-review')).toBe(true)

    // 4) 话题外发新消息：初始化闸门自动放行，进入 router → 建正式任务
    //    且验证角色隔离：worker 看得到 L1 定位与硬习惯、看不到 L2 trait；planner 全看得到
    const runsBefore = sb.runs.length
    const normal = await sb.sendUser('帮我写个订单模块')
    expect(normal.kind).toBe('created')
    const newRuns = sb.runs.slice(runsBefore)
    const workerRun = newRuns.find((r) => r.role === 'worker')
    const plannerRun = newRuns.find((r) => r.role === 'planner' && !r.prompt.includes('mode=update_charter'))
    expect(workerRun?.prompt).toContain('面向电商的订单系统')
    expect(workerRun?.prompt).toContain('no-console-log')
    expect(workerRun?.prompt).not.toContain('strict-code-review')
    expect(plannerRun?.prompt).toContain('no-console-log')
    expect(plannerRun?.prompt).toContain('strict-code-review')
  })

  it('REG-07 多行长正文建单成功、原文逐字落 raw_turns，目标由 planner 每轮归纳并在切题时覆盖更新', async () => {
    const longText =
      '需求如下：\n1. 支持多行输入\n2. 不要截断原文\n\n```ts\nconst a = 1\n```\n' +
      '细节'.repeat(400)
    let charterCall = 0
    const sb = await createE2ESandbox({
      handler: async (req, wt) => {
        // 不给 title：路由层会拿整段用户原文当标题，验证建单不被换行/代码块炸掉
        if (req.role === 'router') return JSON.stringify({ decision: 'create' })
        if (req.prompt.includes('mode=update_charter')) {
          charterCall += 1
          if (charterCall === 1) {
            return JSON.stringify({
              verdict: 'PASS',
              action: '更新章程',
              to_agent: null,
              cited_fact_ids: [],
              reason: '首轮归纳目标',
              charter: {
                body: '支持多行与超长用户输入并完整保留原文',
                confirmed_facts: [{ id: 'F1', text: '不得截断用户输入原文', status: 'active' }],
              },
            })
          }
          return JSON.stringify({
            verdict: 'PASS',
            action: '更新章程',
            to_agent: null,
            cited_fact_ids: [],
            reason: '切题覆盖目标',
            charter: {
              title: '优化 active-tasks 归纳',
              body: '目标已切换：改为由 planner 每轮归纳 active-tasks.body 并支持切题覆盖',
            },
          })
        }
        if (req.role === 'worker') {
          writeFileSync(join(wt, 'long-input.txt'), 'ok\n', 'utf8')
          return '已按当前目标处理。'
        }
        return JSON.stringify({
          verdict: 'PASS',
          action: '提议合并',
          to_agent: null,
          cited_fact_ids: [],
          reason: '完成',
        })
      },
    })

    const out = await sb.sendUser(longText)
    expect(out.kind).toBe('created')
    const taskId = out.taskId!
    // 原始流水逐字一致（用户原话不受长度与换行限制）
    const userTurn = sb.transcript
      .listTurns(sb.projectId, taskId)
      .find((turn) => turn.speakerRole === 'user')
    expect(userTurn?.content).toBe(longText)
    // 首轮 active-tasks.body 已是 planner 归纳的单行目标，而非首轮长原文
    let task = (await sb.memory.listActive('L1', sb.projectId, 'active-tasks')).find(
      (entry) => entry.entryKey === taskId,
    )
    expect(task?.body).toBe('支持多行与超长用户输入并完整保留原文')
    expect(task?.title).not.toContain('\n')
    expect(task?.extra['confirmed_facts']).toEqual([
      { id: 'F1', text: '不得截断用户输入原文', source_turn: 1, status: 'active' },
    ])

    // 次轮用户切题：planner 覆盖 body 并更新 title，工人立刻看到新目标
    const runsBefore = sb.runs.length
    await sb.sendUser('现在切换目标，改成优化 active-tasks 的归纳方式', taskId)
    task = (await sb.memory.listActive('L1', sb.projectId, 'active-tasks')).find(
      (entry) => entry.entryKey === taskId,
    )
    expect(task?.title).toBe('优化 active-tasks 归纳')
    expect(task?.body).toBe('目标已切换：改为由 planner 每轮归纳 active-tasks.body 并支持切题覆盖')
    const nextWorkerRun = sb.runs.slice(runsBefore).find((r) => r.role === 'worker')
    expect(nextWorkerRun?.prompt).toContain('目标已切换：改为由 planner 每轮归纳 active-tasks.body 并支持切题覆盖')
  })

  it('REG-08 附件暂存迁入、按轮隔离注入工人提示词与 raw_turns、批准结单只清附件保留 raw_turn.db', async () => {
    const sb = await createE2ESandbox({
      handler: async (req, wt) => {
        if (req.role === 'router') return JSON.stringify({ decision: 'create', title: '附件隔离测试' })
        if (req.prompt.includes('mode=update_charter')) {
          return JSON.stringify({
            verdict: 'PASS',
            action: '更新章程',
            to_agent: null,
            cited_fact_ids: [],
            reason: '同步',
            charter: { body: '验证按轮附件注入与清理' },
          })
        }
        if (req.role === 'worker') {
          writeFileSync(join(wt, 'attach-ok.txt'), 'ok\n', 'utf8')
          return '已处理当轮附件。'
        }
        return JSON.stringify({
          verdict: 'PASS',
          action: '提议合并',
          to_agent: null,
          cited_fact_ids: [],
          reason: '完成',
        })
      },
    })

    // 第 1 轮：建单前先暂存 round1.zip（含 secret-r1.txt）
    const zip1 = new AdmZip()
    zip1.addFile('secret-r1.txt', Buffer.from('R1_SECRET_VALUE'))
    const stagedBundle = await sb.attachmentsService.processAttachment(
      sb.projectId,
      undefined,
      'om_round_1',
      'round1.zip',
      'application/zip',
      zip1.toBuffer(),
      'direct',
      'fk_r1',
    )
    expect(stagedBundle.staged).toBe(true)

    const out = await sb.sendUser('第1轮：看附件', undefined, {
      messageId: 'om_round_1',
      attachments: stagedBundle.files,
      attachmentBundle: stagedBundle,
    })
    expect(out.kind).toBe('created')
    const taskId = out.taskId!

    // 暂存已迁入 <taskId>/attachments/om_round_1/，且写入 attachments-index.jsonl
    const r1Index = await sb.attachmentsService.readTaskIndex(sb.projectId, taskId)
    expect(r1Index.some((e) => e.parentArchive === 'round1.zip' && e.originalName === 'secret-r1.txt')).toBe(true)
    const workerRun1 = sb.runs.find((r) => r.role === 'worker')
    expect(workerRun1?.prompt).toContain('secret-r1.txt')
    expect(workerRun1?.prompt).not.toContain('_staging')

    // 第 2 轮：任务内发 round2.zip（含 secret-r2.txt）
    const zip2 = new AdmZip()
    zip2.addFile('secret-r2.txt', Buffer.from('R2_SECRET_VALUE'))
    const round2Bundle = await sb.attachmentsService.processAttachment(
      sb.projectId,
      taskId,
      'om_round_2',
      'round2.zip',
      'application/zip',
      zip2.toBuffer(),
      'direct',
      'fk_r2',
    )

    const runsBeforeR2 = sb.runs.length
    await sb.sendUser('第2轮：看新附件', taskId, {
      messageId: 'om_round_2',
      attachments: round2Bundle.files,
      attachmentBundle: round2Bundle,
    })

    const workerRun2 = sb.runs.slice(runsBeforeR2).find((r) => r.role === 'worker')
    expect(workerRun2?.prompt).toContain('secret-r2.txt')
    // 关键约束：第 2 轮工人提示词绝不能带上第 1 轮的附件路径
    expect(workerRun2?.prompt).not.toContain('secret-r1.txt')

    // raw_turns 中两轮用户轮次各自只附当轮附件
    const userTurns = sb.transcript
      .listTurns(sb.projectId, taskId)
      .filter((t) => t.speakerRole === 'user')
    expect(userTurns).toHaveLength(2)
    expect(userTurns[0]!.attachments.map((a) => a.filename)).toEqual(['round1.zip/secret-r1.txt'])
    expect(userTurns[1]!.attachments.map((a) => a.filename)).toEqual(['round2.zip/secret-r2.txt'])

    // 批准合并结单：只清理附件目录，任务目录与 raw_turn.db 必须保留
    // （删掉 raw_turn.db 会让记忆条目的 source_ref 变成死引用，项目定位被连带清除）
    const mergeRes = await sb.flows.handleMergeDecision({
      projectId: sb.projectId,
      taskId,
      action: 'approve',
      operatorId: 'user-1',
    })
    expect(mergeRes.outcome).toBe('merged')
    const taskDirAfterClose = join(sb.dataDir, 'projects', sb.projectId, taskId)
    expect(existsSync(taskDirAfterClose)).toBe(true)
    expect(existsSync(join(taskDirAfterClose, 'attachments'))).toBe(false)
    expect(existsSync(join(taskDirAfterClose, 'raw_turn.db'))).toBe(true)
  })
})
