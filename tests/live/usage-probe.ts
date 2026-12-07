/**
 * CTX 探针 —— 实测执行层是否真的上报 `session.usage_info`（上下文占用）。
 *
 * 背景：播报卡末尾要显示「已用 / 上限 / 百分比 / 剩余」，数字只认执行层上报，
 * 不按字数估算（docs/orchestration.md §5）。SDK 有该事件，但 **BYOK 自定义
 * provider 会不会真发，只能实测**。
 *
 * 走**生产路径**：`buildInference` → `createHarnessClient` → `SessionHandle.send()`，
 * 断言的就是 `runWorkerRound` 拿到的 `contextUsage`。
 *
 * 运行（在仓库根执行，`data/config.json` 放真实 BYOK 凭据）：
 *   npx tsx .worktrees/<project>/<task>/tests/live/usage-probe.ts
 *
 * 状态语义：
 * - PASS 收到用量（播报卡显示真实占用）
 * - FAIL 没收到（卡片不显示该节，不显示假数字）
 */
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { renderContextUsageLine } from '../../src/flows/render-card.js'

const PROMPT = '用一句话回答：1+1 等于几？'
const TIMEOUT_MS = 120_000

async function main(): Promise<void> {
  console.log('=== BYOK 上下文占用上报实测探针（生产路径） ===\n')

  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const inference = buildInference(config.global, project, ['worker'])
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'ctx-'))
  const client = createHarnessClient({
    baseDirectory: path.join(os.homedir(), '.copilot'),
    mode: 'empty',
  })

  console.log(`model=${inference.models[0]?.id} cwd=${cwd}\n`)

  let passed = false
  try {
    const handle = await client.createSession(
      { availableTools: [], workingDirectory: cwd },
      inference,
    )
    try {
      const result = await handle.send(PROMPT, { timeoutMs: TIMEOUT_MS })
      const usage = result.contextUsage
      console.log(`回答: ${(result.text ?? '').replace(/\s+/g, ' ').slice(0, 120)}`)
      if (usage === undefined) {
        console.log(
          '[FAIL] CTX-01 未收到 session.usage_info —— 播报卡不会显示上下文余量（不显示假数字）。',
        )
      } else {
        console.log(`usage=${JSON.stringify(usage)}`)
        console.log(`卡片行: ${renderContextUsageLine(usage) ?? '(上限非法，未渲染)'}`)
        const ok =
          Number.isFinite(usage.tokens) && usage.tokens > 0 && Number.isFinite(usage.limit) && usage.limit > 0
        if (ok) {
          console.log('[PASS] CTX-01 执行层上报了真实占用与窗口上限。')
          passed = true
        } else {
          console.log('[FAIL] CTX-01 收到了事件但数字不可用。')
        }
      }
    } finally {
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
