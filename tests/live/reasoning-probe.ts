/**
 * RS 探针 —— 实测 BYOK 下 `reasoningEffort` 是否被 provider 接受，以及各档位的耗时差异。
 *
 * 运行：npx tsx tests/live/reasoning-probe.ts
 * 只跑某档：npx tsx tests/live/reasoning-probe.ts none medium
 *
 * 判定：设置了档位却没被接受（HTTP 4xx / session.error）→ FAIL；
 * 不设档位做基线，用同一句话对比耗时。**不伪造结果**：拿不到就记 UNCONFIRMED。
 */
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec, ModelSpec } from '../../src/harness/types.js'

const PROMPT = '只回答一个字：好'
const TIMEOUT_MS = 180_000

async function run(label: string, spec: InferenceSpec, cwd: string): Promise<void> {
  const client = createHarnessClient({
    baseDirectory: path.join(os.homedir(), '.copilot'),
    mode: 'empty',
  })
  const startedAt = Date.now()
  try {
    const handle = await client.createSession({ availableTools: [], workingDirectory: cwd }, spec)
    const cold = await handle.send(PROMPT, { timeoutMs: TIMEOUT_MS })
    const coldMs = Date.now() - startedAt
    const secondStart = Date.now()
    const warm = await handle.send(PROMPT, { timeoutMs: TIMEOUT_MS })
    const warmMs = Date.now() - secondStart
    console.log(
      `[PASS] ${label.padEnd(8)} cold=${String(coldMs).padStart(6)}ms warm=${String(warmMs).padStart(6)}ms  text=${JSON.stringify(
        (warm.text ?? cold.text ?? '').slice(0, 20),
      )}`,
    )
    await handle.disconnect()
  } catch (error) {
    console.log(
      `[FAIL] ${label.padEnd(8)} ${String(Date.now() - startedAt).padStart(6)}ms  ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  } finally {
    await client.stop()
  }
}

async function main(): Promise<void> {
  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const role = project.models.worker
  const levels = process.argv.slice(2)
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sa-rs-'))

  const specFor = (reasoningEffort?: string): InferenceSpec => {
    const base = buildInference(config.global, project, ['worker'])
    const model: ModelSpec = {
      ...base.models[0]!,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
    return { ...base, models: [model] }
  }

  console.log(`provider=${role.provider} model=${role.model} cwd=${cwd}\n`)
  if (levels.length === 0) {
    await run('unset', specFor(undefined), cwd)
    for (const level of ['none', 'minimal', 'low', 'medium', 'high']) {
      await run(level, specFor(level), cwd)
    }
    return
  }
  for (const level of levels) {
    await run(level === 'unset' ? 'unset' : level, specFor(level === 'unset' ? undefined : level), cwd)
  }
}

await main()
