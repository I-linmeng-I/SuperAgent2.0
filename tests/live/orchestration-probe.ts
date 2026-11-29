/**
 * LIVE-08 探针：`resumeSession` 指向已删磁盘会话时是否可判定失败。
 *
 * 为什么必须真机：`agent-runtime/router` 在 resume 失败时重建会话并写
 * 「会话丢失重建」流水（docs/orchestration.md §3.4 规则 2）。若 SDK 在这种情况下
 * **静默成功**（返回一个空会话），这条规则会永远不触发，而钩子会悄悄丢掉历史。
 *
 * 运行：npx tsx tests/live/orchestration-probe.ts
 * 退出码非 0 表示 FAIL。
 *
 * 约束：真实飞书 Bot 与本探针无关，但**同一 App 只能一条长连接**，此处不碰 lark。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec, SessionSpec } from '../../src/harness/types.js'

type Status = 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'SKIP'

const results: Array<{ id: string; status: Status; evidence: string }> = []

function record(id: string, status: Status, evidence: string): void {
  results.push({ id, status, evidence })
  console.log(`[${status}] ${id}  ${evidence}`)
}

function errText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${error.name}: ${error.message}${code !== undefined ? ` (code=${String(code)})` : ''}`
  }
  return String(error)
}

/** 从 data/config.json 取第一个可用 provider 与其首个模型（与 sdk-probe 同源） */
function byok(): { inference: InferenceSpec; model: string } {
  const raw = JSON.parse(readFileSync('data/config.json', 'utf8')) as {
    providers?: Record<
      string,
      { baseUrl?: string; type?: string; apiKey?: string; models?: unknown }
    >
  }
  const providers = raw.providers ?? {}
  for (const [name, cfg] of Object.entries(providers)) {
    if (!cfg?.baseUrl || !cfg.apiKey) continue
    const models = Array.isArray(cfg.models)
      ? cfg.models.filter((m): m is string => typeof m === 'string')
      : Object.keys((cfg.models ?? {}) as Record<string, unknown>)
    const model = models[0]
    if (!model) continue
    return {
      inference: {
        providers: [
          {
            name,
            type: (cfg.type ?? 'openai') as 'openai',
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
          },
        ],
        models: [{ id: model, provider: name }],
        defaultProvider: name,
      },
      model,
    }
  }
  throw new Error('data/config.json 里没有可用的 provider（需要 baseUrl + apiKey + models）')
}

async function main(): Promise<void> {
  console.log('=== 编排层真机探针（LIVE-08）===\n')

  const { inference, model } = byok()
  const home = mkdtempSync(join(tmpdir(), 'sa2-live08-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'sa2-live08-cwd-'))
  const client = createHarnessClient({ baseDirectory: home, mode: 'empty' })

  const sessionId = `sess_live08_${Date.now()}`
  const spec: SessionSpec = {
    sessionId,
    model,
    workingDirectory: cwd,
    availableTools: [],
    skipCustomInstructions: true,
    enableConfigDiscovery: false,
    permissionMode: 'assisted',
  }

  try {
    const handle = await client.createSession(spec, inference)
    await handle.send('只回复两个字：可用', { timeoutMs: 90_000 })
    await handle.disconnect()

    // 断开并删除磁盘数据，模拟「会话被清理 / 换了机器 / 手工删除」
    await client.deleteSession(sessionId)

    try {
      const resumed = await client.resumeSession(sessionId, spec, inference)
      // 静默成功 = 规则 2 永远不会触发，必须判 FAIL
      record('LIVE-08', 'FAIL', `resume 已删会话仍成功，sessionId=${resumed.sessionId}`)
      await resumed.disconnect()
    } catch (error) {
      record('LIVE-08', 'PASS', `resume 已删会话按预期抛错 → ${errText(error)}`)
    }
  } catch (error) {
    record('LIVE-08', 'UNCONFIRMED', `前置步骤失败（模型/网络）：${errText(error)}`)
  } finally {
    const stopErrors = await client.stop()
    if (stopErrors.length > 0) {
      console.log(`stop 清理错误 ${stopErrors.length} 条：${stopErrors.map(errText).join('; ')}`)
    }
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }

  const failed = results.filter((r) => r.status === 'FAIL')
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length > 0 ? 1 : 0)
}

void main()
