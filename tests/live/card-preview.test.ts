/**
 * 播报卡真机预览：把排版层的产物经**生产同一条通道**发到真实飞书群。
 *
 * 为什么单独一份：`<font color>` 认不认、`- [X]` 保不保得住 checkbox，只有
 * 真飞书能答；离线单测只能保证字符串拼对了。这里连的就是生产用的
 * `formatHandoffMessage` + `format:'markdown'`（`Notifier` 走的那条路）。
 *
 * 刻意放在 `tests/live/` 下 —— 全量回归默认 `--exclude "tests/live/**"`，
 * 因为这会真发消息。显式运行：
 *
 *   npx vitest run tests/live/card-preview.test.ts
 *
 * 目标群优先级：`CARD_PREVIEW_CHAT_ID` 环境变量 > 项目 `larkChatId` > 内置测试群。
 */

import path from 'node:path'

import { afterAll, describe, it } from 'vitest'

import type { TaskDecision } from '../../src/agents/decision.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import type { GateResultSummary } from '../../src/flows/gate.js'
import { formatHandoffMessage, formatWorkerBlock } from '../../src/flows/notify.js'
import { renderBodyElements } from '../../src/flows/render-card.js'
import type { FileChangeStat } from '../../src/git/index.js'
import { RealLarkBotClient } from '../../src/lark/client.js'
import { buildMergeCard } from '../../src/lark/outbound.js'
import { buildServiceElements, buildUndoRoundButtonColumn } from '../../src/lark/service-card.js'
import {
  THINKING_PANEL_ID,
  buildCollapseThinkingPatch,
  buildThinkingCard,
  buildThinkingSegment,
  buildTitleThinkingPatch,
  thinkingSegmentIds,
} from '../../src/lark/thinking-card.js'
import { createThinkingStreamController } from '../../src/flows/thinking-stream.js'

/** 与 `tests/live/lark-real.test.ts` 同一个测试群 */
const FALLBACK_CHAT_ID = 'oc_f831fc6197d27b868554c46e515cc49b'

/** 三个场景各自一张卡，条数固定 —— 预览不随机，重复跑结果一致 */
const SCENARIO_TIMEOUT_MS = 60_000

function joinLines(lines: readonly string[]): string {
  return lines.join('\n')
}

/** 正文叙述部分（`## [worker]` 头由 `formatWorkerBlock` 生成） */
const NARRATIVE = joinLines([
  '> 待你拍板：**Ping 走 A 还是 B？** 定了这条路，第 2 步才开得动。',
  '',
  '记事本部分：**纯前端 + TypeScript 够用，不需要 Node 后端。**',
  '',
  '但有一点必须先说清：',
  '',
  '- **Ping 是浏览器做不到的**。ICMP 需要 raw socket，浏览器没有这个权限，也读不到底层结果。',
  '- 所以「真 ping + 只做前端 + 不上本机进程」三件事凑不齐，必须弃一个。',
  '- 顺带澄清：`tsc` / `vite` 是**开发时工具**，用它不等于上了运行时后端。真正的岔路只在 Ping。',
  '',
  '| 选项 | 做法 | 代价 |',
  '| --- | --- | --- |',
  '| **A**（倾向） | 加最小本机后端执行真 ping，网页调它 | 需要一个本机进程 |',
  '| **B** | 纯前端放弃 ICMP，改可达性探测 | 只对开了 Web 服务的目标有意义，很多 IP 直接失败 |',
])

/**
 * 工人自己写的 `## 本轮修改`。
 *
 * 保留它是有意的：`renderHandoffCard` 先从这里抽「文件名 → 一句话简介」，
 * 再用 git 的真实行数重渲染整节 —— 预览要走同一条路，所以简介必须写在这儿。
 */
const SELF_REPORTED_CHANGES = joinLines([
  '## 本轮修改',
  '',
  '**README.md**',
  '',
  '> 「项目定位」补了「实现以前端为主、用 TypeScript 写」与「是否需要后端」两行；「待确认」段把 Ping 形态列成 A/B 两条。',
  '',
  '**assets.ts** `src/panel/`',
  '',
  '> 设置页新增「模型」分组，读写 `data/harness.json` 的 `contextLength`；字段描述与默认值的单一来源仍是 `src/config/defaults.ts`。',
])

/** 场景 A 的正文：一轮完整播报（不再塞无用的「进度与判定」表格） */
const BODY_FULL = joinLines([NARRATIVE, '', SELF_REPORTED_CHANGES])

/** 场景 B 的正文：工人做错了，门禁挂了 */
const BODY_FAILED = joinLines([
  '> 我把设置页的「模型」分组连同校验一起改完了。',
  '',
  '**assets.ts** `src/panel/`',
  '',
  '> 设置页新增「模型」分组，读写 `data/harness.json` 的 `contextLength`。',
  '',
  '## 待办',
  '',
  '- [ ] 补 `contextLength` 的写入用例',
  '- [ ] 再跑一次全量测试',
])

/** 场景 C 的正文：没有改动、没有门禁，只提一个问题 */
const BODY_QUESTION = joinLines([
  '> 这里有件事我没法自己决定。',
  '',
  '「笔记导出」要不要支持 Markdown 以外的格式？现在只有 JSON 与 TXT 两种。',
  '',
  '支持的话，`pdf` 需要额外依赖（约 3 MB），`docx` 要模板文件。',
])

/** 模拟真实编码场景：20 个文件修改 + 20 个文件验证 */
const CHANGED_FILES_FULL: FileChangeStat[] = [
  { path: 'README.md', insertions: 31, deletions: 8, binary: false },
  { path: 'src/panel/assets.ts', insertions: 120, deletions: 8, binary: false },
  { path: 'src/panel/settings.ts', insertions: 84, deletions: 12, binary: false },
  { path: 'src/panel/server.ts', insertions: 45, deletions: 6, binary: false },
  { path: 'src/flows/render-card.ts', insertions: 162, deletions: 48, binary: false },
  { path: 'src/flows/notify.ts', insertions: 95, deletions: 31, binary: false },
  { path: 'src/flows/worker-report.ts', insertions: 42, deletions: 19, binary: false },
  { path: 'src/flows/inbound.ts', insertions: 28, deletions: 4, binary: false },
  { path: 'src/flows/merge-decision.ts', insertions: 33, deletions: 7, binary: false },
  { path: 'src/lark/outbound.ts', insertions: 54, deletions: 18, binary: false },
  { path: 'src/lark/service-card.ts', insertions: 47, deletions: 9, binary: false },
  { path: 'src/lark/client.ts', insertions: 16, deletions: 3, binary: false },
  { path: 'src/domain/ports.ts', insertions: 22, deletions: 5, binary: false },
  { path: 'src/config/defaults.ts', insertions: 18, deletions: 2, binary: false },
  { path: 'tests/flows/render-card.test.ts', insertions: 210, deletions: 64, binary: false },
  { path: 'tests/flows/handoff-notify.test.ts', insertions: 38, deletions: 14, binary: false },
  { path: 'tests/flows/merge-card-body.test.ts', insertions: 29, deletions: 11, binary: false },
  { path: 'tests/flows/service-card-audit.test.ts', insertions: 44, deletions: 27, binary: false },
  { path: 'tests/flows/bootstrap.test.ts', insertions: 6, deletions: 6, binary: false },
  { path: 'docs/private/lark-comm-layer.drawio', insertions: 0, deletions: 0, binary: true },
]

const GATE_PASS: GateResultSummary = {
  status: 'pass',
  passedKinds: ['file_exists', 'command_pass'],
  gates: [
    ...CHANGED_FILES_FULL.map((file, idx) => ({
      id: `file-${idx + 1}`,
      type: 'file_exists' as const,
      ok: true,
      path: file.path,
    })),
    {
      id: 'test',
      type: 'command_pass',
      ok: true,
      command: 'npm test',
      exitCode: 0,
      outputTail: joinLines([
        ' Test Files  91 passed (91)',
        '      Tests  829 passed | 1 skipped (830)',
        '   Duration  42.18s',
      ]),
    },
    // 无输出：验证「不生成空代码块」
    { id: 'tsc', type: 'command_pass', ok: true, command: 'npm run tsc', exitCode: 0 },
  ],
  changedFiles: CHANGED_FILES_FULL,
}

const GATE_FAIL: GateResultSummary = {
  status: 'fail',
  passedKinds: [],
  failedId: 'test',
  gates: [
    // 未通过：验证 `- [ ]` 的观感
    { id: 'file-settings', type: 'file_exists', ok: false, path: 'src/panel/settings.ts' },
    {
      id: 'test',
      type: 'command_pass',
      ok: false,
      command: 'npm test',
      exitCode: 1,
      outputTail: joinLines([
        ' FAIL  tests/panel/settings.test.ts > 设置页 > 写入 contextLength',
        ' AssertionError: expected undefined to be 4096',
        '  ❯ tests/panel/settings.test.ts:41:24',
        '',
        ' Test Files  1 failed | 90 passed (91)',
        '      Tests  1 failed | 828 passed | 1 skipped (830)',
      ]),
    },
    // 超时：验证第三种结论行
    {
      id: 'e2e',
      type: 'command_pass',
      ok: false,
      command: 'npm run e2e',
      exitCode: null,
      timedOut: true,
      outputTail: '> super-agent@2.0.0 e2e\n> node scripts/e2e.js\n\n[1/12] 启动飞书长连接…',
    },
  ],
  changedFiles: [{ path: 'src/panel/assets.ts', insertions: 42, deletions: 0, binary: false }],
}

const DECISION_PASS: TaskDecision = {
  verdict: 'PASS',
  action: '正常流转',
  to_agent: null,
  cited_fact_ids: ['F3'],
  reason: '文档与门禁均已完成，待你确认合并。',
}

const DECISION_REJECT: TaskDecision = {
  verdict: 'REJECT',
  action: '打回修改',
  to_agent: 'worker',
  cited_fact_ids: ['F1', 'F7'],
  reason: '设置页没写入 contextLength，用例失败。',
}

const DECISION_UNCERTAIN: TaskDecision = {
  verdict: 'UNCERTAIN',
  action: '转人工',
  to_agent: null,
  cited_fact_ids: [],
  reason: '导出格式属产品取舍，需你拍板。',
}

interface Scenario {
  label: string
  body: string
  decision: TaskDecision
  gate?: GateResultSummary
}

const SCENARIOS: Scenario[] = [
  { label: 'A · 一轮完整播报（判定通过）', body: BODY_FULL, decision: DECISION_PASS, gate: GATE_PASS },
  { label: 'B · 门禁挂了（判定驳回）', body: BODY_FAILED, decision: DECISION_REJECT, gate: GATE_FAIL },
  { label: 'C · 无改动无门禁（判定不确定）', body: BODY_QUESTION, decision: DECISION_UNCERTAIN },
]

describe('播报卡真机预览', () => {
  let client: RealLarkBotClient | undefined
  let connected = false

  afterAll(async () => {
    if (client && connected) await client.disconnect()
  })

  it(
    '把三种播报姿态发到真实飞书群',
    async () => {
      const dataDir = path.resolve('data')
      const config = await loadWorkspaceConfig(dataDir)
      const project = config.projects[0]
      if (!project) throw new Error('data/projects 下没有可用项目配置')

      const chatId =
        process.env.CARD_PREVIEW_CHAT_ID?.trim() || project.larkChatId?.trim() || FALLBACK_CHAT_ID

      client = new RealLarkBotClient({
        appId: project.appId,
        appSecret: project.appSecret,
        connectTimeoutMs: 20_000,
        httpTimeoutMs: 20_000,
      })

      const send = async (card: Record<string, unknown>): Promise<string> => {
        const message = { projectId: project.id, chatId, format: 'card' as const, content: card }
        try {
          const result = await client!.sendMessage(message)
          return result.messageId
        } catch (first) {
          // `sendMessage` 正常不需要长连接；万一 SDK 要求，连接一次再重试，只重试一次
          if (connected) throw first
          await client!.connect()
          connected = true
          const result = await client!.sendMessage(message)
          return result.messageId
        }
      }

      // eslint-disable-next-line no-console
      console.log(`\n[card-preview] bot=${project.id} chatId=${chatId}`)

      for (let idx = 0; idx < SCENARIOS.length; idx += 1) {
        const scenario = SCENARIOS[idx]!
        const content = formatHandoffMessage({
          workerLine: '预览',
          workerText: formatWorkerBlock({ agent: 'worker', text: scenario.body }),
          decision: scenario.decision,
          ...(scenario.gate ? { gate: scenario.gate } : {}),
          entryAgent: 'worker',
          done: idx === 0 ? ['补齐 README 项目定位', '新增设置页模型分组'] : [],
          todos: idx === 0 ? ['Ping 路线 A/B 待拍板'] : ['修复 contextLength 写入测试'],
          risks: idx === 0 ? ['若选 B，需把「能 ping 指定 IP」改成可达性探测'] : [],
          contextUsage: { tokens: 61234, limit: 262144 },
        })
        const stripped = content.replace(/^#{1,2}\s+\[worker\]\n+/, '')
        const undoColumn = buildUndoRoundButtonColumn({
          projectId: project.id,
          taskId: 'preview-task',
        })
        const actionElements: Record<string, unknown>[] =
          idx === 0
            ? [
                { tag: 'hr' },
                ...buildServiceElements(
                  {
                    projectId: project.id,
                    taskId: 'preview-task',
                    label: '网页设置页预览',
                    command: 'npm',
                    args: ['run', 'dev'],
                    port: 4402,
                  },
                  { embedded: true, extraButtonColumns: [undoColumn] },
                ),
              ]
            : [
                { tag: 'hr' },
                {
                  tag: 'column_set',
                  flex_mode: 'none',
                  horizontal_spacing: 'small',
                  columns: [undoColumn],
                },
              ]

        const card = buildMergeCard({
          projectId: project.id,
          taskId: 'preview-task',
          title: '[worker]',
          buttons: [],
          elements: [...renderBodyElements(stripped), ...actionElements],
        })

        // eslint-disable-next-line no-console
        console.log(`\n===== ${scenario.label} =====\n`)

        const messageId = await send(card)
        // eslint-disable-next-line no-console
        console.log(`[card-preview] 已发送 ${scenario.label} → ${messageId}`)
      }
    },
    SCENARIO_TIMEOUT_MS,
  )

  it(
    '流式思考过程卡：外层总面板 + 内层按 DSH 分段 → 结束后自动折叠收起',
    async () => {
      const dataDir = path.resolve('data')
      const config = await loadWorkspaceConfig(dataDir)
      const project = config.projects[0]
      if (!project) throw new Error('data/projects 下没有可用项目配置')

      const chatId =
        process.env.CARD_PREVIEW_CHAT_ID?.trim() || project.larkChatId?.trim() || FALLBACK_CHAT_ID

      client = new RealLarkBotClient({
        appId: project.appId,
        appSecret: project.appSecret,
        connectTimeoutMs: 20_000,
        httpTimeoutMs: 20_000,
      })

      const ctrl = createThinkingStreamController({
        agent: 'worker',
        throttleMs: 300,
        open: async () => {
          const created = await client!.createAndSendStreamingCard({
            chatId,
            card: buildThinkingCard({ projectId: 'preview', taskId: 'preview', agent: 'worker' }),
          })
          const cardId = created.cardId
          const messageId = created.messageId
          let seq = 1
          let segmentSeq = 0
          // eslint-disable-next-line no-console
          console.log(`[thinking-preview] 已发送流式卡 → messageId=${messageId} cardId=${cardId}`)
          return {
            appendSegment: async (kind, titleMarkdown) => {
              const n = ++segmentSeq
              const { panel, body } = thinkingSegmentIds(n)
              await client!.addCardElements(
                cardId,
                THINKING_PANEL_ID,
                [buildThinkingSegment({ seq: n, kind, titleMarkdown, expanded: true })],
                seq++,
              )
              return {
                update: async (content) => {
                  await client!.streamCardElementContent(cardId, body, content, seq++)
                },
                close: async (titleMd) => {
                  await client!.patchCardElement(
                    cardId,
                    panel,
                    buildCollapseThinkingPatch(titleMd),
                    seq++,
                  )
                },
                remove: async () => {
                  await client!.deleteCardElement(cardId, panel, seq++)
                },
                retitle: async (titleMd) => {
                  await client!.patchCardElement(
                    cardId,
                    panel,
                    buildTitleThinkingPatch(titleMd),
                    seq++,
                  )
                },
              }
            },
            retitle: async (titleMarkdown) => {
              await client!.patchCardElement(
                cardId,
                THINKING_PANEL_ID,
                buildTitleThinkingPatch(titleMarkdown),
                seq++,
              )
            },
            finish: async (summaryMarkdown) => {
              await client!.patchCardElement(
                cardId,
                THINKING_PANEL_ID,
                buildCollapseThinkingPatch(summaryMarkdown),
                seq++,
              )
              await client!.updateCardSettings(
                cardId,
                {
                  config: {
                    streaming_mode: false,
                    summary: { content: summaryMarkdown.replace(/\*\*/g, '') },
                  },
                },
                seq++,
              )
              // eslint-disable-next-line no-console
              console.log(`[thinking-preview] 已自动折叠并关闭流式模式 → 末序号=${seq - 1}`)
            },
          }
        },
      })

      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
      ctrl.onActivity({ kind: 'reasoning', text: '先跑一下类型检查，再翻一下渲染层的代码。' })
      await sleep(800)
      // 终端运行时报告失败：标题红叉（不带退出码），正文只留输出末尾 10 行
      ctrl.onActivity({ kind: 'tool', text: 'npm run typecheck', toolName: 'powershell', shell: true })
      await sleep(600)
      ctrl.onActivity({
        kind: 'tool-result',
        text: 'npm run typecheck',
        toolName: 'powershell',
        command: 'npm run typecheck',
        ok: false,
        output: [
          '> superagent@0.0.1 typecheck',
          '> tsc --noEmit',
          '',
          "src/flows/thinking-stream.ts(214,7): error TS2322: Type 'string | undefined' is not assignable to type 'string'.",
          "src/lark/thinking-card.ts(88,3): error TS2532: Object is possibly 'undefined'.",
          '',
          'Found 2 errors in 2 files.',
        ].join('\n'),
      })
      await sleep(700)
      ctrl.onActivity({
        kind: 'tool',
        text: 'src/flows/render-card.ts',
        toolName: 'view',
        lineFrom: 1,
        lineTo: 60,
      })
      await sleep(600)
      ctrl.onActivity({ kind: 'tool', text: 'renderBodyElements', toolName: 'grep' })
      await sleep(600)
      ctrl.onActivity({
        kind: 'reasoning',
        text: '确认折叠面板、颜色枚举和流式更新接口全部对齐，准备执行类型检查与单元测试。',
      })
      await sleep(800)
      // 终端成功：▶ + 命令，正文是输出尾行
      ctrl.onActivity({ kind: 'tool', text: 'npx vitest run tests/flows', toolName: 'powershell', shell: true })
      await sleep(600)
      ctrl.onActivity({
        kind: 'tool-result',
        text: 'npx vitest run tests/flows',
        toolName: 'powershell',
        command: 'npx vitest run tests/flows',
        ok: true,
        output: Array.from({ length: 14 }, (_, i) => `tests/flows/case-${i + 1}.test.ts passed`).join('\n'),
      })
      // 留一段时间给用户看「最新一段展开、前面几段已收起」的在跑状态
      // eslint-disable-next-line no-console
      console.log('[thinking-preview] 保持展开中 15s，请查看「最新段展开、旧段收起」')
      await sleep(15_000)

      await ctrl.finish()
    },
    SCENARIO_TIMEOUT_MS,
  )
})
