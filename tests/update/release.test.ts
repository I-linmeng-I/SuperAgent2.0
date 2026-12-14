import { describe, expect, it } from 'vitest'

import {
  assertHttpUrl,
  normalizeTag,
  parseGiteeRelease,
  parseGithubRelease,
  pickGiteeArchive,
} from '../../src/update/index.js'
import { isUpdatablePath } from '../../src/update/paths.js'
import {
  giteeArchiveUrl,
  giteeLatestReleaseApiUrl,
  githubArchiveUrl,
  githubLatestReleaseApiUrl,
} from '../../src/update/source.js'

const SOURCE = {
  github: { owner: 'I-linmeng-I', repo: 'SuperAgent2.0' },
  gitee: { owner: 'I-linmeng-I', repo: 'SuperAgent2.0' },
}

describe('update/tag', () => {
  it('normalizes the leading v only (no three-part comparison)', () => {
    expect(normalizeTag('v0.13.0')).toBe('0.13.0')
    expect(normalizeTag('V0.13.0')).toBe('0.13.0')
    expect(normalizeTag(' 0.13  ')).toBe('0.13')
    expect(normalizeTag('0.13.0')).toBe(normalizeTag('v0.13.0'))
    expect(normalizeTag('0.13.0')).not.toBe(normalizeTag('v0.13.0-beta'))
  })
})

describe('update/github release', () => {
  const release = {
    tag_name: 'v0.13.0',
    prerelease: false,
    body: '这版修了什么',
    zipball_url: 'https://api.github.com/repos/o/r/zipball/v0.13.0',
    assets: [],
  }

  it('reads tag / body / zipball', () => {
    const parsed = parseGithubRelease(release)
    expect(parsed.tag).toBe('v0.13.0')
    expect(parsed.version).toBe('0.13.0')
    expect(parsed.notes).toBe('这版修了什么')
    expect(parsed.zipUrl).toBe('https://api.github.com/repos/o/r/zipball/v0.13.0')
    expect(parsed.prerelease).toBe(false)
  })

  it('keeps prerelease and rejects a payload without tag_name', () => {
    expect(parseGithubRelease({ ...release, prerelease: true }).prerelease).toBe(true)
    expect(() => parseGithubRelease({ zipball_url: 'x' })).toThrow(/tag_name/)
    expect(() => parseGithubRelease(null)).toThrow(/JSON/)
  })
})

describe('update/gitee release', () => {
  const release = {
    tag_name: 'v0.13.0',
    prerelease: false,
    body: '同步的更新说明',
    assets: [
      {
        name: 'v0.13.0.tar.gz',
        browser_download_url: 'https://gitee.com/o/r/archive/refs/tags/v0.13.0.tar.gz',
      },
      {
        name: 'v0.13.0.zip',
        browser_download_url: 'https://gitee.com/o/r/archive/refs/tags/v0.13.0.zip',
      },
    ],
  }

  it('reads tag / body and picks the source archive zip', () => {
    const parsed = parseGiteeRelease(release)
    expect(parsed.version).toBe('0.13.0')
    expect(parsed.notes).toBe('同步的更新说明')
    expect(parsed.zipUrl).toBe('https://gitee.com/o/r/archive/refs/tags/v0.13.0.zip')
  })

  it('ignores uploaded binaries when looking for the source archive', () => {
    expect(
      pickGiteeArchive([
        { name: 'server.zip', url: 'https://gitee.com/o/r/releases/download/v1/server.zip' },
      ]),
    ).toBeUndefined()
  })

  it('rejects a payload without tag_name', () => {
    expect(() => parseGiteeRelease({ assets: [] })).toThrow(/tag_name/)
  })
})

describe('update/source urls', () => {
  it('builds both providers and both archive urls from code', () => {
    expect(githubLatestReleaseApiUrl(SOURCE)).toBe(
      'https://api.github.com/repos/I-linmeng-I/SuperAgent2.0/releases/latest',
    )
    expect(giteeLatestReleaseApiUrl(SOURCE)).toBe(
      'https://gitee.com/api/v5/repos/I-linmeng-I/SuperAgent2.0/releases/latest',
    )
    expect(giteeArchiveUrl('v0.13.0', SOURCE)).toBe(
      'https://gitee.com/I-linmeng-I/SuperAgent2.0/archive/refs/tags/v0.13.0.zip',
    )
    expect(githubArchiveUrl('v0.13.0', SOURCE)).toBe(
      'https://github.com/I-linmeng-I/SuperAgent2.0/archive/refs/tags/v0.13.0.zip',
    )
  })

  it('only accepts http(s) download urls', () => {
    expect(assertHttpUrl('https://gitee.com/x.zip')).toBe('https://gitee.com/x.zip')
    expect(() => assertHttpUrl('file:///etc/passwd')).toThrow(/http/)
    expect(() => assertHttpUrl('not a url')).toThrow(/不合法/)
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
