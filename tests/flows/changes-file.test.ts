/**
 * ORC-CFILE-01..08：`changes.json` 的机械校验（工人声明「每个文件改了什么」）。
 *
 * 核心不变量与 `gates.json` 一致：单条不合法只丢那一条并记问题，其余照用；
 * 整份文件坏掉就退化成「无改动说明」，卡片上只剩文件名，**绝不因此重开任务**。
 */

import { existsSync, mkdtempSync, promises as fsp, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { CHANGES_FILE_LIMITS, CHANGES_FILE_NAME } from '../../src/domain/changes.js'
import {
  parseChangesFile,
  readChangesFile,
  removeChangesFile,
  writeEmptyChangesFile,
} from '../../src/flows/changes-file.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-changes-'))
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

describe('ORC-CFILE-01 空 / 坏 JSON 一律「无改动说明」且不抛错', () => {
  it('空字符串与 undefined', () => {
    expect(parseChangesFile('')).toEqual({ summaries: new Map(), problems: [] })
    expect(parseChangesFile(undefined)).toEqual({ summaries: new Map(), problems: [] })
  })

  it('坏 JSON → 空 + 一条问题', () => {
    const result = parseChangesFile('{ not json')
    expect(result.summaries.size).toBe(0)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('不是合法 JSON')
  })

  it('缺 changes 数组 → 空 + 一条问题', () => {
    const result = parseChangesFile('{"other": 1}')
    expect(result.summaries.size).toBe(0)
    expect(result.problems[0]).toContain('缺少 changes 数组')
  })
})

describe('ORC-CFILE-02 两种形态都收：{changes:[...]} 与裸数组', () => {
  it('对象形态', () => {
    const result = parseChangesFile(
      JSON.stringify({ changes: [{ path: 'src/a.ts', summary: '加了口令校验' }] }),
    )
    expect(result.problems).toEqual([])
    expect(result.summaries.get('src/a.ts')).toBe('加了口令校验')
  })

  it('裸数组形态', () => {
    const result = parseChangesFile('[{ "path": "src/b.ts", "summary": "补了类型" }]')
    expect(result.problems).toEqual([])
    expect(result.summaries.get('src/b.ts')).toBe('补了类型')
  })
})

describe('ORC-CFILE-03 path 必须是 worktree 内相对路径', () => {
  it('反斜杠归一成正斜杠', () => {
    const result = parseChangesFile(
      JSON.stringify({ changes: [{ path: 'src\\flows\\gate.ts', summary: 'x' }] }),
    )
    expect(result.summaries.get('src/flows/gate.ts')).toBe('x')
  })

  it('绝对路径（盘符 / 前导斜杠）被丢弃', () => {
    const result = parseChangesFile(
      JSON.stringify({
        changes: [
          { path: 'D:/repo/src/a.ts', summary: 'x' },
          { path: '/etc/passwd', summary: 'y' },
          { path: 'C:\\repo\\b.ts', summary: 'z' },
        ],
      }),
    )
    expect(result.summaries.size).toBe(0)
    expect(result.problems).toHaveLength(3)
    expect(result.problems[0]).toContain('worktree 内的相对路径')
  })

  it('含 .. 的越界路径被丢弃', () => {
    const result = parseChangesFile(
      JSON.stringify({ changes: [{ path: '../outside.ts', summary: 'x' }] }),
    )
    expect(result.summaries.size).toBe(0)
    expect(result.problems).toHaveLength(1)
  })

  it('缺 path / path 非字符串被丢弃', () => {
    const result = parseChangesFile(
      JSON.stringify({ changes: [{ summary: 'x' }, { path: 42, summary: 'y' }] }),
    )
    expect(result.summaries.size).toBe(0)
    expect(result.problems).toHaveLength(2)
  })
})

describe('ORC-CFILE-04 summary 压成单行并截断', () => {
  it('空白（含换行）折成一个空格', () => {
    const result = parseChangesFile(
      JSON.stringify({ changes: [{ path: 'src/a.ts', summary: '第一行\n\n  第二行\t第三行' }] }),
    )
    expect(result.summaries.get('src/a.ts')).toBe('第一行 第二行 第三行')
  })

  it('首尾空白被去掉', () => {
    const result = parseChangesFile(
      JSON.stringify({ changes: [{ path: 'src/a.ts', summary: '  留白  ' }] }),
    )
    expect(result.summaries.get('src/a.ts')).toBe('留白')
  })

  it('超长截断到上限并以省略号结尾', () => {
    const long = 'a'.repeat(CHANGES_FILE_LIMITS.maxSummaryChars + 50)
    const result = parseChangesFile(JSON.stringify({ changes: [{ path: 'src/a.ts', summary: long }] }))
    const summary = result.summaries.get('src/a.ts') ?? ''
    expect(summary).toHaveLength(CHANGES_FILE_LIMITS.maxSummaryChars)
    expect(summary.endsWith('…')).toBe(true)
  })

  it('空 summary / 非字符串被丢弃', () => {
    const result = parseChangesFile(
      JSON.stringify({ changes: [{ path: 'src/a.ts', summary: '   ' }, { path: 'src/b.ts', summary: 7 }] }),
    )
    expect(result.summaries.size).toBe(0)
    expect(result.problems).toHaveLength(2)
  })
})

describe('ORC-CFILE-05 同一路径重复声明：后写的覆盖', () => {
  it('后者胜出，且不算问题', () => {
    const result = parseChangesFile(
      JSON.stringify({
        changes: [
          { path: 'src/a.ts', summary: '旧说明' },
          { path: 'src/a.ts', summary: '新说明' },
        ],
      }),
    )
    expect(result.summaries.size).toBe(1)
    expect(result.summaries.get('src/a.ts')).toBe('新说明')
    expect(result.problems).toEqual([])
  })
})

describe('ORC-CFILE-06 条数上限：超过 maxChanges 后停止并记一条问题', () => {
  it('恰好 maxChanges 条全部收下', () => {
    const changes = Array.from({ length: CHANGES_FILE_LIMITS.maxChanges }, (_, index) => ({
      path: `src/f${index}.ts`,
      summary: `第 ${index} 个`,
    }))
    const result = parseChangesFile(JSON.stringify({ changes }))
    expect(result.summaries.size).toBe(CHANGES_FILE_LIMITS.maxChanges)
    expect(result.problems).toEqual([])
  })

  it('多一条就截断 + 一条问题', () => {
    const changes = Array.from({ length: CHANGES_FILE_LIMITS.maxChanges + 1 }, (_, index) => ({
      path: `src/f${index}.ts`,
      summary: `第 ${index} 个`,
    }))
    const result = parseChangesFile(JSON.stringify({ changes }))
    expect(result.summaries.size).toBe(CHANGES_FILE_LIMITS.maxChanges)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('其余已忽略')
  })
})

describe('ORC-CFILE-07 磁盘读写', () => {
  it('writeEmptyChangesFile 写出 {"changes": []}', async () => {
    const root = makeTempRoot()
    await writeEmptyChangesFile(root)
    const raw = readFileSync(join(root, CHANGES_FILE_NAME), 'utf8')
    expect(JSON.parse(raw)).toEqual({ changes: [] })
  })

  it('readChangesFile 读回工人写的内容', async () => {
    const root = makeTempRoot()
    await writeEmptyChangesFile(root)
    await fsp.writeFile(
      join(root, CHANGES_FILE_NAME),
      JSON.stringify({ changes: [{ path: 'src/a.ts', summary: '一句话' }] }),
      'utf8',
    )
    const result = await readChangesFile(root)
    expect(result.summaries.get('src/a.ts')).toBe('一句话')
    expect(result.problems).toEqual([])
  })

  it('文件不存在 → 空结果且不抛错', async () => {
    const root = makeTempRoot()
    const result = await readChangesFile(root)
    expect(result.summaries.size).toBe(0)
    expect(result.problems).toEqual([])
  })

  it('removeChangesFile 幂等（删两次都不抛错）', async () => {
    const root = makeTempRoot()
    await writeEmptyChangesFile(root)
    await removeChangesFile(root)
    expect(existsSync(join(root, CHANGES_FILE_NAME))).toBe(false)
    await expect(removeChangesFile(root)).resolves.toBeUndefined()
  })
})

describe('ORC-CFILE-08 空数组 = 本轮不声明改动说明', () => {
  it('{"changes": []} 得到空 map 且无问题', () => {
    const result = parseChangesFile(JSON.stringify({ changes: [] }))
    expect(result.summaries.size).toBe(0)
    expect(result.problems).toEqual([])
  })
})
