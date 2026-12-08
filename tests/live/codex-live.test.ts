/**
 * Codex 适配器真实联调测试（本地真实 Codex CLI + 隔离非 temp CODEX_HOME + 真实 ChatGPT 登录态）。
 *
 * 覆盖（对齐 `docs/harness-adapter-pitfalls.md` §7）：
 * - LIVE-CX-01：manager（`mode: 'empty'`）多轮上下文保持与真实用量上报
 * - LIVE-CX-02：`responseSchema` 结构化输出解析
 * - LIVE-CX-03：`listRewindPoints()` + `rewind()`（本地 rollout 排除式截断，被回退轮次事实彻底消失）
 * - LIVE-CX-04：worker（`mode: 'coding-agent'`，`permissionMode: 'allow-all'`）真实读文件、事件归一化与清理
 */

import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vitest'

import { createCodexClient } from '../../src/harness/codex/index.js'
import type {
  HarnessClient,
  HarnessEvent,
  InferenceSpec,
  StructuredOutputSchema,
} from '../../src/harness/types.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const MODEL = process.env.CODEX_PROBE_MODEL?.trim() || 'gpt-6-luna'
const FALLBACK_PROXY = 'http://127.0.0.1:10808'

function buildLiveEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (!env.HTTPS_PROXY && !env.https_proxy && !env.HTTP_PROXY && !env.http_proxy) {
    env.HTTPS_PROXY = FALLBACK_PROXY
    env.HTTP_PROXY = FALLBACK_PROXY
    env.ALL_PROXY = FALLBACK_PROXY
  }
  return env
}

/** 走 ChatGPT 账号登录态（不传 apiKey/baseUrl，由隔离 home 复制 ~/.codex/auth.json）。 */
const LIVE_INFERENCE: InferenceSpec = {
  defaultProvider: 'codex-account',
  providers: [
    {
      name: 'codex-account',
      type: 'openai',
      baseUrl: 'https://chatgpt.com',
    },
  ],
  models: [
    {
      id: MODEL,
      provider: 'codex-account',
      contextLength: 272_000,
    },
  ],
}

const tempDirs: string[] = []
const clients: HarnessClient[] = []

async function makeStableDir(prefix: string): Promise<string> {
  // 放在非 %TEMP% 且非隐藏（不以 . 开头）目录，避免 helper binary 限制与搜索工具忽略隐藏目录
  const dir = path.join(REPO_ROOT, `tmp-${prefix}-${randomBytes(4).toString('hex')}`)
  await mkdir(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterAll(async () => {
  for (const client of clients.splice(0)) {
    await client.stop().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}, 30_000)

describe('Codex 真实 CLI 端到端联调', () => {
  it(
    'LIVE-CX-01/02/03：manager 多轮上下文、结构化输出与 rollout 排除式回退',
    async () => {
      const baseDir = await makeStableDir('codex-live-mgr')
      const workdir = path.join(baseDir, 'work')
      await mkdir(workdir, { recursive: true })

      const client = createCodexClient({
        baseDirectory: baseDir,
        mode: 'empty',
        baseEnv: buildLiveEnv(),
      })
      clients.push(client)

      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: [],
          permissionMode: 'allow-all',
        },
        LIVE_INFERENCE,
      )

      // 1. 第一轮：建立记忆事实 + 验证真实用量上报
      const r1 = await handle.send('记住暗号：BLUE-WHALE-77。只回复 OK。')
      expect(r1.timedOut).toBe(false)
      expect(r1.text?.trim()).toBeTruthy()
      expect(r1.contextUsage?.tokens).toBeGreaterThan(0)
      expect(r1.contextUsage?.limit).toBe(272_000)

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
          additionalProperties: false,
        }),
      }
      const r3 = await handle.send('只输出 JSON：{"answer": 42}，不要其他任何字符。', {
        responseSchema: schema,
      })
      expect(JSON.parse(r3.text!)).toEqual({ answer: 42 })

      // 4. listRewindPoints + rewind（排除式回退到第二轮之前：RED-FOX-99 应消失，BLUE-WHALE-77 仍在）
      const points = await handle.listRewindPoints()
      expect(points.points.length).toBeGreaterThanOrEqual(3)
      const secondTurnId = points.points[1]!.eventId

      const rw = await handle.rewind(secondTurnId, 'conversation')
      expect(rw.outcome).toBe('success')
      expect(rw.eventsRemoved).toBeGreaterThan(0)

      const afterRewind = await handle.send(
        '你记得的第一个暗号是什么？是否记得第二个暗号？如不记得请明确说不知道。',
      )
      expect(afterRewind.text).toContain('BLUE-WHALE-77')
      expect(afterRewind.text).not.toContain('RED-FOX-99')

      await handle.disconnect()
      const stopErrors = await client.stop()
      expect(stopErrors).toEqual([])
    },
    300_000,
  )

  it(
    'LIVE-CX-04：worker 真实读文件、事件归一化与资源清理',
    async () => {
      const baseDir = await makeStableDir('codex-live-wrk')
      const workdir = path.join(baseDir, 'work')
      await mkdir(workdir, { recursive: true })
      const markerFile = path.join(workdir, 'version-note.txt')
      await writeFile(markerFile, 'BUILD_TAG_CODEX_2026\n', 'utf8')

      const client = createCodexClient({
        baseDirectory: baseDir,
        mode: 'coding-agent',
        baseEnv: buildLiveEnv(),
      })
      clients.push(client)

      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          permissionMode: 'allow-all',
        },
        LIVE_INFERENCE,
      )

      const events: HarnessEvent[] = []
      handle.on((e) => events.push(e))

      const res = await handle.send(
        '请使用命令或工具读取当前工作目录下的 version-note.txt 文件内容，并原样回复里面的那一行文本。',
      )
      expect(res.timedOut).toBe(false)
      expect(res.text).toContain('BUILD_TAG_CODEX_2026')
      expect(res.toolCallCount).toBeGreaterThanOrEqual(1)
      expect(events.some((e) => e.type === 'tool-call')).toBe(true)

      await client.releaseUnderDirectory?.(workdir)
      await handle.disconnect()
      const stopErrors = await client.stop()
      expect(stopErrors).toEqual([])
    },
    240_000,
  )
})
