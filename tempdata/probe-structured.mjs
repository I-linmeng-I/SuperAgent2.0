/**
 * 一次性探测：中转站对「结构化输出」三种约束模式的真实支持情况。
 * 与 harness 无关，只打裸 OpenAI /chat/completions。
 *
 * 用法：node tempdata/probe-structured.mjs
 * 结果写 tempdata/probe-structured.result.json（UTF-8）
 */
import { readFileSync, writeFileSync } from 'node:fs'

const cfg = JSON.parse(readFileSync('data/config.json', 'utf8'))
const provider = cfg.providers.TeamRouter
if (!provider) throw new Error('config.json 里没有 TeamRouter provider')

const base = provider.baseUrl.replace(/\/+$/, '')
const apiKey = provider.apiKey

const SCHEMA = {
  type: 'object',
  properties: {
    decision: { type: 'string', enum: ['attach', 'create'] },
    task_id: { type: ['string', 'null'] },
    title: { type: ['string', 'null'], maxLength: 40 },
  },
  required: ['decision'],
  additionalProperties: false,
}

const SYSTEM = [
  '你是任务路由器。判断用户消息应该并入已有任务还是新建任务。',
  '只输出一个合法 JSON 对象，不要代码围栏，不要任何解释文字。',
  '格式：{"decision":"attach"|"create","task_id":"并入时的任务 id","title":"新建时的一句话标题"}',
].join('\n')

const USER = [
  '活跃任务：',
  '- t-1 | 修登录页报错 | active',
  '',
  '用户消息：顺便帮我看看首页的图标为什么错位了',
].join('\n')

const TOOL = {
  type: 'function',
  function: {
    name: 'emit_decision',
    description: '输出路由判定结果',
    parameters: {
      type: 'object',
      properties: {
        decision: { type: 'string', enum: ['attach', 'create'] },
        task_id: { type: 'string', description: '并入时的任务 id，新建时留空' },
        title: { type: 'string', description: '��建时的一句话标题，≤40 字' },
      },
      required: ['decision'],
    },
  },
}

const MODES = [
  {
    id: 'A_none',
    note: '无任何格式约束（仅系统提示词要求 JSON）',
    body: {},
  },
  {
    id: 'B_json_object',
    note: 'response_format={type:"json_object"}',
    body: { response_format: { type: 'json_object' } },
  },
  {
    id: 'C_json_schema_strict',
    note: 'response_format={type:"json_schema", strict:true}',
    body: {
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'response', strict: true, schema: SCHEMA },
      },
    },
  },
  {
    id: 'D_json_schema_loose',
    note: 'response_format={type:"json_schema"} 不带 strict',
    body: {
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'response', schema: SCHEMA },
      },
    },
  },
  {
    id: 'E_tool_forced',
    note: 'tools + tool_choice 强制指定函数',
    body: {
      tools: [TOOL],
      tool_choice: { type: 'function', function: { name: 'emit_decision' } },
    },
  },
  {
    id: 'F_tool_auto',
    note: 'tools + tool_choice=auto（对照，看模型自愿程度）',
    body: { tools: [TOOL], tool_choice: 'auto' },
  },
]

const MODELS = ['qwen3.7-flash', 'deepseek-flash']

function checkJson(text) {
  if (typeof text !== 'string') return { parsed: false, reason: 'no text' }
  const noFence = text.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1').trim()
  try {
    const value = JSON.parse(noFence)
    const okShape = value && typeof value === 'object' && typeof value.decision === 'string'
    return {
      parsed: true,
      fenced: noFence !== text.trim(),
      hasDecision: okShape,
      value,
    }
  } catch (error) {
    return { parsed: false, reason: String(error), head: text.slice(0, 120) }
  }
}

async function once(model, mode) {
  const body = {
    model,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: USER },
    ],
    temperature: 0,
    max_tokens: 200,
    ...mode.body,
  }
  const started = Date.now()
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    })
    const raw = await res.text()
    const elapsedMs = Date.now() - started
    if (!res.ok) {
      return { model, mode: mode.id, http: res.status, elapsedMs, error: raw.slice(0, 400) }
    }
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      return { model, mode: mode.id, http: res.status, elapsedMs, error: 'bad envelope: ' + raw.slice(0, 200) }
    }
    const msg = data.choices?.[0]?.message ?? {}
    const toolCall = msg.tool_calls?.[0]
    return {
      model,
      mode: mode.id,
      http: res.status,
      elapsedMs,
      finishReason: data.choices?.[0]?.finish_reason,
      hasToolCall: Boolean(toolCall),
      toolArgs: toolCall?.function?.arguments,
      toolArgsJson: toolCall ? checkJson(toolCall.function?.arguments) : undefined,
      contentJson: checkJson(msg.content ?? ''),
      contentHead: typeof msg.content === 'string' ? msg.content.slice(0, 200) : undefined,
    }
  } catch (error) {
    return { model, mode: mode.id, http: 0, elapsedMs: Date.now() - started, error: String(error) }
  }
}

const results = []
for (const model of MODELS) {
  for (const mode of MODES) {
    const r = await once(model, mode)
    r.note = mode.note
    results.push(r)
    const verdict = r.error
      ? 'ERROR ' + String(r.error).slice(0, 60).replace(/\s+/g, ' ')
      : r.hasToolCall
        ? 'TOOLCALL json=' + (r.toolArgsJson?.parsed ? 'Y' : 'N') + ' decision=' + (r.toolArgsJson?.hasDecision ? 'Y' : 'N')
        : 'content json=' + (r.contentJson?.parsed ? 'Y' : 'N') + ' decision=' + (r.contentJson?.hasDecision ? 'Y' : 'N')
    console.log(`[${model}] ${mode.id.padEnd(22)} http=${r.http} ${verdict}`)
  }
}

writeFileSync('tempdata/probe-structured.result.json', JSON.stringify(results, null, 2), 'utf8')
console.log('\nWROTE tempdata/probe-structured.result.json')
