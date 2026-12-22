/**
 * Antigravity ACP 线（worker：工具 + 权限 + fork 回退 + resume 历史重建）离线全流程测试（fake acp server）。
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createAntigravityClient,
  type AntigravityClientOptions,
} from '../../../src/harness/antigravity/index.js'
import { readRawStructuredText } from '../../../src/harness/json-repair.js'
import type {
  HarnessClient,
  HarnessEvent,
  InferenceSpec,
  SessionSpec,
  StructuredOutputSchema,
} from '../../../src/harness/types.js'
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

const FAKE_ACP_SERVER = `
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const dir = __dirname;
if (args[0] === 'models') {
  fs.appendFileSync(path.join(dir, 'models-env.log'), JSON.stringify({ cloudCodeUrl: process.env.CLOUD_CODE_URL || null }) + '\\n');
  let out = 'gemini-helium-high\\tGemini Helium (High)\\ngemini-4-hydrogen-low\\tGemini Hydrogen (Low)\\n';
  if (process.env.CLOUD_CODE_URL) {
    out += 'custom-gpt-4o\\tGPT-4o (OpenAI via Proxy)\\ncustom-claude-3-5-sonnet-latest\\tClaude 3.5 Sonnet (Anthropic via Proxy)\\ncustom-llama3\\tLlama 3 (Local Ollama)\\n';
  }
  process.stdout.write(out);
  process.exit(0);
}
if (args[0] === 'conversations') {
  fs.appendFileSync(path.join(dir, 'conversations.log'), JSON.stringify(args) + '\\n');
  process.exit(0);
}
const acpArgs = args[0] === 'acp' ? args.slice(1) : args;
fs.appendFileSync(path.join(dir, 'acp-invocations.log'), JSON.stringify(acpArgs) + '\\n');
fs.appendFileSync(path.join(dir, 'acp-env.log'), JSON.stringify({ cloudCodeUrl: process.env.CLOUD_CODE_URL || null }) + '\\n');

const statePath = path.join(dir, 'sessions-state.json');
function loadState() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); }
  catch { return { seq: 0, forkSeq: 0, sessions: {} }; }
}
function saveState(state) { fs.writeFileSync(statePath, JSON.stringify(state)); }
let state = loadState();
let nextServerId = 0;
const pendingServerRequests = new Map();
const pendingPrompts = new Map();

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function respondError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function notifyUpdate(sessionId, update) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }

function configOptions(session) {
  const modelOptions = [{ value: 'gemini-helium', name: 'Gemini Helium' }, { value: 'gemini-4-hydrogen', name: 'Gemini Hydrogen' }];
  if (process.env.CLOUD_CODE_URL) {
    modelOptions.push(
      { value: 'custom-gpt-4o', name: 'GPT-4o (OpenAI via Proxy)' },
      { value: 'custom-claude-3-5-sonnet-latest', name: 'Claude 3.5 Sonnet (Anthropic via Proxy)' },
      { value: 'custom-llama3', name: 'Llama 3 (Local Ollama)' },
    );
  }
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: session.config.model, options: modelOptions },
    { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: session.config.thought_level, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default', options: [] },
  ];
}
function sessionResult(sid, session) {
  return {
    sessionId: sid,
    models: { availableModels: [{ modelId: 'gemini-helium-high' }, { modelId: 'gemini-4-hydrogen-low' }], currentModelId: session.config.model + '-' + session.config.thought_level },
    configOptions: configOptions(session),
  };
}
function newSession(params) {
  state.seq += 1;
  const sid = 'acp-sess-' + state.seq;
  state.sessions[sid] = {
    turns: [],
    config: { model: 'gemini-helium', thought_level: 'high' },
    cwd: params && params.cwd,
    meta: params && params._meta,
    agent: acpArgs.includes('--agent') ? acpArgs[acpArgs.indexOf('--agent') + 1] : undefined,
  };
  saveState(state);
  fs.appendFileSync(path.join(dir, 'new-params.log'), JSON.stringify(params) + '\\n');
  return sid;
}
function nextMessageId(session) { return 'step-' + (3 + session.turns.length * 2); }
function askPermission(sessionId) {
  return new Promise((resolve) => {
    const id = 'perm-' + (++nextServerId);
    pendingServerRequests.set(String(id), resolve);
    send({
      jsonrpc: '2.0', id, method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { name: 'run_command', title: 'echo hi', kind: 'execute' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  });
}
async function handlePrompt(id, params) {
  const sessionId = params.sessionId;
  const session = state.sessions[sessionId];
  if (!session) { respondError(id, -32002, 'Session not found: ' + sessionId); return; }
  const text = (params.prompt && params.prompt[0] && params.prompt[0].text) || '';
  if (text.includes('TRIGGER_RPC_AUTH')) { respondError(id, -32000, 'Authentication required'); return; }
  const messageId = nextMessageId(session);
  session.turns.push({ userText: text, messageId });
  saveState(state);
  const finish = (result) => { saveState(state); respond(id, result); };

  if (text.includes('RETURN_JSON')) {
    notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' }, messageId });
    finish({ stopReason: 'end_turn' });
    return;
  }
  if (text.includes('TRIGGER_ABORT') || text.includes('TRIGGER_WATCHDOG') || text.includes('SLOW')) {
    pendingPrompts.set(sessionId, { id });
    if (text.includes('TRIGGER_WATCHDOG')) {
      for (let i = 0; i < 3; i++) {
        notifyUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'loop-' + i, name: 'run_command', kind: 'execute', status: 'in_progress', args: { CommandLine: 'echo loop' } });
      }
    } else if (text.includes('TRIGGER_ABORT')) {
      notifyUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'abort-1', name: 'read_file', kind: 'read', status: 'in_progress', args: { Path: 'README.md' } });
    }
    return;
  }
  if (text.includes('TRIGGER_PERMISSION')) {
    const outcome = await askPermission(sessionId);
    const chosen = outcome && outcome.outcome && outcome.outcome.optionId;
    notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM:' + chosen }, messageId });
    finish({ stopReason: 'end_turn', usage: { totalTokens: 100 } });
    return;
  }
  if (text.includes('TRIGGER_BAD_JSON')) {
    notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'not json' }, messageId });
    finish({ stopReason: 'end_turn' });
    return;
  }
  notifyUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'run_command', kind: 'execute', status: 'in_progress', args: { CommandLine: 'echo hi' } });
  notifyUpdate(sessionId, {
    sessionUpdate: 'tool_call_update', toolCallId: 'call-1', name: 'run_command', kind: 'execute', status: 'completed',
    args: { CommandLine: 'echo hi' },
    rawOutput: { output: 'hi\\n', exit_code: 0 },
    content: [{ type: 'content', content: { type: 'text', text: 'hi\\n' } }],
  });
  notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ECHO:' + text }, messageId });
  notifyUpdate(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 1048576 });
  finish({ stopReason: 'end_turn', usage: { totalTokens: 1300 } });
}
function handleCancel(params) {
  const sessionId = params && params.sessionId;
  const pending = pendingPrompts.get(sessionId);
  if (!pending) return;
  pendingPrompts.delete(sessionId);
  respond(pending.id, { stopReason: 'cancelled' });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingServerRequests.get(String(msg.id));
    if (resolve) { pendingServerRequests.delete(String(msg.id)); resolve(msg.result); }
    return;
  }
  if (msg.method && msg.id === undefined) {
    if (msg.method === 'session/cancel') handleCancel(msg.params);
    return;
  }
  const { id, method } = msg;
  const params = msg.params || {};
  if (method === 'initialize') {
    respond(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, list: {}, close: {} } }, agentInfo: { name: 'fake-acp', version: '1.6.2' } });
    return;
  }
  if (method === 'session/new') {
    const sid = newSession(params);
    respond(id, sessionResult(sid, state.sessions[sid]));
    return;
  }
  if (method === 'session/set_config_option') {
    const session = state.sessions[params.sessionId];
    if (!session) { respondError(id, -32002, 'Session not found: ' + params.sessionId); return; }
    fs.appendFileSync(path.join(dir, 'config.log'), JSON.stringify(params) + '\\n');
    if (params.configId === 'model' && !configOptions(session)[0].options.some((opt) => opt.value === params.value)) {
      respondError(id, -32602, 'Unknown model ID: ' + params.value);
      return;
    }
    if (params.configId === 'thought_level' && String(session.config.model || '').startsWith('custom-')) {
      respondError(id, -32602, 'Thinking level "' + params.value + '" is not offered for model');
      return;
    }
    session.config[params.configId] = params.value;
    saveState(state);
    respond(id, { configOptions: configOptions(session) });
    return;
  }
  if (method === 'session/prompt') { void handlePrompt(id, params); return; }
  if (method === 'session/load') {
    const session = state.sessions[params.sessionId];
    if (!session) { respondError(id, -32002, 'Session not found: ' + params.sessionId); return; }
    for (const turn of session.turns) {
      notifyUpdate(params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: turn.userText } });
      notifyUpdate(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ECHO:' + turn.userText }, messageId: turn.messageId });
    }
    respond(id, sessionResult(params.sessionId, session));
    return;
  }
  if (method === 'session/fork') {
    fs.appendFileSync(path.join(dir, 'forks.log'), JSON.stringify(params) + '\\n');
    const session = state.sessions[params.sessionId];
    if (!session) { respondError(id, -32602, 'Invalid params: session not found'); return; }
    const msgId = params._meta && params._meta.jetbrains && params._meta.jetbrains.air && params._meta.jetbrains.air.fork && params._meta.jetbrains.air.fork.messageId;
    let turns = session.turns.slice();
    if (msgId !== undefined) {
      const idx = session.turns.findIndex((turn) => turn.messageId === msgId);
      if (idx < 0) { respondError(id, -32602, 'Invalid params: unknown messageId ' + msgId); return; }
      turns = session.turns.slice(0, idx + 1);
    }
    state.forkSeq += 1;
    const sid = 'acp-fork-' + state.forkSeq;
    state.sessions[sid] = { turns, config: { ...session.config }, cwd: session.cwd, meta: session.meta, agent: session.agent };
    saveState(state);
    respond(id, sessionResult(sid, state.sessions[sid]));
    return;
  }
  if (method === 'session/close') {
    fs.appendFileSync(path.join(dir, 'closed.log'), JSON.stringify(params.sessionId) + '\\n');
    respond(id, {});
    return;
  }
  respondError(id, -32601, 'method not found: ' + method);
});
`

const SUBSCRIPTION_INFERENCE: InferenceSpec = {
  providers: [],
  models: [],
  defaultProvider: '',
  subscription: { model: 'gemini-4-hydrogen-low' },
}

const SCHEMA: StructuredOutputSchema<{ ok: boolean }> = {
  parse: (value) => {
    if (typeof value !== 'object' || value === null || (value as { ok?: unknown }).ok !== true) {
      throw new Error('bad shape')
    }
    return value as { ok: boolean }
  },
  toJSONSchema: () => ({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }),
}

async function setup(): Promise<{
  baseDir: string
  workdir: string
  fakeDir: string
  makeClient: (overrides?: Partial<AntigravityClientOptions>) => HarnessClient
}> {
  const baseDir = await mkdtemp(join(tmpdir(), 'agy-acp-'))
  tempDirs.push(baseDir)
  const workdir = join(baseDir, 'work')
  const fakeDir = join(baseDir, 'fake')
  await mkdir(workdir, { recursive: true })
  await mkdir(fakeDir, { recursive: true })
  const scriptPath = join(fakeDir, 'fake-agy-acp.cjs')
  await writeFile(scriptPath, FAKE_ACP_SERVER, 'utf8')
  return {
    baseDir,
    workdir,
    fakeDir,
    makeClient: (overrides = {}) => {
      const client = createAntigravityClient({
        baseDirectory: baseDir,
        mode: 'coding-agent',
        launch: { agyPath: process.execPath, preArgs: [scriptPath], source: 'env' },
        proxyUrl: 'http://127.0.0.1:4402',
        proxyProbeTimeoutMs: 400,
        ...overrides,
      })
      clients.push(client)
      return client
    },
  }
}

async function readLog(fakeDir: string, name: string): Promise<string[][]> {
  try {
    const raw = await readFile(join(fakeDir, name), 'utf8')
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[])
  } catch {
    return []
  }
}

function workerSpec(workdir: string, overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    workingDirectory: workdir,
    skipCustomInstructions: false,
    trackFileChanges: true,
    enableConfigDiscovery: true,
    permissionMode: 'allow-all',
    systemMessage: { mode: 'append', content: 'WORKER_SYS_TOKEN' },
    ...overrides,
  }
}

describe('Antigravity ACP 线（fake acp server 离线验证）', () => {
  it('建会话：系统提示词走 _meta.antigravity.systemPrompt.append；应用模型/思考档；工具事件与用量归一化', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const client = makeClient()
    const handle = await client.createSession(workerSpec(workdir), SUBSCRIPTION_INFERENCE)
    expect(handle.sessionId).toMatch(/^acp-sess-/)

    const events: HarnessEvent[] = []
    handle.on((event) => events.push(event))
    const res = await handle.send('hello worker')
    expect(res.text).toBe('ECHO:hello worker')
    expect(res.toolCallCount).toBe(1)
    expect(res.contextUsage).toEqual({ tokens: 1234, limit: 1048576 })
    expect(events.some((e) => e.type === 'tool-call' && e.name === 'bash' && e.shell === true && e.detail === 'echo hi')).toBe(true)
    expect(
      events.some(
        (e) => e.type === 'tool-result' && e.name === 'bash' && e.ok === true && e.command === 'echo hi' && e.output === 'hi\n',
      ),
    ).toBe(true)
    expect(events.some((e) => e.type === 'message' && e.text === 'ECHO:hello worker')).toBe(true)
    expect(events.some((e) => e.type === 'idle' && e.aborted === false)).toBe(true)

    // systemPrompt 走真正的 system 追加通道
    const newParams = await readLog(fakeDir, 'new-params.log')
    expect(newParams.length).toBe(1)
    const params = JSON.parse(JSON.stringify(newParams[0])) as unknown
    expect(params).toMatchObject({
      cwd: workdir,
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'WORKER_SYS_TOKEN' } } },
    })

    // 模型家族 gemini-4-hydrogen + 思考档 low（slug gemini-4-hydrogen-low）
    const configLog = await readLog(fakeDir, 'config.log')
    expect(configLog).toContainEqual(expect.objectContaining({ configId: 'model', value: 'gemini-4-hydrogen' }))
    expect(configLog).toContainEqual(expect.objectContaining({ configId: 'thought_level', value: 'low' }))

    // 默认 agent 不带 --agent，但隔离 --gemini-dir
    const invocations = (await readLog(fakeDir, 'acp-invocations.log')).flat()
    expect(invocations).toContain('--gemini-dir')
    expect(invocations).not.toContain('--agent')
    expect(await client.listMcpServers()).toEqual([])
    expect(await client.listSubscriptionModels?.()).toEqual([
      { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    ])

    // 结构化输出解析失败兜底（附带 rawText）
    const bad = await expectHarnessErrorAsync(
      () => handle.send('TRIGGER_BAD_JSON', { responseSchema: SCHEMA }),
      'invalid-options',
    )
    expect(readRawStructuredText(bad)).toBe('not json')

    expect(existsSync(baseDir)).toBe(true)
    await client.stop()
  })

  it('权限请求：allow-all 会话自动选 allow，非 allow-all 选 deny', async () => {
    const { workdir, makeClient } = await setup()
    const client = makeClient()
    const allowed = await client.createSession(workerSpec(workdir), SUBSCRIPTION_INFERENCE)
    expect((await allowed.send('TRIGGER_PERMISSION')).text).toBe('PERM:allow')

    const manual = await client.createSession(
      workerSpec(workdir, { permissionMode: 'manual' }),
      SUBSCRIPTION_INFERENCE,
    )
    expect((await manual.send('TRIGGER_PERMISSION')).text).toBe('PERM:deny')
    await client.stop()
  })

  it('按轮回退：session/fork + _meta.jetbrains.air.fork.messageId；首轮回退新建空会话', async () => {
    const { workdir, fakeDir, makeClient } = await setup()
    const client = makeClient()
    const handle = await client.createSession(workerSpec(workdir), SUBSCRIPTION_INFERENCE)

    await handle.send('turn one')
    await handle.send('turn two')
    await handle.send('turn three')

    const points = await handle.listRewindPoints()
    expect(points.fileChangeTrackingEnabled).toBe(false)
    expect(points.points.map((p) => p.userMessage)).toEqual(['turn one', 'turn two', 'turn three'])
    expect(points.points.map((p) => p.eventId)).toEqual(['step-3', 'step-5', 'step-7'])

    // 回退到第 2 轮之前：fork 边界取第 1 轮的 messageId（包含式 fork → 排除式语义）
    const target = points.points[1]!.eventId
    const rewound = await handle.rewind(target, 'conversation')
    expect(rewound.outcome).toBe('success')
    expect(rewound.newSessionId).toMatch(/^acp-fork-/)
    expect(handle.sessionId).toBe(rewound.newSessionId)

    const forks = await readLog(fakeDir, 'forks.log')
    expect(forks.length).toBe(1)
    expect((forks[0] as unknown as { _meta?: unknown })._meta).toEqual({
      jetbrains: { air: { fork: { messageId: 'step-3' } } },
    })

    const remaining = await handle.listRewindPoints()
    expect(remaining.points.map((p) => p.userMessage)).toEqual(['turn one'])

    // fork 出来的会话继续可用
    expect((await handle.send('after fork')).text).toBe('ECHO:after fork')
    expect((await handle.listRewindPoints()).points.length).toBe(2)

    // 回退到第 1 轮之前：没有上一轮，走新建空会话
    const beforeFirst = await handle.rewind(
      (await handle.listRewindPoints()).points[0]!.eventId,
      'conversation',
    )
    expect(beforeFirst.outcome).toBe('success')
    expect(beforeFirst.newSessionId).toMatch(/^acp-sess-/)
    expect((await handle.listRewindPoints()).points).toEqual([])

    // 找不到回退点：诚实失败
    const missing = await handle.rewind('step-999')
    expect(missing.outcome).toBe('truncation-failed')

    expect(await handle.previewRewind('step-3')).toEqual({
      available: false,
      reason: 'file-change-tracking-disabled',
      fileCount: 0,
      files: [],
    })
    await client.stop()
  })

  it('resumeSession：session/load 回放历史重建回退点，并保留 fork 能力', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const spec = workerSpec(workdir)
    const c1 = makeClient()
    const h1 = await c1.createSession(spec, SUBSCRIPTION_INFERENCE)
    const sid = h1.sessionId
    await h1.send('first')
    await h1.send('second')
    await c1.stop()

    const c2 = makeClient()
    const h2 = await c2.resumeSession(sid, spec, SUBSCRIPTION_INFERENCE)
    expect(h2.sessionId).toBe(sid)
    const points = await h2.listRewindPoints()
    expect(points.points.map((p) => p.userMessage)).toEqual(['first', 'second'])
    expect(points.points.map((p) => p.eventId)).toEqual(['step-3', 'step-5'])

    // 回退到第 2 轮（fork 边界 = 第 1 轮 step-3）
    const rewound = await h2.rewind('step-5', 'conversation')
    expect(rewound.outcome).toBe('success')
    const forks = await readLog(fakeDir, 'forks.log')
    expect((forks[0] as unknown as { _meta?: unknown })._meta).toEqual({
      jetbrains: { air: { fork: { messageId: 'step-3' } } },
    })
    expect((await h2.listRewindPoints()).points.map((p) => p.userMessage)).toEqual(['first'])

    // 不存在的会话：session/load 报 -32002 → HarnessError（RuntimeRouter 会据此重建）
    await expectHarnessErrorAsync(
      () => c2.resumeSession('acp-sess-missing', spec, SUBSCRIPTION_INFERENCE),
      'invalid-options',
    )
    expect(existsSync(baseDir)).toBe(true)
    await c2.stop()
  })

  it('复述短轮工具白名单：隔离 --gemini-dir 写自定义 agent，系统提示词走 agent 正文', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const client = makeClient()
    const spec = workerSpec(workdir, {
      availableTools: ['view', 'glob', 'grep'],
      systemMessage: { mode: 'append', content: 'RESTATE_SYS_TOKEN' },
    })
    const handle = await client.createSession(spec, SUBSCRIPTION_INFERENCE)
    await handle.send('hi')

    const agentsDir = join(baseDir, 'antigravity-home', 'gemini', 'config', 'agents')
    const agentNames = await readdir(agentsDir)
    expect(agentNames.length).toBe(1)
    expect(agentNames[0]).toMatch(/^sa-[0-9a-f]{12}$/)
    const markdown = await readFile(join(agentsDir, agentNames[0]!, 'agent.md'), 'utf8')
    expect(markdown).toContain('"view_file"')
    expect(markdown).toContain('"find_by_name"')
    expect(markdown).toContain('"grep_search"')
    expect(markdown).not.toContain('"run_command"')
    expect(markdown).toContain('RESTATE_SYS_TOKEN')
    expect(markdown).toContain('excludeDefaultComponents: false')

    const invocations = (await readLog(fakeDir, 'acp-invocations.log')).flat()
    expect(invocations).toContain('--agent')
    expect(invocations[invocations.indexOf('--agent') + 1]).toBe(agentNames[0])

    const newParams = await readLog(fakeDir, 'new-params.log')
    expect((newParams[0] as unknown as { _meta?: unknown })._meta).toBeUndefined()
    await client.stop()
  })

  it('零工具角色（mode empty）走 ACP：replace 系统提示词走自定义 agent、结构化输出与按轮回退', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const client = makeClient()
    const spec: SessionSpec = {
      workingDirectory: workdir,
      availableTools: [],
      permissionMode: 'allow-all',
      systemMessage: { mode: 'replace', content: 'PLANNER_SYS_TOKEN_REPLACE' },
    }
    const handle = await client.createSession(spec, SUBSCRIPTION_INFERENCE)

    // 零工具自定义 agent 写进隔离 gemini-dir（不碰 cwd / 用户仓库）
    const agentsDir = join(baseDir, 'antigravity-home', 'gemini', 'config', 'agents')
    const agentNames = await readdir(agentsDir)
    expect(agentNames.length).toBe(1)
    expect(agentNames[0]).toMatch(/^sa-[0-9a-f]{12}$/)
    const markdown = await readFile(join(agentsDir, agentNames[0]!, 'agent.md'), 'utf8')
    expect(markdown).toContain('tools: []')
    expect(markdown).toContain('excludeDefaultComponents: true')
    expect(markdown).toContain('PLANNER_SYS_TOKEN_REPLACE')

    const newParams = await readLog(fakeDir, 'new-params.log')
    expect((newParams[0] as unknown as { _meta?: unknown })._meta).toBeUndefined()
    const invocations = (await readLog(fakeDir, 'acp-invocations.log')).flat()
    expect(invocations[invocations.indexOf('--agent') + 1]).toBe(agentNames[0])

    const events: HarnessEvent[] = []
    handle.on((event) => events.push(event))
    const r1 = await handle.send('RETURN_JSON', { responseSchema: SCHEMA })
    expect(JSON.parse(r1.text!)).toEqual({ ok: true })
    expect(events.some((e) => e.type === 'tool-call')).toBe(false)

    const bad = await expectHarnessErrorAsync(
      () => handle.send('TRIGGER_BAD_JSON', { responseSchema: SCHEMA }),
      'invalid-options',
    )
    expect(readRawStructuredText(bad)).toBe('not json')

    // planner 失败重打需要的能力：零工具角色也能按轮回退
    const points = await handle.listRewindPoints()
    expect(points.points.map((p) => p.eventId)).toEqual(['step-3', 'step-5'])
    const rewound = await handle.rewind('step-5', 'conversation')
    expect(rewound.outcome).toBe('success')
    expect(rewound.newSessionId).toMatch(/^acp-fork-/)
    const forks = await readLog(fakeDir, 'forks.log')
    expect((forks[0] as unknown as { _meta?: unknown })._meta).toEqual({
      jetbrains: { air: { fork: { messageId: 'step-3' } } },
    })
    expect((await handle.listRewindPoints()).points.map((p) => p.eventId)).toEqual(['step-3'])

    // ACP RPC 认证错误分类
    await expectHarnessErrorAsync(() => handle.send('TRIGGER_RPC_AUTH'), 'auth')
    await client.stop()
  })

  it('零工具 append（router / memory）走 ACP：excludeDefaultComponents=false；resume 重建回退点后可回退', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const spec: SessionSpec = {
      workingDirectory: workdir,
      availableTools: [],
      permissionMode: 'allow-all',
      systemMessage: { mode: 'append', content: 'ROUTER_SYS_TOKEN_APPEND' },
    }
    const c1 = makeClient()
    const h1 = await c1.createSession(spec, SUBSCRIPTION_INFERENCE)
    const sid = h1.sessionId

    const agentsDir = join(baseDir, 'antigravity-home', 'gemini', 'config', 'agents')
    const agentNames = await readdir(agentsDir)
    const markdown = await readFile(join(agentsDir, agentNames[0]!, 'agent.md'), 'utf8')
    expect(markdown).toContain('tools: []')
    expect(markdown).toContain('excludeDefaultComponents: false')
    expect(markdown).toContain('ROUTER_SYS_TOKEN_APPEND')

    await h1.send('RETURN_JSON', { responseSchema: SCHEMA })
    await h1.send('RETURN_JSON', { responseSchema: SCHEMA })
    await c1.stop()

    // 新进程 resume：session/load 回放两轮 → 回退点重建；可回退第 2 轮（fork 边界 = 第 1 轮）
    const c2 = makeClient()
    const h2 = await c2.resumeSession(sid, spec, SUBSCRIPTION_INFERENCE)
    const points = await h2.listRewindPoints()
    expect(points.points.map((p) => p.eventId)).toEqual(['step-3', 'step-5'])
    const rewound = await h2.rewind('step-5', 'conversation')
    expect(rewound.outcome).toBe('success')
    const forks = await readLog(fakeDir, 'forks.log')
    expect((forks[0] as unknown as { _meta?: unknown })._meta).toEqual({
      jetbrains: { air: { fork: { messageId: 'step-3' } } },
    })
    expect((await h2.listRewindPoints()).points.map((p) => p.eventId)).toEqual(['step-3'])
    await c2.stop()
  })

  it('abort / timeout / watchdog 与释放目录、删除会话、ENOENT 提示', async () => {
    const { baseDir, workdir, fakeDir, makeClient } = await setup()
    const client = makeClient()
    const handle = await client.createSession(workerSpec(workdir), SUBSCRIPTION_INFERENCE)

    const pending = handle.send('TRIGGER_ABORT')
    const expectation = expectHarnessErrorAsync(() => pending, 'aborted')
    await new Promise((resolve) => setTimeout(resolve, 200))
    await handle.abort()
    await expectation

    const timedOut = await handle.send('SLOW', { timeoutMs: 200 })
    expect(timedOut.timedOut).toBe(true)
    expect(timedOut.abortedOnTimeout).toBe(true)

    const nudged = await handle.send('TRIGGER_WATCHDOG', { watchdog: { maxIdenticalToolCalls: 2 } })
    expect(nudged.nudged).toBe(true)
    expect(nudged.nudgeReason).toBe('identical-tool-calls')

    const sid = handle.sessionId
    await client.releaseUnderDirectory?.(workdir)
    const closed = await readLog(fakeDir, 'closed.log')
    expect(closed.flat()).toContain(sid)

    await client.deleteSession(sid)
    const convs = await readLog(fakeDir, 'conversations.log')
    expect(convs.some((args) => args[0] === 'conversations' && args[1] === 'clean' && args.includes(sid))).toBe(true)

    expect(await client.stop()).toEqual([])
    expect(existsSync(baseDir)).toBe(true)

    const bad = createAntigravityClient({
      baseDirectory: baseDir,
      mode: 'coding-agent',
      launch: { agyPath: 'definitely-nonexistent-agy-binary-xyz', source: 'env' },
      proxyUrl: 'http://127.0.0.1:4402',
      proxyProbeTimeoutMs: 400,
    })
    clients.push(bad)
    const err = await expectHarnessErrorAsync(
      () => bad.createSession(workerSpec(workdir), SUBSCRIPTION_INFERENCE),
      'construction',
    )
    expect(err.message).toContain('ENOENT')
    expect(err.message).toContain('ANTIGRAVITY_CLI_PATH')
    await bad.stop()
  })

  it('本机自定义模型插件代理：探测成功时列表与 ACP 走 --cloud_code_endpoint，可选自定义模型；代理失效回退默认端点', async () => {
    const { workdir, fakeDir, makeClient } = await setup()
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            models: {
              'custom-gpt-4o': { displayName: 'GPT-4o (OpenAI via Proxy)' },
              'custom-claude-3-5-sonnet-latest': { displayName: 'Claude 3.5 Sonnet (Anthropic via Proxy)' },
              'custom-llama3': { displayName: 'Llama 3 (Local Ollama)' },
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(4402, '127.0.0.1', () => resolve())
    })
    try {
      const client = makeClient({ proxyUrl: 'http://127.0.0.1:4402', proxyProbeTimeoutMs: 2000 })
      expect(await client.listSubscriptionModels?.()).toEqual([
        { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
        { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
        { id: 'custom-gpt-4o', name: 'GPT-4o (OpenAI via Proxy)' },
        { id: 'custom-claude-3-5-sonnet-latest', name: 'Claude 3.5 Sonnet (Anthropic via Proxy)' },
        { id: 'custom-llama3', name: 'Llama 3 (Local Ollama)' },
      ])
      const customInference: InferenceSpec = {
        providers: [],
        models: [],
        defaultProvider: '',
        subscription: { model: 'custom-claude-3-5-sonnet-latest', reasoningEffort: 'high' },
      }
      const handle = await client.createSession(workerSpec(workdir), customInference)
      expect((await handle.send('hello custom')).text).toBe('ECHO:hello custom')

      const invocations = (await readLog(fakeDir, 'acp-invocations.log')).flat()
      expect(invocations).toContain('--cloud_code_endpoint')
      expect(invocations).toContain('http://127.0.0.1:4402')
      expect(JSON.stringify(await readLog(fakeDir, 'acp-env.log'))).toContain('http://127.0.0.1:4402')
      const configLog = await readLog(fakeDir, 'config.log')
      expect(configLog).toContainEqual(
        expect.objectContaining({ configId: 'model', value: 'custom-claude-3-5-sonnet-latest' }),
      )
      expect(
        configLog.some(
          (entry) => (entry as unknown as { configId?: string }).configId === 'thought_level',
        ),
      ).toBe(false)
      await client.stop()
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }

    // 代理已关闭：列表回退默认端点（只有内置模型）；自定义模型报 model-not-found 并提示需要插件代理
    const offline = makeClient({ proxyUrl: 'http://127.0.0.1:4402', proxyProbeTimeoutMs: 400 })
    expect(await offline.listSubscriptionModels?.()).toEqual([
      { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    ])
    const offlineCustom: InferenceSpec = {
      providers: [],
      models: [],
      defaultProvider: '',
      subscription: { model: 'custom-gpt-4o' },
    }
    const err = await expectHarnessErrorAsync(
      () => offline.createSession(workerSpec(workdir), offlineCustom),
      'model-not-found',
    )
    expect(err.message).toContain('本机自定义模型插件代理')
    await offline.stop()
  })
})
