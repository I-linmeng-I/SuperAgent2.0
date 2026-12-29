import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  buildCodexConfigToml,
  buildCodexEnv,
  buildCodexSessionConfig,
  CODEX_BYOK_PROVIDER_ID,
  isProviderSupportedByCodex,
  mapCodexReasoningEffort,
  prepareCodexHome,
} from '../../../src/harness/codex/options.js'
import type { InferenceSpec } from '../../../src/harness/types.js'
import { expectHarnessError } from '../helpers.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const openaiInference: InferenceSpec = {
  defaultProvider: 'oa',
  providers: [{ name: 'oa', type: 'openai', baseUrl: 'https://oa.test/v1', apiKey: 'sk-test' }],
  models: [
    {
      id: 'gpt-6-luna',
      provider: 'oa',
      contextLength: 128_000,
      reasoningEffort: 'medium',
    },
  ],
}

describe('codex 选项翻译与隔离 home', () => {
  it('协议过滤：仅支持 openai 与缺省类型', () => {
    expect(isProviderSupportedByCodex(undefined)).toBe(true)
    expect(isProviderSupportedByCodex('openai')).toBe(true)
    expect(isProviderSupportedByCodex('anthropic')).toBe(false)
    expect(isProviderSupportedByCodex('azure')).toBe(false)
    expect(isProviderSupportedByCodex('google')).toBe(false)
  })

  it('思考强度映射：none 省略，统一上调一档，max 封顶', () => {
    expect(mapCodexReasoningEffort(undefined)).toBeUndefined()
    expect(mapCodexReasoningEffort('none')).toBeUndefined()
    expect(mapCodexReasoningEffort('minimal')).toBe('low')
    expect(mapCodexReasoningEffort('minimum')).toBe('low')
    expect(mapCodexReasoningEffort('low')).toBe('medium')
    expect(mapCodexReasoningEffort('medium')).toBe('high')
    expect(mapCodexReasoningEffort('mid')).toBe('high')
    expect(mapCodexReasoningEffort('high')).toBe('xhigh')
    expect(mapCodexReasoningEffort('xhigh')).toBe('max')
    expect(mapCodexReasoningEffort('max')).toBe('max')
  })

  it('Manager(empty) 强制 read-only + never 审批 + 禁网；Worker(coding-agent) 按 allow-all 开 workspace-write', () => {
    const mgr = buildCodexSessionConfig(
      { workingDirectory: process.cwd(), permissionMode: 'allow-all' },
      openaiInference,
      'empty',
    )
    expect(mgr.threadOptions.sandboxMode).toBe('read-only')
    expect(mgr.threadOptions.approvalPolicy).toBe('never')
    expect(mgr.threadOptions.networkAccessEnabled).toBe(false)
    expect(mgr.threadOptions.webSearchMode).toBe('disabled')
    expect(mgr.threadOptions.model).toBe('gpt-6-luna')
    expect(mgr.threadOptions.modelReasoningEffort).toBe('high')
    expect(mgr.baseUrl).toBe('https://oa.test/v1')
    expect(mgr.apiKey).toBe('sk-test')
    expect(mgr.contextLength).toBe(128_000)

    const workerWrite = buildCodexSessionConfig(
      { workingDirectory: process.cwd(), permissionMode: 'allow-all' },
      openaiInference,
      'coding-agent',
    )
    expect(workerWrite.threadOptions.sandboxMode).toBe('workspace-write')
    expect(workerWrite.threadOptions.networkAccessEnabled).toBe(true)
    expect(workerWrite.threadOptions.webSearchMode).toBe('live')

    const workerReadonly = buildCodexSessionConfig(
      { workingDirectory: process.cwd(), permissionMode: 'manual' },
      openaiInference,
      'coding-agent',
    )
    expect(workerReadonly.threadOptions.sandboxMode).toBe('read-only')
    expect(workerReadonly.threadOptions.networkAccessEnabled).toBe(false)
  })

  it('BYOK 下注册自定义 provider 并关闭远程压缩；无 apiKey（ChatGPT 账号态）不注入 config', () => {
    const byok = buildCodexSessionConfig({}, openaiInference, 'empty')
    expect(byok.sdkConfig).toEqual({
      model_provider: CODEX_BYOK_PROVIDER_ID,
      model_providers: {
        [CODEX_BYOK_PROVIDER_ID]: {
          name: 'superagent-byok',
          base_url: 'https://oa.test/v1',
          wire_api: 'responses',
          env_key: 'CODEX_API_KEY',
          capabilities: { remote_compaction: 'unsupported' },
        },
      },
    })

    const accountInference: InferenceSpec = {
      defaultProvider: 'oa',
      providers: [{ name: 'oa', type: 'openai', baseUrl: 'https://oa.test/v1' }],
      models: [{ id: 'gpt-6-luna', provider: 'oa' }],
    }
    const account = buildCodexSessionConfig({}, accountInference, 'empty')
    expect(account.baseUrl).toBeUndefined()
    expect(account.sdkConfig).toBeUndefined()
    for (const inference of [openaiInference, accountInference]) {
      const manager = buildCodexSessionConfig({ availableTools: [] }, inference, 'empty')
      expect(manager.sdkConfig).toMatchObject({
        project_doc_max_bytes: 0,
        features: { shell_tool: false, unified_exec: false, multi_agent: false, goals: false, apps: false, plugins: false },
      })
      const worker = buildCodexSessionConfig({}, inference, 'coding-agent')
      expect(worker.sdkConfig?.features).toBeUndefined()
    }
  })

  it('不支持的 provider 协议立即报 invalid-options', () => {
    const anthropicInference: InferenceSpec = {
      defaultProvider: 'an',
      providers: [{ name: 'an', type: 'anthropic', baseUrl: 'https://an.test', apiKey: 'k' }],
      models: [{ id: 'claude', provider: 'an' }],
    }
    expectHarnessError(
      () => buildCodexSessionConfig({}, anthropicInference, 'empty'),
      'invalid-options',
    )
  })

  it('软件订阅：模型取订阅声明、不注入 BYOK、reasoning 跟着订阅走、窗口留给自动检测', () => {
    const subscriptionInference: InferenceSpec = {
      providers: [],
      models: [],
      defaultProvider: '',
      subscription: { model: 'gpt-6-luna', reasoningEffort: 'high' },
    }
    const compiled = buildCodexSessionConfig(
      { workingDirectory: process.cwd(), permissionMode: 'allow-all' },
      subscriptionInference,
      'coding-agent',
    )
    expect(compiled.threadOptions.model).toBe('gpt-6-luna')
    expect(compiled.threadOptions.modelReasoningEffort).toBe('xhigh')
    expect(compiled.threadOptions.sandboxMode).toBe('workspace-write')
    expect(compiled.baseUrl).toBeUndefined()
    expect(compiled.apiKey).toBeUndefined()
    expect(compiled.contextLength).toBeUndefined()
  })

  it('软件订阅：spec.model 覆盖订阅声明里的模型', () => {
    const subscriptionInference: InferenceSpec = {
      providers: [],
      models: [],
      defaultProvider: '',
      subscription: { model: 'auto' },
    }
    const compiled = buildCodexSessionConfig(
      { model: 'gpt-5.6-luna' },
      subscriptionInference,
      'empty',
    )
    expect(compiled.threadOptions.model).toBe('gpt-5.6-luna')
  })

  it('buildCodexEnv 完整保留基底环境变量、覆写 CODEX_HOME 且补齐 NO_PROXY 本地回环', () => {
    const env = buildCodexEnv('/stable/codex-home', {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:10808',
      NO_PROXY: 'internal.local',
    })
    expect(env.PATH).toBe('/usr/bin')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:10808')
    expect(env.CODEX_HOME).toContain('codex-home')
    expect(env.NO_PROXY).toContain('internal.local')
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('localhost')
    expect(env.NO_PROXY).toContain('::1')
    expect(env.no_proxy).toBe(env.NO_PROXY)
  })

  it('prepareCodexHome 写入 Windows elevated config.toml 并幂等复制 auth.json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-opt-test-'))
    tempDirs.push(root)
    const srcAuth = join(root, 'source-auth.json')
    await writeFile(srcAuth, '{"token":"demo"}', 'utf8')

    const homeDir = join(root, 'codex-home')
    await prepareCodexHome(homeDir, { platform: 'win32', sourceAuthPath: srcAuth })

    const toml = await readFile(join(homeDir, 'config.toml'), 'utf8')
    expect(toml).toBe(buildCodexConfigToml('win32'))
    expect(toml).toContain('[windows]')
    expect(toml).toContain('sandbox = "elevated"')

    const copiedAuth = await readFile(join(homeDir, 'auth.json'), 'utf8')
    expect(copiedAuth).toBe('{"token":"demo"}')
  })
})
