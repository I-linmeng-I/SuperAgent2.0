/**
 * 建单开场（含初始化任务）与 `/reset` 的目录 + 常用操作说明；
 * `/status` 末尾一行目录；合并卡冲突块直接写路径。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { BOOTSTRAP_OPENING } from '../../src/flows/bootstrap.js'
import { handleInbound } from '../../src/flows/inbound.js'
import { renderMergeCardBody } from '../../src/flows/render-card.js'
import { withOpeningNotice } from '../../src/flows/worktree-notice.js'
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

const TAIL = '可直接进入查看 / 修改。任务完成后会写回原仓库目录或抛弃；'

function textOf(call: unknown): string {
  const first = Array.isArray(call) ? call[0] : call
  return (first as { text?: string } | undefined)?.text ?? ''
}

describe('WTN 目录提示句', () => {
  it('WTN-03 建单开场（初始化任务）带绝对路径与使用说明，纯文本不露 markdown 标记', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
    })

    await handleInbound(h.deps, msg())

    const opening = h.openedTopics[0]?.initialText ?? ''
    expect(opening).toContain(h.worktree)
    expect(opening).toContain('为了保证独立安全性，本次任务的实际目录：')
    expect(opening).toContain('后续请在本话题内发送消息，向AI继续发送消息。')
    expect(opening).toContain('合并(/submit)')
    expect(opening).toContain('发送合并卡片；点卡片上的「批准合并」后，改动合并回原仓库。合并后临时工作区会保留，任务仍可继续对话。')
    expect(opening).toContain('删除(/delete)')
    expect(opening).toContain('删除并清理临时工作区（不可撤销）。任务彻底结束、无法继续对话。')
    expect(opening).toContain('重开(/reset)')
    expect(opening).toContain('批准合并')
    expect(opening).toContain('web 面板')
    expect(opening).toContain('按钮：合并 / 重开 / 删除')
    expect(opening).not.toContain('结单')
    expect(opening).not.toContain('/force-settle')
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
    expect(card?.title).toBe(BOOTSTRAP_OPENING)
    expect(card?.body).not.toContain('[初始化] 刚接手这个项目')
    expect(card?.body).toContain(h.worktree)
    expect(card?.body).toContain('### 为了保证独立安全性，本次任务的实际目录：')
    expect(card?.body).toContain(`\`${h.worktree}\``)
    expect(card?.body).toContain('/submit')
    expect(card?.body).toContain('改动合并回原仓库')
    expect(card?.body).not.toContain('/force-settle')
    expect(card?.body).not.toContain('结单')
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

  it('WTN-04 `/status` 走状态卡，逐项列表排版，正文末尾只带工作目录', async () => {
    const h = makeInboundHarness({
      decisions: [],
      lastTurn: { turnSeq: 3, createdAt: '2026-12-16T11:10:03+08:00' },
    })

    await handleInbound(h.deps, msg({ text: '/status', taskId: TASK }))

    const card = h.notify.sendStatusCard.mock.calls.at(-1)?.[0] as { text?: string } | undefined
    expect(card?.text).toContain('## [planner] 当前角色')
    expect(card?.text).toContain(
      "* **运行状态**：**<font color='blue'>空闲</font>** `（没有在跑的会话）`",
    )
    expect(card?.text).toContain(
      "* **最近一轮**：**<font color='blue'>第 3 轮</font>** **user**・`2026-12-16T11:10:03+08:00`",
    )
    expect(card?.text).toContain(`\n\n临时工作目录：\`${h.worktree}\``)
    expect(card?.text).not.toContain(TAIL)
    expect(h.notify.sendText).not.toHaveBeenCalled()
  })

  it('WTN-05 `/reset` 回执走与建单开场同规格的卡片', async () => {
    const h = makeInboundHarness({ decisions: [] })

    await handleInbound(h.deps, msg({ text: '/reset', taskId: TASK }))

    const card = h.notify.sendWorktreeCard.mock.calls.at(-1)?.[0] as { title: string; body: string }
    expect(card.title).toBe('已重开（plain）。新会话已建立。')
    expect(card.body).not.toContain('已重开')
    expect(card.body).toContain(`\`${h.worktree}\``)
    expect(card.body).toContain('后续请在本话题内发送消息')
    expect(h.notify.sendText).not.toHaveBeenCalled()
  })

  it('WTN-06 `/undo` 回退结果只给结论与重发，不再带路径', async () => {
    const h = makeInboundHarness({ decisions: [] })

    await handleInbound(h.deps, msg({ text: '/undo', taskId: TASK }))

    const stop = h.notify.sendText.mock.calls
      .map((call) => textOf(call))
      .find((text) => text.includes('已中止'))
    expect(stop).toBeDefined()
    expect(stop).not.toContain(h.worktree)
  })

  it('WTN-07 合并卡冲突块直接写出路径', () => {
    const body = renderMergeCardBody({
      taskId: TASK,
      conflictFiles: ['src/a.ts'],
      worktreePath: 'D:\\repo\\.worktrees\\p1\\t1',
    })
    expect(body).toContain('D:\\repo\\.worktrees\\p1\\t1')
    expect(body).toContain('请点击「批准合并」让工人先自动修复')
  })

  it('WTN-08 没有冲突时卡片不出现路径（不制造噪音）', () => {
    const body = renderMergeCardBody({ taskId: TASK, worktreePath: '/tmp/wt' })
    expect(body).not.toContain('/tmp/wt')
  })
})
