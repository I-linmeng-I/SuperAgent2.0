/**
 * E. SES —— 会话包装（7 条：4 离线 + 2 本地 runtime + 1 联网）。
 *
 * 对应 docs/test/harness-copilot.md 的 SES-01..SES-07。
 * SES-07 需要 BYOK 环境变量，默认跳过；`$env:HARNESS_LIVE = '1'` 才跑。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { createClient } from '../../src/harness/copilot/client.js'
import { createSession, normalizeEvent, readShellResult } from '../../src/harness/copilot/session.js'
import type { SessionEvent } from '@microsoft/copilot-sdk'
import type { SessionHandle } from '../../src/harness/types.js'
import { expectHarnessErrorAsync, inference, liveInference } from './helpers.js'

/** 需要显式提供 availableTools（mode: "empty"）。 */
const baseSpec = { availableTools: [] as string[] }

let baseDirectory: string | undefined
const handles: SessionHandle[] = []

async function makeBase(): Promise<string> {
  if (baseDirectory === undefined) {
    baseDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'superagent-ses-'))
  }
  return baseDirectory
}

afterAll(async () => {
  for (const handle of handles) {
    try {
      await handle.disconnect()
    } catch {
      // 清理阶段忽略，测试结论由各用例断言。
    }
  }
  if (baseDirectory !== undefined) {
    await fs.rm(baseDirectory, { recursive: true, force: true })
  }
})

describe('normalizeEvent 归一化（缺陷 B）', () => {
  it('session.error → 保留 errorType / errorCode / statusCode / url', () => {
    const event = normalizeEvent({
      type: 'session.error',
      data: {
        message: 'bad api key',
        errorType: 'authentication',
        errorCode: 'invalid_api_key',
        statusCode: 401,
        url: 'https://api.example.com/keys',
      },
    } as unknown as SessionEvent)

    expect(event).toEqual({
      type: 'error',
      message: 'bad api key',
      errorType: 'authentication',
      errorCode: 'invalid_api_key',
      statusCode: 401,
      url: 'https://api.example.com/keys',
    })
  })

  it('session.error 缺可选字段时不影响数组语义', () => {
    const event = normalizeEvent({
      type: 'session.error',
      data: { message: 'retried 5 times in 23.00 seconds.', errorType: 'query' },
    } as unknown as SessionEvent)

    expect(event).toEqual({
      type: 'error',
      message: 'retried 5 times in 23.00 seconds.',
      errorType: 'query',
    })
  })

  it('流式噪声事件 → undefined', () => {
    expect(
      normalizeEvent({ type: 'assistant.message_delta', data: { deltaContent: 'x' } } as unknown as SessionEvent),
    ).toBeUndefined()
    expect(
      normalizeEvent({ type: 'tool.shell_output', data: { output: 'x' } } as unknown as SessionEvent),
    ).toBeUndefined()
  })

  it('assistant.reasoning → reasoning（只转完整块）', () => {
    expect(
      normalizeEvent({
        type: 'assistant.reasoning',
        data: { content: '先确认顺序', reasoningId: 'r1' },
      } as unknown as SessionEvent),
    ).toEqual({ type: 'reasoning', text: '先确认顺序' })
  })

  it('assistant.reasoning_delta 仍被丢弃（单轮上千条）', () => {
    expect(
      normalizeEvent({
        type: 'assistant.reasoning_delta',
        data: { deltaContent: 'x', reasoningId: 'r1' },
      } as unknown as SessionEvent),
    ).toBeUndefined()
  })

  it('tool.execution_start → 带参数线索（路径优先，超长截断）', () => {
    expect(
      normalizeEvent({
        type: 'tool.execution_start',
        data: { toolName: 'edit', arguments: { file_path: 'src/a.ts' } },
      } as unknown as SessionEvent),
    ).toEqual({ type: 'tool-call', name: 'edit', detail: 'src/a.ts' })

    const long = normalizeEvent({
      type: 'tool.execution_start',
      data: { toolName: 'bash', arguments: { command: `echo ${'x'.repeat(200)}` } },
    } as unknown as SessionEvent)
    expect(long).toMatchObject({ type: 'tool-call', name: 'bash' })
    expect((long as { detail?: string }).detail?.length).toBe(81)
  })

  it('终端工具（带 shellToolInfo）→ tool-call.shell = true 并带命令', () => {
    expect(
      normalizeEvent({
        type: 'tool.execution_start',
        data: {
          toolName: 'powershell',
          arguments: { command: 'npm run typecheck' },
          shellToolInfo: { hasWriteFileRedirection: false, possiblePaths: [] },
        },
      } as unknown as SessionEvent),
    ).toEqual({ type: 'tool-call', name: 'powershell', detail: 'npm run typecheck', shell: true })
  })
})

describe('readShellResult 终端结果解析', () => {
  it('剥掉 CLI 合成标记，取命令真实退出码（标识名随命令变化）', () => {
    const raw = 'line 1\nline 2\nexit_corrected=0\n<shellId: 2 completed with exit code 0>'
    expect(readShellResult(raw, 0, true)).toEqual({
      output: 'line 1\nline 2',
      exitCode: 0,
      ok: true,
    })
  })

  it('标记里的退出码非 0 → 失败（外层 PowerShell 退出码恒 0，不能用它判定）', () => {
    const raw = "'x' is not recognized.\nexit1=1\n<shellId: 1 completed with exit code 0>"
    expect(readShellResult(raw, 0, true)).toEqual({
      output: "'x' is not recognized.",
      exitCode: 1,
      ok: false,
    })
  })

  it('无标记时退回执行层上报的退出码，再退回 success；都不猜测', () => {
    expect(readShellResult('boom', 3, false)).toEqual({ output: 'boom', exitCode: 3, ok: false })
    expect(readShellResult('ok\n\n', undefined, true)).toEqual({ output: 'ok', ok: true })
  })
})

describe('SES 会话包装', () => {
  it('SES-01 创建会话（availableTools: []）→ 返回 SessionHandle，sessionId 非空', async () => {
    const client = createClient({ baseDirectory: await makeBase() })
    try {
      const handle = await createSession(client, baseSpec, inference)
      handles.push(handle)
      expect(typeof handle.sessionId).toBe('string')
      expect(handle.sessionId.length).toBeGreaterThan(0)
      expect(typeof handle.send).toBe('function')
      expect(typeof handle.abort).toBe('function')
      expect(typeof handle.on).toBe('function')
      expect(typeof handle.disconnect).toBe('function')
    } finally {
      await client.stop()
    }
  })

  it('SES-02 on() 订阅 → 返回函数，可调用', async () => {
    const client = createClient({ baseDirectory: await makeBase() })
    try {
      const handle = await createSession(client, baseSpec, inference)
      handles.push(handle)
      const unsubscribe = handle.on(() => {})
      expect(typeof unsubscribe).toBe('function')
      expect(() => unsubscribe()).not.toThrow()
    } finally {
      await client.stop()
    }
  })

  it('SES-03 name 为空字符串 → invalid-options', async () => {
    const client = createClient({ baseDirectory: await makeBase() })
    try {
      await expectHarnessErrorAsync(
        () => createSession(client, { ...baseSpec, name: '' }, inference),
        'invalid-options',
      )
    } finally {
      await client.stop()
    }
  })

  it('SES-04 name 超过 100 UTF-16 units → invalid-options', async () => {
    const client = createClient({ baseDirectory: await makeBase() })
    try {
      await expectHarnessErrorAsync(
        () => createSession(client, { ...baseSpec, name: 'a'.repeat(101) }, inference),
        'invalid-options',
      )
    } finally {
      await client.stop()
    }
  })

  it('SES-05 name 含双引号 → invalid-options', async () => {
    const client = createClient({ baseDirectory: await makeBase() })
    try {
      await expectHarnessErrorAsync(
        () => createSession(client, { ...baseSpec, name: 'bad"name' }, inference),
        'invalid-options',
      )
    } finally {
      await client.stop()
    }
  })

  it('SES-06 同一 sessionId 二次创建 → 复用同一会话', async () => {
    const client = createClient({ baseDirectory: await makeBase() })
    try {
      const first = await createSession(client, baseSpec, inference)
      handles.push(first)
      const second = await createSession(
        client,
        { ...baseSpec, sessionId: first.sessionId },
        inference,
      )
      handles.push(second)
      expect(second.sessionId).toBe(first.sessionId)
    } finally {
      await client.stop()
    }
  })

  const live = process.env.HARNESS_LIVE === '1'
  it.skipIf(!live)('SES-07 abort() 后会话仍可用 → 可继续发新消息', async () => {
    const client = createClient({ baseDirectory: await makeBase() })
    try {
      const handle = await createSession(client, baseSpec, liveInference())
      handles.push(handle)
      await handle.abort()
      const result = await handle.send('回复一个字：好')
      expect(result.timedOut).toBe(false)
      expect(typeof result.text).toBe('string')
    } finally {
      await client.stop()
    }
  })
})
