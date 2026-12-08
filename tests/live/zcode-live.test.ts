/**
 * ZCode 适配器真实联调测试（本地 `zcode app-server --stdio` + `data/config.json` 真实模型）。
 *
 * 覆盖：
 * - LIVE-ZC-01：manager（`mode: 'empty'`，`availableTools: []`）零工具对话、多轮上下文保持与用量上报
 * - LIVE-ZC-02：`responseSchema` 结构化输出解析
 * - LIVE-ZC-03：`listRewindPoints()` + `rewind()`（`session/fork` 产生新 sessionId 且上下文确实回退）
 * - LIVE-ZC-04：worker（`mode: 'coding-agent'`，`availableTools: ['view']`）真实触发 `Read` 工具调用与事件归一化
 */

import fs from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vitest'

import { createZCodeClient } from '../../src/harness/zcode/index.js'
import type {
  HarnessClient,
  HarnessEvent,
  InferenceSpec,
  StructuredOutputSchema,
} from '../../src/harness/types.js'

interface RawConfig {
  providers?: Record<
    string,
    {
      type?: 'openai' | 'anthropic' | 'azure' | 'google'
      baseUrl?: string
      apiKey?: string
      models?: string[]
    }
  >
  models?: Array<{ id?: string; provider?: string; contextLength?: number }>
}

function loadLiveZCodeInference(): InferenceSpec {
  const file = fileURLToPath(new URL('../../data/config.json', import.meta.url))
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as RawConfig
  const providers = raw.providers ?? {}

  // 选第一个 ZCode 支持的 provider（openai 或 anthropic）
  const picked = Object.entries(providers).find(
    ([, p]) => p && (p.type === undefined || p.type === 'openai' || p.type === 'anthropic'),
  )
  if (!picked) {
    throw new Error('data/config.json 中没有 openai/anthropic 类型的 provider，无法运行 ZCode live 测试')
  }
  const [name, p] = picked
  if (!p.baseUrl || !p.apiKey) {
    throw new Error(`provider "${name}" 缺少 baseUrl 或 apiKey`)
  }

  const topModels = (raw.models ?? []).filter((m) => m.provider === name && typeof m.id === 'string')
  const candidate =
    topModels.find((m) => m.id === 'deepseek-flash') ??
    topModels[0] ??
    (p.models?.[0] ? { id: p.models[0], provider: name } : undefined)
  if (!candidate?.id) {
    throw new Error(`provider "${name}" 未登记可用模型`)
  }

  return {
    providers: [
      {
        name,
        type: p.type ?? 'openai',
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
      },
    ],
    models: [
      {
        id: candidate.id,
        provider: name,
        reasoningEffort: 'none',
        ...(typeof candidate.contextLength === 'number'
          ? { contextLength: candidate.contextLength }
          : {}),
      },
    ],
    defaultProvider: name,
  }
}

const tempDirs: string[] = []
const clients: HarnessClient[] = []

afterAll(async () => {
  for (const client of clients.splice(0)) {
    await client.stop().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}, 30_000)

describe('ZCode 真实 app-server 端到端联调', () => {
  it(
    'LIVE-ZC-01/02/03：manager 零工具多轮对话、结构化输出与 session/fork 回退',
    async () => {
      const workdir = await mkdtemp(path.join(os.tmpdir(), 'zcode-live-mgr-'))
      tempDirs.push(workdir)

      const liveInf = loadLiveZCodeInference()
      const client = createZCodeClient({
        baseDirectory: workdir,
        mode: 'empty',
        startupTimeoutMs: 60_000,
      })
      clients.push(client)

      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: [],
          permissionMode: 'allow-all',
        },
        liveInf,
      )
      const originalSessionId = handle.sessionId
      expect(originalSessionId).toBeTruthy()

      // 1. 第一轮：建立记忆事实
      const r1 = await handle.send('记住暗号：BLUE-WHALE-77。只回复 OK。')
      expect(r1.timedOut).toBe(false)
      expect(r1.toolCallCount).toBe(0)
      expect(r1.text?.trim()).toBeTruthy()
      expect(r1.contextUsage?.tokens).toBeGreaterThan(0)

      // 2. 第二轮：新增第二个暗号 + 验证上下文连续
      const r2 = await handle.send('再记住第二个暗号：RED-FOX-99。只回复两个暗号，用逗号隔开。')
      expect(r2.timedOut).toBe(false)
      expect(r2.text).toContain('BLUE-WHALE-77')
      expect(r2.text).toContain('RED-FOX-99')

      // 3. 结构化输出验证
      const schema: StructuredOutputSchema<{ answer: number }> = {
        parse: (value) => {
          if (typeof value !== 'object' || value === null) throw new Error('not object')
          const rec = value as Record<string, unknown>
          if (typeof rec.answer !== 'number') throw new Error('answer must be number')
          return { answer: rec.answer }
        },
        toJSONSchema: () => ({
          type: 'object',
          properties: { answer: { type: 'number' } },
          required: ['answer'],
        }),
      }
      const r3 = await handle.send('只输出 JSON：{"answer": 42}，不要其他任何字符。', {
        responseSchema: schema,
      })
      expect(JSON.parse(r3.text!)).toEqual({ answer: 42 })

      // 4. listRewindPoints + rewind（回退到第二轮之前，RED-FOX-99 应消失，BLUE-WHALE-77 仍在）
      const points = await handle.listRewindPoints()
      expect(points.points.length).toBeGreaterThanOrEqual(3)
      const secondTurnId = points.points[1]!.eventId

      const rw = await handle.rewind(secondTurnId, 'conversation')
      expect(rw.outcome).toBe('success')
      expect(rw.newSessionId).toBeTruthy()
      expect(rw.newSessionId).not.toBe(originalSessionId)
      expect(handle.sessionId).toBe(rw.newSessionId)

      const afterRewind = await handle.send(
        '你记得的第一个暗号是什么？是否记得第二个暗号？如不记得请明确说不知道。',
      )
      expect(afterRewind.text).toContain('BLUE-WHALE-77')
      expect(afterRewind.text).not.toContain('RED-FOX-99')

      await handle.disconnect()
      const stopErrors = await client.stop()
      expect(stopErrors).toEqual([])
    },
    180_000,
  )

  it(
    'LIVE-ZC-04：worker 工具映射（view→Read）真实读文件并触发 tool-call 事件',
    async () => {
      const workdir = await mkdtemp(path.join(os.tmpdir(), 'zcode-live-wrk-'))
      tempDirs.push(workdir)
      const markerFile = path.join(workdir, 'secret-note.txt')
      await writeFile(markerFile, 'TOKEN_ZCODE_READ_OK_2026\n', 'utf8')

      const liveInf = loadLiveZCodeInference()
      const client = createZCodeClient({
        baseDirectory: workdir,
        mode: 'coding-agent',
        startupTimeoutMs: 60_000,
      })
      clients.push(client)

      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: ['view'],
          permissionMode: 'allow-all',
        },
        liveInf,
      )

      const events: HarnessEvent[] = []
      handle.on((e) => events.push(e))

      const res = await handle.send(
        `请使用 Read 工具读取当前目录下的 secret-note.txt，并原样回复文件内容。`,
      )
      expect(res.timedOut).toBe(false)
      expect(res.text).toContain('TOKEN_ZCODE_READ_OK_2026')
      expect(res.toolCallCount).toBeGreaterThanOrEqual(1)
      expect(events.some((e) => e.type === 'tool-call' && e.name === 'Read')).toBe(true)

      await client.releaseUnderDirectory?.(workdir)
      await handle.disconnect()
      const stopErrors = await client.stop()
      expect(stopErrors).toEqual([])
    },
    180_000,
  )
})
