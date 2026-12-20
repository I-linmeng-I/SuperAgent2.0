/**
 * CARD-BODY-01..07：合并审批卡正文（`renderMergeCardBody`）。
 *
 * 正文由编排层渲染好再交给 `lark/`，所以这里断言的是**用户真正看到的那段 markdown**：
 * 段落顺序、冲突块措辞、文件行的列表标记、`changes.json` 与散文兜底的优先级。
 */

import { describe, expect, it } from 'vitest'

import {
  renderBaselineCardBody,
  renderMergeCardBody,
} from '../../src/flows/render-card.js'
import type { FileChangeStat } from '../../src/git/index.js'
import type { GateOutcome } from '../../src/flows/gate.js'

function file(over: Partial<FileChangeStat> & { path: string }): FileChangeStat {
  return {
    insertions: 1,
    deletions: 0,
    binary: false,
    ...over,
  } as FileChangeStat
}

/** 把正文按分隔线切成小节，方便断言顺序 */
function sections(body: string): string[] {
  return body.split('\n\n---\n\n')
}

describe('CARD-BODY-01 段落顺序：已完成 → 本轮修改 → 验证 → 摘要', () => {
  it('四段全在时按固定顺序排列', () => {
    const body = renderMergeCardBody({
      taskId: 'task-1',
      summary: '做完了',
      changedFiles: [file({ path: 'src/a.ts', insertions: 3 })],
      gates: [
        { id: 'g1', type: 'file_exists', ok: true, path: 'src/a.ts' },
        { id: 'g2', type: 'command_pass', ok: true, command: 'npm test', exitCode: 0, outputTail: 'ok' },
      ],
    })

    const parts = sections(body)
    expect(parts[0]).toBe(
      '任务 `task-1` 已完成，请审核合并：批准只会把改动合入主线，不会删除临时工作区，任务仍可继续对话；彻底清理请用 /delete。',
    )

    // 「文件验证」「命令验证」之间也用 --- 分隔，所以用位置比较而不是固定下标
    const changed = body.indexOf('# 本轮修改')
    const fileVerify = body.indexOf('## 文件验证')
    const cmdVerify = body.indexOf('## 命令验证')
    const summary = body.indexOf('**摘要**：')
    expect(changed).toBeGreaterThan(0)
    expect(fileVerify).toBeGreaterThan(changed)
    expect(cmdVerify).toBeGreaterThan(fileVerify)
    expect(summary).toBeGreaterThan(cmdVerify)
    expect(body.endsWith('**摘要**：\n做完了')).toBe(true)
  })
})

describe('CARD-BODY-02 冲突块：措辞分「已处理」与「尚未处理」', () => {
  const base = {
    taskId: 'task-1',
    changedFiles: [file({ path: 'src/a.ts', insertions: 2, deletions: 1 })],
    conflictFiles: ['src/a.ts'],
  }

  it('有 conflictNotes → 已处理，需复核', () => {
    const body = renderMergeCardBody({ ...base, conflictNotes: '把两边的校验合并了' })
    expect(body).toContain(
      '**⚠️ 存在冲突：原仓库文件与任务工作区冲突（工人已处理冲突，需在任务工作区复核）：**',
    )
    expect(body).not.toContain('工人尚未处理冲突')
  })

  it('没 conflictNotes → 提示点批准合并，让工人自动修复', () => {
    const body = renderMergeCardBody(base)
    expect(body).toContain(
      '**⚠️ 存在冲突：原仓库文件与任务工作区冲突。请点击「批准合并」让工人先自动修复，完成后会再次询问是否合并：**',
    )
    expect(body).not.toContain('工人已处理冲突')
    expect(body).not.toContain('需在 任务工作区 内解决')
  })

  it('空白 notes 视同没写（不替工人背书）', () => {
    const body = renderMergeCardBody({ ...base, conflictNotes: '   \n  ' })
    expect(body).toContain('请点击「批准合并」让工人先自动修复')
  })

  it('冲突块排在「本轮修改」之前', () => {
    const body = renderMergeCardBody({ ...base, conflictNotes: '处理了' })
    expect(body.indexOf('存在冲突')).toBeLessThan(body.indexOf('# 本轮修改'))
  })

  it('冲突文件逐条列出，并带上改动量', () => {
    const body = renderMergeCardBody({ ...base, conflictNotes: '处理了' })
    expect(body).toContain('- **a.ts** `src/`')
    // 工人自述包进引用块
    expect(body).toContain('> 处理了')
  })
})

describe('CARD-BODY-03 文件行带列表标记 `- `（否则飞书会并进上一段）', () => {
  it('每个文件一行，以 - 开头', () => {
    const body = renderMergeCardBody({
      taskId: 'task-1',
      changedFiles: [
        file({ path: 'src/a.ts', insertions: 5, deletions: 2 }),
        file({ path: 'docs/b.md', insertions: 1, deletions: 0 }),
      ],
    })
    expect(body).toContain('- **a.ts** `src/` ')
    expect(body).toContain('- **b.md** `docs/` ')
  })

  it('二进制文件用「二进制」代替增减行数', () => {
    const body = renderMergeCardBody({
      taskId: 'task-1',
      changedFiles: [file({ path: 'assets/logo.png', binary: true })],
    })
    expect(body).toContain('二进制')
    expect(body).not.toContain('+0')
  })
})

describe('CARD-BODY-04 fileSummaries 优先于 workerText', () => {
  const workerText = ['**a.ts**', '', '> 正文里抽出来的旧说明'].join('\n')

  it('两者都在时用 changes.json 的那句', () => {
    const body = renderMergeCardBody({
      taskId: 'task-1',
      changedFiles: [file({ path: 'src/a.ts' })],
      fileSummaries: new Map([['a.ts', 'changes.json 的那句']]),
      workerText,
    })
    expect(body).toContain('> changes.json 的那句')
    expect(body).not.toContain('正文里抽出来的旧说明')
  })

  it('fileSummaries 为空 map 时退回 workerText', () => {
    const body = renderMergeCardBody({
      taskId: 'task-1',
      changedFiles: [file({ path: 'src/a.ts' })],
      fileSummaries: new Map(),
      workerText,
    })
    expect(body).toContain('> 正文里抽出来的旧说明')
  })

  it('两者都没有时只剩裸文件名，不影响其它小节', () => {
    const body = renderMergeCardBody({
      taskId: 'task-1',
      changedFiles: [file({ path: 'src/a.ts' })],
      summary: '做完了',
    })
    expect(body).toContain('- **a.ts** `src/`')
    // 没有简介就不出引用行（注意 `<font ...>` 本身含 `>`，只能查行首）
    expect(body).not.toMatch(/^> /m)
    expect(body).toContain('**摘要**：')
  })

  it('简介以引用行跟在文件行下面', () => {
    const body = renderMergeCardBody({
      taskId: 'task-1',
      changedFiles: [file({ path: 'src/a.ts' })],
      fileSummaries: new Map([['a.ts', '加了口令校验']]),
    })
    const lines = body.split('\n')
    const index = lines.findIndex((line) => line.startsWith('- **a.ts**'))
    expect(index).toBeGreaterThanOrEqual(0)
    expect(lines[index + 1]).toBe('')
    expect(lines[index + 2]).toBe('> 加了口令校验')
  })
})

describe('CARD-BODY-05 门禁小节：没有明细就不留空壳', () => {
  it('无门禁时既没有「文件验证」也没有「命令验证」', () => {
    const body = renderMergeCardBody({ taskId: 'task-1', summary: '做完了' })
    expect(body).not.toContain('## 文件验证')
    expect(body).not.toContain('## 命令验证')
  })

  it('只有 file_exists 时不出「命令验证」', () => {
    const gates: GateOutcome[] = [{ id: 'g1', type: 'file_exists', ok: false, path: 'src/a.ts' }]
    const body = renderMergeCardBody({ taskId: 'task-1', gates })
    expect(body).toContain('## 文件验证')
    expect(body).toContain("- <font color='red'>✘</font> `src/a.ts`")
    expect(body).not.toContain('## 命令验证')
  })

  it('失败的命令门禁带输出尾部', () => {
    const gates: GateOutcome[] = [
      {
        id: 'g1',
        type: 'command_pass',
        ok: false,
        command: 'npm test',
        exitCode: 1,
        outputTail: 'FAIL tests/a.test.ts',
      },
    ]
    const body = renderMergeCardBody({ taskId: 'task-1', gates })
    expect(body).toContain('## 命令验证')
    expect(body).toContain('npm test')
    expect(body).toContain('FAIL tests/a.test.ts')
  })
})

describe('CARD-BODY-06 没有摘要小节时不留空标题', () => {
  it('summary 只有空白 → 不出「摘要」', () => {
    const body = renderMergeCardBody({ taskId: 'task-1', summary: '  \n ' })
    expect(body).not.toContain('**摘要**')
    expect(body).toBe(
      '任务 `task-1` 已完成，请审核合并：批准只会把改动合入主线，不会删除临时工作区，任务仍可继续对话；彻底清理请用 /delete。',
    )
  })

  it('summary 前后空白被去掉', () => {
    const body = renderMergeCardBody({ taskId: 'task-1', summary: '  做完了  ' })
    expect(body).toContain('**摘要**：\n做完了')
  })
})

describe('CARD-BODY-07 只有招呼语时正文只有一句', () => {
  it('无文件、无门禁、无摘要、无冲突', () => {
    const body = renderMergeCardBody({ taskId: 'task-7' })
    expect(body).toBe(
      '任务 `task-7` 已完成，请审核合并：批准只会把改动合入主线，不会删除临时工作区，任务仍可继续对话；彻底清理请用 /delete。',
    )
  })
})

describe('CARD-BODY-08 基线工作区待处理卡正文', () => {
  it('列出被挡文件、两个选项，并说明「自己处理过也能点第一个」', () => {
    const body = renderBaselineCardBody({ files: ['README.md', 'src/a.ts'] })

    expect(body).toContain('原仓库工作区有未提交改动')
    expect(body).toContain('不是代码冲突')
    expect(body).toContain('- `README.md`')
    expect(body).toContain('- `src/a.ts`')
    expect(body).toContain('提交原仓库改动并合并')
    expect(body).toContain('丢弃原仓库改动并合并')
    expect(body).toContain('工作区已经干净时会直接合并')
  })

  it('git 未列出文件时给占位，detail 存在时附原文', () => {
    const body = renderBaselineCardBody({
      files: [],
      detail: 'error: Your local changes would be overwritten by merge',
    })

    expect(body).toContain('（git 未列出文件）')
    expect(body).toContain('```')
    expect(body).toContain('Your local changes would be overwritten')
  })
})
