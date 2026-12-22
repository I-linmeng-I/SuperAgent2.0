import { describe, expect, it } from 'vitest'

import {
  AntigravityRpcError,
  classifyAntigravityError,
  toAntigravityHarnessError,
} from '../../../src/harness/antigravity/errors.js'
import {
  detectAntigravityLocalProxy,
  parseAntigravityProxyCatalog,
} from '../../../src/harness/antigravity/local-proxy.js'
import {
  antigravityToolCallDetail,
  buildAntigravityAcpAgent,
  buildAntigravityAcpSystemPromptMeta,
  isAntigravityCustomModel,
  mapAntigravityEventToolName,
  mapAntigravityReasoningEffort,
  mapAntigravityToolList,
  parseAntigravityModels,
  resolveAntigravityModel,
  splitAntigravityModel,
} from '../../../src/harness/antigravity/options.js'
import { createAntigravityServerRequestHandler } from '../../../src/harness/antigravity/session.js'
import type { InferenceSpec, SessionSpec } from '../../../src/harness/types.js'
import { expectHarnessError } from '../helpers.js'

const subscriptionInference: InferenceSpec = {
  providers: [],
  models: [],
  defaultProvider: '',
  subscription: { model: 'gemini-helium-high' },
}

describe('Antigravity options 纯函数', () => {
  it('splitAntigravityModel 拆出家族名与思考档后缀', () => {
    expect(splitAntigravityModel('gemini-helium-high')).toEqual({ base: 'gemini-helium', effort: 'high' })
    expect(splitAntigravityModel('gemini-4-hydrogen-xhigh')).toEqual({
      base: 'gemini-4-hydrogen',
      effort: 'xhigh',
    })
    expect(splitAntigravityModel('gemini-helium')).toEqual({ base: 'gemini-helium' })
  })

  it('自定义模型 slug（custom-*）不拆思考档，也不带 effort', () => {
    expect(isAntigravityCustomModel('custom-gpt-4o')).toBe(true)
    expect(isAntigravityCustomModel('gemini-helium-high')).toBe(false)
    expect(isAntigravityCustomModel(undefined)).toBe(false)
    expect(splitAntigravityModel('custom-gpt-4o')).toEqual({ base: 'custom-gpt-4o' })
    expect(splitAntigravityModel('custom-foo-high')).toEqual({ base: 'custom-foo-high' })
    expect(resolveAntigravityModel({ model: 'custom-claude-3-5-sonnet-latest' }, subscriptionInference)).toEqual({
      requestedModel: 'custom-claude-3-5-sonnet-latest',
      base: 'custom-claude-3-5-sonnet-latest',
    })
    // 角色级 reasoning 也不应用到自定义模型（ACP 不接受自定义模型的 thought_level）
    const withReasoning: InferenceSpec = {
      ...subscriptionInference,
      subscription: { model: 'custom-gpt-4o', reasoningEffort: 'high' },
    }
    expect(resolveAntigravityModel({}, withReasoning)).toEqual({
      requestedModel: 'custom-gpt-4o',
      base: 'custom-gpt-4o',
    })
  })

  it('mapAntigravityReasoningEffort 把 none/minimal 映射到最低档 low', () => {
    expect(mapAntigravityReasoningEffort('none')).toBe('low')
    expect(mapAntigravityReasoningEffort('minimal')).toBe('low')
    expect(mapAntigravityReasoningEffort('low')).toBe('low')
    expect(mapAntigravityReasoningEffort('medium')).toBe('medium')
    expect(mapAntigravityReasoningEffort('high')).toBe('high')
    expect(mapAntigravityReasoningEffort('')).toBeUndefined()
    expect(mapAntigravityReasoningEffort(undefined)).toBeUndefined()
    expect(mapAntigravityReasoningEffort('bogus')).toBeUndefined()
  })

  it('resolveAntigravityModel：slug 自带思考档；角色 reasoning 覆盖 slug 后缀', () => {
    expect(resolveAntigravityModel({}, subscriptionInference)).toEqual({
      requestedModel: 'gemini-helium-high',
      base: 'gemini-helium',
      effort: 'high',
    })
    const withReasoning: InferenceSpec = {
      ...subscriptionInference,
      subscription: { model: 'gemini-helium-high', reasoningEffort: 'none' },
    }
    expect(resolveAntigravityModel({}, withReasoning)).toEqual({
      requestedModel: 'gemini-helium-high',
      base: 'gemini-helium',
      effort: 'low',
    })
    expect(resolveAntigravityModel({ model: 'gemini-4-hydrogen-low' }, subscriptionInference)).toEqual({
      requestedModel: 'gemini-4-hydrogen-low',
      base: 'gemini-4-hydrogen',
      effort: 'low',
    })
  })

  it('resolveAntigravityModel：auto 交给 CLI 默认；缺模型抛 invalid-options', () => {
    expect(resolveAntigravityModel({ model: 'auto' }, subscriptionInference)).toEqual({
      requestedModel: 'auto',
    })
    expectHarnessError(
      () =>
        resolveAntigravityModel(
          {},
          { providers: [], models: [], defaultProvider: '' },
        ),
      'invalid-options',
    )
  })

  it('零工具自定义 agent：tools=[]；replace/append 映射 excludeDefaultComponents', () => {
    const replaceAgent = buildAntigravityAcpAgent({
      availableTools: [],
      systemMessage: { mode: 'replace', content: 'PLANNER SYSTEM PROMPT' },
    })
    expect(replaceAgent).toBeDefined()
    expect(replaceAgent!.agentName).toMatch(/^sa-[0-9a-f]{12}$/)
    expect(replaceAgent!.markdown).toContain('tools: []')
    expect(replaceAgent!.markdown).toContain('excludeDefaultComponents: true')
    expect(replaceAgent!.markdown).toContain('PLANNER SYSTEM PROMPT')

    const appendAgent = buildAntigravityAcpAgent({
      availableTools: [],
      systemMessage: { mode: 'append', content: 'ROUTER SYSTEM PROMPT' },
    })
    expect(appendAgent).toBeDefined()
    expect(appendAgent!.markdown).toContain('tools: []')
    expect(appendAgent!.markdown).toContain('excludeDefaultComponents: false')
    expect(appendAgent!.markdown).toContain('ROUTER SYSTEM PROMPT')
    // 同名 = 同内容（幂等写盘）
    expect(
      buildAntigravityAcpAgent({
        availableTools: [],
        systemMessage: { mode: 'append', content: 'ROUTER SYSTEM PROMPT' },
      })!.agentName,
    ).toBe(appendAgent!.agentName)
    expect(appendAgent!.agentName).not.toBe(replaceAgent!.agentName)
  })

  it('ACP 系统提示词走 _meta.antigravity.systemPrompt.append；空白内容不注入', () => {
    expect(
      buildAntigravityAcpSystemPromptMeta({
        systemMessage: { mode: 'append', content: 'WORKER SYSTEM PROMPT' },
      }),
    ).toEqual({ antigravity: { systemPrompt: { append: 'WORKER SYSTEM PROMPT' } } })
    expect(buildAntigravityAcpSystemPromptMeta({ systemMessage: { mode: 'append', content: '   ' } })).toBeUndefined()
    expect(buildAntigravityAcpSystemPromptMeta({})).toBeUndefined()
  })

  it('ACP 工具白名单：领域名映射到真实工具名；全开/省略返回 undefined（默认 agent）', () => {
    expect(buildAntigravityAcpAgent({})).toBeUndefined()
    expect(buildAntigravityAcpAgent({ availableTools: ['*'] })).toBeUndefined()
    expect(mapAntigravityToolList(['view', 'glob', 'grep', 'edit', 'bash'])).toEqual([
      'view_file',
      'find_by_name',
      'grep_search',
      'replace_file_content',
      'run_command',
    ])
    const agent = buildAntigravityAcpAgent({
      availableTools: ['view', 'glob', 'grep'],
      systemMessage: { mode: 'append', content: 'RESTATE SYSTEM PROMPT' },
    })
    expect(agent).toBeDefined()
    expect(agent!.agentName).toMatch(/^sa-[0-9a-f]{12}$/)
    expect(agent!.markdown).toContain('RESTATE SYSTEM PROMPT')
    expect(agent!.markdown).toContain('"view_file"')
    expect(agent!.markdown).toContain('"find_by_name"')
    expect(agent!.markdown).toContain('"grep_search"')
    expect(agent!.markdown).not.toContain('"run_command"')
    expect(agent!.markdown).toContain('excludeDefaultComponents: false')
  })

  it('工具事件名与参数摘要映射', () => {
    expect(mapAntigravityEventToolName('run_command')).toBe('bash')
    expect(mapAntigravityEventToolName('read_file')).toBe('view')
    expect(mapAntigravityEventToolName('view_file')).toBe('view')
    expect(mapAntigravityEventToolName('write_file')).toBe('edit')
    expect(mapAntigravityEventToolName('grep_search')).toBe('grep')
    expect(mapAntigravityEventToolName('search_web')).toBe('web_search')
    expect(mapAntigravityEventToolName('something_new')).toBe('something_new')
    expect(antigravityToolCallDetail({ CommandLine: 'echo hello' })).toBe('echo hello')
    expect(antigravityToolCallDetail({ Path: 'D:\\repo\\a.ts' })).toBe('D:\\repo\\a.ts')
    expect(antigravityToolCallDetail({})).toBeUndefined()
  })

  it('parseAntigravityModels 解析 agy models 的 slug\\tname 输出', () => {
    const parsed = parseAntigravityModels(
      'gemini-helium-high\tGemini Helium (High)\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\n',
    )
    expect(parsed).toEqual([
      { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    ])
    expect(
      parseAntigravityModels(
        'custom-gpt-4o\tGPT-4o (OpenAI via Proxy)\ncustom-claude-3-5-sonnet-latest\tClaude 3.5 Sonnet (Anthropic via Proxy)\ncustom-llama3\tLlama 3 (Local Ollama)\n',
      ),
    ).toEqual([
      { id: 'custom-gpt-4o', name: 'GPT-4o (OpenAI via Proxy)' },
      { id: 'custom-claude-3-5-sonnet-latest', name: 'Claude 3.5 Sonnet (Anthropic via Proxy)' },
      { id: 'custom-llama3', name: 'Llama 3 (Local Ollama)' },
    ])
    expect(parseAntigravityModels('')).toEqual([])
  })

  it('detectAntigravityLocalProxy：代理未运行或地址非法时返回 undefined', async () => {
    expect(await detectAntigravityLocalProxy({ url: 'http://127.0.0.1:1', timeoutMs: 400 })).toBeUndefined()
    expect(await detectAntigravityLocalProxy({ url: 'not a url', timeoutMs: 200 })).toBeUndefined()
    expect(await detectAntigravityLocalProxy({ url: 'ftp://127.0.0.1:1', timeoutMs: 200 })).toBeUndefined()
  })

  it('parseAntigravityProxyCatalog：解析代理目录的 custom-* 模型并跳过空 slug', () => {
    expect(
      parseAntigravityProxyCatalog(
        JSON.stringify({
          models: {
            'custom-gpt-4o': { displayName: 'GPT-4o (OpenAI via Proxy)' },
            'custom-llama3': {},
            '': { displayName: 'empty slug ignored' },
            ' custom-claude-3-5-sonnet-latest ': { displayName: 'Claude 3.5 Sonnet (Anthropic via Proxy)' },
          },
        }),
      ),
    ).toEqual([
      { id: 'custom-gpt-4o', name: 'GPT-4o (OpenAI via Proxy)' },
      { id: 'custom-llama3' },
      { id: 'custom-claude-3-5-sonnet-latest', name: 'Claude 3.5 Sonnet (Anthropic via Proxy)' },
    ])
    expect(parseAntigravityProxyCatalog('{}')).toEqual([])
  })

  it('request_permission：allow-all 选 allow，其余模式选 deny；无选项回 cancelled', () => {
    const handler = createAntigravityServerRequestHandler({
      getPermissionMode: (sid) =>
        sid === 's-allowed' ? 'allow-all' : sid === 's-manual' ? 'manual' : undefined,
    })
    const params = {
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' },
      ],
    }
    expect(handler('session/request_permission', { sessionId: 's-allowed', ...params })).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    })
    expect(handler('session/request_permission', { sessionId: 's-manual', ...params })).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    expect(handler('session/request_permission', { sessionId: 's-unknown', ...params })).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    expect(handler('session/request_permission', { sessionId: 's-allowed', options: [] })).toEqual({
      outcome: { outcome: 'cancelled' },
    })
    expect(handler('session/something_else', {})).toEqual({})
  })
})

describe('Antigravity 错误分类', () => {
  it('RPC 错误分类', () => {
    expect(classifyAntigravityError(new AntigravityRpcError({ code: -32602, message: 'bad params' }))).toBe(
      'invalid-options',
    )
    expect(
      classifyAntigravityError(new AntigravityRpcError({ code: -32602, message: 'Unknown model ID: gpt-4o' })),
    ).toBe('model-not-found')
    expect(classifyAntigravityError(new AntigravityRpcError({ code: -32000, message: 'Authentication required' }))).toBe(
      'auth',
    )
    expect(classifyAntigravityError(new AntigravityRpcError({ code: -32002, message: 'Session not found: x' }))).toBe(
      'invalid-options',
    )
    expect(classifyAntigravityError(new AntigravityRpcError({ code: -32603, message: 'boom' }))).toBe('runtime')
  })

  it('错误文案分类：认证 / 模型 / 参数冲突', () => {
    expect(
      classifyAntigravityError(new Error('authentication required: please run agy login')),
    ).toBe('auth')
    expect(
      classifyAntigravityError(new Error('invalid model selection (--model "x"): model x is not recognized as a known model')),
    ).toBe('model-not-found')
    expect(
      classifyAntigravityError(new Error('invalid model selection (--model "gemini-helium-high" --effort "none"): --model gemini-helium-high conflicts with --effort=none')),
    ).toBe('invalid-options')
  })

  it('ENOENT 给出可操作的安装 / 环境变量提示', () => {
    const enoent = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })
    const err = toAntigravityHarnessError(enoent)
    expect(err.code).toBe('construction')
    expect(err.message).toContain('ANTIGRAVITY_CLI_PATH')
  })

  it('ACP 错误对象（认证 / 模型不可用）分类', () => {
    const auth = toAntigravityHarnessError(
      new AntigravityRpcError({ code: -32000, message: 'Authentication required' }),
    )
    expect(auth.code).toBe('auth')
    const model = toAntigravityHarnessError(new Error('model x is not recognized as a known model'))
    expect(model.code).toBe('model-not-found')
  })
})
