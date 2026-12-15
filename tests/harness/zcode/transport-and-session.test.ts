/**
 * ZCode transport / client / session 离线全流程测试（fake stdio app-server）。
 */

import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createZCodeClient } from '../../../src/harness/zcode/client.js'
import {
  deriveZCodeResourcesDirFromProcessPath,
  resolveZCodeLaunch,
} from '../../../src/harness/zcode/transport.js'
import { readRawStructuredText } from '../../../src/harness/json-repair.js'
import type { HarnessEvent, StructuredOutputSchema } from '../../../src/harness/types.js'
import { expectHarnessErrorAsync, inference } from '../helpers.js'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

/** 生成一个轻量 fake ZCode app-server 脚本，完整模拟 NDJSON RPC、反向请求与事件。 */
async function createFakeZCodeServer(): Promise<{ scriptPath: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'fake-zcode-'))
  tempDirs.push(dir)
  const scriptPath = join(dir, 'fake-zcode.cjs')

  const code = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let revSeq = 0;
let forkSeq = 0;
const revPending = new Map();
const sessions = new Map();
const log = { reverseReplies: {}, releasedDirs: [], closedSessions: [] };

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
function askClient(method, params) {
  const id = 'srv-' + (++revSeq);
  send({ id, method, params });
  return new Promise((resolve) => revPending.set(id, resolve));
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = revPending.get(String(msg.id));
    if (fn) { revPending.delete(String(msg.id)); fn(msg.result); }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'runtime/capabilities') {
    send({ id, result: { ok: true } });
    return;
  }
  if (method === 'mcp/list') {
    if (!params || !params.workspace || typeof params.workspace !== 'object') {
      send({ id, error: { code: -32602, message: 'Invalid params — workspace: expected object, received undefined' } });
      return;
    }
    const auth = await askClient('interaction/requestOfficialMcpAuthHeaders', {
      requestId: 'auth-1', workspace: params.workspace, pluginId: 'official', mcpKey: 'sites', targetOrigin: 'https://zcode.z.ai',
    });
    log.reverseReplies.officialMcpAuth = auth;
    send({ id, result: { servers: [{ name: 'github', scope: 'user', type: 'http', enabled: true }] } });
    return;
  }
  if (method === 'session/create') {
    const sid = params.sessionId || 'sess-fake-1';
    const prefs = await askClient('session/requestRuntimePreferences', { sessionId: sid, scope: 'runtime-materialization' });
    log.reverseReplies.prefs = prefs;
    sessions.set(sid, { messages: [], params });
    send({ id, result: { session: { sessionId: sid, mode: params.mode }, ...(sid === 'sess-nowin' ? {} : { projection: { contextWindow: 128000 } }) } });
    return;
  }
  if (method === 'session/subscribe') {
    send({ id, result: { subscribed: true } });
    return;
  }
  if (method === 'session/send') {
    const sid = params.sessionId;
    const text = params.content;
    const s = sessions.get(sid);
    const msgId = 'msg-' + (s.messages.length + 1);
    s.messages.push({
      info: { messageId: msgId, role: 'user', semantics: { origin: 'real_user' }, time: { created: Date.now() } },
      parts: [{ text }],
    });
    send({ id, result: { accepted: true } });

    const lang = await askClient('session/readReplyLanguage', { sessionId: sid });
    const perm = await askClient('interaction/requestPermission', { requestId: 'p1', sessionId: sid, toolCallId: 'tc1', toolName: 'Read', reason: 'read', riskLevel: 'low', input: {}, options: [] });
    const ui = await askClient('interaction/requestUserInput', { requestId: 'u1', sessionId: sid });
    const hdrs = await askClient('interaction/requestProviderRuntimeHeaders', { requestId: 'h1', sessionId: sid, workspace: {}, modelSelection: {}, providerId: 'p', reason: 'r' });
    log.reverseReplies.lang = lang;
    log.reverseReplies.perm = perm;
    log.reverseReplies.ui = ui;
    log.reverseReplies.hdrs = hdrs;

    if (text === 'TRIGGER_WATCHDOG') {
      // 连续发出相同工具调用，等客户端发 session/stop
      for (let i = 0; i < 3; i++) {
        send({ method: 'session/event', params: { sessionId: sid, type: 'tool.updated', payload: { kind: 'scheduled', toolCallId: 'tc-' + i, toolName: 'Read', input: { file_path: 'a.ts' } } } });
      }
      return;
    }

    if (text === 'TRIGGER_FAIL') {
      send({ method: 'session/event', params: { sessionId: sid, type: 'turn.failed', payload: { error: { type: 'authentication', message: 'invalid api key' } } } });
      return;
    }

    if (text === 'TRIGGER_ABORT') {
      // 模拟长跑中的一轮：只发一个工具事件，不主动回 turn.completed；等客户端 abort()
      send({ method: 'session/event', params: { sessionId: sid, type: 'tool.updated', payload: { kind: 'started', toolCallId: 'tc-abort', toolName: 'Read', input: { file_path: 'a.ts' } } } });
      return;
    }

    if (text === 'TRIGGER_BAD_JSON') {
      send({ method: 'session/event', params: { sessionId: sid, type: 'turn.completed', payload: { response: 'not json at all', resultType: 'success', tokenCount: 100 } } });
      return;
    }

    if (text === 'TRIGGER_FENCED_JSON') {
      send({ method: 'session/event', params: { sessionId: sid, type: 'turn.completed', payload: { response: '\`\`\`json\\n{"ok":true}\\n\`\`\`', resultType: 'success', tokenCount: 120 } } });
      return;
    }

    send({ method: 'session/event', params: { sessionId: sid, type: 'model.streaming', payload: { kind: 'reasoning_delta', delta: 'thinking...' } } });
    send({ method: 'session/event', params: { sessionId: sid, type: 'tool.updated', payload: { kind: 'scheduled', toolCallId: 'tc-a', toolName: 'Read', input: { file_path: 'README.md' } } } });
    send({ method: 'session/event', params: { sessionId: sid, type: 'tool.updated', payload: { kind: 'started', toolCallId: 'tc-a', toolName: 'Read' } } });
    send({ method: 'session/event', params: { sessionId: sid, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ECHO:' + text } } });
    send({ method: 'session/event', params: { sessionId: sid, type: 'checkpoint.created', payload: { checkpointId: 'cp-' + msgId, messageId: msgId } } });
    send({ method: 'session/event', params: { sessionId: sid, type: 'turn.completed', payload: { response: 'ECHO:' + text, tokenCount: 500, toolCallCount: 1, resultType: 'success' } } });
    return;
  }
  if (method === 'session/stop') {
    send({ id, result: { stopped: true } });
    send({ method: 'session/event', params: { sessionId: params.sessionId, type: 'turn.completed', payload: { response: '', resultType: 'cancelled' } } });
    return;
  }
  if (method === 'session/messages') {
    const s = sessions.get(params.sessionId);
    send({ id, result: { messages: s ? s.messages : [] } });
    return;
  }
  if (method === 'session/fork') {
    const nextId = 'sess-fork-' + (++forkSeq);
    sessions.set(nextId, { messages: [], forkedFrom: params.sessionId, target: params.target });
    send({ id, result: { forkedSessionId: nextId, parentSessionId: params.sessionId, targetCheckpointId: params.target.checkpointId } });
    return;
  }
  if (method === 'session/close') {
    log.closedSessions.push(params.sessionId);
    send({ id, result: { closed: true } });
    return;
  }
  if (method === 'session/releaseUnderDirectory') {
    log.releasedDirs.push(params.directory);
    send({ id, result: { released: true } });
    return;
  }
  send({ id, result: {} });
});
`
  await writeFile(scriptPath, code, 'utf8')
  return { scriptPath, dir }
}

describe('zcode transport + client + session（fake app-server 离线验证）', () => {
  it('完成建会话、反向请求应答、事件归一化、结构化输出、看门狗、fork 回退与清理', async () => {
    const { scriptPath, dir } = await createFakeZCodeServer()
    const client = createZCodeClient({
      baseDirectory: dir,
      mode: 'empty',
      launch: { command: process.execPath, args: [scriptPath] },
    })

    const servers = await client.listMcpServers({ workingDirectory: dir })
    expect(servers).toEqual([{ name: 'github', source: 'user', type: 'http', enabled: true }])

    // 省略 workingDirectory 时也必须自动补齐 workspace，避免 ZCode 报 -32602
    const serversDefault = await client.listMcpServers()
    expect(serversDefault).toEqual([{ name: 'github', source: 'user', type: 'http', enabled: true }])

    const handle = await client.createSession(
      {
        workingDirectory: dir,
        availableTools: [],
        permissionMode: 'allow-all',
      },
      inference,
    )
    expect(handle.sessionId).toBe('sess-fake-1')

    const events: HarnessEvent[] = []
    handle.on((e) => events.push(e))

    const r1 = await handle.send('hello')
    expect(r1.text).toBe('ECHO:hello')
    expect(r1.toolCallCount).toBe(1)
    expect(r1.contextUsage).toEqual({ tokens: 500, limit: 128000 })
    expect(events.some((e) => e.type === 'reasoning' && e.text === 'thinking...')).toBe(true)
    expect(events.some((e) => e.type === 'tool-call' && e.name === 'Read' && e.detail === 'README.md')).toBe(true)
    expect(events.some((e) => e.type === 'idle' && e.aborted === false)).toBe(true)

    // 结构化输出：围栏剥离成功
    const schema: StructuredOutputSchema<{ ok: boolean }> = {
      parse: (v) => {
        if (typeof v !== 'object' || v === null || (v as { ok?: unknown }).ok !== true) {
          throw new Error('bad shape')
        }
        return v as { ok: boolean }
      },
      toJSONSchema: () => ({ type: 'object', properties: { ok: { type: 'boolean' } } }),
    }
    const rJson = await handle.send('TRIGGER_FENCED_JSON', { responseSchema: schema })
    expect(JSON.parse(rJson.text!)).toEqual({ ok: true })

    // 结构化输出：完全非法时附带 rawText 给上层修复
    const badErr = await expectHarnessErrorAsync(
      () => handle.send('TRIGGER_BAD_JSON', { responseSchema: schema }),
      'invalid-options',
    )
    expect(readRawStructuredText(badErr)).toBe('not json at all')

    // turn.failed → auth
    await expectHarnessErrorAsync(() => handle.send('TRIGGER_FAIL'), 'auth')

    // 看门狗：连续相同工具调用达到阈值触发 stop 并返回 nudged
    const nudged = await handle.send('TRIGGER_WATCHDOG', {
      watchdog: { maxIdenticalToolCalls: 2 },
    })
    expect(nudged.nudged).toBe(true)
    expect(nudged.nudgeReason).toBe('identical-tool-calls')

    // listRewindPoints + rewind (对第 2 轮调用，session/fork 到第 1 轮并返回新 sessionId)
    const points = await handle.listRewindPoints()
    expect(points.points.length).toBeGreaterThanOrEqual(2)
    const secondId = points.points[1]!.eventId
    const rewound = await handle.rewind(secondId, 'conversation')
    expect(rewound.outcome).toBe('success')
    expect(rewound.newSessionId).toBe('sess-fork-1')
    expect(handle.sessionId).toBe('sess-fork-1')

    await client.releaseUnderDirectory?.(dir)
    await client.deleteSession(handle.sessionId)
    const errors = await client.stop()
    expect(errors).toEqual([])
    expect(existsSync(dir)).toBe(true)
  })

  it('abort() 立即中止在跑的 send，统一以 aborted 结束', async () => {
    const { scriptPath, dir } = await createFakeZCodeServer()
    const client = createZCodeClient({
      baseDirectory: dir,
      mode: 'empty',
      launch: { command: process.execPath, args: [scriptPath] },
    })
    const handle = await client.createSession(
      { workingDirectory: dir, availableTools: [], permissionMode: 'allow-all' },
      inference,
    )
    const events: HarnessEvent[] = []
    handle.on((e) => events.push(e))

    // 先把 rejection 的等待挂上，再 abort（避免 abort 与下一个 tick 之间被当成未处理拒绝）
    const pending = handle.send('TRIGGER_ABORT')
    const expectation = expectHarnessErrorAsync(() => pending, 'aborted')
    const deadline = Date.now() + 3_000
    while (!events.some((e) => e.type === 'tool-call') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(events.some((e) => e.type === 'tool-call')).toBe(true)

    await handle.abort()
    await expectation
    await client.stop()
  })

  it('窗口未知（无 projection.contextWindow）时仍上报用量，limit 缺失', async () => {
    const { scriptPath, dir } = await createFakeZCodeServer()
    const client = createZCodeClient({
      baseDirectory: dir,
      mode: 'empty',
      launch: { command: process.execPath, args: [scriptPath] },
    })

    const handle = await client.createSession(
      { sessionId: 'sess-nowin', workingDirectory: dir, availableTools: [], permissionMode: 'allow-all' },
      inference,
    )
    const res = await handle.send('hello')
    expect(res.contextUsage).toEqual({ tokens: 500 })
    await client.stop()
  })

  it('找不到可执行文件（ENOENT）时明确提示设置 ZCODE_CLI_PATH 与 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-zcode-enoent-'))
    tempDirs.push(dir)
    const client = createZCodeClient({
      baseDirectory: dir,
      mode: 'empty',
      launch: { command: 'definitely-non-existent-zcode-bin-xyz', args: ['app-server', '--stdio'] },
    })

    const err = await expectHarnessErrorAsync(
      () =>
        client.createSession(
          { workingDirectory: dir, availableTools: [], permissionMode: 'allow-all' },
          inference,
        ),
      'connection',
    )
    expect(err.message).toContain('ENOENT')
    expect(err.message).toContain('ZCODE_CLI_PATH')
    expect(err.message).toContain('ZCODE_BUILTIN_PROVIDER_CONFIG_FILE')
    await client.stop()
  })

  it('resolveZCodeLaunch 优先以运行中的 ZCode 进程目录为准，覆盖误配环境变量', () => {
    const existing = new Set([
      join('D:\\MyApps\\ZCode', 'resources', 'glm', 'zcode.cjs'),
      join('D:\\MyApps\\ZCode', 'resources', 'config', 'provider', 'zcode-builtin.json'),
    ])
    const launch = resolveZCodeLaunch({
      platform: 'win32',
      env: {
        ZCODE_CLI_PATH: 'X:\\Wrong\\zcode.cjs',
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: 'X:\\Wrong\\zcode-builtin.json',
      },
      detectRunningProcessPaths: () => ['D:\\MyApps\\ZCode\\ZCode.exe'],
      pathExists: (p) => existing.has(p),
    })

    expect(launch.command).toBe(process.execPath)
    expect(launch.args).toEqual([
      join('D:\\MyApps\\ZCode', 'resources', 'glm', 'zcode.cjs'),
      'app-server',
      '--stdio',
    ])
    expect(launch.builtinConfigPath).toBe(
      join('D:\\MyApps\\ZCode', 'resources', 'config', 'provider', 'zcode-builtin.json'),
    )
  })

  it('deriveZCodeResourcesDirFromProcessPath 支持 macOS .app 与 Linux 路径推导', () => {
    const macRes = join('/Applications/ZCode.app', 'Contents', 'Resources')
    const macCjs = join(macRes, 'glm', 'zcode.cjs')
    expect(
      deriveZCodeResourcesDirFromProcessPath(
        '/Applications/ZCode.app/Contents/MacOS/ZCode',
        (p) => p === macCjs,
      ),
    ).toBe(macRes)

    const linuxRes = join('/opt/ZCode', 'resources')
    const linuxCjs = join(linuxRes, 'glm', 'zcode.cjs')
    expect(
      deriveZCodeResourcesDirFromProcessPath('/opt/ZCode/zcode', (p) => p === linuxCjs),
    ).toBe(linuxRes)
  })
})
