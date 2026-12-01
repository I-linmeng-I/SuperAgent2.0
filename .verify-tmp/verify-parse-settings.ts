/**
 * 复现 #3：解析兜底 + 设置页首启死锁
 *
 * 覆盖两个中危桶：
 *   A. 解析兜底 / 明显编码缺陷 —— 模型产出非 JSON 时，是否按文档「重试 1 次 → R2」走
 *   B. 可靠性 / 数据一致性 —— 首次初始化（defaultProjectId 为空）能否保存服务商/模型
 *
 * 只读 src/，不改任何源码；所有 fixture 落在 %TEMP%。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { callPlanner } from '../src/agents/planner.js'
import { decideProject } from '../src/agents/router.js'
import { saveSettings } from '../src/panel/settings.js'
import { HarnessError } from '../src/domain/errors.js'
import type { AgentRuntimePort } from '../src/harness/types.js'

const results: string[] = []
function log(s: string): void {
  results.push(s)
  console.log(s)
}

/** 打桩执行层：永远返回非 JSON 文本 */
function makeBadRuntime(text: string): AgentRuntimePort {
  return {
    async run() {
      return { sessionId: 'stub-session', text, elapsedMs: 1 }
    },
  } as unknown as AgentRuntimePort
}

function errType(error: unknown): string {
  if (error instanceof HarnessError) return `HarnessError(code=${error.code})`
  if (error instanceof SyntaxError) return 'SyntaxError'
  if (error instanceof Error) return `${error.constructor.name}: ${error.message}`
  return String(error)
}

async function main(): Promise<void> {
  log('=== A. 解析兜底：模型产出非 JSON ===')

  // ---- [1] callPlanner ----
  log('')
  log('[1] callPlanner 收到非 JSON 产出')
  let plannerError: unknown
  try {
    await callPlanner(makeBadRuntime('这不是 JSON，模型跑偏了'), {
      mode: 'audit_worker',
      projectId: 'p1',
      taskId: 't1',
    })
    log('    未抛错（意外）')
  } catch (error) {
    plannerError = error
    log(`    抛出 → ${errType(error)}`)
  }
  log(
    `    是否 HarnessError: ${plannerError instanceof HarnessError ? '是（符合 docstring）' : '否（违反 docstring）'}`,
  )

  // ---- [2] 复现 worker-report.ts 的重试门 ----
  log('')
  log('[2] 复现 worker-report.ts:344-350 的重试门（if (!(error instanceof HarnessError)) throw error）')
  let calls = 0
  const call = async (): Promise<void> => {
    calls += 1
    await callPlanner(makeBadRuntime('依旧不是 JSON'), {
      mode: 'audit_worker',
      projectId: 'p1',
      taskId: 't1',
    })
  }
  try {
    try {
      await call()
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error
      log('    门内判定为 HarnessError → 触发重试')
      await call()
    }
    log('    未抛错（意外）')
  } catch (error) {
    log(`    最终抛出 → ${errType(error)}`)
  }
  log(`    实际调用次数 = ${calls}（文档要求 2 次：首轮 + 重试 1 次）`)
  log(`    结论：${calls === 1 ? '重试被跳过，解析兜底失效' : '重试生效'}`)

  // ---- [3] decideProject ----
  log('')
  log('[3] decideProject 收到非 JSON 产出')
  let routerError: unknown
  try {
    await decideProject(makeBadRuntime('同样不是 JSON'), { projectId: 'p1' })
    log('    未抛错（意外）')
  } catch (error) {
    routerError = error
    log(`    抛出 → ${errType(error)}`)
  }
  log(`    是否 HarnessError: ${routerError instanceof HarnessError ? '是' : '否'}`)
  log('    注：inbound.ts:393 调用点无任何重试，该错误直接向上冒泡')

  // ---- [4] saveSettings 首启死锁 ----
  log('')
  log('=== B. 设置页首启死锁（defaultProjectId 为空） ===')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-verify3-'))
  log(`    fixture root: ${root}`)

  // 复刻 config/scaffold.ts 写出的初始 config.json
  await fs.writeFile(
    path.join(root, 'config.json'),
    JSON.stringify({ defaultProjectId: '', web: { port: 4400, openBrowser: 'bootstrap' } }, null, 2),
    'utf8',
  )

  log('')
  log('[4] 首次初始化状态下保存「服务商 + 模型」')
  try {
    const result = await saveSettings(root, {
      providers: [{ name: 'my-provider', baseUrl: 'https://api.example.com', apiKey: 'sk-test' }],
      models: [{ id: 'my-model', displayName: 'My Model', provider: 'my-provider' }],
    })
    log(`    保存成功（意外）→ written=${JSON.stringify(result.written)}`)
  } catch (error) {
    log(`    抛出 → ${errType(error)}`)
  }

  log('')
  log('[5] 对照：只保存 sections（不含 providers/models）')
  try {
    const result = await saveSettings(root, {
      sections: { global: { 'web.port': 4401 } },
    })
    log(`    保存成功 → written=${JSON.stringify(result.written)}`)
  } catch (error) {
    log(`    抛出 → ${errType(error)}`)
  }

  // 检查 config.json 是否被写坏
  const after = JSON.parse(await fs.readFile(path.join(root, 'config.json'), 'utf8')) as Record<
    string,
    unknown
  >
  log('')
  log(`[6] 落盘后 config.json: ${JSON.stringify(after)}`)

  await fs.rm(root, { recursive: true, force: true })
  log('')
  log('=== 完 ===')
}

main().catch((error: unknown) => {
  console.error('脚本自身崩溃：', error)
  process.exitCode = 1
})
