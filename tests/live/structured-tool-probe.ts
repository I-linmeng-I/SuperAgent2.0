/**
 * 方案 3（结构化约束：强制工具调用）在线实测探针。
 *
 * 运行（在有 `data/config.json` 的仓库根目录下）：
 *   npx tsx <worktree>/tests/live/structured-tool-probe.ts
 * 需要真实 BYOK 凭据（`data/config.json`）。不伪造任何结果。
 *
 * 用例清单：
 * - ST-LIVE-01 `tools` + `tool_choice:'function'` 强制一次函数调用：模型只能把结果填进
 *   函数参数（拿到 `tool_calls[].function.arguments`，不是散文）。
 * - ST-LIVE-02 `recoverStructuredWithApi` 端到端：给一段 DSML 泄漏的坏原文 + 原始提问，
 *   恢复出符合 schema 的决策 JSON。
 */

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import {
  buildForcedTool,
  recoverStructuredWithApi,
  type StructuredCompletion,
} from '../../src/harness/json-repair.js'
import { TASK_DECISION_SCHEMA } from '../../src/agents/planner.js'

const TIMEOUT_MS = 90_000

async function main(): Promise<void> {
  console.log('=== 方案 3 结构化约束（强制工具调用）在线实测探针 ===\n')

  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject

  // 与 src/index.ts 同源的裸 OpenAI /chat/completions 实现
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
    if (!response.ok) {
      throw new Error(`chat/completions 返回 ${response.status}: ${await response.text()}`)
    }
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

  const results: Array<{ id: string; ok: boolean; detail: string }> = []
  const record = (id: string, ok: boolean, detail: string) => {
    results.push({ id, ok, detail })
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} — ${detail}`)
  }

  // -------------------------------------------------------------------------
  // ST-LIVE-01: 强制工具调用
  // -------------------------------------------------------------------------
  try {
    const tool = buildForcedTool(TASK_DECISION_SCHEMA)
    const args = await bareChatCompletion({
      projectId: project.id,
      // 故意不给任何 JSON 格式要求，只说人话；靠 tool_choice 把结果逼进函数参数
      messages: [
        {
          role: 'user',
          content:
            '这是一次审计：工人完成了任务，门禁通过，没有遗留问题。请据此给出你的判定结论。',
        },
      ],
      timeoutMs: TIMEOUT_MS,
      forcedTool: tool,
    })
    const parsed = TASK_DECISION_SCHEMA.parse(JSON.parse(args))
    record(
      'ST-LIVE-01',
      typeof parsed.verdict === 'string' && parsed.verdict.length > 0,
      `强制工具调用返回 schema 合法参数: ${args.slice(0, 200)}`,
    )
  } catch (error) {
    record('ST-LIVE-01', false, error instanceof Error ? error.message : String(error))
  }

  // -------------------------------------------------------------------------
  // ST-LIVE-02: recoverStructuredWithApi 端到端（DSML 泄漏的坏原文 + 原始提问）
  // -------------------------------------------------------------------------
  try {
    const dsmlRaw = [
      '<｜DSML｜invoke name="submit_decision">',
      '<｜DSML｜parameter name="verdict">PASS</｜DSML｜parameter>',
      '</｜DSML｜invoke>',
    ].join('\n')
    const recovered = await recoverStructuredWithApi({
      projectId: project.id,
      prompt: [
        '你是任务审计员。请判断下面这一棒：',
        '[工人产出] 已把 outbox 的 FIFO 顺序修好，并补了两个用例，门禁全部通过。',
        '[门禁] pass',
        '请给出决策 JSON（verdict / action / to_agent / cited_fact_ids / reason）。',
      ].join('\n'),
      rawText: dsmlRaw,
      errorReason: '模型输出的是工具调用标记（DSML）而非决策 JSON',
      schema: TASK_DECISION_SCHEMA,
      completion: bareChatCompletion,
      timeoutMs: TIMEOUT_MS,
    })
    const parsed = TASK_DECISION_SCHEMA.parse(JSON.parse(recovered))
    record(
      'ST-LIVE-02',
      typeof parsed.verdict === 'string' && parsed.reason.length > 0,
      `恢复出合法决策: ${recovered.slice(0, 260)}`,
    )
  } catch (error) {
    record('ST-LIVE-02', false, error instanceof Error ? error.message : String(error))
  }

  // -------------------------------------------------------------------------
  // ST-LIVE-03: 记忆归纳的 facts 骨架（嵌套数组）同样被强制工具调用接受
  // -------------------------------------------------------------------------
  try {
    const factsShape = {
      toJSONSchema: () => ({
        type: 'object',
        properties: {
          facts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                fact_id: { type: 'string' },
                about: { type: 'string' },
                kind: { type: 'string' },
                ops: { type: 'array', items: { type: 'object' } },
              },
            },
          },
        },
        required: ['facts'],
      }),
      parse: (value: unknown) => value,
    }
    const recovered = await recoverStructuredWithApi({
      projectId: project.id,
      prompt: [
        'mode=consolidate_l1',
        '[候选事实] f1: 用户要求所有回复用中文',
        '请给出 facts[] 归纳结论。',
      ].join('\n'),
      rawText: '<｜DSML｜invoke name="x">\n</｜DSML｜invoke>',
      errorReason: '模型输出的是工具调用标记（DSML）而非 JSON',
      schema: factsShape,
      completion: bareChatCompletion,
      timeoutMs: TIMEOUT_MS,
    })
    const parsed = JSON.parse(recovered) as { facts?: unknown }
    record('ST-LIVE-03', Array.isArray(parsed.facts), `记忆 facts 骨架恢复成功: ${recovered.slice(0, 200)}`)
  } catch (error) {
    record('ST-LIVE-03', false, error instanceof Error ? error.message : String(error))
  }

  const pass = results.filter((r) => r.ok).length
  console.log(`\n=== 汇总：PASS=${pass} FAIL=${results.length - pass} ===`)
  process.exitCode = pass === results.length ? 0 : 1
}

void main()
