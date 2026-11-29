/**
 * 提示词是否真的送达探针：用 canary 字符串验证 coding-agent 模式下 send 的 prompt 是否到达模型。
 *
 * 运行：npx tsx tests/live/prompt-delivery-probe.ts
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec } from '../../src/harness/types.js'

function byok(): { inference: InferenceSpec; model: string } {
  const raw = JSON.parse(readFileSync('data/config.json', 'utf8')) as {
    providers?: Record<string, { baseUrl?: string; type?: string; apiKey?: string; models?: unknown }>
  }
  for (const [name, cfg] of Object.entries(raw.providers ?? {})) {
    if (!cfg?.baseUrl || !cfg.apiKey) continue
    const ids = Array.isArray(cfg.models)
      ? cfg.models.filter((m): m is string => typeof m === 'string')
      : Object.keys((cfg.models ?? {}) as Record<string, unknown>)
    const model = process.env.PROBE_MODEL ?? ids.at(-1)
    if (!model) continue
    return {
      inference: {
        providers: [
          { name, type: (cfg.type ?? 'openai') as 'openai', baseUrl: cfg.baseUrl, apiKey: cfg.apiKey },
        ],
        models: [{ id: model, provider: name }],
        defaultProvider: name,
      },
      model,
    }
  }
  throw new Error('no usable provider')
}

async function runCase(mode: 'empty' | 'coding-agent', label: string): Promise<void> {
  const { inference, model } = byok()
  const client = createHarnessClient({ baseDirectory: join(homedir(), '.copilot'), mode })
  const spec =
    mode === 'empty'
      ? { workingDirectory: 'D:/SourceCode/SuperAgent2.0/.worktrees/default-assistant/t-mx00u7mw-001', availableTools: [] as string[], skipCustomInstructions: true }
      : { workingDirectory: 'D:/SourceCode/SuperAgent2.0/.worktrees/default-assistant/t-mx00u7mw-001', skipCustomInstructions: false }

  const session = await client.createSession({ ...spec, model }, inference)
  try {
    const canary = `CANARY-${Math.random().toString(36).slice(2, 8)}`
    const result = await session.send(
      `请原样回复这串字符，不要做别的事：${canary}`,
      { timeoutMs: 120_000 },
    )
    const echoed = (result.text ?? '').includes(canary)
    console.log(`[${label}] echoed=${String(echoed)} timedOut=${String(result.timedOut)} elapsed=${result.elapsedMs}ms`)
    console.log(`[${label}] text=${JSON.stringify((result.text ?? '').slice(0, 200))}`)
  } finally {
    await session.disconnect()
    await client.stop()
  }
}

async function main(): Promise<void> {
  await runCase('empty', 'empty')
  await runCase('coding-agent', 'coding-agent')
}

void main().catch((error: unknown) => {
  console.error('探针失败：', error)
  process.exitCode = 1
})
