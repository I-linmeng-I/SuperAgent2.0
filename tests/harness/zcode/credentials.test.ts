/**
 * ZCode 凭证桥与账号 provider 注册参数的单测（不依赖真 ZCode / OS 凭据管理器）。
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createZCodeServerRequestHandler } from '../../../src/harness/zcode/client.js'
import {
  decryptCredentialValue,
  encryptCredentialValue,
} from '../../../src/harness/zcode/credentials.js'
import { buildAccountProviderRegistration } from '../../../src/harness/zcode/options.js'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('enc:v2 凭证加解密', () => {
  const key = randomBytes(32)

  it('加解密可往返，前缀与指纹符合 ZCode 格式', () => {
    const encrypted = encryptCredentialValue('{"accessToken":"abc"}', key)
    const fp = createHash('sha256').update(key).digest('hex').slice(0, 24)
    expect(encrypted.startsWith(`enc:v2:os:${fp}:`)).toBe(true)
    expect(decryptCredentialValue(encrypted, key)).toBe('{"accessToken":"abc"}')
  })

  it('非 enc:v2 值原样返回', () => {
    expect(decryptCredentialValue('plain', key)).toBe('plain')
  })

  it('指纹不匹配 / 结构不对时报错', () => {
    const encrypted = encryptCredentialValue('x', key)
    expect(() => decryptCredentialValue(encrypted, randomBytes(32))).toThrow(/fingerprint/)
    expect(() => decryptCredentialValue('enc:v2:os:only-two-parts', key)).toThrow(/shape/)
    const fp = createHash('sha256').update(key).digest('hex').slice(0, 24)
    expect(() => decryptCredentialValue(`enc:v2:os:${fp}:iv.tag`, key)).toThrow(/body/)
  })
})

describe('interaction/requestCredentialCipher 应答', () => {
  const handler = createZCodeServerRequestHandler(() => undefined)

  it('不支持的 operation 回 ok:false 并回显 requestId', () => {
    const reply = handler('interaction/requestCredentialCipher', {
      requestId: 'req-1',
      operation: 'rot13',
      value: 'abc',
    }) as { requestId: string; result: { ok: boolean } }
    expect(reply.requestId).toBe('req-1')
    expect(reply.result.ok).toBe(false)
  })
})

describe('buildAccountProviderRegistration', () => {
  const BUILTIN = {
    revision: 53,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: 'account:bigmodel-start-plan',
            config: { access: { type: 'zhipu-account' }, builtinModelIds: ['GLM-5.4'] },
          },
          {
            providerId: 'account:bigmodel-individual-coding-plan',
            config: { access: { type: 'zhipu-account' }, builtinModelIds: ['GLM-5.4'] },
          },
        ],
      },
    },
  }

  async function writeFixture(content: unknown): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'zcode-reg-'))
    tempDirs.push(dir)
    const file = join(dir, 'zcode-builtin.json')
    await writeFile(file, JSON.stringify(content), 'utf8')
    return file
  }

  it('有 revision 时产出 basedOn 与单 provider 注册参数', async () => {
    const file = await writeFixture(BUILTIN)
    const params = buildAccountProviderRegistration(file) as {
      basedOnZCodeBuiltinRevision: string
      providers: Record<string, { access: Record<string, unknown> }>
      states: Record<string, Record<string, unknown>>
    }
    expect(params.basedOnZCodeBuiltinRevision).toBe(
      `zcode-builtin:53:${createHash('sha256').update(resolve(file)).digest('hex')}`,
    )
    const ids = Object.keys(params.providers)
    expect(ids.length).toBe(1)
    const id = ids[0]!
    expect(id.endsWith('-start-plan')).toBe(true)
    expect(params.providers[id]!.access).toEqual({ type: 'zhipu-account', entitled: true })
    expect(params.states[id]).toEqual({ availability: 'available', entitled: true, current: true })
  })

  it('缺少 revision 时返回 undefined（不注册，保护 fake 测试与老版本）', async () => {
    const file = await writeFixture({ config: BUILTIN.config })
    expect(buildAccountProviderRegistration(file)).toBeUndefined()
  })
})
