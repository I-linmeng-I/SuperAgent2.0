/**
 * 「本次任务的实际目录」提示句：不另发消息，只把现有文案尾部补上。
 *
 * 建单开场（含初始化）、`/reset`、`/status`、`/stop`、`/force-settle` 失败回执、
 * 合并冲突播报与合并卡冲突块，都要把 worktree 绝对路径摆给用户 —— 用户要能直接
 * 进去看 / 改（各 harness 原生就支持边跑边改，这里不为它加特殊防护）。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import { renderMergeCardBody } from '../../src/flows/render-card.js'
import {
  withOpeningNotice,
  withWorktreeNotice,
  worktreeNotice,
} from '../../src/flows/worktree-notice.js'
import { PROJECT, TASK, decisionFixture, makeInboundHarness } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '帮我做个网页版五子棋',
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    ...over,
  }
}

const HEAD = '为了保证安全性，本次任务的实际目录：'
const TAIL = '可直接进入查看 / 修改。任务完成后会写回原仓库目录或抛弃；'

function textOf(call: unknown): string {
  const first = Array.isArray(call) ? call[0] : call
  return (first as { text?: string } | undefined)?.text ?? ''
}

describe('WTN 目录提示句', () => {
  it('WTN-01 markdown 形态给路径加反引号，纯文本形态不加', () => {
    const path = 'D:\\repo\\.worktrees\\p1\\t1'
    expect(worktreeNotice(path)).toContain(`\`${path}\``)
    expect(worktreeNotice(path, { markdown: false })).not.toContain('`')
    expect(worktreeNotice(path)).toContain(HEAD)
    expect(worktreeNotice(path)).toContain(TAIL)
  })

  it('WTN-02 withWorktreeNotice 只追加、不替换原文案', () => {
    const merged = withWorktreeNotice('已重开（soft）。新会话已建立。', '/tmp/wt')
    expect(merged.startsWith('已重开（soft）。新会话已建立。')).toBe(true)
    expect(merged).toContain('/tmp/wt')
    expect(withWorktreeNotice('', '/tmp/wt')).toBe(worktreeNotice('/tmp/wt'))
  })

  it('WTN-03 建单开场（初始化任务）带绝对路径与使用说明，纯文本不露 markdown 标记', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
    })

    await handleInbound(h.deps, msg())

    const opening = h.openedTopics[0]?.initialText ?? ''
    expect(opening).toContain(h.worktree)
    expect(opening).toContain('为了保证独立安全性，本次任务的实际目录：')
    expect(opening).toContain('后续请在本话题内发送消息，向AI继续发送消息。')
    expect(opening).toContain('结单(/force-settle)')
    expect(opening).toContain('驳回(/reject)')
    expect(opening).toContain('重开(/reset)')
    expect(opening).toContain('批准合并')
    expect(opening).toContain('web 面板')
    expect(opening).not.toContain('`')
    expect(opening).not.toContain('**')
    expect(opening).not.toContain('###')
  })

  it('WTN-09 建单开场卡片带「打开工作目录」按钮，路径按 markdown 形态加反引号', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
    })

    await handleInbound(h.deps, msg())

    const card = h.openedTopics[0]?.initialCard
    expect(card?.taskId).toBe(h.openedTopics[0]?.taskId)
    expect(card?.projectId).toBe(PROJECT)
    expect(card?.body).toContain(h.worktree)
    expect(card?.body).toContain('### 为了保证独立安全性，本次任务的实际目录：')
    expect(card?.body).toContain(`\`${h.worktree}\``)
    expect(card?.body).toContain('/force-settle')
    expect(card?.body).toContain('**合并回原仓库**')
    expect(card?.buttons).toEqual([
      { action: 'open-worktree', label: '📂 打开工作目录', type: 'default' },
    ])
  })

  it('WTN-10 withOpeningNotice：markdown 形态带装饰，纯文本形态去掉全部 markdown 标记', () => {
    const path = '/tmp/wt'
    const md = withOpeningNotice('', path)
    expect(md).toContain(`\`${path}\``)
    expect(md).toContain('###')
    expect(md).toContain('**')

    const plain = withOpeningNotice('', path, { markdown: false })
    expect(plain).toContain(path)
    expect(plain).toContain('（在话题内发送对应括号内指令触发）')
    expect(plain).toContain('批准合并')
    expect(plain).not.toContain('`')
    expect(plain).not.toContain('**')
    expect(plain).not.toContain('###')
  })

  it('WTN-04 `/status` 尾部带路径', async () => {
    const h = makeInboundHarness({ decisions: [] })

    await handleInbound(h.deps, msg({ text: '/status', taskId: TASK }))

    const text = textOf(h.notify.sendText.mock.calls.at(-1))
    expect(text).toContain(h.worktree)
    expect(text).toContain(TAIL)
  })

  it('WTN-05 `/reset` 回执尾部带路径', async () => {
    const h = makeInboundHarness({ decisions: [] })

    await handleInbound(h.deps, msg({ text: '/reset', taskId: TASK }))

    const text = textOf(h.notify.sendText.mock.calls.at(-1))
    expect(text).toContain('已重开')
    expect(text).toContain(h.worktree)
  })

  it('WTN-06 `/stop` 回退结果尾部带路径', async () => {
    const h = makeInboundHarness({ decisions: [] })

    await handleInbound(h.deps, msg({ text: '/stop', taskId: TASK }))

    const stop = h.notify.sendText.mock.calls
      .map((call) => textOf(call))
      .find((text) => text.includes('已中止'))
    expect(stop).toBeDefined()
    expect(stop).toContain(h.worktree)
  })

  it('WTN-07 合并卡冲突块直接写出路径', () => {
    const body = renderMergeCardBody({
      taskId: TASK,
      conflictFiles: ['src/a.ts'],
      worktreePath: 'D:\\repo\\.worktrees\\p1\\t1',
    })
    expect(body).toContain('D:\\repo\\.worktrees\\p1\\t1')
    expect(body).toContain('需在 任务工作区 内解决')
  })

  it('WTN-08 没有冲突时卡片不出现路径（不制造噪音）', () => {
    const body = renderMergeCardBody({ taskId: TASK, worktreePath: '/tmp/wt' })
    expect(body).not.toContain('/tmp/wt')
  })
})
