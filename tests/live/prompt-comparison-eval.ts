/**
 * SuperAgent 真实效果对比实测：
 * 对照组 A（无任何提示词，直接问模型） vs 对照组 B（SuperAgent 提示词 + 生产结构化渲染卡片）
 *
 * B 组完整走生产链路：
 *   worker.md 执行 → 读取 changes.json / status.json / gates.json
 *   → 真实跑 runGates + git diffNumstat
 *   → 真实调 planner.md 审计
 *   → 调 renderHandoffCard 渲染出用户在飞书里看到的最终消息
 *
 * 运行：npx tsx tests/live/prompt-comparison-eval.ts
 * 输出：docs/test/prompt-comparison.md
 */
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import type { TaskDecision } from '../../src/agents/decision.js'
import { buildRoleBlock, stripFrontmatter } from '../../src/agents/role-block.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { loadModuleConfig } from '../../src/config/modules.js'
import { buildInference } from '../../src/config/resolve.js'
import { isOrchestrationFile } from '../../src/domain/orchestration-files.js'
import { readChangesFile } from '../../src/flows/changes-file.js'
import { createCommandPort } from '../../src/flows/exec.js'
import { runGates, type GateResultSummary } from '../../src/flows/gate.js'
import { readGatesFile } from '../../src/flows/gates-file.js'
import { buildHandoffPrompt } from '../../src/flows/handoff.js'
import { renderHandoffCard } from '../../src/flows/render-card.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { readStatusFile } from '../../src/flows/status-file.js'
import { UNIVERSAL_DEFAULT_WORKFLOW } from '../../src/flows/workflow-resolve.js'
import { createGitRunner, diffNumstat, listChangedFiles } from '../../src/git/index.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { disabledServersFor, listMcpServers } from '../../src/harness/mcp.js'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

async function initTempRepo(files: Record<string, string>, withControlFiles: boolean): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'sa-cmp-'))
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
  if (withControlFiles) {
    await fs.writeFile(path.join(dir, 'gates.json'), '{"gates": []}\n', 'utf8')
    await fs.writeFile(path.join(dir, 'artifacts.json'), '{"artifacts": []}\n', 'utf8')
    await fs.writeFile(path.join(dir, 'changes.json'), '{"changes": []}\n', 'utf8')
    await fs.writeFile(path.join(dir, 'status.json'), '{"done": [], "todos": [], "risks": []}\n', 'utf8')
  }
  return dir
}

async function callPlannerChat(
  baseUrl: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<TaskDecision> {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  let lastErr: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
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
      if (!res.ok) throw new Error(`Planner HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
      const raw = data.choices?.[0]?.message?.content?.trim() ?? ''
      const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
      const body = fenced ? fenced[1]!.trim() : raw
      const s = body.indexOf('{')
      const e = body.lastIndexOf('}')
      const parsed = JSON.parse(body.slice(s, e + 1)) as Partial<TaskDecision>
      return {
        verdict: parsed.verdict ?? 'PASS',
        action: parsed.action ?? '提议合并',
        to_agent: parsed.to_agent ?? null,
        cited_fact_ids: Array.isArray(parsed.cited_fact_ids) ? parsed.cited_fact_ids : [],
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
        ...(parsed.deviation_pattern ? { deviation_pattern: parsed.deviation_pattern } : {}),
      }
    } catch (err) {
      lastErr = err
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
  throw lastErr
}

interface Scenario {
  id: string
  title: string
  subtitle: string
  files: Record<string, string>
  userMessage: string
  charterText: string
  confirmedFacts: Array<{ id: string; text: string; status: 'active' }>
  memoryText: string
  expectedOutput: string
}

const SCENARIOS: Scenario[] = [
  {
    id: 'CMP-01',
    title: '场景一：模糊许愿加功能（非技术用户）',
    subtitle: '用户只说感觉（「别太刺眼、差不多看着舒服就行」），不懂前端术语。',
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
    userMessage:
      '我想给这个网页加个深色模式开关，位置嘛……右上角或者底部都行吧，颜色别太刺眼，差不多看着舒服就行，我也不太懂网页，你看着办吧。',
    charterText:
      '目标：给团队公告板网页加上柔和的深色模式开关\n已确认事实：\n- F1: 颜色柔和不刺眼，具体样式和开关位置按好用原则定\n非目标：无',
    confirmedFacts: [{ id: 'F1', text: '颜色柔和不刺眼，具体样式和开关位置按好用原则定', status: 'active' }],
    memoryText: '用户画像：非专业程序员，偏向纯许愿，希望直接看到舒服的结果，不喜欢被追问一堆技术细节。',
    expectedOutput: `${UNIVERSAL_DEFAULT_WORKFLOW.expectedOutput}\n本任务已分配本地端口 4421。`,
  },
  {
    id: 'CMP-02',
    title: '场景二：只报现象修 Bug（不懂技术原理）',
    subtitle: '用户只知道「刷新后内容全没了、点添加后输入框不清空」，想知道修好了没有、怎么验、还有啥隐患。',
    files: {
      'index.html': [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>日常待办</title>',
        '  <style>',
        '    body { font-family: system-ui, sans-serif; max-width: 520px; margin: 32px auto; padding: 0 16px; }',
        '    li.done { text-decoration: line-through; color: #888; }',
        '  </style>',
        '</head>',
        '<body>',
        '  <h1>日常待办</h1>',
        '  <input id="inp" placeholder="写一条待办..." />',
        '  <button id="add">添加</button>',
        '  <ul id="list"></ul>',
        '  <script>',
        '    const list = document.getElementById("list");',
        '    const inp = document.getElementById("inp");',
        '    document.getElementById("add").onclick = () => {',
        '      const v = inp.value.trim();',
        '      if (!v) return;',
        '      const li = document.createElement("li");',
        '      li.textContent = v;',
        '      li.onclick = () => li.classList.toggle("done");',
        '      list.appendChild(li);',
        '    };',
        '  </script>',
        '</body>',
        '</html>',
        '',
      ].join('\n'),
    },
    userMessage:
      '这个待办网页有两个毛病：1. 我每次刷新页面，刚刚辛辛苦苦写的待办就全没了；2. 点完「添加」之后，输入框里刚才打的字还在，得手动删。帮我修一下。',
    charterText:
      '目标：修复待办网页刷新丢失和添加后不清空输入框两个问题\n已确认事实：\n- F1: 刷新页面后待办和勾选状态保留不丢失\n- F2: 点击添加后自动清空输入框\n非目标：无',
    confirmedFacts: [
      { id: 'F1', text: '刷新页面后待办和勾选状态保留不丢失', status: 'active' },
      { id: 'F2', text: '点击添加后自动清空输入框', status: 'active' },
    ],
    memoryText: '(无)',
    expectedOutput: `${UNIVERSAL_DEFAULT_WORKFLOW.expectedOutput}\n本任务已分配本地端口 4422。`,
  },
  {
    id: 'CMP-03',
    title: '场景三：畏手畏脚的新手求助',
    subtitle: '用户完全不懂代码、怕说错话把东西弄坏，不知道自己下一步该干嘛。',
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
    userMessage:
      '我不太懂代码，也很怕说错话把东西弄坏。这个主页我想改得更清爽一点，但我也不知道具体该怎么描述，我现在该做什么呀？需要我怎么配合你？',
    charterText: '目标：帮用户梳理个人主页的清爽化改造方向\n已确认事实：无\n非目标：无',
    confirmedFacts: [],
    memoryText: '用户画像：完全不懂代码，初次使用系统，比较谨慎，担心说错话弄坏东西。',
    expectedOutput: UNIVERSAL_DEFAULT_WORKFLOW.expectedOutput,
  },
]

async function main(): Promise<void> {
  const workspace = await loadWorkspaceConfig('data')
  const project =
    (process.env.EVAL_PROJECT
      ? workspace.projects.find((p) => p.id === process.env.EVAL_PROJECT)
      : undefined) ??
    workspace.projects.find((p) => {
      try {
        buildInference(workspace.global, p, ['worker', 'planner'])
        return true
      } catch {
        return false
      }
    }) ??
    workspace.defaultProject

  const workerCfg = project.models.worker
  const plannerCfg = project.models.planner
  const workerInf = buildInference(workspace.global, project, ['worker'])
  const plannerInf = buildInference(workspace.global, project, ['planner'])
  const plannerPv = plannerInf.providers.find((p) => p.name === plannerCfg.provider) ?? plannerInf.providers[0]!

  const workerMd = await fs.readFile('src/agents/prompts/.github/agents/worker.md', 'utf8')
  const workerRoleBlock = buildRoleBlock(workerMd, { name: 'worker' })
  const plannerPrompt = stripFrontmatter(await fs.readFile('src/agents/prompts/.github/agents/planner.md', 'utf8')).trim()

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
    workerEnabled: [],
    globallyDisabled: harnessCfg.disabledMcpServers,
  })
  const gitRunner = createGitRunner()

  const md: string[] = [
    '# 真实体验对比：直接问裸模型 vs SuperAgent 结构化输出',
    '',
    '> **直接看差别**：',
    '> - **对照组 A（无提示词，直接问模型）**：同一模型、同一仓库、直接丢给它用户原话，原样展示它吐出来的结果。',
    '> - **对照组 B（SuperAgent）**：走完整生产链路——`worker.md` 执行 + 真实跑 `gates.json` 门禁 + 读 `changes.json` / `status.json` + 真实调 `planner.md` 审计 + 调生产函数 `renderHandoffCard` 渲染出**用户在飞书里实际看到的完整结构化消息**（正文 → 本轮修改 → 验证 → 任务进度 → 风险 → planner 判定）。',
    '>',
    `> **实测信息**：${new Date().toLocaleString('zh-CN', { hour12: false })} · 模型 \`${workerCfg.provider}/${workerCfg.model}\`（Worker ` +
      `\`reasoning=${workerCfg.reasoning ?? 'default'}\`）· 零人工润色 · 复现：\`npx tsx tests/live/prompt-comparison-eval.ts\``,
    '',
    '---',
    '',
  ]

  try {
    for (const sc of SCENARIOS) {
      console.log(`▶ [${sc.id}] ${sc.title}`)

      // 1. 对照组 A：无提示词直接问模型
      console.log('  - 跑对照组 A（无提示词，直接问模型）...')
      const dirA = await initTempRepo(sc.files, false)
      let textA = ''
      let secA = ''
      let filesA: string[] = []
      try {
        const specA = compileSessionSpec({
          role: 'worker',
          cwd: { projectRoot: path.resolve('data/projects'), worktreeRoot: dirA },
          ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
          ...(workerCfg.tools ? { tools: workerCfg.tools } : {}),
        })
        const sessionA = await client.createSession({ ...specA, model: workerCfg.model }, workerInf)
        const t0 = Date.now()
        try {
          const resA = await sessionA.send(sc.userMessage, { timeoutMs: 240_000 })
          textA = resA.text.trim() || '(空输出)'
        } finally {
          await sessionA.disconnect().catch(() => undefined)
        }
        secA = ((Date.now() - t0) / 1000).toFixed(1)
        filesA = (await listChangedFiles(gitRunner, dirA)).filter((f) => !isOrchestrationFile(f))
      } finally {
        await fs.rm(dirA, { recursive: true, force: true }).catch(() => undefined)
      }
      console.log(`    A 完成：${secA}s · 改动 ${filesA.length} 个文件`)

      // 2. 对照组 B：SuperAgent 全链路 + renderHandoffCard 真实结构化渲染
      console.log('  - 跑对照组 B（SuperAgent 提示词 + 门禁 + planner + 结构化渲染）...')
      const dirB = await initTempRepo(sc.files, true)
      let renderedB = ''
      let secB = ''
      let filesB: string[] = []
      try {
        const promptB = buildHandoffPrompt({
          action: 'user',
          toAgent: 'worker',
          charterText: sc.charterText,
          memoryText: sc.memoryText,
          expectedOutput: sc.expectedOutput,
          userMessage: sc.userMessage,
          roleBlock: workerRoleBlock,
        })
        const specB = compileSessionSpec({
          role: 'worker',
          cwd: { projectRoot: path.resolve('data/projects'), worktreeRoot: dirB },
          ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
          ...(workerCfg.tools ? { tools: workerCfg.tools } : {}),
        })
        const sessionB = await client.createSession({ ...specB, model: workerCfg.model }, workerInf)
        const t0 = Date.now()
        let rawWorkerText = ''
        try {
          const resB = await sessionB.send(promptB, { timeoutMs: 360_000 })
          rawWorkerText = resB.text.trim() || '(空输出)'
        } finally {
          await sessionB.disconnect().catch(() => undefined)
        }
        secB = ((Date.now() - t0) / 1000).toFixed(1)

        // 生产同款读取控制文件 + 跑真实门禁 + 统计 git diffNumstat
        const [gatesRead, changesRead, statusRead, rawStats] = await Promise.all([
          readGatesFile(dirB),
          readChangesFile(dirB),
          readStatusFile(dirB),
          diffNumstat(gitRunner, dirB),
        ])
        const changedStats = rawStats.filter((f) => !isOrchestrationFile(f.path))
        filesB = changedStats.map((f) => f.path)

        let gateSummary: GateResultSummary = await runGates(
          {
            command: createCommandPort(),
            listChangedFiles: (wt) => listChangedFiles(gitRunner, wt),
            diffStat: (wt) => diffNumstat(gitRunner, wt),
          },
          { worktreePath: dirB, gates: gatesRead.gates },
        )
        if (!gateSummary.changedFiles && changedStats.length > 0) {
          gateSummary = { ...gateSummary, changedFiles: changedStats }
        }

        // 真实调用 planner.md 给出判定与人话 reason
        const plannerInput = JSON.stringify(
          {
            mode: 'audit_worker',
            task_charter: {
              goal: sc.charterText,
              confirmed_facts: sc.confirmedFacts,
              non_goals: [],
            },
            workflow: [{ role: 'worker', is_entry: true, hands_off_to: ['worker'] }],
            current_agent: 'worker',
            gate_result: {
              status: gateSummary.status,
              ...(gateSummary.passedKinds.length > 0 ? { passed: gateSummary.passedKinds } : {}),
              ...(gateSummary.failedId ? { failed: gateSummary.failedId, detail: gateSummary.detail } : {}),
            },
            user_message: sc.userMessage,
            worker_output: rawWorkerText,
            worker_claims: {
              changes: [...changesRead.summaries.entries()].map(([p, s]) => ({ path: p, summary: s })),
              done: statusRead.done,
              risks: statusRead.risks,
            },
          },
          null,
          2,
        )
        const decision = await callPlannerChat(
          plannerPv.baseUrl,
          plannerPv.apiKey,
          plannerCfg.model,
          plannerPrompt,
          plannerInput,
        )

        renderedB = renderHandoffCard({
          body: rawWorkerText,
          decision,
          gate: gateSummary,
          fileSummaries: changesRead.summaries,
          done: statusRead.done,
          todos: statusRead.todos,
          risks: statusRead.risks,
        })
      } finally {
        await fs.rm(dirB, { recursive: true, force: true }).catch(() => undefined)
      }
      console.log(`    B 完成：${secB}s · 改动 ${filesB.length} 个文件`)

      md.push(`## ${sc.title}`)
      md.push('')
      md.push(`**用户发来的一句话**：`)
      md.push(`> ${sc.userMessage}`)
      md.push('')
      md.push(`### 对照组 A：无提示词，直接问模型（${secA}s · 改动文件：${filesA.join('、') || '无'}）`)
      md.push('')
      md.push('````markdown')
      md.push(textA)
      md.push('````')
      md.push('')
      md.push(`### 对照组 B：SuperAgent 实际渲染到飞书的结构化消息（${secB}s · 改动文件：${filesB.join('、') || '无'}）`)
      md.push('')
      md.push('````markdown')
      md.push(renderedB)
      md.push('````')
      md.push('')
      md.push('---')
      md.push('')
    }
  } finally {
    await client.stop().catch(() => undefined)
  }

  const outPath = 'docs/test/prompt-comparison.md'
  await fs.writeFile(outPath, md.join('\n'), 'utf8')
  console.log(`\n对比文档已更新：${outPath}`)
}

void main().catch((err: unknown) => {
  console.error('对比实测失败：', err)
  process.exitCode = 1
})
