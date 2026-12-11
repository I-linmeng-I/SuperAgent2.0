/**
 * JSON 两级格式兜底 + 瞬态报错（含 reasoning_content 400）自动重试测试。
 */

import { describe, expect, it, vi } from 'vitest'

import { TASK_DECISION_SCHEMA } from '../../src/agents/planner.js'
import { createMemoryAgent } from '../../src/agents/memory-agent.js'
import { isReasoningContentError, isTransientRetryableError } from '../../src/harness/copilot/errors.js'
import {
  STRUCTURED_TOOL_NAME,
  attachRawStructuredText,
  buildForcedTool,
  extractJsonCandidate,
  hasToolCallMarkers,
  recoverStructuredWithApi,
  repairJsonWithApi,
  stripToolCallMarkers,
  tryParseStructuredText,
} from '../../src/harness/json-repair.js'
import { RuntimeRouter } from '../../src/harness/router.js'
import { HarnessError } from '../../src/domain/errors.js'
import type { HarnessClient, SessionHandle } from '../../src/harness/types.js'

import { FakeRegistry, fakeInference } from '../flows/fakes.js'

function makeCustomClient(sendImpl: SessionHandle['send'], abortSpy = vi.fn(async () => undefined)): HarnessClient {
  const handle: SessionHandle = {
    sessionId: 'sess-1',
    send: sendImpl,
    abort: abortSpy,
    on: () => () => undefined,
    listRewindPoints: async () => ({ fileChangeTrackingEnabled: false, points: [] }),
    previewRewind: async () => ({
      targetEventId: '',
      eventsToDiscard: 0,
      filesToRevert: [],
      filesToDelete: [],
    }),
    rewind: async () => ({ eventsDiscarded: 0, filesReverted: 0, filesDeleted: 0 }),
    truncate: async () => ({ eventsDiscarded: 0 }),
    disconnect: async () => undefined,
  }
  return {
    start: async () => undefined,
    stop: async () => undefined,
    createSession: async () => handle,
    resumeSession: async () => handle,
    listMcpServers: async () => [],
  }
}

describe('JSON 确定性剥离与一次性 API 修复', () => {
  it('确定性剥离可清除 ```json 围栏与 <think> 思考标签', () => {
    const raw =
      '<think>思考过程</think>\n```json\n{"verdict":"PASS","action":"正常流转","to_agent":null,"cited_fact_ids":[],"reason":"ok"}\n```'
    const parsed = tryParseStructuredText(raw, TASK_DECISION_SCHEMA)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(JSON.parse(parsed.text)).toMatchObject({ verdict: 'PASS', action: '正常流转' })
    }
    expect(extractJsonCandidate(raw)).toContain('"verdict":"PASS"')
  })

  it('确定性剥离失败时，RuntimeRouter 走一次强制工具调用的结构化恢复（带原始提问、只一条 user 消息）', async () => {
    const rawBad = '```json\n{"verdict": "PASS", "action": "正常流转", "to_agent": null, "cited_fact_ids": [], "reason": "ok",}\n```'
    const client = makeCustomClient(async () => {
      throw attachRawStructuredText(new HarnessError('invalid-options', 'Expected double-quoted property name'), rawBad)
    })

    const structuredRecovery = vi.fn(async (input) => {
      // 无 system prompt，仅一条 user 消息；schema 作为强制工具调用的参数
      expect(input.messages).toHaveLength(1)
      expect(input.messages[0]?.role).toBe('user')
      expect(input.forcedTool?.name).toBe(STRUCTURED_TOOL_NAME)
      expect(input.forcedTool?.parameters).toMatchObject({ type: 'object' })
      // 必须带上原始提问，否则恢复不了内容（只能改格式）
      expect(input.messages[0]?.content).toContain('audit')
      return '{"verdict":"PASS","action":"正常流转","to_agent":null,"cited_fact_ids":[],"reason":"ok"}'
    })
    // 恢复口按角色取：断言它确实拿到的是出错那一棒的角色
    const structuredRecoveryPort = vi.fn(() => structuredRecovery)

    const router = new RuntimeRouter({
      managers: client,
      workers: client,
      registry: new FakeRegistry(),
      inferenceFor: () => fakeInference,
      compileSpec: (_req, sessionId) => ({ ...(sessionId ? { sessionId } : {}), workingDirectory: 'D:/wt' }),
      structuredRecovery: structuredRecoveryPort,
      transientRetryDelayMs: 0,
    })

    const res = await router.run({
      role: 'planner',
      projectId: 'p1',
      sessionKey: 'review:p1/t1',
      prompt: 'audit',
      responseSchema: TASK_DECISION_SCHEMA,
    })
    expect(structuredRecoveryPort).toHaveBeenCalledWith('planner')
    expect(structuredRecovery).toHaveBeenCalledTimes(1)
    expect(JSON.parse(res.text)).toMatchObject({ verdict: 'PASS' })
  })

  it('recoverStructuredWithApi：强制工具返回的参数未过 schema 时抛错', async () => {
    await expect(
      recoverStructuredWithApi({
        projectId: 'p1',
        prompt: 'audit',
        rawText: '坏输出',
        errorReason: 'bad',
        schema: TASK_DECISION_SCHEMA,
        completion: async () => '{"verdict":"NOT_A_VERDICT"}',
      }),
    ).rejects.toThrow(/强制工具调用返回的参数未通过校验/)
  })

  it('repairJsonWithApi 剥离后仍无法通过 schema 时抛错', async () => {
    await expect(
      repairJsonWithApi({
        projectId: 'p1',
        rawText: 'not json',
        errorReason: 'bad',
        schema: TASK_DECISION_SCHEMA,
        completion: async () => 'still not json',
      }),
    ).rejects.toThrow(/格式修复后仍未通过校验/)
  })

  it('memory-agent 格式错误时触发一次裸 API 修复，修复失败则静默交回原文本', async () => {
    const completion = vi
      .fn()
      .mockResolvedValueOnce('{"facts":[]}')
      .mockRejectedValueOnce(new Error('api down'))

    const runtime = {
      run: vi.fn(async () => ({
        text: '坏掉的非 JSON 输出',
        sessionId: 'm1',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
      })),
      abort: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      listRewindPoints: vi.fn(async () => ({ fileChangeTrackingEnabled: false, points: [] })),
      rewind: vi.fn(async () => ({ eventsDiscarded: 0, filesReverted: 0, filesDeleted: 0 })),
      restart: vi.fn(async () => ({ sessionId: 'm2' })),
      progress: vi.fn(() => undefined),
    }

    const agent = createMemoryAgent({
      runtime,
      projectId: 'p1',
      chatCompletion: completion,
    })

    const okRes = await agent.consolidateL1({
      projectId: 'p1',
      activeProjectMemory: [],
      activeAuditorIdentity: [],
      candidates: [],
      maxAdds: 2,
      projectMemorySoftLimit: 10,
    })
    expect(okRes).toBe('{"facts":[]}')

    const fallbackRes = await agent.consolidateL1({
      projectId: 'p1',
      activeProjectMemory: [],
      activeAuditorIdentity: [],
      candidates: [],
      maxAdds: 2,
      projectMemorySoftLimit: 10,
    })
    expect(fallbackRes).toBe('坏掉的非 JSON 输出')
    expect(completion).toHaveBeenCalledTimes(2)
  })

  it('memory 归纳格式异常时走方案 3 的强制工具调用恢复（带记忆提问与 facts 骨架）', async () => {
    const completion = vi.fn(async (input) => {
      expect(input.forcedTool?.name).toBe(STRUCTURED_TOOL_NAME)
      expect(input.forcedTool?.parameters).toMatchObject({
        type: 'object',
        required: ['facts'],
      })
      expect(input.messages).toHaveLength(1)
      expect(input.messages[0]?.role).toBe('user')
      // 恢复必须带上记忆的原始提问，否则内容恢复不了
      expect(input.messages[0]?.content).toContain('mode=consolidate_l1')
      return '{"facts":[{"fact_id":"f1","about":"x","kind":"lasting","ops":[]}]}'
    })

    const runtime = {
      run: vi.fn(async () => ({
        text: '模型吐了工具调用标记 <｜DSML｜invoke name="x">',
        sessionId: 'm1',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
      })),
      abort: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      listRewindPoints: vi.fn(async () => ({ fileChangeTrackingEnabled: false, points: [] })),
      rewind: vi.fn(async () => ({ eventsDiscarded: 0, filesReverted: 0, filesDeleted: 0 })),
      restart: vi.fn(async () => ({ sessionId: 'm2' })),
      progress: vi.fn(() => undefined),
    }

    const agent = createMemoryAgent({ runtime, projectId: 'p1', chatCompletion: completion })
    const out = await agent.consolidateL1({
      projectId: 'p1',
      activeProjectMemory: [],
      activeAuditorIdentity: [],
      candidates: [],
      maxAdds: 2,
      projectMemorySoftLimit: 10,
    })
    expect(completion).toHaveBeenCalledTimes(1)
    expect(out).toContain('"facts"')
  })
})

describe('DSML 工具调用标记的剥离与识别', () => {
  it('DSML-01 纯标记（ASCII / 全角竖线）被整段剥掉', () => {
    expect(stripToolCallMarkers('<|DSML| invoke name="bash">').trim()).toBe('')
    const block = [
      '<｜DSML｜function_calls>',
      '<｜DSML｜invoke name="submit_decision">',
      '<｜DSML｜parameter name="verdict">PASS</｜DSML｜parameter>',
      '</｜DSML｜invoke>',
      '</｜DSML｜function_calls>',
    ].join('\n')
    expect(stripToolCallMarkers(block).trim()).toBe('')
    expect(hasToolCallMarkers(block)).toBe(true)
    expect(hasToolCallMarkers('{"verdict":"PASS"}')).toBe(false)
  })

  it('DSML-02 标记与决策 JSON 混排：先剥离再取 JSON', () => {
    const raw = [
      '<｜DSML｜invoke name="submit_decision">',
      '</｜DSML｜invoke>',
      '{"verdict":"PASS","action":"正常流转","to_agent":null,"cited_fact_ids":[],"reason":"ok"}',
    ].join('\n')
    const parsed = tryParseStructuredText(raw, TASK_DECISION_SCHEMA)
    expect(parsed.ok).toBe(true)
    expect(extractJsonCandidate(raw)).toContain('"verdict":"PASS"')
  })

  it('DSML-03 纯标记输出给出「工具调用标记」这一可读原因，而非裸 JSON.parse 报错', () => {
    const raw = '<｜DSML｜invoke name="bash">\n</｜DSML｜invoke>'
    const parsed = tryParseStructuredText(raw, TASK_DECISION_SCHEMA)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain('工具调用标记')
  })

  it('DSML-04 无可用供应商端点时不调结构化恢复，直接抛原始解析错误', async () => {
    const raw = '<｜DSML｜invoke name="bash">\n</｜DSML｜invoke>'
    const client = makeCustomClient(async () => {
      throw attachRawStructuredText(
        new HarnessError('invalid-options', '模型输出的是工具调用标记（DSML）而非决策 JSON：x'),
        raw,
      )
    })
    const structuredRecovery = vi.fn(async () => '{"verdict":"PASS"}')
    const router = new RuntimeRouter({
      managers: client,
      workers: client,
      registry: new FakeRegistry(),
      inferenceFor: () => fakeInference,
      compileSpec: (_req, sessionId) => ({ ...(sessionId ? { sessionId } : {}), workingDirectory: 'D:/wt' }),
      // 该角色没有可用端点 → 恢复口返回 undefined
      structuredRecovery: () => undefined,
      transientRetryDelayMs: 0,
    })

    await expect(
      router.run({
        role: 'planner',
        projectId: 'p1',
        sessionKey: 'review:p1/t1',
        prompt: 'audit',
        responseSchema: TASK_DECISION_SCHEMA,
      }),
    ).rejects.toThrow(/工具调用标记/)
    expect(structuredRecovery).not.toHaveBeenCalled()
  })

  it('DSML-05 buildForcedTool 把 schema 原样当强制工具的函数参数', () => {
    const tool = buildForcedTool(TASK_DECISION_SCHEMA)
    expect(tool.name).toBe(STRUCTURED_TOOL_NAME)
    expect(tool.parameters).toMatchObject({ type: 'object' })
    expect((tool.parameters as { required?: string[] }).required).toContain('verdict')
  })
})

describe('reasoning_content 400 与瞬态波动自动重试 2 次', () => {
  it('错误分类识别 reasoning_content 400 与网络抖动，不重试 aborted/auth', () => {
    const err400 = new HarnessError(
      'unknown',
      '400 The `reasoning_content` in the thinking mode must be passed back to the API.',
    )
    expect(isReasoningContentError(err400)).toBe(true)
    expect(isTransientRetryableError(err400)).toBe(true)
    expect(isTransientRetryableError(new HarnessError('connection', 'fetch failed'))).toBe(true)
    expect(isTransientRetryableError(new HarnessError('aborted', 'aborted'))).toBe(false)
    expect(isTransientRetryableError(new HarnessError('auth', '401'))).toBe(false)
  })

  it('连续两次 reasoning_content 400 后第 3 次成功，期间自动 abort 并恢复', async () => {
    let calls = 0
    const abortSpy = vi.fn(async () => undefined)
    const client = makeCustomClient(async () => {
      calls += 1
      if (calls <= 2) {
        throw new HarnessError(
          'unknown',
          '400 The `reasoning_content` in the thinking mode must be passed back to the API.',
        )
      }
      return { text: '成功恢复', timedOut: false, elapsedMs: 10, toolCallCount: 1 }
    }, abortSpy)

    const router = new RuntimeRouter({
      managers: client,
      workers: client,
      registry: new FakeRegistry(),
      inferenceFor: () => fakeInference,
      compileSpec: (_req, sessionId) => ({ ...(sessionId ? { sessionId } : {}), workingDirectory: 'D:/wt' }),
      transientRetryLimit: 2,
      transientRetryDelayMs: 0,
    })

    const res = await router.run({
      role: 'worker',
      projectId: 'p1',
      sessionKey: 'worker:p1/t1',
      prompt: '继续',
    })
    expect(calls).toBe(3)
    expect(abortSpy).toHaveBeenCalledTimes(2)
    expect(res.text).toBe('成功恢复')
  })

  it('重试 2 次仍失败则抛出，交由上层发失败卡片', async () => {
    let calls = 0
    const client = makeCustomClient(async () => {
      calls += 1
      throw new HarnessError(
        'unknown',
        '400 The `reasoning_content` in the thinking mode must be passed back to the API.',
      )
    })

    const router = new RuntimeRouter({
      managers: client,
      workers: client,
      registry: new FakeRegistry(),
      inferenceFor: () => fakeInference,
      compileSpec: (_req, sessionId) => ({ ...(sessionId ? { sessionId } : {}), workingDirectory: 'D:/wt' }),
      transientRetryLimit: 2,
      transientRetryDelayMs: 0,
    })

    await expect(
      router.run({
        role: 'worker',
        projectId: 'p1',
        sessionKey: 'worker:p1/t1',
        prompt: '继续',
      }),
    ).rejects.toThrow(/reasoning_content/)
    expect(calls).toBe(3)
  })
})
