import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiMessageItem, NormalizedMessage } from '@larksuite/channel'
import { AttachmentService, BurstAttachmentBuffer } from '../../src/lark/attachments.js'
import { Dedup } from '../../src/lark/dedup.js'
import { InboundHandler } from '../../src/lark/inbound.js'
import { Router } from '../../src/lark/routing.js'
import { FakeLarkBotClient } from './fake-client.js'

/**
 * 回归保护：合并转发里的子消息资源，file_key 是转发时生成的新拷贝，
 * 必须用「合并转发容器消息 ID」下载。用子消息 ID 会返回 234003 File not in msg
 * （真实环境取证：docs/test/feishu-IO.md LIVE-AUTO-08）。
 */
describe('merge_forward 附件下载使用容器消息 ID', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('子消息资源用容器 ID 下载，重名文件自动去重', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-mf-'))
    tempDirs.push(dataDir)

    const containerId = 'om_merge_container'
    const client = new FakeLarkBotClient({ appId: 'cli_p1', botOpenId: 'ou_bot_p1' })

    const items: ApiMessageItem[] = [
      {
        message_id: containerId,
        msg_type: 'merge_forward',
        body: { content: 'Merged and Forwarded Message' },
      } as unknown as ApiMessageItem,
      {
        message_id: 'om_child_1',
        msg_type: 'file',
        upper_message_id: containerId,
        body: { content: JSON.stringify({ file_key: 'fk_copy_1', file_name: '重名.txt' }) },
      } as unknown as ApiMessageItem,
      {
        message_id: 'om_child_2',
        msg_type: 'file',
        upper_message_id: containerId,
        body: { content: JSON.stringify({ file_key: 'fk_copy_2', file_name: '重名.txt' }) },
      } as unknown as ApiMessageItem,
    ]
    client.rawMessages.set(containerId, items)

    const bodies = ['child one\n', 'child two\n']
    // 只登记容器 ID 的下载入口；若实现误用子消息 ID，下载会直接抛错
    client.resources.set(`${containerId}:fk_copy_1`, async () => ({
      buffer: Buffer.from(bodies[0]!, 'utf8'),
      contentType: 'text/plain',
    }))
    client.resources.set(`${containerId}:fk_copy_2`, async () => ({
      buffer: Buffer.from(bodies[1]!, 'utf8'),
      contentType: 'text/plain',
    }))

    const handler = new InboundHandler({
      projectId: 'p1',
      botOpenId: 'ou_bot_p1',
      router: new Router('p1', { getBinding: vi.fn().mockResolvedValue(undefined) } as any),
      dedup: new Dedup(1000),
      attachments: new AttachmentService(dataDir),
      burstBuffer: new BurstAttachmentBuffer(),
      dispatcher: { isBusy: async () => false },
    })

    const msg = {
      messageId: containerId,
      chatId: 'oc_test',
      senderId: 'ou_user',
      senderType: 'user',
      chatType: 'group',
      chatMode: 'normal',
      content: '[merge_forward]',
      rawContentType: 'merge_forward',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: true,
      createTime: Date.now(),
    } as unknown as NormalizedMessage

    const inbound = await handler.handleMessage(msg, client)
    expect(inbound).not.toBeNull()
    expect(inbound!.attachments).toHaveLength(2)
    for (const att of inbound!.attachments) {
      expect(att.source).toBe('merge_forward')
      expect(att.safeName).toMatch(/^重名(_2)?\.txt$/)
      const disk = await fs.readFile(att.absolutePath, 'utf8')
      expect(bodies).toContain(disk)
    }
    expect(new Set(inbound!.attachments.map((a) => a.safeName)).size).toBe(2)
  })

  it('己方出站 messageId 不进入 5 分钟连发缓冲，但用户主动引用该消息时仍允许下载', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-sent-guard-'))
    tempDirs.push(dataDir)

    const client = new FakeLarkBotClient({ appId: 'cli_p1', botOpenId: 'ou_bot_p1' })
    const burstBuffer = new BurstAttachmentBuffer()
    const handler = new InboundHandler({
      projectId: 'p1',
      botOpenId: 'ou_bot_p1',
      router: new Router('p1', { getBinding: vi.fn().mockResolvedValue(undefined) } as any),
      dedup: new Dedup(1000),
      attachments: new AttachmentService(dataDir),
      burstBuffer,
      dispatcher: { isBusy: async () => false },
    })

    // 模拟 bot 通过 sendArtifact 上传了一张图并登记了出站 messageId
    handler.recordSentMessageId('om_bot_artifact_1')

    // 即使事件缺失 senderType: 'bot'，命中己方出站 ID 也不得进入 5 分钟连发缓冲
    const echoed = {
      messageId: 'om_bot_artifact_1',
      chatId: 'oc_test',
      senderId: 'ou_unknown_sender',
      chatType: 'group',
      chatMode: 'normal',
      content: '[image]',
      rawContentType: 'image',
      resources: [{ type: 'image', fileKey: 'img_bot_1', fileName: 'preview.png' }],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: Date.now(),
    } as unknown as NormalizedMessage
    expect(await handler.handleMessage(echoed, client)).toBeNull()
    expect(burstBuffer.peekCount('oc_test', undefined, 'ou_unknown_sender')).toBe(0)

    // 用户主动引用这条 bot 发出的消息：必须放行下载
    client.rawMessages.set('om_bot_artifact_1', [
      {
        message_id: 'om_bot_artifact_1',
        msg_type: 'image',
        sender: { id: 'ou_bot_p1', sender_type: 'app' },
        body: { content: JSON.stringify({ image_key: 'img_bot_1' }) },
      } as unknown as ApiMessageItem,
    ])
    client.resources.set('om_bot_artifact_1:img_bot_1', async () => ({
      buffer: Buffer.from('png-bytes'),
      contentType: 'image/png',
    }))

    const userReply = {
      messageId: 'om_user_reply_1',
      chatId: 'oc_test',
      senderId: 'ou_user_1',
      senderType: 'user',
      chatType: 'group',
      chatMode: 'normal',
      replyToMessageId: 'om_bot_artifact_1',
      content: '这张图左边边距不对，改一下',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: true,
      createTime: Date.now(),
    } as unknown as NormalizedMessage

    const inbound = await handler.handleMessage(userReply, client)
    expect(inbound).not.toBeNull()
    expect(inbound!.attachments).toHaveLength(1)
    expect(inbound!.attachments[0]!.source).toBe('reply')
    expect(await fs.readFile(inbound!.attachments[0]!.absolutePath, 'utf8')).toBe('png-bytes')
  })
})
