/**
 * 执行层测试共用夹具。
 *
 * 只放纯函数与常量，不放 mock 联网结果 —— 见 /memories/repo/testing.md。
 */

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

import { expect } from 'vitest'

import type { InferenceSpec } from '../../src/harness/types.js'
import { HarnessError } from '../../src/harness/types.js'

/** 单 provider 单模型的 BYOK 推理配置（占位凭证，离线用例只校验选项形状）。 */
export const inference: InferenceSpec = {
  providers: [
    {
      name: 'deepseek',
      type: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
    },
  ],
  models: [{ id: 'deepseek-flash', provider: 'deepseek' }],
  defaultProvider: 'deepseek',
}

interface RawProvider {
  baseUrl?: string
  type?: string
  apiKey?: string
  models?: string[]
}

/**
 * 从 `data/config.json` 读真实 BYOK 凭证，供联网用例使用。
 *
 * 不伪造任何结果：配置缺失就抛错，让联网用例失败而不是假装通过。
 */
export function liveInference(): InferenceSpec {
  const file = fileURLToPath(new URL('../../data/config.json', import.meta.url))
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    providers?: Record<string, RawProvider>
  }
  const providers = raw.providers ?? {}
  const name = Object.keys(providers)[0]
  if (name === undefined) {
    throw new Error('data/config.json 里没有 providers，无法跑联网用例')
  }
  const provider = providers[name]
  if (provider === undefined) {
    throw new Error(`data/config.json 里的 provider ${name} 读不到`)
  }
  if (typeof provider.baseUrl !== 'string' || typeof provider.apiKey !== 'string') {
    throw new Error(`provider ${name} 缺 baseUrl 或 apiKey`)
  }
  const models = provider.models ?? []
  const id = models.includes('deepseek-flash') ? 'deepseek-flash' : models[0]
  if (id === undefined) {
    throw new Error(`provider ${name} 没有 models`)
  }
  return {
    providers: [{ name, type: 'openai', baseUrl: provider.baseUrl, apiKey: provider.apiKey }],
    models: [{ id, provider: name }],
    defaultProvider: name,
  }
}

/** 断言同步函数抛出 `HarnessError` 且 `code` 匹配。 */
export function expectHarnessError(fn: () => unknown, code: string): HarnessError {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(HarnessError)
  const harnessError = caught as HarnessError
  expect(harnessError.code).toBe(code)
  return harnessError
}

/** 断言异步函数抛出 `HarnessError` 且 `code` 匹配。 */
export async function expectHarnessErrorAsync(
  fn: () => Promise<unknown>,
  code: string,
): Promise<HarnessError> {
  let caught: unknown
  try {
    await fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(HarnessError)
  const harnessError = caught as HarnessError
  expect(harnessError.code).toBe(code)
  return harnessError
}
