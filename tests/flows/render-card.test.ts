/**
 * ORC-CARD. 播报卡片排版层（`src/flows/render-card.ts`）。
 *
 * 这一层是纯函数，所以断言可以直接钉死**逐字符**的样式契约：
 * 颜色 hex、`+N −M` 的 ASCII 符号、`- [X]` 的勾选形态、小节该不该出现。
 * 真机渲染（`<font>` 与 `- [X]` 到底认不认）属于 live 测试，不在这里。
 */

import { describe, expect, it } from 'vitest'

import type { TaskDecision } from '../../src/agents/decision.js'
import type { FileChangeStat } from '../../src/git/index.js'
import type { GateOutcome } from '../../src/flows/gate.js'
import {
  CARD_COLORS,
  COMMAND_OUTPUT_MAX_LINES,
  VERDICT_CN,
  extractFileSummaries,
  insertBeforeSections,
  renderChangedFiles,
  renderBodyElements,
  renderContextUsageLine,
  renderHandoffCard,
  renderMergeCardBody,
  renderRisks,
  renderProgress,
  renderVerdict,
  renderVerify,
  splitPath,
  stripSection,
  tailLines,
} from '../../src/flows/render-card.js'

const decision = (over: Partial<TaskDecision> = {}): TaskDecision => ({
  verdict: 'PASS',
  action: '正常流转',
  to_agent: 'checker',
  cited_fact_ids: ['F1', 'F3'],
  reason: '满足 F1/F3',
  ...over,
})

const fileStat = (over: Partial<FileChangeStat> = {}): FileChangeStat => ({
  path: 'src/panel/assets.ts',
  insertions: 120,
  deletions: 8,
  binary: false,
  ...over,
})

const gate = (over: Partial<GateOutcome> = {}): GateOutcome => ({
  id: 'g1',
  type: 'command_pass',
  ok: true,
  command: 'npm test',
  exitCode: 0,
  ...over,
})

describe('CARD tailLines', () => {
  it('超过上限只留最后 N 行', () => {
    const text = Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join('\n')
    const tail = tailLines(text)
    expect(tail).toHaveLength(COMMAND_OUTPUT_MAX_LINES)
    expect(tail[0]).toBe('line-16')
    expect(tail[tail.length - 1]).toBe('line-40')
  })

  it('去掉尾部空行，CRLF 归一', () => {
    expect(tailLines('a\r\nb\r\n\r\n\r\n')).toEqual(['a', 'b'])
  })

  it('空串得到空数组', () => {
    expect(tailLines('')).toEqual([])
  })
})

describe('CARD splitPath', () => {
  it('拆出文件名与带尾斜杠的目录', () => {
    expect(splitPath('src/panel/assets.ts')).toEqual({ name: 'assets.ts', dir: 'src/panel/' })
  })

  it('根目录文件不返回目录', () => {
    expect(splitPath('README.md')).toEqual({ name: 'README.md', dir: '' })
  })

  it('反斜杠路径按 `/` 归一', () => {
    expect(splitPath('src\\flows\\gate.ts')).toEqual({ name: 'gate.ts', dir: 'src/flows/' })
  })
})

describe('CARD extractFileSummaries', () => {
  it('抓 `**名字**` 后面紧跟的引用块', () => {
    const body = ['**README.md** +31 −8', '', '> 补文档', '', '**assets.ts** `src/panel/`', '', '> 加面板资源'].join(
      '\n',
    )
    const summaries = extractFileSummaries(body)
    expect(summaries.get('README.md')).toBe('补文档')
    expect(summaries.get('assets.ts')).toBe('加面板资源')
  })

  it('没有引用块的文件不进映射', () => {
    expect(extractFileSummaries('**README.md** +31 −8\n\n后面是正文').size).toBe(0)
  })
})

describe('CARD stripSection', () => {
  it('删掉工人自己写的小节，保留前后内容', () => {
    const body = ['开头', '## 本轮修改', '工人瞎写的改动量', '## 待办', '- [ ] x'].join('\n')
    const out = stripSection(body, '本轮修改')
    expect(out).toBe(['开头', '## 待办', '- [ ] x'].join('\n'))
    expect(out).not.toContain('工人瞎写的改动量')
  })

  it('小节不存在时原样返回', () => {
    const body = '开头\n## 待办\n- [ ] x'
    expect(stripSection(body, '本轮修改')).toBe(body)
  })
})

describe('CARD insertBeforeSections', () => {
  it('插到第一个命中标题之前', () => {
    const out = insertBeforeSections('正文\n## 待办\n- [ ] x', '## 验证\n- ok', ['## 待办', '## 风险'])
    expect(out).toBe('正文\n\n---\n\n## 验证\n- ok\n\n---\n\n## 待办\n- [ ] x')
  })

  it('没有命中标题时追加到末尾', () => {
    expect(insertBeforeSections('正文', '## 验证', ['## 待办'])).toBe('正文\n\n---\n\n## 验证')
  })

  it('空块不改变正文', () => {
    expect(insertBeforeSections('正文', '   ', ['## 待办'])).toBe('正文')
  })
})

describe('CARD renderChangedFiles', () => {
  it('文件名加粗 + 目录反引号 + 着色统计', () => {
    const out = renderChangedFiles([fileStat()])
    expect(out).toBe(
      [
        `# 本轮修改 · 1 个文件 <font color='${CARD_COLORS.added}'>+120</font> <font color='${CARD_COLORS.removed}'>−8</font>`,
        '',
        '- **assets.ts** `src/panel/` ' +
          `<font color='${CARD_COLORS.added}'>+120</font> ` +
          `<font color='${CARD_COLORS.removed}'>−8</font>`,
      ].join('\n'),
    )
  })

  it('根目录文件不出现空反引号', () => {
    const out = renderChangedFiles([fileStat({ path: 'README.md', insertions: 31, deletions: 0 })])
    expect(out).toContain('**README.md** <font')
    expect(out).not.toContain('``')
  })

  it('有简介时追加引用块', () => {
    const summaries = new Map([['assets.ts', '加面板资源']])
    expect(renderChangedFiles([fileStat()], summaries)).toContain('\n\n> 加面板资源')
  })

  it('二进制文件不报行数', () => {
    const out = renderChangedFiles([fileStat({ path: 'a.png', binary: true })])
    expect(out).toContain(`<font color='${CARD_COLORS.warn}'>二进制</font>`)
    expect(out).not.toContain('+0')
  })

  it('无改动时不生成小节', () => {
    expect(renderChangedFiles([])).toBeUndefined()
  })
})

describe('CARD renderBodyElements', () => {
  const body = [
    '工人正文',
    '# 本轮修改 · 2 个文件 <font color=\'green\'>+5</font> <font color=\'red\'>−1</font>\n- **a.ts** `src/` +3 −0',
    "## 文件验证 <font color='green'>（2/2）</font>\n- [X] `a.ts`\n- [X] `b.ts`",
    "## 命令验证 <font color='orange'>（1/2）</font>\n- 失败详情",
    '# 风险\n- ⚠️ 无',
  ].join('\n\n---\n\n')

  it('本轮修改与验证各自独立折叠：全过默认收起、有失败默认展开、相邻面板间不插 hr', () => {
    const elements = renderBodyElements(body)
    expect(elements.map((el) => el.tag)).toEqual([
      'markdown',
      'hr',
      'collapsible_panel',
      'collapsible_panel',
      'collapsible_panel',
      'hr',
      'markdown',
    ])

    const changes = elements[2] as Record<string, unknown>
    expect(changes.expanded).toBe(false)
    expect((changes.header as Record<string, any>).title.content).toBe(
      "**本轮修改** · 2 个文件 <font color='green'>+5</font> <font color='red'>−1</font>",
    )
    expect((changes.elements as Record<string, unknown>[])[0].content).toBe('- **a.ts** `src/` +3 −0')

    const fileVerify = elements[3] as Record<string, unknown>
    expect(fileVerify.expanded).toBe(false)
    expect((fileVerify.header as Record<string, any>).title.content).toBe(
      "**文件验证** <font color='green'>（2/2）</font>",
    )

    const cmdVerify = elements[4] as Record<string, unknown>
    expect(cmdVerify.expanded).toBe(true)
    expect((cmdVerify.header as Record<string, any>).title.content).toBe(
      "**命令验证** <font color='orange'>（1/2）</font>",
    )
  })

  it('非目标小节原样保留', () => {
    const elements = renderBodyElements(body)
    expect((elements[0] as Record<string, unknown>).content).toBe('工人正文')
    expect((elements[6] as Record<string, unknown>).content).toBe('# 风险\n- ⚠️ 无')
  })

  it('只有标题没有明细时不折成空面板', () => {
    const elements = renderBodyElements('# 本轮修改 · 0 个文件')
    expect(elements.map((el) => el.tag)).toEqual(['markdown'])
  })

  it('可指定别的小节折叠', () => {
    const elements = renderBodyElements('# 会被覆盖的改动 · 1 个文件\n\n- `a.ts`', '# 会被覆盖的改动')
    expect(elements[0].tag).toBe('collapsible_panel')
  })

  it('任务进度与风险之间、以及 planner 判定下方均不插分隔线', () => {
    const elements = renderBodyElements(
      [
        '## 任务进度\n\n- ⬜ 无',
        '## 风险\n\n- ⚠️ 无',
        "**planner 判定：<font color='green'>通过</font>** —— 交给 checker",
        '# 本轮修改 · 1 个文件\n- **a.ts**',
      ].join('\n\n---\n\n'),
    )
    expect(elements.map((el) => el.tag)).toEqual([
      'markdown',
      'markdown',
      'hr',
      'markdown',
      'collapsible_panel',
    ])
  })

  it('命令验证≥2 条时，每条命令折成嵌套面板：失败展开、通过收起、外层展开', () => {
    const verify = renderVerify([
      gate({ command: 'npm test', ok: false, exitCode: 1, outputTail: 'boom' }),
      gate({ command: 'npx tsc', ok: true, exitCode: 0 }),
    ])!
    const elements = renderBodyElements(`工人正文\n\n---\n\n${verify}`)
    expect(elements.map((el) => el.tag)).toEqual(['markdown', 'hr', 'collapsible_panel'])

    const outer = elements[2] as Record<string, unknown>
    expect(outer.expanded).toBe(true)
    const inner = outer.elements as Record<string, unknown>[]
    expect(inner.map((el) => el.tag)).toEqual(['collapsible_panel', 'collapsible_panel'])

    const failed = inner[0] as Record<string, unknown>
    expect((failed.header as Record<string, any>).title.content).toBe(
      `<font color='${CARD_COLORS.removed}'>✘</font> **\`npm test\`**`,
    )
    expect(failed.expanded).toBe(true)
    expect((failed.elements as Record<string, unknown>[])[0].content).toContain('boom')

    const passed = inner[1] as Record<string, unknown>
    expect((passed.header as Record<string, any>).title.content).toBe(
      `<font color='${CARD_COLORS.added}'>✔</font> **\`npx tsc\`**`,
    )
    expect(passed.expanded).toBe(false)
  })

  it('只有一条命令时面板内仍是单个 markdown，不套嵌套面板', () => {
    const verify = renderVerify([gate({ command: 'npm test' })])!
    const elements = renderBodyElements(`工人正文\n\n---\n\n${verify}`)
    const panel = elements.find((el) => el.tag === 'collapsible_panel') as Record<string, unknown>
    expect((panel.elements as Record<string, unknown>[]).map((el) => el.tag)).toEqual(['markdown'])
  })
})

describe('CARD renderVerify', () => {
  it('没有任何门禁时整节不出现', () => {
    expect(renderVerify([])).toBeUndefined()
  })

  it('只有文件验证时不出现命令验证标题，全过着绿色', () => {
    const out = renderVerify([
      gate({ type: 'file_exists', path: 'README.md', command: undefined }),
      gate({ type: 'file_exists', path: 'src/panel/assets.ts', command: undefined }),
    ])
    expect(out).toContain(`## 文件验证 <font color='${CARD_COLORS.added}'>（2/2）</font>`)
    expect(out).toContain(`- <font color='${CARD_COLORS.added}'>✔</font> \`README.md\``)
    expect(out).toContain(`- <font color='${CARD_COLORS.added}'>✔</font> \`src/panel/assets.ts\``)
    expect(out).not.toContain('## 命令验证')
  })

  it('文件缺失时标红叉，全没过着红色、部分过着橙色', () => {
    const allFail = renderVerify([gate({ type: 'file_exists', path: 'x.ts', ok: false })])
    expect(allFail).toContain(`- <font color='${CARD_COLORS.removed}'>✘</font> \`x.ts\``)
    expect(allFail).toContain(`## 文件验证 <font color='${CARD_COLORS.removed}'>（0/1）</font>`)

    const partial = renderVerify([
      gate({ type: 'file_exists', path: 'a.ts', ok: true }),
      gate({ type: 'file_exists', path: 'b.ts', ok: false }),
    ])
    expect(partial).toContain(`## 文件验证 <font color='${CARD_COLORS.warn}'>（1/2）</font>`)
  })

  it('只有命令验证时不出现文件验证标题', () => {
    const out = renderVerify([gate()])
    expect(out).toContain('## 命令验证')
    expect(out).not.toContain('## 文件验证')
  })

  it('命令输出进 cmd 代码块，结论在块外着色', () => {
    const out = renderVerify([gate({ outputTail: 'Test Files  91 passed\n      Tests  829 passed' })])
    expect(out).toContain('**验证指令：`npm test`**')
    expect(out).toContain('```cmd\nTest Files  91 passed\n      Tests  829 passed\n```')
    // 结论必须在代码块之后（代码块内不着色）
    expect(out.indexOf(`<font color='${CARD_COLORS.added}'>✔ 通过（exit 0）</font>`)).toBeGreaterThan(
      out.indexOf('```cmd'),
    )
  })

  it('无输出的 gate 不生成空代码块', () => {
    const out = renderVerify([gate({ command: 'npm run tsc' })])
    expect(out).toContain('**验证指令：`npm run tsc`**')
    expect(out).not.toContain('```cmd')
    expect(out).toContain('✔ 通过（exit 0）')
  })

  it('失败与超时都着红色', () => {
    const failed = renderVerify([gate({ ok: false, exitCode: 2, command: 'npm test' })])
    expect(failed).toContain(`<font color='${CARD_COLORS.removed}'>✘ 失败（exit 2）</font>`)
    const timedOut = renderVerify([gate({ ok: false, timedOut: true })])
    expect(timedOut).toContain(`<font color='${CARD_COLORS.removed}'>✘ 超时</font>`)
  })

  it('两类都存在时文件验证在前，节间用分隔线', () => {
    const out = renderVerify([gate({ type: 'file_exists', path: 'a.ts' }), gate()])
    expect(out!.indexOf('## 文件验证')).toBeLessThan(out!.indexOf('## 命令验证'))
    expect(out).toContain('\n\n---\n\n')
  })

  it('≥2 条命令时每条折成嵌套子面板（图标 + 指令作标题，不再重复「验证指令」行）', () => {
    const out = renderVerify([
      gate({ command: 'npm test', ok: true, exitCode: 0 }),
      gate({ command: 'npx tsc --noEmit', ok: false, exitCode: 2, outputTail: 'error TS2322' }),
    ])
    expect(out).toContain(`### <font color='${CARD_COLORS.added}'>✔</font> **\`npm test\`**`)
    expect(out).toContain(`### <font color='${CARD_COLORS.removed}'>✘</font> **\`npx tsc --noEmit\`**`)
    expect(out).not.toContain('**验证指令：')
    expect(out).toContain('error TS2322')
  })

  it('只有一条命令时保留平铺的「验证指令」行，不套子面板', () => {
    const out = renderVerify([gate({ command: 'npm test' })])
    expect(out).toContain('**验证指令：`npm test`**')
    expect(out).not.toContain('### ')
  })

  it('改动范围：越界时把文件摆出来并标红，全过时标绿', () => {
    const failed = renderVerify([
      gate({ type: 'git_diff', ok: false, violations: ['src/index.ts', 'docs/x.md'] }),
    ])
    expect(failed).toContain(`## 改动范围 <font color='${CARD_COLORS.removed}'>（0/1）</font>`)
    expect(failed).toContain(
      `- <font color='${CARD_COLORS.removed}'>✘</font> 有改动不在允许范围内：\`src/index.ts\`、\`docs/x.md\``,
    )

    const passed = renderVerify([gate({ type: 'git_diff', ok: true })])
    expect(passed).toContain(`## 改动范围 <font color='${CARD_COLORS.added}'>（1/1）</font>`)
    expect(passed).toContain(`- <font color='${CARD_COLORS.added}'>✔</font> 改动都在允许范围内`)
  })

  it('改动范围失败但没列出文件时不留空尾巴', () => {
    const out = renderVerify([gate({ type: 'git_diff', ok: false })])
    expect(out).toContain('有改动不在允许范围内：（未列出文件）')
  })

  it('三类都在时顺序为 文件 → 改动范围 → 命令', () => {
    const out = renderVerify([
      gate({ type: 'command_pass' }),
      gate({ type: 'file_exists', path: 'a.ts' }),
      gate({ type: 'git_diff', ok: true }),
    ])!
    expect(out.indexOf('## 文件验证')).toBeLessThan(out.indexOf('## 改动范围'))
    expect(out.indexOf('## 改动范围')).toBeLessThan(out.indexOf('## 命令验证'))
  })
})

describe('CARD renderVerdict', () => {
  it('四种判定都中文化并按语义着色', () => {
    expect(Object.keys(VERDICT_CN)).toEqual(['PASS', 'REJECT', 'UNCERTAIN', 'RESTART'])
    expect(renderVerdict(decision({ verdict: 'PASS' }))).toContain(
      `**planner 判定：<font color='${CARD_COLORS.added}'>通过</font>**`,
    )
    expect(renderVerdict(decision({ verdict: 'REJECT', to_agent: 'writer' }))).toContain(
      `**planner 判定：<font color='${CARD_COLORS.removed}'>驳回</font>**`,
    )
    expect(renderVerdict(decision({ verdict: 'UNCERTAIN' }))).toContain(
      `**planner 判定：<font color='${CARD_COLORS.warn}'>待你确认</font>**`,
    )
    expect(renderVerdict(decision({ verdict: 'RESTART', to_agent: 'writer' }))).toContain(
      `**planner 判定：<font color='${CARD_COLORS.removed}'>重做</font>**`,
    )
  })

  it('PASS 带去向，无去向时提议合并', () => {
    expect(renderVerdict(decision())).toBe(
      `**planner 判定：<font color='${CARD_COLORS.added}'>通过</font>** —— 交给 checker · 满足 F1/F3`,
    )
    expect(renderVerdict(decision({ to_agent: null }))).toContain('提议合并')
  })

  it('REJECT 保留条款号原文（追溯坐标不翻译）', () => {
    const out = renderVerdict(
      decision({ verdict: 'REJECT', to_agent: 'writer', cited_fact_ids: ['NG2'], reason: '越界' }),
    )
    expect(out).toBe(
      `**planner 判定：<font color='${CARD_COLORS.removed}'>驳回</font>** —— 违背 NG2 · 打回 writer · 越界`,
    )
  })

  it('REJECT 无引用条款时写「无」', () => {
    expect(renderVerdict(decision({ verdict: 'REJECT', cited_fact_ids: [] }))).toContain('违背 无')
  })

  it('UNCERTAIN 只带理由', () => {
    expect(renderVerdict(decision({ verdict: 'UNCERTAIN', to_agent: null, reason: '待你拍板' }))).toBe(
      `**planner 判定：<font color='${CARD_COLORS.warn}'>待你确认</font>** —— 待你拍板`,
    )
  })

  it('RESTART 保留偏离模式，回退目标优先用 entryAgent', () => {
    const out = renderVerdict(
      decision({ verdict: 'RESTART', to_agent: 'checker', deviation_pattern: '理解偏了', reason: '重来' }),
      'worker',
    )
    expect(out).toContain('偏离：理解偏了')
    expect(out).toContain('重开回 worker')
  })

  it('理由为空时不留空分隔', () => {
    expect(renderVerdict(decision({ verdict: 'PASS', to_agent: 'checker', reason: '' }))).toBe(
      `**planner 判定：<font color='${CARD_COLORS.added}'>通过</font>** —— 交给 checker`,
    )
  })
})

describe('CARD renderProgress / renderRisks', () => {
  it('既无已完成也无待办 → 一条「无」，不是空节', () => {
    expect(renderProgress([], [])).toBe('## 任务进度\n\n- ⬜ 无')
  })

  it('已完成在前（- ✅），未完成在后（- ⬜），各自保持传入顺序', () => {
    expect(renderProgress(['接了报错分支', '补了两个用例'], ['还差一步', '映射表没建'])).toBe(
      '## 任务进度\n\n- ✅ 接了报错分支\n- ✅ 补了两个用例\n- ⬜ 还差一步\n- ⬜ 映射表没建',
    )
  })

  it('只有已完成时不出「无」', () => {
    expect(renderProgress(['全做完了'], [])).toBe('## 任务进度\n\n- ✅ 全做完了')
  })

  it('只有未完成时也不出「无」', () => {
    expect(renderProgress([], ['还差一步'])).toBe('## 任务进度\n\n- ⬜ 还差一步')
  })

  it('无风险渲染成原色一条「无」', () => {
    expect(renderRisks([])).toBe('## 风险\n\n- ⚠️ 无')
  })

  it('每条风险一行，保持原色带 ⚠️ 前缀', () => {
    expect(renderRisks(['可能翻车'])).toBe('## 风险\n\n- ⚠️ 可能翻车')
  })
})

describe('CARD renderHandoffCard', () => {
  // 工人正文：只有散文。任务进度 / 风险不写在这里，走 `status.json`。
  const body = [
    '# [worker]',
    '',
    '记事本走纯前端。',
    '',
    '**README.md**',
    '',
    '> 补文档',
  ].join('\n')

  it('段落顺序：正文 → 任务进度 → 风险 → 判定 → 本轮修改 → 验证', () => {
    const out = renderHandoffCard({
      body,
      decision: decision({ verdict: 'UNCERTAIN', to_agent: null, reason: '待拍板' }),
      gate: {
        status: 'pass',
        passedKinds: ['command_pass'],
        changedFiles: [fileStat({ path: 'README.md', insertions: 31, deletions: 8 })],
        gates: [gate({ outputTail: 'ok' })],
      },
      done: ['接入报错分支'],
      todos: ['Ping 路线未定'],
      risks: ['选 B 要改入口'],
    })

    // 正文与判定在前，本轮修改 / 验证折叠区在后
    const order = [
      '# [worker]',
      '## 任务进度',
      '## 风险',
      `**planner 判定：<font color='${CARD_COLORS.warn}'>待你确认</font>**`,
      '# 本轮修改',
      '## 命令验证',
    ]
    let last = -1
    for (const marker of order) {
      const index = out.indexOf(marker)
      expect(index).toBeGreaterThan(last)
      last = index
    }
    // 已完成的勾在前，未完成的在后
    expect(out.indexOf('- ✅ 接入报错分支')).toBeLessThan(out.indexOf('- ⬜ Ping 路线未定'))
    expect(out).toContain('- ⬜ Ping 路线未定')
    expect(out).toContain('- ⚠️ 选 B 要改入口')
  })

  it('没给 done / todos / risks 时两节都渲染成「无」（不是省略）', () => {
    const out = renderHandoffCard({ body: '# [worker]\n\n做完了', decision: decision() })
    expect(out).toContain('## 任务进度\n\n- ⬜ 无')
    expect(out).toContain('## 风险\n\n- ⚠️ 无')
  })

  it('工人仍在正文里写了 ## 任务进度 / ## 待办 / ## 风险 → 先剥掉再重渲染，各只出现一次', () => {
    const stale = [
      body,
      '',
      '---',
      '',
      '## 任务进度',
      '',
      '- [x] 工人自己写的进度',
      '',
      '## 待办',
      '',
      '- 工人自己写的待办',
      '',
      '## 风险',
      '',
      '- 工人自己写的风险',
    ].join('\n')

    const out = renderHandoffCard({
      body: stale,
      decision: decision(),
      done: ['代码给的已完成'],
      todos: ['代码给的待办'],
      risks: [],
    })

    // 工人那份被剥掉，只留代码渲染的版本
    expect(out).not.toContain('工人自己写的进度')
    expect(out).not.toContain('工人自己写的待办')
    expect(out).not.toContain('工人自己写的风险')
    expect(out.match(/## 任务进度/g)).toHaveLength(1)
    expect(out.match(/## 风险/g)).toHaveLength(1)
    expect(out).not.toContain('## 待办')
    expect(out).not.toContain('# 待办')
    expect(out).toContain('- ✅ 代码给的已完成')
    expect(out).toContain('- ⬜ 代码给的待办')
    expect(out).toContain('⚠️ 无')
  })

  it('工人自己写的同名小节先删掉再重渲染（不出现两次）', () => {
    const withStale = `${body}\n\n## 本轮修改\n\n工人乱数的 +9999`
    const out = renderHandoffCard({
      body: withStale,
      decision: decision(),
      gate: { status: 'pass', passedKinds: [], changedFiles: [fileStat()], gates: [] },
    })
    expect(out).not.toContain('+9999')
    expect(out.match(/# 本轮修改/g)).toHaveLength(1)
  })

  it('工人写的简介被搬到代码生成的文件行下', () => {
    const out = renderHandoffCard({
      body,
      decision: decision(),
      gate: {
        status: 'pass',
        passedKinds: [],
        changedFiles: [fileStat({ path: 'README.md', insertions: 31, deletions: 8 })],
      },
    })
    expect(out).toContain('> 补文档')
  })

  it('没有门禁明细时没有本轮修改与验证，但任务进度 / 风险仍在判定之前', () => {
    const out = renderHandoffCard({ body: '# [worker]\n\n做完了', decision: decision() })
    expect(out).toContain('# [worker]')
    expect(out).not.toContain('# 本轮修改')
    expect(out).not.toContain('## 文件验证')
    expect(out.endsWith(`**planner 判定：<font color='${CARD_COLORS.added}'>通过</font>** —— 交给 checker · 满足 F1/F3`)).toBe(true)
    expect(out.indexOf('## 任务进度')).toBeLessThan(out.indexOf('**planner 判定'))
  })

  it('正文里的 CRLF 被归一，不留 \\r', () => {
    const out = renderHandoffCard({ body: '## [worker]\r\n\r\n做完了', decision: decision() })
    expect(out).not.toContain('\r')
  })

  it('fileSummaries 优先于从正文正则抽的简介', () => {
    const withWorkerSummary = [
      '## [worker]',
      '',
      '做完了。',
      '',
      '**README.md**',
      '',
      '> 工人写的简介',
    ].join('\n')

    const out = renderHandoffCard({
      body: withWorkerSummary,
      decision: decision(),
      gate: {
        status: 'pass',
        passedKinds: [],
        changedFiles: [fileStat({ path: 'README.md', insertions: 31, deletions: 8 })],
      },
      fileSummaries: new Map([['README.md', '代码给的简介']]),
    })

    // 文件行（`- **README.md**`）下面跟的是 `changes.json` 的声明，不是正文里抽的那条。
    // 正文段本身原样保留，所以「工人写的简介」仍会出现 —— 这里只钉死文件行的归属。
    const fileLine = out.indexOf('- **README.md**')
    expect(fileLine).toBeGreaterThan(-1)
    expect(out.slice(fileLine, fileLine + 200)).toContain('> 代码给的简介')
  })

  it('fileSummaries 为空 Map 时退回正则抽取', () => {
    const out = renderHandoffCard({
      body,
      decision: decision(),
      gate: {
        status: 'pass',
        passedKinds: [],
        changedFiles: [fileStat({ path: 'README.md', insertions: 31, deletions: 8 })],
      },
      fileSummaries: new Map(),
    })

    const fileLine = out.indexOf('- **README.md**')
    expect(fileLine).toBeGreaterThan(-1)
    expect(out.slice(fileLine, fileLine + 200)).toContain('> 补文档')
  })

  it('播报卡使用飞书枚举着色（不再用 hex）', () => {
    const out = renderHandoffCard({
      body,
      decision: decision(),
      gate: {
        status: 'pass',
        passedKinds: ['command_pass'],
        changedFiles: [fileStat({ path: 'README.md', insertions: 31, deletions: 8 })],
        gates: [gate()],
      },
    })

    expect(out).toContain(`<font color='${CARD_COLORS.added}'>+31</font>`)
    expect(out).toContain(`<font color='${CARD_COLORS.removed}'>−8</font>`)
    expect(out).toContain(`<font color='${CARD_COLORS.added}'>✔ 通过（exit 0）</font>`)
    expect(out).not.toContain('#5fb862')
  })

  it('有本棒增量时只列本棒文件，不再列任务累计', () => {
    const out = renderHandoffCard({
      body,
      decision: decision(),
      gate: {
        status: 'pass',
        passedKinds: [],
        changedFiles: [
          fileStat({ path: 'old-round.md', insertions: 10, deletions: 1 }),
          fileStat({ path: 'README.md', insertions: 3, deletions: 1 }),
        ],
      },
      roundChanges: [fileStat({ path: 'README.md', insertions: 3, deletions: 1 })],
    })

    expect(out).toContain(`- **README.md** <font color='${CARD_COLORS.added}'>+3</font> <font color='${CARD_COLORS.removed}'>−1</font>`)
    expect(out).not.toContain('old-round.md')
  })

  it('本棒没改文件（空数组）时整节不出现，也不回退到累计口径', () => {
    const out = renderHandoffCard({
      body,
      decision: decision(),
      gate: {
        status: 'pass',
        passedKinds: [],
        changedFiles: [fileStat({ path: 'old-round.md', insertions: 10, deletions: 1 })],
      },
      roundChanges: [],
    })

    expect(out).not.toContain('# 本轮修改')
    expect(out).not.toContain('old-round.md')
  })
})

describe('CARD 上下文余量', () => {
  it('按截图样式给出已用/上限/百分比/剩余', () => {
    const line = renderContextUsageLine({ tokens: 61234, limit: 262144 })
    expect(line).toContain('61.2K/262K 个令牌')
    expect(line).toContain('已用 23%')
    expect(line).toContain('剩 201K')
    expect(line).toContain('还很宽裕')
  })

  it('余量不足 25% 时建议合并后开新任务', () => {
    expect(renderContextUsageLine({ tokens: 210000, limit: 262144 })).toContain(
      '建议合并后开新任务',
    )
  })

  it('百万级窗口用 M、刚开张不显示「已用 0%」', () => {
    const line = renderContextUsageLine({ tokens: 1539, limit: 1_000_000 })
    expect(line).toContain('1.5K/1M 个令牌')
    expect(line).toContain('已用 <1%')
    expect(line).toContain('剩 998K')
  })

  it('窗口未知时仍出「已用」并提醒去设置补窗口；连用量都非法才不显示', () => {
    const noWindow = renderContextUsageLine({ tokens: 12345 })
    expect(noWindow).toContain('已用 12.3K 个令牌（窗口未知）')
    expect(noWindow).toContain('设置 → 模型')
    expect(noWindow).toContain('上下文窗口')
    // limit 非法（0）与缺失同义：退化为「窗口未知」而不是整行消失
    expect(renderContextUsageLine({ tokens: 100, limit: 0 })).toContain('窗口未知')
    // 连用量都拿不到才返回 undefined
    expect(renderContextUsageLine({ tokens: Number.NaN, limit: 128000 })).toBeUndefined()
    expect(renderContextUsageLine({ tokens: Number.NaN })).toBeUndefined()
  })

  it('播报卡末尾直接出一行余量（不加多余标题）；未上报时不出现', () => {
    const body = '# [worker]\n\n做完了'
    const withUsage = renderHandoffCard({
      body,
      decision: decision(),
      contextUsage: { tokens: 1000, limit: 128000 },
    })
    expect(withUsage).not.toContain('# 上下文余量')
    expect(withUsage).toContain('1K/128K 个令牌')
    expect(withUsage.indexOf('1K/128K 个令牌')).toBeGreaterThan(
      withUsage.indexOf('planner 判定'),
    )

    const without = renderHandoffCard({ body, decision: decision() })
    expect(without).not.toContain('个令牌')
  })
})

describe('CARD 着色开关', () => {
  it('合并卡与播报卡均使用飞书颜色枚举着色', () => {
    const changedFiles = [fileStat({ path: 'README.md', insertions: 31, deletions: 8 })]
    const gates = [gate()]

    const merge = renderMergeCardBody({ taskId: 't1', changedFiles, gates })
    expect(merge).toContain(`<font color='${CARD_COLORS.added}'>+31</font>`)

    const handoff = renderHandoffCard({
      body: '# [worker]\n\n做完了',
      decision: decision(),
      gate: { status: 'pass', passedKinds: ['command_pass'], changedFiles, gates },
    })
    expect(handoff).toContain(`<font color='${CARD_COLORS.added}'>+31</font>`)
  })
})
