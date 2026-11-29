/**
 * SessionSpec 字段二分探针：找出哪个字段让 coding-agent 会话「看不到用户消息」。
 *
 * 运行：npx tsx tests/live/spec-bisect-probe.ts
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec, SessionSpec } from '../../src/harness/types.js'

const WORKTREE = 'D:/SourceCode/SuperAgent2.0/.worktrees/default-assistant/t-mx00u7mw-001'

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

const cases: Array<{ label: string; spec: SessionSpec }> = [
  { label: 'A-base', spec: { workingDirectory: WORKTREE } },
  { label: 'B+permission', spec: { workingDirectory: WORKTREE, permissionMode: 'assisted' } },
  { label: 'C+track', spec: { workingDirectory: WORKTREE, trackFileChanges: true } },
  {
    label: 'D+discovery',
    spec: { workingDirectory: WORKTREE, enableConfigDiscovery: true, skipCustomInstructions: false },
  },
]

async function main(): Promise<void> {
  const { inference, model } = byok()
  console.log(`model=${model}\n`)

  for (const item of cases) {
    const client = createHarnessClient({ baseDirectory: join(homedir(), '.copilot'), mode: 'coding-agent' })
    const session = await client.createSession({ ...item.spec, model }, inference)
    try {
      const canary = `CANARY-${Math.random().toString(36).slice(2, 8)}`
      const result = await session.send(`请原样回复这串字符，不要做别的事：${canary}`, {
        timeoutMs: 120_000,
      })
      const echoed = (result.text ?? '').includes(canary)
      console.log(
        `[${item.label}] echoed=${String(echoed)} elapsed=${result.elapsedMs}ms text=${JSON.stringify((result.text ?? '').slice(0, 120))}`,
      )
    } catch (error) {
      console.log(`[${item.label}] ERROR ${String(error)}`)
    } finally {
      await session.disconnect()
      await client.stop()
    }
  }
}

void main().catch((error: unknown) => {
  console.error('探针失败：', error)
  process.exitCode = 1
})
