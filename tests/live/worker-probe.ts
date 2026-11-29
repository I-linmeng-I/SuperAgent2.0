/**
 * 工人会话探针：复现 `runWorkerRound` 的真实调用，打印事件与结果。
 *
 * 目的：区分「工人会话建不起来」「轮次超时」「模型只调工具不产文本」三种空产出。
 *
 * 运行：npx tsx tests/live/worker-probe.ts
 * 可选：WORKTREE=... PROMPT=... 覆盖默认值
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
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
    // 默认取最后一个：config 里常把可用模型排在后面（deepseek-pro 会返回「暂不可用」）
    const model = process.env.PROBE_MODEL ?? ids.at(-1)
    if (!model) continue
    return {
      inference: {
        providers: [{ name, type: (cfg.type ?? 'openai') as 'openai', baseUrl: cfg.baseUrl, apiKey: cfg.apiKey }],
        models: [{ id: model, provider: name }],
        defaultProvider: name,
      },
      model,
    }
  }
  throw new Error('no usable provider in data/config.json')
}

async function main(): Promise<void> {
  const { inference, model } = byok()
  const worktree = process.env.WORKTREE ?? 'D:/SourceCode/SuperAgent2.0/.worktrees/default-assistant/t-mx00u7mw-001'
  const prompt =
    process.env.PROMPT ?? '在当前工作目录新建 hello.txt，内容只写 hello。完成后一句话说明你改了哪些文件。'

  console.log(`worktree=${worktree}`)
  console.log(`model=${model}\n`)

  const client = createHarnessClient({ baseDirectory: join(homedir(), '.copilot'), mode: 'coding-agent' })
  const spec = compileSessionSpec({
    role: 'worker',
    cwd: { projectRoot: 'D:/SourceCode/SuperAgent2.0/data/projects', worktreeRoot: worktree },
  })
  console.log('SessionSpec =', JSON.stringify(spec))

  const session = await client.createSession({ ...spec, model }, inference)
  const events: string[] = []
  session.on((event) => {
    events.push(`${event.type}${event.type === 'tool-call' ? `:${event.name}` : ''}${event.type === 'error' ? `:${event.message}` : ''}`)
  })

  console.log('--- 发送 ---')
  const result = await session.send(prompt, { timeoutMs: 180_000 })
  console.log('--- 结果 ---')
  console.log('text =', JSON.stringify(result.text))
  console.log('timedOut =', result.timedOut, 'toolCalls =', result.toolCallCount, 'elapsedMs =', result.elapsedMs)
  console.log('events =', events.join(', ') || '(none)')

  const points = await session.listRewindPoints()
  console.log('rewindPoints =', points.points.length, 'reason =', points.unavailableReason ?? '-')

  await session.disconnect()
  await client.stop()
}

void main().catch((error: unknown) => {
  console.error('探针失败：', error)
  process.exitCode = 1
})
