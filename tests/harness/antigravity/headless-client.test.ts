/**
 * Antigravity headless 线（零工具 + 结构化输出）离线全流程测试（fake CLI）。
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createAntigravityClient } from '../../../src/harness/antigravity/index.js'
import { readRawStructuredText } from '../../../src/harness/json-repair.js'
import type { HarnessClient, InferenceSpec, SessionSpec, StructuredOutputSchema } from '../../../src/harness/types.js'
import { expectHarnessErrorAsync } from '../helpers.js'

const tempDirs: string[] = []
const clients: HarnessClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.stop().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const FAKE_HEADLESS_CLI = `
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const dir = __dirname;
fs.appendFileSync(path.join(dir, 'invocations.log'), JSON.stringify(args) + '\\n');
if (args[0] === 'models') {
  process.stdout.write('gemini-helium-high\\tGemini Helium (High)\\ngemini-4-hydrogen-low\\tGemini Hydrogen (Low)\\n');
  process.exit(0);
}
if (args[0] === 'conversations') {
  process.exit(0);
}
function flag(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; }
const convArg = flag('--conversation');
const schemaPath = flag('--json-schema');
const convId = convArg || ('conv-fake-' + process.pid);
function stateFile(id) { return path.join(dir, 'conv-' + id + '.json'); }
function loadHistory(id) {
  try { return JSON.parse(fs.readFileSync(stateFile(id), 'utf8')).count; } catch { return convArg ? 1 : 0; }
}
let history = loadHistory(convId);
function saveHistory() { fs.writeFileSync(stateFile(convId), JSON.stringify({ count: history })); }
function out(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
out({ event: 'init', conversation_id: convId, init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review' } });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const content = msg && msg.message && msg.message.content ? String(msg.message.content) : '';
  if (content.includes('SLOW')) return;
  if (content.includes('FAIL_AUTH')) {
    out({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'authentication required', response: '' } });
    return;
  }
  const prev = history;
  history += 1;
  saveHistory();
  let structured;
  if (schemaPath && !content.includes('BAD_SCHEMA')) {
    structured = { ok: true, count: prev };
  }
  const response = structured !== undefined
    ? JSON.stringify(structured)
    : (content.includes('BAD_SCHEMA') ? 'not json' : ('ECHO:' + content + '|HIST=' + prev));
  out({ event: 'step_update', step_update: { conversation_id: convId, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'PARTIAL' } });
  out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response, ...(structured !== undefined ? { structured_output: structured } : {}), usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
});
`

const SUBSCRIPTION_INFERENCE: InferenceSpec = {
  providers: [],
  models: [],
  defaultProvider: '',
  subscription: { model: 'gemini-helium-high', reasoningEffort: 'low' },
}

const SCHEMA: StructuredOutputSchema<{ ok: boolean; count: number }> = {
  parse: (value) => {
    if (
      typeof value !== 'object' ||
      value === null ||
      (value as { ok?: unknown }).ok !== true ||
      typeof (value as { count?: unknown }).count !== 'number'
    ) {
      throw new Error('bad shape')
    }
    return value as { ok: boolean; count: number }
  },
  toJSONSchema: () => ({
    type: 'object',
    properties: { ok: { type: 'boolean' }, count: { type: 'integer' } },
    required: ['ok', 'count'],
  }),
}

async function setup(): Promise<{
  baseDir: string
  workdir: string
  fakeDir: string
  launch: { agyPath: string; preArgs: string[]; source: 'env' }
  makeClient: () => HarnessClient
}> {
  const baseDir = await mkdtemp(join(tmpdir(), 'agy-headless-'))
  tempDirs.push(baseDir)
  const workdir = join(baseDir, 'work')
  const fakeDir = join(baseDir, 'fake')
  await mkdir(workdir, { recursive: true })
  await mkdir(fakeDir, { recursive: true })
  const scriptPath = join(fakeDir, 'fake-agy-headless.cjs')
  await writeFile(scriptPath, FAKE_HEADLESS_CLI, 'utf8')
  const launch = { agyPath: process.execPath, preArgs: [scriptPath], source: 'env' as const }
  return {
    baseDir,
    workdir,
    fakeDir,
    launch,
    makeClient: () => {
      const client = createAntigravityClient({ baseDirectory: baseDir, mode: 'empty', launch })
      clients.push(client)
      return client
    },
  }
}

async function readInvocations(fakeDir: string): Promise<string[][]> {
  const raw = await readFile(join(fakeDir, 'invocations.log'), 'utf8')
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])
}

describe('Antigravity headless 线（fake CLI 离线验证）', () => {
  it('写入自定义 agent（系统指令通道）并完成结构化输出、模型/思考档参数与映射落盘', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const client = makeClient()
    const spec: SessionSpec = {
      sessionId: 'sess-headless-1',
      workingDirectory: workdir,
      availableTools: [],
      permissionMode: 'allow-all',
      systemMessage: { mode: 'replace', content: 'PLANNER_SYSTEM_PROMPT_XYZ' },
    }

    const handle = await client.createSession(spec, SUBSCRIPTION_INFERENCE)
    expect(handle.sessionId).toBe('sess-headless-1')

    // 系统提示词写进 cwd 下的自定义 agent（agent.md 正文 = 系统指令）
    const agentFile = join(workdir, '.agents', 'agents')
    const { readdir } = await import('node:fs/promises')
    const agentNames = await readdir(agentFile)
    expect(agentNames.length).toBe(1)
    const markdown = await readFile(join(agentFile, agentNames[0]!, 'agent.md'), 'utf8')
    expect(markdown).toContain('PLANNER_SYSTEM_PROMPT_XYZ')
    expect(markdown).toContain('tools: ["finish"]')
    expect(markdown).toContain('excludeDefaultComponents: true')

    const events: unknown[] = []
    handle.on((event) => events.push(event))

    const r1 = await handle.send('parse alpha', { responseSchema: SCHEMA })
    expect(JSON.parse(r1.text!)).toEqual({ ok: true, count: 0 })
    expect(r1.timedOut).toBe(false)
    expect(events.some((e) => (e as { type: string }).type === 'message')).toBe(true)

    const invocations = await readInvocations(fakeDir)
    const spawnArgs = invocations.find((args) => args.includes('--agent'))!
    expect(spawnArgs).toContain('--input-format')
    expect(spawnArgs).toContain('--output-format')
    expect(spawnArgs).toContain('--json-schema')
    expect(spawnArgs).toContain('gemini-helium')
    expect(spawnArgs[spawnArgs.indexOf('--effort') + 1]).toBe('low')
    expect(spawnArgs[spawnArgs.indexOf('--agent') + 1]).toBe(agentNames[0])

    // 会话映射落盘（SuperAgent sessionId → CLI conversation_id）
    const mapping = JSON.parse(
      await readFile(join(baseDir, 'antigravity-home', 'headless', 'sess-headless-1.json'), 'utf8'),
    ) as { conversationId: string }
    expect(mapping.conversationId).toMatch(/^conv-fake-/)

    // 结构化输出解析失败：附带 rawText 交上层恢复
    const err = await expectHarnessErrorAsync(
      () => handle.send('BAD_SCHEMA', { responseSchema: SCHEMA }),
      'invalid-options',
    )
    expect(readRawStructuredText(err)).toBe('not json')

    // 认证失败
    await expectHarnessErrorAsync(() => handle.send('FAIL_AUTH'), 'auth')

    // headless 没有回退点 / fork
    expect(await handle.listRewindPoints()).toEqual({ fileChangeTrackingEnabled: false, points: [] })
    const rewound = await handle.rewind('step-1')
    expect(rewound.outcome).toBe('truncation-failed')
    expect(await handle.previewRewind('step-1')).toEqual({
      available: false,
      reason: 'file-change-tracking-disabled',
      fileCount: 0,
      files: [],
    })

    await client.stop()
  })

  it('新进程 resumeSession：读映射带 --conversation 续接同一 CLI 会话', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const spec: SessionSpec = {
      sessionId: 'sess-resume-1',
      workingDirectory: workdir,
      availableTools: [],
      permissionMode: 'allow-all',
      systemMessage: { mode: 'append', content: 'ROUTER_SYSTEM_PROMPT' },
    }
    const c1 = makeClient()
    const h1 = await c1.createSession(spec, SUBSCRIPTION_INFERENCE)
    const first = await h1.send('hello one')
    expect(first.text).toBe('ECHO:hello one|HIST=0')
    await c1.stop()

    const c2 = makeClient()
    const h2 = await c2.resumeSession('sess-resume-1', spec, SUBSCRIPTION_INFERENCE)
    expect(h2.sessionId).toBe('sess-resume-1')
    const second = await h2.send('hello two')
    expect(second.text).toBe('ECHO:hello two|HIST=1')

    const invocations = await readInvocations(fakeDir)
    const resumedArgs = invocations[invocations.length - 1]!
    expect(resumedArgs).toContain('--conversation')
    expect(resumedArgs[resumedArgs.indexOf('--conversation') + 1]).toMatch(/^conv-fake-/)

    // 缺映射的 resume 报错（RuntimeRouter 会据此重建会话）
    await expectHarnessErrorAsync(
      () => c2.resumeSession('sess-missing', spec, SUBSCRIPTION_INFERENCE),
      'invalid-options',
    )
    await c2.stop()
  })

  it('abort / timeout / watchdog 三条中止路径', async () => {
    const { workdir, makeClient } = await setup()
    const client = makeClient()
    const spec: SessionSpec = {
      sessionId: 'sess-abort-1',
      workingDirectory: workdir,
      availableTools: [],
      permissionMode: 'allow-all',
    }
    const handle = await client.createSession(spec, SUBSCRIPTION_INFERENCE)

    const pending = handle.send('SLOW')
    const expectation = expectHarnessErrorAsync(() => pending, 'aborted')
    await new Promise((resolve) => setTimeout(resolve, 150))
    await handle.abort()
    await expectation

    const timedOut = await handle.send('SLOW', { timeoutMs: 200 })
    expect(timedOut.timedOut).toBe(true)

    const nudged = await handle.send('SLOW', { watchdog: { maxElapsedMs: 200 } })
    expect(nudged.nudged).toBe(true)
    expect(nudged.nudgeReason).toBe('elapsed')

    await client.stop()
  })

  it('listSubscriptionModels 解析 agy models；deleteSession 清理映射；ENOENT 给出安装提示', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const client = makeClient()
    expect(await client.listSubscriptionModels?.()).toEqual([
      { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    ])
    expect(await client.listMcpServers()).toEqual([])

    const handle = await client.createSession(
      { sessionId: 'sess-del-1', workingDirectory: workdir, availableTools: [] },
      SUBSCRIPTION_INFERENCE,
    )
    await handle.send('hello')
    const mappingPath = join(baseDir, 'antigravity-home', 'headless', 'sess-del-1.json')
    expect(existsSync(mappingPath)).toBe(true)
    await client.deleteSession('sess-del-1')
    expect(existsSync(mappingPath)).toBe(false)
    const invocations = await readInvocations(fakeDir)
    expect(invocations.some((args) => args[0] === 'conversations' && args[1] === 'clean')).toBe(true)
    await client.stop()

    const bad = createAntigravityClient({
      baseDirectory: baseDir,
      mode: 'empty',
      launch: { agyPath: 'definitely-nonexistent-agy-binary-xyz', source: 'env' },
    })
    clients.push(bad)
    const badHandle = await bad.createSession(
      { sessionId: 'sess-enoent', workingDirectory: workdir, availableTools: [] },
      { providers: [], models: [], defaultProvider: '', subscription: { model: 'gemini-helium-high' } },
    )
    const err = await expectHarnessErrorAsync(() => badHandle.send('hi'), 'construction')
    expect(err.message).toContain('ENOENT')
    expect(err.message).toContain('ANTIGRAVITY_CLI_PATH')
    await bad.stop()
  })
})
