import { describe, expect, it } from 'vitest'

import {
  compareVersions,
  parseManifest,
  resolvePackageUrl,
} from '../../src/update/index.js'
import { isUpdatablePath } from '../../src/update/paths.js'

describe('update/versions', () => {
  it('compares three-part versions', () => {
    expect(compareVersions('0.13.0', '0.12.13')).toBe(1)
    expect(compareVersions('0.12.13', '0.13.0')).toBe(-1)
    expect(compareVersions('v1.0.0', '1.0')).toBe(0)
    expect(compareVersions('0.2', '0.10')).toBe(-1)
  })

  it('treats unparsable versions as "not newer"', () => {
    expect(compareVersions('latest', '0.12.13')).toBe(0)
    expect(compareVersions('', '0.12.13')).toBe(0)
  })
})

describe('update/manifest', () => {
  const valid = {
    version: '0.13.0',
    notes: '修了什么',
    package: {
      url: 'superagent-0.13.0.zip',
      sha256: 'a'.repeat(64),
      size: 1024,
    },
  }

  it('parses a valid manifest', () => {
    expect(parseManifest(valid)).toEqual({
      version: '0.13.0',
      notes: '修了什么',
      package: { url: 'superagent-0.13.0.zip', sha256: 'a'.repeat(64), size: 1024 },
    })
  })

  it('rejects a manifest without sha256', () => {
    expect(() => parseManifest({ ...valid, package: { url: 'x.zip' } })).toThrow(/sha256/)
  })

  it('rejects a manifest without version or url', () => {
    expect(() => parseManifest({ package: valid.package })).toThrow(/version/)
    expect(() =>
      parseManifest({ version: '1.0.0', package: { sha256: 'b'.repeat(64) } }),
    ).toThrow(/package.url/)
  })

  it('resolves relative package urls against the manifest url', () => {
    expect(
      resolvePackageUrl('superagent-0.13.0.zip', 'https://dl.example.com/superagent/latest.json'),
    ).toBe('https://dl.example.com/superagent/superagent-0.13.0.zip')
    expect(() => resolvePackageUrl('file:///etc/passwd', 'https://x/latest.json')).toThrow(/http/)
  })
})

describe('update/managed paths', () => {
  it('only accepts program files', () => {
    expect(isUpdatablePath('src/index.ts')).toBe(true)
    expect(isUpdatablePath('package.json')).toBe(true)
    expect(isUpdatablePath('data/config.json')).toBe(false)
    expect(isUpdatablePath('node_modules/x/index.js')).toBe(false)
    expect(isUpdatablePath('.git/config')).toBe(false)
    expect(isUpdatablePath('../escape.ts')).toBe(false)
    expect(isUpdatablePath('docs/private/notes.md')).toBe(false)
    expect(isUpdatablePath('/abs/path.ts')).toBe(false)
  })
})
