/**
 * LIVE-10 真卡片投递探针：把合并审批卡真的发到飞书，用肉眼验收排版。
 *
 * 只做两件事：
 *   1. 列出这个 Bot 所在的所有群（用户那边看不到 chatId，由这里代查）
 *   2. 往指定 chat 发两张卡（无冲突形态 / 有冲突形态），带 `--topic` 时新开一个话题
 *
 * 不使用 `OutboundHandler.sendMergeCard`：那条路要求「任务↔话题」绑定里同时有
 * `chatId` 与 `rootMessageId`，本探针没有绑定，直接用底层 channel 投递。
 *
 * 运行：
 *   npx tsx tests/live/merge-card-send.ts                    # 只列群
 *   npx tsx tests/live/merge-card-send.ts --chat oc_xxx      # 发两张卡
 *   npx tsx tests/live/merge-card-send.ts --chat oc_xxx --topic
 */

import { readFile } from 'node:fs/promises'
import { createLarkChannel } from '@larksuite/channel'
import { buildMergeCard } from '../../src/lark/outbound.js'
import { renderMergeCardBody } from '../../src/flows/render-card.js'
import type { FileChangeStat } from '../../src/git/index.js'
import type { GateOutcome } from '../../src/flows/gate.js'

const PROJECT_FILE = 'data/projects/default-assistant/project.json'

interface Credentials {
  appId: string
  appSecret: string
}

async function credentials(): Promise<Credentials> {
  const raw = JSON.parse(await readFile(PROJECT_FILE, 'utf8')) as Partial<Credentials>
  if (!raw.appId || !raw.appSecret) {
    throw new Error(`${PROJECT_FILE} 缺少 appId / appSecret`)
  }
  return { appId: raw.appId, appSecret: raw.appSecret }
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : ''
}

const CREATED_FILES: FileChangeStat[] = [
  { path: 'src/util/average.ts', insertions: 24, deletions: 0, binary: false },
  { path: 'src/util/sum.ts', insertions: 0, deletions: 3, binary: false },
  { path: 'tests/util/average.test.ts', insertions: 41, deletions: 0, binary: false },
  { path: 'assets/logo.png', insertions: 0, deletions: 0, binary: true },
]

const FILE_SUMMARIES = new Map<string, string>([
  ['src/util/average.ts', '新增 average()，对空数组返回 0，非数字元素直接抛 TypeError'],
  ['tests/util/average.test.ts', '覆盖空数组、单元素、含非数字元素三条分支'],
  ['assets/logo.png', '替换为透明底版本'],
])

const GATES: GateOutcome[] = [
  {
    id: 'g1',
    type: 'file_exists',
    ok: true,
    path: 'src/util/average.ts',
  },
  {
    id: 'g2',
    type: 'command_pass',
    ok: true,
    command: 'node -e check-average',
    exitCode: 0,
    outputTail: 'average([])=0 / average([1,2,3])=2',
  },
]

const GATES_FAIL: GateOutcome[] = [
  {
    id: 'g1',
    type: 'file_exists',
    ok: true,
    path: 'src/util/average.ts',
  },
  {
    id: 'g2',
    type: 'command_pass',
    ok: false,
    command: 'npm run lint',
    exitCode: 2,
    outputTail: [
      '> superagent@0.0.1 lint',
      '> eslint src --ext .ts',
      '',
      'src/util/average.ts',
      '  12:7  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
      '',
      '✖ 1 problem (1 error, 0 warnings)',
    ].join('\n'),
  },
]

async function main(): Promise<void> {
  const { appId, appSecret } = await credentials()
  const channel = createLarkChannel({
    appId,
    appSecret,
    source: 'superagent-2.0-probe',
    policy: { dmMode: 'open', requireMention: false, respondToMentionAll: false },
    safety: { chatQueue: { enabled: false } },
    keepalive: { enabled: false },
  })

  const chatArg = arg('chat')
  if (chatArg === undefined) {
    const resp = await channel.rawClient.im.v1.chat.list({
      params: { page_size: 100 },
    })
    if (resp.code !== undefined && resp.code !== 0) {
      throw new Error(`im.v1.chat.list failed: code=${resp.code} msg=${resp.msg ?? ''}`)
    }
    const items = resp.data?.items ?? []
    console.log(`BOT=${appId} 所在群数=${items.length}`)
    for (const item of items) {
      const name = item.name ?? '(无名)'
      console.log(`- chat_id=${item.chat_id} name=${name} mode=${item.chat_mode ?? '?'} type=${item.chat_type ?? '?'}`)
    }
    console.log('（拿到 chat_id 后加 --chat oc_xxx 发卡）')
    return
  }

  if (!chatArg) throw new Error('--chat 需要一个 chat_id')
  const asTopic = process.argv.includes('--topic')

  const noConflictBody = renderMergeCardBody({
    taskId: 'T-20261201-07',
    changedFiles: CREATED_FILES,
    fileSummaries: FILE_SUMMARIES,
    gates: GATES,
    summary: '给 `util` 补上 `average()`，空数组安全；顺带补了单测与图标资源。',
  })

  const conflictBody = renderMergeCardBody({
    taskId: 'T-20261201-08',
    conflictFiles: ['src/util/average.ts', 'tests/util/average.test.ts'],
    changedFiles: CREATED_FILES,
    fileSummaries: FILE_SUMMARIES,
    gates: GATES_FAIL,
    conflictNotes:
      '与 main 上的 `average()` 重名。保留了本分支的签名（空数组返回 0），把 main 上的 JSDoc 合并进来，未删除任何一行原有逻辑。',
    summary: '同上，但需要人工在 worktree 内复核冲突处理。',
  })

  const cards = [
    {
      label: 'A 无冲突',
      input: {
        projectId: 'default-assistant',
        taskId: 'T-20261201-07',
        title: '任务 T-20261201-07 待合并修改',
        body: noConflictBody,
      },
    },
    {
      label: 'B 有冲突',
      input: {
        projectId: 'default-assistant',
        taskId: 'T-20261201-08',
        title: '任务 T-20261201-08 待合并修改',
        body: conflictBody,
        tone: 'warning' as const,
      },
    },
  ]

  let replyTo: string | undefined
  for (const card of cards) {
    const payload = buildMergeCard(card.input)
    const sendOpts = replyTo && asTopic ? { replyTo, replyInThread: true } : undefined
    const res = await channel.send(chatArg, { card: payload }, sendOpts)
    console.log(`[${card.label}] message_id=${res.messageId}${sendOpts ? ' (话题内)' : ''}`)
    console.log(`--- body ---\n${card.input.body}\n--- end ---`)
    if (!replyTo) replyTo = res.messageId
  }
}

main().then(
  () => {
    console.log('结果：投递完成')
  },
  (err: unknown) => {
    console.error(`失败：${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  },
)
