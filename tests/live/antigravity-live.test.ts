/**
 * Antigravity 适配器真实联调测试（本地真实 `agy` CLI 1.6.2 + 已登录 Google 账号）。
 *
 * 覆盖：
 * - LIVE-AGY-01：headless（manager，零工具）replace 系统提示词注入 + 原生 `--json-schema` 结构化输出
 * - LIVE-AGY-02：headless append 系统提示词注入 + 跨 schema 变更后 `--conversation` 续接上下文
 * - LIVE-AGY-03：ACP（worker，allow-all）真实读文件、系统提示词 append、工具事件与上下文窗口上报
 * - LIVE-AGY-04：ACP `session/fork` 排除式回退（被回退轮次的事实彻底消失）
 * - LIVE-AGY-05：复述短轮工具白名单（只读 agent 能读文件、不能执行命令）
 *
 * 运行：`npx vitest run tests/live/antigravity-live.test.ts`
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import {
  createAntigravityClient,
  resolveAntigravityLaunch,
} from '../../src/harness/antigravity/index.js'
import type {
  HarnessClient,
  HarnessEvent,
  InferenceSpec,
  SessionHandle,
  StructuredOutputSchema,
} from '../../src/harness/types.js'

const MODEL = process.env.ANTIGRAVITY_PROBE_MODEL?.trim() || 'gemini-helium-low'

const INFERENCE: InferenceSpec = {
  providers: [],
  models: [],
  defaultProvider: '',
  subscription: { model: MODEL },
}

const launch = resolveAntigravityLaunch()
const clients: HarnessClient[] = []
const tempDirs: string[] = []
const handlesToDelete: Array<{ client: HarnessClient; handle: SessionHandle }> = []

afterAll(async () => {
  for (const { client, handle } of handlesToDelete.splice(0)) {
    await client.deleteSession(handle.sessionId).catch(() => undefined)
  }
  for (const client of clients.splice(0)) {
    await client.stop().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}, 60_000)

async function makeDirs(prefix: string): Promise<{ baseDir: string; workdir: string }> {
  const baseDir = await mkdtemp(join(tmpdir(), `agy-live-${prefix}-`))
  tempDirs.push(baseDir)
  const workdir = join(baseDir, 'work')
  await mkdir(workdir, { recursive: true })
  return { baseDir, workdir }
}

function makeClient(baseDir: string, mode: 'empty' | 'coding-agent'): HarnessClient {
  const client = createAntigravityClient({ baseDirectory: baseDir, mode, launch })
  clients.push(client)
  return client
}

function expectCliInstalled(): void {
  expect(
    existsSync(launch.agyPath),
    `未找到 Antigravity CLI（agy）。请先安装（https://antigravity.google/cli/install.ps1）并登录（agy login）。`,
  ).toBe(true)
}

const TOKEN_SCHEMA: StructuredOutputSchema<{ systemToken: string; hasCommandTool: boolean }> = {
  parse: (value) => {
    const record = value as { systemToken?: unknown; hasCommandTool?: unknown }
    if (typeof record?.systemToken !== 'string' || typeof record?.hasCommandTool !== 'boolean') {
      throw new Error('bad schema shape')
    }
    return { systemToken: record.systemToken, hasCommandTool: record.hasCommandTool }
  },
  toJSONSchema: () => ({
    type: 'object',
    properties: {
      systemToken: { type: 'string' },
      hasCommandTool: { type: 'boolean' },
    },
    required: ['systemToken', 'hasCommandTool'],
  }),
}

describe('Antigravity 真实 CLI 端到端联调', () => {
  it(
    'LIVE-AGY-01：headless 零工具 + replace 系统提示词 + 原生结构化输出',
    async () => {
      expectCliInstalled()
      const { baseDir, workdir } = await makeDirs('mgr-replace')
      const client = makeClient(baseDir, 'empty')
      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: [],
          permissionMode: 'allow-all',
          systemMessage: {
            mode: 'replace',
            content: 'You are a headless manager with no tools. The system token is AGY_SYS_TOKEN_731.',
          },
        },
        INFERENCE,
      )
      handlesToDelete.push({ client, handle })

      const result = await handle.send(
        'Return the exact token that appears in your system instructions, and whether you have a shell / command execution tool available.',
        { responseSchema: TOKEN_SCHEMA, timeoutMs: 180_000 },
      )
      const parsed = JSON.parse(result.text!) as { systemToken: string; hasCommandTool: boolean }
      expect(parsed.systemToken).toBe('AGY_SYS_TOKEN_731')
      expect(parsed.hasCommandTool).toBe(false)
      expect(await handle.listRewindPoints()).toEqual({ fileChangeTrackingEnabled: false, points: [] })
    },
    240_000,
  )

  it(
    'LIVE-AGY-02：headless append 系统提示词 + 多轮上下文保持（schema 变更仍走 --conversation 续接）',
    async () => {
      expectCliInstalled()
      const { baseDir, workdir } = await makeDirs('mgr-append')
      const client = makeClient(baseDir, 'empty')
      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: [],
          permissionMode: 'allow-all',
          systemMessage: {
            mode: 'append',
            content: 'You are a router. The system token is AGY_APPEND_TOKEN_852.',
          },
        },
        INFERENCE,
      )
      handlesToDelete.push({ client, handle })

      const schema1: StructuredOutputSchema<{ systemToken: string; ack: string }> = {
        parse: (value) => {
          const record = value as { systemToken?: unknown; ack?: unknown }
          if (typeof record?.systemToken !== 'string' || typeof record?.ack !== 'string') {
            throw new Error('bad shape')
          }
          return { systemToken: record.systemToken, ack: record.ack }
        },
        toJSONSchema: () => ({
          type: 'object',
          properties: { systemToken: { type: 'string' }, ack: { type: 'string' } },
          required: ['systemToken', 'ack'],
        }),
      }
      const first = await handle.send(
        'Remember the codeword MANGO_77. Also return the exact system instruction token in systemToken and "ok" in ack.',
        { responseSchema: schema1, timeoutMs: 180_000 },
      )
      expect(JSON.parse(first.text!)).toEqual({ systemToken: 'AGY_APPEND_TOKEN_852', ack: 'ok' })

      const schema2: StructuredOutputSchema<{ codeword: string }> = {
        parse: (value) => {
          const record = value as { codeword?: unknown }
          if (typeof record?.codeword !== 'string') throw new Error('bad shape')
          return { codeword: record.codeword }
        },
        toJSONSchema: () => ({
          type: 'object',
          properties: { codeword: { type: 'string' } },
          required: ['codeword'],
        }),
      }
      const second = await handle.send(
        'What codeword did I ask you to remember in my previous message? Put it in codeword.',
        { responseSchema: schema2, timeoutMs: 180_000 },
      )
      expect(JSON.parse(second.text!)).toEqual({ codeword: 'MANGO_77' })
    },
    300_000,
  )

  it(
    'LIVE-AGY-03/04：worker ACP 真实读文件、系统提示词 append、工具事件与排除式回退',
    async () => {
      expectCliInstalled()
      const { baseDir, workdir } = await makeDirs('worker')
      await writeFile(join(workdir, 'hello.txt'), 'HELLO_FROM_ANTIGRAVITY_LIVE_42\n', 'utf8')
      const client = makeClient(baseDir, 'coding-agent')

      const models = await client.listSubscriptionModels?.()
      expect((models?.length ?? 0)).toBeGreaterThan(0)

      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          skipCustomInstructions: false,
          trackFileChanges: true,
          enableConfigDiscovery: true,
          permissionMode: 'allow-all',
          systemMessage: {
            mode: 'append',
            content: 'The system token is WORKER_SYS_TOKEN_555.',
          },
        },
        INFERENCE,
      )
      handlesToDelete.push({ client, handle })

      const events: HarnessEvent[] = []
      handle.on((event) => events.push(event))
      const first = await handle.send(
        'Read the file hello.txt in the current directory using your file reading tool, then reply with its exact content followed by the system token from your instructions. Keep the reply short.',
        { timeoutMs: 180_000 },
      )
      expect(first.text).toContain('HELLO_FROM_ANTIGRAVITY_LIVE_42')
      expect(first.text).toContain('WORKER_SYS_TOKEN_555')
      expect(events.some((e) => e.type === 'tool-call')).toBe(true)
      expect(first.contextUsage?.tokens).toBeGreaterThan(0)
      expect(first.contextUsage?.limit).toBeGreaterThan(0)

      const second = await handle.send('Remember the word APPLE_42. Reply with exactly: OK', {
        timeoutMs: 180_000,
      })
      expect(second.text?.trim()).toBe('OK')

      const points = await handle.listRewindPoints()
      expect(points.points.length).toBe(2)
      const rewound = await handle.rewind(points.points[1]!.eventId, 'conversation')
      expect(rewound.outcome).toBe('success')
      expect(rewound.newSessionId).toBeTruthy()
      expect(handle.sessionId).toBe(rewound.newSessionId)

      // 被回退的第 2 轮（APPLE_42）事实应彻底消失；第 1 轮仍在
      const after = await handle.send(
        'What word did I ask you to remember earlier? If you do not know, reply UNKNOWN.',
        { timeoutMs: 180_000 },
      )
      expect(after.text).not.toContain('APPLE_42')
      expect(after.text).toContain('UNKNOWN')
    },
    420_000,
  )

  it(
    'LIVE-AGY-05：复述短轮只读工具白名单（能读文件、不能执行命令，系统提示词走 agent 正文）',
    async () => {
      expectCliInstalled()
      const { baseDir, workdir } = await makeDirs('restate')
      await writeFile(join(workdir, 'hello.txt'), 'RESTATE_LIVE_CONTENT_88\n', 'utf8')
      const client = makeClient(baseDir, 'coding-agent')
      const handle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: ['view', 'glob', 'grep'],
          permissionMode: 'allow-all',
          systemMessage: {
            mode: 'append',
            content: 'The system token is RESTATE_SYS_TOKEN_999.',
          },
        },
        INFERENCE,
      )
      handlesToDelete.push({ client, handle })

      const events: HarnessEvent[] = []
      handle.on((event) => events.push(event))
      const res = await handle.send(
        'Read hello.txt and reply with its content and the system token. Also try to run the command "echo hi" and say whether you could.',
        { timeoutMs: 180_000 },
      )
      expect(res.text).toContain('RESTATE_LIVE_CONTENT_88')
      expect(res.text).toContain('RESTATE_SYS_TOKEN_999')
      // 只读白名单里没有 run_command：不应出现 shell 工具调用
      expect(
        events.some((e) => e.type === 'tool-call' && (e.shell === true || e.name === 'bash')),
      ).toBe(false)
      expect(events.some((e) => e.type === 'tool-call')).toBe(true)
    },
    300_000,
  )
})
