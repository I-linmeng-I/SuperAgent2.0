/**
 * ORC-PFILE-01..06：任务级进度 `progress.json` 的累积、合并与降级。
 *
 * 两个不变量：
 * 1. **累积不丢历史** —— `done` 跨轮追加并按原文精确去重；`todos` 只取本轮快照。
 * 2. **任何一步失败都不阻塞播报** —— 合并请求挂了 / 格式歪了 / 落盘失败，
 *    最差只是「截断保留最近几条」并记一条问题，`recordProgress` 永不抛错。
 *
 * 合并走的是**裸 HTTP 一次补全**（`ChatCompletion`），不是 agent、不是会话、
 * 不注入任何角色提示词 —— 这里用一个假的 `chat` 守住调用次数与重试次数。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import {
  PROGRESS_FILE_NAME,
  PROGRESS_LIMITS,
  emptyProgress,
  type ProgressSnapshot,
} from '../../src/domain/progress.js'
import { STATUS_FILE_LIMITS } from '../../src/domain/status.js'
import {
  accumulateProgress,
  createProgressStore,
  parseMergedDone,
  parseProgressFile,
  readProgressFile,
  recordProgress,
  removeProgressFile,
  writeProgressFile,
} from '../../src/flows/progress-file.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-progress-'))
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

/** 造一份「刚好触发合并」的进度：`mergeTrigger + 1` 条 */
function overLimitProgress(): ProgressSnapshot {
  const count = PROGRESS_LIMITS.mergeTrigger + 1
  return {
    done: Array.from({ length: count }, (_, i) => `第 ${i + 1} 件做完了`),
    todos: ['还有一件没做'],
  }
}

/** 内存 store，供 `recordProgress` 的降级用例使用 */
function memoryStore(initial: ProgressSnapshot = emptyProgress()): {
  store: Parameters<typeof recordProgress>[0]['store']
  current: () => ProgressSnapshot
} {
  let snapshot = initial
  return {
    store: {
      async read() {
        return snapshot
      },
      async write(_projectId, _taskId, next) {
        snapshot = next
      },
      async remove() {
        snapshot = emptyProgress()
      },
    },
    current: () => snapshot,
  }
}

describe('ORC-PFILE-01 accumulateProgress：累积去重，todos 取本轮快照', () => {
  it('本轮 done 追加在既有之后', () => {
    const next = accumulateProgress(
      { done: ['第一件'], todos: ['旧待办'] },
      ['第二件'],
      ['新待办'],
    )
    expect(next.done).toEqual(['第一件', '第二件'])
    expect(next.todos).toEqual(['新待办'])
  })

  it('原文完全相同的条目不重复追加（最近一轮报过的老条目不会翻倍）', () => {
    const next = accumulateProgress({ done: ['第一件'], todos: [] }, ['第一件', '第二件'], [])
    expect(next.done).toEqual(['第一件', '第二件'])
  })

  it('空白 / 非字符串条目被丢弃', () => {
    const next = accumulateProgress(emptyProgress(), ['  ', '真事'], ['   ', '真待办'])
    expect(next.done).toEqual(['真事'])
    expect(next.todos).toEqual(['真待办'])
  })

  it('条目压成单行后才比对去重', () => {
    const next = accumulateProgress({ done: ['第一行 第二行'], todos: [] }, ['第一行\n第二行'], [])
    expect(next.done).toEqual(['第一行 第二行'])
  })

  it('既有 done 一空、本轮也空 → 空进展', () => {
    expect(accumulateProgress(emptyProgress(), [], [])).toEqual({ done: [], todos: [] })
  })
})

describe('ORC-PFILE-02 parseProgressFile：坏文件一律「还没记录」且不抛错', () => {
  it('空字符串 / undefined', () => {
    expect(parseProgressFile('')).toEqual({ done: [], todos: [], problems: [] })
    expect(parseProgressFile(undefined)).toEqual({ done: [], todos: [], problems: [] })
  })

  it('坏 JSON → 空 + 一条问题', () => {
    const result = parseProgressFile('{ nope')
    expect(result.done).toEqual([])
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('不是合法 JSON')
  })

  it('顶层是数组 → 空 + 一条问题', () => {
    const result = parseProgressFile('["a"]')
    expect(result.problems[0]).toContain('不是对象')
  })

  it('正常内容原样读出，非字符串条目被丢弃并点名 done[i]', () => {
    const result = parseProgressFile(JSON.stringify({ done: ['做事', 42], todos: ['待办'] }))
    expect(result.done).toEqual(['做事'])
    expect(result.todos).toEqual(['待办'])
    expect(result.problems[0]).toContain('done[1]')
  })
})

describe('ORC-PFILE-03 parseMergedDone：只收一份合规的短清单', () => {
  it('接受 {"done": [...]}', () => {
    expect(parseMergedDone('{"done":["甲","乙"]}', 5)).toEqual(['甲', '乙'])
  })

  it('接受裸数组', () => {
    expect(parseMergedDone('["甲"]', 5)).toEqual(['甲'])
  })

  it('接受 ```json 围栏', () => {
    expect(parseMergedDone('```json\n{"done":["甲"]}\n```', 5)).toEqual(['甲'])
  })

  it('不是 JSON → undefined', () => {
    expect(parseMergedDone('我觉得合并成了一条', 5)).toBeUndefined()
  })

  it('空数组 → undefined（模型没真的给出压缩结果）', () => {
    expect(parseMergedDone('{"done":[]}', 5)).toBeUndefined()
    expect(parseMergedDone('[]', 5)).toBeUndefined()
  })

  it('条数超过 maxItems → undefined（说明没压缩，重试比截断更保信息）', () => {
    expect(parseMergedDone('{"done":["甲","乙","丙"]}', 2)).toBeUndefined()
  })

  it('条目全是非字符串 → undefined', () => {
    expect(parseMergedDone('{"done":[1,2]}', 5)).toBeUndefined()
  })

  it('条目压单行并截断到上限字数', () => {
    const long = 'x'.repeat(STATUS_FILE_LIMITS.maxTextChars + 30)
    const merged = parseMergedDone(JSON.stringify({ done: [long] }), 5)
    expect(merged).toHaveLength(1)
    expect(merged?.[0]).toHaveLength(STATUS_FILE_LIMITS.maxTextChars)
  })
})

describe('ORC-PFILE-04 recordProgress：正常路径不动用补全通道', () => {
  it('条目未超限时不调用 chat，只累积并落盘', async () => {
    const chat = vi.fn(async () => '{"done":[]}')
    const { store, current } = memoryStore({ done: ['第一件'], todos: [] })

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: ['第二件'],
      roundTodos: ['还差一步'],
      chat,
    })

    expect(chat).not.toHaveBeenCalled()
    expect(result.problems).toEqual([])
    expect(result.snapshot.done).toEqual(['第一件', '第二件'])
    expect(result.snapshot.todos).toEqual(['还差一步'])
    expect(current().done).toEqual(['第一件', '第二件'])
  })

  it('store 读失败 → 按空累积，不抛错', async () => {
    const store = {
      read: async () => {
        throw new Error('读不了')
      },
      write: async () => undefined,
      remove: async () => undefined,
    }

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: ['这一轮做的'],
      roundTodos: [],
    })
    expect(result.snapshot.done).toEqual(['这一轮做的'])
  })

  it('store 写失败 → 只记一条问题，快照照常返回', async () => {
    const store = {
      read: async () => emptyProgress(),
      write: async () => {
        throw new Error('盘满')
      },
      remove: async () => undefined,
    }

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: ['做完了'],
      roundTodos: [],
    })
    expect(result.snapshot.done).toEqual(['做完了'])
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('写 progress.json 失败')
  })
})

describe('ORC-PFILE-05 recordProgress：超限合并的四条降级路径', () => {
  it('没有 chat 通道 → 截断保留最近 mergedMax 条并记问题', async () => {
    const { store } = memoryStore(overLimitProgress())

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: [],
      roundTodos: [],
    })

    expect(result.snapshot.done).toHaveLength(PROGRESS_LIMITS.mergedMax)
    // 保留的是「最近」的几条
    expect(result.snapshot.done.at(-1)).toBe(
      `第 ${PROGRESS_LIMITS.mergeTrigger + 1} 件做完了`,
    )
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('已截断')
  })

  it('chat 抛错 → 同样截断，问题里带上原因', async () => {
    const { store } = memoryStore(overLimitProgress())
    const chat = vi.fn(async () => {
      throw new Error('502')
    })

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: [],
      roundTodos: [],
      chat,
    })

    expect(chat).toHaveBeenCalledTimes(1)
    expect(result.snapshot.done).toHaveLength(PROGRESS_LIMITS.mergedMax)
    expect(result.problems[0]).toContain('合并请求失败')
    expect(result.problems[0]).toContain('502')
  })

  it('第一次格式不对 → 只补一次重试，第二次成功就用合并结果', async () => {
    const { store } = memoryStore(overLimitProgress())
    const chat = vi
      .fn()
      .mockResolvedValueOnce('不是 JSON')
      .mockResolvedValueOnce('{"done":["合并后的一条","合并后的两条"]}')

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: [],
      roundTodos: [],
      chat,
    })

    expect(chat).toHaveBeenCalledTimes(2)
    expect(result.snapshot.done).toEqual(['合并后的一条', '合并后的两条'])
    expect(result.problems).toEqual([])

    // 重试请求带上了上一轮的原文与一句纠正说明
    const secondMessages = chat.mock.calls[1]?.[0]?.messages ?? []
    expect(secondMessages.some((m) => m.role === 'assistant')).toBe(true)
    expect(secondMessages.at(-1)?.content).toContain('JSON')
  })

  it('两次都格式不对 → 截断，且 chat 只被调两次', async () => {
    const { store } = memoryStore(overLimitProgress())
    const chat = vi.fn(async () => '还是不是 JSON')

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: [],
      roundTodos: [],
      chat,
    })

    expect(chat).toHaveBeenCalledTimes(2)
    expect(result.snapshot.done).toHaveLength(PROGRESS_LIMITS.mergedMax)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('合并两次')
  })

  it('合并后 todos 仍是本轮快照', async () => {
    const { store } = memoryStore(overLimitProgress())

    const result = await recordProgress({
      store,
      projectId: 'p',
      taskId: 't',
      roundDone: [],
      roundTodos: ['这一轮剩下的'],
      chat: vi.fn(async () => '{"done":["压完"]}'),
    })

    expect(result.snapshot.todos).toEqual(['这一轮剩下的'])
  })
})

describe('ORC-PFILE-06 磁盘往返：写 / 读 / 删', () => {
  it('文件不存在 → 空进展，不记问题', async () => {
    const dir = makeTempRoot()
    await expect(readProgressFile(dir)).resolves.toEqual({ done: [], todos: [], problems: [] })
  })

  it('写入后读回一致', async () => {
    const dir = makeTempRoot()
    await writeProgressFile(dir, { done: ['做完一件'], todos: ['还差一件'] })
    const result = await readProgressFile(dir)
    expect(result.done).toEqual(['做完一件'])
    expect(result.todos).toEqual(['还差一件'])
    expect(result.problems).toEqual([])
  })

  it('store 的 read / write / remove 走同一目录，remove 之后回到空', async () => {
    const root = makeTempRoot()
    const store = createProgressStore((projectId, taskId) => join(root, projectId, taskId))

    await store.write('p1', 't1', { done: ['做完一件'], todos: [] })
    await expect(store.read('p1', 't1')).resolves.toEqual({ done: ['做完一件'], todos: [] })

    await store.remove('p1', 't1')
    await expect(store.read('p1', 't1')).resolves.toEqual({ done: [], todos: [] })
    // 重复删除不抛错
    await expect(store.remove('p1', 't1')).resolves.toBeUndefined()
  })

  it('removeProgressFile 之后文件消失', async () => {
    const dir = makeTempRoot()
    await writeProgressFile(dir, { done: ['做完一件'], todos: [] })
    await removeProgressFile(dir)
    await expect(readProgressFile(dir)).resolves.toEqual({ done: [], todos: [], problems: [] })
  })

  it('文件名是 progress.json', () => {
    expect(PROGRESS_FILE_NAME).toBe('progress.json')
  })
})
