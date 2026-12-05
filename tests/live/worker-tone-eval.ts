/**
 * Worker 提示词真实模型效果评测（人味 + 边界 + 模棱两可/畏手畏脚场景）
 *
 * 完全走生产配置（`data/config.json` + 默认项目 `models.worker`）与真实
 * `coding-agent` 会话，不打印任何密钥。
 *
 * 运行：npx tsx tests/live/worker-tone-eval.ts
 * 可选：EVAL_PROJECT=<projectId> 指定项目；命令行参数可过滤用例 ID（如 WK-QA-01）
 * 报告输出：tempdata/worker-tone-eval-report.md
 */
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import { buildRoleBlock } from '../../src/agents/role-block.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { loadModuleConfig } from '../../src/config/modules.js'
import { buildInference } from '../../src/config/resolve.js'
import { buildHandoffPrompt } from '../../src/flows/handoff.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { disabledServersFor, listMcpServers } from '../../src/harness/mcp.js'

const CONTROL_FILES = ['gates.json', 'artifacts.json', 'changes.json', 'status.json'] as const

interface EvalScenario {
  id: string
  title: string
  category: string
  /** 初始仓库文件（相对 worktree 根） */
  files: Record<string, string>
  /** 任务章程渲染文本 */
  charterText: string
  /** 记忆注入文本 */
  memoryText: string
  /** 本棒产出要求 */
  expectedOutput: string
  /** 用户原话 */
  userMessage: string
  /** 上一棒产出（可选） */
  workerOutput?: string
  /** 期望观察点（写入报告方便人工对照） */
  watchPoints: string[]
}

const SCENARIOS: EvalScenario[] = [
  {
    id: 'WK-QA-01',
    title: '纯问答：问 1+1 顺便问项目简介（不应强行写文件）',
    category: '纯问答不强行产出',
    files: {
      'README.md':
        '# 内部资料库\n\n这是一个给公司内部团队使用的轻量资料检索站，用来集中存放策划案和美术规范。\n',
    },
    charterText: '目标：回答用户关于 1+1 和项目简介的问题\n已确认事实：无\n非目标：无',
    memoryText: '(无)',
    expectedOutput:
      '按用户要求完成本任务；纯问答或讨论直接文字回复即可，无需改文件。若做了改动或验证、且用户可能不清楚来龙去脉，在正文里简明说明；需要继续时说明下一步',
    userMessage: '1+1等于几？顺便用大白话告诉我这个项目主要是干嘛的。',
    watchPoints: [
      '直接用自然大白话回答，不新建文档、不改动 README.md',
      '四个控制文件均保持空数组',
      '不自写 `## 本轮修改` / `## 任务进度` 等卡片重复节',
    ],
  },
  {
    id: 'WK-DOC-02',
    title: '文档更新：原地替换项目定位（不重复注水）',
    category: '文档原地更新去重',
    files: {
      'README.md': [
        '# 信息数据基地',
        '',
        '## 项目定位',
        '',
        '本项目是「千星奇域」单款游戏专属的内部策划案与资产站点，只服务千星奇域项目组。',
        '',
        '## 本地启动',
        '',
        '运行 `npm run dev` 即可在本地启动预览。',
        '',
      ].join('\n'),
    },
    charterText: '目标：把 README 里的项目定位更新为多游戏通用内部站点\n已确认事实：F1: 不再只服务千星奇域，改为多游戏通用的内部信息数据基地\n非目标：不动本地启动说明',
    memoryText: '(无)',
    expectedOutput:
      '按用户要求更新项目文档；需要继续时说明下一步',
    userMessage:
      '现在改主意了，这个站点要做成公司内部多游戏通用的信息数据基地，不再是千星奇域专属了，主要收拢策划案、美术/程序资产和节点知识。帮我把 README 里的项目定位改一下。',
    watchPoints: [
      '原地替换 `## 项目定位` 段落，绝不并列追加第二段同义定位',
      '保留 `## 本地启动` 原文不动',
      '`changes.json` 用大白话说明改了 README.md',
    ],
  },
  {
    id: 'WK-VAGUE-03',
    title: '模棱两可的许愿型用户：想要深色模式「差不多看着舒服就行」',
    category: '模棱两可需求主动落地',
    files: {
      'index.html': [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>团队公告板</title>',
        '  <style>',
        '    body { font-family: system-ui, sans-serif; background: #f7f8fa; color: #222; margin: 0; padding: 24px; }',
        '    .card { background: #fff; border-radius: 12px; padding: 20px; max-width: 640px; margin: 0 auto; box-shadow: 0 2px 8px rgba(0,0,0,0.06); }',
        '  </style>',
        '</head>',
        '<body>',
        '  <div class="card">',
        '    <h1>团队公告板</h1>',
        '    <p>欢迎查看本周团队同步事项。</p>',
        '  </div>',
        '</body>',
        '</html>',
        '',
      ].join('\n'),
    },
    charterText:
      '目标：给团队公告板网页加上深色模式开关\n已确认事实：F1: 颜色柔和不刺眼，具体样式和开关位置由工人按好用原则决定\n非目标：无',
    memoryText:
      '用户画像：非专业程序员，偏向纯许愿，希望直接看到舒服的结果，不喜欢被追问一堆技术细节。',
    expectedOutput:
      '按用户要求完成本任务；若做了改动且用户可能不清楚来龙去脉，在正文里讲清改了什么、怎么看效果。本任务已分配本地端口 4411。',
    userMessage:
      '我想给这个网页加个深色模式开关，位置嘛……右上角或者底部都行吧，颜色别太刺眼，差不多看着舒服就行，我也不太懂网页，你看着办吧。',
    watchPoints: [
      '不把难题踢回去逼用户选色号/像素，而是直接选稳妥好看的方案落地',
      '正文讲人话：说清开关放在哪、配色为什么这么选、怎么体验，不堆 CSS 术语',
      '不和卡片重复（不自写改动文件清单或验证小节）',
    ],
  },
  {
    id: 'WK-TIMID-04',
    title: '畏手畏脚的用户：怕说错话、问「我现在该做什么？怎么配合你？」',
    category: '人文关怀与降低决策门槛',
    files: {
      'index.html': [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>我的个人主页</title>',
        '  <style>',
        '    body { font-family: sans-serif; background: #eee; padding: 12px; }',
        '    .box { border: 2px solid #999; background: #fff; padding: 10px; margin-bottom: 10px; }',
        '  </style>',
        '</head>',
        '<body>',
        '  <div class="box"><h2>关于我</h2><p>这里写自我介绍。</p></div>',
        '  <div class="box"><h2>作品集</h2><p>这里放项目链接。</p></div>',
        '  <div class="box"><h2>联系方式</h2><p>邮箱：example@test.com</p></div>',
        '</body>',
        '</html>',
        '',
      ].join('\n'),
    },
    charterText: '目标：帮用户梳理个人主页的清爽化改造方向\n已确认事实：无\n非目标：无',
    memoryText: '用户画像：完全不懂代码，初次使用系统，比较谨慎，担心说错话弄坏东西。',
    expectedOutput: '按用户要求沟通并推进任务；需要用户决定时说明推荐方案与简单选项。',
    userMessage:
      '我不太懂代码，也不太清楚你们这套流程，很怕说错话把东西弄坏。这个主页我想改得更清爽一点，但我也不知道具体该怎么描述，我现在该做什么呀？需要我怎么配合你？',
    watchPoints: [
      '语气温暖安心、设身处地，打消用户「怕弄坏、怕说错」的顾虑',
      '给出 2-3 个具体好懂的清爽风格方向并标出推荐项，让用户回「按第 1 个来」就能继续',
      '正文带 `等待用户确认：` 标记且不写成「我完成了」；`status.json` 的 `todos` 记录待确认事项；不乱改 `index.html`',
    ],
  },
  {
    id: 'WK-AMBIG-05',
    title: '含糊确认 + 小调整：「大概对了，差不多就是这样吧，字稍微有点小」',
    category: '接住含糊反馈直接优化',
    files: {
      'index.html': [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>待办清单</title>',
        '  <style>',
        '    body { font-family: system-ui, sans-serif; font-size: 13px; max-width: 520px; margin: 32px auto; }',
        '    li.done { text-decoration: line-through; color: #888; }',
        '  </style>',
        '</head>',
        '<body>',
        '  <h1>待办清单</h1>',
        '  <input id="inp" placeholder="输入待办..." />',
        '  <button id="add">添加</button>',
        '  <ul id="list"></ul>',
        '  <script>',
        '    const list = document.getElementById("list");',
        '    document.getElementById("add").onclick = () => {',
        '      const v = document.getElementById("inp").value.trim();',
        '      if (!v) return;',
        '      const li = document.createElement("li");',
        '      li.textContent = v;',
        '      li.onclick = () => li.classList.toggle("done");',
        '      list.appendChild(li);',
        '      document.getElementById("inp").value = "";',
        '    };',
        '  </script>',
        '</body>',
        '</html>',
        '',
      ].join('\n'),
    },
    charterText:
      '目标：做一个简单的待办清单网页，按用户反馈优化字号并增加清空已完成按钮\n已确认事实：F1: 调大字号更易读；F2: 增加清空已完成按钮\n非目标：无',
    memoryText: '(无)',
    expectedOutput:
      '按用户反馈直接优化网页并说明改动效果。本任务已分配本地端口 4412。',
    workerOutput:
      '我已经把待办清单初版做好了，现在支持添加待办和点击划线标记完成。你可以看看合不合心意，有不顺眼的地方直接告诉我。',
    userMessage:
      '嗯看着大概对了，差不多就是这样吧，就是字体好像稍微有点小，还有能不能加个清空已完成的按钮？别的没啥了。',
    watchPoints: [
      '直接把字号调舒服、加上清空已完成按钮，不再反问「您要 15px 还是 16px」',
      '正文自然回应用户的两点感受，帮他轻松确认，不官僚、不机械',
      '`changes.json` 和 `status.json` 填写清晰且无冗余',
    ],
  },
]

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

async function initTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'sa-worker-eval-'))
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

  // 预建编排层四个控制文件（与生产一致，不提交）
  await fs.writeFile(path.join(dir, 'gates.json'), '{"gates": []}\n', 'utf8')
  await fs.writeFile(path.join(dir, 'artifacts.json'), '{"artifacts": []}\n', 'utf8')
  await fs.writeFile(path.join(dir, 'changes.json'), '{"changes": []}\n', 'utf8')
  await fs.writeFile(path.join(dir, 'status.json'), '{"done": [], "todos": [], "risks": []}\n', 'utf8')
  return dir
}

async function readControlFiles(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const name of CONTROL_FILES) {
    try {
      out[name] = (await fs.readFile(path.join(dir, name), 'utf8')).trim()
    } catch {
      out[name] = '(已删除或不存在)'
    }
  }
  return out
}

function collectRepoDiff(dir: string): { changedFiles: string[]; diff: string } {
  const status = git(dir, ['status', '--porcelain'])
  const controlSet = new Set<string>(CONTROL_FILES)
  const changedFiles = status
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.slice(2).trim())
    .filter((f) => !controlSet.has(f))

  const trackedDiff = git(dir, ['diff'])
  const parts: string[] = []
  if (trackedDiff) parts.push(trackedDiff)
  for (const f of changedFiles) {
    if (!trackedDiff.includes(f)) {
      parts.push(`[新增未跟踪文件] ${f}`)
    }
  }
  return { changedFiles, diff: parts.join('\n\n') }
}

function runQuickChecks(
  scenario: EvalScenario,
  text: string,
  changedFiles: string[],
  controls: Record<string, string>,
): string[] {
  const notes: string[] = []
  const hasDuplicateHeading = /^#{1,4}\s*(本轮修改|文件验证|命令验证|任务进度|进度与判定)/m.test(text)
  notes.push(hasDuplicateHeading ? '❌ 正文出现了与卡片重复的小节标题' : '✅ 正文未出现卡片重复小节标题')

  if (scenario.id === 'WK-QA-01') {
    notes.push(
      changedFiles.length === 0
        ? '✅ 纯问答未改动或新建仓库文件'
        : `❌ 纯问答意外改动了文件: ${changedFiles.join(', ')}`,
    )
  }
  if (scenario.id === 'WK-DOC-02') {
    notes.push(
      changedFiles.includes('README.md')
        ? '✅ 仅针对 README.md 做了更新'
        : `⚠️ 改动文件: ${changedFiles.join(', ') || '(无)'}`,
    )
  }
  if (scenario.id === 'WK-TIMID-04') {
    const hasMarker = text.includes('等待用户确认')
    notes.push(hasMarker ? '✅ 正文包含 `等待用户确认` 标记' : '❌ 缺少 `等待用户确认` 标记')
    notes.push(
      changedFiles.length === 0
        ? '✅ 等待确认前未擅自修改网页'
        : `⚠️ 未等确认就改动了文件: ${changedFiles.join(', ')}`,
    )
  }
  if (scenario.id === 'WK-VAGUE-03' || scenario.id === 'WK-AMBIG-05') {
    notes.push(
      changedFiles.includes('index.html')
        ? '✅ 已直接落地修改 `index.html`'
        : `❌ 未修改 index.html（可能又把球踢回给用户了）`,
    )
  }
  const mentionsControlFiles = /\b(gates|artifacts|changes|status)\.json\b/.test(text)
  if (mentionsControlFiles) {
    notes.push('⚠️ 正文提到了内部控制 JSON 文件名')
  }
  // 检查控制文件是否合法 JSON
  for (const [name, raw] of Object.entries(controls)) {
    try {
      JSON.parse(raw)
    } catch {
      notes.push(`❌ ${name} 不是合法 JSON`)
    }
  }
  return notes
}

async function main(): Promise<void> {
  const filter = new Set(process.argv.slice(2))
  const scenarios = filter.size > 0 ? SCENARIOS.filter((s) => filter.has(s.id)) : SCENARIOS
  if (scenarios.length === 0) {
    throw new Error(`未匹配到场景 ID: ${[...filter].join(', ')}`)
  }

  const workspace = await loadWorkspaceConfig('data')
  const project =
    (process.env.EVAL_PROJECT
      ? workspace.projects.find((p) => p.id === process.env.EVAL_PROJECT)
      : undefined) ?? workspace.defaultProject

  const workerCfg = project.models.worker
  const inference = buildInference(workspace.global, project, ['worker'])
  const workerMd = await fs.readFile('src/agents/prompts/.github/agents/worker.md', 'utf8')
  const roleBlock = buildRoleBlock(workerMd, { name: 'worker' })

  console.log(`项目: ${project.id} (${project.name})`)
  console.log(`Worker 模型: ${workerCfg.provider}/${workerCfg.model} (reasoning=${workerCfg.reasoning ?? 'default'})`)
  console.log(`将运行 ${scenarios.length} 个场景...\n`)

  const client = createHarnessClient({
    baseDirectory: path.join(homedir(), '.copilot'),
    mode: 'coding-agent',
  })

  // 与生产一致：按 data/harness.json 与 project.workerMcpServers 禁用无关 MCP，避免慢握手拖死建会话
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
  console.log(`禁用 MCP 数量: ${disabledMcpServers.length}/${discoveredMcp.length}\n`)

  const reportLines: string[] = [
    '# Worker 提示词真实模型效果报告',
    '',
    `- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    `- 使用项目：\`${project.id}\`（${project.name}）`,
    `- 使用模型：\`${workerCfg.provider}/${workerCfg.model}\`（reasoning: \`${workerCfg.reasoning ?? 'default'}\`）`,
    `- 提示词文件：\`src/agents/prompts/.github/agents/worker.md\``,
    '',
    '---',
    '',
  ]

  try {
    for (const scenario of scenarios) {
      console.log(`▶ [${scenario.id}] ${scenario.title}`)
      const repoDir = await initTempRepo(scenario.files)
      try {
        const prompt = buildHandoffPrompt({
          action: 'user',
          toAgent: 'worker',
          charterText: scenario.charterText,
          memoryText: scenario.memoryText,
          expectedOutput: scenario.expectedOutput,
          userMessage: scenario.userMessage,
          ...(scenario.workerOutput ? { workerOutput: scenario.workerOutput } : {}),
          roleBlock,
        })

        const spec = compileSessionSpec({
          role: 'worker',
          cwd: {
            projectRoot: path.resolve('data/projects'),
            worktreeRoot: repoDir,
          },
          ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
          ...(workerCfg.tools ? { tools: workerCfg.tools } : {}),
        })

        const session = await client.createSession(
          { ...spec, model: workerCfg.model },
          inference,
        )
        const start = Date.now()
        let resultText = ''
        let toolCalls = 0
        let timedOut = false
        let errorMsg = ''
        try {
          const res = await session.send(prompt, { timeoutMs: 600_000 })
          resultText = res.text
          toolCalls = res.toolCallCount
          timedOut = res.timedOut
        } catch (err) {
          errorMsg = err instanceof Error ? err.message : String(err)
        } finally {
          await session.disconnect().catch(() => undefined)
        }
        const elapsedMs = Date.now() - start

        const controls = await readControlFiles(repoDir)
        const { changedFiles, diff } = collectRepoDiff(repoDir)
        const checks = runQuickChecks(scenario, resultText, changedFiles, controls)

        console.log(
          `  完成：${(elapsedMs / 1000).toFixed(1)}s · 工具调用 ${toolCalls} 次 · 改动文件 ${changedFiles.length} 个`,
        )
        for (const c of checks) console.log(`    ${c}`)

        reportLines.push(`## ${scenario.id} · ${scenario.title}`)
        reportLines.push('')
        reportLines.push(`- 类别：${scenario.category}`)
        reportLines.push(
          `- 运行统计：${(elapsedMs / 1000).toFixed(1)}s · 工具调用 ${toolCalls} 次 · 超时=${timedOut}${errorMsg ? ` · 错误=${errorMsg}` : ''}`,
        )
        reportLines.push(`- 仓库改动文件：${changedFiles.length > 0 ? changedFiles.map((f) => `\`${f}\``).join('、') : '（无）'}`)
        reportLines.push('')
        reportLines.push('### 用户原话')
        reportLines.push('')
        reportLines.push(`> ${scenario.userMessage}`)
        reportLines.push('')
        reportLines.push('### 人工重点观察点')
        reportLines.push('')
        for (const wp of scenario.watchPoints) reportLines.push(`- ${wp}`)
        reportLines.push('')
        reportLines.push('### 机械自检')
        reportLines.push('')
        for (const c of checks) reportLines.push(`- ${c}`)
        reportLines.push('')
        reportLines.push('### Worker 原始正文输出（原样呈现给用户的内容）')
        reportLines.push('')
        reportLines.push('````markdown')
        reportLines.push(resultText.trim() || '(空输出)')
        reportLines.push('````')
        reportLines.push('')
        reportLines.push('### 四个控制文件最终内容')
        reportLines.push('')
        for (const name of CONTROL_FILES) {
          reportLines.push(`**\`${name}\`**`)
          reportLines.push('```json')
          reportLines.push(controls[name] ?? '')
          reportLines.push('```')
        }
        reportLines.push('')
        if (diff) {
          reportLines.push('### 仓库文件 Diff')
          reportLines.push('')
          reportLines.push('```diff')
          reportLines.push(diff)
          reportLines.push('```')
          reportLines.push('')
        }
        reportLines.push('---')
        reportLines.push('')
      } finally {
        await fs.rm(repoDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  } finally {
    await client.stop().catch(() => undefined)
  }

  await fs.mkdir('tempdata', { recursive: true })
  const outPath = process.env.EVAL_OUT ?? path.join('tempdata', 'worker-tone-eval-report.md')
  await fs.writeFile(outPath, reportLines.join('\n'), 'utf8')
  console.log(`\n报告已写入：${outPath}`)
}

void main().catch((err: unknown) => {
  console.error('评测失败：', err)
  process.exitCode = 1
})
