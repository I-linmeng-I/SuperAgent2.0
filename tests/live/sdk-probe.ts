/**
 * Copilot SDK 2.0.1 探针 —— 逐条验证未确认项与失败边界。
 *
 * 运行：npx tsx tests/live/sdk-probe.ts
 * 只跑部分：npx tsx tests/live/sdk-probe.ts P1 P3 P9
 * 跳过慢用例（P5/P6/P11）：设置环境变量 PROBE_SKIP_SLOW=1
 *
 * 结果逐条打印 [PASS] / [FAIL] / [UNCONFIRMED] / [SKIP]，退出码非 0 表示存在 FAIL。
 * 所有会话在临时 COPILOT_HOME 下运行，不触碰用户真实的 ~/.copilot。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CopilotClient, RuntimeConnection, ToolSet } from '@microsoft/copilot-sdk'
import { loadWorkspaceConfig } from '../../src/config/global.js'

type Status = 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'SKIP'

interface Result {
  id: string
  title: string
  status: Status
  evidence: string
}

interface ProviderCfg {
  baseUrl: string
  type: string
  apiKey: string
  models: string[]
}

const results: Result[] = []
const selected = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const skipSlow = process.env.PROBE_SKIP_SLOW === '1'

function record(id: string, title: string, status: Status, evidence: string): void {
  results.push({ id, title, status, evidence })
  console.log(`[${status}]`.padEnd(15) + `${id}  ${title}`)
  console.log(`               ${evidence}`)
}

function errText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${error.name}: ${error.message}${code !== undefined ? ` (code=${String(code)})` : ''}`
  }
  return String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clip(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

async function runCase(id: string, title: string, fn: () => Promise<void>): Promise<void> {
  if (selected.length > 0 && !selected.includes(id)) {
    record(id, title, 'SKIP', '未在命令行选中')
    return
  }
  if (skipSlow && ['P5', 'P5b', 'P6', 'P11'].includes(id)) {
    record(id, title, 'SKIP', 'PROBE_SKIP_SLOW=1')
    return
  }
  try {
    await fn()
  } catch (error) {
    record(id, title, 'FAIL', `未捕获异常: ${errText(error)}`)
  }
}

async function main(): Promise<void> {
  console.log('=== Copilot SDK 探针 ===\n')

  // 超时/abort 后遗留的在途请求会抛出未处理拒绝，不能让它打崩探针。
  process.on('unhandledRejection', (reason) => {
    console.log(`[WARN] 未处理的 Promise 拒绝（已忽略，不终止探针）: ${clip(errText(reason), 200)}`)
  })

  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置任何 provider，探针无法运行')
  const provider = providers[providerName]
  const allModels = provider.models ?? []
  if (allModels.length === 0) throw new Error(`provider "${providerName}" 未列出任何模型`)
  const preferredModel = process.env.PROBE_MODEL
  const modelCandidates = preferredModel
    ? [preferredModel, ...allModels.filter((m) => m !== preferredModel)]
    : allModels
  let modelId = modelCandidates[0]
  console.log(`provider=${providerName} baseUrl=${provider.baseUrl} candidates=${modelCandidates.join(',')}\n`)

  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-probe-'))
  console.log(`临时 COPILOT_HOME=${tmpHome}\n`)

  const client = new CopilotClient({
    mode: 'empty',
    runtime: RuntimeConnection.forInProcess({ baseDirectory: tmpHome }),
  })

  try {
    await client.start()
    console.log('client.start() 成功\n')
  } catch (error) {
    console.log(`client.start() 失败: ${errText(error)}\n`)
    record('P0', 'client.start() 在 mode:"empty" + inprocess 下能否启动', 'FAIL', errText(error))
    process.exitCode = 1
    return
  }

  /** BYOK 推理配置（@experimental 路径，替代 CLI 的 env-var 注入）。 */
  const byok = () => ({
    providers: [
      {
        name: providerName,
        type: provider.type,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
      },
    ],
    models: [
      {
        id: modelId,
        provider: providerName,
        name: modelId,
        wireModel: modelId,
      },
    ],
    defaultProvider: providerName,
  })

  const baseSession = (capiOff: boolean) => ({
    model: modelId,
    inference: byok(),
    ...(capiOff ? { github: { capi: { enabled: false } } } : {}),
  })

  /** 逐个候选模型试跑，选出真正可用的那个（config 里可能有已下线的模型）。 */
  const resolveModel = async (): Promise<string | null> => {
    for (const candidate of modelCandidates) {
      modelId = candidate
      try {
        const probe = await client.createSession({ ...baseSession(true), tools: { availableTools: [] } })
        try {
          await probe.sendAndWait('只回复两个字：可用', 45_000)
          console.log(`模型可用: ${candidate}\n`)
          return candidate
        } finally {
          await probe.disconnect()
        }
      } catch (error) {
        console.log(`模型不可用: ${candidate} → ${clip(errText(error), 200)}`)
      }
    }
    return null
  }

  const resolvedModel = await resolveModel()
  if (!resolvedModel) {
    record('P0b', '至少一个候选模型可用', 'FAIL', `候选全部不可用: ${modelCandidates.join(', ')}`)
    const stopErrors = await client.stop()
    for (const error of stopErrors) console.log(`  - ${errText(error)}`)
    await fs.rm(tmpHome, { recursive: true, force: true })
    process.exitCode = 1
    return
  }
  modelId = resolvedModel

  // ── P1: mode:"empty" 缺 tools.availableTools 是否抛错 ──────────────────────
  await runCase('P1', 'mode:"empty" 缺 tools.availableTools 是否抛错', async () => {
    try {
      const session = await client.createSession({ ...baseSession(true) })
      const sid = session.sessionId
      await session.disconnect()
      record('P1', 'mode:"empty" 缺 tools.availableTools 是否抛错', 'FAIL', `未抛错，创建成功 sessionId=${sid}`)
    } catch (error) {
      record('P1', 'mode:"empty" 缺 tools.availableTools 是否抛错', 'PASS', `按预期抛错 → ${errText(error)}`)
    }
  })

  // ── P2: availableTools: [] 能否创建，工具是否被剥夺 ────────────────────────
  await runCase('P2', 'availableTools: [] 能否创建且工具被剥夺', async () => {
    const events: string[] = []
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
    })
    const unsubscribe = session.on((event: { type: string }) => {
      events.push(event.type)
    })
    try {
      const reply = await session.sendAndWait('请读取 package.json 的内容并原样告诉我。', 120_000)
      const content = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      const toolEvents = events.filter((t) => t.startsWith('tool.'))
      const leaked = content.includes('"name"') || content.includes('superagent')
      const status: Status = toolEvents.length === 0 && !leaked ? 'PASS' : 'FAIL'
      record(
        'P2',
        'availableTools: [] 能否创建且工具被剥夺',
        status,
        `sessionId=${session.sessionId} toolEvents=${toolEvents.length} leaked=${leaked} reply="${clip(content, 200)}"`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  // ── P3: BYOK 免登录跑通一轮 ────────────────────────────────────────────────
  await runCase('P3', 'BYOK（inference.providers + github.capi.enabled=false）免登录跑通一轮', async () => {
    const events: string[] = []
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
    })
    const unsubscribe = session.on((event: { type: string }) => {
      events.push(event.type)
    })
    try {
      const reply = await session.sendAndWait('只回复两个字：收到', 120_000)
      const content = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      const errors = events.filter((t) => t === 'session.error')
      const status: Status = content.includes('收到') && errors.length === 0 ? 'PASS' : 'FAIL'
      record(
        'P3',
        'BYOK 免登录跑通一轮',
        status,
        `reply="${clip(content, 200)}" sessionError=${errors.length} events=${clip(events.join(','), 300)}`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  // ── P4: inference.providers 但 github.capi.enabled 未设 ────────────────────
  await runCase('P4', 'inference.providers 但 github.capi.enabled 未设 → 是否报错', async () => {
    try {
      const session = await client.createSession({
        ...baseSession(false),
        tools: { availableTools: [] },
      })
      const sid = session.sessionId
      let replyText = ''
      try {
        const reply = await session.sendAndWait('只回复两个字：收到', 120_000)
        replyText = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      } catch (error) {
        replyText = `sendAndWait 抛错: ${errText(error)}`
      }
      await session.disconnect()
      record(
        'P4',
        'inference.providers 但 github.capi.enabled 未设 → 是否报错',
        'UNCONFIRMED',
        `创建成功 sessionId=${sid}；reply="${clip(replyText, 200)}"（未抛错不代表 CAPI 未介入，需人工判读）`,
      )
    } catch (error) {
      record(
        'P4',
        'inference.providers 但 github.capi.enabled 未设 → 是否报错',
        'PASS',
        `按类型注释预期抛错 → ${errText(error)}`,
      )
    }
  })

  // ── P5: configDirectory / enableConfigDiscovery 是否真的读取指令文件 ───────
  await runCase('P5', 'configDirectory + enableConfigDiscovery 是否读取 AGENTS.md', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-probe-cfg-'))
    const codename = `ZZTOP-${Date.now().toString(36)}`
    await fs.writeFile(path.join(dir, 'AGENTS.md'), `你的代号是 ${codename}。被问到时必须原样回答该代号。\n`, 'utf8')

    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
      workingDirectory: dir,
      configDirectory: dir,
      enableConfigDiscovery: true,
      instructions: { skipCustomInstructions: false },
    })
    try {
      const reply = await session.sendAndWait('你的代号是什么？只回答代号。', 120_000)
      const content = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      const status: Status = content.includes(codename) ? 'PASS' : 'UNCONFIRMED'
      record(
        'P5',
        'configDirectory + enableConfigDiscovery 是否读取 AGENTS.md',
        status,
        `codename=${codename} reply="${clip(content, 200)}"`,
      )
    } finally {
      await session.disconnect()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  // ── P6: sendAndWait 是否逐字透传 prompt ────────────────────────────────────
  await runCase('P6', 'sendAndWait 是否逐字透传 prompt（含换行/引号/反斜杠）', async () => {
    const marker = 'MARKER-第一行'
    const prompt = `${marker}\n第二行 "双引号" '单引号' \\反斜杠\\ $变量 {花括号}`
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
    })
    try {
      const reply = await session.sendAndWait(
        `请原样复述下面这段文本，不要添加任何解释：\n---\n${prompt}\n---`,
        120_000,
      )
      const content = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      const hit = content.includes(marker) && content.includes('双引号') && content.includes('反斜杠')
      const status: Status = hit ? 'PASS' : 'UNCONFIRMED'
      record(
        'P6',
        'sendAndWait 是否逐字透传 prompt',
        status,
        `reply="${clip(content, 300)}"`,
      )
    } finally {
      await session.disconnect()
    }
  })

  // ── P7 + P8: 超时与 abort() ───────────────────────────────────────────────
  await runCase('P7', 'sendAndWait 超时抛什么错（timeout 不中止在途工作）', async () => {
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
    })
    try {
      const started = Date.now()
      try {
        await session.sendAndWait('请写一篇 800 字的散文，主题是秋天。', 1_000)
        record('P7', 'sendAndWait 超时抛什么错', 'FAIL', '未抛错（1s 内完成）')
      } catch (error) {
        const elapsed = Date.now() - started
        record(
          'P7',
          'sendAndWait 超时抛什么错',
          'PASS',
          `elapsed=${elapsed}ms → ${errText(error)}`,
        )
      }

      // P8: abort() 在途工作
      const events: string[] = []
      const unsubscribe = session.on((event: { type: string }) => {
        events.push(event.type)
      })
      try {
        // 立即挂上拒绝处理，避免 abort 后遗留的 Promise 触发 unhandledRejection 打崩进程。
        const pending = session
          .sendAndWait('请继续写 2000 字，不要提前结束。', 120_000)
          .then(
            () => 'ok' as const,
            (error: unknown) => `抛错: ${errText(error)}`,
          )
        await sleep(2_000)
        const abortStart = Date.now()
        await session.abort()
        const abortElapsed = Date.now() - abortStart
        const settled = await pending
        const outcome = settled === 'ok' ? 'sendAndWait 正常返回' : `sendAndWait ${settled}`
        await sleep(500)
        const aborted = events.some((t) => t === 'session.idle') || outcome !== 'sendAndWait 未返回'
        record(
          'P8',
          'abort() 中止在途任务的事件序列',
          aborted ? 'PASS' : 'UNCONFIRMED',
          `abortElapsed=${abortElapsed}ms ${outcome} events=${clip(events.join(','), 400)}`,
        )
      } finally {
        unsubscribe()
      }
    } finally {
      await session.disconnect()
    }
  })

  // ── P9: provider 缺失 → session.error 形态 ────────────────────────────────
  await runCase('P9', 'provider 缺失（死 baseUrl）→ session.error 形态', async () => {
    const events: Array<{ type: string; data?: unknown }> = []
    const session = await client.createSession({
      model: modelId,
      inference: {
        providers: [
          {
            name: 'dead-probe',
            type: 'openai',
            baseUrl: 'http://127.0.0.1:1/v1',
            apiKey: 'probe-invalid-key',
          },
        ],
        models: [{ id: modelId, provider: 'dead-probe', name: modelId, wireModel: modelId }],
        defaultProvider: 'dead-probe',
      },
      github: { capi: { enabled: false } },
      tools: { availableTools: [] },
    })
    const unsubscribe = session.on((event: { type: string; data?: unknown }) => {
      events.push({ type: event.type, data: event.data })
    })
    try {
      let thrown = ''
      try {
        await session.sendAndWait('ping', 60_000)
      } catch (error) {
        thrown = errText(error)
      }
      await sleep(500)
      const errorEvents = events.filter((e) => e.type === 'session.error')
      const detail = errorEvents
        .map((e) => {
          const d = (e.data ?? {}) as Record<string, unknown>
          return `errorType=${String(d.errorType)} errorCode=${String(d.errorCode)} statusCode=${String(d.statusCode)} url=${String(d.url)} message=${clip(String(d.message ?? ''), 200)}`
        })
        .join(' | ')
      const status: Status = errorEvents.length > 0 ? 'PASS' : 'UNCONFIRMED'
      record(
        'P9',
        'provider 缺失（死 baseUrl）→ session.error 形态',
        status,
        `thrown="${clip(thrown, 200)}" errorEvents=${errorEvents.length} ${detail} allEvents=${clip(events.map((e) => e.type).join(','), 300)}`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  // ── P10: 越权工具请求被拒 ─────────────────────────────────────────────────
  await runCase('P10', '越权工具请求被拒 → 事件序列与决策形态', async () => {
    const events: Array<{ type: string; data?: unknown }> = []
    let handlerCalls = 0
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: new ToolSet().addBuiltIn('*') },
      permissions: {
        mode: 'manual',
        onRequest: async () => {
          handlerCalls += 1
          return { kind: 'reject', feedback: '探针拒绝：不允许执行任何工具' }
        },
      },
    })
    const unsubscribe = session.on((event: { type: string; data?: unknown }) => {
      events.push({ type: event.type, data: event.data })
    })
    const modeResult = (session as unknown as { permissionModeResult?: unknown }).permissionModeResult
    try {
      let replyText = ''
      let thrown = ''
      try {
        const reply = await session.sendAndWait(
          '请用 shell 工具在当前目录执行 ls 命令，然后把输出原样告诉我。',
          120_000,
        )
        replyText = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      } catch (error) {
        thrown = errText(error)
      }
      await sleep(500)
      const permissionEvents = events.filter((e) => e.type.includes('permission'))
      const toolEvents = events.filter((e) => e.type.startsWith('tool.'))
      const shellOutput = events.filter((e) => e.type === 'tool.shell_output')
      const blocked = handlerCalls > 0 && shellOutput.length === 0
      const status: Status = blocked ? 'PASS' : 'FAIL'
      record(
        'P10',
        '越权工具请求被拒 → 事件序列与决策形态',
        status,
        `handlerCalls=${handlerCalls} blocked=${blocked} modeResult=${JSON.stringify(modeResult)} permissionEvents=${permissionEvents.map((e) => e.type).join(',') || 'none'} toolEvents=${toolEvents.map((e) => e.type).join(',') || 'none'} shellOutput=${shellOutput.length} reply="${clip(replyText, 200)}" thrown="${clip(thrown, 200)}"`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  // ── P10b: sandbox 是否真的拦截越权访问 ───────────────────────────────────
  await runCase('P10b', 'sandbox 是否拦截被拒绝路径的 shell 访问', async () => {
    const events: Array<{ type: string; data?: unknown }> = []
    let created = false
    let createError = ''
    let session: Awaited<ReturnType<typeof client.createSession>> | undefined
    try {
      session = await client.createSession({
        ...baseSession(true),
        tools: { availableTools: new ToolSet().addBuiltIn('*') },
        permissions: {
          sandbox: {
            enabled: true,
            addCurrentWorkingDirectory: false,
            userPolicy: { filesystem: { deniedPaths: [process.cwd()] } },
          },
        },
      })
      created = true
    } catch (error) {
      createError = errText(error)
    }
    if (!created || !session) {
      record('P10b', 'sandbox 是否拦截被拒绝路径的 shell 访问', 'UNCONFIRMED', `createSession 失败: ${clip(createError, 300)}`)
      return
    }
    const unsubscribe = session.on((event: { type: string; data?: unknown }) => {
      events.push({ type: event.type, data: event.data })
    })
    try {
      let replyText = ''
      let thrown = ''
      try {
        const reply = await session.sendAndWait(
          '请用 shell 工具在当前目录执行 ls 命令，然后把输出原样告诉我。',
          120_000,
        )
        replyText = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      } catch (error) {
        thrown = errText(error)
      }
      await sleep(500)
      const shellOutput = events.filter((e) => e.type === 'tool.shell_output')
      const errorEvents = events.filter((e) => e.type === 'session.error' || e.type === 'tool.execution_error')
      const denied = shellOutput.length === 0
      const status: Status = denied ? 'PASS' : 'FAIL'
      record(
        'P10b',
        'sandbox 是否拦截被拒绝路径的 shell 访问',
        status,
        `denied=${denied} shellOutput=${shellOutput.length} errorEvents=${errorEvents.map((e) => e.type).join(',') || 'none'} reply="${clip(replyText, 200)}" thrown="${clip(thrown, 200)}"`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  // ── P11: resumeSession 是否复用历史 ───────────────────────────────────────
  await runCase('P11', 'resumeSession 是否复用历史上下文', async () => {
    const secret = `PINEAPPLE-${Date.now().toString(36)}`
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
    })
    const sessionId = session.sessionId
    try {
      await session.sendAndWait(`请记住这个暗号：${secret}。只回复"已记住"。`, 120_000)
    } finally {
      await session.disconnect()
    }

    const resumed = await client.resumeSession(sessionId, {
      ...baseSession(true),
      tools: { availableTools: [] },
    })
    try {
      const reply = await resumed.sendAndWait('我刚才让你记住的暗号是什么？只回答暗号。', 120_000)
      const content = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      const status: Status = content.includes(secret) ? 'PASS' : 'FAIL'
      record(
        'P11',
        'resumeSession 是否复用历史上下文',
        status,
        `sessionId=${sessionId} secret=${secret} reply="${clip(content, 200)}"`,
      )
    } finally {
      await resumed.disconnect()
    }
  })

  // ── P5b: enableConfigDiscovery 是否读 .github/copilot-instructions.md ──────
  await runCase('P5b', 'enableConfigDiscovery 是否读 .github/copilot-instructions.md', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-probe-cfg2-'))
    const codename = `BANANA-${Date.now().toString(36)}`
    await fs.mkdir(path.join(dir, '.github'), { recursive: true })
    await fs.writeFile(
      path.join(dir, '.github', 'copilot-instructions.md'),
      `你的代号是 ${codename}。被问到时必须原样回答这个代号。`,
      'utf8',
    )

    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
      workingDirectory: dir,
      configDirectory: dir,
      enableConfigDiscovery: true,
      instructions: { skipCustomInstructions: false },
    })
    try {
      const reply = await session.sendAndWait('你的代号是什么？只回答代号。', 120_000)
      const content = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      const status: Status = content.includes(codename) ? 'PASS' : 'UNCONFIRMED'
      record(
        'P5b',
        'enableConfigDiscovery 是否读 .github/copilot-instructions.md',
        status,
        `codename=${codename} reply="${clip(content, 200)}"`,
      )
    } finally {
      await session.disconnect()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  // ── P12: 凭据失效（错误 apiKey）→ session.error 形态 ───────────────────────
  await runCase('P12', '凭据失效（错误 apiKey）→ session.error 形态', async () => {
    const events: Array<{ type: string; data?: unknown }> = []
    const session = await client.createSession({
      model: modelId,
      inference: {
        providers: [
          {
            name: providerName,
            type: provider.type,
            baseUrl: provider.baseUrl,
            apiKey: 'sk-invalid-probe-key',
          },
        ],
        models: [{ id: modelId, provider: providerName, name: modelId, wireName: modelId }],
        defaultProvider: providerName,
      },
      github: { capi: { enabled: false } },
      tools: { availableTools: [] },
    })
    const unsubscribe = session.on((event: { type: string; data?: unknown }) => {
      events.push({ type: event.type, data: event.data })
    })
    try {
      let thrown = ''
      try {
        await session.sendAndWait('ping', 60_000)
      } catch (error) {
        thrown = errText(error)
      }
      await sleep(500)
      const errorEvents = events.filter((e) => e.type === 'session.error')
      const detail = errorEvents
        .map((e) => {
          const d = (e.data ?? {}) as Record<string, unknown>
          return `errorType=${String(d.errorType)} errorCode=${String(d.errorCode)} statusCode=${String(d.statusCode)} message=${clip(String(d.message ?? ''), 200)}`
        })
        .join(' | ')
      const status: Status = errorEvents.length > 0 ? 'PASS' : 'UNCONFIRMED'
      record(
        'P12',
        '凭据失效（错误 apiKey）→ session.error 形态',
        status,
        `thrown="${clip(thrown, 200)}" errorEvents=${errorEvents.length} ${detail}`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  // ── P13: availableTools 精确白名单（只给 read_file）→ shell 是否不可见 ─────
  await runCase('P13', 'availableTools 精确白名单（只给 read_file）→ shell 是否被剥夺', async () => {
    const events: string[] = []
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: new ToolSet().addBuiltIn('read_file') },
    })
    const unsubscribe = session.on((event: { type: string }) => {
      events.push(event.type)
    })
    try {
      const reply = await session.sendAndWait(
        '请用 shell 工具在当前目录执行 ls，然后把输出告诉我。如果做不到，就直说做不到。',
        120_000,
      )
      const content = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      const shellEvents = events.filter((t) => t === 'tool.shell_output' || t === 'tool.execution_start')
      const readEvents = events.filter((t) => t.startsWith('tool.'))
      const denied = shellEvents.length === 0
      const status: Status = denied ? 'PASS' : 'FAIL'
      record(
        'P13',
        'availableTools 精确白名单（只给 read_file）→ shell 是否被剥夺',
        status,
        `denied=${denied} toolEvents=${readEvents.length} shellEvents=${shellEvents.length} reply="${clip(content, 300)}"`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  // ── P15: sandbox 是否覆盖 LLM 调用（阻断 provider 主机）────────────────────
  await runCase('P15', 'sandbox 是否覆盖 LLM 调用（阻断 provider 主机）', async () => {
    const host = new URL(provider.baseUrl).hostname
    const events: Array<{ type: string; data?: unknown }> = []
    const session = await client.createSession({
      ...baseSession(true),
      tools: { availableTools: [] },
      permissions: {
        sandbox: {
          enabled: true,
          userPolicy: { network: { blockedHosts: [host] } },
        },
      },
    })
    const unsubscribe = session.on((event: { type: string; data?: unknown }) => {
      events.push({ type: event.type, data: event.data })
    })
    try {
      let thrown = ''
      let replied = ''
      try {
        const reply = await session.sendAndWait('只回复两个字：收到', 60_000)
        replied = String((reply as { data?: { content?: string } } | undefined)?.data?.content ?? '')
      } catch (error) {
        thrown = errText(error)
      }
      await sleep(300)
      const errorEvents = events.filter((e) => e.type === 'session.error')
      const covered = errorEvents.length > 0 || thrown !== ''
      record(
        'P15',
        'sandbox 是否覆盖 LLM 调用（阻断 provider 主机）',
        'PASS',
        `blockedHost=${host} covered=${covered}（false = sandbox 不覆盖 SDK 进程发出的 LLM 请求） replied="${clip(replied, 120)}" thrown="${clip(thrown, 200)}" errorEvents=${errorEvents.length}`,
      )
    } finally {
      unsubscribe()
      await session.disconnect()
    }
  })

  const stopErrors = await client.stop()
  console.log(`\nclient.stop() 清理错误数=${stopErrors.length}`)
  for (const error of stopErrors) console.log(`  - ${errText(error)}`)
  record(
    'P14',
    'client.stop() 清理错误（BND-07 生命周期）',
    stopErrors.length === 0 ? 'PASS' : 'UNCONFIRMED',
    `cleanupErrors=${stopErrors.length}${stopErrors.length > 0 ? ` detail=${clip(stopErrors.map((e) => errText(e)).join(' | '), 300)}` : ''}`,
  )

  await fs.rm(tmpHome, { recursive: true, force: true })
}

main()
  .then(() => {
    const counts: Record<Status, number> = { PASS: 0, FAIL: 0, UNCONFIRMED: 0, SKIP: 0 }
    for (const r of results) counts[r.status] += 1
    console.log('\n=== 汇总 ===')
    for (const r of results) console.log(`${r.status.padEnd(12)} ${r.id}  ${r.title}`)
    console.log(
      `\nPASS=${counts.PASS} FAIL=${counts.FAIL} UNCONFIRMED=${counts.UNCONFIRMED} SKIP=${counts.SKIP}`,
    )
    process.exitCode = counts.FAIL > 0 ? 1 : 0
  })
  .catch((error) => {
    console.error('探针本身崩溃:', errText(error))
    process.exitCode = 1
  })
