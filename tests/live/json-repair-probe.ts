/**
 * JSON 两级格式兜底 + planner 重试降级 在线实测探针（针对本次改动）。
 *
 * 运行：npx tsx tests/live/json-repair-probe.ts
 * 需要真实 BYOK 凭据（`data/config.json`）。不伪造任何结果。
 *
 * 用例清单：
 * - JR-LIVE-01 裸 OpenAI `/chat/completions` 一次性格式修复（无 tools/mcp/skill/system）
 * - JR-LIVE-02 真实 Copilot SDK + `session.ts` 确定性剥离（诱导模型输出 ```json 围栏）
 * - JR-LIVE-03 真实 `RuntimeRouter` 两级兜底（确定性剥离失败 → 自动调一次裸 OpenAI API 修复）
 * - JR-LIVE-04 `memory-agent` 坏 JSON 走真实裸 OpenAI API 修复成合法 `facts[]`
 * - JR-LIVE-05 真实 `planner` 会话 `abort` + `rewind` + 重试仍失败降级输出工人原文
 */

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { RuntimeRouter } from '../../src/harness/router.js'
import { repairJsonWithApi, type StructuredCompletion } from '../../src/harness/json-repair.js'
import { TASK_DECISION_SCHEMA, plannerSessionKey } from '../../src/agents/planner.js'
import { createMemoryAgent } from '../../src/agents/memory-agent.js'
import { parseFactVerdict } from '../../src/memory/index.js'
import { handleRetryCardAction, RetryRegistry } from '../../src/flows/retry.js'
import { RetryGate } from '../../src/domain/retry.js'
import { makeInboundHarness, PROJECT, TASK } from '../flows/inbound-harness.js'

const TIMEOUT_MS = 120_000

async function main(): Promise<void> {
  console.log('=== JSON 两级兜底 & planner 降级 在线实测探针 ===\n')

  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'jr-live-'))

  // 与 src/index.ts 同源的裸 OpenAI /chat/completions 实现（含方案 3 的强制工具调用）
  const bareChatCompletion: StructuredCompletion = async ({ messages, timeoutMs, forcedTool }) => {
    const spec = buildInference(config.global, project, ['router'])
    const provider = spec.providers[0]
    const model = spec.models[0]
    if (!provider || !model) throw new Error(`项目 ${project.id} 未配置 router 模型`)
    const body: Record<string, unknown> = { model: model.wireModel ?? model.id, messages }
    if (forcedTool) {
      body.tools = [
        {
          type: 'function',
          function: {
            name: forcedTool.name,
            description: forcedTool.description,
            parameters: forcedTool.parameters,
          },
        },
      ]
      body.tool_choice = { type: 'function', function: { name: forcedTool.name } }
    }
    const response = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
        ...provider.headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`chat/completions 返回 ${response.status}: ${await response.text()}`)
    const payload = (await response.json()) as {
      choices?: readonly {
        message?: {
          content?: string
          tool_calls?: readonly { function?: { name?: string; arguments?: string } }[]
        }
      }[]
    }
    if (forcedTool) {
      const calls = payload.choices?.[0]?.message?.tool_calls ?? []
      const call = calls.find((item) => item.function?.name === forcedTool.name) ?? calls[0]
      const args = call?.function?.arguments
      if (typeof args !== 'string' || args.trim() === '') {
        throw new Error(`强制工具调用未返回 ${forcedTool.name} 的参数`)
      }
      return args
    }
    return payload.choices?.[0]?.message?.content ?? ''
  }

  const client = createHarnessClient({
    baseDirectory: path.join(os.homedir(), '.copilot'),
    mode: 'empty',
  })

  const results: Array<{ id: string; ok: boolean; detail: string }> = []
  const record = (id: string, ok: boolean, detail: string) => {
    results.push({ id, ok, detail })
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} — ${detail}`)
  }

  try {
    // -----------------------------------------------------------------------
    // JR-LIVE-01: 裸 OpenAI /chat/completions 一次性格式修复（真实 API）
    // -----------------------------------------------------------------------
    try {
      const broken = [
        '好的，这是我的审计结果：',
        '```json',
        '{',
        '  verdict: "PASS",',
        '  "action": "正常流转",',
        '  "to_agent": null,',
        '  "cited_fact_ids": ["F1",],',
        '  "reason": "所有检查均已通过"',
        '}',
        '```',
      ].join('\n')

      const repaired = await repairJsonWithApi({
        projectId: project.id,
        rawText: broken,
        errorReason: 'Expected property name or } in JSON',
        completion: bareChatCompletion,
        schema: TASK_DECISION_SCHEMA,
        timeoutMs: 60_000,
      })
      const parsed = TASK_DECISION_SCHEMA.parse(JSON.parse(repaired))
      record(
        'JR-LIVE-01',
        parsed.verdict === 'PASS' && parsed.cited_fact_ids[0] === 'F1',
        `裸 API 修复成功: ${repaired}`,
      )
    } catch (error) {
      record('JR-LIVE-01', false, error instanceof Error ? error.message : String(error))
    }

    // -----------------------------------------------------------------------
    // JR-LIVE-02: Copilot SDK + session.ts 确定性剥离（诱导模型输出 ```json 围栏）
    // -----------------------------------------------------------------------
    try {
      const plannerSpec = buildInference(config.global, project, ['planner'])
      const handle = await client.createSession(
        { availableTools: [], workingDirectory: cwd },
        plannerSpec,
      )
      try {
        const res = await handle.send(
          [
            '请严格按以下要求输出（用于测试格式解析兼容性）：',
            '用 ```json 代码围栏包裹下面这个 JSON 对象，并在围栏前写一句「审计完成：」：',
            '{"verdict":"PASS","action":"正常流转","to_agent":null,"cited_fact_ids":[],"reason":"围栏剥离实测通过"}',
          ].join('\n'),
          { responseSchema: TASK_DECISION_SCHEMA, timeoutMs: TIMEOUT_MS },
        )
        const parsed = TASK_DECISION_SCHEMA.parse(JSON.parse(res.text ?? ''))
        record('JR-LIVE-02', parsed.verdict === 'PASS', `SDK+确定性剥离恢复成功: ${res.text}`)
      } finally {
        await handle.disconnect().catch(() => undefined)
      }
    } catch (error) {
      record('JR-LIVE-02', false, error instanceof Error ? error.message : String(error))
    }

    // -----------------------------------------------------------------------
    // JR-LIVE-03: RuntimeRouter 两级兜底（诱导模型输出缺引号/尾逗号坏 JSON → 自动调裸 API 修复）
    // -----------------------------------------------------------------------
    try {
      let repairCalls = 0
      const trackedRepair: StructuredCompletion = async (input) => {
        repairCalls += 1
        return bareChatCompletion(input)
      }
      const registryMap = new Map<string, string>()
      const router = new RuntimeRouter({
        managers: client,
        workers: client,
        registry: {
          find: (p, k) => registryMap.get(`${p}/${k}`),
          save: (p, k, id) => registryMap.set(`${p}/${k}`, id),
        },
        inferenceFor: (role) => buildInference(config.global, project, [role]),
        compileSpec: (_req, sessionId) => ({
          ...(sessionId ? { sessionId } : {}),
          availableTools: [],
          workingDirectory: cwd,
        }),
        structuredRecovery: () => trackedRepair,
      })

      const res = await router.run({
        role: 'planner',
        projectId: project.id,
        sessionKey: `review:${project.id}/live-jr-03`,
        prompt: [
          '请原样输出下面这段故意带语法错误的文本（不要修正它，我们正在测试下游自动修复管道）：',
          '```json',
          '{ verdict: "UNCERTAIN", action: "人工介入", to_agent: null, cited_fact_ids: [], reason: "故意坏格式测试", }',
          '```',
        ].join('\n'),
        responseSchema: TASK_DECISION_SCHEMA,
        timeoutMs: TIMEOUT_MS,
      })
      const parsed = TASK_DECISION_SCHEMA.parse(JSON.parse(res.text))
      record(
        'JR-LIVE-03',
        parsed.verdict === 'UNCERTAIN',
        `全链路恢复成功（apiRepairCalls=${repairCalls}）: ${res.text}`,
      )
    } catch (error) {
      record('JR-LIVE-03', false, error instanceof Error ? error.message : String(error))
    }

    // -----------------------------------------------------------------------
    // JR-LIVE-04: memory-agent 坏 JSON 走真实裸 API 修复
    // -----------------------------------------------------------------------
    try {
      let repairCalls = 0
      const fakeMemoryRuntime = {
        run: async () => ({
          text: '这是分析结论：\n```json\n{ facts: [ { fact_id: "f1", action: "ignore", reason: "无长期价值", } ] }\n```',
          sessionId: 'mem-live-1',
          toolCalls: 0,
          elapsedMs: 1,
          timedOut: false,
        }),
        abort: async () => undefined,
        release: async () => undefined,
        listRewindPoints: async () => ({ fileChangeTrackingEnabled: false, points: [] }),
        rewind: async () => ({ eventsDiscarded: 0, filesReverted: 0, filesDeleted: 0 }),
        restart: async () => ({ sessionId: 'mem-live-2' }),
        progress: () => undefined,
      }
      const memAgent = createMemoryAgent({
        runtime: fakeMemoryRuntime,
        projectId: project.id,
        chatCompletion: async (input) => {
          repairCalls += 1
          return bareChatCompletion(input)
        },
      })
      const repairedRaw = await memAgent.consolidateL1({
        projectId: project.id,
        activeProjectMemory: [],
        activeAuditorIdentity: [],
        candidates: [],
        maxAdds: 2,
        projectMemorySoftLimit: 10,
      })
      const verdict = parseFactVerdict(repairedRaw)
      record(
        'JR-LIVE-04',
        verdict.ok && repairCalls === 1,
        `memory 裸 API 修复=${verdict.ok} calls=${repairCalls}: ${repairedRaw}`,
      )
    } catch (error) {
      record('JR-LIVE-04', false, error instanceof Error ? error.message : String(error))
    }

    // -----------------------------------------------------------------------
    // JR-LIVE-05: 真实 planner 会话 abort + rewind + 重试仍失败降级输出工人原文
    // -----------------------------------------------------------------------
    try {
      const registryMap = new Map<string, string>()
      const realRouter = new RuntimeRouter({
        managers: client,
        workers: client,
        registry: {
          find: (p, k) => registryMap.get(`${p}/${k}`),
          save: (p, k, id) => registryMap.set(`${p}/${k}`, id),
        },
        inferenceFor: (role) => buildInference(config.global, project, [role]),
        compileSpec: (_req, sessionId) => ({
          ...(sessionId ? { sessionId } : {}),
          availableTools: [],
          workingDirectory: cwd,
        }),
        structuredRecovery: () => bareChatCompletion,
      })

      const sessionKey = plannerSessionKey(PROJECT, TASK)
      // 先在真实 planner 会话里跑一轮，制造真实的 rewind 点
      await realRouter.run({
        role: 'planner',
        projectId: PROJECT,
        sessionKey,
        prompt: '只回复一个字：好',
        timeoutMs: TIMEOUT_MS,
      })
      const beforePoints = await realRouter.listRewindPoints(PROJECT, sessionKey)

      const harness = makeInboundHarness({ decisions: [] })
      const retryRegistry = new RetryRegistry()
      const retryGate = new RetryGate()
      let rewindCalled = false
      const deps = {
        ...harness.deps,
        runtime: {
          ...harness.deps.runtime,
          // 模拟重试时 planner 依然格式失败，触发二次降级
          run: async () => {
            throw new Error('simulated persistent bad format')
          },
          abort: (key: string) => realRouter.abort(key),
          listRewindPoints: (p: string, key: string) => realRouter.listRewindPoints(p, key),
          rewind: async (p: string, key: string, eventId: string, mode: 'conversation' | 'conversation-and-files') => {
            rewindCalled = true
            return realRouter.rewind(p, key, eventId, mode)
          },
        },
        retryRegistry,
        retryGate,
      }

      retryRegistry.remember(
        PROJECT,
        TASK,
        {
          kind: 'message',
          projectId: PROJECT,
          isDefaultRoute: false,
          text: '测试重试',
          attachments: [],
          userId: 'u_live',
          at: Date.now(),
          chatId: 'oc_live',
          messageId: 'om_live',
          chatMode: 'group',
          mentionedBot: true,
          deliveryMode: 'normal',
          taskId: TASK,
        },
        '测试重试',
        {
          role: 'planner',
          planner: {
            auditInput: {
              projectId: PROJECT,
              taskId: TASK,
              worktreePath: cwd,
              action: 'worker',
              fromAgent: 'worker',
              toAgent: 'worker',
              workerOutput: '【实测工人产出】功能已写完，请查收。',
              askUser: { userId: 'u_live' },
            },
            plannerPrevEventId: 'prev-before-bad-turn',
            workerTurnSeq: 1,
            workerCreatedAt: new Date().toISOString(),
            currentAgent: 'worker',
            restateRounds: 0,
          },
        },
      )

      const outcome = await handleRetryCardAction(deps, {
        projectId: PROJECT,
        value: {
          action: 'retry',
          taskId: TASK,
          projectId: PROJECT,
          retryKey: `${TASK}:1:1732000000`,
        },
        messageId: 'om_card_live',
      })

      const afterPoints = await realRouter.listRewindPoints(PROJECT, sessionKey)
      const handoffCall = harness.notify.sendHandoff.mock.calls[0]?.[0]
      const ok =
        outcome === 'retried' &&
        rewindCalled &&
        beforePoints.points.length >= 1 &&
        afterPoints.points.length < beforePoints.points.length &&
        typeof handoffCall?.text === 'string' &&
        handoffCall.text.includes('【实测工人产出】功能已写完，请查收。') &&
        handoffCall.mention?.userId === 'u_live'

      record(
        'JR-LIVE-05',
        ok,
        `outcome=${outcome} rewindCalled=${rewindCalled} points:${beforePoints.points.length}->${afterPoints.points.length} 降级播报工人原文=${Boolean(handoffCall?.text?.includes('【实测工人产出】'))}`,
      )
    } catch (error) {
      record('JR-LIVE-05', false, error instanceof Error ? error.message : String(error))
    }
  } finally {
    await client.stop().catch(() => undefined)
    rmSync(cwd, { recursive: true, force: true })
  }

  const passed = results.filter((r) => r.ok).length
  console.log(`\n汇总：${passed}/${results.length} PASS`)
  if (passed !== results.length) process.exitCode = 1
}

await main().catch((error: unknown) => {
  console.error('探针异常退出:', error)
  process.exitCode = 1
})
