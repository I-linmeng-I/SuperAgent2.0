import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  collectManagedFiles,
  planRemovals,
  readReleaseManifest,
  serializeManifest,
} from '../../src/update/release-manifest.js'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
}

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sa-manifest-'))
  roots.push(root)
  return root
}

const sha = (content: string) => createHash('sha256').update(content).digest('hex')

describe('update/release manifest', () => {
  it('collects managed files only, skipping private docs and data', async () => {
    const root = await makeRoot()
    await write(path.join(root, 'src', 'a.ts'), 'aaa')
    await write(path.join(root, 'docs', 'private', 'notes.md'), 'secret')
    await write(path.join(root, 'data', 'config.json'), '{}')
    await write(path.join(root, 'package.json'), '{"name":"x"}')
    await write(path.join(root, 'update-manifest.json'), '{"files":{}}')

    const files = await collectManagedFiles(root)
    expect(files['src/a.ts']).toBe(sha('aaa'))
    expect(files['package.json']).toBe(sha('{"name":"x"}'))
    expect(files['docs/private/notes.md']).toBeUndefined()
    expect(files['data/config.json']).toBeUndefined()
    expect(files['update-manifest.json']).toBeUndefined()
  })

  it('serializes sorted paths with a trailing newline', () => {
    const text = serializeManifest({ 'src/b.ts': 'b', 'src/a.ts': 'a' })
    expect(text).toBe(
      `${JSON.stringify({ files: { 'src/a.ts': 'a', 'src/b.ts': 'b' } }, null, 2)}\n`,
    )
  })

  it('returns undefined for a missing or broken manifest file', async () => {
    const root = await makeRoot()
    expect(await readReleaseManifest(path.join(root, 'nope.json'))).toBeUndefined()
    await write(path.join(root, 'bad.json'), '{oops')
    expect(await readReleaseManifest(path.join(root, 'bad.json'))).toBeUndefined()
    await write(path.join(root, 'wrong.json'), '{"files":[]}')
    expect(await readReleaseManifest(path.join(root, 'wrong.json'))).toBeUndefined()
  })

  it('plans removal only for untouched managed files missing from the new manifest', async () => {
    const root = await makeRoot()
    const installDir = path.join(root, 'install')
    const stagedDir = path.join(root, 'staged')
    await write(path.join(installDir, 'src', 'old.ts'), 'old')
    await write(path.join(installDir, 'src', 'edited.ts'), 'changed by user')
    await write(path.join(installDir, 'src', 'keep.ts'), 'keep')

    const previous = {
      files: {
        'src/old.ts': sha('old'),
        'src/edited.ts': sha('original'),
        'src/keep.ts': sha('keep'),
        '../escape.txt': sha('x'),
        'data/user.json': sha('y'),
      },
    }
    const next = { files: { 'src/keep.ts': sha('keep') } }

    const removed = await planRemovals({ installDir, stagedDir, previous, next })
    expect(removed).toEqual(['src/old.ts'])
  })

  it('deletes nothing without both manifests (conservative)', async () => {
    const root = await makeRoot()
    const installDir = path.join(root, 'install')
    const stagedDir = path.join(root, 'staged')
    const previous = { files: { 'src/old.ts': sha('old') } }
    const next = { files: {} }
    expect(await planRemovals({ installDir, stagedDir, previous })).toEqual([])
    expect(await planRemovals({ installDir, stagedDir, next })).toEqual([])
    expect(await planRemovals({ installDir, stagedDir })).toEqual([])
  })
})
