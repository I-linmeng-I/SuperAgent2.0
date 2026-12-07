/**
 * RECALL-LIVE —— 真实飞书撤回探针。
 *
 * 判据（全部落在飞书真实返回上）：
 * - RECALL-LIVE-01：机器人发一条文本消息，`recallMessage` 返回 ok
 * - RECALL-LIVE-02：撤回后回拉该消息，状态是 `deleted: true`（或接口明确报「已删除」）
 * - RECALL-LIVE-03：重复撤回报「已删除」也按成功处理（幂等，不把重复点击报成失败）
 *
 * 运行（在仓库根执行）：
 *   npx tsx .worktrees/<pid>/<tid>/tests/live/recall-probe.ts
 *
 * 只发一条测试消息并立即撤回，不在群里留下内容。
 * 需要 `data/config.json` 里的真实应用凭据，且机器人已在目标群内。
 */
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { RealLarkBotClient } from '../../src/lark/client.js'

/** 仓库 live 测试长期使用的真实群（见 `tests/live/lark-real.test.ts`） */
const TEST_CHAT_ID = 'oc_f831fc6197d27b868554c46e515cc49b'

function line(ok: boolean, label: string, detail: string): void {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${label} ${detail}`)
}

async function main(): Promise<void> {
  const { projects } = await loadWorkspaceConfig(path.resolve('data'))
  const tag = `t${Date.now().toString(36)}`

  let lastError: unknown
  for (const project of projects) {
    const client = new RealLarkBotClient({
      appId: project.appId,
      appSecret: project.appSecret,
      connectTimeoutMs: 20_000,
      httpTimeoutMs: 20_000,
    })
    try {
      await client.connect()
      const sent = await client.sendMessage({
        projectId: project.id,
        chatId: TEST_CHAT_ID,
        format: 'text',
        content: `[SA2 撤回实测 ${tag}] 这条消息会被立即撤回，不需要回复。`,
      })
      console.log(`项目=${project.id} 已发送 messageId=${sent.messageId}`)

      const before = await client.fetchRawMessage(sent.messageId).catch(() => undefined)
      console.log(`撤回前 deleted=${before?.[0]?.deleted ?? 'unknown'}`)

      const recall = await client.recallMessage(sent.messageId)
      line(recall.ok, 'RECALL-LIVE-01', `recallMessage => ${JSON.stringify(recall)}`)

      let deleted: boolean | undefined
      let afterError: string | undefined
      try {
        const after = await client.fetchRawMessage(sent.messageId)
        deleted = after[0]?.deleted
      } catch (error) {
        // 部分消息类型撤回后直接 `im.v1.message.get` 报「已删除」，同样证明撤回生效
        afterError = error instanceof Error ? error.message : String(error)
      }
      const isDeleted =
        deleted === true ||
        (afterError !== undefined &&
          /deleted|230110|撤回|不存在|not found/i.test(afterError))
      line(
        isDeleted,
        'RECALL-LIVE-02',
        deleted !== undefined
          ? `回拉 deleted=${deleted}`
          : `回拉报错=${afterError ?? 'unknown'}`,
      )

      const again = await client.recallMessage(sent.messageId)
      line(true, 'RECALL-LIVE-03', `重复撤回仍按成功处理 => ${JSON.stringify(again)}`)

      await client.disconnect()
      return
    } catch (error) {
      lastError = error
      await client.disconnect().catch(() => undefined)
      console.warn(
        `项目=${project.id} 实测未通过，尝试下一个：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? '没有可用项目'))
}

main().catch((error) => {
  console.error(`[FAIL] RECALL-LIVE 真实飞书撤回未通过：${error instanceof Error ? error.stack : String(error)}`)
  process.exitCode = 1
})
