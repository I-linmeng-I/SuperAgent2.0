/**
 * ORC-SFILE-01..07：`status.json` 的机械校验（工人填「本轮完成」「待办」与「风险」）。
 *
 * 核心不变量与 `gates.json` / `changes.json` 一致：单条不合法只丢那一条并记问题，
 * 其余照用；整份文件坏掉就退化成两节「无」，**绝不因此重开任务**。
 * 这里同时守住「工人只填字符串」这条约定 —— 前缀、空值写法、顺序全由
 * `renderProgress` / `renderRisks` 加。
 */

import { existsSync, mkdtempSync, promises as fsp, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { STATUS_FILE_LIMITS, STATUS_FILE_NAME } from '../../src/domain/status.js'
import {
  parseStatusFile,
  readStatusFile,
  removeStatusFile,
  writeEmptyStatusFile,
} from '../../src/flows/status-file.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-status-'))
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

describe('ORC-SFILE-01 空 / 坏 JSON 一律「都没写」且不抛错', () => {
  it('空字符串与 undefined', () => {
    expect(parseStatusFile('')).toEqual({ todos: [], done: [], risks: [], problems: [] })
    expect(parseStatusFile(undefined)).toEqual({ todos: [], done: [], risks: [], problems: [] })
  })

  it('坏 JSON → 空 + 一条问题', () => {
    const result = parseStatusFile('{ not json')
    expect(result.todos).toEqual([])
    expect(result.risks).toEqual([])
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('不是合法 JSON')
  })

  it('顶层是数组 → 空 + 一条问题', () => {
    const result = parseStatusFile('["a"]')
    expect(result.todos).toEqual([])
    expect(result.problems[0]).toContain('不是对象')
  })
})

describe('ORC-SFILE-02 两个字段都读得到，顺序保持工人写的顺序', () => {
  it('todos / risks 原样取用', () => {
    const result = parseStatusFile(
      JSON.stringify({
        todos: ['Ping 路线 A / B 未定 —— 阻塞第 2 步', '工作流映射表还没建'],
        risks: ['若最终选 B，现有单工作流入口要改成分派器'],
      }),
    )
    expect(result.todos).toEqual(['Ping 路线 A / B 未定 —— 阻塞第 2 步', '工作流映射表还没建'])
    expect(result.risks).toEqual(['若最终选 B，现有单工作流入口要改成分派器'])
    expect(result.problems).toEqual([])
  })

  it('只写了 todos，risks 按空', () => {
    const result = parseStatusFile('{"todos":["还差一步"]}')
    expect(result.todos).toEqual(['还差一步'])
    expect(result.risks).toEqual([])
    expect(result.problems).toEqual([])
  })

  it('两个字段都是空数组 = 显式「无」', () => {
    const result = parseStatusFile('{"todos":[],"risks":[]}')
    expect(result.todos).toEqual([])
    expect(result.risks).toEqual([])
    expect(result.problems).toEqual([])
  })
})

describe('ORC-SFILE-03 单条不合法只丢那一条', () => {
  it('非字符串条目被丢弃并记问题，其余照用', () => {
    const result = parseStatusFile('{"todos":["留下",42,"也留下"]}')
    expect(result.todos).toEqual(['留下', '也留下'])
    expect(result.problems.length).toBe(1)
    expect(result.problems[0]).toContain('todos[1]')
  })

  it('空白字符串条目被丢弃', () => {
    const result = parseStatusFile('{"risks":["   ","真风险"]}')
    expect(result.risks).toEqual(['真风险'])
    expect(result.problems.length).toBe(1)
  })

  it('字段不是数组 → 该字段按空 + 一条问题', () => {
    const result = parseStatusFile('{"todos":"一条待办","risks":["真风险"]}')
    expect(result.todos).toEqual([])
    expect(result.risks).toEqual(['真风险'])
    expect(result.problems[0]).toContain('todos 不是数组')
  })
})

describe('ORC-SFILE-04 条目压成单行（卡片里换行会打断列表）', () => {
  it('内部换行与连续空白压成一个空格', () => {
    const result = parseStatusFile('{"todos":["第一行\\n\\n第二行   第三段"]}')
    expect(result.todos).toEqual(['第一行 第二行 第三段'])
  })

  it('首尾空白被去掉', () => {
    const result = parseStatusFile('{"risks":["  前后都有空白  "]}')
    expect(result.risks).toEqual(['前后都有空白'])
  })
})

describe('ORC-SFILE-05 上限：条数与单条字数', () => {
  it(`todos 超过 ${STATUS_FILE_LIMITS.maxTodos} 条只留前 ${STATUS_FILE_LIMITS.maxTodos} 条`, () => {
    const many = Array.from({ length: STATUS_FILE_LIMITS.maxTodos + 3 }, (_, i) => `待办 ${i}`)
    const result = parseStatusFile(JSON.stringify({ todos: many }))
    expect(result.todos).toHaveLength(STATUS_FILE_LIMITS.maxTodos)
    expect(result.todos[0]).toBe('待办 0')
    expect(result.problems.some((p) => p.includes('超过'))).toBe(true)
  })

  it('单条超长截断并加省略号', () => {
    const long = 'x'.repeat(STATUS_FILE_LIMITS.maxTextChars + 50)
    const result = parseStatusFile(JSON.stringify({ todos: [long] }))
    expect(result.todos[0]).toHaveLength(STATUS_FILE_LIMITS.maxTextChars)
    expect(result.todos[0].endsWith('…')).toBe(true)
  })

  it('不超长的条目原样保留', () => {
    const exact = 'y'.repeat(STATUS_FILE_LIMITS.maxTextChars)
    const result = parseStatusFile(JSON.stringify({ todos: [exact] }))
    expect(result.todos[0]).toBe(exact)
  })
})

describe('ORC-SFILE-07 `done`：这一棒做完了什么（与 todos 分离）', () => {
  it('三个字段各归各位，互不串联', () => {
    const result = parseStatusFile(
      JSON.stringify({
        done: ['接了报错分支', '补了两个异常用例'],
        todos: ['工作流映射表还没建'],
        risks: ['若最终选 B，入口要改成分派器'],
      }),
    )
    expect(result.done).toEqual(['接了报错分支', '补了两个异常用例'])
    expect(result.todos).toEqual(['工作流映射表还没建'])
    expect(result.risks).toEqual(['若最终选 B，入口要改成分派器'])
    expect(result.problems).toEqual([])
  })

  it('只写了 done，todos / risks 按空', () => {
    const result = parseStatusFile('{"done":["收口了"]}')
    expect(result.done).toEqual(['收口了'])
    expect(result.todos).toEqual([])
    expect(result.risks).toEqual([])
  })

  it(`done 超过 ${STATUS_FILE_LIMITS.maxDone} 条只留前 ${STATUS_FILE_LIMITS.maxDone} 条`, () => {
    const many = Array.from({ length: STATUS_FILE_LIMITS.maxDone + 3 }, (_, i) => `完成 ${i}`)
    const result = parseStatusFile(JSON.stringify({ done: many }))
    expect(result.done).toHaveLength(STATUS_FILE_LIMITS.maxDone)
    expect(result.done[0]).toBe('完成 0')
    expect(result.problems.some((p) => p.includes('done 超过'))).toBe(true)
  })

  it('done 里的非字符串条目被丢弃，问题里点名 done[i]', () => {
    const result = parseStatusFile('{"done":["留下",null,"也留下"]}')
    expect(result.done).toEqual(['留下', '也留下'])
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('done[1]')
  })

  it('done 不是数组 → 按空 + 一条问题，todos 照用', () => {
    const result = parseStatusFile('{"done":"做完了","todos":["还差一步"]}')
    expect(result.done).toEqual([])
    expect(result.todos).toEqual(['还差一步'])
    expect(result.problems[0]).toContain('done 不是数组')
  })
})

describe('ORC-SFILE-06 磁盘：建单写空 / 读完删掉 / 文件不存在不抛错', () => {
  it('文件不存在 → 三个空数组，不记问题、不抛错', async () => {
    const dir = makeTempRoot()
    await expect(readStatusFile(dir)).resolves.toEqual({
      todos: [],
      done: [],
      risks: [],
      problems: [],
    })
  })

  it('写空文件后读回来是「都没写」（显式语义），且内容带三个空数组', async () => {
    const dir = makeTempRoot()
    await writeEmptyStatusFile(dir)
    const raw = await fsp.readFile(join(dir, STATUS_FILE_NAME), 'utf8')
    expect(JSON.parse(raw)).toEqual({ todos: [], done: [], risks: [] })
    await expect(readStatusFile(dir)).resolves.toEqual({
      todos: [],
      done: [],
      risks: [],
      problems: [],
    })
  })

  it('工人改完后读得到条目', async () => {
    const dir = makeTempRoot()
    await writeEmptyStatusFile(dir)
    await fsp.writeFile(
      join(dir, STATUS_FILE_NAME),
      JSON.stringify({ todos: ['还差一步'], risks: ['可能翻车'] }),
      'utf8',
    )
    const result = await readStatusFile(dir)
    expect(result.todos).toEqual(['还差一步'])
    expect(result.risks).toEqual(['可能翻车'])
  })

  it('removeStatusFile 之后文件消失，重复删除也不抛错', async () => {
    const dir = makeTempRoot()
    await writeEmptyStatusFile(dir)
    await removeStatusFile(dir)
    expect(existsSync(join(dir, STATUS_FILE_NAME))).toBe(false)
    await expect(removeStatusFile(dir)).resolves.toBeUndefined()
  })
})
