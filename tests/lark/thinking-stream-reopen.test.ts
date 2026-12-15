/**
 * THINK-REOPEN-01..03：思考卡流式模式过期（飞书 300309）后的兜底。
 *
 * 飞书流式模式静默关闭后**不可恢复**，只能换卡。覆盖：
 *   - 撞到 300309 时撤回旧卡、建新卡，并把已写段落按原顺序搬回去；
 *   - 搬回后继续可写（思考链不断档）；
 *   - 重建也失败时降级为「本轮不显示思考链」，且不重复撤卡建卡。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ProjectConfig } from '../../src/config/project.js'
import { LarkCommLayer } from '../../src/lark/index.js'
import { THINKING_CANCEL_ELEMENT_ID } from '../../src/lark/thinking-card.js'
import { FakeLarkBotClient } from './fake-client.js'

function makeProject(id: string): ProjectConfig {
  const role = { provider: 'fake', model: 'fake-model' }
  return {
    id,
    name: id,
    repoPath: `/tmp/${id}`,
    appId: `cli_${id}`,
    appSecret: `secret_${id}`,
    baseBranch: 'main',
    models: { router: role, planner: role, worker: role, memory: role },
  }
}

const tempDirs: string[] = []

async function createComm(options: { recallFailMessageId?: string } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sa2-think-reopen-'))
  tempDirs.push(dataDir)
  const project = makeProject('proj-t')
  const fake = new FakeLarkBotClient({
    appId: project.appId,
    botOpenId: 'ou_bot_t',
    ...(options.recallFailMessageId ? { recallFailMessageId: options.recallFailMessageId } : {}),
  })
  const comm = new LarkCommLayer({
    projects: [project],
    defaultProjectId: project.id,
    dataDir,
    clientFactory: () => fake,
    persistDedup: false,
  })
  await comm.saveTopicBinding({
    projectId: project.id,
    taskId: 't1',
    topicId: 'omt_1',
    chatId: 'oc_1',
    rootMessageId: 'om_root',
  })
  await comm.start(async () => {})
  return { comm, fake, project }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('思考卡流式模式过期兜底', () => {
  it('THINK-REOPEN-01：撞到 300309 时撤回旧卡并搬回已写段落', async () => {
    const { comm, fake, project } = await createComm()
    const handle = await comm.openThinkingStream({ projectId: project.id, taskId: 't1' })
    expect(handle).toBeDefined()
    const firstCard = fake.streamingCards[0]
    expect(firstCard).toBeDefined()

    // 段 1 在旧卡上写成功
    const seg1 = await handle!.appendSegment('reasoning', '💭 思考中')
    expect(seg1).toBeDefined()
    await seg1!.update('第一段正文')

    // 段 2 写的时候飞书已经把旧卡的流式模式关掉了
    const seg2 = await handle!.appendSegment('tool', '🔧 执行中')
    fake.closedCards.add(firstCard!.cardId)
    await seg2!.update('第二段正文')

    // 旧卡被撤回，新卡建出来
    expect(fake.recalledMessageIds).toContain(firstCard!.messageId)
    expect(fake.streamingCards).toHaveLength(2)
    const secondCard = fake.streamingCards[1]!
    expect(fake.closedCards.has(secondCard.cardId)).toBe(false)

    // 两段都搬回了新卡，段 1 的历史内容没丢
    const restored = fake.streamedContent.filter((entry) => entry.cardId === secondCard.cardId)
    expect(restored[0]?.content).toBe('第一段正文')
    expect(restored.at(-1)?.content).toBe('第二段正文')

    await handle!.finish('完成')
  })

  it('THINK-REOPEN-02：换卡后收口仍落在新卡上', async () => {
    const { comm, fake, project } = await createComm()
    const handle = await comm.openThinkingStream({ projectId: project.id, taskId: 't1' })
    const seg = await handle!.appendSegment('reasoning', '💭 思考中')
    await seg!.update('正文')
    fake.closedCards.add(fake.streamingCards[0]!.cardId)
    await seg!.update('正文 2')

    await seg!.close('✅ 收口')
    await handle!.finish('完成')

    const secondCard = fake.streamingCards[1]!
    const settings = fake.cardSettings.filter((entry) => entry.cardId === secondCard.cardId)
    expect(settings).toEqual([{ cardId: secondCard.cardId, settings: { config: { streaming_mode: false, summary: { content: '完成' } } } }])
  })

  it('THINK-REOPEN-03：重建失败则降级，不再反复撤卡建卡', async () => {
    // 撤回永远失败（超出撤回时限）+ 新卡建不出来：让 createAndSendStreamingCard 抛错
    const { comm, fake, project } = await createComm()
    const handle = await comm.openThinkingStream({ projectId: project.id, taskId: 't1' })
    const seg = await handle!.appendSegment('reasoning', '💭 思考中')
    await seg!.update('正文')

    fake.closedCards.add(fake.streamingCards[0]!.cardId)
    // 断开连接后再建卡会抛 Bot disconnected，模拟重建失败
    fake.connected = false
    await seg!.update('正文 2')
    expect(fake.streamingCards).toHaveLength(1)

    // 已降级：后续调用一律静默返回，不再尝试建卡
    fake.connected = true
    await seg!.update('正文 3')
    await handle!.finish('完成')
    expect(fake.streamingCards).toHaveLength(1)
  })

  it('THINK-REOPEN-04：「停止本轮输出」与「撤回输出」按钮随卡创建、收口时移除', async () => {
    const { comm, fake, project } = await createComm()
    const handle = await comm.openThinkingStream({ projectId: project.id, taskId: 't1' })
    const card = fake.streamingCards[0]!
    const sent = fake.sentMessages.find(
      (entry) =>
        typeof entry.content === 'string' && entry.content.includes('"action":"cancel-round"'),
    )
    expect(typeof sent?.content).toBe('string')
    expect(sent?.content).toContain('"action":"undo-round"')
    expect(sent?.content).toContain('"type":"primary"')
    expect(sent?.content).toContain('"type":"danger"')
    expect(sent?.content).toContain('"projectId":"proj-t"')
    expect(sent?.content).toContain('"taskId":"t1"')

    await handle!.finish('完成')

    expect(fake.deletedElements).toContainEqual({
      cardId: card.cardId,
      elementId: THINKING_CANCEL_ELEMENT_ID,
    })
    expect(fake.cardSettings).toContainEqual({
      cardId: card.cardId,
      settings: { config: { streaming_mode: false, summary: { content: '完成' } } },
    })
  })
})
