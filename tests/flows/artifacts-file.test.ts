/**
 * `artifacts.json` 的机械校验（产物回传通道）。
 *
 * 核心不变量：工人只**声明**文件，代码机械校验路径 / 存在性 / 大小；
 * 单条不合法只丢那一条，不拒绝整份文件、不打回工人、不影响结单。
 */

import { mkdirSync, mkdtempSync, promises as fs, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { ARTIFACTS_FILE_LIMITS, ARTIFACTS_FILE_NAME } from '../../src/domain/artifacts.js'
import {
  readArtifactsFile,
  removeArtifactsFile,
  writeEmptyArtifactsFile,
} from '../../src/flows/artifacts-file.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-artifacts-'))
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

describe('ART-01 空 / 缺失 / 坏 JSON 一律「无产物」且不抛错', () => {
  it('文件不存在', async () => {
    const root = makeTempRoot()
    await expect(readArtifactsFile(root)).resolves.toEqual({ artifacts: [], problems: [] })
  })

  it('坏 JSON → 一条问题', async () => {
    const root = makeTempRoot()
    await fs.writeFile(join(root, ARTIFACTS_FILE_NAME), '{ not json', 'utf8')
    const result = await readArtifactsFile(root)
    expect(result.artifacts).toEqual([])
    expect(result.problems[0]).toContain('不是合法 JSON')
  })

  it('缺少 artifacts 数组', async () => {
    const root = makeTempRoot()
    await fs.writeFile(join(root, ARTIFACTS_FILE_NAME), '{"other":1}', 'utf8')
    const result = await readArtifactsFile(root)
    expect(result.artifacts).toEqual([])
    expect(result.problems[0]).toContain('缺少 artifacts 数组')
  })

  it('空文件内容 = 显式无产物', async () => {
    const root = makeTempRoot()
    await writeEmptyArtifactsFile(root)
    await expect(readArtifactsFile(root)).resolves.toEqual({ artifacts: [], problems: [] })
  })
})

describe('ART-02 合法条目被解析成绝对路径与类型', () => {
  it('图片按扩展名走 image，文档走 file，label 缺省取文件名', async () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'out'), { recursive: true })
    writeFileSync(join(root, 'out', 'shot.png'), 'png')
    writeFileSync(join(root, 'out', '短讯.docx'), 'doc')
    writeFileSync(
      join(root, ARTIFACTS_FILE_NAME),
      JSON.stringify({
        artifacts: [
          { path: 'out/shot.png' },
          { path: './out/短讯.docx', label: '短讯正文' },
        ],
      }),
      'utf8',
    )

    const result = await readArtifactsFile(root)
    expect(result.problems).toEqual([])
    expect(result.artifacts).toHaveLength(2)

    const [image, doc] = result.artifacts
    expect(image?.kind).toBe('image')
    expect(image?.fileName).toBe('shot.png')
    expect(image?.label).toBe('shot.png')
    expect(image?.relativePath).toBe('out/shot.png')

    expect(doc?.kind).toBe('file')
    expect(doc?.label).toBe('短讯正文')
    expect(doc?.absolutePath.endsWith(join('out', '短讯.docx'))).toBe(true)
  })

  it('裸数组也收；显式 as 覆盖扩展名推断', async () => {
    const root = makeTempRoot()
    writeFileSync(join(root, 'a.png'), 'x')
    await fs.writeFile(
      join(root, ARTIFACTS_FILE_NAME),
      JSON.stringify([{ path: 'a.png', as: 'file' }]),
      'utf8',
    )
    const result = await readArtifactsFile(root)
    expect(result.artifacts).toHaveLength(1)
    expect(result.artifacts[0]?.kind).toBe('file')
  })

  it('反斜杠路径被归一化', async () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'out'), { recursive: true })
    writeFileSync(join(root, 'out', 'x.txt'), 'x')
    await fs.writeFile(
      join(root, ARTIFACTS_FILE_NAME),
      JSON.stringify([{ path: 'out\\x.txt' }]),
      'utf8',
    )
    const result = await readArtifactsFile(root)
    expect(result.artifacts[0]?.relativePath).toBe('out/x.txt')
  })
})

describe('ART-03 越界与无效条目逐条丢弃并记问题', () => {
  it('绝对路径 / `..` 越界 / 不存在 / 目录 全丢', async () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'dir'), { recursive: true })
    await fs.writeFile(
      join(root, ARTIFACTS_FILE_NAME),
      JSON.stringify([
        { path: 'C:/Windows/win.ini' },
        { path: '../outside.txt' },
        { path: 'missing.txt' },
        { path: 'dir' },
        { path: '' },
        'not-an-object',
      ]),
      'utf8',
    )
    const result = await readArtifactsFile(root)
    expect(result.artifacts).toEqual([])
    expect(result.problems.length).toBe(6)
    expect(result.problems.join('\n')).toContain('相对路径')
    expect(result.problems.join('\n')).toContain('不存在')
    expect(result.problems.join('\n')).toContain('不是文件')
  })

  it('超过大小上限被丢弃', async () => {
    const root = makeTempRoot()
    const big = join(root, 'big.bin')
    // 不真写 30MB：用稀疏文件（truncate）把 size 撑到上限之上，读取成本为零
    const handle = await fs.open(big, 'w')
    await handle.truncate(ARTIFACTS_FILE_LIMITS.maxFileBytes + 1)
    await handle.close()
    await fs.writeFile(
      join(root, ARTIFACTS_FILE_NAME),
      JSON.stringify([{ path: 'big.bin' }]),
      'utf8',
    )
    const result = await readArtifactsFile(root)
    expect(result.artifacts).toEqual([])
    expect(result.problems[0]).toContain('MB')
  })

  it('超过条数上限只取前面的并记问题', async () => {
    const root = makeTempRoot()
    const items: Array<{ path: string }> = []
    for (let i = 0; i < ARTIFACTS_FILE_LIMITS.maxItems + 2; i += 1) {
      const name = `f${i}.txt`
      writeFileSync(join(root, name), 'x')
      items.push({ path: name })
    }
    await fs.writeFile(join(root, ARTIFACTS_FILE_NAME), JSON.stringify(items), 'utf8')
    const result = await readArtifactsFile(root)
    expect(result.artifacts).toHaveLength(ARTIFACTS_FILE_LIMITS.maxItems)
    expect(result.problems[0]).toContain('产物超过')
  })
})

describe('ART-04 writeEmptyArtifactsFile / removeArtifactsFile', () => {
  it('写入 {"artifacts": []}，remove 后文件消失', async () => {
    const root = makeTempRoot()
    await writeEmptyArtifactsFile(root)
    const raw = await fs.readFile(join(root, ARTIFACTS_FILE_NAME), 'utf8')
    expect(JSON.parse(raw)).toEqual({ artifacts: [] })
    await removeArtifactsFile(root)
    await expect(fs.stat(join(root, ARTIFACTS_FILE_NAME))).rejects.toThrow()
    // 重复删不抛错（force: true）
    await expect(removeArtifactsFile(root)).resolves.toBeUndefined()
  })
})
