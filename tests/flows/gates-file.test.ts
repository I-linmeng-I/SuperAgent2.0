/**
 * ORC-GFILE-01..09：`gates.json` 的机械校验与同步（docs/orchestration.md §8.0）。
 *
 * 核心不变量：门禁由**工人**提出、由**代码**机械校验；单条不合法只丢那一条，
 * 不拒绝整份文件、不打回工人、不重开任务。
 */

import { promises as fs } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { GATES_FILE_LIMITS } from '../../src/domain/gates.js'
import { runGates } from '../../src/flows/gate.js'
import { computeLockedHash, parseChecklist } from '../../src/flows/gate.js'
import {
  GATES_FILE_NAME,
  gateTypesOf,
  parseGatesFile,
  readGatesFile,
  removeGatesFile,
  syncGatesFromWorktree,
  writeEmptyGatesFile,
} from '../../src/flows/gates-file.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-gates-'))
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

describe('ORC-GFILE-01 空 / 缺失 / 坏 JSON 一律「无门禁」且不抛错', () => {
  it('空字符串', () => {
    expect(parseGatesFile('')).toEqual({ gates: [], problems: [] })
    expect(parseGatesFile(undefined)).toEqual({ gates: [], problems: [] })
  })

  it('坏 JSON → 无门禁 + 一条问题', () => {
    const result = parseGatesFile('{ not json')
    expect(result.gates).toEqual([])
    expect(result.problems[0]).toContain('不是合法 JSON')
  })

  it('缺 gates 数组', () => {
    const result = parseGatesFile('{"other": 1}')
    expect(result.gates).toEqual([])
    expect(result.problems[0]).toContain('缺少 gates 数组')
  })

  it('裸数组也收（少一种格式错误就少一次返工）', () => {
    const result = parseGatesFile('[{"type":"file_exists","path":"a.txt"}]')
    expect(result.gates).toEqual([{ id: 'C1', type: 'file_exists', path: 'a.txt' }])
  })

  it('文件不存在 → 无门禁无问题（工人不写是合法状态）', async () => {
    const root = makeTempRoot()
    expect(await readGatesFile(root)).toEqual({ gates: [], problems: [] })
  })
})

describe('ORC-GFILE-02 合法条目', () => {
  it('file_exists', () => {
    expect(parseGatesFile('{"gates":[{"type":"file_exists","path":"hello.txt"}]}').gates).toEqual([
      { id: 'C1', type: 'file_exists', path: 'hello.txt' },
    ])
  })

  it('command_pass 的 cmd 与 args 分离、cwd 固定 worktree', () => {
    const result = parseGatesFile(
      '{"gates":[{"id":"T1","type":"command_pass","cmd":"npx","args":["vitest","run"]}]}',
    )
    expect(result.gates).toEqual([
      { id: 'T1', type: 'command_pass', cmd: 'npx', args: ['vitest', 'run'], cwd: 'worktree' },
    ])
  })

  it('git_diff', () => {
    expect(
      parseGatesFile('{"gates":[{"type":"git_diff","allow":["src/**"],"deny":["docs/**"]}]}').gates,
    ).toEqual([{ id: 'C1', type: 'git_diff', allow: ['src/**'], deny: ['docs/**'] }])
  })

  it('timeoutMs 被夹到 [1s, 10min]', () => {
    expect(
      parseGatesFile('{"gates":[{"type":"command_pass","cmd":"node","timeoutMs":10}]}').gates[0],
    ).toMatchObject({ timeoutMs: GATES_FILE_LIMITS.minTimeoutMs })
    expect(
      parseGatesFile('{"gates":[{"type":"command_pass","cmd":"node","timeoutMs":99999999}]}')
        .gates[0],
    ).toMatchObject({ timeoutMs: GATES_FILE_LIMITS.maxTimeoutMs })
  })
})

describe('ORC-GFILE-03 单条不合法只丢那一条', () => {
  it('cmd 含空格 / shell 元字符被丢（它被当成 shell 片段了）', () => {
    const result = parseGatesFile(
      '{"gates":[{"type":"command_pass","cmd":"npm test"},{"type":"file_exists","path":"a.txt"}]}',
    )
    expect(result.gates.map((g) => g.type)).toEqual(['file_exists'])
    expect(result.problems[0]).toContain('cmd 含空格')
  })

  it('file_exists 的 path 不许 .. 与绝对路径', () => {
    const result = parseGatesFile(
      JSON.stringify({
        gates: [
          { type: 'file_exists', path: '../outside.txt' },
          { type: 'file_exists', path: 'C:/Windows/x.txt' },
          { type: 'file_exists', path: 'ok.txt' },
        ],
      }),
    )
    expect(result.gates.map((g) => g.path)).toEqual(['ok.txt'])
    expect(result.problems).toHaveLength(2)
  })

  it('type: none 静默跳过（它是「有意为空」）；未知 type 记问题', () => {
    const result = parseGatesFile(
      JSON.stringify({ gates: [{ type: 'none' }, { type: 'magic' }] }),
    )
    expect(result.gates).toEqual([])
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('type 非法')
  })

  it('git_diff 全空（既不 allow 也不 deny）等于不检查 → 丢', () => {
    const result = parseGatesFile('{"gates":[{"type":"git_diff"}]}')
    expect(result.gates).toEqual([])
    expect(result.problems[0]).toContain('等于不检查')
  })

  it('缺 cmd 的 command_pass 被丢', () => {
    const result = parseGatesFile('{"gates":[{"type":"command_pass"}]}')
    expect(result.gates).toEqual([])
    expect(result.problems[0]).toContain('缺 cmd')
  })
})

describe('ORC-GFILE-04 上限与 id 去重', () => {
  it(`最多 ${GATES_FILE_LIMITS.maxGates} 条`, () => {
    const gates = Array.from({ length: 12 }, (_, i) => ({
      type: 'file_exists',
      path: `f${i}.txt`,
    }))
    const result = parseGatesFile(JSON.stringify({ gates }))
    expect(result.gates).toHaveLength(GATES_FILE_LIMITS.maxGates)
    expect(result.problems.join()).toContain('条数超过')
  })

  it('同 id 撞车自动加后缀（不让失败归因串味）', () => {
    const result = parseGatesFile(
      JSON.stringify({
        gates: [
          { id: 'C1', type: 'file_exists', path: 'a.txt' },
          { id: 'C1', type: 'file_exists', path: 'b.txt' },
        ],
      }),
    )
    expect(result.gates.map((g) => g.id)).toEqual(['C1', 'C1-2'])
  })

  it('非法 id 自动改成 C<n>', () => {
    const result = parseGatesFile(
      JSON.stringify({ gates: [{ id: 'a b c', type: 'file_exists', path: 'x.txt' }] }),
    )
    expect(result.gates[0]?.id).toBe('C1')
  })

  it('gateTypesOf 去重', () => {
    const result = parseGatesFile(
      JSON.stringify({
        gates: [
          { type: 'file_exists', path: 'a.txt' },
          { type: 'file_exists', path: 'b.txt' },
          { type: 'git_diff', deny: ['docs/**'] },
        ],
      }),
    )
    expect(gateTypesOf(result.gates).sort()).toEqual(['file_exists', 'git_diff'])
  })
})

describe('ORC-GFILE-05 建任务写空文件 / 合并前删除', () => {
  it('writeEmptyGatesFile 写入 {"gates": []}，removeGatesFile 删掉', async () => {
    const root = makeTempRoot()
    await writeEmptyGatesFile(root)
    const raw = await fs.readFile(join(root, GATES_FILE_NAME), 'utf8')
    expect(JSON.parse(raw)).toEqual({ gates: [] })

    await removeGatesFile(root)
    expect(await readGatesFile(root)).toEqual({ gates: [], problems: [] })
  })
})

describe('ORC-GFILE-06 syncGatesFromWorktree 落清单并锁哈希', () => {
  it('有门禁 → 写 checklist.md，能读回且哈希自洽', async () => {
    const root = makeTempRoot()
    await fs.writeFile(
      join(root, GATES_FILE_NAME),
      JSON.stringify({ gates: [{ type: 'file_exists', path: 'hello.txt' }] }),
      'utf8',
    )
    const written: string[] = []

    const result = await syncGatesFromWorktree(
      {
        writeChecklist: async (_p, _t, content) => {
          written.push(content)
        },
        removeChecklist: async () => {
          throw new Error('不该被调用')
        },
      },
      { projectId: 'p1', taskId: 't-1', worktreePath: root },
    )

    expect(result.gateTypes).toEqual(['file_exists'])
    expect(written).toHaveLength(1)
    const parsed = parseChecklist(written[0]!)
    expect(parsed.taskId).toBe('t-1')
    expect(parsed.gates).toEqual([{ id: 'C1', type: 'file_exists', path: 'hello.txt' }])
    expect(computeLockedHash(parsed.raw)).toBe(parsed.lockedHash)
  })

  it('门禁被清空 → 删掉旧清单（否则会一直跑上一轮的命令）', async () => {
    const root = makeTempRoot()
    await writeEmptyGatesFile(root)
    const removeChecklist = vi.fn(async () => undefined)

    const result = await syncGatesFromWorktree(
      { writeChecklist: vi.fn(async () => undefined), removeChecklist },
      { projectId: 'p1', taskId: 't-1', worktreePath: root },
    )

    expect(result.gates).toEqual([])
    expect(result.gateTypes).toEqual([])
    expect(removeChecklist).toHaveBeenCalledWith('p1', 't-1')
  })
})

describe('ORC-GFILE-07 gates.json 不参与 git_diff 判定', () => {
  it('改动清单里有 gates.json 时只按其余文件判', async () => {
    const root = makeTempRoot()
    const raw = `---\ntaskId: t-1\nlockedHash:\ngates:\n  - id: D1\n    type: git_diff\n    allow: ["src/**"]\n---\n\nbody\n`
    const hash = computeLockedHash(raw)
    const checklist = parseChecklist(raw.replace('lockedHash:', `lockedHash: ${hash}`))

    const result = await runGates(
      {
        command: { run: vi.fn() as never },
        listChangedFiles: async () => ['gates.json', 'src/a.ts'],
      },
      { checklist, worktreePath: root },
    )

    expect(result.summary.status).toBe('pass')
    expect(result.summary.passedKinds).toContain('git_diff')
  })

  it('真实越界改动仍然挡住', async () => {
    const root = makeTempRoot()
    const raw = `---\ntaskId: t-1\nlockedHash:\ngates:\n  - id: D1\n    type: git_diff\n    allow: ["src/**"]\n---\n\nbody\n`
    const hash = computeLockedHash(raw)
    const checklist = parseChecklist(raw.replace('lockedHash:', `lockedHash: ${hash}`))

    const result = await runGates(
      {
        command: { run: vi.fn() as never },
        listChangedFiles: async () => ['gates.json', 'docs/x.md'],
      },
      { checklist, worktreePath: root },
    )

    expect(result.summary.status).toBe('fail')
    expect(result.summary.violations).toEqual(['docs/x.md'])
  })
})
