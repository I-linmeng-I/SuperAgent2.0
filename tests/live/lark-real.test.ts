import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import AdmZip from 'adm-zip'
import { normalize, type CardActionEvent, type NormalizedMessage, type RawMessageEvent } from '@larksuite/channel'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import {
  LarkCommLayer,
  RealLarkBotClient,
  TopicBindingFilePort,
  AttachmentService,
  buildMergeCard,
  type InboundHandler,
} from '../../src/lark/index.js'
import type { ChannelStatusEvent } from '../../src/domain/channel-status.js'
import type { InboundMessage, OutboundMessage } from '../../src/domain/message.js'
import type { TopicBinding } from '../../src/domain/ports.js'
import type { ProjectConfig } from '../../src/config/project.js'

/**
 * 真实飞书服务器全链路自动化集成测试（全部走 open.feishu.cn 真实 WS 与 REST API）。
 *
 * 每条发出的消息均回拉飞书 `im.v1.message.get` 接口核对真实 `thread_id`、`sender.id`、`msg_type` 与正文。
 */

const TEST_CHAT_ID = 'oc_f831fc6197d27b868554c46e515cc49b'
/** 群内真实发送过的「@猪猪「原初的存在」 在吗」消息 */
const REAL_AT_HTML_TOOLS_MSG_ID = 'om_x100b7f12961834a4c01e7d0a8635ee6'
/** 群内真实发送过的图片文件消息（粘贴的图像.png, 621029 bytes） */
const REAL_IMAGE_FILE_MSG_ID = 'om_x100b7f2eb41c3ca8c1b1136e380ad1a'
const REAL_IMAGE_FILE_KEY = 'file_v3_0017l_690ccb84-9c93-4ff7-ba82-ba0ccef7317g'
const REAL_USER_OPEN_ID_HTML = 'ou_1127dff63100d27a7bdf3de24f7764a6'
const REAL_USER_OPEN_ID_DEF = 'ou_d8cf3ecd24d4c639f40ccea76e045dd4'

interface SentRecord {
  projectId: string
  messageId: string
  outbound: OutboundMessage
}

async function fetchMessageMeta(client: RealLarkBotClient, messageId: string) {
  const items = await client.fetchRawMessage(messageId)
  const item = items[0] as
    | {
        message_id?: string
        thread_id?: string
        root_id?: string
        parent_id?: string
        msg_type?: string
        sender?: { id?: string; sender_type?: string }
        body?: { content?: string }
      }
    | undefined
  return item
}

describe('Feishu Real Server Integration (Live Topic & Multi-Bot)', () => {
  let tmpDataDir: string
  let projects: ProjectConfig[]
  let defaultProjectId: string
  let comm: LarkCommLayer
  const realClients = new Map<string, RealLarkBotClient>()
  const sentRecords: SentRecord[] = []
  const statusEvents: ChannelStatusEvent[] = []
  const receivedInbound: InboundMessage[] = []
  const busyTasks = new Set<string>()
  const dispatchedModes: Array<{ messageId: string; projectId: string; taskId?: string; mode: 'normal' | 'steer' }> = []
  const runTag = `t${Date.now().toString(36)}`

  let taskA!: TopicBinding
  let taskB!: TopicBinding
  let taskC!: TopicBinding
  let topicCardMessageId!: string

  beforeAll(async () => {
    tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-lark-live-'))
    const loaded = await loadWorkspaceConfig(path.resolve('data'))
    projects = loaded.projects
    defaultProjectId = loaded.global.defaultProjectId

    comm = new LarkCommLayer({
      projects,
      defaultProjectId,
      dataDir: tmpDataDir,
      failFastOnConnect: true,
      dispatcher: {
        isBusy: async (taskId) => busyTasks.has(taskId),
        dispatch: async (msg, opts) => {
          dispatchedModes.push({
            messageId: msg.messageId,
            projectId: msg.projectId,
            ...(msg.taskId ? { taskId: msg.taskId } : {}),
            mode: opts.mode,
          })
        },
      },
      clientFactory: (project) => {
        const client = new RealLarkBotClient({
          appId: project.appId,
          appSecret: project.appSecret,
          connectTimeoutMs: 20_000,
          httpTimeoutMs: 20_000,
        })
        const origSend = client.sendMessage.bind(client)
        client.sendMessage = async (msg) => {
          const res = await origSend(msg)
          sentRecords.push({ projectId: project.id, messageId: res.messageId, outbound: msg })
          return res
        }
        realClients.set(project.id, client)
        return client
      },
    })

    comm.onStatusChange((evt) => {
      statusEvents.push(evt)
    })

    await comm.start(async (msg) => {
      receivedInbound.push(msg)
    })
  }, 60_000)

  afterAll(async () => {
    if (comm) {
      await comm.stop()
    }
    if (tmpDataDir) {
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {})
    }
  }, 30_000)

  it('LIVE-AUTO-01: 双 Bot 真实连接飞书 WebSocket、解析真实身份并检查 10+2 权限全绿', async () => {
    const htmlClient = realClients.get('html-tools')!
    const defClient = realClients.get('default-assistant')!
    const htmlId = htmlClient.getBotIdentity()
    const defId = defClient.getBotIdentity()

    expect(htmlId?.openId).toMatch(/^ou_/)
    expect(defId?.openId).toMatch(/^ou_/)
    expect(htmlId?.name).toBeTruthy()
    expect(defId?.name).toBeTruthy()
    expect(htmlId?.openId).not.toBe(defId?.openId)
    expect(htmlId?.name).not.toBe(defId?.name)

    const statuses = comm.getAllStatuses()
    expect(statuses).toHaveLength(2)
    for (const s of statuses) {
      expect(s.status).toBe('connected')
      expect(s.pendingOutboxCount).toBe(0)
    }

    const perms = await comm.checkAllPermissions()
    expect(perms).toHaveLength(2)
    for (const p of perms) {
      expect(p.ok).toBe(true)
      expect(p.missingRequired).toEqual([])
      expect(p.missingOptional).toEqual([])
    }
    console.log(
      `[EVIDENCE LIVE-AUTO-01] html-tools=(${htmlId?.openId}, ${htmlId?.name}) default-assistant=(${defId?.openId}, ${defId?.name}) perms=OK`,
    )
  })

  it('LIVE-AUTO-02: 开新任务在飞书群真实创建 3 个独立话题（A/B 属 html-tools，C 属 default-assistant），双向绑定落盘 L1 且重启可恢复', async () => {
    const htmlClient = realClients.get('html-tools')!
    const defClient = realClients.get('default-assistant')!

    const seedA = await htmlClient.sendMessage({
      projectId: 'html-tools',
      chatId: TEST_CHAT_ID,
      format: 'text',
      content: `[SA2 实战测试 ${runTag}] 任务 A 入口（html-tools）`,
    })
    const seedB = await htmlClient.sendMessage({
      projectId: 'html-tools',
      chatId: TEST_CHAT_ID,
      format: 'text',
      content: `[SA2 实战测试 ${runTag}] 任务 B 入口（html-tools）`,
    })
    const seedC = await defClient.sendMessage({
      projectId: 'default-assistant',
      chatId: TEST_CHAT_ID,
      format: 'text',
      content: `[SA2 实战测试 ${runTag}] 任务 C 入口（default-assistant）`,
    })

    const resA = await comm.openTaskTopic({
      projectId: 'html-tools',
      taskId: `task-A-${runTag}`,
      chatId: TEST_CHAT_ID,
      triggerMessageId: seedA.messageId,
      initialText: `[SA2 ${runTag}] 任务 A 已建立话题，在的。`,
      title: `任务A-${runTag}`,
    })
    const resB = await comm.openTaskTopic({
      projectId: 'html-tools',
      taskId: `task-B-${runTag}`,
      chatId: TEST_CHAT_ID,
      triggerMessageId: seedB.messageId,
      initialText: `[SA2 ${runTag}] 任务 B 已建立话题，在的。`,
      title: `任务B-${runTag}`,
    })
    const resC = await comm.openTaskTopic({
      projectId: 'default-assistant',
      taskId: `task-C-${runTag}`,
      chatId: TEST_CHAT_ID,
      triggerMessageId: seedC.messageId,
      initialText: `[SA2 ${runTag}] 任务 C 已建立话题，在的。`,
      title: `任务C-${runTag}`,
    })

    taskA = resA.binding
    taskB = resB.binding
    taskC = resC.binding

    expect(taskA.topicId).toMatch(/^omt_/)
    expect(taskB.topicId).toMatch(/^omt_/)
    expect(taskC.topicId).toMatch(/^omt_/)
    expect(new Set([taskA.topicId, taskB.topicId, taskC.topicId]).size).toBe(3)

    const [metaA, metaB, metaC] = await Promise.all([
      fetchMessageMeta(htmlClient, resA.replyMessageId),
      fetchMessageMeta(htmlClient, resB.replyMessageId),
      fetchMessageMeta(defClient, resC.replyMessageId),
    ])
    expect(metaA?.thread_id).toBe(taskA.topicId)
    expect(metaA?.sender?.id).toBe(htmlClient.appId)
    expect(metaB?.thread_id).toBe(taskB.topicId)
    expect(metaB?.sender?.id).toBe(htmlClient.appId)
    expect(metaC?.thread_id).toBe(taskC.topicId)
    expect(metaC?.sender?.id).toBe(defClient.appId)

    const freshBindings = new TopicBindingFilePort(tmpDataDir)
    expect(await freshBindings.getBinding(taskA.topicId)).toMatchObject({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      topicId: taskA.topicId,
      chatId: TEST_CHAT_ID,
      rootMessageId: seedA.messageId,
    })
    expect(await freshBindings.getBindingByTask('html-tools', taskB.taskId)).toMatchObject({
      topicId: taskB.topicId,
      rootMessageId: seedB.messageId,
    })
    expect(await freshBindings.getBindingByTask('default-assistant', taskC.taskId)).toMatchObject({
      topicId: taskC.topicId,
      rootMessageId: seedC.messageId,
    })

    console.log(
      `[EVIDENCE LIVE-AUTO-02] taskA=${taskA.topicId} taskB=${taskB.topicId} taskC=${taskC.topicId}`,
    )
  })

  it('LIVE-AUTO-03: 多话题双向精准定位——出站按 (projectId, taskId) 落入各自话题；入站在 3 个话题内（不@与@）精准路由且不双回复；话题外 @bot 与非@ 路由准确', async () => {
    const htmlClient = realClients.get('html-tools')!
    const defClient = realClients.get('default-assistant')!

    const beforeSent = sentRecords.length
    await comm.sendToTask({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      format: 'text',
      content: `[SA2 ${runTag}] 精准投递到任务 A 话题`,
    })
    await comm.sendToTask({
      projectId: 'html-tools',
      taskId: taskB.taskId,
      format: 'text',
      content: `[SA2 ${runTag}] 精准投递到任务 B 话题`,
    })
    await comm.sendToTask({
      projectId: 'default-assistant',
      taskId: taskC.taskId,
      format: 'text',
      content: `[SA2 ${runTag}] 精准投递到任务 C 话题`,
    })

    const newSent = sentRecords.slice(beforeSent)
    expect(newSent).toHaveLength(3)
    const [mA, mB, mC] = await Promise.all([
      fetchMessageMeta(htmlClient, newSent[0]!.messageId),
      fetchMessageMeta(htmlClient, newSent[1]!.messageId),
      fetchMessageMeta(defClient, newSent[2]!.messageId),
    ])
    expect(mA?.thread_id).toBe(taskA.topicId)
    expect(mA?.sender?.id).toBe(htmlClient.appId)
    expect(mB?.thread_id).toBe(taskB.topicId)
    expect(mB?.sender?.id).toBe(htmlClient.appId)
    expect(mC?.thread_id).toBe(taskC.topicId)
    expect(mC?.sender?.id).toBe(defClient.appId)

    const rts = (comm as any).runtimes as Map<string, any>
    const broadcastPair = async (defMsg: any, htmlMsg: any) => {
      await Promise.all([
        (async () => {
          const res = await rts.get('default-assistant').inbound.handleMessage(defMsg, defClient)
          if (res) await (comm as any).dispatchInbound(res)
        })(),
        (async () => {
          const res = await rts.get('html-tools').inbound.handleMessage(htmlMsg, htmlClient)
          if (res) await (comm as any).dispatchInbound(res)
        })(),
      ])
    }

    busyTasks.add(taskB.taskId)
    for (const target of [
      { binding: taskA, expectMode: 'normal' as const },
      { binding: taskB, expectMode: 'steer' as const },
      { binding: taskC, expectMode: 'normal' as const },
    ]) {
      const msgId = `om_in_${target.binding.taskId}`
      const makeMsg = (senderId: string) => ({
        messageId: msgId,
        chatId: TEST_CHAT_ID,
        threadId: target.binding.topicId,
        chatType: 'group' as const,
        chatMode: 'topic' as const,
        senderId,
        senderType: 'user',
        senderIsBot: false,
        content: `回复给 ${target.binding.taskId}`,
        rawContentType: 'text',
        resources: [],
        mentions: [],
        mentionAll: false,
        mentionedBot: false,
        createTime: Date.now(),
      })
      const before = receivedInbound.length
      await broadcastPair(makeMsg(REAL_USER_OPEN_ID_DEF), makeMsg(REAL_USER_OPEN_ID_HTML))
      const added = receivedInbound.slice(before)
      expect(added).toHaveLength(1)
      expect(added[0]!.projectId).toBe(target.binding.projectId)
      expect(added[0]!.taskId).toBe(target.binding.taskId)
      expect(added[0]!.topicId).toBe(target.binding.topicId)
      expect(added[0]!.deliveryMode).toBe(target.expectMode)
    }

    const [htmlItems, defItems] = await Promise.all([
      htmlClient.fetchRawMessage(REAL_AT_HTML_TOOLS_MSG_ID),
      defClient.fetchRawMessage(REAL_AT_HTML_TOOLS_MSG_ID),
    ])
    const htmlRaw = htmlItems[0] as any
    const defRaw = defItems[0] as any
    expect(htmlRaw.mentions?.[0]?.id).not.toBe(defRaw.mentions?.[0]?.id)

    const replayId = `${REAL_AT_HTML_TOOLS_MSG_ID}_${runTag}`
    const toRawEvent = (item: any): RawMessageEvent => ({
      sender: {
        sender_id: { open_id: item.sender?.id },
        sender_type: item.sender?.sender_type ?? 'user',
      },
      message: {
        message_id: replayId,
        chat_id: TEST_CHAT_ID,
        chat_type: 'group',
        message_type: item.msg_type ?? 'text',
        content: item.body?.content ?? '{}',
        create_time: String(Date.now()),
        mentions: (item.mentions ?? []).map((m: any) => ({
          key: m.key,
          id: { open_id: m.id },
          name: m.name,
        })),
      },
    })
    const htmlNorm = await normalize(toRawEvent(htmlRaw), {
      botIdentity: htmlClient.getBotIdentity()!,
      stripBotMentions: true,
    })
    const defNorm = await normalize(toRawEvent(defRaw), {
      botIdentity: defClient.getBotIdentity()!,
      stripBotMentions: true,
    })
    const beforeAt = receivedInbound.length
    await broadcastPair(defNorm, htmlNorm)
    const atAdded = receivedInbound.slice(beforeAt)
    expect(atAdded).toHaveLength(1)
    expect(atAdded[0]!.projectId).toBe('html-tools')
    expect(atAdded[0]!.isDefaultRoute).toBe(false)
    expect(atAdded[0]!.text).toBe('在吗')

    console.log(
      `[EVIDENCE LIVE-AUTO-03] outbound_msgs=${newSent.map((s) => s.messageId).join(',')} topics_verified=3 steer=${taskB.taskId}`,
    )
  })

  it('LIVE-AUTO-04: 话题外消息并入旧任务（不建新话题），对应 Bot 在旧任务 A 话题内复述 `[user] <原文>` 并迁移暂存附件', async () => {
    const htmlClient = realClients.get('html-tools')!
    const attService = new AttachmentService(tmpDataDir)

    const stagingBundle = await attService.processAttachment(
      'html-tools',
      undefined,
      `om_offtopic_${runTag}`,
      '补充说明.txt',
      'text/plain',
      Buffer.from(`offtopic attachment ${runTag}`, 'utf8'),
    )
    expect(stagingBundle.staged).toBe(true)

    const bindingsBefore = await new TopicBindingFilePort(tmpDataDir).listBindings('html-tools')
    const beforeSent = sentRecords.length

    await comm.relayUserMessageToTask({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      text: `请把按钮颜色也改成蓝色 (${runTag})`,
      stagingAttachmentHash: stagingBundle.hash,
    })

    const bindingsAfter = await new TopicBindingFilePort(tmpDataDir).listBindings('html-tools')
    expect(bindingsAfter).toHaveLength(bindingsBefore.length)

    const relayed = sentRecords.slice(beforeSent)
    expect(relayed).toHaveLength(1)
    const meta = await fetchMessageMeta(htmlClient, relayed[0]!.messageId)
    expect(meta?.thread_id).toBe(taskA.topicId)
    expect(meta?.sender?.id).toBe(htmlClient.appId)
    expect(meta?.body?.content).toContain(`[user] 请把按钮颜色也改成蓝色 (${runTag})`)

    const promotedDir = attService.getBundleDir('html-tools', taskA.taskId, stagingBundle.hash)
    const promotedFile = await fs.readFile(path.join(promotedDir, '补充说明.txt'), 'utf8')
    expect(promotedFile).toBe(`offtopic attachment ${runTag}`)
    await expect(fs.access(stagingBundle.dirPath)).rejects.toThrow()

    console.log(
      `[EVIDENCE LIVE-AUTO-04] relayed_msg=${relayed[0]!.messageId} thread=${meta?.thread_id} expected=${taskA.topicId}`,
    )
  })

  it('LIVE-AUTO-05: 在任务 A 话题内全格式发送（Markdown / WorkerReport / askUser / CardKit 2.0 卡片+原地更新 / 文件 / 图片）+ 卡片回调反查 threadId + 真实下载校验', async () => {
    const htmlClient = realClients.get('html-tools')!
    const beforeSent = sentRecords.length

    await comm.sendToTask({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      format: 'markdown',
      content: `**[SA2 ${runTag}] 话题内 Markdown**\n- 项 1\n- \`code\``,
    })

    await comm.sendWorkerReport({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      report: {
        agent: 'coder',
        nextAgent: 'reviewer',
        summary: `话题内产出汇报 (${runTag})`,
      },
    })

    await comm.askUser({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      userId: REAL_USER_OPEN_ID_HTML,
      userName: '林蒙',
      text: `[SA2 ${runTag}] 话题内人工介入 @用户`,
    })

    await comm.sendMergeCard({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      title: `话题内合并审批卡片 (${runTag})`,
      summary: '批准 / 打回 / 驳回三按钮回调验证',
      prUrl: 'https://github.com/example/repo/pull/2',
      conflictFiles: ['src/lark/index.ts'],
    })
    const cardRec = sentRecords[sentRecords.length - 1]!
    topicCardMessageId = cardRec.messageId

    await comm.sendToTask({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      format: 'card',
      content: buildMergeCard({
        projectId: 'html-tools',
        taskId: taskA.taskId,
        title: `话题内合并审批卡片 [已原地更新 ✅] (${runTag})`,
        summary: '卡片已在真实任务话题内原地更新',
        prUrl: 'https://github.com/example/repo/pull/2',
      }),
      updateMessageId: topicCardMessageId,
    })

    const realPng = await htmlClient.downloadResource(REAL_IMAGE_FILE_MSG_ID, REAL_IMAGE_FILE_KEY, 'file')
    expect(realPng.buffer.length).toBe(621029)
    expect(realPng.buffer.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')

    const tmpSendFile = path.join(tmpDataDir, `upload-${runTag}.txt`)
    const filePayloadText = `SuperAgent 2.0 话题文件发送验证 ${runTag}\n`
    await fs.writeFile(tmpSendFile, filePayloadText, 'utf8')

    await comm.sendToTask({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      format: 'file',
      content: { filePath: tmpSendFile, fileName: `upload-${runTag}.txt` },
    })
    const sentFileRec = sentRecords[sentRecords.length - 1]!

    await comm.sendToTask({
      projectId: 'html-tools',
      taskId: taskA.taskId,
      format: 'image',
      content: { base64: realPng.buffer.toString('base64') },
    })
    const sentImageRec = sentRecords[sentRecords.length - 1]!

    const allNew = sentRecords.slice(beforeSent)
    for (const rec of allNew) {
      const meta = await fetchMessageMeta(htmlClient, rec.messageId)
      expect(meta?.thread_id).toBe(taskA.topicId)
      expect(meta?.sender?.id).toBe(htmlClient.appId)
    }

    const sentFileMeta = await fetchMessageMeta(htmlClient, sentFileRec.messageId)
    expect(sentFileMeta?.msg_type).toBe('file')
    const sentFileBody = JSON.parse(sentFileMeta!.body!.content!) as { file_key: string; file_name: string }
    const redownloaded = await htmlClient.downloadResource(sentFileRec.messageId, sentFileBody.file_key, 'file')
    expect(redownloaded.buffer.toString('utf8')).toBe(filePayloadText)

    const attService = new AttachmentService(tmpDataDir)
    const downloadedBundle = await attService.processAttachment(
      'html-tools',
      taskA.taskId,
      sentFileRec.messageId,
      sentFileBody.file_name,
      'text/plain',
      redownloaded.buffer,
    )
    expect(downloadedBundle.status).toBe('ready')
    expect(downloadedBundle.files[0]!.sha256).toBe(
      crypto.createHash('sha256').update(filePayloadText).digest('hex'),
    )

    const evilZip = new AdmZip()
    evilZip.addFile('placeholder.txt', Buffer.from('evil'))
    const evilBuf = Buffer.from(
      evilZip.toBuffer().toString('binary').replaceAll('placeholder.txt', '../evil_out.txt'),
      'binary',
    )
    const evilBundle = await attService.processAttachment(
      'html-tools',
      taskA.taskId,
      `evil-zip-${runTag}`,
      'evil.zip',
      'application/zip',
      evilBuf,
    )
    expect(evilBundle.files[0]!.archiveStatus).toBe('fallback_raw')
    expect(evilBundle.files[0]!.fallbackReason).toBe('path_traversal')

    const lookedUpThread = await htmlClient.lookupMessageThreadId(topicCardMessageId)
    expect(lookedUpThread).toBe(taskA.topicId)

    const rts = (comm as any).runtimes as Map<string, any>
    for (const action of ['approve', 'rework', 'reject'] as const) {
      const cardEvt: CardActionEvent = {
        messageId: topicCardMessageId,
        chatId: TEST_CHAT_ID,
        operator: { openId: REAL_USER_OPEN_ID_HTML, name: '林蒙' },
        action: {
          tag: 'button',
          value: { action, taskId: taskA.taskId, projectId: 'html-tools' },
        },
        raw: { token: `tok_${action}_${runTag}` },
      }
      const parsed = await rts.get('html-tools').inbound.handleCardAction(cardEvt, htmlClient)
      expect(parsed).not.toBeNull()
      expect(parsed!.kind).toBe('card_action')
      expect(parsed!.projectId).toBe('html-tools')
      expect(parsed!.topicId).toBe(taskA.topicId)
      expect(parsed!.taskId).toBe(taskA.taskId)
      expect(parsed!.cardAction?.value).toEqual({
        action,
        taskId: taskA.taskId,
        projectId: 'html-tools',
      })
    }

    console.log(
      `[EVIDENCE LIVE-AUTO-05] card=${topicCardMessageId} file=${sentFileRec.messageId} image=${sentImageRec.messageId} all_in_thread=${taskA.topicId}`,
    )
  }, 60_000)

  it('LIVE-AUTO-06: 多项目多任务断连离线队列：暂停双 Bot 队列并交叉写入 A/B/C 共 6 条，重启后按项目保序真实补发到各自对应话题并回拉核对位置', async () => {
    const htmlClient = realClients.get('html-tools')!
    const defClient = realClients.get('default-assistant')!
    const outboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-live-outbox-topics-'))

    try {
      const bindingsStore = new TopicBindingFilePort(outboxDir)
      await bindingsStore.saveBinding(taskA)
      await bindingsStore.saveBinding(taskB)
      await bindingsStore.saveBinding(taskC)

      const commOffline = new LarkCommLayer({
        projects,
        defaultProjectId,
        dataDir: outboxDir,
      })
      for (const p of projects) {
        await commOffline.getOutbox(p.id).init()
        commOffline.getOutbox(p.id).pause()
      }

      const expectedHtml = [
        { taskId: taskA.taskId, topicId: taskA.topicId, text: `[SA2 断连保位置 ${runTag}] html-tools/A #1` },
        { taskId: taskB.taskId, topicId: taskB.topicId, text: `[SA2 断连保位置 ${runTag}] html-tools/B #2` },
        { taskId: taskA.taskId, topicId: taskA.topicId, text: `[SA2 断连保位置 ${runTag}] html-tools/A #3` },
        { taskId: taskB.taskId, topicId: taskB.topicId, text: `[SA2 断连保位置 ${runTag}] html-tools/B #4` },
      ]
      const expectedDef = [
        { taskId: taskC.taskId, topicId: taskC.topicId, text: `[SA2 断连保位置 ${runTag}] default-assistant/C #1` },
        { taskId: taskC.taskId, topicId: taskC.topicId, text: `[SA2 断连保位置 ${runTag}] default-assistant/C #2` },
      ]

      await commOffline.sendToTask({ projectId: 'html-tools', taskId: expectedHtml[0]!.taskId, format: 'text', content: expectedHtml[0]!.text })
      await commOffline.sendToTask({ projectId: 'default-assistant', taskId: expectedDef[0]!.taskId, format: 'text', content: expectedDef[0]!.text })
      await commOffline.sendToTask({ projectId: 'html-tools', taskId: expectedHtml[1]!.taskId, format: 'text', content: expectedHtml[1]!.text })
      await commOffline.sendToTask({ projectId: 'html-tools', taskId: expectedHtml[2]!.taskId, format: 'text', content: expectedHtml[2]!.text })
      await commOffline.sendToTask({ projectId: 'default-assistant', taskId: expectedDef[1]!.taskId, format: 'text', content: expectedDef[1]!.text })
      await commOffline.sendToTask({ projectId: 'html-tools', taskId: expectedHtml[3]!.taskId, format: 'text', content: expectedHtml[3]!.text })

      expect(commOffline.getStatus('html-tools')?.pendingOutboxCount).toBe(4)
      expect(commOffline.getStatus('default-assistant')?.pendingOutboxCount).toBe(2)

      const drainedByProject: Record<string, Array<{ messageId: string; content: string; topicId?: string }>> = {
        'html-tools': [],
        'default-assistant': [],
      }

      const commRestarted = new LarkCommLayer({
        projects,
        defaultProjectId,
        dataDir: outboxDir,
        failFastOnConnect: true,
        clientFactory: (project) => {
          const real = new RealLarkBotClient({
            appId: project.appId,
            appSecret: project.appSecret,
            connectTimeoutMs: 20_000,
            httpTimeoutMs: 20_000,
          })
          const origSend = real.sendMessage.bind(real)
          real.sendMessage = async (msg) => {
            const res = await origSend(msg)
            drainedByProject[project.id]!.push({
              messageId: res.messageId,
              content: String(msg.content),
              topicId: msg.topicId,
            })
            return res
          }
          return real
        },
      })

      try {
        await commRestarted.start(async () => {})
        expect(commRestarted.getStatus('html-tools')?.pendingOutboxCount).toBe(0)
        expect(commRestarted.getStatus('default-assistant')?.pendingOutboxCount).toBe(0)

        expect(drainedByProject['html-tools']!.map((x) => x.content)).toEqual(expectedHtml.map((x) => x.text))
        expect(drainedByProject['default-assistant']!.map((x) => x.content)).toEqual(expectedDef.map((x) => x.text))

        for (let i = 0; i < expectedHtml.length; i++) {
          const rec = drainedByProject['html-tools']![i]!
          const meta = await fetchMessageMeta(htmlClient, rec.messageId)
          expect(meta?.thread_id).toBe(expectedHtml[i]!.topicId)
          expect(meta?.sender?.id).toBe(htmlClient.appId)
        }
        for (let i = 0; i < expectedDef.length; i++) {
          const rec = drainedByProject['default-assistant']![i]!
          const meta = await fetchMessageMeta(defClient, rec.messageId)
          expect(meta?.thread_id).toBe(expectedDef[i]!.topicId)
          expect(meta?.sender?.id).toBe(defClient.appId)
        }

        console.log(
          `[EVIDENCE LIVE-AUTO-06] drained_html=${drainedByProject['html-tools']!.map((x) => x.messageId).join(',')} drained_def=${drainedByProject['default-assistant']!.map((x) => x.messageId).join(',')}`,
        )
      } finally {
        await commRestarted.stop()
      }
    } finally {
      await fs.rm(outboxDir, { recursive: true, force: true }).catch(() => {})
    }
  }, 60_000)

  it('LIVE-AUTO-07: 真实长连接被断开后，重连监督器重建连接并恢复真实出站与 WS 状态上报', async () => {
    const htmlClient = realClients.get('html-tools')!
    const before = comm.getStatus('html-tools')!
    expect(before.status).toBe('connected')
    const beforeConnectedAt = before.lastConnectedAt ?? 0

    // 让 lastConnectedAt 可区分
    await new Promise((r) => setTimeout(r, 1100))

    // 真实断开：关闭已建立的飞书 WebSocket
    await htmlClient.disconnect()
    expect(htmlClient.getConnectionStatus()?.state).not.toBe('connected')

    // 走与自动重连完全相同的 recoverRuntime 路径
    await comm.reconnectProject('html-tools')

    const after = comm.getStatus('html-tools')!
    expect(after.status).toBe('connected')
    expect(after.lastConnectedAt ?? 0).toBeGreaterThan(beforeConnectedAt)
    expect(after.reconnectAttempts).toBe(0)
    expect(after.nextReconnectAt).toBeNull()

    const wsState = htmlClient.getConnectionStatus()
    expect(wsState?.state).toBe('connected')

    const stateSnapshot = comm.getChannelStates().find((s) => s.projectId === 'html-tools')
    expect(stateSnapshot?.health).toBe('ok')
    expect(stateSnapshot?.wsState).toBe('connected')

    // 恢复后真实出站：发一条文本并回拉核对 sender 与正文
    const res = await htmlClient.sendMessage({
      projectId: 'html-tools',
      chatId: TEST_CHAT_ID,
      format: 'text',
      content: `[LIVE-AUTO-07] 重连后出站验证 ${runTag}`,
    })
    const meta = await fetchMessageMeta(htmlClient, res.messageId)
    expect(meta?.sender?.id).toBe(htmlClient.appId)
    const body = JSON.parse(meta?.body?.content ?? '{}') as { text?: string }
    expect(body.text).toContain('[LIVE-AUTO-07]')

    console.log(
      `[EVIDENCE LIVE-AUTO-07] reconnected html-tools lastConnectedAt=${after.lastConnectedAt} ws=${wsState?.state} outbound=${res.messageId}`,
    )
  }, 60_000)

  it('LIVE-AUTO-08: 合并转发与引用回复的真实附件下载——多文件全部落盘、SHA-256 一致、重名去重、来源标记正确', async () => {
    const htmlClient = realClients.get('html-tools')!
    const rawIm = htmlClient.rawChannel.rawClient.im.v1.message
    const rts = (comm as any).runtimes as Map<string, any>
    const inbound = rts.get('html-tools').inbound as InboundHandler

    // 1) 真实发送 3 个文件消息（后两个故意同名，用于验证去重命名）
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-merge-'))
    const fileSpecs = [
      { name: '合并甲.txt', body: `合并转发验证文件甲 ${runTag}\n` },
      { name: '重名.txt', body: `合并转发验证重名文件一 ${runTag}\n` },
      { name: '重名.txt', body: `合并转发验证重名文件二 ${runTag}\n` },
    ]
    const fileMessageIds: string[] = []
    const localSha: string[] = []
    try {
      for (let i = 0; i < fileSpecs.length; i++) {
        const spec = fileSpecs[i]!
        const localPath = path.join(dir, `src-${i}.txt`)
        await fs.writeFile(localPath, spec.body, 'utf8')
        localSha.push(crypto.createHash('sha256').update(Buffer.from(spec.body, 'utf8')).digest('hex'))
        const sent = await htmlClient.sendMessage({
          projectId: 'html-tools',
          chatId: TEST_CHAT_ID,
          format: 'file',
          content: { filePath: localPath, fileName: spec.name },
        })
        fileMessageIds.push(sent.messageId)
        await new Promise((r) => setTimeout(r, 400))
      }

      // 2) 通过真实 mergeForward 接口把这 3 条文件消息合并转发到测试群
      const mergeRes = await rawIm.mergeForward({
        data: { receive_id: TEST_CHAT_ID, message_id_list: fileMessageIds },
        params: { receive_id_type: 'chat_id' },
      })
      expect(mergeRes.code).toBe(0)
      const mergeMessageId = mergeRes.data?.message?.message_id
      expect(mergeMessageId).toMatch(/^om_/)

      const mergeItems = await htmlClient.fetchRawMessage(mergeMessageId!)
      expect(mergeItems.length).toBe(fileSpecs.length + 1)
      expect(mergeItems.filter((i) => i.msg_type === 'file')).toHaveLength(fileSpecs.length)

      // 3) 真实 reply 接口引用第 1 条文件消息
      const replyRes = await rawIm.reply({
        path: { message_id: fileMessageIds[0]! },
        data: { msg_type: 'text', content: JSON.stringify({ text: `引用这条文件 ${runTag}` }) },
      })
      expect(replyRes.code).toBe(0)
      const replyMessageId = replyRes.data?.message_id
      expect(replyMessageId).toMatch(/^om_/)
      const replyItems = await htmlClient.fetchRawMessage(replyMessageId!)
      expect((replyItems[0] as any)?.parent_id).toBe(fileMessageIds[0])

      const makeEnvelope = (over: Record<string, unknown>) =>
        ({
          messageId: 'om_placeholder',
          chatId: TEST_CHAT_ID,
          chatType: 'group' as const,
          chatMode: 'normal' as const,
          senderId: REAL_USER_OPEN_ID_HTML,
          senderType: 'user',
          senderIsBot: false,
          content: '在吗',
          rawContentType: 'text',
          resources: [],
          mentions: [],
          mentionAll: false,
          mentionedBot: true,
          createTime: Date.now(),
          ...over,
        }) as unknown as NormalizedMessage

      // 4) 合并转发入站：真实拉取子消息并逐个下载
      const mergeBundle = await (async () => {
        const msg = makeEnvelope({
          messageId: mergeMessageId,
          rawContentType: 'merge_forward',
          content: '[merge_forward]',
        })
        return inbound.handleMessage(msg, htmlClient)
      })()
      expect(mergeBundle).not.toBeNull()
      expect(mergeBundle!.attachments).toHaveLength(fileSpecs.length)
      expect(mergeBundle!.attachmentBundle?.staged).toBe(true)
      for (const att of mergeBundle!.attachments) {
        expect(att.source).toBe('merge_forward')
        expect(att.size).toBeGreaterThan(0)
        const onDisk = await fs.readFile(att.absolutePath)
        expect(crypto.createHash('sha256').update(onDisk).digest('hex')).toBe(att.sha256)
      }
      const mergeShas = mergeBundle!.attachments.map((a) => a.sha256).sort()
      expect(mergeShas).toEqual([...localSha].sort())
      const mergeNames = mergeBundle!.attachments.map((a) => a.safeName).sort()
      expect(mergeNames).toContain('合并甲.txt')
      expect(mergeNames.filter((n) => n.startsWith('重名')).length).toBe(2)

      // 5) 引用回复入站：真实拉取被引用消息并下载其文件
      const replyBundle = await (async () => {
        const msg = makeEnvelope({
          messageId: replyMessageId,
          replyToMessageId: fileMessageIds[0],
          content: `引用这条文件 ${runTag}`,
        })
        return inbound.handleMessage(msg, htmlClient)
      })()
      expect(replyBundle).not.toBeNull()
      expect(replyBundle!.attachments).toHaveLength(1)
      expect(replyBundle!.attachments[0]!.source).toBe('reply')
      expect(replyBundle!.attachments[0]!.sha256).toBe(localSha[0])
      expect(replyBundle!.quoted?.messageId).toBe(fileMessageIds[0])
      const replyOnDisk = await fs.readFile(replyBundle!.attachments[0]!.absolutePath)
      expect(crypto.createHash('sha256').update(replyOnDisk).digest('hex')).toBe(localSha[0])

      console.log(
        `[EVIDENCE LIVE-AUTO-08] merge_msg=${mergeMessageId} merge_items=${mergeItems.length} merge_files=${mergeBundle!.attachments.map((a) => a.safeName).join('|')} reply_msg=${replyMessageId} reply_file=${replyBundle!.attachments[0]!.safeName} sha_ok=3+1`,
      )
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }, 120_000)
})
