/**
 * 新手引导的纯逻辑（`src/panel/onboard.ts`）。
 *
 * 覆盖：步骤推导（`deriveOnboardState`）与 `data/onboard.json` 小状态的读写。
 * 注意：向导**没有**「准备运行环境」这一步——安装由启动脚本承担。
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  ONBOARD_STEPS,
  deriveOnboardState,
  normalizeStepId,
  readOnboardAck,
  writeOnboardAck,
  type OnboardSignals,
} from '../../src/panel/onboard.js'

function signals(over: Partial<OnboardSignals>): OnboardSignals {
  return { ack: {}, providers: 0, models: 0, projects: 0, defaultProjectId: '', ...over }
}

function step(view: ReturnType<typeof deriveOnboardState>, id: string) {
  const found = view.steps.find((item) => item.id === id)
  if (!found) throw new Error(`step ${id} missing`)
  return found
}

describe('deriveOnboardState', () => {
  it('没有「准备运行环境」这一步；「认识这套工具」在最后', () => {
    expect(ONBOARD_STEPS.map((item) => item.id)).not.toContain('env')
    expect(ONBOARD_STEPS[0]?.id).toBe('provider')
    expect(ONBOARD_STEPS[ONBOARD_STEPS.length - 1]?.id).toBe('group')
    const view = deriveOnboardState(signals({}))
    expect(view.steps[0]?.id).toBe('provider')
    expect(view.next).toBe('provider')
    expect(view.doneCount).toBe(0)
  })

  it('选了订阅：服务商与模型这一步就算完成，下一步落到「四个角色」', () => {
    const view = deriveOnboardState(signals({ ack: { welcome: true, provider: 'subscription' } }))
    expect(step(view, 'provider').done).toBe(true)
    expect(view.next).toBe('agents')
  })

  it('自填服务商但还没登记模型：这一步不算完成', () => {
    const byokOnly = deriveOnboardState(signals({ ack: { welcome: true, provider: 'byok' } }))
    expect(step(byokOnly, 'provider').done).toBe(false)
    expect(byokOnly.next).toBe('provider')

    const providerOnly = deriveOnboardState(
      signals({ ack: { provider: 'byok' }, providers: 1, models: 0 }),
    )
    expect(step(providerOnly, 'provider').done).toBe(false)

    const providerAndModel = deriveOnboardState(
      signals({ ack: { provider: 'byok' }, providers: 1, models: 1 }),
    )
    expect(step(providerAndModel, 'provider').done).toBe(true)
    expect(providerAndModel.next).toBe('agents')
  })

  it('项目建好（repo/agents 完成），但没填飞书 → 下一步 feishu', () => {
    const view = deriveOnboardState(
      signals({
        ack: { welcome: true, provider: 'subscription' },
        projects: 1,
        defaultProjectId: 'p1',
        project: { appId: '', hasSecret: false },
      }),
    )
    expect(step(view, 'repo').done).toBe(true)
    expect(step(view, 'agents').done).toBe(true)
    expect(step(view, 'feishu').done).toBe(false)
    expect(view.next).toBe('feishu')
  })

  it('填了凭据但没检测权限：feishu 完成、下一步落到 permissions', () => {
    const view = deriveOnboardState(
      signals({
        ack: { welcome: true, provider: 'subscription' },
        projects: 1,
        defaultProjectId: 'p1',
        project: { appId: 'cli_x', hasSecret: true },
      }),
    )
    expect(step(view, 'feishu').done).toBe(true)
    expect(step(view, 'permissions').done).toBe(false)
    expect(view.next).toBe('permissions')
  })

  it('权限检测通过（permissionsOk）后这一步才算完成', () => {
    const view = deriveOnboardState(
      signals({
        ack: { welcome: true, provider: 'subscription' },
        projects: 1,
        defaultProjectId: 'p1',
        project: { appId: 'cli_x', hasSecret: true },
        permissionsOk: true,
      }),
    )
    expect(step(view, 'permissions').done).toBe(true)
    expect(view.next).toBe('group')
  })

  it('建群这一步：点过「我拉好了」（groupAck）也算完成，不必等重启后写入 larkChatId', () => {
    const view = deriveOnboardState(
      signals({
        ack: { welcome: true, provider: 'subscription', permissionsOk: true, groupAck: true },
        projects: 1,
        defaultProjectId: 'p1',
        project: { appId: 'cli_x', hasSecret: true },
        permissionsOk: true,
      }),
    )
    expect(step(view, 'group').done).toBe(true)
    expect(view.next).toBeNull()
  })

  it('全部完成时 next 为 null', () => {
    const view = deriveOnboardState(
      signals({
        ack: { welcome: true, provider: 'subscription', finish: true },
        projects: 1,
        defaultProjectId: 'p1',
        project: { appId: 'cli_x', hasSecret: true, larkChatId: 'oc_x' },
        permissionsOk: true,
      }),
    )
    expect(view.doneCount).toBe(ONBOARD_STEPS.length)
    expect(view.next).toBeNull()
  })
})

describe('normalizeStepId', () => {
  it('合法返回原值，非法（含已移除的 env）返回 undefined', () => {
    expect(normalizeStepId('repo')).toBe('repo')
    expect(normalizeStepId('env')).toBeUndefined()
    expect(normalizeStepId('nope')).toBeUndefined()
    expect(normalizeStepId(42)).toBeUndefined()
  })
})

describe('onboard.json 小状态', () => {
  let dir: string | undefined
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('合并写入并读回；provider:null 清除选择', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-'))
    const first = await writeOnboardAck(dir, { welcome: true, provider: 'subscription', lastStep: 'provider' })
    expect(first).toMatchObject({ welcome: true, provider: 'subscription', lastStep: 'provider' })

    const merged = await writeOnboardAck(dir, { models: true })
    expect(merged).toMatchObject({ welcome: true, models: true, provider: 'subscription' })

    const cleared = await writeOnboardAck(dir, { provider: null as unknown as 'byok' })
    expect(cleared.provider).toBeUndefined()

    const raw = JSON.parse(await readFile(path.join(dir, 'onboard.json'), 'utf8')) as Record<string, unknown>
    expect(raw.welcome).toBe(true)
    expect(raw.provider).toBeUndefined()
  })

  it('guideOpen 两个方向都能落盘（开 / 收起）', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-'))
    expect((await writeOnboardAck(dir, { guideOpen: true })).guideOpen).toBe(true)
    expect((await writeOnboardAck(dir, { guideOpen: false })).guideOpen).toBe(false)
    expect((await readOnboardAck(dir)).guideOpen).toBe(false)
  })

  it('文件坏掉时退回空对象（不抛）', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sa-onboard-'))
    await writeFile(path.join(dir, 'onboard.json'), 'not json', 'utf8')
    expect(await readOnboardAck(dir)).toEqual({})
  })
})
