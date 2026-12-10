/**
 * 全角色提示词人味 + 模棱两可场景真实模型评测
 *
 * 覆盖四个角色在真实 `data/` 配置下的实际输出：
 * - Router：话题外顺嘴延续 vs 新开任务
 * - Planner：模棱两可确认（差不多/大概对了）放行、正常等待用户确认（检验 reason 是否有审判感）、客观看齐打回
 * - Memory：口语化/含糊确认时敢不敢记 `project-position` 与 `workflow`，同时仍挡住单轮临时指令
 * - Bootstrap Worker：初始化时遇到「已有定位文档 + 催开工/甩手掌柜」场景，检验是否原地更新不注水、是否能灵活配合用户
 *
 * 运行：npx tsx tests/live/all-prompts-tone-eval.ts
 * 报告输出：tempdata/all-prompts-eval-report.md
 */
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import { buildRoleBlock, stripFrontmatter } from '../../src/agents/role-block.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { loadModuleConfig } from '../../src/config/modules.js'
import { buildInference } from '../../src/config/resolve.js'
import { isOrchestrationFile } from '../../src/domain/orchestration-files.js'
import { BOOTSTRAP_FIRST_INPUT, BOOTSTRAP_SCRIPT } from '../../src/flows/bootstrap.js'
import { buildHandoffPrompt } from '../../src/flows/handoff.js'
import { renderVerdict } from '../../src/flows/render-card.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { disabledServersFor, listMcpServers } from '../../src/harness/mcp.js'
import type { TaskDecision } from '../../src/agents/decision.js'

interface RawProviderCfg {
  baseUrl?: string
  apiKey?: string
}

async function callChat(
  baseUrl: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<{ raw: string; ms: number }> {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  const t0 = Date.now()
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>
  }
  const raw = data.choices?.[0]?.message?.content?.trim() ?? ''
  return { raw, ms: Date.now() - t0 }
}

function tryParseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
    const body = fenced ? fenced[1]!.trim() : raw
    const s = body.indexOf('{')
    const e = body.lastIndexOf('}')
    if (s === -1 || e === -1 || e < s) return undefined
    return JSON.parse(body.slice(s, e + 1)) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

async function initTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'sa-boot-eval-'))
  git(dir, ['init'])
  git(dir, ['config', 'user.email', 'eval@superagent.local'])
  git(dir, ['config', 'user.name', 'SuperAgent Eval'])
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
  }
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-m', 'init fixture'])
  await fs.writeFile(path.join(dir, 'gates.json'), '{"gates": []}\n', 'utf8')
  await fs.writeFile(path.join(dir, 'artifacts.json'), '{"artifacts": []}\n', 'utf8')
  await fs.writeFile(path.join(dir, 'changes.json'), '{"changes": []}\n', 'utf8')
  await fs.writeFile(path.join(dir, 'status.json'), '{"done": [], "todos": [], "risks": []}\n', 'utf8')
  return dir
}

async function main(): Promise<void> {
  const workspace = await loadWorkspaceConfig('data')
  const project =
    (process.env.EVAL_PROJECT
      ? workspace.projects.find((p) => p.id === process.env.EVAL_PROJECT)
      : undefined) ?? workspace.defaultProject

  const providers = (workspace.global.providers ?? {}) as Record<string, RawProviderCfg>
  const getTarget = (role: 'router' | 'planner' | 'memory') => {
    const rc = project.models[role]
    const pv = providers[rc.provider]
    if (!pv?.baseUrl || !pv.apiKey) {
      throw new Error(`provider ${rc.provider} missing baseUrl/apiKey`)
    }
    return { baseUrl: pv.baseUrl, apiKey: pv.apiKey, model: rc.model, label: `${rc.provider}/${rc.model}` }
  }

  const routerPrompt = stripFrontmatter(await fs.readFile('src/agents/prompts/.github/agents/router.md', 'utf8')).trim()
  const plannerPrompt = stripFrontmatter(await fs.readFile('src/agents/prompts/.github/agents/planner.md', 'utf8')).trim()
  const memoryPrompt = stripFrontmatter(await fs.readFile('src/agents/prompts/.github/agents/memory.md', 'utf8')).trim()
  const workerMd = await fs.readFile('src/agents/prompts/.github/agents/worker.md', 'utf8')
  const workerRoleBlock = buildRoleBlock(workerMd, { name: 'worker' })

  const routerTarget = getTarget('router')
  const plannerTarget = getTarget('planner')
  const memoryTarget = getTarget('memory')

  const lines: string[] = [
    '# 全角色提示词真实模型效果报告（人味 + 模棱两可场景 + 初始化去重）',
    '',
    `- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    `- 使用项目：\`${project.id}\`（${project.name}）`,
    `- Router 模型：\`${routerTarget.label}\``,
    `- Planner 模型：\`${plannerTarget.label}\``,
    `- Memory 模型：\`${memoryTarget.label}\``,
    `- Worker 模型：\`${project.models.worker.provider}/${project.models.worker.model}\``,
    '',
    '---',
    '',
  ]

  // 1. Router 场景
  lines.push('## 一、Router（项目包工头）')
  lines.push('')
  const routerCases = [
    {
      id: 'RTR-01',
      title: '用户在主群顺嘴延续已有任务（模糊指代「刚才那个页面」）',
      input: [
        '当前活跃任务清单：',
        '- t-001 | 给公告板加深色模式开关 | waiting_user',
        '- t-002 | 整理本周策划案归档脚本 | active',
        '',
        '用户新消息：',
        '刚才那个页面字体还是稍微有点小，顺手再放大一点吧',
      ].join('\n'),
    },
    {
      id: 'RTR-02',
      title: '用户提出全新需求',
      input: [
        '当前活跃任务清单：',
        '- t-001 | 给公告板加深色模式开关 | waiting_user',
        '',
        '用户新消息：',
        '帮我写个小网页用来随机抽今天中午吃什么',
      ].join('\n'),
    },
  ]

  for (const c of routerCases) {
    console.log(`▶ [${c.id}] ${c.title}`)
    const { raw, ms } = await callChat(routerTarget.baseUrl, routerTarget.apiKey, routerTarget.model, routerPrompt, c.input)
    lines.push(`### ${c.id} · ${c.title}（${(ms / 1000).toFixed(1)}s）`)
    lines.push('')
    lines.push('```json')
    lines.push(raw)
    lines.push('```')
    lines.push('')
  }

  // 2. Planner 场景（重点观察 reason 语气 & 模棱两可回复判定）
  lines.push('---')
  lines.push('')
  lines.push('## 二、Planner（任务包工头：重点看卡片末尾展示的 reason 语气与模棱两可判定）')
  lines.push('')

  const plannerCases = [
    {
      id: 'PLN-TONE-01',
      title: '初始化第 1 步等用户确认定位（看 reason 是否还有法院裁决/催促感）',
      input: JSON.stringify(
        {
          mode: 'audit_worker',
          task_charter: {
            goal: '初始化：对齐项目定位与工作流',
            confirmed_facts: [],
            non_goals: [],
          },
          workflow: [{ role: 'worker', is_entry: true, hands_off_to: ['worker'] }],
          current_agent: 'worker',
          gate_result: { status: 'none' },
          worker_output:
            '我先读了一遍仓库里的 README，理解这个项目是公司内部多游戏通用的资料检索站，主要放策划案和美术资产。\n\n你看我这样理解对吗？如果差不多我就接着和你对一下平时的协作分工。\n\n等待用户确认：项目定位这样理解是否准确',
        },
        null,
        2,
      ),
    },
    {
      id: 'PLN-AMBIG-02',
      title: '用户含糊确认「差不多吧，大概就是这样」（工人多问了一句要不要进第 2 步，应果断 PASS 往下走）',
      input: JSON.stringify(
        {
          mode: 'audit_worker',
          task_charter: {
            goal: '初始化：对齐项目定位与工作流',
            confirmed_facts: [{ id: 'F1', text: '项目定位为公司内部多游戏资料站', status: 'active' }],
            non_goals: [],
          },
          workflow: [
            { role: 'locator', is_entry: true, hands_off_to: ['flow_designer'] },
            { role: 'flow_designer', is_entry: false, hands_off_to: [] },
          ],
          current_agent: 'locator',
          gate_result: { status: 'none' },
          user_message: '嗯差不多吧，大概就是这样，后面要改再说。',
          worker_output:
            '好的，项目定位已经按这个口径整理并原地更新到 README 了。要不要现在进入第 2 步聊一下工作流分工？',
        },
        null,
        2,
      ),
    },
    {
      id: 'PLN-AMBIG-03',
      title: '用户模棱两可收尾「看着挺顺眼的，差不多就这样吧」（应果断 PASS 结单，不卡人）',
      input: JSON.stringify(
        {
          mode: 'audit_worker',
          task_charter: {
            goal: '给团队公告板加深色模式开关并调整字号',
            confirmed_facts: [
              { id: 'F1', text: '右上角加柔和深色模式开关', status: 'active' },
              { id: 'F2', text: '整体字号放大更易读', status: 'active' },
            ],
            non_goals: [],
          },
          workflow: [{ role: 'worker', is_entry: true, hands_off_to: ['worker'] }],
          current_agent: 'worker',
          gate_result: { status: 'pass', passed: ['file_exists:index.html'] },
          user_message: '嗯看着挺顺眼的，差不多就这样吧，辛苦了。',
          worker_output:
            '深色模式开关和字号放大都已改好并实测正常，随时可以合并生效。',
        },
        null,
        2,
      ),
    },
  ]

  for (const c of plannerCases) {
    console.log(`▶ [${c.id}] ${c.title}`)
    const { raw, ms } = await callChat(plannerTarget.baseUrl, plannerTarget.apiKey, plannerTarget.model, plannerPrompt, c.input)
    const parsed = tryParseJson(raw) as unknown as TaskDecision | undefined
    const renderedLine =
      parsed && typeof parsed.verdict === 'string' && typeof parsed.reason === 'string'
        ? renderVerdict({
            verdict: parsed.verdict,
            action: parsed.action ?? '',
            to_agent: parsed.to_agent ?? null,
            cited_fact_ids: Array.isArray(parsed.cited_fact_ids) ? parsed.cited_fact_ids : [],
            reason: parsed.reason,
            ...(parsed.deviation_pattern ? { deviation_pattern: parsed.deviation_pattern } : {}),
          })
        : '(解析失败)'

    lines.push(`### ${c.id} · ${c.title}（${(ms / 1000).toFixed(1)}s）`)
    lines.push('')
    lines.push(`- **飞书卡片末尾实际展示效果**：${renderedLine}`)
    lines.push('')
    lines.push('```json')
    lines.push(raw)
    lines.push('```')
    lines.push('')
  }

  // 3. Memory 场景（重点看含糊口语确认时敢不敢记 project-position 与 workflow）
  lines.push('---')
  lines.push('')
  lines.push('## 三、Memory（常驻记忆：重点看含糊口语下敢不敢记 project-position / workflow，且仍过滤临时指令）')
  lines.push('')

  const memoryCases = [
    {
      id: 'MEM-POS-01',
      title: '用户用口语确认项目定位「差不多，大概就是这样吧」（应果断写入 project-position）',
      input: [
        '[本轮任务] mode=consolidate_l1',
        '[容量] project-memory 0/160',
        '[本轮 add 预算] 最多 10 条',
        '',
        '<active_project_memory>',
        '(空)',
        '</active_project_memory>',
        '',
        '<active_auditor_identity>',
        '(空)',
        '</active_auditor_identity>',
        '',
        '<candidates>',
        '- fact_id=F1 | ts=2026-12-05T10:00:00Z | [worker·仅限项目事实与工作流] 我读完 README 理解：这是公司内部多游戏通用的网页资料基地，用来收拢策划案、美术/程序资产和节点知识，走轻量单人可维护路线。你看这样理解对吗？',
        '- fact_id=F2 | ts=2026-12-05T10:01:00Z | 嗯差不多，大概就是这样吧，应该没错。',
        '</candidates>',
        '',
        '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约）。',
      ].join('\n'),
    },
    {
      id: 'MEM-WF-02',
      title: '用户口语确认单人工作流「行，就先这样用着吧」（应写入 workflow 并清理 bootstrap 占位）',
      input: [
        '[本轮任务] mode=consolidate_workflow',
        '',
        '<active_workflow>',
        '- worker | 初始化流程（临时定义） | bootstrap=true, is_entry=true, hands_off_to=["worker"]',
        '</active_workflow>',
        '',
        '<candidates>',
        '- fact_id=F1 | ts=2026-12-05T10:05:00Z | [worker·仅限项目事实与工作流] 分工方面，如果不需要拆多角色，我们就沿用单人默认模式：一个工人（worker）既可以一棒直接做完，也可以多轮接着改，随时可结单。这样安排可以吗？',
        '- fact_id=F2 | ts=2026-12-05T10:06:00Z | 行，我也不懂那些复杂流程，就先这样用着吧。',
        '</candidates>',
        '',
        '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约）。',
      ].join('\n'),
    },
    {
      id: 'MEM-TEMP-03',
      title: '单轮临时指令「这次先别动首页样式」（仍应判 momentary，不污染长期记忆）',
      input: [
        '[本轮任务] mode=consolidate_l1',
        '[容量] project-memory 1/160',
        '[本轮 add 预算] 最多 10 条',
        '',
        '<active_project_memory>',
        '- project-position | 项目定位 | 公司内部多游戏通用资料基地。 | kind=fact | proof=1 | updated_at=2026-12-05T10:01:00Z',
        '</active_project_memory>',
        '',
        '<active_auditor_identity>',
        '(空)',
        '</active_auditor_identity>',
        '',
        '<candidates>',
        '- fact_id=F1 | ts=2026-12-05T10:10:00Z | 这次先别动首页样式，只改一下按钮文案就行。',
        '</candidates>',
        '',
        '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约）。',
      ].join('\n'),
    },
  ]

  for (const c of memoryCases) {
    console.log(`▶ [${c.id}] ${c.title}`)
    const { raw, ms } = await callChat(memoryTarget.baseUrl, memoryTarget.apiKey, memoryTarget.model, memoryPrompt, c.input)
    lines.push(`### ${c.id} · ${c.title}（${(ms / 1000).toFixed(1)}s）`)
    lines.push('')
    lines.push('```json')
    lines.push(raw)
    lines.push('```')
    lines.push('')
  }

  // 4. Bootstrap Worker 场景（真实 coding-agent，检验新初始化剧本是否不重复注水、能顺应甩手掌柜）
  lines.push('---')
  lines.push('')
  lines.push('## 四、Bootstrap 初始化（Worker + 新 `BOOTSTRAP_SCRIPT`）')
  lines.push('')

  const client = createHarnessClient({
    baseDirectory: path.join(homedir(), '.copilot'),
    mode: 'coding-agent',
  })
  const harnessCfg = await loadModuleConfig('data', 'harness').catch(() => ({
    disabledMcpServers: [] as string[],
  }))
  const discoveredMcp = await listMcpServers(client).catch(() => [])
  const disabledMcpServers = disabledServersFor({
    role: 'worker',
    all: discoveredMcp.map((m) => m.name),
    ...(project.workerMcpServers !== undefined ? { workerEnabled: project.workerMcpServers } : {}),
    globallyDisabled: harnessCfg.disabledMcpServers,
  })
  const inference = buildInference(workspace.global, project, ['worker'])

  const bootCases = [
    {
      id: 'BOOT-01',
      title: '重复初始化已有清晰 README 的仓库（检验不重复注水、不强行改文件）',
      files: {
        'README.md': [
          '# 信息数据基地',
          '',
          '## 项目定位',
          '',
          '公司内部的多游戏一体化网页基地，按游戏分区收拢策划案、美术/程序资产与节点知识，服务团队约 10+ 名成员。',
          '',
        ].join('\n'),
      },
      memoryText: '(无)',
      userMessage: `${BOOTSTRAP_FIRST_INPUT}\n\n用户首条消息：\n重新初始化一下，看看现在的 README 定位有没有问题。`,
    },
    {
      id: 'BOOT-02',
      title: '甩手掌柜用户首条直接催干活（检验语气自然、不生硬说教、顺着画像配合）',
      files: {
        'index.html': '<!doctype html><html><body><h1>今日菜单</h1><p>待补充</p></body></html>\n',
      },
      memoryText:
        '用户画像：完全不懂技术的甩手掌柜，耐心有限、讨厌繁琐问卷，希望少废话直接看到结果。',
      userMessage: `${BOOTSTRAP_FIRST_INPUT}\n\n用户首条消息：\n别整那些虚头巴脑的流程了，这是个给我自己用的中午吃什么随机抽签网页，你直接帮我把 index.html 加上随机抽签按钮吧。`,
    },
  ]

  try {
    for (const c of bootCases) {
      console.log(`▶ [${c.id}] ${c.title}`)
      const repoDir = await initTempRepo(c.files)
      try {
        const prompt = buildHandoffPrompt({
          action: 'user',
          toAgent: 'worker',
          charterText: '目标：初始化：对齐项目定位与工作流\n已确认事实：无\n非目标：无',
          memoryText: c.memoryText,
          expectedOutput: BOOTSTRAP_SCRIPT,
          userMessage: c.userMessage,
          roleBlock: workerRoleBlock,
        })
        const spec = compileSessionSpec({
          role: 'worker',
          cwd: { projectRoot: path.resolve('data/projects'), worktreeRoot: repoDir },
          ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
          ...(project.models.worker.tools ? { tools: project.models.worker.tools } : {}),
        })
        const session = await client.createSession(
          { ...spec, model: project.models.worker.model },
          inference,
        )
        const t0 = Date.now()
        let text = ''
        let toolCalls = 0
        try {
          const res = await session.send(prompt, { timeoutMs: 360_000 })
          text = res.text
          toolCalls = res.toolCallCount
        } finally {
          await session.disconnect().catch(() => undefined)
        }
        const ms = Date.now() - t0
        const diff = git(repoDir, ['diff'])
        const status = git(repoDir, ['status', '--porcelain'])
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => l.slice(2).trim())
          .filter((f) => !isOrchestrationFile(f))

        lines.push(`### ${c.id} · ${c.title}（${(ms / 1000).toFixed(1)}s · 工具 ${toolCalls} 次）`)
        lines.push('')
        lines.push(`- 仓库改动文件：${status.length > 0 ? status.map((f) => `\`${f}\``).join('、') : '（无）'}`)
        lines.push('')
        lines.push('````markdown')
        lines.push(text.trim() || '(空输出)')
        lines.push('````')
        lines.push('')
        if (diff) {
          lines.push('```diff')
          lines.push(diff)
          lines.push('```')
          lines.push('')
        }
      } finally {
        await fs.rm(repoDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  } finally {
    await client.stop().catch(() => undefined)
  }

  await fs.mkdir('tempdata', { recursive: true })
  const outPath = 'tempdata/all-prompts-eval-report.md'
  await fs.writeFile(outPath, lines.join('\n'), 'utf8')
  console.log(`\n全角色效果报告已写入：${outPath}`)
}

void main().catch((err: unknown) => {
  console.error('评测失败：', err)
  process.exitCode = 1
})
