/**
 * ORC-ANN-01..05：播报详细度 `full` / `compact`（docs/orchestration.md §5.1）
 * 与 `/verbose on|off` 的任务级覆盖落盘。
 *
 * 核心不变量：**两档都每棒都发**。没有任何「累积 N 棒再发」的模式。
 */

import { promises as fs } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { readTaskVerbose, writeTaskVerbose } from '../../src/config/task-verbose.js'
import type { TaskDecision } from '../../src/agents/decision.js'
import { formatAuditLine, formatHandoffMessage } from '../../src/flows/notify.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-verbose-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Windows 上句柄可能仍被占用
    }
  }
})

const pass: TaskDecision = {
  verdict: 'PASS',
  action: '正常流转',
  to_agent: 'checker',
  cited_fact_ids: ['F1', 'F3'],
  reason: '产出符合 F1',
}

const reject: TaskDecision = {
  verdict: 'REJECT',
  action: '打回修改',
  to_agent: 'writer',
  cited_fact_ids: ['F1'],
  reason: '漏了错误处理分支',
}

describe('ORC-ANN-01 full 与 compact 的差别只在 PASS 的细节', () => {
  it('full 附依据与门禁摘要', () => {
    const line = formatAuditLine({
      decision: pass,
      gate: { status: 'pass', passedKinds: ['command_pass'] },
      detail: 'full',
    })
    expect(line).toContain('依据 F1,F3')
    expect(line).toContain('门禁 command_pass pass')
  })

  it('compact 只留判定词与去向', () => {
    const line = formatAuditLine({
      decision: pass,
      gate: { status: 'pass', passedKinds: ['command_pass'] },
      detail: 'compact',
    })
    expect(line).toBe('[planner] PASS · 交给 checker')
  })

  it('未指定 detail 时等价于 full（缺省不静默降噪）', () => {
    expect(formatAuditLine({ decision: pass })).toBe(
      formatAuditLine({ decision: pass, detail: 'full' }),
    )
  })
})

describe('ORC-ANN-02 REJECT 的理由在两档都保留', () => {
  it('compact 下仍带 reason（用户唯一的拦截点说明）', () => {
    const line = formatAuditLine({ decision: reject, detail: 'compact' })
    expect(line).toContain('漏了错误处理分支')
    expect(line).toContain('打回 writer')
  })
})

describe('ORC-ANN-03 handoff 消息结构不变', () => {
  it('工人行 + --- + 审计行，一条', () => {
    const text = formatHandoffMessage({
      workerLine: '[writer] 我完成了：加了 hello.txt，交给 checker。',
      decision: pass,
      detail: 'compact',
    })
    const parts = text.split('\n---\n')
    expect(parts).toHaveLength(2)
    expect(parts[0]).toContain('[writer]')
    expect(parts[1]).toBe('[planner] PASS · 交给 checker')
  })
})

describe('ORC-ANN-04 /verbose 覆盖的读写', () => {
  it('写入后能读回；缺失与损坏都回落到 undefined', async () => {
    const dataDir = makeTempRoot()

    expect(await readTaskVerbose(dataDir, 'p1', 't-1')).toBeUndefined()

    await writeTaskVerbose(dataDir, 'p1', 't-1', { full: false })
    expect(await readTaskVerbose(dataDir, 'p1', 't-1')).toEqual({ full: false })

    await writeTaskVerbose(dataDir, 'p1', 't-1', { full: true })
    expect(await readTaskVerbose(dataDir, 'p1', 't-1')).toEqual({ full: true })

    await fs.writeFile(join(dataDir, 'projects', 'p1', 't-1', 'verbose.json'), 'not json', 'utf8')
    expect(await readTaskVerbose(dataDir, 'p1', 't-1')).toBeUndefined()
  })

  it('覆盖是按任务隔离的', async () => {
    const dataDir = makeTempRoot()
    await writeTaskVerbose(dataDir, 'p1', 't-1', { full: false })
    expect(await readTaskVerbose(dataDir, 'p1', 't-2')).toBeUndefined()
  })
})

describe('ORC-ANN-05 覆盖文件落在任务目录（worktree 之外）', () => {
  it('路径是 data/projects/<pid>/<tid>/verbose.json', async () => {
    const dataDir = makeTempRoot()
    await writeTaskVerbose(dataDir, 'p1', 't-9', { full: true })
    const file = join(dataDir, 'projects', 'p1', 't-9', 'verbose.json')
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ full: true })
  })
})
