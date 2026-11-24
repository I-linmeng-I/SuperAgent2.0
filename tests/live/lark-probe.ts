import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LarkCommLayer } from '../../src/lark/index.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import type { InboundMessage } from '../../src/domain/message.js'

async function main() {
  console.log('加载工作区配置...')
  const { global, projects, defaultProject } = await loadWorkspaceConfig()
  console.log(`Loaded ${projects.length} projects. Default: ${defaultProject.id}`)

  const comm = new LarkCommLayer({
    projects,
    defaultProjectId: global.defaultProjectId,
    failFastOnConnect: false,
    onPermissionAlert: (res) => {
      console.error(`\n[ALERT] 项目 ${res.projectId} (App ${res.appId}) 权限缺失:`)
      for (const m of res.missingRequired) {
        console.error(`  - ${m.scope} : ${m.description}`)
      }
    },
    reconnect: { keepaliveIntervalMs: 15000, staleTimeoutMs: 60000 },
  })

  comm.onStatusChange((evt) => {
    const s = evt.snapshot
    const health = s.status === 'connected' ? 'ok' : s.status === 'error' || s.status === 'disconnected' ? 'down' : 'degraded'
    console.log(
      `[STATUS] ${evt.projectId}: ${evt.previousStatus || 'none'} -> ${s.status} (health=${health}, ws=${s.wsState ?? '-'}, retries=${s.reconnectAttempts}, next=${s.nextReconnectAt ? new Date(s.nextReconnectAt).toISOString() : 'none'}, outbox=${s.pendingOutboxCount})`,
    )
  })

  console.log('\n启动 LarkCommLayer 长连接...')
  await comm.start(async (msg: InboundMessage) => {
    console.log(
      `\n>>> [INBOUND] kind=${msg.kind} 项目=${msg.projectId} default兜底=${msg.isDefaultRoute} 模式=${msg.deliveryMode}`,
    )
    console.log(`    topicId=${msg.topicId || 'none'} taskId=${msg.taskId || 'none'}`)

    if (msg.kind === 'card_action') {
      console.log(`    [CARD ACTION] 操作者=${msg.senderName || 'unknown'} (${msg.userId})`)
      console.log(`    Payload=`, JSON.stringify(msg.cardAction, null, 2))
      const actionTaskId =
        msg.taskId ??
        (typeof (msg.cardAction?.value as Record<string, unknown> | undefined)?.taskId === 'string'
          ? String((msg.cardAction?.value as Record<string, unknown>).taskId)
          : undefined)
      if (actionTaskId) {
        const binding = await comm.getTopicBindingByTask(msg.projectId, actionTaskId)
        if (binding) {
          await comm.sendToTask({
            projectId: msg.projectId,
            taskId: actionTaskId,
            format: 'text',
            content: `[Probe Card Callback] 已收到按钮回调：${JSON.stringify(msg.cardAction?.value)}`,
          })
        }
      }
      return
    }

    const text = msg.text.trim()
    console.log(`    Sender=${msg.senderName || 'unknown'} (${msg.userId})`)
    console.log(`    Text: ${text || '(无纯文本)'}`)

    if (msg.attachments.length > 0) {
      console.log(
        `    Attachments: ${msg.attachments.length} 个 (staged=${msg.attachmentBundle?.staged ?? false}, hash=${msg.attachmentBundle?.hash ?? 'none'})`,
      )
      for (const att of msg.attachments) {
        console.log(
          `      - ${att.safeName} [${att.kind}] size=${att.size} sha256=${att.sha256.slice(0, 8)} status=${att.archiveStatus || 'normal'} path=${att.absolutePath}`,
        )
      }
    }

    // 指令 1：话题外模拟并入旧任务（不新建话题，在旧任务话题内复述 [user] <原文>）
    // 用法：/attach <taskId> <补充内容>
    if (text.startsWith('/attach ')) {
      const rest = text.slice(8).trim()
      const spaceIdx = rest.indexOf(' ')
      const targetTaskId = spaceIdx > 0 ? rest.slice(0, spaceIdx).trim() : rest
      const relayText = spaceIdx > 0 ? rest.slice(spaceIdx + 1).trim() : '(空)'
      await comm.relayUserMessageToTask({
        projectId: msg.projectId,
        taskId: targetTaskId,
        text: relayText,
        ...(msg.attachmentBundle?.staged ? { stagingAttachmentHash: msg.attachmentBundle.hash } : {}),
      })
      console.log(`    [ATTACH] 已将话题外消息复述至旧任务 ${msg.projectId}/${targetTaskId} 话题内，未建新话题`)
      return
    }

    // 指令 2：话题内手动绑定 /bind <taskId>
    if (text.startsWith('/bind ')) {
      const taskId = text.slice(6).trim()
      if (msg.topicId) {
        await comm.saveTopicBinding({
          projectId: msg.projectId,
          topicId: msg.topicId,
          taskId,
          chatId: msg.chatId,
          rootMessageId: msg.messageId,
        })
        console.log(`    [BIND] 绑定话题 ${msg.topicId} -> 任务 ${taskId}`)
        await comm.sendToTask({
          projectId: msg.projectId,
          taskId,
          format: 'text',
          content: `[Probe] 已将当前话题绑定至任务 ${taskId}（topicId=${msg.topicId}）。重启后仍生效。`,
        })
      } else {
        console.log(`    [BIND Failed] 当前不在话题内`)
      }
      return
    }

    // 若消息尚未绑定任务（话题外新消息）：自动开新任务并创建真实飞书话题
    let activeTaskId = msg.taskId
    if (!activeTaskId) {
      activeTaskId = `task-${Date.now().toString(36)}`
      const opened = await comm.openTaskTopic({
        projectId: msg.projectId,
        taskId: activeTaskId,
        chatId: msg.chatId,
        triggerMessageId: msg.messageId,
        initialText: `[Probe] 已创建任务 ${activeTaskId}（项目=${msg.projectId}, default兜底=${msg.isDefaultRoute}）。后续回复均在本话题内。`,
        title: text.slice(0, 30) || activeTaskId,
        ...(msg.attachmentBundle?.staged ? { stagingAttachmentHash: msg.attachmentBundle.hash } : {}),
      })
      console.log(
        `    [NEW TOPIC] project=${msg.projectId} task=${activeTaskId} topicId=${opened.binding.topicId} root=${opened.binding.rootMessageId}`,
      )
      if (!text.startsWith('/')) {
        return
      }
    }

    // 以下指令全部在 activeTaskId 对应的话题内执行
    if (text === '/card') {
      console.log(`    [CARD] Sending merge card into task ${activeTaskId}...`)
      await comm.sendMergeCard({
        projectId: msg.projectId,
        taskId: activeTaskId,
        title: `测试 PR 合并 (${activeTaskId})`,
        summary: '这是一张在真实任务话题内发出的合并审批测试卡片，点击按钮将回传 topicId 与 taskId',
        prUrl: 'https://github.com/example/repo/pull/1',
        conflictFiles: ['package.json'],
      })
      return
    }

    if (text === '/file') {
      const tmpFile = path.join(os.tmpdir(), `sa2-probe-${activeTaskId}.txt`)
      await fs.writeFile(tmpFile, `SuperAgent 2.0 探针测试文件\nproject=${msg.projectId}\ntask=${activeTaskId}\n`, 'utf8')
      await comm.sendToTask({
        projectId: msg.projectId,
        taskId: activeTaskId,
        format: 'file',
        content: { filePath: tmpFile, fileName: `probe-${activeTaskId}.txt` },
      })
      console.log(`    [FILE] 已向任务 ${activeTaskId} 发送文件 ${tmpFile}`)
      return
    }

    if (text === '/outbox-test') {
      const outbox = comm.getOutbox(msg.projectId)
      outbox.pause()
      console.log(`    [OUTBOX] 队列已挂起，准备向任务 ${activeTaskId} 塞入 3 条消息...`)
      for (let i = 1; i <= 3; i++) {
        await comm.sendToTask({
          projectId: msg.projectId,
          taskId: activeTaskId,
          format: 'text',
          content: `[Probe Outbox Test] 任务 ${activeTaskId} 离线缓冲消息 ${i}/3`,
        })
      }
      console.log(`    [OUTBOX] 3 条消息已落盘。发送 /outbox-resume 或重启探针后将按序补发回本话题。`)
      return
    }

    if (text === '/outbox-resume') {
      console.log(`    [OUTBOX] 恢复队列排空...`)
      await comm.resumeOutbox(msg.projectId)
      return
    }

    // 话题内普通消息：在当前任务话题内回复
    await comm.sendToTask({
      projectId: msg.projectId,
      taskId: activeTaskId,
      format: 'text',
      content: `[Probe Topic Echo] project=${msg.projectId} task=${activeTaskId} topic=${msg.topicId}\n文本: ${text || '(空)'}\n附件数: ${msg.attachments.length}`,
    })
  })

  console.log('\n检查各项目权限...')
  for (const p of projects) {
    const res = await comm.checkPermissions(p.id)
    console.log(`[PERM] ${p.id}: ${res.ok ? '全绿通过' : '有缺失'}`)
  }

  console.log('\n✅ 探针就绪（话题模式）。按 Ctrl+C 退出。')

  process.on('SIGINT', async () => {
    console.log('\n[Probe] 接收到退出信号，正在安全关闭连接...')
    await comm.stop()
    process.exit(0)
  })
}

main().catch((err) => {
  console.error('[Probe Error]', err)
  process.exit(1)
})
