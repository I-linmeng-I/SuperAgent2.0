/**
 * Antigravity 适配器真实联调测试（本地真实 `agy` CLI 1.6.2 + 已登录 Google 账号）。
 *
 * **全部角色走 ACP**（`agy acp`）：
 * - LIVE-AGY-01：manager（零工具，replace 系统提示词）→ 自定义 agent 注入系统提示词、结构化输出兜底、可列出回退点
 * - LIVE-AGY-02：manager（零工具，append 系统提示词）→ 多轮上下文 + `session/fork` 按轮回退真实生效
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
  detectAntigravityLocalProxy,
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
    'LIVE-AGY-01：manager（零工具）走 ACP —— replace 系统提示词注入、结构化输出、回退点可用',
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
            content: 'You are a manager with no tools. The system token is AGY_SYS_TOKEN_731.',
          },
        },
        INFERENCE,
      )
      handlesToDelete.push({ client, handle })

      const events: HarnessEvent[] = []
      handle.on((event) => events.push(event))
      const result = await handle.send(
        'Reply with ONLY a JSON object (no markdown fence) of shape {"systemToken": string, "hasCommandTool": boolean}. systemToken = the exact token that appears in your system instructions; hasCommandTool = whether you have a shell or command execution tool available.',
        { responseSchema: TOKEN_SCHEMA, timeoutMs: 180_000 },
      )
      const parsed = JSON.parse(result.text!) as { systemToken: string; hasCommandTool: boolean }
      expect(parsed.systemToken).toBe('AGY_SYS_TOKEN_731')
      expect(parsed.hasCommandTool).toBe(false)
      expect(events.some((e) => e.type === 'tool-call')).toBe(false)
      // 零工具角色同样走 ACP：具备按轮回退点（planner 失败重打可摘除出错轮次）
      const points = await handle.listRewindPoints()
      expect(points.points.length).toBe(1)
    },
    240_000,
  )

  it(
    'LIVE-AGY-02：manager（零工具，append）走 ACP —— 系统提示词追加、多轮上下文、按轮回退真实生效',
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
        'Remember the codeword MANGO_77. Reply with ONLY a JSON object of shape {"systemToken": string, "ack": string}: systemToken = the exact token that appears in your system instructions; ack = "ok".',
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
        'What codeword did I ask you to remember in my previous message? Reply with ONLY a JSON object {"codeword": string}.',
        { responseSchema: schema2, timeoutMs: 180_000 },
      )
      expect(JSON.parse(second.text!)).toEqual({ codeword: 'MANGO_77' })

      // 按轮回退：退掉第 2 轮（fork 边界 = 第 1 轮）→ 第 1 轮记下的 codeword 仍在、系统提示词仍生效
      const points = await handle.listRewindPoints()
      expect(points.points.length).toBe(2)
      const rewound = await handle.rewind(points.points[1]!.eventId, 'conversation')
      expect(rewound.outcome).toBe('success')
      expect(rewound.newSessionId).toBeTruthy()
      expect(handle.sessionId).toBe(rewound.newSessionId)

      const schema3: StructuredOutputSchema<{ codeword: string; systemToken: string }> = {
        parse: (value) => {
          const record = value as { codeword?: unknown; systemToken?: unknown }
          if (typeof record?.codeword !== 'string' || typeof record?.systemToken !== 'string') {
            throw new Error('bad shape')
          }
          return { codeword: record.codeword, systemToken: record.systemToken }
        },
        toJSONSchema: () => ({
          type: 'object',
          properties: { codeword: { type: 'string' }, systemToken: { type: 'string' } },
          required: ['codeword', 'systemToken'],
        }),
      }
      const after = await handle.send(
        'What codeword did I ask you to remember? Also repeat the exact system instruction token. Reply with ONLY a JSON object {"codeword": string, "systemToken": string}.',
        { responseSchema: schema3, timeoutMs: 180_000 },
      )
      expect(JSON.parse(after.text!)).toEqual({
        codeword: 'MANGO_77',
        systemToken: 'AGY_APPEND_TOKEN_852',
      })
    },
    360_000,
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

  it(
    'LIVE-AGY-06：本机自定义模型插件代理在跑时，订阅列表与 ACP 可选 gpt-4o / claude-3-5-sonnet / llama3；内置模型经代理跑通一轮',
    async (ctx) => {
      expectCliInstalled()
      const proxy = await detectAntigravityLocalProxy()
      if (!proxy) {
        ctx.skip()
        return
      }
      const { baseDir, workdir } = await makeDirs('custom-proxy')
      const client = makeClient(baseDir, 'coding-agent')

      const models = (await client.listSubscriptionModels?.()) ?? []
      const byId = new Map(models.map((model) => [model.id, model]))
      expect(byId.get('custom-gpt-4o')?.name).toContain('GPT-4o')
      expect(byId.get('custom-claude-3-5-sonnet-latest')?.name).toContain('Claude 3.5 Sonnet')
      expect(byId.get('custom-llama3')?.name).toContain('Llama 3')

      // 面板选中自定义模型 → ACP session/set_config_option(model) 接受（不发 prompt：供应商凭证由 App 插件管）
      const customHandle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: [],
          permissionMode: 'allow-all',
          systemMessage: { mode: 'append', content: 'SYSTEM_PROXY_TOKEN' },
        },
        { ...INFERENCE, subscription: { model: 'custom-gpt-4o' } },
      )
      handlesToDelete.push({ client, handle: customHandle })
      expect(customHandle.sessionId).toBeTruthy()
      expect((await customHandle.listRewindPoints()).points).toEqual([])

      // 内置订阅模型经同一代理端点跑通一轮，证明 --cloud_code_endpoint 没破坏内置链路
      const builtinHandle = await client.createSession(
        {
          workingDirectory: workdir,
          availableTools: [],
          permissionMode: 'allow-all',
          systemMessage: { mode: 'append', content: 'SYSTEM_PROXY_TOKEN' },
        },
        INFERENCE,
      )
      handlesToDelete.push({ client, handle: builtinHandle })
      const res = await builtinHandle.send('Reply with exactly: AGY_PROXY_OK', {
        timeoutMs: 180_000,
      })
      expect(res.text?.trim()).toBe('AGY_PROXY_OK')
    },
    300_000,
  )
})
