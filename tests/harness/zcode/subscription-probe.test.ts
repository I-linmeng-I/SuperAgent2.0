/**
 * ZCode 订阅模型探测测试（fake app-server，不起真 ZCode）。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createZCodeClient } from '../../../src/harness/zcode/client.js'
import {
  rememberProbedSubscriptionProviders,
  resolveSubscriptionProviderId,
} from '../../../src/harness/zcode/options.js'

const tempDirs: string[] = []

afterEach(async () => {
  rememberProbedSubscriptionProviders([])
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const BUILTIN = {
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'account:bigmodel-individual-coding-plan',
          config: { access: { type: 'zhipu-account' }, builtinModelIds: ['GLM-5.4', 'GLM-5.3'] },
        },
        {
          providerId: 'account:bigmodel-team-coding-plan',
          config: { access: { type: 'zhipu-account' }, builtinModelIds: ['GLM-5.4', 'GLM-5.2'] },
        },
      ],
    },
  },
}

/** 生成 fake app-server：`registered` 里的 provider 回「Model 不存在」，其余回「Provider 不存在」。 */
async function setup(registered: string[] | 'legacy-method'): Promise<{
  dir: string
  launch: { command: string; args: string[]; builtinConfigPath: string }
}> {
  const dir = await mkdtemp(join(tmpdir(), 'fake-zcode-probe-'))
  tempDirs.push(dir)
  const scriptPath = join(dir, 'fake-zcode.cjs')
  const builtinConfigPath = join(dir, 'zcode-builtin.json')
  await writeFile(builtinConfigPath, JSON.stringify(BUILTIN), 'utf8')
  await writeFile(
    scriptPath,
    `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
const registered = ${JSON.stringify(registered)};
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'runtime/capabilities') { send({ id, result: { ok: true } }); return; }
  if (method === 'provider/testModelConnectivity') {
    if (registered === 'legacy-method') {
      send({ id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const providerId = params && params.selection && params.selection.providerId;
    if (registered.includes(providerId)) {
      send({ id, error: { code: -32603, message: 'Provider Registry 中不存在 Model: ' + providerId + '/' + params.selection.modelId } });
    } else {
      send({ id, error: { code: -32603, message: 'Provider Registry 中不存在 Provider: ' + providerId } });
    }
    return;
  }
  send({ id, result: {} });
});
`,
    'utf8',
  )
  return {
    dir,
    launch: { command: process.execPath, args: [scriptPath], builtinConfigPath },
  }
}

describe('zcode listSubscriptionModels 探测', () => {
  it('只保留探测通过的 provider 的模型，并让 resolveSubscriptionProviderId 优先用它', async () => {
    const { dir, launch } = await setup(['account:bigmodel-team-coding-plan'])
    const client = createZCodeClient({ baseDirectory: dir, launch, startupTimeoutMs: 20_000 })
    try {
      const models = await client.listSubscriptionModels!()
      expect(models.map((m) => m.id)).toEqual(['GLM-5.4', 'GLM-5.2'])
      expect(resolveSubscriptionProviderId('GLM-5.4', launch.builtinConfigPath)).toBe(
        'account:bigmodel-team-coding-plan',
      )
    } finally {
      await client.stop?.()
    }
  })

  it('全部 provider 都没注册时返回空清单（不回退成假的静态清单）', async () => {
    const { dir, launch } = await setup([])
    const client = createZCodeClient({ baseDirectory: dir, launch, startupTimeoutMs: 20_000 })
    try {
      expect(await client.listSubscriptionModels!()).toEqual([])
    } finally {
      await client.stop?.()
    }
  })

  it('老版本 ZCode 没有探测方法时退回 builtin 静态清单', async () => {
    const { dir, launch } = await setup('legacy-method')
    const client = createZCodeClient({ baseDirectory: dir, launch, startupTimeoutMs: 20_000 })
    try {
      expect((await client.listSubscriptionModels!()).map((m) => m.id)).toEqual([
        'GLM-5.4',
        'GLM-5.3',
        'GLM-5.2',
      ])
    } finally {
      await client.stop?.()
    }
  })
})
