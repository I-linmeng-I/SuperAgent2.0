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
import type { FileChangeStat } from '../../src/git/index.js'
import { RealLarkBotClient } from '../../src/lark/client.js'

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
  '> 设置页新增「模型」分组，读写 `data/harness.json` 的 `maxOutputTokens`；字段描述与默认值的单一来源仍是 `src/config/defaults.ts`。',
])

const PLAN_SECTIONS = joinLines([
  '## 待办',
  '',
  '- [ ] **Ping 路线 A / B 未定** —— 阻塞第 2 步',
  '- [ ] 记事本与 Ping：同一页还是两个页面 —— 未定',
  '- [ ] 笔记数据存放位置 —— 未定',
  '- [ ] 第 2 步・工作流 —— 未开始',
  '- [ ] 第 3 步・协作约定 —— 未开始',
  '',
  '## 风险',
  '',
  '- <font color="#be9e71">⚠️ 若最终选 B，「能 ping 指定 IP」须改为「可达性探测」，定位段要再改一次</font>',
  '- <font color="#be9e71">⚠️ 本轮产出仅文档，未起网页服务（端口 4400 未使用），功能零验证</font>',
  '',
  '## 进度与判定',
  '',
  '| 步骤 | 状态 |',
  '| --- | --- |',
  '| 1・项目定位 | 部分完成（已确认落盘，Ping 形态未定） |',
  '| 2・工作流 | 未开始 |',
  '| 3・协作约定 | 未开始 |',
])

/** 场景 A 的正文：一轮完整播报 */
const BODY_FULL = joinLines([NARRATIVE, '', SELF_REPORTED_CHANGES, '', PLAN_SECTIONS])

/** 场景 B 的正文：工人做错了，门禁挂了 */
const BODY_FAILED = joinLines([
  '> 我把设置页的「模型」分组连同校验一起改完了。',
  '',
  '**assets.ts** `src/panel/`',
  '',
  '> 设置页新增「模型」分组，读写 `data/harness.json` 的 `maxOutputTokens`。',
  '',
  '## 待办',
  '',
  '- [ ] 补 `maxOutputTokens` 的写入用例',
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

const CHANGED_FILES_FULL: FileChangeStat[] = [
  { path: 'README.md', insertions: 31, deletions: 8, binary: false },
  { path: 'src/panel/assets.ts', insertions: 120, deletions: 8, binary: false },
  // 二进制项：验证「二进制」这种无行数的着色
  { path: 'docs/private/lark-comm-layer.drawio', insertions: 0, deletions: 0, binary: true },
]

const GATE_PASS: GateResultSummary = {
  status: 'pass',
  passedKinds: ['file_exists', 'command_pass'],
  gates: [
    { id: 'file-readme', type: 'file_exists', ok: true, path: 'README.md' },
    { id: 'file-assets', type: 'file_exists', ok: true, path: 'src/panel/assets.ts' },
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
        ' FAIL  tests/panel/settings.test.ts > 设置页 > 写入 maxOutputTokens',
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
  reason: '设置页没写入 maxOutputTokens，用例失败。',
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

      const send = async (content: string): Promise<string> => {
        const message = { projectId: project.id, chatId, format: 'markdown' as const, content }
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

      for (const scenario of SCENARIOS) {
        const content = formatHandoffMessage({
          workerLine: '预览',
          workerText: formatWorkerBlock({ agent: 'worker', text: scenario.body }),
          decision: scenario.decision,
          ...(scenario.gate ? { gate: scenario.gate } : {}),
          entryAgent: 'worker',
        })

        // eslint-disable-next-line no-console
        console.log(`\n===== ${scenario.label} =====\n${content}\n`)

        const messageId = await send(content)
        // eslint-disable-next-line no-console
        console.log(`[card-preview] 已发送 ${scenario.label} → ${messageId}`)
      }
    },
    SCENARIO_TIMEOUT_MS,
  )
})
