/**
 * THK 探针 —— 实测 BYOK 模型是否真的输出 `assistant.reasoning`（思维链）。
 *
 * 背景：长轮进度播报（docs/orchestration.md §9.2.1）想附上「思考链末尾」。
 * SDK 有 `assistant.reasoning` / `assistant.reasoning_delta` 两种事件，
 * 但 BYOK provider 不一定返回思考内容 —— 这条只能实测，不能假设。
 *
 * 走**生产路径**：`buildInference` → `createHarnessClient` → `SessionHandle.on()`，
 * 看到的就是编排层实际会被 `RuntimeRouter` 计入 `progress()` 的那份事件。
 * 与 `reasoning-probe.ts`（测 `reasoningEffort` 档位）不是一回事。
 *
 * 运行：npx tsx tests/live/thinking-probe.ts
 * 指定模型：PROBE_MODEL=<modelId> npx tsx tests/live/thinking-probe.ts
 *
 * 需要真实 BYOK 凭据（`data/config.json`）。不伪造任何结果。
 *
 * 状态语义：
 * - PASS  收到完整推理块（播报可附思考链）
 * - FAIL  没收到（播报降级为「最近工具 + 文本尾部」，功能仍可用）
 */
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec, ModelSpec } from '../../src/harness/types.js'

const PROMPT =
  '请先用 300 字左右列出推理步骤，再回答：为什么分布式系统必须区分「进程崩溃」与「拜占庭故障」？'
const TIMEOUT_MS = 180_000

function clip(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

async function main(): Promise<void> {
  console.log('=== BYOK reasoning 事件实测探针（生产路径） ===\n')

  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const role = project.models.worker
  const preferred = process.env.PROBE_MODEL

  const base = buildInference(config.global, project, ['worker'])
  const spec: InferenceSpec =
    preferred === undefined
      ? base
      : { ...base, models: [{ ...(base.models[0] as ModelSpec), id: preferred }] }

  const cwd = mkdtempSync(path.join(os.tmpdir(), 'thk-'))
  const client = createHarnessClient({
    baseDirectory: path.join(os.homedir(), '.copilot'),
    mode: 'empty',
  })

  console.log(`provider=${role.provider} model=${spec.models[0]?.id} cwd=${cwd}\n`)

  let passed = false
  try {
    const handle = await client.createSession({ availableTools: [], workingDirectory: cwd }, spec)

    let reasoningBlocks = 0
    let reasoningChars = 0
    let lastBlock = ''
    const off = handle.on((event) => {
      if (event.type !== 'reasoning') return
      reasoningBlocks += 1
      reasoningChars += event.text.length
      lastBlock = event.text
    })

    try {
      const result = await handle.send(PROMPT, { timeoutMs: TIMEOUT_MS })
      console.log(`回答: ${clip(result.text ?? '', 200)}`)
      console.log(
        `reasoningBlocks=${reasoningBlocks} reasoningChars=${reasoningChars} ` +
          `toolCalls=${result.toolCallCount} elapsed=${result.elapsedMs}ms`,
      )
      if (reasoningBlocks > 0) {
        console.log(`[PASS] THK-01 收到 ${reasoningBlocks} 个完整推理块，末段: ${clip(lastBlock, 200)}`)
        passed = true
      } else {
        console.log(
          '[FAIL] THK-01 未收到 assistant.reasoning —— 播报将降级为「最近工具 + 文本尾部」，' +
            '功能仍可用，只是没有思考链。',
        )
      }
    } finally {
      off()
      await handle.disconnect().catch(() => undefined)
    }
  } catch (error) {
    console.log(`[FAIL] 探针本轮失败: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await client.stop()
  }

  if (!passed) process.exitCode = 1
}

await main().catch((error: unknown) => {
  console.error(`探针自身失败: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
