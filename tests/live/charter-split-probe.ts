/**
 * 真实 Harness + 真实模型端到端探针：验证 charter:<pid>/<tid> 与 review:<pid>/<tid> 双会话隔离，
 * 以及同一轮里先 update_charter（独立 schema + charter.md）再 audit_worker（planner.md）不串台。
 *
 * 运行：npx tsx tests/live/charter-split-probe.ts
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { validateTaskDecision } from '../../src/agents/decision.js'
import {
  callPlanner,
  charterSessionKey,
  plannerSessionKey,
} from '../../src/agents/planner.js'
import { buildRoleBlock } from '../../src/agents/role-block.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { extractCharterUpdate } from '../../src/flows/charter-sync.js'
import { buildHandoffPrompt } from '../../src/flows/handoff.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { RuntimeRouter } from '../../src/harness/router.js'
import type { InferenceSpec, ProviderType } from '../../src/harness/types.js'

async function main(): Promise<void> {
  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<
    string,
    { type?: string; baseUrl?: string; apiKey?: string }
  >
  const providerName = Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置 provider')
  const provider = providers[providerName]!
  if (!provider.baseUrl || !provider.apiKey) {
    throw new Error(`provider ${providerName} 缺少 baseUrl 或 apiKey`)
  }

  const model = process.env.EVAL_MODEL || 'deepseek-flash'
  const inference: InferenceSpec = {
    providers: [
      {
        name: providerName,
        type: (provider.type ?? 'openai') as ProviderType,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
      },
    ],
    models: [{ id: model, provider: providerName }],
    defaultProvider: providerName,
    defaultModel: model,
    reasoningEffort: 'minimal',
  }

  const home = await mkdtemp(join(tmpdir(), 'sa-charter-split-'))
  const client = createHarnessClient({ baseDirectory: home, mode: 'empty' })
  const sessionMap = new Map<string, string>()
  const router = new RuntimeRouter({
    managers: client,
    workers: client,
    registry: {
      find: (pid, key) => sessionMap.get(`${pid}|${key}`),
      save: (pid, key, sid) => {
        sessionMap.set(`${pid}|${key}`, sid)
      },
    },
    inferenceFor: () => inference,
    compileSpec: (_req, sessionId) => ({
      ...(sessionId ? { sessionId } : {}),
      workingDirectory: process.cwd(),
      inference,
      availableTools: [],
    }),
  })

  const charterBlock = buildRoleBlock(
    await readFile(resolve('src/agents/prompts/.github/agents/charter.md'), 'utf8'),
    { name: 'charter' },
  )
  const plannerBlock = buildRoleBlock(
    await readFile(resolve('src/agents/prompts/.github/agents/planner.md'), 'utf8'),
    { name: 'planner' },
  )

  const pid = 'live-charter-split'
  const tid = `t-split-${Date.now()}`
  const userMessage =
    '12都是对的，不过为了统一还是改名 FrontRoot.lua（语义对，但要重映射）吧。按这个方案交 coder 落盘。'

  try {
    console.log(`=== charter/review 双会话隔离真机探针 (model=${model}, reasoning=minimal) ===`)

    const charterRes = await extractCharterUpdate(
      {
        runtime: router,
        listTurns: () => [
          {
            turnSeq: 7,
            sessionId: 's-worker',
            speakerRole: 'user',
            workerName: null,
            content: userMessage,
            attachments: [],
            createdAt: new Date().toISOString(),
          },
        ],
      },
      {
        projectId: pid,
        taskId: tid,
        charterText: '任务：地形滚动架构与下降曲线改造\n目标：待拍板三项取舍',
        userMessage,
        userTurnSeq: 7,
        roleBlock: charterBlock,
      },
    )
    console.log('[1] charter 提炼结果:', JSON.stringify(charterRes))
    if (!charterRes || !charterRes.extra.confirmed_facts?.length) {
      throw new Error('charter 提炼未产出 confirmed_facts')
    }

    const factsText = charterRes.extra.confirmed_facts
      .map((f) => `${f.id}: ${f.text}（来源 #t${f.source_turn}）`)
      .join('；')
    const auditPrompt = buildHandoffPrompt({
      action: 'normal',
      fromAgent: 'planner',
      toAgent: 'planner',
      charterText: [
        '任务：地形滚动架构与下降曲线改造',
        `目标：${charterRes.body ?? '地形滚动架构与下降曲线改造'}`,
        '阶段：active · 当前角色：planner',
        `已确认事实：${factsText}`,
        '非目标：用正弦函数做上下起伏的地形；用相机跟随驱动下滑',
      ].join('\n'),
      memoryText: [
        '## [L1] 项目工作流定义 (workflow)',
        '- (planner) planner：先出方案再动手（role=planner, 入口, 产出=给出含步骤与取舍的方案并等待用户确认；纯查询直接回答, 交接=[coder], 打回上限=0）：用户拍板后交给 coder。',
        '- (coder) coder：实现并验证（role=coder, 非入口, 产出=完成实现与验证，说明改动内容和验证结果, 交接=[reviewer], 打回上限=2）：按用户已确认的方案改代码并跑验证。',
        '- (reviewer) reviewer：只读审查（role=reviewer, 非入口, 产出=给出放行或打回的审查结论及理由, 交接=[coder], 打回上限=2）：只读审查 coder 产出。',
      ].join('\n'),
      expectedOutput: '给出含步骤与取舍的方案并等待用户确认；纯查询直接回答',
      userMessage,
      workerOutput: [
        '三项已定：1=A（本轮只做地形）/ 2=A（registry 留 FrontRoot 脚本、EntityMgr 挂空容器）/ 3=B（改名 FrontRoot.lua，重映射）。',
        '下面是可直接交给 Coder 的落盘 spec：数值方案、文件改动、验收标准与验证步骤全部定稿。',
        '方案就位，可以交 Coder 落盘。',
      ].join('\n'),
      instruction: 'mode=audit_worker',
      roleBlock: plannerBlock,
    })

    const auditRes = await callPlanner(router, {
      mode: 'audit_worker',
      prompt: auditPrompt,
      projectId: pid,
      taskId: tid,
    })
    console.log('[2] planner 审计结果:', JSON.stringify(auditRes.decision))

    const validated = validateTaskDecision({
      decision: auditRes.decision,
      allowedAgents: ['coder'],
      allowedFactIds: charterRes.extra.confirmed_facts.map((f) => f.id),
    })
    console.log('[3] 决策校验:', JSON.stringify(validated))

    const charterSid = sessionMap.get(`${pid}|${charterSessionKey(pid, tid)}`)
    const reviewSid = sessionMap.get(`${pid}|${plannerSessionKey(pid, tid)}`)
    console.log('[4] 会话隔离:', {
      charterKey: charterSessionKey(pid, tid),
      charterSid,
      reviewKey: plannerSessionKey(pid, tid),
      reviewSid,
      isolated: Boolean(charterSid && reviewSid && charterSid !== reviewSid),
    })

    const pass =
      validated.ok &&
      auditRes.decision.verdict === 'PASS' &&
      auditRes.decision.to_agent === 'coder' &&
      auditRes.decision.action !== '更新章程' &&
      Boolean(charterSid && reviewSid && charterSid !== reviewSid)

    if (!pass) {
      throw new Error(`探针未通过：${JSON.stringify({ validated, decision: auditRes.decision, charterSid, reviewSid })}`)
    }
    console.log('=== PASS: charter/review 双会话隔离 + 真实模型交接 coder 通过 ===')
  } finally {
    await router.release(charterSessionKey(pid, tid))
    await rm(home, { recursive: true, force: true }).catch(() => undefined)
    await router.release(plannerSessionKey(pid, tid))
    await client.stop()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
