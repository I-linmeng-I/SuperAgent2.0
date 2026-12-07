/**
 * JSON 两级格式兜底 + 瞬态报错（含 reasoning_content 400）自动重试测试。
 */

import { describe, expect, it, vi } from 'vitest'

import { TASK_DECISION_SCHEMA } from '../../src/agents/planner.js'
import { createMemoryAgent } from '../../src/agents/memory-agent.js'
import { isReasoningContentError, isTransientRetryableError } from '../../src/harness/copilot/errors.js'
import {
  attachRawStructuredText,
  extractJsonCandidate,
  repairJsonWithApi,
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

  it('确定性剥离失败时，RuntimeRouter 调一次裸 OpenAI API（仅一条 user 消息）修复格式', async () => {
    const rawBad = '```json\n{"verdict": "PASS", "action": "正常流转", "to_agent": null, "cited_fact_ids": [], "reason": "ok",}\n```'
    const client = makeCustomClient(async () => {
      throw attachRawStructuredText(new HarnessError('invalid-options', 'Expected double-quoted property name'), rawBad)
    })

    const jsonRepair = vi.fn(async (input) => {
      // 必须无 system prompt，仅一条修正格式的 user 消息
      expect(input.messages).toHaveLength(1)
      expect(input.messages[0]?.role).toBe('user')
      return '{"verdict":"PASS","action":"正常流转","to_agent":null,"cited_fact_ids":[],"reason":"ok"}'
    })

    const router = new RuntimeRouter({
      managers: client,
      workers: client,
      registry: new FakeRegistry(),
      inferenceFor: () => fakeInference,
      compileSpec: (_req, sessionId) => ({ ...(sessionId ? { sessionId } : {}), workingDirectory: 'D:/wt' }),
      jsonRepair,
      transientRetryDelayMs: 0,
    })

    const res = await router.run({
      role: 'planner',
      projectId: 'p1',
      sessionKey: 'review:p1/t1',
      prompt: 'audit',
      responseSchema: TASK_DECISION_SCHEMA,
    })
    expect(jsonRepair).toHaveBeenCalledTimes(1)
    expect(JSON.parse(res.text)).toMatchObject({ verdict: 'PASS' })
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
