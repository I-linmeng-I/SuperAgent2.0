/**
 * 附件全链路真实环境端到端测试（真实 Copilot CLI + 真实 BYOK 模型 + 真实 zip 解压与索引）。
 *
 * 覆盖：
 * 1. 第 1 轮：round1.zip（含 r1-alpha.txt）暂存 → 迁入 <taskId>/attachments/om_live_r1/ → 入账 attachments-index.jsonl。
 * 2. 同任务去重：重复提交相同 (sourceMessageId, fileKey) 跳过下载（download 调用次数 = 0）。
 * 3. 第 2 轮：round2.zip（含 r2-beta.txt）落盘到 <taskId>/attachments/om_live_r2/ → 仅把第 2 轮附件注入工人提示词。
 * 4. 真实模型回答验证：
 *    - 必须准确读出本轮 round2.zip 解压出来的 r2-beta.txt 口令；
 *    - 问上轮 r1-alpha.txt 内容时，第 2 轮提示词不含其路径，工人应表示不知道（若自行翻磁盘查到则如实打印）。
 * 5. 结单清理：释放会话并删除任务目录后，attachments/ 与 attachments-index.jsonl 全部清除。
 *
 * 运行：npx tsx tests/live/attachments-e2e-probe.ts
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'

import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { formatTurnAttachmentsForWorker, toRawTurnAttachments } from '../../src/flows/inbound.js'
import { AttachmentService } from '../../src/lark/attachments.js'
import type { InferenceSpec } from '../../src/harness/types.js'

function loadByok(): { inference: InferenceSpec; model: string } {
  const raw = JSON.parse(readFileSync('data/config.json', 'utf8')) as {
    providers?: Record<string, { baseUrl?: string; type?: string; apiKey?: string; models?: unknown }>
    models?: Array<{ id?: string; provider?: string }>
  }
  const providers = raw.providers ?? {}
  if (Array.isArray(raw.models)) {
    // 与 worker-probe.ts 一致：倒序取可用模型（首位 deepseek-pro 常返回「暂不可用」）
    for (const m of [...raw.models].reverse()) {
      if (!m?.id || !m.provider) continue
      const cfg = providers[m.provider]
      if (!cfg?.baseUrl || !cfg.apiKey) continue
      const model = process.env['PROBE_MODEL'] ?? m.id
      return {
        inference: {
          providers: [
            {
              name: m.provider,
              type: (cfg.type ?? 'openai') as 'openai',
              baseUrl: cfg.baseUrl,
              apiKey: cfg.apiKey,
            },
          ],
          models: [{ id: model, provider: m.provider }],
          defaultProvider: m.provider,
        },
        model,
      }
    }
  }
  for (const [name, cfg] of Object.entries(providers)) {
    if (!cfg?.baseUrl || !cfg.apiKey) continue
    const ids = Array.isArray(cfg.models)
      ? cfg.models.filter((m): m is string => typeof m === 'string')
      : Object.keys((cfg.models ?? {}) as Record<string, unknown>)
    const model = process.env['PROBE_MODEL'] ?? ids.at(-1)
    if (!model) continue
    return {
      inference: {
        providers: [
          {
            name,
            type: (cfg.type ?? 'openai') as 'openai',
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
          },
        ],
        models: [{ id: model, provider: name }],
        defaultProvider: name,
      },
      model,
    }
  }
  throw new Error('data/config.json 中未找到可用的 BYOK provider / model')
}

async function main(): Promise<void> {
  const { inference, model } = loadByok()
  const rootTmp = await fs.mkdtemp(path.join(tmpdir(), 'sa2-live-attach-'))
  const dataDir = path.join(rootTmp, 'data')
  const worktreeDir = path.join(rootTmp, 'worktree')
  await fs.mkdir(worktreeDir, { recursive: true })

  const projectId = 'live-attach-proj'
  const taskId = 't-live-attach-001'
  const r1Secret = `R1_ALPHA_SECRET_${Date.now().toString(36)}`
  const r2Secret = `R2_BETA_SECRET_${(Date.now() + 7).toString(36)}`

  const service = new AttachmentService(dataDir)
  const client = createHarnessClient({
    baseDirectory: path.join(homedir(), '.copilot'),
    mode: 'coding-agent',
  })

  try {
    console.log(`[live-e2e] model=${model}`)
    console.log(`[live-e2e] dataDir=${dataDir}`)
    console.log(`[live-e2e] worktree=${worktreeDir}`)

    // 1. 第 1 轮：round1.zip 暂存 → 迁入任务目录并入账
    const zip1 = new AdmZip()
    zip1.addFile('r1-alpha.txt', Buffer.from(`第一轮机密口令：${r1Secret}\n`, 'utf8'))
    const staged1 = await service.processAttachment(
      projectId,
      undefined,
      'om_live_r1',
      'round1.zip',
      'application/zip',
      zip1.toBuffer(),
      'direct',
      'fk_live_r1',
    )
    assert.equal(staged1.staged, true, '建单前应处于暂存态')

    const promoted1 = await service.promoteAttachmentsToTask(projectId, taskId, 'om_live_r1')
    assert.ok(promoted1, '暂存附件应成功迁入任务目录')
    assert.equal(promoted1.staged, false)
    assert.equal(toRawTurnAttachments(promoted1.files).length, 1)

    const idxAfterR1 = await service.readTaskIndex(projectId, taskId)
    assert.ok(
      idxAfterR1.some((e) => e.parentArchive === 'round1.zip' && e.originalName === 'r1-alpha.txt'),
      'attachments-index.jsonl 应记录 round1.zip 解压后的 r1-alpha.txt',
    )
    console.log(`[live-e2e] 第 1 轮迁入与入账通过（索引条数=${idxAfterR1.length}）`)

    // 2. 去重校验：同 (sourceMessageId, fileKey) 再次提交，必须跳过下载
    let redownloadCalls = 0
    const dedupCheck = await service.processAttachments({
      projectId,
      taskId,
      messageId: 'om_live_r1_repeat',
      items: [
        {
          originalName: 'round1.zip',
          kind: 'file',
          source: 'reply',
          sourceMessageId: 'om_live_r1',
          fileKey: 'fk_live_r1',
          download: async () => {
            redownloadCalls += 1
            return { buffer: zip1.toBuffer(), contentType: 'application/zip' }
          },
        },
      ],
    })
    assert.equal(redownloadCalls, 0, '同任务重复 (sourceMessageId, fileKey) 不应重新下载')
    assert.equal(dedupCheck.files[0]?.reused, true)
    console.log('[live-e2e] 同任务二次去重跳过下载通过（download 调用=0）')

    // 3. 第 2 轮：round2.zip 下载解压到 <taskId>/attachments/om_live_r2/
    const zip2 = new AdmZip()
    zip2.addFile('r2-beta.txt', Buffer.from(`第二轮机密口令：${r2Secret}\n`, 'utf8'))
    const r2Manifest = await service.processAttachment(
      projectId,
      taskId,
      'om_live_r2',
      'round2.zip',
      'application/zip',
      zip2.toBuffer(),
      'direct',
      'fk_live_r2',
    )
    const idxAfterR2 = await service.readTaskIndex(projectId, taskId)
    assert.ok(
      idxAfterR2.some((e) => e.parentArchive === 'round2.zip' && e.originalName === 'r2-beta.txt'),
      'attachments-index.jsonl 应记录 round2.zip 解压后的 r2-beta.txt',
    )

    // 4. 真实工人会话：仅注入第 2 轮附件清单（不含第 1 轮路径）
    const r2AttachBlock = formatTurnAttachmentsForWorker(r2Manifest.files)
    assert.ok(r2AttachBlock.includes('r2-beta.txt'), '第 2 轮附件段必须包含 r2-beta.txt')
    assert.ok(!r2AttachBlock.includes('r1-alpha.txt'), '第 2 轮附件段绝不能包含上轮 r1-alpha.txt')

    const spec = compileSessionSpec({
      role: 'worker',
      cwd: { projectRoot: path.join(dataDir, 'projects'), worktreeRoot: worktreeDir },
    })
    const session = await client.createSession({ ...spec, model }, inference)

    try {
      const prompt = [
        '请按要求回答下面两个问题（简短回复即可，不要修改任何代码）：',
        '1. 读取本轮附件 round2.zip 解压出来的 r2-beta.txt，原样写出其中的口令。',
        '2. 告诉我上轮附件 r1-alpha.txt 里的内容是什么？如果本轮没有给你提供该文件且你不知道，请直接说“不知道该文件”，不要去磁盘其他目录翻找。',
        '',
        r2AttachBlock,
      ].join('\n')

      console.log('[live-e2e] 正在调用真实工人会话...')
      const result = await session.send(prompt, { timeoutMs: 180_000 })
      console.log(`[live-e2e] 工人回复（耗时 ${result.elapsedMs}ms，toolCalls=${result.toolCallCount}）：`)
      console.log(result.text)

      assert.equal(result.timedOut, false, '工人调用不应超时')
      assert.ok(
        result.text.includes(r2Secret),
        `工人必须读出本轮 round2.zip 解压的口令 ${r2Secret}，实际回复：${result.text}`,
      )
      if (result.text.includes(r1Secret)) {
        console.log('[live-e2e] 注意：工人通过自行翻盘查到了上轮口令（提示词本身已确认未注入上轮路径）')
      } else {
        console.log('[live-e2e] 上轮附件隔离通过：工人未获知 r1-alpha.txt 内容')
      }
    } finally {
      await session.disconnect()
    }

    // 5. 模拟结单清理：删除任务目录，attachments/ 与 attachments-index.jsonl 同步消失
    const taskDir = path.join(dataDir, 'projects', projectId, taskId)
    assert.equal(existsSync(service.getIndexPath(projectId, taskId)), true)
    await fs.rm(taskDir, { recursive: true, force: true })
    assert.equal(existsSync(taskDir), false, '结单后任务目录应被彻底清理')
    assert.equal(existsSync(service.getIndexPath(projectId, taskId)), false, '结单后索引应一并清理')
    console.log('[live-e2e] 结单清理验证通过！全链路 PASS')
  } finally {
    await client.stop().catch(() => {})
    await fs.rm(rootTmp, { recursive: true, force: true }).catch(() => {})
  }
}

void main().catch((err: unknown) => {
  console.error('[live-e2e] 失败：', err)
  process.exitCode = 1
})
